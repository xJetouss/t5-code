// Random projection worlds: Node (`vp pack` first) and Rust answer getThreadFamily and
// getArchivedShellSnapshot (projects in git folders with made-up remotes) alike.
// After `cargo build --release -p t5-server`:
//   node native/contract-test/shell-snapshot-parity.ts [--seed 1] [--rounds 6] [--why]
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
const contracts = NodePath.join(repo, "packages/contracts");
const requireFromServer = NodeModule.createRequire(NodePath.join(serverDir, "package.json"));
const requireFromContracts = NodeModule.createRequire(NodePath.join(contracts, "package.json"));
const load = (specifier: string) =>
  import(NodeURL.pathToFileURL(requireFromServer.resolve(specifier)).href);
const loadEffect = (specifier: string) =>
  import(NodeURL.pathToFileURL(requireFromContracts.resolve(specifier)).href);
const [Effect, PlatformNodeCrypto] = await Promise.all(
  ["effect/Effect", "@effect/platform-node/NodeCrypto"].map(load),
);
const [Schema, Arbitrary, Exit] = await Promise.all(
  ["effect/Schema", "effect/Arbitrary", "effect/Exit"].map(loadEffect),
);
const PayloadSigner = await import(
  NodeURL.pathToFileURL(NodePath.join(serverDir, "src/auth/PayloadSigner.ts")).href
);
const orchestration = await import(
  NodeURL.pathToFileURL(NodePath.join(contracts, "src/orchestrationV2.ts")).href
);

const project = await import(
  NodeURL.pathToFileURL(NodePath.join(contracts, "src/project.ts")).href
);
const modelSelection = await import(
  NodeURL.pathToFileURL(NodePath.join(contracts, "src/modelSelection.ts")).href
);

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const option = (name: string, fallback: number) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
const SEED = option("--seed", 1);
const ROUNDS = option("--rounds", 6);
let state = SEED * 2654435761;
const random = () => {
  state = (state * 1103515245 + 12345) % 2147483648;
  return state / 2147483648;
};
const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)] as T;
const chance = (p: number) => random() < p;

/** Valid wire values of a schema: random decoded values, encoded by Effect. */
const samplesOf = async (schema: unknown, count: number): Promise<Array<JsonObject>> => {
  const values = (await Effect.runPromise(
    Arbitrary.sampleEffect(Arbitrary.schema(Schema.toType(schema)), {
      count,
      size: 6,
      seed: SEED,
    }),
  )) as unknown[];
  const encode = Schema.encodeUnknownExit(schema);
  return values.flatMap((value) => {
    const encoded = encode(value);
    if (!Exit.isSuccess(encoded)) return [];
    // Lone surrogates do not survive SQLite's text.
    const text = JSON.stringify(encoded.value).replace(/\\ud[89a-f][0-9a-f]{2}/gi, "x");
    return [JSON.parse(text) as JsonObject];
  });
};
const [threadSamples, itemSamples, requestSamples, providerThreadSamples] = await Promise.all([
  samplesOf(orchestration.OrchestrationV2AppThreadJson, 300),
  samplesOf(orchestration.OrchestrationV2TurnItemJson, 600),
  samplesOf(orchestration.OrchestrationV2RuntimeRequestJson, 200),
  samplesOf(orchestration.OrchestrationV2ProviderThreadJson, 200),
]);
const [scriptSamples, folderSamples, selectionSamples] = await Promise.all([
  samplesOf(project.ProjectScript, 60),
  samplesOf(project.ProjectTrackedFolder, 30),
  samplesOf(modelSelection.ModelSelection, 40),
]);
const goals: Json[] = [
  ...providerThreadSamples.flatMap((thread) =>
    thread.goal === null || thread.goal === undefined ? [] : [thread.goal],
  ),
  { objective: "Ship it", status: "active", tokensUsed: 3 },
];
const itemsByType = new Map<string, Array<JsonObject>>();
for (const item of itemSamples) {
  const list = itemsByType.get(item.type as string) ?? [];
  list.push(item);
  itemsByType.set(item.type as string, list);
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = NodeNet.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-shell-snapshot-parity-"));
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

// Project folders: git checkouts with made-up remotes, a checkout without one, a plain folder,
// and paths that do not exist.
const repos = NodePath.join(baseDir, "repos");
const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, { cwd, stdio: "ignore" });
const workspaceRoots: string[] = [
  NodePath.join(repos, "missing"),
  "   ",
  " C:/padded ",
  "relative/path",
];
for (const [name, remotes] of [
  ["github", [["origin", "https://github.com/octo/widgets.git"]]],
  ["gitlab-ssh", [["origin", "git@gitlab.com:group/sub/app.git"]]],
  [
    "fork",
    [
      ["origin", "git@github.com:me/widgets.git"],
      ["upstream", "https://github.com/octo/widgets"],
    ],
  ],
  ["bitbucket", [["origin", "https://user:secret@bitbucket.org/team/repo.git"]]],
  ["azure", [["origin", "https://dev.azure.com/org/proj/_git/repo"]]],
  ["local-remote", [["origin", "../elsewhere"]]],
  ["no-remote", []],
] as const) {
  const folder = NodePath.join(repos, name);
  NodeFS.mkdirSync(folder, { recursive: true });
  git(folder, "init", "-q");
  for (const [remote, url] of remotes) git(folder, "remote", "add", remote, url);
  workspaceRoots.push(folder, NodePath.join(folder, "nested"));
  NodeFS.mkdirSync(NodePath.join(folder, "nested"));
}
const plain = NodePath.join(repos, "plain");
NodeFS.mkdirSync(plain, { recursive: true });
workspaceRoots.push(plain);

