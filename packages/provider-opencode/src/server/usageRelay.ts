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

function handle(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse): void {
  const url = new URL(request.url ?? "/", "http://relay.local");
  const [, id, ...rest] = url.pathname.split("/");
  const route = id ? routes.get(decodeURIComponent(id)) : undefined;
  if (!route || !id) {
    response.writeHead(404).end();
    return;
  }
  const targetPath = `${route.target.pathname.replace(/\/+$/, "")}/${rest.join("/")}`;
  const target = new URL(`${targetPath}${url.search}`, route.target);
  const isModelCall = request.method === "POST" && MODEL_CALL.test(target.pathname);
  const headers = { ...request.headers };
  delete headers.host;
  delete headers.connection;
  const client = target.protocol === "https:" ? NodeHttps : NodeHttp;
  const upstream = client.request(
    target,
    { method: request.method, headers: { ...headers, host: target.host } },
    (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
      let tail = "";
      upstreamResponse.on("data", (chunk: Buffer) => {
        if (isModelCall) tail = (tail + chunk.toString("utf8")).slice(-8_192);
      });
      upstreamResponse.on("end", () => {
        const ok = (upstreamResponse.statusCode ?? 500) < 400;
        if (isModelCall && ok)
          record(decodeURIComponent(id), upstreamResponse.headers, tokensFromResponseTail(tail));
      });
      upstreamResponse.pipe(response);
    },
  );
  upstream.on("error", (error) => {
    if (!response.headersSent) response.writeHead(502, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: `T5 relay: ${error.message}` } }));
  });
  request.pipe(upstream);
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
export async function registerRelayRoute(id: string, targetBaseUrl: string): Promise<string> {
  const port = await listen();
  routes.set(id, { target: new URL(targetBaseUrl.trim().replace(/\/+$/, "")) });
  return `http://127.0.0.1:${port}/${encodeURIComponent(id)}`;
}
