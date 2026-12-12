//! The shell snapshot's SQL (`ProjectionStore.ts`: `selectShellThreadRows` and the queries
//! `readShellSnapshotRows` runs), with the same fragments and index hints.

/// `IDLE_COMPACTION_TEXT` in `packages/contracts/src/orchestrationV2.ts`.
const IDLE_COMPACTION_TEXT: &str = "/compact";

/// `isIdleCompactionMessage`.
fn idle_compaction_message(alias: &str) -> String {
    format!(
        "(
        {alias}.role = 'user'
        AND lower(trim(json_extract({alias}.payload_json, '$.text'),
          char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195,
            8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)
        )) = '{IDLE_COMPACTION_TEXT}'
        AND coalesce(json_array_length({alias}.payload_json, '$.attachments'), 0) = 0
        AND (
          json_extract({alias}.payload_json, '$.idleCompaction') IS NOT NULL
          OR (
            json_extract({alias}.payload_json, '$.createdBy') = 'agent'
            AND json_extract({alias}.payload_json, '$.creationSource') = 'server'
          )
        )
      )"
    )
}

/// `isSilentShellRun`.
fn silent_run(run: &str) -> String {
    let prompt = idle_compaction_message("prompt");
    format!(
        "(
        {run}.status <> 'failed'
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages prompt
          WHERE prompt.message_id = json_extract({run}.payload_json, '$.userMessageId')
            AND {prompt}
        ) AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items compaction
          WHERE compaction.thread_id = {run}.thread_id AND compaction.run_id = {run}.run_id
            AND compaction.type = 'compaction'
            AND compaction.status = 'failed'
        )
      )"
    )
}

/// `presentedShellRunId`: the newest run not held or outlived before it started.
fn presented_run_id(thread_id: &str) -> String {
    let earlier = silent_run("earlier");
    let candidate = silent_run("candidate");
    format!(
        "(
      SELECT candidate.run_id
      FROM orchestration_v2_projection_runs candidate
      WHERE candidate.thread_id = {thread_id}
        AND NOT (
          candidate.status = 'queued'
          AND json_extract(candidate.payload_json, '$.queueHeld') IS 1
        )
        AND NOT (
          candidate.status = 'cancelled'
          AND json_extract(candidate.payload_json, '$.startedAt') IS NULL
          AND candidate.completed_at IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs earlier
            WHERE earlier.thread_id = candidate.thread_id
              AND earlier.ordinal < candidate.ordinal
              AND earlier.status <> 'queued'
              AND NOT {earlier}
              AND (
                earlier.completed_at IS NULL
                OR julianday(earlier.completed_at) >= julianday(candidate.completed_at)
              )
          )
        )
        AND NOT {candidate}
      ORDER BY candidate.ordinal DESC, candidate.run_id DESC
      LIMIT 1
    )"
    )
}

/// `isBackgroundWakeShellRun`.
fn background_wake_run(run: &str) -> String {
    format!(
        "EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages wake
        WHERE wake.message_id = json_extract({run}.payload_json, '$.userMessageId')
          AND json_extract(wake.payload_json, '$.notification.source.kind')
            IN ('background_task', 'background_command', 'command', 'monitor')
          AND json_extract(wake.payload_json, '$.notification.source.work') IS NULL
          AND json_extract(wake.payload_json, '$.notification.outcome') = 'updated'
          AND json_extract(wake.payload_json, '$.delegatedCompletion') IS NULL
      ) AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages steer
        WHERE steer.run_id = {run}.run_id
          AND json_extract(steer.payload_json, '$.createdBy') = 'user'
      )"
    )
}

/// Where a shell read looks; `None` reads both.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Location {
    Active,
    Archive,
}

/// `ShellSnapshotOptions` plus the store's own `includeDeleted`.
#[derive(Clone, Default, Debug)]
pub struct ShellOptions {
    pub location: Option<Location>,
    pub project_id: Option<String>,
    pub unsettled_only: bool,
    pub family_of: Option<String>,
    pub worktree_path: Option<String>,
    pub thread_ids: Option<Vec<String>>,
}

