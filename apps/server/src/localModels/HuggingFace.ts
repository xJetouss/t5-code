// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Hugging Face HTTP and cache files live outside Effect platform services.
// T5 Code: Hugging Face models for Local models. Searches public GGUF repositories, picks the best
// quantization that runs well on this computer, and downloads it into T5's models folder.
import * as NodePath from "node:path";

import { pickCompanions } from "./EngineFiles.ts";
import { downloadFile, invalidateEngineModels, isDraftModelFile, modelsDir } from "./T5Engine.ts";

const GB = 1024 ** 3;
const HF = "https://huggingface.co";

export interface HfRepo {
  readonly id: string;
  readonly downloads: number;
  readonly likes: number;
}

export interface HfFile {
  /** The first file of the model; split models have more parts. */
  readonly file: string;
  readonly parts: ReadonlyArray<string>;
  readonly sizeBytes: number;
  readonly quant: string;
}

async function getJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "t5-code" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Hugging Face answered ${response.status}.`);
  return response.json();
}

export async function searchRepos(
  query: string,
  limit = 12,
  options: {
    readonly author?: string;
    readonly sort?: "downloads" | "trendingScore";
    /** Tags a repository needs; GGUF repositories only by default. */
    readonly filters?: ReadonlyArray<string>;
  } = {},
): Promise<ReadonlyArray<HfRepo>> {
  const params = new URLSearchParams({
    sort: options.sort ?? "downloads",
    direction: "-1",
    limit: String(limit),
  });
  for (const filter of options.filters ?? ["gguf"]) params.append("filter", filter);
  if (query) params.set("search", query);
  if (options.author) params.set("author", options.author);
  const rows = (await getJson(`${HF}/api/models?${params}`)) as ReadonlyArray<{
    id?: string;
    downloads?: number;
    likes?: number;
  }>;
  return rows.flatMap((row) =>
    row.id ? [{ id: row.id, downloads: row.downloads ?? 0, likes: row.likes ?? 0 }] : [],
  );
}

const HUB_RESULTS = 24;
const HUB_ORIGINALS = 8;

/**
 * Searches all of Hugging Face: GGUF repositories by name first. When those are few, also every
 * other model that matches, each replaced by the most downloaded GGUF build made from it.
 */
export async function searchHub(query: string): Promise<ReadonlyArray<HfRepo>> {
  // A pasted link names the repository: https://huggingface.co/owner/name/tree/main.
  const link =
    /^(?:https?:\/\/)?(?:www\.)?(?:huggingface\.co|hf\.co)\/([^/?#\s]+(?:\/[^/?#\s]+)?)/i;
  const text = link.exec(query)?.[1] ?? query;
  const direct = await searchRepos(text, HUB_RESULTS);
  if (direct.length >= HUB_RESULTS) return direct;
  const known = new Set(direct.map((repo) => repo.id));
  const originals = (await searchRepos(text, HUB_RESULTS, { filters: [] }).catch(() => [])).filter(
    (repo) => !known.has(repo.id),
  );
  const builds = await Promise.all(
    originals
      .slice(0, HUB_ORIGINALS)
      .map((repo) =>
        searchRepos("", 1, { filters: ["gguf", `base_model:quantized:${repo.id}`] }).catch(
          () => [],
        ),
      ),
  );
  const found = [...direct];
  for (const repo of builds.flat()) {
    if (known.has(repo.id)) continue;
    known.add(repo.id);
    found.push(repo);
  }
  return found.slice(0, HUB_RESULTS);
}

// Best quality first.
const QUANTS = [
  "Q8_0",
  "Q6_K",
  "Q5_K_M",
  "Q4_K_M",
  "MXFP4",
  "IQ4_XS",
  "Q4_K_S",
  "Q4_0",
  "Q3_K_M",
  "IQ3_XXS",
  "Q2_K",
] as const;

function quantOf(name: string): string | null {
  const upper = name.toUpperCase();
  return QUANTS.find((quant) => upper.includes(quant)) ?? null;
}

/** Name of a quantization T5 has no ranking for, e.g. Q5_K_S or F16. */
function unrankedQuantOf(name: string): string {
  return /(?:I?Q\d(?:_[A-Z\d]+)*|BF16|F16|F32)(?![A-Z\d])/.exec(name.toUpperCase())?.[0] ?? "GGUF";
}

interface HfTreeEntry {
  readonly type?: string;
  readonly path?: string;
  readonly size?: number;
  readonly lfs?: { readonly size?: number };
}

const repoTree = async (repo: string) =>
  (await getJson(
    `${HF}/api/models/${repo}/tree/main?recursive=true`,
  )) as ReadonlyArray<HfTreeEntry>;

export async function repoFiles(repo: string): Promise<ReadonlyArray<HfFile>> {
  const rows = await repoTree(repo);
  const groups = new Map<
    string,
    { parts: string[]; size: number; quant: string; ranked: boolean }
  >();
  for (const row of rows) {
    const path = row.path ?? "";
    if (row.type !== "file" || !/\.gguf$/i.test(path) || /mmproj|imatrix/i.test(path)) continue;
    // A drafter for speculative decoding is no model of its own.
    if (isDraftModelFile(path)) continue;
    const ranked = quantOf(path);
    const quant = ranked ?? unrankedQuantOf(path);
    const key = path.replace(/-\d{5}-of-\d{5}\.gguf$/i, "");
    const group = groups.get(key) ?? { parts: [], size: 0, quant, ranked: ranked !== null };
    group.parts.push(path);
    group.size += row.lfs?.size ?? row.size ?? 0;
    groups.set(key, group);
  }
  // Files without a ranked quantization only count when the repository has nothing else.
  const all = [...groups.values()];
  const ranked = all.filter((group) => group.ranked);
  return (ranked.length > 0 ? ranked : all).map((group) => {
    const parts = group.parts.sort();
    return { file: parts[0]!, parts, sizeBytes: group.size, quant: group.quant };
  });
}

/**
 * The best file that fits: the highest quality that leaves the model in memory and fast, else the
 * smallest one.
 */
export function pickFile(
  files: ReadonlyArray<HfFile>,
  fits: (sizeGb: number) => boolean,
  preferred?: string,
): HfFile | null {
  if (files.length === 0) return null;
  if (preferred) {
    const wanted = files.find((file) => file.quant === preferred.toUpperCase());
    if (wanted && fits(wanted.sizeBytes / GB)) return wanted;
  }
  for (const quant of QUANTS) {
    const file = files.find((entry) => entry.quant === quant);
    if (file && fits(file.sizeBytes / GB)) return file;
  }
  return [...files].sort((a, b) => a.sizeBytes - b.sizeBytes)[0] ?? null;
}

export function localFolderFor(repo: string): string {
  return NodePath.join(modelsDir(), repo.replace(/[\\/]/g, "__"));
}

/**
 * The files a model needs beside its weights: the part that reads images and, for processors, the
 * small model that proposes tokens. They count wherever they are in the repository.
 */
export function companionFiles(
  model: string,
  paths: ReadonlyArray<string>,
  withDraft: boolean,
): ReadonlyArray<string> {
  // The repository's other quantizations are the same model, so only this one's name counts.
  const helpers = paths.filter((path) => /mmproj|dflash/i.test(NodePath.basename(path)));
  const found = pickCompanions(
    NodePath.basename(model),
    helpers.map((path) => NodePath.basename(path)),
  );
  const names = [found.mmproj, withDraft && !/a\d+(\.\d+)?b/i.test(model) ? found.draft : null];
  return names.flatMap((name) => {
    const path = name && helpers.find((entry) => NodePath.basename(entry) === name);
    return path ? [path] : [];
  });
}

export async function downloadRepoFile(
  repo: string,
  file: HfFile,
  progress: (percent: number, message: string) => void,
  withDraft = false,
): Promise<void> {
  const folder = localFolderFor(repo);
  const tree = await repoTree(repo).catch(() => []);
  const extras = companionFiles(
    file.file,
    tree.flatMap((entry) => (entry.type === "file" && entry.path ? [entry.path] : [])),
    withDraft,
  );
  const files = [...extras, ...file.parts];
  let index = 0;
  for (const part of files) {
    index += 1;
    const label =
      files.length > 1
        ? `${NodePath.basename(part)} (${index}/${files.length})`
        : NodePath.basename(part);
    await downloadFile(
      `${HF}/${repo}/resolve/main/${part.split("/").map(encodeURIComponent).join("/")}`,
      NodePath.join(folder, NodePath.basename(part)),
      (percent, message) =>
        progress(Math.round(((index - 1) * 100 + percent) / files.length), message),
      label,
    );
  }
  invalidateEngineModels();
}
