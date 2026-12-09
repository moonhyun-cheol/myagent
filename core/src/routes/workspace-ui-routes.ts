// Route group: /, /index.html, /assets/*, SPA fallback.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { assertPathUnder } from '../security/path-guard.js';
import { sendJson } from '../http/json.js';
import { sendUiAsset, sendWorkspaceIndex, looksLikeApiPath, isRemovedUiPath } from './workspace-ui-assets.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleWorkspaceUiRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { res, url, method } = rc;
  const { appVersion, workspaceUiDir } = rc.ctx;

  const workspaceReady =
    Boolean(workspaceUiDir)
    && existsSync(path.join(workspaceUiDir, 'index.html'));

  if (method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    if (!workspaceReady) {
      return sendJson(res, 503, {
        error: 'WORKSPACE_UI_NOT_BUILT',
        message: 'Primary workspace UI is unavailable. Run npm run workspace:build.',
      });
    }
    return sendWorkspaceIndex(res, workspaceUiDir, appVersion);
  }

  if (method === 'GET' && workspaceReady && url.pathname.startsWith('/assets/')) {
    const filePath = path.join(workspaceUiDir, url.pathname.slice(1));
    assertPathUnder(workspaceUiDir, filePath);
    if (!existsSync(filePath)) {
      return sendJson(res, 404, { error: 'Not found' });
    }
    return sendUiAsset(res, filePath);
  }

  // Workspace SPA fallback (non-API GETs). Removed UI paths stay 404.
  if (
    method === 'GET'
    && workspaceReady
    && !url.pathname.startsWith('/api')
    && !looksLikeApiPath(url.pathname)
    && !isRemovedUiPath(url.pathname)
    && !path.extname(url.pathname)
  ) {
    return sendWorkspaceIndex(res, workspaceUiDir, appVersion);
  }

  return NEXT_ROUTE;
}
