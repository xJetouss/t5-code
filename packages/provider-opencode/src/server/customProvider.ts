// oxlint-disable effecttsgo/global-fetch, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/node-builtin-import -- plain HTTP probes of third-party model APIs and a local model cache file.
// Fork feature: an OpenCode instance can serve one OpenAI-compatible API (FreeLLMAPI, OpenRouter,
// Cohere, ...) as its own provider. OpenCode supplies tools and skills; this module decides which of
// the API's models this key can actually use and reads the API's own limits.
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";

import type { ServerProviderModel } from "@t3tools/contracts/server";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  type GoogleUsage,
  googleUsageWindows,
  isGoogleAiStudio,
  listGoogleModels,
  pacificDay,
  hideSlowGoogleModels,
  probeGoogleModels,
} from "./googleAiStudio.ts";
import { modelIsFree } from "@t3tools/shared/modelPricing";
import { knownPaidModels } from "./paidModels.ts";

import { ensureLocalService, localServiceState } from "./localServices.ts";
import { learnedTokenLimit, SHORT_REQUEST_TOKENS } from "./requestShrink.ts";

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
  | "notChat"
  /** T5 Code: its context window or per-minute token cap is smaller than one agent request. */
  | "tooSmall"
  /** T5 Code: cannot call tools, which every agent request needs. */
  | "noTools";

export interface CustomModel {
  readonly id: string;
  readonly name: string;
  readonly state: CustomModelState;
  readonly contextLength?: number | undefined;
  /** Longest answer the API allows, when its listing says. */
  readonly maxOutput?: number | undefined;
  /** Accepts a reasoning effort; only these models get the effort picker. */
  readonly reasoning?: boolean | undefined;
  /** T5 Code: the thinking levels a local model really has, from T5's own gateway. */
  readonly reasoningLevels?: ReadonlyArray<string> | undefined;
  /** T5 Code: makes images instead of chatting; OpenCode offers it to its generate_image tool. */
  readonly output?: "image" | undefined;
  /** T5 Code: the listing says it understands images. */
  readonly vision?: boolean | undefined;
  /** T5 Code: the listing says it calls tools (true) or cannot (false). */
  readonly tools?: boolean | undefined;
  /** T5 Code: a router (FreeLLMAPI auto, fusion, model aliases) that picks a model per request. */
  readonly router?: boolean | undefined;
  /** T5 Code: free per the listing (prices, `:free` ids, free flags); unknown when absent. */
  readonly free?: boolean | undefined;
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
  /** Prepaid balance (DeepSeek `/user/balance`). */
  readonly balance?: { readonly amount: number; readonly currency: string } | null;
  readonly error?: string | undefined;
  /** A local server that is not running: the models are the ones it listed last time. */
  readonly sleeping?: boolean;
  /** Google AI Studio: the Pacific day its models were last test-called. */
  readonly probedOn?: string | undefined;
  /** Cloudflare Workers AI: neurons used today (UTC), from its GraphQL analytics. */
  readonly neuronsToday?: number | null;
}

// T5 Code: the last model list of each API, so pickers show it at once and while a local server
// (LM Studio, FreeLLMAPI) is not running. Model names only, never keys.
const MODEL_CACHE_FILE = NodePath.join(
  process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3-fork"),
  "caches",
  "custom-provider-models.json",
);
let modelCache: Map<string, CustomProviderCheck> | undefined;

function readModelCache(): Map<string, CustomProviderCheck> {
  if (modelCache) return modelCache;
  modelCache = new Map();
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(MODEL_CACHE_FILE, "utf8"));
    if (parsed && typeof parsed === "object") {
      for (const [base, check] of Object.entries(parsed as Record<string, CustomProviderCheck>)) {
        if (check && Array.isArray(check.models)) modelCache.set(base, check);
      }
    }
  } catch {
    // No list saved yet.
  }
  return modelCache;
}

/** An empty listing drops the saved one, so removed models (a deleted local model) disappear. */
function saveModelCache(base: string, check: CustomProviderCheck): void {
  const cache = readModelCache();
  if (check.models.length === 0) {
    if (!cache.delete(base)) return;
  } else {
    cache.set(base, {
      checkedAt: check.checkedAt,
      models: check.models,
      freeOnly: check.freeOnly,
      credits: null,
      usage: null,
      ...(check.probedOn ? { probedOn: check.probedOn } : {}),
    });
  }
  try {
    NodeFS.mkdirSync(NodePath.dirname(MODEL_CACHE_FILE), { recursive: true });
    NodeFS.writeFileSync(MODEL_CACHE_FILE, JSON.stringify(Object.fromEntries(cache), null, 2));
  } catch {
    // The list is only a convenience.
  }
}

/** The models this API listed last time, or undefined when it was never checked. */
export function cachedCustomProviderCheck(baseUrl: string): CustomProviderCheck | undefined {
  const cached = readModelCache().get(normalizeBaseUrl(baseUrl));
  return cached && cached.models.length > 0 ? cached : undefined;
}

export { knownPaidModels };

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
  "orpheus",
  "prompt-guard",
  "llama-guard",
  "nemoguard",
  "content-safety",
  "safety-guard",
  "qwen3guard",
  "shieldgemma",
  "sea-guard",
  "parse-v",
];

/** Models known to take a reasoning effort, for listings that don't say. */
const REASONING_ID =
  /gpt-oss|(^|\/)o[134](-mini|-pro)?($|-)|gpt-5|qwq|qwen3(?!.*instruct)|deepseek-(r1|reasoner)|thinking|reasoning|magistral|glm-(4\.[5-9]|5)|kimi-k[23]|gemini-(2\.5|3)|grok-(3-mini|4)|claude-(opus|sonnet|fable)|nemotron.*(super|ultra|reason)|phi-4-reason|minimax-m|step-[3-9]/i;

