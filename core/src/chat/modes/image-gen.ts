import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { AttachmentService } from '../../attachments/attachment-service.js';
import type { AutoImageBackend } from '../../image/image-backend.js';
import type { CloudChatService } from '../../providers/cloud-chat.js';
import type { ProviderStore } from '../../providers/provider-store.js';
import type { SessionStore } from '../../sessions/session-store.js';
import type { ChatResponse, RouteDecision } from '../../router/types.js';
import type { ResolvedModelRoute } from '../../providers/types.js';
import { ingestOwuiChatImages } from '../../image/owui-media.js';
import { generateOpenRouterImage } from '../../image/openrouter-image.js';
import { getOpenRouterMediaCatalog, openRouterMediaBase, openRouterMediaContract } from '../../models/openrouter-media-catalog.js';
import { mediaResultLines, prepareMediaRequest, type MediaTurnOptions } from './media-options-request.js';
import { persistGeneratedImages, safeSessionSegment } from '../../media/generated-media-persist.js';
import { assertWritablePath } from '../../security/path-guard.js';
import { appendAssistantReply } from '../assistant-reply.js';
import { withFailureModelLine } from '../../agent/agent-failure-plane.js';
import { createLlmUsageCollector, withLlmUsageContext } from '../../providers/llm-usage-log.js';
import {
  decideImageFollowUp,
  findPreviousGeneratedImage,
  IMAGE_FOLLOW_UP_CONFIRM_MESSAGE,
  PREVIOUS_IMAGE_MAX_BYTES,
  PREVIOUS_IMAGE_SELECTED_LINE,
  PREVIOUS_IMAGE_USED_LINE,
  readReferenceImageDataUrl,
} from './image-edit-context.js';
import { fitReferenceImageBytes } from '../../agent/model-image-shrink.js';

interface ImageFollowUp {
  /** Prompt to send (the edit instruction when the previous image is used). */
  prompt: string;
  /** Previous generated image as a data URL when the interpreter judged an edit. */
  reference?: string;
  notes: string[];
  /** Non-empty when ambiguity could not be resolved safely — stop before paid generation. */
  confirmMessage?: string;
}

/**
 * Without an attached image, a follow-up in a conversation that already produced an
 * image uses an explicit local-session pointer when provided (no classifier AI), or asks
 * the interpreter model (edit vs new). If undecided, halts before paid submission.
 */
async function resolveImageFollowUp(opts: {
  hasImageAttachment: boolean;
  canReference: boolean;
  sessionStore: SessionStore;
  cloudChat: CloudChatService;
  providerId: string;
  cqrRoot: string;
  imageOut: string;
  sessionId: string;
  message: string;
  followUpMode?: 'auto' | 'edit' | 'new';
  targetUrl?: string;
  signal?: AbortSignal;
}): Promise<ImageFollowUp> {
  const plain: ImageFollowUp = { prompt: opts.message, notes: [] };
  if (opts.hasImageAttachment || opts.followUpMode === 'new') return plain;
  if (!opts.canReference) {
    if (opts.followUpMode === 'edit') {
      throw new Error('이 이미지 모델은 이전 이미지를 참고로 받지 않습니다. 참고 이미지를 지원하는 모델을 선택해 주세요.');
    }
    return plain;
  }
  let messages: import('../../sessions/types.js').SessionMessage[] | undefined;
  try { messages = opts.sessionStore.load?.(opts.sessionId)?.messages; } catch { messages = undefined; }
  const previous = findPreviousGeneratedImage(messages, opts.imageOut, opts.sessionId, opts.targetUrl);
  if (!previous) {
    if (opts.followUpMode === 'edit') {
      throw new Error('이어서 수정할 이전 생성 이미지를 이 대화에서 찾지 못했습니다.');
    }
    return plain;
  }
  if (opts.followUpMode === 'edit') {
    const reference = await readReferenceImageDataUrl(previous.absPath, previous.mime);
    if (!reference) {
      throw new Error('선택한 이전 이미지 파일을 읽지 못했습니다. 파일을 다시 확인하거나 새로 생성해 주세요.');
    }
    return { prompt: opts.message, reference, notes: [PREVIOUS_IMAGE_SELECTED_LINE] };
  }
  const decision = await decideImageFollowUp({
    cloudChat: opts.cloudChat, providerId: opts.providerId, cqrRoot: opts.cqrRoot,
    previousPrompt: previous.prompt, message: opts.message, signal: opts.signal,
  });
  if (!decision) return { prompt: opts.message, notes: [], confirmMessage: IMAGE_FOLLOW_UP_CONFIRM_MESSAGE };
  if (!decision.edit) return plain;
  const reference = await readReferenceImageDataUrl(previous.absPath, previous.mime);
  if (!reference) return { prompt: opts.message, notes: [], confirmMessage: IMAGE_FOLLOW_UP_CONFIRM_MESSAGE };
  // Reference image already carries visual details; keep the user's exact request text intact.
  return { prompt: opts.message, reference, notes: [PREVIOUS_IMAGE_USED_LINE] };
}

