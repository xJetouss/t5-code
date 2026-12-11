// Parity test for keybindings.json in `server.getConfig`: Node's Keybindings service and Rust read
// the same random files; rules and issues must match, and shortcut and `when` parsing too.
// Run after `cargo build --release -p t5-settings`:
// `node native/contract-test/keybindings-parity.ts [--seed 1] [--count 400]`
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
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

const [Effect, Layer, References] = await Promise.all(
  ["effect/Effect", "effect/Layer", "effect/References"].map(load),
);
const NodeFileSystem = await load("@effect/platform-node/NodeFileSystem");
const NodePathLayer = await load("@effect/platform-node/NodePath");
const KeybindingsModule = await serverSource("keybindings.ts");
const { ServerConfig } = await serverSource("config.ts");
const Shared = await packageSource("shared/src/keybindings.ts");
const Contracts = await packageSource("contracts/src/keybindings.ts");

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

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

const MODIFIERS = [
  "mod",
  "cmd",
  "meta",
  "ctrl",
  "control",
  "shift",
  "alt",
  "option",
  "Shift",
  "MOD",
];
const KEYS = [
  "k",
  "K",
  "1",
  "+",
  "space",
  "esc",
  "enter",
  "ArrowUp",
  "ä",
  "İ",
  "a b",
  "",
  " ",
  "f12",
  "[",
  "\\",
];
const shortcut = () => {
  const parts = Array.from({ length: Math.floor(random() * 3) }, () => pick(MODIFIERS));
  parts.push(pick(KEYS));
  if (chance(0.15)) parts.push(pick(KEYS));
  return parts.join(pick(["+", "+", " + ", "++"])) + pick(["", "", "", "+", "++", " "]);
};
const IDENTS = ["terminalFocus", "!terminalFocus", "a.b-c", "_x", "isDesktop", "9bad", "ä"];
const whenExpr = (depth = 0): string => {
  if (depth > 3 || chance(0.4)) return pick(IDENTS);
  return pick([
    () => `${whenExpr(depth + 1)} ${pick(["&&", "||", "&", ""])} ${whenExpr(depth + 1)}`,
    () => `${pick(["!", "!!", ""])}(${whenExpr(depth + 1)})`,
    () => `(${whenExpr(depth + 1)}`,
    () => "(".repeat(66) + "a" + ")".repeat(66),
    () => "!".repeat(pick([64, 65])) + "a",
  ])();
};
const COMMANDS: ReadonlyArray<Json> = [
  ...(Contracts.STATIC_KEYBINDING_COMMANDS as string[]).slice(0, 12),
  "terminal.toggle",
  "script.build.run",
  "script.a-b.run",
  "script.-x.run",
  "script..run",
  `script.${"a".repeat(25)}.run`,
  "Script.x.run",
  "bogus",
  5,
  null,
];
const VALID_KEYS = ["mod+k", "ctrl+shift+t", "alt+1", "esc", "space", "shift++", "f5"];
const entry = (): Json =>
  chance(0.6)
    ? {
        key: pick(VALID_KEYS),
        command: pick(COMMANDS.slice(0, 15)),
        ...(chance(0.4)
          ? { when: pick(["terminalFocus", "!a && b", "(a || b) && c", " x "]) }
          : {}),
      }
    : (pick([
        () => ({ key: shortcut(), command: pick(COMMANDS) }),
        () => ({ key: shortcut(), command: pick(COMMANDS), when: whenExpr() }),
        () => ({
          key: shortcut(),
          command: "terminal.toggle",
          when: pick(["", " ", 3, null, "x".repeat(260)]),
        }),
        () => ({ command: "terminal.toggle" }),
        () => ({ key: pick([5, "", "  ", "k".repeat(70)]), command: "terminal.toggle" }),
        () => pick([5, null, "x", [], {}]),
        () => ({ key: "mod+k", command: "terminal.toggle", extra: true }),
      ])() as Json);
