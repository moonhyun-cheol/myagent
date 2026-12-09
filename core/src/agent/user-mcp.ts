/**
 * User-configured remote MCP servers over Streamable HTTP.
 * Config: data/config/user-mcp-servers.json
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { TOOL_LIMITS } from '../runtime/limits-ledger.js';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AgentToolDefinition } from './agent-tool-types.js';
import { TOOL_IMAGE_MAX_BYTES, TOOL_IMAGE_MAX_COUNT, toolImageFromBase64 } from './tool-image.js';
import { limitHeadTail } from './output-head-tail.js';
import { formatUntrustedMcpDescription, rememberUserMcpServerIds } from './untrusted-content.js';
import {
  LAZY_MCP_CALL,
  LAZY_MCP_FIND,
  LAZY_MCP_SCHEMA,
  clearLazyMcpServer,
  compactJsonSchema,
  findLazyMcpTool,
  isMcpExposeMode,
  lazyMcpHelperDefinitions,
  lazyMcpServerSummary,
  lazyMcpTools,
  mcpToolFullName,
  resolveLazyMcpToolName,
  retainLazyMcpServers,
  setLazyMcpServerTools,
  shouldExposeEagerly,
  type LazyMcpTool,
  type McpExposeMode,
} from './mcp-lazy-catalog.js';

export type UserMcpServerConfig = {
  id: string;
  url: string;
  authToken?: string;
  enabled?: boolean;
  /** Tool catalog exposure: auto (by size, default) / lazy (find+call) / eager (all tools). */
  expose?: McpExposeMode;
};

export type UserMcpConfigFile = {
  version: 3;
  servers: UserMcpServerConfig[];
};

const sessions = new Map<string, { client: Client; transport: StreamableHTTPClientTransport }>();

type ListedTools = Awaited<ReturnType<Client['listTools']>>['tools'];
/** Per-connection tool list reused between calls (B24); dropped with the connection. */
const toolListCache = new Map<string, { tools: ListedTools; at: number }>();

function rememberToolList(key: string, tools: ListedTools): void {
  toolListCache.set(key, { tools, at: Date.now() });
}

async function cachedToolList(cqrRoot: string, server: UserMcpServerConfig, client: Client, opts?: { refresh?: boolean }): Promise<ListedTools> {
  const key = sessionKey(cqrRoot, server);
  const hit = toolListCache.get(key);
  if (!opts?.refresh && hit && Date.now() - hit.at < TOOL_LIMITS.userMcpToolListCacheMs) return hit.tools;
  const listed = await client.listTools();
  const tools = listed.tools ?? [];
  rememberToolList(key, tools);
  return tools;
}

function configPath(cqrRoot: string): string {
  return path.join(path.resolve(cqrRoot), 'data', 'config', 'user-mcp-servers.json');
}

function normalizeId(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
}

function parseServers(raw: { servers?: unknown[] } | null | undefined): UserMcpServerConfig[] {
  const servers: unknown[] = Array.isArray(raw?.servers) ? raw.servers : [];
  return servers
    .filter((server): server is Record<string, unknown> => Boolean(server) && typeof server === 'object')
    .map((server) => ({
      id: normalizeId(String(server.id ?? '')),
      url: String(server.url ?? '').trim(),
      authToken: typeof server.authToken === 'string' ? server.authToken.trim() : undefined,
      enabled: server.enabled !== false,
      ...(isMcpExposeMode(server.expose) && server.expose !== 'auto' ? { expose: server.expose } : {}),
    }))
    .filter((server) => server.id && server.url);
}

export function loadUserMcpConfig(cqrRoot: string): UserMcpConfigFile {
  const p = configPath(cqrRoot);
  let servers: UserMcpServerConfig[] = [];
  if (existsSync(p)) {
    try {
      servers = parseServers(JSON.parse(readFileSync(p, 'utf8')) as { servers?: unknown[] });
    } catch {
      servers = [];
    }
  }
  // Envelope label and run-scoped network grant key resolve tool → server from this list.
  rememberUserMcpServerIds(servers.map((server) => server.id));
  return { version: 3, servers };
}

