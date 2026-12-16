// Run from repo root with Node 24. Compile first so dist-based tests cannot silently use stale code.
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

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
assert.deepEqual([m.turns, m.priced, m.usdPerPricedTurn, m.callsPerTurn, m.comparable, m.drops], [2, 1, 0.5, 2, 1, 1]);
console.log('PASS usage aggregation');
run('tools/dump-system-prompt.mjs', '--check');
for (const name of ['tool-catalog-size', 'token-efficiency', 'context-assembler', 'history-compress',
  'task-ledger', 'task-completion-evidence', 'continuation-resume', 'responses-request-boundary',
  'responses-vault', 'approval-auto-review', 'approval-policy', 'llm-usage', 'llm-usage-purpose', 'llm-usage-sqlite']) {
  run(`tools/verify-${name}.mjs`);
}
