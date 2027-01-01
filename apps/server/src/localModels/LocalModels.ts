// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-timers -- Local model runtimes are plain Node: files, processes, HTTP and timers outside Effect.
// T5 Code: local models. Finds the local runtimes (Ollama, LM Studio, Bionic, Jan, Strata,
// Magnitude), the models they hold, and plans for each model how it spreads over the memory tiers:
// VRAM (hot), RAM (warm) and SSD (cold). The speed estimate follows from how many bytes a token reads
// from each tier. Strata (MIT) and Magnitude (Apache-2.0) do that tiering themselves for large and
// mixture-of-experts models; T5 talks to them over their OpenAI-compatible APIs and uses no code of
// theirs. Downloads go through Ollama. Plain chats send messages straight to a model, no agent.
import {
  basaltDir,
  canInstallRuntime,
  installRuntime,
  launchRuntime,
  strataModelNames,
} from "./Runtimes.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  LocalCatalogModel,
  LocalDownload,
  LocalHardware,
  LocalModel,
  LocalModelActionResult,
  LocalModelsSnapshot,
  LocalRuntime,
  LocalRuntimeId,
  LocalTierPlan,
  PlainChatMessage,
  PlainChatOptions,
  PlainChatPollResult,
  PlainChatTarget,
} from "@t3tools/contracts/localModels";
import { isApiKeyFailoverStatus, parseApiKeys } from "@t3tools/shared/apiKeys";
import { upstreamCustomModelId } from "@t3tools/shared/customModelSlug";
import { ensureLocalService } from "@t3tools/provider-opencode/server/localServices";
import { relayRouteUrl } from "@t3tools/provider-opencode/server/usageRelay";
import * as Effect from "effect/Effect";

import {
  downloadRepoFile,
  localFolderFor,
  pickFile,
  repoFiles,
  searchHub,
  searchRepos,
  type HfRepo,
} from "./HuggingFace.ts";
import { readAmdGpus } from "./AmdGpu.ts";
import {
  ENGINE_BASE_URL,
  AICORE_SOURCE,
  cpuEngineInstalled,
  engineDraftFiles,
  engineIdFor,
  engineModels,
  invalidateEngineModels,
  modelsDir,
  engineLoad,
  engineStatus,
  gatewayAlive,
  installEngine,
  readGguf,
  setBackendLauncher,
  setBackendModelHint,
  llamaInstalled,
  measuredTokensPerSecond,
  modelMemoryBytes,
  setEngineBackend,
  setOwnEngine,
  setEngineHardwareSource,
  setT5Root,
  startEngineGateway,
  unloadEngine,
} from "./T5Engine.ts";
import { readThinking } from "./ThinkingLevels.ts";

const GB = 1024 ** 3;
const home = NodeOS.homedir();
const localAppData = process.env.LOCALAPPDATA ?? NodePath.join(home, "AppData", "Local");
const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";

// ── Hardware ──────────────────────────────────────────────────────────────────────────────────

interface Gpu {
  readonly name: string | null;
  readonly vramGb: number | null;
}

let gpuCache: Gpu | undefined;

function readGpu(): Gpu {
  if (gpuCache) return gpuCache;
  try {
    const out = NodeChildProcess.execFileSync(
      "nvidia-smi",
      ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
      { encoding: "utf8", timeout: 4000, windowsHide: true },
    );
    const [first] = out.trim().split(/\r?\n/);
    const [name, mib] = (first ?? "").split(",").map((part) => part.trim());
    const vram = Number(mib);
    gpuCache = {
      name: name || null,
      vramGb: Number.isFinite(vram) && vram > 0 ? round1(vram / 1024) : null,
    };
  } catch {
    const amd = readAmdGpus()[0];
    gpuCache = {
      name: amd?.name ?? null,
      vramGb: amd ? round1(amd.memoryTotalBytes / GB) : null,
    };
  }
  return gpuCache;
}

function freeDiskGb(path: string): number | null {
  try {
    const stats = NodeFS.statfsSync(path);
    return round1((stats.bavail * stats.bsize) / GB);
  } catch {
    return null;
  }
}

function readHardware(): LocalHardware {
  const gpu = readGpu();
  const cpus = NodeOS.cpus();
  return {
    gpuName: gpu.name,
    vramGb: gpu.vramGb,
    ramGb: round1(NodeOS.totalmem() / GB),
    freeRamGb: round1(NodeOS.freemem() / GB),
    freeDiskGb: freeDiskGb(home),
    cpuName: cpus[0]?.model.trim() ?? "CPU",
    cpuCores: cpus.length,
  };
}

// ── Tier plan and speed ───────────────────────────────────────────────────────────────────────

// Rough read speeds per tier in GB/s. A token reads the active weights once.
const DEFAULT_VRAM_BANDWIDTH = 400;
const VRAM_BANDWIDTH_BY_GPU: ReadonlyArray<readonly [RegExp, number]> = [
  [/5090/, 1790],
  [/4090/, 1000],
  [/5080/, 960],
  [/3090/, 930],
  [/5070 ti/i, 900],
  [/3080/, 760],
  [/4080/, 720],
  [/5070/, 670],
  [/4070/, 500],
  [/3070/, 450],
  [/5060/, 450],
  [/3060/, 360],
  [/4060 ti/i, 288],
  [/4060/, 272],
];

function vramBandwidth(gpuName: string | null): number {
  if (!gpuName) return DEFAULT_VRAM_BANDWIDTH;
  return (
    VRAM_BANDWIDTH_BY_GPU.find(([pattern]) => pattern.test(gpuName))?.[1] ?? DEFAULT_VRAM_BANDWIDTH
  );
}
const RAM_BANDWIDTH = 45;
const SSD_BANDWIDTH = 3;

/** Active share of the weights per token: mixture-of-experts tags like 30b-a3b read only 3B. */
function activeShare(id: string): number {
  const match = /(\d+(?:\.\d+)?)b[-_:]?a(\d+(?:\.\d+)?)b/i.exec(id);
  if (match) {
    const total = Number(match[1]);
    const active = Number(match[2]);
    if (total > 0 && active > 0 && active < total) return active / total;
  }
  if (/gpt-oss[:-]?120b/i.test(id)) return 5.1 / 117;
  if (/gpt-oss/i.test(id)) return 3.6 / 21;
  return 1;
}

export function planTiers(sizeGb: number, hardware: LocalHardware, id: string): LocalTierPlan {
  // Room for the context cache and the system.
  const vramFree = Math.max(0, (hardware.vramGb ?? 0) - 1.5);
  const ramFree = Math.max(0, hardware.ramGb * 0.6);
  const vramGb = Math.min(sizeGb, vramFree);
  const ramGb = Math.min(sizeGb - vramGb, ramFree);
  const ssdGb = Math.max(0, sizeGb - vramGb - ramGb);
  const share = activeShare(id);
  const seconds =
    share *
    (vramGb / vramBandwidth(hardware.gpuName) + ramGb / RAM_BANDWIDTH + ssdGb / SSD_BANDWIDTH);
  const tokensPerSecond = seconds > 0 ? Math.min(250, round1(1 / seconds)) : 0;
  return {
    vramGb: round1(vramGb),
    ramGb: round1(ramGb),
    ssdGb: round1(ssdGb),
    slowest: ssdGb > 0.05 ? "ssd" : ramGb > 0.05 ? "ram" : "vram",
    tokensPerSecond,
  };
}

// ── Runtimes ──────────────────────────────────────────────────────────────────────────────────

interface RuntimeSpec {
  readonly id: LocalRuntimeId;
  readonly name: string;
  readonly origin: string;
  readonly websiteUrl: string;
  readonly tiered: boolean;
  readonly installPaths: ReadonlyArray<string>;
  /** How its model list is read; Msty embeds Ollama. OpenAI-compatible by default. */
  readonly protocol?: "ollama" | "openai";
}

