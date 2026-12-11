/**
 * Follow-up requests in image generation mode.
 *
 * Image models only see the current request, so "배경만 파랗게" used to draw a new,
 * unrelated picture. When the turn has no image attachment and this conversation
 * already produced an image, the configured interpreter model (media-options.json
 * `interpreter.model`) decides whether the message edits that image or asks for a new
 * one. No keyword matching here: the model decides, and a failed decision falls back
 * to the previous behavior (new image) with a visible note.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { CloudChatService } from '../../providers/cloud-chat.js';
import type { SessionMessage } from '../../sessions/types.js';
import { loadMediaOptionsConfig } from '../../media/media-options.js';
import { safeSessionSegment } from '../../media/generated-media-persist.js';
import { MEDIA_MAX_BYTES } from '../../media/media-store.js';
import { fitReferenceImageBytes } from '../../agent/model-image-shrink.js';
import { readOrganizationModuleJson } from '../../skills/organization-module-root.js';

/** Wire ceiling per reference request in image_gen / video_gen. */
export const PREVIOUS_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
/** Disk scan ceiling (>= MEDIA_MAX_BYTES.image = 25 MiB so 4K PNG outputs are never skipped). */
export const PREVIOUS_IMAGE_DISK_MAX_BYTES = Math.max(MEDIA_MAX_BYTES.image, 50 * 1024 * 1024);
const FILE_RE = /^[A-Za-z0-9_-]{1,120}\.(png|jpe?g|webp|gif)$/i;
const MIME_BY_EXT: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

export interface PreviousGeneratedImage {
  url: string;
  absPath: string;
  mime: string;
  /** Prompt that produced it: stored `media_prompt`, else the user message before the reply. */
  prompt: string;
  messageIndex: number;
}

