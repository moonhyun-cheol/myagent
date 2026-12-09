// Route group: /datasets/*.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import { SshProfileError } from '../ssh/ssh-profile-store.js';
import { SshError } from '../ssh/ssh-service.js';
import { DatasetError, saveDataConnectionSettings } from '../datasets/dataset-catalog.js';
import {
  dataConnectionOverview,
  registerDatasetExport,
  removeDatasetExport,
  runDatasetExport,
} from '../datasets/dataset-export.js';
import { sendJson, readBody } from '../http/json.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleDatasetRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { cqrRoot, license } = rc.ctx;

  // --- Team datasets: deployed definitions (no secret), v1 shared-folder snapshots, and the
  //     operator PC's fixed export (hash-pinned command over the existing SSH service) ---
  if (method === 'GET' && url.pathname === '/datasets') {
    license.assertFeature('chat');
    return sendJson(res, 200, { ok: true, ...(await dataConnectionOverview(cqrRoot)) });
  }

  if (method === 'PUT' && url.pathname === '/datasets/operator-mode') {
    license.assertWritable();
    license.assertFeature('chat');
    let body: { enabled?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
    }
    saveDataConnectionSettings(cqrRoot, { operatorMode: body.enabled === true });
    return sendJson(res, 200, { ok: true, ...(await dataConnectionOverview(cqrRoot)) });
  }

  if (method === 'POST' && url.pathname.startsWith('/datasets/export/')) {
    const action = url.pathname.slice('/datasets/export/'.length);
    if (!['register', 'remove', 'run'].includes(action)) {
      return sendJson(res, 404, { error: 'NOT_FOUND', message: 'unknown dataset export route' });
    }
    license.assertWritable();
    license.assertFeature('chat');
    let body: { datasetId?: unknown; serverId?: unknown; command?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
    }
    try {
      if (action === 'register') {
        registerDatasetExport(cqrRoot, body);
      } else if (action === 'remove') {
        removeDatasetExport(cqrRoot, body.datasetId);
      } else {
        const run = await runDatasetExport(cqrRoot, body.datasetId);
        return sendJson(res, 200, { ok: true, run, ...(await dataConnectionOverview(cqrRoot)) });
      }
      return sendJson(res, 200, { ok: true, ...(await dataConnectionOverview(cqrRoot)) });
    } catch (error) {
      if (error instanceof DatasetError || error instanceof SshProfileError || error instanceof SshError) {
        return sendJson(res, 400, { ok: false, error: error.code, message: error.message });
      }
      throw error;
    }
  }

  return NEXT_ROUTE;
}
