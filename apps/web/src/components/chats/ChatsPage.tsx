// T5 Code: Chats. Plain conversations with any model, without an agent: no tools, no files, no
// project. Models come from the local runtimes (T5 Engine, Ollama, LM Studio, Strata…) and from
// every OpenAI-compatible provider set up under Providers. Chats are kept in this browser profile;
// a temporary chat is never saved and is deleted as soon as you leave it.
import {
  LocalModelStatus,
  LocalRuntimeSwitch,
  TokenSpeed,
} from "../localModels/LocalRuntimeSwitch";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type {
  LocalThinking,
  LocalThinkingLevel,
  PlainChatOptions,
  PlainChatTarget,
} from "@t3tools/contracts/localModels";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react";
import {
  isApiProvider,
  isRoutingModelInstanceId,
  routingModelMembers,
} from "@t3tools/shared/autoMode";
import { sameModelSlug, upstreamCustomModelId } from "@t3tools/shared/customModelSlug";
import {
  ArrowUpIcon,
  CpuIcon,
  EyeIcon,
  EyeOffIcon,
  FileTextIcon,
  GaugeIcon,
  MessageCircleIcon,
  ChevronDownIcon,
  PlusIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { lazy, Suspense, useRef, useState } from "react";

import { useEnvironmentModelPreferences, useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { modelFamilyLogo } from "../../modelFamilyLogos";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../../providerInstances";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { useManagedPolicy } from "../../state/managedPolicy";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { WorkspaceFullPage } from "../WorkspaceFullPage";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ComposerAttachButton } from "../chat/ComposerAttachmentStrip";
import { ComposerControl } from "../chat/ComposerControl";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { ComposerSurface } from "../chat/ComposerSurface";
import { ComposerProviderLimit } from "../chat/ComposerProviderLimit";
import { ReasoningSlider } from "../chat/TraitsPicker";
import { MessageCopyButton } from "../chat/MessageCopyButton";
import { ThinkingMarkIcon, useThinkingMark, useThinkingWord } from "../chat/ThinkingIndicator";
import {
  ActivityShimmerOverlay,
  MESSAGE_HEADING_LEVEL,
  MessageAuthorHeading,
} from "../chat/TimelineRowParts";
import ChatMarkdown from "../ChatMarkdown";
import type { MarkdownExtensions } from "../../markdown/wordsHast";
import {
  type ChatFile,
  chatFileOf,
  MAX_CHAT_FILE_CHARACTERS,
  MAX_CHAT_FILES,
  splitChatFiles,
  withChatFiles,
} from "./chatFiles";
import { chatImageOf, MAX_CHAT_IMAGES } from "./chatImages";
import { type ChatMessage, type PlainChat, usePlainChats } from "./plainChatsStore";
import { isLocalModelsProvider, LOCAL_MODELS_PROVIDER_NAME } from "../../localRuntimeLogos";

const LazyAddProviderDialog = lazy(() =>
  import("../chat/ComposerAddProviderDialog").then((module) => ({
    default: module.ComposerAddProviderDialog,
  })),
);

interface ModelOption {
  readonly key: string;
  readonly label: string;
  readonly group: string;
  readonly local: boolean;
  readonly logo: string | null;
  readonly instanceId: ProviderInstanceId;
  readonly slug: string;
  readonly target: PlainChatTarget;
  /** Whether it understands images; undefined when nobody says. */
  readonly vision: boolean | undefined;
  /** A local model's own thinking levels; null when it has none to choose. */
  readonly thinking: LocalThinking | null;
}

/** An API does not say which levels its models have; these three are the common ground. */
const API_THINKING: LocalThinking = { levels: ["low", "medium", "high"], default: "medium" };

/** The chat settings as this model understands them: a level it does not have is left out. */
function settingsFor(settings: PlainChatOptions, thinking: LocalThinking | null): PlainChatOptions {
  const { reasoningEffort, ...rest } = settings;
  return reasoningEffort && thinking?.levels.includes(reasoningEffort) ? settings : rest;
}

const OPENAI_COMPATIBLE_DRIVER = ProviderDriverKind.make("openaiCompatible");

/** A running local runtime, shaped like a provider so the shared picker can list it. */
function localRuntimeSnapshot(
  instanceId: ProviderInstanceId,
  name: string,
  models: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): ServerProvider {
  return {
    instanceId,
    driver: OPENAI_COMPATIBLE_DRIVER,
    displayName: name,
    supportsTextGeneration: true,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "unknown" },
    checkedAt: new Date(0).toISOString(),
    models: models.map((model): ServerProviderModel => ({
      slug: model.id,
      name: model.name || model.id,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  };
}

/**
 * Every model a chat can use, plus the same provider entries the thread composer's picker shows:
 * running local runtimes first, then each OpenAI-compatible provider under Providers.
 */
function useModelOptions(): {
  readonly options: ReadonlyArray<ModelOption>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ServerProviderModel>>;
} {
  const resolve = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const local = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.localModelsSnapshot({ environmentId, input: {} }),
    resolve,
  );
  const providersByEnvironment = useEnvironmentProviders();
  const instances = useEnvironmentSettings(
    environmentId ?? ("" as never),
    (settings) => settings.providerInstances ?? {},
  );
  const autoMode = useEnvironmentSettings(
    environmentId ?? ("" as never),
    (settings) => settings.autoMode,
  );
  const { providerModelPreferences } = useEnvironmentModelPreferences(environmentId);
  const options: ModelOption[] = [];
  const snapshots: ServerProvider[] = [];
  const seenBases = new Set<string>();
  const normalizeBase = (url: string) => url.replace("localhost", "127.0.0.1").replace(/\/+$/, "");
  // Every installed model of the engine behind "Local models", through its gateway, which
  // starts the engine on demand: no need for it to be running already.
  const backendId = local.data?.engine.backend ?? "t5engine";
  const gatewayUrl = local.data?.engine.baseUrl ? normalizeBase(local.data.engine.baseUrl) : "";
  const localInstanceId = ProviderInstanceId.make("local-models");
  // Every model on this computer sits under the one "Local models" entry: the chosen engine's
  // through the gateway (which starts it on demand), then those of other runtimes already running.
  const localModels: Array<{ readonly id: string; readonly name: string }> = [];
  const addLocal = (
    model: {
      readonly id: string;
      readonly name: string;
      readonly vision?: boolean | undefined;
      readonly thinking?: LocalThinking | undefined;
    },
    slug: string,
    baseUrl: string,
  ) => {
    localModels.push({ id: slug, name: model.name });
    options.push({
      key: `local:${slug}`,
      label: model.name,
      group: LOCAL_MODELS_PROVIDER_NAME,
      local: true,
      logo: modelFamilyLogo(model.id, model.name),
      instanceId: localInstanceId,
      slug,
      target: { baseUrl, model: model.id },
      vision: model.vision,
      thinking: model.thinking ?? null,
    });
  };
  if (gatewayUrl) {
    seenBases.add(gatewayUrl);
    const backendRuntime = local.data?.runtimes.find((runtime) => runtime.id === backendId);
    if (backendRuntime) seenBases.add(normalizeBase(backendRuntime.baseUrl));
    // The gateway also runs every GGUF file on llama.cpp while another engine is chosen.
    const ownToo = local.data?.engine.installed === true;
    for (const model of (local.data?.models ?? []).filter(
      (entry) =>
        (entry.runtime === backendId || (ownToo && entry.runtime === "t5engine")) &&
        entry.draftOnly !== true,
    )) {
      addLocal(model, model.id, gatewayUrl);
    }
  }
  for (const runtime of local.data?.runtimes ?? []) {
    if (!runtime.running || seenBases.has(normalizeBase(runtime.baseUrl))) continue;
    seenBases.add(normalizeBase(runtime.baseUrl));
    for (const model of (local.data?.models ?? []).filter(
      (entry) => entry.runtime === runtime.id && entry.draftOnly !== true,
    )) {
      addLocal(model, `${runtime.id}/${model.id}`, runtime.baseUrl);
    }
  }
  // Shown even without a model, so its engine can be picked (and started) from Chats.
  if (local.data) {
    snapshots.push(localRuntimeSnapshot(localInstanceId, LOCAL_MODELS_PROVIDER_NAME, localModels));
  }
  const providers = environmentId ? (providersByEnvironment.get(environmentId) ?? []) : [];
  for (const provider of providers) {
    const config = instances[provider.instanceId]?.config as Record<string, unknown> | undefined;
    const baseUrl = normalizeBase(String(config?.customProviderBaseUrl ?? ""));
    // Providers on this computer are local runtimes: they already sit under "Local models".
    // A local API that is no model runtime (FreeLLMAPI) stays its own entry.
    const isLocal =
      /^https?:\/\/(127\.0\.0\.1|\[::1\])/.test(baseUrl) &&
      (local.data?.runtimes ?? []).some((runtime) =>
        baseUrl.startsWith(normalizeBase(runtime.baseUrl).replace(/\/v1$/, "")),
      );
    if (!baseUrl || seenBases.has(baseUrl) || isLocal || provider.models.length === 0) continue;
    // A chat has no harness, so a routing model of coding agents alone cannot answer in it.
    if (
      isRoutingModelInstanceId(provider.instanceId) &&
      !routingModelMembers(autoMode, provider.instanceId).some((member) =>
        isApiProvider(instances, member.instanceId),
      )
    ) {
      continue;
    }
    // Models switched off in Settings stay out of chats, as they do in threads.
    const hidden = providerModelPreferences[provider.instanceId]?.hiddenModels ?? [];
    const models = provider.models.filter(
      (model) => model.isCustom || !hidden.some((slug) => sameModelSlug(slug, model.slug)),
    );
    if (!provider.enabled || models.length === 0) continue;
    snapshots.push({ ...provider, models });
    for (const model of models) {
      const id = upstreamCustomModelId(model.slug);
      options.push({
        key: `provider:${provider.instanceId}:${id}`,
        label: model.name || id,
        group: provider.displayName ?? String(provider.instanceId),
        local: false,
        logo: modelFamilyLogo(id, model.name),
        instanceId: provider.instanceId,
        slug: model.slug,
        target: { baseUrl, model: id, providerInstanceId: String(provider.instanceId) },
        vision: undefined,
        thinking: API_THINKING,
      });
    }
  }
  // Chats reach each API directly, with no harness: every entry shows the API's own logo.
  const entries = deriveProviderInstanceEntries(snapshots).map(
    ({ accentColor: _accent, ...entry }): ProviderInstanceEntry => ({
      ...entry,
      driverKind: OPENAI_COMPATIBLE_DRIVER,
    }),
  );
  const modelsByInstance = new Map(
    snapshots.map((snapshot) => [snapshot.instanceId, snapshot.models] as const),
  );
  return { options, entries, modelsByInstance };
}

function ModelLogo({
  src,
  className,
}: {
  readonly src: string | null;
  readonly className?: string;
}) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) {
    return <CpuIcon className={cn("size-4 text-muted-foreground", className)} aria-hidden />;
  }
  return (
    <img
      src={src}
      alt=""
      className={cn("size-4 shrink-0 object-contain", className)}
      onError={() => setFailed(true)}
    />
  );
}

const USER_MESSAGE_MARKDOWN: MarkdownExtensions = { userMessage: true, leadingWhitespace: true };

/** Under an answer: the model that wrote it, its speed, and a copy button on hover. */
function AnswerMeta(props: {
  readonly label: string | null;
  readonly logo: string | null;
  readonly speed: number | undefined;
  readonly copyText: string | null;
}) {
  if (!props.label && !props.speed && props.copyText === null) return null;
  return (
    <div className="mt-1.5 flex min-h-6 items-center gap-2 text-2xs text-muted-foreground">
      {props.label ? (
        <span className="flex items-center gap-1">
          <ModelLogo src={props.logo} className="size-3" />
          {props.label}
        </span>
      ) : null}
      <TokenSpeed speed={props.speed} />
      {props.copyText !== null ? (
        <span className="opacity-0 transition-opacity duration-150 group-hover/chat-answer:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
          <MessageCopyButton text={props.copyText} size="icon-xs" variant="ghost" />
        </span>
      ) : null}
    </div>
  );
}

function MessageImages({ images }: { readonly images: ReadonlyArray<string> }) {
  const gt = useGT();
  // Only the newest images are kept, see `withinImageBudget`.
  if (images.length === 0)
    return <p className="text-xs italic opacity-70">{gt`Image no longer saved`}</p>;
  return (
    <div className="mb-2 flex flex-wrap gap-2">
      {images.map((image, index) => (
        <img
          // oxlint-disable-next-line react/no-array-index-key -- the images of a sent message never change.
          key={index}
          src={image}
          alt={gt`Attached image`}
          className="max-h-60 max-w-full rounded-lg"
        />
      ))}
    </div>
  );
}

function FileChip({ name, onRemove }: { readonly name: string; readonly onRemove?: () => void }) {
  const gt = useGT();
  return (
    <span className="flex h-7 max-w-56 min-w-0 items-center gap-1.5 rounded-lg border bg-background/60 px-2 text-xs text-foreground">
      <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="truncate">{name}</span>
      {onRemove ? (
        <button
          type="button"
          aria-label={gt`Remove ${{ name }}`}
          className="-me-1 grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:text-foreground"
          onClick={onRemove}
        >
          <XIcon className="size-3" aria-hidden />
        </button>
      ) : null}
    </span>
  );
}

function UserMessage({ message }: { readonly message: ChatMessage }) {
  const gt = useGT();
  const { files, text } = splitChatFiles(message.content);
  return (
    <div className="flex flex-col items-end">
      <div
        data-user-message-bubble=""
        className="max-w-[80%] min-w-0 rounded-2xl bg-message p-3 text-message-foreground"
      >
        <MessageAuthorHeading>
          {gt({ context: "author of the user's own message" })`You`}
        </MessageAuthorHeading>
        {message.images ? <MessageImages images={message.images} /> : null}
        {files.length > 0 ? (
          <div className={cn("flex flex-wrap gap-1.5", text && "mb-2")}>
            {files.map((file, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- the files of a sent message never change.
              <FileChip key={index} name={file.name} />
            ))}
          </div>
        ) : null}
        <ChatMarkdown
          text={text}
          cwd={undefined}
          className="text-message-foreground user-message-markdown"
          lineBreaks
          parseRawHtml={false}
          extensions={USER_MESSAGE_MARKDOWN}
          headingLevelOffset={MESSAGE_HEADING_LEVEL}
        />
      </div>
    </div>
  );
}

/** Saved keys from before every local model sat under "Local models". */
function migrateTargetKey(key: string | null | undefined): string | null {
  if (!key) return null;
  if (key.startsWith("local:gateway:")) return `local:${key.slice("local:gateway:".length)}`;
  const runtime = /^local:([^:/]+):(.+)$/.exec(key);
  return runtime ? `local:${runtime[1]}/${runtime[2]}` : key;
}

/** Outside render: when a chat or message is made. */
function timestamp(): number {
  return Date.now();
}

export function ChatsPage() {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const { options, entries, modelsByInstance } = useModelOptions();
  const { chats, activeId, temporaryByDefault, upsert, setTemporaryByDefault, pending, errors } =
    usePlainChats();
  const active = chats.find((chat) => chat.id === activeId) ?? null;
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const managedPolicy = useManagedPolicy(environmentId);
  const canAddProvider =
    canManageProviders && managedPolicy?.limits?.providers?.allowedDrivers?.length !== 0;
  const [addingProvider, setAddingProvider] = useState(false);
  const [targetKey, setTargetKey] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [images, setImages] = useState<ReadonlyArray<string>>([]);
  const [files, setFiles] = useState<ReadonlyArray<ChatFile>>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // The answer being written lives in the store, so it goes on while this page is closed.
  const streaming = active ? (pending[active.id] ?? null) : null;
  const error = active ? (errors[active.id] ?? null) : null;
  const start = useAtomCommand(serverEnvironment.plainChatStart, { reportFailure: false });
  const poll = useAtomCommand(serverEnvironment.plainChatPoll, { reportFailure: false });
  const stop = useAtomCommand(serverEnvironment.plainChatStop, { reportFailure: false });

  const selectedKey = migrateTargetKey(active?.targetKey ?? targetKey) ?? options[0]?.key ?? null;
  const selected = options.find((option) => option.key === selectedKey) ?? null;
  const temporary = active ? active.temporary === true : temporaryByDefault;
  const selectedEntry = selected
    ? (entries.find((entry) => entry.instanceId === selected.instanceId) ?? null)
    : null;
  const usesLocalModels = selected === null || isLocalModelsProvider(selected.group);
  const lastSpeed = active?.messages.findLast(
    (message) => message.modelLabel === selected?.label && message.tokensPerSecond,
  )?.tokensPerSecond;

  const blind = selected?.vision === false;
  const canSend =
    (draft.trim() !== "" || images.length > 0 || files.length > 0) && !(blind && images.length > 0);

  const attach = async (picked: ReadonlyArray<File>) => {
    if (picked.length === 0) return;
    setAttachError(null);
    const isImage = (file: File) => file.type.startsWith("image/") && file.type !== "image/svg+xml";
    const pictures = picked.filter(isImage);
    const others = picked.filter((file) => !isImage(file));
    const [newImages, newFiles] = await Promise.all([
      Promise.all(pictures.slice(0, MAX_CHAT_IMAGES).map(chatImageOf)),
      Promise.all(others.slice(0, MAX_CHAT_FILES).map(chatFileOf)),
    ]);
    const readableImages = newImages.filter((image) => image !== null);
    const readableFiles = newFiles.filter((file) => typeof file !== "string");
    setImages((current) => [...current, ...readableImages].slice(0, MAX_CHAT_IMAGES));
    const characters = [...files, ...readableFiles].reduce(
      (sum, file) => sum + file.text.length,
      0,
    );
    const fits = characters <= MAX_CHAT_FILE_CHARACTERS;
    if (fits) setFiles((current) => [...current, ...readableFiles].slice(0, MAX_CHAT_FILES));
    if (readableImages.length < newImages.length) {
      setAttachError(gt`That image could not be read.`);
    } else if (newFiles.includes("too-large") || !fits) {
      setAttachError(gt`That file is too large for a chat.`);
    } else if (newFiles.includes("unreadable")) {
      setAttachError(gt`That file holds no text the model could read.`);
    } else if (
      images.length + readableImages.length > MAX_CHAT_IMAGES ||
      files.length + readableFiles.length > MAX_CHAT_FILES ||
      pictures.length > MAX_CHAT_IMAGES ||
      others.length > MAX_CHAT_FILES
    ) {
      setAttachError(
        gt`A message holds up to ${{ images: MAX_CHAT_IMAGES }} images and ${{ files: MAX_CHAT_FILES }} files.`,
      );
    }
  };

  const toggleTemporary = () => {
    if (!active) return setTemporaryByDefault(!temporary);
    const { temporary: _was, ...rest } = active;
    upsert(temporary ? rest : { ...rest, temporary: true });
  };

  const send = async () => {
    const text = draft.trim();
    if (!canSend || !selected || environmentId === null || streaming) return;
    const base: PlainChat = active ?? {
      id: `chat-${timestamp()}`,
      title: text.slice(0, 60) || files[0]?.name || gt`Image`,
      targetKey: selected.key,
      messages: [],
      updatedAt: timestamp(),
      ...(temporaryByDefault ? { temporary: true } : {}),
    };
    const messages: ReadonlyArray<ChatMessage> = [
      ...base.messages,
      {
        role: "user" as const,
        content: withChatFiles(text, files),
        ...(images.length > 0 ? { images } : {}),
      },
    ];
    const chat: PlainChat = { ...base, targetKey: selected.key, messages, updatedAt: timestamp() };
    upsert(chat);
    setDraft("");
    setImages([]);
    setFiles([]);
    setAttachError(null);
    // Everything below writes to the store only: it keeps running when the page unmounts.
    const store = usePlainChats.getState();
    store.setError(chat.id, null);
    store.setPending(chat.id, { jobId: "", text: "" });
    const label = selected.label;
    const started = await start({
      environmentId,
      input: {
        target: selected.target,
        // A model that sees nothing would refuse the whole chat because of an earlier image.
        messages: messages.map(({ role, content, images: attached }) => ({
          role,
          content,
          ...(attached?.length && !blind ? { images: attached } : {}),
        })),
        options: settingsFor(usePlainChats.getState().settings, selected.thinking),
      },
    });
    if (started._tag !== "Success") {
      store.setPending(chat.id, null);
      store.setError(chat.id, gt`The chat could not start.`);
      return;
    }
    const { jobId } = started.value;
    store.setPending(chat.id, { jobId, text: "" });
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const result = await poll({ environmentId, input: { jobId } });
      if (result._tag !== "Success") {
        store.setError(chat.id, gt`The answer stopped.`);
        break;
      }
      const { text: answer, done, error: failure } = result.value;
      const { tokensPerSecond } = result.value;
      const totalTokens =
        (result.value.promptTokens ?? 0) + (result.value.completionTokens ?? 0) || undefined;
      if (!done) {
        store.setPending(chat.id, {
          jobId,
          text: answer,
          ...(tokensPerSecond ? { speed: tokensPerSecond } : {}),
          ...(totalTokens ? { totalTokens } : {}),
        });
        continue;
      }
      if (failure) store.setError(chat.id, failure);
      if (answer) {
        store.appendMessage(chat.id, {
          role: "assistant",
          content: answer,
          modelLabel: label,
          ...(tokensPerSecond ? { tokensPerSecond } : {}),
          ...(totalTokens ? { totalTokens } : {}),
        });
      }
      break;
    }
    store.setPending(chat.id, null);
  };

  return (
    <WorkspaceFullPage
      icon={<MessageCircleIcon className="size-4" aria-hidden />}
      title={active?.title ?? gt`New chat`}
      actions={
        <Button
          size="icon-sm"
          variant={temporary ? "secondary" : "ghost-muted"}
          aria-pressed={temporary}
          aria-label={gt`Temporary chat`}
          title={gt`Temporary chat: it is not saved and is deleted when you open another chat.`}
          onClick={toggleTemporary}
        >
          {temporary ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
        </Button>
      }
    >
      <div className="flex items-start gap-6">
        <div className="mx-auto flex min-h-[calc(100dvh-9rem)] w-full min-w-0 max-w-(--chat-content-max-width) flex-col gap-3">
          {options.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {gt`No chat model yet. Start a local model (Settings, Local models) or add an API provider.`}
            </p>
          ) : null}
          <div className="flex min-h-0 flex-1 flex-col gap-5">
            {(active?.messages ?? []).length === 0 && !streaming ? (
              <div className="grid flex-1 place-items-center text-center">
                <div className="grid justify-items-center gap-2">
                  <p className="text-xl font-medium">{gt`What do you want to talk about?`}</p>
                  {temporary ? (
                    <p className="text-sm text-muted-foreground">
                      {gt`Temporary chat: it is not saved and is deleted when you open another chat.`}
                    </p>
                  ) : null}
                </div>
              </div>
            ) : null}
            {(active?.messages ?? []).map((message, index) =>
              message.role === "user" ? (
                // oxlint-disable-next-line react/no-array-index-key -- messages are only appended, never reordered.
                <UserMessage key={index} message={message} />
              ) : (
                <div
                  // oxlint-disable-next-line react/no-array-index-key -- messages are only appended, never reordered.
                  key={index}
                  className="group/chat-answer min-w-0 px-1"
                >
                  <MessageAuthorHeading>{message.modelLabel ?? gt`Assistant`}</MessageAuthorHeading>
                  <ChatMarkdown
                    text={message.content}
                    cwd={undefined}
                    headingLevelOffset={MESSAGE_HEADING_LEVEL}
                  />
                  <AnswerMeta
                    label={message.modelLabel ?? null}
                    logo={message.modelLabel ? modelFamilyLogo(message.modelLabel) : null}
                    speed={message.tokensPerSecond}
                    copyText={message.content}
                  />
                </div>
              ),
            )}
            {streaming ? (
              <div className="min-w-0 px-1">
                {streaming.text ? (
                  <ChatMarkdown
                    text={streaming.text}
                    cwd={undefined}
                    isStreaming
                    streamingId={active?.id}
                    headingLevelOffset={MESSAGE_HEADING_LEVEL}
                  />
                ) : (
                  // Codex-style: the label shimmers only while waiting, then the element is gone.
                  <div role="status" className="text-sm text-muted-foreground">
                    <ChatThinking chatId={active?.id ?? ""} />
                  </div>
                )}
                <AnswerMeta
                  label={selected?.label ?? null}
                  logo={selected?.logo ?? null}
                  // It counts beside the send button until the answer is done.
                  speed={undefined}
                  copyText={null}
                />
              </div>
            ) : null}
            {error ? (
              <p className="rounded-xl border border-destructive/25 bg-destructive/8 px-3 py-2 text-sm text-destructive">
                {error}
              </p>
            ) : null}
            {/* Remounts as the chat grows, which keeps the newest text in view. */}
            <div
              key={`${active?.messages.length ?? 0}:${streaming?.text.length ?? 0}`}
              ref={(node) => node?.scrollIntoView({ block: "end" })}
            />
          </div>
          {/* The composer: the same card as a thread's, with the chat's own controls below. */}
          <ComposerSurface.Shell className="sticky bottom-3">
            <ComposerSurface.Host>
              <div
                className="relative z-10"
                onDragOver={(event) => {
                  if (event.dataTransfer.types.includes("Files")) event.preventDefault();
                }}
                onDrop={(event) => {
                  const dropped = [...event.dataTransfer.files];
                  if (dropped.length === 0) return;
                  event.preventDefault();
                  void attach(dropped);
                }}
              >
                {images.length > 0 || files.length > 0 ? (
                  <div className="flex flex-wrap items-end gap-2 px-4 pt-3.5">
                    {images.map((image, index) => (
                      // oxlint-disable-next-line react/no-array-index-key -- the same image may be attached twice.
                      <div key={index} className="relative">
                        <img
                          src={image}
                          alt={gt`Attached image`}
                          className="size-16 rounded-lg border object-cover"
                        />
                        <button
                          type="button"
                          aria-label={gt`Remove image`}
                          className="absolute -end-1.5 -top-1.5 grid size-5 place-items-center rounded-full border bg-background text-muted-foreground hover:text-foreground"
                          onClick={() =>
                            setImages((current) => current.filter((_, other) => other !== index))
                          }
                        >
                          <XIcon className="size-3" aria-hidden />
                        </button>
                      </div>
                    ))}
                    {files.map((file, index) => (
                      <FileChip
                        // oxlint-disable-next-line react/no-array-index-key -- two files may share a name.
                        key={index}
                        name={file.name}
                        onRemove={() =>
                          setFiles((current) => current.filter((_, other) => other !== index))
                        }
                      />
                    ))}
                  </div>
                ) : null}
                {blind && images.length > 0 ? (
                  <p className="px-4 pt-2 text-xs text-destructive">{gt`This model cannot see images. Choose one with vision.`}</p>
                ) : attachError ? (
                  <p role="alert" className="px-4 pt-2 text-xs text-destructive">
                    {attachError}
                  </p>
                ) : null}
                <input
                  ref={fileInput}
                  type="file"
                  multiple
                  hidden
                  onChange={(event) => {
                    void attach([...(event.target.files ?? [])]);
                    event.target.value = "";
                  }}
                />
                <textarea
                  value={draft}
                  rows={2}
                  aria-label={gt`Message`}
                  className="block max-h-60 min-h-14 w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-(length:--font-size-prompt) outline-none placeholder:text-placeholder"
                  placeholder={temporary ? gt`Message (temporary chat)` : gt`Ask anything`}
                  onChange={(event) => setDraft(event.target.value)}
                  onPaste={(event) => {
                    const pasted = [...event.clipboardData.files];
                    if (pasted.length === 0) return;
                    event.preventDefault();
                    void attach(pasted);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      void send();
                    }
                  }}
                />
                <div className="flex flex-wrap items-center gap-1 px-2 pb-2">
                  <ComposerAttachButton onOpenPicker={() => fileInput.current?.click()} />
                  {selected ? (
                    <ProviderModelPicker
                      environmentId={environmentId}
                      activeInstanceId={selected.instanceId}
                      model={selected.slug}
                      lockedProvider={null}
                      instanceEntries={entries}
                      modelOptionsByInstance={modelsByInstance}
                      size="xs"
                      popupAlign="start"
                      {...(canAddProvider ? { onAddProvider: () => setAddingProvider(true) } : {})}
                      onInstanceModelChange={(instanceId, model) => {
                        const next = options.find(
                          (option) => option.instanceId === instanceId && option.slug === model,
                        );
                        if (!next) return;
                        setTargetKey(next.key);
                        if (active) upsert({ ...active, targetKey: next.key });
                      }}
                    />
                  ) : (
                    <>
                      <span className="px-2 text-xs text-muted-foreground">{gt`No model yet`}</span>
                      {environmentId !== null && canAddProvider ? (
                        <ComposerControl
                          size="xs"
                          aria-label={gt`Add provider`}
                          onClick={() => setAddingProvider(true)}
                        >
                          <PlusIcon className="size-3.5" aria-hidden />
                        </ComposerControl>
                      ) : null}
                    </>
                  )}
                  {usesLocalModels ? (
                    <LocalRuntimeSwitch compact className="h-6 border-transparent" />
                  ) : null}
                  {selected?.thinking ? (
                    <ChatEffortControl
                      busy={streaming !== null}
                      thinking={selected.thinking}
                      local={selected.local}
                    />
                  ) : null}
                  <span className="ms-auto flex items-center gap-2">
                    {selectedEntry ? (
                      <ComposerProviderLimit
                        usageLimits={selectedEntry.snapshot.usageLimits}
                        model={selected?.slug ?? null}
                      />
                    ) : null}
                    {usesLocalModels ? (
                      <LocalModelStatus
                        model={selected?.target.model ?? null}
                        speed={streaming?.speed}
                        lastSpeed={lastSpeed}
                        buttonClassName="size-8 rounded-(--control-radius) sm:size-7"
                      />
                    ) : (
                      <TokenSpeed speed={streaming?.speed} />
                    )}
                    {streaming ? (
                      <Button
                        size="icon-sm"
                        variant="outline"
                        aria-label={gt`Stop`}
                        onClick={() => {
                          if (environmentId !== null)
                            void stop({ environmentId, input: { jobId: streaming.jobId } });
                        }}
                      >
                        <SquareIcon className="size-3.5" aria-hidden />
                      </Button>
                    ) : (
                      <Button
                        size="icon-sm"
                        aria-label={gt`Send`}
                        disabled={!canSend || !selected}
                        onClick={() => void send()}
                      >
                        <ArrowUpIcon className="size-4" aria-hidden />
                      </Button>
                    )}
                  </span>
                </div>
              </div>
            </ComposerSurface.Host>
          </ComposerSurface.Shell>
        </div>
      </div>
      {addingProvider && environmentId !== null ? (
        <Suspense fallback={null}>
          <LazyAddProviderDialog
            environmentId={environmentId}
            onClose={() => setAddingProvider(false)}
          />
        </Suspense>
      ) : null}
    </WorkspaceFullPage>
  );
}

