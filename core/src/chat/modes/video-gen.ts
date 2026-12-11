import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ProviderStore } from '../../providers/provider-store.js';
import type { SessionStore } from '../../sessions/session-store.js';
import type { ChatResponse, RouteDecision } from '../../router/types.js';
import type { ResolvedModelRoute } from '../../providers/types.js';
import { appendAssistantReply } from '../assistant-reply.js';
import { withFailureModelLine } from '../../agent/agent-failure-plane.js';
import { generateVideo, retrieveVideoJob, VideoJobError } from '../../video/video-generation.js';
import { declaredVideoContract, findVideoModel, hasOrganizationVideoAccess, openRouterVideoModels, type VideoModelDef } from '../../video/video-models.js';
import { openRouterMediaBase } from '../../models/openrouter-media-catalog.js';
import type { MediaRecord } from '../../media/media-store.js';
import type { VideoJobRecord } from '../../sessions/types.js';
import { createLlmUsageCollector, withLlmUsageContext } from '../../providers/llm-usage-log.js';
import type { CloudChatService } from '../../providers/cloud-chat.js';
import { describeProbe, probeMediaFile } from '../../media/media-probe.js';
import { mediaResultLines, prepareMediaRequest, type MediaTurnOptions } from './media-options-request.js';
import { loadMediaOptionsConfig, type MediaOptionsContract } from '../../media/media-options.js';
import type { AttachmentService } from '../../attachments/attachment-service.js';
import {
  decideImageFollowUp,
  findPreviousGeneratedMedia,
  PREVIOUS_IMAGE_MAX_BYTES,
  readReferenceImageDataUrl,
  VIDEO_FOLLOW_UP_CONFIRM_MESSAGE,
  VIDEO_FRAME_FROM_ATTACHMENT_LINE,
  VIDEO_FRAME_FROM_PREVIOUS_LINE,
  VIDEO_FRAME_UNSUPPORTED_MESSAGE,
  VIDEO_IMAGE_PROMPT_ONLY_LINE,
  VIDEO_PROMPT_CONTINUED_LINE,
  videoFollowUpSystemPrompt,
} from './image-edit-context.js';
import { fitReferenceImageBytes } from '../../agent/model-image-shrink.js';

type FrameImage = { url: string; frameType: 'first_frame' | 'last_frame' };

interface VideoFollowUp {
  prompt: string;
  frames: FrameImage[];
  notes: string[];
  confirmMessage?: string;
}

const FRAME_MIME_RE = /^image\/(png|jpe?g|webp)$/;

/** Image attachments of this turn, in order, as data URLs (PNG/JPEG/WebP, fitted within 20MB total). */
async function attachedFrameImages(attachments: AttachmentService | undefined, ids: string[] | undefined, sessionId: string): Promise<string[] | 'invalid'> {
  if (!attachments || !ids?.length) return [];
  const rawItems: Array<{ bytes: Buffer; mime: string }> = [];
  for (const id of new Set(ids)) {
    const mime = attachments.get(id, sessionId)?.mime?.toLowerCase().split(';')[0] ?? '';
    if (!mime.startsWith('image/')) continue;
    const bytes = attachments.readBytes(id, sessionId);
    if (!bytes?.length || !FRAME_MIME_RE.test(mime)) return 'invalid';
    rawItems.push({ bytes, mime });
  }
  if (!rawItems.length) return [];
  const perBudget = Math.floor(PREVIOUS_IMAGE_MAX_BYTES / rawItems.length);
  let total = 0;
  const out: string[] = [];
  for (const item of rawItems) {
    const fitted = await fitReferenceImageBytes(item.bytes, item.mime, perBudget);
    const fittedBytes = fitted ? Buffer.byteLength(fitted.split(',')[1] ?? '', 'base64') : 0;
    total += fittedBytes;
    if (!fitted || !fittedBytes || total > PREVIOUS_IMAGE_MAX_BYTES) return 'invalid';
    out.push(fitted);
  }
  return out;
}

/**
 * Video follow-ups (V-1/V-2). Attached images become the first (and, when supported, last)
 * frame. Without an attachment, the interpreter model decides whether the message builds on
 * the newest generated image (sent as the first frame when the model accepts one) or video
 * (its prompt is continued; the clip itself cannot be edited here).
 */
