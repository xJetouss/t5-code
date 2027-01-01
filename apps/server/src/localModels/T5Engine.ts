// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-timers -- Local model runtimes are plain Node: files, processes, HTTP and timers outside Effect.
// T5 Code: T5 Engine, the built-in local model runner. It drives llama.cpp's llama-server (MIT,
// github.com/ggml-org/llama.cpp) and plans every launch for this computer's memory tiers, the way
// Strata and Splash do it on their platforms:
// - VRAM (hot): attention, shared weights and as many mixture-of-experts layers as fit.
// - RAM (warm): the remaining expert layers, computed on the CPU next to the GPU (--n-cpu-moe).
// - SSD (cold): weights that fit in neither stay memory-mapped and stream from the drive.
// - 8-bit KV cache with flash attention (Splash keeps its KV cache in INT8 too), prompt-prefix reuse
//   between turns, one CPU thread per physical core, and tool-call templates so agents work.
// A small OpenAI-compatible gateway in front of it lists every GGUF model on this computer and
// loads the one a request names, so chats, the model picker and OpenCode agents all use one URL.
// On computers without a graphics card ik_llama.cpp, built for exactly this processor, runs the models
// instead, the fastest way measured for each (EngineTuning.ts); openset-llm runs Bonsai models.
// No Strata, Magnitude or Splash code is used: their engines are Metal-, CUDA- or Rust-specific
// products; T5 applies the same ideas through llama-server's own options.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  LocalEngineLoad,
  LocalEngineStatus,
  LocalHardware,
  LocalModelActionResult,
} from "@t3tools/contracts/localModels";

import {
  aicoreModelsDir,
  companionsOf,
  type CpuEngine,
  fileBytes,
  findCpuEngine,
  modelParts,
  needsOpenset,
} from "./EngineFiles.ts";
import {
  measurementsOf,
  pauseTuning,
  stopChild,
  type TuningCandidate,
  tuneWhenIdle,
} from "./EngineTuner.ts";
import {
  bestWay,
  fittingWay,
  measuredSpeed,
  type ModelTraits,
  modelTraits,
  tuningStamp,
  usableRam,
  type Way,
  wayFits,
  wayLaunch,
} from "./EngineTuning.ts";
import { speedMeter } from "./SpeedMeter.ts";
import { readThinking, withThinking } from "./ThinkingLevels.ts";

const GB = 1024 ** 3;
const home = NodeOS.homedir();
// oxlint-disable-next-line t3code/no-global-process-runtime -- the engine runs outside the Effect runtime, like the gateway it serves.
const IS_WINDOWS = NodeOS.platform() === "win32";
// oxlint-disable-next-line t3code/no-global-process-runtime -- as above.
const IS_LINUX = NodeOS.platform() === "linux";

const ENGINE_PORT = Number(process.env.T5_ENGINE_PORT ?? 11435);
const BACKEND_PORT = ENGINE_PORT + 1;
const TUNING_PORT = ENGINE_PORT + 2;
export const ENGINE_BASE_URL = `http://127.0.0.1:${ENGINE_PORT}/v1`;

// ── Where the engine and its models live ──────────────────────────────────────────────────────

const STATE_FILE = NodePath.join(home, ".t3-fork", "caches", "t5-engine.json");

function freeBytes(path: string): number {
  try {
    const stats = NodeFS.statfsSync(path);
    return stats.bavail * stats.bsize;
  } catch {
    return 0;
  }
}

function readState(): Record<string, unknown> {
  try {
    return JSON.parse(NodeFS.readFileSync(STATE_FILE, "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function writeState(state: Record<string, unknown>): void {
  NodeFS.mkdirSync(NodePath.dirname(STATE_FILE), { recursive: true });
  NodeFS.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

let rootCache: string | undefined;

/** Local fixed disks only: never a network, cloud or removable drive. */
function localFixedDrives(): ReadonlyArray<string> {
  try {
    const out = NodeChildProcess.execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        // rclone and other virtual drives report as fixed disks too; only real file systems count.
        "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Where-Object { $_.FileSystem -in 'NTFS','ReFS','exFAT' } | ForEach-Object { $_.DeviceID }",
      ],
      { encoding: "utf8", timeout: 8000, windowsHide: true },
    );
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^[A-Z]:$/i.test(line))
      .map((line) => `${line}\\`);
  } catch {
    return [];
  }
}

/**
 * The T5 folder for the engine and downloaded models. Models are large, so it goes on the drive
 * with the most free space (on Windows often not C:), chosen once and remembered.
 */
export function t5Root(): string {
  if (rootCache) return rootCache;
  const fromEnv = process.env.T5_DATA_DIR;
  if (fromEnv) return (rootCache = fromEnv);
  try {
    const saved = JSON.parse(NodeFS.readFileSync(STATE_FILE, "utf8")) as { root?: unknown };
    if (typeof saved.root === "string" && NodeFS.existsSync(saved.root)) {
      return (rootCache = saved.root);
    }
  } catch {}
  let best = NodePath.join(home, ".t5");
  if (IS_WINDOWS) {
    let bestFree = freeBytes(home);
    for (const drive of localFixedDrives()) {
      const free = freeBytes(drive);
      if (free > bestFree + 20 * GB) {
        bestFree = free;
        best = NodePath.join(drive, "T5");
      }
    }
  }
  rootCache = best;
  try {
    NodeFS.mkdirSync(NodePath.dirname(STATE_FILE), { recursive: true });
    NodeFS.writeFileSync(STATE_FILE, JSON.stringify({ root: best }, null, 2));
  } catch {}
  return best;
}

export const modelsDir = () => NodePath.join(t5Root(), "models");

/**
 * Moves where new models (and the engine) go. Models already downloaded stay where they are;
 * the old folder is still searched, so they keep working.
 */
export function setT5Root(folder: string): void {
  NodeFS.mkdirSync(folder, { recursive: true });
  let saved: Record<string, unknown> = {};
  try {
    saved = JSON.parse(NodeFS.readFileSync(STATE_FILE, "utf8")) as Record<string, unknown>;
  } catch {}
  const previous = t5Root();
  if (previous !== folder) {
    const earlier = Array.isArray(saved.earlierRoots) ? saved.earlierRoots : [];
    saved.earlierRoots = [...new Set([...earlier, previous])].filter(
      (path): path is string => typeof path === "string" && path !== folder,
    );
  }
  saved.root = folder;
  NodeFS.mkdirSync(NodePath.dirname(STATE_FILE), { recursive: true });
  NodeFS.writeFileSync(STATE_FILE, JSON.stringify(saved, null, 2));
  rootCache = folder;
  invalidateEngineModels();
}

/** Folders T5 used before the folder was moved. */
function earlierRoots(): ReadonlyArray<string> {
  try {
    const saved = JSON.parse(NodeFS.readFileSync(STATE_FILE, "utf8")) as {
      earlierRoots?: unknown;
    };
    return Array.isArray(saved.earlierRoots)
      ? saved.earlierRoots.filter((path): path is string => typeof path === "string")
      : [];
  } catch {
    return [];
  }
}

const earlierModelDirs = () => earlierRoots().map((root) => NodePath.join(root, "models"));

/**
 * Speculative-decoding helpers (MTP heads, DFlash/DSpark drafters, EAGLE, Medusa) ship as GGUF
 * files next to the real weights, but are no chat model of their own.
 */
export function isDraftModelFile(name: string): boolean {
  return /(^|[\\/])(mtp|dflash|dspark|draft|drafter|eagle\d*|medusa)[-_.]/i.test(name);
}
const engineDir = () => NodePath.join(t5Root(), "engine");

function findFile(root: string, name: string, depth = 3): string | null {
  if (depth < 0) return null;
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase() === name) return NodePath.join(root, entry.name);
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const hit = findFile(NodePath.join(root, entry.name), name, depth - 1);
      if (hit) return hit;
    }
  }
  return null;
}