/// `selectShellThreadRows(undefined, options)`: the SQL and its named parameters.
pub fn thread_rows(
    options: &ShellOptions,
    include_deleted: bool,
) -> (String, Vec<(&'static str, String)>) {
    let silent_r = silent_run("r");
    let silent_later = silent_run("later");
    let idle_message = idle_compaction_message("message");
    let wake_presented = background_wake_run("presented");
    let wake_blocked = background_wake_run("blocked");
    let presented = presented_run_id("t.thread_id");
    let mut parameters = Vec::new();
    let mut filters = String::from(if include_deleted {
        "1 = 1"
    } else {
        "t.deleted_at IS NULL"
    });
    if let Some(project_id) = &options.project_id {
        filters.push_str(" AND t.project_id = :project_id");
        parameters.push((":project_id", project_id.clone()));
    }
    match options.location {
        Some(Location::Active) => filters.push_str(" AND t.archived_at IS NULL"),
        Some(Location::Archive) => filters.push_str(" AND t.archived_at IS NOT NULL"),
        None => {}
    }
    if options.unsettled_only {
        filters.push_str(" AND json_extract(t.payload_json, '$.settledAt') IS NULL AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'");
    }
    if let Some(family_of) = &options.family_of {
        filters.push_str(
            " AND CASE WHEN json_valid(t.payload_json)
                    THEN json_extract(t.payload_json, '$.lineage.rootThreadId') END = (
                    SELECT json_extract(member.payload_json, '$.lineage.rootThreadId')
                    FROM orchestration_v2_projection_threads member
                    WHERE member.thread_id = :family_of
                  )",
        );
        parameters.push((":family_of", family_of.clone()));
    }
    if let Some(worktree_path) = &options.worktree_path {
        filters.push_str(
            " AND CASE WHEN json_valid(t.payload_json)
                    THEN lower(rtrim(replace(trim(json_extract(t.payload_json, '$.worktreePath')), '\\', '/'), '/'))
                  END = lower(rtrim(replace(trim(:worktree_path), '\\', '/'), '/'))",
        );
        parameters.push((":worktree_path", worktree_path.clone()));
    }
    if let Some(thread_ids) = &options.thread_ids {
        filters.push_str(" AND t.thread_id IN (SELECT value FROM json_each(:thread_ids))");
        parameters.push((":thread_ids", id_list(thread_ids)));
    }
    let sql = format!(
        "SELECT
              t.thread_id,
              t.payload_json,
              t.fork_run_ids_json,
              CASE
                WHEN json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
                  AND json_extract(t.payload_json, '$.lineage.sideChat') IS NOT 1
                  THEN json_extract(t.payload_json, '$.forkedFrom.threadId')
                ELSE NULL
              END AS forked_from_run_source_thread_id,
              json_extract(t.payload_json, '$.worktreePath') AS worktree_path,
              presented.run_id AS latest_run_id,
              presented.status AS latest_run_status,
              presented.requested_at AS latest_run_requested_at,
              json_extract(presented.payload_json, '$.startedAt') AS latest_run_started_at,
              presented.completed_at AS latest_run_completed_at,
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items stop_request
                  INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
                WHERE stop_request.thread_id = t.thread_id AND stop_request.run_id = presented.run_id
                  AND stop_request.type = 'run_interrupt_request' AND stop_request.status <> 'cancelled'
              ) AS latest_run_stop_requested,
              {wake_presented} AS latest_run_background_wake,
              active.run_id AS active_run_id,
              active.status AS active_run_status,
              (
                SELECT r.status
                FROM orchestration_v2_projection_runs r
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                  AND NOT {silent_r}
                ORDER BY r.ordinal DESC, r.run_id DESC
                LIMIT 1
              ) AS activity_run_status,
              (
                SELECT COALESCE(
                  json_extract(r.payload_json, '$.workStartedAt'),
                  json_extract(r.payload_json, '$.startedAt'),
                  r.requested_at
                )
                FROM orchestration_v2_projection_runs r
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                  AND NOT {silent_r}
                ORDER BY r.ordinal DESC, r.run_id DESC
                LIMIT 1
              ) AS activity_run_started_at,
              (
                SELECT json_extract(session.payload_json, '$.lastError')
                FROM orchestration_v2_projection_provider_session_bindings binding
                CROSS JOIN orchestration_v2_projection_provider_sessions session
                  ON session.provider_session_id = binding.provider_session_id
                WHERE binding.thread_id = t.thread_id
                  AND session.provider_instance_id = t.provider_instance_id
                ORDER BY session.updated_at DESC, session.provider_session_id DESC
                LIMIT 1
              ) AS last_error,
              (
                SELECT item.payload_json
                FROM orchestration_v2_projection_turn_items item
                WHERE presented.status = 'failed'
                  AND item.thread_id = t.thread_id
                  AND item.run_id = presented.run_id
                  AND item.type = 'error' AND item.status = 'failed'
                  AND item.node_id IS json_extract(presented.payload_json, '$.rootNodeId')
                ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
                LIMIT 1
              ) AS terminal_failure_payload_json,
              blocked.run_id AS blocking_run_id,
              blocked.requested_at AS blocking_run_requested_at,
              json_extract(blocked.payload_json, '$.startedAt') AS blocking_run_started_at,
              blocked.completed_at AS blocking_run_completed_at,
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items stop_request
                  INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
                WHERE stop_request.thread_id = t.thread_id AND stop_request.run_id = blocked.run_id
                  AND stop_request.type = 'run_interrupt_request' AND stop_request.status <> 'cancelled'
              ) AS blocking_run_stop_requested,
              {wake_blocked} AS blocking_run_background_wake,
              (
                SELECT item.payload_json
                FROM orchestration_v2_projection_turn_items item
                WHERE item.thread_id = t.thread_id
                  AND item.run_id = blocked.run_id
                  AND item.type = 'error' AND item.status = 'failed'
                  AND item.node_id IS json_extract(blocked.payload_json, '$.rootNodeId')
                ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
                LIMIT 1
              ) AS blocking_failure_payload_json,
              (
                SELECT request.payload_json
                FROM orchestration_v2_projection_runtime_requests request
                WHERE request.thread_id = t.thread_id
                  AND request.status = 'pending'
                ORDER BY (request.kind = 'user_input') ASC,
                  request.created_at DESC, request.runtime_request_id DESC
                LIMIT 1
              ) AS pending_request_payload_json,
              (
                SELECT secret.payload_json
                FROM orchestration_v2_projection_runs r
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                CROSS JOIN orchestration_v2_projection_turn_items secret
                  INDEXED BY orchestration_v2_projection_turn_items_active_run_idx
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                  AND secret.thread_id = t.thread_id AND secret.run_id = r.run_id
                  AND secret.status IN ('pending', 'running', 'waiting')
                  AND secret.type = 'secret_request' AND secret.status = 'waiting'
                ORDER BY secret.updated_at DESC, secret.turn_item_id DESC
                LIMIT 1
              ) AS pending_secret_request_payload_json,
              (
                SELECT link.payload_json
                FROM orchestration_v2_projection_turn_items link
                  INDEXED BY orchestration_v2_projection_turn_items_waiting_link_idx
                WHERE link.thread_id = t.thread_id
                  AND link.type = 'link_request' AND link.status = 'waiting'
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs later
                    WHERE later.thread_id = t.thread_id AND later.status = 'completed'
                      AND later.requested_at > COALESCE(
                        json_extract(link.payload_json, '$.startedAt'), link.updated_at
                      )
                      AND NOT {silent_later}
                  )
                ORDER BY link.updated_at DESC, link.turn_item_id DESC
                LIMIT 1
              ) AS pending_link_request_payload_json,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id
                  AND message.role = 'user'
                  AND NOT {idle_message}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_message_at,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id
                  AND message.role = 'user'
                  AND json_extract(message.payload_json, '$.createdBy') = 'user'
                  AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
                  AND NOT {idle_message}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_authored_message_at,
              EXISTS (
                SELECT 1
                FROM orchestration_v2_projection_plans plan
                WHERE plan.thread_id = t.thread_id
                  AND plan.kind = 'proposed_plan'
                  AND plan.status = 'active'
              ) AS has_actionable_proposed_plan
            FROM orchestration_v2_projection_threads t
            LEFT JOIN orchestration_v2_projection_runs active ON active.run_id = (
              SELECT r.run_id
              FROM orchestration_v2_projection_runs r
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE r.thread_id = t.thread_id
                AND r.status IN ('preparing', 'starting', 'running')
                AND NOT {silent_r}
              ORDER BY r.ordinal DESC, r.run_id DESC
              LIMIT 1
            )
            LEFT JOIN orchestration_v2_projection_runs presented
              ON presented.run_id = {presented}
            LEFT JOIN orchestration_v2_projection_runs blocked ON blocked.run_id = (
              SELECT candidate.run_id
              FROM orchestration_v2_projection_runs candidate
              WHERE candidate.thread_id = t.thread_id
                AND candidate.status <> 'queued'
                AND NOT (
                  candidate.status = 'cancelled'
                  AND json_extract(candidate.payload_json, '$.startedAt') IS NULL
                )
              ORDER BY candidate.completed_at IS NULL DESC, candidate.completed_at DESC,
                candidate.ordinal DESC, candidate.run_id DESC
              LIMIT 1
            ) AND blocked.status = 'failed'
            WHERE {filters}
            ORDER BY t.updated_at ASC, t.thread_id ASC"
    );
    (sql, parameters)
}