async function resolveVideoFollowUp(opts: {
  attached: string[];
  contract: MediaOptionsContract;
  sessionStore: SessionStore;
  cloudChat?: CloudChatService;
  providerId: string;
  cqrRoot: string;
  imageOut?: string;
  sessionId: string;
  message: string;
  followUpMode?: 'auto' | 'edit' | 'new';
  targetUrl?: string;
  signal?: AbortSignal;
}): Promise<VideoFollowUp> {
  const supported = new Set(opts.contract.frame_images ?? []);
  const plain: VideoFollowUp = { prompt: opts.message, frames: [], notes: [] };
  if (opts.attached.length) {
    const frames: FrameImage[] = [{ url: opts.attached[0], frameType: 'first_frame' }];
    if (opts.attached.length > 1 && supported.has('last_frame')) frames.push({ url: opts.attached[1], frameType: 'last_frame' });
    const notes = [VIDEO_FRAME_FROM_ATTACHMENT_LINE];
    if (frames.length > 1) notes.push('두 번째 첨부 이미지는 영상의 마지막 장면으로 넣었습니다.');
    else if (opts.attached.length > 1) notes.push('이 모델은 마지막 장면을 받지 않아 첫 번째 첨부 이미지만 썼습니다.');
    return { prompt: opts.message, frames, notes };
  }
  if (opts.followUpMode === 'new') return plain;
  if (!opts.imageOut) return plain;
  let messages: import('../../sessions/types.js').SessionMessage[] | undefined;
  try { messages = opts.sessionStore.load?.(opts.sessionId)?.messages; } catch { messages = undefined; }
  const previous = findPreviousGeneratedMedia(messages, opts.imageOut, opts.sessionId, opts.targetUrl);
  if (!previous) {
    if (opts.followUpMode === 'edit') {
      throw new Error('이어서 수정할 이전 생성 결과를 이 대화에서 찾지 못했습니다.');
    }
    return plain;
  }
  const frame = previous.kind === 'image' && supported.has('first_frame');
  if (opts.followUpMode === 'edit') {
    if (previous.kind === 'image' && frame) {
      const url = await readReferenceImageDataUrl(previous.absPath, previous.mime);
      if (!url) throw new Error('선택한 이전 이미지 파일을 읽지 못했습니다.');
      return { prompt: opts.message, frames: [{ url, frameType: 'first_frame' }], notes: [VIDEO_FRAME_FROM_PREVIOUS_LINE] };
    }
    // Stateless video continuation without a reference frame needs previous prompt + requested delta.
    let mergedPrompt = `${previous.prompt}\n\n변경 요청: ${opts.message}`;
    if (opts.cloudChat) {
      const decision = await decideImageFollowUp({
        cloudChat: opts.cloudChat, providerId: opts.providerId, cqrRoot: opts.cqrRoot,
        previousPrompt: previous.prompt, message: opts.message, signal: opts.signal,
        systemPrompt: [
          'Combine PREVIOUS_PROMPT and NEW_MESSAGE into one complete standalone video prompt.',
          'Keep every visual detail in PREVIOUS_PROMPT and apply the exact change requested in NEW_MESSAGE.',
          'Reply with JSON only: {"mode": "edit", "prompt": "..."}',
        ].join('\n'),
      });
      if (decision?.prompt) mergedPrompt = decision.prompt;
    }
    return {
      prompt: mergedPrompt,
      frames: [],
      notes: [previous.kind === 'video' ? VIDEO_PROMPT_CONTINUED_LINE : VIDEO_IMAGE_PROMPT_ONLY_LINE],
    };
  }
  if (!opts.cloudChat) return plain;
  const decision = await decideImageFollowUp({
    cloudChat: opts.cloudChat, providerId: opts.providerId, cqrRoot: opts.cqrRoot,
    previousPrompt: previous.prompt, message: opts.message, signal: opts.signal,
    systemPrompt: videoFollowUpSystemPrompt(previous.kind, frame),
  });
  if (!decision) return { ...plain, confirmMessage: VIDEO_FOLLOW_UP_CONFIRM_MESSAGE };
  if (!decision.edit) return plain;
  if (previous.kind === 'video') return { prompt: decision.prompt, frames: [], notes: [VIDEO_PROMPT_CONTINUED_LINE] };
  if (!frame) return { prompt: decision.prompt, frames: [], notes: [VIDEO_IMAGE_PROMPT_ONLY_LINE] };
  const url = await readReferenceImageDataUrl(previous.absPath, previous.mime);
  if (!url) return { ...plain, confirmMessage: VIDEO_FOLLOW_UP_CONFIRM_MESSAGE };
  return { prompt: decision.prompt, frames: [{ url, frameType: 'first_frame' }], notes: [VIDEO_FRAME_FROM_PREVIOUS_LINE] };
}

