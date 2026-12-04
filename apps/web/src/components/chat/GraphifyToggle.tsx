// T5 Code: a checkbox next to Send. When it is on, each message asks the agent to use the
// graphify skill: answer code questions from the project's knowledge graph instead of reading
// whole files, which uses far fewer tokens. T5 installs graphify and its skill on start-up.
import { useGT } from "gt-react";
import { NetworkIcon } from "lucide-react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** The instruction added in front of a message when graphify is on. */
const GRAPHIFY_PROMPT_PREFIX =
  '[graphify] Use the graphify skill to save tokens: if graphify-out/graph.json is missing, run `graphify update .` first (code only, no LLM cost). Answer code questions with `graphify query "<question>"`, `graphify path "A" "B"` or `graphify explain "X"` before grep or reading files, and read only the lines the graph points to. After changing code, run `graphify update .`.';

export function withGraphifyPrefix(text: string, enabled: boolean): string {
  if (!enabled || text.trim().length === 0 || text.startsWith("[graphify]")) return text;
  // Slash commands keep their place at the start of the message.
  if (text.trimStart().startsWith("/")) return text;
  return `${GRAPHIFY_PROMPT_PREFIX}\n\n${text}`;
}

export function GraphifyToggle() {
  const gt = useGT();
  const enabled = useClientSettings((settings) => settings.graphifyEnabled);
  const label = enabled ? gt("Graphify on: fewer tokens") : gt("Graphify off");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            role="checkbox"
            aria-checked={enabled}
            aria-label={gt("Use graphify")}
            onClick={() => void updateClientSettings({ graphifyEnabled: !enabled })}
            className={cn(
              "inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-medium transition-colors",
              enabled
                ? "bg-primary/12 text-primary ring-1 ring-inset ring-primary/30"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          />
        }
      >
        <span
          aria-hidden
          className={cn(
            "grid size-3.5 place-items-center rounded-sm border",
            enabled ? "border-primary bg-primary text-primary-foreground" : "border-border",
          )}
        >
          {enabled ? (
            <svg
              viewBox="0 0 12 12"
              className="size-2.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M2.5 6.2 5 8.5l4.5-5" />
            </svg>
          ) : null}
        </span>
        <NetworkIcon className="size-3.5" aria-hidden />
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}
