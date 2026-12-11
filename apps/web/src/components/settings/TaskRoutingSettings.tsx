// T5 Code: Settings → Routing. Which model handles which kind of task; "Other" is the fallback
// when a provider's API fails.
import {
  IMPROVE_PROMPT_ROUTE_TASK,
  type TaskRouting,
  type TaskRoutingRoute,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { providerInstanceEntriesFor, type ProviderInstanceEntry } from "../../providerInstances";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import {
  classifyTask,
  ROUTING_TASK_LABELS,
  TASK_ROUTING_TASKS,
  type RoutingTask,
} from "../../taskRouting";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const NONE = "__none__";
const SEPARATOR = "\u0000";

const DEFAULT_ROUTING: TaskRouting = { enabled: false, fallbackEnabled: true, routes: [] };

export function TaskRoutingSettings() {
  const gt = useGT();
  const m = useMessages();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { target } = useSettingsScope();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const environment = target
    ? environments.find((candidate) => candidate.environmentId === target.environmentId)
    : environments[0];
  const providers =
    (environment ? providersByEnvironment.get(environment.environmentId) : undefined) ??
    EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null).filter(
    (entry) => entry.enabled && entry.models.length > 0,
  );
  const routing = settings.taskRouting ?? DEFAULT_ROUTING;

  const save = (next: Partial<TaskRouting>) =>
    updateSettings({ taskRouting: { ...routing, ...next } });

  const setRoute = (task: RoutingTask | typeof IMPROVE_PROMPT_ROUTE_TASK, value: string | null) => {
    const others = routing.routes.filter((route) => route.task !== task);
    if (!value || value === NONE) {
      save({ routes: others });
      return;
    }
    const [instanceId, model] = value.split(SEPARATOR);
    if (!instanceId || !model) return;
    const route: TaskRoutingRoute = { task, instanceId, model };
    save({ routes: [...others, route] });
  };

  const valueFor = (task: RoutingTask | typeof IMPROVE_PROMPT_ROUTE_TASK) => {
    const route = routing.routes.find((candidate) => candidate.task === task);
    return route ? `${route.instanceId}${SEPARATOR}${route.model}` : NONE;
  };

  const labelFor = (value: string | null) => {
    if (!value || value === NONE) {
      return gt`Not set`;
    }
    const [instanceId, model] = value.split(SEPARATOR);
    const entry = entries.find((candidate) => candidate.instanceId === instanceId);
    const modelName = entry?.models.find((candidate) => candidate.slug === model)?.name ?? model;
    return entry
      ? `${entry.displayName} · ${modelName}`
      : gt`${{ model: model ?? "" }} (unavailable)`;
  };

  return (
    <SettingsPageContainer>
      <SettingsSection id="routing" title={gt`Routing`}>
        <SettingsRow
          title={gt`Pick the model by task`}
          description={
            <T>
              A new chat looks at your first message (coding, debugging, planning, …) and starts on
              the model set for that task. A model you pick yourself in the chat always wins.
            </T>
          }
          control={
            <Switch
              checked={routing.enabled}
              onCheckedChange={(checked) => save({ enabled: checked })}
              aria-label={gt`Pick the model by task`}
            />
          }
        />
        <SettingsRow
          title={gt`Fallback when an API fails`}
          description={
            <T>
              When a custom provider's API is down or out of quota, the request goes to the “Other /
              fallback” model instead, without an error.
            </T>
          }
          control={
            <Switch
              checked={routing.fallbackEnabled}
              onCheckedChange={(checked) => save({ fallbackEnabled: checked })}
              aria-label={gt`Fallback when an API fails`}
            />
          }
        />
      </SettingsSection>

      <SettingsSection id="routing-models" title={gt`Model per task`}>
        {TASK_ROUTING_TASKS.map((task) => (
          <SettingsRow
            key={task}
            title={m(ROUTING_TASK_LABELS[task].label)}
            description={m(ROUTING_TASK_LABELS[task].hint)}
            control={
              <Select value={valueFor(task)} onValueChange={(value) => setRoute(task, value)}>
                <SelectTrigger
                  size="sm"
                  className="min-w-56"
                  aria-label={m(ROUTING_TASK_LABELS[task].label)}
                >
                  <SelectValue>{(value: string | null) => labelFor(value)}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value={NONE}>
                    {task === "other" ? <T>Not set (no fallback)</T> : <T>Not set (use Other)</T>}
                  </SelectItem>
                  {entries.map((entry) => (
                    <ProviderModelGroup key={entry.instanceId} entry={entry} />
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        ))}
      </SettingsSection>

      <SettingsSection id="routing-improve-prompt" title={gt`Improve prompt`}>
        <SettingsRow
          title={gt`Model that improves prompts`}
          description={gt`Select text in the composer, right-click and choose Improve prompt: this model rewrites it.`}
          control={
            <Select
              value={valueFor(IMPROVE_PROMPT_ROUTE_TASK)}
              onValueChange={(value) => setRoute(IMPROVE_PROMPT_ROUTE_TASK, value)}
            >
              <SelectTrigger size="sm" className="min-w-56" aria-label={gt`Improve prompt model`}>
                <SelectValue>{(value: string | null) => labelFor(value)}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value={NONE}>
                  <T>Not set (text generation model)</T>
                </SelectItem>
                {entries.map((entry) => (
                  <ProviderModelGroup key={entry.instanceId} entry={entry} />
                ))}
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>

      <SettingsSection id="routing-test" title={gt`Try it`}>
        <RoutingTester />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function ProviderModelGroup({ entry }: { readonly entry: ProviderInstanceEntry }) {
  return (
    <SelectGroup>
      <SelectGroupLabel>
        <span className="flex items-center gap-1.5">
          <ProviderInstanceIcon
            driverKind={entry.driverKind}
            displayName={entry.displayName}
            acpRegistryIconUrl={entry.acpRegistryIconUrl}
            className="size-4"
            iconClassName="size-3.5"
          />
          {entry.displayName}
        </span>
      </SelectGroupLabel>
      {entry.models.map((model) => (
        <SelectItem key={model.slug} value={`${entry.instanceId}${SEPARATOR}${model.slug}`}>
          {model.name}
        </SelectItem>
      ))}
    </SelectGroup>
  );
}

function RoutingTester() {
  const gt = useGT();
  const m = useMessages();
  const [text, setText] = useState("");
  const task = text.trim() ? classifyTask(text) : null;
  return (
    <SettingsRow
      title={gt`Which task is this?`}
      description={
        task ? (
          <span className="font-medium text-foreground">
            {gt`Task: ${{ task: m(ROUTING_TASK_LABELS[task].label) }}`}
          </span>
        ) : (
          <T>Type a message to see which task routing would pick.</T>
        )
      }
      control={
        <Input
          size="sm"
          className="min-w-56"
          value={text}
          placeholder={gt`e.g. Why does my build fail?`}
          onChange={(event) => setText(event.target.value)}
        />
      }
    />
  );
}
