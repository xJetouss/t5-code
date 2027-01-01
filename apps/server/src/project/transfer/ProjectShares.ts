import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import {
  PROJECT_SHARE_URL_PREFIX,
  ProjectTransferBaseline,
} from "@t3tools/contracts/projectTransfer";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";

const Share = Schema.Struct({
  key: Schema.NullOr(Schema.String),
  title: Schema.String,
  baselines: Schema.Record(Schema.String, ProjectTransferBaseline),
});
type Share = typeof Share.Type;
const SharesFile = Schema.fromJsonString(
  Schema.Struct({ shares: Schema.Record(Schema.String, Share) }),
);
const decodeShares = Schema.decodeUnknownEffect(SharesFile);
const encodeShares = Schema.encodeEffect(SharesFile);

/** Which projects here also live on another computer, by project folder. */
export class ProjectShares extends Context.Service<
  ProjectShares,
  {
    /** Marks a project without a Git remote, so its copies are grouped as one project. */
    readonly ensureKey: (
      workspaceRoot: string,
      title: string,
    ) => Effect.Effect<string, PlatformError.PlatformError>;
    readonly setKey: (
      workspaceRoot: string,
      title: string,
      key: string | null,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
    readonly identityFor: (workspaceRoot: string) => Effect.Effect<RepositoryIdentity | null>;
    readonly baseline: (
      workspaceRoot: string,
      peer: EnvironmentId,
    ) => Effect.Effect<ProjectTransferBaseline | null>;
    readonly setBaseline: (
      workspaceRoot: string,
      title: string,
      peer: EnvironmentId,
      baseline: ProjectTransferBaseline,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
  }
>()("t3/project/transfer/ProjectShares") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const filePath = path.join(config.stateDir, "project-shares.json");
  const lock = yield* Semaphore.make(1);

  const loaded = yield* fileSystem.readFileString(filePath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed('{"shares":{}}')),
    Effect.flatMap(decodeShares),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not read which projects are shared.", cause).pipe(
        Effect.as({ shares: {} as Readonly<Record<string, Share>> }),
      ),
    ),
  );
  const shares = new Map(Object.entries(loaded.shares));

  const write = (workspaceRoot: string, title: string, change: (share: Share) => Share) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const previous = shares.get(workspaceRoot) ?? { key: null, title, baselines: {} };
        const next = new Map(shares).set(workspaceRoot, change(previous));
        const contents = yield* encodeShares({ shares: Object.fromEntries(next) }).pipe(
          Effect.orDie,
        );
        yield* writeFileStringAtomically({ filePath, contents }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        shares.set(workspaceRoot, change(previous));
      }),
    );

  return ProjectShares.of({
    ensureKey: Effect.fn("ProjectShares.ensureKey")(function* (workspaceRoot, title) {
      const existing = shares.get(workspaceRoot)?.key;
      if (existing) return existing;
      const key = yield* random.uuidV4();
      yield* write(workspaceRoot, title, (share) => ({ ...share, key }));
      return key;
    }),
    setKey: Effect.fn("ProjectShares.setKey")(function* (workspaceRoot, title, key) {
      if (key === null && !shares.has(workspaceRoot)) return;
      yield* write(workspaceRoot, title, (share) => ({ ...share, key }));
    }),
    identityFor: Effect.fn("ProjectShares.identityFor")((workspaceRoot) =>
      Effect.sync(() => {
        const share = shares.get(workspaceRoot);
        if (!share?.key) return null;
        return {
          canonicalKey: `t5-share/${share.key}`,
          locator: {
            source: "git-remote",
            remoteName: "t5",
            remoteUrl: `${PROJECT_SHARE_URL_PREFIX}${share.key}`,
          },
          ...(share.title ? { displayName: share.title } : {}),
        };
      }),
    ),
    baseline: Effect.fn("ProjectShares.baseline")((workspaceRoot, peer) =>
      Effect.sync(() => shares.get(workspaceRoot)?.baselines[peer] ?? null),
    ),
    setBaseline: Effect.fn("ProjectShares.setBaseline")(
      function* (workspaceRoot, title, peer, baseline) {
        yield* write(workspaceRoot, title, (share) => ({
          ...share,
          baselines: { ...share.baselines, [peer]: baseline },
        }));
      },
    ),
  });
});

export const layer = Layer.effect(ProjectShares, make);
