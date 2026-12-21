import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Atom from "effect/reactivity/Atom";
import { mSource as m, msg } from "gt-react-native";
import { useEffect } from "react";

import { writeFileAtomically } from "../../lib/atomic-file";
import {
  appendPlainChatMessage,
  decodePlainChats,
  isOnHost,
  plainChatTitle,
  upsertPlainChat,
  type PlainChat,
  type PlainChatModelOption,
} from "../../lib/plainChats";
import { SerializedAsyncQueue } from "../../lib/serialized-async-queue";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";

/** An answer still being written; kept outside the screens so it goes on when they close. */
export interface PendingAnswer {
  /** Empty until the server has taken the request. */
  readonly jobId: string;
  readonly text: string;
  readonly speed?: number;
}

interface PlainChatsState {
  readonly chats: ReadonlyArray<PlainChat>;
  readonly ready: boolean;
  readonly pending: Readonly<Record<string, PendingAnswer>>;
  readonly errors: Readonly<Record<string, string>>;
}

const state = Atom.make<PlainChatsState>({
  chats: [],
  ready: false,
  pending: {},
  errors: {},
}).pipe(Atom.keepAlive);
const queue = new SerializedAsyncQueue();
let loading: Promise<void> | null = null;
let savedChats: ReadonlyArray<PlainChat> | null = null;

async function chatsFile() {
  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, "plain-chats");
  directory.create({ idempotent: true, intermediates: true });
  return new File(directory, "chats.json");
}

function update(transform: (current: PlainChatsState) => PlainChatsState) {
  appAtomRegistry.set(state, transform(appAtomRegistry.get(state)));
}

function load() {
  if (loading) return loading;
  loading = (async () => {
    try {
      const file = await chatsFile();
      const chats = file.exists ? decodePlainChats(JSON.parse(await file.text())) : [];
      savedChats = chats;
      update((current) => ({ ...current, chats, ready: true }));
    } catch {
      // A broken file starts an empty list rather than locking Chats.
      savedChats = [];
      update((current) => ({ ...current, ready: true }));
    }
  })();
  return loading;
}

function persist() {
  return queue.run(async () => {
    const current = appAtomRegistry.get(state);
    if (!current.ready || current.chats === savedChats) return;
    try {
      await writeFileAtomically(
        await chatsFile(),
        JSON.stringify({ version: 1, chats: current.chats }),
      );
      savedChats = current.chats;
    } catch {}
  });
}

function setChats(transform: (chats: ReadonlyArray<PlainChat>) => ReadonlyArray<PlainChat>) {
  update((current) => ({ ...current, chats: transform(current.chats) }));
  void persist();
}

function setPending(chatId: string, answer: PendingAnswer | null) {
  update((current) => {
    const { [chatId]: _old, ...rest } = current.pending;
    return { ...current, pending: answer ? { ...rest, [chatId]: answer } : rest };
  });
}

function setError(chatId: string, error: string | null) {
  update((current) => {
    const { [chatId]: _old, ...rest } = current.errors;
    return { ...current, errors: error ? { ...rest, [chatId]: error } : rest };
  });
}

export function usePlainChats() {
  const snapshot = useAtomValue(state);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the saved chats from disk once
  useEffect(() => {
    void load();
  }, []);
  return snapshot;
}

export function removePlainChat(chatId: string) {
  setChats((chats) => chats.filter((chat) => chat.id !== chatId));
  setError(chatId, null);
}

export function setPlainChatModel(chat: PlainChat, model: PlainChatModelOption) {
  setChats((chats) =>
    chats.map((entry) =>
      entry.id === chat.id
        ? { ...entry, targetKey: model.key, environmentId: model.environmentId }
        : entry,
    ),
  );
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends a message and polls the answer into the store, like the web Chats page. Returns the
 * chat's id, which is new when `chat` is null.
 */
export function sendPlainChatMessage(
  chat: PlainChat | null,
  model: PlainChatModelOption,
  text: string,
): string {
  const now = Date.now();
  const base: PlainChat = chat ?? {
    id: `chat-${uuidv4()}`,
    title: plainChatTitle(text),
    environmentId: model.environmentId,
    targetKey: model.key,
    messages: [],
    updatedAt: now,
  };
  const next: PlainChat = {
    ...base,
    environmentId: model.environmentId,
    targetKey: model.key,
    messages: [...base.messages, { role: "user", content: text }],
    updatedAt: now,
  };
  setChats((chats) => upsertPlainChat(chats, next));
  void runAnswer(next, model);
  return next.id;
}

async function runAnswer(chat: PlainChat, model: PlainChatModelOption) {
  const { environmentId } = model;
  setError(chat.id, null);
  setPending(chat.id, { jobId: "", text: "" });
  const started = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.plainChatStart,
    {
      environmentId,
      input: {
        target: model.target,
        messages: chat.messages.map(({ role, content }) => ({ role, content })),
      },
    },
    { reportFailure: false },
  );
  if (started._tag !== "Success") {
    setPending(chat.id, null);
    setError(chat.id, m(msg("The chat could not start.")));
    return;
  }
  const { jobId } = started.value;
  const onHost = isOnHost(model.target.baseUrl);
  setPending(chat.id, { jobId, text: "" });
  for (;;) {
    await wait(250);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.plainChatPoll,
      { environmentId, input: { jobId } },
      { reportFailure: false },
    );
    if (result._tag !== "Success") {
      setError(chat.id, m(msg("The answer stopped.")));
      break;
    }
    const { text, done, error } = result.value;
    const speed = onHost ? result.value.tokensPerSecond : undefined;
    if (!done) {
      setPending(chat.id, { jobId, text, ...(speed ? { speed } : {}) });
      continue;
    }
    if (error) setError(chat.id, error);
    if (text) {
      setChats((chats) =>
        appendPlainChatMessage(
          chats,
          chat.id,
          {
            role: "assistant",
            content: text,
            modelLabel: model.label,
            ...(speed ? { tokensPerSecond: speed } : {}),
          },
          Date.now(),
        ),
      );
    }
    break;
  }
  setPending(chat.id, null);
}

export function stopPlainChatAnswer(chat: PlainChat, environmentId: PlainChat["environmentId"]) {
  const jobId = appAtomRegistry.get(state).pending[chat.id]?.jobId;
  if (!jobId) return;
  void runAtomCommand(
    appAtomRegistry,
    serverEnvironment.plainChatStop,
    { environmentId, input: { jobId } },
    { reportFailure: false },
  );
}
