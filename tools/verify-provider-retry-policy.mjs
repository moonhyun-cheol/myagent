#!/usr/bin/env node
/**
 * B48/B51/B44: one status-based retry table for Responses, Chat Completions and Messages.
 * Same retry count for the same failure on every path; 4xx not retried; thrown connection
 * errors not retried inside the call; exhausted failures are not retried again outside.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.MY_AGENT_PROVIDER_RETRY_BASE_MS = '5';
process.env.MY_AGENT_RESPONSES_RATE_LIMIT_BASE_MS = '5';
process.env.MY_AGENT_LLM_USAGE_LOG = 'off';
process.env.MY_AGENT_LLM_WIRE_LOG = 'off';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);
const policy = await load('core/dist/providers/retry-policy.js');
const oc = await load('core/dist/providers/openai-compatible.js');
const helpers = await load('core/dist/agent/agent-run-helpers.js');
const plane = await load('core/dist/agent/agent-failure-plane.js');

// 1) Table.
for (const s of [408, 429, 500, 502, 503, 504, 529]) assert.equal(policy.isRetryableHttpStatus(s), true, String(s));
for (const s of [400, 401, 403, 404]) assert.equal(policy.isRetryableHttpStatus(s), false, String(s));
assert.equal(policy.providerErrorStatus(new Error('RESPONSES_HTTP_502: Provider returned error {}')), 502);
assert.equal(policy.providerErrorStatus(new Error('MESSAGES_HTTP_504: x')), 504);
assert.equal(policy.providerErrorStatus(new Error('HTTP 503: busy')), 503);
assert.equal(policy.providerErrorStatus(new Error('fetch failed')), undefined);
assert.equal(policy.providerRetryDelayMs(1, 429, undefined, {}), 30_000);
assert.equal(policy.providerRetryDelayMs(3, 503, undefined, {}), 8_000);
assert.equal(policy.providerRetryDelayMs(1, 503, 90_000, {}), 90_000);
assert.equal(policy.planProviderRetry(503, undefined, 3, 0, {}), null, 'count cap');
assert.equal(policy.planProviderRetry(429, 250_000, 0, 100_000, {}), null, 'wait cap');
console.log('OK table');

// B10: settings errors run once (not infra, no step/run retry).
for (const m of ['API_KEY_EMPTY: no key', 'PROVIDER_NOT_CONFIGURED', 'BASE_URL_REQUIRED', 'PROVIDER_UNKNOWN: x']) {
  assert.equal(plane.classifyLlmFailure(new Error(m)), 'other', m);
  assert.equal(plane.shouldRetryInfraRun(new Error(m)), false, m);
}
console.log('OK B10 settings errors are not infra');

// Local model server: replies with a scripted status list per request, then success.
let script = [];
let calls = 0;
const sockets = new Set();
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    calls += 1;
    const next = script.shift();
    if (next === 'drop') { req.socket.destroy(); return; }
    if (typeof next === 'number') {
      res.writeHead(next, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `scripted ${next}`, type: 'server_error' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url.endsWith('/responses')) {
      res.end(JSON.stringify({ id: 'r1', status: 'completed', model: 'm', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }] }));
    } else if (req.url.endsWith('/messages')) {
      res.end(JSON.stringify({ model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }));
    } else {
      res.end(JSON.stringify({ model: 'm', choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
    }
  });
});
server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/v1`;
const msgs = [{ role: 'user', content: 'hi' }];
const wires = ['responses', 'chat_completions', 'messages'];

async function run(wire, plan) {
  script = [...plan];
  calls = 0;
  const statuses = [];
  try {
    const r = await oc.chatCompletion(base, 'k', 'm', msgs, {
      wireApi: wire, timeoutMs: 10_000, onRetryStatus: (t) => statuses.push(t),
    });
    return { ok: true, calls, statuses, content: r.content };
  } catch (error) {
    return { ok: false, calls, statuses, error };
  }
}

try {
  const table = [];
  for (const wire of wires) {
    // 2) Transient 503 twice, then success: 3 calls on every path.
    const a = await run(wire, [503, 503]);
    assert.equal(a.ok, true, `${wire} recovers`);
    assert.equal(a.calls, 3, `${wire} 503x2 calls`);
    assert.equal(a.statuses.length, 2);
    assert.match(a.statuses[0], /HTTP 503/);
    // 3) Persistent 503: 1 + 3 retries, marked exhausted; outer layers stop.
    const b = await run(wire, [503, 503, 503, 503, 503]);
    assert.equal(b.ok, false);
    assert.equal(b.calls, 4, `${wire} persistent 503 calls`);
    assert.equal(policy.providerErrorStatus(b.error), 503);
    assert.equal(policy.providerRetriesExhausted(b.error), true, `${wire} exhausted`);
    assert.equal(helpers.isOwuiOrGatewayError(b.error), false, `${wire} step layer does not retry again`);
    assert.equal(plane.classifyLlmFailure(b.error), 'infra');
    assert.equal(plane.shouldRetryInfraRun(b.error), false);
    // 4) 429 follows the same count.
    const c = await run(wire, [429, 429, 429, 429, 429]);
    assert.equal(c.calls, 4, `${wire} 429 calls`);
    assert.match(c.statuses[0], /요청 한도 초과/);
    // 5) 500 is retried too (was 1 call on every path).
    const d = await run(wire, [500]);
    assert.equal(d.ok, true);
    assert.equal(d.calls, 2, `${wire} 500 calls`);
    // 6) 400 / 401 are not retried and are not infra.
    for (const s of [400, 401]) {
      const e = await run(wire, [s]);
      assert.equal(e.ok, false);
      assert.equal(e.calls, 1, `${wire} ${s} calls`);
      assert.equal(helpers.isOwuiOrGatewayError(e.error), false);
      assert.notEqual(plane.classifyLlmFailure(e.error), 'infra');
    }
    // 7) Connection drop: thrown error, not retried inside the call (B44); step layer may retry.
    const f = await run(wire, ['drop', 'drop', 'drop']);
    assert.equal(f.ok, false);
    assert.equal(f.calls, 1, `${wire} connection drop calls`);
    assert.equal(helpers.isOwuiOrGatewayError(f.error), true);
    assert.equal(plane.shouldRetryInfraRun(f.error), true);
    table.push(`${wire}: 503x2→${a.calls} 503∞→${b.calls} 429∞→${c.calls} 500→${d.calls} 400/401→1 drop→${f.calls}`);
  }
  console.log(table.join('\n'));
} finally {
  for (const s of sockets) s.destroy();
  server.close();
}
console.log('verify-provider-retry-policy: OK');
