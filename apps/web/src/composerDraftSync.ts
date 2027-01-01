// T5 Code: shares composer prompts with the other clients of the primary environment (the phone)
// through the server's `composerDrafts` store. Files the phone attached show here too; what is
// attached here stays here.
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SyncedComposerDraft, SyncedDraftAttachment } from "@t3tools/contracts/composerDrafts";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { parseScopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";

import { DraftId, useComposerDraftStore } from "./composerDraftStore";

const POLL_MS = 2000;
const PUSH_DELAY_MS = 600;

interface LocalDraft {
  readonly key: string;
  readonly target: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly text: string;
  readonly attachmentIds: ReadonlySet<string>;
  readonly isDraftThread: boolean;
  readonly modelSelection?: ModelSelection | undefined;
  readonly runtimeMode?: string | undefined;
  readonly interactionMode?: string | undefined;
}

export interface ComposerDraftSyncPort {
  readonly list: () => Promise<ReadonlyArray<SyncedComposerDraft> | null>;
  readonly push: (draft: SyncedComposerDraft) => Promise<SyncedComposerDraft | null>;
  /** The bytes of a file another client attached; null when they can't be had. */
  readonly loadFile: (attachment: SyncedDraftAttachment) => Promise<File | null>;
}

interface Synced {
  readonly text: string;
  readonly revision: number;
  /** The other clients' files this prompt holds. */
  readonly attachments: ReadonlyArray<SyncedDraftAttachment>;
}

const NOTHING_SYNCED: Synced = { text: "", revision: 0, attachments: [] };

const attachmentIdsOf = (
  composer:
    | {
        readonly images: ReadonlyArray<{ readonly id: string }>;
        readonly files: ReadonlyArray<{ readonly id: string }>;
      }
    | undefined,
): ReadonlySet<string> =>
  new Set([...(composer?.images ?? []), ...(composer?.files ?? [])].map(({ id }) => id));

/** The prompts of this environment's threads and new-thread drafts, by sync key. */
function readLocalDrafts(environmentId: EnvironmentId): Map<string, LocalDraft> {
  const state = useComposerDraftStore.getState();
  const drafts = new Map<string, LocalDraft>();
  for (const [draftId, session] of Object.entries(state.draftThreadsByThreadKey)) {
    if (session.environmentId !== environmentId || session.promotedTo) continue;
    const composer = state.draftsByThreadKey[draftId];
    const provider = composer?.activeProvider;
    drafts.set(`draft:${draftId}`, {
      key: `draft:${draftId}`,
      target: draftId,
      projectId: session.projectId,
      threadId: session.threadId,
      text: composer?.prompt ?? "",
      attachmentIds: attachmentIdsOf(composer),
      isDraftThread: true,
      modelSelection: provider ? composer?.modelSelectionByProvider[provider] : undefined,
      runtimeMode: session.runtimeMode,
      interactionMode: session.interactionMode,
    });
  }
  for (const [threadKey, composer] of Object.entries(state.draftsByThreadKey)) {
    if (state.draftThreadsByThreadKey[threadKey]) continue;
    const ref = parseScopedThreadKey(threadKey);
    if (!ref || ref.environmentId !== environmentId) continue;
    drafts.set(`thread:${ref.threadId}`, {
      key: `thread:${ref.threadId}`,
      target: threadKey,
      projectId: "",
      threadId: ref.threadId,
      text: composer.prompt,
      attachmentIds: attachmentIdsOf(composer),
      isDraftThread: false,
    });
  }
  return drafts;
}

/**
 * Pushes local prompt changes and applies the others' newer ones. A key's last synced text tells
 * the two apart: local text that differs from it was typed here; a newer server revision of text
 * that differs from it was typed elsewhere. The last write wins. Attached files are told apart by
 * id and never lose to text typed at the same time.
 */
export function startComposerDraftSync(
  environmentId: EnvironmentId,
  port: ComposerDraftSyncPort,
): () => void {
  const synced = new Map<string, Synced>();
  /** Files on their way into a composer: not there yet, but not removed either. */
  const loading = new Set<string>();
  let stopped = false;
  let firstListDone = false;
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;

  const composerTarget = (key: string, draftTarget: string) =>
    key.startsWith("thread:")
      ? scopeThreadRef(environmentId, key.slice("thread:".length) as ThreadId)
      : DraftId.make(draftTarget);

  const addAttachment = async (
    key: string,
    target: ReturnType<typeof composerTarget>,
    attachment: SyncedDraftAttachment,
  ) => {
    const { id, name, mimeType, sizeBytes } = attachment;
    loading.add(id);
    // A picture needs its bytes for the preview; any other file is sent by its upload.
    const picture = attachment.type === "image" ? await port.loadFile(attachment) : null;
    loading.delete(id);
    if (stopped || !synced.get(key)?.attachments.some((wanted) => wanted.id === id)) return;
    const store = useComposerDraftStore.getState();
    if (picture) {
      const previewUrl = URL.createObjectURL(picture);
      store.addImages(
        target,
        [{ type: "image", id, name, mimeType, sizeBytes, previewUrl, file: picture }],
        { allowDuplicates: true },
      );
    } else {
      store.addFiles(
        target,
        [
          {
            type: "file",
            id,
            name,
            mimeType,
            sizeBytes,
            file: null,
            uploadedAttachmentId: id,
            uploadEnvironmentId: environmentId,
          },
        ],
        { allowDuplicates: true },
      );
    }
  };

  /** Puts the other clients' files into the composer, and takes out those removed there. */
  const applyAttachments = (
    remote: SyncedComposerDraft,
    before: ReadonlyArray<SyncedDraftAttachment>,
    mine: LocalDraft | undefined,
  ) => {
    // A new-thread draft that is gone here takes nothing more.
    if (!mine && !remote.key.startsWith("thread:")) return;
    const target = composerTarget(remote.key, mine?.target ?? "");
    const wanted = remote.attachments ?? [];
    for (const attachment of wanted) {
      if (mine?.attachmentIds.has(attachment.id) || loading.has(attachment.id)) continue;
      // Held before and gone now: removed here, which the next push tells the others.
      if (before.some((known) => known.id === attachment.id)) continue;
      void addAttachment(remote.key, target, attachment);
    }
    const store = useComposerDraftStore.getState();
    for (const { id, type } of before) {
      if (wanted.some((attachment) => attachment.id === id) || !mine?.attachmentIds.has(id)) {
        continue;
      }
      if (type === "image") store.removeImage(target, id);
      store.removeFile(target, id);
    }
  };

  const pushChanges = async () => {
    pushTimer = null;
    if (stopped || !firstListDone) return;
    const local = readLocalDrafts(environmentId);
    // A thread's composer that was emptied has no entry left.
    for (const [key, known] of synced) {
      if (!key.startsWith("thread:") || local.has(key)) continue;
      if (known.text === "" && known.attachments.length === 0) continue;
      local.set(key, {
        key,
        target: "",
        projectId: "",
        threadId: key.slice("thread:".length),
        text: "",
        attachmentIds: new Set(),
        isDraftThread: false,
      });
    }
    for (const draft of local.values()) {
      const known = synced.get(draft.key) ?? NOTHING_SYNCED;
      const attachments = known.attachments.filter(
        ({ id }) => draft.attachmentIds.has(id) || loading.has(id),
      );
      const removedFiles = attachments.length !== known.attachments.length;
      if (known.text === draft.text && !removedFiles) continue;
      synced.set(draft.key, { ...known, text: draft.text, attachments });
      const stored = await port.push({
        key: draft.key,
        projectId: draft.projectId,
        threadId: draft.threadId,
        text: draft.text,
        ...(removedFiles ? { attachments } : {}),
        ...(draft.modelSelection ? { modelSelection: draft.modelSelection } : {}),
        ...(draft.runtimeMode ? { runtimeMode: draft.runtimeMode } : {}),
        ...(draft.interactionMode ? { interactionMode: draft.interactionMode } : {}),
      });
      if (stopped) return;
      if (stored) {
        // The answer may name a file attached elsewhere meanwhile.
        const current = synced.get(draft.key)?.attachments ?? [];
        synced.set(draft.key, {
          text: stored.text,
          revision: stored.revision ?? 0,
          attachments: stored.attachments ?? [],
        });
        applyAttachments(stored, current, readLocalDrafts(environmentId).get(draft.key));
      }
    }
    // A new-thread draft that is gone here was sent or thrown away.
    for (const [key, known] of synced) {
      if (!key.startsWith("draft:") || local.has(key)) continue;
      if (known.text === "" && known.attachments.length === 0) continue;
      synced.set(key, { ...known, text: "", attachments: [] });
      const draftId = key.slice("draft:".length);
      void port.push({ key, projectId: "", threadId: draftId, text: "", cleared: true });
    }
  };

  const schedulePush = () => {
    if (stopped || pushTimer !== null) return;
    pushTimer = setTimeout(() => void pushChanges(), PUSH_DELAY_MS);
  };

  const applyRemote = (remote: SyncedComposerDraft, local: Map<string, LocalDraft>) => {
    const known = synced.get(remote.key);
    const revision = remote.revision ?? 0;
    if (known && revision <= known.revision) return;
    const mine = local.get(remote.key);
    synced.set(remote.key, {
      text: remote.text,
      revision,
      attachments: remote.attachments ?? [],
    });
    if (remote.cleared !== true) applyAttachments(remote, known?.attachments ?? [], mine);
    // Typed here since the last sync: the push that follows wins.
    if (mine && known && mine.text !== known.text) return;
    if (!firstListDone && mine && mine.text !== "" && remote.text === "") return;
    const store = useComposerDraftStore.getState();
    if (remote.key.startsWith("thread:")) {
      if ((mine?.text ?? "") === remote.text) return;
      store.setPrompt(composerTarget(remote.key, ""), remote.text);
      return;
    }
    if (!mine) return;
    if (remote.cleared === true) {
      store.clearDraftThread(DraftId.make(mine.target));
    } else if (mine.text !== remote.text) {
      store.setPrompt(DraftId.make(mine.target), remote.text);
    }
  };

  const poll = async () => {
    pollTimer = null;
    if (stopped) return;
    if (
      typeof document === "undefined" ||
      document.visibilityState === "visible" ||
      !firstListDone
    ) {
      const remote = await port.list();
      if (stopped) return;
      if (remote) {
        const local = readLocalDrafts(environmentId);
        for (const draft of remote) applyRemote(draft, local);
        // Local prompts the server does not hold yet go out with the first push.
        firstListDone = true;
        schedulePush();
      }
    }
    pollTimer = setTimeout(() => void poll(), POLL_MS);
  };

  const unsubscribe = useComposerDraftStore.subscribe(schedulePush);
  void poll();
  return () => {
    stopped = true;
    unsubscribe();
    if (pushTimer !== null) clearTimeout(pushTimer);
    if (pollTimer !== null) clearTimeout(pollTimer);
  };
}
