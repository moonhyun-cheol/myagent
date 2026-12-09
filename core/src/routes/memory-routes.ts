// Route group: /memory*.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import path from 'node:path';
import { getUserMemoryStore, UserMemoryStoreError } from '../memory/user-memory-store.js';
import { sendJson, readBody } from '../http/json.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleMemoryRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { userConfigPath, license, projectStore, sessionStore } = rc.ctx;

  // ---- User memory: global, project, and conversation fragments ----
  if (url.pathname === '/memory' || url.pathname.startsWith('/memory/')) {
    license.assertFeature('chat');
    const memoryStore = getUserMemoryStore(path.dirname(path.dirname(userConfigPath)));
    try {
      if (method === 'GET' && url.pathname === '/memory') {
        const projectId = url.searchParams.get('project_id');
        const sessionId = url.searchParams.get('session_id');
        return sendJson(res, 200, memoryStore.list(projectId || null, sessionId || null));
      }
      if (method === 'POST' && url.pathname === '/memory') {
        license.assertWritable();
        const body = JSON.parse(await readBody(req)) as {
          scope?: 'global' | 'project' | 'session';
          project_id?: string | null;
          session_id?: string | null;
          text?: string;
        };
        const scope = body.scope === 'session'
          ? 'session'
          : body.scope === 'project'
            ? 'project'
            : 'global';
        const entry = memoryStore.add({
          scope,
          project_id: body.project_id ?? null,
          session_id: body.session_id ?? null,
          text: body.text ?? '',
          source: 'user',
        });
        return sendJson(res, 201, entry);
      }
      if (method === 'POST' && url.pathname === '/memory/batch') {
        license.assertWritable();
        const body = JSON.parse(await readBody(req));
        return sendJson(res, 200, { changed: memoryStore.batch(body) });
      }
      const restoreMemoryMatch = url.pathname.match(/^\/memory\/([^/]+)\/restore$/);
      if (restoreMemoryMatch && method === 'POST') {
        license.assertWritable();
        const body = JSON.parse(await readBody(req)) as { scope?: string; id?: string };
        if (typeof body.id !== 'string' || (body.scope !== 'project' && body.scope !== 'session')
          || (body.scope === 'project' ? projectStore.get(body.id)?.id !== body.id : sessionStore.load(body.id)?.id !== body.id)) {
          return sendJson(res, 400, { error: 'INVALID_TARGET', message: '현재 존재하는 프로젝트 또는 대화를 선택하세요.' });
        }
        const entry = memoryStore.restore(decodeURIComponent(restoreMemoryMatch[1]), { scope: body.scope, id: body.id });
        return sendJson(res, entry ? 200 : 404, entry ?? { error: 'NOT_FOUND' });
      }
      const memoryActionMatch = url.pathname.match(/^\/memory\/([^/]+)\/(approve|reject)$/);
      if (memoryActionMatch && method === 'POST') {
        license.assertWritable();
        const memoryId = decodeURIComponent(memoryActionMatch[1]);
        const action = memoryActionMatch[2];
        if (action === 'approve') {
          const raw = await readBody(req);
          const body = (raw.trim() ? JSON.parse(raw) : {}) as { text?: string };
          const entry = memoryStore.approve(memoryId, { text: body.text });
          if (!entry) return sendJson(res, 404, { error: 'NOT_FOUND' });
          return sendJson(res, 200, entry);
        }
        const entry = memoryStore.reject(memoryId);
        if (!entry) return sendJson(res, 404, { error: 'NOT_FOUND' });
        return sendJson(res, 200, entry);
      }
      const memoryMatch = url.pathname.match(/^\/memory\/([^/]+)$/);
      if (memoryMatch) {
        const memoryId = decodeURIComponent(memoryMatch[1]);
        if (method === 'PUT') {
          license.assertWritable();
          const body = JSON.parse(await readBody(req)) as { text?: string; enabled?: boolean };
          const entry = memoryStore.update(memoryId, { text: body.text, enabled: body.enabled });
          if (!entry) return sendJson(res, 404, { error: 'NOT_FOUND' });
          return sendJson(res, 200, entry);
        }
        if (method === 'DELETE') {
          license.assertWritable();
          const ok = memoryStore.remove(memoryId);
          return sendJson(res, ok ? 200 : 404, { ok });
        }
      }
    } catch (e: unknown) {
      if (e instanceof UserMemoryStoreError) {
        return sendJson(res, 400, { error: e.code, message: e.message });
      }
      throw e;
    }
    return sendJson(res, 404, { error: 'NOT_FOUND' });
  }

  return NEXT_ROUTE;
}
