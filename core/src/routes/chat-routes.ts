// Route group: /chat*, /generate/image.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import { randomUUID } from 'node:crypto';
import { parseChatRequest } from '../chat/chat-orchestrator.js';
import { clientAbortSignal } from '../chat/abort.js';
import {
  beginChatRun,
  cancelChatRun,
  chatRunStopDetail,
  executeChatRun,
  ChatRunConflict,
  noteChatRunStreamDetached,
  validChatRunId,
} from '../chat/chat-runs.js';
import { sseStopped } from '../chat/sse.js';
import { sendJson, readBody, sessionFromReq } from '../http/json.js';
import { resolveToolApproval } from '../agent/tool-approval.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleChatRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { license, sessionStore, orchestrator } = rc.ctx;

  if (method === 'POST' && url.pathname === '/chat/document-memo') {
    license.assertWritable();
    license.assertFeature('chat');
    const session = sessionFromReq(req);
    const body = await readBody(req);
    let doc: { selection?: unknown; question?: unknown; documentPath?: unknown; model?: unknown };
    try {
      doc = JSON.parse(body) as typeof doc;
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON' });
    }
    const selection = typeof doc.selection === 'string' ? doc.selection.trim() : '';
    if (!selection) return sendJson(res, 400, { error: 'MISSING_SELECTION', message: '선택 구간이 비어 있습니다.' });
    const signal = clientAbortSignal(req, res);
    try {
      const result = await orchestrator.handleDocumentMemo(
        {
          selection,
          question: typeof doc.question === 'string' ? doc.question : '',
          documentPath: typeof doc.documentPath === 'string' ? doc.documentPath : undefined,
          model: typeof doc.model === 'string' ? doc.model : undefined,
        },
        session,
        { signal },
      );
      return sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      return sendJson(res, 500, {
        error: 'DOCUMENT_MEMO_FAILED',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (method === 'POST' && url.pathname === '/chat/tool-approval') {
    license.assertWritable();
    license.assertFeature('chat');
    const body = await readBody(req);
    let doc: { id?: string; approved?: boolean };
    try {
      doc = JSON.parse(body) as { id?: string; approved?: boolean };
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON' });
    }
    const id = typeof doc.id === 'string' ? doc.id.trim() : '';
    if (!id) return sendJson(res, 400, { error: 'MISSING_ID' });
    const ok = resolveToolApproval(id, doc.approved === true);
    return sendJson(res, ok ? 200 : 404, { ok, id, approved: doc.approved === true });
  }

  if (method === 'POST' && url.pathname === '/chat/cancel') {
    license.assertWritable();
    license.assertFeature('chat');
    const session = sessionFromReq(req);
    const doc = JSON.parse(await readBody(req)) as { runId?: unknown };
    if (!validChatRunId(doc.runId)) return sendJson(res, 400, { error: 'INVALID_RUN_ID' });
    const state = cancelChatRun(session, doc.runId);
    return sendJson(res, 200, { runId: doc.runId, state, ...chatRunStopDetail(session, doc.runId) });
  }

  if (method === 'POST' && url.pathname === '/chat/stream') {
    license.assertWritable();
    license.assertFeature('chat');
    const session = sessionFromReq(req);
    const body = await readBody(req);
    const reqDoc = parseChatRequest(body);
    if (reqDoc.mode === 'image_gen') license.assertFeature('image_generation');
    if (reqDoc.mode === 'deep_research') license.assertFeature('deep_research');
    if (reqDoc.mode === 'web_dev') license.assertFeature('web_dev');
    if (reqDoc.mode === 'web_landing') license.assertFeature('web_dev');
    if (reqDoc.mode === 'browser_automation') license.assertFeature('browser_automation');
    if (reqDoc.mode === 'browser_agent') license.assertFeature('browser_automation');
    if (reqDoc.mode === 'web_crawl') license.assertFeature('deep_research');
    // N7 (decision 28): the run's life is not tied to this connection. A reload, window recovery
    // or transport loss leaves it running; only /chat/cancel, the deadline or app exit stop it.
    // The reopened view follows it through GET /sessions/:id (active_run).
    let run: ReturnType<typeof beginChatRun>;
    try { run = beginChatRun(session, reqDoc.runId ?? randomUUID()); }
    catch (error) {
      if (error instanceof ChatRunConflict) return sendJson(res, 409, { error: error.code });
      throw error;
    }
    const admitted = run;
    res.once('close', () => { if (!res.writableFinished) noteChatRunStreamDetached(admitted); });
    try {
      await executeChatRun(run, undefined,
        (runSignal) => orchestrator.handleStream(reqDoc, session, res, runSignal),
        (stopped) => sessionStore.finalizeStoppedRun(stopped));
    } finally {
      // A deadline or app-exit stop is not requested by this client: end its stream with a
      // terminal `stopped` event (the saved reply carries the reason) instead of a bare close.
      // N7: a user stop whose handler unwound before emitting it gets the same terminal event.
      if ((run.state === 'stopped' || run.stopReason === 'deadline' || run.stopReason === 'shutdown') && !res.writableEnded) {
        sseStopped(res, { run });
      }
      if (!res.writableEnded) res.end();
    }
    return;
  }

  if (method === 'POST' && url.pathname === '/chat') {
    license.assertWritable();
    license.assertFeature('chat');
    const session = sessionFromReq(req);
    const body = await readBody(req);
    const reqDoc = parseChatRequest(body);
    if (reqDoc.mode === 'image_gen') license.assertFeature('image_generation');
    if (reqDoc.mode === 'deep_research') license.assertFeature('deep_research');
    if (reqDoc.mode === 'web_dev') license.assertFeature('web_dev');
    if (reqDoc.mode === 'web_landing') license.assertFeature('web_dev');
    if (reqDoc.mode === 'browser_automation') license.assertFeature('browser_automation');
    if (reqDoc.mode === 'browser_agent') license.assertFeature('browser_automation');
    if (reqDoc.mode === 'web_crawl') license.assertFeature('deep_research');
    const signal = clientAbortSignal(req, res);
    let run;
    try { run = beginChatRun(session, reqDoc.runId ?? randomUUID(), signal); }
    catch (error) {
      if (error instanceof ChatRunConflict) return sendJson(res, 409, { error: error.code });
      throw error;
    }
    const result = await executeChatRun(run, signal,
      (runSignal) => orchestrator.handle(reqDoc, session, { signal: runSignal }),
      (stopped) => sessionStore.finalizeStoppedRun(stopped));
    return sendJson(res, 200, result);
  }

  if (method === 'POST' && url.pathname === '/generate/image') {
    license.assertFeature('image_generation');
    const session = sessionFromReq(req);
    const body = JSON.parse(await readBody(req)) as { prompt: string };
    const signal = clientAbortSignal(req, res);
    let run;
    try { run = beginChatRun(session, randomUUID(), signal, { kind: 'api' }); }
    catch (error) {
      if (error instanceof ChatRunConflict) return sendJson(res, 409, { error: error.code });
      throw error;
    }
    const result = await executeChatRun(run, signal,
      (runSignal) => orchestrator.handle({ message: body.prompt, mode: 'image_gen', attachments: [] }, session, { signal: runSignal }),
      (stopped) => sessionStore.finalizeStoppedRun(stopped));
    if (!result) return sendJson(res, 409, { error: 'RUN_STOPPED', reason: run.stopReason ?? 'user' });
    return sendJson(res, 200, result);
  }

  return NEXT_ROUTE;
}