/** llama-server: T5's own copy, then T5_LLAMA_SERVER, then one on the PATH. */
function enginePath(): string | null {
  const exe = IS_WINDOWS ? "llama-server.exe" : "llama-server";
  // The engine stays where it was installed when the folder moves.
  for (const dir of [engineDir(), ...earlierRoots().map((root) => NodePath.join(root, "engine"))]) {
    const own = findFile(dir, exe);
    if (own) return own;
  }
  const fromEnv = process.env.T5_LLAMA_SERVER;
  if (fromEnv && NodeFS.existsSync(fromEnv)) return fromEnv;
  for (const dir of (process.env.PATH ?? "").split(NodePath.delimiter)) {
    if (!dir) continue;
    const candidate = NodePath.join(dir, exe);
    if (NodeFS.existsSync(candidate)) return candidate;
  }
  return null;
}

// ── Which engine runs a model ─────────────────────────────────────────────────────────────────

/** T5 runs these itself; they share one gateway, port and model list. */
export type OwnEngine = "t5engine" | "ikllama";

const engineRoots = () => [t5Root(), ...earlierRoots()];
const ikEngine = () => findCpuEngine("ikllama", engineRoots());
const opensetEngine = () => findCpuEngine("openset", engineRoots());

/** What is installed of the engines for processors, T5's own or AiCore's. */
export function cpuEngineInstalled(id: "ikllama" | "openset"): boolean {
  return findCpuEngine(id, engineRoots()) !== null;
}

/** ik_llama.cpp has no graphics card support, so it is the default only without a card. */
function ownEngine(): OwnEngine {
  const saved = readState().ownEngine;
  if (saved === "t5engine") return enginePath() !== null ? "t5engine" : "ikllama";
  if (saved === "ikllama") return ikEngine() !== null ? "ikllama" : "t5engine";
  const cpuOnly = (hardwareSource().vramGb ?? 0) < MIN_VRAM_GB;
  return (cpuOnly || enginePath() === null) && ikEngine() !== null ? "ikllama" : "t5engine";
}

/** Models ik_llama.cpp could not load since T5 started; llama.cpp takes them. */
const ikFailed = new Set<string>();

type Runner =
  | { readonly id: "t5engine"; readonly exe: string }
  | { readonly id: "ikllama" | "openset"; readonly exe: string; readonly engine: CpuEngine };

/** The engine for a model, or null when none is installed. */
function runnerFor(model: EngineModel): Runner | null {
  if (needsOpenset(model.id)) {
    const engine = opensetEngine();
    return engine && { id: "openset", exe: engine.path, engine };
  }
  const llama = enginePath();
  if (ownEngine() === "ikllama" && !(ikFailed.has(model.path) && llama !== null)) {
    const engine = ikEngine();
    if (engine) return { id: "ikllama", exe: engine.path, engine };
  }
  return llama === null ? null : { id: "t5engine", exe: llama };
}

export const llamaInstalled = () => enginePath() !== null;

const anyEngineInstalled = () =>
  enginePath() !== null || ikEngine() !== null || opensetEngine() !== null;

// ── GGUF metadata ─────────────────────────────────────────────────────────────────────────────

export interface GgufInfo {
  readonly architecture: string | null;
  readonly name: string | null;
  readonly blockCount: number | null;
  readonly expertCount: number | null;
  readonly expertUsedCount: number | null;
  readonly contextLength: number | null;
  /** Multi-token-prediction layers shipped in the file (nextn), usable as a built-in drafter. */
  readonly nextnLayers: number | null;
  /** The Jinja template that turns a conversation into the model's own format. */
  readonly chatTemplate: string | null;
}

const ggufCache = new Map<string, { readonly mtime: number; readonly info: GgufInfo }>();

/** Reads the header keys T5 needs from a GGUF file, without loading the weights. */
export function readGguf(path: string): GgufInfo | null {
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.statSync(path);
  } catch {
    return null;
  }
  const cached = ggufCache.get(path);
  if (cached && cached.mtime === stat.mtimeMs) return cached.info;
  let fd: number;
  try {
    fd = NodeFS.openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const CHUNK = 1 << 20;
    let buffer = Buffer.alloc(0);
    let base = 0; // file offset of buffer[0]
    let offset = 0; // absolute read position
    const ensure = (bytes: number) => {
      while (offset + bytes > base + buffer.length) {
        // A skipped array may end past what was read.
        if (offset > base + buffer.length) {
          buffer = Buffer.alloc(0);
          base = offset;
        }
        const chunk = Buffer.alloc(CHUNK);
        const read = NodeFS.readSync(fd, chunk, 0, CHUNK, base + buffer.length);
        if (read <= 0) throw new Error("eof");
        buffer = Buffer.concat([buffer.subarray(offset - base), chunk.subarray(0, read)]);
        base = offset;
      }
    };
    const u32 = () => {
      ensure(4);
      const value = buffer.readUInt32LE(offset - base);
      offset += 4;
      return value;
    };
    const u64 = () => {
      ensure(8);
      const value = Number(buffer.readBigUInt64LE(offset - base));
      offset += 8;
      return value;
    };
    const string = () => {
      const length = u64();
      ensure(length);
      const value = buffer.toString("utf8", offset - base, offset - base + length);
      offset += length;
      return value;
    };
    const SIZES: Record<number, number> = {
      0: 1,
      1: 1,
      2: 2,
      3: 2,
      4: 4,
      5: 4,
      6: 4,
      7: 1,
      10: 8,
      11: 8,
      12: 8,
    };
    const scalar = (type: number): number | string | null => {
      if (type === 8) return string();
      const size = SIZES[type];
      if (size === undefined) throw new Error("type");
      ensure(size);
      const at = offset - base;
      offset += size;
      switch (type) {
        case 0:
        case 7:
          return buffer.readUInt8(at);
        case 1:
          return buffer.readInt8(at);
        case 2:
          return buffer.readUInt16LE(at);
        case 3:
          return buffer.readInt16LE(at);
        case 4:
          return buffer.readUInt32LE(at);
        case 5:
          return buffer.readInt32LE(at);
        case 6:
          return buffer.readFloatLE(at);
        case 10:
          return Number(buffer.readBigUInt64LE(at));
        case 11:
          return Number(buffer.readBigInt64LE(at));
        default:
          return buffer.readDoubleLE(at);
      }
    };
    const skipArray = () => {
      const type = u32();
      const length = u64();
      if (type === 8) {
        for (let index = 0; index < length; index += 1) {
          const size = u64();
          offset += size;
        }
      } else {
        offset += length * (SIZES[type] ?? 0);
      }
    };
    ensure(4);
    if (buffer.toString("ascii", 0, 4) !== "GGUF") return null;
    offset = 4;
    u32(); // version
    u64(); // tensor count
    const kvCount = u64();
    const values = new Map<string, number | string | null>();
    for (let index = 0; index < kvCount; index += 1) {
      const key = string();
      const type = u32();
      if (type === 9) skipArray();
      else values.set(key, scalar(type));
    }
    const architecture =
      typeof values.get("general.architecture") === "string"
        ? (values.get("general.architecture") as string)
        : null;
    const numberKey = (suffix: string) => {
      const value = architecture ? values.get(`${architecture}.${suffix}`) : undefined;
      return typeof value === "number" && value > 0 ? value : null;
    };
    const info: GgufInfo = {
      architecture,
      name:
        typeof values.get("general.name") === "string"
          ? (values.get("general.name") as string)
          : null,
      blockCount: numberKey("block_count"),
      expertCount: numberKey("expert_count"),
      expertUsedCount: numberKey("expert_used_count"),
      contextLength: numberKey("context_length"),
      nextnLayers: numberKey("nextn_predict_layers"),
      chatTemplate:
        typeof values.get("tokenizer.chat_template") === "string"
          ? (values.get("tokenizer.chat_template") as string)
          : null,
    };
    ggufCache.set(path, { mtime: stat.mtimeMs, info });
    return info;
  } catch {
    return null;
  } finally {
    NodeFS.closeSync(fd);
  }
}