/** `/outputs/images/<this session segment>/<file>` → absolute file under imageOut, else null. */
export function resolveSessionImageFile(imageOut: string, sessionId: string, url: string): { absPath: string; mime: string; file: string } | null {
  const m = /^\/outputs\/images\/([^/]+)\/([^/?#]+)$/.exec(String(url ?? ''));
  if (!m) return null;
  const segment = safeSessionSegment(sessionId);
  // Legacy local-backend URLs used the raw id; both forms must name this session.
  if (m[1] !== segment && m[1] !== sessionId) return null;
  if (!FILE_RE.test(m[2])) return null;
  const absPath = path.join(imageOut, m[1], m[2]);
  const rel = path.relative(path.resolve(imageOut), path.resolve(absPath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const ext = m[2].split('.').pop()!.toLowerCase();
  return { absPath, mime: MIME_BY_EXT[ext] ?? 'image/png', file: m[2] };
}

function imageUrlsOf(message: SessionMessage): string[] {
  const fromMedia = (message.media ?? []).filter((x) => x?.kind === 'image' && x.url).map((x) => x.url);
  if (fromMedia.length) return fromMedia;
  return (message.image_urls ?? []).filter((u) => u.startsWith('/outputs/images/') && !/\.(mp4|webm)$/i.test(u));
}

/** Newest (or explicitly targeted) generated image of this conversation that still exists on disk. */
export function findPreviousGeneratedImage(
  messages: SessionMessage[] | undefined,
  imageOut: string,
  sessionId: string,
  targetUrl?: string,
): PreviousGeneratedImage | null {
  const list = Array.isArray(messages) ? messages : [];
  const wanted = targetUrl?.trim() || '';
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i];
    if (message?.role !== 'assistant') continue;
    const urls = imageUrlsOf(message);
    for (let j = urls.length - 1; j >= 0; j -= 1) {
      if (wanted && urls[j] !== wanted) continue;
      const file = resolveSessionImageFile(imageOut, sessionId, urls[j]);
      if (!file || !existsSync(file.absPath)) continue;
      try {
        const size = statSync(file.absPath).size;
        if (!size || size > PREVIOUS_IMAGE_DISK_MAX_BYTES) continue;
      } catch { continue; }
      let prompt = message.media_prompt?.trim() ?? '';
      if (!prompt) {
        for (let k = i - 1; k >= 0; k -= 1) {
          if (list[k]?.role === 'user') { prompt = String(list[k].content ?? '').trim(); break; }
        }
      }
      return { url: urls[j], absPath: file.absPath, mime: file.mime, prompt, messageIndex: i };
    }
  }
  return null;
}

const VIDEO_FILE_RE = /^[A-Za-z0-9_-]{1,120}\.(mp4|webm)$/i;

function isSessionVideoUrl(sessionId: string, url: string): boolean {
  const m = /^\/outputs\/videos\/([^/]+)\/([^/?#]+)$/.exec(String(url ?? ''));
  if (!m) return false;
  return (m[1] === safeSessionSegment(sessionId) || m[1] === sessionId) && VIDEO_FILE_RE.test(m[2]);
}

function promptBefore(list: SessionMessage[], index: number): string {
  const stored = list[index]?.media_prompt?.trim();
  if (stored) return stored;
  for (let k = index - 1; k >= 0; k -= 1) {
    if (list[k]?.role === 'user') return String(list[k].content ?? '').trim();
  }
  return '';
}

export type PreviousGeneratedMedia =
  | ({ kind: 'image' } & PreviousGeneratedImage)
  | { kind: 'video'; url: string; prompt: string; messageIndex: number };

/**
 * Newest generated result of this conversation in video mode: a video (only its prompt is
 * reusable — models cannot edit an existing clip here) or an image still on disk (usable as
 * the first frame). Whichever came last wins.
 */
export function findPreviousGeneratedMedia(
  messages: SessionMessage[] | undefined,
  imageOut: string,
  sessionId: string,
  targetUrl?: string,
): PreviousGeneratedMedia | null {
  const list = Array.isArray(messages) ? messages : [];
  const wanted = targetUrl?.trim() || '';
  if (wanted) {
    if (isSessionVideoUrl(sessionId, wanted)) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const message = list[i];
        if (message?.role !== 'assistant') continue;
        const videos = [
          ...(message.media ?? []).filter((x) => x?.kind === 'video' && x.url).map((x) => x.url),
          ...(message.image_urls ?? []).filter((u) => /\.(mp4|webm)$/i.test(u)),
        ];
        if (videos.includes(wanted)) {
          const prompt = promptBefore(list, i);
          if (prompt) return { kind: 'video', url: wanted, prompt, messageIndex: i };
        }
      }
      return null;
    }
    const image = findPreviousGeneratedImage(list, imageOut, sessionId, wanted);
    return image ? { kind: 'image', ...image } : null;
  }
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i];
    if (message?.role !== 'assistant') continue;
    const videos = [
      ...(message.media ?? []).filter((x) => x?.kind === 'video' && x.url).map((x) => x.url),
      ...(message.image_urls ?? []).filter((u) => /\.(mp4|webm)$/i.test(u)),
    ].filter((u) => isSessionVideoUrl(sessionId, u));
    if (videos.length) {
      const prompt = promptBefore(list, i);
      if (prompt) return { kind: 'video', url: videos[videos.length - 1], prompt, messageIndex: i };
      continue;
    }
    const image = findPreviousGeneratedImage(list.slice(0, i + 1), imageOut, sessionId);
    if (image && image.messageIndex === i) return { kind: 'image', ...image };
  }
  return null;
}

export function readImageDataUrl(absPath: string, mime: string): string | null {
  try {
    const bytes = readFileSync(absPath);
    if (!bytes.length || bytes.length > PREVIOUS_IMAGE_MAX_BYTES) return null;
    return `data:${mime};base64,${bytes.toString('base64')}`;
  } catch {
    return null;
  }
}

/**
 * Read a previous generated image for reference/first-frame submission.
 * Files <= 12 MiB stay untouched; 4K PNGs up to PREVIOUS_IMAGE_DISK_MAX_BYTES (e.g. 23.87 MiB)
 * are re-encoded at full 4K resolution to fit under the 20 MiB wire ceiling.
 */