const RUNTIMES: ReadonlyArray<RuntimeSpec> = [
  {
    id: "ollama",
    name: "Ollama",
    origin: "http://127.0.0.1:11434",
    websiteUrl: "https://ollama.com",
    tiered: false,
    installPaths: [
      NodePath.join(localAppData, "Programs", "Ollama", "ollama.exe"),
      "/usr/local/bin/ollama",
      "/usr/bin/ollama",
      "/Applications/Ollama.app",
    ],
  },
  {
    id: "lmstudio",
    name: "LM Studio",
    origin: "http://127.0.0.1:1234",
    websiteUrl: "https://lmstudio.ai",
    tiered: false,
    installPaths: [
      NodePath.join(home, ".lmstudio", "bin", "lms.exe"),
      NodePath.join(home, ".lmstudio", "bin", "lms"),
      NodePath.join(localAppData, "Programs", "LM Studio", "LM Studio.exe"),
    ],
  },
  {
    id: "bionic",
    name: "LM Studio Bionic",
    origin: "http://127.0.0.1:1234",
    websiteUrl: "https://lmstudio.ai",
    tiered: false,
    installPaths: [NodePath.join(localAppData, "Programs", "Bionic")],
  },
  {
    id: "jan",
    name: "Jan",
    origin: "http://127.0.0.1:1337",
    websiteUrl: "https://jan.ai",
    tiered: false,
    installPaths: [NodePath.join(localAppData, "Programs", "jan"), NodePath.join(home, "jan")],
  },
  {
    id: "strata",
    name: "Strata",
    origin: "http://127.0.0.1:8080",
    websiteUrl: "https://github.com/Niko1221/Strata",
    tiered: true,
    installPaths: [
      NodePath.join(localAppData, "Strata", "install"),
      NodePath.join(home, ".local", "share", "strata", "install"),
    ],
  },
  {
    id: "basalt",
    name: "Basalt",
    // Basalt's default is 8080, which Strata also uses; T5 starts Basalt on 8090.
    origin: "http://127.0.0.1:8090",
    websiteUrl: "https://github.com/jesdga95/basalt",
    tiered: true,
    installPaths: [basaltDir()],
  },
  {
    id: "magnitude",
    name: "Magnitude",
    origin: process.env.T5_MAGNITUDE_URL?.replace(/\/v1\/?$/, "") ?? "http://127.0.0.1:8000",
    websiteUrl: "https://github.com/magnitudedev/magnitude",
    tiered: true,
    installPaths: [
      NodePath.join(localAppData, "Programs", "Magnitude"),
      NodePath.join(programFiles, "Magnitude"),
      NodePath.join(home, ".magnitude"),
    ],
  },
  {
    id: "koboldcpp",
    name: "KoboldCpp",
    origin: "http://127.0.0.1:5001",
    websiteUrl: "https://github.com/LostRuins/koboldcpp",
    tiered: false,
    installPaths: [
      NodePath.join(localAppData, "Programs", "koboldcpp"),
      NodePath.join(home, "koboldcpp"),
      "/usr/local/bin/koboldcpp",
    ],
  },
  {
    id: "textgenwebui",
    name: "text-generation-webui",
    // Its OpenAI API listens on 5000 when started with --api.
    origin: "http://127.0.0.1:5000",
    websiteUrl: "https://github.com/oobabooga/text-generation-webui",
    tiered: false,
    installPaths: [
      NodePath.join(home, "text-generation-webui"),
      NodePath.join(home, "text-generation-webui-main"),
    ],
  },
  {
    id: "gpt4all",
    name: "GPT4All",
    // GPT4All's local API server, switched on in its settings.
    origin: "http://127.0.0.1:4891",
    websiteUrl: "https://www.nomic.ai/gpt4all",
    tiered: false,
    installPaths: [
      NodePath.join(home, "gpt4all"),
      NodePath.join(localAppData, "nomic.ai", "GPT4All"),
      "/Applications/GPT4All.app",
    ],
  },
  {
    id: "sglang",
    name: "SGLang",
    origin: "http://127.0.0.1:30000",
    websiteUrl: "https://github.com/sgl-project/sglang",
    tiered: false,
    installPaths: [],
  },
  {
    id: "msty",
    name: "Msty",
    origin: "http://127.0.0.1:10000",
    websiteUrl: "https://msty.app",
    tiered: false,
    protocol: "ollama",
    installPaths: [NodePath.join(localAppData, "Programs", "Msty"), "/Applications/Msty.app"],
  },
];

// T5 Engine on another runtime: that runtime starts by itself when a chat needs it.
setBackendLauncher((id, origin) =>
  launchRuntime(id, origin, RUNTIMES.find((runtime) => runtime.id === id)?.installPaths ?? []),
);
setBackendModelHint((id) =>
  id === "strata"
    ? strataModelNames(RUNTIMES.find((runtime) => runtime.id === id)?.installPaths ?? [])
    : [],
);

async function getJson(url: string, timeoutMs = 1500): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return undefined;
    return (await response.json()) as unknown;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function list(value: unknown): ReadonlyArray<unknown> {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

interface RawModel {
  readonly id: string;
  readonly name: string;
  readonly sizeBytes: number | null;
  readonly parameters: string | null;
  readonly quantization: string | null;
  readonly loaded: boolean;
}

async function ollamaModels(origin: string): Promise<ReadonlyArray<RawModel> | undefined> {
  const tags = await getJson(`${origin}/api/tags`);
  if (tags === undefined) return undefined;
  const loaded = new Set(
    list(record(await getJson(`${origin}/api/ps`)).models).flatMap((entry) => {
      const name = str(record(entry).name);
      return name ? [name] : [];
    }),
  );
  return list(record(tags).models).flatMap((entry) => {
    const model = record(entry);
    const id = str(model.name) ?? str(model.model);
    if (!id) return [];
    const details = record(model.details);
    return [
      {
        id,
        name: id,
        sizeBytes: num(model.size),
        parameters: str(details.parameter_size),
        quantization: str(details.quantization_level),
        loaded: loaded.has(id),
      },
    ];
  });
}

async function openAiModels(origin: string): Promise<ReadonlyArray<RawModel> | undefined> {
  // LM Studio's own API says which models are loaded and how big they are.
  const native = await getJson(`${origin}/api/v0/models`);
  if (native !== undefined) {
    return list(record(native).data).flatMap((entry) => {
      const model = record(entry);
      const id = str(model.id);
      if (!id || str(model.type) === "embeddings") return [];
      return [
        {
          id,
          name: id,
          sizeBytes: num(model.size_bytes) ?? num(model.size),
          parameters: str(model.params) ?? str(model.arch),
          quantization: str(model.quantization),
          loaded: str(model.state) === "loaded",
        },
      ];
    });
  }
  const models = await getJson(`${origin}/v1/models`);
  if (models === undefined) return undefined;
  return list(record(models).data).flatMap((entry) => {
    const id = str(record(entry).id);
    return id
      ? [{ id, name: id, sizeBytes: null, parameters: null, quantization: null, loaded: true }]
      : [];
  });
}

/** Model files a runtime keeps on disk, for runtimes that are installed but not running. */
function modelFilesIn(root: string, depth = 4): ReadonlyArray<RawModel> {
  const found: RawModel[] = [];
  const walk = (dir: string, level: number) => {
    if (level > depth || found.length > 200) return;
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(path, level + 1);
      else if (/\.(gguf|strata)$/i.test(entry.name) && !/mmproj/i.test(entry.name)) {
        let size: number | null = null;
        try {
          size = NodeFS.statSync(path).size;
        } catch {}
        const name = entry.name.replace(/\.(gguf|strata)$/i, "");
        found.push({
          id: name,
          name,
          sizeBytes: size,
          parameters: /(\d+(?:\.\d+)?)b/i.exec(name)?.[0]?.toUpperCase() ?? null,
          quantization: /(q\d[_a-z0-9]*|iq\d[_a-z0-9]*|f16|bf16)/i.exec(name)?.[0] ?? null,
          loaded: false,
        });
      }
    }
  };
  walk(root, 0);
  return found;
}

const MODEL_FOLDERS: Partial<Record<LocalRuntimeId, ReadonlyArray<string>>> = {
  lmstudio: [
    NodePath.join(home, ".lmstudio", "models"),
    NodePath.join(home, ".cache", "lm-studio", "models"),
  ],
  strata: [
    NodePath.join(localAppData, "Strata", "install"),
    NodePath.join(home, ".local", "share", "strata", "install"),
  ],
  jan: [NodePath.join(home, "jan", "models")],
};

