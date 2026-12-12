// T5 Code: Chats. Plain conversations with any model, without an agent: no tools, no files, no
// project. Models come from the local runtimes (T5 Engine, Ollama, LM Studio, Strata…) and from
// every OpenAI-compatible provider set up under Providers. Chats are kept in this browser profile;
// a temporary chat is never saved and is deleted as soon as you leave it.
import type { PlainChatMessage, PlainChatTarget } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  CpuIcon,
  EyeOffIcon,
  GaugeIcon,
  MessageCircleIcon,
  PlusIcon,
  SendIcon,
  SquareIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { modelFamilyLogo } from "../../modelFamilyLogos";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { WorkspaceFullPage } from "../WorkspaceFullPage";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";

interface ChatMessage extends PlainChatMessage {
  /** Decode speed of this answer. */
  readonly tokensPerSecond?: number;
  /** The model that wrote this answer. */
  readonly modelLabel?: string;
}

interface PlainChat {
  readonly id: string;
  readonly title: string;
  readonly targetKey: string | null;
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly updatedAt: number;
  /** Temporary chats are not saved and are deleted when you leave them. */
  readonly temporary?: boolean;
}

interface PlainChatsState {
  readonly chats: ReadonlyArray<PlainChat>;
  readonly activeId: string | null;
  /** New chats start temporary while this is on. */
  readonly temporaryByDefault: boolean;
  readonly upsert: (chat: PlainChat) => void;
  readonly remove: (id: string) => void;
  /** Opens a chat (or a new one with null); a temporary chat you leave is deleted. */
  readonly select: (id: string | null) => void;
  readonly setTemporaryByDefault: (on: boolean) => void;
}

const usePlainChats = create<PlainChatsState>()(
  persist(
    (set) => ({
      chats: [],
      activeId: null,
      temporaryByDefault: false,
      upsert: (chat) =>
        set((state) => ({
          chats: [chat, ...state.chats.filter((entry) => entry.id !== chat.id)].slice(0, 200),
          activeId: chat.id,
        })),
      remove: (id) =>
        set((state) => ({
          chats: state.chats.filter((entry) => entry.id !== id),
          activeId: state.activeId === id ? null : state.activeId,
        })),
      select: (id) =>
        set((state) => ({
          activeId: id,
          chats: state.chats.filter(
            (entry) => !entry.temporary || entry.id === id || entry.id !== state.activeId,
          ),
        })),
      setTemporaryByDefault: (on) => set({ temporaryByDefault: on }),
    }),
    {
      name: "t5:plain-chats:v1",
      storage: createJSONStorage(() => localStorage),
      // Temporary chats never reach the disk, so they are gone after a restart too.
      partialize: (state) => ({
        chats: state.chats.filter((chat) => !chat.temporary),
        activeId: state.chats.some((chat) => chat.id === state.activeId && !chat.temporary)
          ? state.activeId
          : null,
        temporaryByDefault: state.temporaryByDefault,
      }),
    },
  ),
);

interface ModelOption {
  readonly key: string;
  readonly label: string;
  readonly group: string;
  readonly local: boolean;
  readonly logo: string | null;
  readonly target: PlainChatTarget;
}

const CUSTOM_PREFIX = "t3custom/";

