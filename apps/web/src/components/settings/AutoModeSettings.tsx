// T5 Code: Settings → Providers → Auto mode. The chosen models back one "Auto" entry in the
// Favorites of every model picker; T5's relay picks among them per task and after a failure.
import {
  type AutoModeMember,
  type EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  AUTO_MODE_BASE_URL,
  AUTO_MODE_INSTANCE_ID,
  sameAutoMember,
} from "@t3tools/shared/autoMode";
import { sameModelSlug } from "@t3tools/shared/customModelSlug";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, ListChecksIcon, XIcon } from "lucide-react";
import { useState } from "react";

import {
  useEnvironmentModelPreferences,
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
  useUpdateEnvironmentSettings,
} from "../../hooks/useSettings";
import { AUTO_MODE_LOGO } from "../../localRuntimeLogos";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { AutoModeModelsDialog } from "./AutoModeModelsDialog";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const AUTO_INSTANCE = ProviderInstanceId.make(AUTO_MODE_INSTANCE_ID);
const PI_DRIVER = ProviderDriverKind.make("pi");
/** A longer list folds: many models are one click to add. */
const SHOWN_MEMBERS = 8;

const configText = (config: unknown, key: string): string => {
  const value =
    config !== null && typeof config === "object" ? (config as Record<string, unknown>)[key] : "";
  return typeof value === "string" ? value.trim() : "";
};