/** OpenRouter lists `supported_parameters`; elsewhere the model id decides. */
export function modelReasons(id: string, model: Json): boolean {
  // T5's own gateway names the levels of every local model, none for one that does not think.
  if (Array.isArray(model.reasoning_levels)) return model.reasoning_levels.length > 0;
  if (Array.isArray(model.supported_parameters)) {
    return model.supported_parameters.some(
      (parameter) => parameter === "reasoning" || parameter === "include_reasoning",
    );
  }
  return REASONING_ID.test(id);
}

/** Whether a listed model makes images: its output modalities say so. */
function modelMakesImages(model: Json): boolean {
  const architecture = model.architecture;
  return (
    isObject(architecture) &&
    Array.isArray(architecture.output_modalities) &&
    architecture.output_modalities.includes("image")
  );
}

/** T5 Code: whether a listed model understands images: its input modalities say so. */
export function modelSeesImages(model: Json): boolean {
  const architecture = model.architecture;
  return (
    isObject(architecture) &&
    Array.isArray(architecture.input_modalities) &&
    architecture.input_modalities.includes("image")
  );
}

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

/**
 * Whether the model can call tools, when its listing says: FreeLLMAPI `supports_tools`,
 * OpenRouter-style `supported_parameters`, or a `capabilities` object.
 */
function modelCallsTools(model: Json): boolean | undefined {
  if (typeof model.supports_tools === "boolean") return model.supports_tools;
  if (typeof model.supports_tools === "number") return model.supports_tools === 1;
  if (Array.isArray(model.supported_parameters)) {
    return model.supported_parameters.includes("tools");
  }
  const capabilities = isObject(model.capabilities) ? model.capabilities : undefined;
  if (capabilities) {
    const flag = capabilities.tools ?? capabilities.tool_calling ?? capabilities.function_calling;
    if (typeof flag === "boolean") return flag;
  }
  return undefined;
}

/** Router models that pick one of the listed models for each request. */
const ROUTER_MODEL_IDS = new Set(["auto", "fusion", "free-router", "kilo-auto", "openrouter/auto"]);

/**
 * FreeLLMAPI's routers (`auto`, `fusion`, `auto:<profile>`) and its Claude-name aliases carry no
 * `supported_parameters`; they answer with whichever routed model is free.
 */
function isRouterEntry(id: string, model: Json): boolean {
  if (ROUTER_MODEL_IDS.has(id) || id.startsWith("auto:")) return true;
  return model.owned_by === "freellmapi" && !Array.isArray(model.supported_parameters);
}

/**
 * A router can only answer an agent when a model it routes to is ready and is known to call
 * tools; otherwise it fails with "none of your available models support tools".
 */
function markIdleRouters(models: ReadonlyArray<CustomModel>): ReadonlyArray<CustomModel> {
  const anyAgentModel = models.some(
    (model) => !model.router && model.state === "ready" && model.tools === true,
  );
  const listsTools = models.some((model) => model.tools !== undefined);
  if (anyAgentModel || !listsTools) return models;
  return models.map((model) =>
    model.router && model.state === "ready" ? { ...model, state: "noTools" as const } : model,
  );
}

/**
 * One OpenCode request is about 9,000-12,000 tokens before the chat itself (about 2,500 in the
 * short form the relay falls back to), so a model with less context than this cannot work as an
 * agent. Short playground prompts still work on such models, which is why they seem fine there.
 */
const MIN_AGENT_CONTEXT = 8_192;

/** Models whose per-minute token limit (named by the API once) is too small even for the
 * short form of a request. */
function markLearnedTooSmall(
  base: string,
  models: ReadonlyArray<CustomModel>,
): ReadonlyArray<CustomModel> {
  return models.map((model) => {
    if (model.state !== "ready") return model;
    const limit = learnedTokenLimit(base, model.id);
    return limit !== undefined && limit < SHORT_REQUEST_TOKENS
      ? { ...model, state: "tooSmall" as const }
      : model;
  });
}

/** `https://api.cloudflare.com/client/v4/accounts/<id>` for a Workers AI base URL, else null. */
export function cloudflareAccountBase(base: string): string | null {
  const match = /^(https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[^/]+)\/ai\/v1$/i.exec(
    base.replace(/\/+$/, ""),
  );
  return match?.[1] ?? null;
}

/**
 * Workers AI has no OpenAI-style model list; its model search names the text models, their
 * context window and whether they call functions. Shaped like an OpenAI listing for parseModels.
 */
