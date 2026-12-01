#!/usr/bin/env node
/**
 * User MCP tool-name routing: server ids and tool names may both contain `_`.
 * Regression: `mcp_rea_binary_session` must route to server `rea`, not `rea_binary`.
 */
import assert from 'node:assert/strict';
import { resolveUserMcpToolTarget } from '../core/dist/agent/user-mcp.js';
import {
  matchMcpServerId,
  mcpServerIdFromTool,
  networkApprovalNeed,
  rememberUserMcpServerIds,
} from '../core/dist/agent/untrusted-content.js';
import { isBodyToolSuccess } from '../core/dist/agent/agent-tool-result.js';

const rea = { id: 'rea', url: 'http://127.0.0.1:8765/mcp', enabled: true };
const reaX = { id: 'rea_x', url: 'http://127.0.0.1:8766/mcp', enabled: true };
const off = { id: 'off', url: 'http://127.0.0.1:1/mcp', enabled: false };

let t = resolveUserMcpToolTarget([rea], 'mcp_rea_binary_session');
assert.equal(t?.server.id, 'rea');
assert.equal(t?.rawTool, 'binary_session');

t = resolveUserMcpToolTarget([rea], 'mcp_rea_inspect_android_package');
assert.equal(t?.rawTool, 'inspect_android_package');

// Longest configured id wins when ids share a prefix.
t = resolveUserMcpToolTarget([rea, reaX], 'mcp_rea_x_open');
assert.equal(t?.server.id, 'rea_x');
assert.equal(t?.rawTool, 'open');
t = resolveUserMcpToolTarget([reaX, rea], 'mcp_rea_open');
assert.equal(t?.server.id, 'rea');

// Disabled servers, unknown servers, and empty tool parts do not resolve.
assert.equal(resolveUserMcpToolTarget([off], 'mcp_off_tool'), null);
assert.equal(resolveUserMcpToolTarget([rea], 'mcp_other_tool'), null);
assert.equal(resolveUserMcpToolTarget([rea], 'mcp_rea_'), null);

// Envelope label / network grant key use the same registered-id boundary.
assert.equal(matchMcpServerId('mcp_rea_binary_session', ['rea']), 'rea');
assert.equal(matchMcpServerId('mcp_rea_x_open', ['rea', 'rea_x']), 'rea_x');
rememberUserMcpServerIds(['rea']);
assert.equal(mcpServerIdFromTool('mcp_rea_binary_session'), 'rea');
assert.equal(mcpServerIdFromTool('read_file'), null);
// Unregistered names are still recognised as MCP (legacy split) so they stay gated.
assert.equal(mcpServerIdFromTool('mcp_other_tool'), 'other');
const need = networkApprovalNeed('mcp_rea_list_strings', {}, { grants: new Set(['mcp:rea']) }, {});
assert.equal(need, null, 'one mcp:rea grant covers every REA tool');

// A successful MCP report that mentions "not found" is not a failed call; isError is.
assert.equal(isBodyToolSuccess('mcp_rea_binary_session', '{"result":{"reason":"adb binary was not found"}}'), true);
assert.equal(isBodyToolSuccess('mcp_rea_binary_session', '{"ok":false,"error":"boom"}'), false);

console.log('verify-user-mcp-tool-name: ok');
