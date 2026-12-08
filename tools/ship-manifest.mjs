// Release payload allowlist shared by publish.mjs (install zip), publish-delta.mjs
// (update zip) and their verifiers. The rules live in tools/ship-manifest.json.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isInstallZipDevelopmentPath } from './install-zip-development-paths.mjs';

export const SHIP_MANIFEST_REL = 'tools/ship-manifest.json';
export const SHIP_KINDS = ['install', 'delta'];
const SCHEMA = 'my-agent-ship-manifest/v1';

export const toPosix = (rel) => String(rel).replaceAll('\\', '/').replace(/^\.\/+/, '').replace(/\/+$/, '');

function assertKind(kind) {
  if (!SHIP_KINDS.includes(kind)) throw new Error(`ship-manifest: unknown payload kind ${kind}`);
}

export function loadShipManifest(root, rel = SHIP_MANIFEST_REL) {
  const file = path.join(root, rel);
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  if (doc.schema !== SCHEMA) throw new Error(`ship-manifest: ${rel} schema must be ${SCHEMA}`);
  for (const kind of SHIP_KINDS) {
    const section = doc[kind];
    if (!section || !Array.isArray(section.copy) || !Array.isArray(section.generated)) {
      throw new Error(`ship-manifest: ${kind}.copy and ${kind}.generated must be arrays`);
    }
    for (const entry of section.copy) {
      if (!entry || typeof entry.path !== 'string' || !entry.path.trim() || typeof entry.required !== 'boolean') {
        throw new Error(`ship-manifest: ${kind}.copy entries need {path, required}`);
      }
      if (entry.path.includes('*') || entry.path.includes('..') || path.isAbsolute(entry.path)) {
        throw new Error(`ship-manifest: ${kind}.copy path must be a plain relative path: ${entry.path}`);
      }
    }
  }
  if (!Array.isArray(doc.forbidden)) throw new Error('ship-manifest: forbidden must be an array');
  return doc;
}

const segmentRegexCache = new Map();
function segmentRegex(seg) {
  let re = segmentRegexCache.get(seg);
  if (!re) {
    const body = seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
    re = new RegExp(`^${body}$`, 'i');
    segmentRegexCache.set(seg, re);
  }
  return re;
}

/** True when `rel` is the pattern path itself or lies under it. `*` = within one segment, `**` = any depth. */
export function pathMatchesPattern(rel, pattern) {
  const r = toPosix(rel).split('/').filter(Boolean);
  const p = toPosix(pattern).split('/').filter(Boolean);
  const match = (ri, pi) => {
    if (pi === p.length) return true;
    if (p[pi] === '**') {
      for (let k = ri; k <= r.length; k += 1) if (match(k, pi + 1)) return true;
      return false;
    }
    if (ri >= r.length) return false;
    return segmentRegex(p[pi]).test(r[ri]) && match(ri + 1, pi + 1);
  };
  return match(0, 0);
}

export function isAlwaysSkipped(rel, manifest) {
  const norm = toPosix(rel);
  if (isInstallZipDevelopmentPath(norm)) return true;
  const segments = new Set((manifest.always_skip?.segments ?? []).map((s) => s.toLowerCase()));
  if (norm.split('/').some((seg) => segments.has(seg.toLowerCase()))) return true;
  const lower = norm.toLowerCase();
  return (manifest.always_skip?.extensions ?? []).some((ext) => lower.endsWith(ext.toLowerCase()));
}

/** Returns the forbidden rule that `rel` hits, or null. */
export function forbiddenReason(rel, manifest, kind) {
  assertKind(kind);
  const norm = toPosix(rel);
  if (isInstallZipDevelopmentPath(norm)) return 'developer-only path';
  for (const pattern of [...manifest.forbidden, ...(manifest[kind].forbidden ?? [])]) {
    if (pathMatchesPattern(norm, pattern)) return pattern;
  }
  return null;
}

function underEntry(rel, entryPath) {
  const norm = toPosix(rel).toLowerCase();
  const base = toPosix(entryPath).toLowerCase();
  return norm === base || norm.startsWith(`${base}/`);
}

/** Allowed = under a copy or generated entry, and not forbidden. */
export function shipPathDecision(rel, manifest, kind) {
  assertKind(kind);
  const norm = toPosix(rel);
  const forbidden = forbiddenReason(norm, manifest, kind);
  if (forbidden) return { allowed: false, reason: `forbidden (${forbidden})` };
  const section = manifest[kind];
  if (section.copy.some((entry) => underEntry(norm, entry.path))) return { allowed: true, source: 'copy' };
  if (section.generated.some((entry) => underEntry(norm, entry))) return { allowed: true, source: 'generated' };
  return { allowed: false, reason: 'not in allowlist' };
}