const GOOD_ICONS: Array<string | null> = [
  null,
  '{"kind":"lucide","name":"rocket","color":"blue"}',
  '{"kind":"lucide","name":"rocket","color":"red","monogramText":"AB"}',
  '{"kind":"lucide","name":"rocket","color":"red","monogram":"Zz"}',
  '{"kind":"emoji","emoji":"🚀"}',
  '{"kind":"monogram","text":"Q","color":"green"}',
  '{"kind":"sticker","id":"x"}',
];
const BAD_ICONS = ['{"kind":"lucide","name":"Bad Name","color":"blue"}', "not json"];

/** One random set of projects; now and then one no reader can decode. */
const populateProjects = (database: NodeSqlite.DatabaseSync, round: number) => {
  const insert = database.prepare(
    `INSERT INTO projection_projects
       (project_id, title, has_custom_title, workspace_root, default_model_selection_json,
        default_thread_env_mode, auto_pull, favicon_path, project_icon_json, scripts_json,
        tracked_folders_json, pinned_at, archived_at, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const count = 2 + Math.floor(random() * 7);
  for (let index = 0; index < count; index += 1) {
    const broken = chance(0.03);
    insert.run(
      chance(0.05) ? ` p${round}-${index} ` : `p${round}-${index}`,
      chance(0.03) ? pick(["", "  "]) : pick(["Widgets", " padded ", "Ünïcode ✓"]),
      chance(0.3) ? 1 : 0,
      pick(workspaceRoots),
      chance(0.4) ? null : JSON.stringify(pick(selectionSamples)),
      pick([null, "local", "worktree"]),
      broken && chance(0.5) ? 2 : chance(0.3) ? 1 : 0,
      pick([null, "favicon.png", " icon.svg "]),
      chance(0.03) ? pick(BAD_ICONS) : pick(GOOD_ICONS),
      JSON.stringify(Array.from({ length: Math.floor(random() * 3) }, () => pick(scriptSamples))),
      broken
        ? "[oops"
        : JSON.stringify(
            Array.from({ length: Math.floor(random() * 2) }, () => pick(folderSamples)),
          ),
      chance(0.3) ? date() : null,
      chance(0.3) ? date() : null,
      date(),
      date(),
      chance(0.15) ? date() : null,
    );
  }
};

/** One raw RPC call: the success, or the failure's error tag and message, or "defect". */
const call = async (port: number, tag: string, payload: unknown) => {
  const query = new URLSearchParams({ orchestrationProtocol: "2", wsTicket: await ticket() });
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`);
  return new Promise<{ success?: { threads?: unknown[] }; failure?: string; detail?: string }>(
    (resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer from port ${port}`)), 60_000);
      socket.onerror = () => reject(new Error(`cannot connect to port ${port}`));
      socket.onopen = () =>
        socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] }));
      socket.onmessage = (event) => {
        for (const message of [JSON.parse(String(event.data))].flat()) {
          if (message._tag !== "Exit" || message.requestId !== "1") continue;
          clearTimeout(timer);
          socket.close();
          if (message.exit._tag === "Success") {
            resolve({ success: message.exit.value });
            continue;
          }
          const cause = JSON.stringify(message.exit.cause);
          const error = /"_tag":"(OrchestrationV2\w+Error)","message":"([^"]*)"/.exec(cause);
          resolve({
            failure:
              cause.includes('"Die"') || error === null ? "defect" : `${error[1]}: ${error[2]}`,
            detail: cause.slice(0, process.argv.includes("--why") ? 1500 : 400),
          });
        }
      };
    },
  );
};

const DATES = [
  "2026-01-01T00:00:00.000Z",
  "2026-01-01T00:00:01.000Z",
  "2026-01-02T10:00:00.000Z",
  "2026-02-01T00:00:00.000Z",
  "2026-03-01T12:30:00.500Z",
];
const date = () => pick(DATES);
const RUN_STATUSES = [
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
];
const ITEM_STATUSES = [
  "pending",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
];
const TABLES = [
  "orchestration_v2_projection_threads",
  "orchestration_v2_projection_runs",
  "orchestration_v2_projection_run_attempts",
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_runtime_requests",
  "orchestration_v2_projection_provider_threads",
  "orchestration_v2_projection_provider_sessions",
  "orchestration_v2_projection_provider_session_bindings",
  "orchestration_v2_projection_plans",
  "orchestration_v2_projection_subagents",
  "orchestration_events",
  "projection_projects",
];
const ITEM_TYPES = [
  "error",
  "secret_request",
  "link_request",
  "run_interrupt_request",
  "command_execution",
  "dynamic_tool",
  "subagent",
  "compaction",
  "user_message",
  "file_change",
  "web_search",
];

/** One random world: a few families of threads with forks, runs and what hangs off them. */
const populate = (database: NodeSqlite.DatabaseSync, round: number) => {
  for (const table of TABLES) database.exec(`DELETE FROM ${table}`);
  const threadIds = Array.from({ length: 4 + Math.floor(random() * 8) }, (_, index) =>
    chance(0.05) ? ` t${round}-${index} ` : `t${round}-${index}`,
  );
  const roots = [(threadIds[0] as string).trim(), (threadIds[1] as string).trim(), "missing-root"];
  const runs: Array<{ threadId: string; runId: string; ordinal: number }> = [];
  const nodeIds = ["node-a", "node-b", "node-c"];
  const providerThreadIds = ["pt-1", "pt-2", "pt-3"];
  const instances = ["codex", "claude", "opencode"];
  for (const threadId of threadIds) {
    const count = Math.floor(random() * 5);
    for (let ordinal = 1; ordinal <= count; ordinal += 1) {
      runs.push({ threadId, runId: `${threadId.trim()}-r${ordinal}`, ordinal });
    }
  }
  const insertRun = database.prepare(
    `INSERT INTO orchestration_v2_projection_runs
       (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
     VALUES (?, ?, ?, 'codex', ?, ?, ?, ?)`,
  );
  const insertAttempt = database.prepare(
    `INSERT INTO orchestration_v2_projection_run_attempts
       (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
        provider_thread_id, status, payload_json)
     VALUES (?, ?, ?, 1, 'node-a', 'codex', 'pt-1', ?, '{}')`,
  );
  for (const [index, run] of runs.entries()) {
    insertRun.run(
      run.runId,
      run.threadId,
      run.ordinal,
      pick(RUN_STATUSES),
      date(),
      chance(0.6) ? date() : null,
      JSON.stringify({
        ...(chance(0.6) ? { startedAt: date() } : {}),
        ...(chance(0.3) ? { workStartedAt: date() } : {}),
        ...(chance(0.15) ? { queueHeld: true } : {}),
        ...(chance(0.8) ? { userMessageId: `m-${run.runId}` } : {}),
        rootNodeId: chance(0.9) ? pick(nodeIds) : null,
        ...(chance(0.15)
          ? {
              delegatedCompletion: {
                disposition: pick(["open", "closed"]),
                delivery: chance(0.7) ? { messageId: "x" } : {},
              },
            }
          : {}),
      }),
    );
    if (chance(0.15)) {
      insertAttempt.run(`a-${index}`, run.threadId, run.runId, pick(["cancelled", "completed"]));
    }
  }
  const insertThread = database.prepare(
    `INSERT INTO orchestration_v2_projection_threads
       (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, archived_at, deleted_at, payload_json, provider_instance_id,
        fork_run_ids_json)
     VALUES (?, 'p', 'T', 'codex', 'full-access', 'default', ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const [index, threadId] of threadIds.entries()) {
    const sample = structuredClone(pick(threadSamples));
    const id = threadId.trim();
    const archivedAt = chance(0.2) ? date() : null;
    const sources = runs.filter((run) => run.threadId !== threadId);
    const forkSource = chance(0.4) && sources.length > 0 ? pick(sources) : null;
    sample.id = id;
    sample.lineage = {
      ...(sample.lineage as JsonObject),
      rootThreadId: index < 2 ? id : pick(roots),
      ...(chance(0.1) ? { sideChat: true } : {}),
    };
    if (forkSource !== null) {
      sample.forkedFrom = {
        type: "run",
        threadId: forkSource.threadId.trim(),
        runId: forkSource.runId,
      };
    }
    sample.archivedAt = archivedAt;
    sample.createdAt = date();
    sample.updatedAt = date();
    sample.activeProviderThreadId = chance(0.5) ? pick(providerThreadIds) : null;
    sample.providerInstanceId = pick(instances);
    const forkRunIds =
      forkSource !== null && chance(0.5)
        ? JSON.stringify(
            runs
              .filter((run) => run.threadId === forkSource.threadId && chance(0.7))
              .map((run) => run.runId),
          )
        : null;
    insertThread.run(
      threadId,
      sample.createdAt as string,
      date(),
      archivedAt,
      chance(0.1) ? date() : null,
      chance(0.03) ? "{not json" : JSON.stringify(sample),
      sample.providerInstanceId as string,
      forkRunIds,
    );
  }
  const insertItem = database.prepare(
    `INSERT INTO orchestration_v2_projection_turn_items
       (turn_item_id, thread_id, run_id, node_id, provider_thread_id, ordinal, type, status,
        updated_at, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const subagentNodes: Array<{ threadId: string; nodeId: string; runId: string | null }> = [];
  for (let index = 0; index < threadIds.length * 8; index += 1) {
    const type = pick(ITEM_TYPES);
    const pool = itemsByType.get(type);
    if (!pool || pool.length === 0) continue;
    const item = structuredClone(pick(pool));
    const run = chance(0.85) && runs.length > 0 ? pick(runs) : null;
    const threadId = run?.threadId ?? pick(threadIds);
    item.id = `i-${round}-${index}`;
    item.threadId = threadId.trim();
    item.runId = run?.runId ?? null;
    item.nodeId = chance(0.9) ? pick(nodeIds) : null;
    if (type === "subagent" || type === "dynamic_tool" || type === "command_execution") {
      item.status = pick(ITEM_STATUSES);
    }
    if (type === "dynamic_tool" && chance(0.6)) {
      item.toolName = pick([
        "t3_thread_wait",
        "mcp__t5-code__delegate_task",
        "t5-code.t3_thread_wait",
        "other_tool",
      ]);
      if (chance(0.5)) item.input = { mode: pick(["wait", "start"]) };
    }
    if (type === "subagent") {
      item.origin = pick(["app_owned", "provider_native"]);
      if (item.nodeId !== null) {
        subagentNodes.push({ threadId, nodeId: item.nodeId as string, runId: run?.runId ?? null });
      }
    }
    item.updatedAt = date();
    if (chance(0.5)) item.startedAt = date();
    insertItem.run(
      item.id as string,
      threadId,
      run?.runId ?? null,
      item.nodeId as string | null,
      chance(0.5) ? pick(providerThreadIds) : null,
      index,
      type,
      String(item.status ?? "completed"),
      item.updatedAt as string,
      JSON.stringify(item),
    );
  }
  // Rare paths, made likely: a running run that only waits on threads or a delegate, and
  // usage-limit failures that may block the queue.
  const runningRuns = runs.filter(() => chance(0.3));
  for (const [index, run] of runningRuns.entries()) {
    database
      .prepare(`UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE run_id = ?`)
      .run(run.runId);
    const pool = itemsByType.get("dynamic_tool") ?? [];
    if (pool.length === 0) continue;
    const item = structuredClone(pick(pool));
    item.id = `wait-${round}-${index}`;
    item.threadId = run.threadId.trim();
    item.runId = run.runId;
    item.nodeId = "node-a";
    item.status = pick(["running", "waiting"]);
    item.toolName = pick([
      "t3_thread_wait",
      "mcp__t5-code__delegate_task",
      "t5code · t3_thread_wait completed",
    ]);
    item.input = { mode: pick(["wait", "wait", "start"]) };
    item.updatedAt = date();
    insertItem.run(
      item.id as string,
      run.threadId,
      run.runId,
      "node-a",
      null,
      1000 + index,
      "dynamic_tool",
      item.status as string,
      item.updatedAt as string,
      JSON.stringify(item),
    );
  }
  const errorPool = itemsByType.get("error") ?? [];
  for (const [index, run] of runs.filter(() => chance(0.3)).entries()) {
    if (errorPool.length === 0) break;
    database
      .prepare(
        `UPDATE orchestration_v2_projection_runs SET status = 'failed',
           payload_json = json_set(payload_json, '$.rootNodeId', 'node-a') WHERE run_id = ?`,
      )
      .run(run.runId);
    const item = structuredClone(pick(errorPool));
    item.id = `error-${round}-${index}`;
    item.threadId = run.threadId.trim();
    item.runId = run.runId;
    item.nodeId = "node-a";
    item.status = "failed";
    item.failure = {
      ...(item.failure as JsonObject),
      message: pick(["Rate limited", "boom"]),
      class: pick(["usage_limit", "usage_limit", "provider_error"]),
      ...(chance(0.5) ? { resetAt: date() } : {}),
    };
    item.updatedAt = date();
    insertItem.run(
      item.id as string,
      run.threadId,
      run.runId,
      "node-a",
      null,
      2000 + index,
      "error",
      "failed",
      item.updatedAt as string,
      JSON.stringify(item),
    );
  }
  const insertSubagent = database.prepare(
    `INSERT OR IGNORE INTO orchestration_v2_projection_subagents
       (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at,
        payload_json, completion_delivery_state)
     VALUES (?, ?, ?, 'node-a', 'codex', ?, ?, ?, '{}', ?)`,
  );
  for (const node of subagentNodes) {
    if (!chance(0.6)) continue;
    insertSubagent.run(
      node.nodeId,
      node.threadId,
      node.runId,
      pick(["app_owned", "provider_native"]),
      pick(["completed", "failed", "running"]),
      date(),
      pick(["claimed", "pending", "delivered", null]),
    );
  }
  const insertMessage = database.prepare(
    `INSERT OR IGNORE INTO orchestration_v2_projection_messages
       (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
  );
  const messages = [
    ...runs.map((run) => ({ id: `m-${run.runId}`, threadId: run.threadId, runId: run.runId })),
    ...threadIds.map((threadId) => ({ id: `extra-${threadId}`, threadId, runId: null })),
  ];
  for (const message of messages) {
    insertMessage.run(
      message.id,
      message.threadId,
      chance(0.5) ? message.runId : null,
      chance(0.8) ? "user" : "assistant",
      date(),
      chance(0.03) ? "not a date" : date(),
      JSON.stringify({
        text: chance(0.3) ? pick(["/compact", " /COMPACT ", "hello"]) : "hi",
        ...(chance(0.2) ? { attachments: chance(0.5) ? [] : [{}] } : {}),
        ...(chance(0.3) ? { idleCompaction: {} } : {}),
        createdBy: pick(["user", "agent"]),
        creationSource: pick(["server", "web"]),
        ...(chance(0.2) ? { scheduledTaskId: "s" } : {}),
        ...(chance(0.3)
          ? {
              notification: {
                outcome: pick(["updated", "finished"]),
                source: {
                  kind: pick(["background_task", "background_command", "command", "monitor", "x"]),
                  ...(chance(0.3) ? { work: "subagent" } : {}),
                },
              },
            }
          : {}),
      }),
    );
  }
  const insertRequest = database.prepare(
    `INSERT OR IGNORE INTO orchestration_v2_projection_runtime_requests
       (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
     VALUES (?, ?, 'node-a', ?, ?, ?, ?)`,
  );
  for (let index = 0; index < threadIds.length; index += 1) {
    const request = structuredClone(pick(requestSamples));
    request.id = `rq-${round}-${index}`;
    request.createdAt = date();
    insertRequest.run(
      request.id as string,
      pick(threadIds),
      String(request.kind),
      chance(0.7) ? "pending" : "resolved",
      request.createdAt as string,
      JSON.stringify(request),
    );
  }
  const insertProviderThread = database.prepare(
    `INSERT OR IGNORE INTO orchestration_v2_projection_provider_threads
       (provider_thread_id, thread_id, provider, status, updated_at, payload_json,
        provider_instance_id)
     VALUES (?, ?, 'codex', 'active', ?, ?, ?)`,
  );
  const insertSession = database.prepare(
    `INSERT INTO orchestration_v2_projection_provider_sessions
       (provider_session_id, thread_id, provider, status, updated_at, payload_json,
        provider_instance_id)
     VALUES (?, ?, 'codex', 'ready', ?, ?, ?)`,
  );
  const insertBinding = database.prepare(
    `INSERT INTO orchestration_v2_projection_provider_session_bindings
       (provider_session_id, thread_id) VALUES (?, ?)`,
  );
  const insertPlan = database.prepare(
    `INSERT INTO orchestration_v2_projection_plans
       (plan_id, thread_id, node_id, kind, status, payload_json)
     VALUES (?, ?, 'node-a', ?, ?, '{}')`,
  );
  for (const [index, threadId] of threadIds.entries()) {
    for (const providerThreadId of providerThreadIds) {
      if (!chance(0.4)) continue;
      const providerThread = structuredClone(pick(providerThreadSamples));
      providerThread.id = providerThreadId;
      providerThread.appThreadId = chance(0.9) ? threadId.trim() : null;
      if (chance(0.7)) providerThread.ownerNodeId = null;
      providerThread.providerInstanceId = pick(instances);
      providerThread.createdAt = date();
      if (chance(0.5)) providerThread.goal = pick(goals);
      insertProviderThread.run(
        `${providerThreadId}-${index}`,
        chance(0.9) ? threadId : "",
        date(),
        JSON.stringify(providerThread),
        providerThread.providerInstanceId as string,
      );
    }
    if (chance(0.5)) {
      const sessionId = `s-${round}-${index}`;
      insertSession.run(
        sessionId,
        threadId,
        date(),
        JSON.stringify(chance(0.6) ? { lastError: pick(["Rate limited", "boom", null]) } : {}),
        pick(instances),
      );
      insertBinding.run(sessionId, threadId);
    }
    if (chance(0.3)) {
      insertPlan.run(
        `plan-${round}-${index}`,
        threadId,
        pick(["proposed_plan", "todo"]),
        pick(["active", "done"]),
      );
    }
  }
  const insertEvent = database.prepare(
    `INSERT INTO orchestration_events
       (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind,
        payload_json, metadata_json, application_event_version)
     VALUES (?, ?, ?, 1, 'e', ?, 'user', '{}', '{}', ?)`,
  );
  const events = Math.floor(random() * 5);
  for (let index = 0; index < events; index += 1) {
    insertEvent.run(
      `e-${round}-${index}`,
      pick(["thread", "project"]),
      `s-${index}`,
      date(),
      pick([1, 2]),
    );
  }
  return threadIds;
};

let failures = 0;
const results = { calls: 0, shells: 0, rejected: 0 };
const coverage: Record<string, number> = {};
try {
  await waitUntil("the Node server", async () => {
    const response = await fetch(`http://127.0.0.1:${nodePort}/.well-known/t3/environment`);
    return response.ok;
  });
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
      '["orchestration:read"]',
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
  });
  children.push(rust);
  await new Promise<void>((resolve, reject) => {
    rust.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("listening on")) resolve();
    });
    rust.once("exit", (code) => reject(new Error(`t5-server exited with ${code}`)));
  });

  const archived = { calls: 0, failures: 0, projects: 0, identities: 0, threads: 0 };
  for (let round = 0; round < ROUNDS; round += 1) {
    const threadIds = populate(database, round);
    populateProjects(database, round);
    for (const threadId of [...threadIds.map((id) => id.trim()), "missing"]) {
      const payload = {
        threadId,
        ...(chance(0.5) ? { compactShell: chance(0.8) } : {}),
        ...(chance(0.5) ? { compactIds: chance(0.8) } : {}),
      };
      const fromNode = await call(nodePort, "orchestration.getThreadFamily", payload);
      const fromRust = await call(rustPort, "orchestration.getThreadFamily", payload);
      results.calls += 1;
      const brief = (answer: typeof fromNode) => JSON.stringify({ ...answer, detail: undefined });
      if (brief(fromNode) === brief(fromRust)) {
        if (fromNode.failure) results.rejected += 1;
        else results.shells += fromNode.success?.threads?.length ?? 0;
        // Compact answers leave defaults out; coverage reads the plain ones.
        const plain = !("compactShell" in payload) && !("compactIds" in payload);
        for (const shell of (plain ? (fromNode.success?.threads ?? []) : []) as JsonObject[]) {
          const note = (key: string, hit: boolean) => {
            if (hit) coverage[key] = (coverage[key] ?? 0) + 1;
          };
          note(`status:${shell.status}`, true);
          note(
            "pendingBackgroundTasks",
            ((shell.pendingBackgroundTasks ?? []) as Json[]).length > 0,
          );
          note("runningSubagentCount", "runningSubagentCount" in shell);
          note("pendingRuntimeRequest", shell.pendingRuntimeRequest !== null);
          note("userOnlyRequest", JSON.stringify(shell.pendingRuntimeRequest).includes("userOnly"));
          note("lastError", shell.lastError !== null);
          note("lastErrorClass", shell.lastErrorClass !== null);
          note("blockedOnThreadWait", shell.blockedOnThreadWait === true);
          note("activityRunStatus", shell.activityRunStatus !== null);
          note("stopRequested", shell.latestRunStopRequested === true);
          note("backgroundWake", shell.latestRunBackgroundWake === true);
          note("plan", shell.hasActionableProposedPlan === true);
          note("goal", shell.goal !== null);
          note("history", ((shell.providerInstanceHistory ?? []) as Json[]).length > 1);
          note(
            "visibleItemCount>itemCount",
            (shell.visibleItemCount as number) > (shell.itemCount as number),
          );
          note("itemCount", (shell.itemCount as number) > 0);
          note("latestUserMessageAt", shell.latestUserMessageAt !== null);
          note("archived", shell.archivedAt !== null);
          note("usageLimit", shell.lastErrorClass === "usage_limit");
          note("goal", shell.goal !== null);
          note("usageLimitResetAt", shell.usageLimitResetAt !== null);
        }
        continue;
      }
      failures += 1;
      if (failures <= 6) {
        const left = JSON.stringify(fromNode);
        const right = JSON.stringify(fromRust);
        let at = 0;
        while (at < left.length && left[at] === right[at]) at += 1;
        console.log(
          `round ${round} thread ${JSON.stringify(threadId)} differs at ${at}:\n  node ${left.slice(Math.max(0, at - 200), at + 300)}\n  rust ${right.slice(Math.max(0, at - 200), at + 300)}`,
        );
      }
    }
    for (let read = 0; read < 3; read += 1) {
      // The last read has no threads, so a broken thread row cannot hide the projects.
      if (read === 2) database.exec("DELETE FROM orchestration_v2_projection_threads");
      const payload = {
        ...(chance(0.5) ? { compactShell: chance(0.8) } : {}),
        ...(chance(0.5) ? { compactIds: chance(0.8) } : {}),
      };
      const tag = "orchestration.getArchivedShellSnapshot";
      // Both fill repository identities in the background: an answer counts once it holds.
      const settled = async (port: number) => {
        let answer = await call(port, tag, payload);
        for (let attempt = 0; attempt < 20; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 700));
          const again = await call(port, tag, payload);
          const same = JSON.stringify(again) === JSON.stringify(answer);
          answer = again;
          if (same && attempt > 0) break;
        }
        return answer;
      };
      const [fromNode, fromRust] = await Promise.all([settled(nodePort), settled(rustPort)]);
      archived.calls += 1;
      const brief = (answer: typeof fromNode) => JSON.stringify({ ...answer, detail: undefined });
      if (brief(fromNode) === brief(fromRust)) {
        const success = fromNode.success as
          | { projects?: Array<{ repositoryIdentity?: unknown }>; threads?: unknown[] }
          | undefined;
        archived.projects += success?.projects?.length ?? 0;
        archived.identities += (success?.projects ?? []).filter(
          (project) => project.repositoryIdentity != null,
        ).length;
        archived.threads += success?.threads?.length ?? 0;
        if (fromNode.failure) archived.failures += 1;
        if (fromNode.failure && read === 2 && process.argv.includes("--why")) {
          console.log(`round ${round} projects fail: ${fromNode.detail}`);
        }
        continue;
      }
      failures += 1;
      const left = JSON.stringify(fromNode);
      const right = JSON.stringify(fromRust);
      let at = 0;
      while (at < left.length && left[at] === right[at]) at += 1;
      console.log(
        `round ${round} archived snapshot differs at ${at}:\n  node ${left.slice(Math.max(0, at - 200), at + 300)}\n  rust ${right.slice(Math.max(0, at - 200), at + 300)}`,
      );
    }
  }
  console.log(
    `${archived.calls} getArchivedShellSnapshot calls (${archived.projects} projects, ${archived.identities} with an identity, ${archived.threads} threads, ${archived.failures} failures alike)`,
  );
  database.close();
} finally {
  for (const child of children) child.kill();
  // Windows holds the database a moment after the servers exit.
  setTimeout(() => {
    try {
      NodeFS.rmSync(baseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch {
      console.log(`left ${baseDir} behind`);
    }
  }, 1000);
}
console.log(
  `${results.calls - failures} of ${results.calls} getThreadFamily calls match (${results.shells} shells, ${results.rejected} failures alike)`,
);
console.log(
  Object.entries(coverage)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([key, count]) => `${key} ${count}`)
    .join(", "),
);
if (failures > 0) process.exitCode = 1;
