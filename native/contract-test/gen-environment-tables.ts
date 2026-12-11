// Writes native/crates/t5-settings/environment.json: the environment descriptor's capabilities as
// Node's own ServerEnvironment builds them, per host platform and desktop-update mode.
// `node native/contract-test/gen-environment-tables.ts [--check]`
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repo = NodePath.resolve(here, "../..");
const requireFromServer = NodeModule.createRequire(NodePath.join(repo, "apps/server/package.json"));
const load = (specifier: string) =>
  import(NodeURL.pathToFileURL(requireFromServer.resolve(specifier)).href);
const serverSource = (file: string) =>
  import(NodeURL.pathToFileURL(NodePath.join(repo, "apps/server/src", file)).href);
const packageSource = (file: string) =>
  import(NodeURL.pathToFileURL(NodePath.join(repo, "packages", file)).href);

const [Effect, Option, References, FileSystem, Path] = await Promise.all(
  ["effect/Effect", "effect/Option", "effect/References", "effect/FileSystem", "effect/Path"].map(
    load,
  ),
);
const NodeFileSystem = await load("@effect/platform-node/NodeFileSystem");
const NodePathLayer = await load("@effect/platform-node/NodePath");
const fileSystem = await Effect.runPromise(
  Effect.provide(Effect.service(FileSystem.FileSystem), NodeFileSystem.layer),
);
const path = await Effect.runPromise(
  Effect.provide(Effect.service(Path.Path), NodePathLayer.layer),
);
const ServerEnvironment = await serverSource("environment/ServerEnvironment.ts");
const { ServerConfig } = await serverSource("config.ts");
const ServerSecretStore = await serverSource("auth/ServerSecretStore.ts");
const ServerSettings = await serverSource("serverSettings.ts");
const ProcessRunner = await serverSource("processRunner.ts");
const HostProcess = await packageSource("shared/src/HostProcess.ts");

// The label and machine probes only feed fields this table leaves out; these settle them at once.
process.env.T3CODE_ENVIRONMENT_LABEL = "environment";
process.env.T3CODE_ENVIRONMENT_MACHINE_KIND = "desktop";
const descriptor = (platform: string, desktopAppUpdate: boolean) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(
        ServerEnvironment.make,
        (service: { getDescriptor: unknown }) => service.getDescriptor,
      ),
    ).pipe(
      Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed("environment"),
      }),
      Effect.provideService(ServerConfig, {
        cwd: repo,
        mode: "desktop",
        dbPath: NodePath.join(here, "no-such-folder", "state.sqlite"),
        stateDir: NodePath.join(here, "no-such-folder"),
        desktopAppUpdate,
        desktopTelemetryControlFd: desktopAppUpdate ? 3 : undefined,
      }),
      Effect.provideService(ServerSecretStore.ServerSecretStore, {
        get: () => Effect.succeed(Option.none()),
      }),
      Effect.provideService(ServerSettings.ServerSettingsService, {
        getSettings: Effect.succeed({ environmentName: "" }),
      }),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.LinuxLibc, "gnu"),
      Effect.provideService(References.MinimumLogLevel, "None"),
      Effect.provideService(ProcessRunner.ProcessRunner, {}),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    ),
  ) as Promise<{ serverVersion: string; capabilities: Record<string, unknown> }>;

const capabilities: Record<string, Record<string, unknown>> = {};
let serverVersion = "";
for (const platform of ["darwin", "linux", "win32"]) {
  for (const desktopAppUpdate of [false, true]) {
    const built = await descriptor(platform, desktopAppUpdate);
    serverVersion = built.serverVersion;
    capabilities[`${platform}${desktopAppUpdate ? "+desktopAppUpdate" : ""}`] = built.capabilities;
  }
}
const { BUILD_MIGRATION_HEAD } = await serverSource("persistence/databaseMigrationHead.ts");
const { ENVIRONMENT_MACHINE_KINDS } = await packageSource("contracts/src/environment.ts");
const tables = {
  serverVersion,
  buildMigrationHead: BUILD_MIGRATION_HEAD,
  machineKinds: ENVIRONMENT_MACHINE_KINDS,
  capabilities,
};

const content = `${JSON.stringify(tables, null, 2)}\n`;
const target = NodePath.join(repo, "native/crates/t5-settings/environment.json");
if (process.argv.includes("--check")) {
  const current = NodeFS.existsSync(target)
    ? NodeFS.readFileSync(target, "utf8").replaceAll("\r\n", "\n")
    : "";
  if (current !== content) {
    console.error(
      "environment.json is out of date: run node native/contract-test/gen-environment-tables.ts",
    );
    process.exit(1);
  }
  console.log("environment.json matches the server");
} else {
  NodeFS.writeFileSync(target, content);
  console.log(`wrote ${target}`);
}
