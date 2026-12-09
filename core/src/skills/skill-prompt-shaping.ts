/**
 * Skill prompt shaping (S-2 / S-3).
 *
 * Deterministic, author-driven only: nothing here judges which part of a skill matters.
 * - `inline`  — the original text, unchanged (tool-less chat paths).
 * - `pointer` — sections the author marked with `<!-- reference: 제목 -->` … `<!-- /reference -->`
 *   are replaced by a one-line pointer (file + line range), and a ZIP package lists its
 *   other files so the model can read them with read_file only when needed.
 * Both modes apply the same hard cap so an oversized skill can never grow the prompt unbounded.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { promptCutMarker, promptLimit, reportPromptCut } from '../agent/prompt-ledger.js';

/** Limit lives in the prompt fragment ledger (N6). */
export const SKILL_PROMPT_MAX_CHARS = promptLimit('skill_prompt');
/** Above this a skill is reported as large in the size scan (no runtime effect). */
export const SKILL_PROMPT_LARGE_CHARS = 40_000;
export const SKILL_PART_SEPARATOR = '\n\n---\n\n';
const PACKAGE_LIST_MAX = 40;
const PACKAGE_WALK_MAX = 500;
const PACKAGE_WALK_DEPTH = 6;

export type SkillReferenceMode = 'inline' | 'pointer';

export interface SkillPromptSource {
  /** Absolute prompt file path. */
  file: string;
  /** Set for ZIP package skills: the installed package folder. */
  packageDir?: string;
}

export interface SkillReferenceSection {
  file: string;
  title: string;
  chars: number;
  /** 1-based inclusive line range of the section body in `file`. */
  startLine: number;
  endLine: number;
}

export interface SkillPackageFile {
  path: string;
  bytes: number;
}

export interface ShapedSkillPrompt {
  text: string;
  /** Joined original text length (inline, before the cap). */
  rawChars: number;
  /** Length before the cap in the requested mode. */
  uncappedChars: number;
  truncatedChars: number;
  references: SkillReferenceSection[];
  unclosedReferences: number;
  packageFiles: SkillPackageFile[];
  packageFilesTotal: number;
  /** Files/folders the model may read to follow pointers (pointer mode only). */
  readRoots: string[];
  sources: string[];
  /** Joined inline text (before the cap) — scan input; not sent to the model. */
  inlineText: string;
}

const OPEN_RE = /^\s*<!--\s*reference(?:\s*:\s*(.*?))?\s*-->\s*$/i;
const CLOSE_RE = /^\s*<!--\s*\/\s*reference\s*-->\s*$/i;

function toForward(p: string): string {
  return p.split(path.sep).join('/');
}

