// T5 Code: Chats on mobile. Plain conversations with a model, without an agent: no tools, no
// files, no project. The same targets as the web Chats page: running local runtimes first, then
// every enabled OpenAI-compatible provider. Chats are kept on this device.
import {
  resolveProjectProviderInstanceEnabled,
  type EnvironmentId,
  type LocalModelsSnapshot,
  type PlainChatMessage,
  type PlainChatTarget,
  type ServerConfig,
} from "@t3tools/contracts";

export interface PlainChatEntry extends PlainChatMessage {
  /** The model that wrote this answer. */
  readonly modelLabel?: string;
  /** Decode speed of this answer, only for models on the host. */
  readonly tokensPerSecond?: number;
}

export interface PlainChat {
  readonly id: string;
  readonly title: string;
  readonly environmentId: EnvironmentId;
  readonly targetKey: string | null;
  readonly messages: ReadonlyArray<PlainChatEntry>;
  readonly updatedAt: number;
}

export interface PlainChatModelOption {
  /** Unique across environments. */
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** The runtime or provider the model belongs to. */
  readonly group: string;
  readonly local: boolean;
  readonly target: PlainChatTarget;
}

const CUSTOM_PREFIX = "t3custom/";
const LOOPBACK = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/;

/** Speed is only worth showing for models on the host; for an API it says little. */
export function isOnHost(baseUrl: string): boolean {
  return LOOPBACK.test(baseUrl);
}

type ChatProvider = Pick<
  ServerConfig["providers"][number],
  "instanceId" | "displayName" | "enabled" | "models"
>;

/** A provider the model picker offers: on for the machine, like the web picker. */
function isProviderOffered(
  settings: ServerConfig["settings"] | undefined,
  provider: ChatProvider,
): boolean {
  if (!provider.enabled) return false;
  return settings
    ? resolveProjectProviderInstanceEnabled(settings, null, provider.instanceId)
    : true;
}

function providerBaseUrl(settings: ServerConfig["settings"] | undefined, instanceId: string) {
  const instances = settings?.providerInstances;
  const instance =
    instances && Object.hasOwn(instances, instanceId)
      ? instances[instanceId as keyof typeof instances]
      : undefined;
  const config = instance?.config;
  const value =
    config !== null && typeof config === "object" && "customProviderBaseUrl" in config
      ? config.customProviderBaseUrl
      : undefined;
  return typeof value === "string"
    ? value.trim().replace("localhost", "127.0.0.1").replace(/\/+$/, "")
    : "";
}

/** Every model a chat on this environment can talk to. */
export function buildPlainChatModelOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly local: LocalModelsSnapshot | null;
  readonly providers: ReadonlyArray<ChatProvider>;
  readonly settings: ServerConfig["settings"] | undefined;
}): ReadonlyArray<PlainChatModelOption> {
  const { environmentId } = input;
  const options: PlainChatModelOption[] = [];
  const seenBases = new Set<string>();
  for (const runtime of input.local?.runtimes ?? []) {
    if (!runtime.running) continue;
    seenBases.add(runtime.baseUrl);
    for (const model of input.local?.models ?? []) {
      if (model.runtime !== runtime.id) continue;
      options.push({
        key: `${environmentId}|local:${runtime.id}:${model.id}`,
        environmentId,
        label: model.name || model.id,
        group: runtime.name,
        local: true,
        target: { baseUrl: runtime.baseUrl, model: model.id },
      });
    }
  }
  for (const provider of input.providers) {
    if (!isProviderOffered(input.settings, provider)) continue;
    const baseUrl = providerBaseUrl(input.settings, provider.instanceId);
    if (!baseUrl || seenBases.has(baseUrl)) continue;
    for (const model of provider.models) {
      const id = model.slug.startsWith(CUSTOM_PREFIX)
        ? model.slug.slice(CUSTOM_PREFIX.length)
        : model.slug;
      options.push({
        key: `${environmentId}|provider:${provider.instanceId}:${id}`,
        environmentId,
        label: model.name || id,
        group: provider.displayName ?? String(provider.instanceId),
        local: isOnHost(baseUrl),
        target: { baseUrl, model: id, providerInstanceId: String(provider.instanceId) },
      });
    }
  }
  return options;
}

/** The chat's own model, or the first one its environment offers. */
export function resolvePlainChatModel(
  options: ReadonlyArray<PlainChatModelOption>,
  preferredKey: string | null,
  environmentId: EnvironmentId | null,
): PlainChatModelOption | null {
  return (
    options.find((option) => option.key === preferredKey) ??
    options.find((option) => environmentId === null || option.environmentId === environmentId) ??
    null
  );
}

/** Newest first; at most 200 chats are kept. */
export function upsertPlainChat(
  chats: ReadonlyArray<PlainChat>,
  chat: PlainChat,
): ReadonlyArray<PlainChat> {
  return [chat, ...chats.filter((entry) => entry.id !== chat.id)].slice(0, 200);
}

/** Adds a finished answer without moving the chat. */
export function appendPlainChatMessage(
  chats: ReadonlyArray<PlainChat>,
  chatId: string,
  message: PlainChatEntry,
  now: number,
): ReadonlyArray<PlainChat> {
  return chats.map((chat) =>
    chat.id === chatId ? { ...chat, messages: [...chat.messages, message], updatedAt: now } : chat,
  );
}

/** A chat's title: the start of its first message, on one line. */
export function plainChatTitle(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

/** Restores saved chats, dropping anything that is not one. */
export function decodePlainChats(value: unknown): ReadonlyArray<PlainChat> {
  if (value === null || typeof value !== "object" || !("chats" in value)) return [];
  const chats = (value as { readonly chats: unknown }).chats;
  if (!Array.isArray(chats)) return [];
  return chats.filter(
    (chat): chat is PlainChat =>
      chat !== null &&
      typeof chat === "object" &&
      typeof chat.id === "string" &&
      typeof chat.title === "string" &&
      typeof chat.environmentId === "string" &&
      typeof chat.updatedAt === "number" &&
      Array.isArray(chat.messages) &&
      chat.messages.every(
        (message: unknown) =>
          message !== null &&
          typeof message === "object" &&
          "role" in message &&
          (message.role === "user" || message.role === "assistant" || message.role === "system") &&
          "content" in message &&
          typeof message.content === "string",
      ),
  );
}