export async function readReferenceImageDataUrl(
  absPath: string,
  mime: string,
  maxBytes: number = PREVIOUS_IMAGE_MAX_BYTES,
): Promise<string | null> {
  try {
    const stat = statSync(absPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > PREVIOUS_IMAGE_DISK_MAX_BYTES) return null;
    const bytes = readFileSync(absPath);
    return await fitReferenceImageBytes(bytes, mime, maxBytes);
  } catch {
    return null;
  }
}

export interface FollowUpDecision {
  edit: boolean;
  /** Complete prompt for the image model (edit instruction, or the user's message unchanged). */
  prompt: string;
}

export function followUpSystemPrompt(kind: 'image' | 'video' = 'image'): string {
  return [
    `You read a follow-up message in a ${kind} generation chat.`,
    'PREVIOUS_PROMPT produced the most recent image of this conversation. NEW_MESSAGE is what the user sent now.',
    'Decide whether NEW_MESSAGE asks to change, continue, or build on that previous image (edit), or asks for a separate new picture that does not start from it (new).',
    '- edit: write "prompt" as one complete instruction for an image model that receives the previous image as its reference. State exactly what to change and that everything else stays the same. Keep the user\'s language and details; add nothing they did not ask for.',
    '- new: copy NEW_MESSAGE unchanged into "prompt".',
    'Reply with JSON only: {"mode": "edit" | "new", "prompt": "..."}',
  ].join('\n');
}

export function parseFollowUpReply(text: string, message: string): FollowUpDecision | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const doc = JSON.parse(text.slice(start, end + 1)) as { mode?: unknown; prompt?: unknown };
    if (doc.mode !== 'edit' && doc.mode !== 'new') return null;
    if (doc.mode === 'new') return { edit: false, prompt: message };
    const prompt = typeof doc.prompt === 'string' ? doc.prompt.trim().slice(0, 8_000) : '';
    return { edit: true, prompt: prompt || message };
  } catch {
    return null;
  }
}

/**
 * Video-mode follow-up. With `frame`, the previous image becomes the clip's first frame;
 * otherwise the video model never sees the previous result, so an edit must be a complete
 * standalone prompt (previous prompt + requested change).
 */
export function videoFollowUpSystemPrompt(previous: 'image' | 'video', frame: boolean): string {
  const editLine = frame
    ? '- edit: the video model receives the previous image as the FIRST FRAME of the new video. Write "prompt" as one complete video prompt that starts from that image and describes the motion or change the user asked for.'
    : '- edit: the video model does NOT see the previous result. Write "prompt" as one complete standalone video prompt: keep everything in PREVIOUS_PROMPT and apply exactly the change the user asked for.';
  return [
    'You read a follow-up message in a video generation chat.',
    `PREVIOUS_PROMPT produced the most recent ${previous} of this conversation. NEW_MESSAGE is what the user sent now.`,
    `Decide whether NEW_MESSAGE asks to change, continue, or build on that previous ${previous} (edit), or asks for a separate new video that does not start from it (new).`,
    `${editLine} Keep the user's language and details; add nothing they did not ask for.`,
    '- new: copy NEW_MESSAGE unchanged into "prompt".',
    'Reply with JSON only: {"mode": "edit" | "new", "prompt": "..."}',
  ].join('\n');
}

/** Optional media prompt guardrails declared in installed organization module.json (no hardcoded brand rules). */
export function readOrganizationMediaGuardrail(cqrRoot: string): string {
  const doc = readOrganizationModuleJson(cqrRoot);
  const raw = doc?.media_guardrails ?? doc?.prompt_guardrails;
  if (typeof raw === 'string') return raw.trim().slice(0, 2_000);
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
      .map((item) => item.trim())
      .join('\n')
      .slice(0, 2_000);
  }
  return '';
}