function resolveInitImage(
  attachments: AttachmentService,
  attachmentIds: string[],
  sessionId: string,
): string | undefined {
  for (const id of attachmentIds) {
    const rec = attachments.get(id, sessionId);
    if (!rec) continue;
    if (rec.mime.toLowerCase().startsWith('image/')) return rec.stored_path;
  }
  return undefined;
}

/**
 * Chat-based image models (OWUI `gemini-*-image`) intermittently answer a terse prompt
 * with prose — asking which style the user wants instead of drawing. The draw directive
 * is sent on the single request: a second automatic (paid) request is not made without
 * the user's approval (docs/media-output-persistence-plan.md P1-5).
 */
const OWUI_IMAGE_DIRECTIVE =
  'Generate the image now. Output only the generated image, no questions and no style options.';

async function requestOwuiImage(opts: {
  cloudChat: CloudChatService;
  providerStore: ProviderStore;
  cqrRoot: string;
  imageOut: string;
  message: string;
  sessionId: string;
  resolved: ResolvedModelRoute & { route: { type: 'provider'; providerId: string; modelId?: string } };
  systemPrompt?: string;
  imageDataUrls?: string[];
  signal?: AbortSignal;
}): Promise<{ content: string; imageUrls: string[]; model: string; media: import('../../media/media-store.js').MediaRecord[] }> {
  const { cloudChat, providerStore, cqrRoot, imageOut, message, sessionId, resolved } = opts;
  // Usage log: counted as image generation, not chat.
  const out = await withLlmUsageContext(
    { cqrRoot, sessionId, providerId: resolved.route.providerId, purpose: 'image' },
    () => cloudChat.complete(
      resolved.route.providerId,
      message,
      undefined,
      [],
      opts.systemPrompt,
      {
        modelId: resolved.route.modelId,
        timeoutMs: 300_000,
        skipDefaultSystemInstruction: true,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.imageDataUrls?.length ? { imageDataUrls: opts.imageDataUrls } : {}),
      },
    ),
  );
  const finalized = await ingestOwuiChatImages({
    content: out.content,
    providerStore,
    providerId: resolved.route.providerId,
    sessionId,
    imageOutDir: imageOut,
    cqrRoot,
    maxImages: 1,
  });
  // OpenRouter/Responses return the picture as structured output (`generated_media`), not in
  // the text. Ignoring it billed the generation and reported "텍스트로 답했습니다".
  const persisted = finalized.imageUrls.length
    ? null
    : persistGeneratedImages(out.generated_media, {
      imageOutDir: imageOut,
      sessionId,
      cqrRoot,
      knownSha256: finalized.media.map((m) => m.sha256),
      maxImages: 1,
      model: out.model,
    });
  const media = [...finalized.media, ...(persisted?.media ?? [])];
  const imageUrls = persisted ? media.map((m) => m.url) : finalized.imageUrls;
  return { content: finalized.content, imageUrls, model: out.model, media };
}

async function generateImageViaOwui(opts: {
  cloudChat: CloudChatService;
  providerStore: ProviderStore;
  cqrRoot: string;
  imageOut: string;
  message: string;
  sessionId: string;
  resolved: ResolvedModelRoute;
  imageDataUrls?: string[];
  signal?: AbortSignal;
}): Promise<Awaited<ReturnType<typeof requestOwuiImage>>> {
  const { resolved } = opts;
  if (resolved.route.type !== 'provider') {
    throw new Error('OWUI_IMAGE_NO_PROVIDER');
  }
  const attemptOpts = { ...opts, resolved: resolved as Parameters<typeof requestOwuiImage>[0]['resolved'] };
  return requestOwuiImage({ ...attemptOpts, systemPrompt: OWUI_IMAGE_DIRECTIVE });
}

