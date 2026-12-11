// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalFetch:off globalTimers:off
// T5 Code: local models. Finds the local runtimes (Ollama, LM Studio, Bionic, Jan, Strata,
// Magnitude), the models they hold, and plans for each model how it spreads over the memory tiers:
// VRAM (hot), RAM (warm) and SSD (cold). The speed estimate follows from how many bytes a token reads
// from each tier. Strata (MIT) and Magnitude (Apache-2.0) do that tiering themselves for large and
// mixture-of-experts models; T5 talks to them over their OpenAI-compatible APIs and uses no code of
// theirs. Downloads go through Ollama. Plain chats send messages straight to a model, no agent.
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
  PlainChatPollResult,
  PlainChatTarget,
} from "@t3tools/contracts";
import { ensureLocalService } from "@t3tools/provider-opencode/server/localServices";
import { relayRouteUrl } from "@t3tools/provider-opencode/server/usageRelay";
import * as Effect from "effect/Effect";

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
    gpuCache = { name: null, vramGb: null };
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
    id: "magnitude",
    name: "Magnitude",
    origin: process.env.T5_MAGNITUDE_URL?.replace(/\/v1\/?$/, "") ?? "http://127.0.0.1:8000",
    websiteUrl: "https://magnitude.dev",
    tiered: true,
    installPaths: [
      NodePath.join(localAppData, "Programs", "Magnitude"),
      NodePath.join(programFiles, "Magnitude"),
      NodePath.join(home, ".magnitude"),
    ],
  },
];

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
}

