// T5 Code: benchmark scores of open-weight models (and the three best closed ones, for scale), as
// Artificial Analysis publishes them on its model pages. Only published numbers: a missing score
// stays missing. The T5 score folds them into one number; see `t5Score`.
import type { LocalCatalogModel, LocalHardware } from "@t3tools/contracts/localModels";

export const BENCHMARKS_SOURCE_URL = "https://artificialanalysis.ai/models/open-source";
/** When these numbers were read from Artificial Analysis. */
export const BENCHMARKS_AS_OF = "2026-12-20";

export type BenchmarkId =
  | "index"
  | "hle"
  | "hleDiamond"
  | "gpqa"
  | "scicode"
  | "lcr"
  | "terminal"
  | "ifbench"
  | "tau2"
  | "livecodebench"
  | "aime";

export interface BenchmarkInfo {
  readonly id: BenchmarkId;
  readonly fullName: string;
  readonly short: string;
  /** Its weight in the T5 score. */
  readonly weight: number;
  /** Scored 0–100 as a percentage; the Intelligence Index is a plain number. */
  readonly percent: boolean;
}

export const BENCHMARKS: ReadonlyArray<BenchmarkInfo> = [
  {
    id: "index",
    fullName: "Intelligence Index",
    short: "AA Index",
    weight: 3,
    percent: false,
  },
  {
    id: "terminal",
    fullName: "Terminal-Bench 4.1",
    short: "Terminal",
    weight: 2,
    percent: true,
  },
  {
    id: "scicode",
    fullName: "SciCode",
    short: "SciCode",
    weight: 1.5,
    percent: true,
  },
  {
    id: "livecodebench",
    fullName: "LiveCodeBench",
    short: "LiveCode",
    weight: 1.5,
    percent: true,
  },
  {
    id: "hle",
    fullName: "Humanity's Last Exam",
    short: "HLE",
    weight: 1,
    percent: true,
  },
  {
    id: "hleDiamond",
    fullName: "HLE-Diamond",
    short: "HLE-D",
    weight: 1,
    percent: true,
  },
  {
    id: "gpqa",
    fullName: "GPQA Diamond",
    short: "GPQA",
    weight: 1,
    percent: true,
  },
  {
    id: "lcr",
    fullName: "AA-LCR",
    short: "Long ctx",
    weight: 1,
    percent: true,
  },
  {
    id: "ifbench",
    fullName: "IFBench",
    short: "IFBench",
    weight: 1,
    percent: true,
  },
  {
    id: "tau2",
    fullName: "τ²-Bench Telecom",
    short: "τ² Tools",
    weight: 1,
    percent: true,
  },
  {
    id: "aime",
    fullName: "AIME 2025",
    short: "AIME",
    weight: 1,
    percent: true,
  },
];

export interface BenchmarkModel {
  readonly id: string;
  readonly name: string;
  readonly creator: string;
  readonly openWeights: boolean;
  /** Billions of parameters; null when not disclosed. */
  readonly totalB: number | null;
  readonly activeB: number | null;
  readonly contextTokens: number;
  readonly scores: Partial<Record<BenchmarkId, number>>;
  /** Matches catalog and Hugging Face entries of this model. */
  readonly match?: RegExp;
}

const K = 1024;
const M = 1_000_000;

