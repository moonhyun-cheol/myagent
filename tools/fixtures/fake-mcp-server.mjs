// Test-only Streamable HTTP MCP server (stateless). Serves a caller-supplied tool list and
// echoes tool calls, so catalog-size and lazy-tool tests run without a real REA server.
import http from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

/**
 * @param {{ tools: Array<{ name: string, description?: string, inputSchema: object }>,
 *           onCall?: (name: string, args: object) => unknown }} spec
 * @returns {Promise<{ url: string, calls: Array<{ name: string, args: object }>, listCount: () => number, close: () => Promise<void> }>}
 */
export async function startFakeMcpServer(spec) {
  const calls = [];
  let listed = 0;
  const handle = async (req, res, body) => {
    const server = new Server({ name: 'fake-mcp', version: '0.0.1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      listed += 1;
      return { tools: spec.tools };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const name = request.params.name;
      const args = request.params.arguments ?? {};
      calls.push({ name, args });
      const value = spec.onCall ? await spec.onCall(name, args) : { tool: name, args };
      return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };
  const httpServer = http.createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { body = undefined; }
      handle(req, res, body).catch((error) => {
        if (!res.headersSent) res.writeHead(500).end(String(error));
      });
    });
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    listCount: () => listed,
    close: () => new Promise((resolve) => {
      httpServer.closeAllConnections?.();
      httpServer.close(() => resolve());
    }),
  };
}

/** A REA-like record subschema: large, nested, repeated verbatim across many tools. */
export function bigRecordSchema() {
  const leaf = (d) => ({ type: 'string', minLength: 1, description: d });
  const props = {};
  for (let i = 0; i < 40; i++) {
    props[`field_${i}`] = {
      anyOf: [
        { type: 'object', additionalProperties: false, properties: { id: leaf(`Identifier ${i}.`), kind: { type: 'string', enum: ['a', 'b', 'c', 'd'] }, value: leaf(`Value ${i} used by this operation.`) }, required: ['id', 'kind'] },
        { type: 'null' },
      ],
    };
  }
  return { type: 'object', additionalProperties: false, properties: props, required: Object.keys(props).slice(0, 10) };
}

/**
 * Large fake catalog: `count` tools, each embedding the shared record twice plus
 * `$schema` and `examples` (the parts a generic compactor should shrink).
 */
export function bigCatalog(count = 40) {
  const record = bigRecordSchema();
  return Array.from({ length: count }, (_, i) => ({
    name: `op_${String(i).padStart(2, '0')}`,
    description: `Big operation ${i}: compares two records and reports differences.`,
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      additionalProperties: false,
      properties: {
        left: record,
        right: record,
        path: { type: 'string', minLength: 1, description: 'Local filesystem path used by this operation.' },
      },
      required: ['left', 'right'],
      examples: [{ path: '/tmp/example', left: {}, right: {} }],
    },
  }));
}

/** Small fake catalog (a typical tiny server: a few short tools). */
export function smallCatalog() {
  return [
    { name: 'ping', description: 'Ping the server.', inputSchema: { type: 'object', properties: {} } },
    { name: 'echo', description: 'Echo text.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    { name: 'add', description: 'Add two numbers.', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] } },
  ];
}
