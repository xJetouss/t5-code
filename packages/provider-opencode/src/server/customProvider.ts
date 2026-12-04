// @effect-diagnostics globalFetch:off globalTimers:off globalDate:off
// Fork feature: an OpenCode instance can serve one OpenAI-compatible API (FreeLLMAPI, OpenRouter,
// Cohere, ...) as its own provider. OpenCode supplies tools and skills; this module decides which of
// the API's models this key can actually use and reads the API's own limits.
import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";

/** OpenCode provider id the generated config registers. */
export const CUSTOM_PROVIDER_ID = "t3custom";
/** Environment variable the generated config reads the key from (never written into the config). */
export const CUSTOM_PROVIDER_KEY_ENV = "T3_CUSTOM_PROVIDER_API_KEY";

const REQUEST_TIMEOUT_MS = 8_000;

export interface CustomProviderInput {
  readonly baseUrl: string;
  readonly apiKey: string | undefined;
  readonly onlyUsableModels: boolean;
}

export type CustomModelState =
  | "ready"
  | "exhausted"
  | "needsKey"
  | "unavailable"
  | "paid"
  | "notChat";

export interface CustomModel {
  readonly id: string;
  readonly name: string;
  readonly state: CustomModelState;
  readonly contextLength?: number | undefined;
}

export interface CustomCredits {
  readonly freeTier: boolean;
  readonly limit: number | null;
  readonly remaining: number | null;
  readonly usage: number;
  readonly limitReset: string | null;
  /** OpenRouter: requests to free models today (resets at UTC midnight). */
  readonly freeDaily?: { readonly used: number; readonly limit: number } | null;
}

export interface CustomProviderCheck {
  readonly checkedAt: string;
  readonly models: ReadonlyArray<CustomModel>;
  readonly freeOnly: boolean;
  readonly credits: CustomCredits | null;
  readonly usage: unknown;
  /** Rate-limit headers the model listing carried (Cohere sends its monthly call limit). */
  readonly limitHeaders?: Readonly<Record<string, string>>;
  readonly error?: string | undefined;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

function isOpenRouter(baseUrl: string): boolean {
  return baseUrl.toLowerCase().includes("openrouter.ai");
}

const LIMIT_HEADER = /ratelimit|rate-limit|call-limit|call-remaining|quota/i;

async function getJson(
  url: string,
  apiKey: string | undefined,
  onHeaders?: (headers: Record<string, string>) => void,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: {
        accept: "application/json",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
    if (onHeaders) {
      const limits: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        if (LIMIT_HEADER.test(name)) limits[name.toLowerCase()] = value;
      });
      onHeaders(limits);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function priceIsZero(value: unknown): boolean | undefined {
  if (value === null) return true;
  if (typeof value === "number") return value === 0;
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value.trim());
    return Number.isNaN(parsed) ? undefined : parsed === 0;
  }
  return undefined;
}

/** Free per the listing: OpenRouter-style pricing that is all zero, or a `:free` id. */
function modelIsFree(id: string, model: Json): boolean | undefined {
  if (id.endsWith(":free")) return true;
  const pricing = model.pricing;
  if (!isObject(pricing)) return undefined;
  let any = false;
  for (const [key, value] of Object.entries(pricing)) {
    if (key === "discount") continue;
    any = true;
    const zero = priceIsZero(value);
    if (zero === undefined) return undefined;
    if (!zero) return false;
  }
  return any ? true : undefined;
}

const NON_CHAT_TYPES = new Set([
  "embedding",
  "embeddings",
  "image",
  "audio",
  "tts",
  "stt",
  "video",
  "moderation",
  "rerank",
]);
const NON_CHAT_ID_PARTS = [
  "embed",
  "tts",
  "whisper",
  "dall-e",
  "moderation",
  "transcribe",
  "speech",
  "realtime",
  "sora",
  "imagen",
  "image-generation",
  "rerank",
  "davinci-002",
  "babbage-002",
  "text-to-",
  "-tts",
  "veo-",
  "lyria",
];