// Ollama library tags at their default 4-bit quantization.
const CATALOG: ReadonlyArray<CatalogEntry> = [
  {
    id: "qwen3:4b",
    name: "Qwen3 4B",
    family: "qwen",
    description: "Small and quick, thinks before it answers.",
    sizeGb: 2.5,
    parameters: "4B",
    tags: ["chat", "reasoning"],
  },
  {
    id: "qwen3:8b",
    name: "Qwen3 8B",
    family: "qwen",
    description: "Strong all-rounder for most GPUs.",
    sizeGb: 5.2,
    parameters: "8B",
    tags: ["chat", "reasoning", "tools"],
  },
  {
    id: "qwen3:14b",
    name: "Qwen3 14B",
    family: "qwen",
    description: "Better answers, needs about 10 GB.",
    sizeGb: 9.3,
    parameters: "14B",
    tags: ["chat", "reasoning", "tools"],
  },
  {
    id: "qwen3:30b-a3b",
    name: "Qwen3 30B A3B",
    family: "qwen",
    description: "Mixture of experts: big model, small cost per token.",
    sizeGb: 19,
    parameters: "30B (3B active)",
    tags: ["moe", "reasoning", "tools"],
  },
  {
    id: "qwen3-coder:30b-a3b",
    name: "Qwen3 Coder 30B A3B",
    family: "qwen",
    description: "Coding model with tool use, mixture of experts.",
    sizeGb: 19,
    parameters: "30B (3B active)",
    tags: ["code", "moe", "tools"],
  },
  {
    id: "qwen3:32b",
    name: "Qwen3 32B",
    family: "qwen",
    description: "Dense 32B for 24 GB GPUs.",
    sizeGb: 20,
    parameters: "32B",
    tags: ["chat", "reasoning"],
  },
  {
    id: "gpt-oss:20b",
    name: "gpt-oss 20B",
    family: "openai",
    description: "OpenAI's open-weight model, mixture of experts.",
    sizeGb: 14,
    parameters: "21B (3.6B active)",
    tags: ["moe", "reasoning", "tools"],
  },
  {
    id: "gpt-oss:120b",
    name: "gpt-oss 120B",
    family: "openai",
    description: "Large open-weight model; spreads over VRAM, RAM and SSD.",
    sizeGb: 65,
    parameters: "117B (5.1B active)",
    tags: ["moe", "reasoning", "tools"],
  },
  {
    id: "gemma3:4b",
    name: "Gemma 3 4B",
    family: "gemma",
    description: "Google's small model, reads images.",
    sizeGb: 3.3,
    parameters: "4B",
    tags: ["chat", "vision"],
  },
  {
    id: "gemma3:12b",
    name: "Gemma 3 12B",
    family: "gemma",
    description: "Good mid-size model with vision.",
    sizeGb: 8.1,
    parameters: "12B",
    tags: ["chat", "vision"],
  },
  {
    id: "gemma3:27b",
    name: "Gemma 3 27B",
    family: "gemma",
    description: "Google's largest open Gemma.",
    sizeGb: 17,
    parameters: "27B",
    tags: ["chat", "vision"],
  },
  {
    id: "llama3.2:3b",
    name: "Llama 3.2 3B",
    family: "llama",
    description: "Tiny and fast, runs anywhere.",
    sizeGb: 2,
    parameters: "3B",
    tags: ["chat"],
  },
  {
    id: "llama3.1:8b",
    name: "Llama 3.1 8B",
    family: "llama",
    description: "Meta's classic 8B.",
    sizeGb: 4.9,
    parameters: "8B",
    tags: ["chat", "tools"],
  },
  {
    id: "deepseek-r1:8b",
    name: "DeepSeek R1 8B",
    family: "deepseek",
    description: "Reasoning model distilled to 8B.",
    sizeGb: 5.2,
    parameters: "8B",
    tags: ["reasoning"],
  },
  {
    id: "deepseek-r1:14b",
    name: "DeepSeek R1 14B",
    family: "deepseek",
    description: "Reasoning model distilled to 14B.",
    sizeGb: 9,
    parameters: "14B",
    tags: ["reasoning"],
  },
  {
    id: "mistral-small3.2:24b",
    name: "Mistral Small 3.2",
    family: "mistral",
    description: "Mistral's 24B with vision and tools.",
    sizeGb: 15,
    parameters: "24B",
    tags: ["chat", "vision", "tools"],
  },
  {
    id: "devstral:24b",
    name: "Devstral 24B",
    family: "mistral",
    description: "Mistral's agentic coding model.",
    sizeGb: 14,
    parameters: "24B",
    tags: ["code", "tools"],
  },
  {
    id: "phi4:14b",
    name: "Phi-4 14B",
    family: "phi",
    description: "Microsoft's compact reasoning model.",
    sizeGb: 9.1,
    parameters: "14B",
    tags: ["chat", "reasoning"],
  },
  {
    id: "qwen2.5-coder:7b",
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

async function download(id: string): Promise<LocalModelActionResult> {
  if (!CATALOG.some((entry) => entry.id === id)) return { ok: false, message: "Unknown model." };
  if (downloads.get(id)?.status === "running") return { ok: true };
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
          spec.id === "ollama" ? await ollamaModels(spec.origin) : await openAiModels(spec.origin),
        );
      }
    }),
  );
  const seenOrigins = new Set<string>();
  for (const spec of RUNTIMES) {
    const live = probed.get(spec.origin);
    const isInstalled = installed(spec);
    // LM Studio and Bionic share a port; the one installed owns it.
    const running = live !== undefined && (!seenOrigins.has(spec.origin) || isInstalled);
    if (!isInstalled && !running) continue;
    runtimes.push({
      id: spec.id,
      name: spec.name,
      installed: isInstalled,
      running,
      baseUrl: `${spec.origin}/v1`,
      websiteUrl: spec.websiteUrl,
      tiered: spec.tiered,
    });
    const raw =
      running && !seenOrigins.has(spec.origin)
        ? live
        : running
          ? []
          : (MODEL_FOLDERS[spec.id] ?? []).flatMap((folder) => modelFilesIn(folder));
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
      });
    }
  }
  const installedIds = new Set(models.filter((m) => m.runtime === "ollama").map((m) => m.id));
  const memory = (hardware.vramGb ?? 0) + hardware.ramGb * 0.6;
  const catalog: LocalCatalogModel[] = CATALOG.map((entry) => {
    const plan = planTiers(entry.sizeGb, hardware, entry.id);
    return {
      ...entry,
      tags: [...entry.tags],
      installed: installedIds.has(entry.id) || installedIds.has(`${entry.id}:latest`),
      plan,
      recommended: false,
    };
  });
  // Top picks: the best models that still run at a usable speed here.
  const usable = catalog
    .filter((entry) => entry.sizeGb <= memory && entry.plan.tokensPerSecond >= 8)
    .sort((a, b) => b.sizeGb - a.sizeGb);
  const picks = new Set(usable.slice(0, 4).map((entry) => entry.id));
  return {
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
  tokens: number;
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

async function chatBaseUrl(target: PlainChatTarget): Promise<string> {
  if (target.providerInstanceId) {
    const relay = await relayRouteUrl(target.providerInstanceId);
    if (relay) return relay;
  }
  return target.baseUrl.replace(/\/+$/, "");
}

function startChat(
  target: PlainChatTarget,
  messages: ReadonlyArray<PlainChatMessage>,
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
      const base = await chatBaseUrl(target);
      await ensureLocalService(base);
      const response = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: target.model, messages, stream: true }),
        signal: job.controller.signal,
      });
      if (!response.ok || !response.body) {
        const detail = await response.text().catch(() => "");
        throw new Error(`The model server answered ${response.status}. ${detail.slice(0, 300)}`);
      }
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
          const data = line.replace(/^data:\s*/, "").trim();
          if (!data || data === "[DONE]") continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch {
            continue;
          }
          const delta = record(record(list(record(parsed).choices)[0]).delta);
          const piece = str(delta.content) ?? "";
          if (piece) {
            job.firstTokenAt ??= Date.now();
            job.text += piece;
            job.tokens += 1;
          }
        }
      }
    } catch (cause) {
      if (!job.controller.signal.aborted) {
        job.error = cause instanceof Error ? cause.message : "The chat failed.";
      }
    } finally {
      job.done = true;
    }
  })();
  return { jobId };
}

function pollChat(jobId: string): PlainChatPollResult {
  const job = jobs.get(jobId);
  if (!job) return { text: "", done: true, error: "This answer is no longer there." };
  job.touchedAt = Date.now();
  const seconds = job.firstTokenAt ? (Date.now() - job.firstTokenAt) / 1000 : 0;
  return {
    text: job.text,
    done: job.done,
    ...(job.error ? { error: job.error } : {}),
    ...(seconds > 0.5 ? { tokensPerSecond: round1(job.tokens / seconds) } : {}),
  };
}

function stopChat(jobId: string): LocalModelActionResult {
  jobs.get(jobId)?.controller.abort();
  return { ok: true };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export const LocalModels = {
  snapshot: Effect.promise(() => snapshot()),
  download: (input: { readonly id: string }) => Effect.promise(() => download(input.id)),
  chatStart: (input: {
    readonly target: PlainChatTarget;
    readonly messages: ReadonlyArray<PlainChatMessage>;
  }) => Effect.sync(() => startChat(input.target, input.messages)),
  chatPoll: (input: { readonly jobId: string }) => Effect.sync(() => pollChat(input.jobId)),
  chatStop: (input: { readonly jobId: string }) => Effect.sync(() => stopChat(input.jobId)),
};
