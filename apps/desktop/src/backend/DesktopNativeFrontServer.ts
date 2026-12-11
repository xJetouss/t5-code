// @effect-diagnostics nodeBuiltinImport:off -- Starts T5's Rust server (t5-server) and a TCP passthrough with Node's child_process and net.
/**
 * Opt-in (`T5_NATIVE_SERVER=1`): T5's Rust server takes the backend's public loopback port and
 * forwards what it has not ported to Node on a private port. If it is missing or fails to start,
 * Node runs alone; if it stops later, a TCP passthrough hands its port straight to Node.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export const NATIVE_SERVER_ENV = "T5_NATIVE_SERVER";
export const NATIVE_SERVER_PATH_ENV = "T5_NATIVE_SERVER_PATH";

const STARTUP_TIMEOUT_MS = 10_000;
const LOOPBACK = "127.0.0.1";

export interface NativeFrontServerInput {
  readonly publicPort: number;
  readonly bindHost: string;
  readonly stateDir: string;
  readonly resourcesPath: string;
  readonly rootDir: string;
  readonly isPackaged: boolean;
  readonly platform: NodeJS.Platform;
}

interface Running {
  readonly child: NodeChildProcess.ChildProcess;
  readonly publicPort: number;
  readonly nodePort: number;
}

let running: Running | undefined;
let passthrough:
  | {
      readonly server: NodeNet.Server;
      readonly nodePort: number;
      readonly sockets: Set<NodeNet.Socket>;
    }
  | undefined;
// Set once the Rust server fails; the rest of this app run uses Node alone.
let disabled = false;
let exitHookInstalled = false;

export const isRequested = (env: NodeJS.ProcessEnv = process.env): boolean => {
  const value = env[NATIVE_SERVER_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
};

const isLoopback = (host: string): boolean =>
  host === LOOPBACK || host === "localhost" || host === "::1";

export const binaryCandidates = (
  input: NativeFrontServerInput,
  env: NodeJS.ProcessEnv = process.env,
): ReadonlyArray<string> => {
  const name = input.platform === "win32" ? "t5-server.exe" : "t5-server";
  const explicit = env[NATIVE_SERVER_PATH_ENV]?.trim();
  if (explicit) return [explicit];
  return input.isPackaged
    ? [NodePath.join(input.resourcesPath, name)]
    : [NodePath.join(input.rootDir, "native", "target", "release", name)];
};

const findBinary = (input: NativeFrontServerInput): string | undefined =>
  binaryCandidates(input).find((candidate) => NodeFS.existsSync(candidate));

const freeLoopbackPort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, LOOPBACK, () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no free port"))));
    });
  });

/** Pipes every connection on the public port straight to Node, byte for byte (HTTP and WebSocket). */
const startPassthrough = (publicPort: number, nodePort: number): void => {
  if (passthrough !== undefined) return;
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((client) => {
    const upstream = NodeNet.connect(nodePort, LOOPBACK);
    sockets.add(client).add(upstream);
    client.pipe(upstream).pipe(client);
    const close = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.once("error", close);
    upstream.once("error", close);
    client.once("close", close);
    upstream.once("close", close);
  });
  const entry = { server, nodePort, sockets };
  server.once("error", () => {
    // The port is still held; the next backend start runs Node on it directly.
    if (passthrough === entry) passthrough = undefined;
  });
  server.listen(publicPort, LOOPBACK);
  passthrough = entry;
};

const stopPassthrough = (): Promise<void> =>
  new Promise((resolve) => {
    const entry = passthrough;
    passthrough = undefined;
    if (entry === undefined) return resolve();
    entry.server.close(() => resolve());
    for (const socket of entry.sockets) socket.destroy();
  });

const installExitHook = (): void => {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    running?.child.kill();
  });
};

