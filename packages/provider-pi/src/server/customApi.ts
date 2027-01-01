// T5 Code: a Pi instance can serve one OpenAI-compatible API. Pi (or Oh My Pi) runs with an agent
// dir of its own whose models file names that API; the key only ever lives in the environment.
import type { ResolvedProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import { settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import { isApiKeyFailoverStatus, parseApiKeys } from "@t3tools/shared/apiKeys";
import { modelIsFree } from "@t3tools/shared/modelPricing";
import {
  cachedCustomProviderCheck,
  cloudflareAccountBase,
  cloudflareListing,
  knownPaidModels,
  modelReasons,
  modelSeesImages,
  usableModels,
} from "@t3tools/provider-opencode/server/customProvider";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import type { PiSettings } from "../settings.ts";
import { PI_OWN_DEFAULT_PREFIX, PI_THINKING_LEVELS } from "./modelCapabilities.ts";

export const CUSTOM_API_PROVIDER = "t5custom";
export const CUSTOM_API_KEY_ENV = "T5_CUSTOM_PROVIDER_API_KEY";

const MODEL_LIST_TIMEOUT = "8 seconds";
const EMPTY_LOCAL_LISTING = "The local engine listed no models yet.";

interface CustomApiListing {
  readonly ids: ReadonlyArray<string>;
  readonly details: ReadonlyMap<string, CustomApiModelDetail>;
}

/** Oh My Pi reads `models.yml` and treats `apiKey` as an env var name; Pi reads `models.json`
 * and only interpolates `$NAME`. */
export const isOhMyPiBinary = (binaryPath: string): boolean =>
  /(?:^|[\\/])omp(?:\.exe|\.cmd)?$/i.test(binaryPath.trim());

export const customApiAgentDir = (path: Path.Path, stateDir: string, instanceId: string): string =>
  path.join(stateDir, "pi-custom-api", instanceId);

/** What a listing says about a model beyond its id. */
export interface CustomApiModelDetail {
  readonly reasoning: boolean;
  readonly contextWindow?: number | undefined;
  /** The listing says it understands images; Pi leaves them out for every other model. */
  readonly vision?: boolean | undefined;
  /** The thinking levels T5's gateway read from a local model; `["off", "on"]` for a switch. */
  readonly thinkingLevels?: ReadonlyArray<string> | undefined;
  /** Which of them the model takes when nobody chooses. */
  readonly thinkingDefault?: string | undefined;
}

/**
 * Pi's levels as the model has them: null hides one. Pi knows no "on", so a plain switch is its
 * "high" under that value, which the model picker shows as On. The model's own default is marked in
 * the value, the one field Pi hands back; the gateway reads any unknown word as that default.
 */
function thinkingLevelMap(
  levels: ReadonlyArray<string>,
  own: string | undefined,
): Record<string, string | null> {
  return Object.fromEntries(
    PI_THINKING_LEVELS.map((level) => {
      const value = level === "high" && levels.includes("on") ? "on" : level;
      if (!levels.includes(value)) return [level, null];
      return [level, value === own ? `${PI_OWN_DEFAULT_PREFIX}${value}` : value];
    }),
  );
}

/** A models-file entry. `reasoning` makes Pi request thinking and offer thinking levels. */
export function customApiModelEntry(
  id: string,
  detail?: CustomApiModelDetail,
): {
  readonly id: string;
  readonly reasoning?: true;
  readonly contextWindow?: number;
  readonly input?: ReadonlyArray<"text" | "image">;
  readonly thinkingLevelMap?: Record<string, string | null>;
} {
  const reasoning = detail?.reasoning ?? modelReasons(id, {});
  return {
    id,
    ...(reasoning ? { reasoning: true as const } : {}),
    ...(detail?.contextWindow ? { contextWindow: detail.contextWindow } : {}),
    ...(detail?.vision ? { input: ["text", "image"] as const } : {}),
    ...(reasoning && detail?.thinkingLevels?.length
      ? { thinkingLevelMap: thinkingLevelMap(detail.thinkingLevels, detail.thinkingDefault) }
      : {}),
  };
}

export function customApiModelsFile(input: {
  readonly ohMyPi: boolean;
  readonly baseUrl: string;
  readonly hasKey: boolean;
  readonly modelIds: ReadonlyArray<string>;
  readonly details?: ReadonlyMap<string, CustomApiModelDetail>;
}): { readonly fileName: string; readonly content: string } {
  const provider = {
    baseUrl: input.baseUrl.trim().replace(/\/+$/, ""),
    api: "openai-completions",
    // Local servers need no key, but Pi lists a provider only when it has one.
    apiKey: input.hasKey ? (input.ohMyPi ? CUSTOM_API_KEY_ENV : `$${CUSTOM_API_KEY_ENV}`) : "none",
    // `store` is OpenAI's own field: Google AI Studio and others reject the whole request for it,
    // and behind T5's relay Pi cannot tell those hosts by URL.
    compat: { supportsStore: false },
    models: input.modelIds.map((id) => customApiModelEntry(id, input.details?.get(id))),
  };
  return {
    // JSON is valid YAML, so one rendering serves both.
    fileName: input.ohMyPi ? "models.yml" : "models.json",
    content: `${JSON.stringify({ providers: { [CUSTOM_API_PROVIDER]: provider } }, null, 2)}\n`,
  };
}

/**
 * Model ids from an OpenAI-style `/models` listing (`data`) or a bare `models` array. With
 * `freeOnly`, only the models the listing marks as free; when it marks none (as OpenCode does), the
 * ones it does not mark as paid.
 */
export function parseModelIds(
  listing: unknown,
  freeOnly = false,
  paid: ReadonlySet<string> = new Set(),
): ReadonlyArray<string> {
  if (listing === null || typeof listing !== "object") return [];
  const record = listing as Record<string, unknown>;
  const entries: ReadonlyArray<unknown> = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : [];
  const models = entries.flatMap((entry) =>
    entry !== null &&
    typeof entry === "object" &&
    typeof (entry as { id?: unknown }).id === "string"
      ? [{ id: (entry as { id: string }).id, entry: entry as Record<string, unknown> }]
      : [],
  );
  // Models the API refused for want of payment never count as free.
  const unpaid = freeOnly ? models.filter((model) => !paid.has(model.id)) : models;
  const free = freeOnly
    ? unpaid.filter((model) => modelIsFree(model.id, model.entry) === true)
    : [];
  const notPaid = freeOnly
    ? unpaid.filter((model) => modelIsFree(model.id, model.entry) !== false)
    : unpaid;
  return [...new Set((free.length > 0 ? free : notPaid).map((model) => model.id))];
}

/** All saved keys, one per line; T5's relay sends them in turn. */
export const customApiApiKeys = (config: PiSettings): string =>
  settingsSecretLiteral(config.customProviderApiKey).trim();

/** The first key: what Pi uses directly. */
export const customApiApiKey = (config: PiSettings): string =>
  parseApiKeys(customApiApiKeys(config))[0] ?? "";

/** Google AI Studio speaks its own format through the relay, so Pi calls it directly. */
export const customApiUsesRelay = (baseUrl: string): boolean =>
  baseUrl.trim().length > 0 && !/generativelanguage\.googleapis\.com/i.test(baseUrl);

/** The agent dir and key Pi needs, appended so they win over the instance's own variables. */
export function withCustomApiEnvironment(
  environment: ResolvedProviderInstanceEnvironment,
  agentDir: string,
  apiKey: string,
): ResolvedProviderInstanceEnvironment {
  const own = new Set(["PI_CODING_AGENT_DIR", CUSTOM_API_KEY_ENV]);
  return [
    ...environment.filter((variable) => !own.has(variable.name.toUpperCase())),
    { name: "PI_CODING_AGENT_DIR", value: agentDir, sensitive: false },
    ...(apiKey ? [{ name: CUSTOM_API_KEY_ENV, value: apiKey, sensitive: true }] : []),
  ];
}

/**
 * Cloudflare Workers AI's OpenAI-compatible API lives under `/ai/v1` (`/ai/run` is its native
 * one); Google AI Studio's under `/v1beta/openai`, which also takes the key as a bearer token.
 */
export const normalizeCustomApiBaseUrl = (baseUrl: string): string =>
  baseUrl
    .trim()
    .replace(
      /^(https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[^/]+\/ai)\/run\/?$/i,
      "$1/v1",
    )
    .replace(
      /^(https:\/\/generativelanguage\.googleapis\.com\/v1(?:beta|alpha)?)\/?$/i,
      "$1/openai",
    );

/** Local engines (Ollama, LM Studio, T5's gateway) may start after the first probe. */
export const isLoopbackBaseUrl = (baseUrl: string): boolean =>
  /^https?:\/\/(?:127\.\d+\.\d+\.\d+|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(baseUrl.trim());

/** T5's own gateway to the models on this computer (`T5Engine.ts` owns the port). */
export const isLocalModelsBaseUrl = (baseUrl: string | undefined): boolean =>
  baseUrl !== undefined &&
  isLoopbackBaseUrl(baseUrl) &&
  // The same override the engine reads.
  new URL(baseUrl.trim()).port === (process.env.T5_ENGINE_PORT ?? "11435");

/** The model ids an existing models file names, so a failed listing can keep them. */
function modelsFileModelIds(content: string): ReadonlyArray<string> {
  try {
    const parsed = JSON.parse(content) as {
      providers?: Record<string, { models?: ReadonlyArray<{ id?: unknown }> }>;
    };
    return (parsed.providers?.[CUSTOM_API_PROVIDER]?.models ?? []).flatMap((model) =>
      typeof model?.id === "string" ? [model.id] : [],
    );
  } catch {
    return [];
  }
}

/** The model id of a picker slug of this provider (or of OpenCode's custom provider). */
export const customApiModelId = (slug: string): string | undefined => {
  const match = /^(?:t5custom|t3custom)\/(.+)$/.exec(slug.trim());
  return match?.[1];
};

/** The models file with `modelId` added, or undefined when it has it or is not T5's file. */
function withCustomApiModel(content: string, modelId: string): string | undefined {
  let parsed: { providers?: Record<string, { models?: Array<{ id?: unknown }> }> };
  try {
    parsed = JSON.parse(content) as typeof parsed;
  } catch {
    return undefined;
  }
  const provider = parsed.providers?.[CUSTOM_API_PROVIDER];
  if (provider === undefined) return undefined;
  const models = provider.models ?? [];
  if (models.some((model) => model?.id === modelId)) return undefined;
  provider.models = [...models, customApiModelEntry(modelId)];
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

/**
 * Adds a model to an existing models file when it is missing, so a thread's model works even
 * when the API could not list it (Oh My Pi exits at startup when the file names no model).
 */
export const ensureCustomApiModel = Effect.fn("PiCustomApi.ensureModel")(function* (input: {
  readonly agentDir: string;
  readonly ohMyPi: boolean;
  readonly modelSlug: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const modelId = customApiModelId(input.modelSlug);
  if (modelId === undefined) return false;
  const filePath = path.join(
    input.agentDir,
    customApiModelsFile({ ohMyPi: input.ohMyPi, baseUrl: "", hasKey: false, modelIds: [] })
      .fileName,
  );
  const content = yield* fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
  const next = withCustomApiModel(content, modelId);
  if (next === undefined) return false;
  yield* fileSystem.writeFileString(filePath, next);
  return true;
});

/** The models OpenCode's checker listed for this API last time (it knows Cloudflare's listing). */
const cachedListingModelIds = (baseUrl: string, freeOnly: boolean): ReadonlyArray<string> => {
  const check = cachedCustomProviderCheck(baseUrl);
  return check ? usableModels(check, true, freeOnly, baseUrl).map((model) => model.id) : [];
};

const savedModelIds = (config: PiSettings): ReadonlyArray<string> =>
  config.customModels.map((model) =>
    (typeof model === "string" ? model : model.slug).replace(`${CUSTOM_API_PROVIDER}/`, ""),
  );

// Cohere counts model listings against a monthly quota (1000 on trial keys), which the regular
// provider checks would use up within days.
const METERED_LISTING_HEADER = "x-endpoint-monthly-call-limit";
const METERED_LISTING_TTL_MS = 6 * 60 * 60 * 1000;
const meteredListings = new Map<string, { readonly listing: unknown; readonly until: number }>();

const requestListing = Effect.fn("PiCustomApi.requestListing")(function* (
  url: string,
  apiKey: string,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const now = yield* Clock.currentTimeMillis;
  const cacheKey = `${url}\n${apiKey}`;
  const cached = meteredListings.get(cacheKey);
  if (cached !== undefined && cached.until > now) return cached.listing;
  const request = HttpClientRequest.get(url).pipe(
    HttpClientRequest.acceptJson,
    apiKey ? HttpClientRequest.bearerToken(apiKey) : (unchanged) => unchanged,
  );
  const response = yield* httpClient
    .execute(request)
    .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
  const listing: unknown = yield* response.json;
  if (response.headers[METERED_LISTING_HEADER] !== undefined) {
    meteredListings.set(cacheKey, { listing, until: now + METERED_LISTING_TTL_MS });
  }
  return listing;
}, Effect.timeout(MODEL_LIST_TIMEOUT));

/** The HTTP status behind a failed listing, when the API answered at all. */
const listingFailureStatus = (cause: unknown): number | undefined =>
  HttpClientError.isHttpClientError(cause) ? cause.response?.status : undefined;

const fetchModelIds = Effect.fn("PiCustomApi.fetchModelIds")(function* (
  baseUrl: string,
  apiKeys: ReadonlyArray<string>,
  freeOnly: boolean,
) {
  const base = baseUrl.trim().replace(/\/+$/, "");
  // Workers AI has no OpenAI-style `/models` listing; its model search names the text models.
  const cloudflare = cloudflareAccountBase(base);
  const url = cloudflare
    ? `${cloudflare}/ai/models/search?task=Text%20Generation&per_page=500`
    : `${base}/models`;
  const [firstKey = "", ...otherKeys] = apiKeys;
  // A key that is out of quota or refused must not hide the models the other keys can list.
  const listing = yield* otherKeys.reduce(
    (attempt, key) =>
      attempt.pipe(
        Effect.catchIf(
          (cause) => isApiKeyFailoverStatus(listingFailureStatus(cause) ?? 0),
          () => requestListing(url, key),
        ),
      ),
    requestListing(url, firstKey),
  );
  const raw = cloudflare ? cloudflareListing(listing) : listing;
  const google = /generativelanguage\.googleapis\.com/i.test(baseUrl);
  // Google's OpenAI-compatible listing names models `models/<id>`; chat calls take the bare id.
  const bare = (id: string) => (google ? id.replace(/^models\//, "") : id);
  const ids = parseModelIds(raw, freeOnly, knownPaidModels(baseUrl)).map(bare);
  return { ids, details: parseModelDetails(raw, bare) };
});

const USABLE_MODELS_FILE = "usable-models.json";
const MODEL_TEST_TIMEOUT = "20 seconds";

interface UsableModelsCache {
  readonly baseUrl: string;
  /** Per model id, the UTC day of its last clear answer and whether the API took the call. */
  readonly models: Record<string, { readonly day: string; readonly usable: boolean }>;
}

function parseUsableModelsCache(content: string, baseUrl: string): UsableModelsCache["models"] {
  try {
    const parsed = JSON.parse(content) as Partial<UsableModelsCache> | null;
    return parsed?.baseUrl === baseUrl && parsed.models ? parsed.models : {};
  } catch {
    return {};
  }
}

const usableModelsFile = (cache: UsableModelsCache): string =>
  `${JSON.stringify(cache, null, 2)}\n`;

/** One tiny call shaped like Pi's own, with a tool: true or false when the API's answer is clear. */
const testModel = Effect.fn("PiCustomApi.testModel")(function* (
  base: string,
  apiKey: string,
  model: string,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const response = yield* httpClient.execute(
    HttpClientRequest.post(`${base}/chat/completions`).pipe(
      HttpClientRequest.bearerToken(apiKey),
      HttpClientRequest.bodyJsonUnsafe({
        model,
        messages: [{ role: "user", content: "ok" }],
        max_tokens: 1,
        tools: [
          {
            type: "function",
            function: {
              name: "read",
              description: "Read a file",
              parameters: {
                type: "object",
                properties: { path: { type: "string" } },
                required: ["path"],
              },
            },
          },
        ],
      }),
    ),
  );
  yield* Effect.ignore(response.text);
  if (response.status < 300) return true;
  // A bad key, a used-up daily allowance and server trouble say nothing about the model.
  return [400, 402, 403, 404, 405, 410, 422].includes(response.status) ? false : undefined;
}, Effect.timeout(MODEL_TEST_TIMEOUT));

/**
 * Cloudflare's model search also names models this account cannot call: not on the Workers Free
 * plan, needing a licence or beta access, not made for chat, or without tools. Nothing in the
 * listing says so, so each model is tried once a day and the refused ones are left out. Without a
 * clear answer the last one counts; a model never answered for stays listed.
 */
const withoutRefusedModels = Effect.fn("PiCustomApi.withoutRefusedModels")(function* (input: {
  readonly agentDir: string;
  readonly baseUrl: string;
  readonly apiKeys: ReadonlyArray<string>;
  readonly ids: ReadonlyArray<string>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = input.baseUrl.trim().replace(/\/+$/, "");
  const filePath = path.join(input.agentDir, USABLE_MODELS_FILE);
  const known = parseUsableModelsCache(
    yield* fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => "")),
    base,
  );
  const day = DateTime.formatIso(yield* DateTime.now).slice(0, 10);
  const tested = yield* Effect.forEach(
    input.ids.filter((id) => known[id]?.day !== day),
    Effect.fnUntraced(function* (id) {
      let usable: boolean | undefined;
      // The relay moves on to the next key when one is refused, so any key will do.
      for (const key of input.apiKeys) {
        const answer = yield* testModel(base, key, id).pipe(Effect.orElseSucceed(() => undefined));
        usable = answer ?? usable;
        if (usable) break;
      }
      return { id, usable };
    }),
    { concurrency: 6 },
  );
  const models = { ...known };
  for (const { id, usable } of tested) {
    if (usable !== undefined) models[id] = { day, usable };
  }
  if (tested.some(({ usable }) => usable !== undefined)) {
    const cache: UsableModelsCache = { baseUrl: base, models };
    yield* fileSystem
      .makeDirectory(input.agentDir, { recursive: true })
      .pipe(
        Effect.andThen(fileSystem.writeFileString(filePath, usableModelsFile(cache))),
        Effect.ignore,
      );
  }
  return input.ids.filter((id) => models[id]?.usable !== false);
});

/** Reasoning and context window per model id, from the listing's own fields where it has them. */
export function parseModelDetails(
  listing: unknown,
  bare: (id: string) => string = (id) => id,
): ReadonlyMap<string, CustomApiModelDetail> {
  const details = new Map<string, CustomApiModelDetail>();
  if (listing === null || typeof listing !== "object") return details;
  const record = listing as Record<string, unknown>;
  const entries: ReadonlyArray<unknown> = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : [];
  for (const entry of entries) {
    if (entry === null || typeof entry !== "object") continue;
    const fields = entry as Record<string, unknown>;
    if (typeof fields.id !== "string") continue;
    const id = bare(fields.id);
    const context = [fields.context_length, fields.context_window, fields.max_model_len].find(
      (value): value is number => typeof value === "number" && value > 0,
    );
    details.set(id, {
      reasoning: modelReasons(id, fields),
      ...(context === undefined ? {} : { contextWindow: context }),
      ...(modelSeesImages(fields) ? { vision: true } : {}),
      ...(Array.isArray(fields.reasoning_levels) && fields.reasoning_levels.length > 0
        ? { thinkingLevels: fields.reasoning_levels.filter((level) => typeof level === "string") }
        : {}),
      ...(typeof fields.reasoning_default === "string"
        ? { thinkingDefault: fields.reasoning_default }
        : {}),
    });
  }
  return details;
}

/** What to tell the user when the API did not hand out its model list. */
export function describeListingFailure(baseUrl: string, status: number | undefined): string {
  if (status === undefined) return `${baseUrl} could not be reached. Check the URL, then refresh.`;
  const answer = `${baseUrl} answered with HTTP ${status}`;
  if (status === 401 || status === 403) return `${answer}. Check the API key, then refresh.`;
  if (status === 429) return `${answer}: the API key's request limit is used up.`;
  if (status >= 500) return `${answer}: the service is down or was shut off by its operator.`;
  return `${answer} instead of its models. Check the URL, then refresh.`;
}

/**
 * Lists the API's models and writes the models file. When the API cannot be reached the last
 * file stays; without one, the instance's custom models are written so Pi still starts.
 * Returns why the listing failed, or undefined when the API answered it.
 */
export const syncCustomApiModels = Effect.fn("PiCustomApi.syncModels")(function* (input: {
  readonly agentDir: string;
  readonly config: PiSettings;
  /** Where Pi sends its calls: T5's loopback relay when there is one. */
  readonly modelsBaseUrl?: string;
  /** The URL as saved, under which OpenCode's checker keeps its last listing. */
  readonly savedBaseUrl?: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const apiKey = customApiApiKey(input.config);
  const ohMyPi = isOhMyPiBinary(input.config.binaryPath);
  const loopback = isLoopbackBaseUrl(input.config.customProviderBaseUrl);
  // Undefined when the API could not be read; an empty list when it lists nothing usable (no
  // free models with free-only), which must not bring back an older list.
  let listingFailure: string | undefined;
  const listing = yield* fetchModelIds(
    input.config.customProviderBaseUrl,
    parseApiKeys(customApiApiKeys(input.config)),
    input.config.freeModelsOnly,
  ).pipe(
    Effect.filterOrFail(
      ({ ids }) => ids.length > 0 || !loopback,
      () => new Error(EMPTY_LOCAL_LISTING),
    ),
    Effect.retry({ times: loopback ? 3 : 0, schedule: Schedule.spaced("1500 millis") }),
    Effect.map((result): CustomApiListing | undefined => result),
    Effect.flatMap((result) => {
      const baseUrl = input.config.customProviderBaseUrl;
      const apiKeys = parseApiKeys(customApiApiKeys(input.config));
      return result && apiKeys.length > 0 && cloudflareAccountBase(baseUrl.trim())
        ? withoutRefusedModels({
            agentDir: input.agentDir,
            baseUrl,
            apiKeys,
            ids: result.ids,
          }).pipe(Effect.map((ids): CustomApiListing | undefined => ({ ...result, ids })))
        : Effect.succeed(result);
    }),
    Effect.catch((cause) =>
      cause instanceof Error && cause.message === EMPTY_LOCAL_LISTING
        ? Effect.succeed<CustomApiListing | undefined>({ ids: [], details: new Map() })
        : Effect.logWarning("Could not list the custom API's models", { cause }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                listingFailure = describeListingFailure(
                  input.savedBaseUrl ?? input.config.customProviderBaseUrl,
                  listingFailureStatus(cause),
                );
              }),
            ),
            Effect.as<CustomApiListing | undefined>(undefined),
          ),
    ),
  );
  const listed = listing?.ids;
  const filePath = path.join(
    input.agentDir,
    customApiModelsFile({ ohMyPi, baseUrl: "", hasKey: false, modelIds: [] }).fileName,
  );
  // An earlier empty listing must not pin an empty models file forever, and the relay's port
  // changes per start, so a kept file is rewritten with its models and the current address.
  const existing =
    listed !== undefined
      ? []
      : modelsFileModelIds(
          yield* fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => "")),
        );
  // A rate-limited or failed listing (Cohere 429, a local server not up yet) falls back to the
  // last good list: Oh My Pi refuses to start with a models file that names no model.
  const cached =
    listed !== undefined || existing.length > 0
      ? []
      : cachedListingModelIds(
          input.savedBaseUrl ?? input.config.customProviderBaseUrl,
          input.config.freeModelsOnly,
        );
  const file = customApiModelsFile({
    ohMyPi,
    baseUrl: input.modelsBaseUrl ?? input.config.customProviderBaseUrl,
    hasKey: apiKey.length > 0,
    ...(listing ? { details: listing.details } : {}),
    modelIds:
      listed ?? [existing, cached].find((ids) => ids.length > 0) ?? savedModelIds(input.config),
  });
  yield* fileSystem.makeDirectory(input.agentDir, { recursive: true });
  yield* fileSystem.writeFileString(filePath, file.content);
  return listingFailure;
});
