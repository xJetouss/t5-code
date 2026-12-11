// Parity test for the auth descriptor: Node's EnvironmentAuthPolicy and the Rust port get the
// same random launch settings. Run after `cargo build --release -p t5-auth`:
// `node native/contract-test/auth-descriptor-parity.ts [--seed 1] [--count 400]`
import * as NodeChildProcess from "node:child_process";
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

const Effect = await load("effect/Effect");
const Policy = await serverSource("auth/EnvironmentAuthPolicy.ts");
const { ServerConfig } = await serverSource("config.ts");
const ServerEnvironment = await serverSource("environment/ServerEnvironment.ts");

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

const HOSTS = [
  undefined,
  "",
  "localhost",
  "LocalHost.",
  "127.0.0.1",
  "127.5.6.7",
  "127.00.0.1",
  "127.0.0",
  "::1",
  "[::1]",
  "[::1].",
  "0.0.0.0",
  "::",
  "192.168.1.4",
  "my-box.local",
  "LOCALHOST..",
  "127.0.0.256",
  "1.2.3.4.",
  "::ffff:127.0.0.1",
];
const cases = Array.from({ length: COUNT }, () => ({
  mode: pick(["web", "desktop"]),
  host: pick(HOSTS),
  port: pick([3773, 0, 65535, 8080]),
  stateDir: pick(["C:\\Users\\a\\.t3\\userdata", "/home/a/.t3", "", "ü/ß"]),
  development: random() < 0.3,
  environmentId: pick(["env-1", "d2a19868-d583-4611-a34a-67da5e5af5cf", ""]),
}));

const nodeAnswer = (input: (typeof cases)[number]) =>
  Effect.runPromise(
    Effect.flatMap(Policy.make, (policy: { getDescriptor: () => unknown }) =>
      policy.getDescriptor(),
    ).pipe(
      Effect.provideService(ServerConfig, {
        mode: input.mode,
        host: input.host,
        port: input.port,
        stateDir: input.stateDir,
        devUrl: input.development ? new URL("http://localhost:5173") : undefined,
      }),
      Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(input.environmentId),
      }),
    ),
  );

const exe = NodePath.join(
  repo,
  "native/target/release",
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script outside Effect.
  process.platform === "win32" ? "t5-auth-check.exe" : "t5-auth-check",
);
const rust = NodeChildProcess.spawnSync(exe, [], {
  input: cases.map((input) => JSON.stringify(input)).join("\n") + "\n",
  encoding: "utf8",
});
const answers = rust.stdout.trim().split("\n");
let same = 0;
const failures: string[] = [];
for (const [index, input] of cases.entries()) {
  const expected = JSON.stringify(await nodeAnswer(input));
  if (expected === answers[index]) same++;
  else if (failures.length < 3)
    failures.push(`${JSON.stringify(input)}\n  node: ${expected}\n  rust: ${answers[index]}`);
}
console.log(`auth descriptor: ${same}/${COUNT} same`);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