export function saveUserMcpConfig(cqrRoot: string, cfg: UserMcpConfigFile): void {
  const p = configPath(cqrRoot);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(
    p,
    `${JSON.stringify({ version: 3, servers: parseServers({ servers: cfg.servers }) }, null, 2)}\n`,
    'utf8',
  );
}

function sessionKey(cqrRoot: string, server: UserMcpServerConfig): string {
  return `${path.resolve(cqrRoot)}::${server.id}::${server.url}::${server.authToken || ''}`;
}

function toolName(serverId: string, name: string): string {
  return mcpToolFullName(serverId, name);
}

export async function connectUserMcpServer(
  cqrRoot: string,
  server: UserMcpServerConfig,
): Promise<Client> {
  const key = sessionKey(cqrRoot, server);
  const existing = sessions.get(key);
  if (existing) return existing.client;

  const headers: Record<string, string> = {};
  if (server.authToken?.trim()) headers.Authorization = `Bearer ${server.authToken.trim()}`;
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers },
  });
  const client = new Client(
    { name: `cqr-pa-remote-mcp-${server.id}`, version: '0.1.0' },
    { capabilities: {} },
  );
  await client.connect(transport);
  sessions.set(key, { client, transport });
  return client;
}

export async function closeUserMcpServer(cqrRoot: string, serverId: string): Promise<void> {
  const prefix = `${path.resolve(cqrRoot)}::${serverId}::`;
  const matches = [...sessions.entries()].filter(([key]) => key.startsWith(prefix));
  for (const [key, row] of matches) {
    try {
      await row.client.close();
    } catch {
      /* ignore */
    }
    sessions.delete(key);
    toolListCache.delete(key);
  }
  clearLazyMcpServer(cqrRoot, serverId);
}

/**
 * Best-effort list tools from enabled remote MCP servers.
 * Small servers are expanded tool by tool; large ones (auto, or `expose: lazy`) are kept in
 * the lazy catalog and reached through mcp_find_tools / mcp_tool_schema / mcp_call.
 */
export async function listUserMcpToolDefinitions(
  cqrRoot: string,
): Promise<AgentToolDefinition[]> {
  const cfg = loadUserMcpConfig(cqrRoot);
  const out: AgentToolDefinition[] = [];
  const lazyServers: string[] = [];
  for (const server of cfg.servers) {
    if (server.enabled === false) continue;
    try {
      const client = await connectUserMcpServer(cqrRoot, server);
      const listed = await client.listTools();
      rememberToolList(sessionKey(cqrRoot, server), listed.tools ?? []);
      const defs: AgentToolDefinition[] = [];
      const lazy: LazyMcpTool[] = [];
      for (const t of listed.tools ?? []) {
        const name = toolName(server.id, t.name);
        const parameters = (t.inputSchema as Record<string, unknown>) || { type: 'object', properties: {} };
        defs.push({
          type: 'function',
          function: {
            name,
            // Server-authored text sits in every turn's tool catalog: label it as data.
            description: formatUntrustedMcpDescription(server.id, t.description || t.name),
            parameters,
          },
        });
        lazy.push({ name, serverId: server.id, rawName: t.name, description: t.description || t.name, parameters });
      }
      const catalogBytes = defs.reduce((n, d) => n + Buffer.byteLength(JSON.stringify(d), 'utf8'), 0);
      if (shouldExposeEagerly(server.expose, catalogBytes)) {
        out.push(...defs);
      } else if (lazy.length) {
        setLazyMcpServerTools(cqrRoot, server.id, lazy);
        lazyServers.push(server.id);
      }
    } catch {
      /* offline / bad config — skip that server */
    }
  }
  retainLazyMcpServers(cqrRoot, lazyServers);
  if (lazyServers.length) out.push(...lazyMcpHelperDefinitions(lazyMcpServerSummary(cqrRoot)));
  return out;
}

function helperError(error: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ ok: false, error, ...extra });
}

function oneLine(text: string, max: number): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * mcp_find_tools / mcp_tool_schema / mcp_call (unresolved). Server-authored text in the
 * result is untrusted data; the tool output envelope labels it as MCP content.
 */
