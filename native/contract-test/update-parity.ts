// Random plain-settings patches go to the real Node server and the Rust server from the same
// migrated state folder; every answer and the settings file after each save must match.
// Run after `cargo build --release -p t5-server` and a build of apps/server:
// `node native/contract-test/update-parity.ts [--seed N] [--count N]`.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repo = NodePath.resolve(here, "../..");
const serverDir = NodePath.join(repo, "apps/server");
const requireFromServer = NodeModule.createRequire(NodePath.join(serverDir, "package.json"));
const load = (specifier: string) =>
  import(NodeURL.pathToFileURL(requireFromServer.resolve(specifier)).href);
const [Effect, PlatformNodeCrypto] = await Promise.all(
  ["effect/Effect", "@effect/platform-node/NodeCrypto"].map(load),
);
const PayloadSigner = await import(
  NodeURL.pathToFileURL(NodePath.join(serverDir, "src/auth/PayloadSigner.ts")).href
);
const tables = JSON.parse(
  NodeFS.readFileSync(NodePath.join(repo, "native/crates/t5-settings/tables.json"), "utf8"),
);
const shapes = JSON.parse(
  NodeFS.readFileSync(NodePath.join(repo, "native/crates/t5-schema/shapes.json"), "utf8"),
);
// The keys the Rust server saves itself, straight from its source.
const plainKeys = [
  ...NodeFS.readFileSync(NodePath.join(repo, "native/crates/t5-settings/src/update.rs"), "utf8")
    .split("const SUPPORTED_KEYS: &[&str] = &[")[1]!
    .split("];")[0]!
    .matchAll(/"([A-Za-z]+)"/g),
].map((match) => match[1]!);
// Clients may send these; Node drops them while decoding (`ClientServerSettingsPatch`).
plainKeys.push("defaultTheme", "defaultThemeSetAt", "defaultAppearance", "defaultAppearanceSetAt");

const argument = (name: string, fallback: number) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? Number(process.argv[index + 1]) : fallback;
};
const seed = argument("--seed", 1);
const count = argument("--count", 60);
let state = seed >>> 0 || 1;
const random = () => {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return (state >>> 0) / 0x1_0000_0000;
};
const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)]!;

type Shape = Record<string, any>;
const NONE = Symbol("none");
/** A random value that decodes as `shape`, or NONE. */
const valueFor = (shape: Shape, depth = 0): unknown => {
  if (depth > 6) return NONE;
  switch (shape.t) {
    case "ref":
      return valueFor(shapes.definitions[shape.ref], depth + 1);
    case "transform":
      // Durations travel as milliseconds; preset values exercise the profile matching.
      if (shape.name === "durationMillis")
        return pick([0, 15_000, 30_000, 60_000, 300_000, 123_000]);
      return valueFor(shape.to, depth + 1);
    case "boolean":
      return random() < 0.5;
    case "literal":
      return shape.v;
    case "enum":
      return pick(shape.vs);
    case "null":
      return null;
    case "string": {
      if (shape.c?.pattern) {
        const pattern = new RegExp(shape.c.pattern, "u");
        const fits = ["codex", "claudeAgent", "opencode_local", "p1", "gpt-6-luna"].filter((text) =>
          pattern.test(text),
        );
        return fits.length > 0 ? pick(fits) : NONE;
      }
      const max = Math.min(shape.c?.maxLength ?? 24, 24);
      const min = shape.c?.minLength ?? 0;
      const length = min + Math.floor(random() * (max - min + 1));
      const text = Array.from({ length }, () => pick([..."abcxyz-_ ÄöT5"])).join("");
      return text.trim() === text ? text : `${text.trim() || "t"}`.slice(0, max);
    }
    case "number": {
      const c = shape.c ?? {};
      const low = Math.max(
        c.minimum ?? 0,
        c.exclusiveMinimum === undefined ? -Infinity : c.exclusiveMinimum + 1,
      );
      const high = Math.min(c.maximum ?? 500, 500);
      return Math.max(low, Math.floor(low + random() * (high - low + 1)));
    }
    case "union": {
      const members = shape.of.filter((member: Shape) => member.t !== "undefined");
      for (let attempt = 0; attempt < 4; attempt++) {
        const value = valueFor(pick(members), depth + 1);
        if (value !== NONE) return value;
      }
      return NONE;
    }
    case "array": {
      const rest = shape.rest?.[0];
      if (rest === undefined) return [];
      const items = [];
      for (let index = Math.floor(random() * 3); index > 0; index--) {
        const item = valueFor(rest, depth + 1);
        if (item !== NONE) items.push(item);
      }
      return items;
    }
    case "forwardArray": {
      const items = [];
      for (let index = Math.floor(random() * 3); index > 0; index--) {
        const item = valueFor(shape.s, depth + 1);
        if (item !== NONE) items.push(item);
      }
      return items;
    }
    case "object": {
      const out: Record<string, unknown> = {};
      for (const entry of shape.index ?? []) {
        for (let index = Math.floor(random() * 3); index > 0; index--) {
          const key = valueFor(entry.k, depth + 1);
          const value = valueFor(entry.s, depth + 1);
          if (typeof key === "string" && value !== NONE) out[key] = value;
        }
      }
      for (const prop of shape.props) {
        if (prop.o && random() < 0.5) continue;
        const value = valueFor(prop.s, depth + 1);
        if (value === NONE) {
          if (prop.o) continue;
          return NONE;
        }
        out[prop.n] = value;
      }
      return out;
    }
    default:
      return NONE;
  }
};
const settingsRoot =
  shapes.roots.ServerSettings.t === "ref"
    ? shapes.definitions[shapes.roots.ServerSettings.ref]
    : shapes.roots.ServerSettings;
