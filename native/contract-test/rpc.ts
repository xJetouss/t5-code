// Contract test: T5's own Effect RPC client (real `WsRpcGroup`) against the Rust server, with
// tickets signed by the Node server's own `PayloadSigner`. Run after
// `cargo build --release -p t5-server`: `node native/contract-test/rpc.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repo = NodePath.resolve(here, "../..");
const contracts = NodePath.join(repo, "packages/contracts");
// Effect comes from the contracts package, so the client and the contract share one copy.
const requireFromContracts = NodeModule.createRequire(NodePath.join(contracts, "package.json"));
const load = (specifier: string) =>
  import(NodeURL.pathToFileURL(requireFromContracts.resolve(specifier)).href);

const [Effect, Exit, Layer, Schema, Stream, Rpc, RpcGroup, RpcClient, RpcSerialization, Socket] =
  await Promise.all(
    [
      "effect/Effect",
      "effect/Exit",
      "effect/Layer",
      "effect/Schema",
      "effect/Stream",
      "effect/rpc/Rpc",
      "effect/rpc/RpcGroup",
      "effect/rpc/RpcClient",
      "effect/rpc/RpcSerialization",
      "effect/socket/Socket",
    ].map(load),
  );
const { WsRpcGroup } = await import(
  NodeURL.pathToFileURL(NodePath.join(contracts, "src/rpc.ts")).href
);

const serverDir = NodePath.join(repo, "apps/server");
const requireFromServer = NodeModule.createRequire(NodePath.join(serverDir, "package.json"));
const PlatformNodeCrypto = await import(
  NodeURL.pathToFileURL(requireFromServer.resolve("@effect/platform-node/NodeCrypto")).href
);
const PayloadSigner = await import(
  NodeURL.pathToFileURL(NodePath.join(serverDir, "src/auth/PayloadSigner.ts")).href
);

// A throwaway T5 state folder: the signing key and the sessions table, as the Node server keeps them.
const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-contract-"));
const signingKey = NodeCrypto.randomBytes(32);
NodeFS.mkdirSync(NodePath.join(stateDir, "secrets"));
NodeFS.writeFileSync(NodePath.join(stateDir, "secrets/server-signing-key.bin"), signingKey);
const database = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "statev2.sqlite"));
database.exec(`CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY, subject TEXT NOT NULL,
  scopes TEXT NOT NULL, method TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT)`);
const insert = database.prepare("INSERT INTO auth_sessions VALUES (?, ?, ?, ?, ?, ?)");
const later = new Date(Date.now() + 3_600_000).toISOString();
insert.run(
  "live",
  "desktop-bootstrap",
  '["orchestration:read"]',
  "browser-session-cookie",
  later,
  null,
);
insert.run("revoked", "x", "[]", "bearer-access-token", later, new Date().toISOString());
insert.run("no-scopes", "x", "[]", "bearer-access-token", later, null);
database.close();
// Settings the Rust server reads itself (already migrated, as Node leaves them).
NodeFS.writeFileSync(
  NodePath.join(stateDir, "settings.json"),
  JSON.stringify({ projectSettingsFolded: true, compactIdleThreads: true }),
);

