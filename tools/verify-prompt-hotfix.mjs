#!/usr/bin/env node
// Prompt hotfix contract: "remaining work" must not read as a blocker, a blocked task is
// re-evaluated on a new request, non-file work can be completed, earlier evidence is listed,
// and plain Korean sentence words are not auto-searched.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { buildAgentMessages } = await import('../core/dist/agent/agent-run-helpers.js');
const { formatActiveTaskSystemNote, setSessionActiveTask, loadAgentRunMeta } = await import(
  '../core/dist/agent/agent-run-meta.js'
);
const { formatPriorEvidenceTurnNote } = await import('../core/dist/agent/agent-evidence-store.js');
const { indexQueryCandidatesFromMessage } = await import('../core/dist/agent/agent-workspace-index.js');
const { applyHistoryContextCompress } = await import('../core/dist/chat/history-budget.js');
const { executeAgentTool } = await import('../core/dist/agent/agent-tool-execute.js');
const { TOKEN_EFFICIENCY_PRINCIPLES } = await import('../core/dist/agent/agent-token-efficiency.js');
const guard = await import('../core/dist/agent/tool-loop-guard.js');

const ws = mkdtempSync(path.join(os.tmpdir(), 'my-agent-prompt-hotfix-'));
try {
  // 1) System prompt wording.
  writeFileSync(path.join(ws, 'alpha.ts'), 'export const alpha = 1;\n', 'utf8');
  const system = buildAgentMessages(
    { workspaceRoot: ws, cqrRoot: ws, userMessage: '시작해줘', providerId: 'custom', providerStore: {}, sessionId: 'hotfix' },
    {}, ['read_file', 'run_terminal', 'active_task'], false, null, '', false, false,
  ).filter((m) => m.role === 'system').map((m) => m.content).join('\n');
  assert.match(system, /Remaining work is not a blocker/);
  assert.match(system, /Use active_task block only when the next required step cannot be attempted now/);
  assert.match(system, /resume it with active_task set/);
  assert.match(system, /are not proof of absence/);
  assert.match(system, /evidence stored earlier in this session/);
  assert.doesNotMatch(system, /set\/block before answering|Manager Restart|NEVER invent|without read_file this run/);
  assert.doesNotMatch(TOKEN_EFFICIENCY_PRINCIPLES.join('\n'), /blocker/i, 'keep blocker guidance with active_task only');

  // 2) Tool description + turn note.
  const defs = readFileSync(new URL('../core/src/agent/agent-tool-definitions.ts', import.meta.url), 'utf8');
  assert.match(defs, /Block only when the next step is impossible now, not for remaining work or verification/);
  assert.doesNotMatch(defs, /may be blocked\/deferred|'Current blocker; required for block'/);
  const task = { updatedAt: 'x', status: 'blocked', objective: 'o', acceptance: 'a', blocker: '구현 미완료' };
  assert.match(formatActiveTaskSystemNote(task), /Do not assume the stored blocker is still true/);
  assert.match(formatActiveTaskSystemNote(task), /resume with active_task set/);
  assert.doesNotMatch(formatActiveTaskSystemNote(task), /without another set/);
  assert.match(formatActiveTaskSystemNote({ ...task, status: 'active' }), /without another set/);
  assert.match(defs, /set first alongside independent initial reads/);
  assert.doesNotMatch(formatActiveTaskSystemNote({ ...task, status: 'active', blocker: undefined }), /stored blocker/);

  // 3) Completion: file changes still need a check; non-file work needs reason + real work.
  const call = (args) => ({ id: 'c', type: 'function', function: { name: 'active_task', arguments: JSON.stringify(args) } });
  const run = async (args, evidence) => (await executeAgentTool(ws, call(args), {}, {
    cqrRoot: ws, sessionId: 'hotfix', taskEvidence: { setTask() {}, snapshot: () => evidence },
  })).output;
  const reset = () => setSessionActiveTask(ws, 'hotfix', { updatedAt: 'x', status: 'active', objective: 'o', acceptance: 'a' });
  const status = () => loadAgentRunMeta(ws, 'hotfix').activeTask?.status;

  // New run, same persisted task: no repeat set, no carry-over of proof IDs.
  const { TaskCompletionEvidence } = await import('../core/dist/agent/task-completion-evidence.js');
  const invoke = async (args, taskEvidence) => (await executeAgentTool(ws, call(args), {}, {
    cqrRoot: ws, sessionId: 'hotfix', taskEvidence,
  })).output;
  const first = new TaskCompletionEvidence();
  const read = (ledger, evidenceId) => ledger.observe({ tool: 'read_file', evidenceId, ok: true }, 'a.ts', [], true);
  assert.match(await invoke({ action: 'set', objective: 'inspect', acceptance: 'check source', relation: 'new' }, first), /"ok":true/);
  const workId = loadAgentRunMeta(ws, 'hotfix').activeTask.workId;
  assert.ok(workId);
  read(first, 'ev_initial');
  assert.equal(first.snapshot().witness.evidenceId, 'ev_initial');
  const next = new TaskCompletionEvidence();
  const finish = { action: 'complete', reason: 'source checked' };
  assert.match(await invoke(finish, next), /REQUIRES_EVIDENCE/);
  read(next, 'ev_current');
  assert.match(await invoke(finish, next), /"ok":true/);
  const closed = loadAgentRunMeta(ws, 'hotfix').activeTask;
  assert.equal(closed.workId, workId);
  assert.equal(closed.status, 'done');
  assert.equal(closed.completionEvidence.evidenceId, 'ev_current');

  reset();
  assert.match(await run({ action: 'complete' }, { mutatedPaths: ['a.ts'], acceptanceOk: false, workToolUsed: true }),
    /REQUIRES_VERIFICATION/);
  assert.equal(status(), 'active', 'unverified file change stays active');
  assert.match(await run({ action: 'complete' }, { mutatedPaths: ['a.ts'], witness: { evidenceId: 'ev_file', tool: 'read_file' } }), /"ok":true/);
  assert.equal(status(), 'done');

  reset();
  assert.match(await run({ action: 'complete' }, { mutatedPaths: [], witness: { evidenceId: 'ev_read', tool: 'read_file' } }),
    /REQUIRES_EVIDENCE/, 'no files changed and no reason');
  assert.match(await run({ action: 'complete', reason: '분석 완료' }, { mutatedPaths: [], acceptanceOk: false, workToolUsed: false }),
    /REQUIRES_EVIDENCE/, 'reason alone, with no work in this run');
  assert.equal(status(), 'active');
  assert.match(await run({ action: 'complete', reason: 'run_terminal로 산출물 생성·확인' },
    { mutatedPaths: [], witness: { evidenceId: 'ev_command', tool: 'run_terminal' } }), /"ok":true/);
  assert.equal(status(), 'done', 'non-file work can be completed');

  reset();
  assert.match(await run({ action: 'block' }, { mutatedPaths: [], acceptanceOk: false }), /requires blocker/);
  assert.match(await run({ action: 'block', blocker: '사용자가 승인을 거절함' }, { mutatedPaths: [], acceptanceOk: false }), /"status":"blocked"/);
  assert.match(await run({ action: 'set', objective: 'o', acceptance: 'a' }, { mutatedPaths: [], acceptanceOk: false }),
    /"status":"active"/, 'set resumes a blocked task');
  assert.equal(loadAgentRunMeta(ws, 'hotfix').activeTask?.blocker, undefined, 'resumed task carries no stale blocker');

  // 4) Stored evidence index.
  const rec = (n, extra = {}) => ({
    version: 1, evidenceId: `ev_r_${n}`, runId: 'r', tool: 'read_file', args: { path: `src/f${n}.ts` },
    source: { path: `src/f${n}.ts`, kind: 'workspace_file' }, coverage: { returnedRanges: [{ start: 1, end: 40 }] },
    complete: true, fingerprint: 'x', ok: true, at: `2026-01-01T00:00:${String(n).padStart(2, '0')}.000Z`,
    bytes: 1, bodyFile: 'b', observedByModel: true, ...extra,
  });
  assert.equal(formatPriorEvidenceTurnNote([]), '');
  assert.equal(formatPriorEvidenceTurnNote(undefined), '');
  const note = formatPriorEvidenceTurnNote([
    rec(1), rec(2, { ok: false }), rec(3, { tool: 'active_task', args: {}, source: undefined, coverage: undefined }),
    rec(4, { tool: 'run_terminal', args: { command: 'npm test' }, source: { kind: 'terminal' }, coverage: undefined }),
  ]);
  assert.match(note, /ev_r_1 · read_file · src\/f1\.ts L1-40/);
  assert.match(note, /ev_r_4 · run_terminal · npm test/);
  assert.doesNotMatch(note, /ev_r_2|ev_r_3/, 'failed and bookkeeping records are not listed');
  assert.match(note, /evidence_read/);
  assert.match(note, /Partial index, not a complete activity log\. Open relevant entries via evidence_read/);
  const many = formatPriorEvidenceTurnNote(Array.from({ length: 30 }, (_, i) => rec(i + 1)));
  assert.equal(many.split('\n').filter((l) => l.startsWith('- ')).length, 8, 'index is capped');
  assert.match(many, /ev_r_30/);
  assert.match(many, /22 older entries not listed/);
  assert.equal(many.match(/2026-01-01/g)?.length, 1);
  for (let i = 23; i <= 30; i++) {
    assert.ok(many.includes(`ev_r_${i} · read_file · src/f${i}.ts L1-40 · 00:00:${i}.000Z`));
  }
  const midnight = formatPriorEvidenceTurnNote([rec(1), rec(2, { at: '2026-01-02T00:00:00.001Z' })]);
  assert.ok(midnight.includes(rec(1).at) && midnight.includes('2026-01-02T00:00:00.001Z'));

  // 5) Auto pre-search: plain Korean sentence words are not queries; quoted text and identifiers are.
  assert.deepEqual(indexQueryCandidatesFromMessage('이런거 왜에도 제품으 답변 퀄리티에 영향을 주는 이슈들을 점검해줘'), []);
  assert.ok(indexQueryCandidatesFromMessage('"저장되었습니다" 문구를 바꿔줘').includes('저장되었습니다'));
  assert.ok(indexQueryCandidatesFromMessage('MainWindow.xaml 고쳐줘').some((q) => /MainWindow/.test(q)));
  assert.ok(indexQueryCandidatesFromMessage('MY_AGENT 로그 확인').includes('MY_AGENT'));

  // 6) Short answers stay intact; longer answers share 400 chars between head and tail.
  const hist = [];
  for (let i = 0; i < 10; i++) {
    hist.push({ role: 'user', content: `u${i} ${'질문 '.repeat(100)}` });
    const content = `a${i} ${'가'.repeat(300)}결론표식${i} ${'나'.repeat(300)}끝${i}`;
    hist.push({ role: 'assistant', content: i === 1 ? content.slice(0, 400) : content });
  }
  const folded = applyHistoryContextCompress(hist, { MY_AGENT_HISTORY_KEEP_RECENT: '4', MY_AGENT_HISTORY_COMPRESS_CHARS: '600' });
  assert.match(folded[0].content, /\[history compress · /);
  const answers = folded[0].content.split('\n').filter(line => line.startsWith('- assistant: '))
    .map(line => line.slice('- assistant: '.length));
  assert.equal(answers[0], hist[1].content.slice(0, 237) + ' […] ' + hist[1].content.slice(-158));
  assert.equal(answers[1], hist[3].content, 'all 400 chars survive, including the middle conclusion');
  assert.deepEqual(folded.slice(1), hist.slice(-4));

  // 7) Loop-guard wording: no mutation steering, no internal names in user-facing text.
  const src = readFileSync(new URL('../core/src/agent/tool-loop-guard.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /code-agent를 멈췄|「수정 완료」라고 쓰지 마세요|call edit_file \/ apply_patch \/ write_file now/);
  const userStop = guard.formatConsecutiveFailureStop(6, 6);
  assert.match(userStop, /^중단: /);
  assert.doesNotMatch(userStop, /code-agent|edit_file|apply_patch/);

  console.log('verify-prompt-hotfix: ok');
} finally {
  rmSync(ws, { recursive: true, force: true });
}
