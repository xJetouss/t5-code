// T5 Code: which thinking levels a local model has, read from its own chat template, and how a
// request asks for one. Templates name their levels differently (or only know on and off), and some
// refuse a level they do not have, so the gateway translates every request.
import type { LocalThinking, LocalThinkingLevel } from "@t3tools/contracts/localModels";

const ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type NamedLevel = (typeof ORDER)[number];

export interface ModelThinking extends LocalThinking {
  /** The template's own word per level, for `reasoning_effort`. */
  readonly words: ReadonlyMap<LocalThinkingLevel, string>;
  /** The template also (or only) has the `enable_thinking` switch. */
  readonly toggle: boolean;
}

function levelOf(word: string): NamedLevel | null {
  const name = word.toLowerCase() === "none" ? "off" : word.toLowerCase();
  return ORDER.find((level) => level === name) ?? null;
}

/** The levels named in the longest list, tuple or map of level names, plus those compared with. */
function levelWords(template: string): ReadonlyMap<NamedLevel, string> {
  const read = (words: Iterable<RegExpMatchArray>) => {
    const found = new Map<NamedLevel, string>();
    for (const match of words) {
      const level = levelOf(match[1] ?? "");
      if (level && !found.has(level)) found.set(level, match[1]!);
    }
    return found;
  };
  let best = new Map<NamedLevel, string>();
  for (const group of template.matchAll(/[[({]([^[\](){}]*)[\])}]/g)) {
    const found = read((group[1] ?? "").matchAll(/['"](\w+)['"]/g));
    if (found.size > 1 && found.size > best.size) best = found;
  }
  const compared = read(template.matchAll(/\breasoning_effort\s*[!=]=\s*['"](\w+)['"]/g));
  return new Map([...compared, ...best]);
}

/** The level the template takes when a request names none: a word, or a number from its own map. */
function defaultWord(template: string): NamedLevel | null {
  const pattern =
    /\breasoning_effort\b[^%}]*?(?:\bdefault\(\s*|\belse\s+)(?:['"](\w+)['"]|(\d*\.?\d+))/g;
  for (const match of template.matchAll(pattern)) {
    if (match[1]) {
      const level = levelOf(match[1]);
      if (level) return level;
      continue;
    }
    for (const entry of template.matchAll(/['"](\w+)['"]\s*:\s*(\d*\.?\d+)/g)) {
      const level = levelOf(entry[1] ?? "");
      if (level && Number(entry[2]) === Number(match[2])) return level;
    }
  }
  return null;
}

/** Null when the model does not think, or always does without a way to choose. */
export function readThinking(template: string | null): ModelThinking | null {
  if (!template) return null;
  const toggle = /\benable_thinking\b/.test(template);
  if (!/\breasoning_effort\b/.test(template)) {
    if (!toggle) return null;
    // Qwen3.5's small models only think when told to; every other template thinks unless told not to.
    const offByDefault =
      /\benable_thinking is defined and enable_thinking(?: is true| == true)?\s*(?:-?%}|\))/i.test(
        template,
      );
    return {
      levels: ["off", "on"],
      default: offByDefault ? "off" : "on",
      words: new Map(),
      toggle,
    };
  }
  const named = levelWords(template);
  // A template that only prints the level (gpt-oss) takes the three every such model was trained on.
  const words = new Map<NamedLevel, string>(
    [...named.keys()].some((level) => level !== "off")
      ? named
      : [...named, ["low", "low"], ["medium", "medium"], ["high", "high"]],
  );
  const levels = ORDER.filter((level) => words.has(level) || (level === "off" && toggle));
  const own = defaultWord(template);
  return {
    levels,
    default:
      own && levels.includes(own) ? own : levels.includes("medium") ? "medium" : levels.at(-1)!,
    words,
    toggle,
  };
}

/** The model's level closest to the wanted one: the next higher, else the highest below it. */
export function nearestLevel(thinking: LocalThinking, wanted: unknown): LocalThinkingLevel {
  const has = (level: LocalThinkingLevel) => thinking.levels.includes(level);
  if (wanted === "on") return has("on") ? "on" : thinking.default;
  const level = typeof wanted === "string" ? levelOf(wanted) : null;
  if (level === null) return thinking.default;
  if (has(level)) return level;
  if (level !== "off" && has("on")) return "on";
  const at = ORDER.indexOf(level);
  return (
    ORDER.slice(at).find(has) ??
    ORDER.slice(1, at).toReversed().find(has) ??
    thinking.levels.at(-1) ??
    thinking.default
  );
}

/**
 * A chat request with its `reasoning_effort` in the template's own terms. Settings a client already
 * makes for the template itself win. The default is sent too: engines have defaults of their own.
 */
export function withThinking(
  request: Readonly<Record<string, unknown>>,
  thinking: ModelThinking | null,
): Record<string, unknown> {
  const { reasoning_effort: wanted, ...rest } = request;
  const own = (rest.chat_template_kwargs ?? {}) as Record<string, unknown>;
  if (!thinking || "enable_thinking" in own || "reasoning_effort" in own) return rest;
  const level = nearestLevel(thinking, wanted);
  const word = thinking.words.get(level);
  return {
    ...rest,
    chat_template_kwargs: {
      ...own,
      ...(word === undefined ? {} : { reasoning_effort: word }),
      ...(thinking.toggle ? { enable_thinking: level !== "off" } : {}),
    },
  };
}
