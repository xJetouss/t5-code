/**
 * T5 Code: a provider's API keys share one secret slot, one key per line, so a single saved key
 * is already a list of one and the encrypted secret store keeps working unchanged.
 */
export function parseApiKeys(value: string | undefined | null): ReadonlyArray<string> {
  if (!value) return [];
  return [...new Set(value.split(/\r?\n/).map((key) => key.trim()))].filter(Boolean);
}

export function joinApiKeys(keys: ReadonlyArray<string>): string {
  return parseApiKeys(keys.join("\n")).join("\n");
}

/** A label that tells keys apart without revealing them ("Key 2 · sk-…a1b2"). */
export function apiKeyLabel(key: string, index: number): string {
  const tail = key.length > 8 ? key.slice(-4) : "";
  const head = /^[a-z]{2,6}[-_]/i.exec(key)?.[0] ?? "";
  return tail ? `Key ${index + 1} · ${head}…${tail}` : `Key ${index + 1}`;
}

/** Answers that mean this key cannot serve now (auth, quota, rate limit, server error). */
export function isApiKeyFailoverStatus(status: number): boolean {
  return status === 401 || status === 402 || status === 403 || status === 429 || status >= 500;
}
