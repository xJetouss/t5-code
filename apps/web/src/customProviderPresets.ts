// T5 Code: model APIs that can be added in one step as custom providers. Most are
// OpenAI-compatible; Google AI Studio uses its own Gemini format. All run through OpenCode, so they
// get its tools and skills.
import { PRESET_LOGOS } from "./customProviderLogos";

export interface CustomProviderPreset {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly websiteUrl?: string;
  /** Bundled logo (data URI) for services whose website has no usable favicon. */
  readonly logo?: string;
  readonly keyUrl?: string;
  readonly local?: boolean;
  readonly note?: string;
}

const logo = (id: keyof typeof PRESET_LOGOS): string => PRESET_LOGOS[id];

const FREELLM_LOGO = `data:image/svg+xml;base64,${btoa(
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#09090b"/><circle cx="32" cy="32" r="9.5" fill="#fafafa"/><circle cx="32" cy="32" r="18" fill="none" stroke="#fafafa" stroke-opacity=".4" stroke-width="3.5" stroke-linecap="round" stroke-dasharray="86 27" transform="rotate(-60 32 32)"/></svg>',
)}`;

export const CUSTOM_PROVIDER_PRESETS: ReadonlyArray<CustomProviderPreset> = [
  {
    id: "freellm",
    name: "FreeLLMAPI",
    baseUrl: "http://127.0.0.1:31415/v1",
    logo: FREELLM_LOGO,
    local: true,
    note: "Local router for free model APIs. Key: tray icon → Copy Key. T5 starts the app when it is needed.",
  },
  {
    id: "openrouter",
    logo: logo("openrouter"),
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    websiteUrl: "https://openrouter.ai",
    keyUrl: "https://openrouter.ai/settings/keys",
    note: "Free accounts get the free models (50 requests a day).",
  },
  {
    id: "groq",
    logo: logo("groq"),
    name: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    websiteUrl: "https://groq.com",
    keyUrl: "https://console.groq.com/keys",
  },
  {
    id: "nvidia",
    name: "NVIDIA NIM",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    websiteUrl: "https://build.nvidia.com",
    keyUrl: "https://build.nvidia.com/settings/api-keys",
    note: "Free credits for many open models.",
  },
  {
    id: "inception",
    name: "Inception Labs",
    baseUrl: "https://api.inceptionlabs.ai/v1",
    websiteUrl: "https://www.inceptionlabs.ai",
    keyUrl: "https://platform.inceptionlabs.ai",
    note: "Mercury diffusion models: very fast code answers.",
  },
  {
    id: "cloudflare",
    name: "Cloudflare Workers AI",
    baseUrl: "https://api.cloudflare.com/client/v4/accounts/ACCOUNT_ID/ai/v1",
    websiteUrl: "https://developers.cloudflare.com/workers-ai/",
    keyUrl: "https://dash.cloudflare.com/profile/api-tokens",
    note: "Put your account ID in the URL in place of ACCOUNT_ID; the token needs Workers AI read. 10,000 free neurons a day.",
  },
  {
    id: "cohere",
    logo: logo("cohere"),
    name: "Cohere",
    baseUrl: "https://api.cohere.ai/compatibility/v1",
    websiteUrl: "https://cohere.com",
    keyUrl: "https://dashboard.cohere.com/api-keys",
  },
  {
    id: "gemini",
    logo: logo("gemini"),
    name: "Google AI Studio",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    websiteUrl: "https://aistudio.google.com",
    keyUrl: "https://aistudio.google.com/apikey",
    note: "Paste a key from AI Studio. Gemini's own format; T5 shows requests per day and minute, and each limit once Google names it.",
  },
  {
    id: "mistral",
    logo: logo("mistral"),
    name: "Mistral",
    baseUrl: "https://api.mistral.ai/v1",
    websiteUrl: "https://mistral.ai",
    keyUrl: "https://console.mistral.ai/api-keys",
  },
  {
    id: "cerebras",
    logo: logo("cerebras"),
    name: "Cerebras",
    baseUrl: "https://api.cerebras.ai/v1",
    websiteUrl: "https://cerebras.ai",
    keyUrl: "https://cloud.cerebras.ai",
  },
  {
    id: "deepseek",
    logo: logo("deepseek"),
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    websiteUrl: "https://deepseek.com",
    keyUrl: "https://platform.deepseek.com/api_keys",
  },
  {
    id: "together",
    logo: logo("together"),
    name: "Together AI",
    baseUrl: "https://api.together.xyz/v1",
    websiteUrl: "https://together.ai",
    keyUrl: "https://api.together.ai/settings/api-keys",
  },
  {
    id: "xai",
    logo: logo("xai"),
    name: "xAI",
    baseUrl: "https://api.x.ai/v1",
    websiteUrl: "https://x.ai",
    keyUrl: "https://console.x.ai",
  },
  {
    id: "openai",
    logo: logo("openai"),
    name: "OpenAI API",
    baseUrl: "https://api.openai.com/v1",
    websiteUrl: "https://openai.com",
    keyUrl: "https://platform.openai.com/api-keys",
  },
  {
    id: "anthropic",
    logo: logo("anthropic"),
    name: "Anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    websiteUrl: "https://anthropic.com",
    keyUrl: "https://console.anthropic.com/settings/keys",
  },
  {
    id: "ollama",
    logo: logo("ollama"),
    name: "Ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    websiteUrl: "https://ollama.com",
    local: true,
    note: "Local models. T5 starts Ollama when it is needed.",
  },
  {
    id: "lmstudio",
    logo: logo("lmstudio"),
    name: "LM Studio",
    baseUrl: "http://127.0.0.1:1234/v1",
    websiteUrl: "https://lmstudio.ai",
    local: true,
    note: "T5 starts the LM Studio server when it is needed.",
  },
  {
    id: "bionic",
    logo: logo("bionic"),
    name: "LM Studio Bionic",
    baseUrl: "http://127.0.0.1:1234/v1",
    websiteUrl: "https://lmstudio.ai",
    local: true,
    note: "The new LM Studio app. T5 starts Bionic when it is needed.",
  },
  {
    id: "llamacpp",
    name: "llama.cpp",
    baseUrl: "http://127.0.0.1:8080/v1",
    websiteUrl: "https://github.com/ggml-org/llama.cpp",
    local: true,
    note: "Any GGUF model: start llama-server -m model.gguf --jinja -c 32768.",
  },
  {
    id: "jan",
    name: "Jan",
    baseUrl: "http://127.0.0.1:1337/v1",
    websiteUrl: "https://jan.ai",
    local: true,
    note: "Local models. Turn on Jan's local API server first.",
  },
];

const normalize = (url: string) => url.trim().replace(/\/+$/, "").toLowerCase();

/** The preset an API URL belongs to, for its logo and website. */
export function customProviderPresetForUrl(
  baseUrl: string | null | undefined,
): CustomProviderPreset | undefined {
  if (!baseUrl) return undefined;
  const wanted = normalize(baseUrl).replace("localhost", "127.0.0.1");
  // Any Gemini API URL (also the older OpenAI-compatible one) is Google AI Studio.
  if (wanted.startsWith("https://generativelanguage.googleapis.com/")) {
    return CUSTOM_PROVIDER_PRESETS.find((preset) => preset.id === "gemini");
  }
  return CUSTOM_PROVIDER_PRESETS.find((preset) => normalize(preset.baseUrl) === wanted);
}
