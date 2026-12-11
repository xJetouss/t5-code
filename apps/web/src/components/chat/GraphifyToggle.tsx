// T5 Code: a checkbox next to Send. When it is on, each message asks the agent to use the
// graphify skill: answer code questions from the project's knowledge graph instead of reading
// whole files, which uses far fewer tokens. T5 installs graphify and its skill on start-up.
import { useGT } from "gt-react";
import { NetworkIcon } from "lucide-react";

import { setThreadComposerToggle, useThreadComposerToggle } from "../../threadComposerToggles";
import { ComposerIconToggle } from "./ComposerIconToggle";

/** The instruction added in front of a message when graphify is on. */
const GRAPHIFY_PROMPT_PREFIX =
  '[graphify] Use the graphify skill to save tokens: if graphify-out/graph.json is missing, run `graphify update .` first (code only, no LLM cost). Answer code questions with `graphify query "<question>"`, `graphify path "A" "B"` or `graphify explain "X"` before grep or reading files, and read only the lines the graph points to. After changing code, run `graphify update .`.';

export function withGraphifyPrefix(text: string, enabled: boolean): string {
  if (!enabled || text.trim().length === 0 || text.startsWith("[graphify]")) return text;
  // Slash commands keep their place at the start of the message.
  if (text.trimStart().startsWith("/")) return text;
  return `${GRAPHIFY_PROMPT_PREFIX}\n\n${text}`;
}

export function GraphifyToggle({ threadKey }: { readonly threadKey: string }) {
  const gt = useGT();
  const enabled = useThreadComposerToggle(threadKey, "graphify");
  return (
    <ComposerIconToggle
      checked={enabled}
      label={gt`Use graphify`}
      tooltip={enabled ? gt`Graphify on: fewer tokens` : gt`Graphify off`}
      icon={NetworkIcon}
      onToggle={() => setThreadComposerToggle(threadKey, "graphify", !enabled)}
    />
  );
}
