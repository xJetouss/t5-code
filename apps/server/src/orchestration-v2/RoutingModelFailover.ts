// T5 Code: when a turn of a routing model fails, the next member takes it over from there.
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { routingModelOf } from "@t3tools/shared/autoMode";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { anotherModelMayHelp, noteRoutingFailure, routeModelSelection } from "./routingModels.ts";

export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const handle = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    if (event.type !== "run.updated" || event.payload.status !== "failed") return;
    const failed = event.payload;
    const routingId = routingModelOf(failed.modelSelection);
    if (routingId === undefined) return;
    const { thread, runs, turnItems } = yield* projections.getThreadRecords(
      event.threadId,
      ["runs", "turnItems"],
      { turnItemTypes: ["error"], turnItemRunId: failed.id },
    );
    const failure = latestRootProviderFailure(failed, turnItems);
    if (failure === null || !anotherModelMayHelp(failure)) return;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    noteRoutingFailure(failed.providerInstanceId, failure, now);
    // The task that delegated this work hears of the failure and decides itself.
    if (failed.delegatedTaskId !== undefined || thread.forkedFrom?.type === "node") return;

    const tried: Array<ModelSelection> = [];
    let source = failed;
    for (;;) {
      tried.push(source.modelSelection);
      const earlier = runs.find((run) => run.id === source.manualContinuationOfRunId);
      // A run the user resumed much later starts over; only one unbroken chain counts.
      if (earlier?.status !== "failed" || tried.length > runs.length) break;
      source = earlier;
    }
    const message = (yield* projections.getMessagesById(event.threadId, [
      source.userMessageId,
    ])).get(source.userMessageId);
    const settings = yield* serverSettings.getSettings;
    const available = new Set(yield* adapters.list());
    const modelSelection = routeModelSelection({
      settings,
      routingId,
      text: message?.text ?? "",
      usable: (instanceId) =>
        available.has(instanceId) &&
        !Orchestrator.instanceDisabledForProject(settings, thread.projectId, instanceId),
      tried,
      now,
    });
    if (modelSelection === null) return;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:routing-failover:${failed.id}`),
      messageId: MessageId.make(`message:routing-failover:${failed.id}`),
      threadId: event.threadId,
      manualContinuationOfRunId: failed.id,
      modelSelection,
      text: "",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const start = Effect.fn("RoutingModelFailover.start")(function* () {
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) =>
        handle(event).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("switching a failed routing model turn to the next model failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("routing model event stream failed", { cause }),
        ),
      ),
    );
  });

  return { start, handle };
});

export const layer = Layer.effectDiscard(make.pipe(Effect.flatMap((service) => service.start())));
