// T5 Code: browser-style tabs (optional, Settings → Labs → Tabs). A tab holds a thread or a page;
// the sidebar shows things in the current tab, a middle click or "Open in new tab" adds one.
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  BotIcon,
  CalendarDaysIcon,
  CircleDotIcon,
  GaugeIcon,
  Columns2Icon,
  ExternalLinkIcon,
  GraduationCapIcon,
  MessageCircleIcon,
  MessageSquareIcon,
  PlusIcon,
  SettingsIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { startNewThreadFromContext } from "../lib/chatThreadActions";
import { cn } from "../lib/utils";
import { useQuietThreadShell } from "../state/entities";
import { openThreadPopout } from "../threadPopoutStore";
import { buildThreadRouteParams } from "../threadRoutes";
import { PAGE_TAB_PREFIX, useThreadTabsStore } from "../threadTabsStore";
import { PullRequestGlyph } from "./pullRequest/pullRequestIcons";
import { Menu, MenuItem, MenuPopup, MenuSeparator } from "./ui/menu";

/** The tab key for the place on screen: a thread key, or a page key like "page:/chats". */
function tabKeyForLocation(pathname: string, thread: ScopedThreadRef | null): string | null {
  if (thread) return scopedThreadKey(thread);
  if (pathname === "/" || pathname === "") return null;
  for (const page of [
    "/chats",
    "/workflows",
    "/calendar",
    "/agents",
    "/training",
    "/usage",
    "/issues",
    "/pull-requests",
  ]) {
    if (pathname.startsWith(page)) return `${PAGE_TAB_PREFIX}${page}`;
  }
  return null;
}

function usePageInfo(path: string): { title: string; icon: ReactNode } {
  const gt = useGT();
  const icon = "size-3.5 shrink-0";
  if (path.startsWith("/chats"))
    return { title: gt`Chats`, icon: <MessageCircleIcon className={icon} /> };
  if (path.startsWith("/calendar") || path.startsWith("/workflows"))
    return { title: gt`Workflows`, icon: <CalendarDaysIcon className={icon} /> };
  if (path.startsWith("/usage")) return { title: gt`Usage`, icon: <GaugeIcon className={icon} /> };
  if (path.startsWith("/issues"))
    return { title: gt`Issues`, icon: <CircleDotIcon className={icon} /> };
  if (path.startsWith("/pull-requests"))
    return { title: gt`Pull requests`, icon: <PullRequestGlyph.pullRequest className={icon} /> };
  if (path.startsWith("/agents")) return { title: gt`Agents`, icon: <BotIcon className={icon} /> };
  if (path.startsWith("/training"))
    return { title: gt`Training`, icon: <GraduationCapIcon className={icon} /> };
  return { title: gt`Settings`, icon: <SettingsIcon className={icon} /> };
}

