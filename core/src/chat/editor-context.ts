import type { EditorContext } from '../router/types.js';
import { promptCutMarker, promptLimit, reportPromptCut } from '../agent/prompt-ledger.js';

function clipSelection(selection: string): string {
  const limit = promptLimit('editor_selection');
  if (selection.length <= limit) return selection;
  reportPromptCut('editor_selection', { original: selection.length, kept: limit });
  return `${selection.slice(0, limit)}\n${promptCutMarker(selection.length, limit)}`;
}

function isSyntheticBuffer(p: string): boolean {
  return /^buffer\.(tsx|ts|jsx|js)$/i.test(p);
}

/** UI active file / selection / error / @ chips → 프롬프트 조각 */
export function buildEditorContextSnippet(editor?: EditorContext | null): string {
  if (!editor) return '';
  const path = editor.path?.trim() || '';
  const extraPaths = (Array.isArray(editor.paths) ? editor.paths : [])
    .map((p) => String(p || '').replace(/\\/g, '/').trim())
    .filter((p) => p && !isSyntheticBuffer(p));
  // Synthetic buffer name from UI — not a real workspace file; omit to avoid invented edit tasks.
  const primaryOk = path && !isSyntheticBuffer(path);
  const selection = editor.selection?.trim();
  if (!primaryOk && !extraPaths.length) {
    if (!selection) return '';
    const clipped = clipSelection(selection);
    return [
      '[에디터 참고 — 선택 사항]',
      '작업 폴더 파일 path 없이 선택 텍스트만 전달됨. 설명·질문에 답하고, 파일 수정을 발명하지 않는다.',
      `[선택 구간]:`,
      '```',
      clipped,
      '```',
    ].join('\n');
  }

  const lines = [
    '[에디터 참고 — 선택 사항]',
  ];
  if (primaryOk) {
    lines.push(`사용자가 에디터에서 열어 둔 파일: ${path}`);
  }
  if (extraPaths.length) {
    const all = [...new Set(extraPaths)];
    const pathLimit = promptLimit('editor_paths');
    const uniq = all.slice(0, pathLimit);
    lines.push(`@ 컨텍스트 경로 (${uniq.length}):`);
    for (const p of uniq) lines.push(`- ${p}`);
    if (all.length > pathLimit) {
      lines.push(`- … (한도 ${pathLimit}개를 넘어 ${all.length - pathLimit}개 생략)`);
      reportPromptCut('editor_paths', { original: all.length, kept: pathLimit });
    }
  }
  lines.push(
    '이 스니펫은 참고용이다. 사용자 메시지가 설명·보고·개요를 요청하면 파일 수정을 발명하지 말고 질문에 답한다.',
    '수정 요청이 명시된 경우에만 열어 둔/@ 파일을 편집 대상으로 삼는다.',
  );

  if (selection && (primaryOk || extraPaths.length)) {
    const clipped = clipSelection(selection);
    lines.push(`[선택/미리보기 영역]:`, '```', clipped, '```');
  }

  const err = editor.error_snippet?.trim();
  if (err) lines.push(`[발생한 에러/로그]: ${err}`);

  return lines.join('\n');
}
