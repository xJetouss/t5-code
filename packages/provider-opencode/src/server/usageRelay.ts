// @effect-diagnostics globalDate:off globalTimers:off nodeBuiltinImport:off
// T5 Code: a loopback relay between OpenCode and a custom provider's API. It forwards every request
// unchanged (the key travels in the request's own Authorization header and is never stored) and
// records what the API reveals only on real traffic: request counts, token usage and rate-limit
// headers. That gives every custom provider a usage bar, even when its API publishes no limits.
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ensureLocalService } from "./localServices.ts";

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
  headersAt?: string;
}

interface Route {
  target: URL;
  /** Kept in memory only, to send a failed call on to this provider as the fallback. */
  apiKey?: string | undefined;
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
const MODEL_CALL = /\/(chat\/completions|completions|responses|messages)$/;

const utcDay = (date: Date) => date.toISOString().slice(0, 10);
const utcMonth = (date: Date) => date.toISOString().slice(0, 7);

function loadStats(): void {
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(STATS_FILE, "utf8"));
    if (parsed && typeof parsed === "object") {
      for (const [id, value] of Object.entries(parsed as Record<string, RelayStats>)) {
        if (value && typeof value.day === "string")
          stats.set(id, { ...value, headers: value.headers ?? {} });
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
  return next;
}

/** Finds the last `total_tokens` (or input+output) a JSON or SSE response reported. */
function tokensFromResponseTail(tail: string): number {
  const total = [...tail.matchAll(/"total_tokens"\s*:\s*(\d+)/g)].at(-1);
  if (total) return Number(total[1]);
  const input = [...tail.matchAll(/"(?:prompt|input)_tokens"\s*:\s*(\d+)/g)].at(-1);
  const output = [...tail.matchAll(/"(?:completion|output)_tokens"\s*:\s*(\d+)/g)].at(-1);
  return (input ? Number(input[1]) : 0) + (output ? Number(output[1]) : 0);
}

function record(id: string, headers: NodeHttp.IncomingHttpHeaders, tokens: number): void {
  const current = relayStats(id);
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
const FAILOVER_STATUS = (status: number) => status === 429 || status === 408 || status >= 500;

function bodyWithModel(body: Buffer, model: string): Buffer | null {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return Buffer.from(JSON.stringify({ ...(parsed as Record<string, unknown>), model }), "utf8");
  } catch {
    return null;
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
    const original = Buffer.concat(chunks);

    /** The fallback attempt, or null when there is none or it is this same call. */
    const fallbackAttempt = (): (() => void) | null => {
      if (!isModelCall) return null;
      const fallback = readFallback();
      if (!fallback) return null;
      const fallbackRoute = routes.get(fallback.id);
      if (!fallbackRoute) return null;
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
        if (fallbackRoute.apiKey) fallbackHeaders.authorization = `Bearer ${fallbackRoute.apiKey}`;
        else delete fallbackHeaders.authorization;
        send(fallback.id, fallbackRoute, body, fallbackHeaders, { local: true, fallback: true });
      };
    };

    const send = (
      statsId: string,
      target: Route,
      body: Buffer,
      sendHeaders: NodeHttp.OutgoingHttpHeaders,
      tried: { readonly local: boolean; readonly fallback: boolean },
    ) => {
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
          const retry = !tried.fallback && FAILOVER_STATUS(status) ? fallbackAttempt() : null;
          if (retry) {
            upstreamResponse.resume();
            retry();
            return;
          }
          response.writeHead(status, upstreamResponse.headers);
          let tail = "";
          upstreamResponse.on("data", (chunk: Buffer) => {
            if (isModelCall) tail = (tail + chunk.toString("utf8")).slice(-8_192);
          });
          upstreamResponse.on("end", () => {
            if (isModelCall && status < 400) {
              record(statsId, upstreamResponse.headers, tokensFromResponseTail(tail));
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

/** Routes `id` to the API and returns the base URL OpenCode should use instead. */
export async function registerRelayRoute(
  id: string,
  targetBaseUrl: string,
  apiKey?: string,
): Promise<string> {
  const port = await listen();
  routes.set(id, { target: new URL(targetBaseUrl.trim().replace(/\/+$/, "")), apiKey });
  return `http://127.0.0.1:${port}/${encodeURIComponent(id)}`;
}
