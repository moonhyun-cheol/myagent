import type { AttachmentService } from './attachment-service.js';
import type { SessionMessage } from '../sessions/types.js';
import { extractDocxText } from './docx-extract.js';
import { extractPdfText, extractPdfTextLegacy } from './pdf-extract.js';
import { mimeFromFilename } from './types.js';
import { runMarkitdownSidecar } from '../sidecars/markitdown-sidecar.js';
import {
  extractVideoKeyframeDataUrls,
  isVideoAttachment,
  MAX_VIDEO_BYTES,
} from './video-keyframes.js';

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'bmp', 'ico']);
const MARKITDOWN_ATTACHMENT_EXTENSIONS = new Set([
  'xlsx',
  'xls',
  'xlsm',
  'pptx',
  'msg',
  'eml',
  'epub',
]);

export function isMarkitdownAttachment(name: string): boolean {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  return MARKITDOWN_ATTACHMENT_EXTENSIONS.has(ext);
}

function isVisualAttachment(name: string, mime: string): boolean {
  const normalizedMime = mime.trim().toLowerCase();
  if (normalizedMime.startsWith('image/') || normalizedMime.startsWith('video/')) return true;
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  return IMAGE_EXTENSIONS.has(ext) || isVideoAttachment(name, mime);
}

/**
 * Keep the current upload authoritative. When a follow-up turn has no new
 * upload, restore the most recent user-provided document from durable session
 * history. Historical images/videos stay catalog-only to avoid silently
 * resending large vision payloads on every turn.
 *
 * Visual-only turns never hide documents: when the current upload is only
 * images/videos (needs `describe` to tell), the most recent earlier document
 * set is appended, and the backward scan skips history turns whose attachments
 * were all visual. The appended set only looks back
 * `VISUAL_TURN_DOC_LOOKBACK_USER_TURNS` user turns so a stale document from a
 * different topic does not resurface next to a new screenshot.
 */
export function resolveAttachmentContextIds(
  requestedIds: string[],
  messages: Array<Pick<SessionMessage, 'role' | 'attachments'>>,
  maxFiles = 6,
  describe?: (id: string) => { name: string; mime: string } | null | undefined,
): string[] {
  const cap = Math.max(1, maxFiles);
  const current = [...new Set(requestedIds.map((id) => String(id || '').trim()).filter(Boolean))];
  if (current.length) {
    const currentVisualOnly = Boolean(describe) && current.every((id) => {
      const meta = describe!(id);
      return Boolean(meta) && isVisualAttachment(meta!.name, meta!.mime);
    });
    if (!currentVisualOnly) return current.slice(0, cap);
    const docs = latestHistoryDocumentIds(messages, VISUAL_TURN_DOC_LOOKBACK_USER_TURNS)
      .filter((id) => !current.includes(id));
    return [...current, ...docs].slice(0, cap);
  }
  return latestHistoryDocumentIds(messages).slice(0, cap);
}

/** User turns (before the current one) searched for documents next to a visual-only upload. */
export const VISUAL_TURN_DOC_LOOKBACK_USER_TURNS = 3;

/**
 * Ids restored from history next to a current upload (not uploaded this turn).
 * Tool-capable runs pass these to `buildAttachmentContext` as reference-only so the
 * body is re-read on demand instead of being resent on every screenshot turn.
 * A follow-up without any upload keeps the legacy full-body restore (returns []).
 */
export function historyReferenceOnlyIds(requestedIds: string[], contextIds: string[]): string[] {
  const current = new Set(requestedIds.map((id) => String(id || '').trim()).filter(Boolean));
  if (!current.size) return [];
  return contextIds.filter((id) => !current.has(id));
}

function latestHistoryDocumentIds(
  messages: Array<Pick<SessionMessage, 'role' | 'attachments'>>,
  maxUserTurns = Number.POSITIVE_INFINITY,
): string[] {
  let userTurns = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== 'user') continue;
    userTurns += 1;
    if (userTurns > maxUserTurns) break;
    if (!message.attachments?.length) continue;
    const docs = [...new Set(message.attachments
      .filter((attachment) => !isVisualAttachment(attachment.name, attachment.mime))
      .map((attachment) => attachment.id.trim())
      .filter(Boolean))];
    if (docs.length) return docs;
  }
  return [];
}

