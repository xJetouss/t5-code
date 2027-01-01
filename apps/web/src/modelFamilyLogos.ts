// T5 Code: logos for model families (Qwen, Llama, Gemma…), matched from a model's id or name.
// The icons are the public LobeHub icon set, loaded from a CDN; a tile falls back to a plain icon
// when one cannot load, for example offline.
import { PRESET_LOGOS } from "./customProviderLogos";

const LOBE = "https://unpkg.com/@lobehub/icons-static-svg@1.80.0/icons";

const FAMILIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/qwen|qwq/i, `${LOBE}/qwen-color.svg`],
  [/llama|meta/i, `${LOBE}/meta-color.svg`],
  [/gemma|gemini/i, `${LOBE}/gemma-color.svg`],
  [/deepseek/i, PRESET_LOGOS.deepseek],
  [/mistral|mixtral|devstral|magistral|codestral/i, PRESET_LOGOS.mistral],
  [/gpt-oss|openai/i, PRESET_LOGOS.openai],
  [/phi[-\d]|phi$/i, `${LOBE}/microsoft-color.svg`],
  [/granite/i, `${LOBE}/ibm.svg`],
  [/nemotron|nvidia/i, `${LOBE}/nvidia-color.svg`],
  [/glm|chatglm|zhipu/i, `${LOBE}/zhipu-color.svg`],
  [/kimi|moonshot/i, `${LOBE}/kimi-color.svg`],
  [/minimax/i, `${LOBE}/minimax-color.svg`],
  [/hunyuan|hy\d/i, `${LOBE}/hunyuan-color.svg`],
  [/smollm|hugging/i, `${LOBE}/huggingface-color.svg`],
  [/claude/i, PRESET_LOGOS.anthropic],
];

/** The makers of model families, by name, for choosing a logo. */
export const MODEL_VENDOR_LOGOS: ReadonlyArray<{ readonly name: string; readonly url: string }> = [
  { name: "DeepSeek", url: PRESET_LOGOS.deepseek },
  { name: "Qwen", url: `${LOBE}/qwen-color.svg` },
  { name: "OpenAI", url: PRESET_LOGOS.openai },
  { name: "Anthropic", url: PRESET_LOGOS.anthropic },
  { name: "Claude", url: `${LOBE}/claude-color.svg` },
  { name: "Gemini", url: PRESET_LOGOS.gemini },
  { name: "Gemma", url: `${LOBE}/gemma-color.svg` },
  { name: "Meta", url: `${LOBE}/meta-color.svg` },
  { name: "Mistral", url: PRESET_LOGOS.mistral },
  { name: "xAI", url: PRESET_LOGOS.xai },
  { name: "Kimi", url: `${LOBE}/kimi-color.svg` },
  { name: "Zhipu (GLM)", url: `${LOBE}/zhipu-color.svg` },
  { name: "MiniMax", url: `${LOBE}/minimax-color.svg` },
  { name: "Hunyuan", url: `${LOBE}/hunyuan-color.svg` },
  { name: "Cohere", url: PRESET_LOGOS.cohere },
  { name: "NVIDIA", url: `${LOBE}/nvidia-color.svg` },
  { name: "Microsoft", url: `${LOBE}/microsoft-color.svg` },
  { name: "IBM", url: `${LOBE}/ibm.svg` },
  { name: "Hugging Face", url: `${LOBE}/huggingface-color.svg` },
];

/** The family logo for a model id or name, or null when none is known. */
export function modelFamilyLogo(...names: ReadonlyArray<string | null | undefined>): string | null {
  for (const name of names) {
    if (!name) continue;
    const hit = FAMILIES.find(([pattern]) => pattern.test(name));
    if (hit) return hit[1];
  }
  return null;
}