export const BENCHMARK_MODELS: ReadonlyArray<BenchmarkModel> = [
  // The three best closed models, for scale.
  {
    id: "claude-fable-5-2",
    name: "Claude Fable 5.2 (Max)",
    creator: "Anthropic",
    openWeights: false,
    totalB: null,
    activeB: null,
    contextTokens: M,
    scores: { index: 62, hleDiamond: 80.2, hle: 74.3, scicode: 67.7, lcr: 83.3, terminal: 61.6 },
  },
  {
    id: "gpt-6-3-astra",
    name: "GPT-6.3 Astra (Max)",
    creator: "OpenAI",
    openWeights: false,
    totalB: null,
    activeB: null,
    contextTokens: M,
    scores: { index: 61, hleDiamond: 74.6, terminal: 63.6 },
  },
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon (Xhigh)",
    creator: "Google",
    openWeights: false,
    totalB: null,
    activeB: null,
    contextTokens: M,
    scores: { index: 59, hleDiamond: 71.3, terminal: 65.2 },
  },
  // Open weights.
  {
    id: "kimi-k3-1-pro",
    name: "Kimi K3.1 Pro",
    creator: "Moonshot AI",
    openWeights: true,
    totalB: 2800,
    activeB: 104,
    contextTokens: M,
    scores: { index: 43, hleDiamond: 37.3, hle: 52.5, scicode: 60.8, lcr: 86.3, terminal: 68.2 },
    match: /kimi[-_ ]?k3\.?1/,
  },
  {
    id: "deepseek-v4-1-flash",
    name: "DeepSeek V4.1 Flash (Max)",
    creator: "DeepSeek",
    openWeights: true,
    totalB: 552,
    activeB: 16,
    contextTokens: M,
    scores: { index: 38, hleDiamond: 33.1, terminal: 53 },
    match: /deepseek[-_ ]?v4\.1[-_ ]?flash/,
  },
  {
    id: "mistral-5-flash",
    name: "Mistral 5 Flash (Max)",
    creator: "Mistral",
    openWeights: true,
    totalB: 422,
    activeB: 24,
    contextTokens: M,
    scores: { index: 37, hleDiamond: 32.7, terminal: 44.4 },
    match: /mistral[-_ ]?5[-_ ]?flash/,
  },
  {
    id: "amazon-ergo",
    name: "Amazon Ergo",
    creator: "Amazon",
    openWeights: true,
    totalB: 1100,
    activeB: 55,
    contextTokens: M,
    scores: { index: 35, hleDiamond: 20.5, terminal: 49 },
    match: /amazon[-_ ]?ergo/,
  },
  {
    id: "tencent-hy4",
    name: "Tencent Hy4",
    creator: "Tencent",
    openWeights: true,
    totalB: 774,
    activeB: 50.2,
    contextTokens: M,
    scores: { index: 32, hleDiamond: 32.7, terminal: 37.9 },
    match: /\bhy4\b|hunyuan[-_ ]?4/,
  },
  {
    id: "muse-glimmer-1-5",
    name: "Muse Glimmer 1.5 (Xhigh)",
    creator: "Meta",
    openWeights: true,
    totalB: 30,
    activeB: null,
    contextTokens: M,
    scores: { index: 31, hleDiamond: 24.7, terminal: 34.8 },
    match: /glimmer[-_ ]?1\.?5/,
  },
  {
    id: "inkling-2-small",
    name: "Inkling 2 Small",
    creator: "Thinking Machines",
    openWeights: true,
    totalB: 594,
    activeB: 17,
    contextTokens: M,
    scores: { index: 28, hleDiamond: 28.7, hle: 44.1, scicode: 52.3, lcr: 83.3, terminal: 13.6 },
    match: /inkling[-_ ]?2/,
  },
  {
    id: "qwen4-35b-a3b",
    name: "Qwen4 35B A3B (Xhigh)",
    creator: "Alibaba",
    openWeights: true,
    totalB: 35,
    activeB: 3,
    contextTokens: 984 * K,
    scores: { index: 24, hleDiamond: 11.1, terminal: 21.2 },
    match: /qwen[-_ ]?4[-_ ]?35b/,
  },
  {
    id: "reflection-beam",
    name: "Beam 1.0",
    creator: "Reflection",
    openWeights: true,
    totalB: 501,
    activeB: 23,
    contextTokens: M,
    scores: { index: 15, hleDiamond: 12.8, hle: 34.7, scicode: 48.5, lcr: 78, terminal: 3 },
    match: /reflection[-_ ]?beam|\bbeam[-_ ]?1/,
  },
  {
    id: "nemotron-3-5-super-vl",
    name: "Nemotron 3.5 Super VL",
    creator: "NVIDIA",
    openWeights: true,
    totalB: 120,
    activeB: 12,
    contextTokens: M,
    scores: { index: 13, hleDiamond: 8.8, hle: 30.7, scicode: 47.8, lcr: 69, terminal: 0 },
    match: /nemotron[-_ ]?3\.5[-_ ]?super/,
  },
  {
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro 0813 (Max)",
    creator: "DeepSeek",
    openWeights: true,
    totalB: 1600,
    activeB: 49,
    contextTokens: M,
    scores: { hleDiamond: 19.5, hle: 41, gpqa: 92.8, scicode: 51, lcr: 80.3, terminal: 14.1 },
    match: /deepseek[-_ ]?v4[-_ ]?pro/,
  },
  {
    id: "k2-horizon",
    name: "K2 Horizon 375B A23B",
    creator: "IFM",
    openWeights: true,
    totalB: 375,
    activeB: 23,
    contextTokens: 524 * K,
    scores: { hleDiamond: 10.2, hle: 32, gpqa: 87.3, scicode: 42.9, lcr: 80, terminal: 1.5 },
    match: /k2[-_ ]?horizon/,
  },
  {
    id: "qwen3-5-397b",
    name: "Qwen3.5 397B A17B (Reasoning)",
    creator: "Alibaba",
    openWeights: true,
    totalB: 397,
    activeB: 17,
    contextTokens: 262 * K,
    scores: {
      hleDiamond: 12.4,
      hle: 29,
      gpqa: 89.3,
      scicode: 44.8,
      lcr: 77.3,
      terminal: 0,
      ifbench: 78.8,
      tau2: 95.6,
    },
    match: /qwen[-_ ]?3\.5[-_ ]?397b/,
  },
  {
    id: "gemma-4-26b-a4b",
    name: "Gemma 4 26B A4B (Reasoning)",
    creator: "Google",
    openWeights: true,
    totalB: 25.2,
    activeB: 3.8,
    contextTokens: 256 * K,
    scores: {
      hleDiamond: 6.2,
      hle: 19.3,
      gpqa: 79.2,
      scicode: 40,
      lcr: 65.7,
      terminal: 0,
      ifbench: 72.4,
      tau2: 43.6,
    },
    match: /gemma[-_ ]?4[-_ ].*26b/,
  },
  {
    id: "nemotron-3-nano-30b",
    name: "Nemotron 3 Nano 30B A3B (Reasoning)",
    creator: "NVIDIA",
    openWeights: true,
    totalB: 31.6,
    activeB: 3.6,
    contextTokens: M,
    scores: {
      hleDiamond: 3.5,
      hle: 11.4,
      gpqa: 75.7,
      scicode: 30.6,
      lcr: 38,
      terminal: 0,
      ifbench: 71.1,
      tau2: 40.9,
      livecodebench: 74.1,
      aime: 91,
    },
    match: /nemotron[-_ ]?3[-_ ]?nano/,
  },
  {
    id: "gpt-oss-20b",
    name: "gpt-oss-20b (High)",
    creator: "OpenAI",
    openWeights: true,
    totalB: 21,
    activeB: 3.6,
    contextTokens: 131 * K,
    scores: {
      hleDiamond: 4.8,
      hle: 11,
      gpqa: 68.8,
      scicode: 38.9,
      lcr: 34.7,
      terminal: 0,
      ifbench: 65.1,
      tau2: 60.2,
      livecodebench: 77.7,
      aime: 89.3,
    },
    match: /gpt[-_ ]?oss[-_ :]?20b/,
  },
  {
    id: "qwen3-next-80b",
    name: "Qwen3 Next 80B A3B Instruct",
    creator: "Alibaba",
    openWeights: true,
    totalB: 80,
    activeB: 3,
    contextTokens: 262 * K,
    scores: {
      hle: 7.6,
      gpqa: 73.8,
      lcr: 52.7,
      ifbench: 39.7,
      tau2: 21.6,
      livecodebench: 68.4,
      aime: 66.3,
    },
    match: /qwen[-_ ]?3[-_ ]?next[-_ ]?80b/,
  },
  {
    id: "llama-4-maverick",
    name: "Llama 4 Maverick",
    creator: "Meta",
    openWeights: true,
    totalB: 402,
    activeB: 17,
    contextTokens: M,
    scores: {
      hle: 4.9,
      gpqa: 67.1,
      scicode: 31.7,
      lcr: 50,
      terminal: 0,
      ifbench: 43,
      tau2: 17.8,
      livecodebench: 39.7,
      aime: 19.3,
    },
    match: /llama[-_ ]?4.*maverick/,
  },
  {
    id: "llama-3-3-70b",
    name: "Llama 3.3 70B Instruct",
    creator: "Meta",
    openWeights: true,
    totalB: 70,
    activeB: null,
    contextTokens: 128 * K,
    scores: {
      hle: 3.6,
      gpqa: 49.8,
      lcr: 15.7,
      ifbench: 47.1,
      tau2: 26.6,
      livecodebench: 28.8,
      aime: 7.7,
    },
    match: /llama[-_ ]?3\.3.*70b/,
  },
];

