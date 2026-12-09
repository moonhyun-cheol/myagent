// Route group: /attachments*.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import { inlineContentDisposition } from '../attachments/types.js';
import { sendJson, sessionFromReq } from '../http/json.js';
import { publicAttachment } from '../http/attachment-dto.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleAttachmentRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { license, attachments, sessionStore } = rc.ctx;

  const attachMatch = url.pathname.match(/^\/attachments\/([^/]+)$/);
  if (attachMatch) {
    const id = attachMatch[1];
    const session = url.searchParams.get('session') ?? undefined;

    if (method === 'GET') {
      const rec = attachments.get(id, session);
      if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
      const bytes = attachments.readBytes(id, session);
      if (!bytes) return sendJson(res, 404, { error: 'NOT_FOUND' });
      res.writeHead(200, {
        'Content-Type': rec.mime,
        'Content-Disposition': inlineContentDisposition(rec.original_name),
      });
      res.end(bytes);
      return;
    }

    if (method === 'DELETE') {
      license.assertWritable();
      const ok = attachments.delete(id, session);
      return sendJson(res, ok ? 200 : 404, { ok });
    }
  }

  if (method === 'POST' && url.pathname === '/attachments') {
    license.assertWritable();
    const session = sessionFromReq(req);
    const saved = await attachments.uploadFromRequest(req, session);
    return sendJson(res, 201, { attachments: saved.map(publicAttachment) });
  }

  if (method === 'GET' && url.pathname === '/attachments') {
    const session = url.searchParams.get('session');
    if (!session || !/^[a-zA-Z0-9_-]+$/.test(session) || !sessionStore.load(session)) {
      return sendJson(res, 404, { error: 'SESSION_NOT_FOUND' });
    }
    return sendJson(res, 200, { attachments: attachments.listSession(session) });
  }

  return NEXT_ROUTE;
}
