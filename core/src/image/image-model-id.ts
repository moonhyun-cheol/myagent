/**
 * Legacy name convention for non-OpenRouter connections. OpenRouter uses its
 * dedicated image catalog instead.
 */
const IMAGE_GENERATION_MODEL_RE = /gemini-3-pro-image|gemini-nano-banana|gemini.*-image|[-_/]image(?:-|$)|image-gen|imagen/i;

export function isImageGenerationModelId(modelId?: string | null): boolean {
  return IMAGE_GENERATION_MODEL_RE.test(String(modelId ?? '').trim());
}
