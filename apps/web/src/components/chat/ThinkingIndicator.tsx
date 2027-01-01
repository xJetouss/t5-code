// T5 Code: the animated mark and changing words shown while an agent thinks or works, like the
// Claude app. Settings → General picks the animation (or a random one per run) and the words.
import { THINKING_ANIMATIONS, type ThinkingAnimation } from "@t3tools/contracts/settings";
import { msg, useMessages } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";

export type ThinkingMark = Exclude<ThinkingAnimation, "random">;

const MARKS = THINKING_ANIMATIONS.filter(
  (animation): animation is ThinkingMark => animation !== "random",
);

const THINKING_WORDS = [
  msg("Thinking"),
  msg("Pondering"),
  msg("Mulling it over"),
  msg("Connecting the dots"),
  msg("Reading the room"),
  msg("Untangling"),
  msg("Sketching"),
  msg("Brewing"),
  msg("Weighing options"),
  msg("Piecing it together"),
  msg("Following the thread"),
  msg("Tracing the code"),
  msg("Noodling"),
  msg("Cooking"),
  msg("Crunching"),
  msg("Spelunking"),
  msg("Percolating"),
  msg("Tinkering"),
  msg("Assembling"),
  msg("Distilling"),
  msg("Mapping it out"),
  msg("Drafting"),
  msg("Cross-checking"),
  msg("Lining things up"),
  msg("Ruminating"),
  msg("Deliberating"),
  msg("Exploring"),
  msg("Zeroing in"),
  msg("Polishing"),
  msg("Almost there"),
];

const WORD_INTERVAL_MS = 2600;

/** One animation per chat: a random pick is fixed by the chat's key, so every row agrees. */
function markForKey(key: string): ThinkingMark {
  let hash = 0;
  for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return MARKS[Math.abs(hash) % MARKS.length] ?? "spark";
}

/** The animation this chat shows: the chosen one, or one picked for the chat at random. */
export function useThinkingMark(chatKey: string): ThinkingMark {
  const chosen = useClientSettings((settings) => settings.thinkingAnimation);
  return chosen === "random" ? markForKey(chatKey) : chosen;
}

export function ThinkingMarkIcon({
  mark: kind,
  className,
}: {
  mark: ThinkingMark;
  className?: string | undefined;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn("t5-think relative inline-flex size-4 shrink-0 text-foreground", className)}
      data-mark={kind}
    >
      {renderMark(kind)}
    </span>
  );
}

function renderMark(kind: ThinkingMark): ReactNode {
  switch (kind) {
    case "spark":
      return (
        <svg viewBox="0 0 16 16" className="t5-think-spark size-4" fill="currentColor">
          {[0, 45, 90, 135].map((angle) => (
            <rect
              key={angle}
              x="7.1"
              y="1"
              width="1.8"
              height="14"
              rx="0.9"
              transform={`rotate(${angle} 8 8)`}
            />
          ))}
        </svg>
      );
    case "orbit":
      return (
        <>
          <span className="t5-think-core" />
          <span className="t5-think-orbit">
            <span />
          </span>
        </>
      );
    case "pulse":
      return (
        <>
          <span className="t5-think-pulse-ring" />
          <span className="t5-think-pulse-dot" />
        </>
      );
    case "wave":
    case "bars":
      return (
        <span className={kind === "wave" ? "t5-think-wave" : "t5-think-bars"}>
          <span />
          <span />
          <span />
          <span />
        </span>
      );
    case "dots":
      return (
        <span className="t5-think-dots">
          <span />
          <span />
          <span />
        </span>
      );
    case "morph":
      return <span className="t5-think-morph" />;
    case "ripple":
      return (
        <span className="t5-think-ripple">
          <span />
          <span />
          <span />
        </span>
      );
    case "helix":
      return (
        <span className="t5-think-helix">
          <span />
          <span />
        </span>
      );
    case "bounce":
      return <span className="t5-think-bounce" />;
    case "flip":
      return <span className="t5-think-flip" />;
    case "comet":
      return <span className="t5-think-comet" />;
    case "grid":
      return (
        <span className="t5-think-grid">
          {Array.from({ length: 9 }, (_, index) => (
            <span
              key={index}
              style={{ animationDelay: `${((index % 3) + Math.floor(index / 3)) * 110}ms` }}
            />
          ))}
        </span>
      );
    case "breathe":
      return <span className="t5-think-breathe" />;
    case "brain":
      // A brain outline whose two halves light up in turn, with sparks travelling between them.
      return (
        <svg
          viewBox="0 0 24 24"
          className="t5-think-brain size-4"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path
            className="t5-brain-left"
            d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"
          />
          <path
            className="t5-brain-right"
            d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"
          />
          <circle
            className="t5-brain-spark"
            cx="12"
            cy="9"
            r="1.2"
            fill="currentColor"
            stroke="none"
          />
          <circle
            className="t5-brain-spark t5-brain-spark-2"
            cx="12"
            cy="14"
            r="1.2"
            fill="currentColor"
            stroke="none"
          />
        </svg>
      );
    case "typing":
      return (
        <span className="t5-think-typing">
          <span />
          <span />
          <span />
          <i />
        </span>
      );
  }
}

/** "Thinking" that changes to other words every few seconds, when that setting is on. Call it
 * once per row: the row renders its label twice (plain and under the shimmer). */
export function useThinkingWord(fallback: string): ReactNode {
  const m = useMessages();
  const enabled = useClientSettings((settings) => settings.thinkingWords);
  const [index, setIndex] = useState(() => Math.floor(Math.random() * THINKING_WORDS.length));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- interval timer that rotates the word while the row is mounted
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(
      () =>
        setIndex(
          (current) => (current + 1 + Math.floor(Math.random() * 3)) % THINKING_WORDS.length,
        ),
      WORD_INTERVAL_MS,
    );
    return () => window.clearInterval(timer);
  }, [enabled]);
  if (!enabled) return fallback;
  const word = THINKING_WORDS[index] ?? THINKING_WORDS[0]!;
  return (
    <span key={index} className="t5-think-word">
      {m(word)}…
    </span>
  );
}
