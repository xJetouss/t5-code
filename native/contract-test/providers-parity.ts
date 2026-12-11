// Parity test for t5-providers: the Node server's own provider registry functions and the Rust
// port answer the same random inputs, and every answer must be the same JSON.
// Run after `cargo build --release -p t5-providers`:
// `node native/contract-test/providers-parity.ts [--seed 1] [--count 400]`
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repo = NodePath.resolve(here, "../..");
const contracts = NodePath.join(repo, "packages/contracts");
const requireFromContracts = NodeModule.createRequire(NodePath.join(contracts, "package.json"));
const load = (specifier: string) =>
  import(NodeURL.pathToFileURL(requireFromContracts.resolve(specifier)).href);
const serverSource = (file: string) =>
  import(NodeURL.pathToFileURL(NodePath.join(repo, "apps/server/src", file)).href);

const [Schema, Exit, Effect, Arbitrary, Layer] = await Promise.all(
  ["effect/Schema", "effect/Exit", "effect/Effect", "effect/Arbitrary", "effect/Layer"].map(load),
);
const { ServerProvider } = await import(
  NodeURL.pathToFileURL(NodePath.join(contracts, "src/server.ts")).href
);
const { hydrateCachedProvider, orderProviderSnapshots } = await serverSource(
  "provider/providerStatusCache.ts",
);
const { deriveProviderInstanceConfigMap } = await serverSource(
  "provider/ProviderInstanceRegistryHydration.ts",
);
const { buildUnavailableProviderSnapshot } = await serverSource(
  "provider/unavailableProviderSnapshot.ts",
);
const { makePendingCodexProvider } = await serverSource("provider/CodexProvider.ts");
const { resolveCodexHomeLayout } = await serverSource("provider/Drivers/CodexHomeLayout.ts");
const { applyCodexModelCatalog } = await serverSource("provider/codexModelCatalog.ts");
const { resolveProviderCatalog, BUNDLED_MODEL_MANIFEST } = await serverSource(
  "provider/ModelManifest.ts",
);
const packageSource = (file: string) =>
  import(NodeURL.pathToFileURL(NodePath.join(repo, "packages", file)).href);
const { providerModelsFromSettings } = await packageSource(
  "provider-core/src/server/snapshotProbe.ts",
);
const { withInstanceIdentity } = await packageSource(
  "provider-core/src/server/instanceIdentity.ts",
);
const HostProcess = await packageSource("shared/src/HostProcess.ts");
const Semver = await packageSource("shared/src/semver.ts");
const { CodexSettings } = await import(
  NodeURL.pathToFileURL(NodePath.join(contracts, "src/settings.ts")).href
);
const requireFromServer = NodeModule.createRequire(NodePath.join(repo, "apps/server/package.json"));
const NodePathLayer = await import(
  NodeURL.pathToFileURL(requireFromServer.resolve("@effect/platform-node/NodePath")).href
);

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const option = (name: string, fallback: number) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
const SEED = option("--seed", 1);
const COUNT = option("--count", 400);

// A small seeded generator, so a failing seed can be rerun.
let state = SEED * 2654435761;
const random = () => {
  state = (state * 1103515245 + 12345) % 2147483648;
  return state / 2147483648;
};
const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)] as T;
const chance = (p: number) => random() < p;

const ALPHABET = [..."aAbBzZ09 _-.!~$ÄäöÖßéÉ€😀"];
const word = (max = 6) =>
  Array.from({ length: Math.floor(random() * max) }, () => pick(ALPHABET)).join("");
const DRIVERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "fx",
  "opencode",
  "antigravity",
  "kiro",
  "pi",
  "muse",
  "acpRegistry",
  "grok",
  "custom",
  "Zed",
];

// serde_json cannot hold a lone UTF-16 surrogate (T5 never writes one).
const wellFormed = (value: unknown): Json =>
  typeof value === "string"
    ? value.toWellFormed()
    : Array.isArray(value)
      ? value.map(wellFormed)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value).map(([key, child]) => [key.toWellFormed(), wellFormed(child)]),
          )
        : (value as Json);
const json = (value: unknown): Json => JSON.parse(JSON.stringify(wellFormed(value))) as Json;

const decodeCache = Schema.decodeUnknownExit(Schema.fromJsonString(ServerProvider));
const providerSamples = (
  (await Effect.runPromise(
    Arbitrary.sampleEffect(Arbitrary.schema(Schema.toEncoded(ServerProvider)), {
      count: COUNT,
      size: 12,
      seed: SEED,
    }),
  )) as unknown[]
).map(json);

