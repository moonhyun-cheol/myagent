#!/usr/bin/env node
/**
 * Redesign step 6 (remaining run paths) baseline + regression.
 *  A) Scheduled runs go through the run manager: a ChatRun (kind=automation) with the whole-task
 *     clock, the run signal reaches handle() and the decision hooks, a running run can be stopped,
 *     app exit (stop-all) and the deadline stop it, and the result says why.
 *  B) The run registry reports run kinds (/system/runs/active, shell exit prompt).
 *  C) Other request paths (/chat, /generate/image, /research, session summary) use a ChatRun.
 *  D) Modes without a stop signal: deep research, web crawl, browser vision agent, image backends.
 * Uses core/dist and local fakes only (no network, no Playwright). Collects every failure.
 */
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const productRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = (rel) => pathToFileURL(join(productRoot, 'core', 'dist', rel)).href;
const tryImport = async (rel) => { try { return await import(dist(rel)); } catch { return null; } };
const chatRuns = await import(dist('chat/chat-runs.js'));
const execMod = await tryImport('scheduler/scheduler-chat-executor.js');

const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) console.log(`ok   ${name}`);
  else { failures.push(name); console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withEnv = async (vars, fn) => {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};
const timeout = (ms) => new Promise((r) => setTimeout(() => r('__timeout__'), ms));
const abortError = () => new DOMException('Aborted', 'AbortError');
/** Resolves `value` after `ms` unless `signal` aborts first (then rejects with AbortError). */
const waitOrAbort = (ms, signal, value) => new Promise((res, rej) => {
  if (signal?.aborted) { rej(abortError()); return; }
  const t = setTimeout(() => res(value), ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(abortError()); }, { once: true });
});
const listRuns = () => (typeof chatRuns.listActiveChatRuns === 'function' ? chatRuns.listActiveChatRuns() : []);
function sectionAfter(text, marker, len = 1_400) {
  const at = text.indexOf(marker);
  return at < 0 ? '' : text.slice(at, at + len);
}

// ---------------------------------------------------------------- A) scheduler executor
function fakeDeps(handle) {
  const sessions = new Map();
  const traces = [];
  const stopped = [];
  const seen = { hookSignals: [] };
  const deps = {
    handle,
    sessionStore: {
      ensure(id) { if (!sessions.has(id)) sessions.set(id, { id, messages: [] }); return sessions.get(id); },
      setScopeSettings() {},
      load(id) { return sessions.get(id) ?? null; },
      delete(id) { sessions.delete(id); },
      finalizeStoppedRun(run) { stopped.push(run.stopReason); },
    },
    createHooks({ signal }) {
      seen.hookSignals.push(signal);
      return {
        decisions: [],
        onToolApproval: async () => ({ approved: true, by: 'policy' }),
        onStepBudgetExhausted: async () => ({ extend: 0 }),
      };
    },
    writeRunTrace(runId, entries) { traces.push({ runId, entries }); },
  };
  return { deps, traces, stopped, seen };
}
const task = (over = {}) => ({ id: 't1', name: 'test', instruction: 'do it', enabled: true, triggers: [], ...over });
let runSeq = 0;
const schedRun = () => ({ id: `sched-run-${process.pid}-${++runSeq}`, task_id: 't1', source: 'manual', status: 'running' });

