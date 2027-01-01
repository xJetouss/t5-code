// oxlint-disable effecttsgo/node-builtin-import -- A small JSON file next to the server's state, read and written synchronously.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  ComposerDraftsListResult,
  ComposerDraftsSetResult,
  SyncedComposerDraft,
} from "@t3tools/contracts/composerDrafts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

const FILE_NAME = "t5-composer-drafts.json";
/** Cleared drafts stay this long, so a client that was away still learns they were sent. */
const CLEARED_KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_TEXT = 200_000;

interface Store {
  revision: number;
  drafts: Record<string, SyncedComposerDraft>;
}

let cache: { dir: string; store: Store } | null = null;

function load(stateDir: string): Store {
  if (cache?.dir === stateDir) return cache.store;
  let store: Store = { revision: 0, drafts: {} };
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(NodePath.join(stateDir, FILE_NAME), "utf8"));
    if (parsed && typeof parsed === "object" && typeof parsed.revision === "number") {
      store = { revision: parsed.revision, drafts: parsed.drafts ?? {} };
    }
  } catch {
    // No file yet, or a broken one: start empty.
  }
  cache = { dir: stateDir, store };
  return store;
}

function save(stateDir: string, store: Store): void {
  try {
    NodeFS.mkdirSync(stateDir, { recursive: true });
    const path = NodePath.join(stateDir, FILE_NAME);
    NodeFS.writeFileSync(`${path}.tmp`, JSON.stringify(store));
    NodeFS.renameSync(`${path}.tmp`, path);
  } catch {
    // Drafts still sync from memory until the server restarts.
  }
}

function prune(store: Store, now: number): void {
  for (const [key, draft] of Object.entries(store.drafts)) {
    if (
      (draft.cleared === true || (draft.text === "" && !draft.attachments?.length)) &&
      now - (draft.updatedAt ?? 0) > CLEARED_KEEP_MS
    ) {
      delete store.drafts[key];
    }
  }
}

const setup = (draft: SyncedComposerDraft): string =>
  JSON.stringify([draft.modelSelection, draft.runtimeMode, draft.interactionMode]);

const attachmentIds = (draft: SyncedComposerDraft): string =>
  (draft.attachments ?? []).map((attachment) => attachment.id).join("\n");

export const ComposerDrafts = {
  list: (stateDir: string): Effect.Effect<ComposerDraftsListResult> =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const store = load(stateDir);
      prune(store, now);
      return { drafts: Object.values(store.drafts) };
    }),
  set: (stateDir: string, input: SyncedComposerDraft): Effect.Effect<ComposerDraftsSetResult> =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const store = load(stateDir);
      const previous = store.drafts[input.key];
      const draft: SyncedComposerDraft = {
        ...previous,
        ...input,
        text: input.cleared === true ? "" : input.text.slice(0, MAX_TEXT),
        attachments:
          input.cleared === true ? [] : (input.attachments ?? previous?.attachments ?? []),
        revision: store.revision + 1,
        updatedAt: now,
      };
      // Rewriting the same prompt changes nothing, so polling clients see no new revision.
      if (
        previous &&
        previous.text === draft.text &&
        attachmentIds(previous) === attachmentIds(draft) &&
        setup(previous) === setup(draft) &&
        (previous.cleared === true) === (draft.cleared === true)
      ) {
        return { draft: previous };
      }
      store.revision += 1;
      store.drafts[input.key] = draft;
      save(stateDir, store);
      return { draft };
    }),
};
