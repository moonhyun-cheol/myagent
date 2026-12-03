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
import { persistGeneratedImages } from '../../media/generated-media-persist.js';
import { assertWritablePath } from '../../security/path-guard.js';
import { appendAssistantReply } from '../assistant-reply.js';
import { withFailureModelLine } from '../../agent/agent-failure-plane.js';
import { createLlmUsageCollector, withLlmUsageContext } from '../../providers/llm-usage-log.js';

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
      { modelId: resolved.route.modelId, timeoutMs: 300_000 },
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
    const def = providerStore.getDefinition(resolved.route.providerId);
    if (def?.custom) {
      let owuiFail: string | null = null;
      let modelReply: string | null = null;
      // Tokens + billed cost shown under the image bubble (failed attempts are billed too).
      const usageCollector = createLlmUsageCollector();
      try {
        const owui = await withLlmUsageContext({ collect: usageCollector.collect }, () => generateImageViaOwui({
          cloudChat,
          providerStore,
          cqrRoot,
          imageOut,
          message,
          sessionId,
          resolved,
        }));
        if (owui.imageUrls.length > 0) {
          const usage = usageCollector.result();
          const content = appendAssistantReply(sessionStore, sessionId, {
            content: owui.content || '이미지를 생성했습니다.',
            model: owui.model,
            mode: 'image_gen',
            image_urls: owui.imageUrls,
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
        modelReply = owui.content.trim() || null;
      } catch (e: unknown) {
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
