import type { AttachmentService } from './attachment-service.js';
import type { SessionMessage } from '../sessions/types.js';
import { extractDocxDocument } from './docx-extract.js';
import { describeOfficeStructure, extractOfficeImages, supportsOfficeStructure, type OfficeImage } from './office-structure.js';
import { extractPdfDocument, extractPdfTextLegacy } from './pdf-extract.js';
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

/** Largest MarkItDown page pulled for one attachment (sidecar pagination ceiling). */
const MARKITDOWN_ATTACHMENT_PAGE_CHARS = 80_000;

/**
 * One attachment's extraction before the shared character budget is applied.
 * `body` is everything we have (not yet truncated); `totalChars` is the true
 * document length when it is longer than `body` (MarkItDown page ceiling).
 */
type AttachmentEntry =
  | { kind: 'reference'; name: string; chunk: string }
  | { kind: 'note'; name: string; id: string; storedPath: string; note: string }
  | {
      kind: 'failed';
      name: string;
      id: string;
      storedPath: string;
      state: 'failed' | 'empty';
      reason: string;
      /** Structure memo that was still readable without the body converter (e.g. xlsx without MarkItDown). */
      notes?: string;
    }
  | {
      kind: 'text';
      name: string;
      id: string;
      storedPath: string;
      body: string;
      totalChars: number;
      /** Offsets line up with markitdown_convert pages (same converter output; docx/pdf use Core extractors there too). */
      markitdownOffsets: boolean;
      /** Plain-text original that read_file can page directly. */
      plainText: boolean;
      /** Always-shown structure memo (formulas, hidden sheets, headers…); not part of `body` offsets. */
      notes?: string;
    };

function sourceLines(id: string, storedPath: string): string[] {
  return [
    '[대화 첨부 원본 — 작업 폴더 밖의 전용 첨부 저장소]',
    `attachment_id: ${id}`,
    `stored_path: ${storedPath}`,
  ];
}

function renderAttachmentEntry(entry: AttachmentEntry, shown: number): string {
  if (entry.kind === 'reference') return entry.chunk;
  const head = [`### ${entry.name}`, ...sourceLines(entry.id, entry.storedPath)];
  if (entry.kind === 'note') return `${[...head, entry.note].join('\n')}\n`;
  if (entry.kind === 'failed') {
    const label = entry.state === 'empty' ? '읽기 상태: 글자 없음' : '읽기 상태: 본문 추출 실패';
    if (entry.notes) {
      return `${[
        ...head,
        `${label} — ${entry.reason}`,
        '본문은 확인되지 않았고 아래 구조 메모만 읽었습니다. 구조 메모에 있는 내용만 근거로 답하고, 본문이 필요한 부분은 확인하지 못했다고 밝히세요.',
        entry.notes,
      ].join('\n')}\n`;
    }
    return `${[
      ...head,
      `${label} — ${entry.reason}`,
      '이 파일의 내용은 확인되지 않았습니다. 내용을 추측해 답하지 말고, 확인하지 못했다고 밝히세요.',
    ].join('\n')}\n`;
  }
  const count = Math.max(0, Math.min(shown, entry.body.length));
  const complete = count >= entry.body.length && entry.body.length >= entry.totalChars;
  const status = complete
    ? [
        `읽기 상태: 전체 포함 (${entry.totalChars}자)`,
        '이 파일은 이미 업로드되어 아래 내용으로 읽혔습니다. 워크스페이스 검색 결과에 없다는 이유로 다시 요청하지 마세요.',
      ]
    : [
        count > 0
          ? `읽기 상태: 일부만 포함 — 앞 ${count}자 / 전체 ${entry.totalChars}자. 나머지 ${entry.totalChars - count}자는 이 메시지에 없습니다.`
          : `읽기 상태: 본문 미포함 — 첨부 본문 한도(전체 합산)를 다른 첨부가 사용해 이번에는 넣지 못했습니다. 전체 ${entry.totalChars}자.`,
        '전체를 읽었다고 판단하지 마세요. 빠진 부분이 답에 필요하면 원본을 이어 읽고, 읽지 못한 범위는 답변에 밝히세요.',
        entry.markitdownOffsets
          ? `이어 읽기: markitdown_convert에 위 stored_path와 start_char=${count}를 전달하세요.`
          : entry.plainText
            ? '이어 읽기: read_file에 위 stored_path 절대경로를 넣어 필요한 줄 범위를 읽으세요.'
            : '이어 읽기: markitdown_convert에 위 stored_path 절대경로를 넣어 다시 읽으세요(변환 방식이 달라 글자 위치는 다를 수 있음).',
      ];
  const notes = entry.notes ? [entry.notes, '[본문]'] : [];
  return `${[...head, ...status, ...notes, entry.body.slice(0, count)].join('\n')}\n`;
}