export function cloudflareListing(body: unknown): unknown {
  const result = isObject(body) && Array.isArray(body.result) ? body.result : [];
  return {
    data: result.flatMap((entry) => {
      if (!isObject(entry) || typeof entry.name !== "string") return [];
      const properties = Array.isArray(entry.properties) ? entry.properties : [];
      const property = (id: string) =>
        properties.find((candidate) => isObject(candidate) && candidate.property_id === id);
      const context = property("context_window");
      const contextLength =
        isObject(context) && Number(context.value) > 0 ? Number(context.value) : undefined;
      const tools = property("function_calling");
      return [
        {
          id: entry.name,
          name: entry.name.replace(/^@cf\//, ""),
          ...(contextLength ? { context_length: contextLength } : {}),
          supported_parameters:
            isObject(tools) && String(tools.value) === "true" ? ["tools"] : ["max_tokens"],
        },
      ];
    }),
  };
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
    const makesImages = modelMakesImages(entry);
    if (state === "ready" && !makesImages && modelCanChat(id, entry) === false) state = "notChat";
    if (state === "ready" && freeOnly && modelIsFree(id, entry) === false) state = "paid";
    if (state === "ready" && !makesImages && modelCallsTools(entry) === false) state = "noTools";
    if (state === "ready" && !makesImages && contextLength !== undefined) {
      if (contextLength < MIN_AGENT_CONTEXT) state = "tooSmall";
    }
    const topProvider = isObject(entry.top_provider) ? entry.top_provider : {};
    const maxOutputValue = [
      entry.max_output_tokens,
      entry.max_completion_tokens,
      topProvider.max_completion_tokens,
    ].find((value) => typeof value === "number" && value > 0);
    const maxOutput = typeof maxOutputValue === "number" ? maxOutputValue : undefined;
    const tools = modelCallsTools(entry);
    const free = modelIsFree(id, entry);
    models.push({
      ...(free === undefined ? {} : { free }),
      id,
      name,
      state,
      ...(tools === undefined ? {} : { tools }),
      ...(isRouterEntry(id, entry) ? { router: true } : {}),
      contextLength,
      maxOutput,
      reasoning: modelReasons(id, entry),
      ...(Array.isArray(entry.reasoning_levels) && entry.reasoning_levels.length > 0
        ? { reasoningLevels: entry.reasoning_levels.filter((level) => typeof level === "string") }
        : {}),
      ...(makesImages ? { output: "image" as const } : {}),
      ...(modelSeesImages(entry) ? { vision: true } : {}),
    });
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
  options: { readonly wake?: boolean } = {},
): Promise<CustomProviderCheck> {
  const base = normalizeBaseUrl(input.baseUrl);
  const checkedAt = new Date().toISOString();
  // T5 Code: a local server that is not running is only started when its model is picked or used
  // (`wake`); background checks show the models it listed last time instead.
  if ((await localServiceState(base)) === "down") {
    if (!options.wake || !(await ensureLocalService(base))) {
      const cached = readModelCache().get(base);
      return {
        checkedAt,
        models: cached?.models ?? [],
        freeOnly: cached?.freeOnly ?? false,
        credits: null,
        usage: null,
        sleeping: true,
      };
    }
  }
  if (isGoogleAiStudio(base)) {
    try {
      const listed = await listGoogleModels(base, input.apiKey, REQUEST_TIMEOUT_MS);
      // Only usable models: models the key cannot call are hidden, tested once a day.
      const today = pacificDay(new Date());
      let models = listed;
      let probedOn: string | undefined;
      if (input.onlyUsableModels && input.apiKey) {
        const cached = readModelCache().get(base);
        const previous = new Map(
          cached?.probedOn === today
            ? cached.models.map((model) => [model.id, model.state] as const)
            : [],
        );
        models = await probeGoogleModels(base, input.apiKey, listed, previous, 20_000);
        probedOn = today;
      }
      models = hideSlowGoogleModels(models);
      const result: CustomProviderCheck = {
        checkedAt,
        models,
        freeOnly: false,
        credits: null,
        usage: null,
        ...(probedOn ? { probedOn } : {}),
      };
      saveModelCache(base, result);
      return result;
    } catch (error) {
      return {
        checkedAt,
        models: readModelCache().get(base)?.models ?? [],
        freeOnly: false,
        credits: null,
        usage: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  let limitHeaders: Record<string, string> = {};
  const cloudflareAccount = cloudflareAccountBase(base);
  const [modelsResult, usageResult] = await Promise.allSettled([
    cloudflareAccount
      ? getJson(
          `${cloudflareAccount}/ai/models/search?task=Text%20Generation&per_page=500`,
          input.apiKey,
        ).then(cloudflareListing)
      : getJson(`${base}/models`, input.apiKey, (headers) => {
          limitHeaders = headers;
        }),
    getJson(`${base}/usage`, input.apiKey),
  ]);
  if (modelsResult.status === "rejected") {
    return {
      checkedAt,
      models: readModelCache().get(base)?.models ?? [],
      freeOnly: false,
      credits: null,
      usage: null,
      error: String(
        modelsResult.reason instanceof Error ? modelsResult.reason.message : modelsResult.reason,
      ),
    };
  }
  let listing = modelsResult.value;
  // T5 Code: new-api gateways such as TokenRouter list models without prices; their public
  // /api/pricing says which are free, and the key's balance says whether paid ones work.
  let newApiFreeOnly: boolean | null = null;
  if (/(^|\.)tokenrouter\.com$/i.test(new URL(base).hostname)) {
    const priced = await newApiPricedListing(base, listing).catch(() => null);
    if (priced) {
      listing = priced;
      newApiFreeOnly = input.apiKey
        ? !(await newApiHasBalance(base, input.apiKey).catch(() => false))
        : true;
    }
  }
  const hasPricing =
    isObject(listing) &&
    Array.isArray(listing.data) &&
    listing.data.some((model) => isObject(model) && isObject(model.pricing));
  let credits: CustomCredits | null = null;
  if (input.apiKey && (isOpenRouter(base) || hasPricing)) {
    credits = await getJson(`${base}/key`, input.apiKey).then(parseCredits, () => null);
  }
  const freeOnly = newApiFreeOnly ?? creditsFreeOnly(credits);
  let balance: { amount: number; currency: string } | null = null;
  if (input.apiKey && /api\.deepseek\.com/i.test(base)) {
    balance = await getJson(`${new URL(base).origin}/user/balance`, input.apiKey).then(
      parseBalance,
      () => null,
    );
  }
  const neuronsToday =
    input.apiKey && cloudflareAccount
      ? await cloudflareNeuronsToday(cloudflareAccount, input.apiKey).catch(() => null)
      : null;
  const usage =
    usageResult.status === "fulfilled" &&
    isObject(usageResult.value) &&
    usageResult.value.object === "usage"
      ? usageResult.value
      : null;
  let parsed = markIdleRouters(parseModels(listing, freeOnly));
  // T5 Code: Cloudflare lists models this account cannot call (deprecated, needing a licence
  // agreement, beta access); one tiny call each, once a day, hides those.
  let probedOn: string | undefined;
  if (cloudflareAccount && input.onlyUsableModels && input.apiKey) {
    const today = new Date().toISOString().slice(0, 10);
    const cached = readModelCache().get(base);
    const previous = new Map(
      cached?.probedOn === today
        ? cached.models.map((model) => [model.id, model.state] as const)
        : [],
    );
    parsed = await probeChatModels(base, input.apiKey, parsed, previous);
    probedOn = today;
  }
  const result: CustomProviderCheck = {
    checkedAt,
    ...(probedOn ? { probedOn } : {}),
    models: markLearnedTooSmall(base, parsed),
    freeOnly,
    credits,
    usage,
    limitHeaders,
    balance,
    ...(neuronsToday === null ? {} : { neuronsToday }),
  };
  saveModelCache(base, result);
  return result;
}

/** One tiny chat call per ready model: models the API refuses become "unavailable". */
async function probeChatModels(
  base: string,
  apiKey: string,
  models: ReadonlyArray<CustomModel>,
  previous: ReadonlyMap<string, CustomModelState>,
): Promise<ReadonlyArray<CustomModel>> {
  const pending = models.filter((model) => model.state === "ready" && !previous.has(model.id));
  const results = new Map(previous);
  let next = 0;
  const worker = async () => {
    while (next < pending.length) {
      const model = pending[next++]!;
      try {
        const response = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model: model.id,
            messages: [{ role: "user", content: "ok" }],
            max_tokens: 1,
          }),
          signal: AbortSignal.timeout(20_000),
        });
        // Rate limits and server trouble pass: the model itself works.
        const refused = response.status >= 400 && response.status < 500 && response.status !== 429;
        results.set(model.id, refused ? "unavailable" : "ready");
        await response.body?.cancel().catch(() => undefined);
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

/** Adds new-api pricing to a model listing: free models get an all-zero price, the rest a price. */
async function newApiPricedListing(base: string, listing: unknown): Promise<unknown> {
  const pricing = await getJson(`${new URL(base).origin}/api/pricing`, undefined);
  if (!isObject(pricing) || !Array.isArray(pricing.data)) return null;
  const free = new Map<string, boolean>();
  for (const entry of pricing.data) {
    if (!isObject(entry) || typeof entry.model_name !== "string") continue;
    free.set(entry.model_name, Number(entry.model_ratio) === 0 && Number(entry.model_price) === 0);
  }
  if (!isObject(listing) || !Array.isArray(listing.data)) return null;
  return {
    ...listing,
    data: listing.data.map((model) =>
      isObject(model) && typeof model.id === "string" && free.has(model.id)
        ? {
            ...model,
            pricing: {
              prompt: free.get(model.id) ? "0" : "1",
              completion: free.get(model.id) ? "0" : "1",
            },
          }
        : model,
    ),
  };
}

/** new-api: the key's remaining quota from the OpenAI billing endpoints, in dollars. */
async function newApiHasBalance(base: string, apiKey: string): Promise<boolean> {
  const origin = new URL(base).origin;
  const subscription = await getJson(`${origin}/v1/dashboard/billing/subscription`, apiKey);
  if (!isObject(subscription)) return false;
  const limit = Number(subscription.hard_limit_usd);
  if (!Number.isFinite(limit)) return false;
  const usage = await getJson(`${origin}/v1/dashboard/billing/usage`, apiKey).catch(() => null);
  const used = isObject(usage) ? Number(usage.total_usage) / 100 : 0;
  return limit - (Number.isFinite(used) ? used : 0) > 0.01;
}

/**
 * Neurons the account used today. Needs the token's Account Analytics read permission; without it
 * Cloudflare answers with an error and the window falls back to request counts.
 */
async function cloudflareNeuronsToday(accountBase: string, apiKey: string): Promise<number | null> {
  const accountTag = accountBase.split("/").at(-1) ?? "";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        query: CLOUDFLARE_NEURONS_QUERY,
        variables: { accountTag, day: new Date().toISOString().slice(0, 10) },
      }),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const groups = (
      ((
        ((body as { data?: unknown }).data as { viewer?: unknown } | undefined)?.viewer as
          | { accounts?: unknown }
          | undefined
      )?.accounts as Array<{ aiInferenceAdaptiveGroups?: unknown }> | undefined) ?? []
    )[0]?.aiInferenceAdaptiveGroups;
    if (!Array.isArray(groups)) return null;
    return groups.reduce((total: number, group) => {
      const sum = isObject(group) && isObject(group.sum) ? Number(group.sum.totalNeurons) : 0;
      return total + (Number.isFinite(sum) ? sum : 0);
    }, 0);
  } finally {
    clearTimeout(timer);
  }
}

const CLOUDFLARE_NEURONS_QUERY = `query ($accountTag: string!, $day: Date!) {
  viewer { accounts(filter: { accountTag: $accountTag }) {
    aiInferenceAdaptiveGroups(filter: { date: $day }, limit: 1000) { sum { totalNeurons } }
  } }
}`;

/**
 * Published free-tier limits of services that report none themselves, measured against what the
 * relay counted. NVIDIA: 40 requests a minute. Cloudflare: 10,000 neurons a day and 300 text
 * requests a minute. Inception: 100M free tokens per key. Gonka Broker: about 1M tokens a month.
 */
const KNOWN_LIMITS: ReadonlyArray<{
  readonly host: RegExp;
  readonly requestsPerMinute?: number;
  readonly neuronsPerDay?: number;
  readonly freeTokens?: number;
  readonly tokensPerMonth?: number;
}> = [
  { host: /(^|\.)integrate\.api\.nvidia\.com$/i, requestsPerMinute: 40 },
  { host: /(^|\.)api\.cloudflare\.com$/i, requestsPerMinute: 300, neuronsPerDay: 10_000 },
  { host: /(^|\.)inceptionlabs\.ai$/i, freeTokens: 100_000_000 },
  { host: /gonka/i, tokensPerMonth: 1_000_000 },
];

function knownLimitWindows(
  host: string,
  relay: CustomRelayUsage | undefined,
  neuronsToday: number | null | undefined,
  now: Date,
): ServerProviderUsageWindow[] {
  const known = KNOWN_LIMITS.find((entry) => entry.host.test(host));
  if (!known) return [];
  const windows: ServerProviderUsageWindow[] = [];
  if (known.neuronsPerDay) {
    const used = neuronsToday ?? null;
    windows.push({
      id: "known-neurons-day",
      kind: "session",
      label: "Free neurons today",
      amountText:
        used === null
          ? `${formatCount(known.neuronsPerDay)} a day (usage needs Account Analytics read)`
          : `${formatCount(Math.round(used))} of ${formatCount(known.neuronsPerDay)} neurons`,
      usedPercent: used === null ? 0 : clampPercent((used / known.neuronsPerDay) * 100),
      ...(used === null ? { uncapped: true } : {}),
      resetsAt: nextUtcMidnight(now),
    });
  }
  if (known.tokensPerMonth) {
    const used = relay?.tokensMonth ?? 0;
    windows.push({
      id: "known-tokens-month",
      kind: "monthly",
      label: "Free tokens this month",
      amountText: `${humanTokens(used)} of ${humanTokens(known.tokensPerMonth)} tokens`,
      usedPercent: clampPercent((used / known.tokensPerMonth) * 100),
    });
  }
  if (known.freeTokens) {
    const used = relay?.tokensMonth ?? 0;
    windows.push({
      id: "known-free-tokens",
      kind: "other",
      label: "Free token grant",
      amountText: `${humanTokens(used)} used this month of ${humanTokens(known.freeTokens)} per key`,
      usedPercent: clampPercent((used / known.freeTokens) * 100),
    });
  }
  if (known.requestsPerMinute) {
    const used = relay?.requestsLastMinute ?? 0;
    windows.push({
      id: "known-rpm",
      kind: "other",
      label: "Requests per minute",
      amountText: `${formatCount(used)} of ${formatCount(known.requestsPerMinute)} in the last minute`,
      usedPercent: clampPercent((used / known.requestsPerMinute) * 100),
    });
  }
  return windows;
}

function parseBalance(body: unknown): { amount: number; currency: string } | null {
  if (!isObject(body) || !Array.isArray(body.balance_infos)) return null;
  const info = body.balance_infos.find(isObject);
  if (!info) return null;
  const amount = Number.parseFloat(String(info.total_balance ?? ""));
  return Number.isFinite(amount)
    ? { amount, currency: typeof info.currency === "string" ? info.currency : "USD" }
    : null;
}

export function usableModels(
  check: CustomProviderCheck,
  onlyUsable: boolean,
  freeOnly = false,
  /** With `freeOnly`, models this API refused for want of payment are hidden. */
  baseUrl?: string,
): ReadonlyArray<CustomModel> {
  const paid = freeOnly && baseUrl ? knownPaidModels(baseUrl) : new Set<string>();
  const listed = check.models.filter((model) => model.state !== "notChat" && !paid.has(model.id));
  // Free models only: a provider without any known free model keeps the models not known to be
  // paid, since hiding everything would only look broken.
  const chat = !freeOnly
    ? listed
    : listed.some((model) => model.free === true)
      ? listed.filter((model) => model.free === true)
      : listed.filter((model) => model.free !== false);
  if (!onlyUsable) return chat;
  const ready = chat.filter((model) => model.state === "ready");
  // A router whose models all cool down at once (FreeLLMAPI right after it starts) still gets
  // its models listed; they become usable again on their own.
  return ready.length > 0
    ? ready
    : chat.filter(
        (model) =>
          model.state !== "needsKey" && model.state !== "tooSmall" && model.state !== "noTools",
      );
}

/** T5 Code: picker slugs of image models, which only OpenCode's generate_image tool uses. */
export function customImageModelSlugs(check: CustomProviderCheck): ReadonlySet<string> {
  return new Set(
    check.models
      .filter((model) => model.output === "image")
      .map((model) => `${CUSTOM_PROVIDER_ID}/${model.id}`),
  );
}

/** What OpenCode's config takes from a model that can change under the same id. */
export const customModelKey = (model: CustomModel): string =>
  [model.id, ...(model.reasoningLevels ?? [])].join(":");

/** OpenCode adds its low, medium and high to every reasoning model; a local one keeps its own. */
export function withOwnThinkingLevels(
  models: ReadonlyArray<ServerProviderModel>,
  check: CustomProviderCheck | undefined,
): ReadonlyArray<ServerProviderModel> {
  if (!check?.models.some((model) => model.reasoningLevels)) return models;
  const levelsOf = new Map(check.models.map((model) => [model.id, model.reasoningLevels]));
  return models.map((model) => {
    const levels = levelsOf.get(model.slug.slice(CUSTOM_PROVIDER_ID.length + 1));
    const descriptors = model.capabilities?.optionDescriptors;
    if (!levels || !descriptors) return model;
    return {
      ...model,
      capabilities: {
        ...model.capabilities,
        optionDescriptors: descriptors.map((descriptor) =>
          descriptor.id === "variant" && descriptor.type === "select"
            ? {
                ...descriptor,
                options: [
                  // First is Default, which leaves the choice to the model.
                  ...descriptor.options.slice(0, 1),
                  ...levels.flatMap(
                    (level) => descriptor.options.find((option) => option.id === level) ?? [],
                  ),
                ],
              }
            : descriptor,
        ),
      },
    };
  });
}

/** OpenCode config that registers the API as the only provider of this instance. */
export function customProviderConfigContent(input: {
  readonly name: string;
  readonly baseUrl: string;
  readonly models: ReadonlyArray<CustomModel>;
  readonly inherited?: string | undefined;
  /** Google AI Studio's native format instead of the OpenAI-compatible one. */
  readonly google?: boolean | undefined;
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
      // OpenCode asks for 32000 output tokens when no limit is set, which many APIs refuse
      // (Cohere: at most 4096), so every model gets a limit the API accepts.
      limit: {
        context: model.contextLength ?? UNKNOWN_CONTEXT,
        output: model.maxOutput ?? (model.contextLength ? 8192 : UNKNOWN_OUTPUT),
      },
      // Without reasoning OpenCode offers no effort levels, so the picker only shows where it works.
      reasoning: model.reasoning === true,
      // OpenCode makes up low, medium and high; a local model may have others, or only off and on.
      ...(model.reasoningLevels
        ? {
            variants: Object.fromEntries([
              ...["low", "medium", "high"].map((level) => [level, { disabled: true }] as const),
              ...model.reasoningLevels.map((level) => [level, { reasoningEffort: level }] as const),
            ]),
          }
        : {}),
      // An image model goes to OpenCode's generate_image tool, never to chat.
      ...(model.output === "image"
        ? { modalities: { input: ["text", "image"], output: ["image"] } }
        : model.vision
          ? { attachment: true, modalities: { input: ["text", "image"], output: ["text"] } }
          : {}),
    };
  }
  const imageModel = input.models.find((model) => model.output === "image");
  const chatModel = input.models.find((model) => model.output !== "image");
  const experimental = isObject(base.experimental) ? base.experimental : {};
  const providers = isObject(base.provider) ? base.provider : {};
  return JSON.stringify({
    ...base,
    provider: {
      ...providers,
      [CUSTOM_PROVIDER_ID]: {
        npm: input.google ? "@ai-sdk/google" : "@ai-sdk/openai-compatible",
        name: input.name,
        options: {
          baseURL: normalizeBaseUrl(input.baseUrl),
          apiKey: `{env:${CUSTOM_PROVIDER_KEY_ENV}}`,
        },
        models,
      },
    },
    enabled_providers: [CUSTOM_PROVIDER_ID],
    ...(chatModel ? { model: `${CUSTOM_PROVIDER_ID}/${chatModel.id}` } : {}),
    ...(imageModel
      ? {
          experimental: {
            ...experimental,
            image_generate: { model: `${CUSTOM_PROVIDER_ID}/${imageModel.id}` },
          },
        }
      : {}),
  });
}

