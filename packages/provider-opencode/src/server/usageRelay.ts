/* oxlint-disable effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/node-builtin-import -- loopback relay runs outside Effect */
// T5 Code: a loopback relay between OpenCode and a custom provider's API. It forwards every request
// unchanged (the key travels in the request's own Authorization header and is never stored) and
// records what the API reveals only on real traffic: request counts, token usage and rate-limit
// headers. That gives every custom provider a usage bar, even when its API publishes no limits.
import { apiKeyLabel, isApiKeyFailoverStatus, parseApiKeys } from "@t3tools/shared/apiKeys";
import { parseTooLarge, rememberTokenLimit, shrinkRequest } from "./requestShrink.ts";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  type GoogleQuota,
  type GoogleUsage,
  googleApiBase,
  googleModelFromPath,
  isGoogleAiStudio,
  pacificDay,
  learnGoogleQuotas,
  parseGoogleQuotaError,
} from "./googleAiStudio.ts";
import { ensureLocalService, localServiceState } from "./localServices.ts";
import { isPaymentRequiredResponse, rememberPaidModel } from "./paidModels.ts";

export interface RelayStats {
  /** UTC day (YYYY-MM-DD) the daily counters belong to. */
  day: string;
  /** UTC month (YYYY-MM) the monthly counters belong to. */
  month: string;
  requestsToday: number;
  tokensToday: number;
  requestsMonth: number;
  tokensMonth: number;
  /** Rate-limit headers of the latest model response, lower-case names. */
  headers: Record<string, string>;
  /** Requests in the last 60 seconds (memory only), for per-minute limits. */
  requestsLastMinute?: number;
  headersAt?: string;
  /** Google AI Studio: its day (Pacific time), the limits its 429s named, and the last model. */
  google?: {
    day: string;
    requestsToday: number;
    quotas: GoogleQuota[];
    lastModel?: string | undefined;
    retryAt?: string | undefined;
  };
}

interface Route {
  target: URL;
  /** Kept in memory only. Calls go out with the first; a failing key hands over to the next. */
  apiKeys: ReadonlyArray<string>;
  /** Google AI Studio's own format: no OpenAI-style fallback, quotas from its 429s. */
  google: boolean;
}

const routes = new Map<string, Route>();
const stats = new Map<string, RelayStats>();
let listening: Promise<number> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

const STATS_FILE = NodePath.join(
  process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3-fork"),
  "caches",
  "custom-provider-usage.json",
);
const LIMIT_HEADER = /ratelimit|rate-limit|call-limit|call-remaining|quota/i;
const MODEL_CALL =
  /\/(chat\/completions|completions|responses|messages)$|\/models\/[^/:]+:(stream)?[gG]enerateContent$/;
/** Calls of the last minute per route, for per-minute limits; kept in memory only. */
const recentCalls = new Map<string, Array<{ readonly at: number; readonly tokens: number }>>();
const utcDay = (date: Date) => date.toISOString().slice(0, 10);
const utcMonth = (date: Date) => date.toISOString().slice(0, 7);

function loadStats(): void {
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(STATS_FILE, "utf8"));
    if (parsed && typeof parsed === "object") {
      for (const [id, value] of Object.entries(parsed as Record<string, RelayStats>)) {
        if (value && typeof value.day === "string") {
          stats.set(id, { ...value, headers: value.headers ?? {} });
          if (value.google?.quotas) learnGoogleQuotas(value.google.quotas);
        }
      }
    }
  } catch {
    // First start, or an unreadable file: counting starts fresh.
  }
}

function scheduleSave(): void {
  if (saveTimer !== undefined) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    try {
      NodeFS.mkdirSync(NodePath.dirname(STATS_FILE), { recursive: true });
      NodeFS.writeFileSync(STATS_FILE, JSON.stringify(Object.fromEntries(stats), null, 2));
    } catch {
      // Counting goes on in memory.
    }
  }, 2_000);
  saveTimer.unref?.();
}

