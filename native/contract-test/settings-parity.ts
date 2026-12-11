// Parity test for `server.getSettings`: real Node server (`vp pack` first), then the Rust server
// alone on the folder Node migrated; every client shape must get the same JSON.
// Run after `cargo build --release -p t5-server`:
//   node native/contract-test/settings-parity.ts [--home <a T5 userdata folder to copy>]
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

const REDACTED = "••••••";
const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = NodeNet.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

const argv = process.argv;
const homeIndex = argv.indexOf("--home");
const home = homeIndex >= 0 ? argv[homeIndex + 1] : undefined;

const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-settings-parity-"));
const stateDir = NodePath.join(baseDir, "userdata");
const secretsDir = NodePath.join(stateDir, "secrets");
NodeFS.mkdirSync(secretsDir, { recursive: true });

if (home !== undefined) {
  // Only what settings read: the file and the secret store (copied, never printed).
  NodeFS.copyFileSync(
    NodePath.join(home, "settings.json"),
    NodePath.join(stateDir, "settings.json"),
  );
  for (const name of NodeFS.readdirSync(NodePath.join(home, "secrets"))) {
    if (name.endsWith(".bin") && name !== "server-signing-key.bin") {
      NodeFS.copyFileSync(NodePath.join(home, "secrets", name), NodePath.join(secretsDir, name));
    }
  }
} else {
  const settings = {
    providerInstances: {
      codex: { driver: "codex", enabled: false, config: {} },
      opencode_local: {
        driver: "opencode",
        enabled: true,
        config: {
          customProviderApiKey: REDACTED,
          serverPassword: "inline-password",
          customModels: ["  my-model  "],
        },
        environment: [
          { name: "TOKEN", value: "", sensitive: true, valueRedacted: true },
          { name: "PLAIN", value: "visible", sensitive: false },
          { name: "SET", value: "typed", sensitive: true },
          {
            name: "REF",
            value: "",
            sensitive: true,
            valueRedacted: true,
            secret: { provider: "vault", reference: "op://a/b" },
          },
        ],
      },
      pi: { driver: "pi", config: { enabled: true } },
    },
    textGenerationModelSelection: { instanceId: "codex", model: "gpt-6-luna" },
    defaultModelSelection: { instanceId: "opencode_local", model: "my-model" },
    usageLimitSources: {
      proxy: { kind: "cliproxy", url: "http://127.0.0.1:8317", managementKey: REDACTED },
      other: { kind: "http", url: "http://127.0.0.1:9000", managementKey: "" },
    },
    textGenerators: {
      gen: {
        kind: "openaiCompatible",
        enabled: true,
        baseUrl: "http://127.0.0.1:1234/v1",
        apiKey: { provider: "vault", reference: "op://x/y" },
      },
    },
    secretProviders: {
      vault: { kind: "one_password", label: "Vault", config: {} },
      future: { kind: "from_the_future", label: "Future", config: { token: "keep-me-private" } },
    },
    compactIdleThreads: true,
  };
  NodeFS.writeFileSync(NodePath.join(stateDir, "settings.json"), JSON.stringify(settings, null, 2));
  NodeFS.writeFileSync(
    NodePath.join(
      secretsDir,
      `provider-config-${b64("opencode_local")}-${b64("opencode")}-${b64("customProviderApiKey")}.bin`,
    ),
    "sk-test",
  );
  NodeFS.writeFileSync(NodePath.join(secretsDir, `usage-limit-source-${b64("proxy")}.bin`), "");
}
const signingKey = NodeCrypto.randomBytes(32);
NodeFS.writeFileSync(NodePath.join(secretsDir, "server-signing-key.bin"), signingKey);

const children: Array<NodeChildProcess.ChildProcess> = [];
const stop = () => {
  for (const child of children) child.kill();
};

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
let nodeErrors = "";
node.stderr?.on("data", (chunk: Buffer) => {
  nodeErrors = (nodeErrors + chunk.toString()).slice(-4000);
});