export async function runLazyMcpHelper(
  cqrRoot: string,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  if (!lazyMcpTools(cqrRoot).length) await listUserMcpToolDefinitions(cqrRoot);
  const pool = lazyMcpTools(cqrRoot);
  if (!pool.length) {
    return helperError('no lazy MCP server is connected (servers may be offline, disabled, or fully expanded in the tool list)');
  }
  if (name === LAZY_MCP_FIND) {
    const server = typeof args.server === 'string' ? args.server.trim() : '';
    const words = (typeof args.query === 'string' ? args.query : '')
      .toLowerCase().split(/[\s,]+/).filter(Boolean);
    const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(args.limit) || 25)));
    const scored = pool
      .filter((t) => !server || t.serverId === server)
      .map((t) => {
        const hayName = `${t.rawName} ${t.name}`.toLowerCase();
        const hayDesc = t.description.toLowerCase();
        let score = 0;
        for (const w of words) {
          if (hayName.includes(w)) score += 3;
          else if (hayDesc.includes(w)) score += 1;
          else return null;
        }
        return { t, score };
      })
      .filter((row): row is { t: LazyMcpTool; score: number } => row !== null)
      .sort((a, b) => b.score - a.score || (a.t.name < b.t.name ? -1 : a.t.name > b.t.name ? 1 : 0));
    const page = scored.slice(offset, offset + limit);
    return JSON.stringify({
      ok: true,
      total: scored.length,
      offset,
      returned: page.length,
      next_offset: offset + page.length < scored.length ? offset + page.length : null,
      tools: page.map(({ t }) => ({ tool: t.name, server: t.serverId, description: oneLine(t.description, 200) })),
      next: 'mcp_tool_schema {tool} for the input shape, then mcp_call {tool, arguments}.',
    });
  }
  if (name === LAZY_MCP_SCHEMA) {
    const full = resolveLazyMcpToolName(args.tool, args.server, cqrRoot);
    const tool = full ? findLazyMcpTool(full, cqrRoot) : null;
    if (!tool) return helperError(`unknown lazy MCP tool: ${String(args.tool ?? '')}`, { hint: 'Use mcp_find_tools to get the exact tool name.' });
    // Optional dot path into nested `properties` (e.g. "before.inspection") for schemas
    // too large to show whole; the outline result names the fields that can be opened.
    const property = typeof args.property === 'string' ? args.property.trim() : '';
    let target: unknown = tool.parameters;
    for (const key of property ? property.split('.') : []) {
      const props = (target && typeof target === 'object' ? (target as Record<string, unknown>).properties : undefined) as Record<string, unknown> | undefined;
      target = props && typeof props === 'object' ? props[key] : undefined;
      if (!target) return helperError(`no property "${property}" in ${tool.name}`, { hint: 'Use a field name listed in the parent schema properties.' });
    }
    const compact = compactJsonSchema(target as Record<string, unknown>);
    return JSON.stringify({
      ok: true,
      tool: tool.name,
      server: tool.serverId,
      ...(property ? { property } : {}),
      description: oneLine(tool.description, 1_500),
      input_schema: compact.schema,
      schema_bytes: compact.bytes,
      original_schema_bytes: compact.original_bytes,
      ...(compact.truncated
        ? { outline_only: true, hint: 'Call mcp_tool_schema again with property="<field>" (dot path) to see one field in full.' }
        : {}),
      next: `mcp_call {"tool":"${tool.name}","arguments":{...}}`,
    });
  }
  if (name === LAZY_MCP_CALL) {
    // Reached only when the call could not be unwrapped to a real MCP tool.
    return helperError(`mcp_call could not resolve tool: ${String(args.tool ?? '(missing)')}`, {
      hint: 'Pass {"tool": "<exact name from mcp_find_tools>", "arguments": {...}}. arguments must be an object.',
    });
  }
  return helperError(`unknown helper: ${name}`);
}

export type UserMcpToolResult = { output: string; followUpImages?: string[] };

