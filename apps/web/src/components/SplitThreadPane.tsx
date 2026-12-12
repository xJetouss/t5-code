// T5 Code: the right half of the split view. The thread runs as an embedded chat, like a workflow
// pane: the main thread keeps the keyboard shortcuts, the right panel, the terminal and the browser
// preview, so they are never mounted twice (two full chats at once crashed the window).
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeProjectRef,
} from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Maximize2Icon, XIcon } from "lucide-react";
import { type CSSProperties, type ReactNode, useRef, useState } from "react";

import { ComposerHandleContext } from "../composerHandleContext";
import type { SideChatParentPanel } from "../lib/sideChatPane";
import { useProject, useQuietThreadShell } from "../state/entities";
import { useEnvironmentShellHasSnapshot } from "../state/shell";
import ChatView from "./ChatView";
import { BackgroundThreadContext } from "./chat/backgroundThread";
import { useOpenThreadPage } from "./workflows/WorkflowThreadPane";
import { cn } from "../lib/utils";
import { type SplitPanel, useThreadTabsStore } from "../threadTabsStore";
import { PanelLayoutControls } from "./chat/PanelLayoutControls";

/** The thread open on the right, unless it is the one already shown on the left. */
export function useSplitThreadRef(current: ScopedThreadRef | null): ScopedThreadRef | null {
  const split = useThreadTabsStore((state) => state.split);
  if (split === null) return null;
  if (current && scopedThreadKey(current) === split) return null;
  return parseScopedThreadKey(split);
}

/** Width of the window's own minimize, maximize and close buttons (zero without overlay). */
const NATIVE_INSET = "calc(100vw - env(titlebar-area-width, 100vw) - env(titlebar-area-x, 0px))";

/** The two halves of split view with a divider that drags to resize; double-click resets it. */
export function SplitLayout(props: {
  readonly children: ReactNode;
  readonly split: ReactNode;
  /** Closes the left half; the right thread becomes the main one. */
  readonly onCloseLeft: () => void;
}) {
  const gt = useGT();
  const ratio = useThreadTabsStore((state) => state.splitRatio);
  const setRatio = useThreadTabsStore((state) => state.setSplitRatio);
  const containerRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const activePane = useThreadTabsStore((state) => state.activePane);
  const column = useThreadTabsStore((state) => state.splitDirection) === "column";
  const setActivePane = useThreadTabsStore((state) => state.setActivePane);
  // The half clicked last is marked, so it is clear which chat the keyboard is in.
  const paneClass = (pane: "left" | "right") =>
    cn(
      "relative flex min-h-0 min-w-0 after:pointer-events-none after:absolute after:inset-x-0 after:top-0 after:z-20 after:h-0.5 after:transition-colors",
      activePane === pane ? "after:bg-primary/70" : "after:bg-transparent",
    );
  return (
    <div
      ref={containerRef}
      className={cn("flex min-h-0 flex-1", column && "flex-col", dragging && "select-none")}
    >
      {/* The left chat's title-bar buttons are fixed to the window's top-right corner. The
          transform makes this half their containing block, so they sit at its own corner, left
          of its close button, and the right half's header stays uncovered. */}
      <div
        className={cn(paneClass("left"), "transform-gpu")}
        style={
          {
            flexBasis: `${ratio * 100}%`,
            // Stacked, the top half reaches the window's own buttons, so everything keeps clear.
            "--workspace-controls-right": `calc(${column ? NATIVE_INSET : "0px"} + 4rem)`,
            "--workspace-native-controls-inset": `calc(${column ? NATIVE_INSET : "0px"} + 4.25rem)`,
          } as CSSProperties
        }
        onPointerDownCapture={() => setActivePane("left")}
        onFocusCapture={() => setActivePane("left")}
      >
        {props.children}
        {/* The left chat's header keeps room for the window buttons; in split view that room
            sits by the divider, so the left half's close button goes there. */}
        <div
          className="pointer-events-none absolute end-0 top-0 z-30 flex h-(--workspace-topbar-height) items-center pe-2"
          style={column ? { insetInlineEnd: NATIVE_INSET } : undefined}
        >
          <button
            type="button"
            aria-label={gt`Show only this thread`}
            className="pointer-events-auto grid size-6 place-items-center rounded-md text-muted-foreground [-webkit-app-region:no-drag] hover:bg-accent hover:text-foreground"
            onClick={() => useThreadTabsStore.getState().setSplit(null)}
          >
            <Maximize2Icon className="size-3.5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label={gt`Close this half`}
            className="pointer-events-auto grid size-6 place-items-center rounded-md text-muted-foreground [-webkit-app-region:no-drag] hover:bg-accent hover:text-foreground"
            onClick={props.onCloseLeft}
          >
            <XIcon className="size-3.5" aria-hidden />
          </button>
        </div>
      </div>
      <div
        role="separator"
        aria-label={gt`Resize split view`}
        tabIndex={0}
        aria-orientation={column ? "horizontal" : "vertical"}
        className={cn(
          "group relative z-10 shrink-0 bg-border/70 outline-none",
          column ? "h-px w-full cursor-row-resize" : "w-px cursor-col-resize",
        )}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragging(true);
        }}
        onPointerMove={(event) => {
          if (!dragging) return;
          const box = containerRef.current?.getBoundingClientRect();
          if (!box) return;
          if (column) {
            if (box.height > 0) setRatio((event.clientY - box.top) / box.height);
          } else if (box.width > 0) setRatio((event.clientX - box.left) / box.width);
        }}
        onPointerUp={() => setDragging(false)}
        onDoubleClick={() => setRatio(0.5)}
        onKeyDown={(event) => {
          if (event.key === (column ? "ArrowUp" : "ArrowLeft")) setRatio(ratio - 0.05);
          if (event.key === (column ? "ArrowDown" : "ArrowRight")) setRatio(ratio + 0.05);
        }}
      >
        <span
          aria-hidden
          className={cn(
            "absolute transition-colors group-hover:bg-primary/25 group-focus-visible:bg-primary/40",
            column ? "inset-x-0 -top-1 h-2" : "inset-y-0 -start-1 w-2",
            dragging && "bg-primary/40",
          )}
        />
      </div>
      <div
        className={cn(paneClass("right"), "flex-1 flex-col")}
        onPointerDownCapture={() => setActivePane("right")}
        onFocusCapture={() => setActivePane("right")}
      >
        {props.split}
      </div>
    </div>
  );
}