const patchRoot =
  shapes.roots.ClientServerSettingsPatch.t === "ref"
    ? shapes.definitions[shapes.roots.ClientServerSettingsPatch.ref]
    : shapes.roots.ClientServerSettingsPatch;
const fieldShape = (key: string) =>
  (
    (patchRoot.props as Array<Shape>).find((prop) => prop.n === key) ??
    (settingsRoot.props as Array<Shape>).find((prop) => prop.n === key)
  )?.s;
const REDACTED = tables.secretRedacted as string;
const REFERENCE = { provider: "vault", reference: "op://vault/item/field" };
const secretValue = () =>
  pick(["", `sk-${Math.floor(random() * 1e6)}`, REDACTED, REDACTED, REFERENCE]);
const url = () =>
  pick(["http://127.0.0.1:8317", "http://127.0.0.1:8317/", "http://127.0.0.1:9000/v1"]);
/** Patches of settings that hold secrets, which random values would rarely reach. */
const secretPatch = (): Record<string, unknown> => {
  switch (pick(["providerInstances", "usageLimitSources", "textGenerators"])) {
    case "providerInstances": {
      const set = pick([
        { name: "SET", value: "", sensitive: true, valueRedacted: true },
        { name: "SET", value: `typed-${Math.floor(random() * 100)}`, sensitive: true },
        { name: "SET", value: "", sensitive: true },
        { name: "SET", value: "now-plain", sensitive: false },
      ]);
      const opencode = {
        driver: "opencode",
        enabled: random() < 0.5,
        config: { serverUrl: url(), serverPassword: secretValue(), customModels: ["my-model"] },
        environment: [{ name: "PLAIN", value: "visible", sensitive: false }, set],
      };
      return {
        providerInstances: {
          codex: { driver: "codex", enabled: random() < 0.5, config: {} },
          ...(random() < 0.85 ? { opencode_local: opencode } : {}),
        },
      };
    }
    case "usageLimitSources":
      return {
        usageLimitSources: {
          [pick(["proxy", "other"])]:
            random() < 0.2 ? null : { kind: "cliproxy", url: url(), managementKey: secretValue() },
        },
      };
    default:
      return {
        textGenerators: {
          [pick(["gen", "gen2"])]:
            random() < 0.2
              ? null
              : { kind: "openaiCompatible", enabled: true, baseUrl: url(), apiKey: secretValue() },
        },
      };
  }
};
const randomPatch = () => {
  const patch: Record<string, unknown> = random() < 0.4 ? secretPatch() : {};
  const size = 1 + Math.floor(random() * 4);
  for (let index = 0; index < size; index++) {
    const key = pick(plainKeys);
    const shape = fieldShape(key);
    if (shape === undefined) throw new Error(`${key} is not a setting`);
    if (["providerInstances", "usageLimitSources", "textGenerators"].includes(key)) continue;
    const value = valueFor(shape);
    if (value !== NONE) patch[key] = value;
  }
  return patch;
};

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = NodeNet.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