/**
 * Split `budget` across bodies so a long first file cannot starve later ones:
 * shorter bodies take what they need, the rest share the remainder evenly.
 */
function allocateBodyBudget(lengths: number[], budget: number): number[] {
  const out = lengths.map(() => 0);
  let remaining = Math.max(0, budget);
  const order = lengths.map((len, index) => ({ len, index })).sort((a, b) => a.len - b.len);
  for (let i = 0; i < order.length; i += 1) {
    const share = Math.floor(remaining / (order.length - i));
    const give = Math.min(order[i].len, share);
    out[order[i].index] = give;
    remaining -= give;
  }
  return out;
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
  opts?: {
    cqrRoot?: string;
    referenceOnlyIds?: string[];
    /** Attachments uploaded this turn; their embedded pictures go out as images (see `collectAttachmentImageDataUrls`). */
    visionIds?: string[];
  },
): Promise<string> {
  const referenceOnly = new Set(opts?.referenceOnlyIds ?? []);
  const docImages = opts?.visionIds?.length
    ? await planDocumentImages(opts.visionIds, attachments, sessionId)
    : new Map<string, OfficeImage[]>();
  const structureOpts = (id: string) => ({ attachedImages: docImages.get(id)?.length ?? 0 });
  const entries: AttachmentEntry[] = [];
  const seen = new Set<string>();

  for (const id of attachmentIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const rec = attachments.get(id, sessionId);
    if (!rec) continue;
    const name = rec.original_name;
    if (referenceOnly.has(id)) {
      entries.push({
        kind: 'reference',
        name,
        chunk: [
          `### ${name}`,
          '[이전 턴 문서 첨부 — 참조만, 본문 미포함]',
          `attachment_id: ${rec.id}`,
          `stored_path: ${rec.stored_path}`,
          '이번 요청에는 이미지/영상만 새로 첨부되어 이 문서 본문은 다시 넣지 않았습니다.',
          '이번 질문이 이 문서와 관련 있으면 markitdown_convert에 위 stored_path 절대경로를 넣어 다시 읽고, 관련 없으면 무시하세요.',
          '',
        ].join('\n'),
      });
      continue;
    }
    const bytes = attachments.readBytes(id, sessionId);
    const base = { name, id: rec.id, storedPath: rec.stored_path };
    if (!bytes) {
      entries.push({ kind: 'failed', ...base, state: 'failed', reason: '첨부 원본 파일을 저장소에서 읽지 못했습니다.' });
      continue;
    }

    const ext = name.split('.').pop()?.toLowerCase();
    const mime = rec.mime || mimeFromFilename(name);
    if (isMarkitdownAttachment(name)) {
      const result = runMarkitdownSidecar({
        filePath: rec.stored_path,
        cqrRoot: opts?.cqrRoot,
        maxChars: MARKITDOWN_ATTACHMENT_PAGE_CHARS,
      });
      const markdown = String(result.rawLog ?? '');
      if (result.ok && markdown.trim()) {
        const notes = (await describeOfficeStructure(bytes, name, structureOpts(id))) ?? undefined;
        entries.push({
          kind: 'text',
          ...base,
          body: markdown,
          totalChars: Math.max(markdown.length, result.coverage?.total_chars ?? markdown.length),
          markitdownOffsets: true,
          plainText: false,
          notes,
        });
      } else {
        const notes = (await describeOfficeStructure(bytes, name, structureOpts(id))) ?? undefined;
        entries.push({
          kind: 'failed',
          ...base,
          state: 'failed',
          reason: `MarkItDown 변환 실패 (${result.error ?? 'UNKNOWN'}). ${result.summaryKo}`,
          notes,
        });
      }
    } else if (isTextLikeAttachment(name, mime)) {
      const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
      entries.push({ kind: 'text', ...base, body: text, totalChars: text.length, markitdownOffsets: false, plainText: true });
    } else if (ext === 'docx') {
      const doc = await extractDocxDocument(bytes);
      if (doc.ok) {
        const notes = (await describeOfficeStructure(bytes, name, structureOpts(id))) ?? undefined;
        entries.push({ kind: 'text', ...base, body: doc.text, totalChars: doc.text.length, markitdownOffsets: true, plainText: false, notes });
      } else {
        entries.push({ kind: 'failed', ...base, state: 'failed', reason: `Word 본문을 읽지 못했습니다 (${bytes.length} bytes).` });
      }
    } else if (ext === 'pdf') {
      const pdf = await extractPdfDocument(bytes);
      if (pdf.status === 'ok') {
        entries.push({ kind: 'text', ...base, body: pdf.text, totalChars: pdf.text.length, markitdownOffsets: true, plainText: false });
      } else {
        const pages = pdf.pages ? ` (전체 ${pdf.pages}쪽)` : '';
        entries.push({ kind: 'failed', ...base, state: pdf.status, reason: `${pdf.reason ?? 'PDF 텍스트 추출 실패'}${pages}` });
      }
    } else if (IMAGE_EXTENSIONS.has(ext ?? '') || mime.toLowerCase().startsWith('image/')) {
      entries.push({ kind: 'note', ...base, note: `[이미지 첨부: ${name} — 모델에 이미지로 전달됨]` });
    } else if (isVideoAttachment(name, mime)) {
      let note: string;
      if (bytes.length > MAX_VIDEO_BYTES) {
        note = `[영상 첨부: ${name} — 파일이 너무 큼 (${bytes.length} bytes, max ${MAX_VIDEO_BYTES}). 짧은 클립으로 다시 첨부하세요.]`;
      } else {
        const frames = extractVideoKeyframeDataUrls(rec.stored_path, {
          cqrRoot: opts?.cqrRoot,
          maxFrames: 4,
        });
        note = frames.ok
          ? `[영상 첨부: ${name} — 키프레임 ${frames.dataUrls.length}장 vision으로 전달됨${
              frames.durationSec != null ? ` · ~${Math.round(frames.durationSec)}s` : ''
            }. 장면·UI·카피를 프레임 근거로 답하세요.]`
          : `[영상 첨부: ${name} — 프레임 추출 실패 (${frames.note}). 첫 사용 시 tools/bootstrap-ffmpeg.ps1로 자동 설치를 시도합니다.]`;
      }
      entries.push({ kind: 'note', ...base, note });
    } else {
      entries.push({ kind: 'note', ...base, note: `[첨부: ${name}, ${mime}, ${rec.size_bytes} bytes — 본문 추출을 지원하지 않는 형식]` });
    }
  }

  return assembleAttachmentContext(entries, maxChars);
}

