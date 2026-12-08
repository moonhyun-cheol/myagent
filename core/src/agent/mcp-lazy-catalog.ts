/**
 * Lazy user-MCP tool catalog (token reduction).
 *
 * A server whose tool definitions are small is expanded into every request as before.
 * A large one (auto: > MCP_EAGER_MAX_BYTES) is kept here instead; the model sees three
 * helper tools — mcp_find_tools / mcp_tool_schema / mcp_call — and `mcp_call` is unwrapped
 * to the real `mcp_{server}_{tool}` call before loop guard, validation, approval, stop,
 * audit and execution, so every gate still sees the real tool name.
 *
 * Generic by design: no server id, tool name or schema shape is special-cased.
 * No runtime imports (type-only) so any module can read it without import cycles.
 */
import type { AgentToolCall, AgentToolDefinition } from './agent-tool-types.js';

/** Auto mode expands a server only when its whole tool catalog fits in this many bytes. */
export const MCP_EAGER_MAX_BYTES = 20_000;
/** Upper bound for one `mcp_tool_schema` result (compacted input schema). */
export const MCP_SCHEMA_RESULT_MAX_BYTES = 24_000;
/** Shared subschemas at least this large and repeated are moved into `$defs`. */
const DEDUPE_MIN_BYTES = 400;

export const LAZY_MCP_FIND = 'mcp_find_tools';
export const LAZY_MCP_SCHEMA = 'mcp_tool_schema';
export const LAZY_MCP_CALL = 'mcp_call';
export const LAZY_MCP_HELPER_NAMES: ReadonlySet<string> = new Set([LAZY_MCP_FIND, LAZY_MCP_SCHEMA, LAZY_MCP_CALL]);

export type McpExposeMode = 'auto' | 'lazy' | 'eager';
export const MCP_EXPOSE_MODES: readonly McpExposeMode[] = ['auto', 'lazy', 'eager'];

export function isMcpExposeMode(value: unknown): value is McpExposeMode {
  return typeof value === 'string' && (MCP_EXPOSE_MODES as readonly string[]).includes(value);
}

export interface LazyMcpTool {
  /** Full agent tool name `mcp_{server}_{tool}`. */
  name: string;
  serverId: string;
  /** Tool name as the server reports it. */
  rawName: string;
  /** Server-authored description (untrusted text). */
  description: string;
  /** Original input schema (validation uses this, never the compacted copy). */
  parameters: Record<string, unknown>;
}

/** Same mapping as the eager catalog has always used. */
export function mcpToolFullName(serverId: string, rawName: string): string {
  const safe = rawName.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 48);
  return `mcp_${serverId}_${safe}`.slice(0, 64);
}

/** Whether a server's tools are expanded into every request. */
export function shouldExposeEagerly(mode: McpExposeMode | undefined, catalogBytes: number): boolean {
  if (mode === 'eager') return true;
  if (mode === 'lazy') return false;
  return catalogBytes <= MCP_EAGER_MAX_BYTES;
}

// cqrRoot → serverId → tools
const catalogs = new Map<string, Map<string, LazyMcpTool[]>>();

