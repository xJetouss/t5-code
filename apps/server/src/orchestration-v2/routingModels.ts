// T5 Code: which member of a routing model runs a turn. APIs stay behind the routing model's own
// relay (usageRelay.ts); a coding agent such as Claude Code or OpenCode runs the turn itself.
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2ProviderFailure,
  WORKSPACE_MISSING_ERROR_CODE,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  AUTO_MODE_MODEL_ID,
  isApiProvider,
  routeTurn,
  routingModelMembers,
  routingModelOf,
} from "@t3tools/shared/autoMode";
import { classifyTask } from "@t3tools/shared/taskClassifier";

type RoutingSettings = Pick<ServerSettings, "autoMode" | "providerInstances">;

/** The model for a turn sent to a routing model, or null when nothing is left to try. */
export function routeModelSelection(input: {
  readonly settings: RoutingSettings;
  readonly routingId: ProviderInstanceId;
  readonly text: string;
  readonly usable: (instanceId: ProviderInstanceId) => boolean;
  readonly current?: ModelSelection | undefined;
  readonly tried?: ReadonlyArray<ModelSelection> | undefined;
  readonly now: number;
}): ModelSelection | null {
  const { settings, routingId, current } = input;
  return routeTurn({
    routingId,
    members: routingModelMembers(settings.autoMode, routingId).filter((member) =>
      input.usable(member.instanceId as ProviderInstanceId),
    ),
    isAgent: (member) => !isApiProvider(settings.providerInstances, member.instanceId),
    task: classifyTask(input.text),
    current: current && routingModelOf(current) === routingId ? current : undefined,
    tried: input.tried,
    coolingDown: (selection) => (failedUntil.get(selection.instanceId) ?? 0) > input.now,
  });
}

/** What a message sent to a routing model with no usable member runs on: the relay explains it. */
export const relaySelection = (routingId: ProviderInstanceId): ModelSelection => ({
  instanceId: routingId,
  model: AUTO_MODE_MODEL_ID,
});

const FAILURE_COOLDOWN_MS = 5 * 60_000;
/** Shared by every thread and kept in memory, as the relay does with its APIs. */
const failedUntil = new Map<string, number>();

/** Keeps new turns off a provider that just failed, until its limit resets when it said so. */
export function noteRoutingFailure(
  instanceId: ProviderInstanceId,
  failure: Pick<OrchestrationV2ProviderFailure, "class" | "resetAt">,
  now: number,
): void {
  const resetAt = failure.class === "usage_limit" ? Date.parse(failure.resetAt ?? "") : NaN;
  failedUntil.set(instanceId, resetAt > now ? resetAt : now + FAILURE_COOLDOWN_MS);
}

/** Whether another model could do better: a too long message or a missing folder fails anywhere. */
export function anotherModelMayHelp(
  failure: Pick<OrchestrationV2ProviderFailure, "class" | "code">,
): boolean {
  return failure.class !== "validation_error" && failure.code !== WORKSPACE_MISSING_ERROR_CODE;
}