export const VIDEO_MODEL_ORG_REQUIRED_MESSAGE = [
  '**동영상 모델을 사용할 수 없습니다**',
  '',
  '동영상 생성 모델은 조직 모듈이 설치된 PC에서만 사용할 수 있습니다.',
  '다른 모델로 대신 답하지 않았습니다. 일반 모델을 선택해 다시 보내 주세요.',
].join('\n');

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'session';
}

export function videoUrlFor(sessionId: string, file: string): string {
  return `/outputs/videos/${safeSegment(sessionId)}/${file}`;
}

const RETRIEVABLE_NOTE =
  '공급자 쪽 작업은 계속 진행 중일 수 있고, 이미 비용이 청구됐을 수 있습니다. 다시 생성하지 말고 「결과 다시 받기」로 확인하세요.';

function capError(msg: string): string {
  return msg.replace(/Bearer\s+\S+/gi, 'Bearer ***').slice(0, 400);
}

/**
 * Provider-terminal job failure (failed/cancelled/expired): providers often omit the reason,
 * so tell the user what happened, whether a charge was recorded, and what to try next.
 */
/** Provider said only "failed" (no reason) — the case where a plain resubmission often succeeds. */
export function isReasonlessVideoFailure(rawError: string): boolean {
  const status = /^VIDEO_JOB_([A-Z]+)/.exec(rawError)?.[1];
  if (status !== 'FAILED') return false;
  const detail = rawError.replace(/^VIDEO_JOB_[A-Z]+\s*/, '').trim();
  return !detail || /^video generation failed\.?$/i.test(detail);
}

export interface VideoFailureContext {
  /** Automatic resubmissions already made for this turn. */
  autoRetries?: number;
  /** Other video models the user has in the picker (labels), excluding the failed one. */
  alternatives?: string[];
  /** Provider job id and its terminal response exactly as returned (URLs removed). */
  jobId?: string;
  providerResponse?: { httpStatus?: number; body: string };
}

/** What the provider actually returned, so codes/fields are visible as-is (none hidden). */
function providerResponseLines(ctx: VideoFailureContext): string[] {
  const lines: string[] = [];
  if (ctx.jobId) lines.push(`작업 ID: ${ctx.jobId}`);
  const resp = ctx.providerResponse;
  if (resp?.body) {
    let hasCode = false;
    try {
      const doc = JSON.parse(resp.body) as Record<string, unknown>;
      const err = doc.error;
      hasCode = 'code' in doc || 'error_code' in doc
        || (!!err && typeof err === 'object' && ('code' in err || 'type' in err));
    } catch { /* non-JSON body is shown as-is */ }
    const http = typeof resp.httpStatus === 'number' ? `HTTP ${resp.httpStatus}` : 'HTTP 상태 미상';
    lines.push(`공급자 응답 원문 (${http}): \`${capError(resp.body).replace(/`/g, "'")}\``);
    if (!hasCode) lines.push('(공급자 응답에 오류 코드 항목이 없습니다.)');
  }
  return lines;
}

