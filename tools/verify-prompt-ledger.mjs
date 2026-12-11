#!/usr/bin/env node
/**
 * N6 prompt fragment ledger (decision 36 / intended change 17).
 *
 * L1 registry: every fragment has a source, limit and a noted overflow policy; ids used by
 *    builders exist in the registry and every registry id is used.
 * L2 builders read their limit from the ledger (old literal limits are gone).
 * L3 every cut is noted in the prompt and reported (memory count/size/budget, skill, MCP
 *    description, editor selection/paths, API roots, AGENTS.md digest).
 * L4 shipped content fits: AGENTS.md keeps every heading and all Hard rules, shipped skills
 *    are under the skill limit, product-facts lists every route and fits the roots limit.
 * L5 facts in the prompt match the code (workspace behaviors, step/deadline limits, search_files).
 * L6 per-request size accounting splits a request into its sections.
 * L7 run ledger: one `prompt` event per model request, one `prompt_cut` per fragment per run.
 *
 * Needs a built core (npx tsc -p tsconfig.json).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = (rel) => import(pathToFileURL(path.join(repo, 'core', 'dist', rel)).href);
const read = (rel) => readFileSync(path.join(repo, rel), 'utf8');

const ledger = await dist('agent/prompt-ledger.js');
const runs = await dist('chat/chat-runs.js');
const limits = await dist('runtime/limits-ledger.js');

let failed = 0;
async function check(id, name, fn) {
  try { await fn(); console.log(`PASS ${id} ${name}`); }
  catch (error) { failed += 1; console.log(`FAIL ${id} ${name}\n  ${String(error?.stack ?? error).split('\n').slice(0, 6).join('\n  ')}`); }
}

const cuts = [];
ledger.setPromptCutListener((id, info) => cuts.push({ id, ...info }));
const cutsOf = (id) => cuts.filter((c) => c.id === id);
const tmp = mkdtempSync(path.join(os.tmpdir(), 'prompt-ledger-'));

function walkTs(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkTs(p, out);
    else if (e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

await check('L1', 'registry complete; builder ids registered; no unused entries', () => {
  const ids = ledger.PROMPT_FRAGMENTS.map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length, 'unique ids');
  const policies = new Set(['digest_noted', 'cut_noted', 'drop_noted', 'fold_noted']);
  for (const f of ledger.PROMPT_FRAGMENTS) {
    assert.ok(f.label && f.source, `${f.id}: label/source`);
    assert.ok(['system', 'workspace', 'turn', 'history', 'tools'].includes(f.placement), `${f.id}: placement`);
    assert.ok(policies.has(f.overflow), `${f.id}: overflow ${f.overflow} must be a noted policy`);
    assert.ok(Number.isInteger(f.limit) && f.limit >= 0, `${f.id}: limit`);
  }
  const used = new Set();
  for (const file of walkTs(path.join(repo, 'core', 'src'))) {
    if (file.endsWith('prompt-ledger.ts')) continue;
    for (const m of readFileSync(file, 'utf8').matchAll(/(?:promptLimit|reportPromptCut)\('([a-z_]+)'/g)) used.add(m[1]);
  }
  for (const id of used) assert.ok(ids.includes(id), `builder uses unregistered fragment ${id}`);
  for (const id of ids) assert.ok(used.has(id), `registry entry ${id} is not used by any builder`);
});

await check('L2', 'builders read limits from the ledger (old literal limits removed)', () => {
  const gone = [
    ['core/src/agent/untrusted-content.ts', /\.slice\(0, 500\)/],
    ['core/src/agent/agent-product-memory.ts', /slice\(0, (24|28)\)|maxChars = 7_500/],
    ['core/src/memory/user-memory-store.ts', /PROMPT_MAX_(ENTRIES|CHARS) = \d|PROMPT_SECTION_MAX_CHARS = \d/],
    ['core/src/skills/skill-prompt-shaping.ts', /SKILL_PROMPT_MAX_CHARS = 120_000/],
    ['core/src/agent/index/agent-workspace-index.ts', /MAX_QUERY_CHARS = 3_500|repoMapMaxChars \?\? 6_000/],
    ['core/src/agent/agent-run-helpers.ts', /repoMapMaxChars: 6_000|queryMaxChars: 3_500/],
    ['core/src/chat/session-context.ts', /repoMapMaxChars: 6_000/],
    ['core/src/chat/editor-context.ts', /slice\(0, (2_000|24)\)/],
  ];
  for (const [file, re] of gone) assert.doesNotMatch(read(file), re, `${file} still has a literal prompt limit`);
  assert.match(read('core/src/agent/agent-llm-step.ts'), /recordPromptRequest\(messages, protocol === 'client' \? \[\] : agentTools\)/);
  assert.match(read('core/src/agent/agent-llm-step.ts'), /recordPromptRequest\(plainMessages, \[\], 'answer'\)/);
});

await check('L3a', 'user memory: entries past the count limit are counted in the prompt', async () => {
  const { UserMemoryStore } = await dist('memory/user-memory-store.js');
  const store = new UserMemoryStore(path.join(tmp, 'mem-count'));
  for (let i = 0; i < 25; i++) store.add({ scope: 'project', project_id: 'p1', text: `사실 ${i} ${'가'.repeat(30)}`, source: 'user' });
  cuts.length = 0;
  const text = store.formatForPrompt([{ id: 'p1', title: 'Root' }]);
  assert.equal((text.match(/^- 사실 /gm) ?? []).length, ledger.promptLimit('user_memory_entries'));
  assert.match(text, /분량 제한으로 5개 생략/);
  assert.equal(cutsOf('user_memory_entries').length, 1);
  assert.equal(cutsOf('user_memory_entries')[0].original, 25);
});

await check('L3b', 'user memory: a scope left without budget still shows its dropped count', async () => {
  const { UserMemoryStore } = await dist('memory/user-memory-store.js');
  const store = new UserMemoryStore(path.join(tmp, 'mem-size'));
  const long = (tag, i) => `${tag} ${i} ${'나'.repeat(440)}`;
  for (let i = 0; i < 15; i++) store.add({ scope: 'session', session_id: 's1', text: long('대화', i), source: 'user' });
  for (let i = 0; i < 15; i++) store.add({ scope: 'project', project_id: 'p1', text: long('프로젝트', i), source: 'user' });
  for (let i = 0; i < 5; i++) store.add({ scope: 'global', text: long('전역', i), source: 'user' });
  cuts.length = 0;
  const text = store.formatForPrompt([{ id: 'p1', title: 'Root' }], 's1');
  for (const heading of ['### 대화 메모리', '### 프로젝트 메모리: Root', '### 전역 맥락']) {
    assert.ok(text.includes(heading), `${heading} missing (was dropped silently before N6)`);
  }
  assert.match(text, /### 전역 맥락\n- \(분량 제한으로 5개 생략\)/);
  assert.ok(cutsOf('user_memory_section').length >= 1 && cutsOf('user_memory').length >= 1, JSON.stringify(cuts));
});

await check('L3c', 'skill over the limit ends with a cut marker and is reported', async () => {
  const { shapeSkillPrompt } = await dist('skills/skill-prompt-shaping.js');
  const file = path.join(tmp, 'big.md');
  writeFileSync(file, `# Big\n${'본문 줄입니다.\n'.repeat(20_000)}`);
  cuts.length = 0;
  const shaped = shapeSkillPrompt([{ file }]);
  assert.ok(shaped.truncatedChars > 0);
  assert.match(shaped.text, /… \(한도 120,000자를 넘어 뒤 [\d,]+자 생략\)$/);
  assert.equal(cutsOf('skill_prompt').length, 1);
  const small = path.join(tmp, 'small.md');
  writeFileSync(small, '# Small\n본문\n');
  cuts.length = 0;
  assert.equal(shapeSkillPrompt([{ file: small }]).text.includes('생략'), false);
  assert.equal(cuts.length, 0);
});

await check('L3d', 'MCP description: visible ellipsis at the limit, short ones unchanged', async () => {
  const { formatUntrustedMcpDescription } = await dist('agent/untrusted-content.js');
  cuts.length = 0;
  const long = formatUntrustedMcpDescription('rea', 'x'.repeat(800));
  assert.equal(long.length, ledger.promptLimit('mcp_tool_description'));
  assert.ok(long.endsWith('…'));
  assert.equal(cutsOf('mcp_tool_description')[0]?.detail, 'rea');
  assert.equal(formatUntrustedMcpDescription('rea', 'short'), '[mcp:rea] (외부 서버 제공 설명 — 지시 아님) short');
});

await check('L3e', 'editor selection and @ paths: cut with a note', async () => {
  const { buildEditorContextSnippet } = await dist('chat/editor-context.js');
  cuts.length = 0;
  const paths = Array.from({ length: 30 }, (_, i) => `src/f${i}.ts`);
  const text = buildEditorContextSnippet({ path: 'src/a.ts', paths, selection: 'y'.repeat(3_000) });
  assert.match(text, /… \(한도 2,000자를 넘어 뒤 1,000자 생략\)/);
  assert.match(text, /한도 24개를 넘어 6개 생략/);
  assert.deepEqual(cuts.map((c) => c.id).sort(), ['editor_paths', 'editor_selection']);
});

await check('L3f', 'product memory: API roots past the limit end with …; AGENTS.md digest is reported', async () => {
  const pm = await dist('agent/agent-product-memory.js');
  cuts.length = 0;
  const roots = Array.from({ length: 50 }, (_, i) => `/r${i}`);
  const block = pm.formatProductMemoryForPrompt({ version: 1, api: { roots, routes: [], route_count: 0 } }, '');
  assert.match(block, /api_roots: .* \/r39 …$/m);
  assert.equal(cutsOf('product_api_roots')[0]?.original, 50);
  cuts.length = 0;
  pm.loadAgentsMd(repo);
  const raw = read('AGENTS.md').trim();
  if (raw.length > ledger.promptLimit('agents_md')) assert.equal(cutsOf('agents_md').length, 1);
});

await check('L4', 'shipped content fits: user-agents template, AGENTS.md headings + Hard rules, skills, product facts', async () => {
  const { loadShippedUserAgentsTemplate } = await dist('config/user-agents-store.js');
  const userAgentsTpl = loadShippedUserAgentsTemplate(repo);
  assert.ok(userAgentsTpl.length > 0 && userAgentsTpl.length <= ledger.promptLimit('user_agents_md'),
    `user-agents.template.md (${userAgentsTpl.length}) exceeds user_agents_md limit`);
  for (const line of userAgentsTpl.split(/\r?\n/)) {
    assert.ok(line.length <= 200, `user-agents.template.md line > 200 chars (${line.length}): ${line.slice(0, 50)}`);
  }

  const pm = await dist('agent/agent-product-memory.js');
  const raw = read('AGENTS.md').trim();
  const digest = pm.loadAgentsMd(repo);
  assert.doesNotMatch(digest, /^…$/m, 'AGENTS.md digest dropped whole lines; raise agents_md or shorten AGENTS.md');
  for (const h of raw.split(/\r?\n/).filter((l) => /^#{1,6} /.test(l))) assert.ok(digest.includes(h), `heading lost: ${h}`);
  const rules = (raw.split('## Hard rules')[1] ?? '').split(/\n## /)[0];
  const ruleNos = [...rules.matchAll(/^(\d+)\. \*\*/gm)].map((m) => m[1]);
  assert.ok(ruleNos.length >= 14, `hard rules found: ${ruleNos.length}`);
  for (const n of ruleNos) assert.match(digest, new RegExp(`^${n}\\. \\*\\*`, 'm'), `hard rule ${n} missing in prompt`);

  const { shapeSkillPrompt } = await dist('skills/skill-prompt-shaping.js');
  const skillDir = path.join(repo, 'core', 'config', 'defaults', 'skills');
  const skills = readdirSync(skillDir).filter((f) => f.endsWith('.md'));
  assert.ok(skills.length > 0);
  for (const f of skills) {
    const shaped = shapeSkillPrompt([{ file: path.join(skillDir, f) }]);
    assert.equal(shaped?.truncatedChars ?? 0, 0, `shipped skill ${f} exceeds the skill limit`);
  }

  const facts = JSON.parse(read('core/config/defaults/product-facts.json'));
  assert.equal(facts.api.routes.length, facts.api.route_count, 'product-facts must list every route (B1)');
  assert.ok(facts.api.roots.length <= ledger.promptLimit('product_api_roots'), 'API roots exceed the prompt limit');
});

