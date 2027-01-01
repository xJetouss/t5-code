import type { ProjectTransferState } from "@t3tools/contracts/projectTransfer";

export type TransferStep =
  /** Both computers have the same files. */
  | "current"
  /** Only the computer the thread starts from has new work. */
  | "update"
  /** The copies never met; moving the other one forward is safe if it has no work of its own. */
  | "forward"
  /** Only the computer the thread moves to has new work, so it is the one to continue from. */
  | "newer-there"
  /** Both have work the other lacks. */
  | "diverged";

/** Decides from what both computers had after their last copy which one is behind. */
export function transferStep(
  source: Pick<ProjectTransferState, "fingerprint" | "baseline">,
  target: Pick<ProjectTransferState, "fingerprint" | "baseline"> & {
    readonly parts: ReadonlyArray<Pick<ProjectTransferState["parts"][number], "clean">>;
  },
): TransferStep {
  if (source.fingerprint === target.fingerprint) return "current";
  // Either side can miss the last copy, when the connection dropped before it was noted.
  const met = [
    source.baseline,
    target.baseline && { own: target.baseline.peer, peer: target.baseline.own },
  ].flatMap((baseline) =>
    baseline
      ? [
          {
            sourceChanged: baseline.own !== source.fingerprint,
            targetChanged: baseline.peer !== target.fingerprint,
          },
        ]
      : [],
  );
  if (met.some(({ sourceChanged, targetChanged }) => !sourceChanged && !targetChanged))
    return "current";
  if (met.some(({ targetChanged }) => !targetChanged)) return "update";
  if (met.some(({ sourceChanged }) => !sourceChanged)) return "newer-there";
  return target.parts.every(({ clean }) => clean) ? "forward" : "diverged";
}