function sectionTitle(explicit: string | undefined, body: string[], index: number): string {
  const fromMarker = explicit?.trim();
  const heading = body.find((line) => /^\s*#{1,6}\s+\S/.test(line))?.replace(/^\s*#{1,6}\s+/, '').trim();
  const title = (fromMarker || heading || `참고 ${index}`).replace(/[`\r\n]/g, ' ').trim();
  return title.length > 80 ? `${title.slice(0, 79)}…` : title;
}

/**
 * Replace author-marked reference sections with pointers. Unclosed markers leave the rest
 * of the file untouched (counted in `unclosed`). Nested opens are treated as body text.
 * A section no longer than its pointer line stays inline (replacing it would not save space).
 */
export function splitReferenceSections(
  raw: string,
  file: string,
): { text: string; sections: SkillReferenceSection[]; unclosed: number } {
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  const sections: SkillReferenceSection[] = [];
  let unclosed = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const open = lines[i].match(OPEN_RE);
    if (!open) {
      out.push(lines[i]);
      continue;
    }
    let close = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (CLOSE_RE.test(lines[j])) {
        close = j;
        break;
      }
    }
    if (close < 0) {
      unclosed += 1;
      out.push(...lines.slice(i));
      break;
    }
    const body = lines.slice(i + 1, close);
    const section: SkillReferenceSection = {
      file,
      title: sectionTitle(open[1], body, sections.length + 1),
      chars: body.join('\n').length,
      startLine: i + 2,
      endLine: Math.max(i + 2, close),
    };
    const pointer = `> 〔참고 구역 생략〕「${section.title}」 ${section.chars.toLocaleString('en-US')}자 — 필요할 때만 read_file로 읽으세요: path="${toForward(file)}" start_line=${section.startLine} end_line=${section.endLine}`;
    if (section.chars <= pointer.length) {
      out.push(...lines.slice(i, close + 1));
      i = close;
      continue;
    }
    sections.push(section);
    out.push(pointer);
    i = close;
  }
  return { text: out.join('\n'), sections, unclosed };
}

/** Other files of an installed ZIP package (SKILL.md excluded), sorted, bounded walk. */
export function listSkillPackageFiles(packageDir: string): { files: SkillPackageFile[]; total: number } {
  const files: SkillPackageFile[] = [];
  let total = 0;
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > PACKAGE_WALK_DEPTH || total >= PACKAGE_WALK_MAX) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (total >= PACKAGE_WALK_MAX) return;
      if (entry.name.startsWith('.')) continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs, relPath, depth + 1);
      } else if (entry.isFile()) {
        if (!rel && entry.name.toLowerCase() === 'skill.md') continue;
        total += 1;
        let bytes = 0;
        try {
          bytes = statSync(abs).size;
        } catch {
          /* keep 0 */
        }
        files.push({ path: relPath, bytes });
      }
    }
  };
  walk(packageDir, '', 0);
  return { files, total };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

export function formatSkillPackageFilesBlock(
  packageDir: string,
  files: SkillPackageFile[],
  total: number,
): string {
  if (!files.length) return '';
  const shown = files.slice(0, PACKAGE_LIST_MAX);
  const lines = [
    '## 이 스킬 패키지의 다른 파일',
    `스킬 폴더: \`${toForward(packageDir)}\``,
    'SKILL.md가 가리키거나 지금 작업에 꼭 필요한 파일만 read_file로 읽으세요. 목록만 보고 내용을 짐작하지 마세요.',
    ...shown.map((file) => `- ${file.path} · ${formatBytes(file.bytes)}`),
  ];
  if (total > shown.length) lines.push(`- … 외 ${total - shown.length}개 (list_directory로 확인)`);
  return lines.join('\n');
}

function readRaw(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function shapeSkillPrompt(
  sources: SkillPromptSource[],
  opts?: { references?: SkillReferenceMode; maxChars?: number },
): ShapedSkillPrompt | null {
  const mode = opts?.references ?? 'inline';
  const maxChars = opts?.maxChars ?? SKILL_PROMPT_MAX_CHARS;
  const inlineParts: string[] = [];
  const parts: string[] = [];
  const references: SkillReferenceSection[] = [];
  const readRoots = new Set<string>();
  const used: string[] = [];
  let unclosed = 0;
  let packageDir: string | undefined;
  for (const source of sources) {
    const raw = readRaw(source.file);
    if (raw === null) continue;
    const inline = raw.trim();
    if (!inline) continue;
    inlineParts.push(inline);
    used.push(source.file);
    if (source.packageDir) packageDir = source.packageDir;
    const split = splitReferenceSections(raw, source.file);
    unclosed += split.unclosed;
    references.push(...split.sections);
    if (mode === 'pointer') {
      // No replaced section → keep the exact original (same bytes as inline, same cache prefix).
      parts.push(split.sections.length ? split.text.trim() : inline);
      if (split.sections.length) readRoots.add(source.file);
    } else {
      parts.push(inline);
    }
  }
  if (!parts.length) return null;
  const inlineText = inlineParts.join(SKILL_PART_SEPARATOR);
  const body = parts.join(SKILL_PART_SEPARATOR);
  const pkg = packageDir ? listSkillPackageFiles(packageDir) : { files: [], total: 0 };
  const truncatedChars = Math.max(0, body.length - maxChars);
  // N6: a cut skill says so in the prompt instead of ending mid-sentence.
  let text = truncatedChars > 0 ? `${body.slice(0, maxChars)}\n${promptCutMarker(body.length, maxChars)}` : body;
  if (truncatedChars > 0) reportPromptCut('skill_prompt', { original: body.length, kept: maxChars, detail: used[0] ? path.basename(used[0]) : undefined });
  if (mode === 'pointer' && packageDir && pkg.files.length) {
    text = `${text}\n\n${formatSkillPackageFilesBlock(packageDir, pkg.files, pkg.total)}`;
    readRoots.add(packageDir);
  }
  return {
    text,
    rawChars: inlineText.length,
    uncappedChars: body.length,
    truncatedChars,
    references,
    unclosedReferences: unclosed,
    packageFiles: pkg.files,
    packageFilesTotal: pkg.total,
    readRoots: [...readRoots],
    sources: used,
    inlineText,
  };
}