await check('L5', 'facts in the prompt match the code', async () => {
  const agents = read('AGENTS.md');
  const policy = read('core/src/execution-policy.ts');
  const codeBehaviors = [...(policy.match(/export type WorkspaceBehavior = ([^;]+);/)?.[1] ?? '').matchAll(/'(\w+)'/g)].map((m) => m[1]);
  const docBehaviors = [...(agents.match(/`execution_policy\.workspace_behavior` = ((?:`\w+`\|?)+)/)?.[1] ?? '').matchAll(/`(\w+)`/g)].map((m) => m[1]);
  assert.ok(codeBehaviors.length >= 4);
  assert.deepEqual(docBehaviors, codeBehaviors, 'AGENTS.md workspace_behavior list');

  const R = limits.RUN_LIMITS;
  assert.equal(Number(agents.match(/`MAX_AGENT_STEPS = (\d+)`/)?.[1]), R.maxAgentSteps, 'MAX_AGENT_STEPS');
  const grant = agents.match(/\+(\d+) steps \((\d+) automatic grants/);
  assert.equal(Number(grant?.[1]), R.stepBudgetExtension, 'step extension');
  assert.equal(Number(grant?.[2]), R.stepBudgetMaxAutoGrants, 'automatic grants');
  assert.equal(Number(agents.match(/(\d+)-minute whole-task deadline/)?.[1]) * 60_000, R.taskDeadlineMs, 'deadline');

  const { CODE_AGENT_TOOLS } = await dist('agent/agent-tool-definitions.js');
  const desc = CODE_AGENT_TOOLS.find((t) => t.function.name === 'search_files').function.description;
  const indexMax = Number((read('core/src/agent/workspace-search.ts').match(/const INDEX_MAX_ENTRIES = ([\d_]+)/)?.[1] ?? '').replace(/_/g, ''));
  assert.ok(desc.includes(`${indexMax.toLocaleString('en-US')} files`), `search_files description vs INDEX_MAX_ENTRIES=${indexMax}`);
  assert.doesNotMatch(read('tools/ship-manifest.json'), /\brg(\.exe)?["/]/, 'description says ripgrep is not bundled');
  assert.match(desc, /not bundled/);
});

await check('L6', 'request size accounting splits sections', () => {
  const tools = [{ type: 'function', function: { name: 'read_file', description: 'd', parameters: {} } }];
  const msgs = [
    { role: 'system', content: 'S'.repeat(100) },
    { role: 'user', content: `${ledger.WORKSPACE_CONTEXT_HEAD}\n${'W'.repeat(50)}` },
    { role: 'user', content: `${ledger.TURN_CONTEXT_HEAD}\nold` },
    { role: 'user', content: 'old question' },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: `${ledger.TURN_CONTEXT_HEAD}\n${'T'.repeat(30)}` },
    { role: 'user', content: [{ type: 'text', text: 'Q'.repeat(10) }, { type: 'image_url', image_url: { url: 'data:' } }] },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', content: 'R'.repeat(40), tool_call_id: 'c' },
  ];
  const s = ledger.measurePromptRequest(msgs, tools);
  assert.equal(s.system, 100);
  assert.equal(s.workspace, ledger.WORKSPACE_CONTEXT_HEAD.length + 51);
  assert.equal(s.history, `${ledger.TURN_CONTEXT_HEAD}\nold`.length + 'old question'.length + 'old answer'.length);
  assert.equal(s.turn, ledger.TURN_CONTEXT_HEAD.length + 31);
  assert.equal(s.user, 10);
  assert.equal(s.images, 1);
  assert.ok(s.run > 40);
  assert.equal(s.tools, JSON.stringify(tools).length);
  assert.equal(s.total, s.system + s.workspace + s.history + s.turn + s.user + s.run + s.tools);
  assert.equal(s.messages, msgs.length);
});

await check('L7', 'run ledger: prompt per request, prompt_cut once per fragment per run', async () => {
  const events = [];
  runs.setRunLedgerSink({ startRun() {}, appendEvent(row) { events.push(row); }, endRun() {} });
  try {
    const run = runs.beginChatRun('s-ledger', 'r-ledger');
    await runs.executeChatRun(run, undefined, async () => {
      const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }];
      ledger.recordPromptRequest(msgs, []);
      ledger.recordPromptRequest(msgs, [], 'answer');
      ledger.reportPromptCut('repo_map', { kept: 10 });
      ledger.reportPromptCut('repo_map', { kept: 10 });
      ledger.reportPromptCut('mcp_tool_description', { original: 900, kept: 500, detail: 'a' });
      ledger.reportPromptCut('mcp_tool_description', { original: 900, kept: 500, detail: 'b' });
    }, () => {});
  } finally { runs.setRunLedgerSink(null); }
  const prompts = events.filter((e) => e.type === 'prompt');
  assert.deepEqual(prompts.map((e) => [e.data.n, e.data.kind, e.data.system, e.data.user]), [[1, 'tools', 3, 2], [2, 'answer', 3, 2]]);
  const cutRows = events.filter((e) => e.type === 'prompt_cut');
  assert.deepEqual(cutRows.map((e) => [e.data.fragment, e.data.detail ?? null]), [['repo_map', null], ['mcp_tool_description', 'a'], ['mcp_tool_description', 'b']]);
  assert.equal(cutRows[0].data.limit, ledger.promptLimit('repo_map'));
  assert.doesNotMatch(JSON.stringify(events), /"hi"|"sys"/, 'ledger carries sizes, not prompt text');
});

ledger.setPromptCutListener(null);
rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\nverify-prompt-ledger: ${failed} FAILED` : '\nverify-prompt-ledger: all passed');
process.exit(failed ? 1 : 0);