/** Strata's data folder (its models live in <data>/models), from the desktop app's settings. */
function strataDataDirs(): ReadonlyArray<string> {
  const dirs = [NodePath.join(home, "Documents", "Strata")];
  try {
    const settings = record(
      JSON.parse(
        NodeFS.readFileSync(NodePath.join(localAppData, "Strata", "app-settings.json"), "utf8"),
      ),
    );
    const dataDir = str(settings.data_dir);
    if (dataDir) dirs.unshift(dataDir);
  } catch {}
  return [...new Set(dirs)];
}

/**
 * Models Strata has set up: each run config (install/strata-<model>.json) names its weights, and
 * a model whose file was deleted is left out. Files in Strata's models folder are added too.
 */
function strataInstalledModels(): ReadonlyArray<RawModel> {
  const found = new Map<string, RawModel>();
  for (const folder of MODEL_FOLDERS.strata ?? []) {
    let names: string[] = [];
    try {
      names = NodeFS.readdirSync(folder).filter((name) => /^strata-.+\.json$/i.test(name));
    } catch {}
    for (const name of names) {
      try {
        const config = record(JSON.parse(NodeFS.readFileSync(NodePath.join(folder, name), "utf8")));
        const weights = list(config.args).find(
          (arg): arg is string => typeof arg === "string" && /\.(gguf|strata)$/i.test(arg),
        );
        if (!weights || !NodeFS.existsSync(weights)) continue;
        const id = str(config.model_name) ?? name.replace(/^strata-|\.json$/gi, "");
        found.set(id.toLowerCase(), {
          id,
          name: id,
          sizeBytes: NodeFS.statSync(weights).size,
          parameters: /(\d+(?:\.\d+)?)b/i.exec(id)?.[0]?.toUpperCase() ?? null,
          quantization: /(q\d[_a-z0-9]*|iq\d[_a-z0-9]*)/i.exec(id)?.[0] ?? null,
          loaded: false,
        });
      } catch {}
    }
  }
  for (const dir of strataDataDirs()) {
    for (const model of modelFilesIn(NodePath.join(dir, "models"))) {
      if (!found.has(model.id.toLowerCase())) found.set(model.id.toLowerCase(), model);
    }
  }
  return [...found.values()];
}

/**
 * Strata only runs the families in its custom_models.FAMILY_TAGS (Qwen3.8-Flash-Next, Qwen3.6 and
 * Qwen4 35B-A3B, Ornith, HY-4 Flash, Inkling-2, Ling-3.2); DeepSeek, Gemma, GLM and the rest need
 * llama.cpp, Ollama or LM Studio.
 */
function runsOnStrata(name: string): boolean {
  return /qwen[-_ .]?3[._-]?8[-_ .]?flash|flash[-_ .]?next|qwen[-_ .]?3[._-]?6[-_ .]?35b|qwen[-_ .]?4[-_ .]?35b|ornith|hy[-_ .]?4[-_ .]?flash|hy_v4_flash|inkling[-_ .]?2|\bling[-_ .]?3[._-]?2|qwen4exp|qwen35moe|bailing_moe_v3/i.test(
    name,
  );
}

/** Lower case without separators, to compare model names across runtimes. */
function squash(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * A catalog model is installed when a runtime holds a model with its name, e.g. the Ollama tag
 * qwen3:8b as LM Studio's qwen/qwen3-8b or the file Qwen3-8B-Q4_K_M.gguf.
 */
function catalogNameInstalled(
  entry: { readonly id: string; readonly hfRepo?: string | undefined },
  installedNames: ReadonlyArray<string>,
): boolean {
  const repoName = entry.hfRepo
    ?.split("/")
    .pop()
    ?.replace(/-gguf$/i, "");
  const keys = [entry.id.replace(/:latest$/i, ""), repoName]
    .filter((key): key is string => Boolean(key))
    .map(squash)
    .filter((key) => key.length >= 5);
  return keys.some((key) => installedNames.some((name) => name.includes(key)));
}

function installed(spec: RuntimeSpec): boolean {
  return spec.installPaths.some((path) => NodeFS.existsSync(path));
}

/** Rough size from a parameter count like "8.0B" at 4-bit, for models whose size is unknown. */
function sizeFromParameters(parameters: string | null, id: string): number {
  const billions = Number(/(\d+(?:\.\d+)?)\s*b/i.exec(parameters ?? id)?.[1]);
  return Number.isFinite(billions) && billions > 0 ? round1(billions * 0.6) : 4;
}

// ── Catalog ───────────────────────────────────────────────────────────────────────────────────

interface CatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly family: string;
  readonly description: string;
  readonly sizeGb: number;
  readonly parameters: string;
  readonly tags: ReadonlyArray<string>;
  /** Hugging Face GGUF repository for T5 Engine, and the quantization to prefer. */
  readonly hfRepo?: string;
  readonly quant?: string;
  /** Longest context the model was trained for. */
  readonly contextTokens: number;
}