const waitUntil = async (what: string, ready: () => Promise<boolean>, seconds = 120) => {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await ready().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${what} did not get ready in ${seconds}s\n${nodeErrors}`);
};
await waitUntil("the Node server", async () => {
  const response = await fetch(`http://127.0.0.1:${nodePort}/.well-known/t3/environment`);
  return response.ok;
});

// A live session in Node's own sessions table, and a ticket for it signed with the key above.
const database = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "statev2.sqlite"));
const now = new Date().toISOString();
database
  .prepare(
    `INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
  .run(
    "parity",
    "desktop-bootstrap",
    '["orchestration:read"]',
    "browser-session-cookie",
    now,
    new Date(Date.now() + 3_600_000).toISOString(),
  );
database.close();
const signer = await Effect.runPromise(
  PayloadSigner.fromSecret(new Uint8Array(signingKey)).pipe(
    Effect.provide(PlatformNodeCrypto.layerMac),
  ),
);
const ticket = async () => {
  const claims = { v: 1, kind: "websocket", sid: "parity", aud: "rpc", iat: Date.now() };
  const payload = Buffer.from(JSON.stringify({ ...claims, exp: Date.now() + 60_000 })).toString(
    "base64url",
  );
  return `${payload}.${await Effect.runPromise(signer.sign(payload))}`;
};

/** One raw `server.getSettings` call: the JSON as it arrives on the wire. */
const getSettings = async (port: number, capabilities: string | undefined) => {
  const query = new URLSearchParams({ orchestrationProtocol: "2", wsTicket: await ticket() });
  if (capabilities !== undefined) query.set("clientCapabilities", capabilities);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`);
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer from port ${port}`)), 30_000);
    socket.onerror = () => reject(new Error(`cannot connect to port ${port}`));
    socket.onopen = () =>
      socket.send(
        JSON.stringify({
          _tag: "Request",
          id: "1",
          tag: "server.getSettings",
          payload: {},
          headers: [],
        }),
      );
    socket.onmessage = (event) => {
      const messages = [JSON.parse(String(event.data))].flat();
      for (const message of messages) {
        if (message._tag === "Exit" && message.requestId === "1") {
          clearTimeout(timer);
          socket.close();
          if (message.exit._tag === "Success") resolve(message.exit.value);
          else reject(new Error(`getSettings failed: ${JSON.stringify(message.exit.cause)}`));
        }
      }
    };
  });
};

/** Paths where two JSON values differ. */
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

const CLIENTS = [
  undefined,
  "settingsSecretReferences",
  "httpUsageLimitSources",
  "settingsSecretReferences,httpUsageLimitSources",
];
try {
  // Node loads (and migrates) first.
  const fromNode = new Map<string | undefined, unknown>();
  for (const client of CLIENTS) fromNode.set(client, await getSettings(nodePort, client));
  // A fixture Node rejects would only compare the defaults.
  NodeAssert.ok(
    home !== undefined ||
      "opencode_local" in
        (fromNode.get(undefined) as { providerInstances: Record<string, unknown> })
          .providerInstances,
    "the Node server did not accept the fixture settings",
  );
  node.kill();

  const rustPort = await freePort();
  const exe = NodePath.join(
    repo,
    "native/target/release",
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script outside Effect.
    process.platform === "win32" ? "t5-server.exe" : "t5-server",
  );
  // No upstream: whatever it cannot answer fails instead of quietly going to Node.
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

  for (const client of CLIENTS) {
    const fromRust = await getSettings(rustPort, client);
    const diff = differences(fromNode.get(client), fromRust);
    NodeAssert.deepEqual(diff, [], `client ${client ?? "(none)"} differs at ${diff.join(", ")}`);
    console.log(`ok  server.getSettings for client ${client ?? "(no capabilities)"}`);
  }
  if (home === undefined) {
    const sample = fromNode.get(undefined) as {
      providerInstances: Record<string, { config: Record<string, unknown> }>;
    };
    // The fixture exercises what it should: a saved, a moved and an empty secret.
    NodeAssert.equal(sample.providerInstances.opencode_local.config.customProviderApiKey, REDACTED);
    NodeAssert.equal(sample.providerInstances.opencode_local.config.serverPassword, REDACTED);
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  stop();
  NodeFS.rmSync(baseDir, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
}
