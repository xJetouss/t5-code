// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Hugging Face HTTP and cache files live outside Effect platform services.
// T5 Code: Hugging Face models for Local models. Searches public GGUF repositories, picks the best
// quantization that runs well on this computer, and downloads it into T5's models folder.
import * as NodePath from "node:path";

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
  options: { readonly author?: string; readonly sort?: "downloads" | "trendingScore" } = {},
): Promise<ReadonlyArray<HfRepo>> {
  const params = new URLSearchParams({
    filter: "gguf",
    sort: options.sort ?? "downloads",
    direction: "-1",
    limit: String(limit),
  });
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

export async function repoFiles(repo: string): Promise<ReadonlyArray<HfFile>> {
  const rows = (await getJson(
    `${HF}/api/models/${repo}/tree/main?recursive=true`,
  )) as ReadonlyArray<{
    type?: string;
    path?: string;
    size?: number;
    lfs?: { size?: number };
  }>;
  const groups = new Map<string, { parts: string[]; size: number; quant: string }>();
  for (const row of rows) {
    const path = row.path ?? "";
    if (row.type !== "file" || !/\.gguf$/i.test(path) || /mmproj/i.test(path)) continue;
    // A drafter for speculative decoding is no model of its own.
    if (isDraftModelFile(path)) continue;
    const quant = quantOf(path);
    if (!quant) continue;
    const key = path.replace(/-\d{5}-of-\d{5}\.gguf$/i, "");
    const group = groups.get(key) ?? { parts: [], size: 0, quant };
    group.parts.push(path);
    group.size += row.lfs?.size ?? row.size ?? 0;
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => {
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

export async function downloadRepoFile(
  repo: string,
  file: HfFile,
  progress: (percent: number, message: string) => void,
): Promise<void> {
  const folder = localFolderFor(repo);
  let index = 0;
  for (const part of file.parts) {
    index += 1;
    const label =
      file.parts.length > 1
        ? `${NodePath.basename(part)} (${index}/${file.parts.length})`
        : NodePath.basename(part);
    await downloadFile(
      `${HF}/${repo}/resolve/main/${part.split("/").map(encodeURIComponent).join("/")}`,
      NodePath.join(folder, NodePath.basename(part)),
      (percent, message) =>
        progress(Math.round(((index - 1) * 100 + percent) / file.parts.length), message),
      label,
    );
  }
  invalidateEngineModels();
}
