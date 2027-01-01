// oxlint-disable effecttsgo/node-builtin-import -- real repositories on disk, set up synchronously.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_TRANSFER_CHUNK_BYTES } from "@t3tools/contracts/projectTransfer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as ProjectShares from "./ProjectShares.ts";
import * as ProjectTransferService from "./ProjectTransferService.ts";

const linux = EnvironmentId.make("linux");
const windows = EnvironmentId.make("windows");

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@localhost",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trimEnd();

const put = (root: string, file: string, contents: string) => {
  const target = NodePath.join(root, file);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, contents);
};
const get = (root: string, file: string) => NodeFS.readFileSync(NodePath.join(root, file), "utf8");
const has = (root: string, file: string) => NodeFS.existsSync(NodePath.join(root, file));

/** One computer: its own T5 data folder and a folder for projects. */
const computer = (base: string, name: string) =>
  Effect.gen(function* () {
    const service = yield* ProjectTransferService.ProjectTransferService;
    const shares = yield* ProjectShares.ProjectShares;
    const projects = NodePath.join(base, name, "projects");
    NodeFS.mkdirSync(projects, { recursive: true });
    return { service, shares, projects };
  }).pipe(
    Effect.provide(
      ProjectTransferService.layer.pipe(
        Layer.provideMerge(ProjectShares.layer),
        Layer.provide(VcsProcess.layer),
        Layer.provide(ServerConfig.layerTest(base, NodePath.join(base, name, "data"))),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.fresh,
      ),
    ),
  );
type Computer = Effect.Success<ReturnType<typeof computer>>;

const project = (workspaceRoot: string) => ({ workspaceRoot, title: "App" });

const carry = Effect.fnUntraced(function* (
  from: Computer,
  to: Computer,
  root: string,
  have: Parameters<Computer["service"]["pack"]>[1] = [],
) {
  const transfer = yield* from.service.pack(project(root), have);
  for (const [part, { bytes }] of transfer.parts.entries()) {
    for (let offset = 0; offset < bytes; offset += PROJECT_TRANSFER_CHUNK_BYTES) {
      const { transferId } = transfer;
      const { data } = yield* from.service.read({ transferId, part, offset });
      yield* to.service.write({ transferId, part, offset, data });
    }
  }
  yield* from.service.discard(transfer);
  return transfer;
});

const copy = Effect.fnUntraced(function* (from: Computer, to: Computer, root: string) {
  const transfer = yield* carry(from, to, root);
  const applied = yield* to.service.create({
    package: transfer,
    parentDirectory: to.projects,
    peer: linux,
    onReady: () => Effect.void,
  });
  return { transfer, ...applied };
});

const update = Effect.fnUntraced(function* (
  from: Computer,
  to: Computer,
  fromRoot: string,
  toRoot: string,
  forwardOnly = false,
) {
  const state = yield* to.service.state(project(toRoot), linux);
  const transfer = yield* carry(
    from,
    to,
    fromRoot,
    state.parts.map(({ path, tip, have }) => ({ path, tip, commits: have })),
  );
  yield* to.service.update({
    package: transfer,
    project: project(toRoot),
    peer: linux,
    fingerprint: state.fingerprint,
    forwardOnly,
  });
  return { state, transfer };
});

const withComputers = <A, E>(
  test: (a: Computer, b: Computer, base: string) => Effect.Effect<A, E>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-transfer-"))),
    ),
    (base) =>
      Effect.gen(function* () {
        const a = yield* computer(base, "linux");
        const b = yield* computer(base, "windows");
        return yield* test(a, b, base);
      }),
    (base) => Effect.sync(() => NodeFS.rmSync(base, { recursive: true, force: true })),
  );

