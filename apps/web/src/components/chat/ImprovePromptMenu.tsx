// T5 Code: right-click selected text in the composer → "Improve prompt". The model set in
// Settings → Routing ("Improve prompt") rewrites the selection and the rewrite replaces it.
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PenLineIcon, XIcon } from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import { ThinkingMarkIcon, useThinkingMark } from "./ThinkingIndicator";
import { ActivityShimmerOverlay } from "./TimelineRowParts";

export interface ImprovePromptRequest {
  readonly x: number;
  readonly y: number;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** Centred above the composer box; at the selection when the box is not mounted. */
function busyPosition(anchor: HTMLElement | null, request: ImprovePromptRequest) {
  if (anchor === null) return { left: request.x, top: request.y };
  const box = anchor.getBoundingClientRect();
  return {
    left: box.left + box.width / 2,
    top: box.top - 8,
    transform: "translate(-50%, -100%)",
  };
}

export function ImprovePromptMenu(props: {
  readonly environmentId: EnvironmentId;
  readonly request: ImprovePromptRequest | null;
  readonly onClose: () => void;
  /** The composer box; the working indicator sits centred just above it. */
  readonly anchorRef: RefObject<HTMLElement | null>;
  /** Puts the rewrite in place of the selection; false when the draft changed meanwhile. */
  readonly onReplace: (request: ImprovePromptRequest, text: string) => boolean;
}) {
  const gt = useGT();
  const improve = useAtomCommand(serverEnvironment.promptImprove, { reportFailure: false });
  const [busySince, setBusySince] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const cancelled = useRef(false);
  const mark = useThinkingMark("improve-prompt");
  const busy = busySince !== null;
  const { request, onClose } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one-second timer for the elapsed time while the model works
  useEffect(() => {
    if (busySince === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [busySince]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the floating menu on outside clicks and Escape (window listeners)
  useEffect(() => {
    if (request === null || busy) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent && event.key !== "Escape") return;
      if (
        event instanceof PointerEvent &&
        event.target instanceof Element &&
        event.target.closest("[data-improve-prompt-menu]")
      ) {
        return;
      }
      onClose();
    };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", close, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("keydown", close, true);
      window.removeEventListener("blur", close);
    };
  }, [request, onClose, busy]);

  if (request === null) return null;

  const run = async () => {
    cancelled.current = false;
    setBusySince(Date.now());
    setNow(Date.now());
    const result = await improve({
      environmentId: props.environmentId,
      input: { text: request.text },
    });
    setBusySince(null);
    onClose();
    if (cancelled.current) return;
    if (result._tag !== "Success" || !result.value.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not improve the prompt`,
        description:
          result._tag === "Success"
            ? (result.value.message ?? gt`The model returned nothing.`)
            : gt`The server did not answer.`,
      });
      return;
    }
    if (!props.onReplace(request, result.value.text)) {
      toastManager.add({
        type: "warning",
        title: gt`The draft changed meanwhile`,
        description: gt`Select the text again and retry.`,
      });
    }
  };

  if (busy) {
    const label = gt`Improving prompt`;
    const seconds = Math.max(0, Math.round((now - busySince) / 1000));
    return (
      <div
        data-improve-prompt-menu
        role="status"
        className="fixed z-50 flex items-center gap-2 rounded-full bg-popover py-1.5 ps-2.5 pe-1.5 text-sm text-popover-foreground shadow-lg/10 ring-1 ring-primary/30"
        style={busyPosition(props.anchorRef.current, request)}
      >
        <ThinkingMarkIcon mark={mark} className="text-primary" />
        <span className="relative text-muted-foreground">
          {label}
          <ActivityShimmerOverlay>{label}</ActivityShimmerOverlay>
        </span>
        <span className="text-xs text-muted-foreground/70 tabular-nums">{seconds}s</span>
        <button
          type="button"
          aria-label={gt`Cancel`}
          className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => {
            cancelled.current = true;
            setBusySince(null);
            onClose();
          }}
        >
          <XIcon className="size-3.5" aria-hidden />
        </button>
      </div>
    );
  }

  return (
    <div
      data-improve-prompt-menu
      role="menu"
      className="fixed z-50 min-w-44 rounded-lg border bg-popover p-1 text-sm text-popover-foreground shadow-lg/10"
      style={{ left: request.x, top: request.y }}
    >
      <button
        type="button"
        role="menuitem"
        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start hover:bg-accent"
        onClick={() => void run()}
      >
        <PenLineIcon className="size-4 text-primary" aria-hidden />
        {gt`Improve prompt`}
      </button>
    </div>
  );
}