function rootKey(root: string): string {
  return root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function setLazyMcpServerTools(root: string, serverId: string, tools: LazyMcpTool[]): void {
  const key = rootKey(root);
  const servers = catalogs.get(key) ?? new Map<string, LazyMcpTool[]>();
  servers.set(serverId, tools);
  catalogs.set(key, servers);
}

export function clearLazyMcpServer(root: string, serverId: string): void {
  catalogs.get(rootKey(root))?.delete(serverId);
}

/** Keep only the listed servers (others were removed, disabled, eager or offline). */
export function retainLazyMcpServers(root: string, serverIds: Iterable<string>): void {
  const servers = catalogs.get(rootKey(root));
  if (!servers) return;
  const keep = new Set(serverIds);
  for (const id of [...servers.keys()]) if (!keep.has(id)) servers.delete(id);
}

export function lazyMcpServerSummary(root: string): Array<{ serverId: string; count: number }> {
  const servers = catalogs.get(rootKey(root));
  if (!servers) return [];
  return [...servers.entries()]
    .filter(([, tools]) => tools.length > 0)
    .map(([serverId, tools]) => ({ serverId, count: tools.length }))
    .sort((a, b) => (a.serverId < b.serverId ? -1 : a.serverId > b.serverId ? 1 : 0));
}

export function lazyMcpTools(root: string): LazyMcpTool[] {
  const servers = catalogs.get(rootKey(root));
  if (!servers) return [];
  return [...servers.values()].flat();
}

function allRootsTools(root?: string): LazyMcpTool[] {
  if (root) return lazyMcpTools(root);
  return [...catalogs.values()].flatMap((servers) => [...servers.values()].flat());
}

export function findLazyMcpTool(fullName: string, root?: string): LazyMcpTool | null {
  return allRootsTools(root).find((tool) => tool.name === fullName) ?? null;
}

/**
 * Resolve the `tool` (and optional `server`) a model passed to mcp_call / mcp_tool_schema
 * to a full `mcp_*` name. Only MCP names are returned — built-in tools cannot be reached
 * through mcp_call.
 */
export function resolveLazyMcpToolName(tool: unknown, server?: unknown, root?: string): string | null {
  const raw = typeof tool === 'string' ? tool.trim() : '';
  if (!raw || LAZY_MCP_HELPER_NAMES.has(raw)) return null;
  const pool = allRootsTools(root);
  if (raw.startsWith('mcp_')) {
    return pool.some((t) => t.name === raw) || /^mcp_.+_.+$/.test(raw) ? raw : null;
  }
  const serverId = typeof server === 'string' ? server.trim() : '';
  if (serverId) {
    const full = mcpToolFullName(serverId, raw);
    return pool.some((t) => t.name === full) ? full : null;
  }
  const matches = pool.filter((t) => t.rawName === raw || mcpToolFullName(t.serverId, raw) === t.name);
  return matches.length === 1 ? matches[0]!.name : null;
}

function parseArgs(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw || '{}') as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Inner arguments of an mcp_call: object, JSON-object string, or absent ({}). */
function innerArguments(value: unknown): Record<string, unknown> | null {
  if (value === undefined || value === null) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === 'string') return parseArgs(value);
  return null;
}

/**
 * `mcp_call {tool, arguments}` → the real `mcp_{server}_{tool}` call (same call id).
 * Returns the call unchanged when it is not an mcp_call or cannot be resolved; the
 * mcp_call executor then reports how to find the tool.
 */
export function unwrapLazyMcpCall(call: AgentToolCall, root?: string): AgentToolCall {
  if (call.function.name !== LAZY_MCP_CALL) return call;
  const args = parseArgs(call.function.arguments);
  if (!args) return call;
  const name = resolveLazyMcpToolName(args.tool, args.server, root);
  const inner = innerArguments(args.arguments);
  if (!name || !inner) return call;
  return { ...call, function: { ...call.function, name, arguments: JSON.stringify(inner) } };
}

// ---- generic schema compaction (for mcp_tool_schema results) ----

const DROP_KEYS = new Set(['$schema', 'examples']);

function stripKeys(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripKeys);
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (DROP_KEYS.has(key)) continue;
    out[key] = stripKeys(value);
  }
  return out;
}

