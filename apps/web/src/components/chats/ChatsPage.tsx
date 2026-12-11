// T5 Code: Chats. Plain conversations with any model, without an agent: no tools, no files, no
// project. Models come from the local runtimes (Ollama, LM Studio, Strata, Magnitude…) and from every
// OpenAI-compatible provider set up under Providers. Chats are kept in this browser profile.
import type { PlainChatMessage, PlainChatTarget } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { MessageCircleIcon, PlusIcon, SendIcon, SquareIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { WorkspaceFullPage } from "../WorkspaceFullPage";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

interface PlainChat {
  readonly id: string;
  readonly title: string;
  readonly targetKey: string | null;
  readonly messages: ReadonlyArray<PlainChatMessage>;
  readonly updatedAt: number;
}

interface PlainChatsState {
  readonly chats: ReadonlyArray<PlainChat>;
  readonly activeId: string | null;
  readonly upsert: (chat: PlainChat) => void;
  readonly remove: (id: string) => void;
  readonly select: (id: string | null) => void;
}

const usePlainChats = create<PlainChatsState>()(
  persist(
    (set) => ({
      chats: [],
      activeId: null,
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
      select: (id) => set({ activeId: id }),
    }),
    { name: "t5:plain-chats:v1", storage: createJSONStorage(() => localStorage) },
  ),
);

interface ModelOption {
  readonly key: string;
  readonly label: string;
  readonly group: string;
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
  {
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
      for (const model of provider.models) {
        const id = model.slug.startsWith(CUSTOM_PREFIX)
          ? model.slug.slice(CUSTOM_PREFIX.length)
          : model.slug;
        options.push({
          key: `provider:${provider.instanceId}:${id}`,
          label: model.name || id,
          group: provider.displayName ?? String(provider.instanceId),
          target: { baseUrl, model: id, providerInstanceId: String(provider.instanceId) },
        });
      }
    }
  }
  return options;
}

export function ChatsPage() {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const options = useModelOptions();
  const { chats, activeId, upsert, remove, select } = usePlainChats();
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
    };
    const messages = [...base.messages, { role: "user" as const, content: text }];
    const chat: PlainChat = { ...base, targetKey: selected.key, messages, updatedAt: Date.now() };
    upsert(chat);
    setDraft("");
    const started = await start({ environmentId, input: { target: selected.target, messages } });
    if (started._tag !== "Success") {
      setError(gt`The chat could not start.`);
      return;
    }
    const { jobId } = started.value;
    setStreaming({ jobId, text: "" });
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 250));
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
            messages: messages.concat({ role: "assistant", content: answer }),
            updatedAt: Date.now(),
          });
        }
        break;
      }
    }
    setStreaming(null);
  };

  const groups = [...new Set(options.map((option) => option.group))];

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
      <div className="grid min-h-[70vh] gap-4 md:grid-cols-[14rem_1fr]">
        <nav className="flex flex-col gap-1" aria-label={gt`Chats`}>
          {chats.length === 0 ? (
            <p className="text-xs text-muted-foreground">{gt`No chats yet.`}</p>
          ) : null}
          {chats.map((chat) => (
            <div
              key={chat.id}
              className={cn(
                "group flex items-center gap-1 rounded-md px-2 py-1.5 text-sm",
                chat.id === activeId
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/60",
              )}
            >
              <button
                type="button"
                className="min-w-0 flex-1 truncate text-start"
                onClick={() => select(chat.id)}
              >
                {chat.title}
              </button>
              <button
                type="button"
                aria-label={gt`Delete chat`}
                className="hidden size-5 place-items-center rounded text-muted-foreground hover:text-foreground group-hover:grid"
                onClick={() => remove(chat.id)}
              >
                <Trash2Icon className="size-3.5" aria-hidden />
              </button>
            </div>
          ))}
        </nav>
        <section className="flex min-h-0 flex-col gap-3">
          <div className="flex items-center gap-2">
            <Select
              value={selectedKey ?? ""}
              onValueChange={(value) => {
                if (typeof value !== "string") return;
                setTargetKey(value);
                if (active) upsert({ ...active, targetKey: value });
              }}
            >
              <SelectTrigger size="sm" className="w-72" aria-label={gt`Model`}>
                <SelectValue>
                  {selected ? `${selected.label} · ${selected.group}` : gt`Pick a model`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {groups.flatMap((group) =>
                  options
                    .filter((option) => option.group === group)
                    .map((option) => (
                      <SelectItem key={option.key} value={option.key}>
                        {`${option.label} · ${group}`}
                      </SelectItem>
                    )),
                )}
              </SelectPopup>
            </Select>
            {streaming?.speed ? (
              <span className="text-xs tabular-nums text-muted-foreground">
                {gt`${{ speed: streaming.speed }} tokens/s`}
              </span>
            ) : null}
          </div>
          {options.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {gt`No chat model yet. Start a local runtime (Settings, Local models) or add an API provider.`}
            </p>
          ) : null}
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            {(active?.messages ?? []).map((message, index) => (
              <div
                // oxlint-disable-next-line react/no-array-index-key -- messages are only appended, never reordered.
                key={index}
                className={cn(
                  "max-w-[85%] rounded-xl px-3 py-2 text-sm whitespace-pre-wrap",
                  message.role === "user" ? "self-end bg-primary/12" : "self-start bg-muted",
                )}
              >
                {message.content}
              </div>
            ))}
            {streaming ? (
              <div className="max-w-[85%] self-start rounded-xl bg-muted px-3 py-2 text-sm whitespace-pre-wrap">
                {streaming.text || gt`Thinking…`}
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
              placeholder={gt`Message`}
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
      </div>
    </WorkspaceFullPage>
  );
}
