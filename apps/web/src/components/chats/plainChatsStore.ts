// T5 Code: the Chats tab's conversations and chat settings, kept in this browser profile. Shared
// by the Chats page and the chat history that replaces the thread list in the sidebar.
import type { PlainChatMessage, PlainChatOptions } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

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
        chats: state.chats.filter((chat) => !chat.temporary),
        activeId: state.chats.some((chat) => chat.id === state.activeId && !chat.temporary)
          ? state.activeId
          : null,
        temporaryByDefault: state.temporaryByDefault,
        settings: state.settings,
      }),
    },
  ),
);
