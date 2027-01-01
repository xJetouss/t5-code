// T5 Code: the workspace. One to four panes in a layout tree of row and column splits, each with its
// own tabs, and a divider with a grip between them. The focused pane shows what the router shows: the full chat
// with its terminal, right panel and details. The other panes show their active thread as an
// embedded chat (never two full chats: that crashed the window); their panel buttons focus them.
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeProjectRef,
} from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { CodeXmlIcon, Maximize2Icon } from "lucide-react";
import { type CSSProperties, Fragment, type ReactNode, useEffect, useRef, useState } from "react";

import { ComposerHandleContext } from "../composerHandleContext";
import type { SideChatParentPanel } from "../lib/sideChatPane";
import { useProject, useQuietThreadShell } from "../state/entities";
import { useEnvironmentShellHasSnapshot } from "../state/shell";
import ChatView from "./ChatView";
import { BackgroundThreadContext, HiddenThreadContext } from "./chat/backgroundThread";
import { cn } from "../lib/utils";
import { useOpenTabKey } from "../hooks/useOpenTabKey";
import { ChatsPage } from "./chats/ChatsPage";
import {
  activePaneIndex,
  CHATS_TAB_KEY,
  DRAFT_TAB_PREFIX,
  type DropHint,
  dropHintAt,
  type LayoutNode,
  PAGE_TAB_PREFIX,
  type SplitPanel,
  useThreadTabsStore,
} from "../threadTabsStore";
import { PaneTabsBar, readTabDrag, TAB_DRAG_TYPE } from "./AppTabsBar";
import { PanelLayoutControls } from "./chat/PanelLayoutControls";

/**
 * Where a drop lands in a pane: a half (a new pane there) or the whole pane (a new tab). For a
 * half, the pane's content already moves to the other half.
 */
function DropOverlay({ zone }: { readonly zone: DropHint["zone"] }) {
  const gt = useGT();
  const box: CSSProperties =
    zone === "left"
      ? { inset: "0 50% 0 0" }
      : zone === "right"
        ? { inset: "0 0 0 50%" }
        : zone === "top"
          ? { inset: "0 0 50% 0" }
          : zone === "bottom"
            ? { inset: "50% 0 0 0" }
            : { inset: 0 };
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute z-50 m-1.5 grid place-items-center rounded-xl border border-primary/50 bg-primary/12 text-sm font-medium text-foreground shadow-sm"
      style={box}
    >
      {zone === "center" ? gt`Drop to add a tab here` : gt`Drop to open in split view`}
    </div>
  );
}

/**
 * A pane's only tab dragged onto the upper or lower half of the other pane: the whole workspace
 * previews the two stacked, the other pane on one half and the dragged one on the other.
 */
function RestackOverlay({ zone }: { readonly zone: "top" | "bottom" }) {
  const gt = useGT();
  const stays = (
    <div className="grid flex-1 place-items-center rounded-xl border border-dashed border-border bg-muted/50 text-sm text-muted-foreground">
      {zone === "bottom" ? gt`This pane moves up` : gt`This pane moves down`}
    </div>
  );
  const moved = (
    <div className="grid flex-1 place-items-center rounded-xl border border-primary/50 bg-primary/12 text-sm font-medium text-foreground shadow-sm">
      {zone === "bottom" ? gt`Drop to place it below` : gt`Drop to place it above`}
    </div>
  );
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 z-50 flex flex-col gap-1.5 bg-background/70 p-1.5 backdrop-blur-xs"
    >
      {zone === "bottom" ? stays : moved}
      {zone === "bottom" ? moved : stays}
    </div>
  );
}

