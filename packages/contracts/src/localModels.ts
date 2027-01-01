// T5 Code: local models. T5 finds the local runtimes (Ollama, LM Studio, Bionic, Jan, Strata,
// Magnitude, KoboldCpp, text-generation-webui, GPT4All, SGLang, Msty), the models they hold, plans how each model spreads over VRAM (hot), RAM (warm) and
// SSD (cold), estimates its speed, and downloads new ones. Plain chats talk to these models without
// an agent.
import * as Schema from "effect/Schema";

export const LocalRuntimeId = Schema.Literals([
  "t5engine",
  "ikllama",
  "openset",
  "basalt",
  "ollama",
  "lmstudio",
  "bionic",
  "jan",
  "strata",
  "magnitude",
  "koboldcpp",
  "textgenwebui",
  "gpt4all",
  "sglang",
  "msty",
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
  /** Whether T5 can install it on this computer; else its website says how. */
  installable: Schema.optional(Schema.Boolean),
  /** T5 uses it by itself for the models that need it, so there is nothing to choose. */
  automatic: Schema.optional(Schema.Boolean),
});
export type LocalRuntime = typeof LocalRuntime.Type;

export const LocalThinkingLevel = Schema.Literals([
  "off",
  "on",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type LocalThinkingLevel = typeof LocalThinkingLevel.Type;

/** The thinking levels a model really has, weakest first; just off and on for a plain switch. */
export const LocalThinking = Schema.Struct({
  levels: Schema.Array(LocalThinkingLevel),
  default: LocalThinkingLevel,
});
export type LocalThinking = typeof LocalThinking.Type;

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
  /** Strata's engine runs this model family. */
  strataSupported: Schema.optional(Schema.Boolean),
  /** T5 can delete it (localModels.download with "delete:<runtime>:<id>"). */
  deletable: Schema.optional(Schema.Boolean),
  /** A speculative-decoding drafter without its model: no chat model, only taking space. */
  draftOnly: Schema.optional(Schema.Boolean),
  /** Whether it understands images; missing when the runtime does not say. */
  vision: Schema.optional(Schema.Boolean),
  /** T5's own engine that runs it: t5engine (llama.cpp), ikllama or openset. */
  engine: Schema.optional(LocalRuntimeId),
  /** The speed in `plan` was measured on this computer, not estimated. */
  measured: Schema.optional(Schema.Boolean),
  /** Missing when the model does not think, or its thinking cannot be chosen. */
  thinking: Schema.optional(LocalThinking),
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
  /** Strata's engine runs this model family. */
  strataSupported: Schema.optional(Schema.Boolean),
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
  /**
   * The runtime behind the T5 Engine provider: "t5engine" (its own llama.cpp), "ikllama" or another
   * runtime's id (strata, magnitude, basalt, ollama, lmstudio, jan). Switching keeps one provider.
   */
  backend: Schema.optional(Schema.String),
});
export type LocalEngineStatus = typeof LocalEngineStatus.Type;

/** What T5's own engine holds in memory right now; cheap enough to ask every few seconds. */
export const LocalEngineLoad = Schema.Struct({
  model: Schema.NullOr(Schema.String),
  loading: Schema.Boolean,
  answering: Schema.Boolean,
  /** Tokens per second by lowercase model id: of the answer being written, else the last one. */
  speeds: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
});
export type LocalEngineLoad = typeof LocalEngineLoad.Type;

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
  /** Images of the message as data URLs, for models with vision. */
  images: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(8_000_000))).check(Schema.isMaxLength(8)),
  ),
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

/** Sampling settings for a chat; each is left to the model's default when missing. */
export const PlainChatOptions = Schema.Struct({
  temperature: Schema.optional(Schema.Number),
  topP: Schema.optional(Schema.Number),
  maxTokens: Schema.optional(Schema.Number),
  /** For reasoning models: low, medium or high; a local model takes the levels it lists. */
  reasoningEffort: Schema.optional(LocalThinkingLevel),
});
export type PlainChatOptions = typeof PlainChatOptions.Type;

export const PlainChatStartInput = Schema.Struct({
  target: PlainChatTarget,
  messages: Schema.Array(PlainChatMessage),
  options: Schema.optional(PlainChatOptions),
});
/** T5 Code: the saved API keys of one provider instance, shown only on request. */
export const ProviderApiKeysRevealInput = Schema.Struct({ providerInstanceId: Schema.String });
export const ProviderApiKeysRevealResult = Schema.Struct({ keys: Schema.Array(Schema.String) });
export type ProviderApiKeysRevealResult = typeof ProviderApiKeysRevealResult.Type;
export const PlainChatStartResult = Schema.Struct({ jobId: Schema.String });
export const PlainChatPollInput = Schema.Struct({ jobId: Schema.String });
export const PlainChatPollResult = Schema.Struct({
  text: Schema.String,
  done: Schema.Boolean,
  error: Schema.optional(Schema.String),
  tokensPerSecond: Schema.optional(Schema.Number),
  /** Tokens of the conversation the model read, from the server's usage block when it sends one. */
  promptTokens: Schema.optional(Schema.Number),
  /** Tokens of the answer so far: exact when the server reports them, else counted from the stream. */
  completionTokens: Schema.optional(Schema.Number),
});
export type PlainChatPollResult = typeof PlainChatPollResult.Type;

/** T5 Code: a `.t5code` backup of settings, API keys and this device's preferences. */
export const SettingsBackupExportInput = Schema.Struct({
  passphrase: Schema.String,
  /** The exporting device's own preferences (local storage), restored on import. */
  clientState: Schema.Record(Schema.String, Schema.String),
});
export const SettingsBackupExportResult = Schema.Struct({
  fileName: Schema.String,
  content: Schema.String,
});
export type SettingsBackupExportResult = typeof SettingsBackupExportResult.Type;
export const SettingsBackupImportInput = Schema.Struct({
  content: Schema.String,
  passphrase: Schema.String,
});
export const SettingsBackupImportResult = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
  clientState: Schema.Record(Schema.String, Schema.String),
  exportedAt: Schema.optional(Schema.String),
});
export type SettingsBackupImportResult = typeof SettingsBackupImportResult.Type;
