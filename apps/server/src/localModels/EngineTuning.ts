// oxlint-disable effecttsgo/node-builtin-import -- Reads model files outside Effect, like the engine it serves.
// T5 Code: how ik_llama.cpp runs a model fastest on the processor. How the weights lie in RAM and how
// the next tokens are guessed depends on the model, its storage types and the CPU, so it is measured
// once per model. Every way computes with the same weights and the model checks each guess, so only
// the speed differs. The rules and the `tuned.json` format are AiCore's, whose results T5 reuses.
import * as NodeFS from "node:fs";

const GB = 1024 ** 3;

// ── What a model file offers ──────────────────────────────────────────────────────────────────

export interface TensorTraits {
  /** Bytes of Qwen4's word-sequence table; a token needs a few rows, so it can stay on the SSD. */
  readonly tableBytes: number;
  /** Extra bytes of one- to three-bit weights as plain codes; null without such weights. */
  readonly codes: number | null;
  /** The same for the weights of the experts alone. */
  readonly expertCodes: number | null;
  /** The file has a layer that guesses the next token. */
  readonly predictLayer: boolean;
  /** That layer is known to pay off. */
  readonly goodPredictLayer: boolean;
}

const NO_TRAITS: TensorTraits = {
  tableBytes: 0,
  codes: null,
  expertCodes: null,
  predictLayer: false,
  goodPredictLayer: false,
};

/** Bytes of 256 weights in the file and as plain codes, by GGUF storage type. */
const PLAIN_CODES: Readonly<Record<number, readonly [number, number]>> = {
  10: [84, 84], // Q2_K
  11: [110, 114], // Q3_K
  16: [66, 102], // IQ2_XXS
  17: [74, 106], // IQ2_XS
  18: [104, 134], // IQ3_XXS
  19: [48, 102], // IQ1_S
  21: [110, 134], // IQ3_S
  22: [82, 106], // IQ2_S
  29: [56, 106], // IQ1_M
};