// Ollama library tags at their default 4-bit quantization.
const CATALOG: ReadonlyArray<CatalogEntry> = [
  // Very long context: answers over whole repositories, books or long chats.
  {
    id: "qwen3:4b-instruct-2507",
    contextTokens: 262144,
    hfRepo: "unsloth/Qwen3-4B-Instruct-2507-GGUF",
    quant: "Q4_K_M",
    name: "Qwen3 4B Instruct 2507",
    family: "qwen",
    description: "Small, fast and reads 256k tokens at once.",
    sizeGb: 2.5,
    parameters: "4B",
    tags: ["chat", "long context"],
  },
  {
    id: "qwen3:30b-a3b-instruct-2507",
    contextTokens: 262144,
    hfRepo: "unsloth/Qwen3-30B-A3B-Instruct-2507-GGUF",
    quant: "Q4_K_M",
    name: "Qwen3 30B-A3B Instruct 2507",
    family: "qwen",
    description: "Mixture of experts: big model quality at small model speed, 256k context.",
    sizeGb: 18.6,
    parameters: "30B (3B active)",
    tags: ["chat", "long context", "moe"],
  },
  {
    id: "qwen2.5:7b-instruct-1m",
    contextTokens: 1_010_000,
    hfRepo: "unsloth/Qwen2.5-7B-Instruct-1M-GGUF",
    quant: "Q4_K_M",
    name: "Qwen2.5 7B Instruct 1M",
    family: "qwen",
    description: "Trained for a million tokens of context.",
    sizeGb: 4.7,
    parameters: "7B",
    tags: ["chat", "long context"],
  },
  {
    id: "qwen2.5:14b-instruct-1m",
    contextTokens: 1_010_000,
    hfRepo: "unsloth/Qwen2.5-14B-Instruct-1M-GGUF",
    quant: "Q4_K_M",
    name: "Qwen2.5 14B Instruct 1M",
    family: "qwen",
    description: "A million tokens of context with stronger answers.",
    sizeGb: 9.0,
    parameters: "14B",
    tags: ["chat", "long context"],
  },
  {
    id: "llama3.1:8b-ultralong-1m",
    contextTokens: 1_048_576,
    hfRepo: "bartowski/nvidia_Llama-3.1-8B-UltraLong-1M-Instruct-GGUF",
    quant: "Q4_K_M",
    name: "Llama 3.1 8B UltraLong 1M",
    family: "nvidia",
    description: "NVIDIA's long-context Llama: a million tokens.",
    sizeGb: 4.9,
    parameters: "8B",
    tags: ["chat", "long context"],
  },
  {
    id: "qwen3:4b",
    contextTokens: 40960,
    hfRepo: "unsloth/Qwen3-4B-GGUF",
    quant: "Q4_K_M",
    name: "Qwen3 4B",
    family: "qwen",
    description: "Small and quick, thinks before it answers.",
    sizeGb: 2.5,
    parameters: "4B",
    tags: ["chat", "reasoning"],
  },
  {
    id: "qwen3:8b",
    contextTokens: 40960,
    hfRepo: "unsloth/Qwen3-8B-GGUF",
    quant: "Q4_K_M",
    name: "Qwen3 8B",
    family: "qwen",
    description: "Strong all-rounder for most GPUs.",
    sizeGb: 5.2,
    parameters: "8B",
    tags: ["chat", "reasoning", "tools"],
  },
  {
    id: "qwen3:14b",
    contextTokens: 40960,
    hfRepo: "unsloth/Qwen3-14B-GGUF",
    quant: "Q4_K_M",
    name: "Qwen3 14B",
    family: "qwen",
    description: "Better answers, needs about 10 GB.",
    sizeGb: 9.3,
    parameters: "14B",
    tags: ["chat", "reasoning", "tools"],
  },
  {
    id: "qwen3:30b-a3b",
    contextTokens: 40960,
    hfRepo: "unsloth/Qwen3-30B-A3B-GGUF",
    quant: "Q4_K_M",
    name: "Qwen3 30B A3B",
    family: "qwen",
    description: "Mixture of experts: big model, small cost per token.",
    sizeGb: 19,
    parameters: "30B (3B active)",
    tags: ["moe", "reasoning", "tools"],
  },
  {
    id: "qwen3-coder:30b-a3b",
    contextTokens: 262144,
    hfRepo: "unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF",
    quant: "Q4_K_M",
    name: "Qwen3 Coder 30B A3B",
    family: "qwen",
    description: "Coding model with tool use, mixture of experts.",
    sizeGb: 19,
    parameters: "30B (3B active)",
    tags: ["code", "moe", "tools"],
  },
  {
    id: "qwen3:32b",
    contextTokens: 40960,
    hfRepo: "unsloth/Qwen3-32B-GGUF",
    quant: "Q4_K_M",
    name: "Qwen3 32B",
    family: "qwen",
    description: "Dense 32B for 24 GB GPUs.",
    sizeGb: 20,
    parameters: "32B",
    tags: ["chat", "reasoning"],
  },
  {
    id: "gpt-oss:20b",
    contextTokens: 131072,
    hfRepo: "ggml-org/gpt-oss-20b-GGUF",
    quant: "MXFP4",
    name: "gpt-oss 20B",
    family: "openai",
    description: "OpenAI's open-weight model, mixture of experts.",
    sizeGb: 14,
    parameters: "21B (3.6B active)",
    tags: ["moe", "reasoning", "tools"],
  },
  {
    id: "gpt-oss:120b",
    contextTokens: 131072,
    hfRepo: "ggml-org/gpt-oss-120b-GGUF",
    quant: "MXFP4",
    name: "gpt-oss 120B",
    family: "openai",
    description: "Large open-weight model; spreads over VRAM, RAM and SSD.",
    sizeGb: 65,
    parameters: "117B (5.1B active)",
    tags: ["moe", "reasoning", "tools"],
  },
  {
    id: "gemma3:4b",
    contextTokens: 131072,
    hfRepo: "unsloth/gemma-3-4b-it-GGUF",
    quant: "Q4_K_M",
    name: "Gemma 3 4B",
    family: "gemma",
    description: "Google's small model, reads images.",
    sizeGb: 3.3,
    parameters: "4B",
    tags: ["chat", "vision"],
  },
  {
    id: "gemma3:12b",
    contextTokens: 131072,
    hfRepo: "unsloth/gemma-3-12b-it-GGUF",
    quant: "Q4_K_M",
    name: "Gemma 3 12B",
    family: "gemma",
    description: "Good mid-size model with vision.",
    sizeGb: 8.1,
    parameters: "12B",
    tags: ["chat", "vision"],
  },
  {
    id: "gemma3:27b",
    contextTokens: 131072,
    hfRepo: "unsloth/gemma-3-27b-it-GGUF",
    quant: "Q4_K_M",
    name: "Gemma 3 27B",
    family: "gemma",
    description: "Google's largest open Gemma.",
    sizeGb: 17,
    parameters: "27B",
    tags: ["chat", "vision"],
  },
  {
    id: "llama3.2:3b",
    contextTokens: 131072,
    hfRepo: "unsloth/Llama-3.2-3B-Instruct-GGUF",
    quant: "Q4_K_M",
    name: "Llama 3.2 3B",
    family: "llama",
    description: "Tiny and fast, runs anywhere.",
    sizeGb: 2,
    parameters: "3B",
    tags: ["chat"],
  },
  {
    id: "llama3.1:8b",
    contextTokens: 131072,
    hfRepo: "unsloth/Llama-3.1-8B-Instruct-GGUF",
    quant: "Q4_K_M",
    name: "Llama 3.1 8B",
    family: "llama",
    description: "Meta's classic 8B.",
    sizeGb: 4.9,
    parameters: "8B",
    tags: ["chat", "tools"],
  },
  {
    id: "deepseek-r1:8b",
    contextTokens: 131072,
    hfRepo: "unsloth/DeepSeek-R1-0528-Qwen3-8B-GGUF",
    quant: "Q4_K_M",
    name: "DeepSeek R1 8B",
    family: "deepseek",
    description: "Reasoning model distilled to 8B.",
    sizeGb: 5.2,
    parameters: "8B",
    tags: ["reasoning"],
  },
  {
    id: "deepseek-r1:14b",
    contextTokens: 131072,
    hfRepo: "unsloth/DeepSeek-R1-Distill-Qwen-14B-GGUF",
    quant: "Q4_K_M",
    name: "DeepSeek R1 14B",
    family: "deepseek",
    description: "Reasoning model distilled to 14B.",
    sizeGb: 9,
    parameters: "14B",
    tags: ["reasoning"],
  },
  {
    id: "mistral-small3.2:24b",
    contextTokens: 131072,
    hfRepo: "unsloth/Mistral-Small-3.2-24B-Instruct-2506-GGUF",
    quant: "Q4_K_M",
    name: "Mistral Small 3.2",
    family: "mistral",
    description: "Mistral's 24B with vision and tools.",
    sizeGb: 15,
    parameters: "24B",
    tags: ["chat", "vision", "tools"],
  },
  {
    id: "devstral:24b",
    contextTokens: 131072,
    hfRepo: "unsloth/Devstral-Small-2507-GGUF",
    quant: "Q4_K_M",
    name: "Devstral 24B",
    family: "mistral",
    description: "Mistral's agentic coding model.",
    sizeGb: 14,
    parameters: "24B",
    tags: ["code", "tools"],
  },
  {
    id: "phi4:14b",
    contextTokens: 16384,
    hfRepo: "unsloth/phi-4-GGUF",
    quant: "Q4_K_M",
    name: "Phi-4 14B",
    family: "phi",
    description: "Microsoft's compact reasoning model.",
    sizeGb: 9.1,
    parameters: "14B",
    tags: ["chat", "reasoning"],
  },
  {
    id: "qwen2.5-coder:7b",
    contextTokens: 32768,
    hfRepo: "unsloth/Qwen2.5-Coder-7B-Instruct-GGUF",
    quant: "Q4_K_M",
    name: "Qwen2.5 Coder 7B",
    family: "qwen",
    description: "Fast code completion and edits.",
    sizeGb: 4.7,
    parameters: "7B",
    tags: ["code"],
  },
];

// ── Downloads ─────────────────────────────────────────────────────────────────────────────────

const downloads = new Map<string, LocalDownload>();

function lmsPath(): string | null {
  const candidates = [
    NodePath.join(home, ".lmstudio", "bin", "lms.exe"),
    NodePath.join(home, ".lmstudio", "bin", "lms"),
  ];
  return candidates.find((path) => NodeFS.existsSync(path)) ?? null;
}

/** LM Studio's search name for a catalog tag: "qwen3:30b-a3b" becomes "qwen3 30b a3b". */
function lmsQuery(id: string): string {
  return id.replace(/[:._-]+/g, " ").trim();
}

function downloadWithLms(lms: string, id: string): LocalModelActionResult {
  downloads.set(id, { id, status: "running", percent: 0, message: "Starting LM Studio download…" });
  const child = NodeChildProcess.spawn(lms, ["get", lmsQuery(id), "--yes"], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let lastError = "";
  const onData = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    const last = [...text.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)].at(-1);
    if (last) {
      downloads.set(id, {
        id,
        status: "running",
        percent: Math.min(100, Math.round(Number(last[1]))),
        message: "Downloading with LM Studio…",
      });
    }
    if (/error|not found|no models/i.test(text)) lastError = text.trim().slice(0, 300);
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("close", (code) => {
    downloads.set(
      id,
      code === 0
        ? { id, status: "done", percent: 100, message: "Ready in LM Studio" }
        : {
            id,
            status: "failed",
            percent: 0,
            message: lastError || `LM Studio stopped (${code}).`,
          },
    );
  });
  child.on("error", (cause) => {
    downloads.set(id, { id, status: "failed", percent: 0, message: cause.message });
  });
  return { ok: true };
}

