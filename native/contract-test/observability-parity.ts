// Parity test for getConfig's observability and feature flags: Node's redactConfiguredUrl,
// sampleRoutineSpans, RelayTracing.allowedFor and FeatureFlags.resolve against t5-config.
// Run after `cargo build --release -p t5-config`:
// `node native/contract-test/observability-parity.ts [--seed 1] [--count 2000]`
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repo = NodePath.resolve(here, "../..");
const requireFromServer = NodeModule.createRequire(NodePath.join(repo, "apps/server/package.json"));
const load = (specifier: string) =>
  import(NodeURL.pathToFileURL(requireFromServer.resolve(specifier)).href);
const source = (file: string) => import(NodeURL.pathToFileURL(NodePath.join(repo, file)).href);

const Effect = await load("effect/Effect");
const HttpObservability = await source("packages/shared/src/httpObservability.ts");
const FeatureFlags = await source("packages/shared/src/FeatureFlags.ts");
const ServerConfig = await source("apps/server/src/config.ts");
const RelayTracing = await source("apps/server/src/cloud/relayTracing.ts");

const option = (name: string, fallback: number) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
const SEED = option("--seed", 1);
const COUNT = option("--count", 2000);
let state = SEED * 2654435761;
const random = () => {
  state = (state * 1103515245 + 12345) % 2147483648;
  return state / 2147483648;
};
const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)] as T;
const chance = (p: number) => random() < p;

const URL_PARTS = [
  "http://",
  "https://",
  "HTTP://",
  "ws:",
  "custom+x://",
  "//",
  "\\\\",
  " \t",
  "u",
  ":",
  "p",
  "@",
  "host",
  "/",
  "\\",
  "?",
  "&",
  "=",
  "k",
  "v",
  "#",
  "%2",
  "%41",
  "+",
  "é",
  "\n",
  "a@b",
];
const randomUrl = () => {
  let url = chance(0.6) ? pick(URL_PARTS.slice(0, 7)) : "";
  const length = Math.floor(random() * 12);
  for (let index = 0; index < length; index += 1) url += pick(URL_PARTS);
  return url;
};

const FLAG_PARTS = [
  "secret_providers",
  "tanstack_source",
  "=",
  "true",
  "no",
  "maybe",
  ",",
  " ",
  "x",
  "github_app_client_id=Iv1",
];
const randomFlags = () => {
  if (chance(0.1)) return undefined;
  let list = "";
  const length = Math.floor(random() * 6);
  for (let index = 0; index < length; index += 1) list += pick(FLAG_PARTS);
  return list;
};

const ENV_VALUES: Record<string, ReadonlyArray<string>> = {
  T3CODE_TELEMETRY_ENABLED: ["", "yes", "no", " TRUE ", "maybe"],
  T3CODE_OTEL_SDK_DISABLED: ["", "1", "off", "bad"],
  OTEL_SDK_DISABLED: ["", "true", "TRUE", "1"],
  DO_NOT_TRACK: ["", "1", "0", " Yes ", "x"],
  CI: ["", "true", "false", "0", " "],
  GITHUB_ACTIONS: ["", "true"],
  JENKINS_URL: ["", "http://j"],
  T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: ["", "1", "0"],
};
const randomEnv = () => {
  const env: Record<string, string> = {};
  for (const [name, values] of Object.entries(ENV_VALUES))
    if (chance(0.3)) env[name] = pick(values);
  return env;
};

const randomConfig = () => {
  const config: Record<string, unknown> = {
    logsDir: "C:\\t5\\userdata\\logs",
    traceTimingEnabled: chance(0.7),
    traceMinLevel: pick(["All", "Trace", "Debug", "Info", "Warn", "Error", "Fatal", "None"]),
  };
  for (const name of ["Traces", "Metrics", "Logs"]) {
    if (!chance(0.4)) continue;
    config[`otlp${name}Url`] = pick([
      "http://u:p@c:4318/v1/x?api_key=s",
      "https://h/v1/x",
      randomUrl(),
    ]);
    config[`otlp${name}Source`] = pick(["environment", "bootstrap", "settings"]);
    if (chance(0.5))
      config[`otlp${name}Variable`] = `OTEL_EXPORTER_OTLP_${name.toUpperCase()}_ENDPOINT`;
  }
  return config;
};

