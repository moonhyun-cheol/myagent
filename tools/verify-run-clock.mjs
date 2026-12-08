#!/usr/bin/env node
// Redesign step 3-3: RunClock is attached to every ChatRun and only recorded.
import assert from 'node:assert/strict';

const dist = (file) => import(new URL(`../core/dist/${file}`, import.meta.url).href);
const runs = await dist('chat/chat-runs.js');
const { RUN_LIMITS } = await dist('runtime/limits-ledger.js');
const {
  beginChatRun, executeChatRun, createRunClock, runClockSnapshot,
  noteRunClockStep, noteRunClockRetry, noteRunClockCarried, currentChatRun,
} = runs;

let checks = 0;
const ok = (fn) => { fn(); checks++; };

// Pure clock arithmetic.
ok(() => {
  const c = createRunClock(1_000);
  assert.equal(c.deadlineAt - c.startedAt, RUN_LIMITS.taskDeadlineMs);
  assert.equal(RUN_LIMITS.taskDeadlineMs, 120 * 60 * 1000);
  const s = runClockSnapshot(c, 1_000 + 5_000);
  assert.deepEqual(s, {
    elapsed_ms: 5_000, deadline_ms: RUN_LIMITS.taskDeadlineMs,
    remaining_ms: RUN_LIMITS.taskDeadlineMs - 5_000, steps: 0,
    retries: { infra: 0, autoResume: 0, sameStep: 0, provider: 0 },
  });
  // Past the deadline the remaining time goes negative; nothing is enforced.
  assert.ok(runClockSnapshot(c, c.deadlineAt + 1).remaining_ms < 0);
});

// Outside a run every note is a no-op (automations, tests, step loop without chat).
ok(() => {
  assert.equal(currentChatRun(), undefined);
  noteRunClockStep(); noteRunClockRetry('infra'); noteRunClockCarried(3, 100);
});

// Inside a run: counters accumulate across attempts; first carried snapshot wins.
const prevFlag = process.env.MY_AGENT_CHAT_RUN_DIAGNOSTICS;
process.env.MY_AGENT_CHAT_RUN_DIAGNOSTICS = '1';
const rows = [];
const info = console.info;
const prefix = '[chat-run-diagnostic] ';
console.info = (...a) => {
  if (typeof a[0] === 'string' && a[0].startsWith(prefix)) rows.push(JSON.parse(a[0].slice(prefix.length)));
  else info(...a);
};
try {
  const run = beginChatRun('clock-session', 'clock-run-1');
  assert.ok(run.clock, 'clock attached at begin');
  const result = await executeChatRun(run, undefined, async () => {
    runs.startChatRunDiagnostics();
    noteRunClockCarried(0, 0);            // fresh attempt: nothing carried
    noteRunClockStep(); noteRunClockStep();
    noteRunClockRetry('infra');
    noteRunClockCarried(2, 1234.6);       // a later attempt sees this run's own prior steps
    noteRunClockCarried(9, 9999);         // ignored: first wins
    noteRunClockStep();
    noteRunClockRetry('sameStep'); noteRunClockRetry('provider'); noteRunClockRetry('autoResume');
    return 'done';
  }, () => {});
  assert.equal(result, 'done');
  ok(() => {
    assert.equal(run.clock.steps, 3);
    assert.deepEqual(run.clock.retries, { infra: 1, autoResume: 1, sameStep: 1, provider: 1 });
    assert.deepEqual(run.clock.carried, { steps: 2, elapsed_ms: 1235 });
    assert.equal(run.state, 'completed');
  });
  ok(() => {
    assert.equal(rows.length, 1);
    const clock = rows[0].clock;
    assert.equal(clock.steps, 3);
    assert.equal(clock.deadline_ms, RUN_LIMITS.taskDeadlineMs);
    assert.ok(clock.elapsed_ms >= 0 && clock.remaining_ms <= clock.deadline_ms);
    assert.deepEqual(clock.retries, { infra: 1, autoResume: 1, sameStep: 1, provider: 1 });
  });
  // Diagnostics off: clock is still recorded but nothing is logged.
  delete process.env.MY_AGENT_CHAT_RUN_DIAGNOSTICS;
  const quiet = beginChatRun('clock-session', 'clock-run-2');
  await executeChatRun(quiet, undefined, async () => { noteRunClockStep(); }, () => {});
  ok(() => { assert.equal(quiet.clock.steps, 1); assert.equal(rows.length, 1); });
} finally {
  console.info = info;
  if (prevFlag === undefined) delete process.env.MY_AGENT_CHAT_RUN_DIAGNOSTICS;
  else process.env.MY_AGENT_CHAT_RUN_DIAGNOSTICS = prevFlag;
}

// Step 4-5: the run deadline reaches tool helpers through the tool context (read-only channel).
const toolProcess = await dist('agent/tool-process.js');
ok(() => {
  const ac = new AbortController();
  const seen = toolProcess.runWithToolSignal(ac.signal, () => ({
    signal: toolProcess.currentToolSignal(), deadline: toolProcess.currentToolDeadline(),
  }), 1234);
  assert.equal(seen.signal, ac.signal);
  assert.equal(seen.deadline, 1234);
  assert.equal(toolProcess.currentToolDeadline(), undefined);
});
ok(() => {
  const seen = toolProcess.runWithToolSignal(undefined, () => toolProcess.currentToolDeadline());
  assert.equal(seen, undefined);
});

console.log(`verify-run-clock: ${checks} checks passed`);
