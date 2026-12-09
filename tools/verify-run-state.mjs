#!/usr/bin/env node
/**
 * Redesign step 7 (structured run state for the UI) baseline + regression.
 *  A) Runtime (core/dist): initSse announces `run_state` (running + clock) inside a ChatRun, and a
 *     run stopped by the system (deadline / shutdown) still ends its stream with a terminal
 *     `stopped` event that carries `stop_reason` (the publish gate used to drop it).
 *  B) Core source: continuation notices carry a machine `reason`; the step-budget card carries
 *     `budget_trigger`; the stopped paths use the terminal writer.
 *  C) UI source: no decisions from display text — no '중지됨' model sentinel, no 「한도」 regex on
 *     notice text, no args_preview JSON parse for the budget trigger, no 'MAR ·' status parsing;
 *     the client reads `run_state`, and a stop check that cannot reach the service releases the composer.
 *  D) 7-4: `formatRunRemaining` labels the remaining whole-task time; ChatPane shows it only while running.
 * Collects every failure before exiting.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readRouteSources } from './route-sources.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = (rel) => pathToFileURL(join(root, 'core', 'dist', rel)).href;
const src = (rel) => readFileSync(join(root, rel), 'utf8');

const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) console.log(`ok   ${name}`);
  else { failures.push(name); console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};

// ---------- A) runtime ----------
const chatRuns = await import(dist('chat/chat-runs.js'));
const sse = await import(dist('chat/sse.js'));

function fakeRes() {
  const frames = [];
  return {
    frames,
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    writeHead() { this.headersSent = true; },
    write(chunk) { frames.push(String(chunk)); return true; },
    end() { this.writableEnded = true; },
    on() { return this; },
    events() {
      return frames.join('').split('\n\n')
        .map((b) => b.trim()).filter((b) => b.startsWith('data: '))
        .map((b) => { try { return JSON.parse(b.slice(6)); } catch { return null; } })
        .filter(Boolean);
    },
  };
}

{
  const res = fakeRes();
  const run = chatRuns.beginChatRun('rs-a1', 'rs-run-a1');
  await chatRuns.executeChatRun(run, undefined, async () => { sse.initSse(res); }, () => {});
  sse.sseDone(res);
  const state = res.events().find((e) => e.type === 'run_state');
  check('A1 initSse announces run_state inside a run', Boolean(state), JSON.stringify(res.events().map((e) => e.type)));
  check('A1 run_state carries state/runId/clock',
    state?.state === 'running' && state?.runId === 'rs-run-a1'
      && Number.isFinite(state?.started_at) && Number.isFinite(state?.deadline_at) && state.deadline_at > state.started_at,
    JSON.stringify(state));
}

{
  const res = fakeRes();
  const run = chatRuns.beginChatRun('rs-a2', 'rs-run-a2');
  await chatRuns.executeChatRun(run, undefined, async () => {
    sse.initSse(res);
    chatRuns.cancelChatRun('rs-a2', 'rs-run-a2', 'deadline');
    if (typeof sse.sseStopped === 'function') sse.sseStopped(res, { usage: { input_tokens: 1, output_tokens: 2 } });
    else sse.sseEvent(res, { type: 'stopped' });
    sse.sseDone(res);
  }, () => {});
  const stopped = res.events().find((e) => e.type === 'stopped');
  check('A2 deadline-stopped run still sends a terminal stopped event', Boolean(stopped), JSON.stringify(res.events().map((e) => e.type)));
  check('A2 stopped event names the reason and the run', stopped?.stop_reason === 'deadline' && stopped?.runId === 'rs-run-a2', JSON.stringify(stopped));
  check('A2 system stop carries the reason text', typeof stopped?.partial === 'string' && stopped.partial.length > 0, JSON.stringify(stopped));
}

{
  const res = fakeRes();
  const run = chatRuns.beginChatRun('rs-a3', 'rs-run-a3');
  await chatRuns.executeChatRun(run, undefined, async () => {
    sse.initSse(res);
    chatRuns.cancelChatRun('rs-a3', 'rs-run-a3', 'user');
    if (typeof sse.sseStopped === 'function') sse.sseStopped(res, {});
    // Ordinary events stay gated after a stop.
    sse.sseEvent(res, { type: 'token', text: 'late' });
    sse.sseDone(res);
  }, () => {});
  const events = res.events();
  const stopped = events.find((e) => e.type === 'stopped');
  check('A3 user stop: stopped event with stop_reason=user and no reason text', stopped?.stop_reason === 'user' && !stopped?.partial, JSON.stringify(stopped));
  check('A3 ordinary events stay blocked after a stop', !events.some((e) => e.type === 'token'));
}

// ---------- B) core source ----------
const types = src('core/src/sessions/types.ts');
check('B1 ApplicationNotice has a machine reason', /reason\?:\s*ApplicationNoticeReason/.test(types) && /export type ApplicationNoticeReason/.test(types));

const continuationSites = [];
for (const rel of ['core/src/agent/agent-run-loop.ts', 'core/src/agent/agent-run-step-loop.ts']) {
  const lines = src(rel).split(/\r?\n/);
  lines.forEach((line, i) => {
    if (/kind: 'continuation',/.test(line)) {
      const window = lines.slice(i, i + 4).join('\n');
      continuationSites.push({ at: `${rel.split('/').pop()}:${i + 1}`, ok: /reason:/.test(window) });
    }
  });
}
const missing = continuationSites.filter((s) => !s.ok).map((s) => s.at);
check('B2 every continuation notice sets reason', continuationSites.length >= 5 && missing.length === 0, `sites=${continuationSites.length} missing=${missing.join(',')}`);

const orch = src('core/src/chat/chat-orchestrator.ts');
check('B3 step-budget card carries budget_trigger', /tool: 'step_budget',[\s\S]{0,200}budget_trigger:/.test(orch));
check('B4 orchestrator stopped path uses the terminal writer', /sseStopped\(/.test(orch) && !/sseEvent\(res, \{ type: 'stopped'/.test(orch));
const dispatch = readRouteSources(root);
check('B5 dispatch fallback stopped event uses the terminal writer', /sseStopped\(res,/.test(dispatch) && !/sseEvent\(res, \{ type: 'stopped'/.test(dispatch));

// ---------- C) UI source ----------
const client = src('ui/workspace/src/api/myAgentClient.ts');
const store = src('ui/workspace/src/store/workspaceStore.ts');
const stoppedHandler = client.match(/type === 'stopped'[\s\S]{0,300}/)?.[0] ?? '';
check('C1 no 중지됨 model sentinel', !/'중지됨'/.test(stoppedHandler) && !/info\.model\s*[!=]==\s*'중지됨'/.test(store));
check('C2 chain cap not judged from notice text', !/\/한도\|자동 진행했습니다\//.test(store) && /reason === 'resume_cap'/.test(store));
check('C3 budget trigger not parsed from args_preview', !/JSON\.parse\(String\(evt\.args_preview/.test(client) && /evt\.budget_trigger/.test(client));
check('C4 no MAR status text parsing', !/MAR ·/.test(store));
check('C5 client reads run_state', /type === 'run_state'/.test(client) && /onRunState\?:/.test(client));
check('C6 stop check reports an unreachable service', /onOffline/.test(client) && /onOffline/.test(store));
check('C7 notice reason parsed by the client', /APPLICATION_NOTICE_REASONS/.test(client));

// ---------- D) remaining time (7-4) ----------
{
  const { createRequire } = await import('node:module');
  const ts = createRequire(join(root, 'ui', 'workspace', 'package.json'))('typescript');
  const js = ts.transpileModule(src('ui/workspace/src/lib/runDeadline.ts'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText;
  const { formatRunRemaining } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
  const now = 1_000_000_000;
  const at = (ms) => formatRunRemaining(now + ms, now);
  check('D1 no deadline → no label', formatRunRemaining(undefined, now) === null);
  check('D2 hours + minutes', at(119 * 60_000 + 30_000)?.text === '남은 작업 시간 1시간 59분' && at(119 * 60_000)?.tone === 'normal', JSON.stringify(at(119 * 60_000 + 30_000)));
  check('D3 whole hours', at(120 * 60_000)?.text === '남은 작업 시간 2시간');
  check('D4 last 10 minutes warn', at(10 * 60_000)?.tone === 'warning' && at(10 * 60_000 + 1)?.tone === 'normal' && at(9 * 60_000 + 59_000)?.text === '남은 작업 시간 9분');
  check('D5 under a minute', at(30_000)?.text === '남은 작업 시간 1분 미만' && at(30_000)?.tone === 'warning');
  check('D6 past deadline', at(0)?.tone === 'over' && at(-5_000)?.text === '작업 시간 제한 도달 · 정리 중');
  const pane = src('ui/workspace/src/components/ChatPane.tsx');
  check('D7 store copies run_state deadline onto the live turn', /patchAssistant\(\{ runDeadlineAt: state\.deadlineAt \}\)/.test(store));
  check('D8 ChatPane shows it only while the turn is running', /busy && !turn\.completedAt && typeof turn\.runDeadlineAt === 'number'[\s\S]{0,80}<RunRemainingLine/.test(pane));
}

console.log(failures.length ? `\nverify-run-state: ${failures.length} failure(s)` : '\nverify-run-state: ok');
process.exit(failures.length ? 1 : 0);