/** Whether a listed model can chat: output modalities when listed, else well-known non-chat ids. */
function modelCanChat(id: string, model: Json): boolean | undefined {
  const architecture = model.architecture;
  if (isObject(architecture) && Array.isArray(architecture.output_modalities)) {
    return architecture.output_modalities.includes("text");
  }
  if (typeof model.type === "string" && NON_CHAT_TYPES.has(model.type)) return false;
  const lower = id.toLowerCase();
  return NON_CHAT_ID_PARTS.some((part) => lower.includes(part)) ? false : undefined;
}

/** Router status (FreeLLMAPI `execution_status`, or `available`/`unavailable_reason`). */
function routerState(model: Json): CustomModelState | undefined {
  const status = typeof model.execution_status === "string" ? model.execution_status : undefined;
  const reason =
    typeof model.unavailable_reason === "string" ? model.unavailable_reason : undefined;
  if (status !== undefined) {
    if (status === "ready") return "ready";
    if (status === "exhausted") return "exhausted";
    if (status === "needsKey" || status === "needs_key") return "needsKey";
    return "unavailable";
  }
  if (reason === "no_key") return "needsKey";
  if (model.available === false) return "unavailable";
  return undefined;
}

export function parseModels(body: unknown, freeOnly: boolean): ReadonlyArray<CustomModel> {
  const data = isObject(body) && Array.isArray(body.data) ? body.data : [];
  const models: CustomModel[] = [];
  for (const entry of data) {
    if (!isObject(entry) || typeof entry.id !== "string" || entry.id.trim() === "") continue;
    const id = entry.id.trim();
    const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : id;
    const contextLength =
      typeof entry.context_length === "number" ? entry.context_length : undefined;
    let state: CustomModelState = routerState(entry) ?? "ready";
    if (state === "ready" && modelCanChat(id, entry) === false) state = "notChat";
    if (state === "ready" && freeOnly && modelIsFree(id, entry) === false) state = "paid";
    models.push({ id, name, state, contextLength });
  }
  return models;
}

export function parseCredits(body: unknown): CustomCredits | null {
  if (!isObject(body) || !isObject(body.data)) return null;
  const data = body.data;
  const num = (value: unknown) => (typeof value === "number" ? value : null);
  return {
    freeTier: data.is_free_tier === true,
    limit: num(data.limit),
    remaining: num(data.limit_remaining),
    usage: num(data.usage) ?? 0,
    limitReset: typeof data.limit_reset === "string" ? data.limit_reset : null,
    freeDaily:
      isObject(data.free_model_daily_requests) &&
      typeof data.free_model_daily_requests.limit === "number" &&
      data.free_model_daily_requests.limit > 0
        ? {
            used: num(data.free_model_daily_requests.used) ?? 0,
            limit: data.free_model_daily_requests.limit,
          }
        : null,
  };
}

/** Paid models can't be used: no credits ever bought, or the key's limit is used up. */
export const creditsFreeOnly = (credits: CustomCredits | null): boolean =>
  credits !== null && (credits.freeTier || (credits.remaining !== null && credits.remaining <= 0));

