// T5 Code: one icon per skill instead of its maker's avatar on every card: the brand the skill is
// about (Simple Icons) when its name says so, else a colored monogram.
const BRANDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bpdf\b/i, "adobeacrobatreader"],
  [/\bdocx?\b|\bword\b/i, "microsoftword"],
  [/\bxlsx?\b|excel|spreadsheet/i, "microsoftexcel"],
  [/\bpptx?\b|powerpoint|slides?\b|deck\b/i, "microsoftpowerpoint"],
  [/figma/i, "figma"],
  [/github/i, "github"],
  [/gitlab/i, "gitlab"],
  [/\bgit\b/i, "git"],
  [/docker/i, "docker"],
  [/kubernetes|\bk8s\b/i, "kubernetes"],
  [/next\.?js/i, "nextdotjs"],
  [/react/i, "react"],
  [/\bvue\b/i, "vuedotjs"],
  [/svelte/i, "svelte"],
  [/tailwind/i, "tailwindcss"],
  [/typescript/i, "typescript"],
  [/python|pytest|django|fastapi/i, "python"],
  [/\brust\b|cargo/i, "rust"],
  [/\bgo(lang)?\b/i, "go"],
  [/postgres/i, "postgresql"],
  [/supabase/i, "supabase"],
  [/sqlite/i, "sqlite"],
  [/stripe/i, "stripe"],
  [/slack/i, "slack"],
  [/notion/i, "notion"],
  [/linear/i, "linear"],
  [/playwright|browser|chrome|web ?test/i, "googlechrome"],
  [/\baws\b|amazon/i, "amazonwebservices"],
  [/firebase/i, "firebase"],
  [/vercel/i, "vercel"],
  [/cloudflare/i, "cloudflare"],
  [/godot/i, "godotengine"],
  [/blender|\b3d\b/i, "blender"],
  [/unity/i, "unity"],
  [/three\.?js/i, "threedotjs"],
  [/\bd3\b|chart|dataviz|visuali[sz]/i, "d3dotjs"],
  [/ffmpeg|video|remotion/i, "ffmpeg"],
  [/\bsvg\b|vector|illustrat/i, "svg"],
  [/android/i, "android"],
  [/\bios\b|swift/i, "swift"],
  [/flutter/i, "flutter"],
  [/markdown|\bdocs?\b|readme/i, "markdown"],
  [/\bmcp\b/i, "modelcontextprotocol"],
  [/claude|anthropic/i, "claude"],
  [/openai|codex/i, "openai"],
  [/gemini/i, "googlegemini"],
  [/hugging ?face/i, "huggingface"],
  [/stack ?overflow/i, "stackoverflow"],
  [/obsidian/i, "obsidian"],
  [/jira|atlassian/i, "jira"],
];

const PALETTE = [
  "#c96442",
  "#2f6fdb",
  "#1f9d6b",
  "#8a4fd8",
  "#d9822b",
  "#d1435b",
  "#0f8a9d",
  "#5b6b2f",
];

function hash(text: string): number {
  let value = 0;
  for (const char of text) value = (value * 31 + char.charCodeAt(0)) >>> 0;
  return value;
}

/** A colored tile with the name's initials, for anything without a brand icon. */
export function monogramLogo(name: string): string {
  const words = name
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  const letters = (
    words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : (words[0] ?? "?").slice(0, 2)
  ).toUpperCase();
  const color = PALETTE[hash(name) % PALETTE.length];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="${color}"/><text x="32" y="41" font-family="system-ui,sans-serif" font-size="24" font-weight="600" fill="#fff" text-anchor="middle">${letters}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** The skill's own icon: a brand from its name, else from its description, else a monogram. */
export function skillLogo(name: string, description = ""): string {
  const brand =
    BRANDS.find(([pattern]) => pattern.test(name))?.[1] ??
    BRANDS.find(([pattern]) => pattern.test(description.slice(0, 120)))?.[1];
  return brand ? `https://cdn.simpleicons.org/${brand}` : monogramLogo(name);
}
