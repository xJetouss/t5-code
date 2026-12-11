// @effect-diagnostics nodeBuiltinImport:off -- Drives a real t5-server and a stand-in Node server over loopback.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as DesktopNativeFrontServer from "./DesktopNativeFrontServer.ts";

const rootDir = NodePath.resolve(import.meta.dirname, "../../../..");
const release = NodePath.join(rootDir, "native", "target", "release");
const binary =
  ["t5-server.exe", "t5-server"]
    .map((name) => NodePath.join(release, name))
    .find((path) => NodeFS.existsSync(path)) ?? NodePath.join(release, "t5-server");
const platform: NodeJS.Platform = binary.endsWith(".exe") ? "win32" : "linux";

const input = (stateDir: string, publicPort: number) => ({
  publicPort,
  bindHost: "127.0.0.1",
  stateDir,
  resourcesPath: rootDir,
  rootDir,
  isPackaged: false,
  platform,
});

// Answers the upgrade and sends back the first (small, masked) text frame it gets, unmasked.
const upgraded = new Set<import("node:stream").Duplex>();

const echoWebSocket = (
  request: NodeHttp.IncomingMessage,
  socket: import("node:stream").Duplex,
): void => {
  upgraded.add(socket);
  socket.on("error", () => socket.destroy());
  const accept = NodeCrypto.createHash("sha1")
    .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n"),
  );
  // The frame may arrive in pieces; wait for all of it.
  let frame = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    frame = Buffer.concat([frame, chunk]);
    if (frame.length < 2) return;
    const length = frame[1]! & 0x7f;
    if (frame.length < 6 + length) return;
    socket.off("data", onData);
    const mask = frame.subarray(2, 6);
    const payload = Buffer.from(
      frame.subarray(6, 6 + length).map((byte, i) => byte ^ mask[i % 4]!),
    );
    socket.write(Buffer.concat([Buffer.from([0x81, length]), payload]));
  };
  socket.on("data", onData);
};

const echoThrough = (port: number) =>
  Effect.promise(
    () =>
      new Promise<string>((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/speech/stream`);
        socket.onopen = () => socket.send("hello");
        socket.onmessage = (event) => {
          resolve(String(event.data));
          socket.close();
        };
        socket.onerror = (event) =>
          reject(
            new Error(`websocket failed on ${port}: ${String((event as ErrorEvent).message)}`),
          );
      }),
  );

const fetchText = (port: number) =>
  Effect.promise(() => fetch(`http://127.0.0.1:${port}/hello`).then((response) => response.text()));

describe("DesktopNativeFrontServer", () => {
  it("is off unless T5_NATIVE_SERVER asks for it", () => {
    assert.isFalse(DesktopNativeFrontServer.isRequested({}));
    assert.isFalse(DesktopNativeFrontServer.isRequested({ T5_NATIVE_SERVER: "0" }));
    assert.isTrue(DesktopNativeFrontServer.isRequested({ T5_NATIVE_SERVER: "1" }));
  });

  it("prefers T5_NATIVE_SERVER_PATH, then the packaged or built binary", () => {
    const base = input("state", 1);
    assert.deepStrictEqual(
      DesktopNativeFrontServer.binaryCandidates(base, { T5_NATIVE_SERVER_PATH: "/x/t5" }),
      ["/x/t5"],
    );
    assert.deepStrictEqual(DesktopNativeFrontServer.binaryCandidates(base, {}), [binary]);
  });

  // Needs `cargo build --release -p t5-server` in native/; machines without Rust skip it.
  it.effect.skipIf(!NodeFS.existsSync(binary))(
    "runs in front of Node, and hands its port to Node when it stops",
    () =>
      Effect.gen(function* () {
        const stateDir = NodePath.join(
          rootDir,
          "native",
          "target",
          `front-server-test-${process.pid}`,
        );
        NodeFS.mkdirSync(NodePath.join(stateDir, "secrets"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(stateDir, "secrets", "server-signing-key.bin"),
          NodeCrypto.randomBytes(32),
        );
        const publicPort = yield* Effect.promise(() =>
          DesktopNativeFrontServer.freePortForTesting(),
        );
        process.env.T5_NATIVE_SERVER = "1";
        process.env.T5_NATIVE_SERVER_PATH = binary;
        const nodePort = yield* DesktopNativeFrontServer.prepare(input(stateDir, publicPort));
        assert.isTrue(Option.isSome(nodePort));
        const port = Option.getOrThrow(nodePort);
        assert.notStrictEqual(port, publicPort);

        const node = NodeHttp.createServer((_request, response) => response.end("from node"));
        node.on("upgrade", echoWebSocket);
        yield* Effect.promise(
          () => new Promise<void>((resolve) => node.listen(port, "127.0.0.1", resolve)),
        );
        // Through t5-server, which forwards what it does not handle.
        assert.strictEqual(yield* fetchText(publicPort), "from node");
        assert.strictEqual(yield* echoThrough(publicPort), "hello");
        // The same backend start keeps the same ports.
        assert.deepStrictEqual(
          yield* DesktopNativeFrontServer.prepare(input(stateDir, publicPort)),
          nodePort,
        );

        yield* Effect.promise(() => DesktopNativeFrontServer.stopForTesting());
        // The passthrough now answers on the public port, straight from Node.
        assert.strictEqual(yield* fetchText(publicPort), "from node");
        assert.strictEqual(yield* echoThrough(publicPort), "hello");
        // Later backend starts keep Node on its private port behind the passthrough.
        assert.deepStrictEqual(
          yield* DesktopNativeFrontServer.prepare(input(stateDir, publicPort)),
          nodePort,
        );

        yield* Effect.promise(() => DesktopNativeFrontServer.resetForTesting());
        for (const socket of upgraded) socket.destroy();
        node.closeAllConnections();
        yield* Effect.promise(() => new Promise((resolve) => node.close(resolve)));
        delete process.env.T5_NATIVE_SERVER;
        delete process.env.T5_NATIVE_SERVER_PATH;
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }),
  );
});
