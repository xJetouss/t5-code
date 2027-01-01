// oxlint-disable effecttsgo/global-fetch, effecttsgo/global-date, effecttsgo/node-builtin-import -- plain async helpers behind the loopback relay.
// T5 Code: Google AI Studio (the Gemini API) in its own format, not Google's OpenAI-compatible
// endpoint. A key from aistudio.google.com is all it needs. Google sends no rate-limit headers, so
// T5 counts the calls itself and learns each limit from the quota a 429 names.
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { CustomModel } from "./customProvider.ts";

const HOST = "generativelanguage.googleapis.com";

export function isGoogleAiStudio(baseUrl: string): boolean {
  try {
    return new URL(baseUrl.trim()).host.toLowerCase() === HOST;
  } catch {
    return false;
  }
}

/** The native API root (`…/v1beta`), also for keys saved with the OpenAI-compatible URL. */
export function googleApiBase(baseUrl: string): string {
  const url = new URL(baseUrl.trim());
  const version = /\/(v1(?:beta|alpha)?)(?:\/|$)/.exec(url.pathname)?.[1] ?? "v1beta";
  return `${url.origin}/${version}`;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Models that do not chat: embeddings, attributed QA, image, video and speech generators. */
const NON_CHAT = /embedding|(^|-)aqa($|-)|imagen|veo|-tts|native-audio|learnlm|gemma-3n-e/i;
/** Gemini image models answer generateContent with pictures (Nano Banana included). */
const IMAGE_MODEL = /(^|-)image($|-)|nano-banana/i;

export function parseGoogleModels(body: unknown): ReadonlyArray<CustomModel> {
  if (!isObject(body) || !Array.isArray(body.models)) return [];
  const models: CustomModel[] = [];
  for (const entry of body.models) {
    if (!isObject(entry) || typeof entry.name !== "string") continue;
    const id = entry.name.replace(/^models\//, "");
    const methods = Array.isArray(entry.supportedGenerationMethods)
      ? entry.supportedGenerationMethods
      : [];
    const generates = methods.includes("generateContent") && !NON_CHAT.test(id);
    const image = generates && IMAGE_MODEL.test(id);
    models.push({
      id,
      name: typeof entry.displayName === "string" && entry.displayName ? entry.displayName : id,
      state: generates ? "ready" : "notChat",
      ...(image ? { output: "image" as const } : {}),
      ...(typeof entry.inputTokenLimit === "number"
        ? { contextLength: entry.inputTokenLimit }
        : {}),
      ...(typeof entry.outputTokenLimit === "number" ? { maxOutput: entry.outputTokenLimit } : {}),
      reasoning: entry.thinking === true,
    });
  }
  return models;
}

/** Every page of `GET /models`; the key goes in `x-goog-api-key`, never in the URL. */
export async function listGoogleModels(
  baseUrl: string,
  apiKey: string | undefined,
  timeoutMs: number,
): Promise<ReadonlyArray<CustomModel>> {
  if (!apiKey) throw new Error("Google AI Studio needs an API key");
  const models: CustomModel[] = [];
  let pageToken = "";
  for (let page = 0; page < 10; page += 1) {
    const url = new URL(`${googleApiBase(baseUrl)}/models`);
    url.searchParams.set("pageSize", "1000");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetch(url, {
      headers: { accept: "application/json", "x-goog-api-key": apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${url.origin}${url.pathname}`);
    const body: unknown = await response.json();
    models.push(...parseGoogleModels(body));
    pageToken = isObject(body) && typeof body.nextPageToken === "string" ? body.nextPageToken : "";
    if (!pageToken) break;
  }
  return models;
}

/** A limit Google named in a 429, e.g. 250 requests a day for one model on the free tier. */
export interface GoogleQuota {
  readonly kind: "requestsPerDay" | "requestsPerMinute" | "tokensPerMinute" | "other";
  readonly value: number;
  readonly model?: string | undefined;
  readonly quotaId: string;
  readonly seenAt: string;
}

export interface GoogleQuotaError {
  readonly quotas: ReadonlyArray<GoogleQuota>;
  /** When Google says to try again (`RetryInfo.retryDelay`). */
  readonly retryAt?: string | undefined;
}

function quotaKind(quotaId: string, metric: string): GoogleQuota["kind"] {
  const text = `${quotaId} ${metric}`.toLowerCase();
  if (text.includes("token") && text.includes("perminute")) return "tokensPerMinute";
  if (text.includes("perday")) return "requestsPerDay";
  if (text.includes("perminute")) return "requestsPerMinute";
  return "other";
}

/** Reads `QuotaFailure` and `RetryInfo` from a Gemini API 429 body. */
export function parseGoogleQuotaError(body: string, seenAt: Date): GoogleQuotaError | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const error = isObject(parsed) && isObject(parsed.error) ? parsed.error : null;
  if (!error || !Array.isArray(error.details)) return null;
  const quotas: GoogleQuota[] = [];
  let retryAt: string | undefined;
  for (const detail of error.details) {
    if (!isObject(detail)) continue;
    if (Array.isArray(detail.violations)) {
      for (const violation of detail.violations) {
        if (!isObject(violation)) continue;
        const quotaId = typeof violation.quotaId === "string" ? violation.quotaId : "";
        const metric = typeof violation.quotaMetric === "string" ? violation.quotaMetric : "";
        // Without a value the plan has no quota for the model at all (free tier limit 0).
        const value = violation.quotaValue === undefined ? 0 : Number(violation.quotaValue);
        if (!quotaId || !Number.isFinite(value) || value < 0) continue;
        const dimensions = isObject(violation.quotaDimensions) ? violation.quotaDimensions : {};
        quotas.push({
          kind: quotaKind(quotaId, metric),
          value,
          model: typeof dimensions.model === "string" ? dimensions.model : undefined,
          quotaId,
          seenAt: seenAt.toISOString(),
        });
      }
    }
    if (typeof detail.retryDelay === "string") {
      const seconds = Number.parseFloat(detail.retryDelay);
      if (Number.isFinite(seconds))
        retryAt = new Date(seenAt.getTime() + seconds * 1000).toISOString();
    }
  }
  return quotas.length > 0 || retryAt ? { quotas, retryAt } : null;
}

/** The day Google's daily quotas count in: its date in Pacific time. */
export function pacificDay(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(now);
}

/**
 * T5 Code: an agent turn makes several calls a minute, so a model whose free-tier limit is
 * below this is no use as an agent and is hidden. Learned from the quotas Google's 429s name.
 */
const MIN_AGENT_REQUESTS_PER_MINUTE = 10;
const LEARNED_RPM_FILE = NodePath.join(
  process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3-fork"),
  "caches",
  "google-requests-per-minute.json",
);
let learnedRpm: Map<string, number> | undefined;

function readLearnedRpm(): Map<string, number> {
  if (learnedRpm) return learnedRpm;
  learnedRpm = new Map();
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(LEARNED_RPM_FILE, "utf8"));
    if (isObject(parsed)) {
      for (const [model, value] of Object.entries(parsed)) {
        if (typeof value === "number" && value > 0) learnedRpm.set(model, value);
      }
    }
  } catch {
    // Nothing learned yet.
  }
  return learnedRpm;
}

/** Remembers the per-minute request limits a 429 named, per model. */
export function learnGoogleQuotas(quotas: ReadonlyArray<GoogleQuota>): void {
  const learned = readLearnedRpm();
  let changed = false;
  for (const quota of quotas) {
    if (quota.kind !== "requestsPerMinute" || !quota.model || quota.value <= 0) continue;
    if (learned.get(quota.model) === quota.value) continue;
    learned.set(quota.model, quota.value);
    changed = true;
  }
  if (!changed) return;
  try {
    NodeFS.mkdirSync(NodePath.dirname(LEARNED_RPM_FILE), { recursive: true });
    NodeFS.writeFileSync(LEARNED_RPM_FILE, JSON.stringify(Object.fromEntries(learned), null, 2));
  } catch {
    // Kept in memory.
  }
}

/** Ready models whose learned free-tier request limit is too low for agent turns. */
export function hideSlowGoogleModels(
  models: ReadonlyArray<CustomModel>,
): ReadonlyArray<CustomModel> {
  const learned = readLearnedRpm();
  return models.map((model) => {
    const rpm = learned.get(model.id);
    return model.state === "ready" && rpm !== undefined && rpm < MIN_AGENT_REQUESTS_PER_MINUTE
      ? { ...model, state: "tooSmall" as const }
      : model;
  });
}

/** What one test call says about a model: usable, gone, or outside the plan. */
export function classifyGoogleProbe(
  status: number,
  body: string,
): "ready" | "unavailable" | "paid" | "exhausted" {
  if (status >= 200 && status < 300) return "ready";
  if (status === 404 || status === 403) return "unavailable";
  if (status === 429) {
    const quotas = parseGoogleQuotaError(body, new Date())?.quotas ?? [];
    learnGoogleQuotas(quotas);
    // Every quota at 0: the model is not in this plan; a real limit only runs out for a while.
    return quotas.length > 0 && quotas.every((quota) => quota.value === 0) ? "paid" : "exhausted";
  }
  // Busy (503), timeouts and the rest pass: the model itself works.
  return "ready";
}

/**
 * One tiny call per chat model, at most once a Pacific day, so the picker only offers models
 * this key can really use. `previous` holds today's results from an earlier check.
 */
export async function probeGoogleModels(
  baseUrl: string,
  apiKey: string,
  models: ReadonlyArray<CustomModel>,
  previous: ReadonlyMap<string, CustomModel["state"]>,
  timeoutMs: number,
): Promise<ReadonlyArray<CustomModel>> {
  const pending = models.filter((model) => model.state === "ready" && !previous.has(model.id));
  const results = new Map(previous);
  let next = 0;
  const worker = async () => {
    while (next < pending.length) {
      const model = pending[next++]!;
      try {
        const response = await fetch(
          `${googleApiBase(baseUrl)}/models/${encodeURIComponent(model.id)}:generateContent`,
          {
            method: "POST",
            headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: "ok" }] }],
              generationConfig: { maxOutputTokens: 1 },
            }),
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
        results.set(model.id, classifyGoogleProbe(response.status, await response.text()));
      } catch {
        results.set(model.id, "ready");
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, pending.length) }, worker));
  return models.map((model) =>
    model.state === "ready" ? { ...model, state: results.get(model.id) ?? "ready" } : model,
  );
}

/** The model a native call is for: `…/models/gemini-2.5-flash:streamGenerateContent`. */
export function googleModelFromPath(pathname: string): string | undefined {
  return /\/models\/([^/:]+):(?:stream)?[gG]enerateContent$/.exec(pathname)?.[1];
}

/** Google's daily quotas reset at midnight Pacific time. */
export function nextPacificMidnight(now: Date): string {
  const pacific = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hourCycle: "h23",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(now);
  const part = (type: string) => Number(pacific.find((entry) => entry.type === type)?.value ?? 0);
  const elapsed = (part("hour") * 3600 + part("minute") * 60 + part("second")) * 1000;
  const next = new Date(now.getTime() - elapsed - now.getMilliseconds() + 86_400_000);
  return next.toISOString();
}

export interface GoogleUsage {
  readonly model?: string | undefined;
  readonly requestsToday: number;
  readonly requestsLastMinute: number;
  readonly tokensLastMinute: number;
  readonly quotas: ReadonlyArray<GoogleQuota>;
  readonly retryAt?: string | undefined;
}

const formatCount = (value: number) => Math.round(value).toLocaleString("en-US");
const percent = (used: number, limit: number) => Math.max(0, Math.min(100, (used / limit) * 100));

/** Today, this minute's requests and this minute's tokens, against the limits learned so far. */
export function googleUsageWindows(
  usage: GoogleUsage,
  now: Date,
): ReadonlyArray<ServerProviderUsageWindow> {
  const quotaFor = (kind: GoogleQuota["kind"]) =>
    usage.quotas
      .filter((quota) => quota.kind === kind && (!quota.model || quota.model === usage.model))
      .toSorted((left, right) => right.seenAt.localeCompare(left.seenAt))[0];
  const limited = usage.retryAt !== undefined && Date.parse(usage.retryAt) > now.getTime();
  const model = usage.model ? ` · ${usage.model}` : "";
  const windows: ServerProviderUsageWindow[] = [];
  const row = (
    id: string,
    kind: ServerProviderUsageWindow["kind"],
    label: string,
    used: number,
    unit: string,
    quota: GoogleQuota | undefined,
    resetsAt: string,
  ) => {
    // Nothing used and no limit known yet says nothing: leave the row out.
    if (!quota && used <= 0) return;
    windows.push({
      id,
      kind,
      label: `${label}${model}`,
      amountText:
        quota?.value === 0
          ? "Not in your plan: Google allows this model 0 requests (enable billing)"
          : quota
            ? `${formatCount(used)} of ${formatCount(quota.value)} ${unit}`
            : `${formatCount(used)} ${unit}`,
      usedPercent: quota?.value === 0 ? 100 : quota ? percent(used, quota.value) : 0,
      ...(quota ? {} : { uncapped: true }),
      resetsAt,
    });
  };
  row(
    "google-requests-day",
    "session",
    "Requests today",
    usage.requestsToday,
    "requests",
    quotaFor("requestsPerDay"),
    nextPacificMidnight(now),
  );
  const nextMinute = new Date(now.getTime() + 60_000).toISOString();
  row(
    "google-requests-minute",
    "other",
    "Requests per minute",
    usage.requestsLastMinute,
    "requests",
    quotaFor("requestsPerMinute"),
    limited && usage.retryAt ? usage.retryAt : nextMinute,
  );
  row(
    "google-tokens-minute",
    "other",
    "Tokens per minute",
    usage.tokensLastMinute,
    "tokens",
    quotaFor("tokensPerMinute"),
    nextMinute,
  );
  return windows;
}
