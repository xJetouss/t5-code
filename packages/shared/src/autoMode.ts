// T5 Code: routing models. Each is a model of its own ("Auto" is the first) that picks the best of
// its chosen models for a task and moves on to another provider when a call fails. It is a provider
// instance whose API is T5's own relay.
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { customModelKey, upstreamCustomModelId } from "./customModelSlug.ts";
import type { TaskKind } from "./taskClassifier.ts";

export const AUTO_MODE_INSTANCE_ID = "t5_auto";
/** Further routing models: `t5_auto_<name>`. */
const ROUTING_MODEL_PREFIX = `${AUTO_MODE_INSTANCE_ID}_`;
export const AUTO_MODE_MODEL_ID = "auto";
/** Never resolved: the Pi driver hands this address to the relay. */
export const AUTO_MODE_BASE_URL = "http://auto.t5code.invalid/v1";

export function isAutoModeBaseUrl(baseUrl: string | null | undefined): boolean {
  return baseUrl?.trim().replace(/\/+$/, "") === AUTO_MODE_BASE_URL;
}

export function isRoutingModelInstanceId(instanceId: string | null | undefined): boolean {
  return (
    instanceId === AUTO_MODE_INSTANCE_ID || instanceId?.startsWith(ROUTING_MODEL_PREFIX) === true
  );
}

/** The routing model a selection belongs to: itself, or the one that chose it. */
export function routingModelOf(selection: ModelSelection): ProviderInstanceId | undefined {
  return isRoutingModelInstanceId(selection.instanceId) ? selection.instanceId : selection.routedBy;
}

/** What a model picker shows for a selection: the routing model the user chose, not its pick. */
export function shownModelSelection(selection: ModelSelection): ModelSelection {
  return selection.routedBy === undefined
    ? selection
    : { instanceId: selection.routedBy, model: AUTO_MODE_MODEL_ID };
}

/** A free instance id for a new routing model; the first one is Auto's own. */
export function newRoutingModelInstanceId(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(AUTO_MODE_INSTANCE_ID)) return AUTO_MODE_INSTANCE_ID;
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 32) || "model";
  for (let count = 1; ; count += 1) {
    const id = `${ROUTING_MODEL_PREFIX}${slug}${count === 1 ? "" : `_${count}`}`;
    if (!taken.has(id)) return id;
  }
}

export interface AutoMember {
  readonly instanceId: string;
  readonly model: string;
}

/** Auto's members stay in the field older builds read; the others are listed by instance. */
export interface RoutingModelMembers {
  readonly members: ReadonlyArray<AutoMember>;
  readonly models: ReadonlyArray<{
    readonly instanceId: string;
    readonly members: ReadonlyArray<AutoMember>;
  }>;
}

export function routingModelMembers(
  settings: RoutingModelMembers,
  instanceId: string,
): ReadonlyArray<AutoMember> {
  if (instanceId === AUTO_MODE_INSTANCE_ID) return settings.members;
  return settings.models.find((model) => model.instanceId === instanceId)?.members ?? [];
}

/** The settings with one routing model's members replaced, or dropped when `members` is null. */
export function withRoutingModelMembers(
  settings: RoutingModelMembers,
  instanceId: string,
  members: ReadonlyArray<AutoMember> | null,
): RoutingModelMembers {
  if (instanceId === AUTO_MODE_INSTANCE_ID) return { ...settings, members: members ?? [] };
  const others = settings.models.filter((model) => model.instanceId !== instanceId);
  return { ...settings, models: members ? [...others, { instanceId, members }] : others };
}

/** A provider with its own API address is called by the relay; any other is a coding agent. */
export function isApiProvider(
  instances: Readonly<Record<string, { readonly config?: unknown }>>,
  instanceId: string,
): boolean {
  const config = instances[instanceId]?.config;
  const baseUrl =
    config !== null && typeof config === "object"
      ? (config as { readonly customProviderBaseUrl?: unknown }).customProviderBaseUrl
      : undefined;
  return typeof baseUrl === "string" && baseUrl.trim() !== "";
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

export interface RoutingTurn {
  readonly routingId: ProviderInstanceId;
  /** The usable members, in the user's order. */
  readonly members: ReadonlyArray<AutoMember>;
  /** A coding agent runs the turn itself; an API is reached through the routing model's relay. */
  readonly isAgent: (member: AutoMember) => boolean;
  readonly task: TaskKind;
  /** What the thread runs on now, when this routing model chose it. */
  readonly current?: ModelSelection | undefined;
  /** What already failed at this task. */
  readonly tried?: ReadonlyArray<ModelSelection> | undefined;
  readonly coolingDown?: ((selection: ModelSelection) => boolean) | undefined;
}

/**
 * The model a routing model runs a turn on, or null when every member was tried. All APIs count as
 * one choice, the relay, which picks among them per request. A thread stays where it is unless
 * another member fits the task better, as a change of agent hands the conversation over.
 */
export function routeTurn(turn: RoutingTurn): ModelSelection | null {
  const relay: ModelSelection = { instanceId: turn.routingId, model: AUTO_MODE_MODEL_ID };
  const selectionOf = (member: AutoMember): ModelSelection =>
    turn.isAgent(member)
      ? {
          instanceId: member.instanceId as ProviderInstanceId,
          model: member.model,
          routedBy: turn.routingId,
        }
      : relay;
  const ranked = rankAutoMembers(turn.members, turn.task);
  const behind = (selection: ModelSelection) =>
    ranked.filter((member) => sameAutoMember(selectionOf(member), selection));
  const coolingDown = (member: AutoMember) => turn.coolingDown?.(selectionOf(member)) === true;
  const tried = (turn.tried ?? []).flatMap(behind);
  const best = nextAutoMember(ranked, tried, coolingDown);
  if (!best) return null;
  const current = turn.current && behind(turn.current)[0];
  const staysOn =
    current !== undefined &&
    !coolingDown(current) &&
    !tried.some((member) => sameAutoMember(member, current)) &&
    // A follow-up such as "yes, do it" says nothing about the task.
    (turn.task === "quick" ||
      turn.task === "other" ||
      autoModelFit(current.model, turn.task) >= autoModelFit(best.model, turn.task));
  return selectionOf(staysOn ? current : best);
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