export function videoTerminalFailureMessage(
  rawError: string,
  modelId: string,
  costUsd?: number,
  ctx: VideoFailureContext = {},
): string {
  const status = /^VIDEO_JOB_([A-Z]+)/.exec(rawError)?.[1] ?? 'FAILED';
  const what = status === 'EXPIRED'
    ? '공급자 쪽 작업이 만료되어 영상을 받지 못했습니다.'
    : status === 'CANCELLED' || status === 'CANCELED'
      ? '공급자 쪽에서 작업이 취소되었습니다.'
      : '공급자(모델 제공사)가 영상을 만들지 못했습니다.';
  const detail = rawError.replace(/^VIDEO_JOB_[A-Z]+\s*/, '').trim();
  const genericDetail = !detail || /^video generation failed\.?$/i.test(detail);
  const cost = typeof costUsd === 'number' && costUsd > 0
    ? `이 작업에 $${costUsd.toFixed(4)} 청구가 기록되었습니다.`
    : '이 작업에는 청구 기록이 없습니다. 정확한 청구 여부는 OpenRouter 사용 내역에서 확인하세요.';
  const retried = ctx.autoRetries && ctx.autoRetries > 0
    ? `- 같은 요청을 자동으로 ${ctx.autoRetries}회 다시 보냈지만 모두 실패했습니다.`
    : '- 일시 오류인 경우가 많습니다. 같은 요청을 다시 보내 보세요.';
  const alternatives = ctx.alternatives?.length
    ? `- 다른 동영상 모델로 이어가려면 입력창 모델 선택에서 ${ctx.alternatives.join(', ')} 중 하나로 바꿔 같은 내용을 다시 보내세요.`
    : '- 반복되면 프롬프트를 바꾸거나 해상도·길이를 낮추거나, 다른 동영상 모델을 선택하세요.';
  return [
    '**동영상 생성 실패**',
    '',
    `${what} ${genericDetail ? '공급자가 상세 사유를 알려주지 않았습니다.' : `공급자 사유: ${capError(detail)}`}`,
    '',
    `- ${cost}`,
    retried,
    ...(ctx.alternatives?.length ? ['- 반복되면 프롬프트를 바꾸거나 해상도·길이를 낮춰 보세요.'] : []),
    alternatives,
    '',
    ...providerResponseLines(ctx),
    withFailureModelLine(`오류 원문: ${capError(rawError)}`, modelId),
  ].join('\n');
}

function resolveVideoProvider(providerStore: ProviderStore, providerId: string): { baseUrl: string; apiKey: string } | null {
  const def = providerStore.getDefinition(providerId);
  const secret = providerStore.getSecret(providerId);
  const baseUrl = (secret?.base_url || def?.base_url || '').trim();
  if ((!def?.custom && !openRouterMediaBase(baseUrl)) || !secret?.api_key || !baseUrl) return null;
  return { baseUrl: openRouterMediaBase(baseUrl) ?? baseUrl, apiKey: secret.api_key };
}

function videoSummary(model: VideoModelDef, mb: string): string {
  // The reply already says 동영상; drop the picker's kind suffix from the label.
  return [model.label.replace(/\s*·\s*동영상\s*$/, ''), `${mb}MB`].join(' · ');
}

