// @effect-diagnostics cryptoRandomUUID:off
// T5 Code: the user's own agents and the agent store. An agent is a role (instructions, rules of
// what it may and may not do, the plugins it may use, limits), not a provider; threads and
// workflows pick one, and it runs on whatever model they use. Store agents are usable only once
// they are added to "My agents".
import {
  AGENT_PRESETS,
  MCP_CATALOG,
  type AgentPreset,
  type CustomAgent,
  type ProjectIconColor,
  type RuntimeMode,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  DownloadIcon,
  PencilIcon,
  PlusIcon,
  StoreIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { createElement, useId, useState } from "react";

import { cn } from "~/lib/utils";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { lucideIconByName } from "../../lib/lucideIconByName";
import { filterProjectIconNames, PROJECT_ICON_COLORS } from "../../projectIconOptions";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { runtimeModeConfig } from "../chat/runtimeModeConfig";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { ScrollArea } from "../ui/scroll-area";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { AgentIcon } from "./AgentIcon";

const RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

const EMPTY_AGENTS: ReadonlyArray<CustomAgent> = [];

export function useCustomAgents(): ReadonlyArray<CustomAgent> {
  return useClientSettings((settings) => settings.customAgents ?? EMPTY_AGENTS);
}

export const saveAgents = (agents: ReadonlyArray<CustomAgent>) =>
  void updateClientSettings({ customAgents: [...agents] });

const newAgentId = () => `agent-${crypto.randomUUID().slice(0, 8)}`;

function agentFromPreset(preset: AgentPreset): CustomAgent {
  return {
    id: newAgentId(),
    name: preset.name,
    icon: preset.icon,
    color: preset.color,
    description: preset.description,
    instructions: preset.instructions,
    allow: [...preset.allow],
    deny: [...preset.deny],
    presetId: preset.id,
    ...(preset.runtimeMode ? { runtimeMode: preset.runtimeMode } : {}),
    ...(preset.planFirst ? { planFirst: true } : {}),
  };
}

/** Installed plugins (MCP servers T5 added), by catalog id and name. */
function useInstalledPlugins(): ReadonlyArray<{ readonly id: string; readonly name: string }> {
  const resolve = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const query = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.mcpStoreList({ environmentId, input: {} }),
    resolve,
  );
  const installed = query.data?.installed ?? {};
  return MCP_CATALOG.filter((entry) => (installed[entry.id]?.length ?? 0) > 0).map((entry) => ({
    id: entry.id,
    name: entry.name,
  }));
}

/** One rule per line, as typed in a textarea. */
const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

function IconPicker(props: {
  readonly icon: string;
  readonly color: ProjectIconColor;
  readonly onIcon: (icon: string) => void;
  readonly onColor: (color: ProjectIconColor) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [query, setQuery] = useState("");
  const icons = filterProjectIconNames(query);
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={gt`Icon colour`}>
        {PROJECT_ICON_COLORS.map((option) => (
          <button
            key={option.value}
            type="button"
            aria-label={messages(option.label)}
            aria-pressed={props.color === option.value}
            className={cn(
              "size-5 rounded-full border-2 border-transparent",
              option.swatchClassName,
              props.color === option.value && "border-foreground/64",
            )}
            onClick={() => props.onColor(option.value)}
          />
        ))}
      </div>
      <Input
        type="text"
        role="searchbox"
        value={query}
        placeholder={gt`Search icons`}
        onChange={(event) => setQuery(event.currentTarget.value)}
      />
      <div className="h-32">
        <ScrollArea scrollFade>
          <div className="grid grid-cols-10 gap-1 p-0.5">
            {icons.map((name) => {
              const icon = lucideIconByName(name);
              return icon ? (
                <button
                  key={name}
                  type="button"
                  aria-label={name}
                  aria-pressed={props.icon === name}
                  className={cn(
                    "flex aspect-square items-center justify-center rounded-md border border-transparent hover:bg-accent",
                    props.icon === name && "border-border bg-accent",
                  )}
                  onClick={() => props.onIcon(name)}
                >
                  {createElement(icon, { className: "size-4", "aria-hidden": true })}
                </button>
              ) : null;
            })}
          </div>
        </ScrollArea>
      </div>
    </div>
  );
}

