// Contract test for running in front of Node: an Effect RPC server stands in for the Node server,
// the Rust server forwards what it has not ported, and T5's own client talks only to Rust.
// Run after `cargo build --release -p t5-server`: `node native/contract-test/proxy.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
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

const [
  Effect,
  Layer,
  Schema,
  Stream,
  Rpc,
  RpcGroup,
  RpcClient,
  RpcServer,
  RpcSerialization,
  Socket,
  HttpRouter,
  HttpServerResponse,
  NodeHttpServer,
  PlatformNodeCrypto,
] = await Promise.all(
  [
    "effect/Effect",
    "effect/Layer",
    "effect/Schema",
    "effect/Stream",
    "effect/rpc/Rpc",
    "effect/rpc/RpcGroup",
    "effect/rpc/RpcClient",
    "effect/rpc/RpcServer",
    "effect/rpc/RpcSerialization",
    "effect/socket/Socket",
    "effect/http/HttpRouter",
    "effect/http/HttpServerResponse",
    "@effect/platform-node/NodeHttpServer",
    "@effect/platform-node/NodeCrypto",
  ].map(load),
);
const PayloadSigner = await import(
  NodeURL.pathToFileURL(NodePath.join(serverDir, "src/auth/PayloadSigner.ts")).href
);

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = NodeNet.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

// The stand-in Node server: three RPC methods and one HTTP route.
const UpstreamGroup = RpcGroup.make(
  Rpc.make("upstream.echo", {
    payload: Schema.Struct({ text: Schema.String }),
    success: Schema.String,
  }),
  Rpc.make("upstream.count", {
    payload: Schema.Struct({ count: Schema.Number }),
    success: Schema.Number,
    stream: true,
  }),
);
const nodePort = await freePort();
const upstreamLayer = HttpRouter.serve(
  Layer.mergeAll(
    RpcServer.layerHttp({ group: UpstreamGroup, path: "/ws", protocol: "websocket" }).pipe(
      Layer.provide(
        UpstreamGroup.toLayer({
          "upstream.echo": ({ text }: { text: string }) => Effect.succeed(`node says ${text}`),
          "upstream.count": ({ count }: { count: number }) =>
            Stream.fromIterable(Array.from({ length: count }, (_, index) => index * 10)),
        }),
      ),
      Layer.provide(RpcSerialization.layerJson),
    ),
    HttpRouter.add("GET", "/api/hello", HttpServerResponse.text("hello from node")),
  ),
  { disableLogger: true, disableListenLog: true },
).pipe(Layer.provide(NodeHttpServer.layer(() => NodeHttp.createServer(), { port: nodePort })));
const stopUpstream = Effect.runFork(Layer.launch(upstreamLayer));

// T5's state folder with a signing key and one live session.
const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-proxy-"));
const signingKey = NodeCrypto.randomBytes(32);
NodeFS.mkdirSync(NodePath.join(stateDir, "secrets"));
NodeFS.writeFileSync(NodePath.join(stateDir, "secrets/server-signing-key.bin"), signingKey);
const database = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "statev2.sqlite"));
database.exec(`CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY, subject TEXT NOT NULL,
  scopes TEXT NOT NULL, method TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT)`);
database
  .prepare("INSERT INTO auth_sessions VALUES (?, ?, ?, ?, ?, ?)")
  .run(
    "live",
    "desktop-bootstrap",
    '["orchestration:read"]',
    "browser-session-cookie",
    new Date(Date.now() + 3_600_000).toISOString(),
    null,
  );
database.close();
const signer = await Effect.runPromise(
  PayloadSigner.fromSecret(new Uint8Array(signingKey)).pipe(
    Effect.provide(PlatformNodeCrypto.layerMac),
  ),
);
const claims = { v: 1, kind: "websocket", sid: "live", aud: "rpc", iat: Date.now() };
const payload = Buffer.from(JSON.stringify({ ...claims, exp: Date.now() + 60_000 })).toString(
  "base64url",
);
const ticket = `${payload}.${await Effect.runPromise(signer.sign(payload))}`;

const exe = NodePath.join(
  repo,
  "native/target/release",
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script outside Effect.
  process.platform === "win32" ? "t5-server.exe" : "t5-server",
);
const rust = NodeChildProcess.spawn(
  exe,
  ["--port", "0", "--state-dir", stateDir, "--upstream", `http://127.0.0.1:${nodePort}`],
  { env: { ...process.env, T5_CONTRACT_TEST: "1" }, stdio: ["ignore", "pipe", "inherit"] },
);
const rustPort = await new Promise<number>((resolve, reject) => {
  let out = "";
  rust.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString();
    const match = /listening on [^:]+:(\d+)/.exec(out);
    if (match) resolve(Number(match[1]));
  });
  rust.once("exit", (code) => reject(new Error(`t5-server exited with ${code}`)));
});

const LocalGroup = RpcGroup.make(
  Rpc.make("t5.contractTest.count", {
    payload: Schema.Struct({ count: Schema.Number }),
    success: Schema.Number,
    stream: true,
  }),
  Rpc.make("server.probe", {
    payload: Schema.Struct({}),
    success: Schema.Struct({ serverTime: Schema.optionalKey(Schema.String) }),
  }),
);

const results: Array<string> = [];
const program = Effect.gen(function* () {
  const client = yield* RpcClient.make(UpstreamGroup.merge(LocalGroup));

  NodeAssert.equal(yield* client["upstream.echo"]({ text: "hi" }), "node says hi");
  results.push("unported call -> forwarded to Node and answered");

  const fromNode = yield* Stream.runCollect(client["upstream.count"]({ count: 4 }));
  NodeAssert.deepEqual(Array.from(fromNode), [0, 10, 20, 30]);
  results.push("unported stream -> forwarded with its acks");

  const probe = yield* client["server.probe"]({});
  NodeAssert.match(String(probe.serverTime), /^\d{4}-/);
  results.push("ported call -> answered by Rust");

  // Local and forwarded calls at the same time on one connection.
  const [local, remote] = yield* Effect.all(
    [
      Stream.runCollect(client["t5.contractTest.count"]({ count: 3 })),
      Stream.runCollect(client["upstream.count"]({ count: 3 })),
    ],
    { concurrency: "unbounded" },
  );
  NodeAssert.deepEqual(
    [Array.from(local), Array.from(remote)],
    [
      [0, 1, 2],
      [0, 10, 20],
    ],
  );
  results.push("Rust and Node streams interleaved on one connection");
});

const protocol = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(
    Socket.layerWebSocket(
      `ws://127.0.0.1:${rustPort}/ws?orchestrationProtocol=2&wsTicket=${ticket}`,
    ),
  ),
  Layer.provide(Socket.layerWebSocketConstructorGlobal),
  Layer.provide(RpcSerialization.layerJson),
);

try {
  const hello = await fetch(`http://127.0.0.1:${rustPort}/api/hello`);
  NodeAssert.equal(await hello.text(), "hello from node");
  results.push("HTTP request -> passed to Node");
  await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(protocol)));
  for (const line of results) console.log(`ok  ${line}`);
} finally {
  rust.kill();
  stopUpstream.unsafeInterrupt?.();
  NodeFS.rmSync(stateDir, { recursive: true, force: true });
  // The stand-in server keeps the event loop alive.
  process.exit(process.exitCode ?? 0);
}
