// Static workspace UI serving helpers and the API root list (used by the SPA fallback).
// Split out of routes/dispatch.ts (N5).
import type { ServerResponse } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const UI_ASSET_TYPES: Record<string, string> = {
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

export function sendUiAsset(res: ServerResponse, filePath: string): void {
  const ext = path.extname(filePath);
  res.writeHead(200, {
    'Content-Type': UI_ASSET_TYPES[ext] ?? 'application/octet-stream',
    'Cache-Control':
      ext === '.css' || ext === '.js' || ext === '.html'
        ? 'no-store, no-cache, must-revalidate'
        : 'no-cache',
  });
  res.end(readFileSync(filePath));
}

export function sendWorkspaceIndex(res: ServerResponse, workspaceUiDir: string, appVersion: string): void {
  const indexPath = path.join(workspaceUiDir, 'index.html');
  let assetV = appVersion;
  try {
    assetV = `${appVersion}-${statSync(indexPath).mtimeMs}`;
  } catch {
    /* ignore */
  }
  // Never version-query JS: lazy chunks import the entry as `./index-<hash>.js` without a query,
  // so `index-<hash>.js?v=…` would be a different ES module record and the whole app would boot
  // a second time (first document/mermaid open reset the UI). Hashed names already bust caches.
  const html = readFileSync(indexPath, 'utf8')
    .replace(/(src|href)="(\/assets\/[^"]+)"/g, (whole, attr: string, url: string) =>
      /\.m?js$/i.test(url) ? whole : `${attr}="${url}?v=${encodeURIComponent(assetV)}"`,
    );
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
  });
  res.end(html);
}

// Top-level API paths the SPA fallback must not answer. A new GET root served by a route group
// after workspace-ui must be listed here (tools/verify-route-table.mjs fails otherwise).
export function looksLikeApiPath(pathname: string): boolean {
  const roots = [
    '/chat',
    '/sessions',
    '/models',
    '/license',
    '/config',
    '/providers',
    '/attachments',
    '/skills',
    '/agent-plugins',
    '/mcp',
    '/ssh',
    '/datasets',
    '/generate',
    '/outputs',
    '/admin',
    '/health',
    '/system',
    '/automations',
    '/memory',
    '/profiles',
    '/fs',
    '/setup',
    '/browser',
    '/automaton',
    '/projects',
    '/workspace',
    '/error-report',
    '/organization-module',
    '/organization-features',
    '/debug',
    '/assets/',
  ];
  return roots.some((p) => pathname === p || pathname.startsWith(`${p}/`) || pathname.startsWith(p));
}

export function isRemovedUiPath(pathname: string): boolean {
  return pathname === '/legacy'
    || pathname.startsWith('/legacy/')
    || pathname === '/ui'
    || pathname.startsWith('/ui/')
    || pathname === '/launcher'
    || pathname.startsWith('/launcher/');
}
