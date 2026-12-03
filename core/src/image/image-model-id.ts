/**
 * Chat-catalog model ids that generate images (OWUI/OpenRouter `gemini-*-image`, imagen, …).
 * Same pattern as the UI's reasoning-levels.ts `modelOmitsReasoningEffort` fallback, so the
 * composer and the core agree on what an "image model" is.
 */
const IMAGE_GENERATION_MODEL_RE = /gemini-3-pro-image|gemini.*-image|[-_/]image(?:-|$)|image-gen|imagen/i;

export function isImageGenerationModelId(modelId?: string | null): boolean {
  const m = String(modelId || '').trim().toLowerCase();
  if (!m) return false;
  return IMAGE_GENERATION_MODEL_RE.test(m);
}