/** Runs a download in the background and reports its progress in the snapshot. */
function track(
  id: string,
  run: (progress: (percent: number, message: string) => void) => Promise<void>,
  doneMessage: string,
): LocalModelActionResult {
  downloads.set(id, { id, status: "running", percent: 0, message: "Starting…" });
  void run((percent, message) =>
    downloads.set(id, { id, status: "running", percent: Math.min(100, percent), message }),
  ).then(
    () => downloads.set(id, { id, status: "done", percent: 100, message: doneMessage }),
    (cause: unknown) =>
      downloads.set(id, {
        id,
        status: "failed",
        percent: 0,
        message: cause instanceof Error ? cause.message : "Download failed.",
      }),
  );
  return { ok: true };
}

/** Whether a model of this size still runs in memory at a usable speed. */
function fitsHere(hardware: LocalHardware, id: string) {
  const memory = (hardware.vramGb ?? 0) + hardware.ramGb * 0.6;
  return (sizeGb: number) =>
    sizeGb <= memory && planTiers(sizeGb, hardware, id).tokensPerSecond >= 8;
}

async function downloadFromHf(id: string, repo: string, quant?: string, file?: string) {
  const hardware = readHardware();
  return track(
    id,
    async (progress) => {
      progress(0, "Looking up the files on Hugging Face…");
      let files = await repoFiles(repo).catch(() => []);
      let source = repo;
      if (files.length === 0) {
        // The repository moved: take the most downloaded GGUF repository with that name.
        const [hit] = await searchRepos(
          repo
            .split("/")
            .pop()!
            .replace(/-GGUF$/i, ""),
          1,
        );
        if (!hit) throw new Error(`No GGUF files found for ${repo}.`);
        source = hit.id;
        files = await repoFiles(source);
      }
      const chosen = file
        ? files.find((entry) => entry.file === file)
        : pickFile(files, fitsHere(hardware, id), quant);
      if (!chosen) throw new Error("No GGUF file in that repository suits this computer.");
      await downloadRepoFile(source, chosen, progress, cpuEngineInstalled("ikllama"));
    },
    "Ready in Local models",
  );
}

const INSTALLED_MESSAGES: Readonly<Record<string, string>> = {
  basalt: "Basalt is installed",
  ikllama: "ik_llama.cpp is installed",
  openset: "openset-llm is installed",
};

async function download(id: string): Promise<LocalModelActionResult> {
  if (downloads.get(id)?.status === "running") return { ok: true };
  if (id === "engine") {
    const hardware = readHardware();
    return track(id, (progress) => installEngine(hardware, progress), "llama.cpp is installed");
  }
  // "runtime:<id>": install another runtime with the right build for this PC.
  if (id.startsWith("runtime:")) {
    const runtimeId = id.slice("runtime:".length);
    const hardware = readHardware();
    return track(
      id,
      (progress) => installRuntime(runtimeId, hardware, progress),
      INSTALLED_MESSAGES[runtimeId] ?? "The installer is open",
    );
  }
  if (id === "unload") return unloadEngine();
  // "delete:<runtime>:<model id>": removes an installed model from this computer.
  if (id.startsWith("delete:")) {
    const rest = id.slice("delete:".length);
    const colon = rest.indexOf(":");
    if (colon < 0) return { ok: false, message: "Unknown model." };
    return deleteModel(rest.slice(0, colon), rest.slice(colon + 1));
  }
  // "folder:<path>": new models and the engine go into this folder from now on.
  if (id.startsWith("folder:")) {
    const folder = id.slice("folder:".length).trim();
    if (!NodePath.isAbsolute(folder)) return { ok: false, message: "Choose a full folder path." };
    try {
      setT5Root(folder);
    } catch (error) {
      return { ok: false, message: `That folder can't be used: ${String(error)}` };
    }
    return { ok: true, message: `New models now go to ${NodePath.join(folder, "models")}.` };
  }
  // "use:<id>": the T5 Engine provider now runs on that runtime (t5engine: its own llama.cpp).
  if (id.startsWith("use:")) {
    const runtimeId = id.slice("use:".length);
    if (runtimeId === "t5engine" || runtimeId === "ikllama") {
      setEngineBackend(null);
      setOwnEngine(runtimeId);
      return {
        ok: true,
        message: `Local models now run on ${runtimeId === "ikllama" ? "ik_llama.cpp" : "llama.cpp"}.`,
      };
    }
    const spec = RUNTIMES.find((candidate) => candidate.id === runtimeId);
    if (!spec) return { ok: false, message: "Unknown runtime." };
    setEngineBackend({ id: spec.id, origin: spec.origin });
    return { ok: true, message: `Local models now run on ${spec.name}.` };
  }
  if (id.startsWith("hf:")) {
    const [repo, file] = id.slice(3).split("::");
    if (!repo) return { ok: false, message: "Unknown model." };
    return downloadFromHf(id, repo, undefined, file);
  }
  const entry = CATALOG.find((candidate) => candidate.id === id);
  if (!entry) return { ok: false, message: "Unknown model." };
  // T5 Engine first: its own runner, tuned for this computer.
  if (entry.hfRepo) return downloadFromHf(id, entry.hfRepo, entry.quant);
  const ollama = RUNTIMES.find((spec) => spec.id === "ollama")!;
  if (!installed(ollama) && (await getJson(`${ollama.origin}/api/version`)) === undefined) {
    // Without Ollama, LM Studio's CLI downloads the GGUF from Hugging Face.
    const lms = lmsPath();
    if (lms) return downloadWithLms(lms, id);
    return {
      ok: false,
      message: "Install Ollama or LM Studio first; T5 downloads models through them.",
    };
  }
  await ensureLocalService(`${ollama.origin}/v1`);
  downloads.set(id, { id, status: "running", percent: 0, message: "Starting…" });
  void (async () => {
    try {
      const response = await fetch(`${ollama.origin}/api/pull`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: id, stream: true }),
      });
      if (!response.ok || !response.body) throw new Error(`Ollama answered ${response.status}.`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const event = record(JSON.parse(line) as unknown);
          const error = str(event.error);
          if (error) throw new Error(error);
          const total = num(event.total);
          const completed = num(event.completed);
          downloads.set(id, {
            id,
            status: "running",
            percent: total && completed ? Math.round((completed / total) * 100) : 0,
            message: str(event.status) ?? "Downloading…",
          });
        }
      }
      downloads.set(id, { id, status: "done", percent: 100, message: "Ready" });
    } catch (cause) {
      downloads.set(id, {
        id,
        status: "failed",
        percent: 0,
        message: cause instanceof Error ? cause.message : "Download failed.",
      });
    }
  })();
  return { ok: true };
}

/** Longest context whose 8-bit KV cache fits next to the weights (about 72 KB a token). */
/** Longest context that fits next to the weights (8-bit KV cache), capped at the model's own. */
function maxContext(sizeGb: number, hardware: LocalHardware, native = 131_072): number {
  const free = (hardware.vramGb ?? 0) + hardware.ramGb * 0.6 - sizeGb - 1;
  const tokens = Math.min(native, Math.floor((free * GB) / (72 * 1024)));
  for (const step of [1_048_576, 524_288, 262_144, 131_072, 65_536, 32_768, 16_384, 8192])
    if (tokens >= step) return step;
  return Math.max(4096, tokens);
}

/** Publishers whose GGUF builds are current and complete; their trending models are the picks. */
const TRUSTED_GGUF_AUTHORS = ["unsloth", "ggml-org", "bartowski", "lmstudio-community"];
const PICK_NOISE =
  /uncensor|abliterat|nsfw|roleplay|\brp\b|merge|test|tiny-random|transcribe|tts|embed|rerank/i;

