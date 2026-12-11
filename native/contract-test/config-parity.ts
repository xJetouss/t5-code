// Parity test for the server configuration: Node's own resolveServerConfig and the Rust port
// (t5-config) resolve the same random flags, variables and bootstrap envelopes.
// Run after `cargo build --release -p t5-config`:
// `node native/contract-test/config-parity.ts [--seed 1] [--count 400]`
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repo = NodePath.resolve(here, "../..");
const requireFromServer = NodeModule.createRequire(NodePath.join(repo, "apps/server/package.json"));
const load = (specifier: string) =>
  import(NodeURL.pathToFileURL(requireFromServer.resolve(specifier)).href);
const serverSource = (file: string) =>
  import(NodeURL.pathToFileURL(NodePath.join(repo, "apps/server/src", file)).href);

const [Effect, Option, FileSystem, Path, ConfigProvider, Exit, Cause] = await Promise.all(
  [
    "effect/Effect",
    "effect/Option",
    "effect/FileSystem",
    "effect/Path",
    "effect/ConfigProvider",
    "effect/Exit",
    "effect/Cause",
  ].map(load),
);
const HostProcess = await import(
  NodeURL.pathToFileURL(NodePath.join(repo, "packages/shared/src/HostProcess.ts")).href
);
const Net = await import(
  NodeURL.pathToFileURL(NodePath.join(repo, "packages/shared/src/Net.ts")).href
);
const NodeFileSystem = await load("@effect/platform-node/NodeFileSystem");
const NodePathLayer = await load("@effect/platform-node/NodePath");
const CliConfig = await serverSource("cli/config.ts");
const ServerConfig = await serverSource("config.ts");
const fileSystem = await Effect.runPromise(
  Effect.provide(Effect.service(FileSystem.FileSystem), NodeFileSystem.layer),
);
const path = await Effect.runPromise(
  Effect.provide(Effect.service(Path.Path), NodePathLayer.layer),
);
const withPlatform = (effect: unknown) =>
  Effect.provideService(
    Effect.provideService(effect, FileSystem.FileSystem, fileSystem),
    Path.Path,
    path,
  );
const staticDir: string | undefined = await Effect.runPromise(
  withPlatform(ServerConfig.resolveStaticDir()),
);

const option = (name: string, fallback: number) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
const SEED = option("--seed", 1);
const COUNT = option("--count", 400);
let state = SEED * 2654435761;
const random = () => {
  state = (state * 1103515245 + 12345) % 2147483648;
  return state / 2147483648;
};
const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)] as T;
const chance = (p: number) => random() < p;

const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-config-"));
const home = NodePath.join(root, "home");