// ── GGUF files on this computer ───────────────────────────────────────────────────────────────

export interface EngineModel {
  /** The id requests use: the file name without .gguf (first shard for split models). */
  readonly id: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly source: string;
  /** The file that turns images into tokens; without it the model sees none. */
  readonly mmproj?: string | null;
  /** A DFlash model that proposes tokens (ik_llama.cpp). */
  readonly draft?: string | null;
}

/** AiCore keeps a list of its models, so T5 runs them but never deletes their files. */
export const AICORE_SOURCE = "AiCore";

function modelRoots(): ReadonlyArray<readonly [string, string]> {
  return [
    [modelsDir(), "T5"],
    ...earlierModelDirs().map((dir) => [dir, "T5"] as const),
    [aicoreModelsDir(), AICORE_SOURCE],
    [NodePath.join(home, ".lmstudio", "models"), "LM Studio"],
    [NodePath.join(home, ".cache", "lm-studio", "models"), "LM Studio"],
    [NodePath.join(home, "jan", "models"), "Jan"],
    [NodePath.join(home, ".cache", "huggingface", "hub"), "Hugging Face"],
  ];
}

let modelsCache:
  | {
      readonly at: number;
      readonly models: ReadonlyArray<EngineModel>;
      readonly drafts: ReadonlyArray<EngineModel>;
    }
  | undefined;

export function engineModels(): ReadonlyArray<EngineModel> {
  if (modelsCache && Date.now() - modelsCache.at < 5000) return modelsCache.models;
  const found = new Map<string, EngineModel>();
  const drafts: EngineModel[] = [];
  for (const [root, source] of modelRoots()) {
    const walk = (dir: string, level: number) => {
      if (level > 5 || found.size > 400) return;
      let entries: NodeFS.Dirent[];
      try {
        entries = NodeFS.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const path = NodePath.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(path, level + 1);
          continue;
        }
        if (!/\.gguf$/i.test(entry.name) || /mmproj|\.part$/i.test(entry.name)) continue;
        if (isDraftModelFile(entry.name)) {
          const id = entry.name.replace(/\.gguf$/i, "");
          drafts.push({ id, path, sizeBytes: fileBytes(path), source });
          continue;
        }
        const shard = /-(\d{5})-of-\d{5}\.gguf$/i.exec(entry.name);
        if (shard && shard[1] !== "00001") continue;
        // A split model is as big as all of its parts, and only runs with all of them.
        const sizes = modelParts(path).map(fileBytes);
        if (sizes.includes(0)) continue;
        const size = sizes.reduce((sum, bytes) => sum + bytes, 0);
        const id = entry.name.replace(/(-\d{5}-of-\d{5})?\.gguf$/i, "");
        // Speech, vision-encoder and embedding models are not chat models.
        const architecture = readGguf(path)?.architecture ?? "";
        if (/parakeet|whisper|clip|bert|wav|encodec|embed/i.test(architecture)) continue;
        if (!found.has(id))
          found.set(id, { id, path, sizeBytes: size, source, ...companionsOf(path) });
      }
    };
    walk(root, 0);
  }
  const models = [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
  modelsCache = { at: Date.now(), models, drafts };
  return models;
}

/** Drafter files on disk without the model they speed up: shown so they can be deleted. */
export function engineDraftFiles(): ReadonlyArray<EngineModel> {
  const used = ikEngine() ? new Set(engineModels().map((model) => model.draft)) : new Set();
  engineModels();
  return (modelsCache?.drafts ?? []).filter(
    (draft) => draft.source !== AICORE_SOURCE && !used.has(draft.path),
  );
}

export function invalidateEngineModels(): void {
  modelsCache = undefined;
}

// ── Launch plan ───────────────────────────────────────────────────────────────────────────────

let helpCache: string | undefined;

function engineHelp(exe: string): string {
  if (helpCache !== undefined) return helpCache;
  try {
    const result = NodeChildProcess.spawnSync(exe, ["--help"], {
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    });
    helpCache = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  } catch {
    helpCache = "";
  }
  return helpCache;
}

export interface LaunchPlan {
  readonly args: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  /** Whether the part that reads images is loaded too. */
  readonly vision?: boolean;
  readonly gpuLayers: number;
  readonly cpuMoeLayers: number;
  readonly contextTokens: number;
  readonly summary: string;
}

/** Physical cores: llama.cpp runs best with one thread per core, not per SMT thread. */
function physicalCores(): number {
  const logical = NodeOS.cpus().length;
  return Math.max(1, logical >= 8 ? Math.round(logical / 2) : logical);
}

/** KV cache size at 8 bits for a context, from the layer count (grouped-query attention). */
function kvGb(contextTokens: number, blocks: number): number {
  return (contextTokens * blocks * 2 * 1024) / GB;
}

/** An installed model of the same family, at most a sixth of the size, to draft tokens. */
function draftModelFor(model: EngineModel, info: GgufInfo | null): EngineModel | null {
  if (!info?.architecture || model.sizeBytes < 2.5 * GB) return null;
  const family = info.architecture.replace(/moe$/i, "");
  const candidates = engineModels().filter((other) => {
    if (other.path === model.path || other.sizeBytes > model.sizeBytes / 6) return false;
    const otherArch = readGguf(other.path)?.architecture?.replace(/moe$/i, "");
    return otherArch === family;
  });
  return candidates.sort((a, b) => b.sizeBytes - a.sizeBytes)[0] ?? null;
}

/** Below this a card is integrated graphics (or too small to help). */
const MIN_VRAM_GB = 2;

const MAX_CONTEXT = 32_768;

const contextFor = (info: GgufInfo | null) => Math.min(info?.contextLength ?? 8192, MAX_CONTEXT);

const traitsOf = (model: EngineModel): ModelTraits =>
  modelTraits(
    modelParts(model.path),
    model.sizeBytes,
    // With a mixture of experts the proposals cost more than they save.
    model.draft && (readGguf(model.path)?.expertCount ?? 0) <= 1 ? fileBytes(model.draft) : null,
  );

const LAYOUT_NOTES = {
  file: "read from the file as needed",
  rows: "weights rearranged for the processor",
  codes: "weights as plain codes",
  experts: "weights and experts as plain codes",
} as const;
const GUESS_NOTES = {
  repeats: "continues repeats",
  layer: "guesses with its own layer",
  draft: "guesses with a small model",
} as const;

/**
 * ik_llama.cpp: the fastest measured way that fits into RAM. When that way only fits without the
 * image part, the model starts without it, and again with it once a request holds an image.
 */
