import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import {
  PROJECT_TRANSFER_CHUNK_BYTES,
  ProjectTransferError,
  type ProjectTransferPackage,
} from "@t3tools/contracts/projectTransfer";
import { type M, msg, plural, part } from "gt-react";
import * as Schema from "effect/Schema";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironment } from "../state/environments";
import { sourceControlEnvironment } from "../state/sourceControl";
import { formatBytes } from "./formatBytes";
import { transferStep } from "./projectTransfer.logic";
import { newProjectId } from "./utils";

/** Both computers must run a T5 Code that can copy projects; T3 Code servers cannot. */
export function canTransferProjects(environmentId: EnvironmentId): boolean {
  return (
    readEnvironment(environmentId)?.serverConfig?.environment.capabilities.projectTransfer === true
  );
}

type Outcome = "copied" | "updated" | "current" | "newer-there" | "diverged";

interface TransferInput {
  readonly source: ScopedProjectRef;
  readonly target: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId | null };
}

const isTransferError = Schema.is(ProjectTransferError);

async function call<W, A, E>(command: AtomCommand<W, A, E>, input: W): Promise<A> {
  const result = await runAtomCommand(appAtomRegistry, command, input, { reportFailure: false });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

/** Carries the packed files from one computer to the other, reading ahead while it writes. */
async function carry(
  transfer: ProjectTransferPackage,
  from: EnvironmentId,
  to: EnvironmentId,
  onProgress: (done: number, total: number) => void,
) {
  const { transferId } = transfer;
  const chunks = transfer.parts.flatMap(({ bytes }, index) =>
    Array.from({ length: Math.ceil(bytes / PROJECT_TRANSFER_CHUNK_BYTES) }, (_, chunk) => ({
      part: index,
      offset: chunk * PROJECT_TRANSFER_CHUNK_BYTES,
    })),
  );
  const total = transfer.parts.reduce((sum, { bytes }) => sum + bytes, 0);
  const read = (index: number) => {
    const chunk = chunks[index];
    if (!chunk) return null;
    const data = call(sourceControlEnvironment.projectTransferRead, {
      environmentId: from,
      input: { transferId, ...chunk },
    });
    // Reported where it is awaited, which can be a write later.
    data.catch(() => {});
    return data;
  };
  let next = read(0);
  for (const [index, chunk] of chunks.entries()) {
    const data = (await next)?.data ?? "";
    next = read(index + 1);
    await call(sourceControlEnvironment.projectTransferWrite, {
      environmentId: to,
      input: { transferId, ...chunk, data },
    });
    onProgress(Math.min(total, (index + 1) * PROJECT_TRANSFER_CHUNK_BYTES), total);
  }
}

async function transferProject(
  { source, target }: TransferInput,
  onProgress: (done: number, total: number) => void,
): Promise<{ projectId: ProjectId; outcome: Outcome; skipped: ReadonlyArray<string> }> {
  const readState = (ref: ScopedProjectRef, peerEnvironmentId: EnvironmentId) =>
    call(sourceControlEnvironment.projectTransferState, {
      environmentId: ref.environmentId,
      input: { projectId: ref.projectId, peerEnvironmentId },
    });
  const existing = target.projectId;
  const states =
    existing === null
      ? null
      : await Promise.all([
          readState(source, target.environmentId),
          readState(
            { environmentId: target.environmentId, projectId: existing },
            source.environmentId,
          ),
        ]);
  const step = states ? transferStep(...states) : "create";
  if (existing !== null && step !== "update" && step !== "forward") {
    return {
      projectId: existing,
      outcome: step === "create" ? "current" : step,
      skipped: [],
    };
  }

  const have = states?.[1].parts.map((entry) => ({
    path: entry.path,
    tip: entry.tip,
    commits: entry.have,
  }));
  const packed = await call(sourceControlEnvironment.projectTransferPack, {
    environmentId: source.environmentId,
    input: { projectId: source.projectId, have: have ?? [] },
  });
  const discard = (environmentId: EnvironmentId) =>
    call(sourceControlEnvironment.projectTransferDiscard, {
      environmentId,
      input: { transferId: packed.transferId },
    }).catch(() => {});
  try {
    if (existing !== null && step === "forward" && !packed.includesHave) {
      return { projectId: existing, outcome: "diverged", skipped: [] };
    }
    await carry(packed, source.environmentId, target.environmentId, onProgress);
    const applied = await call(sourceControlEnvironment.projectTransferApply, {
      environmentId: target.environmentId,
      input: {
        package: packed,
        peerEnvironmentId: source.environmentId,
        target:
          existing === null || !states
            ? { kind: "create", projectId: newProjectId() }
            : {
                kind: "update",
                projectId: existing,
                fingerprint: states[1].fingerprint,
                forwardOnly: step === "forward",
              },
      },
    });
    // The other computer remembers too, so this one may miss it without harm.
    await call(sourceControlEnvironment.projectTransferRemember, {
      environmentId: source.environmentId,
      input: {
        projectId: source.projectId,
        peerEnvironmentId: target.environmentId,
        baseline: { own: packed.fingerprint, peer: applied.fingerprint },
      },
    }).catch(() => {});
    return {
      projectId: applied.projectId,
      outcome: existing === null ? "copied" : "updated",
      skipped: packed.skipped,
    };
  } catch (error) {
    if (isTransferError(error) && error.reason === "diverged" && existing !== null) {
      return { projectId: existing, outcome: "diverged", skipped: [] };
    }
    void discard(target.environmentId);
    throw error;
  } finally {
    void discard(source.environmentId);
  }
}

const running = new Map<string, Promise<ProjectId | null>>();

/**
 * Makes sure the other computer has the project as it is here, and returns the project there.
 * Null when it has none and none could be copied. Everything the user should know is in a toast.
 */
export function ensureProjectOnMachine(
  input: TransferInput & { readonly title: string; readonly machine: string },
  m: M,
): Promise<ProjectId | null> {
  const key = `${input.source.environmentId}:${input.source.projectId}:${input.target.environmentId}`;
  const already = running.get(key);
  if (already) return already;
  const run = runTransfer(input, m).finally(() => running.delete(key));
  running.set(key, run);
  return run;
}

async function runTransfer(
  input: TransferInput & { readonly title: string; readonly machine: string },
  m: M,
): Promise<ProjectId | null> {
  const { title: name, machine } = input;
  const create = input.target.projectId === null;
  let toast: string | undefined;
  const show = (options: Parameters<typeof stackedThreadToast>[0]) => {
    if (toast === undefined) toast = toastManager.add(stackedThreadToast(options));
    else toastManager.update(toast, stackedThreadToast(options));
  };
  const working = (description: string) =>
    show({
      type: "loading",
      title: create
        ? m(msg`Copying ${{ name }} to ${{ machine }}`)
        : m(msg`Updating ${{ name }} on ${{ machine }}`),
      description,
      timeout: 0,
      data: { hideCopyButton: true },
    });
  // A check that finds nothing to do is over before a toast would help.
  const timer = setTimeout(() => working(m(msg("Collecting files…"))), create ? 0 : 1_000);
  try {
    const { projectId, outcome, skipped } = await transferProject(input, (done, total) => {
      clearTimeout(timer);
      working(
        done < total
          ? m(msg`${{ done: formatBytes(done) }} of ${{ total: formatBytes(total) }}`)
          : m(msg("Unpacking files…")),
      );
    });
    clearTimeout(timer);
    const left =
      skipped.length === 0
        ? undefined
        : m(
            msg`${plural(
              { count: skipped.length },
              {
                one: part`${{ count: skipped.length }} item was`,
                other: part`${{ count: skipped.length }} items were`,
              },
            )} not copied: ${{ files: skipped.slice(0, 5).join(", ") }}`,
          );
    if (outcome === "copied" || outcome === "updated") {
      show({
        type: left ? "warning" : "success",
        title:
          outcome === "copied"
            ? m(msg`${{ name }} is now on ${{ machine }}`)
            : m(msg`${{ name }} is up to date on ${{ machine }}`),
        // Set even when empty: an update would keep the progress text.
        description: left ?? "",
        timeout: left ? 0 : 4_000,
        data: { hideCopyButton: true },
      });
    } else if (outcome === "diverged") {
      show({
        type: "warning",
        title: m(msg`${{ machine }} has its own changes in ${{ name }}`),
        description: m(
          msg(
            "Both computers have work the other one lacks, so nothing was overwritten. Commit and merge the changes to bring them together.",
          ),
        ),
        timeout: 0,
      });
    } else if (toast !== undefined) toastManager.close(toast);
    return projectId;
  } catch (error) {
    clearTimeout(timer);
    show({
      type: "error",
      title: create
        ? m(msg`Could not copy ${{ name }} to ${{ machine }}`)
        : m(msg`Could not update ${{ name }} on ${{ machine }}`),
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
      timeout: 0,
    });
    // An outdated copy is still a project to work in, and the toast says it is outdated.
    return input.target.projectId;
  }
}