if (!execMod?.createSchedulerChatExecutor) {
  check('A scheduler executor goes through the run manager', false, 'scheduler/scheduler-chat-executor.js is missing (api-server calls orchestrator.handle directly)');
} else {
  const { createSchedulerChatExecutor, stopRunningSchedulerRun, schedulerSessionId } = execMod;

  // A1 normal run
  {
    const observed = {};
    const { deps, traces, seen } = fakeDeps(async (req, sessionId, hooks) => {
      const run = chatRuns.currentChatRun();
      observed.kind = run?.kind;
      observed.clock = Boolean(run?.clock);
      observed.signalIsRun = Boolean(run && hooks?.signal === run.controller.signal);
      observed.listed = listRuns().some((r) => r.session_id === sessionId && r.kind === 'automation');
      observed.background = req.execution_context === 'background';
      return { role: 'assistant', content: 'done', mode: 'chat' };
    });
    const exec = createSchedulerChatExecutor(deps);
    const run = schedRun();
    const result = await exec(task(), run);
    check('A1 result succeeded', result?.status === 'succeeded' && result.content === 'done', JSON.stringify(result));
    check('A1 runs inside a ChatRun (kind=automation, clock)', observed.kind === 'automation' && observed.clock, JSON.stringify(observed));
    check('A1 run signal reaches handle() and decision hooks', observed.signalIsRun && seen.hookSignals[0] instanceof AbortSignal);
    check('A1 listed as an active automation run while running', observed.listed);
    check('A1 background execution context kept', observed.background);
    check('A1 admission released after the run', !listRuns().some((r) => r.session_id === schedulerSessionId(run.id)));
    check('A1 trace written with run end', traces.length === 1 && traces[0].entries.some((e) => e.type === 'run' && e.event === 'end' && e.ok === true));
  }

  // A2 stop a running scheduled run (UI 「중지」)
  {
    const { deps, stopped } = fakeDeps((_req, _sid, hooks) => waitOrAbort(5_000, hooks?.signal, { role: 'assistant', content: 'late' }));
    const exec = createSchedulerChatExecutor(deps);
    const run = schedRun();
    const started = Date.now();
    const pending = exec(task(), run);
    await sleep(30);
    const accepted = stopRunningSchedulerRun(run.id);
    const result = await Promise.race([pending, timeout(1_500)]);
    check('A2 stopRunningSchedulerRun accepts a running run', accepted === true);
    check('A2 stopped run returns cancelled with a reason', result !== '__timeout__' && result?.status === 'cancelled' && /중지/.test(result.content ?? ''), JSON.stringify(result));
    check('A2 stop is fast (<500 ms)', Date.now() - started < 530);
    check('A2 stopped record finalized with reason=user', stopped[0] === 'user', JSON.stringify(stopped));
    check('A2 unknown run id is refused', stopRunningSchedulerRun('no-such-run') === false);
  }

  // A3 app exit stops a running scheduled run
  {
    const { deps } = fakeDeps((_req, _sid, hooks) => waitOrAbort(5_000, hooks?.signal, { role: 'assistant', content: 'late' }));
    const exec = createSchedulerChatExecutor(deps);
    const run = schedRun();
    const pending = exec(task(), run);
    await sleep(30);
    const stopAll = await chatRuns.stopAllChatRuns({ reason: 'shutdown', waitMs: 1_000 });
    const result = await Promise.race([pending, timeout(1_500)]);
    check('A3 stop-all includes the scheduled run', stopAll.stopped.includes(schedulerSessionId(run.id)), JSON.stringify(stopAll));
    check('A3 result says MY Agent exit stopped it', result?.status === 'cancelled' && /종료/.test(result.content ?? ''), JSON.stringify(result));
  }

  // A4 whole-task deadline (hard stop past deadline + grace)
  await withEnv({ MY_AGENT_TASK_DEADLINE_MS: '150', MY_AGENT_TASK_DEADLINE_GRACE_MS: '50' }, async () => {
    const { deps } = fakeDeps((_req, _sid, hooks) => waitOrAbort(5_000, hooks?.signal, { role: 'assistant', content: 'late' }));
    const exec = createSchedulerChatExecutor(deps);
    const run = schedRun();
    const started = Date.now();
    const result = await Promise.race([exec(task(), run), timeout(2_000)]);
    check('A4 deadline stops a hung scheduled run', result?.status === 'cancelled' && /시간 제한/.test(result.content ?? ''), JSON.stringify(result));
    check('A4 stopped near deadline + grace (<800 ms)', Date.now() - started < 800);
  });

  // A5 a vanished workspace fails the run without leaking the admission lock
  {
    const { deps } = fakeDeps(async () => ({ role: 'assistant', content: 'never' }));
    const exec = createSchedulerChatExecutor(deps);
    const run = schedRun();
    let threw = false;
    try { await exec(task({ workspace_roots: [join(tmpdir(), `missing-${process.pid}-${Date.now()}`)] }), run); } catch { threw = true; }
    check('A5 missing workspace fails the run', threw);
    check('A5 admission released after failure', !listRuns().some((r) => r.session_id === schedulerSessionId(run.id)));
  }
}

// ---------------------------------------------------------------- B) run registry kinds
{
  check('B listActiveChatRuns() is exported', typeof chatRuns.listActiveChatRuns === 'function');
  if (typeof chatRuns.listActiveChatRuns === 'function') {
    const id = `kind-${process.pid}`;
    const run = chatRuns.beginChatRun(`api-${id}`, id, undefined, { kind: 'api' });
    const row = chatRuns.listActiveChatRuns().find((r) => r.run_id === id);
    check('B beginChatRun records kind', row?.kind === 'api', JSON.stringify(row));
    await chatRuns.executeChatRun(run, undefined, async () => 'ok', () => {});
    const chat = chatRuns.beginChatRun(`chat-${id}`, `${id}-c`);
    check('B default kind is chat', chatRuns.listActiveChatRuns().find((r) => r.run_id === `${id}-c`)?.kind === 'chat');
    await chatRuns.executeChatRun(chat, undefined, async () => 'ok', () => {});
  }
  const dispatch = readFileSync(join(productRoot, 'core', 'src', 'routes', 'dispatch.ts'), 'utf8');
  check('B /system/runs/active reports kinds', /kinds/.test(sectionAfter(dispatch, "url.pathname === '/system/runs/active'", 600)));
  check('B automation cancel route stops a running run', /stopRunningSchedulerRun/.test(sectionAfter(dispatch, 'automationRunCancelMatch)')));
  const shell = readFileSync(join(productRoot, 'shell', 'CqrPa.Shell', 'MainWindow.xaml.cs'), 'utf8');
  check('B shell exit prompt mentions scheduled runs', /예약 작업/.test(shell));
}