/** The bar between two panes: drag to resize, arrow keys to nudge, double-click for equal sizes. */
function PaneDivider(props: {
  /** A horizontal bar (panes above and below) instead of a vertical one. */
  readonly column: boolean;
  readonly container: React.RefObject<HTMLDivElement | null>;
  /** Where the bar now sits, as a fraction of the container's width or height. */
  readonly position: number;
  readonly onMove: (fraction: number) => void;
  readonly style?: CSSProperties;
}) {
  const gt = useGT();
  const [dragging, setDragging] = useState(false);
  const move = (clientX: number, clientY: number) => {
    const box = props.container.current?.getBoundingClientRect();
    if (!box) return;
    props.onMove(
      props.column
        ? (clientY - box.top) / Math.max(1, box.height)
        : (clientX - box.left) / Math.max(1, box.width),
    );
  };
  return (
    <div
      role="separator"
      aria-label={gt`Resize panes`}
      tabIndex={0}
      aria-orientation={props.column ? "horizontal" : "vertical"}
      aria-valuenow={Math.round(props.position * 100)}
      className={cn(
        "group relative z-10 flex shrink-0 items-center justify-center bg-border/60 outline-none transition-colors hover:bg-primary/30 focus-visible:bg-primary/40",
        props.column ? "h-1.5 w-full cursor-row-resize" : "w-1.5 cursor-col-resize",
        dragging && "bg-primary/40",
      )}
      style={props.style}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragging(true);
      }}
      onPointerMove={(event) => {
        if (dragging) move(event.clientX, event.clientY);
      }}
      onPointerUp={() => setDragging(false)}
      onDoubleClick={() => useThreadTabsStore.getState().resetSizes()}
      onKeyDown={(event) => {
        if (event.key === (props.column ? "ArrowUp" : "ArrowLeft"))
          props.onMove(props.position - 0.05);
        if (event.key === (props.column ? "ArrowDown" : "ArrowRight"))
          props.onMove(props.position + 0.05);
      }}
    >
      {/* The grip: always visible, so the bar reads as something to drag. */}
      <span
        aria-hidden
        className={cn(
          "rounded-full bg-muted-foreground/45 transition-colors group-hover:bg-primary",
          props.column ? "h-1 w-10" : "h-10 w-1",
        )}
      />
    </div>
  );
}

/** A pane that is not focused: its thread as an embedded chat, or a card for a page. */
function BackgroundPane(props: {
  readonly paneIndex: number;
  readonly tabKey: string | null;
  readonly hidden: boolean;
}) {
  const gt = useGT();
  const focus = () => useThreadTabsStore.getState().focusPane(props.paneIndex);
  const threadRef =
    props.tabKey &&
    !props.tabKey.startsWith(PAGE_TAB_PREFIX) &&
    !props.tabKey.startsWith(DRAFT_TAB_PREFIX)
      ? parseScopedThreadKey(props.tabKey)
      : null;
  if (threadRef) {
    return (
      <HiddenThreadContext value={props.hidden}>
        <SplitThreadPane key={props.tabKey} paneIndex={props.paneIndex} threadRef={threadRef} />
      </HiddenThreadContext>
    );
  }
  return (
    <button
      type="button"
      className="grid min-h-0 flex-1 place-items-center bg-background text-sm text-muted-foreground hover:bg-accent/30"
      onClick={focus}
    >
      <span className="flex items-center gap-2">
        <CodeXmlIcon className="size-4" aria-hidden />
        {props.tabKey?.startsWith(DRAFT_TAB_PREFIX)
          ? gt`New thread: click to write here`
          : props.tabKey
            ? gt`Click to show this page here`
            : gt`Empty pane. Drag a tab or thread here.`}
      </span>
    </button>
  );
}

