/**
 * N2 — large conversations.
 * - storage size of one conversation is measured cheaply (octet_length, no JSON parse)
 * - a conversation at/over the threshold (limits ledger, 10 MiB) is flagged for the UI
 * - "실행 기록 정리" clips stored tool-activity output to the live per-row cap (200,000 chars),
 *   keeps the newest output, leaves every other field and small rows byte-identical, and is idempotent
 * - routes: GET /sessions/:id/storage, POST /sessions/:id/compact (409 while a run is active)
 * - offline tool: tools/compact-sessions-db.mjs backs up (quick_check), compacts, VACUUMs
 * - UI: banner with 「실행 기록 정리」 and 「새 대화로 이어가기」 driven by the server threshold
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { readRouteSources } from './route-sources.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(repo, rel), 'utf8');
const results = [];
const check = async (id, name, fn) => {
  try { await fn(); results.push({ id, ok: true }); console.log(`ok   ${id} ${name}`); }
  catch (error) { results.push({ id, ok: false }); console.log(`FAIL ${id} ${name}: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`); }
};

const at = '2026-01-01T00:00:00.000Z';
const act = (id, output) => ({ id, tool: 'run_terminal', target: 'echo', state: 'success',
  startedAt: 1, updatedAt: 2, finishedAt: 2, output, truncated: false });
const bigOut = (n) => {
  const line = 'line-abcdefghijklmnopqrstuvwxyz-0123456789\n';
  return line.repeat(Math.ceil(n / line.length)).slice(0, n - 4) + 'TAIL';
};

let ledger = null;
let SessionStore = null;
try { ledger = await import('../core/dist/runtime/limits-ledger.js'); } catch { /* checked below */ }
try { ({ SessionStore } = await import('../core/dist/sessions/session-store.js')); } catch { /* checked below */ }

const root = mkdtempSync(path.join(os.tmpdir(), 'large-conv-'));
const sessionsDir = path.join(root, 'data', 'sessions');
let store = null;

function seed() {
  store = new SessionStore(sessionsDir, root);
  const big = store.ensure('big');
  big.messages.push({ role: 'user', content: 'run it', at, run_id: 'r1' });
  big.messages.push({ role: 'assistant', content: '완료', at, run_id: 'r1', reply_to_run_id: 'r1', reasoning: 'thought',
    tool_activity: [act('a1', bigOut(3_000_000)), act('a2', 'small output'), act('a3', bigOut(250_000))] });
  big.messages.push({ role: 'assistant', content: '두 번째', at, tool_activity: [act('b1', 'ok')] });
  store.save(big);
  const small = store.ensure('small');
  small.messages.push({ role: 'user', content: 'hi', at });
  store.save(small);
}

await check('L1', 'limits ledger: large conversation threshold 10 MiB', () => {
  assert.ok(ledger?.SESSION_LIMITS, 'SESSION_LIMITS missing');
  assert.equal(ledger.SESSION_LIMITS.largeConversationBytes, 10 * 1024 * 1024);
  assert.equal(ledger.SESSION_LIMITS.toolActivityOutputChars, 200_000);
});

await check('L2', 'storageInfo: bytes, largest row, large flag', () => {
  seed();
  assert.equal(typeof store.storageInfo, 'function', 'storageInfo missing');
  const info = store.storageInfo('big');
  const db = new DatabaseSync(path.join(sessionsDir, 'sessions.sqlite'), { readOnly: true });
  const expected = db.prepare("SELECT sum(octet_length(body)) n FROM messages WHERE session_id='big'").get().n;
  db.close();
  assert.equal(info.message_bytes, expected);
  assert.ok(info.bytes >= info.message_bytes);
  assert.ok(info.largest_message_bytes > 3_000_000);
  assert.equal(info.threshold_bytes, 10 * 1024 * 1024);
  assert.equal(info.large, false);
  assert.equal(store.storageInfo('missing'), null);
});

await check('L3', 'compactToolActivity: clips to 200,000, keeps tail, other rows identical', () => {
  assert.equal(typeof store.compactToolActivity, 'function', 'compactToolActivity missing');
  const before = store.load('big');
  const out = store.compactToolActivity('big');
  assert.equal(out.changed_rows, 1);
  assert.equal(out.clipped_outputs, 2);
  assert.ok(out.after_bytes < out.before_bytes / 5, JSON.stringify(out));
  const after = store.load('big');
  const [a1, a2, a3] = after.messages[1].tool_activity;
  for (const row of [a1, a3]) {
    assert.equal(row.truncated, true);
    assert.ok(row.output.endsWith('TAIL'), 'newest output kept');
    assert.match(row.output, /^\[앞부분 [\d,]+자 생략 · 최근 출력만 표시\]\n/);
    assert.ok(row.output.length <= 200_000 + 60);
  }
  assert.deepEqual(a2, before.messages[1].tool_activity[1]);
  assert.equal(after.messages[1].content, '완료');
  assert.equal(after.messages[1].reasoning, 'thought');
  assert.deepEqual(after.messages[0], before.messages[0]);
  assert.deepEqual(after.messages[2], before.messages[2]);
  assert.equal(after.messages.length, 3);
});