// Effect's generator ignores patterns and non-blank checks, so most samples do not decode. Each is
// repaired field by field (the failing path gets a valid stand-in) until it does.
const pathOf = (message: string): Array<string | number> | undefined => {
  const at = message.lastIndexOf("\n  at ");
  if (at === -1) return undefined;
  return [...message.slice(at).matchAll(/\[("(?:[^"\\]|\\.)*"|\d+)\]/g)].map(([, key]) =>
    key!.startsWith('"') ? (JSON.parse(key!) as string) : Number(key),
  );
};
const standIn = (message: string): Json =>
  /RegExp|non-blank|string/.test(message)
    ? /date|Date|ISO/.test(message)
      ? "2026-01-01T00:00:00.000Z"
      : "abc"
    : /number|integer|finite/.test(message)
      ? 1
      : /boolean/.test(message)
        ? true
        : "abc";
const repair = (sample: Json): Json | undefined => {
  let value = structuredClone(sample);
  for (let attempt = 0; attempt < 60; attempt++) {
    const exit = decodeCache(JSON.stringify(value));
    if (Exit.isSuccess(exit)) return value;
    const message = String(exit.cause);
    const path = pathOf(message);
    if (!path || path.length === 0 || !value || typeof value !== "object") return undefined;
    let holder = value as { [key: string]: Json };
    for (const key of path.slice(0, -1)) {
      holder = holder[key as string] as { [key: string]: Json };
      if (!holder || typeof holder !== "object") return undefined;
    }
    const last = path.at(-1) as string;
    if (Array.isArray(holder) && /length|items/.test(message)) holder.length = 0;
    else holder[last] = standIn(message);
    value = json(value);
  }
  return undefined;
};
const repaired = providerSamples
  .map((sample) => {
    if (!sample || typeof sample !== "object" || Array.isArray(sample)) return undefined;
    const ids = { instanceId: pick(["codex", "work", "claudeAgent"]), driver: pick(DRIVERS) };
    return repair({ ...sample, ...ids });
  })
  .filter((sample): sample is Json => sample !== undefined);
NodeAssert.ok(repaired.length > COUNT / 2, `only ${repaired.length} samples could be repaired`);

interface Case {
  readonly request: { readonly op: string; readonly [key: string]: Json };
  readonly node: () => Json;
}
const cases: Case[] = [];

// Status cache files: whole samples, broken ones, blank and not JSON.
for (const [index, sample] of [...providerSamples, ...repaired].entries()) {
  const raws = [JSON.stringify(sample, null, 2)];
  if (sample && typeof sample === "object" && !Array.isArray(sample)) {
    const keys = Object.keys(sample);
    const broken = { ...sample, [keys[index % keys.length] as string]: pick([null, 7, "", []]) };
    raws.push(JSON.stringify(broken));
  }
  if (index === 0) raws.push("", "  \n", "{", "null", "[]");
  for (const raw of raws) {
    cases.push({
      request: { op: "cache", raw },
      node: () => {
        if (raw.trim().length === 0) return null;
        const decoded = decodeCache(raw.trim());
        return Exit.isSuccess(decoded) ? json(decoded.value) : null;
      },
    });
  }
}

// Hydration: decoded snapshots, often made to match (same id, driver, enabled).
const decoded = repaired
  .map((sample) => decodeCache(JSON.stringify(sample)))
  .filter(Exit.isSuccess)
  .map((exit) => json(exit.value) as { [key: string]: Json });
for (let index = 0; index + 1 < decoded.length; index++) {
  const cached = structuredClone(decoded[index]!);
  const fallback = structuredClone(decoded[index + 1]!);
  if (chance(0.7)) {
    cached.instanceId = fallback.instanceId!;
    cached.driver = fallback.driver!;
  }
  if (chance(0.6)) fallback.enabled = true;
  if (chance(0.7)) cached.enabled = fallback.enabled!;
  if (chance(0.3)) delete cached.message;
  cases.push({
    request: { op: "hydrate", cached, fallback },
    node: () => json(hydrateCachedProvider({ cachedProvider: cached, fallbackProvider: fallback })),
  });
}

// Order: small lists of providers with near-equal names.
for (let index = 0; index < COUNT; index++) {
  const providers = Array.from({ length: 1 + Math.floor(random() * 6) }, () => {
    const provider: { [key: string]: Json } = {
      driver: pick(DRIVERS),
      instanceId: word(4) || "x",
    };
    if (chance(0.7)) provider.displayName = word();
    return provider;
  });
  cases.push({
    request: { op: "order", providers },
    node: () => json(orderProviderSnapshots(providers)),
  });
  const a = word();
  const b = chance(0.5) ? word() : a.toUpperCase();
  cases.push({
    request: { op: "compare", a, b },
    node: () => Math.sign(a.localeCompare(b)),
  });
}

// Instances: configured ones, defaults, and project overrides that turn instances on.
const flag = () => pick([undefined, true, false]);
for (let index = 0; index < COUNT; index++) {
  const providerInstances: { [key: string]: Json } = {};
  for (let n = Math.floor(random() * 4); n > 0; n--) {
    const instance: { [key: string]: Json } = { driver: pick(DRIVERS) };
    const enabled = flag();
    if (enabled !== undefined) instance.enabled = enabled;
    if (chance(0.5)) {
      const config: { [key: string]: Json } = { other: word() };
      const configEnabled = flag();
      if (configEnabled !== undefined) config.enabled = configEnabled;
      instance.config = chance(0.1) ? "not an object" : config;
    }
    providerInstances[chance(0.4) ? pick(DRIVERS) : word(4) || "x"] = instance;
  }
  const ids = [...Object.keys(providerInstances), ...DRIVERS];
  const projectSettingsOverrides: { [key: string]: Json } = {};
  for (let n = Math.floor(random() * 3); n > 0; n--) {
    const overrides: { [key: string]: Json } = {};
    for (let m = Math.floor(random() * 3); m > 0; m--) {
      overrides[pick(ids)] = { enabled: flag() ?? null };
    }
    projectSettingsOverrides[word(3) || "p"] = chance(0.1) ? {} : { providerInstances: overrides };
  }
  const settings = json({ providerInstances, projectSettingsOverrides });
  cases.push({
    request: { op: "instances", settings },
    node: () => json(deriveProviderInstanceConfigMap(settings)),
  });
}

// Snapshots that need no live check.
const CHECKED_AT = "2026-12-10T12:00:00.000Z";
for (let index = 0; index < COUNT / 4; index++) {
  const input = {
    driver: pick(DRIVERS),
    instanceId: word(4) || "x",
    displayName: pick([undefined, "", "  ", word(), " Work "]),
    accentColor: pick([undefined, "", "#ff0000"]),
    reason: word(12) || "Driver missing",
    checkedAt: CHECKED_AT,
  };
  cases.push({
    request: { op: "unavailable", ...(json(input) as { [key: string]: Json }) },
    node: () =>
      json(
        Effect.runSync(
          buildUnavailableProviderSnapshot({
            driverKind: input.driver,
            instanceId: input.instanceId,
            displayName: input.displayName,
            accentColor: input.accentColor,
            reason: input.reason,
            checkedAt: input.checkedAt,
          }),
        ),
      ),
  });
}

const CAPABILITIES = [
  {
    optionDescriptors: [
      { id: "effort", label: "Effort", type: "select", options: [{ id: "low", label: "Low" }] },
    ],
  },
  { optionDescriptors: [{ id: "fast", label: "Fast", type: "boolean", currentValue: true }] },
  { optionDescriptors: "broken" },
  {},
];
const customModel = (): Json =>
  pick([
    () => pick(["gpt-x", " gpt-x ", "", "  ", "my-model", word(5)]),
    () => ({
      slug: pick(["gpt-x", "my-model", " spaced ", 5]),
      name: pick([undefined, "Mine", "  ", 7]),
    }),
    () => ({ slug: pick(["gpt-x", "other"]), capabilities: pick([...CAPABILITIES, null]) }),
    () => pick([null, 3, []]),
  ])() as Json;
const customModels = () =>
  chance(0.1) ? "not a list" : Array.from({ length: Math.floor(random() * 5) }, customModel);
for (let index = 0; index < COUNT / 2; index++) {
  const builtIn = Array.from({ length: Math.floor(random() * 3) }, (_, n) => ({
    slug: pick(["gpt-x", "gpt-y", `m${n}`]),
    name: "Built in",
    ...(chance(0.5) ? { shortName: "BI" } : {}),
    isCustom: false,
    capabilities: chance(0.5) ? CAPABILITIES[0]! : null,
  }));
  const custom = json(customModels());
  const capabilities = json(pick([null, CAPABILITIES[1]]));
  cases.push({
    request: {
      op: "modelsFromSettings",
      builtIn: json(builtIn),
      customModels: custom,
      capabilities,
    },
    node: () => json(providerModelsFromSettings(builtIn, custom, capabilities)),
  });
}

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script outside Effect.
const HOME = process.platform === "win32" ? "C:\\Users\\tester" : "/home/tester";
// `path.resolve` resolves a relative home against the process folder.
const CWD = process.cwd();
const decodeCodexSettings = Schema.decodeUnknownExit(CodexSettings);
const encodeCodexSettings = Schema.encodeUnknownExit(CodexSettings);
const codexCatalog = resolveProviderCatalog(BUNDLED_MODEL_MANIFEST, "codex") ?? undefined;
for (let index = 0; index < COUNT; index++) {
  const config: { [key: string]: Json } = {};
  const maybe = (key: string, values: ReadonlyArray<Json>) => {
    if (chance(0.5)) config[key] = pick(values);
  };
  maybe("enabled", [true, false]);
  maybe("binaryPath", ["", "codex", " codex ", "~/bin/codex", "C:\\tools\\codex.exe", 4]);
  maybe("homePath", ["", "~/.codex2", "~", "C:\\Users\\x\\.c", "rel/dir", " ~/a/../b ", "/abs/x"]);
  maybe("shadowHomePath", ["", "~/.shadow", "C:\\s"]);
  maybe("launchArgs", ["", "  --x  ", "--a\\ ", " -c x\\  "]);
  maybe("setupMode", ["existing", "managed"]);
  if (chance(0.5)) config.customModels = json(customModels());
  const entry: { [key: string]: Json } = { driver: "codex" };
  if (chance(0.8)) entry.config = config;
  const enabled = pick([undefined, true, false]);
  if (enabled !== undefined) entry.enabled = enabled;
  if (chance(0.4)) entry.displayName = pick(["Work", "  ", ""]);
  if (chance(0.3)) entry.accentColor = "#123456";
  const environment: { [key: string]: Json } = chance(0.3)
    ? { CODEX_HOME: pick(["", "~/.from-env", "D:\\codex-home"]) }
    : {};
  const instanceId = pick(["codex", "work"]);
  cases.push({
    request: { op: "codexSettings", config: entry.config ?? {} },
    node: () => {
      const decoded = decodeCodexSettings(entry.config ?? {});
      if (!Exit.isSuccess(decoded)) return null;
      const encoded = encodeCodexSettings(decoded.value);
      return Exit.isSuccess(encoded) ? json(encoded.value) : null;
    },
  });
  cases.push({
    request: {
      op: "pendingCodex",
      instanceId,
      entry,
      environment,
      home: HOME,
      cwd: CWD,
      checkedAt: CHECKED_AT,
    },
    node: () => {
      const decoded = decodeCodexSettings(entry.config ?? {});
      if (!Exit.isSuccess(decoded) || decoded.value.setupMode === "managed") return null;
      const typed = decoded.value;
      // `resolveEntryEnabled` in ProviderInstanceRegistry.ts.
      const rawEnabled = (entry.config as { enabled?: unknown } | undefined)?.enabled;
      const isEnabled =
        entry.enabled === false || rawEnabled === false
          ? false
          : ((entry.enabled as boolean | undefined) ?? typed.enabled ?? true);
      // CodexDriver.create, existing setup mode.
      const environmentHome = environment.CODEX_HOME as string | undefined;
      const homeConfig =
        !typed.homePath.trim() && environmentHome?.trim()
          ? { ...typed, homePath: environmentHome }
          : typed;
      const layout = Effect.runSync(
        resolveCodexHomeLayout(homeConfig).pipe(
          Effect.provide(NodePathLayer.layer),
          Effect.provideService(HostProcess.HomeDirectory, HOME),
        ),
      );
      const stamp = withInstanceIdentity({
        instanceId,
        driverKind: "codex",
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        continuationGroupKey: layout.continuationKey,
      });
      const draft = Effect.runSync(
        makePendingCodexProvider({
          ...typed,
          enabled: isEnabled,
          homePath: layout.effectiveHomePath ?? "",
        }),
      );
      const snapshot = {
        ...stamp(applyCodexModelCatalog({ ...draft, checkedAt: CHECKED_AT }, codexCatalog)),
        setup: {
          canAuthenticate: true,
          canInstall: ["", "codex"].includes(typed.binaryPath.trim()),
        },
      };
      return json(snapshot);
    },
  });
}

// Claude's placeholder snapshot, built as ClaudeDriver.create builds its initial snapshot.
const ClaudeProviderModule = await serverSource("provider/ClaudeProvider.ts");
const ClaudeCatalogModule = await serverSource("provider/ClaudeModelCatalog.ts");
const ClaudeHome = await serverSource("provider/Drivers/ClaudeHome.ts");
const { ClaudeSettings } = await import(
  NodeURL.pathToFileURL(NodePath.join(contracts, "src/settings.ts")).href
);
const NodeFileSystemLayer = await import(
  NodeURL.pathToFileURL(requireFromServer.resolve("@effect/platform-node/NodeFileSystem")).href
);
const decodeClaudeSettings = Schema.decodeUnknownExit(ClaudeSettings);
const ULTRACODE_EFFORTS = [
  [
    { id: "high", label: "High" },
    { id: "ultracode", label: "Ultracode" },
  ],
  [
    { id: "high", label: "High", isDefault: true },
    { id: "ultracode", label: "U", isDefault: true },
  ],
  [
    { id: "xhigh", label: "Extra High" },
    { id: "ultracode", label: "U", isDefault: true },
  ],
  [
    { id: "ultracode", label: "U" },
    { id: "xhigh", label: "X", isDefault: false },
  ],
  [{ id: "low", label: "Low", isDefault: true }],
];
const ultracodeCapabilities = () => ({
  optionDescriptors: [
    ...(chance(0.3) ? [{ id: "fast", label: "Fast", type: "boolean" }] : []),
    {
      id: "effort",
      label: "Effort",
      type: pick(["select", "select", "boolean"]),
      ...(chance(0.4) ? { currentValue: pick(["ultracode", "high", "xhigh"]) } : {}),
      options: pick(ULTRACODE_EFFORTS),
    },
  ],
});
for (let index = 0; index < COUNT / 2; index++) {
  const capabilities = json(pick([null, ultracodeCapabilities(), ultracodeCapabilities(), {}]));
  cases.push({
    request: { op: "ultracode", capabilities },
    node: () => json(ClaudeCatalogModule.withUltracodeToggle(capabilities)),
  });
}
for (let index = 0; index < COUNT; index++) {
  const config: { [key: string]: Json } = {};
  const maybe = (key: string, values: ReadonlyArray<Json>) => {
    if (chance(0.5)) config[key] = pick(values);
  };
  maybe("enabled", [true, false]);
  maybe("binaryPath", ["", "claude", " claude ", "~/bin/claude", "C:\\tools\\claude.exe", 4]);
  maybe("homePath", ["", "~/.claude2", "~", "rel/dir", " ~/a/../b ", CWD, "/abs/x"]);
  maybe("launchArgs", ["", "--x"]);
  if (chance(0.5))
    config.customModels = json(
      chance(0.3)
        ? [{ slug: pick(["claude-x", "claude-opus-4-7"]), capabilities: ultracodeCapabilities() }]
        : customModels(),
    );
  const entry: { [key: string]: Json } = { driver: "claudeAgent" };
  if (chance(0.8)) entry.config = config;
  const enabled = pick([undefined, true, false]);
  if (enabled !== undefined) entry.enabled = enabled;
  if (chance(0.4)) entry.displayName = pick(["Work", "  ", ""]);
  if (chance(0.3)) entry.accentColor = "#123456";
  const environment: { [key: string]: Json } = chance(0.3)
    ? { CLAUDE_CONFIG_DIR: pick(["", " ", "~/.from-env", "D:\\claude-home", CWD]) }
    : {};
  const instanceId = pick(["claudeAgent", "work"]);
  const decoded = decodeClaudeSettings(entry.config ?? {});
  let expected: Json = null;
  if (Exit.isSuccess(decoded)) {
    const typed = decoded.value;
    const rawEnabled = (entry.config as { enabled?: unknown } | undefined)?.enabled;
    const isEnabled =
      entry.enabled === false || rawEnabled === false
        ? false
        : ((entry.enabled as boolean | undefined) ?? typed.enabled ?? true);
    const key = await Effect.runPromise(
      ClaudeHome.makeClaudeContinuationGroupKey(typed, environment).pipe(
        Effect.provide(Layer.mergeAll(NodePathLayer.layer, NodeFileSystemLayer.layer)),
        Effect.provideService(HostProcess.HomeDirectory, HOME),
      ),
    );
    const catalog = ClaudeCatalogModule.resolveClaudeModelCatalog(
      resolveProviderCatalog(BUNDLED_MODEL_MANIFEST, "claudeAgent", Date.parse(CHECKED_AT)) ??
        undefined,
    );
    const draft = Effect.runSync(
      ClaudeProviderModule.makePendingClaudeProvider({ ...typed, enabled: isEnabled }, catalog),
    );
    const stamp = withInstanceIdentity({
      instanceId,
      driverKind: "claudeAgent",
      displayName: entry.displayName,
      accentColor: entry.accentColor,
      continuationGroupKey: key,
    });
    expected = json({
      ...stamp({ ...draft, checkedAt: CHECKED_AT }),
      setup: {
        canAuthenticate: true,
        canInstall: ["", "claude"].includes(typed.binaryPath.trim()),
      },
    });
  }
  cases.push({
    request: {
      op: "pendingClaude",
      instanceId,
      entry,
      environment,
      home: HOME,
      cwd: CWD,
      checkedAt: CHECKED_AT,
    },
    node: () => expected,
  });
}

// The placeholders of fx, Kiro, Pi, Cursor, Muse and OpenCode, each from its driver's own builder
// and stamped as its driver's create stamps it.
const { BUILT_IN_DRIVERS } = await serverSource("provider/builtInDrivers.ts");
const TEMPLATE_DRIVERS: ReadonlyArray<readonly [string, string, string]> = [
  ["fx", "provider-fx/src/server/status.ts", "buildInitialFxProviderSnapshot"],
  ["kiro", "provider-kiro/src/server/status.ts", "buildInitialKiroProviderSnapshot"],
  ["pi", "provider-pi/src/server/status.ts", "buildInitialPiProviderSnapshot"],
  ["cursor", "provider-cursor/src/server/status.ts", "buildInitialCursorProviderSnapshot"],
  ["muse", "provider-muse/src/server/status.ts", "makePendingMuseProvider"],
  ["opencode", "provider-opencode/src/server/status.ts", "makePendingOpenCodeProvider"],
];
const templateBuilders = await Promise.all(
  TEMPLATE_DRIVERS.map(async ([driverKind, file, name]) => {
    const driver = (
      BUILT_IN_DRIVERS as ReadonlyArray<{ driverKind: string; configSchema: unknown }>
    ).find((candidate) => candidate.driverKind === driverKind)!;
    return {
      driverKind,
      build: (await packageSource(file))[name],
      decode: Schema.decodeUnknownExit(driver.configSchema),
    };
  }),
);
for (let index = 0; index < COUNT * 2; index++) {
  const { driverKind, build, decode } = pick(templateBuilders);
  const config: { [key: string]: Json } = {};
  const maybe = (key: string, values: ReadonlyArray<Json>) => {
    if (chance(0.5)) config[key] = pick(values);
  };
  maybe("enabled", [true, false, "yes"]);
  maybe("binaryPath", ["", driverKind, " x ", "~/bin/x", 4]);
  if (driverKind === "opencode") {
    maybe("serverUrl", ["", "  ", "http://127.0.0.1:4096", " http://x "]);
    maybe("customProviderBaseUrl", ["", " ", "https://api.example.test/v1"]);
  }
  if (chance(0.5))
    config.customModels = json(
      chance(0.2) ? [{ slug: "x-model", capabilities: CAPABILITIES[0] }] : customModels(),
    );
  const entry: { [key: string]: Json } = { driver: driverKind };
  if (chance(0.8)) entry.config = config;
  const enabled = pick([undefined, true, false]);
  if (enabled !== undefined) entry.enabled = enabled;
  if (chance(0.4)) entry.displayName = pick(["Work", "  ", "", null]);
  if (chance(0.3)) entry.accentColor = "#123456";
  const environment: { [key: string]: Json } =
    driverKind === "cursor" && chance(0.4) ? { CURSOR_API_KEY: pick(["", "  ", "key_test"]) } : {};
  const instanceId = pick([driverKind, "work"]);
  const decoded = decode(entry.config ?? {});
  let expected: Json = null;
  if (Exit.isSuccess(decoded)) {
    const typed = decoded.value;
    const rawEnabled = (entry.config as { enabled?: unknown } | undefined)?.enabled;
    const isEnabled =
      entry.enabled === false || rawEnabled === false
        ? false
        : ((entry.enabled as boolean | undefined) ?? typed.enabled ?? true);
    const effective = {
      ...typed,
      enabled: isEnabled,
      ...(driverKind === "opencode" && typed.customProviderBaseUrl.trim().length > 0
        ? { serverUrl: "" }
        : {}),
    };
    let draft = Effect.runSync(build(effective));
    let displayName = entry.displayName as string | undefined;
    if (driverKind === "cursor") {
      const usesApiKey = Boolean((environment.CURSOR_API_KEY as string | undefined)?.trim());
      draft = {
        ...draft,
        setup: { canAuthenticate: !usesApiKey, canInstall: false },
        auth: { ...draft.auth, canLogout: !usesApiKey },
      };
      displayName = displayName ?? "Grok Build";
    }
    const stamp = withInstanceIdentity({
      instanceId,
      driverKind,
      displayName,
      accentColor: entry.accentColor,
      continuationGroupKey: `${driverKind}:instance:${instanceId}`,
    });
    const stamped = stamp({ ...draft, checkedAt: CHECKED_AT });
    if (stamped.versionAdvisory)
      stamped.versionAdvisory = { ...stamped.versionAdvisory, checkedAt: CHECKED_AT };
    expected = json(stamped);
  }
  cases.push({
    request: {
      op: "pendingTemplate",
      driver: driverKind,
      instanceId,
      entry,
      environment,
      home: HOME,
      cwd: CWD,
      checkedAt: CHECKED_AT,
    },
    node: () => expected,
  });
}

// The ACP Registry placeholder: `buildInitialAcpRegistrySnapshot` through `baseSnapshot`, both
// private to the driver, mirrored here from Node's exported pieces (schema, icon URL, models).
const AcpRegistry = await import(
  NodeURL.pathToFileURL(NodePath.join(repo, "packages/contracts/src/acpRegistry.ts")).href
);
const { createModelCapabilities } = await packageSource("shared/src/model.ts");
const acpDriver = (
  BUILT_IN_DRIVERS as ReadonlyArray<{ driverKind: string; configSchema: unknown }>
).find((candidate) => candidate.driverKind === "acpRegistry")!;
const decodeAcp = Schema.decodeUnknownExit(acpDriver.configSchema);
for (let index = 0; index < COUNT; index++) {
  const config: { [key: string]: Json } = {};
  const maybe = (key: string, values: ReadonlyArray<Json>) => {
    if (chance(0.5)) config[key] = pick(values);
  };
  maybe("enabled", [true, false, "yes"]);
  maybe("source", ["registry", "local", "other"]);
  maybe("agentId", ["devin", " gemini ", "", "Bad_ID", "a.b-c_d", "-x", 4]);
  maybe("commandPath", ["", "agent"]);
  if (chance(0.5)) config.customModels = json(customModels());
  const entry: { [key: string]: Json } = { driver: "acpRegistry" };
  if (chance(0.8)) entry.config = config;
  const enabled = pick([undefined, true, false]);
  if (enabled !== undefined) entry.enabled = enabled;
  if (chance(0.4)) entry.displayName = pick(["Devin", "  ", "", null]);
  if (chance(0.3)) entry.accentColor = pick(["#123456", ""]);
  const instanceId = pick(["devin", "work"]);
  const decoded = decodeAcp(entry.config ?? {});
  let expected: Json = null;
  if (Exit.isSuccess(decoded)) {
    const settings = decoded.value;
    const rawEnabled = (entry.config as { enabled?: unknown } | undefined)?.enabled;
    const isEnabled =
      entry.enabled === false || rawEnabled === false
        ? false
        : ((entry.enabled as boolean | undefined) ?? settings.enabled ?? true);
    const empty = createModelCapabilities({ optionDescriptors: [] });
    const displayName = entry.displayName as string | undefined;
    const accentColor = entry.accentColor as string | undefined;
    const iconUrl =
      settings.source === "local"
        ? null
        : (AcpRegistry.resolveOfficialAcpRegistryIconUrl(undefined) ??
          AcpRegistry.officialAcpRegistryIconUrlForAgentId(settings.agentId));
    expected = json({
      instanceId,
      driver: "acpRegistry",
      ...(displayName ? { displayName } : {}),
      ...(accentColor ? { accentColor } : {}),
      ...(iconUrl ? { iconUrl } : {}),
      continuation: { groupKey: `acpRegistry:instance:${instanceId}` },
      enabled: isEnabled,
      installed: false,
      version: null,
      status: isEnabled ? "warning" : "disabled",
      auth: { status: "unknown", canLogout: false },
      checkedAt: CHECKED_AT,
      setup: { canInstall: false, canAuthenticate: false },
      message: isEnabled
        ? "Checking ACP Registry agent readiness..."
        : "ACP Registry is disabled in T5 Code settings.",
      models: providerModelsFromSettings(
        [
          {
            slug: "default",
            name: "Default",
            isCustom: false,
            isDefault: true,
            capabilities: empty,
          },
        ],
        settings.customModels,
        empty,
      ),
      slashCommands: [],
      skills: [],
    });
  }
  cases.push({
    request: {
      op: "pendingTemplate",
      driver: "acpRegistry",
      instanceId,
      entry,
      environment: {},
      home: HOME,
      cwd: CWD,
      checkedAt: CHECKED_AT,
    },
    node: () => expected,
  });
}

// Versions and ranges, as provider CLIs and the manifest write them.
const VERSION_PARTS = ["0", "1", "2", "10", "007", "99999999999999999999", "x", ""];
const version = () =>
  pick(["", "v", " v", "V"]) +
  Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(VERSION_PARTS)).join(".") +
  pick(["", "", "-beta", "-beta.1", "-rc.2.x", "-", "+build.1", "-alpha+b", " ", "-1.02", "+"]);