/**
 * Every attachment keeps its header and read status; only bodies are cut to fit
 * `maxChars` (one shared budget). When even headers do not fit, trailing
 * entries are listed by name so the model knows they exist and were not read.
 */
function assembleAttachmentContext(entries: AttachmentEntry[], maxChars: number): string {
  if (!entries.length) return '';
  const separator = '\n';
  const overviewFor = (count: number) =>
    `[첨부 ${count}개 — 본문은 전체 합산 ${maxChars}자 한도 안에서 나눠 담았습니다. 파일마다 '읽기 상태'를 확인하세요.]\n`;
  const omittedLine = (names: string[]) =>
    `[한도 초과로 이번 메시지에서 제외된 첨부 ${names.length}개: ${names.join(', ')} — 본문 미확인. 필요하면 해당 파일을 다시 첨부하거나 나눠서 요청하세요.]\n`;

  // Headers sized with the (longer) partial status so the final text never exceeds the budget.
  const headCost = (entry: AttachmentEntry) =>
    // +16: digit-width slack (shown/remaining counts are rendered after allocation).
    renderAttachmentEntry(entry, 0).length + separator.length + (entry.kind === 'text' ? 16 : 0);
  let kept = entries.slice();
  const omitted: string[] = [];
  const fixedCost = () => {
    // Always reserve the overview line; it is shown whenever anything is multi/partial.
    const overview = overviewFor(kept.length + omitted.length).length;
    const omit = omitted.length ? omittedLine(omitted).length : 0;
    return overview + omit + kept.reduce((sum, entry) => sum + headCost(entry), 0);
  };
  while (kept.length > 1 && fixedCost() > maxChars) {
    omitted.unshift(kept.pop()!.name);
  }

  const bodyBudget = Math.max(0, maxChars - fixedCost());
  const lengths = kept.map((entry) => (entry.kind === 'text' ? entry.body.length : 0));
  const shares = allocateBodyBudget(lengths, bodyBudget);
  const rendered = kept.map((entry, index) => renderAttachmentEntry(entry, shares[index]));
  const anyIncomplete =
    omitted.length > 0 ||
    kept.some((entry, index) =>
      entry.kind === 'failed' || (entry.kind === 'text' && shares[index] < entry.totalChars),
    );
  const header = kept.length + omitted.length > 1 || anyIncomplete ? overviewFor(kept.length + omitted.length) : '';
  const tail = omitted.length ? omittedLine(omitted) : '';
  return `${header}${rendered.join(separator)}${tail ? `${separator}${tail}` : ''}`;
}

