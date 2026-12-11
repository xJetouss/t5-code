// Parity test for the Tailscale CLI output parsers: Node's parseTailscaleStatus and the prefs
// check against t5_shell::remote on random JSON. Run after `cargo build --release -p t5-shell`:
// `node native/contract-test/tailscale-parity.ts [--seed 1] [--count 2000]`
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repo = NodePath.resolve(here, "../..");
const requireFromServer = NodeModule.createRequire(NodePath.join(repo, "apps/server/package.json"));
const Effect = await import(NodeURL.pathToFileURL(requireFromServer.resolve("effect/Effect")).href);
const Tailscale = await import(
  NodeURL.pathToFileURL(NodePath.join(repo, "packages/tailscale/src/tailscale.ts")).href
);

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

const ADDRESSES = [
  "100.64.0.1",
  "100.127.255.255",
  "100.128.0.1",
  "100.63.1.1",
  "100.64.1",
  "100.064.1.1",
  " 100.70.1.1",
  "100.70.1.1x",
  "100.70.+1.1",
  "100.70.-0.1",
  "100.70.1e2.1",
  "fd7a::1",
  "",
  7,
  null,
  "100.100.256.1",
];
const anything = () => pick([null, true, false, 0, 3, "", "x", [], {}, [1], { a: 1 }]);
const status = () => {
  const value: Record<string, unknown> = {};
  if (chance(0.7)) value.BackendState = pick(["Running", "Stopped", "NeedsLogin", 1, null]);
  if (chance(0.85)) {
    if (chance(0.1)) value.Self = anything();
    else {
      const own: Record<string, unknown> = {};
      if (chance(0.8))
        own.DNSName = pick(["box.tail1.ts.net.", " box.ts.net ", ".", "", "a..", 5, null]);
      if (chance(0.8))
        own.TailscaleIPs = chance(0.1)
          ? anything()
          : Array.from({ length: Math.floor(random() * 4) }, () => pick(ADDRESSES));
      if (chance(0.6)) own.CapMap = chance(0.5) ? { https: [], other: 1 } : anything();
      if (chance(0.2)) own.Extra = anything();
      value.Self = own;
    }
  }
  return value;
};
const raw = () => {
  if (chance(0.08)) return pick(["", "{", "null", "[]", "1", '"x"', "{}"]);
  if (chance(0.5)) {
    const prefs: Record<string, unknown> = {};
    if (chance(0.7)) prefs.RunSSH = pick([true, false, "true", 1, null]);
    if (chance(0.7)) prefs.WantRunning = pick([true, false, "false", 0, null]);
    return JSON.stringify(prefs);
  }
  return JSON.stringify(status(), null, chance(0.3) ? 2 : undefined);
};
const cases = Array.from({ length: COUNT }, () => ({
  op: pick(["tailscaleStatus", "tailscaleSsh"]),
  raw: raw(),
}));
const prefsOf = (text: string) => {
  // Mirrors readTailscaleSshEnabled's decode; Node's parser is module-private.
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed.RunSSH === true && parsed.WantRunning !== false;
  } catch {
    return null;
  }
};
const nodeAnswer = async (input: (typeof cases)[number]) => {
  if (input.op === "tailscaleSsh") return prefsOf(input.raw);
  const exit = await Effect.runPromiseExit(Tailscale.parseTailscaleStatus(input.raw));
  return exit._tag === "Success" ? exit.value : null;
};

const exe = NodePath.join(
  repo,
  "native/target/release",
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script outside Effect.
  process.platform === "win32" ? "t5-shell-check.exe" : "t5-shell-check",
);
const rust = NodeChildProcess.spawnSync(exe, [], {
  input: cases.map((input) => JSON.stringify(input)).join("\n") + "\n",
  encoding: "utf8",
});
const answers = rust.stdout.trim().split("\n");
let same = 0;
let parsed = 0;
const failures: string[] = [];
for (const [index, input] of cases.entries()) {
  const answer = await nodeAnswer(input);
  if (answer !== null) parsed++;
  const expected = JSON.stringify(answer);
  if (expected === answers[index]) same++;
  else if (failures.length < 4)
    failures.push(`${JSON.stringify(input)}\n  node: ${expected}\n  rust: ${answers[index]}`);
}
console.log(`tailscale: ${same}/${COUNT} same (${parsed} parsed)`);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
