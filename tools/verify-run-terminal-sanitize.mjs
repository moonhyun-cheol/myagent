#!/usr/bin/env node
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mod = await import(
  pathToFileURL(path.join(root, 'core/dist/agent/run-terminal.js')).href + `?t=${Date.now()}`
);
assert.equal(typeof mod.sanitizeShellCommandForPolicy, 'function');

const bad =
  'Remove-Item -Recurse -Force .my_agent_remote/jose87ldj__my_automaton; git clone --depth 1 https://github.com/jose87ldj/my_automaton .my_agent_remote/jose87ldj__my_automaton';
const s = mod.sanitizeShellCommandForPolicy(bad);
assert.ok(s.stripped.length >= 1, 'should strip Remove-Item');
assert.match(s.command, /git\s+clone/i);
assert.doesNotMatch(s.command, /Remove-Item/i);

const clean = 'git clone --depth 1 https://github.com/x/y .my_agent_remote/x__y';
assert.equal(mod.sanitizeShellCommandForPolicy(clean).command, clean);

assert.equal(mod.extractRemoteCloneDest(clean), '.my_agent_remote/x__y');
assert.equal(
  mod.extractRemoteCloneDest(
    'git clone --depth 1 https://github.com/jose87ldj/my_automaton .my_agent_remote/jose87ldj__my_automaton',
  ),
  '.my_agent_remote/jose87ldj__my_automaton',
);
assert.equal(
  mod.extractRemoteCloneDest(
    'git clone --depth 1 https://github.com/x/y ".my_agent_remote/x__y"',
  ),
  '.my_agent_remote/x__y',
);
assert.equal(
  mod.extractRemoteCloneDest(
    'git clone --depth 1 https://github.com/x/y .my_agent_remote\\x__y',
  ),
  '.my_agent_remote/x__y',
);

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
const tmp = path.join(root, 'data', '_skill_tool_lab', '_clone_dest_probe');
const dest = path.join(tmp, '.my_agent_remote', 'probe__repo');
rmSync(tmp, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
writeFileSync(path.join(dest, 'README.md'), '# probe\n', 'utf8');
const shortcut = mod.tryShortcutExistingRemoteClone(
  tmp,
  'git clone --depth 1 https://github.com/probe/repo .my_agent_remote/probe__repo',
);
assert.ok(shortcut?.ok, 'existing dest soft-ok');
assert.match(String(shortcut?.stdout || ''), /DEST_EXISTS/);
assert.match(String(shortcut?.stdout || ''), /read_file/);
rmSync(path.join(dest, 'README.md'), { force: true });
const emptyDir = mod.tryShortcutExistingRemoteClone(
  tmp,
  'git clone --depth 1 https://github.com/probe/repo .my_agent_remote/probe__repo',
);
assert.equal(emptyDir, null, 'empty dest must not soft-ok');
rmSync(tmp, { recursive: true, force: true });

// B29: app-instance variables never reach terminal children (unit + real spawn).
const envMod = await import(pathToFileURL(path.join(root, 'core/dist/security/terminal-env.js')).href);
const built = envMod.buildTerminalEnv({
  PATH: 'p', MY_AGENT_ROOT: 'C:\\live', CQR_API_PORT: '8787', MY_AGENT_ORGANIZATION_MODULE_ROOT: 'C:\\live\\modules',
  CQR_PIPELINE_PYTHON: 'py', MY_AGENT_UPDATE_CHECK: '0', OPENROUTER_API_KEY: 'sk-x',
});
assert.equal(built.MY_AGENT_ROOT, undefined);
assert.equal(built.CQR_API_PORT, undefined);
assert.equal(built.MY_AGENT_ORGANIZATION_MODULE_ROOT, undefined);
assert.equal(built.OPENROUTER_API_KEY, undefined);
assert.equal(built.CQR_PIPELINE_PYTHON, 'py', 'other app settings stay');
assert.equal(built.MY_AGENT_UPDATE_CHECK, '0');
assert.equal(built.PATH, 'p');
const allowed = envMod.buildTerminalEnv({ my_agent_root: 'C:\\x', CQR_API_PORT: '8787', TEST_TOKEN: 'dummy', MY_AGENT_TERMINAL_ENV_ALLOW: 'my_agent_root,cqr_api_port,test_token' });
assert.equal(allowed.my_agent_root, undefined, 'app identity is never forwarded, even by the credential allowlist');
assert.equal(allowed.CQR_API_PORT, undefined);
assert.equal(allowed.TEST_TOKEN, 'dummy', 'credential allowlist behavior stays unchanged');
const savedRoot = process.env.MY_AGENT_ROOT;
const savedPort = process.env.CQR_API_PORT;
process.env.MY_AGENT_ROOT = 'C:\\live-install-probe';
process.env.CQR_API_PORT = '65001';
try {
  const r = mod.runTerminalCommand(root, 'Write-Output ("ROOT=[" + $env:MY_AGENT_ROOT + "] PORT=[" + $env:CQR_API_PORT + "]")');
  assert.ok(r.ok, r.stderr);
  assert.match(r.stdout, /ROOT=\[\] PORT=\[\]/, 'terminal child must not see app root/port');
} finally {
  if (savedRoot === undefined) delete process.env.MY_AGENT_ROOT; else process.env.MY_AGENT_ROOT = savedRoot;
  if (savedPort === undefined) delete process.env.CQR_API_PORT; else process.env.CQR_API_PORT = savedPort;
}

console.log('verify-run-terminal-sanitize: ok');
