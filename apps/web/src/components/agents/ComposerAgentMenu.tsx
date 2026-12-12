// T5 Code: pick an agent for this thread, next to the model: no agent, one of yours, or a new one
// made for this thread. Store agents show up here once downloaded. The agent's instructions,
// rules and plugins go at the top of the message, and its limits (permissions, plan first) are
// applied to the composer.
import type { CustomAgent, ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { BotIcon, ChevronDownIcon, PlusIcon, SettingsIcon } from "lucide-react";
import { useState } from "react";

import { ComposerControl, type ComposerControlSize } from "../chat/ComposerControl";
import { useComposerMenuProps } from "../chat/composerEventScope";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { AgentIcon } from "./AgentIcon";
import { AgentEditorDialog, saveAgents, useCustomAgents } from "./CustomAgents";

const AGENT_BLOCK = /^<agent name="([^"]*)">\n[\s\S]*?\n<\/agent>\n*/;

/** The agent a prompt starts with, if any. */
export function promptAgentName(prompt: string): string | null {
  return AGENT_BLOCK.exec(prompt)?.[1] ?? null;
}

function withAgent(prompt: string, agent: CustomAgent | null): string {
  const rest = prompt.replace(AGENT_BLOCK, "");
  if (!agent) return rest;
  const name = agent.name.replaceAll('"', "'");
  const bullets = (rules: ReadonlyArray<string>) => rules.map((rule) => `- ${rule}`).join("\n");
  const body = [
    agent.instructions,
    agent.allow?.length ? `You may:\n${bullets(agent.allow)}` : "",
    agent.deny?.length ? `You must not:\n${bullets(agent.deny)}` : "",
    agent.tone ? `Tone: ${agent.tone}.` : "",
    agent.language ? `Always answer in ${agent.language}.` : "",
    agent.outputFormat ? `Answer format: ${agent.outputFormat}.` : "",
    agent.knowledge?.length
      ? `Read these first and use them as your knowledge:\n${bullets(agent.knowledge)}`
      : "",
    agent.verify
      ? "Before you say you are done, check your work: run the tests or the build where there are any, and re-read your changes."
      : "",
    agent.plugins === undefined
      ? ""
      : agent.plugins.length > 0
        ? `Use only these plugins (MCP servers): ${agent.plugins.map((id) => `t5-${id}`).join(", ")}.`
        : "Do not use any plugins (MCP servers).",
  ]
    .filter(Boolean)
    .join("\n\n");
  return `<agent name="${name}">\n${body}\n</agent>\n\n${rest}`;
}

export function ComposerAgentMenu(props: {
  readonly size: ComposerControlSize;
  /** The agent the prompt starts with now (`promptAgentName`). */
  readonly activeAgent: string | null;
  readonly disabled?: boolean;
  readonly onPromptEdit: (edit: (prompt: string) => string) => void;
  readonly onRuntimeModeChange: (mode: RuntimeMode) => void;
  readonly onInteractionModeChange: (mode: ProviderInteractionMode) => void;
  readonly planModeSupported: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const agents = useCustomAgents();
  const composerMenuProps = useComposerMenuProps();
  const [creating, setCreating] = useState(false);
  const active = agents.find((agent) => agent.name === props.activeAgent) ?? null;
  const pick = (agent: CustomAgent | null) => {
    props.onPromptEdit((prompt) => withAgent(prompt, agent));
    if (agent?.runtimeMode) props.onRuntimeModeChange(agent.runtimeMode);
    if (props.planModeSupported)
      props.onInteractionModeChange(agent?.planFirst ? "plan" : "default");
  };
  const label = active ? active.name : gt`Agent`;
  return (
    <>
      <Menu>
        <SharedTooltipTrigger
          render={
            <MenuTrigger
              render={
                <ComposerControl
                  size={props.size}
                  disabled={props.disabled}
                  aria-label={gt`Agent: ${{ name: label }}`}
                  className="min-w-0 data-popup-open:bg-accent data-popup-open:text-foreground"
                />
              }
            />
          }
          label={gt`Agent for this message`}
        >
          {active ? <AgentIcon agent={active} /> : <BotIcon aria-hidden className="size-3.5" />}
          <span data-composer-control-label className="max-w-24 truncate">
            {label}
          </span>
          <ChevronDownIcon aria-hidden className="size-3 text-muted-foreground" />
        </SharedTooltipTrigger>
        <MenuPopup side="top" align="start" {...composerMenuProps}>
          <MenuItem onClick={() => pick(null)}>{gt`No agent`}</MenuItem>
          {agents.length > 0 ? (
            <>
              <MenuSeparator />
              <MenuGroup>
                <MenuGroupLabel>{gt`My agents`}</MenuGroupLabel>
                {agents.map((agent) => (
                  <MenuItem key={agent.id} onClick={() => pick(agent)}>
                    <AgentIcon agent={agent} />
                    <span className="min-w-0 flex-1 truncate">{agent.name}</span>
                  </MenuItem>
                ))}
              </MenuGroup>
            </>
          ) : null}
          <MenuSeparator />
          <MenuItem onClick={() => setCreating(true)}>
            <PlusIcon aria-hidden className="size-3.5" />
            {gt`New agent`}
          </MenuItem>
          <MenuItem onClick={() => void navigate({ to: "/agents" })}>
            <SettingsIcon aria-hidden className="size-3.5" />
            {gt`Manage agents`}
          </MenuItem>
        </MenuPopup>
      </Menu>
      {creating ? (
        <AgentEditorDialog
          agent={null}
          open
          onOpenChange={(open) => {
            if (!open) setCreating(false);
          }}
          onSave={(agent) => {
            saveAgents([...agents, agent]);
            pick(agent);
            setCreating(false);
          }}
        />
      ) : null}
    </>
  );
}
