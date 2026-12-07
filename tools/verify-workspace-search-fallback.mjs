// B15/B16: search without ripgrep — partial token index falls back to a full walk, regex is a
// real regex, invalid patterns error, .tmp-style folders are skipped, and the walk is time-capped.
// Usage: node tools/verify-workspace-search-fallback.mjs   (after tsc)
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Hide ripgrep so the fallback paths run (the product checks `rg --version` once per process).
const sep = process.platform === 'win32' ? ';' : ':';
const rgName = process.platform === 'win32' ? 'rg.exe' : 'rg';
process.env.PATH = (process.env.PATH ?? '').split(sep).filter((d) => d && !existsSync(path.join(d, rgName))).join(sep);
if (process.env.Path !== undefined) process.env.Path = process.env.PATH;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { searchWorkspaceFilesWithStatus, searchWorkspaceFilesAdvanced, invalidateWorkspaceSearchCache, SearchPatternError } =
  await import('../core/dist/agent/workspace-search.js');
const { executeAgentTool } = await import('../core/dist/agent/agent-tool-execute.js');

const base = path.join(root, 'data', '_skill_tool_lab');
mkdirSync(base, { recursive: true });
const ws = mkdtempSync(path.join(base, 'search-fallback-'));
let count = 0;
const pass = (name) => { count++; console.log(`PASS ${name}`); };
try {
  // 30 files x 1,000 indexable lines = 30,000 lines > 20,000 index cap.
  mkdirSync(path.join(ws, 'a_early'));
  for (let f = 0; f < 30; f++) {
    const lines = Array.from({ length: 1000 }, (_, i) => `const filler_${f}_${i} = ${i};`);
    writeFileSync(path.join(ws, 'a_early', `f${String(f).padStart(2, '0')}.ts`), lines.join('\n'));
  }
  mkdirSync(path.join(ws, 'z_late'));
  writeFileSync(path.join(ws, 'z_late', 'late.ts'), 'export function lateOnlyIdentifierXyz() { return 42; }\nconst version = "v12.34";\n');
  for (const dir of ['.tmp', 'node_modules', '.git', 'dist']) {
    mkdirSync(path.join(ws, dir), { recursive: true });
    writeFileSync(path.join(ws, dir, 'hidden.ts'), 'lateOnlyIdentifierXyz in skipped folder 9999\n');
  }
  writeFileSync(path.join(ws, '.env'), 'ENV_VISIBLE_MARKER=1\n');

  invalidateWorkspaceSearchCache();
  const late = searchWorkspaceFilesWithStatus(ws, 'lateOnlyIdentifierXyz', { fillFromWalk: true });
  assert.deepEqual(late.hits.map((h) => h.path), ['z_late/late.ts']);
  assert.equal(late.status.indexPartial, true);
  const hintOnly = searchWorkspaceFilesWithStatus(ws, 'lateOnlyIdentifierXyz', {});
  assert.equal(hintOnly.hits.length, 0);
  assert.equal(hintOnly.status.indexPartial, true);
  const early = searchWorkspaceFilesWithStatus(ws, 'filler_0_1', { fillFromWalk: true, maxHits: 5 });
  assert.equal(early.hits.length, 5);
  assert.deepEqual(early.status, {});
  pass('B15 partial index -> walk fill, flag, hint path unchanged');

  const digits = searchWorkspaceFilesWithStatus(ws, 'v\\d+\\.\\d+', { regex: true });
  assert.deepEqual(digits.hits.map((h) => h.path), ['z_late/late.ts']);
  assert.deepEqual(digits.status, {});
  assert.deepEqual(searchWorkspaceFilesAdvanced(ws, 'LATEONLYIDENTIFIER', { regex: true }).map((h) => h.path), ['z_late/late.ts']);
  assert.equal(searchWorkspaceFilesAdvanced(ws, 'skipped folder', { regex: true }).length, 0);
  assert.equal(searchWorkspaceFilesAdvanced(ws, 'ENV_VISIBLE_MARKER', { regex: true }).length, 1);
  assert.equal(searchWorkspaceFilesAdvanced(ws, 'skipped folder', { regex: true, path: '.tmp' }).length, 1);
  pass('B16 regex semantics, case-insensitive, shared skip table, explicit path');

  assert.throws(() => searchWorkspaceFilesWithStatus(ws, '([', { regex: true }), (e) => e instanceof SearchPatternError && e.code === 'INVALID_REGEX');
  const tool = await executeAgentTool(ws, { id: 'bad-re', type: 'function', function: { name: 'search_files', arguments: JSON.stringify({ query: '([', regex: true }) } });
  const parsed = JSON.parse(tool.output);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, 'INVALID_REGEX');
  pass('invalid regex -> INVALID_REGEX (function and search_files tool)');

  const capped = searchWorkspaceFilesWithStatus(ws, 'zz_no_match_\\d', { regex: true, walkTimeLimitMs: -1 });
  assert.equal(capped.status.walkTimedOut, true);
  const t0 = Date.now();
  const full = searchWorkspaceFilesWithStatus(ws, 'zz_no_match_\\d', { regex: true });
  assert.equal(full.hits.length, 0);
  assert.equal(full.status.walkTimedOut, undefined);
  assert.ok(Date.now() - t0 < 8_000);
  pass('walk time cap flag; complete walk unflagged');

  const plain = await executeAgentTool(ws, { id: 'plain', type: 'function', function: { name: 'search_files', arguments: JSON.stringify({ query: 'v\\d+', regex: true }) } });
  assert.ok(Array.isArray(JSON.parse(plain.output)));
  invalidateWorkspaceSearchCache();
  const partial = await executeAgentTool(ws, { id: 'partial', type: 'function', function: { name: 'search_files', arguments: JSON.stringify({ query: 'lateOnlyIdentifierXyz' }) } });
  const p = JSON.parse(partial.output);
  assert.equal(p.ok, true);
  assert.equal(p.partial, true);
  assert.equal(p.index_partial, true);
  assert.deepEqual(p.hits.map((h) => h.path), ['z_late/late.ts']);
  assert.deepEqual(Object.keys(p.hits[0]).sort(), ['line', 'path', 'score', 'text']);
  pass('search_files output: array when complete, flagged object when partial, hit fields unchanged');
  console.log(`\n${count} workspace-search fallback checks passed`);
} finally {
  rmSync(ws, { recursive: true, force: true });
}
