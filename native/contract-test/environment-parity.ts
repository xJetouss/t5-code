// Parity test for the environment descriptor: Node's own ServerEnvironment (identity and
// descriptor) and the Rust port read the same random state folders on this machine.
// Run after `cargo build --release -p t5-settings`:
// `node native/contract-test/environment-parity.ts [--seed 1] [--count 60]`
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repo = NodePath.resolve(here, "../..");
const requireFromServer = NodeModule.createRequire(NodePath.join(repo, "apps/server/package.json"));
const load = (specifier: string) =>
  import(NodeURL.pathToFileURL(requireFromServer.resolve(specifier)).href);
const serverSource = (file: string) =>
  import(NodeURL.pathToFileURL(NodePath.join(repo, "apps/server/src", file)).href);

const [Effect, Option, References, FileSystem, Path, Layer] = await Promise.all(
  [
    "effect/Effect",
    "effect/Option",
    "effect/References",
    "effect/FileSystem",
    "effect/Path",
    "effect/Layer",
  ].map(load),
);
const SecureRandom = await load("effect/crypto/SecureRandom");
const ConfigProvider = await load("effect/ConfigProvider");
const NodeFileSystem = await load("@effect/platform-node/NodeFileSystem");
const NodePathLayer = await load("@effect/platform-node/NodePath");
const NodeChildProcessSpawner = await load("@effect/platform-node/NodeChildProcessSpawner");
const ServerEnvironment = await serverSource("environment/ServerEnvironment.ts");
const { ServerConfig } = await serverSource("config.ts");
const ServerSecretStore = await serverSource("auth/ServerSecretStore.ts");
const ServerSettings = await serverSource("serverSettings.ts");
const ProcessRunner = await serverSource("processRunner.ts");
const fileSystem = await Effect.runPromise(
  Effect.provide(Effect.service(FileSystem.FileSystem), NodeFileSystem.layer),
);
const path = await Effect.runPromise(
  Effect.provide(Effect.service(Path.Path), NodePathLayer.layer),
);
const processRunner = await Effect.runPromise(
  Effect.provide(
    Effect.service(ProcessRunner.ProcessRunner),
    ProcessRunner.layer.pipe(Layer.provide(NodeChildProcessSpawner.layer)),
  ).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  ),
);

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const option = (name: string, fallback: number) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
const SEED = option("--seed", 1);
const COUNT = option("--count", 60);
let state = SEED * 2654435761;
const random = () => {
  state = (state * 1103515245 + 12345) % 2147483648;
  return state / 2147483648;
};
const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)] as T;
const chance = (p: number) => random() < p;

const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-environment-"));
const SLOT = 5 * 60_000;

const writeState = (dir: string, setup: Setup) => {
  NodeFS.mkdirSync(NodePath.join(dir, "secrets"), { recursive: true });
  if (setup.environmentId !== undefined)
    NodeFS.writeFileSync(NodePath.join(dir, "environment-id"), setup.environmentId);
  for (const [name, value] of Object.entries(setup.secrets))
    NodeFS.writeFileSync(NodePath.join(dir, "secrets", `${name}.bin`), value);
  const dbPath = NodePath.join(dir, "state.sqlite");
  if (setup.database === "garbage") NodeFS.writeFileSync(dbPath, "not a database");
  if (setup.database === "empty" || setup.database === "migrated") {
    const db = new NodeSqlite.DatabaseSync(dbPath);
    db.exec("CREATE TABLE other (x)");
    if (setup.database === "migrated") {
      db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER, name TEXT)");
      for (const id of setup.migrations)
        db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)").run(id, `m${id}`);
    }
    db.close();
  }
  return dbPath;
};

type Setup = {
  environmentId: string | undefined;
  secrets: Record<string, string>;
  database: "none" | "garbage" | "empty" | "migrated";
  migrations: number[];
  environmentName: string;
  env: Record<string, string>;
  desktopAppUpdate: boolean;
};

const nodeDescriptor = async (dir: string, dbPath: string, setup: Setup) => {
  for (const name of ["T3CODE_ENVIRONMENT_LABEL", "T3CODE_ENVIRONMENT_MACHINE_KIND"]) {
    if (setup.env[name] === undefined) delete process.env[name];
    else process.env[name] = setup.env[name];
  }
  const config = {
    cwd: repo,
    mode: "desktop",
    dbPath,
    stateDir: dir,
    environmentIdPath: NodePath.join(dir, "environment-id"),
    desktopAppUpdate: setup.desktopAppUpdate,
    desktopTelemetryControlFd: setup.desktopAppUpdate ? 3 : undefined,
  };
  const secrets = {
    get: (name: string) =>
      Effect.sync(() => {
        const file = NodePath.join(dir, "secrets", `${name}.bin`);
        return NodeFS.existsSync(file)
          ? Option.some(new Uint8Array(NodeFS.readFileSync(file)))
          : Option.none();
      }),
  };
  const program = Effect.scoped(
    Effect.flatMap(
      ServerEnvironment.make,
      (service: { getDescriptor: unknown }) => service.getDescriptor,
    ),
  ).pipe(
    Effect.provide(ServerEnvironment.layerIdentity),
    Effect.provideService(ServerConfig, config),
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    Effect.provideService(ServerSettings.ServerSettingsService, {
      getSettings: Effect.succeed({ environmentName: setup.environmentName }),
    }),
    Effect.provideService(References.MinimumLogLevel, "None"),
    // The overrides come from this case's environment; the default provider reads it once.
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({ env: { ...process.env } }),
    ),
    Effect.provideService(
      SecureRandom.SecureRandom,
      SecureRandom.make((size: number) => crypto.getRandomValues(new Uint8Array(size))),
    ),
    Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  return JSON.parse(JSON.stringify(await Effect.runPromise(program))) as Json;
};