/** Whether publish would copy this repository-relative source path. */
export function shouldShipSource(rel, manifest, kind) {
  if (isAlwaysSkipped(rel, manifest)) return false;
  const decision = shipPathDecision(rel, manifest, kind);
  return decision.allowed && decision.source === 'copy';
}

function walkFiles(dir, base = '') {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = base ? `${base}/${name}` : name;
    if (statSync(full).isDirectory()) out.push(...walkFiles(full, rel));
    else out.push(rel);
  }
  return out;
}

/** Repository files each copy entry contributes (after skip/forbidden rules). */
export function collectCopyFiles(root, manifest, kind) {
  assertKind(kind);
  const files = [];
  const missingRequired = [];
  const missingOptional = [];
  const conflicts = [];
  for (const entry of manifest[kind].copy) {
    const rel = toPosix(entry.path);
    const full = path.join(root, ...rel.split('/'));
    const forbidden = forbiddenReason(rel, manifest, kind);
    if (forbidden) {
      conflicts.push(`${rel} is listed in ${kind}.copy but matches forbidden rule ${forbidden}`);
      continue;
    }
    if (!existsSync(full)) {
      (entry.required ? missingRequired : missingOptional).push(rel);
      continue;
    }
    const candidates = statSync(full).isDirectory() ? walkFiles(full).map((sub) => `${rel}/${sub}`) : [rel];
    let kept = 0;
    for (const candidate of candidates) {
      if (isAlwaysSkipped(candidate, manifest) || forbiddenReason(candidate, manifest, kind)) continue;
      files.push(candidate);
      kept += 1;
    }
    if (!kept && entry.required) missingRequired.push(`${rel} (no shippable files)`);
  }
  return { files: [...new Set(files)].sort(), missingRequired, missingOptional, conflicts };
}

export function copyShipFiles(root, destDir, manifest, kind) {
  const result = collectCopyFiles(root, manifest, kind);
  if (result.conflicts.length || result.missingRequired.length) return { ...result, ok: false };
  for (const rel of result.files) {
    const dst = path.join(destDir, ...rel.split('/'));
    mkdirSync(path.dirname(dst), { recursive: true });
    cpSync(path.join(root, ...rel.split('/')), dst);
  }
  return { ...result, ok: true };
}

/** Every file in a staged payload must be allowlisted and not forbidden. */
export function auditShipTree(dir, manifest, kind) {
  const problems = [];
  const files = walkFiles(dir);
  for (const rel of files) {
    const decision = shipPathDecision(rel, manifest, kind);
    if (!decision.allowed) problems.push({ rel, reason: decision.reason });
  }
  return { files: files.length, problems };
}

/** Final archive inventory check. Install zips hold zip_root files + app/<allowlisted>. */
export function auditZipEntries(entries, manifest, kind) {
  const problems = [];
  let files = 0;
  const zipRoot = new Set((manifest.install.zip_root ?? []).map((x) => x.toLowerCase()));
  for (const raw of entries) {
    const entry = toPosix(raw);
    if (!entry || raw.endsWith('/') || raw.endsWith('\\')) continue;
    files += 1;
    if (kind === 'install') {
      if (zipRoot.has(entry.toLowerCase())) continue;
      if (!entry.toLowerCase().startsWith('app/')) {
        problems.push({ rel: entry, reason: 'outside install.bat/app layout' });
        continue;
      }
      const decision = shipPathDecision(entry.slice(4), manifest, kind);
      if (!decision.allowed) problems.push({ rel: entry, reason: decision.reason });
    } else {
      const decision = shipPathDecision(entry, manifest, kind);
      if (!decision.allowed) problems.push({ rel: entry, reason: decision.reason });
    }
  }
  return { files, problems };
}

export function listZipEntries(zipPath) {
  const quoted = path.resolve(zipPath).replaceAll("'", "''");
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-Command',
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;Add-Type -AssemblyName System.IO.Compression.FileSystem;"
      + `$z=[IO.Compression.ZipFile]::OpenRead('${quoted}');try{$z.Entries|ForEach-Object{$_.FullName}}finally{$z.Dispose()}`,
  ], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`cannot read zip ${zipPath}: ${result.stderr || result.stdout}`);
  return result.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
}

