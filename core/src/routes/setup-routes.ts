// Route group: /setup/*.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import { parseMultipart } from '../attachments/multipart.js';
import { OPTIONAL_RUNTIME_IDS, optionalRuntimeStatus, installOptionalRuntimes } from '../setup/optional-runtimes.js';
import { computeMachineId } from '../license/machine-id.js';
import { sendJson, readBody } from '../http/json.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleSetupRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { cqrRoot, license, setup } = rc.ctx;

  if (method === 'GET' && url.pathname === '/setup/optional-runtimes') {
    return sendJson(res, 200, await optionalRuntimeStatus(cqrRoot));
  }
  if (method === 'POST' && url.pathname === '/setup/optional-runtimes/install') {
    const body = await readBody(req).then(text => JSON.parse(text)).catch(() => null);
    const ids = body?.ids;
    if (body?.confirmed !== true || !Array.isArray(ids) || !ids.length || ids.length > OPTIONAL_RUNTIME_IDS.length
      || ids.some(id => !OPTIONAL_RUNTIME_IDS.includes(id))) {
      return sendJson(res, 400, { message: '설치할 기능을 선택하고 확인하세요.' });
    }
    try {
      const result = await installOptionalRuntimes(cqrRoot, ids);
      return sendJson(res, 200, { ...result, log: result.ok ? '' : result.log });
    } catch (err) {
      const busy = err instanceof Error && err.message === 'OPTIONAL_RUNTIME_BUSY';
      return sendJson(res, busy ? 409 : 500, { message: busy ? '다른 기능을 설치 중입니다.' : '설치 또는 선택 저장에 실패했습니다.' });
    }
  }

  if (method === 'GET' && url.pathname === '/setup/status') {
    return sendJson(res, 200, setup.getStatus());
  }

  if (method === 'GET' && url.pathname === '/setup/machine-id') {
    const st = setup.getStatus();
    return sendJson(res, 200, {
      windows_user: st.windows_user,
      machine_id: computeMachineId(cqrRoot),
    });
  }

  if (method === 'GET' && url.pathname === '/setup/windows-user') {
    const st = setup.getStatus();
    return sendJson(res, 200, { windows_user: st.windows_user });
  }

  if (method === 'POST' && url.pathname === '/setup/activate') {
    const result = await setup.tryCentralActivation();
    setup.syncProviderRegistry();
    await setup.ensureOpenClawAdapter();
    const st = setup.getStatus();
    if (!result.activated && st.activation_error) {
      return sendJson(res, 502, {
        error: 'ACTIVATION_FAILED',
        message: st.activation_error,
        activation_server_url: st.activation_server_url,
      });
    }
    return sendJson(res, 200, { ok: true, ...result, status: st });
  }

  if (method === 'POST' && url.pathname === '/setup/import-bundle') {
    license.assertFeature('manager');
    const overwrite = url.searchParams.get('overwrite') === '1';
    let raw = '';
    const ct = req.headers['content-type'] ?? '';
    if (ct.includes('multipart/form-data')) {
      const files = await parseMultipart(req);
      const file = files.find(
        (f) => f.fieldName === 'bundle' || f.filename.endsWith('.enc'),
      );
      if (!file) return sendJson(res, 400, { error: 'FILE_MISSING' });
      raw = file.data.toString('utf8');
    } else {
      const body = JSON.parse(await readBody(req)) as { bundle?: string };
      raw = body.bundle ?? '';
    }
    if (!raw.trim()) return sendJson(res, 400, { error: 'BUNDLE_EMPTY' });
    const result = setup.importBundle(raw, { overwrite });
    return sendJson(res, 200, result);
  }

  return NEXT_ROUTE;
}
