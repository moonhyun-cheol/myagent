#!/usr/bin/env node
// 「이어서 진행」 resume contract: fresh per-run budget, chain cap, clear on completion,
// host retry resumes regardless of wording, Autopilot not tied to continuation.
import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const continuity = await import('../core/dist/agent/agent-session-continuity.js');
const {
  shouldUseSessionContinuity,
  resolveContinuationResume,
  maxContinuationResumes,
  DEFAULT_MAX_CONTINUATION_RESUMES,
} = continuity;
const {
  loadAgentRunMeta,
  recordSessionContinuationSnapshot,
  clearSessionContinuationState,
  agentRunMetaPath,
  discardStoredRun,
  appendSessionReadPaths,
} = await import('../core/dist/agent/agent-run-meta.js');
const { buildAgentContinuationSnapshot } = await import(
  '../core/dist/agent/agent-continuation-snapshot.js'
);

// No wording recognizer (af6b5f3): the model chooses active_task resume_run/discard_run.
assert.equal(continuity.looksLikeSessionContinue, undefined, 'wording recognizer stays retired');
assert.equal(
  shouldUseSessionContinuity({ readPaths: ['a.ts'], mutatedPaths: [] }),
  false,
  '「이어서」 wording alone never auto-resumes',
);

// 3) Host retry resumes regardless of wording, but only when state exists.
assert.equal(
  shouldUseSessionContinuity({ readPaths: ['a.ts'], mutatedPaths: [], force: true }),
  true,
  'retry resumes regardless of wording',
);
assert.equal(
  shouldUseSessionContinuity({ readPaths: [], mutatedPaths: [], force: true }),
  false,
  'nothing to resume',
);

// 1) Resume accounting: user resumes count, host retries do not; cap enforced.
assert.equal(DEFAULT_MAX_CONTINUATION_RESUMES, 5);
assert.equal(maxContinuationResumes({}), 5);
assert.equal(maxContinuationResumes({ MY_AGENT_MAX_CONTINUATION_RESUMES: '2' }), 2);
assert.deepEqual(
  resolveContinuationResume({ hasSnapshot: true, snapshotResumeCount: 0, retry: false, max: 5 }),
  { resumeCount: 1, exhausted: false, max: 5 },
);
assert.deepEqual(
  resolveContinuationResume({ hasSnapshot: true, snapshotResumeCount: 3, retry: true, max: 5 }),
  { resumeCount: 3, exhausted: false, max: 5 },
  'retry does not spend a resume',
);
assert.equal(
  resolveContinuationResume({ hasSnapshot: true, snapshotResumeCount: 5, retry: false, max: 5 }).exhausted,
  true,
  '6th user resume is refused',
);
assert.equal(
  resolveContinuationResume({ hasSnapshot: false, retry: false, max: 5 }).resumeCount,
  0,
  'fresh run starts a new chain',
);

// Static wiring: per-run budget no longer uses the cumulative count. Step 5: the budget is
// created fresh per ChatRun (run clock) and shared by that run's retry attempts.
const stepLoop = readFileSync(new URL('../core/src/agent/agent-run-step-loop.ts', import.meta.url), 'utf8');
assert.match(stepLoop, /stepLimit: MAX_AGENT_STEPS,/, 'fresh per-run budget');
assert.match(stepLoop, /runStepBudget\(freshBudget\) \?\? freshBudget\(\)/, 'budget on the ChatRun clock');
assert.match(stepLoop, /if \(!\(budgetSteps\(\) < budget\.stepLimit \|\| await extendStepBudget\(\)\)\) break;/, 'per-run budget, host may extend at the cap');
assert.doesNotMatch(stepLoop, /while \(cumulativeSteps\(\) < /);
const runLoop = readFileSync(new URL('../core/src/agent/agent-run-loop.ts', import.meta.url), 'utf8');
assert.doesNotMatch(runLoop, /shouldOrInContinuityAutopilot/, '4) continuation must not OR-in Autopilot');
assert.doesNotMatch(runLoop, /autopilot = true;/);
assert.match(runLoop, /force: opts\.continuationRetry === true/);
const orch = readFileSync(new URL('../core/src/chat/chat-orchestrator.ts', import.meta.url), 'utf8');
assert.match(orch, /continuationRetry: attempt > 1/);

// 2) Snapshot persistence + clear.
const root = mkdtempSync(path.join(os.tmpdir(), 'cqr-resume-'));
try {
  appendSessionReadPaths(root, 's1', ['src/a.ts']);
  const refs = Array.from({ length: 245 }, (_, i) => `ev_${i + 1}`);
  const snap = buildAgentContinuationSnapshot({
    approvedNetworkGrants: ['OLD_GRANT'], approvedExternalReadRoots: ['OLD_GRANT'],
    step: 100,
    elapsedMs: 1,
    payloadChars: 1,
    evidenceRefs: [...refs, ' ', ' ev_245 '],
    readPaths: ['src/a.ts'],
    mutatedPaths: [],
    resumeCount: 2,
  });
  assert.equal(snap.resumeCount, 2);
  recordSessionContinuationSnapshot(root, 's1', snap);
  const loaded = loadAgentRunMeta(root, 's1');
  assert.equal(loaded.continuationSnapshot?.resumeCount, 2, 'resumeCount survives normalize');
  assert.doesNotMatch(JSON.stringify(loaded.continuationSnapshot), /OLD_GRANT/);
  assert.equal(loaded.continuationSnapshot?.step, 100);
  assert.deepEqual(loaded.continuationSnapshot.evidenceRefs, refs.slice(-240), 'latest unique evidence survives reload');
  const fp = agentRunMetaPath(root, 's1');
  const before = readFileSync(fp, 'utf8');
  const live = { pendingContinuation: { snapshot: snap }, continuationOwner: false, hadStoredContinuationAtStart: true };
  const original = fs.writeFileSync;
  try {
    fs.writeFileSync = () => { throw Object.assign(new Error('simulated write failure'), { code: 'EIO' }); };
    syncBuiltinESMExports();
    assert.match(discardStoredRun(root, 's1', live), /^ERROR: .*EIO/);
  } finally {
    fs.writeFileSync = original;
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(fp, 'utf8'), before);
  fs.writeFileSync(fp, '{broken');
  assert.match(discardStoredRun(root, 's1', live), /^ERROR:/);
  assert.equal(readFileSync(fp, 'utf8'), '{broken');
  assert.equal(live.pendingContinuation.snapshot, snap);
  assert.equal(live.continuationOwner, false);
  fs.writeFileSync(fp, before);
  assert.equal(JSON.parse(discardStoredRun(root, 's1', live)).discarded, true);
  assert.equal(live.pendingContinuation, null);
  assert.equal(live.continuationOwner, true);
  assert.equal(continuity.shouldKeepStoredContinuationOnTextComplete({ ...live, toolNames: ['active_task'] }), false);
  assert.equal(loadAgentRunMeta(root, 's1').continuationSnapshot, undefined);
  // A fresh snapshot from the discard step must also clear on normal completion.
  recordSessionContinuationSnapshot(root, 's1', snap);
  clearSessionContinuationState(root, 's1');
  const cleared = loadAgentRunMeta(root, 's1');
  assert.equal(cleared.continuationSnapshot, undefined, 'snapshot cleared');
  assert.equal(cleared.lastProgressCheckpoint, undefined);
  assert.ok(cleared.readPaths?.includes('src/a.ts'), 'session read paths kept');
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('verify-continuation-resume OK');
