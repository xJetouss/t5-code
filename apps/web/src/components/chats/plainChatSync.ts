// T5 Code: shares the Chats tab's saved conversations with the phone through the server's
// `plainChats` store. Temporary chats stay on this device. The newer copy of a chat wins.
import type { SyncedPlainChat } from "@t3tools/contracts/composerDrafts";

import { type ChatMessage, type PlainChat, usePlainChats } from "./plainChatsStore";

const POLL_MS = 3000;
const PUSH_DELAY_MS = 800;

export interface PlainChatSyncPort {
  readonly list: () => Promise<ReadonlyArray<SyncedPlainChat> | null>;
  readonly push: (chat: SyncedPlainChat) => Promise<SyncedPlainChat | null>;
}

function isMessage(value: unknown): value is ChatMessage {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as { role?: unknown; content?: unknown };
  return (
    (entry.role === "user" || entry.role === "assistant" || entry.role === "system") &&
    typeof entry.content === "string"
  );
}

/** Images stay on this device: every client asks for all chats every few seconds. */
const withoutImages = (message: ChatMessage): ChatMessage =>
  message.images?.length ? { ...message, images: [] } : message;

function fromRemote(remote: SyncedPlainChat, mine: PlainChat | undefined): PlainChat {
  return {
    id: remote.id,
    title: remote.title,
    targetKey: remote.targetKey ?? null,
    messages: remote.messages.filter(isMessage).map((message, index) => {
      const own = mine?.messages[index];
      return own?.images?.length && own.role === message.role && own.content === message.content
        ? { ...message, images: own.images }
        : message;
    }),
    updatedAt: remote.updatedAt,
  };
}

/** Polls the server, applies newer copies and pushes chats changed or deleted here. */
export function startPlainChatSync(port: PlainChatSyncPort, now: () => number): () => void {
  // The `updatedAt` this client and the server last agreed on, by chat id.
  const synced = new Map<string, number>();
  let stopped = false;
  let firstListDone = false;
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;

  const pushChanges = async () => {
    pushTimer = null;
    if (stopped || !firstListDone) return;
    const chats = usePlainChats.getState().chats.filter((chat) => !chat.temporary);
    for (const chat of chats) {
      if (synced.get(chat.id) === chat.updatedAt) continue;
      synced.set(chat.id, chat.updatedAt);
      const stored = await port.push({
        id: chat.id,
        title: chat.title,
        targetKey: chat.targetKey,
        messages: chat.messages.map(withoutImages),
        updatedAt: chat.updatedAt,
      });
      if (stored && stored.updatedAt > chat.updatedAt) apply(stored);
    }
    // A chat the server knew that is gone here was deleted here.
    const present = new Set(chats.map((chat) => chat.id));
    for (const id of synced.keys()) {
      if (present.has(id)) continue;
      synced.delete(id);
      void port.push({ id, title: "", messages: [], updatedAt: now(), deleted: true });
    }
  };

  const schedulePush = () => {
    if (stopped || pushTimer !== null) return;
    pushTimer = setTimeout(() => void pushChanges(), PUSH_DELAY_MS);
  };

  function apply(remote: SyncedPlainChat) {
    const store = usePlainChats.getState();
    const mine = store.chats.find((chat) => chat.id === remote.id);
    if (remote.deleted) {
      synced.delete(remote.id);
      if (mine && !mine.temporary && mine.updatedAt <= remote.updatedAt)
        store.dropRemote(remote.id);
      return;
    }
    if (mine && mine.updatedAt >= remote.updatedAt) return;
    synced.set(remote.id, remote.updatedAt);
    store.applyRemote(fromRemote(remote, mine));
  }

  const poll = async () => {
    pollTimer = null;
    if (stopped) return;
    if (
      typeof document === "undefined" ||
      document.visibilityState === "visible" ||
      !firstListDone
    ) {
      const remote = await port.list();
      if (stopped) return;
      if (remote) {
        for (const chat of remote) {
          if (!chat.deleted && !synced.has(chat.id)) {
            const mine = usePlainChats.getState().chats.find((entry) => entry.id === chat.id);
            if (mine?.updatedAt === chat.updatedAt) synced.set(chat.id, chat.updatedAt);
          }
          apply(chat);
        }
        firstListDone = true;
        schedulePush();
      }
    }
    pollTimer = setTimeout(() => void poll(), POLL_MS);
  };

  const unsubscribe = usePlainChats.subscribe(schedulePush);
  void poll();
  return () => {
    stopped = true;
    unsubscribe();
    if (pushTimer !== null) clearTimeout(pushTimer);
    if (pollTimer !== null) clearTimeout(pollTimer);
  };
}
