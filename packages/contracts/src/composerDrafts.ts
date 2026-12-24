// T5 Code: composer drafts the clients share through the server, so a prompt started on the
// computer can be finished and sent on the phone and the other way round.
import * as Schema from "effect/Schema";

/** A file uploaded to the server but not sent yet: any client can show it and send it. */
export const SyncedDraftAttachment = Schema.Struct({
  type: Schema.Literals(["image", "file"]),
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
});
export type SyncedDraftAttachment = typeof SyncedDraftAttachment.Type;

/**
 * One prompt being written. `key` is `thread:<threadId>` for a thread's composer, or
 * `draft:<draftId>` for a new thread not sent yet; `threadId` is the thread it is or becomes.
 */
export const SyncedComposerDraft = Schema.Struct({
  key: Schema.String,
  projectId: Schema.String,
  threadId: Schema.String,
  text: Schema.String,
  /** Left out by a write that does not change them, so the ones the server holds stay. */
  attachments: Schema.optional(Schema.Array(SyncedDraftAttachment)),
  /** Sent or thrown away: clients drop their copy. */
  cleared: Schema.optional(Schema.Boolean),
  /** What a new thread starts with, as the composer that wrote it had chosen. */
  modelSelection: Schema.optional(Schema.Unknown),
  runtimeMode: Schema.optional(Schema.String),
  interactionMode: Schema.optional(Schema.String),
  /** Set by the server: a newer write has a higher revision. */
  revision: Schema.optional(Schema.Number),
  /** Set by the server, in epoch milliseconds. */
  updatedAt: Schema.optional(Schema.Number),
});
export type SyncedComposerDraft = typeof SyncedComposerDraft.Type;

export const ComposerDraftsListResult = Schema.Struct({
  drafts: Schema.Array(SyncedComposerDraft),
});
export type ComposerDraftsListResult = typeof ComposerDraftsListResult.Type;

export const ComposerDraftsSetResult = Schema.Struct({
  draft: SyncedComposerDraft,
});
export type ComposerDraftsSetResult = typeof ComposerDraftsSetResult.Type;

/**
 * A Chats-tab conversation the clients share through the server. Messages stay opaque: each
 * client keeps its own fields (speed, model label). `deleted` marks one removed somewhere.
 */
export const SyncedPlainChat = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  targetKey: Schema.optional(Schema.NullOr(Schema.String)),
  messages: Schema.Array(Schema.Unknown),
  /** Set by the client that changed it, in epoch milliseconds: the newer one wins. */
  updatedAt: Schema.Number,
  deleted: Schema.optional(Schema.Boolean),
});
export type SyncedPlainChat = typeof SyncedPlainChat.Type;

export const PlainChatsListResult = Schema.Struct({ chats: Schema.Array(SyncedPlainChat) });
export type PlainChatsListResult = typeof PlainChatsListResult.Type;

export const PlainChatsSetResult = Schema.Struct({ chat: SyncedPlainChat });
export type PlainChatsSetResult = typeof PlainChatsSetResult.Type;
