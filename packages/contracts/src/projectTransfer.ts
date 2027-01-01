import * as Schema from "effect/Schema";

import { EnvironmentId, NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Raw bytes in one read or write; base64 makes the message a third larger. */
export const PROJECT_TRANSFER_CHUNK_BYTES = 1024 * 1024;

/** Commits a server names so the other one can leave out what both already have. */
export const PROJECT_TRANSFER_MAX_HAVE = 400;

const GitObjectId = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u));
export const ProjectTransferId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u),
);

/**
 * One checkout inside a project: the project folder itself (path ""), or a separate Git repository
 * below it, `/`-separated. A `folder` part is a folder without Git.
 */
export const ProjectTransferPartState = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(["git", "folder"]),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  tip: Schema.NullOr(GitObjectId),
  /** The Git tree of the files on disk, uncommitted work included. */
  tree: GitObjectId,
  /** No uncommitted work. Always false for a folder. */
  clean: Schema.Boolean,
  /** Commits this checkout holds, newest first. */
  have: Schema.Array(GitObjectId).check(Schema.isMaxLength(PROJECT_TRANSFER_MAX_HAVE)),
});
export type ProjectTransferPartState = typeof ProjectTransferPartState.Type;

/** What both computers had right after the last transfer between them. */
export const ProjectTransferBaseline = Schema.Struct({
  own: TrimmedNonEmptyString,
  peer: TrimmedNonEmptyString,
});
export type ProjectTransferBaseline = typeof ProjectTransferBaseline.Type;

export const ProjectTransferState = Schema.Struct({
  /** Changes whenever a file, commit or branch of the project does. */
  fingerprint: TrimmedNonEmptyString,
  parts: Schema.Array(ProjectTransferPartState),
  baseline: Schema.NullOr(ProjectTransferBaseline),
});
export type ProjectTransferState = typeof ProjectTransferState.Type;

export const ProjectTransferStateInput = Schema.Struct({
  projectId: ProjectId,
  peerEnvironmentId: EnvironmentId,
});
export type ProjectTransferStateInput = typeof ProjectTransferStateInput.Type;

export const ProjectTransferPart = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(["git", "folder"]),
  bytes: NonNegativeInt,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  tip: Schema.NullOr(GitObjectId),
  snapshot: GitObjectId,
  objectFormat: Schema.Literals(["sha1", "sha256"]),
  branches: Schema.Array(
    Schema.Struct({
      name: TrimmedNonEmptyString,
      commit: GitObjectId,
      upstream: Schema.optionalKey(
        Schema.Struct({ remote: TrimmedNonEmptyString, ref: TrimmedNonEmptyString }),
      ),
    }),
  ),
  /** Tags and remote-tracking branches, by full name. */
  refs: Schema.Array(Schema.Struct({ name: TrimmedNonEmptyString, commit: GitObjectId })),
  remotes: Schema.Array(Schema.Struct({ name: TrimmedNonEmptyString, url: TrimmedNonEmptyString })),
  /** The contents of `.git/shallow` in a shallow clone. */
  shallow: Schema.optionalKey(Schema.String),
});
export type ProjectTransferPart = typeof ProjectTransferPart.Type;

export const ProjectTransferPackage = Schema.Struct({
  transferId: ProjectTransferId,
  title: TrimmedNonEmptyString,
  folderName: TrimmedNonEmptyString,
  /** Where the project sits below its repository root, `/`-separated, or "". */
  subdirectory: Schema.String,
  /** Links the copies of a project that has no Git remote to be recognised by. */
  shareKey: Schema.NullOr(TrimmedNonEmptyString),
  fingerprint: TrimmedNonEmptyString,
  parts: Schema.Array(ProjectTransferPart),
  /** Every commit in `have` belongs to the history packed here. */
  includesHave: Schema.Boolean,
  /** Files too large to copy, relative to the project's root. */
  skipped: Schema.Array(Schema.String),
});
export type ProjectTransferPackage = typeof ProjectTransferPackage.Type;

