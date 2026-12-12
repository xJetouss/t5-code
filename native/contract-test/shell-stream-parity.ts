// Node (`vp pack` first) and Rust stream `orchestration.subscribeShell`
// alike: the first snapshot with trims, then the changes Node commits for projects and threads.
// After `cargo build --release -p t5-server`:
//   node native/contract-test/shell-stream-parity.ts [--seed 1] [--threads 34]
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
const THREADS = option("--threads", 34);
/** Events to add before resuming past Node's replay gap, through its shell change log. */
const BULK = option("--bulk", 0);
let state = SEED * 2654435761;
const random = () => {
  state = (state * 1103515245 + 12345) % 2147483648;
  return state / 2147483648;
};
const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)] as T;
const chance = (p: number) => random() < p;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = NodeNet.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-shell-stream-parity-"));
const stateDir = NodePath.join(baseDir, "userdata");
const secretsDir = NodePath.join(stateDir, "secrets");
NodeFS.mkdirSync(secretsDir, { recursive: true });
const signingKey = NodeCrypto.randomBytes(32);
NodeFS.writeFileSync(NodePath.join(secretsDir, "server-signing-key.bin"), signingKey);

// Project folders: a git checkout with a made-up remote and a plain folder.
const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, { cwd, stdio: "ignore" });
const checkout = NodePath.join(baseDir, "repos", "widgets");
NodeFS.mkdirSync(checkout, { recursive: true });
git(checkout, "init", "-q");
git(checkout, "remote", "add", "origin", "https://github.com/octo/widgets.git");
const plain = NodePath.join(baseDir, "repos", "plain");
NodeFS.mkdirSync(plain, { recursive: true });
// A repository to clone offline: git rewrites the made-up GitHub URL to this bare copy.
const cloneSource = NodePath.join(baseDir, "repos", "clone-source");
NodeFS.mkdirSync(cloneSource, { recursive: true });
git(cloneSource, "init", "-q");
git(
  cloneSource,
  "-c",
  "user.name=t",
  "-c",
  "user.email=t@example.invalid",
  "commit",
  "-q",
  "--allow-empty",
  "-m",
  "init",
);
const bare = NodePath.join(baseDir, "repos", "clone-bare.git");
git(baseDir, "clone", "-q", "--bare", cloneSource, bare);
const CLONE_URL = "https://github.com/acme/cloned.git";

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
  {
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${NodeURL.pathToFileURL(bare).href}.insteadOf`,
      GIT_CONFIG_VALUE_0: CLONE_URL,
    },
  },
);
children.push(node);
node.stderr?.on("data", (chunk: Buffer) => {
  nodeErrors = (nodeErrors + chunk.toString()).slice(-4000);
});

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
const connect = async (port: number) => {
  const query = new URLSearchParams({ orchestrationProtocol: "2", wsTicket: await ticket() });
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`);
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error(`cannot connect to port ${port}`));
  });
  return socket;
};

