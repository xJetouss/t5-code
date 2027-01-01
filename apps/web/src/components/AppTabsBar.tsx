// T5 Code: browser-style tabs, one bar per pane of the workspace. A tab holds a thread, a new
// thread or a page; tabs drag between panes, onto a pane's edge (a new pane) or into a pane.
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  CircleDotIcon,
  GaugeIcon,
  Columns2Icon,
  LayoutGridIcon,
  ExternalLinkIcon,
  CodeXmlIcon,
  MessageCircleIcon,
  Maximize2Icon,
  Rows2Icon,
  RulerIcon,
  SettingsIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "../lib/utils";
import { useQuietThreadShell } from "../state/entities";
import { openThreadPopout } from "../threadPopoutStore";
import {
  DRAFT_TAB_PREFIX,
  MAX_PANES,
  PAGE_TAB_PREFIX,
  type SplitLayout,
  treePreset,
  useThreadTabsStore,
} from "../threadTabsStore";
import { PullRequestGlyph } from "./pullRequest/pullRequestIcons";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "./ui/menu";

/** The tab key for the place on screen: a thread key, or a page key like "page:/chats". */
export function tabKeyForLocation(
  pathname: string,
  thread: ScopedThreadRef | null,
  draftId: string | null,
): string | null {
  if (thread) return scopedThreadKey(thread);
  if (draftId) return `${DRAFT_TAB_PREFIX}${draftId}`;
  if (pathname === "/" || pathname === "") return null;
  for (const page of ["/chats", "/usage", "/issues", "/pull-requests"]) {
    if (pathname.startsWith(page)) return `${PAGE_TAB_PREFIX}${page}`;
  }
  return null;
}

function usePageInfo(path: string): { title: string; icon: ReactNode } {
  const gt = useGT();
  const icon = "size-3.5 shrink-0";
  if (path.startsWith("/chats"))
    return { title: gt`Chats`, icon: <MessageCircleIcon className={icon} /> };
  if (path.startsWith("/usage")) return { title: gt`Usage`, icon: <GaugeIcon className={icon} /> };
  if (path.startsWith("/issues"))
    return { title: gt`Issues`, icon: <CircleDotIcon className={icon} /> };
  if (path.startsWith("/pull-requests"))
    return { title: gt`Pull requests`, icon: <PullRequestGlyph.pullRequest className={icon} /> };
  return { title: gt`Settings`, icon: <SettingsIcon className={icon} /> };
}

