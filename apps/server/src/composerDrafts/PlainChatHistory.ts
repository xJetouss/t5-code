// oxlint-disable effecttsgo/node-builtin-import -- A JSON file next to the server's state, read and written synchronously.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  PlainChatsListResult,
  PlainChatsSetResult,
  SyncedPlainChat,
} from "@t3tools/contracts/composerDrafts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

const FILE_NAME = "t5-plain-chats.json";
/** Deleted chats stay this long as markers, so a client that was away drops its copy too. */
const DELETED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CHATS = 200;

let cache: { dir: string; chats: Record<string, SyncedPlainChat> } | null = null;

function load(stateDir: string): Record<string, SyncedPlainChat> {
  if (cache?.dir === stateDir) return cache.chats;
  let chats: Record<string, SyncedPlainChat> = {};
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(NodePath.join(stateDir, FILE_NAME), "utf8"));
    if (parsed && typeof parsed === "object" && parsed.chats && typeof parsed.chats === "object") {
      chats = parsed.chats;
    }
  } catch {
    // No file yet, or a broken one: start empty.
  }
  cache = { dir: stateDir, chats };
  return chats;
}

function save(stateDir: string, chats: Record<string, SyncedPlainChat>): void {
  try {
    NodeFS.mkdirSync(stateDir, { recursive: true });
    const path = NodePath.join(stateDir, FILE_NAME);
    NodeFS.writeFileSync(`${path}.tmp`, JSON.stringify({ chats }));
    NodeFS.renameSync(`${path}.tmp`, path);
  } catch {
    // Chats still sync from memory until the server restarts.
  }
}

/** Drops old deletion markers and the oldest chats past the limit. */
function prune(chats: Record<string, SyncedPlainChat>, now: number): void {
  const kept = Object.values(chats).filter((chat) => !chat.deleted);
  kept.sort((a, b) => b.updatedAt - a.updatedAt);
  for (const chat of kept.slice(MAX_CHATS)) delete chats[chat.id];
  for (const chat of Object.values(chats)) {
    if (chat.deleted && now - chat.updatedAt > DELETED_KEEP_MS) delete chats[chat.id];
  }
}

/** T5 Code: the Chats tab's saved conversations, shared by the desktop and the phone. */
export const PlainChatHistory = {
  list: (stateDir: string): Effect.Effect<PlainChatsListResult> =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const chats = load(stateDir);
      prune(chats, now);
      return { chats: Object.values(chats) };
    }),
  /** The newer copy wins; an older one gets the server's copy back. */
  set: (stateDir: string, input: SyncedPlainChat): Effect.Effect<PlainChatsSetResult> =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const chats = load(stateDir);
      const previous = chats[input.id];
      if (previous && previous.updatedAt >= input.updatedAt) return { chat: previous };
      const chat: SyncedPlainChat = input.deleted
        ? { id: input.id, title: "", messages: [], updatedAt: input.updatedAt, deleted: true }
        : input;
      chats[input.id] = chat;
      prune(chats, now);
      save(stateDir, chats);
      return { chat };
    }),
};