/** Current counters, rolled over at UTC midnight and at the start of the month. */
export function relayStats(id: string, now = new Date()): RelayStats {
  const day = utcDay(now);
  const month = utcMonth(now);
  const current = stats.get(id);
  const next: RelayStats = current
    ? { ...current }
    : {
        day,
        month,
        requestsToday: 0,
        tokensToday: 0,
        requestsMonth: 0,
        tokensMonth: 0,
        headers: {},
      };
  if (next.day !== day) {
    next.day = day;
    next.requestsToday = 0;
    next.tokensToday = 0;
  }
  if (next.month !== month) {
    next.month = month;
    next.requestsMonth = 0;
    next.tokensMonth = 0;
  }
  stats.set(id, next);
  next.requestsLastMinute = recentRequests(id, now);
  return next;
}

const recent = new Map<string, number[]>();

function recentRequests(id: string, now: Date): number {
  const cutoff = now.getTime() - 60_000;
  const kept = (recent.get(id) ?? []).filter((at) => at > cutoff);
  recent.set(id, kept);
  return kept.length;
}

/** Finds the last `total_tokens` (or input+output) a JSON or SSE response reported. */
function tokensFromResponseTail(tail: string): number {
  const total = [...tail.matchAll(/"(?:total_tokens|totalTokenCount)"\s*:\s*(\d+)/g)].at(-1);
  if (total) return Number(total[1]);
  const input = [...tail.matchAll(/"(?:prompt|input)_tokens"\s*:\s*(\d+)/g)].at(-1);
  const output = [...tail.matchAll(/"(?:completion|output)_tokens"\s*:\s*(\d+)/g)].at(-1);
  return (input ? Number(input[1]) : 0) + (output ? Number(output[1]) : 0);
}

/** Google's counters for route `id`, rolled over at midnight Pacific time. */
function googleStats(current: RelayStats, now: Date): NonNullable<RelayStats["google"]> {
  const day = pacificDay(now);
  const google = current.google ?? { day, requestsToday: 0, quotas: [] };
  if (google.day !== day) {
    google.day = day;
    google.requestsToday = 0;
  }
  current.google = google;
  return google;
}

function recordGoogle(id: string, model: string | undefined, tokens: number): void {
  const now = new Date();
  const current = relayStats(id, now);
  const google = googleStats(current, now);
  google.requestsToday += 1;
  if (model) google.lastModel = model;
  const recent = (recentCalls.get(id) ?? []).filter((call) => call.at > now.getTime() - 60_000);
  recent.push({ at: now.getTime(), tokens });
  recentCalls.set(id, recent);
  stats.set(id, current);
}

/** Keeps the limits a Google 429 named, newest per quota and model. */
function recordGoogleQuota(id: string, model: string | undefined, body: string): void {
  const now = new Date();
  const parsed = parseGoogleQuotaError(body, now);
  if (!parsed) return;
  learnGoogleQuotas(parsed.quotas);
  const current = relayStats(id, now);
  const google = googleStats(current, now);
  const key = (quota: GoogleQuota) => `${quota.quotaId}|${quota.model ?? ""}`;
  const fresh = new Set(parsed.quotas.map(key));
  google.quotas = [...google.quotas.filter((quota) => !fresh.has(key(quota))), ...parsed.quotas];
  if (parsed.retryAt) google.retryAt = parsed.retryAt;
  if (model) google.lastModel = model;
  stats.set(id, current);
  scheduleSave();
}

/** What went through a Google AI Studio route, for its usage bars. */
export function relayGoogleUsage(id: string, now = new Date()): GoogleUsage {
  const current = relayStats(id, now);
  const google = googleStats(current, now);
  const recent = (recentCalls.get(id) ?? []).filter((call) => call.at > now.getTime() - 60_000);
  return {
    model: google.lastModel,
    requestsToday: google.requestsToday,
    requestsLastMinute: recent.length,
    tokensLastMinute: recent.reduce((sum, call) => sum + call.tokens, 0),
    quotas: google.quotas,
    retryAt: google.retryAt,
  };
}

function record(id: string, headers: NodeHttp.IncomingHttpHeaders, tokens: number): void {
  const current = relayStats(id);
  recent.set(id, [...(recent.get(id) ?? []), Date.now()]);
  current.requestsToday += 1;
  current.requestsMonth += 1;
  current.tokensToday += tokens;
  current.tokensMonth += tokens;
  const limits: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (LIMIT_HEADER.test(name) && value !== undefined) {
      limits[name.toLowerCase()] = Array.isArray(value) ? value.join(",") : value;
    }
  }
  if (Object.keys(limits).length > 0) {
    current.headers = limits;
    current.headersAt = new Date().toISOString();
  }
  scheduleSave();
}