export async function handleVideoGenMode(opts: {
  providerStore: ProviderStore;
  sessionStore: SessionStore;
  cqrRoot: string;
  videoOut: string;
  sessionId: string;
  message: string;
  routing: RouteDecision;
  resolved: ResolvedModelRoute;
  model: VideoModelDef;
  signal?: AbortSignal;
  onStatus?: (text: string) => void;
  /** Fired when the stored reply carries a provider job (live UI shows 「결과 다시 받기」). */
  onVideoJob?: (job: VideoJobRecord) => void;
  /** Composer option panel values and the sentence-interpretation switch. */
  mediaOptions?: MediaTurnOptions;
  /** Only needed for the optional sentence interpreter. */
  cloudChat?: CloudChatService;
  /** User's saved picker selection; failure replies suggest the other video models in it. */
  pickerModelIds?: string[];
  /** This turn's attachments: images become frame anchors (V-2). */
  attachments?: AttachmentService;
  attachmentIds?: string[];
  /** data/outputs/images — previous generated images of this conversation (V-2). */
  imageOut?: string;
}): Promise<ChatResponse> {
  const { providerStore, sessionStore, cqrRoot, videoOut, sessionId, message, routing, resolved, model } = opts;
  // Billed cost shown under the video bubble (jobs report cost only, no tokens).
  const usageCollector = createLlmUsageCollector();
  // Prompt actually sent; stored with the video so a later follow-up keeps the full subject.
  let sentPrompt = message;
  const reply = (content: string, modelLabel: string, video?: MediaRecord, job?: VideoJobRecord): ChatResponse => {
    // Video jobs report no tokens; the only tokens collected here belong to the small
    // interpreter calls, so the bubble keeps the billed cost (which includes them) only.
    const cost = usageCollector.result()?.cost_usd;
    const usage = cost !== undefined ? { cost_usd: cost } : undefined;
    const stored = appendAssistantReply(sessionStore, sessionId, {
      ...(usage ? { usage } : {}),
      content,
      model: modelLabel,
      mode: routing.mode,
      // `image_urls` kept for older readers / carry; `media.kind` is authoritative.
      ...(video ? { image_urls: [video.url], media: [video], media_prompt: sentPrompt } : {}),
      ...(job ? { video_job: job } : {}),
    });
    if (job) opts.onVideoJob?.(job);
    return {
      role: 'assistant',
      content: stored,
      mode: routing.mode,
      routing,
      model: modelLabel,
      ...(video ? { images: [{ url: video.url }] } : {}),
      ...(usage ? { usage } : {}),
    };
  };

  // Server-side gate: picker hiding is not enough.
  if (!hasOrganizationVideoAccess(cqrRoot)) {
    return reply(VIDEO_MODEL_ORG_REQUIRED_MESSAGE, 'video/organization_required');
  }
  if (resolved.route.type !== 'provider') {
    return reply('**동영상 생성 실패**\n\n동영상 모델은 MY OpenRouter 연결로만 호출할 수 있습니다.', model.id);
  }
  const providerId = resolved.route.providerId;
  const conn = resolveVideoProvider(providerStore, providerId);
  if (!conn) {
    return reply(
      '**동영상 생성 실패**\n\nMY OpenRouter API 키가 설정되어 있지 않습니다. 모델 탭에서 연결을 확인하세요.',
      model.id,
    );
  }
  if (!message.trim()) {
    return reply('**동영상 생성 실패**\n\n만들 영상을 설명하는 프롬프트를 입력하세요.', model.id);
  }

  const segment = safeSegment(sessionId);
  let job: VideoJobRecord | undefined;
  let submittedAtMs = 0;
  let autoRetries = 0;
  const contract = model.contract ?? declaredVideoContract(cqrRoot, providerId, model);
  const retryPolicy = loadMediaOptionsConfig(cqrRoot).failure_retry.video;
  const attached = await attachedFrameImages(opts.attachments, opts.attachmentIds, sessionId);
  if (attached === 'invalid') {
    return reply('**동영상 생성 실패**\n\n첫 장면 이미지는 PNG·JPEG·WebP 형식으로 전체 20MB 이하만 보낼 수 있습니다.', model.id);
  }
  // Fail before the paid submit instead of silently dropping what the user attached.
  if (attached.length && !(contract.frame_images ?? []).includes('first_frame')) {
    return reply(`**동영상 생성 실패**\n\n${VIDEO_FRAME_UNSUPPORTED_MESSAGE}`, model.id);
  }
  let details: string[] = [];
  let haltedVideoConfirm: string | undefined;
  try {
    const out = await withLlmUsageContext({ cqrRoot, sessionId, providerId, purpose: 'video', collect: usageCollector.collect }, async () => {
      const followUp = await resolveVideoFollowUp({
        attached, contract, sessionStore, cloudChat: opts.cloudChat, providerId, cqrRoot,
        imageOut: opts.imageOut, sessionId, message,
        followUpMode: opts.mediaOptions?.followUpMode,
        targetUrl: opts.mediaOptions?.targetUrl,
        signal: opts.signal,
      });
      if (followUp.confirmMessage) {
        haltedVideoConfirm = followUp.confirmMessage;
        return null;
      }
      // Interpret once: a resubmission must send exactly the same prompt, options and frames.
      const prepared = await prepareMediaRequest({
        cqrRoot, contract, message: followUp.prompt, turn: opts.mediaOptions, cloudChat: opts.cloudChat, providerId, signal: opts.signal,
      });
      sentPrompt = prepared.prompt;
      for (;;) {
        const costBefore = usageCollector.result()?.cost_usd ?? 0;
        try {
          const result = await generateVideo({
            baseUrl: conn.baseUrl,
            apiKey: conn.apiKey,
            model,
            prompt: prepared.prompt,
            options: prepared.resolved.values,
            ...(followUp.frames.length ? { frameImages: followUp.frames } : {}),
            output: {
              dir: path.join(videoOut, segment),
              urlPrefix: `/outputs/videos/${segment}`,
              baseName: randomUUID(),
              cqrRoot,
            },
            signal: opts.signal,
            onStatus: opts.onStatus,
            onSubmitted: (jobId) => {
              const now = new Date().toISOString();
              submittedAtMs = Date.now();
              job = { job_id: jobId, provider_id: providerId, model_id: model.id, status: 'pending', submitted_at: now, updated_at: now };
              // Survives a stop before the reply is written (finalizeStoppedRun attaches it).
              sessionStore.notePendingVideoJob(sessionId, job);
            },
          });
          details = mediaResultLines({ cqrRoot, contract, prepared, media: [result.media], outDir: path.join(videoOut, segment), originalPrompt: message })
            .concat(followUp.notes.map((n) => `- ${n}`));
          if (autoRetries > 0) details.push(`- 공급자가 사유 없이 실패해 같은 요청을 자동으로 ${autoRetries}회 다시 보냈습니다.`);
          return result;
        } catch (err: unknown) {
          const text = err instanceof Error ? err.message : String(err);
          const charged = (usageCollector.result()?.cost_usd ?? 0) > costBefore;
          const fast = submittedAtMs > 0 && Date.now() - submittedAtMs <= retryPolicy.fast_fail_ms;
          // Only a reasonless, uncharged, quick provider rejection is resubmitted: anything
          // else (moderation reason, charge, long run, transport error) goes to the user.
          if (
            err instanceof VideoJobError && !err.retryable && job && autoRetries < retryPolicy.max_auto_retries
            && isReasonlessVideoFailure(text) && !charged && fast && !opts.signal?.aborted
          ) {
            autoRetries += 1;
            opts.onStatus?.(`공급자가 사유 없이 실패했습니다 · 같은 요청을 자동으로 다시 보냅니다 (${autoRetries}/${retryPolicy.max_auto_retries})`);
            job = undefined;
            submittedAtMs = 0;
            continue;
          }
          throw err;
        }
      }
    });
    if (haltedVideoConfirm || !out) {
      return reply(haltedVideoConfirm ?? VIDEO_FOLLOW_UP_CONFIRM_MESSAGE, model.id);
    }
    const mb = (out.bytes / (1024 * 1024)).toFixed(1);
    return reply(
      [`동영상을 생성했습니다. (${videoSummary(model, mb)})`, ...(details.length ? ['', ...details] : [])].join('\n'),
      model.id,
      out.media,
      job ? { ...job, status: 'completed', updated_at: new Date().toISOString() } : undefined,
    );
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg === 'VIDEO_ABORTED') throw e;
    if (e instanceof VideoJobError && job) {
      const record: VideoJobRecord = {
        ...job,
        status: e.retryable ? 'pending' : 'failed',
        updated_at: new Date().toISOString(),
        error: capError(msg),
      };
      if (!e.retryable) {
        const alternatives = alternativeVideoLabels(cqrRoot, model.id, opts.pickerModelIds);
        return reply(
          videoTerminalFailureMessage(msg, model.id, usageCollector.result()?.cost_usd, {
            autoRetries,
            alternatives,
            jobId: e.jobId,
            providerResponse: e.providerResponse,
          }),
          model.id,
          undefined,
          record,
        );
      }
      return reply(
        `**동영상 생성 실패**\n\n${withFailureModelLine(msg, model.id)}\n\n${RETRIEVABLE_NOTE}`,
        model.id,
        undefined,
        record,
      );
    }
    return reply(`**동영상 생성 실패**\n\n${withFailureModelLine(msg, model.id)}`, model.id);
  }
}

