// Writes native/crates/t5-providers/tables.json from the Node server's provider registry:
// built-in drivers with a default instance, and the fixed driver order clients see.
// `node native/contract-test/gen-provider-tables.ts [--check]`
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repo = NodePath.resolve(here, "../..");
const serverSource = (file: string) =>
  import(NodeURL.pathToFileURL(NodePath.join(repo, "apps/server/src", file)).href);

const { BUILT_IN_DRIVERS } = await serverSource("provider/builtInDrivers.ts");
const { orderProviderSnapshots } = await serverSource("provider/providerStatusCache.ts");

const drivers: ReadonlyArray<{ driverKind: string; metadata: { hasDefaultInstance?: boolean } }> =
  BUILT_IN_DRIVERS;
// The order is a private list in providerStatusCache.ts; read it back through the sort. Drivers
// outside it sort by name after it, so they land behind a stand-in named "!".
const probe = [...drivers.map((driver) => driver.driverKind), "!"].map((driver) => ({
  driver,
  instanceId: "x",
}));
const sorted: ReadonlyArray<{ driver: string }> = orderProviderSnapshots(probe.toReversed());
const ranked = sorted.map((provider) => provider.driver);

// Placeholder snapshots (before the first check) of drivers whose placeholder depends only on
// `enabled` and the custom models: each driver's own builder, run on its default settings with
// `checkedAt` blanked. Rust adds the custom models with `customCapabilities`.
const packageSource = (file: string) =>
  import(NodeURL.pathToFileURL(NodePath.join(repo, "packages", file)).href);
const [Effect, Schema] = await Promise.all(
  ["effect/Effect", "effect/Schema"].map(
    (specifier) =>
      import(
        NodeURL.pathToFileURL(
          NodeModule.createRequire(NodePath.join(repo, "packages/contracts/package.json")).resolve(
            specifier,
          ),
        ).href
      ),
  ),
);
const PLACEHOLDER_BUILDERS: ReadonlyArray<readonly [string, string, string]> = [
  ["fx", "provider-fx/src/server/status.ts", "buildInitialFxProviderSnapshot"],
  ["kiro", "provider-kiro/src/server/status.ts", "buildInitialKiroProviderSnapshot"],
  ["pi", "provider-pi/src/server/status.ts", "buildInitialPiProviderSnapshot"],
  ["cursor", "provider-cursor/src/server/status.ts", "buildInitialCursorProviderSnapshot"],
  ["muse", "provider-muse/src/server/status.ts", "makePendingMuseProvider"],
  ["opencode", "provider-opencode/src/server/status.ts", "makePendingOpenCodeProvider"],
];
const PROBE_SLUG = "t5-placeholder-probe";
type Draft = {
  checkedAt: string;
  message?: string;
  models: Array<{ slug: string; capabilities: unknown }>;
  versionAdvisory?: { checkedAt: string | null };
};
const placeholders: Record<string, unknown> = {};
for (const [driverKind, file, name] of PLACEHOLDER_BUILDERS) {
  const build = (await packageSource(file))[name];
  const driver = (drivers as ReadonlyArray<{ driverKind: string; configSchema: unknown }>).find(
    (candidate) => candidate.driverKind === driverKind,
  );
  const decode = Schema.decodeUnknownSync(driver!.configSchema);
  const draft = (config: Record<string, unknown>): Draft => {
    const built = Effect.runSync(build(decode(config))) as Draft;
    const blank: Draft = JSON.parse(JSON.stringify({ ...built, checkedAt: "" }));
    if (blank.versionAdvisory) blank.versionAdvisory.checkedAt = "";
    return blank;
  };
  const probe = draft({ enabled: true, customModels: [PROBE_SLUG] });
  placeholders[driverKind] = {
    enabled: draft({ enabled: true }),
    disabled: draft({ enabled: false }),
    customCapabilities:
      probe.models.find((model) => model.slug === PROBE_SLUG)?.capabilities ?? null,
    ...(driverKind === "opencode"
      ? { disabledWithServerUrl: draft({ enabled: false, serverUrl: "http://x" }).message }
      : {}),
  };
}

const tables = {
  defaultInstanceDrivers: drivers
    .filter((driver) => driver.metadata.hasDefaultInstance !== false)
    .map((driver) => driver.driverKind),
  builtInDriverOrder: ranked.slice(0, ranked.indexOf("!")),
  placeholders,
};
const content = `${JSON.stringify(tables, null, 2)}\n`;
const target = NodePath.join(repo, "native/crates/t5-providers/tables.json");
if (process.argv.includes("--check")) {
  const current = NodeFS.existsSync(target)
    ? NodeFS.readFileSync(target, "utf8").replaceAll("\r\n", "\n")
    : "";
  if (current !== content) {
    console.error(
      "tables.json is out of date: run node native/contract-test/gen-provider-tables.ts",
    );
    process.exit(1);
  }
  console.log("tables.json matches the server");
} else {
  NodeFS.writeFileSync(target, content);
  console.log(content);
}
