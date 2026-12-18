// Run from repo root with Node 24. Compile first so dist-based tests cannot silently use stale code.
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function run(...args) {
  const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(result.stdout, result.stderr);
    throw Error(`Failed: ${args.join(' ')}`);
  }
  console.log('PASS', args[0]);
}
run('node_modules/typescript/bin/tsc', '-p', 'tsconfig.json');
const { summarize } = await import('./agent-quality-report.mjs');
const chat = { event: 'finish', purpose: 'chat', session_id: 'a', turn_id: 't', model: 'm',
  wire_api: 'responses', outcome: 'completed', provider_cost_usd: 0.25, input_tokens: 30000,
  cached_tokens: 20000, started_at: '2026-01-01T00:00:00Z' };
const approval = { event: 'finish', purpose: 'approval', http_status: 400 };
const result = summarize([chat, { ...chat, event: 'start' },
  { ...chat, transport: 'full', invalidation_reason: 'prefix_changed', cached_tokens: 0 },
  { ...chat, transport: 'replay', session_id: 'b', provider_cost_usd: null },
  { ...chat, transport: 'delta', session_id: 'b', cached_tokens: 0, started_at: '2026-01-01T00:06:00Z' },
  approval, { ...approval, probe: true }]);
assert.deepEqual(result.approval, { probe: 1, probe400: 1, review: 1, review400: 1 });
const [m] = result.models;
assert.deepEqual(m.responses, { full: 1, replay: 1, delta: 1, unknown: 1 });
assert.equal(m.resets.prefix_changed, 1);
assert.equal(m.unidentifiedResetRequests.prefix_changed,1);
assert.equal(m.resetEvents.prefix_changed,undefined);
const [gaps] = summarize([chat, {...chat,session_id:null}, {...chat,turn_id:null,provider_cost_usd:null},
  {...chat,session_id:null,turn_id:null,provider_cost_usd:0}]).models;
assert.deepEqual(gaps.missing, {
  sessionOnly:{calls:1,pricedCalls:1,recordedUsd:0.25}, turnOnly:{calls:1,pricedCalls:0,recordedUsd:0},
  both:{calls:1,pricedCalls:1,recordedUsd:0},
});
assert.deepEqual([gaps.unlinked,gaps.linkedCallRatio,gaps.pricedTurnRatio,m.pricedTurnRatio],[3,0.25,1,0.5]);
assert.deepEqual([m.turns, m.priced, m.usdPerPricedTurn, m.callsPerTurn, m.comparable, m.drops], [2, 1, 0.5, 2, 1, 1]);
console.log('PASS usage aggregation');
run('tools/dump-system-prompt.mjs', '--check');
// Advisory UTF-16 deltas; deliberately independent of snapshot regeneration.
const { getCodeAgentToolsForPack } = await import('../core/dist/agent/agent-tool-pack.js');
function reportSize(name, size, baseline) {
  console.log(size > baseline * 1.05 ? 'REVIEW' : 'SIZE', name, size, 'chars; delta', size - baseline);
}
for (const [name, baseline] of Object.entries({
  'external.agent.autopilot-off':5657, 'external.agent.autopilot-on':5931, 'external.debug.autopilot-on':10261,
  'external.plan.autopilot-off':6753, 'nofolder.agent.autopilot-off':4720, 'nofolder.agent.autopilot-on':4994,
  'self.agent.autopilot-off':5674, 'self.agent.autopilot-on.text-toolcall':6531, 'self.agent.autopilot-on':5948,
  'self.debug.autopilot-on':10278, 'self.plan.autopilot-off':7404,
})) {
  const snapshot = readFileSync(`tools/prompt-snapshots/${name}.txt`, 'utf8');
  reportSize(name, Number(snapshot.match(/^# chars=(\d+)/m)[1]), baseline);
}
reportSize('files+browser', JSON.stringify(getCodeAgentToolsForPack('files+browser', true, process.cwd())).length, 44232);
// responses-request-boundary already runs verify-openai-reasoning-summary on its isolated build.
for (const name of ['search-names','pending-effect','provider-retry-policy','openrouter-chat-policy',
  'system-instructions','prompt-hotfix','tool-catalog-size', 'token-efficiency', 'context-assembler', 'history-compress',
  'task-ledger', 'task-completion-evidence', 'continuation-resume', 'responses-request-boundary',
  'responses-vault', 'approval-auto-review', 'approval-policy', 'llm-usage', 'llm-usage-purpose', 'llm-usage-sqlite']) {
  run(`tools/verify-${name}.mjs`);
}