// ---------------------------------------------------------------- C) other request paths
{
  const dispatch = readFileSync(join(productRoot, 'core', 'src', 'routes', 'dispatch.ts'), 'utf8');
  const usesRun = (section) => /beginChatRun\(/.test(section) && /executeChatRun\(/.test(section);
  check('C /generate/image runs inside a ChatRun', usesRun(sectionAfter(dispatch, "url.pathname === '/generate/image'")));
  check('C /research runs inside a ChatRun', usesRun(sectionAfter(dispatch, "url.pathname === '/research'")));
  check('C /chat passes the run signal to handle()', /orchestrator\.handle\(reqDoc, session, \{ signal/.test(sectionAfter(dispatch, "url.pathname === '/chat')", 2_000)));
  const summaryAt = dispatch.indexOf('아래 대화를 후속 대화에 사용할 수 있도록');
  const summary = summaryAt < 0 ? '' : dispatch.slice(Math.max(0, summaryAt - 1_600), summaryAt);
  check('C session summary runs inside a ChatRun', usesRun(summary));
}

// ---------------------------------------------------------------- D) modes without a stop signal
const tmp = mkdtempSync(join(tmpdir(), 'verify-run-paths-'));
try {
  // D1 deep research
  {
    const research = await import(dist('research/deep-research.js'));
    const cloudChat = { complete: (_p, _m, _a, _h, _s, opts) => waitOrAbort(400, opts?.signal, { content: 'draft' }) };
    const pipeline = new research.DeepResearchPipeline(join(tmp, 'research'), tmp, { getDefaultId: () => 'p1' }, cloudChat);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const started = Date.now();
    let outcome;
    try { outcome = await pipeline.run('q', 's1', { signal: ac.signal }); } catch (e) { outcome = e; }
    check('D1 deep research stops on the signal', outcome?.name === 'AbortError' && Date.now() - started < 300,
      outcome?.name ?? (outcome?.steps ? `finished: ${outcome.steps.join(' / ')}` : String(outcome)));
  }
  // D2 web crawl
  {
    const crawl = await import(dist('browser/web-crawl-service.js'));
    let outcome;
    try { outcome = await crawl.runWebCrawl({ cqrRoot: tmp, sessionId: 's1', startUrl: 'https://example.com', signal: AbortSignal.abort() }); }
    catch (e) { outcome = e; }
    check('D2 web crawl honors an aborted signal', outcome?.name === 'AbortError', outcome?.name ?? JSON.stringify(outcome));
  }
  // D3 browser vision agent
  {
    const vision = await import(dist('browser/browser-vision-agent.js'));
    let outcome;
    try {
      outcome = await vision.runBrowserVisionAgent({ cqrRoot: tmp, configPath: join(tmp, 'config.json'), providerStore: { getDefaultId: () => null },
        sessionId: 's1', message: 'https://example.com', signal: AbortSignal.abort() });
    } catch (e) { outcome = e; }
    check('D3 browser vision agent honors an aborted signal', outcome?.name === 'AbortError', outcome?.name ?? JSON.stringify(outcome));
  }
  // D4 OpenAI image backend inside a ChatRun: stop cancels the hanging request
  {
    const { OpenAiImageBackend } = await import(dist('image/openai-image.js'));
    const server = createServer(() => { /* never answers */ });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const backend = new OpenAiImageBackend(`http://127.0.0.1:${server.address().port}/v1`, 'sk-test');
    const id = `img-${process.pid}`;
    const run = chatRuns.beginChatRun(`img-${id}`, id);
    const started = Date.now();
    setTimeout(() => chatRuns.cancelChatRun(`img-${id}`, id), 50);
    const result = await Promise.race([
      chatRuns.executeChatRun(run, undefined, () => backend.generate({ prompt: 'x' }, join(tmp, 'x.png')), () => {}),
      timeout(1_500),
    ]);
    check('D4 image request cancelled by the run stop', result !== '__timeout__' && Date.now() - started < 600, String(result));
    server.closeAllConnections?.();
    server.close();
  }
  // D5 OWUI media download uses the same run-bound timeout
  {
    const src = readFileSync(join(productRoot, 'core', 'src', 'image', 'owui-media.ts'), 'utf8');
    check('D5 OWUI file download is bound to the run signal', /runBoundTimeoutSignal\(/.test(src));
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(failures.length ? `\n${failures.length} failure(s)` : '\nall ok');
process.exit(failures.length ? 1 : 0);
