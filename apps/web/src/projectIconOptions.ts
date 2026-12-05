import { ProjectMonogramText } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { lucideIconNames } from "./lib/lucideIconByName";
export { PROJECT_ICON_COLORS, projectIconColorClassName } from "./projectIconColors";

const isProjectMonogramText = Schema.is(ProjectMonogramText);

const POPULAR_PROJECT_ICONS: ReadonlyArray<string> = [
  "folder-code",
  "code-2",
  "terminal",
  "globe-2",
  "server",
  "database",
  "bot",
  "sparkles",
  "smartphone",
  "monitor",
  "cloud-cog",
  "package",
  "book-open",
  "flask-conical",
  "shield-check",
  "rocket",
  "gamepad-2",
  "music",
  "image",
  "shopping-bag",
  "git-branch",
  "workflow",
  "wrench",
  "layers-3",
];

export const PROJECT_EMOJIS: ReadonlyArray<{ readonly emoji: string; readonly label: string }> = [
  { emoji: "💻", label: msg("Computer", { $context: "emoji name, project icon" }) },
  { emoji: "🛠️", label: msg("Tools", { $context: "emoji name, project icon" }) },
  { emoji: "🚀", label: msg("Rocket", { $context: "emoji name, project icon" }) },
  { emoji: "🤖", label: msg("Robot", { $context: "emoji name, project icon" }) },
  { emoji: "✨", label: msg("Sparkles", { $context: "emoji name, project icon" }) },
  { emoji: "⚡", label: msg("Lightning", { $context: "emoji name, project icon" }) },
  { emoji: "🌐", label: msg("Web", { $context: "emoji name, project icon" }) },
  { emoji: "📱", label: msg("Mobile", { $context: "emoji name, project icon" }) },
  { emoji: "🖥️", label: msg("Desktop", { $context: "emoji name, project icon" }) },
  { emoji: "⌨️", label: msg("Keyboard", { $context: "emoji name, project icon" }) },
  { emoji: "⚙️", label: msg("Gear", { $context: "emoji name, project icon" }) },
  { emoji: "🗄️", label: msg("Database", { $context: "emoji name, project icon" }) },
  { emoji: "☁️", label: msg("Cloud", { $context: "emoji name, project icon" }) },
  { emoji: "📦", label: msg("Package", { $context: "emoji name, project icon" }) },
  { emoji: "📚", label: msg("Books", { $context: "emoji name, project icon" }) },
  { emoji: "🧪", label: msg("Test tube", { $context: "emoji name, project icon" }) },
  { emoji: "🔒", label: msg("Lock", { $context: "emoji name, project icon" }) },
  { emoji: "🎮", label: msg("Game", { $context: "emoji name, project icon" }) },
  { emoji: "🎵", label: msg("Music", { $context: "emoji name, project icon" }) },
  { emoji: "🎬", label: msg("Movie", { $context: "emoji name, project icon" }) },
  { emoji: "🖼️", label: msg("Picture", { $context: "emoji name, project icon" }) },
  { emoji: "🛍️", label: msg("Shopping", { $context: "emoji name, project icon" }) },
  { emoji: "🔥", label: msg("Fire", { $context: "emoji name, project icon" }) },
  { emoji: "💡", label: msg("Idea", { $context: "emoji name, project icon" }) },
  { emoji: "🧩", label: msg("Puzzle", { $context: "emoji name, project icon" }) },
  { emoji: "📊", label: msg("Chart", { $context: "emoji name, project icon" }) },
  { emoji: "🧠", label: msg("Brain", { $context: "emoji name, project icon" }) },
  { emoji: "🦄", label: msg("Unicorn", { $context: "emoji name, project icon" }) },
  { emoji: "🐙", label: msg("Octopus", { $context: "emoji name, project icon" }) },
  { emoji: "🌱", label: msg("Seedling", { $context: "emoji name, project icon" }) },
];

export function filterProjectIconNames(query: string): ReadonlyArray<string> {
  const normalized = query.trim().toLowerCase().replaceAll(/\s+/g, "-");
  if (!normalized) return POPULAR_PROJECT_ICONS;
  return lucideIconNames.filter((name) => name.includes(normalized)).slice(0, 60);
}

// The server also rejects monograms longer than two graphemes (ProjectCommands.ts).
export function isValidProjectMonogram(text: string): boolean {
  if (!isProjectMonogramText(text)) return false;
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text);
  return Array.from(segments).length <= 2;
}

export function firstEmoji(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(trimmed);
  const segment = segments[Symbol.iterator]().next().value?.segment;
  const isFlag = /^\p{Regional_Indicator}{2}$/u.test(segment ?? "");
  const isKeycap = /^[#*0-9]\uFE0F?\u20E3$/u.test(segment ?? "");
  if (!segment || (!/\p{Extended_Pictographic}/u.test(segment) && !isFlag && !isKeycap)) {
    return null;
  }
  return segment;
}

/** T5 Code: words in a project's name or folder that suggest an icon. First match wins. */
const AUTO_ICON_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(agent|ai|llm|bot|gpt|claude|model|ml)\b/, "bot"],
  [/\b(android|ios|mobile|phone|expo|flutter)\b/, "smartphone"],
  [/\b(api|server|backend|service|worker|daemon)\b/, "server"],
  [/\b(db|data|sql|postgres|sqlite|etl|warehouse)\b/, "database"],
  [/\b(game|gaming|engine|bevy|godot|unity)\b/, "gamepad-2"],
  [/\b(cli|tool|tools|script|scripts|shell)\b/, "terminal"],
  [/\b(docs?|blog|book|wiki|notes)\b/, "book-open"],
  [/\b(web|site|website|frontend|landing|www|app)\b/, "globe-2"],
  [/\b(desktop|electron|tauri|gui)\b/, "monitor"],
  [/\b(infra|deploy|cloud|k8s|docker|ops)\b/, "cloud-cog"],
  [/\b(lib|sdk|package|crate|plugin)\b/, "package"],
  [/\b(test|tests|lab|research|experiment)\b/, "flask-conical"],
  [/\b(auth|security|secure|vault)\b/, "shield-check"],
  [/\b(music|audio|sound)\b/, "music"],
  [/\b(shop|store|commerce)\b/, "shopping-bag"],
];

const AUTO_ICON_COLORS = [
  "sky",
  "violet",
  "emerald",
  "amber",
  "rose",
  "cyan",
  "indigo",
  "teal",
] as const;

/** An icon and colour picked from the project's name and folder, or null when nothing fits. */
export function autoProjectIcon(
  name: string,
  folder: string,
): { readonly name: string; readonly color: (typeof AUTO_ICON_COLORS)[number] } | null {
  const words = `${name} ${folder.replaceAll("\\", "/").split("/").at(-1) ?? ""}`
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ");
  const icon = AUTO_ICON_RULES.find(([pattern]) => pattern.test(words))?.[1];
  if (icon === undefined) return null;
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return { name: icon, color: AUTO_ICON_COLORS[Math.abs(hash) % AUTO_ICON_COLORS.length]! };
}