/** One small text-only interpreter call. Null when unavailable or unparsable. */
export async function decideImageFollowUp(opts: {
  cloudChat: CloudChatService;
  providerId: string;
  cqrRoot: string;
  previousPrompt: string;
  message: string;
  signal?: AbortSignal;
  /** Defaults to the image-mode instruction. */
  systemPrompt?: string;
}): Promise<FollowUpDecision | null> {
  const config = loadMediaOptionsConfig(opts.cqrRoot);
  if (!config.interpreter.model) return null;
  const guardrail = readOrganizationMediaGuardrail(opts.cqrRoot);
  const basePrompt = opts.systemPrompt ?? followUpSystemPrompt('image');
  const fullSystemPrompt = guardrail
    ? `${basePrompt}\n\nActive module guardrails (never violate when writing "prompt"):\n${guardrail}`
    : basePrompt;
  try {
    const out = await opts.cloudChat.complete(
      opts.providerId,
      JSON.stringify({ PREVIOUS_PROMPT: opts.previousPrompt.slice(0, 4_000), NEW_MESSAGE: opts.message.slice(0, 4_000) }),
      undefined,
      [],
      fullSystemPrompt,
      {
        modelId: config.interpreter.model,
        timeoutMs: config.interpreter.timeout_ms,
        reasoningEffort: null,
        signal: opts.signal,
        skipDefaultSystemInstruction: true,
      },
    );
    return parseFollowUpReply(out.content ?? '', opts.message);
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    return null;
  }
}

export const PREVIOUS_IMAGE_USED_LINE = '이전에 생성한 이미지를 참고로 넣어 수정했습니다.';
export const PREVIOUS_IMAGE_SELECTED_LINE = '선택한 이전 생성 이미지를 참고로 넣어 수정했습니다.';
export const VIDEO_FRAME_FROM_ATTACHMENT_LINE = '첨부한 이미지를 영상의 첫 장면으로 넣었습니다.';
export const VIDEO_FRAME_FROM_PREVIOUS_LINE = '이전에 생성한 이미지를 영상의 첫 장면으로 넣었습니다.';
export const VIDEO_PROMPT_CONTINUED_LINE = '이전 영상의 프롬프트에 바꿀 점을 더해 새로 만들었습니다. 이미 만든 영상 자체를 고친 것은 아닙니다.';
export const VIDEO_IMAGE_PROMPT_ONLY_LINE = '이 모델은 첫 장면 이미지를 받지 않아, 이전 이미지의 프롬프트에 이어서 새로 만들었습니다.';
export const VIDEO_FOLLOW_UP_UNDECIDED_LINE = '이전 결과를 이어서 고치는 요청인지 판단하지 못해 새로 만들었습니다.';
export const VIDEO_FRAME_UNSUPPORTED_MESSAGE = '이 동영상 모델은 첫 장면 이미지를 받지 않습니다. 첨부를 빼거나, 첫 장면 이미지를 받는 동영상 모델을 선택해 주세요.';
export const FOLLOW_UP_UNDECIDED_LINE = '이전 이미지를 고치는 요청인지 판단하지 못해 새로 그렸습니다. 고치려면 이미지 아래「추가 작업」을 누르고 다시 보내 주세요.';
export const IMAGE_FOLLOW_UP_CONFIRM_MESSAGE = [
  '**이전 이미지 수정 여부를 확인해 주세요**',
  '',
  '직전 생성 이미지를 이어서 고칠지 판단하지 못해 유료 생성을 멈췄습니다.',
  '기존 결과를 고치려면 이미지 아래 「이어서 수정」을 누르고, 새 그림을 그리려면 입력창에서 「새로 만들기」를 켠 뒤 다시 보내 주세요.',
].join('\n');
export const VIDEO_FOLLOW_UP_CONFIRM_MESSAGE = [
  '**이전 결과 이어 만들기 여부를 확인해 주세요**',
  '',
  '직전 생성 결과를 이어서 만들지 판단하지 못해 유료 동영상 생성을 멈췄습니다.',
  '기존 결과에 이어서 만들려면 결과 아래 「이어서 수정」을 누르고, 새 영상을 만들려면 입력창에서 「새로 만들기」를 켠 뒤 다시 보내 주세요.',
].join('\n');