function extractMarkitdownAttachment(
  storedPath: string,
  originalName: string,
  maxChars: number,
  cqrRoot?: string,
): string {
  const result = runMarkitdownSidecar({ filePath: storedPath, cqrRoot });
  const markdown = String(result.rawLog ?? '').trim();
  if (result.ok && markdown) return markdown.slice(0, Math.max(1, maxChars));
  return `[문서 첨부: ${originalName} — MarkItDown 변환 실패 (${result.error ?? 'UNKNOWN'}). ${result.summaryKo}]`;
}

function isTextLikeAttachment(name: string, mime: string): boolean {
  const lowerMime = mime.toLowerCase();
  if (lowerMime.startsWith('text/')) return true;
  if (lowerMime.startsWith('video/')) return false;
  if (
    lowerMime === 'application/json' ||
    lowerMime === 'application/jsonl' ||
    lowerMime === 'application/xml' ||
    lowerMime === 'application/javascript' ||
    lowerMime === 'application/sql' ||
    lowerMime === 'application/yaml' ||
    lowerMime === 'application/toml' ||
    lowerMime === 'application/x-sh' ||
    lowerMime === 'application/x-php'
  ) {
    return true;
  }

  const base = name.trim().toLowerCase();
  if (base === 'dockerfile' || base === 'makefile' || base === '.gitignore' || base === '.env') {
    return true;
  }

  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  if (!ext) return false;
  if (IMAGE_EXTENSIONS.has(ext)) return false;
  if (isVideoAttachment(name, mime)) return false;
  if (['pdf', 'docx', 'xlsx', 'zip', 'gz', 'wasm', 'exe', 'dll', 'bin', 'ocx', 'enc'].includes(ext)) {
    return false;
  }
  return true;
}

export async function buildAttachmentContext(
  attachmentIds: string[],
  attachments: AttachmentService,
  sessionId: string,
  maxChars = 12000,
  opts?: { cqrRoot?: string; referenceOnlyIds?: string[] },
): Promise<string> {
  const parts: string[] = [];
  let total = 0;
  const referenceOnly = new Set(opts?.referenceOnlyIds ?? []);

  for (const id of attachmentIds) {
    const rec = attachments.get(id, sessionId);
    if (!rec) continue;
    if (referenceOnly.has(id)) {
      const chunk = [
        `### ${rec.original_name}`,
        '[이전 턴 문서 첨부 — 참조만, 본문 미포함]',
        `attachment_id: ${rec.id}`,
        `stored_path: ${rec.stored_path}`,
        '이번 요청에는 이미지/영상만 새로 첨부되어 이 문서 본문은 다시 넣지 않았습니다.',
        '이번 질문이 이 문서와 관련 있으면 markitdown_convert에 위 stored_path 절대경로를 넣어 다시 읽고, 관련 없으면 무시하세요.',
        '',
      ].join('\n');
      if (total + chunk.length > maxChars) break;
      parts.push(chunk);
      total += chunk.length;
      continue;
    }
    const bytes = attachments.readBytes(id, sessionId);
    if (!bytes) continue;

    const ext = rec.original_name.split('.').pop()?.toLowerCase();
    const mime = rec.mime || mimeFromFilename(rec.original_name);
    let text = '';
    if (isMarkitdownAttachment(rec.original_name)) {
      text = extractMarkitdownAttachment(
        rec.stored_path,
        rec.original_name,
        maxChars - total,
        opts?.cqrRoot,
      );
    } else if (isTextLikeAttachment(rec.original_name, mime)) {
      text = bytes.toString('utf8');
    } else if (ext === 'docx') {
      text = await extractDocxText(bytes, maxChars - total);
    } else if (ext === 'pdf') {
      text = await extractPdfText(bytes, maxChars - total);
    } else if (IMAGE_EXTENSIONS.has(ext ?? '') || mime.toLowerCase().startsWith('image/')) {
      text = `[이미지 첨부: ${rec.original_name} — 모델에 이미지로 전달됨]`;
    } else if (isVideoAttachment(rec.original_name, mime)) {
      if (bytes.length > MAX_VIDEO_BYTES) {
        text = `[영상 첨부: ${rec.original_name} — 파일이 너무 큼 (${bytes.length} bytes, max ${MAX_VIDEO_BYTES}). 짧은 클립으로 다시 첨부하세요.]`;
      } else {
        const frames = extractVideoKeyframeDataUrls(rec.stored_path, {
          cqrRoot: opts?.cqrRoot,
          maxFrames: 4,
        });
        text = frames.ok
          ? `[영상 첨부: ${rec.original_name} — 키프레임 ${frames.dataUrls.length}장 vision으로 전달됨${
              frames.durationSec != null ? ` · ~${Math.round(frames.durationSec)}s` : ''
            }. 장면·UI·카피를 프레임 근거로 답하세요.]`
          : `[영상 첨부: ${rec.original_name} — 프레임 추출 실패 (${frames.note}). 첫 사용 시 tools/bootstrap-ffmpeg.ps1로 자동 설치를 시도합니다.]`;
      }
    } else {
      text = `[첨부: ${rec.original_name}, ${mime}, ${rec.size_bytes} bytes]`;
    }

    const sourceNote = [
      '[대화 첨부 원본 — 작업 폴더 밖의 전용 첨부 저장소]',
      `attachment_id: ${rec.id}`,
      `stored_path: ${rec.stored_path}`,
      '이 파일은 이미 업로드되어 아래 내용으로 읽혔습니다. 워크스페이스 검색 결과에 없다는 이유로 다시 요청하지 마세요.',
      `원본 재변환이 필요하면 markitdown_convert에 위 stored_path 절대경로를 사용하세요.`,
    ].join('\n');
    const chunk = `### ${rec.original_name}\n${sourceNote}\n${text}\n`;
    if (total + chunk.length > maxChars) {
      parts.push(chunk.slice(0, maxChars - total));
      break;
    }
    parts.push(chunk);
    total += chunk.length;
  }

  return parts.join('\n');
}