let requestCounter = 0;
/** One unary call: its value, or a failure. */
const call = async (port: number, tag: string, payload: unknown) => {
  const socket = await connect(port);
  const id = String((requestCounter += 1));
  return new Promise<{ success?: unknown; failure?: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer to ${tag}`)), 60_000);
    socket.onmessage = (event) => {
      for (const message of [JSON.parse(String(event.data))].flat()) {
        if (message._tag !== "Exit" || message.requestId !== id) continue;
        clearTimeout(timer);
        socket.close();
        resolve(
          message.exit._tag === "Success"
            ? { success: message.exit.value }
            : { failure: JSON.stringify(message.exit.cause).slice(0, 600) },
        );
      }
    };
    socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
  });
};

/**
 * A subscription: every item it streams, acknowledged chunk by chunk. A slow one holds its
 * acknowledgements back until `release`.
 */
const subscribe = async (port: number, payload: unknown, slow = false) => {
  const socket = await connect(port);
  const items: unknown[] = [];
  const exits: unknown[] = [];
  let held = 0;
  let holding = slow;
  const ack = () => socket.send(JSON.stringify({ _tag: "Ack", requestId: "s" }));
  socket.onmessage = (event) => {
    for (const message of [JSON.parse(String(event.data))].flat()) {
      if (message.requestId !== "s") continue;
      if (message._tag === "Chunk") {
        items.push(...message.values);
        if (holding) held += 1;
        else ack();
      } else if (message._tag === "Exit") {
        exits.push(message.exit);
      }
    }
  };
  const release = () => {
    holding = false;
    for (; held > 0; held -= 1) ack();
  };
  socket.send(
    JSON.stringify({
      _tag: "Request",
      id: "s",
      tag: "orchestration.subscribeShell",
      payload,
      headers: [],
    }),
  );
  return { items, exits, release, close: () => socket.close() };
};

type Shell = { id: string; workspaceRoot?: string };
type StreamItem = {
  kind: string;
  snapshot?: { snapshotSequence: number; projects: Shell[]; threads: Shell[] };
  resolvedRepositoryIdentityRoots?: string[];
  thread?: Shell;
  threadId?: string;
  project?: Shell;
  projectId?: string;
};

/** What a client holds after applying a stream, for streams whose batching depends on timing. */
const fold = (items: unknown[]) => {
  const projects = new Map<string, unknown>();
  const threads = new Map<string, unknown>();
  for (const item of items as StreamItem[]) {
    if (item.kind === "snapshot" && item.snapshot) {
      if (!item.resolvedRepositoryIdentityRoots) {
        projects.clear();
        threads.clear();
        for (const thread of item.snapshot.threads) threads.set(thread.id, thread);
      }
      for (const project of item.snapshot.projects) projects.set(project.id, project);
    } else if (item.kind === "thread.updated" && item.thread) {
      threads.set(item.thread.id, item.thread);
    } else if (item.kind === "thread.removed" && item.threadId) {
      threads.delete(item.threadId);
    } else if (item.kind === "project.updated" && item.project) {
      projects.set(item.project.id, item.project);
    } else if (item.kind === "project.removed" && item.projectId) {
      projects.delete(item.projectId);
    }
  }
  const sorted = (map: Map<string, unknown>) =>
    [...map.entries()].toSorted(([left], [right]) => left.localeCompare(right));
  return JSON.stringify({ projects: sorted(projects), threads: sorted(threads) });
};

/** `projectIdentitiesDigest`. */
const identitiesDigest = (projects: Array<{ id: string; repositoryIdentity?: unknown }>) => {
  const hash = NodeCrypto.createHash("sha256");
  for (const project of projects) {
    hash.update(JSON.stringify([project.id, project.repositoryIdentity ?? null]));
  }
  return hash.digest("base64url");
};

const VARIANTS: Array<Record<string, unknown>> = [
  {},
  { requestCompletionMarker: true },
  { compactShell: true, compactIds: true },
  {
    omitIdleSubagents: true,
    requestCompletionMarker: true,
    compactShell: true,
    compactIds: true,
    acceptShellDeltas: true,
  },
  { omitIdleSubagents: true, omitOlderSettled: true, acceptShellDeltas: true },
];

const ids = (prefix: string) => {
  let next = 0;
  return () => `${prefix}-${SEED}-${(next += 1)}`;
};
const commandId = ids("cmd");
const threadId = ids("thread");

/**
 * Both servers fill a new root's repository identity in the background and follow up with a
 * marked snapshot, each when its lookup finishes; those late follow-ups are compared apart.
 */
let lateEnrichments = 0;
const withoutLateEnrichment = (items: unknown[]) => {
  const first = items.findIndex((item) => (item as { kind: string }).kind !== "snapshot");
  return items.filter((item, index) => {
    const late =
      first !== -1 &&
      index > first &&
      (item as { kind: string }).kind === "snapshot" &&
      "resolvedRepositoryIdentityRoots" in (item as object);
    if (late) lateEnrichments += 1;
    return !late;
  });
};

/** `olderSettled.before` is "now" when no thread settled: the two servers read the clock apart. */
const normalize = (items: unknown[]) =>
  JSON.stringify(withoutLateEnrichment(items)).replace(/"before":"([^"]+)"/g, (whole, at: string) =>
    Math.abs(Date.parse(at) - Date.now()) < 120_000 ? '"before":"<now>"' : whole,
  );

let failures = 0;
try {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const ready = await fetch(`http://127.0.0.1:${nodePort}/.well-known/t3/environment`)
      .then((response) => response.ok)
      .catch(() => false);
    if (ready) break;
    await wait(250);
  }
  const database = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "statev2.sqlite"), {
    timeout: 15_000,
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
      '["orchestration:read","orchestration:operate","source-control:write"]',
      "browser-session-cookie",
      now,
      new Date(Date.now() + 3_600_000).toISOString(),
    );

  const rustPort = await freePort();
  const exe = NodePath.join(
    repo,
    "native/target/release",
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script outside Effect.
    process.platform === "win32" ? "t5-server.exe" : "t5-server",
  );
  const rust = NodeChildProcess.spawn(exe, ["--port", String(rustPort), "--state-dir", stateDir], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, T5_RUST_SHELL_STREAM: "" },
  });
  children.push(rust);
  await new Promise<void>((resolve, reject) => {
    rust.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("listening on")) resolve();
    });
    rust.once("exit", (code) => reject(new Error(`t5-server exited with ${code}`)));
  });

  const mutate = async (mutation: Record<string, unknown>) => {
    const answer = await call(nodePort, "projects.mutate", { commandId: commandId(), ...mutation });
    if (answer.failure) console.log(`projects.mutate ${mutation.type} failed: ${answer.failure}`);
  };
  const dispatch = async (command: Record<string, unknown>) => {
    const answer = await call(nodePort, "orchestration.dispatchCommand", {
      commandId: commandId(),
      ...command,
    });
    if (answer.failure && command.type !== "thread.create") {
      console.log(`${command.type} failed: ${answer.failure.slice(0, 300)}`);
    }
    return answer.failure === undefined;
  };
  const createThread = async (projectId: string, title: string) => {
    const id = threadId();
    const created = await dispatch({
      type: "thread.create",
      threadId: id,
      projectId,
      title,
      modelSelection: { instanceId: "codex", model: "gpt-5" },
      runtimeMode: "auto",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    if (!created) throw new Error(`thread.create failed for ${title}`);
    return id;
  };

  await mutate({
    type: "project.create",
    projectId: "p-git",
    title: "Widgets",
    workspaceRoot: checkout,
  });
  await mutate({
    type: "project.create",
    projectId: "p-plain",
    title: "Plain",
    workspaceRoot: plain,
  });
  const threads: string[] = [];
  for (let index = 0; index < THREADS; index += 1) {
    threads.push(await createThread(pick(["p-git", "p-plain"]), `Thread ${index}`));
  }

  // Shapes the commands cannot make: subagents, side chats, settled, pinned and snoozed threads.
  const update = database.prepare(
    "UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, ?, json(?)) WHERE thread_id = ?",
  );
  const set = (id: string, path: string, value: unknown) =>
    update.run(path, JSON.stringify(value), id);
  const reshaped = new Set<string>();
  for (const [index, id] of threads.entries()) {
    if (index < 2) continue;
    const parent = threads[Math.floor(random() * index)] as string;
    if (chance(0.2)) {
      set(id, "$.lineage", {
        parentThreadId: parent,
        relationshipToParent: "subagent",
        rootThreadId: threads[0],
      });
      reshaped.add(id);
    } else if (chance(0.1)) {
      set(id, "$.lineage", {
        parentThreadId: parent,
        relationshipToParent: "fork",
        rootThreadId: parent,
        sideChat: true,
      });
      reshaped.add(id);
    }
    if (chance(0.85)) {
      set(id, "$.settledOverride", "settled");
      set(id, "$.settledAt", new Date(Date.UTC(2026, 0, 1 + index)).toISOString());
      reshaped.add(id);
    }
    if (chance(0.1)) {
      set(id, "$.pinnedAt", "2026-02-01T00:00:00.000Z");
      reshaped.add(id);
    }
    if (chance(0.1)) {
      set(
        id,
        "$.snoozedUntil",
        chance(0.5) ? "2099-01-01T00:00:00.000Z" : "2020-01-01T00:00:00.000Z",
      );
      reshaped.add(id);
    }
  }

  // Warm both repository identity caches: a cold first read has no identities yet.
  for (const port of [nodePort, rustPort]) {
    let previous = "";
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const answer = JSON.stringify(await call(port, "orchestration.getArchivedShellSnapshot", {}));
      if (answer === previous && answer.includes("canonicalKey")) break;
      previous = answer;
      await wait(500);
    }
  }

  const streams = await Promise.all(
    VARIANTS.flatMap((variant) => [subscribe(nodePort, variant), subscribe(rustPort, variant)]),
  );
  const slowVariant = { requestCompletionMarker: true };
  const slow = await Promise.all([
    subscribe(nodePort, slowVariant, true),
    subscribe(rustPort, slowVariant, true),
  ]);
  await wait(1500);
  const firstSnapshot = (streams[0]!.items as StreamItem[])[0]?.snapshot;
  const resumeFrom = firstSnapshot?.snapshotSequence ?? 0;

  // A chain the trimmed streams never saw: a live subagent under a parent none of them holds.
  const orphan = threads.find((id, index) => index > 0 && !reshaped.has(id));
  if (orphan) {
    set(orphan, "$.lineage", {
      parentThreadId: `thread-gone-${SEED}`,
      relationshipToParent: "subagent",
      rootThreadId: threads[0],
    });
    reshaped.add(orphan);
    database
      .prepare(
        `INSERT INTO orchestration_v2_projection_runs
         (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
         VALUES (?, ?, 1, 'codex', NULL, 'running', ?, NULL, ?)`,
      )
      .run(
        `run-${SEED}`,
        orphan,
        now,
        JSON.stringify({ runId: `run-${SEED}`, threadId: orphan, status: "running" }),
      );
  }

  // Changes through Node, apart enough that each is its own batch on both sides.
  const untouched = threads.filter((id) => !reshaped.has(id));
  const [first, second, third, fourth] =
    untouched.length >= 4 ? untouched : [...untouched, ...threads.filter((id) => id !== orphan)];
  const late = NodePath.join(baseDir, "repos", "late");
  NodeFS.mkdirSync(late, { recursive: true });
  const steps: Array<() => Promise<unknown>> = [
    ...(orphan
      ? [() => dispatch({ type: "thread.metadata.update", threadId: orphan, title: "Orphan" })]
      : []),
    () => createThread("p-git", "Live thread"),
    () => dispatch({ type: "thread.pin", threadId: first }),
    () => dispatch({ type: "thread.metadata.update", threadId: first, title: "Renamed live" }),
    () => dispatch({ type: "thread.settle", threadId: second }),
    () => dispatch({ type: "thread.unsettle", threadId: second, reason: "user" }),
    () =>
      dispatch({
        type: "thread.snooze",
        threadId: third,
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      }),
    () => dispatch({ type: "thread.unpin", threadId: first }),
    () => dispatch({ type: "thread.archive", threadId: fourth }),
    () => mutate({ type: "project.update", projectId: "p-plain", title: "Plain renamed" }),
    () => dispatch({ type: "thread.unarchive", threadId: fourth }),
    () => dispatch({ type: "thread.delete", threadId: third }),
    () =>
      mutate({ type: "project.create", projectId: "p-late", title: "Late", workspaceRoot: late }),
    () => mutate({ type: "project.update", projectId: "p-git", pinned: true }),
    () => mutate({ type: "project.delete", projectId: "p-late", force: true }),
    // The folder is empty when the project is made; the identity comes once the clone is done.
    async () => {
      const answer = await call(nodePort, "projectClone.start", {
        projectId: "p-clone",
        title: "Cloned",
        createdAt: new Date().toISOString(),
        remoteUrl: CLONE_URL,
        destinationPath: NodePath.join(baseDir, "repos", "cloned"),
      });
      if (answer.failure) console.log(`projectClone.start failed: ${answer.failure}`);
      await wait(4000);
    },
  ];
  for (const step of steps) {
    await step();
    await wait(600);
  }
  await wait(1500);

  const compare = (
    label: string,
    fromNode: Awaited<ReturnType<typeof subscribe>>,
    fromRust: Awaited<ReturnType<typeof subscribe>>,
    left: string,
    right: string,
  ) => {
    const kinds = (fromNode.items as StreamItem[]).map((item) => item.kind).join(",");
    if (left === right && JSON.stringify(fromNode.exits) === JSON.stringify(fromRust.exits)) {
      console.log(`${label}: ${fromNode.items.length} items match (${kinds})`);
      return;
    }
    failures += 1;
    let at = 0;
    while (at < left.length && left[at] === right[at]) at += 1;
    console.log(
      `${label} differs at ${at} (node ${fromNode.items.length} items, rust ${fromRust.items.length}; exits ${JSON.stringify(fromNode.exits)} / ${JSON.stringify(fromRust.exits)})\n  node ${left.slice(Math.max(0, at - 300), at + 400)}\n  rust ${right.slice(Math.max(0, at - 300), at + 400)}`,
    );
  };

  for (const [index, variant] of VARIANTS.entries()) {
    const fromNode = streams[index * 2]!;
    const fromRust = streams[index * 2 + 1]!;
    fromNode.close();
    fromRust.close();
    const reloads = (fromNode.items as StreamItem[]).filter(
      (item, at) => at > 0 && item.kind === "snapshot" && !item.resolvedRepositoryIdentityRoots,
    ).length;
    compare(
      `${JSON.stringify(variant)}${reloads > 0 ? ` (${reloads} chain reloads)` : ""}`,
      fromNode,
      fromRust,
      normalize(fromNode.items),
      normalize(fromRust.items),
    );
    // The end state counts the late identity snapshots too, the cloned project's among them.
    if (!variant.compactShell && !variant.omitIdleSubagents) {
      compare(
        `${JSON.stringify(variant)} end state`,
        fromNode,
        fromRust,
        fold(fromNode.items),
        fold(fromRust.items),
      );
      const cloned = JSON.parse(fold(fromNode.items)).projects.find(
        ([id]: [string]) => id === "p-clone",
      );
      if (!cloned?.[1]?.repositoryIdentity) console.log("  the cloned project has no identity");
    }
  }
  // A slow client gets the latest of each row; the batching follows timing, the end state not.
  for (const stream of slow) stream.release();
  await wait(2000);
  const [slowNode, slowRust] = slow as [
    Awaited<ReturnType<typeof subscribe>>,
    Awaited<ReturnType<typeof subscribe>>,
  ];
  compare("slow client end state", slowNode, slowRust, fold(slowNode.items), fold(slowRust.items));
  console.log(
    `  slow client merged into ${slowNode.items.length} (node) and ${slowRust.items.length} (rust) items`,
  );

  // Resumes: replayed events, known identities, the HTTP fallback, a cursor past the head.
  const head = Math.max(
    ...(streams[0]!.items as Array<{ sequence?: number }>).map((item) => item.sequence ?? 0),
    resumeFrom,
  );
  const archived = (await call(nodePort, "orchestration.getArchivedShellSnapshot", {})).success as
    | { projects: Array<{ id: string; repositoryIdentity?: unknown }> }
    | undefined;
  const digest = identitiesDigest(archived?.projects ?? []);
  const resumes: Array<Record<string, unknown>> = [
    { afterSequence: resumeFrom, requestCompletionMarker: true },
    { afterSequence: resumeFrom, requestCompletionMarker: true, knownProjectIdentities: digest },
    { afterSequence: resumeFrom, httpSnapshotFallback: true, requestCompletionMarker: true },
    {
      afterSequence: 0,
      requestCompletionMarker: true,
      compactShell: true,
      compactIds: true,
      acceptShellDeltas: true,
      omitIdleSubagents: true,
    },
    { afterSequence: head, requestCompletionMarker: true },
    { afterSequence: head + 50, httpSnapshotFallback: true },
    { afterSequence: head + 50, requestCompletionMarker: true },
  ];
  if (BULK > 0) {
    // Past the gap a resume replays from the change log: up to 50 changed rows, else a snapshot.
    const before = (await call(nodePort, "orchestration.getArchivedShellSnapshot", {})).success as {
      snapshotSequence: number;
    };
    const renamed = [first, second, fourth];
    for (let index = 0; index < BULK; index += 8) {
      await Promise.all(
        Array.from({ length: 8 }, (_, lane) =>
          dispatch({
            type: "thread.metadata.update",
            threadId: renamed[(index + lane) % renamed.length],
            title: `Bulk ${index + lane}`,
          }),
        ),
      );
    }
    resumes.push({ afterSequence: before.snapshotSequence, requestCompletionMarker: true });
    const middle = (await call(nodePort, "orchestration.getArchivedShellSnapshot", {})).success as {
      snapshotSequence: number;
    };
    for (let index = 0; index < 51; index += 1) await createThread("p-plain", `Many ${index}`);
    for (let index = 0; index < BULK; index += 8) {
      await Promise.all(
        Array.from({ length: 8 }, (_, lane) =>
          dispatch({
            type: "thread.metadata.update",
            threadId: renamed[(index + lane) % renamed.length],
            title: `Again ${index + lane}`,
          }),
        ),
      );
    }
    resumes.push({ afterSequence: middle.snapshotSequence, requestCompletionMarker: true });
    resumes.push({ afterSequence: middle.snapshotSequence, httpSnapshotFallback: true });
  }
  const resumed = await Promise.all(
    resumes.flatMap((payload) => [subscribe(nodePort, payload), subscribe(rustPort, payload)]),
  );
  await wait(1500);
  for (const [index, payload] of resumes.entries()) {
    const fromNode = resumed[index * 2]!;
    const fromRust = resumed[index * 2 + 1]!;
    fromNode.close();
    fromRust.close();
    compare(
      `resume ${JSON.stringify(payload)}`,
      fromNode,
      fromRust,
      normalize(fromNode.items),
      normalize(fromRust.items),
    );
  }

  for (const stream of slow) stream.close();
  database.close();
} finally {
  for (const child of children) child.kill();
  setTimeout(() => {
    try {
      NodeFS.rmSync(baseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch {
      console.log(`left ${baseDir} behind`);
    }
  }, 1000);
}
console.log(`${lateEnrichments} late enrichment snapshots left out`);
if (failures > 0) {
  console.log(nodeErrors.slice(-1500));
  process.exitCode = 1;
}
