// T5 Code: Chats. Plain conversations with any model, without an agent: no tools, no files, no
// project. Models come from the local runtimes (T5 Engine, Ollama, LM Studio, Strata…) and from
// every OpenAI-compatible provider set up under Providers. Chats are kept in this browser profile;
// a temporary chat is never saved and is deleted as soon as you leave it.
import { LocalRuntimeSwitch } from "../localModels/LocalRuntimeSwitch";
import {
  type PlainChatTarget,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { upstreamCustomModelId } from "@t3tools/shared/customModelSlug";
import {
  ArrowUpIcon,
  CpuIcon,
  EyeOffIcon,
  GaugeIcon,
  MessageCircleIcon,
  ChevronDownIcon,
  SquareIcon,
} from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { modelFamilyLogo } from "../../modelFamilyLogos";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../../providerInstances";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { WorkspaceFullPage } from "../WorkspaceFullPage";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ComposerControl } from "../chat/ComposerControl";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { ComposerSurface } from "../chat/ComposerSurface";
import { ComposerContextBar } from "../chat/ComposerContextMeter";
import { ComposerProviderLimit } from "../chat/ComposerProviderLimit";
import { ReasoningSlider } from "../chat/TraitsPicker";
import { MessageCopyButton } from "../chat/MessageCopyButton";
import {
  ActivityShimmerOverlay,
  MESSAGE_HEADING_LEVEL,
  MessageAuthorHeading,
} from "../chat/TimelineRowParts";
import ChatMarkdown from "../ChatMarkdown";
import type { MarkdownExtensions } from "../../markdown/wordsHast";
import { type ChatMessage, type PlainChat, usePlainChats } from "./plainChatsStore";
import { isLocalModelsProvider, LOCAL_MODELS_PROVIDER_NAME } from "../../localRuntimeLogos";

interface ModelOption {
  readonly key: string;
  readonly label: string;
  readonly group: string;
  readonly local: boolean;
  readonly logo: string | null;
  readonly instanceId: ProviderInstanceId;
  readonly slug: string;
  readonly target: PlainChatTarget;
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
  const options: ModelOption[] = [];
  const snapshots: ServerProvider[] = [];
  const seenBases = new Set<string>();
  const normalizeBase = (url: string) => url.replace("localhost", "127.0.0.1").replace(/\/+$/, "");
  // Every installed model of the engine behind "Local models", through its gateway, which
  // starts the engine on demand: no need for it to be running already.
  const backendId = local.data?.engine.backend ?? "t5engine";
  const gatewayUrl = local.data?.engine.baseUrl ? normalizeBase(local.data.engine.baseUrl) : "";
  const engineModels = (local.data?.models ?? []).filter((model) => model.runtime === backendId);
  if (gatewayUrl && engineModels.length > 0) {
    seenBases.add(gatewayUrl);
    const backendRuntime = local.data?.runtimes.find((runtime) => runtime.id === backendId);
    if (backendRuntime) seenBases.add(normalizeBase(backendRuntime.baseUrl));
    const instanceId = ProviderInstanceId.make("local-models");
    snapshots.push(localRuntimeSnapshot(instanceId, LOCAL_MODELS_PROVIDER_NAME, engineModels));
    for (const model of engineModels) {
      options.push({
        key: `local:gateway:${model.id}`,
        label: model.name,
        group: LOCAL_MODELS_PROVIDER_NAME,
        local: true,
        logo: modelFamilyLogo(model.id, model.name),
        instanceId,
        slug: model.id,
        target: { baseUrl: gatewayUrl, model: model.id },
      });
    }
  }
  for (const runtime of local.data?.runtimes ?? []) {
    if (!runtime.running || seenBases.has(normalizeBase(runtime.baseUrl))) continue;
    seenBases.add(normalizeBase(runtime.baseUrl));
    const instanceId = ProviderInstanceId.make(`local-${runtime.id}`);
    const models = (local.data?.models ?? []).filter((model) => model.runtime === runtime.id);
    if (models.length === 0) continue;
    snapshots.push(localRuntimeSnapshot(instanceId, runtime.name, models));
    for (const model of models) {
      options.push({
        key: `local:${runtime.id}:${model.id}`,
        label: model.name,
        group: runtime.name,
        local: true,
        logo: modelFamilyLogo(model.id, model.name),
        instanceId,
        slug: model.id,
        target: { baseUrl: runtime.baseUrl, model: model.id },
      });
    }
  }
  const providers = environmentId ? (providersByEnvironment.get(environmentId) ?? []) : [];
  for (const provider of providers) {
    const config = instances[provider.instanceId]?.config as Record<string, unknown> | undefined;
    const baseUrl = normalizeBase(String(config?.customProviderBaseUrl ?? ""));
    if (!baseUrl || seenBases.has(baseUrl) || provider.models.length === 0) continue;
    snapshots.push(provider);
    const isLocal = /^https?:\/\/(127\.0\.0\.1|\[::1\])/.test(baseUrl);
    for (const model of provider.models) {
      const id = upstreamCustomModelId(model.slug);
      options.push({
        key: `provider:${provider.instanceId}:${id}`,
        label: model.name || id,
        group: provider.displayName ?? String(provider.instanceId),
        local: isLocal,
        logo: modelFamilyLogo(id, model.name),
        instanceId: provider.instanceId,
        slug: model.slug,
        target: { baseUrl, model: id, providerInstanceId: String(provider.instanceId) },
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
      <SpeedBadge speed={props.speed} />
      {props.copyText !== null ? (
        <span className="opacity-0 transition-opacity duration-150 group-hover/chat-answer:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
          <MessageCopyButton text={props.copyText} size="icon-xs" variant="ghost" />
        </span>
      ) : null}
    </div>
  );
}

function SpeedBadge({ speed }: { readonly speed: number | undefined }) {
  const gt = useGT();
  if (!speed) return null;
  return (
    <span className="inline-flex items-center gap-1 text-2xs tabular-nums text-muted-foreground">
      <GaugeIcon className="size-3" aria-hidden />
      {gt`${{ speed: speed.toFixed(1) }} tokens/s`}
    </span>
  );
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
  const [targetKey, setTargetKey] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  // The answer being written lives in the store, so it goes on while this page is closed.
  const streaming = active ? (pending[active.id] ?? null) : null;
  const error = active ? (errors[active.id] ?? null) : null;
  const start = useAtomCommand(serverEnvironment.plainChatStart, { reportFailure: false });
  const poll = useAtomCommand(serverEnvironment.plainChatPoll, { reportFailure: false });
  const stop = useAtomCommand(serverEnvironment.plainChatStop, { reportFailure: false });

  const selectedKey = active?.targetKey ?? targetKey ?? options[0]?.key ?? null;
  const selected = options.find((option) => option.key === selectedKey) ?? null;
  const temporary = active ? active.temporary === true : temporaryByDefault;
  const selectedEntry = selected
    ? (entries.find((entry) => entry.instanceId === selected.instanceId) ?? null)
    : null;
  const selectedModel = selected
    ? (modelsByInstance.get(selected.instanceId)?.find((model) => model.slug === selected.slug) ??
      null)
    : null;

  const send = async () => {
    const text = draft.trim();
    if (!text || !selected || environmentId === null || streaming) return;
    const base: PlainChat = active ?? {
      id: `chat-${timestamp()}`,
      title: text.slice(0, 60),
      targetKey: selected.key,
      messages: [],
      updatedAt: timestamp(),
      ...(temporaryByDefault ? { temporary: true } : {}),
    };
    const messages: ReadonlyArray<ChatMessage> = [
      ...base.messages,
      { role: "user" as const, content: text },
    ];
    const chat: PlainChat = { ...base, targetKey: selected.key, messages, updatedAt: timestamp() };
    upsert(chat);
    setDraft("");
    // Everything below writes to the store only: it keeps running when the page unmounts.
    const store = usePlainChats.getState();
    store.setError(chat.id, null);
    store.setPending(chat.id, { jobId: "", text: "" });
    const label = selected.label;
    const started = await start({
      environmentId,
      input: {
        target: selected.target,
        messages: messages.map(({ role, content }) => ({ role, content })),
        options: usePlainChats.getState().settings,
      },
    });
    if (started._tag !== "Success") {
      store.setPending(chat.id, null);
      store.setError(chat.id, gt`The chat could not start.`);
      return;
    }
    const { jobId } = started.value;
    // Speed is only shown for models on this computer; for an API it says little.
    const onThisComputer = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(
      selected.target.baseUrl,
    );
    store.setPending(chat.id, { jobId, text: "" });
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const result = await poll({ environmentId, input: { jobId } });
      if (result._tag !== "Success") {
        store.setError(chat.id, gt`The answer stopped.`);
        break;
      }
      const { text: answer, done, error: failure } = result.value;
      const tokensPerSecond = onThisComputer ? result.value.tokensPerSecond : undefined;
      if (!done) {
        store.setPending(chat.id, {
          jobId,
          text: answer,
          ...(tokensPerSecond ? { speed: tokensPerSecond } : {}),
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
        });
      }
      break;
    }
    store.setPending(chat.id, null);
  };

  // A rough count (four characters a token): what the conversation sends with each message.
  const contextTokens = Math.round(
    ((active?.messages ?? []).reduce((sum, message) => sum + message.content.length, 0) +
      draft.length) /
      4,
  );

  return (
    <WorkspaceFullPage
      icon={<MessageCircleIcon className="size-4" aria-hidden />}
      title={active?.title ?? gt`New chat`}
    >
      <div className="flex items-start gap-6">
        <div className="mx-auto flex min-h-[calc(100dvh-9rem)] w-full min-w-0 max-w-(--chat-content-max-width) flex-col gap-3">
          {temporary ? (
            <p className="flex items-center gap-1.5 self-center rounded-full bg-muted/60 px-3 py-1 text-xs text-muted-foreground">
              <EyeOffIcon className="size-3" aria-hidden />
              {gt`Temporary chat: it is not saved and is deleted when you open another chat.`}
            </p>
          ) : null}
          {options.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {gt`No chat model yet. Start a local model (Settings, Local models) or add an API provider.`}
            </p>
          ) : null}
          <div className="flex min-h-0 flex-1 flex-col gap-5">
            {(active?.messages ?? []).length === 0 && !streaming ? (
              <div className="grid flex-1 place-items-center text-center">
                <div className="grid justify-items-center gap-2">
                  <span className="grid size-10 place-items-center rounded-xl bg-muted text-muted-foreground">
                    <MessageCircleIcon className="size-5" aria-hidden />
                  </span>
                  <p className="text-lg font-medium">{gt`What do you want to talk about?`}</p>
                  <p className="text-sm text-muted-foreground">
                    {gt`A plain chat: no tools, no files, no project.`}
                  </p>
                </div>
              </div>
            ) : null}
            {(active?.messages ?? []).map((message, index) =>
              message.role === "user" ? (
                <div
                  // oxlint-disable-next-line react/no-array-index-key -- messages are only appended, never reordered.
                  key={index}
                  className="flex flex-col items-end"
                >
                  <div
                    data-user-message-bubble=""
                    className="max-w-[80%] min-w-0 rounded-2xl bg-message p-3 text-message-foreground"
                  >
                    <MessageAuthorHeading>
                      {gt({ context: "author of the user's own message" })`You`}
                    </MessageAuthorHeading>
                    <ChatMarkdown
                      text={message.content}
                      cwd={undefined}
                      className="text-message-foreground user-message-markdown"
                      lineBreaks
                      parseRawHtml={false}
                      extensions={USER_MESSAGE_MARKDOWN}
                      headingLevelOffset={MESSAGE_HEADING_LEVEL}
                    />
                  </div>
                </div>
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
                    <span className="relative">
                      {gt`Thinking…`}
                      <ActivityShimmerOverlay>{gt`Thinking…`}</ActivityShimmerOverlay>
                    </span>
                  </div>
                )}
                <AnswerMeta
                  label={selected?.label ?? null}
                  logo={selected?.logo ?? null}
                  speed={streaming.speed}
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
              <div className="relative z-10">
                <textarea
                  value={draft}
                  rows={2}
                  aria-label={gt`Message`}
                  className="block max-h-60 min-h-14 w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-(length:--font-size-prompt) outline-none placeholder:text-placeholder"
                  placeholder={temporary ? gt`Message (temporary chat)` : gt`Ask anything`}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      void send();
                    }
                  }}
                />
                <div className="flex flex-wrap items-center gap-1 px-2 pb-2">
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
                    <span className="px-2 text-xs text-muted-foreground">{gt`No model yet`}</span>
                  )}
                  {isLocalModelsProvider(selected?.group) ? (
                    <LocalRuntimeSwitch compact className="h-6 border-transparent" />
                  ) : null}
                  <ChatEffortControl busy={streaming !== null} />
                  <ComposerControl
                    size="xs"
                    aria-pressed={temporary}
                    aria-label={gt`Temporary chat: deleted when you leave it`}
                    onClick={() => {
                      if (active) {
                        const { temporary: _was, ...rest } = active;
                        upsert(!temporary ? { ...rest, temporary: true } : rest);
                      } else {
                        setTemporaryByDefault(!temporary);
                      }
                    }}
                  >
                    <EyeOffIcon className="size-3.5" aria-hidden />
                    <span data-composer-control-label>{gt`Temporary`}</span>
                  </ComposerControl>
                  <span className="ms-auto flex items-center gap-2">
                    {streaming ? <SpeedBadge speed={streaming.speed} /> : null}
                    <ComposerContextBar
                      usage={{ usedTokens: contextTokens, maxTokens: null }}
                      modelWindowTokens={selectedModel?.contextWindowTokens ?? null}
                    />
                    {selectedEntry ? (
                      <ComposerProviderLimit
                        usageLimits={selectedEntry.snapshot.usageLimits}
                        model={selected?.slug ?? null}
                      />
                    ) : null}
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
                        disabled={!draft.trim() || !selected}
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
    </WorkspaceFullPage>
  );
}

const CHAT_EFFORTS = ["default", "low", "medium", "high"] as const;

/** The reasoning effort for new answers, on the same slider as a thread's composer. */
function ChatEffortControl({ busy }: { readonly busy: boolean }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const settings = usePlainChats((state) => state.settings);
  const setSettings = usePlainChats((state) => state.setSettings);
  const labels: Record<(typeof CHAT_EFFORTS)[number], string> = {
    default: gt`Default`,
    low: gt`Low`,
    medium: gt`Medium`,
    high: gt`High`,
  };
  const value = settings.reasoningEffort ?? "default";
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
          choices={CHAT_EFFORTS.map((id) => ({
            id,
            label: labels[id],
            isDefault: id === "default",
          }))}
          value={value}
          disabled={busy}
          label={gt`Reasoning effort`}
          onChange={(next) => {
            const { reasoningEffort: _old, ...rest } = settings;
            setSettings(
              next === "low" || next === "medium" || next === "high"
                ? { ...rest, reasoningEffort: next }
                : rest,
            );
          }}
        />
      </PopoverPopup>
    </Popover>
  );
}
