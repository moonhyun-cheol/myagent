/**
 * Shared per-turn option handling for image/video generation:
 * panel values (+ optional sentence interpretation) → contract-validated request options.
 */
import path from 'node:path';
import type { CloudChatService } from '../../providers/cloud-chat.js';
import {
  describeAppliedOptions,
  interpreterSystemPrompt,
  loadMediaOptionsConfig,
  parseInterpreterReply,
  resolveMediaOptions,
  type MediaOptionsContract,
  type MediaOptionValues,
  type ResolvedMediaOptions,
} from '../../media/media-options.js';
import { describeProbe, probeMediaFile } from '../../media/media-probe.js';
import type { MediaRecord } from '../../media/media-store.js';

export interface MediaTurnOptions {
  /** Values chosen in the composer option panel (raw; validated here). */
  panel?: MediaOptionValues;
  /** Read option values from the user's sentence before generating. */
  interpret?: boolean;
  /** Explicit local-session follow-up mode ('edit' | 'new' | 'auto'). */
  followUpMode?: 'auto' | 'edit' | 'new';
  /** Specific generated media URL in this session to continue from. */
  targetUrl?: string;
}

export interface PreparedMediaRequest {
  prompt: string;
  resolved: ResolvedMediaOptions;
  notes: string[];
}

export async function prepareMediaRequest(opts: {
  cqrRoot: string;
  contract: MediaOptionsContract;
  message: string;
  turn?: MediaTurnOptions;
  cloudChat?: CloudChatService;
  providerId?: string;
  signal?: AbortSignal;
}): Promise<PreparedMediaRequest> {
  const notes: string[] = [];
  let prompt = opts.message;
  let interpreted: MediaOptionValues | undefined;
  const config = loadMediaOptionsConfig(opts.cqrRoot);
  if (opts.turn?.interpret && opts.contract.options.length) {
    if (!opts.cloudChat || !opts.providerId || !config.interpreter.model) {
      notes.push('문장에서 옵션 읽기를 쓸 수 없어 직접 선택한 값과 기본값만 사용했습니다.');
    } else {
      try {
        const out = await opts.cloudChat.complete(
          opts.providerId,
          opts.message,
          undefined,
          [],
          interpreterSystemPrompt(opts.contract),
          {
            modelId: config.interpreter.model,
            timeoutMs: config.interpreter.timeout_ms,
            reasoningEffort: null,
            signal: opts.signal,
            skipDefaultSystemInstruction: true,
          },
        );
        const parsed = parseInterpreterReply(out.content);
        if (!parsed) throw new Error('INTERPRETER_NO_JSON');
        interpreted = parsed.options;
        if (parsed.prompt) prompt = parsed.prompt;
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        notes.push('문장에서 옵션을 읽지 못해 직접 선택한 값과 기본값만 사용했습니다.');
      }
    }
  }
  const resolved = resolveMediaOptions(opts.contract, {
    panel: opts.turn?.panel,
    interpreted,
    defaults: opts.contract.defaults,
  });
  return { prompt, resolved, notes };
}

/** Requested options (with their source) and what the saved files actually are. */
export function mediaResultLines(opts: {
  cqrRoot: string;
  contract: MediaOptionsContract;
  prepared: PreparedMediaRequest;
  media: MediaRecord[];
  outDir: string;
  originalPrompt: string;
}): string[] {
  const config = loadMediaOptionsConfig(opts.cqrRoot);
  const lines = describeAppliedOptions(opts.contract, opts.prepared.resolved, config);
  for (const m of opts.media.slice(0, 4)) {
    const actual = describeProbe(probeMediaFile(path.join(opts.outDir, path.basename(m.url)), m.kind));
    if (actual) lines.push(actual);
  }
  if (opts.prepared.prompt !== opts.originalPrompt) lines.push(`보낸 프롬프트: ${opts.prepared.prompt.slice(0, 300)}`);
  lines.push(...opts.prepared.notes);
  return lines.map((l) => `- ${l}`);
}