/** Lists models with their state, plus the account's credits and router usage. */
export async function checkCustomProvider(
  input: CustomProviderInput,
): Promise<CustomProviderCheck> {
  const base = normalizeBaseUrl(input.baseUrl);
  const checkedAt = new Date().toISOString();
  let limitHeaders: Record<string, string> = {};
  const [modelsResult, usageResult] = await Promise.allSettled([
    getJson(`${base}/models`, input.apiKey, (headers) => {
      limitHeaders = headers;
    }),
    getJson(`${base}/usage`, input.apiKey),
  ]);
  if (modelsResult.status === "rejected") {
    return {
      checkedAt,
      models: [],
      freeOnly: false,
      credits: null,
      usage: null,
      error: String(
        modelsResult.reason instanceof Error ? modelsResult.reason.message : modelsResult.reason,
      ),
    };
  }
  const listing = modelsResult.value;
  const hasPricing =
    isObject(listing) &&
    Array.isArray(listing.data) &&
    listing.data.some((model) => isObject(model) && isObject(model.pricing));
  let credits: CustomCredits | null = null;
  if (input.apiKey && (isOpenRouter(base) || hasPricing)) {
    credits = await getJson(`${base}/key`, input.apiKey).then(parseCredits, () => null);
  }
  const freeOnly = creditsFreeOnly(credits);
  const usage =
    usageResult.status === "fulfilled" &&
    isObject(usageResult.value) &&
    usageResult.value.object === "usage"
      ? usageResult.value
      : null;
  return {
    checkedAt,
    models: parseModels(listing, freeOnly),
    freeOnly,
    credits,
    usage,
    limitHeaders,
  };
}

export function usableModels(
  check: CustomProviderCheck,
  onlyUsable: boolean,
): ReadonlyArray<CustomModel> {
  return onlyUsable
    ? check.models.filter((model) => model.state === "ready")
    : check.models.filter((model) => model.state !== "notChat");
}

/** OpenCode config that registers the API as the only provider of this instance. */
export function customProviderConfigContent(input: {
  readonly name: string;
  readonly baseUrl: string;
  readonly models: ReadonlyArray<CustomModel>;
  readonly inherited?: string | undefined;
}): string {
  let base: Json = {};
  if (input.inherited) {
    try {
      const parsed: unknown = JSON.parse(input.inherited);
      if (isObject(parsed)) base = parsed;
    } catch {
      // A broken inherited config is replaced, not merged.
    }
  }
  const models: Record<string, Json> = {};
  for (const model of input.models) {
    models[model.id] = {
      name: model.name,
      ...(model.contextLength ? { limit: { context: model.contextLength, output: 8192 } } : {}),
    };
  }
  const providers = isObject(base.provider) ? base.provider : {};
  return JSON.stringify({
    ...base,
    provider: {
      ...providers,
      [CUSTOM_PROVIDER_ID]: {
        npm: "@ai-sdk/openai-compatible",
        name: input.name,
        options: {
          baseURL: normalizeBaseUrl(input.baseUrl),
          apiKey: `{env:${CUSTOM_PROVIDER_KEY_ENV}}`,
        },
        models,
      },
    },
    enabled_providers: [CUSTOM_PROVIDER_ID],
    ...(input.models[0] ? { model: `${CUSTOM_PROVIDER_ID}/${input.models[0].id}` } : {}),
  });
}

const clampPercent = (value: number) => Math.max(0, Math.min(100, value));

function nextCreditReset(limitReset: string | null, now: Date): string | undefined {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const day = 86_400_000;
  switch (limitReset) {
    case "daily":
      return new Date(today + day).toISOString();
    case "weekly": {
      const sinceMonday = (now.getUTCDay() + 6) % 7;
      return new Date(today + (7 - sinceMonday) * day).toISOString();
    }
    case "monthly":
      return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
    default:
      return undefined;
  }
}

function humanTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(value);
}

function usageNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Limits bars: OpenRouter key credits, FreeLLMAPI monthly caps per key/platform. */
/** Seconds in a Groq-style reset duration such as `2m59.56s`, `1h2m`, `35ms`. */
function durationSeconds(value: string): number | undefined {
  let total = 0;
  let matched = false;
  for (const [, amount, unit] of value.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    matched = true;
    const n = Number(amount);
    total += unit === "h" ? n * 3600 : unit === "m" ? n * 60 : unit === "s" ? n : n / 1000;
  }
  return matched ? total : undefined;
}

/** Reset time from a header: epoch seconds/ms, ISO date, or a duration after `seenAt`. */
function resetFromHeader(value: string | undefined, seenAt: Date): Date | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (n > 1e12) return new Date(n);
    if (n > 1e9) return new Date(n * 1000);
    return new Date(seenAt.getTime() + n * 1000);
  }
  const seconds = durationSeconds(trimmed);
  if (seconds !== undefined) return new Date(seenAt.getTime() + seconds * 1000);
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? undefined : new Date(parsed);
}

