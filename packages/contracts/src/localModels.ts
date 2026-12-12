// T5 Code: local models. T5 finds the local runtimes (Ollama, LM Studio, Bionic, Jan, Strata,
// Magnitude), the models they hold, plans how each model spreads over VRAM (hot), RAM (warm) and
// SSD (cold), estimates its speed, and downloads new ones. Plain chats talk to these models without
// an agent.
import * as Schema from "effect/Schema";

export const LocalRuntimeId = Schema.Literals([
  "t5engine",
  "ollama",
  "lmstudio",
  "bionic",
  "jan",
  "strata",
  "magnitude",
]);
export type LocalRuntimeId = typeof LocalRuntimeId.Type;

export const LocalHardware = Schema.Struct({
  gpuName: Schema.NullOr(Schema.String),
  /** Total video memory in GB, null when no GPU was found. */
  vramGb: Schema.NullOr(Schema.Number),
  ramGb: Schema.Number,
  freeRamGb: Schema.Number,
  /** Free space on the drive that holds the models. */
  freeDiskGb: Schema.NullOr(Schema.Number),
  cpuName: Schema.String,
  cpuCores: Schema.Number,
});
export type LocalHardware = typeof LocalHardware.Type;

/** How a model spreads over the memory tiers: VRAM is hot, RAM warm, SSD cold. */
export const LocalTierPlan = Schema.Struct({
  vramGb: Schema.Number,
  ramGb: Schema.Number,
  ssdGb: Schema.Number,
  /** Where the slowest part of the model sits; it decides the speed. */
  slowest: Schema.Literals(["vram", "ram", "ssd"]),
  /** Estimated generation speed. */
  tokensPerSecond: Schema.Number,
});
export type LocalTierPlan = typeof LocalTierPlan.Type;

export const LocalRuntime = Schema.Struct({
  id: LocalRuntimeId,
  name: Schema.String,
  installed: Schema.Boolean,
  running: Schema.Boolean,
  /** OpenAI-compatible base URL, ending in /v1. */
  baseUrl: Schema.String,
  websiteUrl: Schema.String,
  /** True for runtimes that themselves spread a model over VRAM, RAM and SSD. */
  tiered: Schema.Boolean,
});
export type LocalRuntime = typeof LocalRuntime.Type;

export const LocalModel = Schema.Struct({
  /** The id the runtime's API takes. */
  id: Schema.String,
  name: Schema.String,
  runtime: LocalRuntimeId,
  sizeGb: Schema.Number,
  parameters: Schema.NullOr(Schema.String),
  quantization: Schema.NullOr(Schema.String),
  /** In memory right now. */
  loaded: Schema.Boolean,
  plan: LocalTierPlan,
});
export type LocalModel = typeof LocalModel.Type;

export const LocalCatalogModel = Schema.Struct({
  /** Ollama tag, e.g. qwen3:8b. */
  id: Schema.String,
  name: Schema.String,
  family: Schema.String,
  description: Schema.String,
  sizeGb: Schema.Number,
  parameters: Schema.String,
  tags: Schema.Array(Schema.String),
  recommended: Schema.Boolean,
  installed: Schema.Boolean,
  plan: LocalTierPlan,
  /** Longest context that still fits next to the weights. */
  maxContextTokens: Schema.optional(Schema.Number),
  /** Longest context the model was trained for. */
  nativeContextTokens: Schema.optional(Schema.Number),
  /** Hugging Face repository T5 Engine downloads it from. */
  hfRepo: Schema.optional(Schema.String),
  /** Quantization of the file T5 Engine would download, e.g. Q4_K_M. */
  quant: Schema.optional(Schema.String),
  downloads: Schema.optional(Schema.Number),
});
export type LocalCatalogModel = typeof LocalCatalogModel.Type;

export const LocalDownload = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(["running", "done", "failed"]),
  percent: Schema.Number,
  message: Schema.String,
});
export type LocalDownload = typeof LocalDownload.Type;

/** T5 Engine: T5's own runner (llama.cpp's llama-server) behind one OpenAI-compatible URL. */
export const LocalEngineStatus = Schema.Struct({
  installed: Schema.Boolean,
  enginePath: Schema.NullOr(Schema.String),
  /** Folder for the engine and downloaded models. */
  folder: Schema.String,
  baseUrl: Schema.String,
  loadedModel: Schema.NullOr(Schema.String),
  loading: Schema.Boolean,
  /** How the current (or an example) model is spread over VRAM, RAM and SSD. */
  plan: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
});
export type LocalEngineStatus = typeof LocalEngineStatus.Type;

export const LocalModelsSnapshot = Schema.Struct({
  engine: LocalEngineStatus,
  /** The catalog model that suits this computer best. */
  best: Schema.NullOr(Schema.String),
  hardware: LocalHardware,
  runtimes: Schema.Array(LocalRuntime),
  models: Schema.Array(LocalModel),
  catalog: Schema.Array(LocalCatalogModel),
  downloads: Schema.Array(LocalDownload),
});
export type LocalModelsSnapshot = typeof LocalModelsSnapshot.Type;

export const LocalModelDownloadInput = Schema.Struct({ id: Schema.String });
export const LocalModelSearchInput = Schema.Struct({
  query: Schema.String.check(Schema.isMaxLength(200)),
});
export const LocalModelSearchResult = Schema.Array(LocalCatalogModel);
export const LocalModelActionResult = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.optional(Schema.String),
});
export type LocalModelActionResult = typeof LocalModelActionResult.Type;

export const PlainChatMessage = Schema.Struct({
  role: Schema.Literals(["system", "user", "assistant"]),
  content: Schema.String.check(Schema.isMaxLength(400_000)),
});
export type PlainChatMessage = typeof PlainChatMessage.Type;

/** A chat target: a local runtime's model, or a model of a configured OpenAI-compatible provider. */
export const PlainChatTarget = Schema.Struct({
  baseUrl: Schema.String,
  model: Schema.String,
  /** Provider instance whose stored API key to send; none for local runtimes. */
  providerInstanceId: Schema.optional(Schema.String),
});
export type PlainChatTarget = typeof PlainChatTarget.Type;

export const PlainChatStartInput = Schema.Struct({
  target: PlainChatTarget,
  messages: Schema.Array(PlainChatMessage),
});
export const PlainChatStartResult = Schema.Struct({ jobId: Schema.String });
export const PlainChatPollInput = Schema.Struct({ jobId: Schema.String });
export const PlainChatPollResult = Schema.Struct({
  text: Schema.String,
  done: Schema.Boolean,
  error: Schema.optional(Schema.String),
  tokensPerSecond: Schema.optional(Schema.Number),
});
export type PlainChatPollResult = typeof PlainChatPollResult.Type;
