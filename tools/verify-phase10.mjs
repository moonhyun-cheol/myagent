import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';

import {
  copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readNodePin } from './embed-portable-node.mjs';
import { verifySignedEnvelope } from './update/update-signing.mjs';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sandbox = mkdtempSync(path.join(os.tmpdir(), 'my-agent-p10-'));
const root = path.join(sandbox, 'source');
const tmpInstall = path.join(sandbox, 'install');
const privateKeyPath = path.join(sandbox, 'test-signing.pem');
const publicKeyRel = 'core/config/defaults/update-public.pem';

// Packaging must run the same preflight as a real release. Never inherit the
// caller's release overrides, signing key or Git repository selection.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:GIT_.*|MY_AGENT_BUILD_PREFLIGHT_DONE|MY_AGENT_RELEASE_ALLOW_DIRTY|MY_AGENT_UPDATE_SIGNING_KEY|MY_AGENT_ROOT|LOCALAPPDATA|TEMP|TMP|DOTNET_CLI_HOME|NUGET_PACKAGES|CQR_ACTIVATION_SERVER_URL)$/i.test(key),
));
Object.assign(env, {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_OPTIONAL_LOCKS: '0',
  MY_AGENT_ROOT: root,
  LOCALAPPDATA: path.join(sandbox, 'local-app-data'),
  TEMP: sandbox,
  TMP: sandbox,
  DOTNET_CLI_HOME: path.join(sandbox, 'dotnet-home'),
  DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false',
  DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: 'false',
  DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: 'true',
  // A persistent compiler server can keep the temporary directory locked.
  UseSharedCompilation: 'false',
  MSBUILDDISABLENODEREUSE: '1',
  NUGET_PACKAGES: path.join(sandbox, 'nuget-packages'),
  CQR_ACTIVATION_SERVER_URL: 'off',
});

