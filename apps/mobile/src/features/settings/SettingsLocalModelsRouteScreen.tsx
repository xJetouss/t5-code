import { useIsFocused } from "@react-navigation/native";
import type { LocalModelsSnapshot, LocalRuntime } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Progress } from "../../components/ui/Progress";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

/** Runtimes T5 installs itself, like the web runtime switch; the rest link to their website. */
const INSTALLABLE = new Set(["t5engine", "strata", "magnitude", "basalt", "ollama", "jan"]);
const RUNTIME_ORDER = ["t5engine", "strata", "magnitude", "basalt", "ollama", "lmstudio", "jan"];

export function SettingsLocalModelsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  return (
    <SettingsScreen title={gt`Local models`} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : (
          selectedTargets.map((environment) => (
            <EnvironmentLocalModels key={environment.environmentId} environment={environment} />
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentLocalModels({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const focused = useIsFocused();
  const { environmentId } = environment;
  const query = useEnvironmentQuery(
    serverEnvironment.localModelsSnapshot({ environmentId, input: {} }),
  );
  const run = useAtomCommand(serverEnvironment.localModelsDownload, { reportFailure: false });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const { refresh } = query;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the host's runtimes and downloads while the page is on screen, like the web page
  useEffect(() => {
    if (!focused) return;
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, [focused, refresh]);

  const act = async (id: string) => {
    setBusyId(id);
    setStatus(null);
    const result = await run({ environmentId, input: { id } });
    setBusyId(null);
    setStatus(
      result._tag === "Success"
        ? (result.value.message ?? null)
        : gt`That did not work. Check that this connection may manage the host.`,
    );
    refresh();
  };

  const data = query.data;
  if (!data) {
    return (
      <SettingsSection title={environment.label}>
        {query.error ? (
          <Text selectable className="p-4 text-sm text-danger-foreground">
            {query.error}
          </Text>
        ) : (
          <AppActivityIndicator className="my-6" />
        )}
      </SettingsSection>
    );
  }
  return (
    <View className="gap-6">
      <SettingsSection title={environment.label} footer={status ?? undefined}>
        <ListRowLayout
          icon="desktopcomputer"
          label={data.hardware.gpuName ?? data.hardware.cpuName}
          description={hardwareSummary(data, gt)}
        />
      </SettingsSection>
      <RuntimeChooser data={data} busy={busyId !== null} onAction={act} />
      <SettingsSection title={gt`Installed models`}>
        {data.models.length === 0 ? (
          <Text className="p-4 text-sm text-foreground-muted">
            <T>No local model yet. Start a runtime or download one below.</T>
          </Text>
        ) : (
          data.models.map((model, index) => (
            <View
              key={`${model.runtime}:${model.id}`}
              className={index > 0 ? "border-t border-border-subtle" : ""}
            >
              <ListRowLayout
                icon="cube"
                label={model.name}
                description={[
                  data.runtimes.find((runtime) => runtime.id === model.runtime)?.name ??
                    model.runtime,
                  gt`${{ size: model.sizeGb.toFixed(1) }} GB`,
                  gt`~${{ speed: Math.round(model.plan.tokensPerSecond) }} tokens/s`,
                ].join(" · ")}
                detail={model.loaded ? gt`Loaded` : undefined}
              />
            </View>
          ))
        )}
      </SettingsSection>
      {data.downloads.some((download) => download.status === "running") ? (
        <SettingsSection title={gt`Downloads`}>
          {data.downloads
            .filter((download) => download.status === "running")
            .map((download) => (
              <View key={download.id} className="gap-1 px-4 py-3">
                <Text className="text-base text-foreground">{download.id}</Text>
                <Text className="text-xs text-foreground-muted">{download.message}</Text>
                <Progress
                  percent={download.percent}
                  label={gt`${{ model: download.id }} download progress`}
                />
              </View>
            ))}
        </SettingsSection>
      ) : null}
      <SettingsSection
        title={gt`Suggested for this computer`}
        footer={gt`Search the full catalog on web or desktop.`}
      >
        {data.catalog
          .filter((model) => !model.installed && (model.recommended || model.id === data.best))
          .map((model, index) => (
            <View key={model.id} className={index > 0 ? "border-t border-border-subtle" : ""}>
              <ListActionRow
                icon="tray.and.arrow.down"
                label={
                  model.id === data.best ? gt`${{ model: model.name }} (best fit)` : model.name
                }
                description={[
                  model.parameters,
                  gt`${{ size: model.sizeGb.toFixed(1) }} GB`,
                  gt`~${{ speed: Math.round(model.plan.tokensPerSecond) }} tokens/s`,
                ].join(" · ")}
                loading={busyId === model.id}
                disabled={
                  busyId !== null ||
                  data.downloads.some(
                    (download) => download.id === model.id && download.status === "running",
                  )
                }
                onPress={() => void act(model.id)}
              />
            </View>
          ))}
      </SettingsSection>
    </View>
  );
}

function RuntimeChooser(props: {
  readonly data: LocalModelsSnapshot;
  readonly busy: boolean;
  readonly onAction: (id: string) => void;
}) {
  const gt = useGT();
  const backend = props.data.engine.backend ?? "t5engine";
  const runtimes = props.data.runtimes
    .filter((runtime) => runtime.id !== "bionic")
    .sort((a, b) => RUNTIME_ORDER.indexOf(a.id) - RUNTIME_ORDER.indexOf(b.id));
  const choose = (runtime: LocalRuntime) => {
    if (runtime.installed || runtime.running || runtime.id === "lmstudio")
      props.onAction(`use:${runtime.id}`);
    else if (runtime.id === "t5engine") props.onAction("engine");
    else if (INSTALLABLE.has(runtime.id)) props.onAction(`runtime:${runtime.id}`);
  };
  return (
    <SettingsSection
      title={gt`Local models run on`}
      footer={props.data.engine.lastError ?? undefined}
    >
      {runtimes.map((runtime, index) => {
        const installable = runtime.installed || runtime.running || INSTALLABLE.has(runtime.id);
        return (
          <ListChoiceRow
            key={runtime.id}
            label={runtime.id === "t5engine" ? gt`llama.cpp (T5 Engine)` : runtime.name}
            description={
              runtime.running
                ? gt`Running`
                : runtime.installed
                  ? gt`Installed`
                  : installable
                    ? gt`Not installed · Tap to install`
                    : gt`Not installed`
            }
            selected={runtime.id === backend}
            separated={index > 0}
            disabled={props.busy || !installable}
            onPress={() => choose(runtime)}
          />
        );
      })}
    </SettingsSection>
  );
}

function hardwareSummary(data: LocalModelsSnapshot, gt: ReturnType<typeof useGT>): string {
  const { hardware } = data;
  return [
    hardware.vramGb === null ? null : gt`${{ size: hardware.vramGb.toFixed(0) }} GB VRAM`,
    gt`${{ size: hardware.ramGb.toFixed(0) }} GB RAM`,
    hardware.freeDiskGb === null
      ? null
      : gt`${{ size: hardware.freeDiskGb.toFixed(0) }} GB free disk`,
  ]
    .filter(Boolean)
    .join(" · ");
}
