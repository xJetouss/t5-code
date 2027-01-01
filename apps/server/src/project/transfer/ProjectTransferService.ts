// oxlint-disable effecttsgo/node-builtin-import -- synchronous hashes of short strings.
import * as NodeCrypto from "node:crypto";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_TRANSFER_CHUNK_BYTES,
  ProjectTransferError,
  type ProjectTransferBaseline,
  type ProjectTransferDiscardInput,
  type ProjectTransferPackage,
  type ProjectTransferPackInput,
  type ProjectTransferReadInput,
  type ProjectTransferReadResult,
  type ProjectTransferState,
  type ProjectTransferWriteInput,
} from "@t3tools/contracts/projectTransfer";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";
import * as ProjectShares from "./ProjectShares.ts";
import * as ProjectTransferGit from "./ProjectTransferGit.ts";

const MAX_TRANSFER_BYTES = 16 * 1024 * 1024 * 1024;
const MAX_FOLDER_ATTEMPTS = 100;

interface TransferProject {
  readonly workspaceRoot: string;
  readonly title: string;
}

interface AppliedProject {
  readonly workspaceRoot: string;
  readonly fingerprint: string;
}

/**
 * Copies a project between two computers. A client connected to both asks one to pack, carries the
 * bytes over, and asks the other to apply them, so the computers need no connection of their own.
 */
export class ProjectTransferService extends Context.Service<
  ProjectTransferService,
  {
    readonly state: (
      project: TransferProject,
      peer: EnvironmentId,
    ) => Effect.Effect<ProjectTransferState, ProjectTransferError>;
    readonly pack: (
      project: TransferProject,
      have: ProjectTransferPackInput["have"],
    ) => Effect.Effect<ProjectTransferPackage, ProjectTransferError>;
    readonly read: (
      input: ProjectTransferReadInput,
    ) => Effect.Effect<ProjectTransferReadResult, ProjectTransferError>;
    readonly write: (input: ProjectTransferWriteInput) => Effect.Effect<void, ProjectTransferError>;
    /** `onReady` creates the project; when it fails, the new folder is removed again. */
    readonly create: <E>(input: {
      readonly package: ProjectTransferPackage;
      readonly parentDirectory: string;
      readonly peer: EnvironmentId;
      readonly onReady: (workspaceRoot: string) => Effect.Effect<void, E>;
    }) => Effect.Effect<AppliedProject, ProjectTransferError | E>;
    readonly update: (input: {
      readonly package: ProjectTransferPackage;
      readonly project: TransferProject;
      readonly peer: EnvironmentId;
      readonly fingerprint: string;
      readonly forwardOnly: boolean;
    }) => Effect.Effect<AppliedProject, ProjectTransferError>;
    readonly remember: (
      project: TransferProject,
      peer: EnvironmentId,
      baseline: ProjectTransferBaseline,
    ) => Effect.Effect<void, ProjectTransferError>;
    readonly discard: (input: ProjectTransferDiscardInput) => Effect.Effect<void>;
  }
>()("t3/project/transfer/ProjectTransferService") {}

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const fingerprintOf = (states: ReadonlyArray<ProjectTransferGit.CheckoutState>) =>
  sha256(
    JSON.stringify(
      states
        .toSorted((left, right) => (left.path < right.path ? -1 : 1))
        .map(({ path, kind, branch, tip, tree }) => [path, kind, branch, tip, tree]),
    ),
  );