async function generateLocalImage(opts: {
  imageBackend: AutoImageBackend;
  cqrRoot: string;
  imageOut: string;
  prompt: string;
  sessionId: string;
  initImagePath?: string;
}) {
  const { imageBackend, cqrRoot, imageOut, prompt, sessionId, initImagePath } = opts;
  const id = randomUUID();
  const dir = path.join(imageOut, sessionId);
  mkdirSync(dir, { recursive: true });
  const outputPath = path.join(dir, `${id}.png`);
  assertWritablePath(outputPath, cqrRoot);
  const result = await imageBackend.generate(
    { prompt, sessionId, initImagePath, width: 512, height: 512 },
    outputPath,
  );
  result.url = `/outputs/images/${sessionId}/${id}.png`;
  return result;
}

export async function handleImageGenMode(opts: {
  attachments: AttachmentService;
  cloudChat: CloudChatService;
  imageBackend: AutoImageBackend;
  providerStore: ProviderStore;
  sessionStore: SessionStore;
  cqrRoot: string;
  imageOut: string;
  sessionId: string;
  message: string;
  routing: RouteDecision;
  resolved: ResolvedModelRoute;
  attachmentIds: string[];
  signal?: AbortSignal;
  /** Composer option panel values and the sentence-interpretation switch. */
  mediaOptions?: MediaTurnOptions;
}): Promise<ChatResponse> {
  const {
    attachments,
    cloudChat,
    imageBackend,
    providerStore,
    sessionStore,
    cqrRoot,
    imageOut,
    sessionId,
    message,
    routing,
    resolved,
    attachmentIds,
  } = opts;

  const initPath = resolveInitImage(attachments, attachmentIds, sessionId);

  if (resolved.route.type === 'provider') {
    const { providerId, modelId, baseUrl } = resolved.route;
    const def = providerStore.getDefinition(providerId);
    const base = openRouterMediaBase(baseUrl);
    if (base) {
      const collector = createLlmUsageCollector();
      let media: Awaited<ReturnType<typeof generateOpenRouterImage>> | undefined;
      let details: string[] = [];
      let sentPrompt = message;
      let failure = '';
      try {
        const models = getOpenRouterMediaCatalog(cqrRoot, 'images');
        if (!models) throw new Error('OpenRouter 이미지 모델 목록을 확인하지 못했습니다. 「MY 모델 찾기」에서 목록을 다시 불러와 주세요.');
        const model = models.find((row) => row.id === modelId);
        if (!model) throw new Error('선택한 모델은 OpenRouter 이미지 생성 목록에 없습니다. 이미지 생성 모델을 선택해 주세요.');
        const secret = providerStore.getSecret(providerId);
        if (!secret?.api_key) throw new Error('MY OpenRouter API 키를 확인해 주세요.');
        const refs = [...new Set(attachmentIds)].flatMap((id) => {
          const mime = attachments.get(id, sessionId)?.mime?.toLowerCase().split(';')[0];
          return mime?.startsWith('image/') ? [{ id, mime }] : [];
        });
        const min = model.references?.min ?? 0;
        const max = model.references?.max ?? 0;
        const refRangeError = () => new Error(max ? `이 모델에는 참고 이미지를 ${min}~${max}개 첨부할 수 있습니다.` : '이 모델은 참고 이미지를 받지 않습니다. 첨부를 빼거나 다른 모델을 선택해 주세요.');
        if (refs.length > max) throw refRangeError();
        const perRefBudget = Math.floor(PREVIOUS_IMAGE_MAX_BYTES / Math.max(1, refs.length));
        let referenceBytes = 0;
        const references: string[] = [];
        for (const { id, mime } of refs) {
          const bytes = attachments.readBytes(id, sessionId);
          if (!bytes?.length || !/^image\/(png|jpe?g|webp|gif)$/.test(mime)) {
            throw new Error('참고 이미지는 PNG·JPEG·WebP·GIF 형식으로 전체 20MB 이하만 보낼 수 있습니다.');
          }
          const fitted = await fitReferenceImageBytes(bytes, mime, perRefBudget);
          const fittedBytes = fitted ? Buffer.byteLength(fitted.split(',')[1] ?? '', 'base64') : 0;
          referenceBytes += fittedBytes;
          if (!fitted || !fittedBytes || referenceBytes > PREVIOUS_IMAGE_MAX_BYTES) {
            throw new Error('참고 이미지는 PNG·JPEG·WebP·GIF 형식으로 전체 20MB 이하만 보낼 수 있습니다.');
          }
          references.push(fitted);
        }
        const contract = openRouterMediaContract(cqrRoot, model, 'image', providerId);
        let haltedConfirm: string | undefined;
        media = await withLlmUsageContext({ cqrRoot, sessionId, providerId, purpose: 'image', collect: collector.collect }, async () => {
          const followUp = await resolveImageFollowUp({
            hasImageAttachment: refs.length > 0, canReference: max >= 1, sessionStore, cloudChat, providerId,
            cqrRoot, imageOut, sessionId, message,
            followUpMode: opts.mediaOptions?.followUpMode,
            targetUrl: opts.mediaOptions?.targetUrl,
            signal: opts.signal,
          });
          if (followUp.confirmMessage) {
            haltedConfirm = followUp.confirmMessage;
            return undefined;
          }
          if (followUp.reference) references.push(followUp.reference);
          if (references.length < min || references.length > max) throw refRangeError();
          const prepared = await prepareMediaRequest({
            cqrRoot, contract, message: followUp.prompt, turn: opts.mediaOptions, cloudChat, providerId, signal: opts.signal,
          });
          const saved = await generateOpenRouterImage({
            baseUrl: base, apiKey: secret.api_key!, modelId: model.id, prompt: prepared.prompt, references,
            cqrRoot, imageOut, sessionId, signal: opts.signal, options: prepared.resolved.values,
          });
          sentPrompt = prepared.prompt;
          details = mediaResultLines({
            cqrRoot, contract, prepared, media: saved, originalPrompt: message,
            outDir: path.join(imageOut, safeSessionSegment(sessionId)),
          }).concat(followUp.notes.map((n) => `- ${n}`));
          return saved;
        });
        if (haltedConfirm) {
          const usage = collector.result();
          const content = appendAssistantReply(sessionStore, sessionId, {
            content: haltedConfirm,
            model: resolved.display,
            mode: 'image_gen',
            ...(usage ? { usage } : {}),
          });
          return { role: 'assistant', content, mode: 'image_gen', routing, model: resolved.display, ...(usage ? { usage } : {}) };
        }
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        failure = e instanceof Error ? e.message : String(e);
      }
      const model = resolved.display;
      const usage = collector.result();
      const content = appendAssistantReply(sessionStore, sessionId, {
        content: media
          ? [media.length > 1 ? `이미지 ${media.length}장을 생성했습니다.` : '이미지를 생성했습니다.', ...(details.length ? ['', ...details] : [])].join('\n')
          : `**MY OpenRouter 이미지 생성 실패**\n\n${withFailureModelLine(failure, model)}`,
        model, mode: 'image_gen', ...(usage ? { usage } : {}),
        ...(media ? { image_urls: media.map((m) => m.url), media, media_prompt: sentPrompt } : {}),
      });
      return { role: 'assistant', content, mode: 'image_gen', routing, model, ...(usage ? { usage } : {}),
        ...(media ? { image: { url: media[0].url }, images: media.map((m) => ({ url: m.url })) } : {}) };
    }
    if (def?.custom) {
      let owuiFail: string | null = null;
      let modelReply: string | null = null;
      let owuiSentPrompt = message;
      let owuiNotes: string[] = [];
      // Tokens + billed cost shown under the image bubble (failed attempts are billed too).
      const usageCollector = createLlmUsageCollector();
      try {
        const rawRefs = [...new Set(attachmentIds)].flatMap((id) => {
          const rec = attachments.get(id, sessionId);
          const mime = rec?.mime?.toLowerCase().split(';')[0] ?? '';
          if (!/^image\/(png|jpe?g|webp|gif)$/.test(mime)) return [];
          const bytes = attachments.readBytes(id, sessionId);
          return bytes?.length ? [{ bytes, mime }] : [];
        }).slice(0, 4);
        const perOwuiBudget = Math.floor(PREVIOUS_IMAGE_MAX_BYTES / Math.max(1, rawRefs.length));
        const attachedImages: string[] = [];
        for (const item of rawRefs) {
          const fitted = await fitReferenceImageBytes(item.bytes, item.mime, perOwuiBudget);
          if (fitted) attachedImages.push(fitted);
        }
        let owuiConfirm: string | undefined;
        const owui = await withLlmUsageContext({
          cqrRoot, sessionId, purpose: 'image', collect: usageCollector.collect,
          ...(resolved.route.type === 'provider' ? { providerId: resolved.route.providerId } : {}),
        }, async () => {
          const followUp = await resolveImageFollowUp({
            hasImageAttachment: attachedImages.length > 0, canReference: true, sessionStore, cloudChat,
            providerId: resolved.route.type === 'provider' ? resolved.route.providerId : '',
            cqrRoot, imageOut, sessionId, message,
            followUpMode: opts.mediaOptions?.followUpMode,
            targetUrl: opts.mediaOptions?.targetUrl,
            signal: opts.signal,
          });
          if (followUp.confirmMessage) {
            owuiConfirm = followUp.confirmMessage;
            return null;
          }
          owuiSentPrompt = followUp.prompt;
          owuiNotes = followUp.notes;
          const images = followUp.reference ? [followUp.reference] : attachedImages;
          return generateImageViaOwui({
            cloudChat,
            providerStore,
            cqrRoot,
            imageOut,
            message: followUp.prompt,
            sessionId,
            resolved,
            signal: opts.signal,
            ...(images.length ? { imageDataUrls: images } : {}),
          });
        });
        if (owuiConfirm) {
          const usage = usageCollector.result();
          const content = appendAssistantReply(sessionStore, sessionId, {
            content: owuiConfirm,
            model: resolved.display,
            mode: 'image_gen',
            ...(usage ? { usage } : {}),
          });
          return { role: 'assistant', content, mode: 'image_gen', routing, model: resolved.display, ...(usage ? { usage } : {}) };
        }
        if (owui && owui.imageUrls.length > 0) {
          const usage = usageCollector.result();
          const content = appendAssistantReply(sessionStore, sessionId, {
            content: [owui.content || '이미지를 생성했습니다.', ...(owuiNotes.length ? ['', ...owuiNotes.map((n) => `- ${n}`)] : [])].join('\n'),
            model: owui.model,
            mode: 'image_gen',
            image_urls: owui.imageUrls,
            media_prompt: owuiSentPrompt,
            ...(owui.media.length ? { media: owui.media } : {}),
            ...(usage ? { usage } : {}),
          });
          return {
            role: 'assistant',
            content,
            mode: 'image_gen',
            routing,
            model: owui.model,
            image: { url: owui.imageUrls[0] },
            images: owui.imageUrls.map((url) => ({ url })),
            ...(usage ? { usage } : {}),
          };
        }
        owuiFail = '이미지 모델이 이미지 대신 텍스트로 답했습니다.';
        modelReply = owui?.content.trim() || null;
      } catch (e: unknown) {
        if (opts.signal?.aborted) throw e;
        owuiFail = e instanceof Error ? e.message : String(e);
      }
      const failUsage = usageCollector.result();
      const content = appendAssistantReply(sessionStore, sessionId, {
        content: [
          '**MY OpenRouter 이미지 생성 실패**',
          '',
          withFailureModelLine(owuiFail ?? '알 수 없는 오류', resolved.display),
          ...(modelReply
            ? ['', '모델 응답:', '', `> ${modelReply.slice(0, 400).replace(/\n/g, '\n> ')}`]
            : []),
          '',
          modelReply
            ? '프롬프트를 더 구체적으로 적고 다시 시도하세요 (예: 「미니멀한 검은 고양이 로고, 흰 배경」).'
            : '확인: 모델 탭 → MY OpenRouter API 키 · `gemini-3-pro-image (이미지 생성)` · 🎨 이미지 활성화',
        ].join('\n'),
        model: resolved.display,
        mode: 'image_gen',
        ...(failUsage ? { usage: failUsage } : {}),
      });
      return {
        role: 'assistant',
        content,
        mode: 'image_gen',
        routing,
        model: resolved.display,
        ...(failUsage ? { usage: failUsage } : {}),
      };
    }
  }

  const result = await generateLocalImage({
    imageBackend,
    cqrRoot,
    imageOut,
    prompt: message,
    sessionId,
    initImagePath: initPath,
  });
  const content = appendAssistantReply(sessionStore, sessionId, {
    content: result.stub
      ? `이미지 생성(스텁) 완료 — sd.exe 미설치 시 플레이스홀더입니다.\n프롬프트: ${message}`
      : `이미지를 생성했습니다.\n프롬프트: ${message}`,
    model: resolved.display,
    mode: 'image_gen',
    image_urls: [result.url],
  });
  return {
    role: 'assistant',
    content,
    mode: 'image_gen',
    routing,
    model: resolved.display,
    image: { url: result.url, seed: result.seed },
    images: [{ url: result.url }],
  };
}
