#!/usr/bin/env node
// Token reduction (T-1): size of what every agent request carries.
//   - tool catalog: built-in tools + user MCP tools (fake servers: one big REA-like, one tiny)
//   - system prompt: "Available tools" line, product memory block, whole system message
//   - skills: prompt size of each selectable skill (only the selected one is injected)
// Usage: node tools/verify-tool-catalog-size.mjs [--baseline] [--skills-root <cqrRoot>]
//   --baseline  only print the numbers (pre-change state); no assertions.
// Run after core tsc (reads core/dist).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bigCatalog, smallCatalog, startFakeMcpServer } from './fixtures/fake-mcp-server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baseline = process.argv.includes('--baseline');
if (!baseline) {
  const { getCodeAgentToolsForPack: packTools } = await import('../core/dist/agent/agent-tool-pack.js');
  for (const pack of ['web', 'browser', 'files+browser', 'read_only']) {
    const tools = packTools(pack, true, root);
    assert.deepEqual(packTools(pack, false, root), tools);
    for (const op of ['history','find','console_logs','wait','press_key','scroll','select','download','read_text']) {
      const tool = tools.find(t => t.function.name === `browser_${op}`)?.function;
      if (pack === 'read_only' && !tool) continue;
      const props = tool.parameters.properties;
      const acceptsRef = ['press_key','scroll','select','download','read_text'].includes(op);
      for (const key of ['snapshot_id','ref']) assert.equal(key in props, acceptsRef, `${pack}/${op}/${key}`);
      assert.ok(props.tab_id && props.target);
      assert.doesNotMatch(tool.description, /write_file|markitdown_convert|read_file/);
      if (op === 'wait') assert.ok(props.selector && props.url);
    }
  }
}
const skillsRootArg = process.argv.indexOf('--skills-root');
const tryRoot = path.join(root, '.tmp', 'worktrees', 'cqr-pa-try');
const skillsRoot = skillsRootArg > 0
  ? path.resolve(process.argv[skillsRootArg + 1])
  : existsSync(tryRoot) ? tryRoot : root;

const dist = (rel) => import(pathToFileURL(path.join(root, 'core', 'dist', rel)).href);
const registry = await dist('agent/agent-tool-registry.js');
const helpers = await dist('agent/agent-run-helpers.js');
const memory = await dist('agent/agent-product-memory.js');
const skillRegistry = await dist('skills/skill-registry.js');
const skillFlow = await dist('skills/chat-skill-flow.js');

const bytes = (v) => Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v), 'utf8');
const sum = (tools) => tools.reduce((n, t) => n + bytes(t), 0);
const report = (label, value) => console.log(`${label} ${JSON.stringify(value)}`);

const big = await startFakeMcpServer({ tools: bigCatalog(40) });
const tiny = await startFakeMcpServer({ tools: smallCatalog() });
const cqrRoot = mkdtempSync(path.join(os.tmpdir(), 'catalog-size-'));
try {
  mkdirSync(path.join(cqrRoot, 'data', 'config'), { recursive: true });
  writeFileSync(path.join(cqrRoot, 'data', 'config', 'user-mcp-servers.json'), JSON.stringify({
    version: 3,
    servers: [
      { id: 'bigsrv', url: big.url, enabled: true },
      { id: 'tiny', url: tiny.url, enabled: true },
    ],
  }));

  // ---- tool catalog sent with every request (files+browser = default folder chat) ----
  const builtinOnly = registry.getCodeAgentToolsByPack(cqrRoot, 'files+browser', {});
  const catalog = await registry.getCodeAgentToolsByPackAsync(cqrRoot, 'files+browser', {});
  const names = registry.getCodeAgentToolNamesFromTools(catalog);
  const builtinNames = new Set(builtinOnly.map((t) => t.function.name));
  const added = catalog.filter((t) => !builtinNames.has(t.function.name));
  const bigTools = added.filter((t) => t.function.name.startsWith('mcp_bigsrv_'));
  const tinyTools = added.filter((t) => t.function.name.startsWith('mcp_tiny_'));
  const otherMcp = added.filter((t) => !bigTools.includes(t) && !tinyTools.includes(t));
  const catalogReport = {
    builtin: { count: builtinOnly.length, bytes: sum(builtinOnly) },
    big_server: { count: bigTools.length, bytes: sum(bigTools), raw_bytes: bytes(bigCatalog(40)) },
    tiny_server: { count: tinyTools.length, bytes: sum(tinyTools) },
    mcp_helpers: { names: otherMcp.map((t) => t.function.name), bytes: sum(otherMcp) },
    total: { count: catalog.length, bytes: sum(catalog) },
  };
  report('catalog', catalogReport);

  // ---- system prompt parts that grow with tools / memory ----
  let toolsLine = '';
  const scoped = memory.resolveScopedProductMemory(skillsRoot, skillsRoot);
  let systemBytes = null;
  let systemError = null;
  try {
    const messages = helpers.buildAgentMessages({
      cqrRoot,
      workspaceRoot: cqrRoot,
      fileAccess: 'none',
      sessionId: 'catalog-size',
      userMessage: 'measure',
      history: [],
    }, {}, names, false, scoped.promptBlock, scoped.selfWorkspace);
    systemBytes = bytes(messages[0].content);
    toolsLine = messages[0].content.match(/^Available tools: .*$/m)?.[0] ?? '';
  } catch (error) {
    systemError = error instanceof Error ? error.message : String(error);
  }
  const promptReport = {
    available_tools_line: { names: toolsLine ? names.length : 0, bytes: bytes(toolsLine) },
    product_memory_block: { bytes: bytes(scoped.promptBlock), agents_md_chars: scoped.agentsMd.length, self: scoped.selfWorkspace },
    system_message: systemBytes === null ? { error: systemError } : { bytes: systemBytes },
  };
  report('prompt', promptReport);

  // ---- skills: only the selected skill's prompt is injected; record each one's size ----
  const skills = skillRegistry.listSelectableSkills(skillsRoot).map((s) => {
    let prompt = null;
    try { prompt = skillFlow.resolveSkillSystemPrompt(s.mode, skillsRoot, { workspaceRoot: skillsRoot }); } catch { prompt = null; }
    return { id: s.id, source: s.source, bytes: prompt ? bytes(prompt) : 0 };
  }).sort((a, b) => b.bytes - a.bytes);
  report('skills', {
    root: path.relative(root, skillsRoot) || '.',
    selectable: skills.length,
    max_bytes: skills[0]?.bytes ?? 0,
    total_if_all: skills.reduce((n, s) => n + s.bytes, 0),
    top: skills.slice(0, 8),
  });

  if (!baseline) {
    // After lazy MCP: a big server is not expanded, a tiny one is (auto by catalog size).
    assert.equal(bigTools.length, 0, 'big MCP server tools must not be expanded into every request');
    assert.equal(tinyTools.length, smallCatalog().length, 'tiny MCP server tools stay expanded');
    for (const helper of ['mcp_find_tools', 'mcp_tool_schema', 'mcp_call']) {
      assert.ok(names.includes(helper), `missing lazy helper ${helper}`);
    }
    const mcpBytes = sum(added);
    assert.ok(mcpBytes < 20_000, `MCP part of the catalog is ${mcpBytes} bytes`);
    assert.ok(!toolsLine.includes('mcp_bigsrv_'), 'Available tools line lists big-server tool names');
    console.log('PASS big MCP server is lazy, tiny server expanded, helpers present');
  }
} finally {
  await big.close();
  await tiny.close();
  rmSync(cqrRoot, { recursive: true, force: true });
}
process.exit(0);