const BOOLEANS = [
  "yes",
  "true",
  "false",
  "yes",
  "no",
  "on",
  "off",
  "1",
  "0",
  "y",
  "n",
  "",
  "TRUE",
  "maybe",
];
const INTS = ["443", "", "5", "0", "-3", "1e3", "1.5", "+7", "70000", "abc", "443"];
const URLS = [
  "",
  "http://collector:4318",
  "https://h/base/",
  "https://h/p?key=1",
  "ftp://x",
  "nope",
  " http://a ",
];
const HEADERS = ["", "a=1", "a=1,b=%20x", "=1", "a=%zz", "k=v, ,m=n", "x"];
const ENV_VALUES: Record<string, ReadonlyArray<string>> = {
  T3CODE_LOG_LEVEL: ["", "Debug", "Info", "info", "None", "Trace"],
  T3CODE_TRACE_MIN_LEVEL: ["Warn", "", "Error", "bad"],
  T3CODE_TRACE_TIMING_ENABLED: BOOLEANS,
  T3CODE_TRACE_FILE: ["", "C:\\traces\\t.ndjson", "rel/t.ndjson"],
  T3CODE_TRACE_MAX_BYTES: INTS,
  T3CODE_TRACE_MAX_FILES: INTS,
  T3CODE_TRACE_BATCH_WINDOW_MS: INTS,
  T3CODE_DEV_ALLOWED_ORIGINS: ["", "a, b,,c", " "],
  T3CODE_OTLP_TRACES_URL: URLS,
  T3CODE_OTLP_METRICS_URL: URLS,
  T3CODE_OTLP_LOGS_URL: URLS,
  T3CODE_OTLP_EXPORT_INTERVAL_MS: INTS,
  T3CODE_OTLP_HEADERS: ["a=1,b=%20x", ...HEADERS],
  T3CODE_OTLP_PROTOCOL: ["http/protobuf", "", "http/json", "http/protobuf", "HTTP/JSON", "grpc"],
  T3CODE_MODE: ["desktop", "", "web", "desktop", "Web"],
  T3CODE_PORT: INTS,
  T3CODE_HOST: ["", "localhost", "LOCALHOST.", "0.0.0.0", "::", "[::]", "192.168.1.5", "*"],
  T3CODE_HOME: ["", " ", "~", "~/t5home", "relhome"],
  VITE_DEV_SERVER_URL: [
    "http://localhost:5173",
    "",
    "http://localhost:5173",
    "HTTP://Dev:80/x/../y",
    "notaurl",
  ],
  T3CODE_DEV_AUTH_TOKEN: ["", "short", "   ", "x".repeat(32), ` ${"y".repeat(40)} `],
  T3CODE_NO_BROWSER: BOOLEANS,
  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: BOOLEANS,
  T3CODE_LOG_WS_EVENTS: BOOLEANS,
  T3CODE_TAILSCALE_SERVE: BOOLEANS,
  T3CODE_TAILSCALE_SERVE_PORT: INTS,
  T3CODE_LAN: BOOLEANS,
  T3CODE_BOOTSTRAP_FD: ["", "x"],
  T3CODE_OTEL_SDK_DISABLED: BOOLEANS,
  OTEL_SDK_DISABLED: ["", "true", "TRUE", "false", "1"],
  OTEL_RESOURCE_ATTRIBUTES: ["", "a=1,b=2", "a=%zz", "k=v,=x,y=", "1=a,b=c,0=z"],
  OTEL_EXPORTER_OTLP_ENDPOINT: URLS,
  OTEL_EXPORTER_OTLP_PROTOCOL: ["", "http/json", "HTTP/PROTOBUF", "grpc"],
  OTEL_EXPORTER_OTLP_HEADERS: HEADERS,
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: URLS,
  OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: ["", "http/json", "grpc"],
  OTEL_EXPORTER_OTLP_TRACES_HEADERS: HEADERS,
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: URLS,
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: URLS,
  OTEL_EXPORTER_OTLP_LOGS_HEADERS: HEADERS,
  OTEL_TRACES_EXPORTER: ["", "otlp", "none", "none,otlp", "zipkin, jaeger,zipkin", "console"],
  OTEL_METRICS_EXPORTER: ["", "otlp", "none", "prometheus"],
  OTEL_LOGS_EXPORTER: ["", "none", "otlp,console"],
};

// Variables whose bad values fail the whole configuration; the first listed value is valid.
const STRICT = new Set(
  Object.keys(ENV_VALUES).filter(
    (name) => name.startsWith("T3CODE_") || name === "VITE_DEV_SERVER_URL",
  ),
);

const randomEnv = () => {
  const env: Record<string, string> = {};
  for (const [name, values] of Object.entries(ENV_VALUES)) {
    if (!chance(0.12)) continue;
    // Mostly values that parse, so most cases resolve instead of failing on the first variable.
    const value = pick(values);
    env[name] = chance(0.7) && STRICT.has(name) ? values[0]! : value;
  }
  return env;
};

const randomFlags = (caseDir: string) => {
  const flags: Record<string, unknown> = {};
  if (chance(0.2)) flags.mode = pick(["web", "desktop"]);
  if (chance(0.15)) flags.port = pick([1, 3773, 8080, 65535]);
  if (chance(0.15)) flags.host = pick(["localhost", "0.0.0.0", "::1", "[::]", "my-host"]);
  if (chance(0.3)) flags.baseDir = pick([caseDir, " ", "~/flagbase", `${caseDir}\\nested`, ""]);
  if (chance(0.25))
    flags.cwd = pick([caseDir, ` ${caseDir} `, "  rel dir", ".", " ..", "~/work", "~", "  ~/x"]);
  if (chance(0.15)) flags.devUrl = pick(["http://localhost:5173/", "https://dev.example/"]);
  for (const key of [
    "noBrowser",
    "autoBootstrapProjectFromCwd",
    "logWebSocketEvents",
    "tailscaleServeEnabled",
    "lan",
  ]) {
    if (chance(0.15)) flags[key] = chance(0.5);
  }
  if (chance(0.1)) flags.tailscaleServePort = pick([443, 8443]);
  return flags;
};