const range = () =>
  Array.from({ length: 1 + Math.floor(random() * 2) }, () =>
    Array.from(
      { length: 1 + Math.floor(random() * 2) },
      () =>
        pick(["^", ">=", ">", "<=", "<", "=", "", "~", "=> "]) +
        pick(["", " ", "  "]) +
        pick(["", "v"]) +
        pick(["1", "1.2", "1.2.3", "0.2", "0.0.3", "0", "x", "1.2.3.4"]),
    ).join(pick([" ", "  ", ""])),
  ).join(pick(["||", " || ", "|| "]));
for (let index = 0; index < COUNT * 2; index++) {
  const a = version();
  const b = chance(0.3) ? a.trim() : version();
  const r = range();
  cases.push({
    request: { op: "semver", a, b, range: r },
    node: () => ({
      parsed: Semver.parseSemver(a) !== null,
      compare: Math.sign(Semver.compareSemverVersions(a, b)),
      satisfies: Semver.satisfiesSemverRange(a, r),
    }),
  });
}

// The model manifest: Node's own ModelManifest service reads a cache file from a fresh state
// folder (network and settings stubbed), so decoding, the bundled fallback and the date gate are
// Node's; then catalogs and compatibility advisories from what it decoded.
const ManifestModule = await serverSource("provider/ModelManifest.ts");
const Compatibility = await serverSource("provider/providerCompatibility.ts");
const { ServerConfig } = await serverSource("config.ts");
const ServerSettingsModule = await serverSource("serverSettings.ts");
const HttpModule = await load("effect/http");
const NodeFileSystem = await import(
  NodeURL.pathToFileURL(requireFromServer.resolve("@effect/platform-node/NodeFileSystem")).href
);
const NodeFS = await import("node:fs");
const NodeOS = await import("node:os");
const manifestRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-manifest-"));
const nodeCurrentManifest = async (raw: string | null) => {
  const stateDir = NodeFS.mkdtempSync(NodePath.join(manifestRoot, "s"));
  if (raw !== null) NodeFS.writeFileSync(NodePath.join(stateDir, "model-manifest.json"), raw);
  const program = Effect.scoped(
    Effect.flatMap(ManifestModule.make, (service: { current: unknown }) => service.current),
  ).pipe(
    Effect.provideService(ServerConfig, { stateDir }),
    Effect.provideService(ServerSettingsModule.ServerSettingsService, {}),
    Effect.provideService(HttpModule.HttpClient.HttpClient, {}),
    Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePathLayer.layer)),
  );
  return json(await Effect.runPromise(program));
};
const bundledRaw = JSON.parse(
  NodeFS.readFileSync(NodePath.join(repo, "apps/server/src/provider/model-manifest.json"), "utf8"),
) as { [key: string]: Json };
const NOW = Date.parse("2026-12-10T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const padded = (text: string) => pick(["", " ", "\t", " "]) + text + pick(["", " ", "\n"]);
const dateText = () =>
  pick([
    () => new Date(NOW - Math.floor(random() * 10 * DAY) + DAY).toISOString(),
    () => new Date(NOW - Math.floor(random() * 10) * DAY).toISOString().slice(0, 10),
    () => new Date(NOW - Math.floor(random() * 400) * DAY).toISOString().replace(".000Z", "+02:00"),
    () => pick(["", "soon", "2026-02-30", "2026-13-01", "2026-12-06T25:00:00Z"]),
  ])();
const mutateManifest = (base: { [key: string]: Json }): { [key: string]: Json } => {
  const manifest = JSON.parse(JSON.stringify(base)) as { [key: string]: any };
  const providers = manifest.providers as { [key: string]: any };
  const drivers = Object.keys(providers);
  for (let step = Math.floor(random() * 4); step > 0; step--) {
    const catalog = providers[pick(drivers)];
    const model = pick(catalog.models as any[]);
    const policy = pick(manifest.compatibility as any[]);
    pick([
      () => (model.slug = padded(model.slug)),
      () => (model.name = pick(["", "  ", padded(model.name)])),
      () => (model.releasedAt = dateText()),
      () => (model.status = pick(["current", "legacy", "old", 1])),
      () => (model.profile = pick(["missing", " ", ...Object.keys(catalog.profiles)])),
      () => catalog.models.push({ ...model }),
      () => (model.aliases = [padded(word(4) || "a"), ...(chance(0.2) ? [""] : [])]),
      () => (model.extra = word()),
      () => (catalog.defaults = { chat: pick([model.slug, "missing", padded(model.slug)]) }),
      () =>
        (model.adapter = { claudeCode: { minVersion: version(), maxVersionExclusive: version() } }),
      () => (model.adapter = pick([null, 1, "x", {}, { claudeCode: null }])),
      () => {
        const profile = pick(Object.values(catalog.profiles) as any[]);
        if (profile)
          profile.adapter = pick([
            { claudeCode: { effortMap: { [padded("high")]: pick([null, "max", " ", 2]) } } },
            {
              claudeCode: {
                contextWindowTokens: { "1m": pick([1, "1"]) },
                fixedContextWindowTokens: pick([1, null]),
              },
            },
            { claudeCode: { modelSuffixes: { a: { b: pick(["c", ""]) } } } },
          ]);
      },
      () => (policy.recommendedVersion = pick([version(), "2.1.400", "0.160.0", " 1.2.3"])),
      () => (policy.recommendedRange = range()),
      () => (policy.versionPattern = pick(["^(\\d+\\.\\d+\\.\\d+)", "(", "^v?(\\d+)$", " "])),
      () => (policy.ranges[0].range = range()),
      () => (policy.t3CodeRange = pick([">=0.0.1", range(), "*"])),
      () =>
        (manifest.updatedAt = pick([dateText(), "2027-01-01T00:00:00Z", "2020-01-01", undefined])),
      () => (manifest.version = pick([1, 2, "1"])),
      () => delete catalog.profiles[pick(Object.keys(catalog.profiles))],
      () => (manifest.currentModels = pick([{}, { codex: ["a", 1] }, manifest.currentModels])),
    ])();
  }
  // Most cases carry a date at least as new as the bundled one, so they are not ignored.
  if (
    chance(0.8) &&
    manifest.updatedAt !== undefined &&
    Date.parse(manifest.updatedAt) < Date.parse(bundledRaw.updatedAt as string)
  )
    manifest.updatedAt = "2027-01-01T00:00:00Z";
  return json(manifest) as { [key: string]: Json };
};
// Changes that keep a manifest valid, so most cases test what Node accepts.
const gentlyMutate = (base: { [key: string]: Json }): { [key: string]: Json } => {
  const manifest = JSON.parse(JSON.stringify(base)) as { [key: string]: any };
  manifest.updatedAt = pick([
    "2027-01-01T00:00:00Z",
    manifest.updatedAt,
    "2026-12-06T10:00:00+01:00",
  ]);
  for (const catalog of Object.values(manifest.providers as { [key: string]: any })) {
    for (const model of catalog.models as any[]) {
      if (chance(0.3)) model.releasedAt = dateText();
      if (chance(0.1)) model.slug = padded(model.slug);
      if (chance(0.1)) model.name = padded(model.name);
      if (chance(0.1)) model.status = pick(["current", "legacy"]);
      if (chance(0.05)) model.extra = word();
      if (chance(0.05)) model.aliases = [padded(word(4) || "a")];
      if (chance(0.05)) model.shortName = padded(word(4) || "s");
    }
    if (chance(0.2) && catalog.models.length > 0)
      catalog.defaults = { chat: padded(pick(catalog.models as any[]).slug.trim()) };
  }
  for (const policy of manifest.compatibility as any[]) {
    if (chance(0.1)) policy.driver = padded(policy.driver);
    if (chance(0.1)) policy.recommendedRange = padded(policy.recommendedRange ?? ">=1.0.0");
  }
  return json(manifest) as { [key: string]: Json };
};
for (let index = 0; index < Math.ceil(COUNT / 2); index++) {
  const manifest = chance(0.6) ? gentlyMutate(bundledRaw) : mutateManifest(bundledRaw);
  const raw = pick([
    () => JSON.stringify({ fetchedAtMs: NOW, manifest }),
    () => JSON.stringify({ fetchedAtMs: NOW, manifest }),
    () => JSON.stringify({ fetchedAtMs: NOW, manifest }),
    () => JSON.stringify({ fetchedAtMs: "x", manifest }),
    () => JSON.stringify({ manifest }),
    () => "{ broken",
  ])();
  const decoded = await nodeCurrentManifest(raw);
  cases.push({ request: { op: "manifestCache", raw }, node: () => decoded });
  const driver = pick([...Object.keys((decoded as any).providers ?? {}), "missing"]);
  const nowMs = NOW + Math.floor((random() - 0.5) * 4 * DAY);
  cases.push({
    request: { op: "manifestCatalog", manifest: decoded, driver, nowMs },
    node: () => json(ManifestModule.resolveProviderCatalog(decoded, driver, nowMs)),
  });
  for (let round = 0; round < 3; round++) {
    const compatDriver = pick(["codex", "claudeAgent", "cursor", "opencode", "kiro"]);
    const reported = pick([
      null,
      version(),
      "2026.05.10-abc123",
      "2026.04.01-ff",
      "v0.160.0",
      "2.1.300",
      "1.14.20",
    ]);
    const t3Version = pick(["0.1.15", "0.0.43", "0.0.45", "0.0.41"]);
    cases.push({
      request: {
        op: "manifestCompat",
        policies: (decoded as any).compatibility ?? null,
        driver: compatDriver,
        version: reported,
        t3Version,
      },
      node: () =>
        json(
          Compatibility.resolveProviderCompatibility(
            (decoded as any).compatibility,
            compatDriver,
            reported,
            t3Version,
          ) ?? null,
        ),
    });
  }
  const snapshot = {
    driver: pick(["codex", "claudeAgent", "cursor", "opencode"]),
    enabled: chance(0.85),
    installed: chance(0.85),
    version: pick([null, version(), "0.140.0", "2.1.100", "0.157.0"]),
    ...(chance(0.5)
      ? {
          versionAdvisory: {
            latestVersion: pick([null, "0.150.0", "0.160.0", "2.1.50"]),
            updateCommand: pick([null, "brew upgrade codex", "npm i -g x"]),
          },
        }
      : {}),
    ...(chance(0.3) ? { compatibilityAdvisory: { status: "unknown" } } : {}),
  };
  cases.push({
    request: {
      op: "manifestApply",
      snapshot,
      policies: (decoded as any).compatibility ?? null,
      fallback: (bundledRaw as any).compatibility,
    },
    node: () =>
      json(
        Compatibility.applyProviderCompatibility(
          snapshot,
          (decoded as any).compatibility,
          (bundledRaw as any).compatibility,
        ),
      ),
  });
}
NodeFS.rmSync(manifestRoot, { recursive: true, force: true });

const exe = NodePath.join(
  repo,
  "native/target/release",
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script outside Effect.
  process.platform === "win32" ? "t5-providers-check.exe" : "t5-providers-check",
);
const rust = NodeChildProcess.spawnSync(exe, [], {
  input: cases.map((testCase) => JSON.stringify(testCase.request)).join("\n"),
  maxBuffer: 512 * 1024 * 1024,
  encoding: "utf8",
});
NodeAssert.equal(rust.status, 0, rust.stderr);
const answers = rust.stdout
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Json);
NodeAssert.equal(answers.length, cases.length, "one answer per request");

