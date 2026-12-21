#!/usr/bin/env node
/**
 * Pinned facts survive lossy history fold; tool JSON key preservation after truncate.
 * Also supports --compress-ab (fold on/off gap for soak).
 */
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const compressAb = process.argv.includes('--compress-ab');

const { applyHistoryContextCompress, applyHistoryContentBudget } = await import(
  '../core/dist/chat/history-budget.js'
);
const {
  resolveContextBudgets,
  usedContextLimitsFallback,
  DEFAULT_RESERVE_TOKENS,
} = await import('../core/dist/providers/model-context-limits.js');

const PIN_PATH = 'core/src/chat/history-budget.ts';
const PIN_NUM = 'budgetScale=7.8125';
const PIN_PRODUCT = 'MY Agent';

const longHist = [];
for (let i = 0; i < 16; i++) {
  longHist.push({
    role: 'user',
    content: `u${i} filler ${'질문내용입니다 '.repeat(30)} path=${PIN_PATH} num=${PIN_NUM}`,
  });
  longHist.push({
    role: 'assistant',
    content: `a${i} filler ${'답변내용입니다 '.repeat(30)} product=${PIN_PRODUCT}`,
  });
}

const env = {
  MY_AGENT_HISTORY_KEEP_RECENT: '4',
  MY_AGENT_HISTORY_COMPRESS_CHARS: '600',
};

let compressEvents = 0;
const compressed = applyHistoryContextCompress(longHist, env, {
  modelId: 'openai/gpt-5.6-sol',
  pinnedFacts: [PIN_PATH, PIN_NUM, `product:${PIN_PRODUCT}`],
  onCompress: (t) => {
    compressEvents += 1;
    assert.equal(t.compressed, true);
    assert.ok(t.foldedTurns >= 8);
    assert.ok(t.pinnedFactCount >= 3);
    assert.equal(t.usedFallback128k, false);
  },
});

assert.ok(compressed.length < longHist.length, 'fold must shorten history');
assert.match(compressed[0].content, /\[pinned facts\]/);
assert.ok(compressed[0].content.includes(PIN_PATH), 'pin path must survive fold');
assert.ok(compressed[0].content.includes(PIN_NUM), 'pin number must survive fold');
assert.ok(compressed[0].content.includes(`product:${PIN_PRODUCT}`), 'pin product must survive fold');
assert.ok(compressEvents >= 1);

const budgeted = applyHistoryContentBudget(longHist, env, {
  modelId: 'totally-unknown-model-xyz',
  pinnedFacts: [PIN_PATH],
});
assert.ok(budgeted[0]?.content?.includes(PIN_PATH));
assert.equal(usedContextLimitsFallback('totally-unknown-model-xyz'), true);

const budgets = resolveContextBudgets('openai/gpt-5.6-sol');
assert.ok(budgets.reserveTokens >= DEFAULT_RESERVE_TOKENS);
assert.equal(budgets.effectiveContextLength, budgets.contextLength - budgets.reserveTokens);

// IMP-ATT-03: vision/attach debit shrinks compress budget
const withVision = resolveContextBudgets('openai/gpt-5.6-sol', process.env, {
  visionImageCount: 2,
  attachmentChars: 4_000,
});
assert.ok(
  withVision.historyCompressChars < budgets.historyCompressChars,
  'vision/attach debit must reduce historyCompressChars',
);

// truncateToolResultForLlm was removed in update 36 (tool results go to the
// evidence store), so its check is gone.