/** Relay counters and headers, see usageRelay.ts. */
export interface CustomRelayUsage {
  readonly requestsToday: number;
  readonly tokensToday: number;
  readonly requestsMonth: number;
  readonly tokensMonth: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly headersAt?: string | undefined;
}

function nextUtcMidnight(now: Date): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  ).toISOString();
}

function nextUtcMonth(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

/** Bars from rate-limit headers: Groq, OpenRouter, Cohere and other OpenAI-style APIs. */
function headerWindows(
  headers: Readonly<Record<string, string>>,
  seenAt: Date,
  now: Date,
  relay: CustomRelayUsage | undefined,
): ServerProviderUsageWindow[] {
  const windows: ServerProviderUsageWindow[] = [];
  const number = (name: string) => {
    const value = headers[name];
    return value !== undefined && /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : undefined;
  };
  const push = (
    id: string,
    label: string,
    limit: number | undefined,
    remaining: number | undefined,
    resetsAt: Date | undefined,
    kind: ServerProviderUsageWindow["kind"],
  ) => {
    if (limit === undefined || limit <= 0 || remaining === undefined) return;
    // A window that has reset since the headers were seen is full again.
    const expired = resetsAt !== undefined && resetsAt.getTime() <= now.getTime();
    const used = expired ? 0 : Math.max(0, limit - remaining);
    windows.push({
      id,
      kind,
      label: `${label}: ${used}/${limit}`,
      usedPercent: clampPercent((used / limit) * 100),
      ...(resetsAt && !expired ? { resetsAt: resetsAt.toISOString() } : {}),
    });
  };
  // Groq: requests per day and tokens per minute.
  push(
    "custom-rl-requests",
    "Requests per day",
    number("x-ratelimit-limit-requests"),
    number("x-ratelimit-remaining-requests"),
    resetFromHeader(headers["x-ratelimit-reset-requests"], seenAt),
    "session",
  );
  push(
    "custom-rl-tokens",
    "Tokens per minute",
    number("x-ratelimit-limit-tokens"),
    number("x-ratelimit-remaining-tokens"),
    resetFromHeader(headers["x-ratelimit-reset-tokens"], seenAt),
    "session",
  );
  // OpenRouter and other single-bucket APIs.
  push(
    "custom-rl",
    "Requests (rate limit)",
    number("x-ratelimit-limit"),
    number("x-ratelimit-remaining"),
    resetFromHeader(headers["x-ratelimit-reset"], seenAt),
    "session",
  );
  // Cohere trial keys: a monthly call limit; the relay counts this month's calls.
  const monthly = number("x-endpoint-monthly-call-limit");
  if (monthly !== undefined && monthly > 0 && relay !== undefined) {
    windows.push({
      id: "custom-monthly-calls",
      kind: "monthly",
      label: `Calls this month: ${relay.requestsMonth}/${monthly}`,
      usedPercent: clampPercent((relay.requestsMonth / monthly) * 100),
      resetsAt: nextUtcMonth(now),
    });
  }
  push(
    "custom-trial-minute",
    "Calls per minute",
    number("x-trial-endpoint-call-limit"),
    number("x-trial-endpoint-call-remaining"),
    undefined,
    "session",
  );
  return windows;
}

export function customProviderUsageLimits(
  check: CustomProviderCheck,
  relay?: CustomRelayUsage,
): ServerProviderUsageLimits {
  const windows: ServerProviderUsageWindow[] = [];
  const now = new Date(check.checkedAt);
  const credits = check.credits;
  if (credits?.freeDaily) {
    const { used, limit } = credits.freeDaily;
    windows.push({
      id: "custom-free-daily",
      kind: "session",
      label: `Free model requests today: ${used}/${limit}`,
      usedPercent: clampPercent((used / limit) * 100),
      resetsAt: nextUtcMidnight(now),
    });
  }
  if (credits !== null && credits.limit !== null && credits.limit > 0) {
    const used = credits.remaining !== null ? credits.limit - credits.remaining : credits.usage;
    const resetsAt = nextCreditReset(credits.limitReset, now);
    windows.push({
      id: "custom-credits",
      kind:
        credits.limitReset === "monthly"
          ? "monthly"
          : credits.limitReset === "weekly"
            ? "weekly"
            : "other",
      label: `Credits ($${used.toFixed(2)} of $${credits.limit.toFixed(2)})`,
      usedPercent: clampPercent((used / credits.limit) * 100),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  const usage = isObject(check.usage) ? check.usage : null;
  if (usage !== null) {
    const resetsAt =
      typeof usage.resetsAt === "string" && !Number.isNaN(Date.parse(usage.resetsAt))
        ? new Date(usage.resetsAt).toISOString()
        : undefined;
    const rows = [
      ...(Array.isArray(usage.byKey) ? usage.byKey : []),
      ...(Array.isArray(usage.byKey) && usage.byKey.length > 0
        ? []
        : Array.isArray(usage.byPlatform)
          ? usage.byPlatform
          : []),
    ];
    rows.forEach((row, index) => {
      if (!isObject(row) || row.enabled === false) return;
      const label =
        (typeof row.label === "string" && row.label.trim()) ||
        (typeof row.platform === "string" && row.platform.trim()) ||
        `Key ${index + 1}`;
      const requests = usageNumber(row.requests);
      const tokens = usageNumber(row.tokens);
      const requestCap = usageNumber(row.requestCap);
      const tokenCap = usageNumber(row.tokenCap);
      const percents: number[] = [];
      if (requestCap > 0) percents.push((requests / requestCap) * 100);
      if (tokenCap > 0) percents.push((tokens / tokenCap) * 100);
      const requestText = `${requests}${requestCap > 0 ? `/${requestCap}` : ""} requests`;
      const tokenText = `${humanTokens(tokens)}${tokenCap > 0 ? `/${humanTokens(tokenCap)}` : ""} tokens`;
      windows.push({
        id: `custom-usage-${index}-${label}`.slice(0, 120),
        kind: "monthly",
        // Without a cap there is nothing to fill up; the bar stays empty and says so.
        label: `${label}: ${requestText} · ${tokenText}${percents.length === 0 ? " (no cap)" : ""}`,
        usedPercent: percents.length === 0 ? 0 : clampPercent(Math.max(...percents)),
        ...(resetsAt ? { resetsAt } : {}),
      });
    });
  }
  const headers = { ...check.limitHeaders, ...relay?.headers };
  const seenAt = relay?.headersAt ? new Date(relay.headersAt) : now;
  windows.push(...headerWindows(headers, seenAt, now, relay));
  // Every custom provider shows at least what went through it today.
  if (relay !== undefined && !windows.some((window) => window.kind === "session")) {
    windows.push({
      id: "custom-relay-today",
      kind: "session",
      label: `Today: ${relay.requestsToday} requests · ${humanTokens(relay.tokensToday)} tokens (no published cap)`,
      usedPercent: 0,
      resetsAt: nextUtcMidnight(now),
    });
  }
  const freeModels = check.models.filter((model) => model.state === "ready").length;
  if (windows.length === 0) {
    return {
      checkedAt: check.checkedAt,
      windows: [],
      unavailable: {
        reason: check.error ? "probeFailed" : "unsupported",
        message: check.error
          ? `Could not reach the API: ${check.error}`.slice(0, 500)
          : check.freeOnly
            ? `Free account: ${freeModels} free models usable. The API publishes no limits for them.`
            : `${freeModels} models usable. The API publishes no limits.`,
      },
    };
  }
  return { checkedAt: check.checkedAt, windows };
}
