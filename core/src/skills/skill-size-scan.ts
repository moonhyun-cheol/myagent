/**
 * S-1 skill size scan: measure every installed skill once and re-measure only when its prompt
 * files change (path + mtime + size fingerprint). Report-only — it never edits or cuts a skill.
 * Surfaced in GET /admin/diagnostics (`skills_size`) and the ZIP install response.
 */
import { statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  SKILL_PROMPT_LARGE_CHARS,
  SKILL_PROMPT_MAX_CHARS,
  shapeSkillPrompt,
  type SkillPromptSource,
} from './skill-prompt-shaping.js';
import { listAllSkills, resolveSkillPromptSourcesByMode } from './skill-registry.js';

const REPEAT_MIN_CHARS = 200;
const REFERENCE_HINT = '참고 자료 부분을 `<!-- reference: 제목 -->` … `<!-- /reference -->`로 감싸 두면, 파일 도구가 있는 대화에서는 그 부분을 필요할 때만 읽게 됩니다.';

export interface SkillSizeEntry {
  id: string;
  mode: string;
  label: string;
  source: 'bundled' | 'user' | 'organization';
  files: string[];
  raw_chars: number;
  /** Chars sent in tool-less chat (original text, capped). */
  injected_chars_inline: number;
  /** Chars sent in agent runs with file tools (reference pointers + package list, capped). */
  injected_chars_pointer: number;
  truncated_chars_inline: number;
  truncated_chars_pointer: number;
  reference_sections: number;
  reference_chars: number;
  unclosed_references: number;
  package_files: number;
  repeated_paragraphs: number;
  repeated_chars: number;
  warnings: string[];
}

export interface SkillSizeReport {
  thresholds: { large_chars: number; max_chars: number };
  skills: SkillSizeEntry[];
  /** Skills whose prompt files were not found (e.g. organization module not installed). */
  missing: string[];
  warnings_total: number;
}

const cache = new Map<string, { fingerprint: string; entry: SkillSizeEntry }>();

function fingerprint(sources: SkillPromptSource[]): string {
  const parts = sources.map((source) => {
    const stamp = (p: string) => {
      try {
        const st = statSync(p);
        return `${p}:${st.mtimeMs}:${st.size}`;
      } catch {
        return `${p}:missing`;
      }
    };
    return source.packageDir ? `${stamp(source.file)}|${stamp(source.packageDir)}` : stamp(source.file);
  });
  return parts.join('\n');
}

/** Paragraphs (blank-line separated, ≥200 chars after whitespace collapse) seen more than once. */
export function countRepeatedParagraphs(text: string): { paragraphs: number; chars: number } {
  const counts = new Map<string, { n: number; len: number }>();
  for (const block of text.split(/\r?\n\s*\r?\n/)) {
    const norm = block.replace(/\s+/g, ' ').trim();
    if (norm.length < REPEAT_MIN_CHARS) continue;
    const key = createHash('sha1').update(norm).digest('hex');
    const row = counts.get(key) ?? { n: 0, len: norm.length };
    row.n += 1;
    counts.set(key, row);
  }
  let paragraphs = 0;
  let chars = 0;
  for (const row of counts.values()) {
    if (row.n < 2) continue;
    paragraphs += row.n - 1;
    chars += row.len * (row.n - 1);
  }
  return { paragraphs, chars };
}

const fmt = (n: number) => n.toLocaleString('en-US');

