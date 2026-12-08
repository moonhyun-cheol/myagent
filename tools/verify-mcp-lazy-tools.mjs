#!/usr/bin/env node
// Token reduction (T-2..T-5): lazy user-MCP tools behave like the real tools.
//   - auto exposure by catalog size; per-server expose override (eager / lazy)
//   - mcp_find_tools / mcp_tool_schema results (compacted schema, no $schema/examples)
//   - mcp_call is unwrapped to the real mcp_{server}_{tool} before validation, approval,
//     audit and execution; built-in tools cannot be reached through it
//   - helpers need no network grant; stop returns immediately for the real MCP call
// Usage: node tools/verify-mcp-lazy-tools.mjs   (after core tsc)
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bigCatalog, smallCatalog, startFakeMcpServer } from './fixtures/fake-mcp-server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = (rel) => import(pathToFileURL(path.join(root, 'core', 'dist', rel)).href);
const registry = await dist('agent/agent-tool-registry.js');
const { executeAgentTool } = await dist('agent/agent-tool-execute.js');
const { applyToolSchemaCompat } = await dist('agent/tool-schema-compat.js');
const { needsHumanApproval } = await dist('agent/tool-approval.js');
const untrusted = await dist('agent/untrusted-content.js');
const audit = await dist('agent/web-action-audit.js');
const lazy = await dist('agent/mcp-lazy-catalog.js');
const userMcp = await dist('agent/user-mcp.js');

let passed = 0;
const ok = (label) => { passed += 1; console.log(`PASS ${label}`); };
const call = (name, args, id = `t_${name}`) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

let slowMs = 0;
const big = await startFakeMcpServer({
  tools: bigCatalog(12),
  onCall: async (name, args) => {
    if (slowMs) await new Promise((r) => setTimeout(r, slowMs));
    return { tool: name, args };
  },
});
const tiny = await startFakeMcpServer({ tools: smallCatalog() });
const cqrRoot = mkdtempSync(path.join(os.tmpdir(), 'mcp-lazy-'));
const writeConfig = (servers) => {
  mkdirSync(path.join(cqrRoot, 'data', 'config'), { recursive: true });
  writeFileSync(path.join(cqrRoot, 'data', 'config', 'user-mcp-servers.json'), JSON.stringify({ version: 3, servers }));
};
const names = async () => registry.getCodeAgentToolNamesFromTools(
  await registry.getCodeAgentToolsByPackAsync(cqrRoot, 'files+browser', {}),
);
const ctx = { cqrRoot };