export function planIk(
  model: EngineModel,
  hardware: LocalHardware,
  measured: Parameters<typeof bestWay>[0],
  needVision: boolean,
  options: { readonly way?: Way; readonly port?: number } = {},
): LaunchPlan {
  const traits = traitsOf(model);
  const contextTokens = contextFor(readGguf(model.path));
  const freeBytes = usableRam(hardware.freeRamGb * GB, hardware.ramGb * GB);
  const best = bestWay(measured, traits);
  const fitting = (visionBytes: number) =>
    fittingWay(best, traits, { contextTokens, freeBytes, visionBytes });
  const visionBytes = fileBytes(model.mmproj);
  const seeing = fitting(visionBytes);
  const blind = fitting(0);
  const vision =
    options.way === undefined &&
    visionBytes > 0 &&
    (needVision || (seeing.layout === blind.layout && seeing.guess === blind.guess));
  const way = options.way ?? (vision ? seeing : blind);
  const launch = wayLaunch(way, model.draft ?? null);
  return {
    args: [
      "-m",
      model.path,
      "--host",
      "127.0.0.1",
      "--port",
      String(options.port ?? BACKEND_PORT),
      "--jinja",
      "--ctx-size",
      String(contextTokens),
      "--parallel",
      "1",
      ...(vision && model.mmproj ? ["--mmproj", model.mmproj] : []),
      // The word-sequence table stays on the SSD: a token needs only a few of its rows.
      ...(traits.table ? ["--defer-ple"] : []),
      ...launch.args,
    ],
    env: launch.env,
    vision,
    gpuLayers: 0,
    cpuMoeLayers: 0,
    contextTokens,
    summary: `ik_llama.cpp on the CPU, ${LAYOUT_NOTES[way.layout]}, ${GUESS_NOTES[way.guess]}; ${contextTokens.toLocaleString("en")} token context`,
  };
}

/** openset-llm: small blocks and no memory for old prompts are fastest for Bonsai models. */
function planOpenset(model: EngineModel): LaunchPlan {
  const contextTokens = contextFor(readGguf(model.path));
  return {
    args: [
      "-m",
      model.path,
      "--host",
      "127.0.0.1",
      "--port",
      String(BACKEND_PORT),
      "--jinja",
      "--ctx-size",
      String(contextTokens),
      "-ub",
      "256",
      "--parallel",
      "1",
      "--cache-ram",
      "0",
      "--ctx-checkpoints",
      "1",
      ...(model.mmproj ? ["--mmproj", model.mmproj] : []),
    ],
    vision: Boolean(model.mmproj),
    gpuLayers: 0,
    cpuMoeLayers: 0,
    contextTokens,
    summary: `openset-llm on the CPU; ${contextTokens.toLocaleString("en")} token context`,
  };
}

function planFor(runner: Runner, model: EngineModel, needVision: boolean): LaunchPlan {
  const hardware = hardwareSource();
  if (runner.id === "openset") return planOpenset(model);
  if (runner.id === "t5engine") return planLaunch(model, hardware, engineHelp(runner.exe));
  const stamp = tuningStamp(runner.engine.version, traitsOf(model));
  return planIk(model, hardware, measurementsOf(model.path, stamp), needVision);
}

/** The model's speed here, once ik_llama.cpp's fastest way for it has been measured. */
export function measuredTokensPerSecond(model: EngineModel): number | null {
  const runner = runnerFor(model);
  if (runner?.id !== "ikllama") return null;
  const traits = traitsOf(model);
  const measured = measurementsOf(model.path, tuningStamp(runner.engine.version, traits));
  return measuredSpeed(measured, bestWay(measured, traits)) || null;
}

/** T5's own engine that runs a model here; llama.cpp when none is installed yet. */
export const engineIdFor = (model: EngineModel): Runner["id"] =>
  runnerFor(model)?.id ?? (needsOpenset(model.id) ? "openset" : "t5engine");

/** Bytes that have to be in memory: without Qwen4's table, which ik_llama.cpp leaves on the SSD. */
export function modelMemoryBytes(model: EngineModel): number {
  return runnerFor(model)?.id === "ikllama" ? traitsOf(model).weights : model.sizeBytes;
}

export function planLaunch(model: EngineModel, hardware: LocalHardware, help: string): LaunchPlan {
  const info = readGguf(model.path);
  const sizeGb = model.sizeBytes / GB;
  const visionGb = fileBytes(model.mmproj) / GB;
  const blocks = info?.blockCount ?? 32;
  const moe = (info?.expertCount ?? 0) > 1;
  // Integrated graphics report a sliver of reserved memory and borrow the rest from RAM, so
  // offloading only copies the weights within the same RAM, and the CPU is faster.
  const reportedVram = hardware.vramGb ?? 0;
  const vram = reportedVram < MIN_VRAM_GB ? 0 : reportedVram;
  // The desktop and the CUDA runtime keep about a gigabyte of the card.
  const maxContext = contextFor(info);
  let contextTokens = maxContext;
  const headroom = vram - 1.0;
  // Shrink the context until its cache leaves room for weights on a small card.
  while (contextTokens > 8192 && kvGb(contextTokens, blocks) > Math.max(0.75, headroom * 0.25)) {
    contextTokens /= 2;
  }
  const budget = Math.max(0, headroom - kvGb(contextTokens, blocks));
  let gpuLayers = 999;
  let cpuMoeLayers = 0;
  const has = (flag: string) => help.includes(flag);
  const args: string[] = ["-m", model.path, "--host", "127.0.0.1", "--port", String(BACKEND_PORT)];
  const notes: string[] = [];
  if (vram === 0) {
    gpuLayers = 0;
    notes.push("CPU only");
  } else if (sizeGb <= budget) {
    notes.push("all in VRAM");
  } else if (moe) {
    // Hot: attention and shared weights (about an eighth of a mixture-of-experts model) and as many
    // expert layers as fit. Warm: the other expert layers, on the CPU from RAM.
    const shared = sizeGb * 0.12;
    const perLayer = (sizeGb - shared) / blocks;
    const onGpu = Math.max(0, Math.floor((budget - shared) / perLayer));
    cpuMoeLayers = Math.min(blocks, Math.max(0, blocks - onGpu));
    notes.push(`${blocks - cpuMoeLayers}/${blocks} expert layers in VRAM, the rest in RAM`);
  } else {
    gpuLayers = Math.max(0, Math.floor((blocks * budget) / sizeGb));
    notes.push(`${gpuLayers}/${blocks} layers in VRAM, the rest in RAM`);
  }
  args.push("-ngl", String(gpuLayers));
  if (cpuMoeLayers > 0) {
    if (has("--n-cpu-moe")) args.push("--n-cpu-moe", String(cpuMoeLayers));
    else if (has("--override-tensor")) {
      args.push("--override-tensor", "\\.ffn_(up|down|gate)_exps\\.=CPU");
      notes.push("all experts in RAM");
    }
  }
  if (vram === 0 && has("--device")) args.push("--device", "none");
  const ramFree = hardware.freeRamGb;
  if (sizeGb > budget + ramFree) notes.push("part streams from SSD");
  // Pinned or repacked weights are copies the system cannot drop. When the part outside VRAM
  // barely fits in RAM, map the file instead, or loading runs the computer out of memory.
  if ((sizeGb - Math.min(sizeGb, budget)) * 1.2 + visionGb > ramFree) {
    if (has("--no-host")) args.push("--no-host");
    if (has("--no-repack")) args.push("--no-repack");
    if (has("--load-mode")) args.push("--load-mode", "mmap");
    // Remembered prompts would push the mapped weights out of RAM.
    if (has("--cache-ram")) args.push("--cache-ram", "0");
  }
  const vision = Boolean(model.mmproj) && has("--mmproj");
  if (vision && model.mmproj) {
    args.push("--mmproj", model.mmproj);
    // The language model gets the graphics memory for itself.
    if (vram > 0 && has("--no-mmproj-offload")) args.push("--no-mmproj-offload");
  }
  args.push("-c", String(contextTokens));
  if (has("--flash-attn")) {
    args.push(...(/flash-attn[^\n]*(on\|off|auto)/.test(help) ? ["-fa", "on"] : ["-fa"]));
    if (has("--cache-type-k")) {
      args.push("-ctk", "q8_0", "-ctv", "q8_0");
      notes.push("8-bit KV cache");
    }
  }
  // Speculative decoding, the way Basalt and Strata get their speed, on any GPU or the CPU:
  // the model's own MTP layers, else a small model of the same family as drafter, else n-grams
  // from the prompt and earlier answers (strong for code and agent loops).
  if (has("--spec-type")) {
    const draft = vram > 0 ? draftModelFor(model, info) : null;
    if ((info?.nextnLayers ?? 0) > 0 && help.includes("draft-mtp")) {
      args.push("--spec-type", "draft-mtp");
      // On the processor an unsure guess costs more than it brings.
      if (vram === 0 && info?.architecture === "qwen4exp" && has("--spec-draft-p-min"))
        args.push("--spec-draft-n-max", "1", "--spec-draft-p-min", "0.6");
      notes.push("MTP drafting");
    } else if (draft && has("--model-draft")) {
      args.push(
        "--spec-type",
        "draft-simple",
        "-md",
        draft.path,
        "-ngld",
        "99",
        "--spec-draft-n-max",
        "16",
        "--spec-draft-n-min",
        "0",
        "--spec-draft-p-min",
        "0.75",
      );
      if (has("--cache-type-k-draft")) args.push("-ctkd", "q8_0", "-ctvd", "q8_0");
      notes.push(`drafts with ${draft.id}`);
    } else if (help.includes("ngram-mod")) {
      args.push("--spec-type", "ngram-mod");
      notes.push("n-gram drafting");
    }
  }
  if (vram === 0) {
    // No graphics card: keep the weights in RAM when they fit, and give generation priority.
    if (has("--mlock") && sizeGb * 1.2 + visionGb < ramFree) args.push("--mlock");
    if (has("--prio")) args.push("--prio", "2");
  } else if (has("--ubatch-size")) {
    // RTX 40 and similar: larger batches keep the tensor cores busy during prompt processing.
    args.push("-b", "2048", "-ub", vram >= 12 ? "1024" : "512");
  }
  if (has("--jinja")) args.push("--jinja");
  if (has("--cache-reuse")) args.push("--cache-reuse", "256");
  if (has("--no-webui")) args.push("--no-webui");
  if (has("--metrics")) args.push("--metrics");
  args.push("-t", String(physicalCores()), "-np", "1");
  return {
    args,
    gpuLayers,
    cpuMoeLayers,
    contextTokens,
    vision,
    summary: `${notes.join(", ")}; ${contextTokens.toLocaleString("en")} token context`,
  };
}

