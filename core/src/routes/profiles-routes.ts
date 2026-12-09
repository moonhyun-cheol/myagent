// Route group: /profiles/* (work kits).
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import {
  AgentProfileError,
  applyAgentProfile,
  applyWorkKit,
  deleteAgentProfile,
  listWorkKitProfileCatalog,
  restoreAgentProfileLastState,
  saveAgentProfile,
  summarizeAppliedWorkKit,
  unapplyWorkKit,
  type AgentProfile,
} from '../config/agent-profile-store.js';
import { listOrganizationFeatures } from '../features/organization-feature-manager.js';
import {
  checkWorkKitCatalogUpdateRemote,
  describeWorkKitCatalogConfig,
  installWorkKitShelf,
  refreshWorkKitCatalog,
  uninstallWorkKitShelf,
  WorkKitCatalogError,
} from '../updates/work-kit-catalog-feed.js';
import { sendJson, readBody } from '../http/json.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleProfileRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { cqrRoot, license } = rc.ctx;

  // --- Work kits / profiles (locker shelves + local overlays; not org module) ---
  if (method === 'GET' && url.pathname === '/profiles/catalog/config') {
    license.assertFeature('chat');
    return sendJson(res, 200, describeWorkKitCatalogConfig(cqrRoot));
  }

  if (method === 'GET' && url.pathname === '/profiles/catalog/check') {
    license.assertFeature('chat');
    try {
      const result = await checkWorkKitCatalogUpdateRemote(cqrRoot);
      return sendJson(res, 200, result);
    } catch (e: unknown) {
      if (e instanceof WorkKitCatalogError) {
        return sendJson(res, 400, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  if (method === 'POST' && url.pathname === '/profiles/catalog/refresh') {
    license.assertWritable();
    license.assertFeature('chat');
    try {
      const body = JSON.parse(await readBody(req)) as { feed_path?: string };
      const feed = await refreshWorkKitCatalog(cqrRoot, {
        feedPath: body.feed_path,
      });
      return sendJson(res, 200, {
        ok: true,
        sequence: feed.sequence,
        channel: feed.channel,
        group_count: feed.groups.length,
      });
    } catch (e: unknown) {
      if (e instanceof WorkKitCatalogError) {
        return sendJson(res, 400, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  {
    const installMatch = url.pathname.match(
      /^\/profiles\/shelves\/([a-z0-9][a-z0-9_-]{0,63})\/([a-z0-9][a-z0-9_-]{0,63})\/install$/,
    );
    if (method === 'POST' && installMatch) {
      license.assertWritable();
      license.assertFeature('chat');
      try {
        const body = JSON.parse(await readBody(req)) as { feed_path?: string; meta_only?: boolean };
        const result = await installWorkKitShelf(cqrRoot, installMatch[1], installMatch[2], {
          feedPath: body.feed_path,
          forceMetaOnly: body.meta_only === true,
        });
        return sendJson(res, 200, { ok: true, ...result });
      } catch (e: unknown) {
        if (e instanceof WorkKitCatalogError) {
          const status = e.code === 'KIT_NOT_IN_CATALOG' ? 404 : 400;
          return sendJson(res, status, { error: e.code, message: e.message });
        }
        throw e;
      }
    }

    const uninstallMatch = url.pathname.match(
      /^\/profiles\/shelves\/([a-z0-9][a-z0-9_-]{0,63})\/([a-z0-9][a-z0-9_-]{0,63})\/uninstall$/,
    );
    if (method === 'POST' && uninstallMatch) {
      license.assertWritable();
      license.assertFeature('chat');
      const removed = uninstallWorkKitShelf(cqrRoot, uninstallMatch[1], uninstallMatch[2]);
      if (!removed) {
        return sendJson(res, 404, { error: 'KIT_NOT_INSTALLED', message: '설치된 키트가 없습니다.' });
      }
      return sendJson(res, 200, { ok: true, group: uninstallMatch[1], id: uninstallMatch[2] });
    }
  }

  if (method === 'GET' && url.pathname === '/profiles') {
    license.assertFeature('chat');
    return sendJson(res, 200, {
      ...listWorkKitProfileCatalog(cqrRoot),
      applied_work_kit: summarizeAppliedWorkKit(cqrRoot),
      organization_features: listOrganizationFeatures(cqrRoot),
    });
  }

  if (method === 'POST' && url.pathname === '/profiles') {
    license.assertWritable();
    license.assertFeature('chat');
    try {
      const body = JSON.parse(await readBody(req)) as Partial<AgentProfile> & { id: string };
      const rec = saveAgentProfile(cqrRoot, body);
      return sendJson(res, 201, rec);
    } catch (e: unknown) {
      if (e instanceof AgentProfileError) {
        return sendJson(res, 400, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  if (method === 'POST' && url.pathname === '/profiles/apply') {
    license.assertWritable();
    license.assertFeature('chat');
    try {
      const body = JSON.parse(await readBody(req)) as {
        group?: string;
        id?: string;
        confirm?: boolean;
      };
      const result = applyWorkKit(cqrRoot, {
        group: String(body.group ?? ''),
        id: String(body.id ?? ''),
        confirm: body.confirm,
      });
      return sendJson(res, 200, result);
    } catch (e: unknown) {
      if (e instanceof AgentProfileError) {
        const status = e.code === 'PROFILE_NOT_FOUND' || e.code === 'PROFILE_NOT_INSTALLED'
          ? 404
          : 400;
        return sendJson(res, status, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  if (method === 'POST' && url.pathname === '/profiles/unapply') {
    license.assertWritable();
    license.assertFeature('chat');
    try {
      const body = JSON.parse(await readBody(req)) as {
        group?: string;
        id?: string;
        confirm?: boolean;
      };
      const result = unapplyWorkKit(cqrRoot, {
        group: String(body.group ?? ''),
        id: String(body.id ?? ''),
        confirm: body.confirm,
      });
      return sendJson(res, 200, result);
    } catch (e: unknown) {
      if (e instanceof AgentProfileError) {
        const status = e.code === 'PROFILE_NOT_APPLIED' || e.code === 'PROFILE_NOT_FOUND'
          ? 404
          : 400;
        return sendJson(res, status, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  if (method === 'POST' && url.pathname === '/profiles/restore-last') {
    license.assertWritable();
    license.assertFeature('chat');
    try {
      const body = JSON.parse(await readBody(req)) as { confirm?: boolean };
      return sendJson(res, 200, restoreAgentProfileLastState(cqrRoot, body));
    } catch (e: unknown) {
      if (e instanceof AgentProfileError) {
        const status = e.code === 'PROFILE_NO_LAST_STATE' ? 404 : 400;
        return sendJson(res, status, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  {
    const applyMatch = url.pathname.match(/^\/profiles\/([a-z0-9][a-z0-9_-]{0,63})\/apply$/);
    if (method === 'POST' && applyMatch) {
      license.assertWritable();
      license.assertFeature('chat');
      try {
        const body = JSON.parse(await readBody(req)) as { confirm?: boolean };
        const result = applyAgentProfile(cqrRoot, {
          id: applyMatch[1],
          confirm: body.confirm,
        });
        return sendJson(res, 200, result);
      } catch (e: unknown) {
        if (e instanceof AgentProfileError) {
          const status = e.code === 'PROFILE_NOT_FOUND' ? 404 : 400;
          return sendJson(res, status, { error: e.code, message: e.message });
        }
        throw e;
      }
    }
    const delMatch = url.pathname.match(/^\/profiles\/([a-z0-9][a-z0-9_-]{0,63})$/);
    if (method === 'DELETE' && delMatch) {
      license.assertWritable();
      license.assertFeature('chat');
      const removed = deleteAgentProfile(cqrRoot, delMatch[1]);
      if (!removed) return sendJson(res, 404, { error: 'PROFILE_NOT_FOUND' });
      return sendJson(res, 200, { ok: true, id: delMatch[1] });
    }
  }

  return NEXT_ROUTE;
}
