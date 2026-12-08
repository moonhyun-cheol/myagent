#!/usr/bin/env node
/**
 * Run one verification tier from tools/verify-tiers.json, one test at a time.
 *   node tools/verify-tier.mjs --tier=fast|release|full [--list] [--check]
 * --check only validates the tier file (every listed file exists; helpers are not tests).
 * Writes data/logs/verify-tier-<tier>.json and exits non-zero when any test fails.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const tier = (args.find((a) => a.startsWith('--tier=')) ?? '--tier=fast').slice('--tier='.length);
const listOnly = args.includes('--list');
const checkOnly = args.includes('--check');
const TEST_TIMEOUT_MS = 10 * 60_000;

export function loadTiers(repoRoot = root) {
  const doc = JSON.parse(readFileSync(path.join(repoRoot, 'tools', 'verify-tiers.json'), 'utf8'));
  const all = readdirSync(path.join(repoRoot, 'tools'))
    .filter((name) => /^verify-.+\.mjs$/.test(name) && name !== 'verify-tier.mjs')
    .sort();
  const helpers = new Set(Object.keys(doc.helpers ?? {}));
  const fullOnly = new Set(Object.keys(doc.full_only ?? {}));
  const slow = new Set(doc.slow ?? []);
  const problems = [];
  for (const name of [...helpers, ...fullOnly, ...slow]) {
    if (!all.includes(name)) problems.push(`listed but missing: tools/${name}`);
  }
  for (const name of slow) if (fullOnly.has(name)) problems.push(`both slow and full_only: ${name}`);
  const tests = all.filter((name) => !helpers.has(name));
  return {
    problems,
    tiers: {
      fast: tests.filter((name) => !slow.has(name) && !fullOnly.has(name)),
      release: tests.filter((name) => !fullOnly.has(name)),
      full: tests,
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { problems, tiers } = loadTiers();
  if (problems.length) {
    console.error(`verify-tier: tools/verify-tiers.json is out of date:\n  - ${problems.join('\n  - ')}`);
    process.exit(2);
  }
  const selected = tiers[tier];
  if (!selected) {
    console.error(`verify-tier: unknown tier "${tier}" (fast | release | full)`);
    process.exit(2);
  }
  if (checkOnly) {
    console.log(`verify-tier: ok (fast=${tiers.fast.length} release=${tiers.release.length} full=${tiers.full.length})`);
    process.exit(0);
  }
  if (listOnly) {
    console.log(selected.join('\n'));
    process.exit(0);
  }

  const { acquireVerifyLock, releaseVerifyLock } = await import('./verify-lock.mjs');
  const { backupUserVault, restoreUserVault } = await import('./verify-vault-backup.mjs');
  const lockPath = path.join(root, 'data', 'logs', '.verify.lock');
  acquireVerifyLock(lockPath, { root });
  process.on('exit', () => releaseVerifyLock(lockPath));
  // 'off' rather than '': Windows drops empty env values for children (see verify.mjs).
  const env = { ...process.env, CQR_ACTIVATION_SERVER_URL: 'off' };
  backupUserVault();
  const results = [];
  try {
    const keys = spawnSync(process.execPath, [path.join(root, 'tools', 'ensure-dev-keys.mjs')], { cwd: root, stdio: 'inherit', env });
    if (keys.status !== 0) {
      console.error('verify-tier: ensure-dev-keys failed');
      process.exitCode = 1;
    } else {
      const started = Date.now();
      for (const [index, name] of selected.entries()) {
        const t0 = Date.now();
        const run = spawnSync(process.execPath, [path.join(root, 'tools', name)], {
          cwd: root,
          env,
          encoding: 'utf8',
          timeout: TEST_TIMEOUT_MS,
          maxBuffer: 64 * 1024 * 1024,
        });
        const ms = Date.now() - t0;
        const ok = run.status === 0;
        const tail = `${run.stdout ?? ''}${run.stderr ?? ''}`.trim().split('\n').slice(-6).join('\n');
        results.push({ name, ok, code: run.status, timed_out: run.error?.code === 'ETIMEDOUT', ms, ...(ok ? {} : { tail }) });
        console.log(`${ok ? 'PASS' : 'FAIL'} [${index + 1}/${selected.length}] ${name} ${Math.round(ms / 100) / 10}s`);
        if (!ok) console.log(tail.replace(/^/gm, '    '));
      }
      const failed = results.filter((row) => !row.ok);
      const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout?.trim() ?? null;
      const dirty = Boolean(spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).stdout?.trim());
      const report = { schema: 'my-agent-verify-tier-report/v1', tier, revision, dirty, created_at: new Date().toISOString(), total_ms: Date.now() - started, passed: results.length - failed.length, failed: failed.length, results };
      mkdirSync(path.join(root, 'data', 'logs'), { recursive: true });
      writeFileSync(path.join(root, 'data', 'logs', `verify-tier-${tier}.json`), `${JSON.stringify(report, null, 2)}\n`);
      console.log(`verify-tier ${tier}: ${report.passed} passed, ${failed.length} failed (${Math.round(report.total_ms / 1000)}s)`);
      if (failed.length) {
        console.log(`failed: ${failed.map((row) => row.name).join(', ')}`);
        process.exitCode = 1;
      }
    }
  } finally {
    restoreUserVault();
  }
}
