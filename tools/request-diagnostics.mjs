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
  for (const item of rows) {
    const r = JSON.parse(item.row_json), fill = JSON.parse(item.backfill_json || '{}');
    const {call_id,turn_id,continues_turn_id,previous_request_id,started_at,provider_id,model,wire_api,step,outcome,input_tokens,output_tokens,request_diagnostic}=r;
    console.log(JSON.stringify({call_id,turn_id,continues_turn_id,previous_request_id,started_at,provider_id,model,wire_api,step,outcome,input_tokens,output_tokens,
      cached_tokens:r.cached_tokens??fill.cached_tokens, cache_write_tokens:r.cache_write_tokens??fill.cache_write_tokens,
      provider_cost_usd:r.provider_cost_usd??fill.provider_cost_usd,request_diagnostic}));
  }
  if (!rows.length) console.error('조건에 맞는 요청 진단 기록이 없습니다.');
} finally { db.close(); }