/** Limits for models whose listing names none: small enough for every API seen so far. */
const UNKNOWN_CONTEXT = 32_768;
const UNKNOWN_OUTPUT = 4096;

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
  readonly requestsLastMinute?: number | undefined;
}

function nextUtcMidnight(now: Date): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  ).toISOString();
}

function nextUtcMonth(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

type Period = "minute" | "hour" | "day" | "month";

const PERIOD_WORD: Record<Period, string> = {
  minute: "per minute",
  hour: "per hour",
  day: "per day",
  month: "per month",
};

const PERIOD_MS: Record<"minute" | "hour", number> = { minute: 60_000, hour: 3_600_000 };

const PERIOD_KIND: Record<Period, ServerProviderUsageWindow["kind"]> = {
  minute: "other",
  hour: "session",
  day: "session",
  month: "monthly",
};

function periodFromSuffix(value: string | undefined): Period | undefined {
  if (!value) return undefined;
  if (/^(minute|min|m)$/i.test(value)) return "minute";
  if (/^(hour|h)$/i.test(value)) return "hour";
  if (/^(day|d)$/i.test(value)) return "day";
  if (/^(month|mo)$/i.test(value)) return "month";
  return undefined;
}

/** Without a suffix, the time until the reset tells the window's length. */
function periodFromReset(resetsAt: Date | undefined, seenAt: Date): Period {
  if (!resetsAt) return "minute";
  const seconds = (resetsAt.getTime() - seenAt.getTime()) / 1000;
  if (seconds <= 61) return "minute";
  if (seconds <= 3_601) return "hour";
  return "day";
}

const formatCount = (value: number) => Math.round(value).toLocaleString("en-US");

/**
 * Bars from the rate-limit headers APIs send with their answers:
 * - OpenAI, Groq, Together, Mistral, Cerebras, Cohere, OpenRouter: `x-ratelimit-{limit,remaining,reset}[-requests|-tokens][-minute|-day|...]`
 * - Anthropic: `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-{limit,remaining,reset}`
 * - Cohere trial keys: `x-endpoint-monthly-call-limit` and `x-trial-endpoint-call-{limit,remaining}`
 */
function headerWindows(
  headers: Readonly<Record<string, string>>,
  seenAt: Date,
  now: Date,
  relay: CustomRelayUsage | undefined,
  host: string,
  ownListingCall: boolean,
): ServerProviderUsageWindow[] {
  const windows: ServerProviderUsageWindow[] = [];
  // Groq documents its plain request headers as a daily allowance and tokens per minute.
  const groq = /groq\.com/i.test(host);
  const number = (name: string) => {
    const value = headers[name];
    return value !== undefined && /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : undefined;
  };
  const seen = new Set<string>();
  const push = (input: {
    readonly what: "Requests" | "Tokens" | "Input tokens" | "Output tokens";
    readonly limit: number | undefined;
    readonly remaining: number | undefined;
    readonly reset: string | undefined;
    readonly period: Period | undefined;
  }) => {
    const { limit, remaining } = input;
    if (limit === undefined || limit <= 0 || remaining === undefined) return;
    const headerReset = resetFromHeader(input.reset, seenAt);
    const period = input.period ?? periodFromReset(headerReset, seenAt);
    // T5 Code: without a reset header, a minute or hour window ends one period after the headers
    // were seen, so its bar empties and shows a reset time instead of staying full.
    const resetsAt =
      headerReset ??
      (period === "minute" || period === "hour"
        ? new Date(seenAt.getTime() + PERIOD_MS[period])
        : undefined);
    const label = `${input.what} ${PERIOD_WORD[period]}`;
    if (seen.has(label)) return;
    seen.add(label);
    // A window that has reset since the headers were seen is full again.
    const expired = resetsAt !== undefined && resetsAt.getTime() <= now.getTime();
    // Headers from T5's own model listing count that listing call; it is not the user's request.
    const own = ownListingCall && input.what === "Requests" ? 1 : 0;
    const used = expired ? 0 : Math.max(0, limit - remaining - own);
    windows.push({
      id: `custom-rl-${label.toLowerCase().replace(/\s+/g, "-")}`,
      kind: PERIOD_KIND[period],
      label,
      amountText: `${formatCount(used)} of ${formatCount(limit)} used`,
      usedPercent: clampPercent((used / limit) * 100),
      ...(resetsAt && !expired ? { resetsAt: resetsAt.toISOString() } : {}),
    });
  };
  for (const name of Object.keys(headers)) {
    const match =
      /^x-ratelimit-limit(?:-(requests|tokens|req))?(?:-(minute|min|hour|day|month))?$/.exec(name);
    if (!match) continue;
    const unit = match[1];
    const suffix = match[2];
    const rest = `${unit ? `-${unit}` : ""}${suffix ? `-${suffix}` : ""}`;
    const what = unit === "tokens" ? "Tokens" : "Requests";
    push({
      what,
      limit: number(name),
      remaining: number(`x-ratelimit-remaining${rest}`),
      reset: headers[`x-ratelimit-reset${rest}`],
      period:
        periodFromSuffix(suffix) ??
        (groq && !suffix ? (what === "Requests" ? "day" : "minute") : undefined),
    });
  }
  for (const [kind, what] of [
    ["requests", "Requests"],
    ["tokens", "Tokens"],
    ["input-tokens", "Input tokens"],
    ["output-tokens", "Output tokens"],
  ] as const) {
    push({
      what,
      limit: number(`anthropic-ratelimit-${kind}-limit`),
      remaining: number(`anthropic-ratelimit-${kind}-remaining`),
      reset: headers[`anthropic-ratelimit-${kind}-reset`],
      period: "minute",
    });
  }
  const monthly = number("x-endpoint-monthly-call-limit");
  if (monthly !== undefined && monthly > 0 && relay !== undefined) {
    windows.push({
      id: "custom-monthly-calls",
      kind: "monthly",
      label: "Requests this month",
      amountText: `${formatCount(relay.requestsMonth)} of ${formatCount(monthly)} used`,
      usedPercent: clampPercent((relay.requestsMonth / monthly) * 100),
      resetsAt: nextUtcMonth(now),
    });
  }
  push({
    what: "Requests",
    limit: number("x-trial-endpoint-call-limit"),
    remaining: number("x-trial-endpoint-call-remaining"),
    reset: undefined,
    period: "minute",
  });
  return windows;
}

/** FreeLLMAPI names the services it routes to by short ids. */
const FREELLM_SERVICE_NAMES: Record<string, string> = {
  kilo: "Kilo Code",
  ovh: "OVHcloud",
  groq: "Groq",
  cerebras: "Cerebras",
  gemini: "Google Gemini",
  google: "Google Gemini",
  mistral: "Mistral",
  cohere: "Cohere",
  nvidia: "NVIDIA",
  nim: "NVIDIA",
  openrouter: "OpenRouter",
  github: "GitHub Models",
  cloudflare: "Cloudflare",
  huggingface: "Hugging Face",
  hf: "Hugging Face",
  sambanova: "SambaNova",
  chutes: "Chutes",
  zai: "Z.ai",
  zhipu: "Zhipu AI",
  together: "Together AI",
  deepinfra: "DeepInfra",
  llm7: "LLM7",
  pollinations: "Pollinations",
  scaleway: "Scaleway",
  alibaba: "Alibaba Cloud",
  dashscope: "Alibaba Cloud",
  siliconflow: "SiliconFlow",
  modelscope: "ModelScope",
  hyperbolic: "Hyperbolic",
  novita: "Novita",
  nebius: "Nebius",
  vercel: "Vercel AI Gateway",
  opencode: "OpenCode Zen",
};

function serviceName(raw: string): string {
  const key = raw.trim().toLowerCase();
  const base = key.split(/[\s:/#._-]/)[0] ?? key;
  return FREELLM_SERVICE_NAMES[key] ?? FREELLM_SERVICE_NAMES[base] ?? raw.trim();
}

/** A per-minute window; T5 never shows these, they empty before anyone can read them. */
const isMinuteWindow = (window: ServerProviderUsageWindow) =>
  /minute/i.test(window.id) || /\bper minute\b|\bthis minute\b/i.test(window.label);

const nextUtcMidnightIso = (now: Date) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();

/** Usage bars for a custom provider, in plain words, one "today" row per key when it has several. */
export function customProviderUsageLimits(
  check: CustomProviderCheck,
  relay?: CustomRelayUsage,
  baseUrl = "",
  google?: GoogleUsage,
  keys: ReadonlyArray<{ readonly label: string; readonly stats: CustomRelayUsage }> = [],
): ServerProviderUsageLimits {
  const all = allCustomProviderUsageLimits(check, relay, baseUrl, google);
  const now = new Date(check.checkedAt);
  const keyWindows: ServerProviderUsageWindow[] = keys.map((key, index) => ({
    id: `custom-key-${index}`,
    kind: "session",
    label: `${key.label} today`,
    amountText: `${formatCount(key.stats.requestsToday)} requests · ${humanTokens(key.stats.tokensToday)} tokens`,
    usedPercent: 0,
    uncapped: true,
    resetsAt: nextUtcMidnightIso(now),
  }));
  const windows = [...all.windows.filter((window) => !isMinuteWindow(window)), ...keyWindows];
  if (keyWindows.length === 0 && windows.length === all.windows.length) return all;
  const { unavailable: _unavailable, ...rest } = all;
  return { ...rest, windows };
}

function allCustomProviderUsageLimits(
  check: CustomProviderCheck,
  relay?: CustomRelayUsage,
  baseUrl = "",
  google?: GoogleUsage,
): ServerProviderUsageLimits {
  if (google && isGoogleAiStudio(baseUrl)) {
    return {
      checkedAt: check.checkedAt,
      // The counters are for the model last used; other models show none.
      windows: googleUsageWindows(google, new Date(check.checkedAt)).map((window) =>
        google.model ? { ...window, modelIds: [`${CUSTOM_PROVIDER_ID}/${google.model}`] } : window,
      ),
    };
  }
  const windows: ServerProviderUsageWindow[] = [];
  const now = new Date(check.checkedAt);
  const credits = check.credits;
  if (credits?.freeDaily) {
    const { used, limit } = credits.freeDaily;
    windows.push({
      id: "custom-free-daily",
      kind: "session",
      label: "Free requests today",
      amountText: `${formatCount(used)} of ${formatCount(limit)} used`,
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
      label: "Credit",
      amountText: `$${used.toFixed(2)} of $${credits.limit.toFixed(2)} used`,
      usedPercent: clampPercent((used / credits.limit) * 100),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  if (check.balance) {
    windows.push({
      id: "custom-balance",
      kind: "other",
      label: "Balance",
      amountText: `${check.balance.amount.toFixed(2)} ${check.balance.currency} left`,
      usedPercent: check.balance.amount > 0 ? 0 : 100,
      uncapped: true,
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
      const raw =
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
      const requestText =
        requestCap > 0
          ? `${formatCount(requests)} of ${formatCount(requestCap)} requests`
          : `${formatCount(requests)} requests`;
      const tokenText =
        tokenCap > 0
          ? `${humanTokens(tokens)} of ${humanTokens(tokenCap)} tokens`
          : `${humanTokens(tokens)} tokens`;
      windows.push({
        id: `custom-usage-${index}-${raw}`.slice(0, 120),
        kind: "monthly",
        label: `${serviceName(raw)} this month`,
        amountText: `${requestText} · ${tokenText}`,
        usedPercent: percents.length === 0 ? 0 : clampPercent(Math.max(...percents)),
        ...(percents.length === 0 ? { uncapped: true } : {}),
        ...(resetsAt ? { resetsAt } : {}),
      });
    });
  }
  const headers = { ...check.limitHeaders, ...relay?.headers };
  const seenAt = relay?.headersAt ? new Date(relay.headersAt) : now;
  let host = "";
  try {
    host = baseUrl ? new URL(baseUrl).host : "";
  } catch {
    host = "";
  }
  const ownListingCall = relay?.headers === undefined || Object.keys(relay.headers).length === 0;
  const headerLimits = headerWindows(headers, seenAt, now, relay, host, ownListingCall);
  windows.push(...headerLimits);
  // Services that send no limits of their own get their published limits instead.
  if (!headerLimits.some((window) => window.uncapped !== true)) {
    windows.push(...knownLimitWindows(host, relay, check.neuronsToday, now));
  }
  // Every custom provider shows at least what went through it today.
  if (relay !== undefined && !windows.some((window) => window.kind === "session")) {
    windows.push({
      id: "custom-relay-today",
      kind: "session",
      label: "Used today",
      amountText: `${formatCount(relay.requestsToday)} requests · ${humanTokens(relay.tokensToday)} tokens`,
      usedPercent: 0,
      uncapped: true,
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