export function SplitThreadPane({
  threadRef,
  mainRef,
}: {
  readonly threadRef: ScopedThreadRef;
  /** The thread in the left half; the panel buttons swap it to the right. */
  readonly mainRef: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const openThreadPage = useOpenThreadPage();
  const shell = useQuietThreadShell(threadRef);
  const project = useProject(
    shell?.projectId ? scopeProjectRef(threadRef.environmentId, shell.projectId) : null,
  );
  const snapshotLoaded = useEnvironmentShellHasSnapshot(threadRef.environmentId);
  const setSplit = useThreadTabsStore((state) => state.setSplit);
  const openFull = () => {
    setSplit(null);
    openThreadPage(threadRef);
  };
  // The terminal, right panel and details card live in the main chat: swap the halves, then the
  // main chat opens the panel (see pendingPanel in ChatView).
  const openPanel = (panel: SplitPanel) => {
    const store = useThreadTabsStore.getState();
    store.setPendingPanel({ threadKey: scopedThreadKey(threadRef), panel });
    setSplit(mainRef ? scopedThreadKey(mainRef) : null);
    openThreadPage(threadRef);
  };
  // Diffs and shell commands belong to the full thread view, so both open it there.
  const panel: SideChatParentPanel = {
    hostRef: threadRef,
    openToolDiff: openFull,
    runShellCommand: openFull,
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
      {/* Right half: the window buttons cover its top-right corner, so the header keeps clear. */}
      <div className="drag-region flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 bg-background ps-5 pe-2 text-xs wco:pe-(--workspace-native-controls-inset)">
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
          aria-label={gt`Open as the main thread`}
          className="grid size-6 place-items-center rounded-md text-muted-foreground [-webkit-app-region:no-drag] hover:bg-accent hover:text-foreground"
          onClick={openFull}
        >
          <Maximize2Icon className="size-3.5" aria-hidden />
        </button>
        <button
          type="button"
          aria-label={gt`Close this half`}
          className="grid size-6 place-items-center rounded-md text-muted-foreground [-webkit-app-region:no-drag] hover:bg-accent hover:text-foreground"
          onClick={() => setSplit(null)}
        >
          <XIcon className="size-3.5" aria-hidden />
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
