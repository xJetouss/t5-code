import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderFailure,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as RoutingModelFailover from "./RoutingModelFailover.ts";

const routingId = ProviderInstanceId.make("t5_auto");
const claude = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-6" };
const openCode = { instanceId: ProviderInstanceId.make("opencode"), model: "some/model" };
const api = { instanceId: ProviderInstanceId.make("groq"), model: "llama-3.1-8b-instant" };
const relay = { instanceId: routingId, model: "auto" };

const adapter = (instanceId: ProviderInstanceId, driver: string) =>
  ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed to choose a model"),
  }) as ProviderAdapter.ProviderAdapter["Service"];

const settings = {
  autoMode: { members: [openCode, claude, api], models: [] },
  providerInstances: {
    [api.instanceId]: {
      driver: ProviderDriverKind.make("pi"),
      enabled: true,
      config: { customProviderBaseUrl: "https://api.example/v1" },
    },
  },
};
const layerDatabase = SqlitePersistence.layerMemory;
const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
  adapter(routingId, "pi"),
  adapter(claude.instanceId, "claudeAgent"),
  adapter(openCode.instanceId, "opencode"),
  adapter(api.instanceId, "pi"),
]);
const layerTest = Layer.mergeAll(
  layerDatabase,
  layerRegistry,
  ServerSettings.layerTest(settings),
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry({ name: "routing-models" }, layerRegistry, {
    databaseLayer: layerDatabase,
    runEffectWorker: false,
    settings,
  }),
);

const startThread = (threadId: ThreadId, text: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:routing-models"),
      title: "Routing",
      modelSelection: relay,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}`),
      messageId: MessageId.make(`message:${threadId}`),
      threadId,
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
  });

const runsOf = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.getThreadRecords(threadId, ["runs"]),
  ).pipe(Effect.map(({ runs }) => runs));

/** Fails the thread's newest run and lets the failover see it. */
const failNewestRun = (threadId: ThreadId, failure: OrchestrationV2ProviderFailure) =>
  Effect.gen(function* () {
    const failover = yield* RoutingModelFailover.make;
    const run = (yield* runsOf(threadId)).at(-1)!;
    const now = yield* DateTime.now;
    const failed: OrchestrationV2DomainEvent = {
      id: EventId.make(`failed:${run.id}`),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: { ...run, status: "failed", completedAt: now },
    };
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make(`error:${run.id}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`error:${run.id}`),
            type: "error",
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "failed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            failure,
          },
        },
        failed,
      ],
    });
    yield* failover.handle(failed);
  });

const failure = (
  failureClass: OrchestrationV2ProviderFailure["class"],
): OrchestrationV2ProviderFailure => ({
  class: failureClass,
  message: "Failed",
  code: null,
  retryable: null,
});

it.layer(layerTest)("routing models with coding agents", (it) => {
  it.effect("run a message on the fitting agent and move on when it fails", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:routing-failover");
      yield* startThread(threadId, "implement a function that parses dates");
      const first = (yield* runsOf(threadId))[0]!;
      assert.deepEqual(first.modelSelection, { ...claude, routedBy: routingId });
      assert.equal(first.providerInstanceId, claude.instanceId);

      yield* failNewestRun(threadId, failure("provider_error"));
      const [, second] = yield* runsOf(threadId);
      assert.deepEqual(second!.modelSelection, { ...openCode, routedBy: routingId });
      assert.equal(second!.manualContinuationOfRunId, first.id);

      yield* failNewestRun(threadId, failure("provider_error"));
      const [, , third] = yield* runsOf(threadId);
      assert.deepEqual(third!.modelSelection, relay);

      // Every member had its turn, so the last failure stays visible.
      yield* failNewestRun(threadId, failure("provider_error"));
      assert.lengthOf(yield* runsOf(threadId), 3);
    }),
  );

  it.effect("do not repeat a message that no model can take", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:routing-invalid");
      yield* startThread(threadId, "implement a function that parses dates");
      yield* failNewestRun(threadId, failure("validation_error"));
      assert.lengthOf(yield* runsOf(threadId), 1);
    }),
  );
});
