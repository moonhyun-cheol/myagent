// node tools/agent-quality-report.mjs <llm-usage.sqlite> <from ISO> <until ISO> (exclusive)
import { DatabaseSync } from 'node:sqlite';
import { mergeCostBackfill } from '../core/dist/providers/llm-usage-metrics.js';

export function summarize(rows) {
  const models = new Map(), previous = new Map();
  const seen = new Set();
  const bucket = () => ({ calls: 0, pricedCalls: 0, recordedUsd: 0 });
  const increment = (counts, reason) => { counts[reason] = (counts[reason] ?? 0) + 1; };
  const approval = { probe: 0, probe400: 0, review: 0, review400: 0 };
  for (const r of rows) {
    if (r.event !== 'finish') continue;
    if (r.purpose === 'approval') {
      const kind = r.probe === true ? 'probe' : 'review';
      approval[kind]++;
      if (r.http_status === 400) approval[kind + '400']++;
    }
    if (r.purpose !== 'chat' || r.probe) continue;
    const key = JSON.stringify([r.provider_id, r.model]);
    if (!models.has(key)) models.set(key, {
      provider: r.provider_id, model: r.model, calls: 0, turns: new Map(), unlinked: 0,
      responses: { full: 0, replay: 0, delta: 0, unknown: 0 }, resets: Object.create(null),
      resetEvents: Object.create(null), unidentifiedResetRequests: Object.create(null),
      missing: { sessionOnly: bucket(), turnOnly: bucket(), both: bucket() },
      comparable: 0, drops: 0, input: 0, cached: 0,
    });
    const m = models.get(key);
    m.calls++;
    if (r.wire_api === 'responses') {
      m.responses[['full', 'replay', 'delta'].includes(r.transport) ? r.transport : 'unknown']++;
      // Keep resets as the original request counter. Events are observed within this window/group only.
      const reason = r.invalidation_reason;
      if (reason) {
        increment(m.resets, reason);
        if (!r.invalidation_id) increment(m.unidentifiedResetRequests, reason);
        else {
          const event = JSON.stringify([key, reason, r.invalidation_id]);
          if (!seen.has(event)) increment(m.resetEvents, reason);
          seen.add(event);
        }
      }
    }
    if (r.session_id && r.turn_id) {
      const id = JSON.stringify([r.session_id, r.turn_id]);
      const cost = m.turns.get(id) ?? 0;
      m.turns.set(id, Number.isFinite(r.provider_cost_usd) ? cost + r.provider_cost_usd : NaN);
    } else {
      m.unlinked++;
      const gap = !r.session_id && !r.turn_id ? m.missing.both : !r.session_id ? m.missing.sessionOnly : m.missing.turnOnly;
      gap.calls++;
      if (Number.isFinite(r.provider_cost_usd)) {
        gap.pricedCalls++;
        gap.recordedUsd += r.provider_cost_usd;
      }
    }
    if (r.outcome !== 'completed' || !Number.isFinite(r.input_tokens) || !Number.isFinite(r.cached_tokens)) continue;
    m.input += r.input_tokens;
    m.cached += r.cached_tokens;
    if (!r.session_id) continue;
    const seq = JSON.stringify([key, r.session_id, r.endpoint_hash, r.wire_api]);
    const p = previous.get(seq);
    previous.set(seq, r);
    if (!p || !(Date.parse(r.started_at) - Date.parse(p.started_at) <= 300000)) continue;
    const min = Math.min(p.input_tokens, r.input_tokens);
    if (p.cached_tokens >= 10000 && min >= 10000) {
      m.comparable++;
      if (2 * r.cached_tokens < Math.min(min, p.cached_tokens)) m.drops++;
    }
  }
  return { approval, models: Array.from(models.values(), ({ turns, ...m }) => {
    const priced = [...turns.values()].filter(Number.isFinite);
    return { ...m, turns: turns.size, priced: priced.length,
      linkedCallRatio: (m.calls - m.unlinked) / m.calls,
      pricedTurnRatio: turns.size ? priced.length / turns.size : null,
      callsPerTurn: turns.size ? (m.calls - m.unlinked) / turns.size : null,
      usdPerPricedTurn: priced.length ? priced.reduce((a,b) => a+b, 0) / priced.length : null };
  }) };
}

if (import.meta.main) {
  const [file, start, end] = process.argv.slice(2);
  const from = Date.parse(start), until = Date.parse(end);
  if (!(from < until)) throw Error('Expected database path, start and exclusive end timestamps');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    function* rows() {
      const query = db.prepare('SELECT row_json,backfill_json FROM llm_usage WHERE started_ms >= ? AND started_ms < ? ORDER BY started_ms,id');
      for (const row of query.iterate(from, until)) {
        const base = JSON.parse(row.row_json);
        yield row.backfill_json ? mergeCostBackfill(base, JSON.parse(row.backfill_json)) : base;
      }
    }
    console.log(JSON.stringify({ start, end, ...summarize(rows()) }, null, 2));
  } finally { db.close(); }
}