const TEXT_EXT = /\.(?:js|mjs|cjs|ts|json|md|txt|ps1|psm1|bat|cmd|html?|css|ya?ml|xml|ini|cfg|config|env|pem|key|toml|py|csv)$/i;
const SECRET_PATTERNS = [
  // Body may follow real newlines or JSON-escaped ones (\n, \r\n).
  { kind: 'private-key', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----(?:\s|\\[rn])*[A-Za-z0-9+/=]{40,}/g },
  { kind: 'api-key-sk', re: /\bsk-(?:proj-|or-v1-|ant-[a-z0-9]+-)?[A-Za-z0-9_-]{32,}/g, digits: 4 },
  { kind: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})/g },
  { kind: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{20,}/g },
];

/** Secret-shaped strings in text. Samples are truncated so a real key is never echoed. */
export function scanTextForSecrets(text) {
  const hits = [];
  for (const { kind, re, digits } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      if (digits && (m[0].match(/\d/g)?.length ?? 0) < digits) continue;
      hits.push({ kind, sample: `${m[0].slice(0, 8)}…` });
    }
  }
  return hits;
}

export function scanTreeForSecrets(dir, { maxBytes = 8 * 1024 * 1024 } = {}) {
  const hits = [];
  for (const rel of walkFiles(dir)) {
    if (!TEXT_EXT.test(rel)) continue;
    const full = path.join(dir, ...rel.split('/'));
    if (statSync(full).size > maxBytes) continue;
    for (const hit of scanTextForSecrets(readFileSync(full, 'utf8'))) hits.push({ rel, ...hit });
  }
  return hits;
}

/** Previous artifact from a LATEST_*.txt pointer, if it is a different existing file. */
export function previousArtifact(pointerFile, currentZip) {
  if (!existsSync(pointerFile)) return null;
  const prev = readFileSync(pointerFile, 'utf8').trim();
  if (!prev || !existsSync(prev)) return null;
  if (currentZip && path.resolve(prev).toLowerCase() === path.resolve(currentZip).toLowerCase()) return null;
  return prev;
}

export const SIZE_GROWTH_LIMIT = 1.25;

export function checkSizeGrowth(currentZip, previousZip, limit = SIZE_GROWTH_LIMIT) {
  if (!previousZip || !existsSync(previousZip)) return { ok: true, skipped: true };
  const current = statSync(currentZip).size;
  const previous = statSync(previousZip).size;
  const ratio = previous > 0 ? current / previous : 1;
  const allow = process.env.MY_AGENT_ALLOW_PAYLOAD_GROWTH === '1';
  return { ok: ratio <= limit || allow, ratio, current, previous, limit, overridden: ratio > limit && allow };
}

/**
 * Full release gate for one payload: staged tree allowlist + secrets, final zip
 * inventory, and size growth vs. the previous artifact. Returns error strings.
 */
export function verifyShipArtifact({ root, kind, stageDir, zipPath, previousZip, manifest }) {
  const doc = manifest ?? loadShipManifest(root);
  const errors = [];
  const notes = [];
  if (stageDir) {
    const tree = auditShipTree(stageDir, doc, kind);
    for (const p of tree.problems.slice(0, 40)) errors.push(`stage file not allowed: ${p.rel} — ${p.reason}`);
    if (tree.problems.length > 40) errors.push(`… and ${tree.problems.length - 40} more stage files not allowed`);
    for (const hit of scanTreeForSecrets(stageDir)) errors.push(`secret-like text in ${hit.rel}: ${hit.kind} ${hit.sample}`);
    notes.push(`stage files: ${tree.files}`);
  }
  if (zipPath) {
    const zip = auditZipEntries(listZipEntries(zipPath), doc, kind);
    for (const p of zip.problems.slice(0, 40)) errors.push(`zip entry not allowed: ${p.rel} — ${p.reason}`);
    if (zip.problems.length > 40) errors.push(`… and ${zip.problems.length - 40} more zip entries not allowed`);
    notes.push(`zip files: ${zip.files}`);
    const growth = checkSizeGrowth(zipPath, previousZip);
    if (!growth.skipped) {
      const pct = `${Math.round((growth.ratio - 1) * 100)}%`;
      if (!growth.ok) {
        errors.push(`zip grew ${pct} vs previous ${path.basename(previousZip)} (limit +${Math.round((growth.limit - 1) * 100)}%; set MY_AGENT_ALLOW_PAYLOAD_GROWTH=1 after review)`);
      } else {
        notes.push(`size vs previous ${path.basename(previousZip)}: ${pct}${growth.overridden ? ' (growth override)' : ''}`);
      }
    }
  }
  return { errors, notes };
}