const VALUE_BYTES: Readonly<Record<number, number>> = {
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

/** Reads a file front to back without holding more than a window of it. */
class HeaderReader {
  private window = Buffer.alloc(0);
  private base = 0;
  position = 0;
  private readonly fd: number;
  constructor(fd: number) {
    this.fd = fd;
  }
  private take(bytes: number): Buffer {
    const start = this.position - this.base;
    if (start < 0 || start + bytes > this.window.length) {
      const next = Buffer.alloc(Math.max(bytes, 1 << 20));
      const read = NodeFS.readSync(this.fd, next, 0, next.length, this.position);
      if (read < bytes) throw new Error("The GGUF header ends early.");
      this.window = next.subarray(0, read);
      this.base = this.position;
    }
    const at = this.position - this.base;
    this.position += bytes;
    return this.window.subarray(at, at + bytes);
  }
  u32(): number {
    return this.take(4).readUInt32LE();
  }
  u64(): number {
    return Number(this.take(8).readBigUInt64LE());
  }
  text(): string {
    const length = this.u64();
    if (length > 1 << 24) throw new Error("A GGUF text is too long.");
    return this.take(length).toString("utf8");
  }
  skip(type: number): void {
    if (type === 8) {
      // Read first: `+=` would take the position from before the length was read.
      const length = this.u64();
      this.position += length;
      return;
    }
    if (type === 9) {
      const inner = this.u32();
      const count = this.u64();
      if (inner === 8 || inner === 9) {
        for (let index = 0; index < count; index += 1) this.skip(inner);
        return;
      }
      this.position += count * valueBytes(inner);
      return;
    }
    this.position += valueBytes(type);
  }
}

function valueBytes(type: number): number {
  const bytes = VALUE_BYTES[type];
  if (bytes === undefined) throw new Error("Unknown GGUF value type.");
  return bytes;
}

const plus = (a: number | null, b: number | null): number | null =>
  a === null && b === null ? null : (a ?? 0) + (b ?? 0);

function readFileTraits(path: string): TensorTraits {
  const fd = NodeFS.openSync(path, "r");
  try {
    const file = new HeaderReader(fd);
    // "GGUF", little-endian; version 1 had other number sizes.
    if (file.u32() !== 0x46554747 || file.u32() < 2) return NO_TRAITS;
    const tensors = file.u64();
    const keys = file.u64();
    let predictLayer = false;
    let goodPredictLayer = false;
    for (let index = 0; index < keys; index += 1) {
      const key = file.text();
      const type = file.u32();
      if (type === 4 && key.endsWith(".nextn_predict_layers")) {
        predictLayer = file.u32() > 0;
        goodPredictLayer = predictLayer && key.startsWith("qwen4exp.");
      } else file.skip(type);
    }
    let codes: number | null = null;
    let expertCodes: number | null = null;
    let table: number | null = null;
    const starts: number[] = [];
    for (let index = 0; index < tensors; index += 1) {
      const name = file.text();
      const sizes = Array.from({ length: file.u32() }, () => file.u64());
      const plain = PLAIN_CODES[file.u32()];
      const start = file.u64();
      starts.push(start);
      if (name === "per_layer_token_embd.weight") table = start;
      const [width = 0, rows = 0, experts = 1] = sizes;
      if (!plain || sizes.length < 2 || sizes.length > 3 || width % 256 !== 0 || rows % 8 !== 0)
        continue;
      const more = (sizes.reduce((all, size) => all * size, 1) / 256) * (plain[1] - plain[0]);
      if (experts > 1) expertCodes = plus(expertCodes, more);
      else codes = plus(codes, more);
    }
    let tableBytes = 0;
    if (table !== null) {
      const from = table;
      // It ends where the next tensor starts, or with the file.
      const weights = NodeFS.fstatSync(fd).size - file.position;
      tableBytes = starts.reduce(
        (end, start) => (start > from ? Math.min(end, start) : end),
        weights,
      );
      tableBytes = Math.max(0, tableBytes - from);
    }
    return { tableBytes, codes, expertCodes, predictLayer, goodPredictLayer };
  } finally {
    NodeFS.closeSync(fd);
  }
}

const traitsCache = new Map<string, { readonly mtime: number; readonly traits: TensorTraits }>();

/** What the file or files of a model offer; nothing for a file that cannot be read. */
export function readTensorTraits(files: ReadonlyArray<string>): TensorTraits {
  const [first] = files;
  const mtime = first ? (NodeFS.statSync(first, { throwIfNoEntry: false })?.mtimeMs ?? 0) : 0;
  if (!first || mtime === 0) return NO_TRAITS;
  const cached = traitsCache.get(first);
  if (cached?.mtime === mtime) return cached.traits;
  let traits = NO_TRAITS;
  for (const path of files) {
    let part = NO_TRAITS;
    try {
      part = readFileTraits(path);
    } catch {}
    traits = {
      tableBytes: traits.tableBytes + part.tableBytes,
      codes: plus(traits.codes, part.codes),
      expertCodes: plus(traits.expertCodes, part.expertCodes),
      predictLayer: traits.predictLayer || part.predictLayer,
      goodPredictLayer: traits.goodPredictLayer || part.goodPredictLayer,
    };
  }
  traitsCache.set(first, { mtime, traits });
  return traits;
}

// ── Ways to run a model ───────────────────────────────────────────────────────────────────────

/**
 * How the weights lie in RAM. `file`: as in the file, which the system can drop and read again;
 * `rows`: several rows side by side for the vector units; `codes`: weights of one to three bits also
 * as plain codes, so nothing is looked up; `experts`: the same for the experts too.
 */
export type Layout = "file" | "rows" | "codes" | "experts";
/** How tokens are guessed: repeated passages, the model's own layer, or a small model beside it. */
export type Guess = "repeats" | "layer" | "draft";

export interface Way {
  readonly layout: Layout;
  readonly guess: Guess;
  /** The most tokens guessed at once. */
  readonly most: number;
}

export interface ModelTraits {
  /** Bytes of the weights that have to be in RAM. */
  readonly weights: number;
  /** Extra bytes of plain codes, without and with the experts; null when they do not apply. */
  readonly codes: number | null;
  readonly experts: number | null;
  readonly table: boolean;
  readonly layer: boolean;
  readonly goodLayer: boolean;
  /** Size of the small model that proposes tokens. */
  readonly draft: number | null;
}

export function modelTraits(
  files: ReadonlyArray<string>,
  sizeBytes: number,
  draftBytes: number | null,
): ModelTraits {
  const tensors = readTensorTraits(files);
  return {
    weights: Math.max(0, sizeBytes - tensors.tableBytes),
    codes: tensors.codes,
    experts: tensors.expertCodes === null ? null : tensors.expertCodes + (tensors.codes ?? 0),
    table: tensors.tableBytes > 0,
    layer: tensors.predictLayer,
    goodLayer: tensors.goodPredictLayer,
    draft: draftBytes,
  };
}

const MOST: Readonly<Record<Guess, number>> = { repeats: 16, layer: 3, draft: 6 };
const STEP: Readonly<Record<Guess, number>> = { repeats: 0, layer: 1, draft: 2 };

export const newWay = (layout: Layout, guess: Guess): Way => ({ layout, guess, most: MOST[guess] });

const sameWay = (a: Way, b: Way) =>
  a.layout === b.layout && a.guess === b.guess && a.most === b.most;

const withoutDraft = (traits: ModelTraits): Way =>
  newWay("rows", traits.goodLayer ? "layer" : "repeats");

/** What usually is the fastest, until it has been measured. */
export function usualWay(traits: ModelTraits): Way {
  // Codes pay off when several tokens are computed at once.
  const layout = traits.codes === null ? "rows" : "codes";
  return traits.draft === null ? { ...withoutDraft(traits), layout } : newWay(layout, "draft");
}

/** The ways that differ in one point. */
function neighbours(way: Way, traits: ModelTraits): ReadonlyArray<Way> {
  const layouts: Layout[] = ["rows"];
  if (traits.codes !== null) layouts.push("codes");
  if (traits.experts !== null) layouts.push("experts");
  const guesses: Guess[] = ["repeats"];
  if (traits.layer) guesses.push("layer");
  if (traits.draft !== null) guesses.push("draft");
  const step = STEP[way.guess];
  return [
    ...layouts.map((layout) => ({ ...way, layout })),
    ...guesses.filter((guess) => guess !== way.guess).map((guess) => newWay(way.layout, guess)),
    { ...way, most: way.most - step },
    { ...way, most: way.most + step },
  ].filter((other) => !sameWay(other, way) && other.most >= 1 && other.most <= 16);
}

export interface Room {
  readonly contextTokens: number;
  /** RAM the model may take; see {@link usableRam}. */
  readonly freeBytes: number;
  /** Size of the file that reads images, when it is loaded too. */
  readonly visionBytes: number;
}

/** What is free, minus an eighth of the RAM that keeps the system and other programs quick. */
export const usableRam = (freeBytes: number, totalBytes: number): number =>
  Math.max(0, freeBytes - totalBytes / 8);

/** Whether a way leaves the system enough RAM; with less it starts to swap. */
export function wayFits(way: Way, traits: ModelTraits, room: Room): boolean {
  if (way.layout === "file") return way.guess !== "draft";
  const codes =
    way.layout === "codes"
      ? (traits.codes ?? 0)
      : way.layout === "experts"
        ? (traits.experts ?? 0)
        : 0;
  // What the engine was seen to take on top, with its memory for old prompts. A small model reads
  // along in the layers of the large one.
  const drafting = way.guess === "draft";
  const extra = drafting ? 3.5 * GB : traits.table ? 4 * GB : 2.5 * GB;
  // The image part needs working memory besides its weights.
  const vision = room.visionBytes > 0 ? room.visionBytes + 0.5 * GB : 0;
  const needed =
    traits.weights +
    codes +
    (drafting ? (traits.draft ?? 0) : 0) +
    extra +
    vision +
    room.contextTokens * 32 * 1024;
  return needed <= room.freeBytes;
}

/** This way, or the next best one that fits into RAM. */
export function fittingWay(way: Way, traits: ModelTraits, room: Room): Way {
  const plain = way.guess === "draft" ? withoutDraft(traits) : way;
  const order: ReadonlyArray<Way> = [way, plain, { ...plain, layout: "rows" }];
  return (
    order.find((candidate) => wayFits(candidate, traits, room)) ?? { ...plain, layout: "file" }
  );
}

/** The llama-server options and environment of a way. */
export function wayLaunch(
  way: Way,
  draftPath: string | null,
): { readonly args: ReadonlyArray<string>; readonly env: Readonly<Record<string, string>> } {
  const args: string[] = [];
  const env: Record<string, string> = {};
  if (way.guess === "draft" && draftPath !== null) {
    // The large model checks the proposals in one go, and only those that pass are used.
    args.push("-md", draftPath, "--spec-type", `dflash:n_max=${way.most},p_min=0.4`);
  } else if (way.guess === "layer") {
    // Guesses come from a coarse copy of the output layer with only the frequent tokens, which makes
    // one cost a third.
    args.push("--spec-type", `mtp:n_max=${way.most},p_min=0.7`, "--spec-ckpt-mode", "per-step");
    args.push("--mtp-requantize-output-tensor", "q4_0");
    env.LLAMA_MTP_DRAFT_VOCAB = "98304";
  } else {
    // Doubles the speed when text or code is revised; twelve equal tokens in a row are rare elsewhere.
    args.push("--spec-type", "ngram-mod:n_max=16,n_min=4,ngram_size_n=12");
  }
  // The memory for old prompts, 8 GB by default, would take the RAM from the weights.
  args.push("--cache-ram", "1024", "--ctx-checkpoints", "8");
  if (way.layout === "file") return { args, env };
  // Rearranged weights cannot be dropped from RAM, so the file must not fill it a second time.
  args.push("--run-time-repack");
  env.LLAMA_LOAD_DIRECT = "1";
  if (way.layout === "codes") env.LLAMA_CODES_REPACK = "1";
  if (way.layout === "experts") env.LLAMA_CODES_REPACK = "2";
  return { args, env };
}

// ── Measurements ──────────────────────────────────────────────────────────────────────────────

export interface Measured {
  readonly way: Way;
  /** Tokens per second, 0 if it did not run. */
  readonly speed: number;
}

/** Raised when there are new ways to try. */
const EDITION = 1;
/** Differences below this are chance. */
const MARGIN = 1.03;

/** What measurements depend on: engine build and files. The same text AiCore writes. */
export const tuningStamp = (engineVersion: string, traits: ModelTraits): string =>
  `${EDITION} ${engineVersion} ${traits.weights} ${traits.draft ?? 0}`;

const LAYOUTS: ReadonlyArray<unknown> = ["file", "rows", "codes", "experts"];
const GUESSES: ReadonlyArray<unknown> = ["repeats", "layer", "draft"];

/** The measurements in a `tuned.json` value that belong to this stamp. */
export function parseTuned(value: unknown, stamp: string): ReadonlyArray<Measured> {
  if (value === null || typeof value !== "object") return [];
  const { of, measured } = value as { of?: unknown; measured?: unknown };
  if (of !== stamp || !Array.isArray(measured)) return [];
  return (measured as ReadonlyArray<Partial<Measured> | null>).flatMap((entry) => {
    const way = entry?.way;
    const speed = entry?.speed;
    return way &&
      typeof speed === "number" &&
      typeof way.most === "number" &&
      LAYOUTS.includes(way.layout) &&
      GUESSES.includes(way.guess)
      ? [{ way: { layout: way.layout, guess: way.guess, most: way.most }, speed }]
      : [];
  });
}

export const measuredSpeed = (measured: ReadonlyArray<Measured>, way: Way): number | null =>
  measured.find((entry) => sameWay(entry.way, way))?.speed ?? null;

/** The fastest way so far. The usual one stays unless another is clearly faster. */
export function bestWay(measured: ReadonlyArray<Measured>, traits: ModelTraits): Way {
  const usual = usualWay(traits);
  const top = measured.reduce<Measured | null>(
    (best, entry) => (best === null || entry.speed > best.speed ? entry : best),
    null,
  );
  return top !== null && top.speed > (measuredSpeed(measured, usual) ?? 0) * MARGIN
    ? top.way
    : usual;
}

/** What to measure next: from the usual way on to the neighbours of the best one, until none is left. */
export function nextWay(
  measured: ReadonlyArray<Measured>,
  traits: ModelTraits,
  possible: (way: Way) => boolean,
): Way | null {
  const open = (way: Way) => measuredSpeed(measured, way) === null && possible(way);
  const usual = usualWay(traits);
  return open(usual) ? usual : (neighbours(bestWay(measured, traits), traits).find(open) ?? null);
}
