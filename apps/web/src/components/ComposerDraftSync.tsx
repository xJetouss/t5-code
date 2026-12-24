import { RegistryContext } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useContext, useEffect } from "react";

import { startComposerDraftSync } from "../composerDraftSync";
import { startPlainChatSync } from "./chats/plainChatSync";
import { usePrimaryEnvironmentId } from "../state/environments";
import { assetEnvironment } from "../state/assets";
import { serverEnvironment } from "../state/server";
import { readPreparedConnection } from "../state/session";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";

const QUIET = { reportFailure: false, reportDefect: false } as const;

/** T5 Code: keeps this environment's composer prompts in step with the phone's. */
export function ComposerDraftSync() {
  const environmentId = usePrimaryEnvironmentId();
  const registry = useContext(RegistryContext);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, { reportFailure: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server's shared drafts and pushes local prompt edits while mounted
  useEffect(() => {
    if (environmentId === null) return;
    return startComposerDraftSync(environmentId, {
      list: async () => {
        const result = await runAtomCommand(
          registry,
          serverEnvironment.composerDraftsList,
          { environmentId, input: {} },
          QUIET,
        );
        return result._tag === "Success" ? result.value.drafts : null;
      },
      push: async (draft) => {
        const result = await runAtomCommand(
          registry,
          serverEnvironment.composerDraftsSet,
          { environmentId, input: draft },
          QUIET,
        );
        return result._tag === "Success" ? result.value.draft : null;
      },
      loadFile: async (attachment) => {
        const connection = readPreparedConnection(environmentId);
        if (!connection) return null;
        try {
          const { prepareRevertedMessageAttachments } = await import("./ChatView.logic");
          const [file] = await prepareRevertedMessageAttachments({
            message: { attachments: [attachment] },
            environmentId,
            httpBaseUrl: connection.httpBaseUrl,
            createAssetUrl,
          });
          return file ?? null;
        } catch {
          return null;
        }
      },
    });
  }, [environmentId, registry, createAssetUrl]);
  return null;
}

/** T5 Code: keeps the Chats tab's saved conversations in step with the phone's. */
export function PlainChatSync() {
  const environmentId = usePrimaryEnvironmentId();
  const registry = useContext(RegistryContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server's shared chats and pushes local chat changes while mounted
  useEffect(() => {
    if (environmentId === null) return;
    return startPlainChatSync(
      {
        list: async () => {
          const result = await runAtomCommand(
            registry,
            serverEnvironment.plainChatsList,
            { environmentId, input: {} },
            QUIET,
          );
          return result._tag === "Success" ? result.value.chats : null;
        },
        push: async (chat) => {
          const result = await runAtomCommand(
            registry,
            serverEnvironment.plainChatsSet,
            { environmentId, input: chat },
            QUIET,
          );
          return result._tag === "Success" ? result.value.chat : null;
        },
      },
      () => Date.now(),
    );
  }, [environmentId, registry]);
  return null;
}
