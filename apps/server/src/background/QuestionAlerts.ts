import type {
  BackgroundPolicySnapshot,
  QuestionAlert,
  QuestionAlerts,
} from "@t3tools/contracts/background";
import { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import type * as BackgroundPolicy from "./BackgroundPolicy.ts";

/** How long the computer must go unused before a question goes to the phone. */
export const AWAY_AFTER_SECONDS = 180;
const CHECK_INTERVAL = "15 seconds";
// The desktop app answers a sample request over a pipe, well within this.
const SAMPLE_WAIT = "2 seconds";

const decodeQuestions = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ questions: Schema.Array(OrchestrationV2UserInputQuestion) }),
  ),
);

/** Questions an agent waits on in threads the user still has, oldest first. */
export const pendingQuestions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly request_id: string;
    readonly thread_id: string;
    readonly title: string;
    readonly payload_json: string;
  }>`
    SELECT request.runtime_request_id AS request_id, request.thread_id, thread.title,
      item.payload_json
    FROM orchestration_v2_projection_runtime_requests AS request
    CROSS JOIN orchestration_v2_projection_threads AS thread
      ON thread.thread_id = request.thread_id
    CROSS JOIN orchestration_v2_projection_turn_items AS item
      ON item.node_id = request.node_id
      AND item.type = 'user_input_request'
      AND json_extract(item.payload_json, '$.requestId') = request.runtime_request_id
    WHERE request.status = 'pending' AND request.kind = 'user_input'
      AND json_extract(request.payload_json, '$.responseCapability.type') <> 'not_resumable'
      AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
      AND item.thread_id = request.thread_id
    ORDER BY request.created_at, request.runtime_request_id
  `;
  return yield* Effect.forEach(rows, (row) =>
    decodeQuestions(row.payload_json).pipe(
      Effect.map(({ questions }): QuestionAlert => ({
        requestId: RuntimeRequestId.make(row.request_id),
        threadId: ThreadId.make(row.thread_id),
        threadTitle: row.title,
        question: questions[0]?.question ?? "",
      })),
    ),
  );
});

/**
 * Whether nobody used the computer for a while. Without a desktop app there is no idle time to
 * read, so an app window someone is looking at stands in for it.
 */
export function isUserAway(
  snapshot: Pick<BackgroundPolicySnapshot, "hostPower" | "leases">,
): boolean {
  const { idleSeconds, stale } = snapshot.hostPower;
  if (!stale && idleSeconds !== null) return idleSeconds >= AWAY_AFTER_SECONDS;
  return !snapshot.leases.some(
    (lease) =>
      (lease.clientKind === "web" || lease.clientKind === "desktop-renderer") &&
      lease.visible &&
      (lease.focused || lease.recentlyInteracted),
  );
}

const sameAlerts = (left: QuestionAlerts, right: QuestionAlerts) =>
  left.alerts.length === right.alerts.length &&
  left.alerts.every((alert, index) => alert.requestId === right.alerts[index]?.requestId);

/**
 * What to show on a phone. A question is due once the user is away, and stays due until it is
 * answered, so coming back to the computer does not take it off the phone.
 */
export const streamQuestionAlerts = (
  policy: Pick<BackgroundPolicy.BackgroundPolicy["Service"], "snapshot" | "requestHostPowerSample">,
): Stream.Stream<QuestionAlerts, never, SqlClient.SqlClient> =>
  Stream.suspend(() => {
    let due: ReadonlySet<string> = new Set();
    let last: QuestionAlerts = { alerts: [] };
    const check = Effect.gen(function* () {
      const pending = yield* pendingQuestions;
      if (pending.some((question) => !due.has(question.requestId))) {
        yield* policy.requestHostPowerSample;
        yield* Effect.sleep(SAMPLE_WAIT);
        if (isUserAway(yield* policy.snapshot)) {
          due = new Set(pending.map((question) => question.requestId));
        }
      }
      last = { alerts: pending.filter((question) => due.has(question.requestId)) };
      return last;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to check for phone notifications", { cause }).pipe(
          Effect.map(() => last),
        ),
      ),
    );
    return Stream.fromEffect(check).pipe(
      Stream.concat(
        Stream.fromEffectRepeat(Effect.sleep(CHECK_INTERVAL).pipe(Effect.andThen(check))),
      ),
      Stream.changesWith(sameAlerts),
    );
  });
