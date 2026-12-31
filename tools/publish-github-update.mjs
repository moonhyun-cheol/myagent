#!/usr/bin/env node
// Core update publisher. Two targets:
//   - github (default): publishes via the `gh` CLI to a GitHub repository.
//   - gitea: publishes via the Gitea REST API using curl. Enable with
//       MY_AGENT_UPDATE_PUBLISH_TARGET=gitea
//       MY_AGENT_UPDATE_GITEA_BASE_URL=https://git.minyoungcorp.com   (https origin, no trailing slash needed)
//       MY_AGENT_UPDATE_GITEA_TOKEN=<operator token>                    (env-only; never commit)
//     Repository owner/name still comes from MY_AGENT_UPDATE_GITHUB_REPO or manifest.update_repository.
// Signing (publish-secure-update.mjs), validateUpdateProgression, release-preflight and the
// --confirm approval gate behave identically for both targets.
import {
  existsSync,
  readFileSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { buildGitHubReleasePlan, validateUpdateProgression } from './update/github-release-plan.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'deploy', 'output');
const args = new Set(process.argv.slice(2));
const confirmed = args.has('--confirm');
const skipBuild = args.has('--skip-build');
const resume = args.has('--resume');

function fail(message) {
  console.error(`publish-github-update: ${message}`);
  process.exit(1);
}

function run(commandArgs, { capture = false, allowFailure = false } = {}) {
  const result = spawnSync('gh', commandArgs, {
    cwd: root,
    encoding: capture ? 'utf8' : undefined,
    stdio: capture ? 'pipe' : 'inherit',
    shell: false,
  });
  if (result.error) fail(`gh could not start: ${result.error.message}`);
  if (result.status !== 0 && !allowFailure) {
    const detail = capture ? String(result.stderr || result.stdout || '').trim() : '';
    fail(`gh ${commandArgs.slice(0, 2).join(' ')} failed${detail ? `: ${detail}` : ''}`);
  }
  return result;
}

// --- publish target -------------------------------------------------------
const publishTarget = String(process.env.MY_AGENT_UPDATE_PUBLISH_TARGET ?? '').trim().toLowerCase();
if (publishTarget && !['github', 'gitea'].includes(publishTarget)) {
  fail(`MY_AGENT_UPDATE_PUBLISH_TARGET must be "github" or "gitea" (got "${publishTarget}")`);
}
const useGitea = publishTarget === 'gitea';
const giteaBaseUrl = String(process.env.MY_AGENT_UPDATE_GITEA_BASE_URL ?? '').trim().replace(/\/+$/, '');
const giteaToken = String(process.env.MY_AGENT_UPDATE_GITEA_TOKEN ?? '').trim();
if (useGitea) {
  if (!/^https:\/\/[^/\s]+$/.test(giteaBaseUrl)) {
    fail('MY_AGENT_UPDATE_GITEA_BASE_URL must be an https origin (e.g. https://git.minyoungcorp.com) for Gitea publishing');
  }
  if (!giteaToken) {
    fail('MY_AGENT_UPDATE_GITEA_TOKEN (operator token) is required for Gitea publishing; it is read from the environment only and must never be committed');
  }
}

// Gitea REST helper: curl keeps large asset uploads streamed from disk and gives a
// uniform status-code parse. The token travels in curl argv on this local machine only.
function giteaRequest(curlArgs, { input, allowFailure = false, maxBufferBytes = 8 * 1024 * 1024 } = {}) {
  const result = spawnSync('curl', [
    '--silent', '--show-error',
    '--connect-timeout', '30',
    '--max-time', '7200',
    '--header', `Authorization: Bearer ${giteaToken}`,
    '-w', `\n%{http_code}`,
    ...curlArgs,
  ], {
    cwd: root,
    input,
    encoding: 'utf8',
    maxBuffer: maxBufferBytes,
    shell: false,
  });
  if (result.error) fail(`curl could not start: ${result.error.message}`);
  const stdout = String(result.stdout ?? '');
  const splitAt = stdout.lastIndexOf('\n');
  const body = splitAt >= 0 ? stdout.slice(0, splitAt) : stdout;
  const status = Number(splitAt >= 0 ? stdout.slice(splitAt + 1).trim() : 0);
  if ((!Number.isFinite(status) || status < 200 || status >= 300) && !allowFailure) {
    const detail = body.replace(/\s+/g, ' ').trim().slice(0, 400);
    fail(`Gitea request failed (HTTP ${status}): ${detail || result.stderr || ''}`);
  }
  return { status, body };
}

function giteaApiPath(repository, suffix) {
  return `/api/v1/repos/${repository}${suffix}`;
}

// --- manifest & repository ------------------------------------------------
const manifest = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const repository = String(
  process.env.MY_AGENT_UPDATE_GITHUB_REPO
  ?? manifest.update_repository
  ?? 'moonhyun-cheol/myagent',
).trim();
const channel = String(manifest.update_channel ?? '').trim().toLowerCase();

let defaultBranch;
let currentFeed = null;
let existingSha = null;

if (useGitea) {
  const repoInfo = giteaRequest([`${giteaBaseUrl}${giteaApiPath(repository, '')}`]);
  let repoJson;
  try {
    repoJson = JSON.parse(repoInfo.body);
  } catch {
    fail(`could not parse Gitea repository info for ${repository}`);
  }
  if (repoJson.private === true) {
    fail(`${repository} must be PUBLIC for login-free client updates`);
  }
  defaultBranch = String(repoJson.default_branch ?? '').trim();
  if (!defaultBranch) fail(`${repository} has no default branch; initialize it with a README`);

  const rawFeedPath = `${giteaBaseUrl}/${repository}/raw/branch/${defaultBranch}/channels/${channel}.json`;
  const existingFeedFile = giteaRequest([rawFeedPath], { allowFailure: true });
  if (existingFeedFile.status >= 200 && existingFeedFile.status < 300) {
    try {
      currentFeed = JSON.parse(existingFeedFile.body);
    } catch {
      fail(`channel feed on Gitea is not valid JSON: ${rawFeedPath}`);
    }
  } else if (![404, 403].includes(existingFeedFile.status)) {
    fail(`could not inspect existing channel feed (HTTP ${existingFeedFile.status})`);
  }

  const contents = giteaRequest(
    [`${giteaBaseUrl}${giteaApiPath(repository, `/contents/channels/${channel}.json?ref=${defaultBranch}`)}`],
    { allowFailure: true },
  );
  if (contents.status >= 200 && contents.status < 300) {
    try {
      const contentsJson = JSON.parse(contents.body);
      existingSha = contentsJson.sha ?? null;
    } catch {
      // ignore; sha is refreshed right before the feed update below
    }
  }
} else {
  const repoView = run(
    ['repo', 'view', repository, '--json', 'nameWithOwner,visibility,defaultBranchRef,url'],
    { capture: true },
  );
  const repo = JSON.parse(repoView.stdout);
  if (repo.visibility !== 'PUBLIC') {
    fail(`${repository} must be PUBLIC for login-free client updates`);
  }
  defaultBranch = repo.defaultBranchRef?.name;
  if (!defaultBranch) fail(`${repository} has no default branch; initialize it with a README`);
  const feedApiPath = `repos/${repository}/contents/channels/${channel}.json`;
  const existingFeed = run(
    ['api', feedApiPath, '--method', 'GET', '-f', `ref=${defaultBranch}`],
    { capture: true, allowFailure: true },
  );
  if (existingFeed.status === 0) {
    const response = JSON.parse(existingFeed.stdout);
    existingSha = response.sha ?? null;
    currentFeed = JSON.parse(Buffer.from(String(response.content ?? '').replace(/\s/g, ''), 'base64').toString('utf8'));
  } else {
    const detail = String(existingFeed.stderr || existingFeed.stdout || '');
    if (!/\b404\b|Not Found/i.test(detail)) fail(`could not inspect existing channel feed: ${detail.trim()}`);
  }
}

// During the GitHub→Gitea migration the incoming feed still carries the old GitHub
// asset.repository, so the repository identity check is skipped on the Gitea target
// (sequence/version/channel gates still apply); every other mismatch is reported.
const progression = validateUpdateProgression({
  currentFeed,
  nextSequence: Number(manifest.update_sequence),
  nextVersion: manifest.version,
  expectedChannel: channel,
  expectedRepository: useGitea ? undefined : repository,
  resume,
});
if (useGitea && currentFeed) {
  const currentDoc = currentFeed.document ?? currentFeed;
  if (currentDoc?.asset?.repository && currentDoc.asset.repository !== repository) {
    console.warn(`note: channel feed repository (${currentDoc.asset.repository}) differs from target ${repository}; intentional migration switch`);
  }
}

if (!skipBuild) {
  const build = spawnSync(process.execPath, [path.join(root, 'tools', 'publish-secure-update.mjs')], {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
  });
  if (build.status !== 0) process.exit(build.status ?? 1);
} else {
  const preflightArgs = [path.join(root, 'tools', 'release-preflight.mjs'), '--check-only'];
  if (process.env.MY_AGENT_RELEASE_ALLOW_DIRTY === '1') preflightArgs.push('--allow-dirty');
  const preflight = spawnSync(process.execPath, preflightArgs, {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
  });
  if (preflight.status !== 0) process.exit(preflight.status ?? 1);
}

const latestPath = path.join(outDir, 'LATEST_SECURE_UPDATE.json');
if (!existsSync(latestPath)) fail('LATEST_SECURE_UPDATE.json missing; run npm run publish:update');
const latest = JSON.parse(readFileSync(latestPath, 'utf8'));
if (
  latest.version !== manifest.version
  || latest.channel !== manifest.update_channel
  || Number(latest.update_sequence) !== Number(manifest.update_sequence)
) {
  fail('existing secure update artifacts do not match manifest.json');
}
const zipPath = path.resolve(latest.zip_path);
const feedPath = path.resolve(latest.feed_path);
if (!existsSync(zipPath) || !existsSync(feedPath)) {
  fail('secure update payload/feed files are missing');
}
const nextFeed = JSON.parse(readFileSync(feedPath, 'utf8')).document;
if (
  Number(nextFeed?.update_sequence) !== Number(manifest.update_sequence)
  || nextFeed?.version !== manifest.version
  || nextFeed?.channel !== channel
  || nextFeed?.asset?.repository !== repository
  || nextFeed?.asset?.release_tag !== `update-${manifest.update_sequence}`
  || nextFeed?.asset?.name !== path.basename(zipPath)
) {
  fail('signed update feed does not match manifest, repository, tag, and payload');
}

const plan = buildGitHubReleasePlan({
  repository,
  defaultBranch,
  channel: latest.channel,
  updateSequence: Number(latest.update_sequence),
  version: latest.version,
  zipPath,
  feedPath,
  releaseNotes: process.env.MY_AGENT_UPDATE_RELEASE_NOTES ?? '',
});

// Client-visible raw feed URL. MY_AGENT_UPDATE_FEED_URL_BASE overrides it for hosts
// whose raw layout differs; otherwise Gitea uses its own raw path.
const giteaRawFeedUrl = giteaBaseUrl
  ? `${giteaBaseUrl}/${repository}/raw/branch/${plan.default_branch}/channels/${plan.channel}.json`
  : '';
const effectiveRawFeedUrl = process.env.MY_AGENT_UPDATE_FEED_URL_BASE?.trim()
  ? plan.raw_feed_url
  : (useGitea && giteaRawFeedUrl ? giteaRawFeedUrl : plan.raw_feed_url);

let releaseAlreadyExists = false;
let existingReleaseId = null;
let existingAssetSizes = new Map();

if (useGitea) {
  const releaseProbe = giteaRequest(
    [`${giteaBaseUrl}${giteaApiPath(repository, `/releases/tags/${encodeURIComponent(plan.tag)}`)}`],
    { allowFailure: true },
  );
  if (releaseProbe.status >= 200 && releaseProbe.status < 300) {
    releaseAlreadyExists = true;
    if (!resume) {
      fail(`release ${plan.tag} already exists; use --resume only after checking the prior partial publish`);
    }
    try {
      const releaseJson = JSON.parse(releaseProbe.body);
      existingReleaseId = releaseJson.id ?? null;
      existingAssetSizes = new Map((releaseJson.assets ?? []).map((asset) => [asset.name, asset.size]));
    } catch {
      fail(`could not parse existing Gitea release ${plan.tag}`);
    }
    for (const localPath of [zipPath, feedPath]) {
      const name = path.basename(localPath);
      if (existingAssetSizes.get(name) !== statSync(localPath).size) {
        fail(`existing ${plan.tag} asset does not match local file size: ${name}`);
      }
    }
  } else if (![404, 403].includes(releaseProbe.status)) {
    fail(`could not inspect release ${plan.tag} (HTTP ${releaseProbe.status})`);
  }
} else {
  const existingRelease = run(
    ['release', 'view', plan.tag, '--repo', plan.repository, '--json', 'tagName,assets'],
    { capture: true, allowFailure: true },
  );
  if (existingRelease.status === 0) {
    releaseAlreadyExists = true;
    if (!resume) {
      fail(`release ${plan.tag} already exists; use --resume only after checking the prior partial publish`);
    }
    const release = JSON.parse(existingRelease.stdout);
    const assets = new Map((release.assets ?? []).map((asset) => [asset.name, asset.size]));
    for (const localPath of [zipPath, feedPath]) {
      const name = path.basename(localPath);
      if (assets.get(name) !== statSync(localPath).size) {
        fail(`existing ${plan.tag} asset does not match local file size: ${name}`);
      }
    }
  } else {
    const detail = String(existingRelease.stderr || existingRelease.stdout || '');
    if (!/release not found|not found|\b404\b/i.test(detail)) {
      fail(`could not inspect release ${plan.tag}: ${detail.trim()}`);
    }
  }
}

console.log(JSON.stringify({
  mode: confirmed ? 'publish' : 'dry-run',
  target: useGitea ? 'gitea' : 'github',
  repository: plan.repository,
  release_tag: plan.tag,
  raw_feed_url: effectiveRawFeedUrl,
  payload: zipPath,
  feed: feedPath,
  progression,
}, null, 2));

if (!confirmed) {
  console.log('Dry run only. Re-run with --confirm to create the release and update the channel feed.');
  process.exit(0);
}

if (useGitea) {
  if (!releaseAlreadyExists) {
    const created = giteaRequest([
      `${giteaBaseUrl}${giteaApiPath(repository, '/releases')}`,
      '--header', 'Content-Type: application/json',
      '--request', 'POST',
      '--data', JSON.stringify({
        tag_name: plan.tag,
        target: plan.default_branch,
        name: `MY Agent ${plan.version} (update ${plan.update_sequence})`,
        body: process.env.MY_AGENT_UPDATE_RELEASE_NOTES
          || `MY Agent ${plan.version} (update ${plan.update_sequence})`,
        draft: false,
        prerelease: plan.channel !== 'stable',
      }),
    ]);
    try {
      existingReleaseId = JSON.parse(created.body).id ?? null;
    } catch {
      fail('could not parse created Gitea release response');
    }
    if (!existingReleaseId) fail('created Gitea release has no id');
  }

  for (const localPath of [zipPath, feedPath]) {
    const name = path.basename(localPath);
    if (existingAssetSizes.get(name) === statSync(localPath).size) continue;
    giteaRequest([
      `${giteaBaseUrl}${giteaApiPath(repository, `/releases/${existingReleaseId}/assets`)}`
        + `?name=${encodeURIComponent(name)}`,
      '-F', `attachment=@${localPath};type=application/octet-stream`,
    ], { maxBufferBytes: 1024 * 1024 });
  }

  const feedBytes = readFileSync(feedPath);
  const contentBase64 = feedBytes.toString('base64');
  if (existingSha) {
    giteaRequest([
      `${giteaBaseUrl}${giteaApiPath(repository, `/contents/channels/${channel}.json`)}`,
      '--header', 'Content-Type: application/json',
      '--request', 'PUT',
      '--data', JSON.stringify({
        content: contentBase64,
        message: `publish ${plan.channel} update ${plan.update_sequence}`,
        branch: plan.feed_branch,
        sha: existingSha,
      }),
    ]);
  } else {
    giteaRequest([
      `${giteaBaseUrl}${giteaApiPath(repository, '/contents')}`,
      '--header', 'Content-Type: application/json',
      '--request', 'POST',
      '--data', JSON.stringify({
        content: contentBase64,
        message: `publish ${plan.channel} update ${plan.update_sequence}`,
        branch: plan.feed_branch,
      }),
    ]);
  }

  console.log(`Gitea update published: ${giteaBaseUrl}/${repository}/releases/tag/${plan.tag}`);
  console.log(`Channel feed: ${effectiveRawFeedUrl}`);
  process.exit(0);
}

if (!releaseAlreadyExists) run(plan.release_args);

const feedBytes = readFileSync(feedPath);
const contentBase64 = feedBytes.toString('base64');

const updateFeedArgs = [
  'api',
  plan.feed_api_path,
  '--method',
  'PUT',
  '-f',
  `message=publish ${plan.channel} update ${plan.update_sequence}`,
  '-f',
  `content=${contentBase64}`,
  '-f',
  `branch=${plan.feed_branch}`,
];
if (existingSha) updateFeedArgs.push('-f', `sha=${existingSha}`);
run(updateFeedArgs);

console.log(`GitHub update published: https://github.com/${plan.repository}/releases/tag/${plan.tag}`);
console.log(`Channel feed: ${effectiveRawFeedUrl}`);