const randomBootstrap = () => {
  if (!chance(0.35)) return undefined;
  const envelope: Record<string, unknown> = {
    mode: chance(0.95) ? "desktop" : "web",
    noBrowser: chance(0.5),
    port: chance(0.95) ? pick([3773, 4000, 3773.0]) : 0,
    host: pick(["127.0.0.1", "localhost", "0.0.0.0"]),
    desktopBootstrapToken: "token",
    tailscaleServeEnabled: chance(0.3),
    tailscaleServePort: 443,
  };
  if (chance(0.3)) envelope.t3Home = pick(["~/boothome", "", "C:\\boot"]);
  if (chance(0.3)) envelope.otlpTracesUrl = pick(["http://boot:4318/v1/traces", "", " "]);
  if (chance(0.3)) envelope.otlpLogsUrl = "http://saved:4318/v1/logs";
  if (chance(0.2)) envelope.desktopTelemetryFd = pick([3, 0]);
  if (chance(0.2)) envelope.desktopAppUpdate = chance(0.5);
  if (chance(0.2)) envelope.shellEnvironmentPrepared = true;
  if (chance(0.2)) envelope.resourceMonitorPath = pick([" C:\\mon ", "  ", "x"]);
  if (chance(0.1)) envelope.desktopBootstrapSecret = "secret";
  if (chance(0.1)) envelope.extra = 1;
  if (chance(0.05)) delete envelope.host;
  return JSON.stringify(envelope);
};

const writeSettings = (caseDir: string) => {
  if (!chance(0.4)) return;
  const observability = pick([
    { otlpLogsUrl: "http://saved:4318/v1/logs" },
    { otlpTracesUrl: " http://saved:4318/v1/traces ", otlpMetricsUrl: "" },
    { otlpTracesUrl: 5 },
    "nope",
  ]);
  const raw = chance(0.1) ? "{not json" : JSON.stringify({ observability });
  for (const sub of ["userdata", "dev"]) {
    NodeFS.mkdirSync(NodePath.join(caseDir, sub), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(caseDir, sub, "settings.json"), raw);
  }
};

const nodeResolve = async (
  caseEnv: Record<string, string>,
  flags: Record<string, unknown>,
  bootstrapLine: string | undefined,
  cliLogLevel: string | undefined,
  headless: boolean,
  forceAutoBootstrap: boolean | undefined,
  selectedPort: number,
) => {
  let fd: number | undefined;
  if (bootstrapLine !== undefined) {
    const file = NodePath.join(root, `bootstrap-${Math.floor(random() * 1e9)}.json`);
    NodeFS.writeFileSync(file, `${bootstrapLine}\n`);
    fd = NodeFS.openSync(file, "r");
  }
  const some = (key: string, map: (value: unknown) => unknown = (value) => value) =>
    flags[key] === undefined ? Option.none() : Option.some(map(flags[key]));
  const cliFlags = {
    mode: some("mode"),
    port: some("port"),
    host: some("host"),
    baseDir: some("baseDir"),
    cwd: some("cwd"),
    devUrl: some("devUrl", (value) => new URL(String(value))),
    noBrowser: some("noBrowser"),
    bootstrapFd: fd === undefined ? Option.none() : Option.some(fd),
    autoBootstrapProjectFromCwd: some("autoBootstrapProjectFromCwd"),
    logWebSocketEvents: some("logWebSocketEvents"),
    tailscaleServeEnabled: some("tailscaleServeEnabled"),
    tailscaleServePort: some("tailscaleServePort"),
    lan: some("lan"),
  };
  const program = CliConfig.resolveServerConfig(
    cliFlags,
    cliLogLevel === undefined ? Option.none() : Option.some(cliLogLevel),
    {
      prepareDirectories: false,
      ...(headless ? { startupPresentation: "headless" } : {}),
      ...(forceAutoBootstrap === undefined
        ? {}
        : { forceAutoBootstrapProjectFromCwd: forceAutoBootstrap }),
      selectAutomaticPort: () => Effect.succeed(selectedPort),
    },
  );
  const exit = await Effect.runPromiseExit(
    withPlatform(program).pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(Net.NetService, Net.make()),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: caseEnv }))),
    ),
  );
  // The envelope reader closes the descriptor itself; one it never read stays open until exit.
  if (Exit.isFailure(exit)) {
    const text = String(Cause.pretty(exit.cause));
    if (process.env.T5_DEBUG) console.log(text.slice(0, 600));
    return { error: text.includes("BootstrapEnvelopeDecodeError") ? "bootstrap" : "config" };
  }
  const config = JSON.parse(JSON.stringify(exit.value));
  if (config.devAuthToken !== undefined) config.devAuthToken = "<redacted>";
  return config;
};