const spawnServer = (
  binary: string,
  input: NativeFrontServerInput,
  nodePort: number,
): Promise<NodeChildProcess.ChildProcess> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      binary,
      [
        "--port",
        String(input.publicPort),
        "--state-dir",
        input.stateDir,
        "--upstream",
        `http://${LOOPBACK}:${nodePort}`,
        "--exit-with-stdin",
      ],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    let settled = false;
    let stderr = "";
    let stdout = "";
    const fail = (reason: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      reject(new Error(reason));
    };
    const timer = setTimeout(
      () => fail(`t5-server did not start within ${STARTUP_TIMEOUT_MS} ms`),
      STARTUP_TIMEOUT_MS,
    );
    child.once("error", (error) => fail(`t5-server could not start: ${error.message}`));
    child.once("exit", (code) =>
      fail(`t5-server stopped while starting (code ${code}): ${stderr.trim().slice(-500)}`),
    );
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4_000);
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (settled) return;
      stdout += chunk;
      // t5-server prints this line once its port is open.
      if (stdout.includes("listening on")) {
        settled = true;
        clearTimeout(timer);
        resolve(child);
      }
    });
  });

/**
 * Starts (or keeps) the Rust front server for a backend start. Returns the private port Node
 * must listen on, or none when Node should take the public port itself.
 */
export const prepare = Effect.fn("desktop.nativeFrontServer.prepare")(function* (
  input: NativeFrontServerInput,
): Effect.fn.Return<Option.Option<number>> {
  // After a failure the passthrough holds the public port: Node keeps its private one.
  if (passthrough !== undefined) return Option.some(passthrough.nodePort);
  if (!isRequested() || disabled) return Option.none();
  if (!isLoopback(input.bindHost)) {
    yield* Effect.logWarning(
      "T5_NATIVE_SERVER is set, but the backend is reachable beyond loopback; running Node alone",
    );
    return Option.none();
  }
  const current = running;
  if (current !== undefined && current.child.exitCode === null) {
    if (current.publicPort === input.publicPort) return Option.some(current.nodePort);
    current.child.kill();
    running = undefined;
  }
  const binary = findBinary(input);
  if (binary === undefined) {
    yield* Effect.logWarning("T5_NATIVE_SERVER is set, but t5-server was not found", {
      looked: binaryCandidates(input),
    });
    disabled = true;
    return Option.none();
  }
  return yield* Effect.tryPromise(async () => {
    await stopPassthrough();
    const nodePort = await freeLoopbackPort();
    const child = await spawnServer(binary, input, nodePort);
    return { child, nodePort };
  }).pipe(
    Effect.flatMap(({ child, nodePort }) =>
      Effect.gen(function* () {
        const started: Running = { child, publicPort: input.publicPort, nodePort };
        running = started;
        installExitHook();
        child.stdout?.resume();
        child.once("exit", (code) => {
          if (running !== started) return;
          running = undefined;
          disabled = true;
          // Node keeps running on its private port; reach it directly from now on.
          startPassthrough(started.publicPort, started.nodePort);
          Effect.runFork(
            Effect.logError("t5-server stopped; clients now reach the Node server directly", {
              code,
            }),
          );
        });
        yield* Effect.logInfo("t5-server runs in front of the Node server", {
          binary,
          publicPort: input.publicPort,
          nodePort,
        });
        return Option.some(nodePort);
      }),
    ),
    Effect.catch((error) =>
      Effect.gen(function* () {
        disabled = true;
        yield* Effect.logWarning("t5-server did not start; running Node alone", {
          error: String(error),
        });
        return Option.none<number>();
      }),
    ),
  );
});

export const freePortForTesting = freeLoopbackPort;

/** Stops t5-server as a crash would, and waits until the passthrough holds its port. */
export const stopForTesting = async (): Promise<void> => {
  const current = running;
  if (current === undefined) return;
  const exited = new Promise((resolve) => current.child.once("exit", resolve));
  current.child.kill();
  await exited;
  const server = passthrough?.server;
  if (server !== undefined && !server.listening) {
    await new Promise((resolve) => server.once("listening", resolve));
  }
};

export const resetForTesting = async (): Promise<void> => {
  running?.child.kill();
  running = undefined;
  await stopPassthrough();
  disabled = false;
};