// The project's own scratch folder when there is one, so test state stays off the system drive.
const scratch = NodePath.resolve(repo, "../tmp");
const baseDir = NodeFS.mkdtempSync(
  NodePath.join(NodeFS.existsSync(scratch) ? scratch : NodeOS.tmpdir(), "t5-update-parity-"),
);
const stateDir = NodePath.join(baseDir, "userdata");
const secretsDir = NodePath.join(stateDir, "secrets");
const snapshotDir = NodePath.join(baseDir, "snapshot");
NodeFS.mkdirSync(secretsDir, { recursive: true });
NodeFS.writeFileSync(
  NodePath.join(stateDir, "settings.json"),
  JSON.stringify(
    {
      providerInstances: {
        codex: { driver: "codex", enabled: false, config: {} },
        opencode_local: {
          driver: "opencode",
          enabled: true,
          config: { serverPassword: "inline-password", customModels: ["my-model"] },
          environment: [
            { name: "PLAIN", value: "visible", sensitive: false },
            { name: "SET", value: "typed", sensitive: true },
          ],
        },
      },
      textGenerationModelSelection: { instanceId: "codex", model: "gpt-6-luna" },
      // Older files: the idle compaction switch and the interval at the top level.
      compactIdleThreads: true,
      automaticGitFetchInterval: 60_000,
      projectSettingsFolded: true,
      projectSettingsOverrides: { p1: { defaultAutoPull: true } },
      agentFeedback: { mode: "off" },
      secretProviders: { vault: { kind: "one_password", label: "Vault", config: {} } },
      usageLimitSources: {
        proxy: { kind: "cliproxy", url: "http://127.0.0.1:8317", managementKey: "inline-key" },
      },
    },
    null,
    2,
  ),
);
const signingKey = NodeCrypto.randomBytes(32);
NodeFS.writeFileSync(NodePath.join(secretsDir, "server-signing-key.bin"), signingKey);