const counts = new Map<string, { same: number; total: number }>();
const failures: string[] = [];
cases.forEach((testCase, index) => {
  const expected = JSON.stringify(testCase.node());
  const actual = JSON.stringify(answers[index]);
  const count = counts.get(testCase.request.op) ?? { same: 0, total: 0 };
  count.total++;
  if (expected === actual) count.same++;
  else if (failures.length < 5) {
    failures.push(
      `${testCase.request.op}: ${JSON.stringify(testCase.request).slice(0, 400)}\n  node: ${expected.slice(0, 400)}\n  rust: ${actual.slice(0, 400)}`,
    );
  }
  counts.set(testCase.request.op, count);
});
for (const [op, { same, total }] of counts) console.log(`${op}: ${same}/${total} same`);
const decodedCaches = cases.filter(
  (testCase, index) => testCase.request.op === "cache" && answers[index] !== null,
).length;
console.log(`(${decodedCaches} cache files decoded, the rest rejected by both)`);
const bundledAnswer = JSON.stringify(
  answers[
    cases.findIndex(
      (testCase) => testCase.request.op === "manifestCache" && testCase.request.raw === "{ broken",
    )
  ],
);
const acceptedManifests = cases.filter(
  (testCase, index) =>
    testCase.request.op === "manifestCache" && JSON.stringify(answers[index]) !== bundledAnswer,
).length;
console.log(
  `(${acceptedManifests} manifest caches accepted, the rest fell back to the bundled one)`,
);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