function countSubschemas(node: unknown, counts: Map<string, number>, isRoot: boolean): void {
  if (Array.isArray(node)) {
    for (const item of node) countSubschemas(item, counts, false);
    return;
  }
  if (!node || typeof node !== 'object') return;
  if (!isRoot) {
    const text = JSON.stringify(node);
    if (text.length >= DEDUPE_MIN_BYTES) counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  for (const value of Object.values(node as Record<string, unknown>)) countSubschemas(value, counts, false);
}

/**
 * Remove `$schema`/`examples` and move repeated large subschemas into `$defs` (JSON Schema
 * `$ref`), then fall back to a top-level outline when the result still exceeds `maxBytes`.
 */
export function compactJsonSchema(
  schema: Record<string, unknown>,
  maxBytes = MCP_SCHEMA_RESULT_MAX_BYTES,
): { schema: Record<string, unknown>; bytes: number; original_bytes: number; truncated: boolean } {
  const originalBytes = Buffer.byteLength(JSON.stringify(schema ?? {}), 'utf8');
  const stripped = (stripKeys(schema ?? {}) ?? {}) as Record<string, unknown>;
  const counts = new Map<string, number>();
  countSubschemas(stripped, counts, true);
  const defNames = new Map<string, string>();
  const defs: Record<string, unknown> = {};
  const existingDefs = stripped.$defs && typeof stripped.$defs === 'object' ? stripped.$defs as Record<string, unknown> : {};
  let next = 0;
  const transform = (node: unknown, isDefRoot: boolean): unknown => {
    if (Array.isArray(node)) return node.map((item) => transform(item, false));
    if (!node || typeof node !== 'object') return node;
    if (!isDefRoot) {
      const text = JSON.stringify(node);
      if ((counts.get(text) ?? 0) >= 2) {
        let name = defNames.get(text);
        if (!name) {
          do { name = `shared_${next++}`; } while (name in existingDefs);
          defNames.set(text, name);
          defs[name] = transform(JSON.parse(text), true);
        }
        return { $ref: `#/$defs/${name}` };
      }
    }
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) out[key] = transform(value, false);
    return out;
  };
  const body = transform(stripped, true) as Record<string, unknown>;
  let compact: Record<string, unknown> = Object.keys(defs).length
    ? { ...body, $defs: { ...(body.$defs as Record<string, unknown> | undefined), ...defs } }
    : body;
  let bytes = Buffer.byteLength(JSON.stringify(compact), 'utf8');
  let truncated = false;
  if (bytes > maxBytes) {
    // Outline: top-level fields with type and a short description; nested shape omitted.
    const props = (stripped.properties && typeof stripped.properties === 'object' ? stripped.properties : {}) as Record<string, Record<string, unknown>>;
    const outline: Record<string, unknown> = {};
    for (const [key, prop] of Object.entries(props)) {
      const description = typeof prop?.description === 'string' ? prop.description.slice(0, 160) : undefined;
      const type = prop?.type ?? (prop?.anyOf || prop?.oneOf ? 'union' : prop?.$ref ? 'ref' : undefined);
      outline[key] = { ...(type !== undefined ? { type } : {}), ...(description ? { description } : {}) };
    }
    compact = {
      type: stripped.type ?? 'object',
      properties: outline,
      ...(Array.isArray(stripped.required) ? { required: stripped.required } : {}),
      'x-outline-only': 'Nested shapes were omitted to keep this result small. Pass values the tool description asks for; the server validates the rest.',
    };
    bytes = Buffer.byteLength(JSON.stringify(compact), 'utf8');
    truncated = true;
  }
  return { schema: compact, bytes, original_bytes: originalBytes, truncated };
}

/** Helper tool definitions, present only while at least one server is lazy. */
export function lazyMcpHelperDefinitions(summary: Array<{ serverId: string; count: number }>): AgentToolDefinition[] {
  const servers = summary.map((s) => `${s.serverId} (${s.count} tools)`).join(', ');
  return [
    {
      type: 'function',
      function: {
        name: LAZY_MCP_FIND,
        description: `Search tools of user MCP servers whose tool list is not loaded into this request: ${servers}. `
          + 'Returns exact tool names and one-line descriptions. Next: mcp_tool_schema for the input shape, then mcp_call to run it. '
          + 'An empty query lists tools page by page.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Words to match in tool names/descriptions (all words must match). Empty lists all.' },
            server: { type: 'string', description: 'Optional server id to search only that server.' },
            offset: { type: 'number', description: 'Skip this many matches (default 0).' },
            limit: { type: 'number', description: 'Maximum matches (default 25, max 100).' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: LAZY_MCP_SCHEMA,
        description: 'Show the input schema of one tool found with mcp_find_tools (large repeated parts are shared via $defs).',
        parameters: {
          type: 'object',
          properties: {
            tool: { type: 'string', description: 'Exact tool name from mcp_find_tools, e.g. mcp_<server>_<tool>.' },
            property: { type: 'string', description: 'Optional dot path of one nested field (e.g. "before.inspection") when the whole schema is shown as an outline.' },
          },
          required: ['tool'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: LAZY_MCP_CALL,
        description: 'Run one tool found with mcp_find_tools. Approval, stop and audit apply to that tool exactly as if it were called directly.',
        parameters: {
          type: 'object',
          properties: {
            tool: { type: 'string', description: 'Exact tool name from mcp_find_tools.' },
            arguments: { type: 'object', description: 'Arguments object matching mcp_tool_schema.' },
          },
          required: ['tool'],
        },
      },
    },
  ];
}