/** What is trending this week at the trusted publishers, one repository per model. */
async function trendingRepos(): Promise<ReadonlyArray<HfRepo>> {
  const lists = await Promise.all(
    TRUSTED_GGUF_AUTHORS.map((author) =>
      searchRepos("", 12, { author, sort: "trendingScore" }).catch(() => []),
    ),
  );
  const seen = new Set<string>();
  const picked: HfRepo[] = [];
  for (let index = 0; index < 12; index += 1) {
    for (const list of lists) {
      const repo = list[index];
      if (!repo || PICK_NOISE.test(repo.id)) continue;
      const key = repo.id
        .split("/")[1]!
        .replace(/-GGUF$/i, "")
        .toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      picked.push(repo);
    }
  }
  return picked.slice(0, 16);
}

/** ":best" lists the trending models that run well here; anything else searches Hugging Face. */
async function search(query: string): Promise<ReadonlyArray<LocalCatalogModel>> {
  const text = query.trim();
  if (!text) return [];
  const hardware = readHardware();
  const best = text === ":best";
  const repos = best ? await trendingRepos() : await searchHub(text);
  const enginePaths = engineModels().map((file) => file.path.toLowerCase());
  const rows = await Promise.all(
    repos.map(async (repo) => {
      const files = await repoFiles(repo.id).catch(() => []);
      const file = pickFile(files, fitsHere(hardware, repo.id));
      if (!file) return null;
      const sizeGb = round1(file.sizeBytes / GB);
      const shortName = repo.id
        .split("/")
        .pop()!
        .replace(/-GGUF$/i, "");
      const folder = localFolderFor(repo.id).toLowerCase();
      const entry: LocalCatalogModel = {
        id: `hf:${repo.id}::${file.file}`,
        name: shortName,
        family: shortName.split(/[-_.\d]/)[0]?.toLowerCase() ?? "",
        description: `${repo.id} · ${file.quant}`,
        sizeGb,
        parameters: /(\d+(?:\.\d+)?)b/i.exec(shortName)?.[0]?.toUpperCase() ?? "",
        tags: ["hugging face"],
        recommended: false,
        installed: enginePaths.some((path) => path.startsWith(folder)),
        plan: planTiers(sizeGb, hardware, shortName),
        maxContextTokens: maxContext(sizeGb, hardware),
        hfRepo: repo.id,
        quant: file.quant,
        downloads: repo.downloads,
        strataSupported: runsOnStrata(repo.id),
      };
      return entry;
    }),
  );
  const found = rows.filter((row) => row !== null);
  if (!best) return found;
  // Picks: fast enough to read along (8 tokens/s), the bigger (smarter) ones first.
  return found
    .filter((entry) => entry.plan.tokensPerSecond >= 8)
    .sort((a, b) => b.sizeGb - a.sizeGb)
    .map((entry, index) => ({ ...entry, recommended: index < 4 }));
}

// ── Snapshot ──────────────────────────────────────────────────────────────────────────────────

async function snapshot(): Promise<LocalModelsSnapshot> {
  const hardware = readHardware();
  const runtimes: LocalRuntime[] = [];
  const models: LocalModel[] = [];
  const probed = new Map<string, ReadonlyArray<RawModel> | undefined>();
  await Promise.all(
    RUNTIMES.map(async (spec) => {
      if (!probed.has(spec.origin)) {
        probed.set(
          spec.origin,
          spec.id === "ollama" || spec.protocol === "ollama"
            ? await ollamaModels(spec.origin)
            : await openAiModels(spec.origin),
        );
      }
    }),
  );
  // T5 Engine: every GGUF file on this computer, run by T5's own engine.
  const engine = engineStatus();
  const gatewayUp = await gatewayAlive();
  runtimes.push({
    id: "t5engine",
    name: "llama.cpp",
    installed: llamaInstalled(),
    running: gatewayUp && llamaInstalled(),
    baseUrl: ENGINE_BASE_URL,
    websiteUrl: "https://github.com/ggml-org/llama.cpp",
    tiered: true,
  });
  // The engines for processors sit behind the same gateway; openset-llm only for its own models.
  for (const id of ["ikllama", "openset"] as const) {
    const isInstalled = cpuEngineInstalled(id);
    if (!isInstalled && !canInstallRuntime(id)) continue;
    runtimes.push({
      id,
      name: id === "ikllama" ? "ik_llama.cpp" : "openset-llm",
      installed: isInstalled,
      running: gatewayUp && isInstalled,
      baseUrl: ENGINE_BASE_URL,
      websiteUrl:
        id === "ikllama"
          ? "https://github.com/ikawrakow/ik_llama.cpp"
          : "https://github.com/opensetlabs/openset-llm",
      tiered: false,
      installable: canInstallRuntime(id),
      ...(id === "openset" ? { automatic: true } : {}),
    });
  }
  for (const file of engineModels()) {
    const info = readGguf(file.path);
    const sizeGb = round1(file.sizeBytes / GB);
    const planId =
      (info?.expertCount ?? 0) > 1 && !/a\d+(\.\d+)?b/i.test(file.id) ? `${file.id}-moe` : file.id;
    const plan = planTiers(round1(modelMemoryBytes(file) / GB), hardware, planId);
    const speed = measuredTokensPerSecond(file);
    const thinking = readThinking(info?.chatTemplate ?? null);
    models.push({
      id: file.id,
      name: info?.name && info.name.length < 60 ? `${info.name} (${file.id})` : file.id,
      runtime: "t5engine",
      sizeGb,
      parameters: /(\d+(?:\.\d+)?)b/i.exec(file.id)?.[0]?.toUpperCase() ?? null,
      quantization: /(q\d[_a-z0-9]*|iq\d[_a-z0-9]*|mxfp4|f16|bf16)/i.exec(file.id)?.[0] ?? null,
      loaded: engine.loadedModel === file.id,
      plan: speed === null ? plan : { ...plan, tokensPerSecond: round1(speed) },
      ...(speed === null ? {} : { measured: true }),
      strataSupported: runsOnStrata(`${file.id} ${info?.architecture ?? ""}`),
      deletable: file.source !== AICORE_SOURCE,
      vision: Boolean(file.mmproj),
      ...(thinking ? { thinking: { levels: thinking.levels, default: thinking.default } } : {}),
      engine: engineIdFor(file),
    });
  }
  for (const file of engineDraftFiles()) {
    const sizeGb = round1(file.sizeBytes / GB);
    models.push({
      id: file.id,
      name: file.id,
      runtime: "t5engine",
      sizeGb,
      parameters: null,
      quantization: null,
      loaded: false,
      plan: planTiers(sizeGb, hardware, file.id),
      strataSupported: false,
      deletable: true,
      draftOnly: true,
    });
  }
  const seenOrigins = new Set<string>();
  for (const spec of RUNTIMES) {
    const live = probed.get(spec.origin);
    const isInstalled = installed(spec);
    // LM Studio and Bionic share a port; the one installed owns it.
    const running = live !== undefined && (!seenOrigins.has(spec.origin) || isInstalled);
    if (!isInstalled && !running) {
      // Listed so the runtime switch can offer a one-click install.
      if (spec.id !== "bionic")
        runtimes.push({
          id: spec.id,
          name: spec.name,
          installed: false,
          running: false,
          baseUrl: `${spec.origin}/v1`,
          websiteUrl: spec.websiteUrl,
          tiered: spec.tiered,
          installable: canInstallRuntime(spec.id),
        });
      continue;
    }
    runtimes.push({
      id: spec.id,
      name: spec.name,
      installed: isInstalled,
      running,
      baseUrl: `${spec.origin}/v1`,
      websiteUrl: spec.websiteUrl,
      tiered: spec.tiered,
    });
    const liveModels = running && !seenOrigins.has(spec.origin) ? (live ?? []) : [];
    // Strata serves one model at a time; the others it has set up are listed as well.
    const raw =
      spec.id === "strata"
        ? [
            ...liveModels,
            ...strataInstalledModels().filter(
              (model) =>
                !liveModels.some((entry) => entry.id.toLowerCase() === model.id.toLowerCase()),
            ),
          ]
        : liveModels;
    if (running) seenOrigins.add(spec.origin);
    for (const model of raw ?? []) {
      const sizeGb =
        model.sizeBytes !== null
          ? round1(model.sizeBytes / GB)
          : sizeFromParameters(model.parameters, model.id);
      models.push({
        id: model.id,
        name: model.name,
        runtime: spec.id,
        sizeGb,
        parameters: model.parameters,
        quantization: model.quantization,
        loaded: model.loaded,
        plan: planTiers(sizeGb, hardware, model.id),
        strataSupported: spec.id === "strata" || runsOnStrata(model.id),
        deletable: spec.id === "ollama" || spec.id === "strata",
      });
    }
  }
  const installedIds = new Set(models.filter((m) => m.runtime === "ollama").map((m) => m.id));
  const installedNames = models
    .filter((model) => model.draftOnly !== true)
    .map((model) => squash(`${model.id} ${model.name}`));
  const enginePaths = engineModels().map((file) => file.path.toLowerCase());
  const memory = (hardware.vramGb ?? 0) + hardware.ramGb * 0.6;
  const catalog: LocalCatalogModel[] = CATALOG.map((entry) => {
    const plan = planTiers(entry.sizeGb, hardware, entry.id);
    const folder = entry.hfRepo ? localFolderFor(entry.hfRepo).toLowerCase() : null;
    return {
      ...entry,
      tags: [...entry.tags],
      installed:
        installedIds.has(entry.id) ||
        installedIds.has(`${entry.id}:latest`) ||
        (folder !== null && enginePaths.some((path) => path.startsWith(folder))) ||
        catalogNameInstalled(entry, installedNames),
      plan,
      recommended: false,
      maxContextTokens: maxContext(entry.sizeGb, hardware, entry.contextTokens),
      nativeContextTokens: entry.contextTokens,
      strataSupported: runsOnStrata(`${entry.id} ${entry.name} ${entry.hfRepo ?? ""}`),
    };
  });
  // Top picks: the best models that still run at a usable speed here.
  const usable = catalog
    .filter((entry) => entry.sizeGb <= memory && entry.plan.tokensPerSecond >= 8)
    .sort((a, b) => b.sizeGb - a.sizeGb);
  const picks = new Set(usable.slice(0, 4).map((entry) => entry.id));
  // Best: the largest model that answers well above reading speed (about 5 tokens a second).
  const best = usable.find((entry) => entry.plan.tokensPerSecond >= 20) ?? usable[0] ?? null;
  return {
    engine,
    best: best?.id ?? null,
    hardware,
    runtimes,
    models,
    catalog: catalog
      .map((entry) => ({ ...entry, recommended: picks.has(entry.id) }))
      .sort((a, b) => Number(b.recommended) - Number(a.recommended)),
    downloads: [...downloads.values()],
  };
}