const signer = await Effect.runPromise(
  PayloadSigner.fromSecret(new Uint8Array(signingKey)).pipe(
    Effect.provide(PlatformNodeCrypto.layerMac),
  ),
);
const ticketFor = async (sid: string, extra: Record<string, unknown> = {}) => {
  const claims = {
    v: 1,
    kind: "websocket",
    sid,
    aud: "rpc",
    iat: Date.now(),
    exp: Date.now() + 60_000,
    ...extra,
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${payload}.${await Effect.runPromise(signer.sign(payload))}`;
};

const exe = NodePath.join(
  repo,
  "native/target/release",
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script outside Effect.
  process.platform === "win32" ? "t5-server.exe" : "t5-server",
);
const server = NodeChildProcess.spawn(exe, ["--port", "0", "--state-dir", stateDir], {
  env: { ...process.env, T5_CONTRACT_TEST: "1" },
  stdio: ["ignore", "pipe", "inherit"],
});
const port = await new Promise<number>((resolve, reject) => {
  let out = "";
  server.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString();
    const match = /listening on [^:]+:(\d+)/.exec(out);
    if (match) resolve(Number(match[1]));
  });
  server.once("exit", (code) => reject(new Error(`t5-server exited with ${code}`)));
});

const ContractTestGroup = RpcGroup.make(
  Rpc.make("t5.contractTest.count", {
    payload: Schema.Struct({ count: Schema.Number }),
    success: Schema.Number,
    stream: true,
  }),
);

/** The HTTP status of a WebSocket upgrade to `/ws` with this query. */
const upgradeStatus = (query: string) =>
  new Promise<number>((resolve, reject) => {
    const request = NodeHttp.request({
      host: "127.0.0.1",
      port,
      path: `/ws?orchestrationProtocol=2${query}`,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": NodeCrypto.randomBytes(16).toString("base64"),
      },
    });
    request.on("upgrade", (_response, socket) => {
      socket.destroy();
      resolve(101);
    });
    request.on("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end();
  });

const results: Array<string> = [];
const refusals: Array<[string, string]> = [
  ["no ticket", ""],
  ["forged ticket", `&wsTicket=${(await ticketFor("live")).slice(0, -2)}AA`],
  ["revoked session", `&wsTicket=${await ticketFor("revoked")}`],
  ["unknown session", `&wsTicket=${await ticketFor("nobody")}`],
  ["expired ticket", `&wsTicket=${await ticketFor("live", { exp: Date.now() - 1 })}`],
  ["ticket for another route", `&wsTicket=${await ticketFor("live", { aud: "terminal" })}`],
];

const program = Effect.gen(function* () {
  const client = yield* RpcClient.make(WsRpcGroup.merge(ContractTestGroup));

  const probe = yield* client["server.probe"]({});
  NodeAssert.match(String(probe.serverTime), /^\d{4}-\d{2}-\d{2}T/);
  results.push(`server.probe -> ${probe.serverTime}`);

  const counted = yield* Stream.runCollect(client["t5.contractTest.count"]({ count: 5 }));
  NodeAssert.deepEqual(Array.from(counted), [0, 1, 2, 3, 4]);
  results.push("stream with acks -> 0..4");

  // Decoded by T5's own client schema, so the answer has the contract's shape.
  const settings = yield* client["server.getSettings"]({});
  NodeAssert.equal(settings.idleCompaction, "beforeCacheExpires");
  results.push("server.getSettings -> decodes as ServerSettings");

  const missing = yield* Effect.exit(client["server.getConfig"]({}));
  NodeAssert.ok(Exit.isFailure(missing), "not ported yet, so it fails");
  NodeAssert.match(String(Exit.isFailure(missing) && missing.cause), /does not handle/);
  results.push("server.getConfig -> defect naming the method (not ported yet)");

  const diagnostics = yield* Effect.flip(client["server.getTraceDiagnostics"]({}));
  NodeAssert.equal(diagnostics._tag, "EnvironmentAuthorizationError");
  NodeAssert.equal(diagnostics.requiredPermission, "diagnostics:read");
  NodeAssert.equal(diagnostics.requiredScope, "orchestration:read", "legacy scope for old clients");
  results.push(
    "server.getTraceDiagnostics without diagnostics:read -> EnvironmentAuthorizationError",
  );
});

// A session without permissions gets the typed error the web UI decodes.
const noScopesProgram = Effect.gen(function* () {
  const client = yield* RpcClient.make(WsRpcGroup);
  const denied = yield* Effect.flip(client["server.probe"]({}));
  NodeAssert.equal(denied._tag, "EnvironmentAuthorizationError");
  NodeAssert.equal(denied.requiredScope, "orchestration:read");
  results.push("server.probe without orchestration:read -> EnvironmentAuthorizationError");
});

const protocolFor = async (sid: string) =>
  RpcClient.layerProtocolSocket().pipe(
    Layer.provide(
      Socket.layerWebSocket(
        `ws://127.0.0.1:${port}/ws?orchestrationProtocol=2&wsTicket=${await ticketFor(sid)}`,
      ),
    ),
    Layer.provide(Socket.layerWebSocketConstructorGlobal),
    Layer.provide(RpcSerialization.layerJson),
  );
const protocol = await protocolFor("live");
const noScopesProtocol = await protocolFor("no-scopes");

try {
  for (const [name, query] of refusals) {
    NodeAssert.equal(await upgradeStatus(query), 401, name);
    results.push(`refused: ${name} -> 401`);
  }
  await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(protocol)));
  await Effect.runPromise(noScopesProgram.pipe(Effect.scoped, Effect.provide(noScopesProtocol)));
  for (const line of results) console.log(`ok  ${line}`);
} finally {
  server.kill();
  NodeFS.rmSync(stateDir, { recursive: true, force: true });
}