/** Up to three other video models from the user's saved picker selection (never the whole catalog). */
export function alternativeVideoLabels(cqrRoot: string, failedId: string, pickerModelIds?: string[]): string[] {
  if (!pickerModelIds?.length) return [];
  const picked = new Set(pickerModelIds);
  return openRouterVideoModels(cqrRoot)
    .filter((m) => m.id !== failedId && picked.has(m.id))
    .slice(0, 3)
    .map((m) => m.label.replace(/\s*·\s*동영상\s*$/, ''));
}

export type RetrieveVideoOutcome =
  | { ok: true; state: 'completed' | 'pending' | 'failed'; video_job: VideoJobRecord; media?: MediaRecord[]; content?: string }
  | { ok: false; error: string; status: number };

/**
 * 「결과 다시 받기」: one provider status check for the stored job; downloads and
 * attaches the video when finished. Never submits a new (paid) generation.
 */
export async function retrieveStoredVideoJob(opts: {
  providerStore: ProviderStore;
  sessionStore: SessionStore;
  cqrRoot: string;
  videoOut: string;
  sessionId: string;
  jobId: string;
}): Promise<RetrieveVideoOutcome> {
  const { jobId } = opts;
  const key = `${opts.sessionId}\u0000${jobId}`;
  // One retrieve per job at a time (double click must not download twice).
  if (retrievesInFlight.has(key)) return { ok: false, status: 409, error: 'VIDEO_RETRIEVE_IN_PROGRESS' };
  retrievesInFlight.add(key);
  try {
    return await retrieveStoredVideoJobOnce(opts);
  } finally {
    retrievesInFlight.delete(key);
  }
}

