// T5 Code: a switch next to Graphify. When it is on, each message asks the agent to answer in the
// caveman skill's voice: the answer first, no filler, every technical fact kept. That cuts the
// output tokens of a reply by about two thirds. The caveman skills live in ~/.claude/skills.
import { useGT } from "gt-react";
import { MessageSquareDashedIcon } from "lucide-react";

import { setThreadComposerToggle, useThreadComposerToggle } from "../../threadComposerToggles";
import { ComposerIconToggle } from "./ComposerIconToggle";

/** The instruction added in front of a message when caveman is on. */
const CAVEMAN_PROMPT_PREFIX =
  "[caveman] Use the caveman skill to save tokens: answer terse, answer first, no greeting, recap or filler. Keep every code block, command, path, number and error exactly. Plain words for anything risky.";

export function withCavemanPrefix(text: string, enabled: boolean): string {
  if (!enabled || text.trim().length === 0 || text.includes("[caveman]")) return text;
  // Slash commands keep their place at the start of the message.
  if (text.trimStart().startsWith("/")) return text;
  return `${CAVEMAN_PROMPT_PREFIX}

${text}`;
}

export function CavemanToggle({ threadKey }: { readonly threadKey: string }) {
  const gt = useGT();
  const enabled = useThreadComposerToggle(threadKey, "caveman");
  return (
    <ComposerIconToggle
      checked={enabled}
      label={gt`Caveman mode`}
      tooltip={enabled ? gt`Caveman on: short answers, fewer tokens` : gt`Caveman off`}
      icon={MessageSquareDashedIcon}
      onToggle={() => setThreadComposerToggle(threadKey, "caveman", !enabled)}
    />
  );
}
