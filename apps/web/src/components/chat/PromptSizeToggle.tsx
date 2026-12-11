// T5 Code: next to graphify, a switch between the normal and a short system prompt. Short runs
// OpenCode agents with a few lines of instructions and only the core tools, so models with a
// small context window or a low token-per-minute limit (Groq's free tier, small local models)
// can answer. Other agents (Claude, Codex) ignore it.
import type { ModelSelection } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ScrollTextIcon } from "lucide-react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { ComposerIconToggle } from "./ComposerIconToggle";

/** Same id as `PROMPT_SIZE_OPTION` in the OpenCode provider. */
const PROMPT_SIZE_OPTION = "t5PromptSize";

export function withPromptSize<T extends ModelSelection | null | undefined>(
  modelSelection: T,
  short: boolean,
): T {
  if (!modelSelection || !short) return modelSelection;
  const options = (modelSelection.options ?? []).filter(
    (option) => option.id !== PROMPT_SIZE_OPTION,
  );
  return { ...modelSelection, options: [...options, { id: PROMPT_SIZE_OPTION, value: "short" }] };
}

export function PromptSizeToggle() {
  const gt = useGT();
  const short = useClientSettings((settings) => settings.shortSystemPrompt);
  return (
    <ComposerIconToggle
      checked={short}
      label={gt`Short system prompt`}
      tooltip={
        short
          ? gt`Short system prompt: a few lines and core tools only, for small models and low token limits (OpenCode providers).`
          : gt`Normal system prompt with every tool. Click for the short one.`
      }
      icon={ScrollTextIcon}
      onToggle={() => void updateClientSettings({ shortSystemPrompt: !short })}
    />
  );
}