function measure(
  item: { id: string; mode: string; label: string; source: SkillSizeEntry['source'] },
  sources: SkillPromptSource[],
): SkillSizeEntry | null {
  const inline = shapeSkillPrompt(sources, { references: 'inline' });
  const pointer = shapeSkillPrompt(sources, { references: 'pointer' });
  if (!inline || !pointer) return null;
  const repeated = countRepeatedParagraphs(inline.inlineText);
  const referenceChars = pointer.references.reduce((sum, ref) => sum + ref.chars, 0);
  const warnings: string[] = [];
  if (inline.truncatedChars > 0) {
    warnings.push(
      `${fmt(SKILL_PROMPT_MAX_CHARS)}자 상한을 넘어 뒷부분 ${fmt(inline.truncatedChars)}자가 잘립니다.`
      + (pointer.truncatedChars === 0 && pointer.references.length
        ? ' (파일 도구가 있는 대화에서는 참고 구역을 빼서 잘리지 않습니다.)'
        : ''),
    );
  }
  if (inline.rawChars > SKILL_PROMPT_LARGE_CHARS) {
    warnings.push(`큰 스킬입니다(${fmt(inline.rawChars)}자). 이 스킬을 고를 때마다 이만큼 프롬프트에 들어갑니다.`);
  }
  if ((inline.truncatedChars > 0 || inline.rawChars > SKILL_PROMPT_LARGE_CHARS) && !pointer.references.length) {
    warnings.push(REFERENCE_HINT);
  }
  if (pointer.unclosedReferences > 0) {
    warnings.push(`닫히지 않은 참고 구역 표시가 ${pointer.unclosedReferences}개 있습니다. 그 뒤 내용은 모두 그대로 들어갑니다.`);
  }
  if (repeated.paragraphs > 0) {
    warnings.push(`같은 문단이 반복됩니다: ${repeated.paragraphs}개, 약 ${fmt(repeated.chars)}자.`);
  }
  return {
    id: item.id,
    mode: item.mode,
    label: item.label,
    source: item.source,
    files: inline.sources.map((file) => file.split('\\').join('/')),
    raw_chars: inline.rawChars,
    injected_chars_inline: inline.text.length,
    injected_chars_pointer: pointer.text.length,
    truncated_chars_inline: inline.truncatedChars,
    truncated_chars_pointer: pointer.truncatedChars,
    reference_sections: pointer.references.length,
    reference_chars: referenceChars,
    unclosed_references: pointer.unclosedReferences,
    package_files: pointer.packageFilesTotal,
    repeated_paragraphs: repeated.paragraphs,
    repeated_chars: repeated.chars,
    warnings,
  };
}

function scanItem(
  item: { id: string; mode: string; label: string; source: SkillSizeEntry['source'] },
  cqrRoot: string,
): SkillSizeEntry | null {
  const sources = resolveSkillPromptSourcesByMode(item.mode, cqrRoot);
  if (!sources?.length) return null;
  const key = `${cqrRoot}\n${item.mode}`;
  const fp = fingerprint(sources);
  const hit = cache.get(key);
  if (hit && hit.fingerprint === fp) return { ...hit.entry, label: item.label };
  const entry = measure(item, sources);
  if (entry) cache.set(key, { fingerprint: fp, entry });
  else cache.delete(key);
  return entry;
}

export function scanSkillPromptSizes(cqrRoot: string): SkillSizeReport {
  const skills: SkillSizeEntry[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const item of listAllSkills(cqrRoot)) {
    if (seen.has(item.mode)) continue;
    seen.add(item.mode);
    const entry = scanItem(item, cqrRoot);
    if (entry) skills.push(entry);
    else missing.push(item.id);
  }
  skills.sort((a, b) => b.raw_chars - a.raw_chars);
  return {
    thresholds: { large_chars: SKILL_PROMPT_LARGE_CHARS, max_chars: SKILL_PROMPT_MAX_CHARS },
    skills,
    missing,
    warnings_total: skills.reduce((sum, entry) => sum + entry.warnings.length, 0),
  };
}

/** One skill by chat mode (e.g. `user:<id>` right after a ZIP install). */
export function scanSkillPromptSize(mode: string, cqrRoot: string): SkillSizeEntry | null {
  const item = listAllSkills(cqrRoot).find((skill) => skill.mode === mode);
  return item ? scanItem(item, cqrRoot) : null;
}

/** Tests only. */
export function resetSkillSizeScanCache(): void {
  cache.clear();
}