/// `encodeIdList`: a JSON array of the ids.
pub fn id_list(ids: &[String]) -> String {
    serde_json::to_string(ids).unwrap_or_else(|_| "[]".into())
}

/// `selectShellRunRows(threadIds)`.
pub const RUN_ROWS: &str = "SELECT thread_id, run_id, ordinal,
      CASE WHEN status = 'rolled_back' THEN completed_at END AS rolled_back_at
    FROM orchestration_v2_projection_runs
    WHERE thread_id IN (SELECT value FROM json_each(?1))";

const HELD_QUEUED_INPUT: &str = "SELECT COUNT(*)
              FROM orchestration_v2_projection_turn_items held
              INDEXED BY orchestration_v2_projection_turn_items_queued_input_idx
              WHERE held.run_id = {RUN}
                AND held.type = 'user_message'
                AND json_valid(held.payload_json)
                AND json_extract(held.payload_json, '$.inputIntent') = 'queued_turn'
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS started
                  WHERE started.run_id = held.run_id
                    AND started.status <> 'queued'
                    AND json_extract(started.payload_json, '$.startedAt') IS NOT NULL
                )";

/// `selectShellRunItemCounts(threadIds)`.
pub fn run_item_counts() -> String {
    let held = HELD_QUEUED_INPUT.replace("{RUN}", "per_run.run_key");
    format!(
        "SELECT per_run.thread_id, per_run.run_key AS run_id,
          per_run.item_count - CASE
            WHEN EXISTS (
              SELECT 1
              FROM orchestration_v2_projection_runs AS run
                INDEXED BY orchestration_v2_projection_runs_run_status_idx
              WHERE run.run_id = per_run.run_key
                AND (
                  run.status IN ('queued', 'cancelled')
                  OR (
                    run.status = 'rolled_back'
                    AND EXISTS (
                      SELECT 1
                      FROM orchestration_v2_projection_run_attempts AS attempt
                      WHERE attempt.run_id = run.run_id
                        AND attempt.status = 'cancelled'
                    )
                  )
                )
            ) THEN ({held})
            ELSE 0
          END AS item_count
        FROM orchestration_v2_projection_turn_item_counts AS per_run
        WHERE per_run.run_key <> '' AND per_run.thread_id IN (SELECT value FROM json_each(?1))"
    )
}

