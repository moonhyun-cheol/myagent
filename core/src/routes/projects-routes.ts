// Route group: /workspace, /projects*.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import path from 'node:path';
import { loadUserOverrides, saveUserOverrides } from '../config/user-overrides.js';
import { ProjectStoreError } from '../projects/project-store.js';
import { getUserMemoryStore } from '../memory/user-memory-store.js';
import { sendJson, readBody } from '../http/json.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleProjectRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { cqrRoot, userConfigPath, license, projectStore, sessionStore } = rc.ctx;

  if (method === 'GET' && url.pathname === '/workspace') {
    license.assertFeature('chat');
    // Roll oldest overflow into 보관함 before building the visible tree; one session
    // list read serves every section below.
    const snapshot = sessionStore.workspaceSnapshot();
    const sessions = snapshot.active;
    const overrides = loadUserOverrides(userConfigPath);
    const devRoot = overrides.dev_workspace_root?.trim() || null;
    if (devRoot) {
      try {
        projectStore.upsertWorkspaceRoot(devRoot);
      } catch {
        /* invalid path in config — omit from active */
      }
    }
    const workspace_trees = projectStore
      .listWorkspaceRoots()
      .map((r) => projectStore.buildNodeTree(r.id, sessions))
      .filter((n): n is NonNullable<typeof n> => n !== null);
    let active_workspace_project_id: string | null = null;
    if (devRoot) {
      const active = projectStore.findByFolderPath(devRoot);
      active_workspace_project_id = active?.id ?? null;
    }
    const active_tree =
      (active_workspace_project_id
        ? workspace_trees.find((t) => t.id === active_workspace_project_id)
        : null) ??
      workspace_trees[0] ??
      null;
    const projects = projectStore.listGeneral(sessions).map((p) => ({
      ...p,
      sessions: snapshot.byProject(p.id),
    }));
    return sendJson(res, 200, {
      dev_workspace_root: devRoot,
      active_workspace_project_id,
      workspace_root_project_id: active_workspace_project_id,
      workspace_tree: active_tree,
      workspace_trees,
      move_targets: projectStore.listMoveTargets(),
      projects,
      standalone_sessions: snapshot.standalone,
      archived_sessions: snapshot.archived,
    });
  }

  if (method === 'GET' && url.pathname === '/projects') {
    license.assertFeature('chat');
    const sessions = sessionStore.list();
    return sendJson(res, 200, { projects: projectStore.list(sessions) });
  }

  const projectMatch = url.pathname.match(/^\/projects\/([^/]+)$/);
  const projectDeletePreviewMatch = url.pathname.match(/^\/projects\/([^/]+)\/delete-preview$/);
  if (projectDeletePreviewMatch && method === 'GET') {
    license.assertFeature('chat');
    const pid = projectDeletePreviewMatch[1];
    const rec = projectStore.get(pid);
    if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
    const allIds = [rec.id, ...projectStore.collectDescendantIds(rec.id)];
    const parent = rec.parent_id ? projectStore.get(rec.parent_id) : null;
    let memories = 0;
    try {
      memories = getUserMemoryStore(path.dirname(path.dirname(userConfigPath))).countByProject(allIds);
    } catch {
      memories = 0;
    }
    return sendJson(res, 200, {
      sessions: sessionStore.countInProjects(allIds),
      memories,
      folders: allIds.length - 1,
      target: parent ? { id: parent.id, title: projectStore.pathLabel(parent.id) } : null,
    });
  }
  if (projectMatch) {
    const pid = projectMatch[1];
    if (method === 'PUT') {
      license.assertWritable();
      license.assertFeature('chat');
      const body = JSON.parse(await readBody(req)) as {
        title?: string;
        color?: 'gray' | 'red' | 'orange' | 'yellow' | 'green' | 'teal' | 'blue' | 'pink' | null;
        preferred_model?: string | null;
        allowed_paths?: string[];
      };
      let rec = body.title !== undefined ? projectStore.rename(pid, body.title) : projectStore.get(pid);
      if (rec && body.color !== undefined) rec = projectStore.setColor(pid, body.color);
      if (rec && (body.preferred_model !== undefined || body.allowed_paths !== undefined)) {
        rec = projectStore.setScopeSettings(pid, {
          ...(body.preferred_model !== undefined ? { preferred_model: body.preferred_model } : {}),
          ...(body.allowed_paths !== undefined ? { allowed_paths: body.allowed_paths } : {}),
        });
      }
      if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
      return sendJson(res, 200, rec);
    }
    if (method === 'DELETE') {
      license.assertWritable();
      license.assertFeature('chat');
      const rec = projectStore.get(pid);
      if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
      if (!projectStore.isDeletable(pid)) {
        return sendJson(res, 404, { error: 'NOT_FOUND' });
      }
      // Lift preserves chats and archives knowledge without automatically broadening its scope.
      const hardDelete = url.searchParams.get('mode') === 'delete';
      const descendantIds = projectStore.collectDescendantIds(pid);
      const allIds = [pid, ...descendantIds];
      const parent = rec.parent_id ? projectStore.get(rec.parent_id) : null;
      const liftTarget = parent?.id ?? null;
      const memoryStore = getUserMemoryStore(path.dirname(path.dirname(userConfigPath)));
      // Persist memories first; never swallow a preservation failure after deleting the location.
      const archivedAt = new Date().toISOString();
      if (!hardDelete) {
        memoryStore.archiveProjects(allIds.map((id) => ({ id, title: projectStore.pathLabel(id) })), archivedAt);
      } else {
        // Fail closed before anything is deleted when the memory store cannot be read.
        memoryStore.countByProject(allIds);
      }
      let ok = false;
      try {
        if (!hardDelete) {
          for (const id of allIds) sessionStore.moveAllInProject(id, liftTarget);
        } else {
          for (const id of allIds) sessionStore.deleteAllInProject(id);
        }
        ok = projectStore.delete(pid);
      } finally {
        // The location survived: its knowledge must stay active, not sit in the archive.
        if (!ok && !hardDelete) {
          try {
            memoryStore.unarchiveProjects(allIds, archivedAt);
          } catch {
            /* the original failure is the one to report */
          }
        }
      }
      let memoryCleanupFailed = false;
      if (ok && hardDelete) {
        try {
          memoryStore.removeByProject(allIds);
        } catch {
          // The project is already gone; report success and flag the leftover entries.
          memoryCleanupFailed = true;
        }
      }
      if (ok && projectStore.resolveKind(rec) === 'workspace_root' && rec.folder_path) {
        const overrides = loadUserOverrides(userConfigPath);
        const active = overrides.dev_workspace_root?.trim();
        if (active && path.resolve(active) === path.resolve(rec.folder_path)) {
          saveUserOverrides(userConfigPath, { dev_workspace_root: undefined }, cqrRoot);
        }
      }
      return sendJson(res, ok ? 200 : 404, { ok, ...(memoryCleanupFailed ? { memory_cleanup_failed: true } : {}) });
    }
  }

  if (method === 'POST' && url.pathname === '/projects') {
    license.assertWritable();
    license.assertFeature('chat');
    try {
      const body = JSON.parse(await readBody(req)) as {
        title?: string;
        kind?: 'folder' | 'project';
        parent_id?: string | null;
      };
      const rec = projectStore.create({
        title: body.title,
        kind: body.kind ?? 'project',
        parent_id: body.parent_id ?? null,
      });
      return sendJson(res, 201, rec);
    } catch (e: unknown) {
      if (e instanceof ProjectStoreError) {
        return sendJson(res, 400, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  return NEXT_ROUTE;
}
