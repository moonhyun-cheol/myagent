#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectBuildLanes, RELEASE_BUILD_LANES, runBuildLanes } from './build-lanes.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const checkOnly = args.has('--check-only');
const allowDirty = args.has('--allow-dirty') || process.env.MY_AGENT_RELEASE_ALLOW_DIRTY === '1';
const criticalUiJourneyManifest = 'tools/release-critical-ui-journeys.json';

function fail(message) {
  throw new Error(message);
}

function readJson(relative) {
  return JSON.parse(readFileSync(path.join(root, relative), 'utf8'));
}

function runNode(relative, extra = []) {
  const result = spawnSync(process.execPath, [path.join(root, relative), ...extra], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.status !== 0) fail(`${relative} failed`);
}

function validateVersionState() {
  const manifest = readJson('manifest.json');
  const pkg = readJson('package.json');
  const lock = readJson('package-lock.json');
  const version = String(manifest.version ?? '').trim();
  const channel = String(manifest.update_channel ?? '').trim().toLowerCase();
  const sequence = Number(manifest.update_sequence);
  if (!Number.isSafeInteger(sequence) || sequence < 1) fail('invalid update_sequence');
  if (channel === 'beta' && !/^\d+\.\d+\.\d+-beta\.\d+$/.test(version)) {
    fail('beta release requires x.y.z-beta.N');
  }
  if (channel === 'stable' && !/^\d+\.\d+\.\d+$/.test(version)) {
    fail('stable release requires x.y.z');
  }
  if (pkg.version !== version || lock.version !== version || lock.packages?.['']?.version !== version) {
    fail('manifest/package/package-lock versions differ');
  }
  return { manifest, version, channel, sequence };
}

// Tests and builds run on this node; the installer ships node.pin. A different major
// means the shipped runtime was never tested (v22 shipped while every test ran on v24).
function assertBuildNodeMatchesPin() {
  const pin = String(readJson('core/config/defaults/optional-runtimes.json').node?.pin?.version ?? '');
  const shippedMajor = pin.split('.')[0];
  const runningMajor = process.versions.node.split('.')[0];
  if (!shippedMajor || shippedMajor !== runningMajor) {
    fail(`build node v${process.versions.node} and shipped node.pin ${pin || '(missing)'} differ in major; run tests/publish on node ${shippedMajor || '?'}.x or change the pin`);
  }
}

function assertCleanSource() {
  if (allowDirty) return;
  const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (status.status !== 0) fail('git status failed');
  if (status.stdout.trim()) fail('release requires a clean working tree');
}

function warnWithoutReleaseTierReport() {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout?.trim();
  let report = null;
  try {
    report = JSON.parse(readFileSync(path.join(root, 'data', 'logs', 'verify-tier-release.json'), 'utf8'));
  } catch { /* no report yet */ }
  if (!report || report.failed !== 0 || report.revision !== head) {
    console.warn('release-preflight: no passing release-tier report for HEAD; run `npm run verify:release` (or pass --run-tests)');
  }
}

function assertFresh(status) {
  const stale = RELEASE_BUILD_LANES.filter((lane) => status[lane].stale);
  if (stale.length) {
    fail(`stale release artifacts: ${stale.map((lane) => `${lane}:${status[lane].reason}`).join(', ')}`);
  }
}

try {
  const versionState = validateVersionState();
  assertBuildNodeMatchesPin();
  assertCleanSource();
  let status;
  let built = [];
  if (checkOnly) {
    status = inspectBuildLanes(root);
  } else {
    const result = runBuildLanes(root, { lanes: RELEASE_BUILD_LANES });
    status = result.status;
    built = result.built;
  }
  assertFresh(status);

  // Fresh output only proves that dist matches source. The journey registry is
  // the durable compatibility contract for UI merges, replacements, and removals;
  // each entry must prove the preserved user outcome through the replacement.
  runNode('tools/verify-release-critical-ui-journeys.mjs');
  runNode('tools/verify-developer-patch-notes.mjs');
  // Release payload allowlist: runtime references, forbidden paths, final gates.
  runNode('tools/verify-install-allowlist.mjs');
  // Test tiers (tools/verify-tiers.json): the tier file must list only existing tests.
  // The release tier (~17 min) runs here only with --run-tests, because publish scripts and
  // sandboxed publish tests call this preflight too; otherwise the last report is checked.
  runNode('tools/verify-tier.mjs', ['--check']);
  if (args.has('--run-tests')) runNode('tools/verify-tier.mjs', ['--tier=release']);
  else warnWithoutReleaseTierReport();
  const criticalUiJourneys = readJson(criticalUiJourneyManifest).journeys;
  const developerPatchNotes = readJson('ui/workspace/src/data/developer-patch-notes.json').notes;

  if (versionState.manifest.name === 'MY_CUSTOM_CODEX') {
    runNode('tools/verify-public-boundary.mjs', ['--strict']);
  } else {
    console.warn('release-preflight: public-boundary strict gate deferred until neutral core identity');
  }

  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  const record = {
    schema: 'my-agent-release-preflight/v1',
    created_at: new Date().toISOString(),
    revision: revision.status === 0 ? revision.stdout.trim() : null,
    version: versionState.version,
    channel: versionState.channel,
    update_sequence: versionState.sequence,
    built,
    critical_ui_journey_manifest: criticalUiJourneyManifest,
    critical_ui_journeys: criticalUiJourneys.map(({ id, surface, verification, verifier }) => ({
      id,
      surface,
      verification,
      verifier,
    })),
    developer_patch_notes: developerPatchNotes.map(({ id, status, release }) => ({ id, status, release })),
    lane_hashes: Object.fromEntries(
      RELEASE_BUILD_LANES.map((lane) => [
        lane,
        { source: status[lane].source, output: status[lane].output },
      ]),
    ),
  };
  const output = path.join(root, 'deploy', 'output', 'release-preflight.json');
  mkdirSync(path.dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  if (!existsSync(output)) fail('release preflight record was not written');
  console.log(`release-preflight OK: ${record.version} sequence=${record.update_sequence}`);
} catch (error) {
  console.error(`release-preflight FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