// ── Running the engine ────────────────────────────────────────────────────────────────────────

interface Running {
  readonly child: NodeChildProcess.ChildProcess;
  readonly model: EngineModel;
  readonly plan: LaunchPlan;
  readonly runner: Runner;
  ready: boolean;
  /** T5 ended it, so its exit is no failure. */
  stopped: boolean;
  log: string;
}

let running: Running | null = null;
let loading: Promise<Running> | null = null;
let loadingModel: string | null = null;
/** Requests being answered; the engine is not swapped or unloaded under them. */
let active = 0;
let lastUse = Date.now();
let lastError: string | null = null;
let hardwareSource: () => LocalHardware = () => {
  throw new Error("hardware not set");
};

export function setEngineHardwareSource(read: () => LocalHardware): void {
  hardwareSource = read;
}

/** Ends the engine; the promise resolves once its memory is free. */
function stopEngine(): Promise<void> {
  const current = running;
  running = null;
  if (!current) return Promise.resolve();
  current.stopped = true;
  return stopChild(current.child);
}

/** The unload button. An answer being written is not cut off; Stop does that. */
export async function unloadEngine(): Promise<LocalModelActionResult> {
  if (active > 0) return { ok: false, message: "The model is still answering." };
  await stopEngine();
  return { ok: true };
}

const answerSpeeds = new Map<string, number>();
const TUNED_SPEEDS_MS = 30_000;
let tunedSpeeds: { readonly at: number; readonly speeds: Record<string, number> } | null = null;

/** Speeds the tuner measured, for models that have not answered yet. Reads files, so kept a while. */
function speedsFromTuning(): Record<string, number> {
  if (tunedSpeeds && Date.now() - tunedSpeeds.at < TUNED_SPEEDS_MS) return tunedSpeeds.speeds;
  const speeds: Record<string, number> = {};
  for (const model of engineModels()) {
    const speed = measuredTokensPerSecond(model);
    if (speed) speeds[model.id.toLowerCase()] = speed;
  }
  tunedSpeeds = { at: Date.now(), speeds };
  return speeds;
}

/** Notes how fast `model` writes while its answer passes through. */
function meterSpeed(reply: NodeHttp.IncomingMessage, model: string): void {
  if (!model) return;
  const measure = speedMeter();
  reply.on("data", (chunk: Buffer) => {
    const speed = measure(chunk.toString("latin1"), Date.now());
    if (speed) answerSpeeds.set(model.toLowerCase(), speed);
  });
}

export function engineLoad(): LocalEngineLoad {
  return {
    model: loadingModel ?? running?.model.id ?? null,
    loading: loading !== null,
    answering: active > 0,
    speeds: { ...speedsFromTuning(), ...Object.fromEntries(answerSpeeds) },
  };
}

/** Chooses which of T5's own engines runs the models. */
export function setOwnEngine(id: OwnEngine): void {
  writeState({ ...readState(), ownEngine: id });
  ikFailed.clear();
  void stopEngine();
}

/** Makes the system forget cached model files; rearranged weights need that RAM themselves. */
function dropCachedModels(): void {
  if (!IS_LINUX) return;
  for (const file of engineModels().flatMap((model) => modelParts(model.path))) {
    NodeChildProcess.spawnSync("dd", [`if=${file}`, "iflag=nocache", "count=0"], {
      stdio: "ignore",
      timeout: 5000,
    });
  }
}

const ENGINE_NAMES = {
  t5engine: "llama.cpp",
  ikllama: "ik_llama.cpp",
  openset: "openset-llm",
} as const;