/// `selectShellItemCounts(threadIds)`.
pub fn item_counts() -> String {
    let held = HELD_QUEUED_INPUT.replace("{RUN}", "counts.run_key");
    format!(
        "SELECT totals.thread_id,
          totals.item_count - COALESCE((
            SELECT SUM(CASE WHEN r.status = 'rolled_back' THEN counts.item_count ELSE (
              {held}
            ) END)
            FROM orchestration_v2_projection_runs r
              INDEXED BY orchestration_v2_projection_runs_hidden_items_idx
            JOIN orchestration_v2_projection_turn_item_counts counts
              ON counts.thread_id = r.thread_id AND counts.run_key = r.run_id
            WHERE r.thread_id = totals.thread_id
              AND r.status IN ('rolled_back', 'queued', 'cancelled')
          ), 0) AS item_count,
          COALESCE((
            SELECT runless.item_count
            FROM orchestration_v2_projection_turn_item_counts runless
            WHERE runless.thread_id = totals.thread_id AND runless.run_key = ''
          ), 0) AS runless_item_count
        FROM orchestration_v2_projection_thread_item_counts totals
        WHERE totals.thread_id IN (SELECT value FROM json_each(?1))"
    )
}

/// The shell's snapshot sequence (`readShellSnapshotRows`).
pub const SHELL_SEQUENCE: &str = "SELECT MAX(sequence) AS snapshot_sequence
        FROM orchestration_events
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'";