function run(cmd, args, { cwd = root, capture = false, childEnv = env, timeout } = {}) {
  const result = spawnSync(cmd, args, {
    cwd, env: childEnv, encoding: 'utf8', timeout,
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${cmd} ${args[0]} failed (exit ${result.status ?? result.signal})`);
  return result.stdout;
}

function copyFile(src, dest) {
  mkdirSync(path.dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

function prepareSource() {
  mkdirSync(root);
  mkdirSync(env.LOCALAPPDATA);
  // Use working-tree bytes of tracked files, not ignored outputs, private keys,
  // local data, or untracked files from the developer checkout.
  const paths = new Set(run('git', ['ls-files', '-z'], { cwd: source, capture: true }).split('\0'));
  for (const rel of paths) {
    if (!rel) continue;
    const src = path.join(source, rel);
    const stat = lstatSync(src, { throwIfNoEntry: false });
    if (!stat) continue; // tracked deletion in the working tree
    assert(stat.isFile(), `phase10 source is not a regular file: ${rel}`);
    copyFile(src, path.join(root, rel));
  }

  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  writeFileSync(privateKeyPath, privateKey, { mode: 0o600 });
  writeFileSync(path.join(root, publicKeyRel), publicKey);
  // This commit exists only in the disposable repo (no remotes). The preflight
  // sees a genuinely clean tree before build lanes generate fresh outputs.
  run('git', ['init', '--quiet']);
  run('git', ['add', '-f', '--', '.']);
  run('git', ['-c', 'user.name=Phase10 Fixture', '-c', 'user.email=phase10@example.invalid',
    'commit', '--quiet', '-m', 'Phase10 test source']);

  for (const rel of ['node_modules', 'ui/workspace/node_modules']) {
    // Copy, not a junction: Vite can write a config cache under node_modules.
    cpSync(realpathSync(path.join(source, rel)), path.join(root, rel), {
      recursive: true, verbatimSymlinks: true,
    });
  }
  // The release-critical UI checks also need the local browser executables.
  const browserRel = 'runtime/playwright/browsers';
  if (existsSync(path.join(source, browserRel))) {
    cpSync(realpathSync(path.join(source, browserRel)), path.join(root, browserRel), { recursive: true });
  }
  const nugetCache = process.env.NUGET_PACKAGES || path.join(source, '.tmp', 'nuget-packages');
  if (existsSync(nugetCache)) cpSync(nugetCache, env.NUGET_PACKAGES, { recursive: true });
  const cacheRel = path.join('tools', 'cache', path.basename(new URL(readNodePin(root).url).pathname));
  const nodeArchive = path.join(source, cacheRel);
  // embed-portable-node verifies the pinned hash again in the isolated cache.
  if (existsSync(nodeArchive)) copyFile(nodeArchive, path.join(root, cacheRel));
  return publicKey;
}

try {
  const publicKey = prepareSource();
  run(process.execPath, [path.join(root, 'tools', 'embed-portable-node.mjs')]);
  assert(existsSync(path.join(root, 'runtime', 'node', 'node.exe')), 'embedded node missing');
  run(process.execPath, [path.join(root, 'tools', 'publish-delta.mjs')], {
    childEnv: { ...env, MY_AGENT_SECURE_UPDATE: '1', MY_AGENT_UPDATE_SIGNING_KEY: privateKeyPath },
  });

  const output = path.join(root, 'deploy', 'output');
  const deltaZip = readFileSync(path.join(output, 'LATEST_DELTA_ZIP.txt'), 'utf8').trim();
  assert(existsSync(deltaZip), 'delta zip missing');
  const payload = JSON.parse(readFileSync(path.join(output, 'delta-stage', 'update-payload.json'), 'utf8'));
  assert(verifySignedEnvelope(payload, publicKey), 'signed update payload did not verify with the test key');

  mkdirSync(path.join(tmpInstall, 'core', 'dist'), { recursive: true });
  mkdirSync(path.join(tmpInstall, 'data', 'vault'), { recursive: true });
  const marker = path.join(tmpInstall, 'data', 'vault', 'keep-me.txt');
  writeFileSync(marker, 'user-data-marker', 'utf8');
  writeFileSync(path.join(tmpInstall, 'manifest.json'), JSON.stringify({ name: 'MY Agent', version: '0.0.1-test' }));
  run('powershell', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'tools', 'update', 'apply-delta.ps1'),
    '-Root', tmpInstall, '-ZipPath', deltaZip,
  ], { childEnv: { ...env, MY_AGENT_UPDATE_SKIP_OPTIONAL: '1' } });

  assert.equal(readFileSync(marker, 'utf8'), 'user-data-marker', 'data/ marker not preserved');
  const manifest = JSON.parse(readFileSync(path.join(tmpInstall, 'manifest.json'), 'utf8'));
  assert(manifest.version && manifest.version !== '0.0.1-test', 'manifest not updated');
  for (const rel of [
    'core/dist/main.js',
    'core/config/defaults/deploy-defaults.json',
    'core/dist/config/defaults/deploy-defaults.json',
    'tools/bootstrap-ffmpeg.ps1',
    'tools/bootstrap-oss-sidecars.ps1',
    'tools/bootstrap-oss-sidecars-if-needed.ps1',
    'core/config/defaults/user-mcp-servers.default.json',
  ]) assert(existsSync(path.join(tmpInstall, rel)), `${rel} missing after delta`);
  assert(!existsSync(path.join(tmpInstall, 'modules', 'organization')), 'neutral delta contains organization modules');

  // The API keeps SQLite handles beyond HTTP close. Let the test child exit
  // before deleting the sandbox, so Windows releases those handles first.
  run(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { once } from 'node:events';
    import { createApiServer } from ${JSON.stringify(pathToFileURL(path.join(root, 'core', 'dist', 'api-server.js')).href)};
    const port = 10293;
    const srv = await createApiServer(port);
    try {
      const listening = once(srv, 'listening');
      srv.listen(port, '127.0.0.1');
      await listening;
      const response = await fetch('http://127.0.0.1:' + port + '/admin/diagnostics', { signal: AbortSignal.timeout(10_000) });
      assert(response.ok, 'diagnostics HTTP ' + response.status);
      const diag = await response.json();
      assert(diag.product === 'MY Agent' && diag.version, 'diagnostics invalid');
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  `], { timeout: 45_000 });
  assert(existsSync(path.join(root, 'logs', 'api-start.log')), 'api-start.log missing');
} finally {
  rmSync(sandbox, { recursive: true, force: true, maxRetries: 4 });
}
console.log('verify-phase10 OK');