const children: Array<NodeChildProcess.ChildProcess> = [];
let nodeErrors = "";
const waitUntil = async (what: string, ready: () => Promise<boolean>, seconds = 120) => {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await ready().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${what} did not get ready in ${seconds}s\n${nodeErrors}`);
};

const signer = await Effect.runPromise(
  PayloadSigner.fromSecret(new Uint8Array(signingKey)).pipe(
    Effect.provide(PlatformNodeCrypto.layerMac),
  ),
);
const ticket = async (sid: string) => {
  const claims = { v: 1, kind: "websocket", sid, aud: "rpc", iat: Date.now() };
  const payload = Buffer.from(JSON.stringify({ ...claims, exp: Date.now() + 60_000 })).toString(
    "base64url",
  );
  return `${payload}.${await Effect.runPromise(signer.sign(payload))}`;
};

const CAPABILITIES = "settingsSecretReferences,httpUsageLimitSources";
/** One raw call: the exit as it arrives on the wire. */
const call = async (port: number, tag: string, payload: unknown, sid = "parity") => {
  const query = new URLSearchParams({
    orchestrationProtocol: "2",
    wsTicket: await ticket(sid),
    clientCapabilities: CAPABILITIES,
  });
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`);
  return new Promise<{ _tag: string; value?: unknown; cause?: unknown }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer from port ${port}`)), 30_000);
    socket.onerror = () => reject(new Error(`cannot connect to port ${port}`));
    socket.onopen = () =>
      socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] }));
    socket.onmessage = (event) => {
      for (const message of [JSON.parse(String(event.data))].flat()) {
        if (message._tag === "Exit" && message.requestId === "1") {
          clearTimeout(timer);
          socket.close();
          resolve(message.exit);
        }
      }
    };
  });
};

const differences = (a: unknown, b: unknown, path = "$"): Array<string> => {
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    if (Array.isArray(a) !== Array.isArray(b)) return [path];
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap((key) =>
      differences(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
        `${path}.${key}`,
      ),
    );
  }
  return Object.is(a, b) ? [] : [path];
};

/** `providerInstanceMutation`: create, replace or remove a provider instance. */
const randomMutation = () => {
  const instanceId = pick(["codex", "opencode_local", "custom_a", "custom_b"]);
  const operation = pick(["create", "upsert", "upsert", "remove"]);
  if (operation === "remove") return { operation, instanceId };
  return {
    operation,
    instanceId,
    instance:
      instanceId === "codex"
        ? { driver: "codex", enabled: random() < 0.5, config: {} }
        : {
            driver: "opencode",
            enabled: random() < 0.5,
            config: { serverUrl: url(), serverPassword: secretValue() },
            environment: [{ name: "TOKEN", value: pick(["", "tok", REDACTED]), sensitive: true }],
          },
  };
};
const requests = Array.from({ length: count }, () => ({
  patch: random() < 0.3 ? {} : randomPatch(),
  ...(random() < 0.3 ? { providerInstanceMutation: randomMutation() } : {}),
  ...(random() < 0.5
    ? { sparseResult: true, settingsDefaultsDigest: tables.settingsDefaultsDigest }
    : {}),
}));
const untested = plainKeys.filter((key) => !requests.some((request) => key in request.patch));
if (untested.length > 0) console.log(`not in any patch: ${untested.join(", ")}`);
/** The secrets settings keep in the store, by file name. */
const settingsSecrets = () =>
  Object.fromEntries(
    NodeFS.readdirSync(secretsDir)
      .filter((name) =>
        /^(provider-config|provider-env|usage-limit-source|text-generator)-/.test(name),
      )
      .sort()
      .map((name) => [name, NodeFS.readFileSync(NodePath.join(secretsDir, name), "utf8")]),
  );
const settingsFile = () => NodeFS.readFileSync(NodePath.join(stateDir, "settings.json"), "utf8");

try {
  // Node first: it loads and migrates the file, then answers every request.
  const nodePort = await freePort();
  const node = NodeChildProcess.spawn(
    process.execPath,
    [
      NodePath.join(serverDir, "dist/bin.mjs"),
      "serve",
      "--base-dir",
      baseDir,
      "--port",
      String(nodePort),
      "--no-browser",
      "--mode",
      "desktop",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  children.push(node);
  node.stderr?.on("data", (chunk: Buffer) => {
    nodeErrors = (nodeErrors + chunk.toString()).slice(-4000);
  });
  await waitUntil("the Node server", async () => {
    const response = await fetch(`http://127.0.0.1:${nodePort}/.well-known/t3/environment`);
    return response.ok;
  });
  const database = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "statev2.sqlite"), {
    timeout: 10_000,
  });
  const now = new Date().toISOString();
  database
    .prepare(
      `INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "parity",
      "desktop-bootstrap",
      '["orchestration:read","settings:write","access:write","providers:manage"]',
      "browser-session-cookie",
      now,
      new Date(Date.now() + 3_600_000).toISOString(),
    );
  // A session that may change settings but not who may connect.
  database
    .prepare(
      `INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "limited",
      "desktop-bootstrap",
      '["orchestration:read","settings:write"]',
      "browser-session-cookie",
      now,
      new Date(Date.now() + 3_600_000).toISOString(),
    );
  database.close();

  const loaded = await call(nodePort, "server.getSettings", {});
  NodeAssert.equal(loaded._tag, "Success", JSON.stringify(loaded.cause));
  // Wait for the migrated file (the inline password moves to the secret store).
  await waitUntil(
    "the migrated settings",
    async () =>
      !settingsFile().includes("inline-password") && !settingsFile().includes("inline-key"),
  );
  NodeFS.cpSync(stateDir, snapshotDir, {
    recursive: true,
    // Leave out the database and any save Node is still in the middle of.
    filter: (source) => !/statev2\.sqlite|t3-write-|\.tmp$/.test(source),
  });

  const fromNode: Array<{ exit: unknown; file: string; secrets: Record<string, string> }> = [];
  for (const request of requests) {
    const exit = await call(nodePort, "server.updateSettings", request);
    // Creating an id that exists is refused; anything else must succeed.
    if (exit._tag !== "Success" && request.providerInstanceMutation?.operation !== "create") {
      throw new Error(
        `Node refused ${JSON.stringify(request)}: ${String(JSON.stringify(exit.cause)).slice(0, 600)}`,
      );
    }
    fromNode.push({ exit, file: settingsFile(), secrets: settingsSecrets() });
  }
  const accessPatch = { patch: { enablePreviewTunnel: true, defaultAutoPull: true } };
  const deniedByNode = await call(nodePort, "server.updateSettings", accessPatch, "limited");
  NodeAssert.equal(deniedByNode._tag, "Failure");
  node.kill();
  await new Promise((resolve) => node.once("exit", resolve));

  for (const name of Object.keys(settingsSecrets())) NodeFS.rmSync(NodePath.join(secretsDir, name));
  NodeFS.cpSync(snapshotDir, stateDir, { recursive: true, force: true });
  const rustPort = await freePort();
  const exe = NodePath.join(
    repo,
    "native/target/release",
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script outside Effect.
    process.platform === "win32" ? "t5-server.exe" : "t5-server",
  );
  // No upstream: whatever it cannot save fails instead of quietly going to Node.
  const rust = NodeChildProcess.spawn(exe, ["--port", String(rustPort), "--state-dir", stateDir], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(rust);
  await new Promise<void>((resolve, reject) => {
    rust.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("listening on")) resolve();
    });
    rust.once("exit", (code) => reject(new Error(`t5-server exited with ${code}`)));
  });

  for (const [index, request] of requests.entries()) {
    const exit = await call(rustPort, "server.updateSettings", request);
    const expected = fromNode[index]!;
    const refused = (expected.exit as { _tag: string })._tag !== "Success";
    NodeAssert.equal(
      exit._tag !== "Success",
      refused,
      `refusal differs for ${JSON.stringify(request)}`,
    );
    // A refusal is the Node server's error; the Rust server, alone, fails with its own defect.
    const diff = refused ? [] : differences(expected.exit, exit);
    NodeAssert.deepEqual(
      diff,
      [],
      `answer ${index} to ${JSON.stringify(request)} differs at ${diff.join(", ")}: Node ${JSON.stringify(
        expected.exit,
      ).slice(0, 1500)}, Rust ${JSON.stringify(exit).slice(0, 1500)}`,
    );
    NodeAssert.equal(
      settingsFile(),
      expected.file,
      `file after ${index}: ${JSON.stringify(request)}`,
    );
    NodeAssert.deepEqual(
      settingsSecrets(),
      expected.secrets,
      `secrets after ${index}: ${JSON.stringify(request)}`,
    );
  }
  const before = settingsFile();
  const deniedByRust = await call(rustPort, "server.updateSettings", accessPatch, "limited");
  const deniedDiff = differences(deniedByNode, deniedByRust);
  NodeAssert.deepEqual(deniedDiff, [], `the refusal differs at ${deniedDiff.join(", ")}`);
  // A patch Node refuses (a struct without its field) is not saved by the Rust server either.
  const partial = await call(rustPort, "server.updateSettings", { patch: { agentFeedback: {} } });
  NodeAssert.equal(partial._tag, "Failure");
  NodeAssert.equal(settingsFile(), before);
  console.log(
    `ok  ${requests.length} updates (seed ${seed}, ${plainKeys.length} plain settings): same answers and files`,
  );
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const child of children) child.kill();
  await new Promise((resolve) => setTimeout(resolve, 500));
  NodeFS.rmSync(baseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  process.exit(process.exitCode ?? 0);
}