export function AutoModeSettings({
  environmentId,
  providers,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useEnvironmentSettings(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const persistInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const { favorites } = useEnvironmentModelPreferences(environmentId);
  const [choosing, setChoosing] = useState(false);
  const [showAll, setShowAll] = useState(false);

  // Only APIs T5 calls itself can take over a request; a coding agent's own models cannot.
  const entries = providerInstanceEntriesFor(providers, settings, null).filter(
    (entry) =>
      entry.enabled &&
      entry.instanceId !== AUTO_INSTANCE &&
      configText(settings.providerInstances[entry.instanceId]?.config, "customProviderBaseUrl") !==
        "",
  );
  const members = settings.autoMode.members;
  const firstEntry = entries[0];
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    firstEntry?.instanceId ?? null,
    null,
  );
  const autoInstance = settings.providerInstances[AUTO_INSTANCE];
  const enabled = autoInstance !== undefined && autoInstance.enabled !== false;

  const usableFavorites = favorites.flatMap((favorite): AutoModeMember[] =>
    (modelOptions.get(favorite.provider) ?? []).some((option) =>
      sameModelSlug(option.slug, favorite.model),
    ) && entries.some((entry) => entry.instanceId === favorite.provider)
      ? [{ instanceId: favorite.provider, model: favorite.model }]
      : [],
  );
  const groups = entries.flatMap((entry) => {
    const models = (modelOptions.get(entry.instanceId) ?? []).map((option) => ({
      member: { instanceId: entry.instanceId, model: option.slug },
      name: option.name,
    }));
    return models.length > 0
      ? [{ instanceId: entry.instanceId, name: entry.displayName, models }]
      : [];
  });

  const saveMembers = (next: ReadonlyArray<AutoModeMember>) =>
    updateSettings({ autoMode: { members: next } });

  const setEnabled = (next: boolean) => {
    if (!next) {
      void persistInstance({ operation: "remove", instanceId: AUTO_INSTANCE });
      return;
    }
    // Auto runs on the same Pi as the other APIs.
    const binaryPath = Object.values(settings.providerInstances)
      .filter((instance) => instance.driver === PI_DRIVER)
      .map((instance) => configText(instance.config, "binaryPath"))
      .find((path) => path !== "");
    // Starting out empty, Auto takes over the favorites it can use.
    const initial = members.length > 0 ? members : usableFavorites;
    void persistInstance(
      {
        operation: "upsert",
        instanceId: AUTO_INSTANCE,
        instance: {
          driver: PI_DRIVER,
          enabled: true,
          displayName: "Auto",
          logoUrl: AUTO_MODE_LOGO,
          config: {
            customProviderBaseUrl: AUTO_MODE_BASE_URL,
            freeModelsOnly: false,
            ...(binaryPath ? { binaryPath } : {}),
          },
        },
      },
      { autoMode: { members: initial } },
    );
  };

  const removeMember = (member: AutoModeMember) =>
    saveMembers(members.filter((candidate) => !sameAutoMember(candidate, member)));

  const moveMember = (index: number, by: -1 | 1) => {
    const next = [...members];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(index + by, 0, moved);
    saveMembers(next);
  };

  return (
    <SettingsSection {...setting("auto-mode")}>
      <SettingsRow
        title={gt`Auto mode`}
        description={
          <T>
            Adds “Auto” to your favorites in threads, chats, and on the phone. It picks the model
            that fits the task and switches to another provider with another model when one fails.
          </T>
        }
        control={
          <Switch
            checked={enabled}
            disabled={readOnly || entries.length === 0}
            onCheckedChange={setEnabled}
            aria-label={gt`Auto mode`}
          />
        }
      />
      <SettingsRow
        title={gt`Models in Auto`}
        description={
          entries.length === 0 ? (
            <T>Add a provider with its own API first. Models of coding agents can't be used.</T>
          ) : (
            <T>
              Any model of a provider with its own API. Between models that fit equally well, the
              upper one goes first.
            </T>
          )
        }
        control={
          firstEntry && !readOnly ? (
            <Button size="sm" variant="outline" onClick={() => setChoosing(true)}>
              <ListChecksIcon className="size-4" />
              <T>Choose models</T>
            </Button>
          ) : null
        }
      />
      <AutoModeModelsDialog
        open={choosing}
        onOpenChange={setChoosing}
        groups={groups}
        entries={entries}
        favorites={usableFavorites}
        members={members}
        onApply={saveMembers}
      />
      {(showAll ? members : members.slice(0, SHOWN_MEMBERS)).map((member, index) => {
        const entry = entries.find((candidate) => candidate.instanceId === member.instanceId);
        const option = entry
          ? modelOptions
              .get(entry.instanceId)
              ?.find((candidate) => sameModelSlug(candidate.slug, member.model))
          : undefined;
        const name = option?.name ?? member.model.replace(/^t[35]custom\//, "");
        return (
          <SettingsRow
            key={`${member.instanceId}:${member.model}`}
            title={
              <span className="inline-flex min-w-0 items-center gap-2.5">
                {entry ? (
                  <ProviderInstanceIcon
                    driverKind={entry.driverKind}
                    displayName={entry.displayName}
                    acpRegistryIconUrl={entry.acpRegistryIconUrl}
                    className="size-4"
                    iconClassName="size-4"
                  />
                ) : null}
                <span className="truncate">{name}</span>
              </span>
            }
            description={
              entry && option
                ? entry.displayName
                : gt`${{ provider: entry?.displayName ?? member.instanceId }} · not available, skipped`
            }
            control={
              readOnly ? null : (
                <div className="flex items-center gap-0.5">
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={index === 0}
                    aria-label={gt`Move ${{ name }} up`}
                    onClick={() => moveMember(index, -1)}
                  >
                    <ChevronUpIcon />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={index === members.length - 1}
                    aria-label={gt`Move ${{ name }} down`}
                    onClick={() => moveMember(index, 1)}
                  >
                    <ChevronDownIcon />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Remove ${{ name }} from Auto`}
                    onClick={() => removeMember(member)}
                  >
                    <XIcon />
                  </Button>
                </div>
              )
            }
          />
        );
      })}
      {members.length > SHOWN_MEMBERS ? (
        <div className="flex justify-center py-2">
          <Button size="xs" variant="ghost-muted" onClick={() => setShowAll(!showAll)}>
            {showAll ? <T>Show fewer</T> : gt`Show all ${{ count: members.length }} models`}
          </Button>
        </div>
      ) : null}
    </SettingsSection>
  );
}
