import type { BackgroundPolicySnapshot, ClientActivityLease } from "@t3tools/contracts/background";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as QuestionAlerts from "./QuestionAlerts.ts";

const at = "2026-09-01T00:00:00.000Z";

const snapshot = (
  idleSeconds: number | null,
  leases: ReadonlyArray<Partial<ClientActivityLease>> = [],
): BackgroundPolicySnapshot => ({
  hostPower: {
    source: "electron-main",
    idle: "unknown",
    idleSeconds,
    locked: "unknown",
    suspended: false,
    onBattery: "unknown",
    lowPowerMode: "unknown",
    thermalState: "unknown",
    stale: idleSeconds === null,
    updatedAt: DateTime.makeUnsafe(at),
  },
  leases: leases as ReadonlyArray<ClientActivityLease>,
  activeForegroundLeaseCount: 0,
  activeScopeKeys: [],
  shouldRunOpportunisticWork: false,
  updatedAt: DateTime.makeUnsafe(at),
});

const insertQuestion = Effect.fn("insertQuestion")(function* (
  id: string,
  options: { archived?: boolean; status?: string; kind?: string; capability?: string } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, archived_at, payload_json
    ) VALUES (${`thread-${id}`}, 'project-1', ${`Chat ${id}`}, 'codex', 'full-access', 'default',
      ${at}, ${at}, ${options.archived ? at : null}, '{}')
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_runtime_requests (
      runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json
    ) VALUES (${id}, ${`thread-${id}`}, ${`node-${id}`}, ${options.kind ?? "user_input"},
      ${options.status ?? "pending"}, ${at},
      ${JSON.stringify({ responseCapability: { type: options.capability ?? "live" } })})
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_items (
      turn_item_id, thread_id, node_id, ordinal, type, status, updated_at, payload_json
    ) VALUES (${`item-${id}`}, ${`thread-${id}`}, ${`node-${id}`}, 1, 'user_input_request',
      'waiting', ${at},
      ${JSON.stringify({
        requestId: id,
        questions: [{ id: "q", header: "Day", question: `Which day, ${id}?`, options: [] }],
      })})
  `;
});

it("counts the user as away after three unused minutes", () => {
  expect(QuestionAlerts.isUserAway(snapshot(179))).toBe(false);
  expect(QuestionAlerts.isUserAway(snapshot(180))).toBe(true);
});

it("goes by the open app windows when the computer reports no idle time", () => {
  const lease = { clientKind: "web", visible: true, focused: true } as const;
  expect(QuestionAlerts.isUserAway(snapshot(null))).toBe(true);
  expect(QuestionAlerts.isUserAway(snapshot(null, [lease]))).toBe(false);
  expect(QuestionAlerts.isUserAway(snapshot(null, [{ ...lease, visible: false }]))).toBe(true);
  expect(QuestionAlerts.isUserAway(snapshot(null, [{ ...lease, clientKind: "mobile" }]))).toBe(
    true,
  );
});

it.effect("reads only questions that can still be answered", () =>
  Effect.gen(function* () {
    yield* insertQuestion("open");
    yield* insertQuestion("answered", { status: "resolved" });
    yield* insertQuestion("approval", { kind: "command" });
    yield* insertQuestion("lost", { capability: "not_resumable" });
    yield* insertQuestion("archived", { archived: true });
    expect(yield* QuestionAlerts.pendingQuestions).toEqual([
      {
        requestId: "open",
        threadId: "thread-open",
        threadTitle: "Chat open",
        question: "Which day, open?",
      },
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a question is due once the user is away and stays due until it is answered", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    let idleSeconds = 10;
    let samples = 0;
    const received = yield* Queue.unbounded<ReadonlyArray<string>>();
    yield* QuestionAlerts.streamQuestionAlerts({
      snapshot: Effect.sync(() => snapshot(idleSeconds)),
      requestHostPowerSample: Effect.sync(() => {
        samples += 1;
      }),
    }).pipe(
      Stream.runForEach(({ alerts }) =>
        Queue.offer(
          received,
          alerts.map((alert) => alert.requestId),
        ),
      ),
      Effect.forkScoped,
    );
    expect(yield* Queue.take(received)).toEqual([]);
    yield* TestClock.adjust("60 seconds");
    // Nothing waits, so the desktop is left alone.
    expect(samples).toBe(0);

    yield* insertQuestion("one");
    yield* TestClock.adjust("40 seconds");
    expect(samples).toBeGreaterThan(0);
    expect(yield* Queue.size(received)).toBe(0);

    idleSeconds = 200;
    yield* TestClock.adjust("20 seconds");
    expect(yield* Queue.take(received)).toEqual(["one"]);

    idleSeconds = 0;
    yield* TestClock.adjust("60 seconds");
    expect(yield* Queue.size(received)).toBe(0);

    yield* sql`UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved'`;
    yield* TestClock.adjust("20 seconds");
    expect(yield* Queue.take(received)).toEqual([]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