// Sticky fold boundary: growing history (one question = user+assistant) must keep the
// same fold note while the tail fits; before, the boundary moved every question.
{
  const stickyEnv = { MY_AGENT_HISTORY_KEEP_RECENT: '4', MY_AGENT_HISTORY_COMPRESS_CHARS: '3000' };
  const store = new Map();
  const foldNoteStore = {
    load: (k) => store.get(k) ?? null,
    save: (k, sig, content, count) => store.set(k, { sig, content, count }),
  };
  const msg = (i, role) => ({ role, content: `${role[0]}${i} ${'내용 '.repeat(120)}` });
  const hist = [];
  for (let i = 0; i < 6; i++) hist.push(msg(i, 'user'), msg(i, 'assistant'));
  const key = `sticky-${Date.now()}`;
  const first = applyHistoryContextCompress(hist, stickyEnv, { foldNoteKey: key, foldNoteStore });
  assert.match(first[0].content, /\[history compress · /);
  let same = 0;
  for (let q = 6; q < 12; q++) {
    hist.push(msg(q, 'user'), msg(q, 'assistant'));
    const next = applyHistoryContextCompress(hist, stickyEnv, { foldNoteKey: key, foldNoteStore });
    if (next[0].content === first[0].content) same += 1;
    else break;
  }
  assert.ok(same >= 1, `fold note must stay byte-identical for the next question (same=${same})`);
  // Restart: in-memory cache is per key; a fresh key backed by the same stored entry reuses it.
  const restored = applyHistoryContextCompress(hist, stickyEnv, {
    foldNoteKey: key,
    foldNoteStore,
  });
  assert.ok(restored[0].content.startsWith('[history compress · '));
}

// Sliding by one exchange may reuse the note but not consume two extra recent messages.
{
  const rows = Array.from({ length: 14 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i}:` + 'a'.repeat(450) }));
  const env = { MY_AGENT_HISTORY_COMPRESS_CHARS: '4000', MY_AGENT_HISTORY_KEEP_RECENT: '6' };
  const opts = { foldNoteKey: 'slide-by-two' };
  const first = applyHistoryContextCompress(rows.slice(0,12), env, opts);
  const pair = rows.slice(0,2).map((m,i) => ({ role:m.role, text:m.content, position:i+1 }));
  let folded;
  const next = (read, extra = {}, batch = rows.slice(2)) => applyHistoryContextCompress(batch, env, {
    ...opts, olderHistory:{ count:2, read }, onCompress:t => { folded=t.foldedTurns; }, ...extra,
  });
  const kept = next(() => pair);
  assert.equal(kept[0].content, first[0].content);
  assert.equal(folded,6);
  assert.match(kept[1].content,/user: 6:.*\n- assistant: 7:/);
  assert.deepEqual(kept.slice(2),rows.slice(8));
  assert.notEqual(next(() => pair, {}, rows.slice(2).map((m,i)=>i===3?{...m,content:'edited'}:m))[0].content,first[0].content);
  for (const [i, read] of [()=>undefined,()=>{throw Error('offline')},()=>pair.slice(1),()=>[{...pair[0],text:'edited'},pair[1]],()=>pair].entries()) {
    applyHistoryContextCompress(rows.slice(0,12),env,opts);
    assert.notEqual(next(read,i===4?{pinnedFacts:['updated']}:{} )[0].content,first[0].content);
  }
}

// A short over-budget window used to collapse all but the last two messages.
{
  const rows = Array.from({ length: 12 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', content: `BEGIN${i} ${'x'.repeat(550)} END${i}`,
  }));
  const budget = { MY_AGENT_HISTORY_COMPRESS_CHARS: '4000', MY_AGENT_HISTORY_KEEP_RECENT: '6' };
  let saved;
  const foldNoteStore = { load: () => saved, save: (_, sig, content, count) => { saved = { sig, content, count }; } };
  const fold = (key, pin) => applyHistoryContextCompress(rows, budget, { foldNoteKey: key, foldNoteStore, pinnedFacts: [pin, pin] });
  const first = fold('live-history', 'old');
  assert.deepEqual(first.slice(1), rows.slice(-6));
  assert.match(first[0].content, /BEGIN0 .*END0/);
  assert.match(first[0].content, /BEGIN1 .*END1/);
  const changed = fold('live-history', 'new');
  assert.equal(changed[0].content.split('- new').length, 2);
  assert.ok(!changed[0].content.includes('- old'));
  assert.deepEqual(fold('fresh-memory', 'new'), changed);
  assert.match(fold('restart-history', 'latest')[0].content, /- latest/);
  const [answer] = applyHistoryContentBudget([rows[1]], { MY_AGENT_HISTORY_ASSISTANT_MAX_CHARS: '500' });
  assert.ok(answer.content.length <= 500 && answer.content.endsWith('END1'));
  assert.ok(rows[1].content.length > 500);
  const replay = { role: 'user', content: 'stored', model_user: 'actual text', model_context: 'ctx', model_image_note: 'image' };
  let before;
  applyHistoryContextCompress([replay], budget, { onCompress: t => { before = t.charsBefore; } });
  assert.equal(before, 'ctxactual text\n\nimage'.length);
  for (let n = 7; n <= 80; n++) {
    const batch = Array.from({ length: n }, (_, i) => rows[i % rows.length]);
    const out = applyHistoryContextCompress(batch, budget);
    assert.deepEqual(out.slice(-6), batch.slice(-6));
    if (n >= 8) {
      assert.match(out[0].content, /^\[history compress/);
      assert.ok(out.slice(1).reduce((sum, m) => sum + m.content.length, 0) <= 4000);
    }
  }
}

if (compressAb) {
  const offEnv = { ...env, MY_AGENT_HISTORY_COMPRESS_CHARS: '999999999' };
  const noFold = applyHistoryContextCompress(longHist, offEnv, {
    pinnedFacts: [PIN_PATH, PIN_NUM],
  });
  const withFold = applyHistoryContextCompress(longHist, env, {
    pinnedFacts: [PIN_PATH, PIN_NUM],
  });
  const chars = (ms) => ms.reduce((n, m) => n + String(m.content || '').length, 0);
  const gap = {
    turnsOff: noFold.length,
    turnsOn: withFold.length,
    charsOff: chars(noFold),
    charsOn: chars(withFold),
    pinSurvivesOn: withFold[0]?.content?.includes(PIN_PATH) === true,
    pinSurvivesOff: noFold.some((m) => String(m.content || '').includes(PIN_PATH)),
  };
  assert.ok(gap.turnsOn < gap.turnsOff, 'compress-ab: fold must reduce turns');
  assert.ok(gap.charsOn < gap.charsOff, 'compress-ab: fold must reduce chars');
  assert.equal(gap.pinSurvivesOn, true);
  const outDir = path.join(root, 'data', '_fpv');
  mkdirSync(outDir, { recursive: true });
  const fp = path.join(outDir, 'compress-ab.json');
  writeFileSync(fp, `${JSON.stringify({ ok: true, gap }, null, 2)}\n`);
  console.log(`compress-ab ok → ${fp}`);
}

console.log('verify-history-compress: ok');