// ── Plain chats ───────────────────────────────────────────────────────────────────────────────

interface ChatJob {
  text: string;
  done: boolean;
  error?: string;
  startedAt: number;
  firstTokenAt?: number;
  finishedAt?: number;
  tokens: number;
  /** Exact count from the server's usage block, when it sends one. */
  reportedTokens?: number;
  promptTokens?: number;
  /** The engine's own decode speed (llama.cpp timings), when it sends one. */
  reportedSpeed?: number;
  controller: AbortController;
  touchedAt: number;
}

const jobs = new Map<string, ChatJob>();
let jobCounter = 0;

function sweepJobs(): void {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.touchedAt > 10 * 60_000) {
      job.controller.abort();
      jobs.delete(id);
    }
  }
}

/** The relay already fails over between an instance's keys, so only a direct call loops them. */
async function chatBaseUrl(
  target: PlainChatTarget,
): Promise<{ readonly base: string; readonly relayed: boolean }> {
  if (target.providerInstanceId) {
    const relay = await relayRouteUrl(target.providerInstanceId);
    if (relay) return { base: relay, relayed: true };
  }
  return { base: directChatBaseUrl(target), relayed: false };
}

function directChatBaseUrl(target: PlainChatTarget): string {
  const base = target.baseUrl.trim().replace(/\/+$/, "");
  // Google AI Studio answers OpenAI-style requests only under /openai.
  if (/generativelanguage\.googleapis\.com/i.test(base) && !/\/openai$/i.test(base)) {
    return `${base}/openai`;
  }
  return base;
}

/** Images go along as data URLs, the way every OpenAI-compatible API takes them. */
export function toApiMessage(message: PlainChatMessage): object {
  const { role, content, images } = message;
  if (!images || images.length === 0) return { role, content };
  return {
    role,
    content: [
      ...images.map((url) => ({ type: "image_url", image_url: { url } })),
      ...(content ? [{ type: "text", text: content }] : []),
    ],
  };
}

function startChat(
  target: PlainChatTarget,
  messages: ReadonlyArray<PlainChatMessage>,
  options?: PlainChatOptions,
  apiKey?: string,
): { jobId: string } {
  sweepJobs();
  jobCounter += 1;
  const jobId = `chat-${Date.now()}-${jobCounter}`;
  const job: ChatJob = {
    text: "",
    done: false,
    startedAt: Date.now(),
    tokens: 0,
    controller: new AbortController(),
    touchedAt: Date.now(),
  };
  jobs.set(jobId, job);
  void (async () => {
    try {
      const { base, relayed } = await chatBaseUrl(target);
      await ensureLocalService(base);
      const keys = parseApiKeys(apiKey);
      let keyIndex = 0;
      const optional = {
        stream_options: { include_usage: true },
        ...(options?.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
      };
      const request = (extra: object) =>
        fetch(`${base}/chat/completions`, {
          method: "POST",
          // An API needs its key; the relay passes it on to the provider unchanged.
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            ...(keys[keyIndex] ? { authorization: `Bearer ${keys[keyIndex]}` } : {}),
          },
          body: JSON.stringify({
            model: upstreamCustomModelId(target.model),
            messages: messages.map(toApiMessage),
            stream: true,
            ...extra,
            ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
            ...(options?.topP !== undefined ? { top_p: options.topP } : {}),
            ...(options?.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
          }),
          signal: job.controller.signal,
        });
      const attempt = async () => {
        const first = await request(optional);
        // Many OpenAI-compatible APIs reject parameters they do not know (stream_options,
        // reasoning_effort); the plain request is what they all understand.
        if (first.status !== 400 && first.status !== 422) return first;
        await first.body?.cancel().catch(() => undefined);
        return request({});
      };
      let response = await attempt();
      while (!relayed && isApiKeyFailoverStatus(response.status) && keyIndex + 1 < keys.length) {
        await response.body?.cancel().catch(() => undefined);
        keyIndex += 1;
        response = await attempt();
      }
      if (!response.ok || !response.body) {
        const detail = await response.text().catch(() => "");
        throw new Error(`The model server answered ${response.status}. ${apiErrorText(detail)}`);
      }
      let thinkingText = "";
      const take = (chunk: Record<string, unknown>) => {
        const failure = apiErrorText(chunk.error);
        if (failure) throw new Error(failure);
        const choice = record(list(chunk.choices)[0]);
        const delta = record(choice.delta ?? choice.message);
        const piece = str(delta.content) ?? str(choice.text) ?? "";
        // Thinking models stream their reasoning separately; it counts toward the speed.
        const thinking = str(delta.reasoning_content) ?? str(delta.reasoning) ?? "";
        if (piece || thinking) {
          job.firstTokenAt ??= Date.now();
          job.text += piece;
          thinkingText += thinking;
          job.tokens += 1;
        }
        const completionTokens = num(record(chunk.usage).completion_tokens);
        if (completionTokens) job.reportedTokens = completionTokens;
        const promptTokens = num(record(chunk.usage).prompt_tokens);
        if (promptTokens) job.promptTokens = promptTokens;
        const predicted = num(record(chunk.timings).predicted_per_second);
        if (predicted) job.reportedSpeed = predicted;
      };
      // Some servers ignore `stream` and answer with one JSON body.
      if (!/event-stream/i.test(response.headers.get("content-type") ?? "")) {
        const body = await response.text();
        const whole = (() => {
          try {
            return record(JSON.parse(body));
          } catch {
            return null;
          }
        })();
        if (whole) take(whole);
        else parseStreamLines(body, take);
      } else {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          parseStreamLines(lines.join("\n"), take);
        }
        parseStreamLines(buffer, take);
      }
      // A thinking model cut off before its answer still shows what it thought.
      if (!job.text.trim() && thinkingText.trim()) job.text = thinkingText.trim();
      if (!job.text.trim()) throw new Error("The model sent no answer. Try another model.");
    } catch (cause) {
      if (!job.controller.signal.aborted) {
        job.error = cause instanceof Error ? cause.message : "The chat failed.";
      }
    } finally {
      job.finishedAt = Date.now();
      job.done = true;
    }
  })();
  return { jobId };
}