/** The same moving mark and changing words as a thread's while it thinks. */
function ChatThinking({ chatId }: { readonly chatId: string }) {
  const gt = useGT();
  const mark = useThinkingMark(chatId);
  const word = useThinkingWord(gt`Thinking…`);
  return (
    <span className="inline-flex items-center gap-2">
      <ThinkingMarkIcon mark={mark} />
      <span className="relative">
        {word}
        <ActivityShimmerOverlay>{word}</ActivityShimmerOverlay>
      </span>
    </span>
  );
}

/** The reasoning effort for new answers, on the same slider as a thread's composer. */
function ChatEffortControl({
  busy,
  thinking,
  local,
}: {
  readonly busy: boolean;
  readonly thinking: LocalThinking;
  readonly local: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const settings = usePlainChats((state) => state.settings);
  const setSettings = usePlainChats((state) => state.setSettings);
  const labels: Record<LocalThinkingLevel | "default", string> = {
    default: gt`Default`,
    off: gt({ context: "option state" })`Off`,
    on: gt({ context: "option state" })`On`,
    minimal: gt`Minimal`,
    low: gt`Low`,
    medium: gt`Medium`,
    high: gt`High`,
    xhigh: gt`Extra High`,
    max: gt`Max`,
  };
  // A local model's own default is known; an API's is not, so it stays a choice of its own.
  const fallback = local ? thinking.default : "default";
  const choices: ReadonlyArray<LocalThinkingLevel | "default"> = local
    ? thinking.levels
    : ["default", ...thinking.levels];
  const value = settingsFor(settings, thinking).reasoningEffort ?? fallback;
  return (
    <Popover open={open && !busy} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<ComposerControl size="xs" aria-label={gt`Effort: ${{ effort: labels[value] }}`} />}
      >
        <GaugeIcon className="size-3.5" aria-hidden />
        <span data-composer-control-label>{labels[value]}</span>
        <ChevronDownIcon className="size-3 text-muted-foreground" aria-hidden />
      </PopoverTrigger>
      <PopoverPopup side="top" align="start" className="w-72">
        <ReasoningSlider
          choices={choices.map((id) => ({
            id,
            label: labels[id],
            isDefault: id === fallback,
          }))}
          value={value}
          disabled={busy}
          label={gt`Reasoning effort`}
          onChange={(next) => {
            const { reasoningEffort: _old, ...rest } = settings;
            const level = thinking.levels.find((entry) => entry === next);
            setSettings(level && level !== fallback ? { ...rest, reasoningEffort: level } : rest);
          }}
        />
      </PopoverPopup>
    </Popover>
  );
}
