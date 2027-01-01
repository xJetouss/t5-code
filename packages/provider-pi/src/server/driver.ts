// User-wide ~/.pi/agent state makes continuation identity use default instance grouping.
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { isAutoModeBaseUrl } from "@t3tools/shared/autoMode";
import { PiSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  makeLazyProviderAdapter,
  makeLazyProviderTextGeneration,
} from "@t3tools/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { piUsageReader, type PiUsageReaderEnv } from "./usage.ts";
import * as DateTime from "effect/DateTime";
import { customProviderUsageLimits } from "@t3tools/provider-opencode/server/customProvider";
import {
  registerAutoOnlyRoute,
  registerRelayRoute,
  relayKeyStats,
  relayStats,
} from "@t3tools/provider-opencode/server/usageRelay";
import {
  customApiAgentDir,
  customApiApiKey,
  customApiApiKeys,
  customApiUsesRelay,
  normalizeCustomApiBaseUrl,
  syncCustomApiModels,
  withCustomApiEnvironment,
} from "./customApi.ts";
import { PiMaintenanceResolver } from "./maintenance.ts";
import type { PiAdapterDriverEnv } from "./adapter.ts";
import { PiProviderCapabilities } from "./capabilities.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  buildInitialPiProviderSnapshot,
  checkPiProviderStatus,
  discoverPiCommandsForCwd,
  enrichPiSnapshot,
} from "./status.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  makeCachedProviderMaintenanceResolution,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";

const decodePiSettings = Schema.decodeSync(PiSettings);

const DRIVER_KIND = ProviderDriverKind.make("pi");

export type PiDriverEnv =
  | PiAdapterDriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path;

const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

export const PiDriver: ProviderDriver<PiSettings, PiDriverEnv, PiUsageReaderEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Pi",
    supportsMultipleInstances: true,
  },
  usage: piUsageReader,
  configSchema: PiSettings,
  defaultConfig: (): PiSettings => decodePiSettings({}),
  create: Effect.fn("PiDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config: savedConfig,
  }) {
    const config = {
      ...savedConfig,
      customProviderBaseUrl: normalizeCustomApiBaseUrl(savedConfig.customProviderBaseUrl),
    };
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const host = yield* ProviderHost.ProviderHost;
    // Pi runs extensions' session_start in its cwd; the server's cwd is $HOME on packaged desktop.
    const probeCwd = pathService.join(host.paths.providerStatusCacheDir, "pi-status-probe");
    const customApiDir = config.customProviderBaseUrl
      ? customApiAgentDir(pathService, host.paths.stateDir, instanceId)
      : undefined;
    // T5 Code: calls go through the loopback relay, which fails over between the saved keys and
    // counts usage per key.
    const relayBaseUrl =
      customApiDir && enabled && customApiUsesRelay(config.customProviderBaseUrl)
        ? yield* Effect.promise(() =>
            registerRelayRoute(
              instanceId,
              config.customProviderBaseUrl,
              customApiApiKeys(config) || undefined,
              displayName,
            ),
          )
        : undefined;
    if (customApiDir && enabled && !relayBaseUrl) {
      registerAutoOnlyRoute(
        instanceId,
        config.customProviderBaseUrl,
        customApiApiKeys(config) || undefined,
      );
    }
    // Auto has no API of its own: the relay lists its model.
    if (relayBaseUrl && isAutoModeBaseUrl(config.customProviderBaseUrl)) {
      config.customProviderBaseUrl = relayBaseUrl;
    }
    const instanceEnvironment = customApiDir
      ? withCustomApiEnvironment(environment, customApiDir, customApiApiKey(config))
      : environment;
    const processEnv = yield* mergeProviderInstanceEnvironment(instanceEnvironment);
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const withIdentity = withInstanceIdentity({
      instanceId,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    // T5 Code: a routing model's only model is "auto" to Pi; the user knows it by its own name.
    const routingName = isAutoModeBaseUrl(savedConfig.customProviderBaseUrl)
      ? displayName?.trim()
      : undefined;
    const stampIdentity = (draft: ServerProviderDraft): ServerProvider =>
      withIdentity(
        routingName
          ? { ...draft, models: draft.models.map((model) => ({ ...model, name: routingName })) }
          : draft,
      );
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies PiSettings;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(PiMaintenanceResolver, {
        binaryPath: effectiveConfig.binaryPath,
        env: processEnv,
        npmCacheDir: pathService.join(host.paths.providerStatusCacheDir, "npm"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );

    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      getCapabilities: () => Effect.succeed(PiProviderCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("./adapter.ts"),
      create: ({ PiAdapterDriver }) =>
        PiAdapterDriver.create({
          instanceId,
          displayName,
          accentColor,
          environment: instanceEnvironment,
          enabled,
          config: effectiveConfig,
        }),
    });
    const textGeneration = yield* makeLazyProviderTextGeneration({
      driver: DRIVER_KIND,
      load: Effect.promise(() => import("./textGeneration.ts")).pipe(
        Effect.flatMap(({ makePiTextGeneration }) =>
          makePiTextGeneration(effectiveConfig, processEnv, host.compatibility),
        ),
      ),
    });

    const syncCustomApi = customApiDir
      ? syncCustomApiModels({
          agentDir: customApiDir,
          config: effectiveConfig,
          savedBaseUrl: savedConfig.customProviderBaseUrl,
          ...(relayBaseUrl ? { modelsBaseUrl: relayBaseUrl } : {}),
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not write the custom API models file", { cause }).pipe(
              Effect.as(undefined),
            ),
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
          Effect.provideService(HttpClient.HttpClient, httpClient),
        )
      : Effect.undefined;
    const checkProvider = fileSystem.makeDirectory(probeCwd, { recursive: true }).pipe(
      Effect.ignore,
      Effect.andThen(syncCustomApi),
      Effect.zipWith(
        checkPiProviderStatus(effectiveConfig, processEnv, probeCwd, host.compatibility),
        // Without models, an API that failed to answer is the reason, not its price list.
        (listingFailure, provider) =>
          listingFailure !== undefined &&
          provider.auth.status === "unauthenticated" &&
          provider.models.length === 0
            ? { ...provider, message: listingFailure }
            : provider,
      ),
      Effect.map(stampIdentity),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<PiSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialPiProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
      ...(relayBaseUrl
        ? {
            checkUsageLimits: Effect.map(DateTime.now, (now) => {
              const limits = customProviderUsageLimits(
                {
                  checkedAt: DateTime.formatIso(now),
                  models: [],
                  freeOnly: false,
                  credits: null,
                  usage: null,
                },
                relayStats(instanceId),
                config.customProviderBaseUrl,
                undefined,
                relayKeyStats(instanceId),
              );
              return limits.windows.length > 0 ? { ...limits, unavailable: undefined } : undefined;
            }),
          }
        : {}),
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichPiSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
              publishSnapshot,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Pi snapshot.",
            cause,
          }),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd: (workspaceCwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              discoverPiCommandsForCwd(effectiveConfig, processEnv, workspaceCwd).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.mapError(
                  (cause) =>
                    new ProviderDriverError({
                      driver: DRIVER_KIND,
                      instanceId,
                      detail: "Failed to discover Pi workspace commands.",
                      cause,
                    }),
                ),
              ),
            ]).pipe(
              Effect.map(([machineSnapshot, commands]) => ({
                ...machineSnapshot,
                ...commands,
                slashCommandsPending: false,
              })),
            ),
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