await check('L4', 'compact is idempotent and leaves small conversations alone', () => {
  const again = store.compactToolActivity('big');
  assert.equal(again.changed_rows, 0);
  const small = store.compactToolActivity('small');
  assert.equal(small.changed_rows, 0);
  assert.equal(store.compactToolActivity('missing'), null);
});

await check('L5', 'threshold flag flips at 10 MiB', () => {
  const s = store.ensure('huge');
  for (let i = 0; i < 6; i++) {
    s.messages.push({ role: 'assistant', content: `m${i}`, at, tool_activity: [act(`h${i}`, 'x'.repeat(190_000) + '\n'.repeat(1)), act(`k${i}`, bigOut(1_900_000))] });
  }
  store.save(s);
  const info = store.storageInfo('huge');
  assert.ok(info.bytes >= 10 * 1024 * 1024, String(info.bytes));
  assert.equal(info.large, true);
  store.compactToolActivity('huge');
  assert.equal(store.storageInfo('huge').large, false);
});

await check('L6', 'routes: GET storage, POST compact with run-busy 409, recent view carries storage', () => {
  const src = readRouteSources(repo);
  assert.match(src, /\\\/sessions\\\/\(\[\^\/\]\+\)\\\/storage\$/);
  assert.match(src, /\\\/sessions\\\/\(\[\^\/\]\+\)\\\/compact\$/);
  const at = src.indexOf('/compact$/');
  const block = src.slice(at, at + 1200);
  assert.match(block, /activeChatRunInfo\(/);
  assert.match(block, /409/);
  assert.match(block, /assertWritable\(\)/);
  assert.match(src, /storage: sessionStore\.storageInfo\(sid\)/);
});

await check('L7', 'offline tool: refuses without --confirm, backs up, compacts, VACUUMs', () => {
  const tool = path.join(repo, 'tools', 'compact-sessions-db.mjs');
  assert.ok(existsSync(tool), 'tools/compact-sessions-db.mjs missing');
  const dbPath = path.join(sessionsDir, 'sessions.sqlite');
  // fresh oversized rows written the old way (direct SQL, as legacy builds did)
  const db = new DatabaseSync(dbPath);
  const legacy = { role: 'assistant', content: 'legacy', at, tool_activity: [act('z1', bigOut(4_000_000))] };
  db.prepare('INSERT INTO messages(session_id, seq, body) VALUES (?, ?, ?)').run('small', 99, JSON.stringify(legacy));
  db.close();
  const sizeBefore = statSync(dbPath).size;
  const dry = spawnSync(process.execPath, [tool, '--db', dbPath], { encoding: 'utf8' });
  assert.notEqual(dry.status, 0, 'must refuse without --confirm');
  const run = spawnSync(process.execPath, [tool, '--db', dbPath, '--confirm'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const summary = JSON.parse(run.stdout.trim().split('\n').pop());
  assert.ok(summary.backup && existsSync(summary.backup), 'backup file');
  const snap = new DatabaseSync(summary.backup, { readOnly: true });
  assert.equal(snap.prepare("SELECT count(*) n FROM messages WHERE session_id='small' AND seq=99").get().n, 1);
  snap.close();
  assert.ok(summary.changed_rows >= 1, JSON.stringify(summary));
  assert.ok(summary.file_bytes_after < sizeBefore, `${summary.file_bytes_after} < ${sizeBefore}`);
  assert.equal(summary.quick_check, 'ok');
  const check2 = new DatabaseSync(dbPath, { readOnly: true });
  const row = JSON.parse(check2.prepare("SELECT body FROM messages WHERE session_id='small' AND seq=99").get().body);
  check2.close();
  assert.ok(row.tool_activity[0].output.endsWith('TAIL'));
  assert.ok(row.tool_activity[0].output.length <= 200_060);
  assert.ok(readdirSync(path.join(sessionsDir, 'backups')).some((n) => n.startsWith('sessions-before-compact-')));
});

await check('L8', 'UI: banner from server threshold with compact + continue actions', () => {
  const client = read('ui/workspace/src/api/myAgentClient.ts');
  assert.match(client, /\/storage`/);
  assert.match(client, /\/compact`/);
  assert.match(client, /threshold_bytes/);
  const pane = read('ui/workspace/src/components/ChatPane.tsx');
  assert.match(pane, /LargeConversationNotice/);
  const notice = read('ui/workspace/src/components/LargeConversationNotice.tsx');
  assert.match(notice, /실행 기록 정리/);
  assert.match(notice, /새 대화로 이어가기/);
  assert.match(notice, /threshold_bytes/);
  assert.doesNotMatch(notice, /10\s*\*\s*1024\s*\*\s*1024/, 'threshold comes from the server');
  const storeSrc = read('ui/workspace/src/store/workspaceStore.ts');
  assert.match(storeSrc, /conversationSizes/);
  assert.match(storeSrc, /refreshConversationSize/);
});

try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold the WAL briefly */ }
const failed = results.filter((r) => !r.ok);
console.log(`verify-large-conversation: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