/** The "other" route of Settings → Routing, read from the settings file when a call fails. */
interface FallbackTarget {
  readonly id: string;
  readonly model: string;
}

const SETTINGS_FILE = NodePath.join(
  process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3-fork"),
  "userdata",
  "settings.json",
);
let settingsCache: { mtimeMs: number; fallback: FallbackTarget | null } | undefined;

function readFallback(): FallbackTarget | null {
  try {
    const { mtimeMs } = NodeFS.statSync(SETTINGS_FILE);
    if (settingsCache?.mtimeMs === mtimeMs) return settingsCache.fallback;
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(SETTINGS_FILE, "utf8"));
    const routing =
      parsed && typeof parsed === "object"
        ? (parsed as { taskRouting?: unknown }).taskRouting
        : undefined;
    let fallback: FallbackTarget | null = null;
    if (routing && typeof routing === "object") {
      const { fallbackEnabled, routes: routeList } = routing as {
        fallbackEnabled?: unknown;
        routes?: unknown;
      };
      const other = Array.isArray(routeList)
        ? routeList.find(
            (route): route is { instanceId: string; model: string } =>
              route !== null &&
              typeof route === "object" &&
              (route as { task?: unknown }).task === "other" &&
              typeof (route as { instanceId?: unknown }).instanceId === "string" &&
              typeof (route as { model?: unknown }).model === "string",
          )
        : undefined;
      if (fallbackEnabled !== false && other) {
        // Picker slugs carry OpenCode's provider prefix; the API wants the bare model id.
        fallback = { id: other.instanceId, model: other.model.replace(/^t3custom\//, "") };
      }
    }
    settingsCache = { mtimeMs, fallback };
    return fallback;
  } catch {
    return null;
  }
}

/** Status codes that mean "this API can't answer now", worth another model. */
// 413: the request alone is over the provider's limit (Groq's free tier allows 8,000 tokens a
// minute; OpenCode's prompt and tool list are about that size), so another model must take it.
const FAILOVER_STATUS = (status: number) =>
  status === 429 || status === 413 || status === 408 || status >= 500;

function modelOf(body: Buffer): string | undefined {
  try {
    const model = (JSON.parse(body.toString("utf8")) as { model?: unknown }).model;
    return typeof model === "string" ? model : undefined;
  } catch {
    return undefined;
  }
}

function bodyWithModel(body: Buffer, model: string): Buffer | null {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return Buffer.from(JSON.stringify({ ...(parsed as Record<string, unknown>), model }), "utf8");
  } catch {
    return null;
  }
}

/** The body without OpenAI's `store` field, which Google AI Studio rejects as an unknown name. */
export function bodyWithoutStore(body: Buffer): Buffer {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("store" in parsed))
      return body;
    const { store: _store, ...rest } = parsed as Record<string, unknown>;
    return Buffer.from(JSON.stringify(rest), "utf8");
  } catch {
    return body;
  }
}