function SplitThreadPane({
  threadRef,
  paneIndex,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly paneIndex: number;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(threadRef);
  const project = useProject(
    shell?.projectId ? scopeProjectRef(threadRef.environmentId, shell.projectId) : null,
  );
  const snapshotLoaded = useEnvironmentShellHasSnapshot(threadRef.environmentId);
  const focus = () => useThreadTabsStore.getState().focusPane(paneIndex);
  // The terminal, right panel and details card live in the focused chat: focus this pane, then
  // its chat opens the panel (see pendingPanel in ChatView).
  const openPanel = (panel: SplitPanel) => {
    useThreadTabsStore.getState().setPendingPanel({ threadKey: scopedThreadKey(threadRef), panel });
    focus();
  };
  // Diffs and shell commands belong to the full thread view, so both focus this pane.
  const panel: SideChatParentPanel = {
    hostRef: threadRef,
    openToolDiff: focus,
    runShellCommand: focus,
  };
  if (shell === null) {
    return (
      <p className="p-3 text-xs text-muted-foreground" role="status">
        {snapshotLoaded ? gt`This thread is no longer there.` : gt`Loading the thread…`}
      </p>
    );
  }
  const title = shell.title?.trim() || gt`New thread`;
  const projectName = project?.title?.trim() || null;
  return (
    // The attribute is how the embedded chat knows the keyboard is meant for it.
    <div data-side-chat-pane className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 bg-background ps-5 pe-2 text-xs">
        {/* Same breadcrumb as the main chat header: project / thread. */}
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
          {projectName ? (
            <>
              <span className="truncate text-muted-foreground">{projectName}</span>
              <span aria-hidden className="text-muted-foreground/50">
                /
              </span>
            </>
          ) : null}
          <span className="truncate font-medium text-foreground">{title}</span>
        </span>
        <PanelLayoutControls
          terminalAvailable
          terminalOpen={false}
          terminalShortcutLabel={null}
          threadPanelOpen={false}
          threadPanelPresentation="inline"
          threadPanelShortcutLabel={null}
          rightPanelAvailable
          rightPanelOpen={false}
          rightPanelShortcutLabel={null}
          onToggleTerminal={() => openPanel("terminal")}
          onToggleThreadPanel={() => openPanel("details")}
          onToggleRightPanel={() => openPanel("right")}
        />
        <button
          type="button"
          aria-label={gt`Make this the main pane`}
          className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={focus}
        >
          <Maximize2Icon className="size-3.5" aria-hidden />
        </button>
      </div>
      <BackgroundThreadContext value>
        <ComposerHandleContext value={null}>
          <ChatView
            environmentId={threadRef.environmentId}
            threadId={threadRef.threadId}
            routeKind="server"
            embedded={panel}
          />
        </ComposerHandleContext>
      </BackgroundThreadContext>
    </div>
  );
}

/**
 * The panes with their tab bars. `content` is what the router shows; it goes in the focused pane.
 * `currentKey` is its tab key (null on the start page).
 */
export function Workspace(props: {
  readonly content: ReactNode;
  readonly currentKey: string | null;
  readonly showTabs: boolean;
  /** Under Settings, Usage or Local models: kept mounted and inert, its listeners stand down. */
  readonly background?: boolean;
}) {
  const background = props.background === true;
  const panes = useThreadTabsStore((state) => state.panes);
  const focused = useThreadTabsStore((state) => state.focused);
  const active = useThreadTabsStore(activePaneIndex);
  const tree = useThreadTabsStore((state) => state.tree);
  const hint = useThreadTabsStore((state) => state.splitDropHint);
  const openTabKey = useOpenTabKey();
  const { currentKey } = props;

  // What the router shows is the focused pane's active tab.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the saved panes in step with the router's location
  useEffect(() => {
    if (currentKey !== null) useThreadTabsStore.getState().show(currentKey);
  }, [currentKey]);
  // A tab clicked, closed or moved in the store: the router follows the focused pane.
  const focusedActive = panes[focused]?.active ?? null;
  const lastActive = useRef<string | null | undefined>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- navigates when the focused pane's active tab changes in the store
  useEffect(() => {
    const previous = lastActive.current;
    lastActive.current = focusedActive;
    // The first render follows the address the window opened with.
    if (previous === undefined || previous === focusedActive) return;
    if (focusedActive !== currentKey) openTabKey(focusedActive);
  }, [focusedActive, currentKey, openTabKey]);

  const multi = panes.length > 1;
  const showBars = props.showTabs || multi;
  // The panes at the top left and top right corners meet the sidebar and the window buttons.
  const corner = (node: LayoutNode, side: "start" | "end"): string | null =>
    node.kind === "pane"
      ? node.id
      : corner(
          (node.dir === "row" && side === "end"
            ? node.children[node.children.length - 1]
            : node.children[0])!,
          side,
        );
  const sidebarPaneId = corner(tree, "start");
  const controlsPaneId = corner(tree, "end");

  // Two panes and one moving onto the other's upper or lower half: the whole layout previews.
  const restackZone =
    hint?.restack && panes.length === 2 && (hint.zone === "top" || hint.zone === "bottom")
      ? hint.zone
      : null;
  const renderPane = (pane: (typeof panes)[number], index: number, style: CSSProperties) => {
    const preview =
      restackZone === null && hint?.pane === index && hint.zone !== "center" ? hint.zone : null;
    const leaving = hint?.restack?.fromPane === index;
    return (
      <section
        key={pane.id}
        data-workspace-pane={index}
        data-active-pane={multi && index === active ? "" : undefined}
        className={cn(
          "relative flex min-h-0 min-w-0 flex-col",
          // Drawn above the content (an inset ring on the section would sit under it).
          "data-active-pane:after:pointer-events-none data-active-pane:after:absolute data-active-pane:after:inset-0 data-active-pane:after:z-40 data-active-pane:after:ring-1 data-active-pane:after:ring-ring/70 data-active-pane:after:ring-inset",
        )}
        style={style}
        onPointerDownCapture={() => useThreadTabsStore.getState().activatePane(index)}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes(TAB_DRAG_TYPE)) return;
          event.preventDefault();
          useThreadTabsStore
            .getState()
            .setSplitDropHint(dropHintAt({ x: event.clientX, y: event.clientY }));
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null))
            useThreadTabsStore.getState().setSplitDropHint(null);
        }}
        onDrop={(event) => {
          const store = useThreadTabsStore.getState();
          const dragged = readTabDrag(event.dataTransfer);
          const at = dropHintAt({ x: event.clientX, y: event.clientY });
          store.setSplitDropHint(null);
          if (!dragged || !at) return;
          event.preventDefault();
          store.setTabDrag(null);
          // A sidebar row is dragged from no pane: it opens beside or in the pane.
          if (dragged.pane < 0) store.splitWith(dragged.key, at.zone, at.pane);
          else if (at.zone === "center")
            store.moveTab(dragged.key, dragged.pane, at.pane, null, false);
          else if (at.restack) store.restackPane(at.restack.fromPane, at.pane, at.zone);
          else store.splitWith(dragged.key, at.zone, at.pane);
        }}
      >
        {showBars ? (
          <PaneTabsBar
            paneIndex={index}
            reachesSidebar={pane.id === sidebarPaneId}
            reachesWindowControls={pane.id === controlsPaneId}
          />
        ) : null}
        {/* The chat header's fixed title-bar buttons belong to this pane (the transform
          makes it their containing block); the tab bar above keeps clear of the window's. */}
        <div
          className={cn(
            "relative flex min-h-0 min-w-0 flex-1 transform-gpu",
            (preview === "top" || preview === "bottom") && "flex-col",
          )}
          style={
            showBars
              ? ({
                  "--workspace-native-controls-inset": "0px",
                  "--workspace-controls-right": "0.75rem",
                  "--workspace-controls-top": "0px",
                } as CSSProperties)
              : undefined
          }
        >
          {pane.active === CHATS_TAB_KEY && (multi || currentKey === CHATS_TAB_KEY) ? (
            // One element in focused and background panes alike, so focusing keeps the draft.
            <div className="flex min-h-0 min-w-0 flex-1 *:h-full! *:min-h-0">
              <ChatsPage />
            </div>
          ) : index === focused ? (
            props.content
          ) : (
            <BackgroundPane paneIndex={index} tabKey={pane.active} hidden={background} />
          )}
          {/* While a tab is dragged to a side, the content makes room for the new pane. */}
          {preview ? (
            <div
              aria-hidden
              className="shrink-0 basis-1/2"
              style={{ order: preview === "left" || preview === "top" ? -1 : 1 }}
            />
          ) : null}
          {hint?.pane === index && restackZone === null ? <DropOverlay zone={hint.zone} /> : null}
          {/* The pane whose only tab is dragged away moves as a whole. */}
          {leaving && restackZone === null && hint?.pane !== index ? (
            <div
              aria-hidden
              className="pointer-events-none absolute inset-0 z-50 bg-background/60"
            />
          ) : null}
        </div>
      </section>
    );
  };

  const renderNode = (node: LayoutNode, path: ReadonlyArray<number>, style: CSSProperties) => {
    if (node.kind === "pane") {
      const index = panes.findIndex((pane) => pane.id === node.id);
      const pane = panes[index];
      return pane ? renderPane(pane, index, style) : null;
    }
    return (
      <SplitNodeView
        key={path.join(".") || "root"}
        node={node}
        path={path}
        style={style}
        renderChild={(child, childPath, childStyle) => renderNode(child, childPath, childStyle)}
      />
    );
  };
  return (
    <div inert={background} className="relative flex h-svh min-h-0 min-w-0 flex-1 md:h-dvh">
      {restackZone ? <RestackOverlay zone={restackZone} /> : null}
      {renderNode(multi ? tree : { kind: "pane", id: panes[0]?.id ?? "" }, [], {
        flexBasis: 0,
        flexGrow: 1,
      })}
    </div>
  );
}

