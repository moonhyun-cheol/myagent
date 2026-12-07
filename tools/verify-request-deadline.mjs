#!/usr/bin/env node
/**
 * B45: the model request deadline must fire on every node version, also while memory is
 * churned (AbortSignal.any lost its timeout source after GC on v22.15.0).
 * B37: fetch header/body waits come from product values, not Node's ~300 s defaults.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mod = await import(pathToFileURL(path.join(root, 'core/dist/providers/request-deadline.js')).href);

// Server: /keepalive sends headers then a keep-alive line every 200 ms forever;
// /silent never sends headers.
const sockets = new Set();
const server = http.createServer((req, res) => {
  if (req.url === '/keepalive') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const t = setInterval(() => res.write(': keep-alive\n\n'), 200);
    res.on('close', () => clearInterval(t));
    return;
  }
  // /silent: hold the request open without headers.
});
server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

async function drain(res) {
  const reader = res.body.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) return;
  }
}

try {
  // 1) Deadline fires at ~2 s while memory is churned and GC runs.
  {
    const churn = setInterval(() => { const junk = []; for (let i = 0; i < 2000; i += 1) junk.push({ i, s: 'x'.repeat(64) }); globalThis.gc?.(); }, 5);
    const t0 = Date.now();
    let err;
    try {
      const res = await mod.fetchWithDeadline({ method: 'GET' }, { timeoutMs: 2_000 }, (init) => fetch(`${base}/keepalive`, init));
      await drain(res);
    } catch (e) { err = e; }
    clearInterval(churn);
    const ms = Date.now() - t0;
    assert.ok(err, 'request must end');
    assert.equal(err.name, 'TimeoutError', `name=${err?.name} msg=${err?.message}`);
    assert.ok(ms >= 1_900 && ms < 4_000, `deadline at ${ms} ms`);
    console.log(`OK deadline fired at ${ms} ms (${process.version})`);
  }

  // 2) User stop propagates its reason immediately.
  {
    const ac = new AbortController();
    setTimeout(() => ac.abort(new DOMException('Aborted', 'AbortError')), 300);
    const t0 = Date.now();
    let err;
    try {
      const res = await mod.fetchWithDeadline({ method: 'GET' }, { signal: ac.signal, timeoutMs: 60_000 }, (init) => fetch(`${base}/keepalive`, init));
      await drain(res);
    } catch (e) { err = e; }
    assert.equal(err?.name, 'AbortError');
    assert.ok(Date.now() - t0 < 2_000);
    console.log('OK user stop propagates');
  }

  // 3) Already-aborted signal and disposal do not leak listeners.
  {
    const ac = new AbortController();
    const d = mod.createRequestDeadline(ac.signal, 60_000);
    d.dispose();
    d.dispose();
    ac.abort();
    assert.equal(d.signal.aborted, false, 'disposed deadline ignores later stop');
    const pre = new AbortController();
    pre.abort();
    assert.equal(mod.createRequestDeadline(pre.signal, 60_000).signal.aborted, true);
    console.log('OK dispose / pre-aborted');
  }

  // 4) Product waits.
  {
    const w = mod.providerFetchWaits(600_000, true, {});
    assert.deepEqual(w, { headersTimeout: 305_000, bodyTimeout: 305_000 });
    const n = mod.providerFetchWaits(600_000, false, {});
    assert.deepEqual(n, { headersTimeout: 605_000, bodyTimeout: 305_000 });
    const short = mod.providerFetchWaits(600_000, true, { MY_AGENT_STREAM_FIRST_OUTPUT_TIMEOUT_MS: '15000' });
    assert.deepEqual(short, { headersTimeout: 20_000, bodyTimeout: 20_000 });
    console.log('OK product waits');
  }

  // 5) Headers wait follows the product value (stream request, first-output 15 s -> 20 s).
  {
    process.env.MY_AGENT_STREAM_FIRST_OUTPUT_TIMEOUT_MS = '15000';
    const t0 = Date.now();
    let err;
    try {
      await mod.fetchWithDeadline(
        { method: 'POST', body: JSON.stringify({ stream: true }) },
        { timeoutMs: 600_000 },
        (init) => fetch(`${base}/silent`, init),
      );
    } catch (e) { err = e; }
    delete process.env.MY_AGENT_STREAM_FIRST_OUTPUT_TIMEOUT_MS;
    const ms = Date.now() - t0;
    assert.ok(err, 'silent request must end');
    assert.match(String(err.cause?.code ?? err.message), /UND_ERR_HEADERS_TIMEOUT/);
    assert.ok(ms >= 19_000 && ms < 25_000, `headers wait ${ms} ms`);
    console.log(`OK product headers wait ${ms} ms`);
  }
} finally {
  for (const s of sockets) s.destroy();
  server.close();
}
console.log('verify-request-deadline: OK');