const fileText = () => {
  const clean = chance(0.35);
  const entries = Array.from({ length: Math.floor(random() * 8) }, () => {
    for (;;) {
      const next = entry();
      const valid =
        next !== null &&
        typeof next === "object" &&
        !Array.isArray(next) &&
        VALID_KEYS.includes((next as { key: string }).key);
      if (!clean || valid) return next;
    }
  });
  if (chance(0.03))
    entries.push(...Array.from({ length: 260 }, () => ({ key: "a", command: "chat.new" })));
  let text = JSON.stringify(entries, null, pick([0, 2]));
  if (chance(0.2)) text = text.replace("[", "[ // mine\n");
  if (chance(0.15)) text = text.replace(/\]$/, ",]");
  if (chance(0.1)) text = `/* head */${text}`;
  return pick([
    () => text,
    () => text,
    () => text,
    () => `﻿${text}`,
    () => pick(["{", "{}", "[,]", "[1,,]", "", "null", '"x"', "[", "[1,]", "{ ,}"]),
  ])();
};

const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-keybindings-"));
const nodeState = async (raw: string): Promise<Json> => {
  const dir = NodeFS.mkdtempSync(NodePath.join(root, "k"));
  const keybindingsConfigPath = NodePath.join(dir, "keybindings.json");
  NodeFS.writeFileSync(keybindingsConfigPath, raw);
  const program = Effect.scoped(
    Effect.flatMap(
      KeybindingsModule.Keybindings,
      (service: { loadConfigState: unknown }) => service.loadConfigState,
    ),
  ).pipe(
    Effect.provide(KeybindingsModule.layer),
    Effect.provideService(References.MinimumLogLevel, "None"),
    Effect.provideService(ServerConfig, { keybindingsConfigPath }),
    Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePathLayer.layer)),
  );
  return JSON.parse(JSON.stringify(await Effect.runPromise(program))) as Json;
};

type Case = { request: { op: string; [key: string]: Json }; node: Json };
const cases: Case[] = [];
for (let index = 0; index < COUNT; index++) {
  const raw = fileText();
  cases.push({ request: { op: "state", raw }, node: await nodeState(raw) });
}
for (let index = 0; index < COUNT; index++) {
  const value = shortcut();
  cases.push({ request: { op: "shortcut", value }, node: Shared.parseKeybindingShortcut(value) });
  const expression = whenExpr();
  cases.push({
    request: { op: "when", value: expression },
    node: Shared.parseKeybindingWhenExpression(expression),
  });
}
NodeFS.rmSync(root, { recursive: true, force: true });

const exe = NodePath.join(
  repo,
  "native/target/release",
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script outside Effect.
  process.platform === "win32" ? "t5-settings-check.exe" : "t5-settings-check",
);
const rust = NodeChildProcess.spawnSync(exe, [], {
  input: cases.map((testCase) => JSON.stringify(testCase.request)).join("\n"),
  maxBuffer: 512 * 1024 * 1024,
  encoding: "utf8",
});
NodeAssert.equal(rust.status, 0, rust.stderr);
const answers = rust.stdout.trim().split("\n");
NodeAssert.equal(answers.length, cases.length, "one answer per request");

const counts = new Map<string, { same: number; total: number }>();
const failures: string[] = [];
let issueFiles = 0;
cases.forEach((testCase, index) => {
  const expected = JSON.stringify(testCase.node);
  const actual = JSON.stringify(JSON.parse(answers[index]!));
  const count = counts.get(testCase.request.op) ?? { same: 0, total: 0 };
  count.total++;
  if (expected === actual) count.same++;
  else if (failures.length < 5) {
    failures.push(
      `${testCase.request.op}: ${JSON.stringify(testCase.request).slice(0, 300)}\n  node: ${expected.slice(0, 600)}\n  rust: ${actual.slice(0, 600)}`,
    );
  }
  if (
    testCase.request.op === "state" &&
    ((testCase.node as { issues: unknown[] }).issues?.length ?? 0) > 0
  )
    issueFiles++;
  counts.set(testCase.request.op, count);
});
for (const [op, { same, total }] of counts) console.log(`${op}: ${same}/${total} same`);
console.log(`(${issueFiles} files with issues)`);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