const repository = (computer: Computer) => {
  const root = NodePath.join(computer.projects, "app");
  NodeFS.mkdirSync(root);
  git(root, "init", "-q");
  put(root, ".gitignore", ".env\nnode_modules/\n");
  put(root, "a.txt", "one\n");
  put(root, "gone.txt", "old\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "first");
  git(root, "branch", "feature");
  git(root, "tag", "v1");
  return root;
};

describe("ProjectTransferService", () => {
  it.live("copies history, uncommitted work and env files of a project without a remote", () =>
    withComputers((a, b) =>
      Effect.gen(function* () {
        const root = repository(a);
        put(root, "a.txt", "two\n");
        put(root, "new.txt", "new\n");
        put(root, ".env", "KEY=1\n");
        put(root, "node_modules/x/index.js", "x\n");
        NodeFS.rmSync(NodePath.join(root, "gone.txt"));
        const statusBefore = git(root, "status", "--porcelain");

        const copied = yield* copy(a, b, root);
        const there = copied.workspaceRoot;
        expect(there).toBe(NodePath.join(b.projects, "app"));
        expect(git(there, "log", "--format=%H", "main", "feature", "v1")).toBe(
          git(root, "log", "--format=%H", "main", "feature", "v1"),
        );
        expect(git(there, "symbolic-ref", "--short", "HEAD")).toBe("main");
        expect(git(there, "status", "--porcelain")).toBe(statusBefore);
        expect(git(root, "status", "--porcelain")).toBe(statusBefore);
        expect(get(there, "a.txt")).toBe("two\n");
        expect(get(there, "new.txt")).toBe("new\n");
        expect(get(there, ".env")).toBe("KEY=1\n");
        expect(has(there, "gone.txt")).toBe(false);
        expect(has(there, "node_modules")).toBe(false);
        expect(git(root, "for-each-ref", "refs/t5")).toBe("");

        const identity = yield* a.shares.identityFor(root);
        expect(identity?.canonicalKey).toMatch(/^t5-share\//u);
        expect(yield* b.shares.identityFor(there)).toEqual(identity);
      }),
    ),
  );

  it.live("brings a copy up to date and keeps newer work on either side", () =>
    withComputers((a, b) =>
      Effect.gen(function* () {
        const root = repository(a);
        put(root, "draft.txt", "draft\n");
        const { workspaceRoot: there, transfer, fingerprint } = yield* copy(a, b, root);
        yield* a.service.remember(project(root), windows, {
          own: transfer.fingerprint,
          peer: fingerprint,
        });
        const same = yield* a.service.state(project(root), windows);
        expect(same.baseline?.own).toBe(same.fingerprint);
        const sameThere = yield* b.service.state(project(there), linux);
        expect(sameThere.baseline).toEqual({
          own: sameThere.fingerprint,
          peer: same.fingerprint,
        });

        NodeFS.rmSync(NodePath.join(root, "draft.txt"));
        put(root, "a.txt", "three\n");
        git(root, "commit", "-qam", "second");
        put(root, "b.txt", "b\n");
        const second = yield* update(a, b, root, there);
        expect(second.transfer.includesHave).toBe(true);
        expect(git(there, "rev-parse", "main")).toBe(git(root, "rev-parse", "main"));
        expect(git(there, "status", "--porcelain")).toBe("?? b.txt");
        expect(has(there, "draft.txt")).toBe(false);

        // Rewritten there, untouched here: the new history replaces the old one.
        git(root, "commit", "-q", "--amend", "-m", "second again");
        yield* update(a, b, root, there);
        expect(git(there, "log", "-1", "--format=%s")).toBe("second again");

        // A switch to another branch follows too.
        git(root, "checkout", "-q", "-b", "topic");
        yield* update(a, b, root, there);
        expect(git(there, "symbolic-ref", "--short", "HEAD")).toBe("topic");

        const before = yield* b.service.state(project(there), linux);
        put(there, "a.txt", "work here\n");
        const stale = yield* carry(a, b, root);
        const refused = yield* b.service
          .update({
            package: stale,
            project: project(there),
            peer: linux,
            fingerprint: before.fingerprint,
            forwardOnly: false,
          })
          .pipe(Effect.flip);
        expect(refused.reason).toBe("changed");
        expect(get(there, "a.txt")).toBe("work here\n");
      }),
    ),
  );

  it.live("only moves forward when the copies never met", () =>
    withComputers((a, b) =>
      Effect.gen(function* () {
        const root = repository(a);
        const there = NodePath.join(b.projects, "app");
        git(b.projects, "clone", "-q", root, "app");
        put(there, ".env", "MINE=1\n");
        put(root, ".env", "KEY=1\n");
        put(root, "a.txt", "two\n");
        git(root, "commit", "-qam", "second");
        yield* update(a, b, root, there, true);
        expect(get(there, "a.txt")).toBe("two\n");
        expect(get(there, ".env")).toBe("MINE=1\n");
        expect(git(there, "status", "--porcelain")).toBe("");

        put(there, "c.txt", "c\n");
        git(there, "add", "-A");
        git(there, "commit", "-qm", "work there");
        const tip = git(there, "rev-parse", "HEAD");
        put(root, "a.txt", "three\n");
        git(root, "commit", "-qam", "third");
        const refused = yield* update(a, b, root, there, true).pipe(Effect.flip);
        expect(refused.reason).toBe("diverged");
        expect(git(there, "rev-parse", "HEAD")).toBe(tip);
      }),
    ),
  );

  it.live("copies a plain folder with the repositories inside it", () =>
    withComputers((a, b) =>
      Effect.gen(function* () {
        const root = NodePath.join(a.projects, "work space");
        put(root, "notes.md", "notes\n");
        put(root, "node_modules/x.js", "x\n");
        NodeFS.mkdirSync(NodePath.join(root, "src"));
        git(NodePath.join(root, "src"), "init", "-q");
        put(root, "src/main.ts", "main\n");
        git(NodePath.join(root, "src"), "add", "-A");
        git(NodePath.join(root, "src"), "commit", "-qm", "first");
        put(root, "src/open.ts", "open\n");

        const { workspaceRoot: there } = yield* copy(a, b, root);
        expect(get(there, "notes.md")).toBe("notes\n");
        expect(has(there, ".git")).toBe(false);
        expect(has(there, "node_modules")).toBe(false);
        expect(git(NodePath.join(there, "src"), "status", "--porcelain")).toBe("?? open.ts");

        put(root, "notes.md", "notes 2\n");
        put(root, "src/main.ts", "main 2\n");
        yield* update(a, b, root, there);
        expect(get(there, "notes.md")).toBe("notes 2\n");
        expect(get(there, "src/main.ts")).toBe("main 2\n");
      }),
    ),
  );

  it.live("handles a shallow clone, an empty repository and a project in a subfolder", () =>
    withComputers((a, b, base) =>
      Effect.gen(function* () {
        const origin = repository(a);
        put(origin, "packages/web/index.ts", "web\n");
        git(origin, "add", "-A");
        git(origin, "commit", "-qm", "second");
        const shallow = NodePath.join(base, "shallow");
        git(base, "clone", "-q", "--depth=1", `file://${origin}`, shallow);
        const copied = yield* copy(a, b, NodePath.join(shallow, "packages", "web"));
        expect(copied.transfer.shareKey).toBeNull();
        expect(copied.workspaceRoot).toBe(NodePath.join(b.projects, "shallow", "packages", "web"));
        expect(get(copied.workspaceRoot, "index.ts")).toBe("web\n");
        const there = NodePath.join(b.projects, "shallow");
        expect(git(there, "status", "--porcelain")).toBe("");
        expect(git(there, "remote", "get-url", "origin")).toBe(`file://${origin}`);
        expect(git(there, "rev-parse", "--abbrev-ref", "main@{upstream}")).toBe("origin/main");
        git(there, "fsck");

        const empty = NodePath.join(base, "empty");
        NodeFS.mkdirSync(empty);
        git(empty, "init", "-q");
        put(empty, "start.txt", "start\n");
        const copiedEmpty = yield* copy(a, b, empty);
        expect(git(copiedEmpty.workspaceRoot, "status", "--porcelain")).toBe("?? start.txt");
      }),
    ),
  );

  it.live("removes the new folder when the project cannot be created", () =>
    withComputers((a, b) =>
      Effect.gen(function* () {
        const transfer = yield* carry(a, b, repository(a));
        const error = yield* b.service
          .create({
            package: transfer,
            parentDirectory: b.projects,
            peer: linux,
            onReady: () => Effect.fail("no" as const),
          })
          .pipe(Effect.flip);
        expect(error).toBe("no");
        expect(NodeFS.readdirSync(b.projects)).toEqual([]);
      }),
    ),
  );
});
