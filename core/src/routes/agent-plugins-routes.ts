// Route group: /agent-plugins*.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import {
  installAgentPlugin,
  installAgentPluginFromTemplate,
  listAgentPlugins,
  listPluginTemplates,
  purgeLabSmokePlugins,
  setAgentPluginEnabled,
  uninstallAgentPlugin,
  isLabSmokePluginId,
  ensureShippedProductPlugins,
} from '../agent/agent-plugin-store.js';
import { sendJson, readBody } from '../http/json.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleAgentPluginRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { cqrRoot, license } = rc.ctx;

  // --- Local agent plugins (data/agent-plugins) ---
  if (method === 'GET' && url.pathname === '/agent-plugins') {
    license.assertFeature('chat');
    ensureShippedProductPlugins(cqrRoot);
    const plugins = listAgentPlugins(cqrRoot, { useCache: false }).map((p) => ({
      id: p.id,
      name: p.manifest.name,
      enabled: p.enabled,
      risk: p.manifest.risk,
      description: p.manifest.description,
      runner: p.manifest.runner.kind,
      lab_smoke: isLabSmokePluginId(p.id),
    }));
    return sendJson(res, 200, {
      plugins,
      templates: listPluginTemplates(cqrRoot, { forUi: true }),
      lab_smoke_count: plugins.filter((p) => p.lab_smoke).length,
    });
  }

  if (method === 'GET' && url.pathname === '/agent-plugins/templates') {
    license.assertFeature('chat');
    ensureShippedProductPlugins(cqrRoot);
    return sendJson(res, 200, { templates: listPluginTemplates(cqrRoot, { forUi: true }) });
  }

  if (method === 'POST' && url.pathname === '/agent-plugins/purge-lab-smoke') {
    license.assertWritable();
    license.assertFeature('chat');
    let body: { confirm?: boolean };
    try {
      body = JSON.parse(await readBody(req)) as { confirm?: boolean };
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
    }
    const raw = purgeLabSmokePlugins(cqrRoot, { confirm: body.confirm === true });
    const doc = JSON.parse(raw) as { ok?: boolean };
    return sendJson(res, doc.ok ? 200 : 400, JSON.parse(raw));
  }

  if (method === 'POST' && url.pathname === '/agent-plugins') {
    license.assertWritable();
    license.assertFeature('chat');
    const body = JSON.parse(await readBody(req)) as {
      id?: string;
      confirm?: boolean;
      tool_json?: string | Record<string, unknown>;
      run_source?: string;
      template_id?: string;
    };
    if (body.template_id) {
      const raw = installAgentPluginFromTemplate(cqrRoot, {
        template_id: body.template_id,
        id: body.id,
        confirm: body.confirm === true,
      });
      const doc = JSON.parse(raw) as { ok?: boolean };
      return sendJson(res, doc.ok ? 201 : 400, JSON.parse(raw));
    }
    const raw = installAgentPlugin(cqrRoot, {
      id: String(body.id ?? ''),
      confirm: body.confirm === true,
      tool_json: body.tool_json,
      run_source: body.run_source,
      created_by: 'user',
    });
    const doc = JSON.parse(raw) as { ok?: boolean };
    return sendJson(res, doc.ok ? 201 : 400, JSON.parse(raw));
  }

  const pluginEnableMatch = url.pathname.match(/^\/agent-plugins\/([^/]+)\/enabled$/);
  if (pluginEnableMatch && method === 'POST') {
    license.assertWritable();
    license.assertFeature('chat');
    const pluginId = decodeURIComponent(pluginEnableMatch[1]);
    const body = JSON.parse(await readBody(req)) as {
      enabled?: boolean;
      confirm?: boolean;
    };
    const raw = setAgentPluginEnabled(cqrRoot, {
      id: pluginId,
      enabled: body.enabled === true,
      confirm: body.confirm === true,
    });
    const doc = JSON.parse(raw) as { ok?: boolean };
    return sendJson(res, doc.ok ? 200 : 400, JSON.parse(raw));
  }

  const pluginDeleteMatch = url.pathname.match(/^\/agent-plugins\/([^/]+)$/);
  if (pluginDeleteMatch && method === 'DELETE') {
    license.assertWritable();
    license.assertFeature('chat');
    const pluginId = decodeURIComponent(pluginDeleteMatch[1]);
    let body: { confirm?: boolean } = {};
    try {
      const rawBody = await readBody(req);
      if (rawBody.trim()) body = JSON.parse(rawBody) as { confirm?: boolean };
    } catch {
      /* empty body ok if confirm via query */
    }
    const confirm =
      body.confirm === true || url.searchParams.get('confirm') === '1';
    const raw = uninstallAgentPlugin(cqrRoot, { id: pluginId, confirm });
    const doc = JSON.parse(raw) as { ok?: boolean };
    return sendJson(res, doc.ok ? 200 : 400, JSON.parse(raw));
  }

  return NEXT_ROUTE;
}
