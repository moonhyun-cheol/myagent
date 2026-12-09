// Route group: /mcp/servers*.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import {
  formatUserMcpServersJson,
  loadUserMcpConfig,
  probeUserMcpServer,
  saveUserMcpConfig,
  type UserMcpServerConfig,
} from '../agent/user-mcp.js';
import { sendJson, readBody } from '../http/json.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleMcpRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { cqrRoot, license } = rc.ctx;

  // --- User MCP servers (remote Streamable HTTP; data/config/user-mcp-servers.json) ---
  if (method === 'GET' && url.pathname === '/mcp/servers') {
    license.assertFeature('chat');
    return sendJson(res, 200, JSON.parse(formatUserMcpServersJson(cqrRoot)));
  }

  if (method === 'PUT' && url.pathname === '/mcp/servers') {
    license.assertWritable();
    license.assertFeature('chat');
    let body: { servers?: UserMcpServerConfig[] };
    try {
      body = JSON.parse(await readBody(req)) as { servers?: UserMcpServerConfig[] };
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
    }
    const servers = Array.isArray(body.servers) ? body.servers : null;
    if (!servers) {
      return sendJson(res, 400, { error: 'SERVERS_REQUIRED', message: 'servers array required' });
    }
    const prev = loadUserMcpConfig(cqrRoot);
    const mergedServers = servers.map((server) => {
      const previous = prev.servers.find((item) => item.id === server.id);
      return {
        ...server,
        authToken: server.authToken?.trim() || previous?.authToken,
      };
    });
    saveUserMcpConfig(cqrRoot, { version: 3, servers: mergedServers });
    return sendJson(res, 200, {
      ok: true,
      before: prev.servers.length,
      after: servers.length,
      path: 'data/config/user-mcp-servers.json',
    });
  }

  if (method === 'POST' && url.pathname === '/mcp/servers/test') {
    license.assertFeature('chat');
    let body: { id?: string };
    try {
      body = JSON.parse(await readBody(req)) as { id?: string };
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
    }
    const result = await probeUserMcpServer(cqrRoot, String(body.id ?? ''));
    return sendJson(res, result.ok ? 200 : 400, result);
  }

  return NEXT_ROUTE;
}
