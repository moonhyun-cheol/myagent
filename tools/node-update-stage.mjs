/**
 * Stage the pinned Node.js for a core (delta) update.
 *
 * Every installed updater refuses update paths under runtime/ (protected root), so the
 * pinned runtime rides in bin/node-update: node.exe + the other top-level files of
 * runtime/node, and npm's deep node_modules as ONE tar (+ <tar>.json with sha256 and
 * file count, same format as the install ZIP). The shell (NodeRuntimeUpdate.cs) swaps it
 * into runtime/node before it starts node.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const NODE_UPDATE_DIR = 'bin/node-update';
// The tree lands in runtime/node.next/node_modules first; keep the same budget as the
// install ZIP (publish.mjs MAX_BUNDLE_REL_PATH) plus the 5 extra characters of ".next".
const MAX_REL_PATH = 165;

function listFilesRel(dir, base = '') {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = base ? `${base}/${name}` : name;
    if (statSync(full).isDirectory()) out.push(...listFilesRel(full, rel));
    else out.push(rel);
  }
  return out;
}

function tarExe() {
  const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return existsSync(sys) ? sys : 'tar';
}

/** Returns { ok, reason?, version, files, tarFiles }. */
export function stageNodeUpdate(root, stageDir) {
  const catalog = JSON.parse(readFileSync(path.join(root, 'core', 'config', 'defaults', 'optional-runtimes.json'), 'utf8'));
  const pin = String(catalog?.node?.pin?.version ?? '');
  if (!pin) return { ok: false, reason: 'node.pin.version missing in optional-runtimes.json' };
  const nodeSrc = path.join(root, 'runtime', 'node');
  const nodeExe = path.join(nodeSrc, 'node.exe');
  const probe = spawnSync(nodeExe, ['-p', 'process.versions.node'], { encoding: 'utf8' });
  const embedded = probe.status === 0 ? String(probe.stdout).trim() : `(failed: ${probe.stderr || probe.error?.message})`;
  if (embedded !== pin) return { ok: false, reason: `runtime/node/node.exe is ${embedded}, pin is ${pin}` };
  const modulesSrc = path.join(nodeSrc, 'node_modules');
  if (!existsSync(path.join(modulesSrc, 'npm', 'bin', 'npm-cli.js'))) {
    return { ok: false, reason: 'runtime/node/node_modules/npm/bin/npm-cli.js missing' };
  }

  const dest = path.join(stageDir, ...NODE_UPDATE_DIR.split('/'));
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const copied = [];
  for (const name of readdirSync(nodeSrc)) {
    if (name === 'node_modules') continue;
    const from = path.join(nodeSrc, name);
    // NodeRuntimeUpdate copies top-level files only; the official zip has no other folders.
    if (statSync(from).isDirectory()) return { ok: false, reason: `unexpected folder runtime/node/${name}` };
    cpSync(from, path.join(dest, name));
    copied.push(name);
  }

  const files = listFilesRel(modulesSrc);
  const longest = files.reduce((a, rel) => {
    const full = `runtime/node.next/node_modules/${rel}`;
    return full.length > a.length ? full : a;
  }, '');
  if (longest.length > MAX_REL_PATH) return { ok: false, reason: `npm path too long (${longest.length} > ${MAX_REL_PATH}): ${longest}` };
  const tarPath = path.join(dest, 'node_modules.tar');
  const tar = spawnSync(tarExe(), ['-cf', tarPath, '-C', modulesSrc, '.'], { encoding: 'utf8' });
  if (tar.status !== 0 || !existsSync(tarPath)) return { ok: false, reason: `tar pack failed: ${tar.stderr || tar.stdout}` };
  const sha256 = createHash('sha256').update(readFileSync(tarPath)).digest('hex');
  const doc = { schema: 1, sha256, files: files.length, max_rel_path: longest.length, install_prefix: 'runtime/node/node_modules' };
  writeFileSync(`${tarPath}.json`, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  return { ok: true, version: pin, files: copied, tarFiles: files.length };
}