function useModelOptions(): ReadonlyArray<ModelOption> {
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
  const seenBases = new Set<string>();
  for (const runtime of local.data?.runtimes ?? []) {
    if (!runtime.running) continue;
    seenBases.add(runtime.baseUrl);
    for (const model of local.data?.models ?? []) {
      if (model.runtime !== runtime.id) continue;
      options.push({
        key: `local:${runtime.id}:${model.id}`,
        label: model.name,
        group: runtime.name,
        local: true,
        logo: modelFamilyLogo(model.id, model.name),
        target: { baseUrl: runtime.baseUrl, model: model.id },
      });
    }
  }
  const providers = environmentId ? (providersByEnvironment.get(environmentId) ?? []) : [];
  for (const provider of providers) {
    const config = instances[provider.instanceId]?.config as Record<string, unknown> | undefined;
    const baseUrl = String(config?.customProviderBaseUrl ?? "")
      .replace("localhost", "127.0.0.1")
      .replace(/\/+$/, "");
    if (!baseUrl || seenBases.has(baseUrl)) continue;
    const isLocal = /^https?:\/\/(127\.0\.0\.1|\[::1\])/.test(baseUrl);
    for (const model of provider.models) {
      const id = model.slug.startsWith(CUSTOM_PREFIX)
        ? model.slug.slice(CUSTOM_PREFIX.length)
        : model.slug;
      options.push({
        key: `provider:${provider.instanceId}:${id}`,
        label: model.name || id,
        group: provider.displayName ?? String(provider.instanceId),
        local: isLocal,
        logo: modelFamilyLogo(id, model.name),
        target: { baseUrl, model: id, providerInstanceId: String(provider.instanceId) },
      });
    }
  }
  return options;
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

export function ChatsPage() {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const options = useModelOptions();
  const { chats, activeId, temporaryByDefault, upsert, remove, select, setTemporaryByDefault } =
    usePlainChats();
  const active = chats.find((chat) => chat.id === activeId) ?? null;
  const [targetKey, setTargetKey] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [streaming, setStreaming] = useState<{
    jobId: string;
    text: string;
    speed?: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const start = useAtomCommand(serverEnvironment.plainChatStart, { reportFailure: false });
  const poll = useAtomCommand(serverEnvironment.plainChatPoll, { reportFailure: false });
  const stop = useAtomCommand(serverEnvironment.plainChatStop, { reportFailure: false });

  const selectedKey = active?.targetKey ?? targetKey ?? options[0]?.key ?? null;
  const selected = options.find((option) => option.key === selectedKey) ?? null;
  const temporary = active ? active.temporary === true : temporaryByDefault;

  const send = async () => {
    const text = draft.trim();
    if (!text || !selected || environmentId === null || streaming) return;
    setError(null);
    const base: PlainChat = active ?? {
      id: `chat-${Date.now()}`,
      title: text.slice(0, 60),
      targetKey: selected.key,
      messages: [],
      updatedAt: Date.now(),
      ...(temporaryByDefault ? { temporary: true } : {}),
    };
    const messages: ReadonlyArray<ChatMessage> = [
      ...base.messages,
      { role: "user" as const, content: text },
    ];
    const chat: PlainChat = { ...base, targetKey: selected.key, messages, updatedAt: Date.now() };
    upsert(chat);
    setDraft("");
    const started = await start({
      environmentId,
      input: {
        target: selected.target,
        messages: messages.map(({ role, content }) => ({ role, content })),
      },
    });
    if (started._tag !== "Success") {
      setError(gt`The chat could not start.`);
      return;
    }
    const { jobId } = started.value;
    setStreaming({ jobId, text: "" });
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const result = await poll({ environmentId, input: { jobId } });
      if (result._tag !== "Success") {
        setError(gt`The answer stopped.`);
        break;
      }
      const { text: answer, done, error: failure, tokensPerSecond } = result.value;
      setStreaming({ jobId, text: answer, ...(tokensPerSecond ? { speed: tokensPerSecond } : {}) });
      if (done) {
        if (failure) setError(failure);
        if (answer) {
          upsert({
            ...chat,
            messages: messages.concat({
              role: "assistant",
              content: answer,
              modelLabel: selected.label,
              ...(tokensPerSecond ? { tokensPerSecond } : {}),
            }),
            updatedAt: Date.now(),
          });
        }
        break;
      }
    }
    setStreaming(null);
  };

  const groups = [...new Set(options.map((option) => option.group))];
  const historyChats = chats.filter((chat) => !chat.temporary || chat.id === activeId);

  return (
    <WorkspaceFullPage
      icon={<MessageCircleIcon className="size-4" aria-hidden />}
      title={gt`Chats`}
      actions={
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            select(null);
            setError(null);
          }}
        >
          <PlusIcon className="size-3.5" aria-hidden />
          {gt`New chat`}
        </Button>
      }
    >
      <div className="grid min-h-[70vh] gap-5 md:grid-cols-[1fr_15rem]">
        <section className="flex min-h-0 flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Select
              value={selectedKey ?? ""}
              onValueChange={(value) => {
                if (typeof value !== "string") return;
                setTargetKey(value);
                if (active) upsert({ ...active, targetKey: value });
              }}
            >
              <SelectTrigger size="sm" className="w-80" aria-label={gt`Model`}>
                <SelectValue>
                  {selected ? (
                    <span className="flex min-w-0 items-center gap-2">
                      <ModelLogo src={selected.logo} />
                      <span className="truncate">{`${selected.label} · ${selected.group}`}</span>
                    </span>
                  ) : (
                    gt`Pick a model`
                  )}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {groups.flatMap((group) =>
                  options
                    .filter((option) => option.group === group)
                    .map((option) => (
                      <SelectItem key={option.key} value={option.key}>
                        <span className="flex min-w-0 items-center gap-2">
                          <ModelLogo src={option.logo} />
                          <span className="truncate">{`${option.label} · ${group}`}</span>
                        </span>
                      </SelectItem>
                    )),
                )}
              </SelectPopup>
            </Select>
            {streaming ? <SpeedBadge speed={streaming.speed} /> : null}
            <label className="ms-auto flex items-center gap-2 text-xs text-muted-foreground">
              <EyeOffIcon className="size-3.5" aria-hidden />
              {gt`Temporary`}
              <Switch
                checked={temporary}
                aria-label={gt`Temporary chat: deleted when you leave it`}
                onCheckedChange={(checked) => {
                  if (active) {
                    const { temporary: _was, ...rest } = active;
                    upsert(checked ? { ...rest, temporary: true } : rest);
                  } else {
                    setTemporaryByDefault(checked);
                  }
                }}
              />
            </label>
          </div>
          {temporary ? (
            <p className="text-xs text-muted-foreground">
              {gt`Temporary chat: it is not saved and is deleted when you open another chat.`}
            </p>
          ) : null}
          {options.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {gt`No chat model yet. Start a local model (Settings, Local models) or add an API provider.`}
            </p>
          ) : null}
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            {(active?.messages ?? []).map((message, index) => (
              <div
                // oxlint-disable-next-line react/no-array-index-key -- messages are only appended, never reordered.
                key={index}
                className={cn(
                  "flex max-w-[85%] flex-col gap-1",
                  message.role === "user" ? "self-end items-end" : "self-start",
                )}
              >
                <div
                  className={cn(
                    "rounded-xl px-3 py-2 text-sm whitespace-pre-wrap",
                    message.role === "user" ? "bg-primary/12" : "bg-muted",
                  )}
                >
                  {message.content}
                </div>
                {message.role === "assistant" ? (
                  <span className="flex items-center gap-2 ps-1 text-2xs text-muted-foreground">
                    {message.modelLabel ? (
                      <span className="flex items-center gap-1">
                        <ModelLogo src={modelFamilyLogo(message.modelLabel)} className="size-3" />
                        {message.modelLabel}
                      </span>
                    ) : null}
                    <SpeedBadge speed={message.tokensPerSecond} />
                  </span>
                ) : null}
              </div>
            ))}
            {streaming ? (
              <div className="flex max-w-[85%] flex-col gap-1 self-start">
                <div className="rounded-xl bg-muted px-3 py-2 text-sm whitespace-pre-wrap">
                  {streaming.text || gt`Thinking…`}
                </div>
                <span className="flex items-center gap-2 ps-1">
                  {selected ? (
                    <span className="flex items-center gap-1 text-2xs text-muted-foreground">
                      <ModelLogo src={selected.logo} className="size-3" />
                      {selected.label}
                    </span>
                  ) : null}
                  <SpeedBadge speed={streaming.speed} />
                </span>
              </div>
            ) : null}
            {error ? <p className="text-sm text-destructive">{error}</p> : null}
            {/* Remounts as the chat grows, which keeps the newest text in view. */}
            <div
              key={`${active?.messages.length ?? 0}:${streaming?.text.length ?? 0}`}
              ref={(node) => node?.scrollIntoView({ block: "end" })}
            />
          </div>
          <div className="flex items-end gap-2">
            <Textarea
              value={draft}
              placeholder={temporary ? gt`Message (temporary chat)` : gt`Message`}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void send();
                }
              }}
            />
            {streaming ? (
              <Button
                size="icon"
                variant="outline"
                aria-label={gt`Stop`}
                onClick={() => {
                  if (environmentId !== null)
                    void stop({ environmentId, input: { jobId: streaming.jobId } });
                }}
              >
                <SquareIcon className="size-4" aria-hidden />
              </Button>
            ) : (
              <Button
                size="icon"
                aria-label={gt`Send`}
                disabled={!draft.trim() || !selected}
                onClick={() => void send()}
              >
                <SendIcon className="size-4" aria-hidden />
              </Button>
            )}
          </div>
        </section>
        {/* History on the right. */}
        <nav
          className="flex flex-col gap-1 border-border/60 md:border-s md:ps-4"
          aria-label={gt`Chat history`}
        >
          <h2 className="mb-1 text-xs font-medium text-muted-foreground">{gt`History`}</h2>
          {historyChats.length === 0 ? (
            <p className="text-xs text-muted-foreground">{gt`No chats yet.`}</p>
          ) : null}
          {historyChats.map((chat) => {
            const option = options.find((entry) => entry.key === chat.targetKey);
            return (
              <div
                key={chat.id}
                className={cn(
                  "group flex items-center gap-2 rounded-md px-2 py-1.5 text-sm",
                  chat.id === activeId
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-accent/60",
                )}
              >
                <ModelLogo src={option?.logo ?? null} className="size-3.5" />
                <button
                  type="button"
                  className="min-w-0 flex-1 truncate text-start"
                  onClick={() => {
                    select(chat.id);
                    setError(null);
                  }}
                >
                  {chat.title}
                </button>
                {chat.temporary ? (
                  <EyeOffIcon className="size-3 text-muted-foreground" aria-label={gt`Temporary`} />
                ) : null}
                <button
                  type="button"
                  aria-label={gt`Delete chat`}
                  className="hidden size-5 place-items-center rounded text-muted-foreground hover:text-foreground group-hover:grid"
                  onClick={() => remove(chat.id)}
                >
                  <Trash2Icon className="size-3.5" aria-hidden />
                </button>
              </div>
            );
          })}
        </nav>
      </div>
    </WorkspaceFullPage>
  );
}
