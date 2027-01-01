// T5 Code: Settings → Providers → Routing models. Each has a name, an icon and the models it picks
// from per task and after a failure; "Auto" is the first. They show in every model picker.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { AutoModeMember } from "@t3tools/contracts/settings";
import {
  AUTO_MODE_BASE_URL,
  AUTO_MODE_INSTANCE_ID,
  isRoutingModelInstanceId,
  newRoutingModelInstanceId,
  routingModelMembers,
  withRoutingModelMembers,
} from "@t3tools/shared/autoMode";
import { sameModelSlug } from "@t3tools/shared/customModelSlug";
import { T, plural, part, useGT } from "gt-react";
import { PencilIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import {
  useEnvironmentModelPreferences,
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "../../hooks/useSettings";
import { AUTO_MODE_LOGO } from "../../localRuntimeLogos";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { sanitizeProviderLogoUrl } from "../../providerLogo";
import { routingProviderIcons } from "../../routingModelIcons";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { RoutingModelDialog } from "./RoutingModelDialog";
import type { AutoModelGroup } from "./routingModels.logic";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const PI_DRIVER = ProviderDriverKind.make("pi");

const configText = (config: unknown, key: string): string => {
  const value =
    config !== null && typeof config === "object" ? (config as Record<string, unknown>)[key] : "";
  return typeof value === "string" ? value.trim() : "";
};

export function RoutingModelsSettings({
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
  const persistInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const { favorites } = useEnvironmentModelPreferences(environmentId);
  const [editing, setEditing] = useState<ProviderInstanceId | "new" | null>(null);

  const allEntries = providerInstanceEntriesFor(providers, settings, null);
  const entries = allEntries.filter(
    (entry) => entry.enabled && !isRoutingModelInstanceId(entry.instanceId),
  );
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    entries[0]?.instanceId ?? null,
    null,
  );
  const groups = entries.flatMap((entry): AutoModelGroup[] => {
    const models = (modelOptions.get(entry.instanceId) ?? []).map((option) => ({
      member: { instanceId: entry.instanceId, model: option.slug },
      name: option.name,
    }));
    return models.length > 0
      ? [{ instanceId: entry.instanceId, name: entry.displayName, models }]
      : [];
  });
  const usableFavorites = favorites.flatMap((favorite): AutoModeMember[] =>
    groups.some(
      (group) =>
        group.instanceId === favorite.provider &&
        group.models.some((model) => sameModelSlug(model.member.model, favorite.model)),
    )
      ? [{ instanceId: favorite.provider, model: favorite.model }]
      : [],
  );

  const routingModels = Object.entries(settings.providerInstances)
    .filter(([instanceId]) => isRoutingModelInstanceId(instanceId))
    .map(([instanceId, instance]) => ({
      instanceId: ProviderInstanceId.make(instanceId),
      instance,
      name: instance.displayName ?? "Auto",
      icon: sanitizeProviderLogoUrl(instance.logoUrl) ?? AUTO_MODE_LOGO,
      members: routingModelMembers(settings.autoMode, instanceId),
    }));
  const edited = routingModels.find((model) => model.instanceId === editing);
  const providerIcons = routingProviderIcons(
    Object.entries(settings.providerInstances)
      .filter(([instanceId]) => !isRoutingModelInstanceId(instanceId))
      .map(([instanceId, instance]) => ({ name: instance.displayName ?? instanceId, instance })),
  );

  const persist = async (...args: Parameters<typeof persistInstance>) => {
    const result = await persistInstance(...args);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({ type: "error", title: gt`Couldn't save the routing model` }),
      );
    }
    return result._tag !== "Failure";
  };

  const save = (next: {
    readonly name: string;
    readonly icon: string;
    readonly members: ReadonlyArray<AutoModeMember>;
  }) => {
    const instanceId =
      edited?.instanceId ??
      ProviderInstanceId.make(
        newRoutingModelInstanceId(next.name, new Set(Object.keys(settings.providerInstances))),
      );
    // Routing models run on the same Pi as the other APIs.
    const binaryPath = Object.values(settings.providerInstances)
      .filter((instance) => instance.driver === PI_DRIVER)
      .map((instance) => configText(instance.config, "binaryPath"))
      .find((path) => path !== "");
    return persist(
      {
        operation: "upsert",
        instanceId,
        instance: {
          ...(edited?.instance ?? {
            driver: PI_DRIVER,
            enabled: true,
            config: {
              customProviderBaseUrl: AUTO_MODE_BASE_URL,
              freeModelsOnly: false,
              ...(binaryPath ? { binaryPath } : {}),
            },
          }),
          displayName: next.name,
          logoUrl: next.icon,
        },
      },
      { autoMode: withRoutingModelMembers(settings.autoMode, instanceId, next.members) },
    );
  };

  const first = !routingModels.some((model) => model.instanceId === AUTO_MODE_INSTANCE_ID);
  // Auto's models are kept while it is removed; starting out empty, it takes the favorites.
  const initialMembers = !first
    ? []
    : settings.autoMode.members.length > 0
      ? settings.autoMode.members
      : usableFavorites;

  return (
    <SettingsSection
      {...setting("routing-models")}
      description={
        <T>
          A routing model picks the model that fits each task and switches to another provider when
          one fails. It can mix APIs with coding agents such as Claude Code and OpenCode, and shows
          in every model picker, also on the phone.
        </T>
      }
      headerAction={
        readOnly ? null : (
          <Button
            size="sm"
            variant="outline"
            disabled={entries.length === 0}
            onClick={() => setEditing("new")}
          >
            <PlusIcon className="size-4" />
            <T>New routing model</T>
          </Button>
        )
      }
    >
      {routingModels.length === 0 ? (
        <p className="px-3 py-4 text-sm text-muted-foreground sm:px-4">
          {entries.length === 0 ? <T>Add a provider first.</T> : <T>No routing models yet.</T>}
        </p>
      ) : null}
      {routingModels.map((model) => (
        <SettingsRow
          key={model.instanceId}
          title={
            <span className="inline-flex min-w-0 items-center gap-2.5">
              <img alt="" src={model.icon} className="size-5 shrink-0 rounded-sm object-contain" />
              <span className="truncate">{model.name}</span>
            </span>
          }
          description={gt`${plural(
            { count: model.members.length },
            {
              one: part`${{ count: model.members.length }} model`,
              other: part`${{ count: model.members.length }} models`,
            },
          )}`}
          control={
            <div className="flex items-center gap-2">
              {readOnly ? null : (
                <Button
                  size="icon-sm"
                  variant="ghost-muted"
                  aria-label={gt`Edit ${{ name: model.name }}`}
                  onClick={() => setEditing(model.instanceId)}
                >
                  <PencilIcon />
                </Button>
              )}
              <Switch
                checked={model.instance.enabled !== false}
                disabled={readOnly}
                aria-label={model.name}
                onCheckedChange={(enabled) =>
                  void persist({
                    operation: "upsert",
                    instanceId: model.instanceId,
                    instance: { ...model.instance, enabled },
                  })
                }
              />
            </div>
          }
        />
      ))}
      <RoutingModelDialog
        open={editing !== null}
        onOpenChange={(open) => !open && setEditing(null)}
        isNew={edited === undefined}
        initial={{
          name: edited?.name ?? (first ? "Auto" : ""),
          icon: edited?.icon ?? AUTO_MODE_LOGO,
          members: edited?.members ?? initialMembers,
        }}
        // The icon of a provider is found by its name, so two cannot share one.
        takenNames={allEntries
          .filter((entry) => entry.instanceId !== edited?.instanceId)
          .map((entry) => entry.displayName)}
        groups={groups}
        entries={entries}
        favorites={usableFavorites}
        providerIcons={providerIcons}
        onSave={save}
        onDelete={
          edited
            ? () =>
                persist(
                  { operation: "remove", instanceId: edited.instanceId },
                  {
                    autoMode: withRoutingModelMembers(settings.autoMode, edited.instanceId, null),
                  },
                )
            : null
        }
      />
    </SettingsSection>
  );
}