const retrievesInFlight = new Set<string>();

async function retrieveStoredVideoJobOnce(opts: {
  providerStore: ProviderStore;
  sessionStore: SessionStore;
  cqrRoot: string;
  videoOut: string;
  sessionId: string;
  jobId: string;
}): Promise<RetrieveVideoOutcome> {
  const { providerStore, sessionStore, cqrRoot, videoOut, sessionId, jobId } = opts;
  if (!hasOrganizationVideoAccess(cqrRoot)) return { ok: false, status: 403, error: 'VIDEO_ORGANIZATION_REQUIRED' };
  const rec = sessionStore.load(sessionId);
  if (!rec) return { ok: false, status: 404, error: 'SESSION_NOT_FOUND' };
  const msg = rec.messages.find((m) => m.role === 'assistant' && m.video_job?.job_id === jobId);
  const stored = msg?.video_job;
  if (!stored) return { ok: false, status: 404, error: 'VIDEO_JOB_NOT_FOUND' };
  if (stored.status === 'completed') return { ok: true, state: 'completed', video_job: stored };
  if (stored.status === 'failed') return { ok: true, state: 'failed', video_job: stored };
  const conn = resolveVideoProvider(providerStore, stored.provider_id);
  if (!conn) return { ok: false, status: 409, error: 'VIDEO_PROVIDER_UNAVAILABLE' };
  // An accepted job is retrievable even if its model is no longer listed.
  const model = (openRouterMediaBase(conn.baseUrl) ? openRouterVideoModels(opts.cqrRoot).find((m) => m.id === stored.model_id) : findVideoModel(stored.model_id))
    ?? { id: stored.model_id, label: stored.model_id };

  const segment = safeSegment(sessionId);
  const now = () => new Date().toISOString();
  const usageCollector = createLlmUsageCollector();
  try {
    const out = await withLlmUsageContext({ cqrRoot, sessionId, providerId: stored.provider_id, purpose: 'video', collect: usageCollector.collect }, () => retrieveVideoJob({
      baseUrl: conn.baseUrl,
      apiKey: conn.apiKey,
      jobId,
      modelId: stored.model_id,
      usageAlreadyRecorded: typeof msg?.usage?.cost_usd === 'number',
      output: { dir: path.join(videoOut, segment), urlPrefix: `/outputs/videos/${segment}`, baseName: randomUUID(), cqrRoot },
    }));
    if (out.state === 'pending') {
      const video_job: VideoJobRecord = { ...stored, updated_at: now(), error: `아직 생성 중 (${out.status})` };
      sessionStore.updateVideoJob(sessionId, jobId, { video_job });
      return { ok: true, state: 'pending', video_job };
    }
    const mb = (out.bytes / (1024 * 1024)).toFixed(1);
    const actual = describeProbe(probeMediaFile(path.join(videoOut, segment, path.basename(out.media.url)), 'video'));
    const content = `동영상 결과를 다시 받았습니다. (${videoSummary(model, mb)})${actual ? `\n\n- ${actual}` : ''}`;
    const video_job: VideoJobRecord = { ...stored, status: 'completed', updated_at: now() };
    delete video_job.error;
    // Cost arrives with the completed job; keep an earlier stored cost if this lookup carried none.
    const cost = usageCollector.result()?.cost_usd;
    const usage = cost !== undefined ? { ...(msg?.usage ?? {}), cost_usd: cost } : undefined;
    sessionStore.updateVideoJob(sessionId, jobId, { video_job, content, media: [out.media], ...(usage ? { usage } : {}) });
    return { ok: true, state: 'completed', video_job, media: [out.media], content };
  } catch (e: unknown) {
    const text = e instanceof Error ? e.message : String(e);
    const retryable = !(e instanceof VideoJobError) || e.retryable;
    const video_job: VideoJobRecord = { ...stored, status: retryable ? 'pending' : 'failed', updated_at: now(), error: capError(text) };
    const cost = usageCollector.result()?.cost_usd;
    const usage = cost !== undefined ? { ...(msg?.usage ?? {}), cost_usd: cost } : undefined;
    sessionStore.updateVideoJob(sessionId, jobId, { video_job, ...(usage ? { usage } : {}) });
    return { ok: true, state: video_job.status, video_job };
  }
}
