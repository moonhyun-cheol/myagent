import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleDebugIngestRequest } from '../agent/agent-debug-ingest.js';
import { loadUserOverrides } from '../config/user-overrides.js';
import { resolveWorkspaceRootForSession } from '../chat/session-context.js';
import type { ApiContext } from '../http/api-context.js';
import { sendJson, sessionFromReq } from '../http/json.js';
import { NEXT_ROUTE, type RouteContext, type RouteHandler } from './route-context.js';
import { handleSystemRoutes } from './system-routes.js';
import { handleAutomationRoutes } from './automations-routes.js';
import { handleRuntimeAdminRoutes } from './runtime-admin-routes.js';
import { handleConfigRoutes } from './config-routes.js';
import { handleFsRoutes } from './fs-routes.js';
import { handleMcpRoutes } from './mcp-routes.js';
import { handleSshRoutes } from './ssh-routes.js';
import { handleDatasetRoutes } from './datasets-routes.js';
import { handleSetupRoutes } from './setup-routes.js';
import { handleWorkspaceUiRoutes } from './workspace-ui-routes.js';
import { handleAttachmentRoutes } from './attachments-routes.js';
import { handleModelProviderRoutes } from './models-providers-routes.js';
import { handleOutputRoutes } from './outputs-routes.js';
import { handleProjectRoutes } from './projects-routes.js';
import { handleOrganizationRoutes } from './organization-routes.js';
import { handleMemoryRoutes } from './memory-routes.js';
import { handleSkillRoutes } from './skills-routes.js';
import { handleProfileRoutes } from './profiles-routes.js';
import { handleAgentPluginRoutes } from './agent-plugins-routes.js';
import { handleSessionRoutes } from './sessions-routes.js';
import { handleChatRoutes } from './chat-routes.js';
import { handleResearchBrowserRoutes } from './research-browser-routes.js';

/**
 * Route groups in match order (N5). Each group checks its own method/path conditions and
 * answers or returns NEXT_ROUTE. The order is the order of the former single dispatch
 * function and is significant: the first group that answers wins (for example the
 * workspace-ui SPA fallback must stay after every API group above it).
 */
export const ROUTE_TABLE: readonly { group: string; handle: RouteHandler }[] = [
  { group: 'system', handle: handleSystemRoutes },
  { group: 'automations', handle: handleAutomationRoutes },
  { group: 'runtime-admin', handle: handleRuntimeAdminRoutes },
  { group: 'config', handle: handleConfigRoutes },
  { group: 'fs', handle: handleFsRoutes },
  { group: 'mcp', handle: handleMcpRoutes },
  { group: 'ssh', handle: handleSshRoutes },
  { group: 'datasets', handle: handleDatasetRoutes },
  { group: 'setup', handle: handleSetupRoutes },
  { group: 'workspace-ui', handle: handleWorkspaceUiRoutes },
  { group: 'attachments', handle: handleAttachmentRoutes },
  { group: 'models-providers', handle: handleModelProviderRoutes },
  { group: 'outputs', handle: handleOutputRoutes },
  { group: 'projects', handle: handleProjectRoutes },
  { group: 'organization', handle: handleOrganizationRoutes },
  { group: 'memory', handle: handleMemoryRoutes },
  { group: 'skills', handle: handleSkillRoutes },
  { group: 'profiles', handle: handleProfileRoutes },
  { group: 'agent-plugins', handle: handleAgentPluginRoutes },
  { group: 'sessions', handle: handleSessionRoutes },
  { group: 'chat', handle: handleChatRoutes },
  { group: 'research-browser', handle: handleResearchBrowserRoutes },
];

export async function dispatchApiRequest(
  ctx: ApiContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<void> {
  const { sessionStore, projectStore, userConfigPath } = ctx;

  const workspaceRootForRequest = (): string | null => {
    const sessionId = sessionFromReq(req);
    if (sessionId) {
      // A request tied to a conversation receives filesystem access only from
      // that conversation's project-tree membership. Standalone conversations
      // must never inherit the PC-wide default workspace.
      return resolveWorkspaceRootForSession(sessionStore, projectStore, sessionId);
    }
    return loadUserOverrides(userConfigPath).dev_workspace_root?.trim() || null;
  };

  if (await handleDebugIngestRequest(req, res, url.pathname, method)) return;

  const rc: RouteContext = { ctx, req, res, url, method, workspaceRootForRequest };
  for (const route of ROUTE_TABLE) {
    if ((await route.handle(rc)) !== NEXT_ROUTE) return;
  }
  return sendJson(res, 404, { error: 'Not found' });
}
