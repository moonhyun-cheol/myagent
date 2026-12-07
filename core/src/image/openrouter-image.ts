import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { guardedMediaFetch } from '../media/media-fetch.js';
import { persistGeneratedImages, safeSessionSegment } from '../media/generated-media-persist.js';
import { saveMediaStream, type MediaRecord } from '../media/media-store.js';
import { recordLlmUsageEvent } from '../providers/llm-usage-log.js';
import { openRouterMediaBase } from '../models/openrouter-media-catalog.js';

export async function generateOpenRouterImage(opts: {
  baseUrl: string; apiKey: string; modelId: string; prompt: string; references: string[];
  cqrRoot: string; imageOut: string; sessionId: string; signal?: AbortSignal; fetchImpl?: typeof fetch;
  /** Contract-validated top-level request options; unset options are omitted (provider default). */
  options?: Record<string, string | number | boolean>;
}): Promise<MediaRecord[]> {
  const base = openRouterMediaBase(opts.baseUrl);
  if (!base) throw new Error('OpenRouter 이미지 연결을 확인해 주세요.');
  const doFetch = opts.fetchImpl ?? fetch;
  const signal = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(300_000);
  const startedAt = Date.now();
  const usage = (outcome: string, httpStatus?: number, costUsd?: number) => recordLlmUsageEvent({
    model: opts.modelId, endpointHost: 'openrouter.ai', purpose: 'image', startedAt, outcome, httpStatus, costUsd,
  });
  let response: Response;
  try {
    response = await doFetch(`${base}/images`, {
      method: 'POST', redirect: 'error', signal,
      headers: { Authorization: `Bearer ${opts.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...opts.options,
        model: opts.modelId, prompt: opts.prompt, response_format: 'url',
        ...(opts.references.length ? { input_references: opts.references.map((url) => ({ type: 'image_url', image_url: { url } })) } : {}),
      }),
    });
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    usage('network_error');
    throw new Error('이미지 요청의 접수 여부를 확인하지 못했습니다. 이미 비용이 청구됐을 수 있으며 자동으로 재전송하지 않았습니다.');
  }
  if (!response.ok) {
    usage('http_error', response.status);
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`OpenRouter 이미지 요청이 거절됐습니다 (HTTP ${response.status}).`);
  }
  const result = await response.json().catch(() => null) as {
    data?: { b64_json?: string; media_type?: string; url?: string }[];
    error?: unknown; usage?: { cost?: number };
  } | null;
  // Every returned image is kept (a contract may allow `n` > 1 — each one is billed).
  const images = Array.isArray(result?.data) ? result.data.slice(0, 16) : [];
  usage(images.length && !result?.error ? 'completed' : 'provider_error', response.status, result?.usage?.cost);
  if (result?.error || !images.length) throw new Error('OpenRouter에서 생성 이미지 결과를 반환하지 않았습니다.');
  const segment = safeSessionSegment(opts.sessionId);
  const saved: MediaRecord[] = [];
  for (const image of images) {
    if (typeof image?.b64_json === 'string') {
      const out = persistGeneratedImages({ images: [{ base64: image.b64_json, mime: image.media_type }], unsupported: 0 }, {
        cqrRoot: opts.cqrRoot, imageOutDir: opts.imageOut, sessionId: opts.sessionId, maxImages: 1, model: opts.modelId,
        knownSha256: saved.map((m) => m.sha256),
      });
      if (out.media[0]) saved.push(out.media[0]);
    } else if (typeof image?.url === 'string') {
      try {
        const download = await guardedMediaFetch(image.url, { doFetch, trustedOrigin: 'https://openrouter.ai', signal });
        if (!download.ok) {
          await download.body?.cancel().catch(() => undefined);
          throw new Error('IMAGE_DOWNLOAD_HTTP');
        }
        const length = download.headers.get('content-length');
        saved.push(await saveMediaStream(download.body, {
          expectKind: 'image', dir: path.join(opts.imageOut, segment), urlPrefix: `/outputs/images/${segment}`,
          baseName: randomUUID(), cqrRoot: opts.cqrRoot, signal, contentLength: length ? Number(length) : null,
        }));
      } catch (e) {
        if (opts.signal?.aborted) throw e;
      }
    }
  }
  if (saved.length) return saved;
  throw new Error('이미지 생성 응답을 받았지만 파일을 내려받거나 저장하지 못했습니다. 이미 비용이 청구됐을 수 있습니다.');
}
