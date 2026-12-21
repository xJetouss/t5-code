/**
 * T5 Code: a custom API's models are `t3custom/<id>` on OpenCode and `t5custom/<id>` on Pi. Both
 * name the same upstream model, which the API itself only knows as `<id>`.
 */
const CUSTOM_MODEL_PREFIX = /^t[35]custom\//;

export function isCustomModelSlug(slug: string): boolean {
  return CUSTOM_MODEL_PREFIX.test(slug);
}

/** The id the upstream API knows. */
export function upstreamCustomModelId(slug: string): string {
  return slug.replace(CUSTOM_MODEL_PREFIX, "");
}

/** One key for both harness spellings, for favorites, hidden models and order. */
export function customModelKey(slug: string): string {
  return isCustomModelSlug(slug) ? `t3custom/${upstreamCustomModelId(slug)}` : slug;
}

export function sameModelSlug(a: string, b: string): boolean {
  return a === b || customModelKey(a) === customModelKey(b);
}