/** One split of the layout tree: its children in a row or a column, with dividers between. */
function SplitNodeView(props: {
  readonly node: Extract<LayoutNode, { kind: "split" }>;
  readonly path: ReadonlyArray<number>;
  readonly style: CSSProperties;
  readonly renderChild: (
    child: LayoutNode,
    path: ReadonlyArray<number>,
    style: CSSProperties,
  ) => ReactNode;
}) {
  const { node, path } = props;
  const containerRef = useRef<HTMLDivElement>(null);
  const column = node.dir === "column";
  const before = (index: number) => node.sizes.slice(0, index).reduce((sum, size) => sum + size, 0);
  return (
    <div
      ref={containerRef}
      className={cn("flex min-h-0 min-w-0", column && "flex-col")}
      style={props.style}
    >
      {node.children.map((child, index) => (
        <Fragment key={child.kind === "pane" ? child.id : `split-${index}`}>
          {index > 0 ? (
            <PaneDivider
              column={column}
              container={containerRef}
              position={before(index)}
              onMove={(fraction) => useThreadTabsStore.getState().setDivider(path, index, fraction)}
            />
          ) : null}
          {props.renderChild(child, [...path, index], {
            flexBasis: 0,
            flexGrow: node.sizes[index] ?? 1,
          })}
        </Fragment>
      ))}
    </div>
  );
}
