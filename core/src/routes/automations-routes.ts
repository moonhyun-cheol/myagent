// Route group: /automations/* (personal scheduler tasks, runs, feed).
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import { stopRunningSchedulerRun } from '../scheduler/scheduler-chat-executor.js';
import { sendJson, readBody } from '../http/json.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleAutomationRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { license, personalScheduler, personalSchedulerRuntime } = rc.ctx;

  if (method === 'GET' && url.pathname === '/automations/tasks') {
    license.assertFeature('chat');
    return sendJson(res, 200, { tasks: personalScheduler.listTasks() });
  }

  if (method === 'POST' && url.pathname === '/automations/tasks') {
    license.assertWritable();
    license.assertFeature('chat');
    const body = JSON.parse(await readBody(req)) as Parameters<typeof personalScheduler.saveTask>[0];
    return sendJson(res, 201, personalScheduler.saveTask(body));
  }

  if (method === 'GET' && url.pathname === '/automations/runs') {
    license.assertFeature('chat');
    return sendJson(res, 200, {
      runs: personalScheduler.listRuns(Number(url.searchParams.get('limit') ?? 50)),
    });
  }

  if (method === 'GET' && url.pathname === '/automations/feed') {
    license.assertFeature('chat');
    return sendJson(res, 200, {
      items: personalScheduler.listFeed(Number(url.searchParams.get('limit') ?? 50)),
    });
  }

  // Dock badge poll: a single number instead of cloning the feed list every 10s.
  if (method === 'GET' && url.pathname === '/automations/feed/unread-count') {
    license.assertFeature('chat');
    return sendJson(res, 200, { unread: personalScheduler.countUnreadFeed() });
  }

  if (method === 'DELETE' && url.pathname === '/automations/feed') {
    license.assertWritable();
    license.assertFeature('chat');
    const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'read';
    return sendJson(res, 200, { removed: personalScheduler.clearFeed(scope) });
  }

  if (method === 'POST' && url.pathname === '/automations/feed/read') {
    license.assertWritable();
    license.assertFeature('chat');
    return sendJson(res, 200, { marked: personalScheduler.markFeedRead() });
  }

  const automationRunCancelMatch = url.pathname.match(/^\/automations\/runs\/([^/]+)\/cancel$/);
  if (method === 'POST' && automationRunCancelMatch) {
    license.assertWritable();
    license.assertFeature('chat');
    const result = personalScheduler.cancelRun(decodeURIComponent(automationRunCancelMatch[1]));
    if (result.ok) return sendJson(res, 200, result.run);
    if (result.reason === 'not_found') return sendJson(res, 404, { error: 'scheduler_run_not_found' });
    // Already executing: stop it like the chat stop button; the run then finishes as
    // 'cancelled' (warning) with the stop reason once the executor returns.
    const runningId = decodeURIComponent(automationRunCancelMatch[1]);
    if (stopRunningSchedulerRun(runningId)) return sendJson(res, 202, { id: runningId, status: 'running', stopping: true });
    return sendJson(res, 409, { error: 'scheduler_run_not_cancellable' });
  }

  if (method === 'GET' && url.pathname === '/automations/queue') {
    license.assertFeature('chat');
    const weekKey = url.searchParams.get('week')?.trim() || undefined;
    return sendJson(res, 200, { queue: personalScheduler.getWeeklyQueue(weekKey) });
  }

  if (method === 'POST' && url.pathname === '/automations/events') {
    license.assertWritable();
    license.assertFeature('chat');
    const body = JSON.parse(await readBody(req)) as { action?: string };
    const action = String(body.action ?? '').trim();
    if (!action) throw new Error('action is required');
    return sendJson(res, 202, { runs: personalSchedulerRuntime.emitAction(action) });
  }

  const automationRunMatch = url.pathname.match(/^\/automations\/tasks\/([^/]+)\/run$/);
  if (method === 'POST' && automationRunMatch) {
    license.assertWritable();
    license.assertFeature('chat');
    const run = personalSchedulerRuntime.runNow(decodeURIComponent(automationRunMatch[1]));
    return sendJson(res, 202, run);
  }

  const automationStateMatch = url.pathname.match(/^\/automations\/tasks\/([^/]+)\/state$/);
  if (method === 'POST' && automationStateMatch) {
    license.assertWritable();
    license.assertFeature('chat');
    const body = JSON.parse(await readBody(req)) as { enabled?: boolean };
    if (typeof body.enabled !== 'boolean') throw new Error('enabled must be boolean');
    const task = personalScheduler.setEnabled(
      decodeURIComponent(automationStateMatch[1]),
      body.enabled,
    );
    return sendJson(res, 200, task);
  }

  const automationTaskMatch = url.pathname.match(/^\/automations\/tasks\/([^/]+)$/);
  if (automationTaskMatch) {
    const taskId = decodeURIComponent(automationTaskMatch[1]);
    if (method === 'GET') {
      license.assertFeature('chat');
      const task = personalScheduler.getTask(taskId);
      return sendJson(res, task ? 200 : 404, task ?? { error: 'scheduler_task_not_found' });
    }
    if (method === 'PATCH') {
      license.assertWritable();
      license.assertFeature('chat');
      const body = JSON.parse(await readBody(req)) as Parameters<typeof personalScheduler.saveTask>[0];
      return sendJson(res, 200, personalScheduler.saveTask(body, taskId));
    }
    if (method === 'DELETE') {
      license.assertWritable();
      license.assertFeature('chat');
      return sendJson(res, 200, { deleted: personalScheduler.deleteTask(taskId) });
    }
  }

  return NEXT_ROUTE;
}
