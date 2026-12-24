// T5 Code: Auto, a model of its own that picks the best of the chosen models for a task and moves
// on to another provider when a call fails. It is a provider instance whose API is T5's own relay.
import { customModelKey, upstreamCustomModelId } from "./customModelSlug.ts";
import type { TaskKind } from "./taskClassifier.ts";

export const AUTO_MODE_INSTANCE_ID = "t5_auto";
export const AUTO_MODE_MODEL_ID = "auto";
/** Never resolved: the Pi driver hands this address to the relay. */
export const AUTO_MODE_BASE_URL = "http://auto.t5code.invalid/v1";

export function isAutoModeBaseUrl(baseUrl: string | null | undefined): boolean {
  return baseUrl?.trim().replace(/\/+$/, "") === AUTO_MODE_BASE_URL;
}

export interface AutoMember {
  readonly instanceId: string;
  readonly model: string;
}

const memberKey = (member: AutoMember) =>
  `${member.instanceId}\u0000${customModelKey(member.model)}`;

export function sameAutoMember(a: AutoMember, b: AutoMember): boolean {
  return memberKey(a) === memberKey(b);
}

const SMALL =
  /(?:^|[-_/.:])(?:mini|nano|small|tiny|lite|flash|instant|haiku|fast|lightning|[1-9]b)(?=$|[-_/.:])/i;
const CODER = /cod(?:er|ex|e)|devstral|kimi|glm|qwen3|claude|gpt-5|deepseek-v|minimax|fable/i;
const REASONER =
  /(?:^|[-_/.:])(?:r1|o[134]|thinking|reason\w*)(?=$|[-_/.:])|gpt-(?:5|oss)|claude|deepseek|nemotron.*(?:ultra|super)|gemini.*pro|qwq|fable/i;
const WRITER = /claude|gpt|gemini|command|mistral|llama|fable/i;

/** Larger models score higher; `120b` and `550b-a55b` name their size. */
function sizeScore(id: string): number {
  const sizes = [...id.matchAll(/(?:^|[-_/.:])(\d+(?:\.\d+)?)([bt])(?=$|[-_/.:])/gi)].map(
    (match) => Number(match[1]) * (match[2]?.toLowerCase() === "t" ? 1000 : 1),
  );
  const size = Math.max(0, ...sizes);
  if (size === 0) return SMALL.test(id) ? -1 : 0;
  return size >= 100 ? 2 : size >= 30 ? 1 : size < 10 ? -2 : 0;
}

/** How well a model fits a task, judged by its name alone. */
export function autoModelFit(model: string, task: TaskKind): number {
  const id = upstreamCustomModelId(model);
  const small = SMALL.test(id);
  switch (task) {
    case "quick":
      return small ? 3 : -sizeScore(id);
    case "coding":
    case "debugging":
    case "review":
      return (CODER.test(id) ? 3 : 0) + sizeScore(id);
    case "reasoning":
    case "planning":
      return (REASONER.test(id) ? 3 : 0) + sizeScore(id);
    case "writing":
    case "research":
      return (WRITER.test(id) ? 2 : 0) + sizeScore(id);
    case "other":
      return sizeScore(id);
  }
}

/** The members to try, best fit first; equal fits keep the order the user gave them. */
export function rankAutoMembers<T extends AutoMember>(
  members: ReadonlyArray<T>,
  task: TaskKind,
): ReadonlyArray<T> {
  const ranked = members.map((member, index) => ({
    member,
    index,
    fit: autoModelFit(member.model, task),
  }));
  ranked.sort((a, b) => b.fit - a.fit || a.index - b.index);
  return ranked.map(({ member }) => member);
}

/**
 * The next member after a failure: another provider with another model first, then another
 * provider, then whatever is left. Members that failed lately wait until the others are tried.
 */
export function nextAutoMember<T extends AutoMember>(
  ranked: ReadonlyArray<T>,
  failed: ReadonlyArray<AutoMember>,
  coolingDown: (member: AutoMember) => boolean = () => false,
): T | undefined {
  const open = ranked.filter((member) => !failed.some((tried) => sameAutoMember(tried, member)));
  const rested = open.filter((member) => !coolingDown(member));
  const pool = rested.length > 0 ? rested : open;
  const otherProvider = pool.filter(
    (member) => !failed.some((tried) => tried.instanceId === member.instanceId),
  );
  const modelName = (member: AutoMember) =>
    upstreamCustomModelId(member.model)
      .split("/")
      .at(-1)!
      .toLowerCase()
      .replace(/:free$/, "");
  return (
    otherProvider.find(
      (member) => !failed.some((tried) => modelName(tried) === modelName(member)),
    ) ??
    otherProvider[0] ??
    pool[0]
  );
}

/** The text of the newest user message in an OpenAI-style request, without harness reminders. */
export function lastUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (const message of [...messages].reverse()) {
    if (message === null || typeof message !== "object") continue;
    const { role, content } = message as { role?: unknown; content?: unknown };
    if (role !== "user") continue;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((part: unknown) =>
                part !== null &&
                typeof part === "object" &&
                typeof (part as { text?: unknown }).text === "string"
                  ? (part as { text: string }).text
                  : "",
              )
              .join("\n")
          : "";
    const plain = text.replace(/<(system-reminder|context)[\s\S]*?<\/\1>/g, "").trim();
    if (plain) return plain;
  }
  return "";
}