function handle(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse): void {
  const url = new URL(request.url ?? "/", "http://relay.local");
  const [, rawId, ...rest] = url.pathname.split("/");
  const id = rawId ? decodeURIComponent(rawId) : undefined;
  const route = id ? routes.get(id) : undefined;
  if (!route || !id) {
    response.writeHead(404).end();
    return;
  }
  const suffix = rest.join("/");
  const targetFor = (target: URL) =>
    new URL(`${target.pathname.replace(/\/+$/, "")}/${suffix}${url.search}`, target);
  const isModelCall =
    request.method === "POST" && MODEL_CALL.test(targetFor(route.target).pathname);
  const headers = { ...request.headers };
  delete headers.host;
  delete headers.connection;
  delete headers["content-length"];

  const fail = (error: Error) => {
    if (!response.headersSent) response.writeHead(502, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: `T5 relay: ${error.message}` } }));
  };

  // The body is buffered (chat requests are small) so a call can be sent again: after a local
  // server such as FreeLLMAPI or Ollama was started, or to the fallback model when the API fails.
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const received = Buffer.concat(chunks);
    const original = route.google && isModelCall ? bodyWithoutStore(received) : received;

    /** The fallback attempt, or null when there is none or it is this same call. */
    const fallbackAttempt = (): (() => void) | null => {
      if (!isModelCall || route.google) return null;
      const fallback = readFallback();
      if (!fallback) return null;
      const fallbackRoute = routes.get(fallback.id);
      // Google's format differs from the OpenAI one, so it neither takes nor hands over a call.
      if (!fallbackRoute || fallbackRoute.google) return null;
      const body = bodyWithModel(original, fallback.model);
      if (!body) return null;
      let currentModel: unknown;
      try {
        currentModel = (JSON.parse(original.toString("utf8")) as { model?: unknown }).model;
      } catch {
        currentModel = undefined;
      }
      if (fallback.id === id && currentModel === fallback.model) return null;
      return () => {
        const fallbackHeaders: NodeHttp.OutgoingHttpHeaders = { ...headers };
        if (fallbackRoute.apiKeys[0])
          fallbackHeaders.authorization = `Bearer ${fallbackRoute.apiKeys[0]}`;
        else delete fallbackHeaders.authorization;
        send(fallback.id, fallbackRoute, body, fallbackHeaders, { local: true, fallback: true });
      };
    };

    const send = (
      statsId: string,
      target: Route,
      body: Buffer,
      baseHeaders: NodeHttp.OutgoingHttpHeaders,
      tried: {
        readonly local: boolean;
        readonly fallback: boolean;
        /** How far the request was already made smaller (see requestShrink.ts). */
        readonly shrink?: 1 | 2;
        /** Which of the route's keys this attempt uses. */
        readonly keyIndex?: number;
      },
    ) => {
      const keyIndex = tried.keyIndex ?? 0;
      const routeKey = target.google ? undefined : target.apiKeys[keyIndex];
      const sendHeaders = routeKey
        ? { ...baseHeaders, authorization: `Bearer ${routeKey}` }
        : baseHeaders;
      /** The same call with the route's next key, or null when no key is left. */
      const nextKeyAttempt = (status: number): (() => void) | null =>
        isModelCall &&
        !target.google &&
        isApiKeyFailoverStatus(status) &&
        keyIndex + 1 < target.apiKeys.length
          ? () => send(statsId, target, body, sendHeaders, { ...tried, keyIndex: keyIndex + 1 })
          : null;
      const destination = targetFor(target.target);
      const client = destination.protocol === "https:" ? NodeHttps : NodeHttp;
      const upstream = client.request(
        destination,
        {
          method: request.method,
          headers: { ...sendHeaders, host: destination.host, "content-length": body.length },
        },
        (upstreamResponse) => {
          const status = upstreamResponse.statusCode ?? 502;
          // T5 Code: "Request too large" for a per-minute token limit: send it again smaller
          // (less answer room, then a short prompt and core tools) before giving up.
          if (isModelCall && (status === 413 || status === 429) && (tried.shrink ?? 0) < 2) {
            const parts: Buffer[] = [];
            upstreamResponse.on("data", (chunk: Buffer) => parts.push(chunk));
            upstreamResponse.on("end", () => {
              const errorBody = Buffer.concat(parts);
              const tooLarge = parseTooLarge(errorBody.toString("utf8"));
              if (tooLarge) {
                const model = modelOf(body);
                if (model) rememberTokenLimit(target.target.href, model, tooLarge.limit);
              }
              const next = (tried.shrink ?? 0) === 0 ? 1 : 2;
              const smaller = tooLarge
                ? (shrinkRequest(body, tooLarge, next) ??
                  (next === 1 ? shrinkRequest(body, tooLarge, 2) : null))
                : null;
              if (smaller) {
                send(statsId, target, smaller.body, sendHeaders, {
                  ...tried,
                  shrink: smaller.step,
                });
                return;
              }
              const retry = nextKeyAttempt(status) ?? (!tried.fallback ? fallbackAttempt() : null);
              if (retry) {
                retry();
                return;
              }
              const headersOut = { ...upstreamResponse.headers };
              delete headersOut["content-length"];
              delete headersOut["transfer-encoding"];
              response.writeHead(status, headersOut);
              response.end(errorBody);
            });
            return;
          }
          const retry =
            nextKeyAttempt(status) ??
            (!tried.fallback && FAILOVER_STATUS(status) ? fallbackAttempt() : null);
          if (retry) {
            upstreamResponse.resume();
            retry();
            return;
          }
          response.writeHead(status, upstreamResponse.headers);
          let tail = "";
          upstreamResponse.on("data", (chunk: Buffer) => {
            if (isModelCall) tail = (tail + chunk.toString("utf8")).slice(-16_384);
          });
          upstreamResponse.on("end", () => {
            if (!isModelCall) return;
            const tokens = status < 400 ? tokensFromResponseTail(tail) : 0;
            if (target.google) {
              const model = googleModelFromPath(destination.pathname);
              if (status === 429) recordGoogleQuota(statsId, model, tail);
              else if (status < 400) recordGoogle(statsId, model, tokens);
            }
            if (status >= 400 && !target.google && isPaymentRequiredResponse(status, tail)) {
              const model = modelOf(body);
              if (model) rememberPaidModel(target.target.href, model);
            }
            if (status < 400) {
              record(statsId, upstreamResponse.headers, tokens);
              if (target.apiKeys.length > 1) {
                record(relayKeyStatsId(statsId, keyIndex), upstreamResponse.headers, tokens);
              }
            }
          });
          upstreamResponse.pipe(response);
        },
      );
      upstream.on("error", (error: NodeJS.ErrnoException) => {
        if (!tried.local && error.code === "ECONNREFUSED") {
          void ensureLocalService(target.target.href).then((started) => {
            if (started) {
              send(statsId, target, body, sendHeaders, { ...tried, local: true });
              return;
            }
            const retry = tried.fallback ? null : fallbackAttempt();
            if (retry) retry();
            else fail(error);
          });
          return;
        }
        const retry = tried.fallback ? null : fallbackAttempt();
        if (retry) retry();
        else fail(error);
      });
      upstream.end(body);
    };

    send(id, route, original, headers, { local: false, fallback: false });
  });
}