try {
  // ---- exposure ----
  writeConfig([{ id: 'bigsrv', url: big.url }, { id: 'tiny', url: tiny.url }]);
  let list = await names();
  assert.ok(!list.some((n) => n.startsWith('mcp_bigsrv_')), 'auto: big server must be lazy');
  assert.ok(list.includes('mcp_tiny_echo'), 'auto: tiny server must be expanded');
  for (const h of ['mcp_find_tools', 'mcp_tool_schema', 'mcp_call']) assert.ok(list.includes(h), `helper ${h}`);
  ok('auto exposure: big lazy, tiny expanded, helpers listed');

  writeConfig([{ id: 'bigsrv', url: big.url, expose: 'eager' }, { id: 'tiny', url: tiny.url, expose: 'lazy' }]);
  list = await names();
  assert.ok(list.includes('mcp_bigsrv_op_00'), 'expose eager must expand the big server');
  assert.ok(!list.includes('mcp_tiny_echo'), 'expose lazy must hide the tiny server');
  assert.ok(list.includes('mcp_find_tools'), 'helpers present while any server is lazy');
  ok('per-server expose override (eager / lazy)');

  writeConfig([{ id: 'bigsrv', url: big.url, expose: 'eager' }, { id: 'tiny', url: tiny.url }]);
  list = await names();
  assert.ok(!list.includes('mcp_find_tools'), 'no helpers when no server is lazy');
  ok('helpers absent when every server is expanded');

  writeConfig([{ id: 'bigsrv', url: big.url }, { id: 'tiny', url: tiny.url }]);
  await names();

  // ---- settings round trip + test button ----
  userMcp.saveUserMcpConfig(cqrRoot, { version: 3, servers: [
    { id: 'bigsrv', url: big.url, expose: 'eager' }, { id: 'tiny', url: tiny.url, expose: 'bogus' },
  ] });
  const shown = JSON.parse(userMcp.formatUserMcpServersJson(cqrRoot)).servers;
  assert.deepEqual(shown.map((s) => s.expose), ['eager', 'auto'], 'expose saved; invalid value falls back to auto');
  const probeBig = await userMcp.probeUserMcpServer(cqrRoot, 'bigsrv');
  assert.equal(probeBig.exposure, 'eager');
  assert.ok(probeBig.catalog_bytes > lazy.MCP_EAGER_MAX_BYTES);
  writeConfig([{ id: 'bigsrv', url: big.url }, { id: 'tiny', url: tiny.url }]);
  assert.equal((await userMcp.probeUserMcpServer(cqrRoot, 'bigsrv')).exposure, 'lazy');
  assert.equal((await userMcp.probeUserMcpServer(cqrRoot, 'tiny')).exposure, 'eager');
  await names();
  ok('expose setting round trip; test button reports catalog size and exposure');

  // ---- find / schema ----
  const found = JSON.parse((await executeAgentTool(cqrRoot, call('mcp_find_tools', { query: 'op_03' }), {}, ctx)).output);
  assert.equal(found.ok, true);
  assert.equal(found.tools[0].tool, 'mcp_bigsrv_op_03');
  const page = JSON.parse((await executeAgentTool(cqrRoot, call('mcp_find_tools', { limit: 5 }), {}, ctx)).output);
  assert.equal(page.total, 12);
  assert.equal(page.returned, 5);
  assert.equal(page.next_offset, 5);
  ok('mcp_find_tools search + paging');

  const schema = JSON.parse((await executeAgentTool(cqrRoot, call('mcp_tool_schema', { tool: 'mcp_bigsrv_op_03' }), {}, ctx)).output);
  assert.equal(schema.ok, true);
  const text = JSON.stringify(schema.input_schema);
  assert.ok(!text.includes('"$schema"') && !text.includes('"examples"'), 'schema keeps $schema/examples');
  assert.ok(text.includes('#/$defs/'), 'repeated record subschema should be shared via $defs');
  assert.ok(schema.schema_bytes < schema.original_schema_bytes / 1.8, `schema ${schema.schema_bytes} vs ${schema.original_schema_bytes}`);
  assert.ok(schema.schema_bytes <= lazy.MCP_SCHEMA_RESULT_MAX_BYTES);
  assert.deepEqual(schema.input_schema.required, ['left', 'right']);
  const rawName = JSON.parse((await executeAgentTool(cqrRoot, call('mcp_tool_schema', { tool: 'op_04' }), {}, ctx)).output);
  assert.equal(rawName.tool, 'mcp_bigsrv_op_04', 'unique raw tool name resolves');
  const outline = lazy.compactJsonSchema(bigCatalog(1)[0].inputSchema, 2_000);
  assert.equal(outline.truncated, true);
  assert.ok(outline.bytes <= 2_000 && outline.schema.properties.left, 'outline keeps top-level fields');
  const field = JSON.parse((await executeAgentTool(cqrRoot, call('mcp_tool_schema', { tool: 'mcp_bigsrv_op_03', property: 'left' }), {}, ctx)).output);
  assert.equal(field.ok, true);
  assert.equal(field.property, 'left');
  assert.ok(field.input_schema.properties.field_0, 'property drill returns that field schema');
  const missingField = JSON.parse((await executeAgentTool(cqrRoot, call('mcp_tool_schema', { tool: 'mcp_bigsrv_op_03', property: 'left.nope' }), {}, ctx)).output);
  assert.equal(missingField.ok, false);
  ok('mcp_tool_schema compacts generically ($defs, no $schema/examples, outline fallback)');

  // ---- mcp_call unwrap (step-loop path) ----
  const args = { left: { field_0: null }, right: { field_0: null }, path: '/x' };
  const compat = applyToolSchemaCompat(call('mcp_call', { tool: 'mcp_bigsrv_op_05', arguments: args }, 'c1'), []);
  assert.equal(compat.toolCall.function.name, 'mcp_bigsrv_op_05');
  assert.equal(compat.toolCall.id, 'c1', 'call id must be kept for the tool result');
  assert.deepEqual(JSON.parse(compat.toolCall.function.arguments), args);
  assert.equal(compat.reroutedFrom, 'mcp_call');
  const bad = applyToolSchemaCompat(call('mcp_call', { tool: 'mcp_bigsrv_op_05', arguments: { path: '/x' } }), []);
  assert.equal(bad.validation.ok, false, 'real schema must validate the inner arguments');
  assert.deepEqual(bad.validation.missing, ['left', 'right']);
  const str = applyToolSchemaCompat(call('mcp_call', { tool: 'op_05', server: 'bigsrv', arguments: JSON.stringify(args) }), []);
  assert.equal(str.toolCall.function.name, 'mcp_bigsrv_op_05', 'server + raw name and JSON-string arguments');
  const builtin = applyToolSchemaCompat(call('mcp_call', { tool: 'read_file', arguments: { path: 'x' } }), []);
  assert.equal(builtin.toolCall.function.name, 'mcp_call', 'built-in tools must not be reachable via mcp_call');
  const loop = applyToolSchemaCompat(call('mcp_call', { tool: 'mcp_call', arguments: {} }), []);
  assert.equal(loop.toolCall.function.name, 'mcp_call', 'helpers must not be reachable via mcp_call');
  ok('mcp_call unwrap keeps call id, validates with the real schema, refuses built-ins');

  // ---- gates see the real tool ----
  const grantsEnv = { ...process.env, MY_AGENT_NETWORK_APPROVAL: '1' };
  const real = needsHumanApproval('mcp_bigsrv_op_05', args, grantsEnv, { workspaceRoot: cqrRoot, userMessage: 'x', approvedNetworkGrants: new Set() });
  assert.equal(real.needed, true, 'first call to an MCP server needs the network grant');
  for (const h of ['mcp_find_tools', 'mcp_tool_schema']) {
    const need = needsHumanApproval(h, {}, grantsEnv, { workspaceRoot: cqrRoot, userMessage: 'x', approvedNetworkGrants: new Set() });
    assert.equal(need.needed, false, `${h} must not ask for a network grant`);
    assert.equal(untrusted.mcpServerIdFromTool(h), null);
    assert.equal(untrusted.untrustedSourceForTool(h), 'mcp', `${h} output is still labelled MCP data`);
    assert.equal(audit.isAuditedWebTool(h), false);
  }
  assert.equal(untrusted.mcpServerIdFromTool('mcp_bigsrv_op_05'), 'bigsrv');
  assert.equal(audit.isAuditedWebTool('mcp_bigsrv_op_05'), true);
  ok('approval / untrusted label / audit use the real tool name; helpers are local');

  // ---- execution ----
  const before = big.calls.length;
  const direct = await executeAgentTool(cqrRoot, call('mcp_call', { tool: 'mcp_bigsrv_op_06', arguments: args }), {}, ctx);
  assert.equal(big.calls.length, before + 1, 'mcp_call must reach the server');
  assert.deepEqual(big.calls.at(-1), { name: 'op_06', args });
  assert.equal(JSON.parse(direct.output).tool, 'op_06');
  const unresolved = JSON.parse((await executeAgentTool(cqrRoot, call('mcp_call', { tool: 'nope' }), {}, ctx)).output);
  assert.equal(unresolved.ok, false);
  assert.match(unresolved.hint, /mcp_find_tools/);
  ok('executeAgentTool runs mcp_call as the real tool; unresolved names get a hint');

  slowMs = 5_000;
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const t0 = Date.now();
  const stopped = await executeAgentTool(cqrRoot, call('mcp_call', { tool: 'mcp_bigsrv_op_07', arguments: args }), {}, { ...ctx, signal: ac.signal });
  slowMs = 0;
  const parsed = JSON.parse(stopped.output);
  assert.equal(parsed.reason, 'chat_stopped');
  assert.equal(parsed.tool, 'mcp_bigsrv_op_07', 'stop result names the real tool');
  assert.ok(Date.now() - t0 < 1_500, `stop took ${Date.now() - t0}ms`);
  ok('stop returns immediately for the unwrapped MCP call');

  console.log(`OK ${passed} checks`);
} finally {
  await big.close();
  await tiny.close();
  rmSync(cqrRoot, { recursive: true, force: true });
}
process.exit(0);
