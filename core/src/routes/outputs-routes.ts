// Route group: /outputs/* (generated files).
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import { readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { assertPathUnder } from '../security/path-guard.js';
import { sendJson } from '../http/json.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleOutputRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { cqrRoot, imageOut, orchestrator } = rc.ctx;

  const imgOutMatch = url.pathname.match(/^\/outputs\/images\/([^/]+)\/([^/]+)$/);
  if (method === 'GET' && imgOutMatch) {
    const [, session, file] = imgOutMatch;
    const fp = orchestrator.getImagePath(session, file);
    if (!fp) return sendJson(res, 404, { error: 'NOT_FOUND' });
    assertPathUnder(imageOut, fp);
    const ext = path.extname(file).toLowerCase();
    const mime =
      ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : ext === '.gif'
            ? 'image/gif'
            : 'image/png';
    res.writeHead(200, { 'Content-Type': mime });
    res.end(readFileSync(fp));
    return;
  }

  const browserOutMatch = url.pathname.match(/^\/outputs\/browser\/([^/]+)\/((?:downloads\/)?[^/]+)$/);
  const videoOutMatch = url.pathname.match(/^\/outputs\/videos\/([^/]+)\/([^/]+)$/);
  if (method === 'GET' && videoOutMatch) {
    const [, session, file] = videoOutMatch;
    const fp = orchestrator.getVideoPath(session, file);
    if (!fp) return sendJson(res, 404, { error: 'NOT_FOUND' });
    assertPathUnder(path.join(path.dirname(imageOut), 'videos'), fp);
    const videoType = fp.toLowerCase().endsWith('.webm') ? 'video/webm' : 'video/mp4';
    const size = statSync(fp).size;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start >= size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': videoType,
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': end - start + 1,
      });
      res.end(readFileSync(fp).subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { 'Content-Type': videoType, 'Accept-Ranges': 'bytes', 'Content-Length': size });
    res.end(readFileSync(fp));
    return;
  }

  if (method === 'GET' && browserOutMatch) {
    const [, folder, file] = browserOutMatch;
    const fp = orchestrator.getBrowserScreenshotPath(folder, file);
    if (!fp) return sendJson(res, 404, { error: 'NOT_FOUND' });
    assertPathUnder(path.join(cqrRoot, 'data', 'outputs', 'browser'), fp);
    const ext = path.extname(file).toLowerCase();
    const mime =
      ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : ext === '.gif'
            ? 'image/gif'
            : 'image/png';
    res.writeHead(200, { 'Content-Type': mime });
    res.end(readFileSync(fp));
    return;
  }

  const automationOutMatch = url.pathname.match(/^\/outputs\/automations\/([^/]+)\/(result\.md|trace\.jsonl)$/);
  if (method === 'GET' && automationOutMatch) {
    const [, runId, file] = automationOutMatch;
    if (!/^[0-9a-f-]{36}$/i.test(runId)) return sendJson(res, 404, { error: 'NOT_FOUND' });
    const automationOut = path.join(cqrRoot, 'data', 'outputs', 'automations');
    const fp = path.join(automationOut, runId, file);
    if (!existsSync(fp)) return sendJson(res, 404, { error: 'NOT_FOUND' });
    assertPathUnder(automationOut, fp);
    const isTrace = file === 'trace.jsonl';
    res.writeHead(200, {
      'Content-Type': isTrace ? 'application/x-ndjson; charset=utf-8' : 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="${isTrace ? 'automation-trace.jsonl' : 'automation-result.md'}"`,
      'Content-Length': statSync(fp).size,
    });
    res.end(readFileSync(fp));
    return;
  }

  const crawlOutMatch = url.pathname.match(/^\/outputs\/crawl\/([^/]+)\/([^/]+)\.md$/);
  if (method === 'GET' && crawlOutMatch) {
    const [, session, file] = crawlOutMatch;
    const fp = path.join(cqrRoot, 'data', 'outputs', 'crawl', session, file);
    if (!existsSync(fp)) return sendJson(res, 404, { error: 'NOT_FOUND' });
    assertPathUnder(path.join(cqrRoot, 'data', 'outputs', 'crawl'), fp);
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
    res.end(readFileSync(fp, 'utf8'));
    return;
  }

  const resOutMatch = url.pathname.match(/^\/outputs\/research\/([^/]+)\/([^/]+)\.md$/);
  if (method === 'GET' && resOutMatch) {
    const [, session, id] = resOutMatch;
    const md = orchestrator.getResearchMarkdown(session, id);
    if (!md) return sendJson(res, 404, { error: 'NOT_FOUND' });
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
    res.end(md);
    return;
  }

  const webOutMatch = url.pathname.match(/^\/outputs\/web\/([^/]+)\/([^/]+)$/);
  if (method === 'GET' && webOutMatch) {
    const [, session, file] = webOutMatch;
    const safeFile = path.basename(file);
    if (!session || safeFile !== file) return sendJson(res, 404, { error: 'NOT_FOUND' });
    const fp = path.join(cqrRoot, 'data', 'outputs', 'web', session, safeFile);
    if (!existsSync(fp)) return sendJson(res, 404, { error: 'NOT_FOUND' });
    assertPathUnder(path.join(cqrRoot, 'data', 'outputs', 'web'), fp);
    const ext = path.extname(file).toLowerCase();
    const mime =
      ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : ext === '.gif'
            ? 'image/gif'
            : ext === '.png'
              ? 'image/png'
              : ext === '.md'
                ? 'text/markdown; charset=utf-8'
                : ext === '.json'
                  ? 'application/json; charset=utf-8'
                  : ext === '.pdf'
                    ? 'application/pdf'
                    : ext === '.txt' || ext === '.html' || ext === '.htm' || ext === '.csv'
                      ? 'text/plain; charset=utf-8'
                      : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    res.end(readFileSync(fp));
    return;
  }

  return NEXT_ROUTE;
}