function ThreadTitle({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const shell = useQuietThreadShell(threadRef);
  return <span className="min-w-0 flex-1 truncate">{shell?.title?.trim() || gt`New thread`}</span>;
}

function PageTitle({ path, current }: { readonly path: string; readonly current: boolean }) {
  const { title, icon } = usePageInfo(path);
  return (
    <>
      <span className={cn("flex", current ? "text-primary" : "opacity-60")}>{icon}</span>
      <span className="min-w-0 flex-1 truncate">{title}</span>
    </>
  );
}

export const TAB_DRAG_TYPE = "application/x-t5-tab";

/** What a dragged tab carries: its key and the pane it comes from. */
export function readTabDrag(data: DataTransfer): { key: string; pane: number } | null {
  try {
    const parsed = JSON.parse(data.getData(TAB_DRAG_TYPE)) as { key?: unknown; pane?: unknown };
    return typeof parsed.key === "string" && typeof parsed.pane === "number"
      ? { key: parsed.key, pane: parsed.pane }
      : null;
  } catch {
    return null;
  }
}

function Tab(props: {
  readonly tabKey: string;
  readonly paneIndex: number;
  readonly active: boolean;
  readonly paneFocused: boolean;
  readonly dropSide: "before" | "after" | null;
  readonly onDropSide: (side: "before" | "after" | null) => void;
}) {
  const gt = useGT();
  const tabsStore = useThreadTabsStore.getState;
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const isPage = props.tabKey.startsWith(PAGE_TAB_PREFIX);
  const isDraft = props.tabKey.startsWith(DRAFT_TAB_PREFIX);
  const threadRef = isPage || isDraft ? null : parseScopedThreadKey(props.tabKey);
  const pagePath = isPage ? props.tabKey.slice(PAGE_TAB_PREFIX.length) : null;
  // The workspace navigates to the focused pane's active tab.
  const go = () => tabsStore().focusPane(props.paneIndex, props.tabKey);
  const close = () => tabsStore().closeTab(props.paneIndex, props.tabKey);
  const current = props.active && props.paneFocused;
  return (
    <div
      role="tab"
      aria-selected={props.active}
      tabIndex={0}
      draggable
      className={cn(
        "group relative flex h-8 w-48 max-w-60 min-w-24 shrink cursor-default items-center gap-2 rounded-t-lg border border-b-0 ps-3 pe-1.5 text-xs transition-colors duration-150 [-webkit-app-region:no-drag]",
        props.active
          ? "z-10 border-foreground/20 bg-background font-medium text-foreground"
          : "border-foreground/10 bg-background/35 text-muted-foreground hover:border-foreground/20 hover:bg-background/70 hover:text-foreground",
        // The stripe marks the tab the keyboard acts on, also between panes.
        current &&
          "before:absolute before:inset-x-2 before:-top-px before:h-0.5 before:rounded-full before:bg-primary",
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
        if (event.button === 1) close();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        setMenuAt({ x: event.clientX, y: event.clientY });
      }}
      onDragStart={(event) => {
        event.dataTransfer.setData(
          TAB_DRAG_TYPE,
          JSON.stringify({ key: props.tabKey, pane: props.paneIndex }),
        );
        event.dataTransfer.effectAllowed = "move";
        tabsStore().setTabDrag({ key: props.tabKey, pane: props.paneIndex });
      }}
      onDragEnd={() => {
        tabsStore().setSplitDropHint(null);
        tabsStore().setTabDrag(null);
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes(TAB_DRAG_TYPE)) return;
        event.preventDefault();
        event.stopPropagation();
        tabsStore().setSplitDropHint(null);
        const box = event.currentTarget.getBoundingClientRect();
        props.onDropSide(event.clientX < box.left + box.width / 2 ? "before" : "after");
      }}
      onDragLeave={() => props.onDropSide(null)}
      onDrop={(event) => {
        const dragged = readTabDrag(event.dataTransfer);
        props.onDropSide(null);
        if (!dragged) return;
        event.preventDefault();
        event.stopPropagation();
        tabsStore().moveTab(
          dragged.key,
          dragged.pane,
          props.paneIndex,
          props.tabKey,
          props.dropSide === "after",
        );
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
      {pagePath !== null ? (
        <PageTitle path={pagePath} current={current} />
      ) : (
        <>
          <CodeXmlIcon
            className={cn("size-3.5 shrink-0", current ? "text-primary" : "opacity-60")}
            aria-hidden
          />
          {threadRef ? (
            <ThreadTitle threadRef={threadRef} />
          ) : (
            <span className="min-w-0 flex-1 truncate italic">{gt`New thread`}</span>
          )}
        </>
      )}
      <button
        type="button"
        aria-label={gt`Close tab`}
        className={cn(
          "grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
          props.active ? "" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
        )}
        onClick={(event) => {
          event.stopPropagation();
          close();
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
          {tabsStore().panes.length < MAX_PANES ? (
            <MenuItem onClick={() => tabsStore().splitWith(props.tabKey, "right", props.paneIndex)}>
              <Columns2Icon className="size-4" aria-hidden />
              {gt`Open in split view`}
            </MenuItem>
          ) : null}
          {threadRef ? (
            <MenuItem
              onClick={() => {
                close();
                void openThreadPopout(threadRef, () => import("./threadPopoutChat"));
              }}
            >
              <ExternalLinkIcon className="size-4" aria-hidden />
              {gt`Open in new window`}
            </MenuItem>
          ) : null}
          <MenuSeparator />
          <MenuItem onClick={close}>
            <XIcon className="size-4" aria-hidden />
            {gt`Close tab`}
          </MenuItem>
          <MenuItem onClick={() => tabsStore().closeOtherTabs(props.paneIndex, props.tabKey)}>
            {gt`Close other tabs`}
          </MenuItem>
          <MenuSeparator />
          <MenuItem onClick={() => tabsStore().setEnabled(false)}>{gt`Hide tabs`}</MenuItem>
        </MenuPopup>
      </Menu>
    </div>
  );
}

/** The tab bar of one pane. */
export function PaneTabsBar(props: {
  readonly paneIndex: number;
  /** The bar reaches the window's own buttons (top-right), so it keeps clear of them. */
  readonly reachesWindowControls: boolean;
  /** The bar starts at the window's left edge when the sidebar is collapsed. */
  readonly reachesSidebar: boolean;
}) {
  const gt = useGT();
  const pane = useThreadTabsStore((state) => state.panes[props.paneIndex]);
  const paneCount = useThreadTabsStore((state) => state.panes.length);
  const focused = useThreadTabsStore((state) => state.focused === props.paneIndex);
  const [dropTarget, setDropTarget] = useState<{
    key: string;
    side: "before" | "after";
  } | null>(null);
  if (!pane) return null;
  const tabsStore = useThreadTabsStore.getState;
  return (
    <div
      role="tablist"
      aria-label={gt`Tabs`}
      className={cn(
        "drag-region flex h-10 shrink-0 items-end gap-1 overflow-x-auto bg-muted/60 px-2 pt-2 [scrollbar-width:none]",
        props.reachesSidebar &&
          "transition-[padding] duration-(--panel-animation-duration) ease-out in-data-[sidebar-state=collapsed]:ps-(--workspace-titlebar-content-left)",
        props.reachesWindowControls && "wco:pe-(--workspace-native-controls-inset)",
      )}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes(TAB_DRAG_TYPE)) return;
        event.preventDefault();
        event.stopPropagation();
        tabsStore().setSplitDropHint(null);
      }}
      onDrop={(event) => {
        // Dropped on the bar but not on a tab: the end of this pane's tabs.
        const dragged = readTabDrag(event.dataTransfer);
        if (!dragged) return;
        event.preventDefault();
        event.stopPropagation();
        tabsStore().moveTab(dragged.key, dragged.pane, props.paneIndex, null, false);
      }}
    >
      {pane.tabs.map((key) => (
        <Tab
          key={key}
          tabKey={key}
          paneIndex={props.paneIndex}
          active={key === pane.active}
          paneFocused={focused}
          dropSide={dropTarget?.key === key ? dropTarget.side : null}
          onDropSide={(side) =>
            setDropTarget((current) =>
              side ? { key, side } : current?.key === key ? null : current,
            )
          }
        />
      ))}
      {paneCount > 1 ? (
        <div className="ms-auto mb-1 flex shrink-0 items-center gap-0.5 ps-2 [-webkit-app-region:no-drag]">
          <PaneLayoutMenu paneIndex={props.paneIndex} paneCount={paneCount} />
          <button
            type="button"
            aria-label={gt`Show only this pane`}
            className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
            onClick={() => tabsStore().maximizePane(props.paneIndex)}
          >
            <Maximize2Icon className="size-3.5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label={gt`Close this pane`}
            className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
            onClick={() => tabsStore().closePane(props.paneIndex)}
          >
            <XIcon className="size-3.5" aria-hidden />
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** The split view manager: the layout of all panes, and this pane's place in it. */
function PaneLayoutMenu(props: { readonly paneIndex: number; readonly paneCount: number }) {
  const gt = useGT();
  const layout = useThreadTabsStore((state) => treePreset(state.tree));
  const store = useThreadTabsStore.getState;
  const { paneIndex, paneCount } = props;
  const stacked = layout === "column";
  return (
    <Menu>
      <MenuTrigger
        render={
          <button
            type="button"
            aria-label={gt`Split view layout`}
            className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-foreground/10 hover:text-foreground data-popup-open:bg-foreground/10"
          />
        }
      >
        <LayoutGridIcon className="size-3.5" aria-hidden />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuGroup>
          <MenuGroupLabel>{gt`Layout`}</MenuGroupLabel>
          <MenuRadioGroup
            value={layout}
            onValueChange={(value) => store().setLayout(value as SplitLayout)}
          >
            <MenuRadioItem value="row">
              <span className="flex items-center gap-2">
                <Columns2Icon className="size-4" aria-hidden />
                {gt`Side by side`}
              </span>
            </MenuRadioItem>
            <MenuRadioItem value="column">
              <span className="flex items-center gap-2">
                <Rows2Icon className="size-4" aria-hidden />
                {gt`Stacked`}
              </span>
            </MenuRadioItem>
            <MenuRadioItem value="grid" disabled={paneCount < 3}>
              <span className="flex items-center gap-2">
                <LayoutGridIcon className="size-4" aria-hidden />
                {paneCount === 3 ? gt`One left, two stacked right` : gt`Grid (3 or 4 panes)`}
              </span>
            </MenuRadioItem>
            <MenuRadioItem value="grid-right" disabled={paneCount !== 3}>
              <span className="flex items-center gap-2">
                <LayoutGridIcon className="size-4 -scale-x-100" aria-hidden />
                {gt`Two stacked left, one right`}
              </span>
            </MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>
        <MenuSeparator />
        <MenuItem disabled={paneIndex === 0} onClick={() => store().movePane(paneIndex, -1)}>
          {stacked ? (
            <ArrowUpIcon className="size-4" aria-hidden />
          ) : (
            <ArrowLeftIcon className="size-4" aria-hidden />
          )}
          {stacked ? gt`Move pane up` : gt`Move pane earlier`}
        </MenuItem>
        <MenuItem
          disabled={paneIndex >= paneCount - 1}
          onClick={() => store().movePane(paneIndex, 1)}
        >
          {stacked ? (
            <ArrowDownIcon className="size-4" aria-hidden />
          ) : (
            <ArrowRightIcon className="size-4" aria-hidden />
          )}
          {stacked ? gt`Move pane down` : gt`Move pane later`}
        </MenuItem>
        <MenuItem onClick={() => store().resetSizes()}>
          <RulerIcon className="size-4" aria-hidden />
          {gt`Equal sizes`}
        </MenuItem>
        <MenuSeparator />
        <MenuItem onClick={() => store().maximizePane(paneIndex)}>
          <Maximize2Icon className="size-4" aria-hidden />
          {gt`Close the other panes`}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
