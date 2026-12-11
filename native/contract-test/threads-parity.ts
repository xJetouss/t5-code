// Parity test for the orchestration reads in t5-store: the real Node server (`vp pack` first) and
// the Rust server read the same random thread rows; each call must return the same JSON.
// Run after `cargo build --release -p t5-server`:
//   node native/contract-test/threads-parity.ts [--seed 1] [--count 300]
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

const option = (name: string, fallback: number) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
const SEED = option("--seed", 1);
const COUNT = option("--count", 300);
let state = SEED * 2654435761;
const random = () => {
  state = (state * 1103515245 + 12345) % 2147483648;
  return state / 2147483648;
};
const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)] as T;
const chance = (p: number) => random() < p;

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = NodeNet.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-threads-parity-"));
const stateDir = NodePath.join(baseDir, "userdata");
const secretsDir = NodePath.join(stateDir, "secrets");
NodeFS.mkdirSync(secretsDir, { recursive: true });
const signingKey = NodeCrypto.randomBytes(32);
NodeFS.writeFileSync(NodePath.join(secretsDir, "server-signing-key.bin"), signingKey);

const children: Array<NodeChildProcess.ChildProcess> = [];
let nodeErrors = "";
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
const ticket = async () => {
  const claims = { v: 1, kind: "websocket", sid: "parity", aud: "rpc", iat: Date.now() };
  const payload = Buffer.from(JSON.stringify({ ...claims, exp: Date.now() + 60_000 })).toString(
    "base64url",
  );
  return `${payload}.${await Effect.runPromise(signer.sign(payload))}`;
};

/** One raw RPC call: the exit as it arrives on the wire, without the defect's text. */
const call = async (port: number, tag: string, payload: unknown) => {
  const query = new URLSearchParams({ orchestrationProtocol: "2", wsTicket: await ticket() });
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`);
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer from port ${port}`)), 30_000);
    socket.onerror = () => reject(new Error(`cannot connect to port ${port}`));
    socket.onopen = () =>
      socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] }));
    socket.onmessage = (event) => {
      for (const message of [JSON.parse(String(event.data))].flat()) {
        if (message._tag !== "Exit" || message.requestId !== "1") continue;
        clearTimeout(timer);
        socket.close();
        resolve(
          message.exit._tag === "Success"
            ? { success: message.exit.value }
            : {
                failure: JSON.stringify(message.exit.cause).includes('"Die"')
                  ? "defect"
                  : message.exit.cause,
              },
        );
      }
    };
  });
};

const WORKTREES = [
  "C:\\Repo\\wt",
  "c:/repo/wt/",
  "C:\\REPO\\WT\\",
  " C:\\Repo\\wt ",
  "C:\\Repo\\Äpfel",
  "c:\\repo\\äpfel",
  "/home/u/wt",
  "/home/u/wt//",
  "/home/U/wt",
  "\\\\server\\share\\wt",
  "//server/share/wt",
  "C:\\",
  "D:",
];
const ID_PARTS = ["thread", "-", "a", "7", "0", "42", "ü", " ", "x_y"];
const randomId = () => {
  if (chance(0.1)) return String(Math.floor(random() * 50));
  let id = "";
  const length = 1 + Math.floor(random() * 5);
  for (let index = 0; index < length; index += 1) id += pick(ID_PARTS);
  return id.trim() || "t";
};

let failures = 0;
const results = { titles: 0, metadata: 0, worktrees: 0, worktreesWithSeveral: 0, rejected: 0 };
try {
  await waitUntil("the Node server", async () => {
    const response = await fetch(`http://127.0.0.1:${nodePort}/.well-known/t3/environment`);
    return response.ok;
  });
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
  const ids = new Set<string>();
  const insert = database.prepare(
    `INSERT OR IGNORE INTO orchestration_v2_projection_threads
       (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, archived_at, deleted_at, payload_json)
     VALUES (?, ?, ?, 'codex', 'full-access', 'default', ?, ?, ?, ?, ?)`,
  );
  // A thread payload Node decodes: the shell reads the worktree and archive state from it.
  const threadPayload = (id: string, worktreePath: string | null, archivedAt: string | null) =>
    JSON.stringify({
      createdBy: "user",
      creationSource: "web",
      id,
      projectId: "project-a",
      title: "Title",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt,
      deletedAt: null,
    });
  for (let index = 0; index < 120; index += 1) {
    const id = randomId();
    ids.add(id);
    const archivedAt = chance(0.2) ? now : null;
    insert.run(
      id,
      pick(["project-a", "project-b", "", " p "]),
      pick(["", "Title", "Fix the 🐛", "  spaced  ", "ünïcödé", "a\nb"]),
      now,
      pick(["2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", now]),
      archivedAt,
      chance(0.2) ? now : null,
      threadPayload(id.trim() || "t", chance(0.15) ? null : pick(WORKTREES), archivedAt),
    );
  }
  database.close();

  const rustPort = await freePort();
  const exe = NodePath.join(
    repo,
    "native/target/release",
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script outside Effect.
    process.platform === "win32" ? "t5-server.exe" : "t5-server",
  );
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

  const known = [...ids];
  for (let index = 0; index < COUNT; index += 1) {
    const threadIds: Array<unknown> = Array.from({ length: Math.floor(random() * 6) }, () =>
      chance(0.7) ? pick(known) : randomId(),
    ).map((id) => (chance(0.2) ? ` ${id} ` : id));
    if (chance(0.05)) threadIds.push(pick(["", "   ", 5]));
    const worktree = chance(0.1) ? pick(["", "  ", 7]) : pick(WORKTREES);
    const tag = pick([
      "orchestration.getThreadTitles",
      "orchestration.getThreadLinkMetadata",
      "orchestration.getWorktreeThreadIds",
    ]);
    const payload = tag.endsWith("ThreadIds")
      ? { worktreePath: worktree }
      : chance(0.02)
        ? {}
        : { threadIds };
    const fromNode = await call(nodePort, tag, payload);
    const fromRust = await call(rustPort, tag, payload);
    if (JSON.stringify(fromNode) === JSON.stringify(fromRust)) {
      if ("failure" in (fromNode as object)) results.rejected += 1;
      else if (tag.endsWith("Titles")) results.titles += 1;
      else if (tag.endsWith("ThreadIds")) {
        results.worktrees += 1;
        const found = (fromNode as { success: { threadIds: Array<string> } }).success.threadIds;
        if (found.length > 1) results.worktreesWithSeveral += 1;
      } else results.metadata += 1;
      continue;
    }
    failures += 1;
    if (failures <= 5)
      console.log(
        tag,
        JSON.stringify(payload),
        "\n  node",
        JSON.stringify(fromNode),
        "\n  rust",
        JSON.stringify(fromRust),
      );
  }
} catch (error) {
  console.error(error);
  failures += 1;
} finally {
  for (const child of children) child.kill();
  await new Promise((resolve) => setTimeout(resolve, 500));
  NodeFS.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5 });
}
console.log(
  `threads: ${results.titles} titles, ${results.metadata} link metadata, ${results.worktrees} worktree lists (${results.worktreesWithSeveral} with several threads), ${results.rejected} rejected by both, ${failures} different (seed ${SEED})`,
);
process.exit(failures === 0 ? 0 : 1);
