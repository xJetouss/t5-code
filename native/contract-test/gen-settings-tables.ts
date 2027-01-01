// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- a plain Node export script run by hand.
// Exports the tables `server.getSettings` needs besides the schema, for t5-settings: which
// fields of which settings groups hold secrets, the secret provider kinds this build knows, and
// the provider defaults the text generation fallback reads.
// Run: `node native/contract-test/gen-settings-tables.ts`; `--check` only reports a stale export.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repo = NodePath.resolve(here, "../..");
const server = NodePath.join(repo, "apps/server");
const requireFromServer = NodeModule.createRequire(NodePath.join(server, "package.json"));
// Workspace packages export TypeScript under the "import" condition only.
const resolveImport = (specifier: string) => {
  const [scope, name, ...rest] = specifier.split("/");
  const root = NodePath.dirname(
    requireFromServer.resolve
      .paths(specifier)!
      .map((dir) => NodePath.join(dir, scope, name, "package.json"))
      .find((file) => NodeFS.existsSync(file))!,
  );
  const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(root, "package.json"), "utf8"));
  const entry = manifest.exports[rest.length === 0 ? "." : `./${rest.join("/")}`];
  return NodePath.join(root, typeof entry === "string" ? entry : entry.import);
};
const load = (specifier: string) => import(NodeURL.pathToFileURL(resolveImport(specifier)).href);
const serverSource = (file: string) =>
  import(NodeURL.pathToFileURL(NodePath.join(server, "src", file)).href);

const contracts = await load("@t3tools/contracts/settings");
const clients = await Promise.all(
  [
    ["@t3tools/provider-cursor/client", "cursorClient"],
    ["@t3tools/provider-kiro/client", "kiroClient"],
    ["@t3tools/provider-muse/client", "museClient"],
    ["@t3tools/provider-opencode/client", "openCodeClient"],
    ["@t3tools/provider-pi/client", "piClient"],
    ["@t3tools/provider-acp-registry/client", "acpRegistryClient"],
  ].map(async ([specifier, name]) => (await load(specifier))[name]),
);
const { SOURCE_CONTROL_HOST_SECRET_FIELDS } = await serverSource(
  "sourceControl/sourceControlHostSecrets.ts",
);
const { secretProviderDefinitions } = await serverSource("secrets/secretProviderDefinitions.ts");

const fields = (schema: unknown) => [...contracts.secretSettingsFields(schema)];
const TEXT_GENERATION_FALLBACK_DRIVERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "muse",
  "pi",
  "opencode",
  "antigravity",
];
const knownDrivers = [
  ...new Set([
    ...TEXT_GENERATION_FALLBACK_DRIVERS,
    "fx",
    "kiro",
    ...clients.map((client) => client.driverKind),
  ]),
];

const tables = {
  secretFields: {
    providers: Object.fromEntries([
      ["codex", fields(contracts.CodexSettings)],
      ["claudeAgent", fields(contracts.ClaudeSettings)],
      ["antigravity", fields(contracts.AntigravitySettings)],
      ...clients.map((client) => [client.driverKind, fields(client.settingsSchema)]),
    ]),
    usageLimitSource: fields(contracts.UsageLimitSourceConfig),
    textGenerator: fields(contracts.TextGeneratorConfig),
    cloudSpeech: fields(contracts.CloudSpeechCredentials),
    easDeviceHost: fields(contracts.EasDeviceHostConfig),
    simlockDeviceHost: fields(contracts.SimlockDeviceHostConfig),
    sourceControlHosts: Object.fromEntries(SOURCE_CONTROL_HOST_SECRET_FIELDS),
  },
  secretProviderKinds: secretProviderDefinitions.definitions.map(
    (definition: { kind: string }) => definition.kind,
  ),
  secretRedacted: contracts.SECRET_REDACTED ?? "••••••",
  // `server.updateSettings` answers sparsely only for a client that sends this digest. The nested
  // keys are not exported; the digest covers them, so a change here shows up as a stale table.
  settingsDefaultsDigest: contracts.SERVER_SETTINGS_DEFAULTS_DIGEST,
  sparseNestedSettingsKeys: [
    "agentFeedback",
    "cloudSpeechCredentials",
    "observability",
    "sourceControlWritingStyle",
    "storageCleanup",
  ],
  defaultEnabledInstances: ["codex", "claudeAgent"].filter((id) =>
    contracts.isUnconfiguredDefaultInstanceEnabled(id),
  ),
  // Whether an instance with no flag is on, per driver.
  driverEnabledByDefault: Object.fromEntries(
    knownDrivers.map((driver) => [
      driver,
      contracts.resolveProviderInstanceEnabled({ driver, config: {} }),
    ]),
  ),
  textGenerationFallbackDrivers: TEXT_GENERATION_FALLBACK_DRIVERS.map((driver) => ({
    driver,
    instanceId: contracts.defaultInstanceIdForDriver(driver),
    model:
      contracts.DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[driver] ??
      contracts.DEFAULT_MODEL_BY_PROVIDER[driver] ??
      contracts.DEFAULT_TEXT_GENERATION_MODEL,
  })),
};

// What `server.getConfig` needs to load keybindings.json: the rules and limits of
// `KeybindingRule`, and the default rules (`DEFAULT_KEYBINDINGS`) merged under the user's own.
const sharedKeybindings = await load("@t3tools/shared/keybindings");
const keybindings = {
  staticCommands: contracts.STATIC_KEYBINDING_COMMANDS,
  maxCount: contracts.MAX_KEYBINDINGS_COUNT,
  maxWhenDepth: contracts.MAX_WHEN_EXPRESSION_DEPTH,
  maxValueLength: 64,
  maxWhenLength: 256,
  maxScriptIdLength: contracts.MAX_SCRIPT_ID_LENGTH,
  defaults: sharedKeybindings.DEFAULT_KEYBINDINGS,
};

const content = `${JSON.stringify({ ...tables, keybindings }, null, 2)}\n`;
const target = NodePath.join(repo, "native/crates/t5-settings/tables.json");
if (process.argv.includes("--check")) {
  const current = NodeFS.existsSync(target) ? NodeFS.readFileSync(target, "utf8") : "";
  const same =
    current !== "" && JSON.stringify(JSON.parse(current)) === JSON.stringify(JSON.parse(content));
  if (!same) {
    console.error("tables.json is stale: run node native/contract-test/gen-settings-tables.ts");
    process.exitCode = 1;
  } else {
    console.log("tables.json matches the server");
  }
} else {
  NodeFS.writeFileSync(target, content);
  console.log(`wrote ${target}`);
}