function listen(): Promise<number> {
  listening ??= new Promise<number>((resolve, reject) => {
    loadStats();
    const server = NodeHttp.createServer(handle);
    server.on("error", reject);
    // Loopback only: nothing outside this machine can use the relay.
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.unref();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });
  return listening;
}

/**
 * Starts the local server behind route `id` (LM Studio, FreeLLMAPI, ...) if it is not running, as
 * when one of its models is picked. True only when it had to be started and answers now.
 */
export async function wakeRelayRoute(id: string): Promise<boolean> {
  const route = routes.get(id);
  if (!route) return false;
  if ((await localServiceState(route.target.href)) !== "down") return false;
  return ensureLocalService(route.target.href);
}

/** Routes `id` to the API and returns the base URL OpenCode should use instead. */
/** T5 Code: the relay URL of a provider instance that already registered, for plain chats. */
export async function relayRouteUrl(id: string): Promise<string | null> {
  if (!routes.has(id)) return null;
  const port = await listen();
  return `http://127.0.0.1:${port}/${encodeURIComponent(id)}`;
}

const relayKeyStatsId = (id: string, index: number) => `${id}#key${index}`;

/** What went through each key of route `id`, when it has more than one. */
export function relayKeyStats(
  id: string,
  now = new Date(),
): ReadonlyArray<{ readonly label: string; readonly stats: RelayStats }> {
  const keys = routes.get(id)?.apiKeys ?? [];
  if (keys.length < 2) return [];
  return keys.map((key, index) => ({
    label: apiKeyLabel(key, index),
    stats: relayStats(relayKeyStatsId(id, index), now),
  }));
}

/** Routes `id` to the API; `apiKey` may hold several keys, one per line. */
export async function registerRelayRoute(
  id: string,
  targetBaseUrl: string,
  apiKey?: string,
): Promise<string> {
  const port = await listen();
  const google = isGoogleAiStudio(targetBaseUrl);
  const target = google ? googleApiBase(targetBaseUrl) : targetBaseUrl.trim().replace(/\/+$/, "");
  routes.set(id, { target: new URL(target), apiKeys: parseApiKeys(apiKey), google });
  return `http://127.0.0.1:${port}/${encodeURIComponent(id)}`;
}
