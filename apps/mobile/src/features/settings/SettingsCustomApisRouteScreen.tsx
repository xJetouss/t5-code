import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  isManagedSettingPath,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { mSource as m, T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../components/ProviderIcon";
import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import {
  CUSTOM_API_HARNESSES,
  type CustomApiHarness,
  customApiBaseUrl,
  customApiFreeModelsOnly,
  customApiHarness,
  customApiHasKey,
  switchCustomApiHarness,
  withCustomApiConfig,
} from "./customApiHarness";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

/**
 * T5: the custom (OpenAI-compatible) APIs of each environment: the harness that runs them
 * (OpenCode, Pi or Oh My Pi), the free-models-only filter, and the API key.
 * Adding an API stays on web and desktop, where its models are fetched and picked.
 */
export function SettingsCustomApisRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const permitted = useEnvironmentsWithScope(selectedTargets, AuthProvidersManageScope);
  return (
    <SettingsScreen title={gt`Custom APIs`} menus={[environmentMenu]}>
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
            <EnvironmentCustomApis
              key={environment.environmentId}
              environment={environment}
              readOnly={!permitted.has(environment.environmentId)}
            />
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentCustomApis(props: {
  readonly environment: SettingsTarget;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const instances = Object.entries(props.environment.serverConfig.settings.providerInstances)
    .map(([id, instance]) => {
      const instanceId = id as ProviderInstanceId;
      const harness = customApiHarness(instanceId, instance);
      return harness === null ? null : { instanceId, instance, harness };
    })
    .filter((entry) => entry !== null);
  if (instances.length === 0) {
    return (
      <SettingsSection title={props.environment.label}>
        <EmptyState
          variant="plain"
          title={gt`No custom APIs`}
          detail={gt`Add an OpenAI-compatible API under Settings → Providers on web or desktop. It shows up here to manage.`}
        />
      </SettingsSection>
    );
  }
  return (
    <View className="gap-6">
      {instances.map((entry) => (
        <CustomApiCard
          key={entry.instanceId}
          environment={props.environment}
          instanceId={entry.instanceId}
          instance={entry.instance}
          harness={entry.harness}
          readOnly={
            props.readOnly ||
            isManagedSettingPath(
              props.environment.serverConfig.managedPolicy,
              `providerInstances.${entry.instanceId}`,
            )
          }
        />
      ))}
    </View>
  );
}

function harnessLabel(harness: CustomApiHarness, gt: ReturnType<typeof useGT>) {
  return harness === "opencode" ? gt`OpenCode` : harness === "pi" ? gt`Pi` : gt`Oh My Pi`;
}

function CustomApiCard(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly harness: CustomApiHarness;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (instance: ProviderInstanceConfig) => {
    if (pending) return false;
    setPending(true);
    setError(null);
    const result = await mutate({
      environmentId: props.environment.environmentId,
      input: {
        patch: {},
        providerInstanceMutation: { operation: "upsert", instanceId: props.instanceId, instance },
      },
    });
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Could not save this API.`,
      );
    }
    return false;
  };
  const name = props.instance.displayName ?? props.instanceId;
  const disabled = props.readOnly || pending;
  const hasKey = customApiHasKey(props.instance);
  const editKey = () =>
    Dialog.prompt({
      title: hasKey ? gt`Replace API key` : gt`Add API key`,
      message: gt`The key is stored on ${{ environment: props.environment.label }}, not on this device.`,
      placeholder: "sk-…",
      initialValue: "",
      confirmText: gt`Save`,
      onConfirm: (value) => {
        const key = value.trim();
        if (key) void save(withCustomApiConfig(props.instance, { customProviderApiKey: key }));
      },
    });
  return (
    <SettingsSection
      title={`${name} · ${props.environment.label}`}
      footer={
        error ??
        (props.readOnly
          ? gt`This session can view this API but can't change it.`
          : gt`Open chats continue on the new harness from their next message. Pi and Oh My Pi must be installed on the host.`)
      }
    >
      <ListRowLayout
        leading={<ProviderIcon provider={props.instance.driver} size={22} />}
        label={name}
        description={customApiBaseUrl(props.instance)}
      />
      <Text className="border-t border-border-subtle px-4 pb-1 pt-3 text-sm font-t3-medium text-foreground-muted">
        <T>Harness</T>
      </Text>
      {CUSTOM_API_HARNESSES.map((harness, index) => (
        <ListChoiceRow
          key={harness}
          label={harnessLabel(harness, gt)}
          selected={harness === props.harness}
          separated={index > 0}
          disabled={disabled}
          onPress={() => {
            if (harness !== props.harness)
              void save(switchCustomApiHarness(props.instance, harness));
          }}
        />
      ))}
      <View className="border-t border-border-subtle">
        <ListToggleRow
          icon="line.3.horizontal.decrease"
          label={gt`Free models only`}
          description={gt`Lists only the models this API offers for free.`}
          disabled={disabled}
          value={customApiFreeModelsOnly(props.instance)}
          onValueChange={(value) =>
            void save(withCustomApiConfig(props.instance, { freeModelsOnly: value }))
          }
        />
      </View>
      <View className="border-t border-border-subtle">
        <ListActionRow
          icon="key"
          label={hasKey ? gt`Replace API key` : gt`Add API key`}
          description={hasKey ? gt`A key is saved.` : gt`No key saved.`}
          loading={pending}
          disabled={disabled}
          onPress={editKey}
        />
      </View>
    </SettingsSection>
  );
}
