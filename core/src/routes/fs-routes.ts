// Route group: /fs/*, /workspace/documents, /workspace/checkpoint/*.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import { createReadStream, existsSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { assertPathUnder } from '../security/path-guard.js';
import { assertDevWorkspaceRoot } from '../security/dev-workspace-guard.js';
import { hasNasWriteConsent } from '../security/nas-write-consent.js';
import {
  browseDirectories,
  buildWorkspaceUiTree,
  readWorkspaceFile,
  statWorkspaceRawMedia,
  writeWorkspaceFile,
} from '../agent/dev-workspace-fs.js';
import {
  cancelTerminalJob,
  cancelTerminalJobsForSession,
  listActiveTerminalJobIds,
  listActiveTerminalJobs,
  runTerminalCommand,
  runTerminalCommandAsync,
} from '../agent/run-terminal.js';
import { rollbackWorkspaceCheckpoint, previewCheckpointDiff } from '../agent/agent-checkpoint.js';
import { documentRoute } from '../documents/document-route.js';
import { loadUserOverrides } from '../config/user-overrides.js';
import {
  resolveWorkspaceRootForMediaRequest,
  resolveWorkspaceRootForSession,
} from '../chat/session-context.js';
import { sendJson, readBody, sessionFromReq } from '../http/json.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleFsRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method, workspaceRootForRequest } = rc;
  const { cqrRoot, userConfigPath, license, attachments, projectStore, sessionStore } = rc.ctx;

  if (method === 'GET' && url.pathname === '/fs/browse') {
    license.assertFeature('manager');
    const requested = url.searchParams.get('path') ?? undefined;
    try {
      const result = browseDirectories(requested);
      return sendJson(res, 200, result);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return sendJson(res, 400, { error: 'BROWSE_FAILED', message: msg });
    }
  }

  if (method === 'GET' && url.pathname === '/fs/workspace-tree') {
    license.assertFeature('chat');
    const overrides = loadUserOverrides(userConfigPath);
    const root = workspaceRootForRequest();
    if (!root) {
      return sendJson(res, 200, { root: null, tree: [], message: '작업 폴더가 설정되지 않았습니다.' });
    }
    try {
      const allowNas = hasNasWriteConsent(overrides);
      assertDevWorkspaceRoot(root, { allowNas });
      const depth = Math.min(5, Math.max(1, Number(url.searchParams.get('depth') ?? 3) || 3));
      // Optional sub-folder for lazy expansion. The agent read guard accepts absolute paths, so
      // this UI endpoint must itself stay relative to the workspace root.
      const relPath = (url.searchParams.get('path') ?? '').trim().replace(/\\/g, '/') || '.';
      if (/^(?:[A-Za-z]:|\/)/.test(relPath) || relPath.split('/').includes('..')) {
        return sendJson(res, 400, { error: 'TREE_PATH_OUTSIDE_ROOT', message: '작업 폴더 안의 상대 경로만 열 수 있습니다.', root, tree: [] });
      }
      const result = buildWorkspaceUiTree(root, relPath, { maxDepth: depth, allowNas });
      return sendJson(res, 200, result);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return sendJson(res, 400, { error: 'TREE_FAILED', message: msg, root, tree: [] });
    }
  }

  if (method === 'POST' && url.pathname === '/fs/open-workspace-root') {
    license.assertFeature('chat');
    const overrides = loadUserOverrides(userConfigPath);
    const root = workspaceRootForRequest();
    if (!root) {
      return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
    }
    try {
      const allowNas = hasNasWriteConsent(overrides);
      assertDevWorkspaceRoot(root, { allowNas });
      if (!existsSync(root) || !statSync(root).isDirectory()) {
        return sendJson(res, 404, { error: 'WORKSPACE_NOT_FOUND', message: '연결된 작업 폴더를 찾을 수 없습니다.' });
      }
      const command = process.platform === 'win32'
        ? 'explorer.exe'
        : process.platform === 'darwin' ? 'open' : 'xdg-open';
      const child = spawn(command, [root], {
        detached: true,
        stdio: 'ignore',
      });
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      child.unref();
      return sendJson(res, 200, { ok: true, root });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return sendJson(res, 400, { error: 'OPEN_WORKSPACE_FAILED', message: msg });
    }
  }

  if (method === 'POST' && url.pathname === '/fs/open-workspace-path') {
    license.assertFeature('chat');
    let body: { path?: string };
    try {
      body = JSON.parse(await readBody(req)) as { path?: string };
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
    }
    const rel = String(body.path ?? '').trim();
    if (!rel) return sendJson(res, 400, { error: 'PATH_REQUIRED', message: '경로를 입력하세요.' });
    const overrides = loadUserOverrides(userConfigPath);
    const root = workspaceRootForRequest();
    if (!root) {
      return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
    }
    try {
      const allowNas = hasNasWriteConsent(overrides);
      assertDevWorkspaceRoot(root, { allowNas });
      const target = path.resolve(root, rel);
      assertPathUnder(root, target);
      if (!existsSync(target)) {
        return sendJson(res, 404, { error: 'WORKSPACE_PATH_NOT_FOUND', message: '작업 경로를 찾을 수 없습니다.' });
      }
      const targetIsDirectory = statSync(target).isDirectory();
      const command = process.platform === 'win32'
        ? 'explorer.exe'
        : process.platform === 'darwin' ? 'open' : 'xdg-open';
      const args = process.platform === 'win32' && !targetIsDirectory
        ? [`/select,${target}`]
        : [target];
      const child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
      });
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      child.unref();
      return sendJson(res, 200, { ok: true, path: rel });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return sendJson(res, 400, { error: 'OPEN_WORKSPACE_PATH_FAILED', message: msg });
    }
  }

  if (method === 'GET' && url.pathname === '/fs/workspace-file') {
    license.assertFeature('chat');
    const rel = (url.searchParams.get('path') ?? '').trim();
    if (!rel) return sendJson(res, 400, { error: 'PATH_REQUIRED' });
    const overrides = loadUserOverrides(userConfigPath);
    const root = workspaceRootForRequest();
    if (!root) {
      return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
    }
    try {
      const allowNas = hasNasWriteConsent(overrides);
      assertDevWorkspaceRoot(root, { allowNas });
      const content = readWorkspaceFile(root, rel, { allowNas });
      return sendJson(res, 200, { path: rel, content });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return sendJson(res, 400, { error: 'READ_FAILED', message: msg });
    }
  }

  if (method === 'GET' && url.pathname === '/fs/workspace-raw') {
    license.assertFeature('chat');
    const rel = (url.searchParams.get('path') ?? '').trim();
    if (!rel) return sendJson(res, 400, { error: 'PATH_REQUIRED' });
    const overrides = loadUserOverrides(userConfigPath);
    // <img>/<video> cannot send the session header, so `?session=` names the conversation.
    // Either form limits the read to that conversation's root; 개인 작업 has none.
    // sessionFromReq() answers 'default' when the header is missing, so it must come last:
    // `sessionFromReq(req) || query` would never reach the query value.
    const headerSession = req.headers['x-cqr-session'] ? sessionFromReq(req) : '';
    const root = resolveWorkspaceRootForMediaRequest(
      sessionStore,
      projectStore,
      headerSession || url.searchParams.get('session')?.trim() || sessionFromReq(req),
      overrides.dev_workspace_root,
    );
    if (!root) {
      return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
    }
    try {
      const allowNas = hasNasWriteConsent(overrides);
      assertDevWorkspaceRoot(root, { allowNas });
      const media = statWorkspaceRawMedia(root, rel, { allowNas });
      const total = media.size;
      const headers: Record<string, string | number> = {
        'Content-Type': media.mimeType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=60',
        'X-Content-Type-Options': 'nosniff',
      };
      if (media.ext === '.svg') {
        headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
      }
      // <video> seeking needs byte ranges; stream instead of buffering the whole file.
      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
      const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      let start = 0;
      let end = total - 1;
      let partial = false;
      if (rangeMatch && (rangeMatch[1] || rangeMatch[2])) {
        if (rangeMatch[1]) {
          start = Number(rangeMatch[1]);
          end = rangeMatch[2] ? Math.min(Number(rangeMatch[2]), total - 1) : total - 1;
        } else {
          start = Math.max(0, total - Number(rangeMatch[2]));
        }
        if (start > end || start >= total) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        partial = true;
        headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
      }
      headers['Content-Length'] = total === 0 ? 0 : end - start + 1;
      res.writeHead(partial ? 206 : 200, headers);
      if (total === 0) {
        res.end();
        return;
      }
      const stream = createReadStream(media.absPath, { start, end });
      stream.on('error', () => res.destroy());
      stream.pipe(res);
      return;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      const notFound = (e as NodeJS.ErrnoException | null)?.code === 'ENOENT';
      return sendJson(res, notFound ? 404 : 400, { error: notFound ? 'NOT_FOUND' : 'READ_RAW_FAILED', message: msg });
    }
  }

  if (method === 'PUT' && url.pathname === '/fs/workspace-file') {
    license.assertWritable();
    license.assertFeature('chat');
    let body: { path?: string; content?: string };
    try {
      body = JSON.parse(await readBody(req)) as { path?: string; content?: string };
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
    }
    const rel = String(body.path ?? '').trim();
    if (!rel) return sendJson(res, 400, { error: 'PATH_REQUIRED' });
    if (typeof body.content !== 'string') {
      return sendJson(res, 400, { error: 'CONTENT_REQUIRED', message: 'content must be a string' });
    }
    const overrides = loadUserOverrides(userConfigPath);
    const root = workspaceRootForRequest();
    if (!root) {
      return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
    }
    try {
      const allowNas = hasNasWriteConsent(overrides);
      assertDevWorkspaceRoot(root, { allowNas });
      writeWorkspaceFile(root, rel, body.content, { allowNas });
      return sendJson(res, 200, { ok: true, path: rel });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return sendJson(res, 400, { error: 'WRITE_FAILED', message: msg });
    }
  }

  if (method === 'POST' && url.pathname === '/fs/workspace-file/rename') {
    license.assertWritable();
    license.assertFeature('chat');
    let body: { path?: string; name?: string };
    try {
      body = JSON.parse(await readBody(req)) as { path?: string; name?: string };
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
    }
    const rel = String(body.path ?? '').trim();
    const name = String(body.name ?? '').trim();
    if (!rel) return sendJson(res, 400, { error: 'PATH_REQUIRED' });
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
      return sendJson(res, 400, { error: 'INVALID_NAME', message: '파일명만 입력하세요.' });
    }
    const overrides = loadUserOverrides(userConfigPath);
    const root = workspaceRootForRequest();
    if (!root) {
      return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
    }
    try {
      const allowNas = hasNasWriteConsent(overrides);
      assertDevWorkspaceRoot(root, { allowNas });
      const source = path.resolve(root, rel);
      const target = path.resolve(path.dirname(source), name);
      assertPathUnder(root, source);
      assertPathUnder(root, target);
      if (!existsSync(source) || !statSync(source).isFile()) {
        return sendJson(res, 404, { error: 'NOT_FOUND', message: '파일을 찾을 수 없습니다.' });
      }
      if (existsSync(target)) {
        return sendJson(res, 409, { error: 'TARGET_EXISTS', message: '같은 이름의 파일이 이미 있습니다.' });
      }
      renameSync(source, target);
      const nextPath = path.relative(root, target).split(path.sep).join('/');
      return sendJson(res, 200, { ok: true, path: nextPath });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return sendJson(res, 400, { error: 'RENAME_FAILED', message: msg });
    }
  }

  if (method === 'POST' && url.pathname === '/fs/run-terminal') {
    license.assertFeature('chat');
    const overrides = loadUserOverrides(userConfigPath);
    const root = workspaceRootForRequest();
    if (!root) {
      return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
    }
    let body: {
      command?: string;
      timeout_ms?: number;
      async?: boolean;
      job_id?: string;
    };
    try {
      body = JSON.parse(await readBody(req)) as {
        command?: string;
        timeout_ms?: number;
        async?: boolean;
        job_id?: string;
      };
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
    }
    const command = String(body.command ?? '').trim();
    if (!command) {
      return sendJson(res, 400, { error: 'COMMAND_REQUIRED', message: 'command is required' });
    }
    try {
      const allowNas = hasNasWriteConsent(overrides);
      assertDevWorkspaceRoot(root, { allowNas });
      const timeoutMs = Math.min(
        180_000,
        Math.max(1_000, Number(body.timeout_ms ?? 60_000) || 60_000),
      );
      if (body.async === true) {
        const jobId =
          String(body.job_id ?? '').trim()
          || `ui_${sessionFromReq(req) || 'default'}_${Date.now()}`;
        const signal = req.aborted
          ? AbortSignal.abort()
          : undefined;
        // Client disconnect does not always abort long PowerShell — UI should POST cancel.
        const result = await runTerminalCommandAsync(root, command, {
          timeoutMs,
          jobId,
          signal,
        });
        return sendJson(res, 200, { ...result, job_id: jobId });
      }
      const result = runTerminalCommand(root, command, { timeoutMs });
      return sendJson(res, 200, result);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return sendJson(res, 400, { error: 'TERMINAL_FAILED', message: msg });
    }
  }

  if (method === 'POST' && url.pathname === '/fs/tool-execution/cancel') {
    license.assertFeature('chat');
    let cancelBody: { id?: string; session_id?: string };
    try {
      cancelBody = JSON.parse(await readBody(req)) as { id?: string; session_id?: string };
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
    }
    if (!cancelBody || typeof cancelBody.id !== 'string' || typeof cancelBody.session_id !== 'string') {
      return sendJson(res, 400, { error: 'INVALID_CANCEL_TARGET' });
    }
    const { cancelToolExecution } = await import('../agent/tool-execution-cancel.js');
    const accepted = cancelToolExecution(cancelBody.id, cancelBody.session_id);
    return sendJson(res, accepted ? 202 : 409, { ok: accepted, requested: accepted });
  }

  if (method === 'POST' && url.pathname === '/fs/run-terminal/cancel') {
    license.assertFeature('chat');
    let body: { job_id?: string; session_id?: string };
    try {
      body = JSON.parse(await readBody(req)) as { job_id?: string; session_id?: string };
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
    }
    const jobId = String(body.job_id ?? '').trim();
    const sessionId = String(body.session_id ?? '').trim();
    let cancelled = false;
    if (jobId) cancelled = cancelTerminalJob(jobId) || cancelled;
    // Stop button = whole session: job ids are `agent_<sessionId>_<toolCallId>`,
    // so exact-match on `agent_<sessionId>` never hits. Cancel by session prefix.
    if (sessionId) cancelled = cancelTerminalJobsForSession(sessionId) > 0 || cancelled;
    return sendJson(res, 200, {
      ok: true,
      cancelled,
      active: listActiveTerminalJobIds(),
      jobs: listActiveTerminalJobs(),
    });
  }

  if (method === 'GET' && url.pathname === '/fs/run-terminal/jobs') {
    license.assertFeature('chat');
    return sendJson(res, 200, {
      ok: true,
      active: listActiveTerminalJobIds(),
      jobs: listActiveTerminalJobs(),
    });
  }

  if (url.pathname === '/workspace/documents' || url.pathname.startsWith('/workspace/documents/')) {
    license.assertFeature('chat');
    await documentRoute(
      req,
      res,
      url,
      method,
      (id) => Boolean(sessionStore.load(id)),
      undefined,
      {
        projectForSession: (id) => sessionStore.list().find((s) => s.id === id)?.project_id ?? null,
        workspaceRootForSession: (id) => resolveWorkspaceRootForSession(sessionStore, projectStore, id),
        sessions: () => sessionStore.list().map((s) => ({ id: s.id, title: s.title })),
        attachments: (session) => attachments.listSession(session).map((item) => ({
          id: item.id,
          name: item.name,
        })),
        attachment: (session, id) => {
          const record = attachments.get(id, session);
          if (!record || record.size_bytes > 20_000_000) return null;
          const bytes = attachments.readBytes(id, session);
          return bytes
            ? { id, name: record.original_name, mime: record.mime, bytes }
            : null;
        },
      },
    );
    return;
  }

  if (method === 'POST' && url.pathname === '/workspace/checkpoint/rollback') {
    license.assertWritable();
    license.assertFeature('chat');
    const overrides = loadUserOverrides(userConfigPath);
    const root = workspaceRootForRequest();
    if (!root) {
      return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
    }
    let body: {
      checkpoint_id?: string;
      confirm?: boolean;
      session_id?: string;
      paths?: string[];
    };
    try {
      body = JSON.parse(await readBody(req)) as {
        checkpoint_id?: string;
        confirm?: boolean;
        session_id?: string;
        paths?: string[];
      };
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
    }
    const checkpointId = String(body.checkpoint_id ?? '').trim();
    if (!checkpointId) {
      return sendJson(res, 400, { error: 'CHECKPOINT_REQUIRED', message: 'checkpoint_id required' });
    }
    try {
      const allowNas = hasNasWriteConsent(overrides);
      assertDevWorkspaceRoot(root, { allowNas });
      const raw = rollbackWorkspaceCheckpoint(root, cqrRoot, checkpointId, {
        sessionKey: String(body.session_id ?? sessionFromReq(req) ?? 'default').trim() || 'default',
        confirm: body.confirm === true,
        guard: { allowNas },
        paths: Array.isArray(body.paths) ? body.paths.map(String) : undefined,
      });
      const doc = JSON.parse(raw) as { ok?: boolean };
      return sendJson(res, doc.ok ? 200 : 400, JSON.parse(raw));
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return sendJson(res, 400, { error: 'ROLLBACK_FAILED', message: msg });
    }
  }

  if (method === 'GET' && url.pathname === '/workspace/checkpoint/preview') {
    license.assertFeature('chat');
    const overrides = loadUserOverrides(userConfigPath);
    const root = workspaceRootForRequest();
    if (!root) {
      return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
    }
    const checkpointId = String(url.searchParams.get('checkpoint_id') ?? '').trim();
    const rel = String(url.searchParams.get('path') ?? '').trim();
    const sessionId = String(
      url.searchParams.get('session_id') ?? sessionFromReq(req) ?? 'default',
    ).trim() || 'default';
    if (!checkpointId || !rel) {
      return sendJson(res, 400, {
        error: 'ARGS_REQUIRED',
        message: 'checkpoint_id and path query required',
      });
    }
    try {
      const allowNas = hasNasWriteConsent(overrides);
      assertDevWorkspaceRoot(root, { allowNas });
      const raw = previewCheckpointDiff(root, cqrRoot, checkpointId, rel, {
        sessionKey: sessionId,
        guard: { allowNas },
      });
      const doc = JSON.parse(raw) as { ok?: boolean };
      return sendJson(res, doc.ok ? 200 : 400, JSON.parse(raw));
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return sendJson(res, 400, { error: 'PREVIEW_FAILED', message: msg });
    }
  }

  return NEXT_ROUTE;
}