function ThreadTitle({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const shell = useQuietThreadShell(threadRef);
  return <span className="min-w-0 flex-1 truncate">{shell?.title?.trim() || gt`New thread`}</span>;
}

function PageTitle({ path }: { readonly path: string }) {
  const { title, icon } = usePageInfo(path);
  return (
    <>
      <span className="opacity-70">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{title}</span>
    </>
  );
}

const TAB_DRAG_TYPE = "application/x-t5-tab";

function Tab(props: {
  readonly tabKey: string;
  readonly active: boolean;
  readonly inSplit: boolean;
  readonly dropSide: "before" | "after" | null;
  readonly onDropSide: (side: "before" | "after" | null) => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const tabsStore = useThreadTabsStore.getState;
  const { close, closeOthers, move, setSplit, select } = tabsStore();
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const threadRef = props.tabKey.startsWith(PAGE_TAB_PREFIX)
    ? null
    : parseScopedThreadKey(props.tabKey);
  const pagePath = threadRef ? null : props.tabKey.slice(PAGE_TAB_PREFIX.length);
  const go = () => {
    select(props.tabKey);
    if (threadRef) {
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
    } else if (pagePath) {
      void navigate({ to: pagePath });
    }
  };
  return (
    <div
      role="tab"
      aria-selected={props.active}
      tabIndex={0}
      draggable
      className={cn(
        "group relative flex h-8 w-48 max-w-60 min-w-28 shrink cursor-default items-center gap-2 rounded-t-lg ps-3 pe-1.5 text-xs transition-colors duration-150 [-webkit-app-region:no-drag]",
        props.active
          ? "z-10 bg-background font-medium text-foreground"
          : "text-muted-foreground hover:bg-background/50 hover:text-foreground after:absolute after:inset-y-2 after:end-0 after:w-px after:bg-border/70 hover:after:hidden",
      )}
      onClick={(event) => {
        // Clicks in the portaled right-click menu bubble here through React; they are not tab clicks.
        if (!event.currentTarget.contains(event.target as Node)) return;
        go();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.target === event.currentTarget) go();
      }}
      onAuxClick={(event) => {
        if (event.button === 1) close(props.tabKey);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        setMenuAt({ x: event.clientX, y: event.clientY });
      }}
      onDragStart={(event) => {
        event.dataTransfer.setData(TAB_DRAG_TYPE, props.tabKey);
        event.dataTransfer.effectAllowed = "move";
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes(TAB_DRAG_TYPE)) return;
        event.preventDefault();
        const box = event.currentTarget.getBoundingClientRect();
        props.onDropSide(event.clientX < box.left + box.width / 2 ? "before" : "after");
      }}
      onDragLeave={() => props.onDropSide(null)}
      onDrop={(event) => {
        const dragged = event.dataTransfer.getData(TAB_DRAG_TYPE);
        props.onDropSide(null);
        if (!dragged) return;
        event.preventDefault();
        move(dragged, props.tabKey, props.dropSide === "after");
      }}
    >
      {props.dropSide ? (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-y-1 z-20 w-0.5 rounded-full bg-primary",
            props.dropSide === "before" ? "-start-px" : "-end-px",
          )}
        />
      ) : null}
      {threadRef ? (
        <>
          <MessageSquareIcon
            className={cn("size-3.5 shrink-0", props.active ? "text-primary" : "opacity-60")}
            aria-hidden
          />
          <ThreadTitle threadRef={threadRef} />
        </>
      ) : (
        <PageTitle path={pagePath ?? ""} />
      )}
      {props.inSplit ? (
        <Columns2Icon className="size-3 shrink-0 text-primary" aria-label={gt`In split view`} />
      ) : null}
      <button
        type="button"
        aria-label={gt`Close tab`}
        className={cn(
          "grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
          props.active ? "" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
        )}
        onClick={(event) => {
          event.stopPropagation();
          close(props.tabKey);
        }}
      >
        <XIcon className="size-3" aria-hidden />
      </button>
      <Menu open={menuAt !== null} onOpenChange={(open) => !open && setMenuAt(null)}>
        <MenuPopup
          anchor={
            menuAt
              ? { getBoundingClientRect: () => new DOMRect(menuAt.x, menuAt.y, 0, 0) }
              : undefined
          }
          align="start"
          side="bottom"
        >
          {threadRef && !props.active ? (
            <MenuItem onClick={() => setSplit(props.tabKey)}>
              <Columns2Icon className="size-4" aria-hidden />
              {gt`Open in split view`}
            </MenuItem>
          ) : null}
          {threadRef ? (
            <MenuItem onClick={() => void openThreadPopout(threadRef)}>
              <ExternalLinkIcon className="size-4" aria-hidden />
              {gt`Open in new window`}
            </MenuItem>
          ) : null}
          {threadRef ? <MenuSeparator /> : null}
          <MenuItem onClick={() => close(props.tabKey)}>
            <XIcon className="size-4" aria-hidden />
            {gt`Close tab`}
          </MenuItem>
          <MenuItem onClick={() => closeOthers(props.tabKey)}>{gt`Close other tabs`}</MenuItem>
          <MenuSeparator />
          <MenuItem onClick={() => useThreadTabsStore.getState().setEnabled(false)}>
            {gt`Hide tabs`}
          </MenuItem>
        </MenuPopup>
      </Menu>
    </div>
  );
}

export function AppTabsBar(props: {
  readonly current: ScopedThreadRef | null;
  readonly split: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const pathname = useLocation({ select: (location) => location.pathname });
  const tabs = useThreadTabsStore((state) => state.tabs);
  const enabled = useThreadTabsStore((state) => state.enabled);
  const [dropTarget, setDropTarget] = useState<{
    key: string;
    side: "before" | "after";
  } | null>(null);
  const newThread = useHandleNewThread();
  const currentKey = tabKeyForLocation(pathname, props.current);
  const splitKey = props.split ? scopedThreadKey(props.split) : null;
  // What is on screen always has a tab: the current tab shows it, or a new one when asked for.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the saved tab list in step with the router's location
  useEffect(() => {
    if (currentKey !== null) useThreadTabsStore.getState().show(currentKey);
  }, [currentKey]);
  if (!enabled) return null;
  return (
    <div
      role="tablist"
      aria-label={gt`Tabs`}
      className={cn(
        "drag-region flex h-10 shrink-0 items-end gap-0 overflow-x-auto bg-muted/60 px-2 pt-2 [scrollbar-width:none]",
        "transition-[padding] duration-(--panel-animation-duration) ease-out in-data-[sidebar-state=collapsed]:ps-(--workspace-titlebar-content-left)",
        "wco:pe-(--workspace-native-controls-inset)",
      )}
    >
      {tabs.map((key) => (
        <Tab
          key={key}
          tabKey={key}
          active={key === currentKey}
          inSplit={key === splitKey}
          dropSide={dropTarget?.key === key ? dropTarget.side : null}
          onDropSide={(side) =>
            setDropTarget((current) =>
              side ? { key, side } : current?.key === key ? null : current,
            )
          }
        />
      ))}
      <button
        type="button"
        aria-label={gt`New tab`}
        className="ms-1 mb-1 grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground [-webkit-app-region:no-drag] hover:bg-foreground/10 hover:text-foreground"
        onClick={() => {
          useThreadTabsStore.getState().requestNewTab();
          void startNewThreadFromContext({
            activeDraftThread: newThread.activeDraftThread,
            activeThread: newThread.activeThread ?? undefined,
            defaultProjectRef: newThread.defaultProjectRef,
            handleNewThread: newThread.handleNewThread,
          });
        }}
      >
        <PlusIcon className="size-4" aria-hidden />
      </button>
    </div>
  );
}