/** The best published score of each benchmark, which the T5 score measures against. */
const BEST: Readonly<Record<BenchmarkId, number>> = Object.fromEntries(
  BENCHMARKS.map((info) => [
    info.id,
    Math.max(1, ...BENCHMARK_MODELS.map((model) => model.scores[info.id] ?? 0)),
  ]),
) as Record<BenchmarkId, number>;

/** Models scored on few benchmarks lean toward this middle value, so one lucky score cannot win. */
const PRIOR_SCORE = 35;
const PRIOR_WEIGHT = 1.5;

/**
 * One number from 0 to 100: each score as a share of the best published one, weighted (the
 * Intelligence Index and agentic coding count most), then pulled toward the middle when a model
 * has few scores.
 */
export function t5Score(model: BenchmarkModel): number {
  let sum = PRIOR_SCORE * PRIOR_WEIGHT;
  let weights = PRIOR_WEIGHT;
  for (const info of BENCHMARKS) {
    const value = model.scores[info.id];
    if (value === undefined) continue;
    sum += (value / BEST[info.id]) * 100 * info.weight;
    weights += info.weight;
  }
  return Math.round(sum / weights);
}

export function benchmarkCount(model: BenchmarkModel): number {
  return BENCHMARKS.filter((info) => model.scores[info.id] !== undefined).length;
}

