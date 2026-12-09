// Route group: /research, /browser/*.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import { randomUUID } from 'node:crypto';
import { browserNavigateViaMcp, browserScreenshotViaMcp } from '../browser/playwright-mcp-bridge.js';
import { clientAbortSignal } from '../chat/abort.js';
import { beginChatRun, executeChatRun, ChatRunConflict } from '../chat/chat-runs.js';
import { sendJson, readBody, sessionFromReq } from '../http/json.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleResearchBrowserRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { cqrRoot, license, getOverrides, sessionStore, orchestrator } = rc.ctx;

  if (method === 'POST' && url.pathname === '/research') {
    license.assertFeature('deep_research');
    const session = sessionFromReq(req);
    const body = JSON.parse(await readBody(req)) as { query: string };
    const signal = clientAbortSignal(req, res);
    let run;
    try { run = beginChatRun(session, randomUUID(), signal, { kind: 'api' }); }
    catch (error) {
      if (error instanceof ChatRunConflict) return sendJson(res, 409, { error: error.code });
      throw error;
    }
    const result = await executeChatRun(run, signal,
      (runSignal) => orchestrator.handle({ message: body.query, mode: 'deep_research', attachments: [] }, session, { signal: runSignal }),
      (stopped) => sessionStore.finalizeStoppedRun(stopped));
    if (!result) return sendJson(res, 409, { error: 'RUN_STOPPED', reason: run.stopReason ?? 'user' });
    return sendJson(res, 200, result);
  }

  if (method === 'POST' && url.pathname === '/browser/screenshot') {
    license.assertWritable();
    license.assertFeature('browser_automation');
    const body = JSON.parse(await readBody(req)) as { url: string; session_id?: string };
    if (!body.url?.trim()) return sendJson(res, 400, { error: 'URL_REQUIRED' });
    const overrides = getOverrides();
    const result = await browserScreenshotViaMcp(body.url.trim(), {
      cqrRoot,
      headless: overrides.playwright_headless !== false,
      allowLocalhost: overrides.playwright_allow_localhost === true,
      sessionId: body.session_id,
    });
    const status = result.ok ? 200 : 503;
    return sendJson(res, status, result);
  }

  if (method === 'POST' && url.pathname === '/browser/navigate') {
    license.assertWritable();
    license.assertFeature('browser_automation');
    const body = JSON.parse(await readBody(req)) as { url: string };
    if (!body.url?.trim()) return sendJson(res, 400, { error: 'URL_REQUIRED' });
    const overrides = getOverrides();
    const result = await browserNavigateViaMcp(body.url.trim(), {
      cqrRoot,
      headless: overrides.playwright_headless !== false,
      allowLocalhost: overrides.playwright_allow_localhost === true,
    });
    const status = result.ok ? 200 : 503;
    return sendJson(res, status, result);
  }

  return NEXT_ROUTE;
}
