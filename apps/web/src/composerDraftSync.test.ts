import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SyncedComposerDraft, SyncedDraftAttachment } from "@t3tools/contracts/composerDrafts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "./composerDraftStore";
import { startComposerDraftSync } from "./composerDraftSync";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const target = scopeThreadRef(environmentId, threadId);
const attachment: SyncedDraftAttachment = {
  type: "file",
  id: "pending-1",
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 5,
};
const picture: SyncedDraftAttachment = {
  type: "image",
  id: "pending-2",
  name: "cat.png",
  mimeType: "image/png",
  sizeBytes: 3,
};

/** The server's store, as `ComposerDrafts` keeps it. */
function fakeServer(initial: SyncedComposerDraft) {
  let draft = initial;
  const pushes: SyncedComposerDraft[] = [];
  return {
    pushes,
    write: (patch: Partial<SyncedComposerDraft>) => {
      draft = { ...draft, ...patch, revision: (draft.revision ?? 0) + 1 };
    },
    port: {
      list: async () => [draft],
      push: async (input: SyncedComposerDraft) => {
        pushes.push(input);
        draft = {
          ...draft,
          ...input,
          attachments: input.attachments ?? draft.attachments ?? [],
          revision: (draft.revision ?? 0) + 1,
        };
        return draft;
      },
      loadFile: async (wanted: SyncedDraftAttachment) =>
        new File(["cat"], wanted.name, { type: wanted.mimeType }),
    },
  };
}

const composer = () => useComposerDraftStore.getState().getComposerDraft(target);

describe("startComposerDraftSync", () => {
  let stop: (() => void) | undefined;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("document", { visibilityState: "visible" });
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  });
  afterEach(() => {
    stop?.();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const start = async (attachments: SyncedDraftAttachment[]) => {
    const server = fakeServer({
      key: `thread:${threadId}`,
      projectId: "",
      threadId,
      text: "look",
      attachments,
      revision: 1,
    });
    stop = startComposerDraftSync(environmentId, server.port);
    await vi.advanceTimersByTimeAsync(700);
    return server;
  };

  it("shows files another client attached, ready to send", async () => {
    const server = await start([attachment, picture]);
    expect(composer()?.prompt).toBe("look");
    expect(composer()?.files).toMatchObject([
      { id: "pending-1", uploadedAttachmentId: "pending-1", uploadEnvironmentId: environmentId },
    ]);
    expect(composer()?.images.map(({ id }) => id)).toEqual(["pending-2"]);
    expect(server.pushes).toEqual([]);
  });

  it("tells the others when a file is removed here", async () => {
    const server = await start([attachment, picture]);
    useComposerDraftStore.getState().removeFile(target, "pending-1");
    await vi.advanceTimersByTimeAsync(700);
    expect(server.pushes).toMatchObject([{ attachments: [{ id: "pending-2" }] }]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(composer()?.files).toEqual([]);
  });

  it("drops files removed or sent elsewhere", async () => {
    const server = await start([attachment, picture]);
    server.write({ text: "", attachments: [] });
    await vi.advanceTimersByTimeAsync(3000);
    expect(composer()?.files ?? []).toEqual([]);
    expect(composer()?.images ?? []).toEqual([]);
    expect(server.pushes).toEqual([]);
  });

  it("keeps a file attached elsewhere while text was typed here", async () => {
    const server = await start([]);
    server.write({ attachments: [attachment] });
    useComposerDraftStore.getState().setPrompt(target, "look here");
    await vi.advanceTimersByTimeAsync(3000);
    expect(composer()?.prompt).toBe("look here");
    expect(composer()?.files.map(({ id }) => id)).toEqual(["pending-1"]);
    expect(server.pushes.at(-1)).toMatchObject({ text: "look here" });
  });
});
