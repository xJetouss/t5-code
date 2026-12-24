// T5 Code: in chat mode the sidebar lists the chats instead of the threads, in the same rows.
import { msg, useGT, useMessages } from "gt-react";
import { EyeOffIcon, MessageCircleIcon, SearchIcon, SquarePenIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { activePaneIndex, PAGE_TAB_PREFIX, useThreadTabsStore } from "../../threadTabsStore";
import {
  formatRelativeElapsed,
  relativeTimeElapsedMs,
} from "@t3tools/client-runtime/relative-time";
import { SidebarHeaderIconButton } from "../sidebar/SidebarThreadHeader";
import { SidebarContent, SidebarGroup, SidebarInput } from "../ui/sidebar";
import { type PlainChat, usePlainChats } from "./plainChatsStore";

const CHATS_TAB_KEY = `${PAGE_TAB_PREFIX}/chats`;

/**
 * Whether the sidebar lists chats. With several panes it follows the active pane (a Chats pane
 * beside a thread pane); otherwise it follows the route.
 */
export function useSidebarShowsChats(routeShowsChats: boolean): boolean {
  const paneShowsChats = useThreadTabsStore((state) =>
    state.panes.length > 1 ? state.panes[activePaneIndex(state)]?.active === CHATS_TAB_KEY : null,
  );
  return paneShowsChats ?? routeShowsChats;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function ChatTime({ updatedAt }: { readonly updatedAt: number }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  const elapsedMs = relativeTimeElapsedMs(
    new Date(updatedAt).toISOString(),
    Date.parse(`${nowMinute}:00.000Z`),
  );
  if (elapsedMs === null) return null;
  const parts = formatRelativeElapsed(elapsedMs, m);
  return <>{parts.suffix === null ? m(msg({ context: "relative time" })`now`) : parts.value}</>;
}

function ChatRow({ chat, active }: { readonly chat: PlainChat; readonly active: boolean }) {
  const gt = useGT();
  const store = usePlainChats.getState;
  const writing = usePlainChats((state) => state.pending[chat.id] !== undefined);
  return (
    <div
      className={cn(
        "group/sidebar-row relative flex min-h-9 w-full items-center gap-2 rounded-md ps-2.5 pe-1.5 text-sm",
        active
          ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
          : "text-sidebar-foreground hover:bg-sidebar-row-hover",
      )}
    >
      <button
        type="button"
        aria-current={active ? "page" : undefined}
        className="flex min-w-0 flex-1 items-center gap-2 self-stretch rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        onClick={() => store().select(chat.id)}
      >
        <MessageCircleIcon
          className={cn(
            "size-3.5 shrink-0",
            writing ? "text-primary" : "text-(--sidebar-icon-color)",
          )}
          aria-hidden
        />
        <span className="min-w-0 flex-1 truncate">{chat.title}</span>
        {chat.temporary ? (
          <EyeOffIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        ) : null}
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums group-hover/sidebar-row:hidden group-focus-within/sidebar-row:hidden">
          {writing ? gt`Writing…` : <ChatTime updatedAt={chat.updatedAt} />}
        </span>
      </button>
      <button
        type="button"
        aria-label={gt`Delete chat`}
        className="hidden size-6 shrink-0 place-items-center rounded-md text-muted-foreground outline-none group-hover/sidebar-row:grid group-focus-within/sidebar-row:grid hover:bg-foreground/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        onClick={() => store().remove(chat.id)}
      >
        <Trash2Icon className="size-3.5" aria-hidden />
      </button>
    </div>
  );
}

export function ChatHistorySidebar() {
  const gt = useGT();
  const chats = usePlainChats((state) => state.chats);
  const activeId = usePlainChats((state) => state.activeId);
  const nowMinute = useNowMinute();
  const [query, setQuery] = useState("");
  const store = usePlainChats.getState;
  const needle = query.trim().toLowerCase();
  const shown = chats.filter(
    (chat) =>
      (!chat.temporary || chat.id === activeId) &&
      (needle === "" ||
        chat.title.toLowerCase().includes(needle) ||
        chat.messages.some((message) => message.content.toLowerCase().includes(needle))),
  );
  // Grouped by age like the chat lists people know: today, this week, older.
  const now = Date.parse(`${nowMinute}:00.000Z`);
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  const groups = [
    { label: gt`Today`, chats: shown.filter((chat) => chat.updatedAt >= startOfToday) },
    {
      label: gt`Previous 7 days`,
      chats: shown.filter(
        (chat) => chat.updatedAt < startOfToday && chat.updatedAt >= startOfToday - 7 * DAY_MS,
      ),
    },
    {
      label: gt`Older`,
      chats: shown.filter((chat) => chat.updatedAt < startOfToday - 7 * DAY_MS),
    },
  ].filter((group) => group.chats.length > 0);
  return (
    <SidebarContent className="min-h-full">
      <SidebarGroup>
        <div className="flex flex-col gap-1">
          <div className="isolate flex items-center gap-1">
            <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
              <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" aria-hidden />
              <SidebarInput
                nativeInput
                type="search"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
                placeholder={gt({ context: "search field placeholder" })`Search`}
                aria-label={gt`Search chats`}
                className="min-w-0 flex-1"
              />
            </div>
            <SidebarHeaderIconButton label={gt`New chat`} onClick={() => store().select(null)}>
              <SquarePenIcon />
            </SidebarHeaderIconButton>
          </div>
          <nav className="mt-1 flex flex-col gap-3" aria-label={gt`Chat history`}>
            {shown.length === 0 ? (
              <p className="px-2.5 py-1 text-xs text-muted-foreground">
                {needle ? gt`No chat matches.` : gt`No chats yet.`}
              </p>
            ) : null}
            {groups.map((group) => (
              <section key={group.label} className="flex flex-col gap-px">
                <h2 className="px-2.5 pb-1 text-xs font-medium text-sidebar-muted-foreground">
                  {group.label}
                </h2>
                {group.chats.map((chat) => (
                  <ChatRow key={chat.id} chat={chat} active={chat.id === activeId} />
                ))}
              </section>
            ))}
          </nav>
        </div>
      </SidebarGroup>
    </SidebarContent>
  );
}