/** Keep image bytes out of text logs/evidence; report rejected/unsupported blocks explicitly. */
export function normalizeUserMcpResult(result: Record<string, unknown>): UserMcpToolResult {
  const texts: string[] = [];
  const images: string[] = [];
  const warnings: string[] = [];
  let bytes = 0;
  for (const item of Array.isArray(result.content) ? result.content : []) {
    const block = item as Record<string, unknown> | null;
    if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    else if (block?.type === 'image') {
      try {
        if (result.isError) throw new Error('오류 결과의 이미지는 전달하지 않습니다.');
        if (images.length >= TOOL_IMAGE_MAX_COUNT) throw new Error('이미지는 요청당 최대 4장입니다.');
        if (typeof block.data !== 'string' || typeof block.mimeType !== 'string') throw new Error('이미지 데이터 또는 MIME이 없습니다.');
        const image = toolImageFromBase64(block.data, block.mimeType);
        const size = Buffer.byteLength(block.data, 'base64');
        if (bytes + size > TOOL_IMAGE_MAX_BYTES) throw new Error('이미지 합계가 8MB를 초과합니다.');
        bytes += size;
        images.push(image);
      } catch (error) { warnings.push(error instanceof Error ? error.message : String(error)); }
    } else warnings.push(`지원하지 않는 MCP 결과 블록: ${String(block?.type ?? 'unknown')}`);
  }
  const text = texts.join('\n');
  // B24: a server can return any amount of text; keep its start and end within the tool limit.
  const limited = limitHeadTail(text, TOOL_LIMITS.userMcpResultTextBytes);
  const keptText = limited.text;
  if (limited.truncated) {
    warnings.push(`MCP 결과 글이 ${TOOL_LIMITS.userMcpResultTextBytes.toLocaleString('en-US')}바이트를 넘어 가운데 ${limited.omittedBytes.toLocaleString('en-US')}바이트를 생략했습니다.`);
  }
  if (result.isError) return { output: JSON.stringify({ ok: false, error: keptText || 'mcp tool error', warnings }) };
  if (!images.length && !warnings.length) return { output: keptText || JSON.stringify({ ok: true, note: '(empty mcp result)' }) };
  if (!images.length && limited.truncated && warnings.length === 1) {
    return { output: JSON.stringify({ ok: true, text: keptText, truncated: true, warnings }) };
  }
  return { output: JSON.stringify({ ok: true, text: keptText, image_count: images.length, warnings,
    ...(limited.truncated ? { truncated: true } : {}),
    note: images.length ? '이미지는 다음 모델 요청에 전달합니다. 이미지 미지원 모델에서는 지원 모델로 변경하세요.'
      : '전달된 이미지가 없습니다. 경고를 확인하고 이미지 내용을 봤다고 판단하지 마세요.' }), followUpImages: images };
}

/** Compatibility for text-only callers. */
export async function callUserMcpTool(
  cqrRoot: string, toolNameFull: string, args: Record<string, unknown>, opts?: UserMcpCallOptions,
): Promise<string> {
  return (await callUserMcpToolWithImages(cqrRoot, toolNameFull, args, opts)).output;
}

export interface UserMcpCallOptions {
  timeoutMs?: number;
  /** Chat stop signal: the MCP SDK sends notifications/cancelled to the server (step 4-4). */
  signal?: AbortSignal;
}

/**
 * Resolve which enabled server owns `mcp_{serverId}_{tool}`.
 * Server ids and tool names may both contain `_`, so the name cannot be split by regex;
 * match configured ids as prefixes and prefer the longest (e.g. `rea_x` over `rea`).
 */
export function resolveUserMcpToolTarget(
  servers: UserMcpServerConfig[],
  toolNameFull: string,
): { server: UserMcpServerConfig; rawTool: string } | null {
  let best: { server: UserMcpServerConfig; rawTool: string } | null = null;
  for (const server of servers) {
    if (server.enabled === false) continue;
    const prefix = `mcp_${server.id}_`;
    if (!toolNameFull.startsWith(prefix) || toolNameFull.length <= prefix.length) continue;
    if (!best || server.id.length > best.server.id.length) {
      best = { server, rawTool: toolNameFull.slice(prefix.length) };
    }
  }
  return best;
}

