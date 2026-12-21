import {
  MCP_CATALOG,
  type McpCatalogEntry,
  type McpStoreChangeResult,
  type MarketPlugin,
} from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

const PLUGIN_LIMIT = 60;
const AGENT_LABEL = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" } as const;

/** T5 Market: connectors (MCP servers) and Claude Code plugins for the host's agents. */
export function SettingsMarketRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const [search, setSearch] = useState("");
  // One host at a time: the catalog is the same everywhere, only its install state differs.
  const environment = selectedTargets[0] ?? null;
  return (
    <SettingsScreen
      title={gt`T5 Market`}
      menus={[environmentMenu]}
      search={{ value: search, onChangeText: setSearch, placeholder: gt`Search the market` }}
    >
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {environment === null ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : (
          <Market
            key={environment.environmentId}
            environment={environment}
            search={search.trim().toLowerCase()}
          />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function Market(props: { readonly environment: SettingsTarget; readonly search: string }) {
  const gt = useGT();
  const { environmentId } = props.environment;
  const [view, setView] = useState<"connectors" | "plugins">("connectors");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const store = useEnvironmentQuery(serverEnvironment.mcpStoreList({ environmentId, input: {} }));
  const plugins = useEnvironmentQuery(
    serverEnvironment.marketPlugins({ environmentId, input: {} }),
  );
  const install = useAtomCommand(serverEnvironment.mcpStoreInstall, { reportFailure: false });
  const uninstall = useAtomCommand(serverEnvironment.mcpStoreUninstall, { reportFailure: false });
  const changePlugin = useAtomCommand(serverEnvironment.marketPluginChange, {
    reportFailure: false,
  });

  const changeConnector = async (
    id: string,
    action: () => Promise<AtomCommandResult<McpStoreChangeResult, unknown>>,
  ) => {
    setBusyId(id);
    setStatus(null);
    const result = await action();
    setBusyId(null);
    store.refresh();
    if (result._tag !== "Success") {
      setStatus(gt`That did not work. Check that this connection may manage providers.`);
      return;
    }
    const { changed, errors } = result.value;
    setStatus(
      [
        changed.length > 0
          ? gt`Done for ${{ agents: changed.map((agent) => AGENT_LABEL[agent]).join(", ") }}.`
          : null,
        ...errors.map((error) => `${AGENT_LABEL[error.agent]}: ${error.message}`),
      ]
        .filter(Boolean)
        .join(" "),
    );
  };

  // Each variable the connector needs, asked one after another; cancelling any stops the install.
  const askEnv = (entry: McpCatalogEntry, index: number, values: Record<string, string>) => {
    const variable = entry.env?.[index];
    if (!variable) {
      void changeConnector(entry.id, () =>
        install({
          environmentId,
          input: { id: entry.id, ...(Object.keys(values).length > 0 ? { env: values } : {}) },
        }),
      );
      return;
    }
    Dialog.prompt({
      title: entry.name,
      message: variable.label,
      placeholder: variable.name,
      initialValue: "",
      confirmText: index + 1 < (entry.env?.length ?? 0) ? gt`Next` : gt`Install`,
      onConfirm: (value) => {
        if (value.trim()) askEnv(entry, index + 1, { ...values, [variable.name]: value.trim() });
      },
    });
  };

  const onConnector = (entry: McpCatalogEntry, installed: boolean) => {
    if (installed) {
      Dialog.confirm({
        title: gt`Remove ${{ name: entry.name }}?`,
        message: gt`It is removed from every agent it was added to.`,
        confirmText: gt`Remove`,
        destructive: true,
        onConfirm: () =>
          void changeConnector(entry.id, () =>
            uninstall({ environmentId, input: { id: entry.id } }),
          ),
      });
      return;
    }
    askEnv(entry, 0, {});
  };

  const onPlugin = (plugin: MarketPlugin) => {
    const action = plugin.installed ? "uninstall" : "install";
    const run = async () => {
      setBusyId(plugin.id);
      setStatus(null);
      const result = await changePlugin({ environmentId, input: { id: plugin.id, action } });
      setBusyId(null);
      setStatus(result._tag === "Success" ? result.value.message : gt`That did not work.`);
      plugins.refresh();
    };
    if (!plugin.installed) {
      void run();
      return;
    }
    Dialog.confirm({
      title: gt`Remove ${{ name: plugin.name }}?`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () => void run(),
    });
  };

  const matches = (...fields: ReadonlyArray<string | undefined>) =>
    !props.search || fields.some((field) => field?.toLowerCase().includes(props.search));
  const installedIds = store.data?.installed ?? {};
  const agents = store.data?.agents ?? [];
  const connectors = MCP_CATALOG.filter((entry) => matches(entry.name, entry.description));
  const matchingPlugins = (plugins.data?.plugins ?? []).filter((plugin) =>
    matches(plugin.name, plugin.description, plugin.category),
  );
  // Marketplaces can list hundreds; installed ones first, and search narrows the rest.
  const pluginList = [...matchingPlugins]
    .sort((a, b) => Number(b.installed) - Number(a.installed))
    .slice(0, PLUGIN_LIMIT);

  return (
    <View className="gap-4">
      <SegmentedControl
        options={[
          { value: "connectors", label: gt`Connectors` },
          { value: "plugins", label: gt`Plugins` },
        ]}
        selected={view}
        onSelect={setView}
      />
      {status ? <Text className="text-sm text-foreground">{status}</Text> : null}
      {view === "connectors" ? (
        <SettingsSection
          title={props.environment.label}
          footer={
            store.data === null
              ? undefined
              : agents.length > 0
                ? gt`Installs for ${{ agents: agents.map((agent) => AGENT_LABEL[agent]).join(", ") }}. New threads pick them up.`
                : gt`No agent CLI (Claude Code, Codex, OpenCode) was found on this host yet.`
          }
        >
          {store.data === null && !store.error ? <AppActivityIndicator className="my-6" /> : null}
          {store.error ? (
            <Text selectable className="p-4 text-sm text-danger-foreground">
              {store.error}
            </Text>
          ) : null}
          {store.data
            ? connectors.map((entry, index) => {
                const installed = (installedIds[entry.id]?.length ?? 0) > 0;
                return (
                  <View key={entry.id} className={index > 0 ? "border-t border-border-subtle" : ""}>
                    <ListActionRow
                      icon={installed ? "checkmark.circle.fill" : "tray.and.arrow.down"}
                      label={entry.name}
                      description={
                        entry.manual
                          ? gt`${{ description: entry.description }} Set it up on web or desktop.`
                          : installed
                            ? gt`Installed · Tap to remove`
                            : entry.description
                      }
                      loading={busyId === entry.id}
                      disabled={
                        (busyId !== null && busyId !== entry.id) ||
                        (entry.manual === true && !installed) ||
                        (!installed && agents.length === 0)
                      }
                      onPress={() => onConnector(entry, installed)}
                    />
                  </View>
                );
              })
            : null}
        </SettingsSection>
      ) : (
        <SettingsSection
          title={gt`Claude Code plugins`}
          footer={
            plugins.data && !plugins.data.canInstall
              ? gt`Plugins install through Claude Code. Install Claude Code on the host to add them.`
              : matchingPlugins.length > PLUGIN_LIMIT
                ? gt`Showing ${{ shown: PLUGIN_LIMIT }} of ${{ count: matchingPlugins.length }}. Search to find more.`
                : undefined
          }
        >
          {plugins.data === null && !plugins.error ? (
            <AppActivityIndicator className="my-6" />
          ) : null}
          {plugins.error ? (
            <Text selectable className="p-4 text-sm text-danger-foreground">
              {plugins.error}
            </Text>
          ) : null}
          {plugins.data && plugins.data.plugins.length === 0 ? (
            <Text className="p-4 text-sm text-foreground-muted">
              <T>No plugin marketplace yet. Add one in Claude Code with /plugin marketplace add.</T>
            </Text>
          ) : null}
          {pluginList.map((plugin, index) => (
            <View key={plugin.id} className={index > 0 ? "border-t border-border-subtle" : ""}>
              <ListActionRow
                icon={plugin.installed ? "checkmark.circle.fill" : "tray.and.arrow.down"}
                label={plugin.name}
                description={
                  plugin.installed
                    ? gt`${{ marketplace: plugin.marketplace }} · Installed · Tap to remove`
                    : `${plugin.marketplace} · ${plugin.description}`
                }
                loading={busyId === plugin.id}
                disabled={(busyId !== null && busyId !== plugin.id) || !plugins.data?.canInstall}
                onPress={() => onPlugin(plugin)}
              />
            </View>
          ))}
        </SettingsSection>
      )}
    </View>
  );
}
