#!/usr/bin/env node
/**
 * Embed the pinned official Node.js Windows x64 zip (node.exe + npm) into runtime/node/.
 *
 * The pin lives in one place: core/config/defaults/optional-runtimes.json -> node.pin
 * {version, url, sha256}. The build machine's own running node binary is never
 * copied: it differs per developer PC and shipped e.g. v24 without npm, which made every
 * release install try to download Node again.
 *
 * Cache: tools/cache/<zip name> (verified by SHA-256 before use; a mismatching cache is
 * deleted and downloaded again). Extraction uses the OS tar.exe.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function readNodePin(repoRoot = root) {
  const catalog = JSON.parse(readFileSync(path.join(repoRoot, 'core', 'config', 'defaults', 'optional-runtimes.json'), 'utf8'));
  const pin = catalog?.node?.pin;
  if (!pin?.version || !pin?.url || !/^[a-f0-9]{64}$/i.test(String(pin?.sha256 ?? ''))) {
    throw new Error('embed-portable-node: optional-runtimes.json node.pin {version,url,sha256} is missing or invalid');
  }
  return { version: String(pin.version), url: String(pin.url), sha256: String(pin.sha256).toLowerCase() };
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function nodeVersionOf(exe) {
  if (!existsSync(exe)) return null;
  const r = spawnSync(exe, ['-p', 'process.versions.node'], { encoding: 'utf8', timeout: 30_000 });
  return r.status === 0 ? String(r.stdout).trim() : null;
}

function tarExe() {
  const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return existsSync(sys) ? sys : 'tar';
}

async function ensureArchive(pin) {
  const cacheDir = path.join(root, 'tools', 'cache');
  mkdirSync(cacheDir, { recursive: true });
  const zipPath = path.join(cacheDir, path.basename(new URL(pin.url).pathname));
  if (existsSync(zipPath)) {
    const actual = sha256File(zipPath);
    if (actual === pin.sha256) return zipPath;
    console.warn(`embed-portable-node: cached archive SHA-256 mismatch (got ${actual}); downloading again`);
    rmSync(zipPath, { force: true });
  }
  console.log(`embed-portable-node: downloading ${pin.url}`);
  const res = await fetch(pin.url);
  if (!res.ok) throw new Error(`embed-portable-node: download failed HTTP ${res.status} (${pin.url})`);
  const buf = Buffer.from(await res.arrayBuffer());
  const actual = createHash('sha256').update(buf).digest('hex');
  if (actual !== pin.sha256) {
    throw new Error(`embed-portable-node: downloaded archive SHA-256 mismatch (expected ${pin.sha256}, got ${actual})`);
  }
  writeFileSync(`${zipPath}.partial`, buf);
  renameSync(`${zipPath}.partial`, zipPath);
  return zipPath;
}

export async function embedPortableNode({ force = false } = {}) {
  const pin = readNodePin();
  const destDir = path.join(root, 'runtime', 'node');
  const destExe = path.join(destDir, 'node.exe');
  const npmCli = path.join(destDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!force && nodeVersionOf(destExe) === pin.version && existsSync(npmCli)) {
    console.log(`embed-portable-node OK -> ${destExe} (pinned ${pin.version} + npm, unchanged)`);
    return { pin, destDir, reused: true };
  }
  const zipPath = await ensureArchive(pin);
  const temp = mkdtempSync(path.join(os.tmpdir(), 'my-agent-node-embed-'));
  try {
    const tar = spawnSync(tarExe(), ['-xf', zipPath, '-C', temp], { encoding: 'utf8' });
    if (tar.status !== 0) throw new Error(`embed-portable-node: tar extract failed: ${tar.stderr || tar.stdout}`);
    const inner = readdirSync(temp).map((n) => path.join(temp, n)).find((p) => statSync(p).isDirectory());
    if (!inner || nodeVersionOf(path.join(inner, 'node.exe')) !== pin.version) {
      throw new Error(`embed-portable-node: archive layout/version invalid (expected ${pin.version})`);
    }
    if (!existsSync(path.join(inner, 'node_modules', 'npm', 'bin', 'npm-cli.js'))) {
      throw new Error('embed-portable-node: official archive is missing npm (node_modules/npm/bin/npm-cli.js)');
    }
    const staging = `${destDir}.installing`;
    rmSync(staging, { recursive: true, force: true });
    cpSync(inner, staging, { recursive: true });
    writeFileSync(path.join(staging, 'node.version.txt'), `v${pin.version}\nwin-x64\nsha256=${pin.sha256}\n`, 'utf8');
    rmSync(destDir, { recursive: true, force: true });
    renameSync(staging, destDir);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  const version = nodeVersionOf(destExe);
  if (version !== pin.version || !existsSync(npmCli)) {
    throw new Error(`embed-portable-node: embedded runtime failed verification (node=${version}, npm-cli=${existsSync(npmCli)})`);
  }
  const mb = (statSync(destExe).size / (1024 * 1024)).toFixed(1);
  console.log(`embed-portable-node OK -> ${destExe} (${mb} MB) pinned v${pin.version} + npm`);
  return { pin, destDir, reused: false };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  embedPortableNode({ force: process.argv.includes('--force') }).catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
  });
}