/// `latestApplicationSequence` in `persistence/OrchestrationEventStore.ts`.
pub const APPLICATION_SEQUENCE: &str = "SELECT MAX(sequence) AS sequence
    FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
    WHERE aggregate_kind = 'project'
      OR (application_event_version = 2 AND aggregate_kind = 'thread')";

/// `selectShellProviderThreadRows(threadIds)`.
pub const PROVIDER_THREAD_ROWS: &str = "SELECT thread_id, payload_json
    FROM orchestration_v2_projection_provider_threads
    WHERE thread_id IN (SELECT value FROM json_each(?1))";

/// `selectShellPendingTurnItemRows(threadIds, activeRunIds)`: `?1` the threads, `?2` the runs.
pub fn pending_turn_item_rows(with_active_runs: bool) -> String {
    let active = if with_active_runs {
        "
        UNION ALL
        SELECT i.thread_id, i.payload_json, NULL AS owning_provider_instance_id,
          0 AS owed_delivery
        FROM (SELECT DISTINCT value FROM json_each(?2)) active
        CROSS JOIN orchestration_v2_projection_runs active_run ON active_run.run_id = active.value
        CROSS JOIN orchestration_v2_projection_turn_items i
          INDEXED BY orchestration_v2_projection_turn_items_active_run_idx
          ON i.thread_id = active_run.thread_id AND i.run_id = active_run.run_id
        WHERE i.status IN ('pending', 'running', 'waiting')
          AND i.type IN ('file_change', 'file_search', 'web_search', 'compaction')
          AND i.status IN ('running', 'waiting')"
    } else {
        ""
    };
    format!(
        "SELECT i.thread_id, i.payload_json, p.provider_instance_id AS owning_provider_instance_id,
        0 AS owed_delivery
      FROM orchestration_v2_projection_turn_items i
        INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx
      LEFT JOIN orchestration_v2_projection_provider_threads p
        ON p.provider_thread_id = i.provider_thread_id
      LEFT JOIN orchestration_v2_projection_runs r
        ON r.run_id = i.run_id
      WHERE i.type IN ('command_execution', 'dynamic_tool', 'subagent')
        AND i.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND (i.run_id IS NULL OR r.status <> 'rolled_back')
        AND i.thread_id IN (SELECT value FROM json_each(?1))
      UNION ALL
      SELECT i.thread_id, json_set(i.payload_json, '$.status', 'waiting') AS payload_json,
        NULL AS owning_provider_instance_id,
        1 AS owed_delivery
      FROM orchestration_v2_projection_subagents task
        INDEXED BY orchestration_v2_projection_subagents_settled_idx
      CROSS JOIN orchestration_v2_projection_runs r ON r.run_id = task.run_id
      CROSS JOIN orchestration_v2_projection_turn_items i
        INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx
        ON i.node_id = task.subagent_id AND i.thread_id = task.thread_id AND i.type = 'subagent'
      WHERE task.status IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND r.status <> 'rolled_back'
        AND task.completion_delivery_state IN ('claimed', 'pending')
        AND task.origin = 'app_owned'
        AND task.thread_id IN (SELECT value FROM json_each(?1))
        AND i.status IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND json_extract(r.payload_json, '$.delegatedCompletion.disposition') = 'open'
        AND json_extract(r.payload_json, '$.delegatedCompletion.delivery.messageId') IS NOT NULL{active}"
    )
}