function parseStreamLines(text: string, take: (chunk: Record<string, unknown>) => void): void {
  for (const line of text.split("\n")) {
    const data = line.replace(/^data:\s*/, "").trim();
    if (!data || data === "[DONE]" || data.startsWith(":") || data.startsWith("event:")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      continue;
    }
    take(record(parsed));
  }
}

/** The readable part of an API error body or `error` field. */
function apiErrorText(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value === "string") {
    try {
      return apiErrorText(record(JSON.parse(value)).error) || value.slice(0, 300);
    } catch {
      return value.slice(0, 300);
    }
  }
  const error = record(value);
  return (str(error.message) ?? str(record(error.error).message) ?? JSON.stringify(value)).slice(
    0,
    300,
  );
}

function pollChat(jobId: string): PlainChatPollResult {
  const job = jobs.get(jobId);
  if (!job) return { text: "", done: true, error: "This answer is no longer there." };
  job.touchedAt = Date.now();
  const seconds = job.firstTokenAt ? ((job.finishedAt ?? Date.now()) - job.firstTokenAt) / 1000 : 0;
  const tokens = job.reportedTokens ?? job.tokens;
  const speed = job.reportedSpeed ?? (seconds > 0.3 ? tokens / seconds : 0);
  return {
    text: job.text,
    done: job.done,
    ...(job.error ? { error: job.error } : {}),
    ...(speed > 0 ? { tokensPerSecond: round1(speed) } : {}),
    ...(job.promptTokens ? { promptTokens: job.promptTokens } : {}),
    ...(tokens > 0 ? { completionTokens: tokens } : {}),
  };
}

/** Deletes a split model's parts too, and the folder T5 downloaded it into once it is empty. */
function deleteModelFile(path: string): void {
  const shard = /-(\d{5})-of-(\d{5})\.gguf$/i.exec(path);
  const parts = shard
    ? Array.from({ length: Number(shard[2]) }, (_, index) =>
        path.replace(/-(\d{5})-of-/, `-${String(index + 1).padStart(5, "0")}-of-`),
      )
    : [path];
  for (const part of parts) NodeFS.rmSync(part, { force: true });
  const folder = NodePath.dirname(path);
  const inT5 = NodePath.relative(modelsDir(), folder);
  if (inT5 && !inT5.startsWith("..") && !NodePath.isAbsolute(inT5)) {
    try {
      if (NodeFS.readdirSync(folder).length === 0) NodeFS.rmdirSync(folder);
    } catch {}
  }
}

async function deleteModel(runtime: string, modelId: string): Promise<LocalModelActionResult> {
  try {
    if (runtime === "t5engine") {
      const file = [...engineModels(), ...engineDraftFiles()].find((entry) => entry.id === modelId);
      if (!file) return { ok: false, message: "That model is no longer there." };
      if (file.source === AICORE_SOURCE)
        return { ok: false, message: "This model belongs to AiCore. Delete it there." };
      const helpers = [file.mmproj, file.draft].filter((path) => typeof path === "string");
      deleteModelFile(file.path);
      invalidateEngineModels();
      // Its helper files go too, unless another model in the folder still uses them.
      const used = new Set(engineModels().flatMap((model) => [model.mmproj, model.draft]));
      for (const path of helpers) if (!used.has(path)) deleteModelFile(path);
      invalidateEngineModels();
      return { ok: true, message: `${modelId} is deleted.` };
    }
    if (runtime === "ollama") {
      const ollama = RUNTIMES.find((spec) => spec.id === "ollama")!;
      await ensureLocalService(`${ollama.origin}/v1`);
      const response = await fetch(`${ollama.origin}/api/delete`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: modelId }),
      });
      return response.ok
        ? { ok: true, message: `${modelId} is deleted.` }
        : { ok: false, message: `Ollama answered ${response.status}.` };
    }
    if (runtime === "strata") return deleteStrataModel(modelId);
  } catch (error) {
    return { ok: false, message: `${modelId} could not be deleted: ${String(error)}` };
  }
  return { ok: false, message: "Delete this model in its own app." };
}

/** A Strata model: its run config, start script and log, and the weights the config names. */
function deleteStrataModel(modelId: string): LocalModelActionResult {
  let removed = false;
  for (const folder of MODEL_FOLDERS.strata ?? []) {
    let names: string[] = [];
    try {
      names = NodeFS.readdirSync(folder);
    } catch {
      continue;
    }
    for (const name of names.filter((entry) => /^strata-.+\.json$/i.test(entry))) {
      const path = NodePath.join(folder, name);
      let config: Record<string, unknown>;
      try {
        config = record(JSON.parse(NodeFS.readFileSync(path, "utf8")));
      } catch {
        continue;
      }
      const id = str(config.model_name) ?? name.replace(/^strata-|\.json$/gi, "");
      if (id.toLowerCase() !== modelId.toLowerCase()) continue;
      const weights = list(config.args).find(
        (arg): arg is string => typeof arg === "string" && /\.(gguf|strata)$/i.test(arg),
      );
      if (weights && NodeFS.existsSync(weights)) deleteModelFile(weights);
      const stem = name.replace(/^strata-|\.json$/gi, "");
      for (const extra of [name, `${name}.bak`, `strata-${stem}.log`, `run-${stem}.bat`]) {
        NodeFS.rmSync(NodePath.join(folder, extra), { force: true });
      }
      removed = true;
    }
  }
  // A model file in Strata's models folder without a run config.
  if (!removed) {
    for (const dir of strataDataDirs()) {
      const file = modelFilesInWithPath(NodePath.join(dir, "models")).find(
        (entry) => entry.id.toLowerCase() === modelId.toLowerCase(),
      );
      if (file) {
        deleteModelFile(file.path);
        removed = true;
      }
    }
  }
  return removed
    ? { ok: true, message: `${modelId} is deleted.` }
    : { ok: false, message: "That model is no longer there." };
}

function modelFilesInWithPath(root: string): ReadonlyArray<{ id: string; path: string }> {
  const found: Array<{ id: string; path: string }> = [];
  const walk = (dir: string, level: number) => {
    if (level > 4) return;
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(path, level + 1);
      else if (/\.(gguf|strata)$/i.test(entry.name))
        found.push({ id: entry.name.replace(/\.(gguf|strata)$/i, ""), path });
    }
  };
  walk(root, 0);
  return found;
}

function stopChat(jobId: string): LocalModelActionResult {
  jobs.get(jobId)?.controller.abort();
  return { ok: true };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

setEngineHardwareSource(readHardware);
// The gateway is part of the T5 server: one URL for chats, the model picker and agents.
void startEngineGateway();

export const LocalModels = {
  snapshot: Effect.promise(() => snapshot()),
  search: (input: { readonly query: string }) =>
    Effect.promise(() => search(input.query).catch(() => [])),
  engine: Effect.sync(engineLoad),
  download: (input: { readonly id: string }) => Effect.promise(() => download(input.id)),
  chatStart: (input: {
    readonly target: PlainChatTarget;
    readonly messages: ReadonlyArray<PlainChatMessage>;
    readonly options?: PlainChatOptions | undefined;
    /** The provider instance's API key, read from its settings on the server. */
    readonly apiKey?: string | undefined;
  }) => Effect.sync(() => startChat(input.target, input.messages, input.options, input.apiKey)),
  chatPoll: (input: { readonly jobId: string }) => Effect.sync(() => pollChat(input.jobId)),
  chatStop: (input: { readonly jobId: string }) => Effect.sync(() => stopChat(input.jobId)),
};
