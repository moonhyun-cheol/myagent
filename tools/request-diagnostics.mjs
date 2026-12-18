// node tools/request-diagnostics.mjs [app root] [latest N] [turn or call id]
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
const [, , root='.', count='10', ref=''] = process.argv;
const db = new DatabaseSync(path.resolve(root,'data/logs/llm-usage/llm-usage.sqlite'),{readOnly:true});
try {
  const rows = db.prepare(`SELECT row_json,backfill_json FROM llm_usage
    WHERE json_type(row_json,'$.request_diagnostic')='object'
    AND (?='' OR call_id=? OR json_extract(row_json,'$.turn_id')=?)
    ORDER BY id DESC LIMIT ?`).all(ref,ref,ref,Math.max(1,Math.min(100,parseInt(count,10)||10)));
  // Compare only full, comparable requests inside the selected window, oldest first.
  const previous = new Map(), changes = new Map();
  for (const item of [...rows].reverse()) {
    const r = JSON.parse(item.row_json);
    if (!r.session_id || r.probe || r.purpose !== 'chat') continue;
    const key = JSON.stringify([r.session_id,r.provider_id,r.model,r.endpoint_hash,r.wire_api]);
    const prior = previous.get(key);
    previous.set(key,r);
    if (!prior || [prior,r].some(x => x.previous_response || x.transport === 'delta' || !x.prefix_hashes?.items)) continue;
    const [a,b] = [prior.prefix_hashes,r.prefix_hashes];
    const [p,q] = [prior.request_diagnostic.prefix,r.request_diagnostic.prefix];
    const n = Math.min(a.items.length,b.items.length);
    let i = 0;
    while (i < n && a.items[i] === b.items[i]) i++;
    const changed = i < n || a.items.length !== b.items.length;
    changes.set(r.call_id, {
      compared_to: prior.call_id, instructions_changed:a.instr !== b.instr, tools_changed:a.tools !== b.tools,
      common_items:i, first_difference:changed ? i : null,
      before:changed ? (i >= a.items.length ? 'end' : p?.kinds[i] ?? 'unknown') : undefined,
      after:changed ? (i >= b.items.length ? 'end' : q?.kinds[i] ?? 'unknown') : undefined,
      truncated:prior.input_items > a.items.length || r.input_items > b.items.length,
      workspace_changes:p && q ? ['memory','folder','repo','rest'].filter(k=>p.sections[k] !== q.sections[k]) : undefined,
      folded:p && q ? [p.folded ?? null,q.folded ?? null] : undefined,
    });
  }
  for (const item of rows) {
    const r = JSON.parse(item.row_json), fill = JSON.parse(item.backfill_json || '{}');
    const {call_id,turn_id,continues_turn_id,previous_request_id,started_at,provider_id,model,wire_api,step,outcome,input_tokens,output_tokens,request_diagnostic}=r;
    console.log(JSON.stringify({call_id,turn_id,continues_turn_id,previous_request_id,started_at,provider_id,model,wire_api,step,outcome,input_tokens,output_tokens,
      cached_tokens:r.cached_tokens??fill.cached_tokens, cache_write_tokens:r.cache_write_tokens??fill.cache_write_tokens,
      prefix_diff:changes.get(call_id),
      provider_cost_usd:r.provider_cost_usd??fill.provider_cost_usd,request_diagnostic}));
  }
  if (!rows.length) console.error('조건에 맞는 요청 진단 기록이 없습니다.');
} finally { db.close(); }