/** A name Windows accepts too, whichever computer the folder came from. */
export const portableFolderName = (name: string) =>
  name.replaceAll(/[<>:"/\\|?*\u0000-\u001f]/gu, "-").replace(/[. ]+$/u, "") || "project";

const isPartPath = (partPath: string) =>
  partPath === "" ||
  partPath
    .split("/")
    .every(
      (segment) => segment !== "" && segment !== "." && segment !== ".." && segment !== ".git",
    );

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const shares = yield* ProjectShares.ProjectShares;
  const git = yield* ProjectTransferGit.make;
  // Two copies at once could write the same repository.
  const lock = yield* Semaphore.make(1);
  const transfersRoot = path.join(config.stateDir, "project-transfers");
  // Whatever a stopped server left behind; nobody can continue those copies.
  yield* fileSystem
    .remove(transfersRoot, { recursive: true, force: true })
    .pipe(Effect.ignore({ log: true }));

  const io = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectTransferError({
            reason: "failed",
            ...(cause instanceof Error ? { detail: cause.message } : {}),
            cause,
          }),
      ),
    );
  const transferDirectory = (transferId: string) => path.join(transfersRoot, transferId);
  const partFile = (transferId: string, part: number) =>
    path.join(transferDirectory(transferId), `${part}.bundle`);
  const folderGitDir = (root: string) =>
    path.join(config.stateDir, "project-folders", `${sha256(root).slice(0, 24)}.git`);
  const discard = (transferId: string) =>
    fileSystem
      .remove(transferDirectory(transferId), { recursive: true, force: true })
      .pipe(Effect.ignore({ log: true }));

  /** The folder that travels: the repository around the project, or the project's own folder. */
  const rootOf = Effect.fnUntraced(function* (workspaceRoot: string) {
    const root = path.resolve(workspaceRoot);
    if (!(yield* io(fileSystem.exists(root)))) {
      return yield* new ProjectTransferError({ reason: "project-missing" });
    }
    const repository = yield* git.owningRepository(root);
    return repository ?? root;
  });

  const inspect = Effect.fnUntraced(function* (workspaceRoot: string) {
    const root = yield* rootOf(workspaceRoot);
    return { root, states: yield* git.inspectAll(root, folderGitDir(root)) };
  });

  const state: ProjectTransferService["Service"]["state"] = Effect.fn(
    "ProjectTransferService.state",
  )(function* (project, peer) {
    const { states } = yield* inspect(project.workspaceRoot);
    return {
      fingerprint: fingerprintOf(states),
      baseline: yield* shares.baseline(project.workspaceRoot, peer),
      parts: yield* Effect.forEach(states, (part) =>
        git.haveOf(part).pipe(
          Effect.map((have) => ({
            path: part.path,
            kind: part.kind,
            branch: part.branch,
            tip: part.tip,
            tree: part.tree,
            clean: part.clean,
            have,
          })),
        ),
      ),
    };
  });

  const pack: ProjectTransferService["Service"]["pack"] = Effect.fn("ProjectTransferService.pack")(
    function* (project, have) {
      const { root, states } = yield* inspect(project.workspaceRoot);
      const transferId = yield* io(random.uuidV4());
      yield* io(fileSystem.makeDirectory(transferDirectory(transferId), { recursive: true }));
      return yield* Effect.gen(function* () {
        const packed = yield* Effect.forEach(states, (part, index) =>
          git.pack(
            part,
            partFile(transferId, index),
            transferId,
            have.find((entry) => entry.path === part.path),
          ),
        );
        const bytes = packed.reduce((total, { part }) => total + part.bytes, 0);
        if (bytes > MAX_TRANSFER_BYTES) {
          return yield* new ProjectTransferError({ reason: "too-large" });
        }
        const main = states[0];
        const recognised = main?.kind === "git" && (yield* git.hasRemote(root));
        return {
          transferId,
          title: project.title,
          folderName: portableFolderName(path.basename(root)),
          subdirectory: path
            .relative(root, path.resolve(project.workspaceRoot))
            .split(path.sep)
            .join("/"),
          shareKey: recognised
            ? null
            : yield* io(shares.ensureKey(project.workspaceRoot, project.title)),
          fingerprint: fingerprintOf(states),
          parts: packed.map(({ part }) => part),
          includesHave: packed.every(({ includesHave }) => includesHave),
          skipped: states.flatMap(({ skipped }) => skipped),
        };
      }).pipe(Effect.onError(() => discard(transferId)));
    },
    lock.withPermits(1),
  );

  const read: ProjectTransferService["Service"]["read"] = Effect.fn("ProjectTransferService.read")(
    function* (input) {
      return yield* io(
        Effect.scoped(
          Effect.gen(function* () {
            const file = yield* fileSystem.open(partFile(input.transferId, input.part), {
              flag: "r",
            });
            const size = Number((yield* file.stat).size);
            const length = Math.max(0, Math.min(PROJECT_TRANSFER_CHUNK_BYTES, size - input.offset));
            const buffer = Buffer.alloc(length);
            yield* file.seek(BigInt(input.offset), "start");
            let filled = 0;
            while (filled < length) {
              const count = Number(yield* file.read(buffer.subarray(filled)));
              if (count === 0) break;
              filled += count;
            }
            return { data: buffer.subarray(0, filled).toString("base64") };
          }),
        ),
      );
    },
  );

  const write: ProjectTransferService["Service"]["write"] = Effect.fn(
    "ProjectTransferService.write",
  )(function* (input) {
    if (input.offset > MAX_TRANSFER_BYTES) {
      return yield* new ProjectTransferError({ reason: "too-large" });
    }
    yield* io(fileSystem.makeDirectory(transferDirectory(input.transferId), { recursive: true }));
    yield* io(
      Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fileSystem.open(partFile(input.transferId, input.part), {
            flag: input.offset === 0 ? "w" : "r+",
          });
          yield* file.seek(BigInt(input.offset), "start");
          yield* file.writeAll(Buffer.from(input.data, "base64"));
        }),
      ),
    );
  });

  const checkPackage = Effect.fnUntraced(function* (transfer: ProjectTransferPackage) {
    if (
      transfer.parts[0]?.path !== "" ||
      !transfer.parts.every((part) => isPartPath(part.path)) ||
      !isPartPath(transfer.subdirectory)
    ) {
      return yield* new ProjectTransferError({ reason: "failed", detail: "Invalid project copy." });
    }
    for (const [index, part] of transfer.parts.entries()) {
      const info = yield* io(fileSystem.stat(partFile(transfer.transferId, index)));
      if (Number(info.size) !== part.bytes) {
        return yield* new ProjectTransferError({
          reason: "failed",
          detail: "The project copy is incomplete. Try again.",
        });
      }
    }
  });

  const finish = Effect.fnUntraced(function* (
    transfer: ProjectTransferPackage,
    workspaceRoot: string,
    title: string,
    peer: EnvironmentId,
  ) {
    const fingerprint = fingerprintOf((yield* inspect(workspaceRoot)).states);
    yield* io(shares.setKey(workspaceRoot, title, transfer.shareKey));
    yield* io(
      shares.setBaseline(workspaceRoot, title, peer, {
        own: fingerprint,
        peer: transfer.fingerprint,
      }),
    );
    return { workspaceRoot, fingerprint };
  });

  const claimFolder = Effect.fnUntraced(function* (parentDirectory: string, folderName: string) {
    yield* io(fileSystem.makeDirectory(parentDirectory, { recursive: true }));
    for (let attempt = 1; attempt <= MAX_FOLDER_ATTEMPTS; attempt++) {
      const folder = path.join(
        parentDirectory,
        attempt === 1 ? folderName : `${folderName}-${attempt}`,
      );
      const claimed = yield* fileSystem.makeDirectory(folder).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.succeed(false),
        ),
        io,
      );
      if (claimed) return folder;
    }
    return yield* new ProjectTransferError({
      reason: "failed",
      detail: `There are too many folders named ${folderName} in ${parentDirectory}.`,
    });
  });

  const create: ProjectTransferService["Service"]["create"] = Effect.fn(
    "ProjectTransferService.create",
  )(
    function* (input) {
      yield* checkPackage(input.package);
      const folder = yield* claimFolder(
        path.resolve(input.parentDirectory),
        portableFolderName(input.package.folderName),
      );
      // Git answers with real paths, and the folder is looked up by that name later.
      const root = yield* fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));
      const workspaceRoot = path.join(root, ...input.package.subdirectory.split("/"));
      const undo = Effect.forEach([root, folderGitDir(root)], (created) =>
        fileSystem
          .remove(created, { recursive: true, force: true })
          .pipe(Effect.ignore({ log: true })),
      );
      return yield* Effect.gen(function* () {
        for (const [index, part] of input.package.parts.entries()) {
          yield* git.create(
            {
              path: part.path,
              root: path.join(root, ...part.path.split("/")),
              gitDir: part.kind === "folder" ? folderGitDir(root) : null,
            },
            part,
            partFile(input.package.transferId, index),
          );
        }
        yield* io(fileSystem.makeDirectory(workspaceRoot, { recursive: true }));
        const applied = yield* finish(
          input.package,
          workspaceRoot,
          input.package.title,
          input.peer,
        );
        yield* input.onReady(workspaceRoot);
        return applied;
      }).pipe(Effect.onError(() => undo));
    },
    (effect, input) =>
      effect.pipe(Effect.ensuring(discard(input.package.transferId)), lock.withPermits(1)),
  );

  const update: ProjectTransferService["Service"]["update"] = Effect.fn(
    "ProjectTransferService.update",
  )(
    function* (input) {
      yield* checkPackage(input.package);
      const { root, states } = yield* inspect(input.project.workspaceRoot);
      if (fingerprintOf(states) !== input.fingerprint) {
        return yield* new ProjectTransferError({ reason: "changed" });
      }
      // Every part is checked before the first one changes.
      const steps: Array<Effect.Effect<void, ProjectTransferError>> = [];
      for (const [index, part] of input.package.parts.entries()) {
        const bundle = partFile(input.package.transferId, index);
        const current = states.find((entry) => entry.path === part.path);
        if (current?.kind === part.kind) {
          steps.push(yield* git.planUpdate(current, part, bundle, input.forwardOnly));
          continue;
        }
        const partRoot = path.join(root, ...part.path.split("/"));
        const taken = yield* fileSystem.readDirectory(partRoot).pipe(
          Effect.map((entries) => entries.length > 0),
          Effect.orElseSucceed(() => false),
        );
        if (current || part.kind === "folder" || taken) {
          return yield* new ProjectTransferError({ reason: "diverged", detail: part.path });
        }
        steps.push(git.create({ path: part.path, root: partRoot, gitDir: null }, part, bundle));
      }
      yield* Effect.all(steps, { discard: true });
      return yield* finish(
        input.package,
        input.project.workspaceRoot,
        input.project.title,
        input.peer,
      );
    },
    (effect, input) =>
      effect.pipe(Effect.ensuring(discard(input.package.transferId)), lock.withPermits(1)),
  );

  return ProjectTransferService.of({
    state: Effect.fn("ProjectTransferService.state")((project, peer) =>
      state(project, peer).pipe(lock.withPermits(1)),
    ),
    pack,
    read,
    write,
    create,
    update,
    remember: Effect.fn("ProjectTransferService.remember")((project, peer, baseline) =>
      io(shares.setBaseline(project.workspaceRoot, project.title, peer, baseline)),
    ),
    discard: Effect.fn("ProjectTransferService.discard")(({ transferId }) => discard(transferId)),
  });
});

export const layer = Layer.effect(ProjectTransferService, make);
