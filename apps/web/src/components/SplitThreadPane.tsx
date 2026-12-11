// T5 Code: the right half of the split view. The thread runs as an embedded chat, like a workflow
// pane: the main thread keeps the keyboard shortcuts, the right panel, the terminal and the browser
// preview, so they are never mounted twice (two full chats at once crashed the window).
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Maximize2Icon, XIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { ComposerHandleContext } from "../composerHandleContext";
import type { SideChatParentPanel } from "../lib/sideChatPane";
import { useQuietThreadShell } from "../state/entities";
import { useEnvironmentShellHasSnapshot } from "../state/shell";
import ChatView from "./ChatView";
import { BackgroundThreadContext } from "./chat/backgroundThread";
import { useOpenThreadPage } from "./workflows/WorkflowThreadPane";
import { cn } from "../lib/utils";
import { useThreadTabsStore } from "../threadTabsStore";

/** The thread open on the right, unless it is the one already shown on the left. */
export function useSplitThreadRef(current: ScopedThreadRef | null): ScopedThreadRef | null {
  const split = useThreadTabsStore((state) => state.split);
  if (split === null) return null;
  if (current && scopedThreadKey(current) === split) return null;
  return parseScopedThreadKey(split);
}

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
  const setActivePane = useThreadTabsStore((state) => state.setActivePane);
  // The half clicked last is marked, so it is clear which chat the keyboard is in.
  const paneClass = (pane: "left" | "right") =>
    cn(
      "relative flex min-h-0 min-w-0 after:pointer-events-none after:absolute after:inset-x-0 after:top-0 after:z-20 after:h-0.5 after:transition-colors",
      activePane === pane ? "after:bg-primary/70" : "after:bg-transparent",
    );
  return (
    <div ref={containerRef} className={cn("flex min-h-0 flex-1", dragging && "select-none")}>
      <div
        className={paneClass("left")}
        style={{ flexBasis: `${ratio * 100}%` }}
        onPointerDownCapture={() => setActivePane("left")}
        onFocusCapture={() => setActivePane("left")}
      >
        {props.children}
        {/* The left chat's header keeps room for the window buttons; in split view that room
            sits by the divider, so the left half's close button goes there. */}
        <div className="pointer-events-none absolute end-0 top-0 z-30 flex h-(--workspace-topbar-height) items-center pe-2">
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
        aria-orientation="vertical"
        aria-label={gt`Resize split view`}
        tabIndex={0}
        className="group relative z-10 w-px shrink-0 cursor-col-resize bg-border/70 outline-none"
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragging(true);
        }}
        onPointerMove={(event) => {
          if (!dragging) return;
          const box = containerRef.current?.getBoundingClientRect();
          if (box && box.width > 0) setRatio((event.clientX - box.left) / box.width);
        }}
        onPointerUp={() => setDragging(false)}
        onDoubleClick={() => setRatio(0.5)}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") setRatio(ratio - 0.05);
          if (event.key === "ArrowRight") setRatio(ratio + 0.05);
        }}
      >
        <span
          aria-hidden
          className={cn(
            "absolute inset-y-0 -start-1 w-2 transition-colors group-hover:bg-primary/25 group-focus-visible:bg-primary/40",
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

export function SplitThreadPane({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const openThreadPage = useOpenThreadPage();
  const shell = useQuietThreadShell(threadRef);
  const snapshotLoaded = useEnvironmentShellHasSnapshot(threadRef.environmentId);
  const setSplit = useThreadTabsStore((state) => state.setSplit);
  const openFull = () => {
    setSplit(null);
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
  return (
    // The attribute is how the embedded chat knows the keyboard is meant for it.
    <div data-side-chat-pane className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Right half: the window buttons cover its top-right corner, so the header keeps clear. */}
      <div className="drag-region flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 bg-muted/30 ps-3 pe-1.5 text-xs wco:pe-(--workspace-native-controls-inset)">
        <span className="min-w-0 flex-1 truncate font-medium text-foreground/85">{title}</span>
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