const MAX_VISION_IMAGES = 6;
/** Match generated-image & attachment ceiling (25 MiB); callers shrink to 1568px JPEG before sending to chat LLMs. */
const MAX_VISION_BYTES = 25 * 1024 * 1024;

/** Build data-URL list for multimodal chat (images + video keyframes). */
export function collectAttachmentImageDataUrls(
  attachmentIds: string[],
  attachments: AttachmentService,
  sessionId: string,
  opts?: { cqrRoot?: string },
): string[] {
  const urls: string[] = [];
  for (const id of attachmentIds) {
    if (urls.length >= MAX_VISION_IMAGES) break;
    const rec = attachments.get(id, sessionId);
    if (!rec) continue;
    const mime = (rec.mime || mimeFromFilename(rec.original_name)).toLowerCase();
    const ext = rec.original_name.split('.').pop()?.toLowerCase() ?? '';

    if (isVideoAttachment(rec.original_name, mime)) {
      const bytes = attachments.readBytes(id, sessionId);
      if (!bytes || bytes.length > MAX_VIDEO_BYTES) continue;
      const remain = MAX_VISION_IMAGES - urls.length;
      const frames = extractVideoKeyframeDataUrls(rec.stored_path, {
        cqrRoot: opts?.cqrRoot,
        maxFrames: Math.min(4, remain),
      });
      for (const u of frames.dataUrls) {
        if (urls.length >= MAX_VISION_IMAGES) break;
        urls.push(u);
      }
      continue;
    }

    if (!mime.startsWith('image/') && !IMAGE_EXTENSIONS.has(ext)) continue;
    if (ext === 'svg') continue;
    const bytes = attachments.readBytes(id, sessionId);
    if (!bytes || bytes.length > MAX_VISION_BYTES) continue;
    const outMime = mime.startsWith('image/') ? mime.split(';')[0]!.trim() : mimeFromFilename(rec.original_name);
    urls.push(`data:${outMime};base64,${bytes.toString('base64')}`);
  }
  return urls;
}

/** @internal test helper */
export function extractPdfTextForTest(bytes: Buffer, max = 5000): string {
  return extractPdfTextLegacy(bytes, max);
}
