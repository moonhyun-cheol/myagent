#!/usr/bin/env node
/**
 * Turn-context size guard (token reduction 2nd pass).
 * Every turn context is replayed verbatim with every later question, so its size is paid
 * again on each following request. Checks the compact TODO ledger render, the replay cap,
 * the evidence index cap, the AGENTS.md digest, memory caps, and the lazy-MCP origin label.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = (p) => pathToFileURL(path.join(root, 'core', 'dist', p)).href;
const { formatTodoLedgerTurnNote, openTodoItems } = await import(dist('agent/agent-todo-ledger.js'));
const { saveTurnContextRecord, loadTurnContextRecords, MAX_REPLAY_CONTEXT_CHARS } = await import(dist('agent/agent-turn-context-store.js'));
const { formatPriorEvidenceTurnNote } = await import(dist('agent/agent-evidence-store.js'));
const { digestMarkdownMemory, loadAgentsMd } = await import(dist('agent/agent-product-memory.js'));
const { wrapUntrustedToolOutput, rememberUserMcpServerIds } = await import(dist('agent/untrusted-content.js'));
const { formatConversationImageCatalogNote } = await import(dist('agent/conversation-image-catalog.js'));
const { executeAgentTool, normalizeToolCall } = await import(dist('agent/tools.js'));

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`ok  ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}: ${e.message}`); }
}

// A long session ledger: 26 done items with evidence, 4 open ones.
const ev = (n) => `ev_7bac8b9c-a217-4ac8-9823-c49e04aa37a7_${n}`;
const ledger = {
  version: 1,
  todos: [
    ...Array.from({ length: 26 }, (_, i) => ({
      id: `D-${i + 1}`, text: `완료된 단계 ${i + 1}: 기준 시험과 변경 전 수치를 기록하고 커밋까지 마침`, status: 'done',
      evidenceRefs: [ev(i), ev(i + 100)], authoredBy: 'model',
    })),
    { id: 'O-1', text: '열린 작업 하나', status: 'doing', evidenceRefs: [ev(900)], authoredBy: 'model', nextAction: '시험 실행' },
    { id: 'O-2', text: '대기 작업', status: 'pending', evidenceRefs: [], authoredBy: 'model' },
    { id: 'O-3', text: '막힌 작업', status: 'blocked', evidenceRefs: [], authoredBy: 'model', acceptance: '승인 후' },
    { id: 'O-4', text: '다음 계획', status: 'pending', evidenceRefs: [], authoredBy: 'model' },
  ],
  retainEvidence: [
    { evidenceId: ev(1), form: 'digest', todoId: 'D-1', reason: 'old' },
    { evidenceId: ev(900), form: 'exact', todoId: 'O-1', reason: 'baseline' },
  ],
  workingNotes: [
    { text: 'done note', supports: ['D-2'], todoId: 'D-2' },
    { text: '열린 작업 메모', supports: ['O-1'], todoId: 'O-1' },
  ],
  updatedAt: '2026-12-08T00:00:00.000Z',
};

check('compact ledger keeps open items in full and done ids only', () => {
  const before = ['### TODO ledger (turn start)', JSON.stringify(ledger)].join('\n').length;
  const note = formatTodoLedgerTurnNote(ledger);
  console.log(`    ledger note: ${before} → ${note.length} chars (${Math.round(100 * note.length / before)}%)`);
  assert.ok(note.length < before * 0.35, `expected <35% of the JSON form, got ${note.length}/${before}`);
  assert.match(note, /^### TODO ledger \(turn start\)/);
  assert.match(note, /Open \(4\):/);
  assert.match(note, /\[doing\] O-1: 열린 작업 하나 \| next: 시험 실행 \| evidence: ev_7bac8b9c-a217-4ac8-9823-c49e04aa37a7_900/);
  assert.match(note, /\[blocked\] O-3: 막힌 작업 \| acceptance: 승인 후/);
  assert.match(note, /Done \(26\): D-1, D-2, .*D-26/);
  assert.doesNotMatch(note, /완료된 단계/, 'done item text is not replayed');
  assert.match(note, /열린 작업 메모/);
  assert.doesNotMatch(note, /done note/);
  assert.match(note, /2 notes\/retain hints of done items not shown/);
  assert.equal(note, formatTodoLedgerTurnNote(ledger), 'deterministic');
  assert.deepEqual(openTodoItems(ledger).map((t) => t.id), ['O-1', 'O-2', 'O-3', 'O-4']);
});

check('empty ledger still renders its header', () => {
  const note = formatTodoLedgerTurnNote({ version: 1, todos: [], retainEvidence: [], workingNotes: [], updatedAt: 'x' });
  assert.match(note, /TODO ledger \(turn start\)/);
  assert.equal(formatTodoLedgerTurnNote(null), '');
});

check('replay store skips contexts over the cap', () => {
  assert.equal(MAX_REPLAY_CONTEXT_CHARS, 16_000);
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'turnctx-'));
  try {
    saveTurnContextRecord(tmp, 's1', { key: 'a', context: 'x'.repeat(15_000), user: 'u' });
    saveTurnContextRecord(tmp, 's1', { key: 'b', context: 'y'.repeat(17_000), user: 'u' });
    const recs = loadTurnContextRecords(tmp, 's1');
    assert.ok(recs.has('a'));
    assert.ok(!recs.has('b'), 'oversized context is not replayed');
    saveTurnContextRecord(tmp, 's1', { key: 'b', context: 'z'.repeat(MAX_REPLAY_CONTEXT_CHARS), user: 'other' });
    saveTurnContextRecord(tmp, 's1', { key: 'a', context: 'y'.repeat(MAX_REPLAY_CONTEXT_CHARS + 1), user: 'new' });
    const retried = loadTurnContextRecords(tmp, 's1');
    assert.ok(!retried.has('a'), 'oversized retry must not replay stale context and user text');
    assert.equal(retried.get('b')?.user, 'other');
    saveTurnContextRecord(tmp, 's1', { key: 'a', context: 'current', user: 'new' });
    assert.equal(loadTurnContextRecords(tmp, 's1').get('a')?.context, 'current');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

check('evidence index lists the newest 8', () => {
  const rec = (n) => ({
    version: 1, evidenceId: `ev_r_${n}`, runId: 'r', tool: 'read_file', args: { path: `src/f${n}.ts` },
    source: { path: `src/f${n}.ts`, kind: 'workspace_file' }, complete: true, fingerprint: 'x', ok: true,
    at: `2026-01-01T00:00:${String(n).padStart(2, '0')}.000Z`, bytes: 1, bodyFile: 'b', observedByModel: true,
  });
  const note = formatPriorEvidenceTurnNote(Array.from({ length: 20 }, (_, i) => rec(i + 1)));
  assert.equal(note.split('\n').filter((l) => l.startsWith('- ')).length, 8);
  assert.match(note, /ev_r_20/);
  assert.doesNotMatch(note, /ev_r_12 /);
});

check('image catalog note is short but keeps the contract', () => {
  const note = formatConversationImageCatalogNote([{ attachment_id: 'img-1', message_index: 3, role: 'user', filename: 'a.png', mime: 'image/png' }]);
  const header = note.split('\n').filter((l) => !l.startsWith('- ')).join('\n');
  assert.ok(header.length < 450, `instruction text ${header.length} chars`);
  for (const phrase of ['metadata only', 'conversation_image_get', 'BEFORE answering', 'No automatic reattachment', 'keyword matching']) {
    assert.ok(note.includes(phrase), phrase);
  }
});

check('AGENTS.md digest keeps every section within the budget', () => {
  const raw = readFileSync(path.join(root, 'AGENTS.md'), 'utf8').trim();
  const digest = loadAgentsMd(root);
  console.log(`    AGENTS.md: ${raw.length} → ${digest.length} chars`);
  assert.ok(digest.length <= 7_500, `digest ${digest.length}`);
  const headings = raw.split(/\r?\n/).filter((l) => /^#{1,3} /.test(l));
  for (const h of headings) assert.ok(digest.includes(h), `heading kept: ${h}`);
  assert.match(digest, /요약본 — 원문 \d+자/);
  const rules = raw.split('## Hard rules')[1].split(/\n## /)[0].trim().replaceAll('\r', '');
  assert.ok(digest.includes(rules));
  const mandatory = '## 필수 규정\n' + '가'.repeat(300) + ' 끝 조건';
  const indexed = digestMarkdownMemory('## 참고\n' + 'x'.repeat(3000) + '\n' + mandatory, 500);
  assert.ok(indexed.includes(mandatory) && indexed.includes('L1-2') && indexed.length <= 500);
  assert.match(digestMarkdownMemory(mandatory, 170), /필수 규정 L1-2/);
  // Short files are returned as-is.
  assert.equal(digestMarkdownMemory('# t\nshort', 6_000), '# t\nshort');
  // Over-budget digests cut whole lines and keep the footer.
  const long = Array.from({ length: 400 }, (_, i) => `- line ${i} ${'y'.repeat(60)}`).join('\n');
  const cut = digestMarkdownMemory(long, 2_000);
  assert.ok(cut.length <= 2_000, `cut ${cut.length}`);
  assert.match(cut, /\n…\n\(AGENTS\.md 요약본/);
});

check('lazy MCP helper results name the server', () => {
  rememberUserMcpServerIds(['rea']);
  const schema = wrapUntrustedToolOutput('mcp_tool_schema', '{}', { tool: 'mcp_rea_batch_decompile' });
  assert.match(schema, /사용자 MCP 서버\(rea\)에서 가져온 데이터/);
  const find = wrapUntrustedToolOutput('mcp_find_tools', '[]', { query: 'x', server: 'rea' });
  assert.match(find, /사용자 MCP 서버\(rea\)/);
  const all = wrapUntrustedToolOutput('mcp_find_tools', '[]', { query: 'x' });
  assert.match(all, /\[사용자 MCP 서버에서 가져온 데이터/);
  assert.doesNotMatch(all + schema + find, /\(\?\)/);
});

check('memory prompt fits a full project scope', () => {
  // N6: the limits live in the prompt fragment ledger.
  const src = readFileSync(path.join(root, 'core', 'src', 'agent', 'prompt-ledger.ts'), 'utf8');
  assert.match(src, /id: 'user_memory',[^}]*limit: 9_000/);
  assert.match(src, /id: 'user_memory_section',[^}]*limit: 6_000/);
});

// Closing a task names the TODOs that are still open (they are not auto-closed).
{
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'turnctx-task-'));
  const call = async (name, args) => {
    const res = await executeAgentTool(tmp, normalizeToolCall({ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }), {}, { cqrRoot: tmp, sessionId: 's-task' });
    return res.output;
  };
  try {
    await call('active_task', { action: 'set', objective: 'o', acceptance: 'a' });
    await call('todo_update', { todos: [{ id: 'A', text: 'open one', status: 'doing', evidenceRefs: [] }, { id: 'B', text: 'closed', status: 'done', evidenceRefs: [] }], retainEvidence: [], workingNotes: [] });
    const out = JSON.parse(await call('active_task', { action: 'cancel', reason: 'user changed direction' }));
    check('active_task close lists open TODOs', () => {
      assert.equal(out.ok, true);
      assert.deepEqual(out.openTodos, ['A (doing)']);
      assert.match(out.todoNote, /todo_update/);
      assert.match(out.todoNote, /only for changed items/);
    });
    await call('active_task', { action: 'set', objective: 'second', acceptance: 'checked' });
    await call('todo_update', { todos: [{ id: 'A', text: 'open one', status: 'blocked', evidenceRefs: [] }], retainEvidence: [], workingNotes: [] });
    const blocked = JSON.parse(await call('active_task', { action: 'cancel', reason: 'user redirected' }));
    check('blocked items stay visible without another update request', () => {
      assert.deepEqual(blocked.openTodos, ['A (blocked)']);
      assert.match(blocked.todoNote, /No update needed unless/);
      assert.doesNotMatch(blocked.todoNote, /todo_update/);
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (!existsSync(path.join(root, 'core', 'dist'))) failed++;
if (failed) {
  console.error(`verify-turn-context-size: ${failed} failed`);
  process.exit(1);
}
console.log('verify-turn-context-size: ok');
