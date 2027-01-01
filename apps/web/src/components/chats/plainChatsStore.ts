// T5 Code: the Chats tab's conversations and chat settings, kept in this browser profile. Shared
// by the Chats page and the chat history that replaces the thread list in the sidebar.
import type { PlainChatMessage, PlainChatOptions } from "@t3tools/contracts/localModels";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { splitChatFiles, withoutChatFileText } from "./chatFiles";

export interface ChatMessage extends PlainChatMessage {
  /** Decode speed of this answer. */
  readonly tokensPerSecond?: number;
  /** Tokens this answer used: what the model read plus what it wrote. */
  readonly totalTokens?: number;
  /** The model that wrote this answer. */
  readonly modelLabel?: string;
}

export interface PlainChat {
  readonly id: string;
  readonly title: string;
  readonly targetKey: string | null;
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly updatedAt: number;
  /** Temporary chats are not saved and are deleted when you leave them. */
  readonly temporary?: boolean;
}

/** An answer still being written, kept outside the page so it goes on when the page closes. */
export interface PendingAnswer {
  /** Empty until the server has taken the request. */
  readonly jobId: string;
  readonly text: string;
  readonly speed?: number;
  readonly totalTokens?: number;
}

/** About a quarter of what a browser lets one site store; text needs the rest. */
const SAVED_IMAGE_CHARACTERS = 1_500_000;

/**
 * Keeps the newest images on disk and drops older ones, whose text stays. An emptied list tells the
 * page that a message had images.
 */
export function withinImageBudget(
  chats: ReadonlyArray<PlainChat>,
  budget: number = SAVED_IMAGE_CHARACTERS,
): ReadonlyArray<PlainChat> {
  let left = budget;
  return chats.map((chat) => {
    if (!chat.messages.some((message) => message.images?.length)) return chat;
    const messages = chat.messages.toReversed().map((message) => {
      if (!message.images?.length) return message;
      const size = message.images.reduce((sum, image) => sum + image.length, 0);
      if (size > left) return { ...message, images: [] };
      left -= size;
      return message;
    });
    return { ...chat, messages: messages.toReversed() };
  });
}

const SAVED_FILE_CHARACTERS = 1_500_000;

/** The same for attached files: the newest keep their text, older ones only their name. */
export function withinFileBudget(
  chats: ReadonlyArray<PlainChat>,
  budget: number = SAVED_FILE_CHARACTERS,
): ReadonlyArray<PlainChat> {
  let left = budget;
  return chats.map((chat) => {
    let changed = false;
    const messages = chat.messages.toReversed().map((message) => {
      if (message.role !== "user") return message;
      const size = splitChatFiles(message.content).files.reduce(
        (sum, file) => sum + file.text.length,
        0,
      );
      if (size <= left) {
        left -= size;
        return message;
      }
      changed = true;
      return { ...message, content: withoutChatFileText(message.content) };
    });
    return changed ? { ...chat, messages: messages.toReversed() } : chat;
  });
}

interface PlainChatsState {
  /** Answers being written, by chat id. Not saved. */
  readonly pending: Readonly<Record<string, PendingAnswer>>;
  /** The last failure of each chat, by chat id. Not saved. */
  readonly errors: Readonly<Record<string, string>>;
  readonly setPending: (chatId: string, answer: PendingAnswer | null) => void;
  readonly setError: (chatId: string, error: string | null) => void;
  /** Adds a finished answer to a chat without opening it or moving it. */
  readonly appendMessage: (chatId: string, message: ChatMessage) => void;
  /** Sampling settings for new answers. */
  readonly settings: PlainChatOptions;
  readonly setSettings: (settings: PlainChatOptions) => void;
  readonly chats: ReadonlyArray<PlainChat>;
  readonly activeId: string | null;
  /** New chats start temporary while this is on. */
  readonly temporaryByDefault: boolean;
  readonly upsert: (chat: PlainChat) => void;
  readonly remove: (id: string) => void;
  /** Opens a chat (or a new one with null); a temporary chat you leave is deleted. */
  readonly select: (id: string | null) => void;
  readonly setTemporaryByDefault: (on: boolean) => void;
  /** A newer copy from another client: replaces or adds the chat without opening it. */
  readonly applyRemote: (chat: PlainChat) => void;
  /** Deleted on another client. */
  readonly dropRemote: (id: string) => void;
}

export const usePlainChats = create<PlainChatsState>()(
  persist(
    (set) => ({
      chats: [],
      activeId: null,
      temporaryByDefault: false,
      settings: {},
      pending: {},
      errors: {},
      setPending: (chatId, answer) =>
        set((state) => {
          const { [chatId]: _old, ...rest } = state.pending;
          return { pending: answer ? { ...rest, [chatId]: answer } : rest };
        }),
      setError: (chatId, error) =>
        set((state) => {
          const { [chatId]: _old, ...rest } = state.errors;
          return { errors: error ? { ...rest, [chatId]: error } : rest };
        }),
      appendMessage: (chatId, message) =>
        set((state) => ({
          chats: state.chats.map((chat) =>
            chat.id === chatId
              ? { ...chat, messages: [...chat.messages, message], updatedAt: Date.now() }
              : chat,
          ),
        })),
      setSettings: (settings) => set({ settings }),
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
      applyRemote: (chat) =>
        set((state) => ({
          chats: [...state.chats.filter((entry) => entry.id !== chat.id), chat]
            .toSorted((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, 200),
        })),
      dropRemote: (id) =>
        set((state) => ({
          chats: state.chats.filter((entry) => entry.id !== id),
          activeId: state.activeId === id ? null : state.activeId,
        })),
    }),
    {
      name: "t5:plain-chats:v1",
      storage: createJSONStorage(() => localStorage),
      // Temporary chats never reach the disk, so they are gone after a restart too.
      partialize: (state) => ({
        chats: withinFileBudget(withinImageBudget(state.chats.filter((chat) => !chat.temporary))),
        activeId: state.chats.some((chat) => chat.id === state.activeId && !chat.temporary)
          ? state.activeId
          : null,
        temporaryByDefault: state.temporaryByDefault,
        settings: state.settings,
      }),
    },
  ),
);