// `loadServerConfig`'s observability literal (ws.ts), built from Node's own helpers.
const nodeObservability = (
  config: Record<string, any>,
  env: Record<string, string>,
  policy: unknown,
) => ({
  logsDirectoryPath: config.logsDir,
  localTracingEnabled: true,
  browserTraceUpload: {
    gzip: true,
    sampleRoutineSpans:
      config.otlpTracesUrl === undefined && ServerConfig.sampleRoutineSpans(config),
  },
  ...(config.otlpTracesUrl !== undefined
    ? {
        otlpTracesUrl: HttpObservability.redactConfiguredUrl(config.otlpTracesUrl),
        otlpTracesSource: config.otlpTracesSource,
        otlpTracesVariable: config.otlpTracesVariable,
      }
    : {}),
  otlpTracesEnabled: config.otlpTracesUrl !== undefined,
  ...(config.otlpMetricsUrl !== undefined
    ? {
        otlpMetricsUrl: HttpObservability.redactConfiguredUrl(config.otlpMetricsUrl),
        otlpMetricsSource: config.otlpMetricsSource,
        otlpMetricsVariable: config.otlpMetricsVariable,
      }
    : {}),
  otlpMetricsEnabled: config.otlpMetricsUrl !== undefined,
  ...(config.otlpLogsUrl !== undefined
    ? {
        otlpLogsUrl: HttpObservability.redactConfiguredUrl(config.otlpLogsUrl),
        otlpLogsSource: config.otlpLogsSource,
        otlpLogsVariable: config.otlpLogsVariable,
      }
    : {}),
  otlpLogsEnabled: config.otlpLogsUrl !== undefined,
  relayTracingAllowed: RelayTracing.allowedFor(env, policy),
});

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

const results = { redact: 0, flags: 0, observability: 0 };
let failures = 0;
const report = (kind: string, input: unknown, node: unknown, answer: unknown) => {
  failures += 1;
  if (failures <= 8)
    console.log(
      kind,
      JSON.stringify(input),
      "node",
      JSON.stringify(node),
      "rust",
      JSON.stringify(answer),
    );
};
for (let index = 0; index < COUNT; index += 1) {
  const url = randomUrl();
  const redacted = HttpObservability.redactConfiguredUrl(url);
  const redactedRust = await rust({ op: "redact", url });
  if (redacted === redactedRust) results.redact += 1;
  else report("redact", url, redacted, redactedRust);

  const list = randomFlags();
  const flags = await Effect.runPromise(FeatureFlags.resolve(list));
  const nodeFlags = {
    secretProviders: flags.secretProviders,
    tanstackSource: flags.tanstackSource,
  };
  const rustFlags = await rust({ op: "flags", list });
  if (JSON.stringify(nodeFlags) === JSON.stringify(rustFlags)) results.flags += 1;
  else report("flags", list, nodeFlags, rustFlags);

  const config = randomConfig();
  const env = randomEnv();
  const policy = chance(0.2)
    ? { limits: { telemetry: chance(0.5) } }
    : chance(0.1)
      ? {}
      : undefined;
  const node = JSON.parse(JSON.stringify(nodeObservability(config, env, policy)));
  const answer = await rust({ op: "observability", config, env, policy: policy ?? null });
  if (JSON.stringify(node) === JSON.stringify(answer)) results.observability += 1;
  else report("observability", { config, env, policy }, node, answer);
}
child.stdin.end();
console.log(
  `redact ${results.redact}/${COUNT}, flags ${results.flags}/${COUNT}, observability ${results.observability}/${COUNT} same, seed ${SEED}`,
);
process.exitCode = failures === 0 ? 0 : 1;
