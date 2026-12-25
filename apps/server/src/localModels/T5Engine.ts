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
// No Strata, Magnitude or Splash code is used: their engines are Metal-, CUDA- or Rust-specific
// products; T5 applies the same ideas through llama-server's own options.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { LocalEngineStatus, LocalHardware } from "@t3tools/contracts";

const GB = 1024 ** 3;
const home = NodeOS.homedir();
// oxlint-disable-next-line t3code/no-global-process-runtime -- the engine runs outside the Effect runtime, like the gateway it serves.
const IS_WINDOWS = NodeOS.platform() === "win32";
// oxlint-disable-next-line t3code/no-global-process-runtime -- as above.
const IS_LINUX = NodeOS.platform() === "linux";

const ENGINE_PORT = Number(process.env.T5_ENGINE_PORT ?? 11435);
const BACKEND_PORT = ENGINE_PORT + 1;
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
      // The tokenizer comes last and is big; everything T5 needs sits before it.
      if (key.startsWith("tokenizer.")) break;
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
}

function modelRoots(): ReadonlyArray<readonly [string, string]> {
  return [
    [modelsDir(), "T5"],
    ...earlierModelDirs().map((dir) => [dir, "T5"] as const),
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
      readonly drafts: ReadonlyArray<string>;
    }
  | undefined;

export function engineModels(): ReadonlyArray<EngineModel> {
  if (modelsCache && Date.now() - modelsCache.at < 5000) return modelsCache.models;
  const found = new Map<string, EngineModel>();
  const drafts: string[] = [];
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
          drafts.push(path);
          continue;
        }
        const shard = /-(\d{5})-of-(\d{5})\.gguf$/i.exec(entry.name);
        if (shard && shard[1] !== "00001") continue;
        let size = 0;
        try {
          size = NodeFS.statSync(path).size;
          if (shard) {
            // A split model is as big as all of its parts.
            const total = Number(shard[2]);
            for (let part = 2; part <= total; part += 1) {
              const name = entry.name.replace(
                /-(\d{5})-of-/,
                `-${String(part).padStart(5, "0")}-of-`,
              );
              size += NodeFS.statSync(NodePath.join(dir, name)).size;
            }
          }
        } catch {
          continue;
        }
        const id = entry.name.replace(/(-\d{5}-of-\d{5})?\.gguf$/i, "");
        // Speech, vision-encoder and embedding models are not chat models.
        const architecture = readGguf(path)?.architecture ?? "";
        if (/parakeet|whisper|clip|bert|wav|encodec|embed/i.test(architecture)) continue;
        if (!found.has(id)) found.set(id, { id, path, sizeBytes: size, source });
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
  engineModels();
  return (modelsCache?.drafts ?? []).flatMap((path) => {
    try {
      const id = NodePath.basename(path).replace(/\.gguf$/i, "");
      return [{ id, path, sizeBytes: NodeFS.statSync(path).size, source: "T5" }];
    } catch {
      return [];
    }
  });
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

export function planLaunch(model: EngineModel, hardware: LocalHardware, help: string): LaunchPlan {
  const info = readGguf(model.path);
  const sizeGb = model.sizeBytes / GB;
  const blocks = info?.blockCount ?? 32;
  const moe = (info?.expertCount ?? 0) > 1;
  // Integrated graphics report a sliver of reserved memory and borrow the rest from RAM, so
  // offloading only copies the weights within the same RAM, and the CPU is faster.
  const reportedVram = hardware.vramGb ?? 0;
  const vram = reportedVram < MIN_VRAM_GB ? 0 : reportedVram;
  // The desktop and the CUDA runtime keep about a gigabyte of the card.
  const maxContext = Math.min(info?.contextLength ?? 8192, 32_768);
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
  if ((sizeGb - Math.min(sizeGb, budget)) * 1.2 > ramFree) {
    if (has("--no-host")) args.push("--no-host");
    if (has("--no-repack")) args.push("--no-repack");
    if (has("--load-mode")) args.push("--load-mode", "mmap");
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
    if (has("--mlock") && sizeGb * 1.2 < ramFree) args.push("--mlock");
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
    summary: `${notes.join(", ")}; ${contextTokens.toLocaleString("en")} token context`,
  };
}

// ── Running the engine ────────────────────────────────────────────────────────────────────────

interface Running {
  readonly child: NodeChildProcess.ChildProcess;
  readonly model: EngineModel;
  readonly plan: LaunchPlan;
  ready: boolean;
  log: string;
}

let running: Running | null = null;
let loading: Promise<Running> | null = null;
let lastUse = Date.now();
let lastError: string | null = null;
let hardwareSource: () => LocalHardware = () => {
  throw new Error("hardware not set");
};

export function setEngineHardwareSource(read: () => LocalHardware): void {
  hardwareSource = read;
}

function stopEngine(): void {
  const current = running;
  running = null;
  if (current && current.child.exitCode === null) current.child.kill();
}

async function waitHealthy(target: Running, timeoutMs: number): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (target.child.exitCode !== null) {
      throw new Error(`llama.cpp stopped while loading: ${target.log.slice(-600).trim()}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${BACKEND_PORT}/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error("llama.cpp took too long to load the model.");
}

async function ensureLoaded(model: EngineModel): Promise<Running> {
  lastUse = Date.now();
  if (running?.ready && running.model.path === model.path && running.child.exitCode === null) {
    return running;
  }
  if (loading) {
    const current = await loading.catch(() => null);
    if (current?.model.path === model.path && current.child.exitCode === null) return current;
  }
  loading = (async () => {
    const exe = enginePath();
    if (!exe)
      throw new Error("llama.cpp is not installed. Install it under Settings, Local models.");
    stopEngine();
    const plan = planLaunch(model, hardwareSource(), engineHelp(exe));
    const child = NodeChildProcess.spawn(exe, plan.args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      cwd: NodePath.dirname(exe),
    });
    const target: Running = { child, model, plan, ready: false, log: "" };
    const onLog = (chunk: Buffer) => {
      target.log = (target.log + chunk.toString("utf8")).slice(-8000);
    };
    child.stdout?.on("data", onLog);
    child.stderr?.on("data", onLog);
    child.on("exit", () => {
      if (running === target) running = null;
    });
    running = target;
    try {
      await waitHealthy(target, 5 * 60_000);
    } catch (cause) {
      lastError = cause instanceof Error ? cause.message : String(cause);
      stopEngine();
      throw cause;
    }
    target.ready = true;
    lastError = null;
    return target;
  })();
  try {
    return await loading;
  } finally {
    loading = null;
  }
}

// Frees the card after 15 idle minutes.
setInterval(() => {
  if (running && Date.now() - lastUse > 15 * 60_000) stopEngine();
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
  let saved: Record<string, unknown> = {};
  try {
    saved = JSON.parse(NodeFS.readFileSync(STATE_FILE, "utf8")) as Record<string, unknown>;
  } catch {}
  if (next) saved.backend = next;
  else delete saved.backend;
  NodeFS.mkdirSync(NodePath.dirname(STATE_FILE), { recursive: true });
  NodeFS.writeFileSync(STATE_FILE, JSON.stringify(saved, null, 2));
  if (next) stopEngine();
}

const engineBackendId = () => backend?.id ?? "t5engine";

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
    const info = readGguf(model.path);
    return {
      id: model.id,
      object: "model",
      owned_by: `t5 (${model.source})`,
      ...(info?.contextLength ? { context_length: info.contextLength } : {}),
    };
  });
}

/** A GGUF file named exactly, which llama.cpp serves even while another engine is chosen. */
function ownModelNamed(id: string): EngineModel | null {
  if (!id || enginePath() === null) return null;
  const lower = id.toLowerCase();
  return engineModels().find((model) => model.id.toLowerCase() === lower) ?? null;
}

async function handle(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const isHealth = url.pathname === "/health" || url.pathname === "/";
  const isModelList =
    request.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models");
  if (backend && isModelList && enginePath() !== null && engineModels().length > 0) {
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
  let modelId = "";
  if (backend && request.method === "POST") {
    body = await readBody(request);
    try {
      modelId = String((JSON.parse(body.toString("utf8")) as { model?: unknown }).model ?? "");
    } catch {}
  }
  if (backend && !isHealth && (body === null || ownModelNamed(modelId) === null)) {
    await proxyToBackend(backend, request, response, url, body);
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
  if (body === null) {
    body = await readBody(request);
    try {
      modelId = String((JSON.parse(body.toString("utf8")) as { model?: unknown }).model ?? "");
    } catch {}
  }
  const model = modelId ? findModel(modelId) : (running?.model ?? engineModels()[0] ?? null);
  if (!model) {
    sendJson(response, 404, { error: { message: `Local models has no model named ${modelId}.` } });
    return;
  }
  let engine: Running;
  try {
    engine = await ensureLoaded(model);
  } catch (cause) {
    sendJson(response, 503, {
      error: {
        message: cause instanceof Error ? cause.message : "The local engine could not start.",
      },
    });
    return;
  }
  lastUse = Date.now();
  const path = url.pathname.startsWith("/v1") ? url.pathname : `/v1${url.pathname}`;
  const upstream = NodeHttp.request(
    {
      host: "127.0.0.1",
      port: BACKEND_PORT,
      method: "POST",
      path: `${path}${url.search}`,
      headers: { "content-type": "application/json", "content-length": body.length },
    },
    (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
      reply.on("end", () => {
        lastUse = Date.now();
      });
    },
  );
  upstream.on("error", (cause) => {
    if (!response.headersSent) sendJson(response, 502, { error: { message: cause.message } });
    else response.end();
  });
  request.on("close", () => {
    if (!response.writableEnded) upstream.destroy();
  });
  upstream.end(body);
  void engine;
}

let gateway: Promise<boolean> | null = null;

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

process.on("exit", () => stopEngine());

// ── Status ────────────────────────────────────────────────────────────────────────────────────

export function engineStatus(hardware: LocalHardware): LocalEngineStatus {
  const exe = enginePath();
  const preview = engineModels()[0];
  const plan =
    running?.plan ?? (exe && preview ? planLaunch(preview, hardware, engineHelp(exe)) : null);
  return {
    installed: exe !== null,
    enginePath: exe,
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
