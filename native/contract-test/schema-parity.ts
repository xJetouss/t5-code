// Parity test for t5-schema: many settings files, decoded and encoded by Effect (as the Node server
// does) and by the Rust decoder, must give the same JSON or both fail.
// Run after `cargo build --release -p t5-schema`: `node native/contract-test/schema-parity.ts`.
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
const [Schema, Exit, Effect, Arbitrary] = await Promise.all(
  ["effect/Schema", "effect/Exit", "effect/Effect", "effect/Arbitrary"].map(load),
);
const { ServerSettings } = await import(
  NodeURL.pathToFileURL(NodePath.join(contracts, "src/settings.ts")).href
);

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const decodeSettings = Schema.decodeUnknownExit(ServerSettings);
const encodeSettings = Schema.encodeUnknownExit(ServerSettings);
const effectErrors = new Map<unknown, string>();
const viaEffect = (input: unknown): Json | "error" => {
  const decoded = decodeSettings(input);
  if (!Exit.isSuccess(decoded)) {
    effectErrors.set(input, String(decoded.cause).slice(0, 300));
    return "error";
  }
  const encoded = encodeSettings(decoded.value);
  return Exit.isSuccess(encoded) ? JSON.parse(JSON.stringify(encoded.value)) : "error";
};

// Inputs: nothing, the defaults, and every field of the defaults replaced by values of each kind.
const defaults = viaEffect({});
NodeAssert.notEqual(defaults, "error");
const PROBES: Json[] = [null, true, false, 0, 1, 1.5, -1, 100_000, "", "x", "off", [], ["x"], {}];
const inputs: Json[] = [{}, defaults as Json, { notASetting: true }, [], "settings", null];
const visit = (value: Json, path: string[]) => {
  if (path.length > 0) {
    for (const probe of PROBES) {
      const copy = structuredClone(defaults) as { [key: string]: Json };
      let node: { [key: string]: Json } = copy;
      for (const key of path.slice(0, -1)) node = node[key] as { [key: string]: Json };
      node[path.at(-1) as string] = probe;
      inputs.push(copy);
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value) && path.length < 4) {
    for (const [key, child] of Object.entries(value)) visit(child, [...path, key]);
  }
};
visit(defaults as Json, []);

// Random settings files from the schema's own wire form (nested records, legacy forms, edge
// strings), each also with one random field broken, so deep fields are checked too.
const option = (name: string, fallback: number) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
const SAMPLES = option("--samples", 400);
const wire = Schema.toEncoded(ServerSettings);
const samples = (await Effect.runPromise(
  Arbitrary.sampleEffect(Arbitrary.schema(wire), {
    count: SAMPLES,
    size: 30,
    seed: option("--seed", 5),
  }),
)) as unknown[];
const objectsIn = (value: Json, out: Array<{ [key: string]: Json }>) => {
  if (value && typeof value === "object") {
    if (!Array.isArray(value)) out.push(value);
    for (const child of Object.values(value)) objectsIn(child, out);
  }
  return out;
};
// serde_json cannot hold a lone UTF-16 surrogate (T5 never writes one): those become U+FFFD.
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
samples.forEach((sample, index) => {
  const clean = JSON.parse(JSON.stringify(wellFormed(sample))) as Json;
  inputs.push(clean);
  const broken = structuredClone(clean);
  const holders = objectsIn(broken, []);
  const holder = holders[(index * 7919) % holders.length];
  const keys = holder ? Object.keys(holder) : [];
  if (holder && keys.length > 0) {
    holder[keys[(index * 31) % keys.length] as string] = PROBES[index % PROBES.length] as Json;
    inputs.push(broken);
  }
});

const exe = NodePath.join(
  repo,
  "native/target/release",
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script outside Effect.
  process.platform === "win32" ? "t5-schema.exe" : "t5-schema",
);
const rust = NodeChildProcess.spawnSync(exe, ["ServerSettings"], {
  input: inputs.map((input) => JSON.stringify(input)).join("\n"),
  maxBuffer: 512 * 1024 * 1024,
  encoding: "utf8",
});
const answers = rust.stdout
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
NodeAssert.equal(answers.length, inputs.length, "one answer per input");

const sortKeys = (value: Json): Json =>
  Array.isArray(value)
    ? value.map(sortKeys)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .toSorted()
            .map((key) => [key, sortKeys(value[key] as Json)]),
        )
      : value;

/** Where two JSON values first differ, for a short report. */
const firstDifference = (
  a: Json | undefined,
  b: Json | undefined,
  path: string[],
): { path: string[]; a: Json | undefined; b: Json | undefined } => {
  const bothObjects =
    a &&
    b &&
    typeof a === "object" &&
    typeof b === "object" &&
    !Array.isArray(a) === !Array.isArray(b);
  if (!bothObjects) return { path, a, b };
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
  for (const key of keys) {
    const left = (a as { [key: string]: Json })[key];
    const right = (b as { [key: string]: Json })[key];
    if (
      JSON.stringify(sortKeys(left ?? null)) !== JSON.stringify(sortKeys(right ?? null)) ||
      (left === undefined) !== (right === undefined)
    ) {
      return firstDifference(left, right, [...path, key]);
    }
  }
  return { path, a, b };
};

let same = 0;
const differences: string[] = [];
inputs.forEach((input, index) => {
  const expected = viaEffect(input);
  const answer = answers[index] as { ok?: Json; error?: string };
  const actual = "ok" in answer ? answer.ok : "error";
  if (JSON.stringify(sortKeys(expected as Json)) === JSON.stringify(sortKeys(actual as Json))) {
    same += 1;
  } else if (differences.length < 12) {
    const where = firstDifference(expected as Json, actual as Json, []);
    const brief = (value: unknown) => JSON.stringify(value)?.slice(0, 200);
    differences.push(
      `at ${where.path.join(".") || "(root)"}: effect ${brief(where.a)} rust ${brief(where.b)}${answer.error ? ` (${answer.error})` : ""}${effectErrors.has(input) ? ` (effect: ${effectErrors.get(input)})` : ""}`,
    );
  }
});
console.log(`${same} of ${inputs.length} settings files decode the same in Rust and Effect`);
for (const difference of differences) console.log(difference);
if (same !== inputs.length) process.exitCode = 1;