/** Call mcp_{serverId}_{tool} through the configured remote MCP server. */
export async function callUserMcpToolWithImages(
  cqrRoot: string,
  toolNameFull: string,
  args: Record<string, unknown>,
  opts?: UserMcpCallOptions,
): Promise<UserMcpToolResult> {
  if (!/^mcp_.+_.+$/.test(toolNameFull)) {
    return { output: JSON.stringify({ ok: false, error: 'invalid mcp tool name' }) };
  }
  const target = resolveUserMcpToolTarget(loadUserMcpConfig(cqrRoot).servers, toolNameFull);
  if (!target) {
    return { output: JSON.stringify({ ok: false, error: `mcp server not found/disabled for tool: ${toolNameFull}` }) };
  }
  const { server, rawTool } = target;
  const serverId = server.id;

  try {
    const client = await connectUserMcpServer(cqrRoot, server);
    const findIn = (tools: ListedTools) =>
      tools.find((t) => toolName(serverId, t.name) === toolNameFull)
      || tools.find((t) => t.name.replace(/[^a-zA-Z0-9_]/g, '_') === rawTool)
      || tools.find((t) => t.name === rawTool);
    // B24: reuse the run-start / recent tool list; refresh once when the tool is not in it.
    let match = findIn(await cachedToolList(cqrRoot, server, client));
    if (!match) match = findIn(await cachedToolList(cqrRoot, server, client, { refresh: true }));
    if (!match) {
      return { output: JSON.stringify({ ok: false, error: `tool not on server ${serverId}: ${rawTool}` }) };
    }
    const result = await client.callTool(
      { name: match.name, arguments: args },
      undefined,
      {
        timeout: opts?.timeoutMs ?? TOOL_LIMITS.userMcpToolTimeoutMs,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
    );
    return normalizeUserMcpResult(result);
  } catch (error: unknown) {
    return { output: JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }) };
  }
}

export function formatUserMcpServersJson(cqrRoot: string): string {
  const cfg = loadUserMcpConfig(cqrRoot);
  return JSON.stringify(
    {
      ok: true,
      path: 'data/config/user-mcp-servers.json',
      transport: 'streamable_http',
      servers: cfg.servers.map((server) => ({
        id: server.id,
        url: server.url,
        enabled: server.enabled !== false,
        authConfigured: Boolean(server.authToken),
        expose: server.expose ?? 'auto',
      })),
      note: 'Remote MCP only. MY Agent stores the MCP URL and MCP token; API credentials stay on the MCP/API server.',
    },
    null,
    2,
  );
}

/** Connect + listTools for one remote server (settings Test button). */
export async function probeUserMcpServer(
  cqrRoot: string,
  serverId: string,
): Promise<{
  ok: boolean;
  tool_count?: number;
  tools?: string[];
  /** Bytes the full tool list would add to every request. */
  catalog_bytes?: number;
  /** What a chat run does with this server under its current expose setting. */
  exposure?: 'eager' | 'lazy';
  error?: string;
}> {
  const id = normalizeId(String(serverId || ''));
  if (!id) return { ok: false, error: 'server id required' };
  const server = loadUserMcpConfig(cqrRoot).servers.find((item) => item.id === id);
  if (!server) return { ok: false, error: `server not found: ${id}` };
  try {
    const client = await connectUserMcpServer(cqrRoot, { ...server, enabled: true });
    const listed = await client.listTools();
    const catalogBytes = (listed.tools ?? []).reduce((n, t) => n + Buffer.byteLength(JSON.stringify({
      type: 'function',
      function: {
        name: toolName(server.id, t.name),
        description: formatUntrustedMcpDescription(server.id, t.description || t.name),
        parameters: t.inputSchema || { type: 'object', properties: {} },
      },
    }), 'utf8'), 0);
    return {
      ok: true,
      tool_count: listed.tools?.length ?? 0,
      tools: (listed.tools ?? []).map((tool) => tool.name).slice(0, 40),
      catalog_bytes: catalogBytes,
      exposure: shouldExposeEagerly(server.expose, catalogBytes) ? 'eager' : 'lazy',
    };
  } catch (error: unknown) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
