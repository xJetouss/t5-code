// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Looks for engine and model files outside Effect, like the engine they are for.
// T5 Code: the files around a GGUF model (its parts, the part that reads images, a small model that
// proposes tokens) and the engines made for processors: ik_llama.cpp, and openset-llm for Bonsai.
// AiCore (another local model app) keeps the same engines and models; T5 uses them without changing them.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const home = NodeOS.homedir();
// oxlint-disable-next-line t3code/no-global-process-runtime -- the engine runs outside the Effect runtime.
const IS_WINDOWS = NodeOS.platform() === "win32";

let aicoreCache: { readonly at: number; readonly dir: string } | undefined;

/** Where AiCore keeps its engines and models. */
export function aicoreDataDir(): string {
  if (aicoreCache && Date.now() - aicoreCache.at < 60_000) return aicoreCache.dir;
  const config =
    process.env.AICORE_CONFIG_DIR ??
    (IS_WINDOWS
      ? NodePath.join(process.env.LOCALAPPDATA ?? home, "AiCore")
      : NodePath.join(process.env.XDG_CONFIG_HOME ?? NodePath.join(home, ".config"), "aicore"));
  let dir = IS_WINDOWS
    ? NodePath.join(config, "data")
    : NodePath.join(process.env.XDG_DATA_HOME ?? NodePath.join(home, ".local", "share"), "aicore");
  try {
    const saved = JSON.parse(NodeFS.readFileSync(NodePath.join(config, "config.json"), "utf8")) as {
      data_dir?: unknown;
    };
    if (typeof saved.data_dir === "string" && saved.data_dir) dir = saved.data_dir;
  } catch {}
  aicoreCache = { at: Date.now(), dir };
  return dir;
}

export const aicoreModelsDir = () => NodePath.join(aicoreDataDir(), "models", "chat");

// ── Engines for processors ────────────────────────────────────────────────────────────────────

export type CpuEngineId = "ikllama" | "openset";

/** Folder names below `engines`; AiCore adds the variant. */
export const CPU_ENGINE_FOLDERS: Readonly<Record<CpuEngineId, string>> = {
  ikllama: "ik_llama.cpp",
  openset: "openset-llm",
};

export interface CpuEngine {
  readonly path: string;
  readonly version: string;
}

function programIn(dir: string, depth: number): string | null {
  const exe = IS_WINDOWS ? "llama-server.exe" : "llama-server";
  const direct = NodePath.join(dir, exe);
  if (NodeFS.existsSync(direct)) return direct;
  if (depth === 0) return null;
  try {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const found = entry.isDirectory()
        ? programIn(NodePath.join(dir, entry.name), depth - 1)
        : null;
      if (found) return found;
    }
  } catch {}
  return null;
}

/** The engine in one of T5's folders, else AiCore's copy. */
export function findCpuEngine(id: CpuEngineId, roots: ReadonlyArray<string>): CpuEngine | null {
  const folder = CPU_ENGINE_FOLDERS[id];
  for (const dir of [
    ...roots.map((root) => NodePath.join(root, "engines", folder)),
    NodePath.join(aicoreDataDir(), "engines", `${folder}-cpu`),
  ]) {
    // `engine.json` is written last, so without it the install was cut off.
    try {
      const saved = JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "engine.json"), "utf8")) as {
        version?: unknown;
      };
      const path = programIn(dir, 2);
      if (path && typeof saved.version === "string") return { path, version: saved.version };
    } catch {}
  }
  return null;
}

/** Bonsai's storage type, which only openset-llm knows. */
export const needsOpenset = (fileName: string): boolean => /PTQ1_0/i.test(fileName);

// ── Files of a model ──────────────────────────────────────────────────────────────────────────

const PART = /-(\d{5})-of-(\d{5})(?=\.gguf$)/i;

/** All files of a split model, or the file itself. */
export function modelParts(path: string): ReadonlyArray<string> {
  const total = Number(PART.exec(path)?.[2] ?? 1);
  return total <= 1
    ? [path]
    : Array.from({ length: total }, (_, index) =>
        path.replace(
          PART,
          `-${String(index + 1).padStart(5, "0")}-of-${String(total).padStart(5, "0")}`,
        ),
      );
}

const QUANT =
  /(?:^|[-_.])(?:ud-)?(?:i?q\d[a-z\d]*(?:_[a-z\d]+)*|mxfp4|ptq1_0|bf16|f16|f32|fp16|fp32)(?=$|[-_.])/gi;

/** The model's name in a file name: without parts, storage type and the helper's own label. */
function baseName(file: string): string {
  return file
    .replace(PART, "")
    .replace(/\.gguf$/i, "")
    .replace(QUANT, "")
    .replace(/(^|[-_.])(mmproj|dflash)(?=$|[-_.])/gi, "")
    .replace(/[-_.\s]+/g, "")
    .toLowerCase();
}

const isVisionFile = (name: string) => /mmproj/i.test(name) && /\.gguf$/i.test(name);
const isDflashFile = (name: string) => /(^|[-_.])dflash[-_.]/i.test(name) && /\.gguf$/i.test(name);

/** The image part ships in several precisions; f16 is exact enough and runs everywhere. */
export function visionRank(name: string): number {
  if (/(^|[^b])f16/i.test(name)) return 0;
  if (/q8/i.test(name)) return 1;
  return /bf16/i.test(name) ? 2 : 3;
}

export interface Companions {
  /** The file that turns images into tokens. */
  readonly mmproj: string | null;
  /** A DFlash model that proposes tokens. */
  readonly draft: string | null;
}

/**
 * The helper files that belong to a model among the names in its folder. With several models in one
 * folder only a helper with the model's own name counts: a wrong one would break the model.
 */
export function pickCompanions(model: string, names: ReadonlyArray<string>): Companions {
  const helper = (name: string) =>
    isVisionFile(name) ||
    isDflashFile(name) ||
    /(^|[\\/])(mtp|dspark|draft|drafter|eagle\d*|medusa)[-_.]/i.test(name);
  const own = baseName(model);
  const models = new Set(
    names.filter((name) => /\.gguf$/i.test(name) && !helper(name)).map(baseName),
  );
  const alone = models.size <= 1;
  const mine = (name: string) => alone || baseName(name) === own;
  const vision = names
    .filter((name) => isVisionFile(name) && mine(name))
    .toSorted((a, b) => visionRank(a) - visionRank(b) || a.localeCompare(b));
  // Small and still precise enough: its proposals are checked anyway.
  const draft = names
    .filter((name) => isDflashFile(name) && !isVisionFile(name) && mine(name))
    .toSorted((a, b) => Number(!/q4/i.test(a)) - Number(!/q4/i.test(b)) || a.localeCompare(b));
  return { mmproj: vision[0] ?? null, draft: draft[0] ?? null };
}

export function companionsOf(path: string): Companions {
  const folder = NodePath.dirname(path);
  let names: ReadonlyArray<string> = [];
  try {
    names = NodeFS.readdirSync(folder);
  } catch {}
  const found = pickCompanions(NodePath.basename(path), names);
  return {
    mmproj: found.mmproj && NodePath.join(folder, found.mmproj),
    draft: found.draft && NodePath.join(folder, found.draft),
  };
}

export function fileBytes(path: string | null | undefined): number {
  return path ? (NodeFS.statSync(path, { throwIfNoEntry: false })?.size ?? 0) : 0;
}