const MAX_VISION_IMAGES = 6;
/** Match generated-image & attachment ceiling (25 MiB); callers shrink to 1568px JPEG before sending to chat LLMs. */
const MAX_VISION_BYTES = 25 * 1024 * 1024;
/** Pictures embedded in one Office file sent as images, and across all documents of one message (on top of direct images). */
export const OFFICE_IMAGES_PER_FILE = 4;
export const MAX_DOCUMENT_VISION_IMAGES = 6;

/**
 * Which embedded pictures of this turn's Office uploads go out as images, in upload
 * order. `buildAttachmentContext` (memo wording) and `collectAttachmentImageDataUrls`
 * (actual images) both use this plan, so the memo never claims a picture that was not sent.
 */
async function planDocumentImages(
  attachmentIds: string[],
  attachments: AttachmentService,
  sessionId: string,
): Promise<Map<string, OfficeImage[]>> {
  const plan = new Map<string, OfficeImage[]>();
  let left = MAX_DOCUMENT_VISION_IMAGES;
  for (const id of new Set(attachmentIds.map((v) => String(v || '').trim()).filter(Boolean))) {
    if (left <= 0) break;
    const rec = attachments.get(id, sessionId);
    if (!rec || !supportsOfficeStructure(rec.original_name)) continue;
    const bytes = attachments.readBytes(id, sessionId);
    if (!bytes) continue;
    const images = await extractOfficeImages(bytes, rec.original_name, Math.min(OFFICE_IMAGES_PER_FILE, left));
    if (!images.length) continue;
    plan.set(id, images);
    left -= images.length;
  }
  return plan;
}

/** Build data-URL list for multimodal chat (images + video keyframes, then pictures inside Office documents). */
export async function collectAttachmentImageDataUrls(
  attachmentIds: string[],
  attachments: AttachmentService,
  sessionId: string,
  opts?: { cqrRoot?: string },
): Promise<string[]> {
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
  for (const images of (await planDocumentImages(attachmentIds, attachments, sessionId)).values()) {
    for (const image of images) urls.push(`data:${image.mime};base64,${image.bytes.toString('base64')}`);
  }
  return urls;
}

/** @internal test helper */
export function extractPdfTextForTest(bytes: Buffer, max = 5000): string {
  return extractPdfTextLegacy(bytes, max);
}