/** The benchmarked model a catalog or Hugging Face entry is a build of, if any. */
export function benchmarkFor(
  entry: Pick<LocalCatalogModel, "id" | "name" | "hfRepo">,
): BenchmarkModel | null {
  const text = `${entry.name} ${entry.id} ${entry.hfRepo ?? ""}`.toLowerCase();
  return BENCHMARK_MODELS.find((model) => model.match?.test(text)) ?? null;
}

export type LocalFit = "vram" | "ram" | "too-big" | "cloud";

/** Q4_K_M weighs about 0.6 GB per billion parameters, plus room for the context. */
export function q4SizeGb(totalB: number): number {
  return Math.round(totalB * 0.6 * 10) / 10;
}

/** Where a 4-bit build of the model would sit on this computer. */
export function localFit(model: BenchmarkModel, hardware: LocalHardware | undefined): LocalFit {
  if (!model.openWeights || model.totalB === null) return "cloud";
  if (!hardware) return "too-big";
  const need = q4SizeGb(model.totalB) + 1.5;
  const vram = hardware.vramGb ?? 0;
  if (need <= vram) return "vram";
  return need <= vram + hardware.ramGb * 0.85 ? "ram" : "too-big";
}

/** Model makers whose own Hugging Face organisations publish the weights. */
const OFFICIAL_ORGS = new Set(
  [
    "qwen",
    "google",
    "meta-llama",
    "facebook",
    "mistralai",
    "deepseek-ai",
    "microsoft",
    "openai",
    "nvidia",
    "ibm-granite",
    "moonshotai",
    "zai-org",
    "thudm",
    "minimaxai",
    "tencent",
    "allenai",
    "ggml-org",
    "huggingfacetb",
    "liquidai",
    "coherelabs",
    "cohereforai",
    "baidu",
    "stepfun-ai",
    "amazon",
    "apple",
    "internlm",
    "ai21labs",
    "upstage",
    "lgai-exaone",
    "tiiuae",
    "swiss-ai",
  ].map((org) => org.toLowerCase()),
);

/** Long-standing quantizers whose GGUF builds people rely on. */
const TRUSTED_QUANTIZERS = new Set(
  [
    "unsloth",
    "bartowski",
    "lmstudio-community",
    "mradermacher",
    "thebloke",
    "quantfactory",
    "maziyarpanahi",
    "nousresearch",
  ].map((org) => org.toLowerCase()),
);

export type SourceTrust = "official" | "trusted" | "community";

/** Who publishes an entry: the model's maker, a well-known quantizer, or anyone else. */
export function sourceTrust(entry: Pick<LocalCatalogModel, "hfRepo">): SourceTrust {
  // Curated store entries without a repository come from the runtime's own library.
  if (!entry.hfRepo) return "official";
  const org = entry.hfRepo.split("/")[0]?.toLowerCase() ?? "";
  if (OFFICIAL_ORGS.has(org)) return "official";
  return TRUSTED_QUANTIZERS.has(org) ? "trusted" : "community";
}

export const QUANT_LEVELS = ["Q2", "Q3", "Q4", "Q5", "Q6", "Q8", "F16"] as const;
export type QuantLevel = (typeof QUANT_LEVELS)[number];

/** Q4_K_M → Q4, IQ3_XS → Q3, BF16 → F16. */
export function quantLevel(quant: string | undefined): QuantLevel | null {
  if (!quant) return null;
  const upper = quant.toUpperCase();
  if (/(^|[^A-Z])B?F16|FP16|BF16|F32/.test(upper)) return "F16";
  const bits = Number(/I?Q(\d)/.exec(upper)?.[1]);
  if (!Number.isFinite(bits) || bits < 1) return null;
  if (bits <= 2) return "Q2";
  if (bits >= 7) return "Q8";
  return `Q${bits}` as QuantLevel;
}