export const ProjectTransferPackInput = Schema.Struct({
  projectId: ProjectId,
  have: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      tip: Schema.NullOr(GitObjectId),
      commits: Schema.Array(GitObjectId).check(Schema.isMaxLength(PROJECT_TRANSFER_MAX_HAVE)),
    }),
  ),
});
export type ProjectTransferPackInput = typeof ProjectTransferPackInput.Type;

export const ProjectTransferReadInput = Schema.Struct({
  transferId: ProjectTransferId,
  part: NonNegativeInt,
  offset: NonNegativeInt,
});
export type ProjectTransferReadInput = typeof ProjectTransferReadInput.Type;

export const ProjectTransferReadResult = Schema.Struct({ data: Schema.String });
export type ProjectTransferReadResult = typeof ProjectTransferReadResult.Type;

export const ProjectTransferWriteInput = Schema.Struct({
  transferId: ProjectTransferId,
  part: NonNegativeInt,
  offset: NonNegativeInt,
  data: Schema.String.check(Schema.isMaxLength(Math.ceil(PROJECT_TRANSFER_CHUNK_BYTES / 3) * 4)),
});
export type ProjectTransferWriteInput = typeof ProjectTransferWriteInput.Type;

export const ProjectTransferTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("create"), projectId: ProjectId }),
  Schema.Struct({
    kind: Schema.Literal("update"),
    projectId: ProjectId,
    /** The state the choice to update was made on; anything newer here is left alone. */
    fingerprint: TrimmedNonEmptyString,
    /** Only move branches forward, and keep files here that Git ignores. */
    forwardOnly: Schema.Boolean,
  }),
]);
export type ProjectTransferTarget = typeof ProjectTransferTarget.Type;

export const ProjectTransferApplyInput = Schema.Struct({
  package: ProjectTransferPackage,
  target: ProjectTransferTarget,
  peerEnvironmentId: EnvironmentId,
});
export type ProjectTransferApplyInput = typeof ProjectTransferApplyInput.Type;

export const ProjectTransferApplyResult = Schema.Struct({
  projectId: ProjectId,
  workspaceRoot: TrimmedNonEmptyString,
  fingerprint: TrimmedNonEmptyString,
});
export type ProjectTransferApplyResult = typeof ProjectTransferApplyResult.Type;

export const ProjectTransferRememberInput = Schema.Struct({
  projectId: ProjectId,
  peerEnvironmentId: EnvironmentId,
  baseline: ProjectTransferBaseline,
});
export type ProjectTransferRememberInput = typeof ProjectTransferRememberInput.Type;

export const ProjectTransferDiscardInput = Schema.Struct({ transferId: ProjectTransferId });
export type ProjectTransferDiscardInput = typeof ProjectTransferDiscardInput.Type;

export class ProjectTransferError extends Schema.TaggedError<ProjectTransferError>()(
  "ProjectTransferError",
  {
    reason: Schema.Literals([
      "project-missing",
      "git-missing",
      "too-large",
      "changed",
      "diverged",
      "in-use",
      "failed",
    ]),
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "project-missing":
        return "The project is no longer on this computer.";
      case "git-missing":
        return "Git isn't installed on this computer. Install Git, then try again.";
      case "too-large":
        return "The project is too large to copy.";
      case "changed":
        return "The project changed while it was being copied. Try again.";
      case "diverged":
        return `The two copies of the project have different work${this.detail ? ` on ${this.detail}` : ""}.`;
      case "in-use":
        return `The branch ${this.detail ?? ""} is open in another folder on this computer.`;
      case "failed":
        return this.detail ?? "Could not copy the project.";
    }
  }
}

/** A `t5-share:` remote names no repository; it only marks copies of one project. */
export const PROJECT_SHARE_URL_PREFIX = "t5-share:";

export const isProjectShareUrl = (url: string | null | undefined): boolean =>
  url?.startsWith(PROJECT_SHARE_URL_PREFIX) === true;
