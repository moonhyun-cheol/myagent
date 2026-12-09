/**
 * S-1~S-3: skill size scan, ZIP package file pointers, author-marked reference sections.
 * Runs against core/dist (build first: npx tsc -p tsconfig.json).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { UserSkillStore } from '../core/dist/skills/user-skill-store.js';
import {
  getShapedSkillPromptByMode,
  getSkillSystemPromptByMode,
  MAX_PROMPT_CHARS,
} from '../core/dist/skills/skill-registry.js';
import {
  splitReferenceSections,
  shapeSkillPrompt,
  SKILL_PROMPT_MAX_CHARS,
} from '../core/dist/skills/skill-prompt-shaping.js';
import {
  countRepeatedParagraphs,
  resetSkillSizeScanCache,
  scanSkillPromptSize,
  scanSkillPromptSizes,
} from '../core/dist/skills/skill-size-scan.js';
import {
  resolveSkillSystemPrompt,
  resolveSkillSystemPromptWithResources,
} from '../core/dist/skills/chat-skill-flow.js';
import { needsHumanApproval } from '../core/dist/agent/tool-approval.js';
import { readRouteSources } from './route-sources.mjs';

const projectRoot = path.resolve(import.meta.dirname, '..');
const src = (rel) => readFileSync(path.join(projectRoot, rel), 'utf8');
let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`  ok ${name}`);
};

function storedZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const content = Buffer.from(text, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, content);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt32LE(content.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += local.length + nameBytes.length + content.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

const root = mkdtempSync(path.join(tmpdir(), 'cqr-pa-skill-size-'));
const prevOrgRoot = process.env.MY_AGENT_ORGANIZATION_MODULE_ROOT;
const origWarn = console.warn;
const warnings = [];
console.warn = (...args) => warnings.push(args.join(' '));
try {
  const skillsDir = path.join(root, 'data', 'skills');
  mkdirSync(skillsDir, { recursive: true });
  const store = new UserSkillStore(skillsDir, root);

  const markedText = [
    '# 핵심 규칙',
    '항상 표로 답한다.',
    '',
    '<!-- reference: 색상 코드표 -->',
    '| 코드 | 이름 |',
    '| --- | --- |',
    ...Array.from({ length: 30 }, (_, i) => `| C${String(i).padStart(2, '0')} | Color number ${i} for the season |`),
    '<!-- /reference -->',
    '',
    '<!-- reference -->',
    '## 원단 사전',
    `나일론 · 폴리에스터 ${'원단 설명 '.repeat(60)}`,
    '<!-- /reference -->',
    '',
    '<!-- reference: 작음 -->',
    '짧은 메모',
    '<!-- /reference -->',
    '',
    '끝.',
  ].join('\n');

  check('S-3 split: titled + heading-titled sections, exact line ranges, tiny section inline', () => {
    const file = path.join(root, 'marked.md');
    writeFileSync(file, markedText);
    const out = splitReferenceSections(markedText, file);
    assert.equal(out.sections.length, 2, 'section shorter than its pointer stays inline');
    assert.equal(out.unclosed, 0);
    assert.equal(out.sections[0].title, '색상 코드표');
    assert.equal(out.sections[1].title, '원단 사전');
    const lines = markedText.split('\n');
    for (const section of out.sections) {
      const body = lines.slice(section.startLine - 1, section.endLine).join('\n');
      assert.equal(body.length, section.chars, 'line range covers exactly the section body');
      assert.doesNotMatch(body, /<!--/, 'range excludes markers');
    }
    assert.match(out.text, /〔참고 구역 생략〕「색상 코드표」/);
    assert.match(out.text, /start_line=5 end_line=36/);
    assert.doesNotMatch(out.text, /Color number 7 for/);
    assert.match(out.text, /짧은 메모/);
    assert.match(out.text, /항상 표로 답한다/);
    assert.match(out.text, /끝\./);
  });

  check('S-3 split: unclosed marker keeps the rest untouched', () => {
    const text = 'A\n<!-- reference: 열림 -->\nB\nC';
    const out = splitReferenceSections(text, 'x.md');
    assert.equal(out.unclosed, 1);
    assert.equal(out.sections.length, 0);
    assert.equal(out.text, text);
  });

  writeFileSync(path.join(skillsDir, 'marked.md'), `${markedText}\n`);
  const bigBody = Array.from({ length: 1300 }, (_, i) => `규칙 ${i}: ${'가'.repeat(95)}`).join('\n');
  writeFileSync(path.join(skillsDir, 'big.md'), `${bigBody}\n`);
  const repeatedPara = `반복 문단 ${'나'.repeat(240)}`;
  writeFileSync(path.join(skillsDir, 'repeat.md'), `${repeatedPara}\n\n중간\n\n${repeatedPara}\n`);
  const now = new Date().toISOString();
  writeFileSync(path.join(skillsDir, 'index.json'), `${JSON.stringify({
    version: 1,
    skills: ['marked', 'big', 'repeat'].map((id) => ({ id, label: id, install_kind: 'prompt', created_at: now, updated_at: now })),
  }, null, 2)}\n`);

  const zipPath = path.join(root, 'kit.zip');
  writeFileSync(zipPath, storedZip([
    ['kit/SKILL.md', '---\nname: kit\ndescription: Kit test.\n---\n\n# Kit\nRead references/schema.md when needed.\n'],
    ['kit/references/schema.md', '# Schema\n'],
    ['kit/scripts/run.py', 'print(1)\n'],
  ]));
  store.installPackage(zipPath);
  const packageDir = path.join(skillsDir, 'packages', 'kit');

  check('inline mode keeps the original text (tool-less chat unchanged)', () => {
    const inline = getSkillSystemPromptByMode('user:marked', root);
    assert.equal(inline, markedText.trim());
    assert.equal(resolveSkillSystemPrompt('user:marked', root), resolveSkillSystemPromptWithResources('user:marked', root)?.text);
    assert.deepEqual(resolveSkillSystemPromptWithResources('user:marked', root)?.readRoots, []);
    const pkgInline = getSkillSystemPromptByMode('user:kit', root) ?? '';
    assert.equal(pkgInline, store.readPrompt('kit'));
    assert.doesNotMatch(pkgInline, /이 스킬 패키지의 다른 파일/);
  });

  check('S-3 pointer mode: sections replaced, source file is a read root', () => {
    const shaped = getShapedSkillPromptByMode('user:marked', root, { references: 'pointer' });
    assert.ok(shaped);
    assert.equal(shaped.references.length, 2);
    assert.doesNotMatch(shaped.text, /Color number 7 for/);
    assert.match(shaped.text, /read_file로 읽으세요: path=".*\/data\/skills\/marked\.md" start_line=5 end_line=36/);
    assert.deepEqual(shaped.readRoots.map((p) => path.resolve(p)), [path.resolve(skillsDir, 'marked.md')]);
    assert.ok(shaped.text.length < shaped.rawChars);
  });

  check('S-2 pointer mode: package files listed, package folder is a read root', () => {
    const resolved = resolveSkillSystemPromptWithResources('user:kit', root, { references: 'pointer' });
    assert.ok(resolved);
    assert.match(resolved.text, /## 이 스킬 패키지의 다른 파일/);
    assert.match(resolved.text, /- references\/schema\.md · 9B/);
    assert.match(resolved.text, /- scripts\/run\.py · /);
    assert.doesNotMatch(resolved.text, /- SKILL\.md/);
    assert.deepEqual(resolved.readRoots.map((p) => path.resolve(p)), [path.resolve(packageDir)]);
  });

  check('pre-approved skill roots skip the external-read card only inside those roots', () => {
    const workspaceRoot = path.join(root, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    const grants = new Set([path.resolve(packageDir)]);
    const inside = needsHumanApproval('read_file', { path: path.join(packageDir, 'references', 'schema.md') }, {}, {
      workspaceRoot,
      approvedExternalReadRoots: grants,
    });
    assert.equal(inside.needed, false);
    const outside = needsHumanApproval('read_file', { path: path.join(skillsDir, 'big.md') }, {}, {
      workspaceRoot,
      approvedExternalReadRoots: grants,
    });
    assert.equal(outside.needed, true);
    assert.equal(outside.access, 'external_read');
    const write = needsHumanApproval('write_file', { path: path.join(packageDir, 'x.md'), content: 'x' }, {}, {
      workspaceRoot,
      approvedExternalReadRoots: grants,
    });
    assert.equal(write.needed, true, 'read grant never covers writes');
  });

  check('hard cap applies to every skill kind and warns once', () => {
    assert.equal(MAX_PROMPT_CHARS, SKILL_PROMPT_MAX_CHARS);
    const shaped = getShapedSkillPromptByMode('user:big', root);
    assert.ok(shaped);
    // N6: the cut text keeps the limit and ends with a cut note instead of stopping mid-text.
    assert.ok(shaped.text.startsWith(bigBody.slice(0, SKILL_PROMPT_MAX_CHARS)));
    assert.match(shaped.text.slice(SKILL_PROMPT_MAX_CHARS), /^\n… \(한도 [\d,]+자를 넘어 뒤 [\d,]+자 생략\)$/);
    assert.equal(shaped.truncatedChars, bigBody.length - SKILL_PROMPT_MAX_CHARS);
    getShapedSkillPromptByMode('user:big', root);
    assert.equal(warnings.filter((w) => w.includes('user:big')).length, 1);
  });

  check('S-1 scan: large/truncated warnings, references, repeats, package files', () => {
    resetSkillSizeScanCache();
    const report = scanSkillPromptSizes(root);
    const by = Object.fromEntries(report.skills.map((s) => [s.id, s]));
    assert.equal(report.thresholds.max_chars, SKILL_PROMPT_MAX_CHARS);
    assert.ok(by.big.truncated_chars_inline > 0);
    assert.ok(by.big.warnings.some((w) => w.includes('뒷부분') && w.includes('잘립니다')));
    assert.ok(by.big.warnings.some((w) => w.includes('<!-- reference')), 'suggests marking reference sections');
    assert.equal(by.marked.reference_sections, 2);
    assert.ok(by.marked.injected_chars_pointer < by.marked.injected_chars_inline);
    assert.equal(by.marked.warnings.length, 0);
    assert.equal(by.repeat.repeated_paragraphs, 1);
    assert.ok(by.repeat.warnings.some((w) => w.includes('반복')));
    assert.equal(by.kit.package_files, 2);
    assert.ok(by.kit.injected_chars_pointer > by.kit.injected_chars_inline);
    assert.equal(report.skills[0].id, 'big', 'sorted by size');
    assert.equal(report.warnings_total, report.skills.reduce((n, s) => n + s.warnings.length, 0));
    assert.deepEqual(countRepeatedParagraphs('짧음\n\n짧음'), { paragraphs: 0, chars: 0 });
  });

  check('S-1 scan cache: reused until the prompt file changes', () => {
    const first = scanSkillPromptSize('user:marked', root);
    const again = scanSkillPromptSize('user:marked', root);
    assert.deepEqual(again, first);
    const file = path.join(skillsDir, 'marked.md');
    writeFileSync(file, `${markedText}\n추가 줄\n`);
    const later = new Date(Date.now() + 5000);
    utimesSync(file, later, later);
    const changed = scanSkillPromptSize('user:marked', root);
    assert.ok(changed.raw_chars > first.raw_chars);
  });

  check('wiring: agent pointer mode + pre-approval, diagnostics + install report', () => {
    const agent = src('core/src/chat/modes/workspace-agent.ts');
    assert.match(agent, /references: fileAccess === 'none' \? 'inline' : 'pointer'/);
    assert.match(agent, /preapprovedReadRoots: skillPrompt\?\.readRoots/);
    const loop = src('core/src/agent/agent-run-loop.ts');
    assert.match(loop, /opts\.preapprovedReadRoots/);
    const orchestrator = src('core/src/chat/chat-orchestrator.ts');
    assert.doesNotMatch(orchestrator, /references: 'pointer'/, 'tool-less chat paths stay inline');
    const dispatch = readRouteSources(projectRoot);
    assert.match(dispatch, /skills_size: skillsSize/);
    assert.match(dispatch, /size_report: sizeReport/);
  });

  check('shapeSkillPrompt: missing files skipped, empty → null', () => {
    assert.equal(shapeSkillPrompt([{ file: path.join(root, 'nope.md') }]), null);
  });

  console.log(`verify-skill-size-scan: PASS (${passed} checks)`);
} finally {
  console.warn = origWarn;
  if (prevOrgRoot === undefined) delete process.env.MY_AGENT_ORGANIZATION_MODULE_ROOT;
  else process.env.MY_AGENT_ORGANIZATION_MODULE_ROOT = prevOrgRoot;
  rmSync(root, { recursive: true, force: true });
}