const binary = NodePath.join(repo, "native/target/release/t5-config-check.exe");
const child = NodeChildProcess.spawn(
  NodeFS.existsSync(binary) ? binary : binary.replace(/\.exe$/, ""),
  [],
  { stdio: ["pipe", "pipe", "inherit"] },
);
const lines = NodeReadline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const rust = async (request: unknown) => {
  child.stdin.write(`${JSON.stringify(request)}\n`);
  const next = await lines.next();
  return JSON.parse(String(next.value));
};

const diff = (a: unknown, b: unknown, at = ""): string[] => {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    const out = keys.flatMap((key) =>
      diff(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
        `${at}.${key}`,
      ),
    );
    if (out.length === 0) out.push(`${at}: key order ${Object.keys(a)} vs ${Object.keys(b)}`);
    return out;
  }
  return [`${at}: node ${JSON.stringify(a)} rust ${JSON.stringify(b)}`];
};

let same = 0;
let failures = 0;
const errors = { node: 0, both: 0 };
for (let index = 0; index < COUNT; index += 1) {
  const caseDir = NodePath.join(root, `case-${index}`);
  NodeFS.mkdirSync(caseDir, { recursive: true });
  const caseEnv = randomEnv();
  const flags = randomFlags(caseDir);
  if (flags.baseDir === undefined && !("T3CODE_HOME" in caseEnv) && chance(0.7))
    flags.baseDir = caseDir;
  // A `~` base dir means the test's own home, never a `~` folder under the working directory.
  const settingsDir =
    typeof flags.baseDir === "string" && flags.baseDir.trim()
      ? flags.baseDir.replace(/^~(?=[\\/])/, home)
      : caseDir;
  writeSettings(settingsDir);
  const bootstrapLine = randomBootstrap();
  const cliLogLevel = chance(0.1) ? pick(["Debug", "Error"]) : undefined;
  const headless = chance(0.1);
  const forceAutoBootstrap = chance(0.1) ? chance(0.5) : undefined;
  const selectedPort = pick([3773, 40123]);
  const node = await nodeResolve(
    caseEnv,
    flags,
    bootstrapLine,
    cliLogLevel,
    headless,
    forceAutoBootstrap,
    selectedPort,
  );
  const answer = await rust({
    op: "resolve",
    env: caseEnv,
    flags,
    bootstrapLine,
    cliLogLevel,
    headless,
    forceAutoBootstrap,
    selectedPort,
    home,
    processCwd: process.cwd(),
    staticDir,
  });
  const differences = diff(node, answer);
  if (differences.length === 0) {
    same += 1;
    if (node.error !== undefined) errors.both += 1;
    continue;
  }
  failures += 1;
  if (failures <= 5) {
    console.log(`case ${index}`, JSON.stringify({ caseEnv, flags, bootstrapLine }));
    for (const line of differences.slice(0, 8)) console.log("  ", line);
  }
}
child.stdin.end();
NodeFS.rmSync(root, { recursive: true, force: true });
console.log(`config: ${same}/${COUNT} same (${errors.both} rejected by both), seed ${SEED}`);
process.exitCode = failures === 0 ? 0 : 1;
