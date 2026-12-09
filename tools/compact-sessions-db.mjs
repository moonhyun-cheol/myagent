#!/usr/bin/env node
/**
 * Offline cleanup of a conversation database (N2). Run only while MY Agent is closed.
 *
 *   node tools/compact-sessions-db.mjs --db <root>/data/sessions/sessions.sqlite --confirm
 *
 * 1. refuses while a MY Agent / core process of the same install is running
 * 2. consistent backup (VACUUM INTO + quick_check) → data/sessions/backups/sessions-before-compact-<time>.sqlite
 * 3. clips stored tool-activity output to the live per-row cap (same rule as 「실행 기록 정리」)
 * 3b. drops replay chains (responses_states) that hold inline images (I-3); the next question
 *     rebuilds them anyway, so only dead weight is removed
 * 4. VACUUM (returns free pages to the disk) + quick_check
 * Prints one JSON summary line last. Without --confirm it only reports what would change.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { compactMessageBody, dropReplayImages } = await import(new URL('../core/dist/sessions/session-compaction.js', import.meta.url));
const { SESSION_LIMITS } = await import(new URL('../core/dist/runtime/limits-ledger.js', import.meta.url));

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const confirm = args.includes('--confirm');
const dbPath = path.resolve(opt('--db') ?? path.join(repo, 'data', 'sessions', 'sessions.sqlite'));
const limit = SESSION_LIMITS.toolActivityOutputChars;
const installRoot = path.resolve(path.dirname(dbPath), '..', '..');

function fail(code, message) {
  console.error(message);
  console.log(JSON.stringify({ ok: false, error: code, message }));
  process.exit(2);
}

/** MY Agent / core processes whose command line points into this install. */
function runningProcesses() {
  if (process.platform !== 'win32') return [];
  const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe' OR Name='MYAgent.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.ExecutablePath)`t$($_.CommandLine)\" }"],
  { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  if (ps.status !== 0) fail('PROCESS_CHECK_FAILED', `실행 중인 MY Agent를 확인하지 못했습니다: ${ps.stderr || ps.error}`);
  const needle = installRoot.toLowerCase();
  return ps.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.split('\t'))
    .filter(([pid, exe = '', cmd = '']) => Number(pid) !== process.pid
      && (exe.toLowerCase().startsWith(needle + path.sep) || cmd.toLowerCase().includes(needle + path.sep)))
    .map(([pid, exe]) => ({ pid: Number(pid), exe }));
}

const started = performance.now();
try { statSync(dbPath); } catch { fail('DB_NOT_FOUND', `대화 DB가 없습니다: ${dbPath}`); }
const running = runningProcesses();
if (running.length) fail('APP_RUNNING', `MY Agent가 실행 중입니다(pid ${running.map((p) => p.pid).join(', ')}). 앱을 완전히 끈 뒤 다시 실행하세요.`);

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
const fileBefore = statSync(dbPath).size;
const sumMessages = () => Number(db.prepare('SELECT COALESCE(SUM(octet_length(body)), 0) AS n FROM messages').get().n);
const messageBytesBefore = sumMessages();
const candidates = db.prepare('SELECT session_id, seq FROM messages WHERE octet_length(body) > ?').all(limit);

// Plan first (read only), so a dry run reports the same numbers the real run writes.
const plan = [];
for (const { session_id, seq } of candidates) {
  const { body } = db.prepare('SELECT body FROM messages WHERE session_id = ? AND seq = ?').get(session_id, seq);
  const next = compactMessageBody(body, limit);
  if (next) plan.push({ session_id, seq, body: next.body, clipped: next.clipped, saved: Buffer.byteLength(body) - Buffer.byteLength(next.body) });
}
const statePlan = [];
for (const { session_id, lane, body } of db.prepare("SELECT session_id, lane, body FROM responses_states WHERE body LIKE '%input_image%'").all()) {
  let state;
  try { state = JSON.parse(body); } catch { continue; }
  const next = dropReplayImages(state);
  if (next) {
    const text = JSON.stringify(next);
    statePlan.push({ session_id, lane, body: text, saved: Buffer.byteLength(body) - Buffer.byteLength(text) });
  }
}
const summary = {
  ok: true, db: dbPath, dry_run: !confirm,
  file_bytes_before: fileBefore, message_bytes_before: messageBytesBefore,
  changed_rows: plan.length, clipped_outputs: plan.reduce((a, p) => a + p.clipped, 0),
  sessions: [...new Set([...plan, ...statePlan].map((p) => p.session_id))].length,
  saved_message_bytes: plan.reduce((a, p) => a + p.saved, 0),
  replay_states_dropped: statePlan.length,
  saved_replay_bytes: statePlan.reduce((a, p) => a + p.saved, 0),
};
if (!confirm) {
  db.close();
  console.error('--confirm 없이 실행해 확인만 했습니다. 실제 정리는 --confirm을 붙이세요.');
  console.log(JSON.stringify(summary));
  process.exit(3);
}

// Backup (consistent snapshot, verified) before any write.
const backupDir = path.join(path.dirname(dbPath), 'backups');
mkdirSync(backupDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backup = path.join(backupDir, `sessions-before-compact-${stamp}.sqlite`);
const temporary = `${backup}.tmp`;
try {
  db.prepare('VACUUM INTO ?').run(temporary);
  const snap = new DatabaseSync(temporary, { readOnly: true });
  try {
    if (snap.prepare('PRAGMA quick_check').get().quick_check !== 'ok') fail('BACKUP_INTEGRITY_FAILED', '백업 검사에 실패해 정리하지 않았습니다.');
  } finally { snap.close(); }
  renameSync(temporary, backup);
} finally { rmSync(temporary, { force: true }); }

const update = db.prepare('UPDATE messages SET body = ? WHERE session_id = ? AND seq = ?');
const updateState = db.prepare('UPDATE responses_states SET body = ? WHERE session_id = ? AND lane = ?');
db.exec('BEGIN IMMEDIATE');
try {
  for (const p of plan) update.run(p.body, p.session_id, p.seq);
  for (const p of statePlan) updateState.run(p.body, p.session_id, p.lane);
  db.exec('COMMIT');
} catch (error) { db.exec('ROLLBACK'); throw error; }
const vacuumStarted = performance.now();
db.exec('VACUUM');
const vacuumMs = Math.round(performance.now() - vacuumStarted);
db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
const quick = db.prepare('PRAGMA quick_check').get().quick_check;
const messageBytesAfter = sumMessages();
db.close();
console.log(JSON.stringify({ ...summary, backup, message_bytes_after: messageBytesAfter,
  file_bytes_after: statSync(dbPath).size, quick_check: quick, vacuum_ms: vacuumMs,
  ms: Math.round(performance.now() - started) }));