const exe = NodePath.join(
  repo,
  "native/target/release",
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script outside Effect.
  process.platform === "win32" ? "t5-settings-check.exe" : "t5-settings-check",
);
const rustDescriptor = (dir: string, dbPath: string, setup: Setup, nowMs: number) => {
  const rust = NodeChildProcess.spawnSync(exe, [], {
    input: JSON.stringify({
      op: "environment",
      stateDir: dir,
      cwd: repo,
      dbPath,
      desktopAppUpdate: setup.desktopAppUpdate,
      environmentName: setup.environmentName,
      env: setup.env,
      nowMs,
    }),
    encoding: "utf8",
  });
  NodeAssert.equal(rust.status, 0, rust.stderr);
  return JSON.parse(rust.stdout) as Json;
};

const differences = (node: Json, rust: Json, at = ""): string[] => {
  if (JSON.stringify(node) === JSON.stringify(rust)) return [];
  if (
    node &&
    rust &&
    typeof node === "object" &&
    typeof rust === "object" &&
    !Array.isArray(node)
  ) {
    const keys = [...new Set([...Object.keys(node), ...Object.keys(rust as object)])];
    const inner = keys.flatMap((key) =>
      differences(
        (node as { [key: string]: Json })[key] ?? null,
        (rust as { [key: string]: Json })[key] ?? null,
        `${at}.${key}`,
      ),
    );
    return inner.length > 0 ? inner : [`  ${at}: key order differs`];
  }
  return [`  ${at}: node ${JSON.stringify(node)} rust ${JSON.stringify(rust)}`];
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
let same = 0;
let created = 0;
const failures: string[] = [];
for (let index = 0; index < COUNT; index++) {
  const now = Date.now();
  const end = Math.floor(now / SLOT);
  const days = pick([0, 1, 2, 3]);
  const history = {
    since: end - 288 * days - pick([0, 5]),
    slots: Array.from({ length: 288 * days }, (_, n) => end - 288 * days + n).filter(() =>
      chance(pick([1, 0.95, 0.5])),
    ),
  };
  const setup: Setup = {
    environmentId: chance(0.8) ? pick(["env-1", "  spaced-id \n", "", "   "]) : undefined,
    secrets: {
      ...(chance(0.5) ? { "cloud-publish-agent-activity": pick(["true", "false", ""]) } : {}),
      ...(chance(0.5) ? { "cloud-relay-url": pick(["wss://relay.test", ""]) } : {}),
      ...(chance(0.5) ? { "cloud-relay-environment-credential": pick(["cred", ""]) } : {}),
      ...(chance(0.6)
        ? { "environment-uptime": pick([JSON.stringify(history), "{", '{"since":1}']) }
        : {}),
    },
    database: pick(["none", "garbage", "empty", "migrated"] as const),
    migrations: Array.from({ length: Math.floor(random() * 4) }, () => pick([1, 50, 133, 140])),
    environmentName: pick(["", "  ", " Work box ", "Studio"]),
    env: {
      ...(chance(0.25) ? { T3CODE_ENVIRONMENT_LABEL: pick(["Lab", "  ", " Named "]) } : {}),
      ...(chance(0.25)
        ? { T3CODE_ENVIRONMENT_MACHINE_KIND: pick(["laptop", "mac-mini", "toaster", ""]) }
        : {}),
    },
    desktopAppUpdate: chance(0.3),
  };
  // A missing or blank ID makes both create one, so each gets its own folder.
  const fresh = !setup.environmentId?.trim();
  const nodeDir = NodePath.join(root, `n${index}`);
  const rustDir = fresh ? NodePath.join(root, `r${index}`) : nodeDir;
  const nodeDb = writeState(nodeDir, setup);
  const rustDb = fresh ? writeState(rustDir, setup) : nodeDb;
  const expected = (await nodeDescriptor(nodeDir, nodeDb, setup)) as { [key: string]: Json };
  const actual = rustDescriptor(rustDir, rustDb, setup, now) as { [key: string]: Json };
  if (fresh) {
    const saved = NodeFS.readFileSync(NodePath.join(rustDir, "environment-id"), "utf8").trim();
    if (UUID.test(String(actual.environmentId)) && saved === actual.environmentId) {
      created++;
      actual.environmentId = expected.environmentId;
    }
  }
  if (JSON.stringify(expected) === JSON.stringify(actual)) same++;
  else if (failures.length < 3)
    failures.push(
      `${JSON.stringify(setup).slice(0, 300)}\n${differences(expected, actual).join("\n")}`,
    );
}
NodeFS.rmSync(root, { recursive: true, force: true });
console.log(`environment: ${same}/${COUNT} same (${created} IDs created by Rust)`);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
