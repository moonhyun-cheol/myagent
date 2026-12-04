import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';
import { SessionStore } from '../core/dist/sessions/session-store.js';
import { sweepSessionTemp } from '../core/dist/sessions/session-temp-gc.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'session-sqlite-'));
const dir = path.join(root, 'data', 'sessions');
mkdirSync(dir, { recursive: true });
const at = '2026-01-01T00:00:00.000Z';
const msg = (i) => ({ role: i % 2 ? 'assistant' : 'user', content: `기록 ${i} 🖼`, at });
const attachmentId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const legacy = { id: 'legacy', title: '업무 기록', created_at: at, updated_at: at,
  project_id: 'project-a', workspace_project_id: 'workspace-a', preferred_model: 'test/model',
  messages: Array.from({ length: 120 }, (_, i) => msg(i)),
  responses_state: { version: 1, mode: 'client_replay', provider_id: 'p', model_id: 'm', next_message_index: 120, updated_at: at },
};
legacy.messages[0].attachments = [{ id: attachmentId, name: '원본.png', mime: 'image/png', url: `/attachments/${attachmentId}` }];
legacy.messages[1].image_urls = ['/outputs/images/legacy/old.png'];
legacy.messages[1].reasoning = { version: 1, format: 'public_summary', content: '공개 작업 요약' };
const original = JSON.stringify(legacy, null, 2);
writeFileSync(path.join(dir, 'legacy.json'), original);
const imageDir = path.join(root, 'data', 'outputs', 'images', 'legacy');
const attachmentDir = path.join(root, 'data', 'attachments', 'legacy');
mkdirSync(imageDir, { recursive: true }); mkdirSync(attachmentDir, { recursive: true });
writeFileSync(path.join(imageDir, 'old.png'), 'image fixture');
writeFileSync(path.join(attachmentDir, `${attachmentId}_original.png`), 'attachment fixture');
try {
  let store = new SessionStore(dir, root);
  assert.deepEqual(store.load('legacy').messages, legacy.messages);
  // Continuation state moves to its own table: same value, not part of the loaded record.
  assert.deepEqual(store.responsesState('legacy', 'p', 'm', 'client_replay'), legacy.responses_state);
  assert.equal(store.load('legacy').responses_state, undefined);
  assert.equal(readFileSync(path.join(dir, 'legacy.json'), 'utf8'), original);
  for (let i = 120; i < 282; i++) store.append('legacy', msg(i));
  store = new SessionStore(dir, root);
  assert.equal(store.load('legacy').messages.length, 282);
  assert.deepEqual(store.load('legacy').messages[0], legacy.messages[0]);
  assert.equal(store.list()[0].message_count, 282);
  assert.equal(store.list()[0].workspace_project_id, 'workspace-a');
  assert.equal(store.recentMessages('legacy', 20).length, 20);
  assert.equal(store.recentMessages('legacy', 0).length, 0);
  assert.equal(store.recentMessages('legacy', 1)[0].content, msg(281).content);
  assert.equal(store.publicRecord(store.load('legacy')).responses_state, undefined);
  console.log('PASS: JSON byte preservation, metadata/reasoning/attachment migration, 282-message retention, bounded recent');

  let before; let recovered = [];
  do {
    const page = store.messagePage('legacy', 37, before);
    recovered = [...page.messages, ...recovered];
    before = page.next_before;
    if (!page.has_more) break;
  } while (true);
  assert.deepEqual(recovered, store.load('legacy').messages);
  const first = store.messagePage('legacy', 50);
  store.append('legacy', msg(282));
  assert.equal(store.messagePage('legacy', 50, first.next_before).messages.at(-1).content, msg(231).content);
  assert.equal(store.messagePage('missing'), null);
  assert.throws(() => store.messagePage('legacy', 0), /INVALID_MESSAGE_PAGE/);
  assert.throws(() => store.messagePage('legacy', 201), /INVALID_MESSAGE_PAGE/);
  assert.throws(() => store.messagePage('legacy', 50, NaN), /INVALID_MESSAGE_PAGE/);
  console.log('PASS: complete cursor traversal, append between pages, invalid/empty queries');

  // Recent-first open: metadata + newest page; older pages continue from its cursor.
  const recent = store.loadRecent('legacy', 40);
  const full = store.load('legacy').messages;
  assert.equal(recent.messages.length, 40);
  assert.deepEqual(recent.messages, full.slice(-40));
  assert.equal(recent.messages_page.has_more, true);
  assert.equal(recent.title, '업무 기록');
  assert.equal(recent.workspace_project_id, 'workspace-a');
  assert.ok(recent.execution_policy);
  let restoredFromRecent = recent.messages; let cursor = recent.messages_page.next_before;
  while (cursor !== null) {
    const older = store.messagePage('legacy', 40, cursor);
    restoredFromRecent = [...older.messages, ...restoredFromRecent];
    cursor = older.has_more ? older.next_before : null;
  }
  assert.deepEqual(restoredFromRecent, full);
  const whole = store.loadRecent('legacy', 200);
  assert.equal(store.loadRecent('missing', 40), null);
  assert.throws(() => store.loadRecent('legacy', 0), /INVALID_MESSAGE_PAGE/);
  assert.throws(() => store.loadRecent('legacy', 201), /INVALID_MESSAGE_PAGE/);
  assert.equal(whole.messages_page.has_more, true);
  console.log('PASS: loadRecent newest page + cursor rebuilds the full transcript');

  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { SessionStore } from ${JSON.stringify(new URL('../core/dist/sessions/session-store.js', import.meta.url).href)};
    const s = new SessionStore(${JSON.stringify(dir)}, ${JSON.stringify(root)});
    assert.equal(s.load('legacy').messages.length, 283);
    assert.equal(s.load('legacy').messages[0].attachments[0].id, ${JSON.stringify(attachmentId)});
  `], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  sweepSessionTemp(root, store.loadAll());
  assert.ok(existsSync(path.join(imageDir, 'old.png')));
  assert.ok(existsSync(path.join(attachmentDir, `${attachmentId}_original.png`)));
  console.log('PASS: separate-process restart and old image/attachment files survive GC');

  // Deliberate insert failure verifies metadata and message changes roll back together.
  const dbPath = path.join(dir, 'sessions.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TRIGGER reject_message BEFORE INSERT ON messages
    WHEN NEW.body LIKE '%FAIL_INJECT%' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
  const previous = store.load('legacy');
  assert.throws(() => store.append('legacy', { role: 'user', content: 'FAIL_INJECT', at }), /injected failure/);
  assert.deepEqual(store.load('legacy'), previous);
  db.exec('DROP TRIGGER reject_message');
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();
  console.log('PASS: atomic rollback, integrity_check, foreign keys');

  store.ensure('policy', { execution_policy: { reasoning: 'high', autopilot: 'on', approval: 'autopilot' } });
  store.setExecutionPolicy('policy', { reasoning: 'medium', autopilot: 'auto', approval: 'delegate' });
  store.saveResponsesState('policy', legacy.responses_state);
  store.saveResponsesState('policy', { ...legacy.responses_state, model_id: 'agent-model' }, 'agent');
  const policyReload = new SessionStore(dir, root);
  assert.deepEqual(policyReload.load('policy').execution_policy, {
    reasoning: 'medium',
    autopilot: 'auto',
    approval: 'delegate',
    workspace_behavior: 'agent',
  });
  assert.deepEqual(policyReload.responsesState('policy', 'p', 'm', 'client_replay'), legacy.responses_state);
  assert.equal(policyReload.responsesStates('policy').agent.model_id, 'agent-model');
  assert.equal(policyReload.publicRecord(policyReload.load('policy')).responses_states, undefined);
  policyReload.clearResponsesState('policy', 'agent');
  assert.equal(policyReload.responsesStates('policy').agent, undefined);
  assert.deepEqual(policyReload.responsesStates('policy').chat, legacy.responses_state);
  // An older build may still write state into the metadata body: the next open moves it out.
  {
    const raw = new DatabaseSync(path.join(dir, 'sessions.sqlite'));
    raw.prepare(`UPDATE sessions SET body = json_set(body, '$.responses_states', json(?)) WHERE id = 'policy'`)
      .run(JSON.stringify({ agent: { ...legacy.responses_state, model_id: 'old-build' } }));
    raw.close();
    const split = new SessionStore(dir, root);
    assert.equal(split.responsesStates('policy').agent.model_id, 'old-build');
    const check = new DatabaseSync(path.join(dir, 'sessions.sqlite'), { readOnly: true });
    assert.equal(check.prepare(`SELECT json_type(body, '$.responses_states') AS t FROM sessions WHERE id = 'policy'`).get().t, null);
    check.close();
  }
  // Usage patch touches only the newest assistant row.
  store.append('policy', { role: 'user', content: '질문', at });
  store.append('policy', { role: 'assistant', content: '답', at });
  assert.equal(store.setLastAssistantUsage('policy', { input_tokens: 7, output_tokens: 3 }), true);
  assert.deepEqual(store.load('policy').messages.at(-1).usage, { input_tokens: 7, output_tokens: 3 });
  assert.equal(store.load('policy').messages.at(-2).usage, undefined);
  store.popLastTurn('policy');
  assert.deepEqual(store.responsesStates('policy'), {});
  console.log('PASS: execution policy and private continuation lanes persist independently');

  // B21/B22: existence and metadata without reading message rows; same id rules as load.
  {
    store.setPinnedInstructions('policy', ['항상 한국어']);
    assert.equal(store.exists('policy'), true);
    assert.equal(store.exists('missing-session'), false);
    for (const bad of ['', '../policy', 'po/licy', 'policy\\x', '..', 'a'.repeat(500)]) {
      assert.equal(store.exists(bad), store.load(bad) !== null, `exists(${JSON.stringify(bad)})`);
      assert.equal(store.loadMeta(bad) === null, store.load(bad) === null, `loadMeta(${JSON.stringify(bad)})`);
    }
    const meta = store.loadMeta('policy');
    const loaded = store.load('policy');
    assert.equal('messages' in meta, false);
    const { messages: _m, ...loadedMeta } = loaded;
    assert.deepEqual(meta, loadedMeta);
    assert.deepEqual(store.getPinnedInstructions('policy'), ['항상 한국어']);
    // A legacy body that still carries an inline transcript is hidden from metadata callers.
    const raw = new DatabaseSync(path.join(dir, 'sessions.sqlite'));
    raw.prepare(`UPDATE sessions SET body = json_set(body, '$.messages', json('[{"role":"user","content":"x"}]')) WHERE id = 'policy'`).run();
    raw.close();
    assert.equal('messages' in store.loadMeta('policy'), false);
    store.ensure('tomb-check', {});
    assert.equal(store.exists('tomb-check'), true);
    assert.ok(store.delete('tomb-check'));
    assert.equal(store.exists('tomb-check'), false);
    assert.equal(store.loadMeta('tomb-check'), null);
    // Route guards use exists(): todos and pinned-instructions stay 404 for unknown ids.
    const src = readFileSync(new URL('../core/src/routes/dispatch.ts', import.meta.url), 'utf8');
    const todoBranch = src.slice(src.indexOf('      if (sessionTodoMatch && method ==='), src.indexOf('      if (sessionPinnedMatch && method ==='));
    assert.ok(todoBranch.includes('sessionStore.exists(sid)') && !todoBranch.includes('sessionStore.load('));
    const pinnedBranch = src.slice(src.indexOf("      if (sessionPinnedMatch && method === 'GET')"), src.indexOf("      if (sessionPinnedMatch && method === 'PUT')"));
    assert.ok(pinnedBranch.includes('sessionStore.exists(') && !pinnedBranch.includes('sessionStore.load('));
  }
  // B22: policy change and append are metadata-only; message rows and drafts stay intact.
  {
    store.ensure('meta-write', {});
    store.append('meta-write', { role: 'user', content: '첫 질문입니다', at });
    store.append('meta-write', { role: 'assistant', content: '답', at });
    const before = store.load('meta-write').messages;
    const rec = store.setExecutionPolicy('meta-write', { reasoning: 'low', autopilot: 'off', approval: 'ask' });
    assert.equal('messages' in rec, false);
    assert.equal(store.setExecutionPolicy('missing-session', { reasoning: 'low' }), null);
    const after = store.load('meta-write');
    assert.deepEqual(after.messages, before);
    assert.equal(after.title, '첫 질문입니다');
    assert.equal(after.execution_policy.reasoning, 'low');
    const appended = store.append('meta-write', { role: 'user', content: '두 번째', at });
    assert.equal('messages' in appended, false);
    assert.equal(store.load('meta-write').messages.length, 3);
  }
  console.log('PASS: exists/loadMeta (missing, deleted, invalid ids), no transcript in metadata, route guards, metadata-only policy/append');

  const imported = store.importPortable({ conversation: { title: '긴 기록', messages: Array.from({ length: 3000 }, (_, i) => msg(i)) } });
  assert.equal(store.load(imported.id).messages.length, 3000);
  store.rename(imported.id, '수정');
  assert.equal(store.load(imported.id).messages.length, 3000);
  assert.equal(store.popLastTurn(imported.id).removed, 2);
  assert.equal(store.load(imported.id).messages.length, 2998);
  store.replaceWithSummary(imported.id, '요약', '새 요약 챗');
  assert.equal(store.load(imported.id).messages.length, 1);
  assert.equal(store.load('legacy').messages.length, 283);
  assert.ok(store.delete('legacy'));
  store = new SessionStore(dir, root);
  assert.equal(store.load('legacy'), null);
  assert.equal(readFileSync(path.join(dir, 'legacy.json'), 'utf8'), original);
  assert.equal(existsSync(path.join(imageDir, 'old.png')), false);
  assert.equal(store.delete('legacy'), false);
  console.log('PASS: 3000-message import, metadata edits, explicit undo/summary, deletion without JSON resurrection');

  const brokenDir = path.join(root, 'broken'); mkdirSync(brokenDir);
  writeFileSync(path.join(brokenDir, 'bad.json'), '{broken');
  assert.throws(() => new SessionStore(brokenDir, root));
  assert.equal(readFileSync(path.join(brokenDir, 'bad.json'), 'utf8'), '{broken');
  writeFileSync(path.join(brokenDir, 'bad.json'), JSON.stringify({ ...legacy, id: 'bad' }));
  assert.equal(new SessionStore(brokenDir, root).load('bad').messages.length, 120);
  const futureDir = path.join(root, 'future'); mkdirSync(futureDir);
  const future = new DatabaseSync(path.join(futureDir, 'sessions.sqlite'));
  future.exec('PRAGMA user_version = 99'); future.close();
  assert.throws(() => new SessionStore(futureDir, root), /VERSION_UNSUPPORTED/);
  console.log('PASS: corrupt JSON fails closed, repair/retry, future schema refusal');

  // Execute the actual route branch in isolation; no live product data/server used.
  const source = readFileSync(new URL('../core/src/routes/dispatch.ts', import.meta.url), 'utf8');
  const branch = source.slice(source.indexOf('      const messagePageMatch ='), source.indexOf('      const sessionMatch ='));
  assert.ok(branch.includes('messagePage('));
  const js = ts.transpileModule(branch, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const fn = new Function('url', 'method', 'sessionStore', 'res', 'sendJson', 'liveRunView', js);
  const run = (url, method, s, res, send) => fn(url, method, s, res, send, () => null);
  const query = (suffix) => run(new URL(`http://test/sessions/${imported.id}/messages${suffix}`), 'GET', store, {}, (_, status, body) => ({ status, body }));
  assert.equal(query('?limit=1').status, 200);
  assert.equal(query('?limit=1').body.messages.length, 1);
  for (const suffix of ['?limit=0', '?limit=201', '?limit=no', '?before=-1', '?before=1.5']) assert.equal(query(suffix).status, 400);
  assert.equal(run(new URL('http://test/sessions/missing/messages'), 'GET', store, {}, (_, status) => status), 404);
  console.log('PASS: actual page route branch success/validation/404 (isolated, not HTTP E2E)');

  // GET /sessions/:id branch: ?recent=N vs the unchanged full response.
  const sessionStart = source.indexOf('      const sessionMatch =');
  const sessionBranch = `${source.slice(sessionStart, source.indexOf("        if (method === 'PUT') {", sessionStart))}}`;
  assert.ok(sessionBranch.includes('loadRecent('));
  const sessionJs = ts.transpileModule(sessionBranch, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const sessionFn = new Function('url', 'method', 'sessionStore', 'res', 'sendJson', 'liveRunView', 'license', sessionJs);
  const routeRec = store.importPortable({ conversation: { title: '경로', messages: Array.from({ length: 100 }, (_, i) => msg(i)) } });
  const getSession = (suffix, id = routeRec.id) => sessionFn(new URL(`http://test/sessions/${id}${suffix}`), 'GET', store, {},
    (_, status, body) => ({ status, body }), () => null, { assertFeature() {} });
  const recentRes = getSession('?recent=40');
  assert.equal(recentRes.status, 200);
  assert.equal(recentRes.body.messages.length, 40);
  assert.equal(recentRes.body.messages_page.has_more, true);
  assert.equal(recentRes.body.responses_state, undefined);
  const fullRes = getSession('');
  assert.equal(fullRes.status, 200);
  assert.equal(fullRes.body.messages.length, 100);
  assert.equal('messages_page' in fullRes.body, false);
  for (const suffix of ['?recent=0', '?recent=201', '?recent=no', '?recent=1.5']) assert.equal(getSession(suffix).status, 400);
  assert.equal(getSession('?recent=40', 'missing').status, 404);
  console.log('PASS: session route ?recent= page / full response unchanged / validation / 404');
} finally { rmSync(root, { recursive: true, force: true }); }
console.log('verify-session-sqlite: PASS');