async function waitHealthy(target: Running, timeoutMs: number): Promise<void> {
  const until = Date.now() + timeoutMs;
  const name = ENGINE_NAMES[target.runner.id];
  while (Date.now() < until) {
    if (target.child.exitCode !== null || target.child.signalCode !== null) {
      throw new Error(`${name} stopped while loading: ${target.log.slice(-600).trim()}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${BACKEND_PORT}/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`${name} took too long to load the model.`);
}

const serves = (target: Running | null, model: EngineModel, needVision: boolean) =>
  target !== null &&
  !target.stopped &&
  target.model.path === model.path &&
  target.child.exitCode === null &&
  target.child.signalCode === null &&
  (!needVision || target.plan.vision !== false);

async function start(model: EngineModel, needVision: boolean, runner: Runner): Promise<Running> {
  await stopEngine();
  const plan = planFor(runner, model, needVision);
  if (runner.id === "ikllama" && plan.args.includes("--run-time-repack")) dropCachedModels();
  const child = NodeChildProcess.spawn(runner.exe, plan.args, {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    cwd: NodePath.dirname(runner.exe),
    env: { ...process.env, ...plan.env },
  });
  const target: Running = { child, model, plan, runner, ready: false, stopped: false, log: "" };
  const onLog = (chunk: Buffer) => {
    target.log = (target.log + chunk.toString("utf8")).slice(-8000);
  };
  child.stdout?.on("data", onLog);
  child.stderr?.on("data", onLog);
  child.on("error", (cause) => {
    target.log += cause.message;
    target.stopped = true;
    if (running === target) running = null;
  });
  child.on("exit", () => {
    if (running === target) running = null;
  });
  running = target;
  try {
    await waitHealthy(target, 5 * 60_000);
  } catch (cause) {
    // Spawn errors stop the target too, but leave no process behind.
    if (target.stopped && child.pid !== undefined)
      throw new Error("The model was unloaded while it was loading.", { cause });
    const wanted = target.stopped;
    lastError = cause instanceof Error ? cause.message : String(cause);
    if (running === target) await stopEngine();
    // A model that is too new or too unusual for ik_llama.cpp still runs with llama.cpp.
    if (runner.id === "ikllama" && !wanted && enginePath() !== null) {
      ikFailed.add(model.path);
      const other = runnerFor(model);
      if (other && other.id !== "ikllama") return start(model, needVision, other);
    }
    throw cause;
  }
  target.ready = true;
  lastError = null;
  return target;
}

/** Waits for answers in progress, but not forever: a client may have hung. */
async function answersDone(): Promise<void> {
  const until = Date.now() + 5 * 60_000;
  while (active > 0 && running?.ready && Date.now() < until)
    await new Promise((resolve) => setTimeout(resolve, 200));
}

async function ensureLoaded(model: EngineModel, needVision: boolean): Promise<Running> {
  lastUse = Date.now();
  // One load at a time: whoever waited looks again, because another request may have loaded it.
  while (loading) await loading.catch(() => null);
  if (running?.ready && serves(running, model, needVision)) return running;
  loadingModel = model.id;
  loading = (async () => {
    const runner = runnerFor(model);
    if (!runner)
      throw new Error(
        `${needsOpenset(model.id) ? "openset-llm" : "llama.cpp"} is not installed. Install it under Settings, Local models.`,
      );
    await Promise.all([pauseTuning(), answersDone()]);
    return start(model, needVision, runner);
  })();
  try {
    return await loading;
  } finally {
    loading = null;
    loadingModel = null;
    lastUse = Date.now();
  }
}

/** Models whose fastest way ik_llama.cpp still has to find; see {@link tuneWhenIdle}. */
function tuningCandidates(): ReadonlyArray<TuningCandidate> {
  const engine = ikEngine();
  if (!engine || ownEngine() !== "ikllama") return [];
  const hardware = hardwareSource();
  return engineModels()
    .filter((model) => !needsOpenset(model.id) && !ikFailed.has(model.path))
    .map((model) => {
      const traits = traitsOf(model);
      const room = {
        contextTokens: contextFor(readGguf(model.path)),
        freeBytes: usableRam(hardware.freeRamGb * GB, hardware.ramGb * GB),
        visionBytes: 0,
      };
      return {
        path: model.path,
        stamp: tuningStamp(engine.version, traits),
        traits,
        fits: (way) => wayFits(way, traits, room),
        command: (way, port) => {
          const plan = planIk(model, hardware, [], false, { way, port });
          return { exe: engine.path, args: plan.args, env: plan.env ?? {} };
        },
      };
    });
}

const idleMs = () => (active === 0 && !loading ? Date.now() - lastUse : 0);

/** A model is most of a computer's memory, so it goes soon after the last answer. */
const IDLE_UNLOAD_MS = 3 * 60_000;
setInterval(() => {
  if (running && idleMs() >= IDLE_UNLOAD_MS) void stopEngine();
}, 5_000).unref();

setInterval(() => {
  // Only the T5 that serves the gateway measures, and only what it would run itself.
  if (!running && !backend && serving && idleMs() > 10 * 60_000)
    void tuneWhenIdle(tuningCandidates, TUNING_PORT);
}, 60_000).unref();

// ── Gateway ───────────────────────────────────────────────────────────────────────────────────

function sendJson(response: NodeHttp.ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function readBody(request: NodeHttp.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

// ── Backend: the runtime behind the T5 Engine provider ────────────────────────────────────────

interface Backend {
  readonly id: string;
  readonly origin: string;
}

function readBackend(): Backend | null {
  try {
    const saved = JSON.parse(NodeFS.readFileSync(STATE_FILE, "utf8")) as { backend?: Backend };
    return saved.backend && typeof saved.backend.origin === "string" ? saved.backend : null;
  } catch {
    return null;
  }
}

let backend: Backend | null = readBackend();

/** Routes the T5 Engine provider to another runtime (null: T5 Engine's own llama.cpp). */
export function setEngineBackend(next: Backend | null): void {
  backend = next;
  const { backend: _previous, ...rest } = readState();
  writeState(next ? { ...rest, backend: next } : rest);
  if (next) void stopEngine();
}

const engineBackendId = () => backend?.id ?? ownEngine();

/** Starts a runtime that is not running yet (set by LocalModels, which knows where each lives). */
let backendLauncher: ((id: string, origin: string) => Promise<boolean>) | null = null;
export function setBackendLauncher(
  launcher: (id: string, origin: string) => Promise<boolean>,
): void {
  backendLauncher = launcher;
}

/** Model ids a runtime is known to serve while it is not running (set by LocalModels). */
let backendModelHint: ((id: string) => ReadonlyArray<string>) | null = null;
export function setBackendModelHint(hint: (id: string) => ReadonlyArray<string>): void {
  backendModelHint = hint;
}

/** The last model list each runtime answered with, so a cold runtime still lists its models. */
const knownBackendModels = new Map<string, ReadonlyArray<string>>();

async function backendAnswers(origin: string): Promise<boolean> {
  try {
    const reply = await fetch(`${origin}/v1/models`, { signal: AbortSignal.timeout(1500) });
    if (!reply.ok) return reply.status < 500;
    const ids = list((record(await reply.json()) as { data?: unknown }).data)
      .map((entry) => String(record(entry).id ?? ""))
      .filter((id) => id.length > 0);
    if (ids.length > 0 && backend) knownBackendModels.set(backend.id, ids);
    return true;
  } catch {
    return false;
  }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function list(value: unknown): ReadonlyArray<unknown> {
  return Array.isArray(value) ? value : [];
}

/** Passes a request through to the chosen runtime unchanged, starting the runtime first. */
async function proxyToBackend(
  target: Backend,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  url: URL,
  read: Buffer | null,
  model: string,
): Promise<void> {
  const body = read ?? (request.method === "POST" ? await readBody(request) : Buffer.alloc(0));
  const isModelList =
    request.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models");
  if (isModelList && !(await backendAnswers(target.origin))) {
    // A slow runtime (Strata loads for minutes) keeps starting; the list answers from what it
    // served before, so providers stay ready and the first message waits for the engine instead.
    const launch = backendLauncher?.(target.id, target.origin).catch(() => false);
    const ids = knownBackendModels.get(target.id) ?? backendModelHint?.(target.id) ?? [];
    if (ids.length > 0) {
      sendJson(response, 200, {
        object: "list",
        data: ids.map((id) => ({ id, object: "model", owned_by: `t5 (${target.id}, starting)` })),
      });
      return;
    }
    await launch;
  } else {
    await backendLauncher?.(target.id, target.origin).catch(() => false);
  }
  const origin = new URL(target.origin);
  const path = url.pathname.startsWith("/v1") ? url.pathname : `/v1${url.pathname}`;
  const upstream = NodeHttp.request(
    {
      host: origin.hostname,
      port: Number(origin.port || 80),
      method: request.method,
      path: `${path}${url.search}`,
      headers: {
        "content-type": "application/json",
        ...(body.length > 0 ? { "content-length": body.length } : {}),
      },
    },
    (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      meterSpeed(reply, model);
      reply.pipe(response);
    },
  );
  upstream.on("error", () => {
    if (!response.headersSent)
      sendJson(response, 502, {
        error: {
          message: `${target.id} is not running at ${target.origin}. Start it, or switch back to llama.cpp.`,
        },
      });
    else response.end();
  });
  request.on("close", () => {
    if (!response.writableEnded) upstream.destroy();
  });
  upstream.end(body);
}

function findModel(id: string): EngineModel | null {
  const models = engineModels();
  return (
    models.find((model) => model.id === id) ??
    models.find((model) => model.id.toLowerCase() === id.toLowerCase()) ??
    models.find((model) => model.id.toLowerCase().includes(id.toLowerCase())) ??
    null
  );
}

/** GGUF files llama.cpp runs, listed next to another engine's models. */
function ownModelEntries(): ReadonlyArray<Record<string, unknown>> {
  return engineModels().map((model) => {
    const runner = runnerFor(model);
    const thinking = readThinking(readGguf(model.path)?.chatTemplate ?? null);
    return {
      id: model.id,
      object: "model",
      owned_by: `t5 (${model.source})`,
      // What it runs with, not what it was trained for: an agent has to compact in time.
      context_length: runner
        ? planFor(runner, model, false).contextTokens
        : contextFor(readGguf(model.path)),
      architecture: { input_modalities: model.mmproj ? ["text", "image"] : ["text"] },
      reasoning_levels: thinking?.levels ?? [],
      reasoning_default: thinking?.default ?? null,
    };
  });
}

const FIRST_SIGN_MS = 15_000;

/**
 * Loading a model and reading a long conversation can take minutes on a processor, and clients give
 * up on a silent connection. A streamed request therefore gets SSE comments until its answer starts.
 */
function keepWaiting(response: NodeHttp.ServerResponse, streamed: boolean) {
  const timer = streamed
    ? setInterval(() => {
        if (response.destroyed) return;
        if (!response.headersSent)
          response.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          });
        response.write(": waiting for the model\n\n");
      }, FIRST_SIGN_MS)
    : undefined;
  const stop = () => clearInterval(timer);
  response.on("close", stop);
  return {
    stop,
    fail: (status: number, message: string) => {
      stop();
      if (!response.headersSent) sendJson(response, status, { error: { message } });
      else response.end(`data: ${JSON.stringify({ error: { message, code: status } })}\n\n`);
    },
  };
}

const IMAGE_PARTS: ReadonlyArray<unknown> = ["image_url", "input_image", "image"];

/** Whether a chat request holds an image, in the OpenAI (chat, responses) or Anthropic format. */
export function hasImage(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasImage);
  const part = record(value);
  return (
    IMAGE_PARTS.includes(part.type) ||
    [part.messages, part.input, part.content].some(
      (inner) => typeof inner === "object" && inner !== null && hasImage(inner),
    )
  );
}

/** A GGUF file named exactly, which llama.cpp serves even while another engine is chosen. */
function ownModelNamed(id: string): EngineModel | null {
  if (!id || !anyEngineInstalled()) return null;
  const lower = id.toLowerCase();
  return engineModels().find((model) => model.id.toLowerCase() === lower) ?? null;
}

async function handle(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const isHealth = url.pathname === "/health" || url.pathname === "/";
  const isModelList =
    request.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models");
  if (backend && isModelList && anyEngineInstalled() && engineModels().length > 0) {
    const target = backend;
    const theirs = (await backendAnswers(target.origin))
      ? (knownBackendModels.get(target.id) ?? [])
      : (knownBackendModels.get(target.id) ?? backendModelHint?.(target.id) ?? []);
    const own = ownModelEntries();
    const ownIds = new Set(own.map((entry) => String(entry.id).toLowerCase()));
    sendJson(response, 200, {
      object: "list",
      data: [
        ...theirs
          .filter((id) => !ownIds.has(id.toLowerCase()))
          .map((id) => ({ id, object: "model", owned_by: `t5 (${target.id})` })),
        ...own,
      ],
    });
    return;
  }
  let body: Buffer | null = null;
  let parsed: Record<string, unknown> = {};
  let modelId = "";
  const parse = (bytes: Buffer) => {
    try {
      parsed = record(JSON.parse(bytes.toString("utf8")));
      modelId = String(parsed.model ?? "");
    } catch {}
    return bytes;
  };
  if (backend && request.method === "POST") body = parse(await readBody(request));
  if (backend && !isHealth && (body === null || ownModelNamed(modelId) === null)) {
    await proxyToBackend(backend, request, response, url, body, modelId);
    return;
  }
  if (isModelList) {
    sendJson(response, 200, { object: "list", data: ownModelEntries() });
    return;
  }
  if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
    sendJson(response, 200, { status: "ok", engine: "Local models" });
    return;
  }
  if (request.method !== "POST") {
    sendJson(response, 404, { error: { message: "Not found" } });
    return;
  }
  const bytes = body ?? parse(await readBody(request));
  const model = modelId ? findModel(modelId) : (running?.model ?? engineModels()[0] ?? null);
  if (!model) {
    sendJson(response, 404, { error: { message: `Local models has no model named ${modelId}.` } });
    return;
  }
  const needVision = hasImage(parsed);
  if (needVision && !model.mmproj) {
    sendJson(response, 400, {
      error: {
        message: `${model.id} cannot see images: the file that reads them (mmproj) is missing.`,
      },
    });
    return;
  }
  const waiting = keepWaiting(response, parsed.stream === true);
  try {
    await ensureLoaded(model, needVision);
  } catch (cause) {
    waiting.fail(503, cause instanceof Error ? cause.message : "The local engine could not start.");
    return;
  }
  // The client may have given up while the model was loading.
  if (response.destroyed) return;
  active += 1;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    active -= 1;
    lastUse = Date.now();
  };
  response.on("close", finish);
  const path = url.pathname.startsWith("/v1") ? url.pathname : `/v1${url.pathname}`;
  const payload = path.endsWith("/chat/completions")
    ? Buffer.from(
        JSON.stringify(
          withThinking(parsed, readThinking(readGguf(model.path)?.chatTemplate ?? null)),
        ),
      )
    : bytes;
  const upstream = NodeHttp.request(
    {
      host: "127.0.0.1",
      port: BACKEND_PORT,
      method: "POST",
      path: `${path}${url.search}`,
      headers: { "content-type": "application/json", "content-length": payload.length },
    },
    (reply) => {
      const status = reply.statusCode ?? 502;
      if (response.headersSent && status >= 400) {
        const parts: Buffer[] = [];
        reply.on("data", (chunk: Buffer) => parts.push(chunk));
        reply.on("end", () => waiting.fail(status, Buffer.concat(parts).toString("utf8")));
        reply.on("error", () => response.destroy());
        return;
      }
      waiting.stop();
      if (!response.headersSent) response.writeHead(status, reply.headers);
      meterSpeed(reply, model.id);
      reply.pipe(response);
      // An engine that dies in the middle must not leave the client waiting.
      reply.on("error", () => response.destroy());
    },
  );
  upstream.on("error", (cause) => {
    waiting.fail(502, cause.message);
  });
  response.on("close", () => {
    if (!response.writableFinished) upstream.destroy();
  });
  upstream.end(payload);
}

let gateway: Promise<boolean> | null = null;
let serving = false;

/** Starts the gateway once; false when the port is taken (another T5 already serves it). */
export function startEngineGateway(): Promise<boolean> {
  gateway ??= new Promise((resolve) => {
    const server = NodeHttp.createServer((request, response) => {
      void handle(request, response).catch((cause: unknown) => {
        if (!response.headersSent) {
          sendJson(response, 500, { error: { message: String(cause) } });
        }
      });
    });
    server.on("error", () => resolve(false));
    server.listen(ENGINE_PORT, "127.0.0.1", () => {
      server.unref();
      serving = true;
      resolve(true);
    });
  });
  return gateway;
}

export async function gatewayAlive(): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${ENGINE_PORT}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

process.on("exit", () => {
  running?.child.kill();
});

// ── Status ────────────────────────────────────────────────────────────────────────────────────

export function engineStatus(): LocalEngineStatus {
  const exe = enginePath();
  const preview = engineModels()[0];
  const runner = running?.runner ?? (preview ? runnerFor(preview) : null);
  const plan = running?.plan ?? (preview && runner ? planFor(runner, preview, false) : null);
  return {
    installed: anyEngineInstalled(),
    enginePath: runner?.exe ?? exe,
    folder: t5Root(),
    baseUrl: ENGINE_BASE_URL,
    loadedModel: running?.ready ? running.model.id : null,
    loading: loading !== null,
    plan: running
      ? running.plan.summary
      : plan
        ? `Example (${preview!.id}): ${plan.summary}`
        : null,
    lastError,
    backend: engineBackendId(),
  };
}

// ── Installing the engine ─────────────────────────────────────────────────────────────────────

export interface DownloadProgress {
  (percent: number, message: string): void;
}

export async function downloadFile(
  url: string,
  target: string,
  progress: DownloadProgress,
  label: string,
): Promise<void> {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body)
    throw new Error(`${label}: the server answered ${response.status}.`);
  const total = Number(response.headers.get("content-length") ?? 0);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  const part = `${target}.part`;
  const out = NodeFS.createWriteStream(part);
  let done = 0;
  let lastReport = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done: finished, value } = await reader.read();
      if (finished) break;
      done += value.length;
      if (!out.write(value))
        await new Promise<void>((resolve) => out.once("drain", () => resolve()));
      if (Date.now() - lastReport > 500) {
        lastReport = Date.now();
        progress(
          total > 0 ? Math.round((done / total) * 100) : 0,
          `${label}: ${(done / GB).toFixed(2)} of ${total > 0 ? (total / GB).toFixed(2) : "?"} GB`,
        );
      }
    }
  } finally {
    await new Promise<void>((resolve) => out.end(() => resolve()));
  }
  NodeFS.renameSync(part, target);
}

/** llama.cpp's Linux builds (glibc; made on Ubuntu, they run on any current distribution). */
export function linuxEnginePattern(
  nvidia: boolean,
  gpu: boolean,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- the engine runs outside the Effect runtime.
  arch: string = NodeOS.arch(),
): RegExp {
  if (arch === "arm64") {
    return gpu
      ? /^llama-.*-bin-ubuntu-vulkan-arm64\.tar\.gz$/i
      : /^llama-.*-bin-ubuntu-arm64\.tar\.gz$/i;
  }
  if (nvidia) return /^llama-.*-bin-ubuntu-cuda-12[.\d]*-x64\.tar\.gz$/i;
  return gpu
    ? /^llama-.*-bin-ubuntu-vulkan-x64\.tar\.gz$/i
    : /^llama-[^-]+-bin-ubuntu-x64\.tar\.gz$/i;
}

/**
 * Downloads llama.cpp's official release for this computer: the CUDA 12 build with its runtime on
 * NVIDIA cards, Vulkan for other GPUs, the CPU build otherwise.
 */
export async function installEngine(
  hardware: LocalHardware,
  progress: DownloadProgress,
): Promise<void> {
  if (!IS_WINDOWS && !IS_LINUX) {
    throw new Error(
      "Install llama.cpp (llama-server) with your package manager; T5 finds it on the PATH.",
    );
  }
  progress(0, "Finding the newest llama.cpp build…");
  // "latest" is sometimes a tag without builds, so take the newest release that has one.
  const releases = (await (
    await fetch("https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=15", {
      headers: { accept: "application/vnd.github+json", "user-agent": "t5-code" },
    })
  ).json()) as ReadonlyArray<{
    tag_name?: string;
    assets?: ReadonlyArray<{ name: string; browser_download_url: string }>;
  }>;
  const nvidia = /nvidia|geforce|rtx|gtx|quadro/i.test(hardware.gpuName ?? "");
  // CUDA 12.4 runs on every current NVIDIA driver; Vulkan covers AMD and Intel GPUs.
  const mainPattern = IS_LINUX
    ? linuxEnginePattern(nvidia, hardware.gpuName !== null)
    : nvidia
      ? /^llama-.*-bin-win-cuda-12[.\d]*-x64\.zip$/i
      : hardware.gpuName
        ? /^llama-.*-bin-win-vulkan-x64\.zip$/i
        : /^llama-.*-bin-win-cpu-x64\.zip$/i;
  type Asset = { readonly name: string; readonly browser_download_url: string };
  const list: ReadonlyArray<{ tag_name?: string; assets?: ReadonlyArray<Asset> }> = Array.isArray(
    releases,
  )
    ? releases
    : [];
  const release = list.find((candidate) =>
    (candidate.assets ?? []).some((asset) => mainPattern.test(asset.name)),
  );
  const assets: ReadonlyArray<Asset> = release?.assets ?? [];
  const pick = (pattern: RegExp) =>
    assets
      .filter((asset) => pattern.test(asset.name))
      .sort((a, b) => b.name.localeCompare(a.name))[0];
  const main = pick(mainPattern);
  if (!release || !main)
    throw new Error("No llama.cpp build for this computer was found in the recent releases.");
  const runtime = nvidia
    ? pick(
        IS_LINUX
          ? /^cudart-llama-.*-bin-ubuntu-cuda-12[.\d]*-x64\.tar\.gz$/i
          : /^cudart-llama-bin-win-cuda-12[.\d]*-x64\.zip$/i,
      )
    : undefined;
  const target = NodePath.join(engineDir(), release.tag_name ?? "latest");
  for (const asset of runtime ? [main, runtime] : [main]) {
    const zip = NodePath.join(engineDir(), "downloads", asset.name);
    await downloadFile(asset.browser_download_url, zip, progress, asset.name);
    progress(99, `Unpacking ${asset.name}…`);
    NodeFS.mkdirSync(target, { recursive: true });
    // Windows' own bsdtar reads zip files; a Git or MSYS tar first on PATH does not.
    const systemTar = NodePath.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    const tar = NodeFS.existsSync(systemTar) ? systemTar : "tar";
    // The Linux archives hold one versioned folder each; without it the CUDA runtime lands beside
    // the engine, where its loader looks.
    const strip = IS_LINUX ? ["--strip-components=1"] : [];
    const result = NodeChildProcess.spawnSync(tar, ["-xf", zip, "-C", target, ...strip], {
      windowsHide: true,
      encoding: "utf8",
    });
    if (result.status !== 0)
      throw new Error(`Unpacking failed: ${result.stderr || result.error?.message}`);
    NodeFS.rmSync(zip, { force: true });
  }
  helpCache = undefined;
  if (!enginePath()) throw new Error("The download has no llama-server.");
}