export function AgentEditorDialog(props: {
  readonly agent: CustomAgent | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSave: (agent: CustomAgent) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const formId = useId();
  const plugins = useInstalledPlugins();
  const start = props.agent;
  const [name, setName] = useState(start?.name ?? "");
  const [icon, setIcon] = useState(start?.icon ?? "bot");
  const [color, setColor] = useState<ProjectIconColor>(start?.color ?? "blue");
  const [description, setDescription] = useState(start?.description ?? "");
  const [instructions, setInstructions] = useState(start?.instructions ?? "");
  const [allow, setAllow] = useState((start?.allow ?? []).join("\n"));
  const [deny, setDeny] = useState((start?.deny ?? []).join("\n"));
  // null: every installed plugin.
  const [chosenPlugins, setChosenPlugins] = useState<ReadonlyArray<string> | null>(
    start?.plugins ?? null,
  );
  const [runtimeMode, setRuntimeMode] = useState<RuntimeMode | null>(start?.runtimeMode ?? null);
  const [planFirst, setPlanFirst] = useState(start?.planFirst ?? false);
  const [tone, setTone] = useState(start?.tone ?? "");
  const [language, setLanguage] = useState(start?.language ?? "");
  const [outputFormat, setOutputFormat] = useState(start?.outputFormat ?? "");
  const [knowledge, setKnowledge] = useState((start?.knowledge ?? []).join("\n"));
  const [verify, setVerify] = useState(start?.verify ?? false);
  const canSave = name.trim().length > 0 && instructions.trim().length > 0;
  const togglePlugin = (id: string) => {
    const current = chosenPlugins ?? plugins.map((plugin) => plugin.id);
    setChosenPlugins(
      current.includes(id) ? current.filter((other) => other !== id) : [...current, id],
    );
  };
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{start ? gt`Edit agent` : gt`New agent`}</DialogTitle>
          <DialogDescription>
            {gt`A role with its own instructions, rules and connectors. Pick it in a thread or a workflow.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (!canSave) return;
              const allowRules = lines(allow);
              const denyRules = lines(deny);
              props.onSave({
                id: start?.id ?? newAgentId(),
                name: name.trim(),
                icon,
                color,
                ...(description.trim() ? { description: description.trim() } : {}),
                instructions: instructions.trim(),
                ...(allowRules.length > 0 ? { allow: allowRules } : {}),
                ...(denyRules.length > 0 ? { deny: denyRules } : {}),
                ...(chosenPlugins !== null ? { plugins: [...chosenPlugins] } : {}),
                ...(start?.modelSelection ? { modelSelection: start.modelSelection } : {}),
                ...(runtimeMode ? { runtimeMode } : {}),
                ...(planFirst ? { planFirst: true } : {}),
                ...(tone.trim() ? { tone: tone.trim() } : {}),
                ...(language.trim() ? { language: language.trim() } : {}),
                ...(outputFormat.trim() ? { outputFormat: outputFormat.trim() } : {}),
                ...(lines(knowledge).length > 0 ? { knowledge: lines(knowledge) } : {}),
                ...(verify ? { verify: true } : {}),
                ...(start?.presetId ? { presetId: start.presetId } : {}),
              });
            }}
          >
            <div className="flex items-end gap-3">
              <AgentIcon agent={{ icon, color }} tile />
              <div className="grid flex-1 gap-1.5">
                <Label htmlFor={`${formId}-name`}>{gt`Name`}</Label>
                <Input
                  id={`${formId}-name`}
                  value={name}
                  autoFocus
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
            </div>
            <IconPicker icon={icon} color={color} onIcon={setIcon} onColor={setColor} />
            <div className="grid gap-1.5">
              <Label htmlFor={`${formId}-description`}>{gt`What it is for (optional)`}</Label>
              <Input
                id={`${formId}-description`}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`${formId}-instructions`}>{gt`Instructions`}</Label>
              <Textarea
                id={`${formId}-instructions`}
                rows={5}
                value={instructions}
                onChange={(event) => setInstructions(event.target.value)}
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor={`${formId}-allow`}>{gt`May do (one per line)`}</Label>
                <Textarea
                  id={`${formId}-allow`}
                  rows={4}
                  value={allow}
                  placeholder={gt`Read files`}
                  onChange={(event) => setAllow(event.target.value)}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={`${formId}-deny`}>{gt`Must not do (one per line)`}</Label>
                <Textarea
                  id={`${formId}-deny`}
                  rows={4}
                  value={deny}
                  placeholder={gt`Push to the remote`}
                  onChange={(event) => setDeny(event.target.value)}
                />
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <AgentChoice
                id={`${formId}-tone`}
                label={gt`Tone`}
                value={tone}
                onChange={setTone}
                options={[gt`concise`, gt`detailed`, gt`friendly`, gt`formal`, gt`like a teacher`]}
              />
              <AgentChoice
                id={`${formId}-language`}
                label={gt`Answer language`}
                value={language}
                onChange={setLanguage}
                options={["English", "Deutsch", "Español", "Français", "日本語"]}
              />
              <AgentChoice
                id={`${formId}-format`}
                label={gt`Answer format`}
                value={outputFormat}
                onChange={setOutputFormat}
                options={[gt`bullet points`, gt`short prose`, gt`code only`, gt`a table`]}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`${formId}-knowledge`}>
                {gt`Knowledge: files, folders or URLs it reads first (one per line)`}
              </Label>
              <Textarea
                id={`${formId}-knowledge`}
                rows={2}
                value={knowledge}
                placeholder={gt`docs/architecture.md`}
                onChange={(event) => setKnowledge(event.target.value)}
              />
            </div>
            <label className="flex items-center justify-between gap-3 text-sm">
              <span>{gt`Check its work before it finishes (tests, build, re-read)`}</span>
              <Switch checked={verify} onCheckedChange={(checked) => setVerify(Boolean(checked))} />
            </label>
            <div className="grid gap-1.5">
              <Label>{gt`Connectors it may use`}</Label>
              {plugins.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {gt`No plugins installed yet. Add some in Settings, Plugins.`}
                </p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {plugins.map((plugin) => {
                    const on = chosenPlugins === null || chosenPlugins.includes(plugin.id);
                    return (
                      <Button
                        key={plugin.id}
                        type="button"
                        size="xs"
                        variant={on ? "secondary" : "outline"}
                        onClick={() => togglePlugin(plugin.id)}
                      >
                        {on ? <CheckIcon className="size-3.5" aria-hidden /> : null}
                        {plugin.name}
                      </Button>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="grid gap-1.5">
              <Label>{gt`Most it may do without asking`}</Label>
              <div className="flex flex-wrap gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant={runtimeMode === null ? "secondary" : "outline"}
                  onClick={() => setRuntimeMode(null)}
                >
                  {gt`Thread's choice`}
                </Button>
                {RUNTIME_MODES.map((mode) => {
                  const Icon = runtimeModeConfig[mode].icon;
                  return (
                    <Button
                      key={mode}
                      type="button"
                      size="xs"
                      variant={runtimeMode === mode ? "secondary" : "outline"}
                      onClick={() => setRuntimeMode(mode)}
                    >
                      <Icon className="size-3.5" aria-hidden />
                      {messages(runtimeModeConfig[mode].label)}
                    </Button>
                  );
                })}
              </div>
            </div>
            <label className="flex items-center justify-between gap-3 text-sm">
              {gt`Plan first, change nothing until the plan is approved`}
              <Switch checked={planFirst} onCheckedChange={setPlanFirst} />
            </label>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={() => props.onOpenChange(false)}>
            {gt`Cancel`}
          </Button>
          <Button type="submit" form={formId} disabled={!canSave}>
            {gt`Save agent`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const CATEGORY_LABEL: Record<AgentPreset["category"], string> = {
  code: "Code",
  review: "Review",
  research: "Research",
  writing: "Writing",
  ops: "Ops",
  personal: "Personal",
};

function AgentStoreDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly added: ReadonlySet<string>;
  readonly onAdd: (preset: AgentPreset) => void;
}) {
  const gt = useGT();
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<AgentPreset["category"] | null>(null);
  const needle = search.trim().toLowerCase();
  const presets = AGENT_PRESETS.filter(
    (preset) =>
      (category === null || preset.category === category) &&
      (!needle ||
        `${preset.name} ${preset.description} ${preset.category}`.toLowerCase().includes(needle)),
  );
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{gt`Agent store`}</DialogTitle>
          <DialogDescription>
            {gt`Ready-made agents. Download one to your agents, then change it to fit.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3">
            <Input
              placeholder={gt`Search ${{ count: AGENT_PRESETS.length }} agents`}
              value={search}
              autoFocus
              onChange={(event) => setSearch(event.target.value)}
            />
            <div className="flex flex-wrap gap-1.5">
              <Button
                size="xs"
                variant={category === null ? "secondary" : "ghost"}
                onClick={() => setCategory(null)}
              >
                {gt`All`}
              </Button>
              {(Object.keys(CATEGORY_LABEL) as Array<AgentPreset["category"]>).map((key) => (
                <Button
                  key={key}
                  size="xs"
                  variant={category === key ? "secondary" : "ghost"}
                  onClick={() => setCategory(key)}
                >
                  {CATEGORY_LABEL[key]}
                </Button>
              ))}
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {presets.map((preset) => {
                const added = props.added.has(preset.id);
                return (
                  <div key={preset.id} className="flex flex-col gap-2 rounded-xl border p-3">
                    <div className="flex items-start gap-3">
                      <AgentIcon agent={preset} tile />
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex items-center gap-2 text-sm font-medium">
                          {preset.name}
                          <Badge variant="outline">{CATEGORY_LABEL[preset.category]}</Badge>
                        </span>
                        <span className="text-xs text-muted-foreground">{preset.description}</span>
                      </div>
                    </div>
                    <div className="flex justify-end">
                      {added ? (
                        <Badge variant="secondary">
                          <CheckIcon className="me-0.5 size-3" aria-hidden />
                          {gt`In your agents`}
                        </Badge>
                      ) : (
                        <Button size="xs" onClick={() => props.onAdd(preset)}>
                          <DownloadIcon className="size-3.5" aria-hidden />
                          {gt`Download`}
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function RuleList(props: { readonly rules: ReadonlyArray<string>; readonly allowed: boolean }) {
  if (props.rules.length === 0) return null;
  const Icon = props.allowed ? CheckIcon : XIcon;
  return (
    <span className="flex flex-wrap gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
      {props.rules.map((rule) => (
        <span key={rule} className="flex items-center gap-0.5">
          <Icon
            className={cn("size-3", props.allowed ? "text-success" : "text-destructive")}
            aria-hidden
          />
          {rule}
        </span>
      ))}
    </span>
  );
}

/** "My agents" on the Agents tab: make, edit and remove agents; the store sits behind a small button. */
export function MyAgentsSection() {
  const gt = useGT();
  const messages = useMessages();
  const agents = useCustomAgents();
  const [editing, setEditing] = useState<CustomAgent | "new" | null>(null);
  const [storeOpen, setStoreOpen] = useState(false);
  const added = new Set(agents.flatMap((agent) => (agent.presetId ? [agent.presetId] : [])));
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2 className="flex-1 text-sm font-medium">
          {gt`My agents`} <span className="text-muted-foreground">{agents.length}</span>
        </h2>
        <Button size="xs" variant="ghost" onClick={() => setStoreOpen(true)}>
          <StoreIcon className="size-3.5" aria-hidden />
          {gt`Store`}
        </Button>
        <Button size="xs" variant="outline" onClick={() => setEditing("new")}>
          <PlusIcon className="size-3.5" aria-hidden />
          {gt`New agent`}
        </Button>
      </div>
      {agents.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {gt`No agents yet. Make one, or download a ready-made one from the store.`}
        </p>
      ) : (
        <ul className="grid gap-2 sm:grid-cols-2">
          {agents.map((agent) => {
            const Mode = agent.runtimeMode ? runtimeModeConfig[agent.runtimeMode].icon : null;
            return (
              <li
                key={agent.id}
                className="group/agent flex items-start gap-3 rounded-xl border px-3 py-2.5"
              >
                <AgentIcon agent={agent} tile />
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="truncate text-sm font-medium">{agent.name}</span>
                  <span className="line-clamp-2 text-xs text-muted-foreground">
                    {agent.description ?? agent.instructions}
                  </span>
                  <RuleList rules={agent.allow ?? []} allowed />
                  <RuleList rules={agent.deny ?? []} allowed={false} />
                  <span className="flex items-center gap-2 text-xs text-muted-foreground">
                    {Mode && agent.runtimeMode ? (
                      <span className="flex items-center gap-1">
                        <Mode className="size-3" aria-hidden />
                        {messages(runtimeModeConfig[agent.runtimeMode].label)}
                      </span>
                    ) : null}
                    {agent.planFirst ? <span>{gt`Plans first`}</span> : null}
                    {agent.plugins ? (
                      <span>{gt`${{ count: agent.plugins.length }} plugins`}</span>
                    ) : null}
                  </span>
                </span>
                <span
                  className={cn(
                    "flex shrink-0 gap-0.5 opacity-0 transition-opacity",
                    "group-hover/agent:opacity-100 group-focus-within/agent:opacity-100",
                  )}
                >
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Edit ${{ name: agent.name }}`}
                    onClick={() => setEditing(agent)}
                  >
                    <PencilIcon className="size-3.5" aria-hidden />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost-destructive"
                    aria-label={gt`Remove ${{ name: agent.name }}`}
                    onClick={() => saveAgents(agents.filter((other) => other.id !== agent.id))}
                  >
                    <Trash2Icon className="size-3.5" aria-hidden />
                  </Button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {editing !== null ? (
        <AgentEditorDialog
          key={editing === "new" ? "new" : editing.id}
          agent={editing === "new" ? null : editing}
          open
          onOpenChange={(open) => {
            if (!open) setEditing(null);
          }}
          onSave={(agent) => {
            const exists = agents.some((other) => other.id === agent.id);
            saveAgents(
              exists
                ? agents.map((other) => (other.id === agent.id ? agent : other))
                : [...agents, agent],
            );
            setEditing(null);
          }}
        />
      ) : null}
      <AgentStoreDialog
        open={storeOpen}
        onOpenChange={setStoreOpen}
        added={added}
        onAdd={(preset) => saveAgents([...agents, agentFromPreset(preset)])}
      />
    </section>
  );
}

/** A free text field with quick picks underneath. */
function AgentChoice(props: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly options: ReadonlyArray<string>;
}) {
  return (
    <div className="grid content-start gap-1.5">
      <Label htmlFor={props.id}>{props.label}</Label>
      <Input
        id={props.id}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
      />
      <div className="flex flex-wrap gap-1">
        {props.options.map((option) => (
          <button
            key={option}
            type="button"
            className={cn(
              "rounded-md border px-1.5 py-0.5 text-2xs transition-colors hover:bg-accent",
              props.value === option && "border-primary bg-primary/10 text-primary",
            )}
            onClick={() => props.onChange(props.value === option ? "" : option)}
          >
            {option}
          </button>
        ))}
      </div>
    </div>
  );
}
