//! The thread shell snapshot (`ProjectionStore.readShellSnapshot`): `readShellSnapshotRows`,
//! `decodeShellSnapshot`, `shellThreadStateFromRow` and `shellFromState`, with the shared rules
//! they call (`packages/shared/src/orchestrationV2PendingBackgroundWork.ts`,
//! `orchestrationV2ThreadError.ts`).

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use rusqlite::types::ValueRef;
use rusqlite::{Connection, Row};
use serde_json::{Map, Value, json};
use t5_schema::{Schema, epoch_millis, iso_string};

use crate::shell_sql::{self, ShellOptions};
use crate::{ReadError, is_js_space, normalize_path_for_comparison};

/// `ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION`.
pub const PROJECTION_SCHEMA_VERSION: i64 = 2;

/// `readShellSnapshot`'s result: the shells split by archive state.
pub struct ShellSnapshot {
    pub snapshot_sequence: Value,
    pub threads: Vec<Value>,
    pub archived_threads: Vec<Value>,
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

fn get<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object().and_then(|object| object.get(key))
}

/// A field that is neither missing nor null (`value != null`).
fn present<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    get(value, key).filter(|field| !field.is_null())
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    get(value, key).and_then(Value::as_str)
}

/// A column as node:sqlite gives it to JavaScript.
fn column(row: &Row, name: &str) -> rusqlite::Result<Value> {
    Ok(match row.get_ref(name)? {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(number) => json!(number),
        ValueRef::Real(number) => json!(number),
        ValueRef::Text(bytes) => Value::String(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(_) => Value::Null,
    })
}

/// `DateTime.makeUnsafe` on a column: an ISO string, or the defect Effect throws.
fn make_unsafe(value: &Value) -> Result<Value, ReadError> {
    let millis = match value {
        Value::Null => return Ok(Value::Null),
        Value::String(text) => epoch_millis(text),
        Value::Number(number) => number
            .as_f64()
            .filter(|number| number.is_finite() && number.abs() <= 8.64e15)
            .map(|number| number.trunc() as i64),
        _ => None,
    };
    millis
        .map(|millis| Value::String(iso_string(millis)))
        .ok_or_else(|| ReadError::Encode(format!("Invalid date: {value}")))
}

/// `DateTime.toEpochMillis` of a decoded date (an ISO string).
fn millis(value: &Value) -> i64 {
    value.as_str().and_then(epoch_millis).unwrap_or(0)
}

/// `Schema.decodeUnknownEffect(Schema.fromJsonString(schema))`: a failure fails the read.
fn decode_json(schema: &str, payload: &Value) -> Result<Value, ReadError> {
    let Some(raw) = payload.as_str() else {
        return Err(ReadError::Database(format!(
            "{schema} payload is not a string"
        )));
    };
    let parsed: Value = serde_json::from_str(raw)
        .map_err(|error| ReadError::Database(format!("{schema} payload is not JSON: {error}")))?;
    Schema::named(schema)
        .ok_or_else(|| ReadError::Encode(format!("no {schema} schema")))?
        .decode(&parsed)
        .map_err(|issue| ReadError::Database(format!("{schema}: {issue:?}")))
}

/// `Schema.Array(RunId)` from JSON.
fn decode_run_ids(payload: &Value) -> Result<HashSet<String>, ReadError> {
    let invalid = || ReadError::Database("fork run ids do not decode".into());
    let raw = payload.as_str().ok_or_else(invalid)?;
    let parsed: Value = serde_json::from_str(raw).map_err(|_| invalid())?;
    parsed
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .map(|id| {
            let id = js_trim(id.as_str().ok_or_else(invalid)?);
            if id.is_empty() {
                Err(invalid())
            } else {
                Ok(id.to_owned())
            }
        })
        .collect()
}

#[derive(Clone)]
struct ShellRun {
    ordinal: i64,
    rolled_back_at: Option<i64>,
}

/// `ShellThreadState`.
struct ShellThreadState {
    thread: Value,
    latest_run_id: Value,
    latest_run_status: &'static str,
    latest_run_requested_at: Value,
    latest_run_started_at: Value,
    latest_run_completed_at: Value,
    latest_run_stop_requested: bool,
    latest_run_background_wake: bool,
    active_run_id: Value,
    blocked_on_thread_wait: bool,
    activity_run_status: Value,
    activity_run_started_at: Value,
    error: ErrorSummary,
    pending_runtime_request: Value,
    latest_user_message_at: Value,
    latest_user_authored_message_at: Value,
    has_actionable_proposed_plan: bool,
    pending_background_tasks: Vec<Value>,
    running_subagent_count: usize,
    provider_instance_history: Vec<Value>,
    goal: Value,
    item_count: i64,
    runless_item_count: i64,
    runs_by_id: HashMap<String, ShellRun>,
    inherited_run_ids: Option<HashSet<String>>,
    item_count_by_run_id: Vec<(String, i64)>,
}

/// `shellStatusFromStoredRunStatus`.
fn shell_status(status: &Value) -> &'static str {
    match status.as_str() {
        None if status.is_null() => "idle",
        Some(
            known @ ("preparing" | "queued" | "starting" | "running" | "waiting" | "completed"
            | "interrupted" | "failed" | "cancelled" | "rolled_back"),
        ) => match known {
            "preparing" => "preparing",
            "queued" => "queued",
            "starting" => "starting",
            "running" => "running",
            "waiting" => "waiting",
            "completed" => "completed",
            "interrupted" => "interrupted",
            "failed" => "failed",
            "cancelled" => "cancelled",
            _ => "rolled_back",
        },
        _ => "failed",
    }
}

struct ErrorSummary {
    usage_limit_reset_at: Value,
    last_error: Value,
    last_error_class: Value,
    last_error_code: Value,
}

/// `threadErrorSummary`.
fn thread_error_summary(failure: Option<&Value>, session_error: &Value) -> ErrorSummary {
    let message = failure.and_then(|failure| get(failure, "message"));
    let current = if !session_error.is_null() && Some(session_error) != message {
        None
    } else {
        failure
    };
    let class = current.and_then(|failure| present(failure, "class"));
    ErrorSummary {
        usage_limit_reset_at: if class.and_then(Value::as_str) == Some("usage_limit") {
            current
                .and_then(|failure| present(failure, "resetAt"))
                .cloned()
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        },
        last_error: if session_error.is_null() {
            message
                .filter(|message| !message.is_null())
                .cloned()
                .unwrap_or(Value::Null)
        } else {
            session_error.clone()
        },
        last_error_class: class.cloned().unwrap_or(Value::Null),
        last_error_code: current
            .and_then(|failure| present(failure, "code"))
            .cloned()
            .unwrap_or(Value::Null),
    }
}

/// The failure of an `error` turn item.
fn error_failure(item: Option<&Value>) -> Option<&Value> {
    item.filter(|item| text(item, "type") == Some("error"))
        .and_then(|item| present(item, "failure"))
}

/// `item.startedAt ?? item.updatedAt`.
fn started_or_updated(item: &Value) -> Value {
    present(item, "startedAt")
        .or_else(|| get(item, "updatedAt"))
        .cloned()
        .unwrap_or(Value::Null)
}

/// `linkCardStillAsks`.
fn link_card_still_asks(item: &Value, moved_on_at: &Value) -> bool {
    moved_on_at.is_null() || millis(moved_on_at) <= millis(&started_or_updated(item))
}

/// `pendingRuntimeRequestSummary`.
fn pending_runtime_request_summary(request: &Value) -> Value {
    json!({
        "id": get(request, "id").cloned().unwrap_or(Value::Null),
        "kind": get(request, "kind").cloned().unwrap_or(Value::Null),
        "createdAt": get(request, "createdAt").cloned().unwrap_or(Value::Null),
        "blocking": get(request, "responseCapability")
            .and_then(|capability| text(capability, "type")) != Some("message"),
    })
}

/// `secretRequestAsPendingInput`.
fn secret_request_as_pending_input(item: &Value) -> Option<Value> {
    let kind = text(item, "type");
    if (kind != Some("secret_request") && kind != Some("link_request"))
        || get(item, "nodeId") == Some(&Value::Null)
    {
        return None;
    }
    Some(json!({
        "id": get(item, "id").cloned().unwrap_or(Value::Null),
        "kind": "user_input",
        "createdAt": started_or_updated(item),
        "blocking": true,
        "userOnly": true,
    }))
}

/// `isOrchestrationV2WorkActive`.
fn work_active(item: &Value) -> bool {
    matches!(
        text(item, "status"),
        Some("pending" | "running" | "waiting")
    )
}

const BACKGROUND_TURN_ITEM_TYPES: [&str; 3] = ["command_execution", "dynamic_tool", "subagent"];
const EXECUTION_TURN_ITEM_TYPES: [&str; 7] = [
    "command_execution",
    "dynamic_tool",
    "subagent",
    "file_change",
    "file_search",
    "web_search",
    "compaction",
];

/// `T3_MCP_TOOLS`' names in `packages/shared/src/t3McpToolPresentation.ts`.
const T3_MCP_TOOLS: &[&str] = &[
    "link_pull_request",
    "link_pull_requests",
    "unlink_pull_request",
    "unlink_pull_requests",
    "list_thread_pull_requests",
    "watch_pull_request",
    "unwatch_pull_request",
    "write_pull_request_guides",
    "read_pull_request_guide",
    "list_issues",
    "read_issue",
    "create_issue",
    "comment_on_issue",
    "set_issue_state",
    "link_issue",
    "unlink_issue",
    "list_thread_issues",
    "pull_request_read",
    "pull_request_list",
    "pull_request_create",
    "pull_request_update",
    "pull_request_respond",
    "pull_request_review",
    "ci_logs",
    "ci_rerun",
    "pull_request_merge",
    "orchestrator_capabilities",
    "delegate_task",
    "task_status",
    "task_cancel",
    "schedule_task",
    "list_scheduled_tasks",
    "update_scheduled_task",
    "delete_scheduled_task",
    "request_secret",
    "create_threads",
    "t3_thread_start",
    "t3_thread_list",
    "t3_thread_read",
    "t3_thread_send",
    "t3_thread_wait",
    "t3_workflow_stop",
    "t3_background_wait",
    "t3_thread_interrupt",
    "t3_worktree_handoff",
    "t3_worktree_status",
    "preview_status",
    "preview_open",
    "preview_navigate",
    "preview_dialog",
    "preview_snapshot",
    "preview_act",
    "preview_click",
    "preview_press",
    "preview_type",
    "preview_hover",
    "preview_select",
    "preview_drag",
    "preview_upload",
    "preview_scroll",
    "preview_resize",
    "preview_evaluate",
    "preview_wait_for",
    "preview_set_appearance",
    "preview_recording_start",
    "preview_recording_stop",
    "device_list",
    "device_open",
    "device_screenshot",
    "device_close",
    "run_scheduled_task_now",
    "t3_queue",
    "t3_pending_request",
    "t3_workflow",
    "t3_submit_output",
    "t3_queue_list",
    "t3_queue_read",
    "t3_queue_edit",
    "t3_queue_cancel",
    "t3_queue_reorder",
    "t3_queue_promote_to_steer",
    "t3_pending_request_list",
    "t3_pending_request_read",
    "t3_pending_request_respond",
    "t3_thread_configuration",
    "t3_thread_configure",
    "t3_thread_transfer",
    "t3_thread_fork",
    "t3_thread_merge_back",
    "t3_thread_search",
    "t3_thread_transfers",
    "t3_thread_organize",
    "t3_thread_update",
    "t3_worktree_list",
    "t3_preview_list",
    "t3_preview_close",
    "t3_environment_read",
    "t3_thread_handoff",
    "t3_environment_links",
    "t3_environment_link",
    "t3_environment_unlink",
    "t3_environment_preferences_update",
    "t3_theme_read",
    "t3_theme_set",
    "t3_mcp_servers_read",
    "t3_mcp_server_update",
    "t3_thread_launch",
    "t3_thread_import",
    "t3_project_list",
    "t3_project_read",
    "t3_project_create",
    "t3_project_update",
    "t3_project_delete",
    "t3_project_clone",
    "t3_attachment_prepare_upload",
    "t3_attachment_discard",
    "t3_thread_send_attachments",
    "html_preview",
    "html_render",
    "send_to_user",
];

const T3_MCP_SERVER_ALIASES: &[&str] = &[
    "t3-code",
    "t3_code",
    "t3code",
    "t3-code-direct",
    "t3_code_direct",
    "t5-code",
    "t5_code",
    "t5code",
    "t5-code-direct",
    "t5_code_direct",
];

// JavaScript's `.` stops at line terminators; `\s` is its whitespace set.
const JS_DOT: &str = r"[^\n\r\u{2028}\u{2029}]";
const JS_SPACE: &str = r"[\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";

static COMPLETE_SUFFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i){JS_SPACE}+(?:complete|completed){JS_SPACE}*$"
    ))
    .expect("regex")
});
static MCP_NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)^mcp__(?<server>{JS_DOT}+?)__(?<tool>{JS_DOT}+)$"
    ))
    .expect("regex")
});
static NAMESPACED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)^(?<server>t[35][-_]code[-_]direct|t[35]-code|t[35]_code|t[35]code)(?:[.:/]|{JS_SPACE}*·{JS_SPACE}*)(?<tool>{JS_DOT}+)$"
    ))
    .expect("regex")
});
static PREFIXED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)^(?:mcp[-_]{{1,2}})?t[35][-_ ]?code(?:__|[-_.:/ ])(?<tool>{JS_DOT}+)$"
    ))
    .expect("regex")
});
static T3_CODE_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^t3-code-").expect("regex"));

/// `resolveT3McpToolId`.
fn resolve_t3_mcp_tool_id(tool_name: &str) -> Option<String> {
    let stripped = COMPLETE_SUFFIX.replace(tool_name, "");
    let label = js_trim(&stripped);
    let name = if let Some(found) = MCP_NAME.captures(label) {
        let server = found["server"].to_lowercase();
        T3_MCP_SERVER_ALIASES
            .contains(&server.as_str())
            .then(|| found["tool"].to_owned())
    } else if let Some(found) = NAMESPACED.captures(label) {
        Some(found["tool"].to_owned())
    } else {
        let candidate = PREFIXED
            .captures(label)
            .map_or_else(|| label.to_owned(), |found| found["tool"].to_owned());
        if T3_MCP_TOOLS.contains(&candidate.as_str()) {
            Some(candidate)
        } else if !T3_CODE_PREFIX.is_match(label) {
            None
        } else {
            T3_MCP_TOOLS
                .iter()
                .filter(|tool| label.ends_with(&format!("_{tool}")))
                .fold(None::<&str>, |longest, tool| match longest {
                    Some(longest) if tool.len() <= longest.len() => Some(longest),
                    _ => Some(tool),
                })
                .map(str::to_owned)
        }
    };
    name.filter(|name| T3_MCP_TOOLS.contains(&name.as_str()))
}

/// `deriveBlockedOnThreadWait`.
fn blocked_on_thread_wait(active_run_id: Option<&str>, turn_items: &[Value]) -> bool {
    let Some(active_run_id) = active_run_id else {
        return false;
    };
    let mut has_wait = false;
    for item in turn_items {
        let kind = text(item, "type").unwrap_or_default();
        if text(item, "runId") != Some(active_run_id)
            || !EXECUTION_TURN_ITEM_TYPES.contains(&kind)
            || !matches!(text(item, "status"), Some("running" | "waiting"))
            || (kind == "subagent" && text(item, "origin") == Some("app_owned"))
        {
            continue;
        }
        if kind != "dynamic_tool" {
            return false;
        }
        let tool = text(item, "toolName").and_then(resolve_t3_mcp_tool_id);
        let waits_for_delegate = tool.as_deref() == Some("delegate_task")
            && get(item, "input").and_then(|input| text(input, "mode")) == Some("wait");
        if tool.as_deref() != Some("t3_thread_wait") && !waits_for_delegate {
            return false;
        }
        has_wait = true;
    }
    has_wait
}

/// JavaScript truthiness of a string-ish field.
fn non_empty_str(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

/// `pendingBackgroundTurnItems` without runs (the SQL already left rolled-back runs out).
fn pending_background_turn_items(turn_items: &[Value]) -> impl Iterator<Item = &Value> {
    turn_items.iter().filter(|item| {
        let kind = text(item, "type").unwrap_or_default();
        let persistent = kind == "dynamic_tool"
            && get(item, "input").and_then(|input| get(input, "persistent"))
                == Some(&Value::Bool(true))
            && get(item, "input").is_some_and(Value::is_object);
        BACKGROUND_TURN_ITEM_TYPES.contains(&kind) && work_active(item) && !persistent
    })
}

/// `String(item.id)`.
fn item_id(item: &Value) -> String {
    match get(item, "id") {
        Some(Value::String(id)) => id.clone(),
        Some(other) => other.to_string(),
        None => "undefined".into(),
    }
}

/// `nativeTaskIdFromTurnItem`.
fn native_task_id(item: &Value) -> String {
    if text(item, "type") == Some("subagent")
        && text(item, "origin") == Some("app_owned")
        && let Some(subagent) = non_empty_str(get(item, "subagentId"))
    {
        return subagent.to_owned();
    }
    let native = get(item, "nativeItemRef").and_then(|reference| get(reference, "nativeId"));
    non_empty_str(native).map_or_else(|| item_id(item), str::to_owned)
}

fn trimmed_non_empty(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(js_trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

/// `descriptionFromTurnItem`.
fn description_from_turn_item(item: &Value) -> Option<String> {
    if let Some(title) = trimmed_non_empty(get(item, "title")) {
        return Some(title);
    }
    match text(item, "type") {
        Some("command_execution") => trimmed_non_empty(get(item, "input")),
        Some("dynamic_tool") => trimmed_non_empty(get(item, "toolName")),
        Some("subagent") => trimmed_non_empty(get(item, "prompt")),
        _ => None,
    }
}

/// `pendingTaskFromTurnItem`.
fn pending_task_from_turn_item(task_id: &str, item: &Value) -> Value {
    let mut task = Map::new();
    task.insert("taskId".into(), json!(task_id));
    if let Some(description) = description_from_turn_item(item) {
        task.insert("description".into(), json!(description));
    }
    let native = get(item, "nativeItemRef").and_then(|reference| get(reference, "nativeId"));
    let key = non_empty_str(native).map_or_else(|| item_id(item), str::to_owned);
    if task_id != key {
        task.insert("nativeItemId".into(), json!(item_id(item)));
    }
    match text(item, "type") {
        Some("subagent") => {
            task.insert("kind".into(), json!("subagent"));
            if let Some(owner) = get(item, "owningProviderInstanceId") {
                task.insert("providerInstanceId".into(), owner.clone());
            }
            if let Some(child) = present(item, "childThreadId") {
                task.insert("childThreadId".into(), child.clone());
            }
        }
        Some("command_execution") => {
            let monitor = get(item, "monitor") == Some(&Value::Bool(true));
            task.insert(
                "kind".into(),
                json!(if monitor { "monitor" } else { "command" }),
            );
        }
        _ => {
            task.insert("kind".into(), json!("background_task"));
        }
    }
    Value::Object(task)
}

/// `pullRequestWatchTasks`.
fn pull_request_watch_tasks(pull_requests: Option<&Value>) -> Vec<Value> {
    let Some(links) = pull_requests.and_then(Value::as_array) else {
        return Vec::new();
    };
    links
        .iter()
        .filter_map(|link| {
            let watch = get(link, "watch")?;
            if text(link, "source") == Some("stack-dismissed") {
                return None;
            }
            let number = get(link, "number").cloned().unwrap_or(Value::Null);
            let number = js_number(&number);
            let mut task = Map::new();
            task.insert(
                "taskId".into(),
                json!(format!(
                    "pull-request-watch:{}/{}#{number}",
                    text(link, "host").unwrap_or_default().to_lowercase(),
                    text(link, "repository").unwrap_or_default().to_lowercase()
                )),
            );
            task.insert(
                "description".into(),
                json!(format!("Watching pull request #{number}")),
            );
            task.insert("kind".into(), json!("monitor"));
            let snapshot_merged = present(link, "snapshot")
                .and_then(|snapshot| text(snapshot, "state"))
                == Some("merged");
            let holds_nothing = get(watch, "checksPending") == Some(&Value::Bool(false))
                && text(watch, "until") != Some("merged")
                && !snapshot_merged;
            if !holds_nothing {
                task.insert("awaited".into(), Value::Bool(true));
            }
            Some(Value::Object(task))
        })
        .collect()
}

/// A number as JavaScript prints it in a template string.
fn js_number(value: &Value) -> String {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(float) if float.fract() == 0.0 && float.abs() < 1e21 => {
                format!("{}", float as i64)
            }
            _ => number.to_string(),
        },
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

/// An insertion-ordered map, as JavaScript's `Map`.
struct OrderedTasks(Vec<(String, Value)>);

impl OrderedTasks {
    fn has(&self, key: &str) -> bool {
        self.0.iter().any(|(existing, _)| existing == key)
    }
    fn set(&mut self, key: String, value: Value) {
        match self.0.iter_mut().find(|(existing, _)| *existing == key) {
            Some(slot) => slot.1 = value,
            None => self.0.push((key, value)),
        }
    }
}

fn active_provider_threads<'a>(
    provider_threads: &'a [Value],
    active_provider_thread_id: &Value,
) -> Vec<&'a Value> {
    provider_threads
        .iter()
        .filter(|thread| {
            active_provider_thread_id.is_null()
                || get(thread, "id") == Some(active_provider_thread_id)
        })
        .collect()
}

/// `derivePendingBackgroundWork` as the shell read calls it.
fn derive_pending_background_work(
    latest_run_status: Option<&str>,
    provider_threads: &[Value],
    turn_items: &[Value],
    active_provider_thread_id: &Value,
    has_active_run: bool,
    pull_requests: Option<&Value>,
) -> Vec<Value> {
    if has_active_run {
        return Vec::new();
    }
    let Some(status) = latest_run_status.filter(|status| *status != "rolled_back") else {
        return pull_request_watch_tasks(pull_requests);
    };
    if !matches!(
        status,
        "cancelled" | "completed" | "failed" | "interrupted" | "waiting"
    ) {
        return Vec::new();
    }
    let mut by_task_id = OrderedTasks(Vec::new());
    for provider_thread in active_provider_threads(provider_threads, active_provider_thread_id) {
        let tasks = present(provider_thread, "pendingBackgroundTasks")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        for task in tasks {
            let task_id = text(task, "taskId").unwrap_or_default();
            if task_id.is_empty() || by_task_id.has(task_id) {
                continue;
            }
            let mut named = task.as_object().cloned().unwrap_or_default();
            let raw_description = named.shift_remove("description");
            if text(task, "kind") == Some("subagent") {
                named.insert(
                    "providerInstanceId".into(),
                    get(provider_thread, "providerInstanceId")
                        .cloned()
                        .unwrap_or(Value::Null),
                );
            }
            if let Some(description) = raw_description
                .as_ref()
                .and_then(Value::as_str)
                .map(js_trim)
                .filter(|description| !description.is_empty())
            {
                named.insert("description".into(), json!(description));
            }
            by_task_id.set(task_id.to_owned(), Value::Object(named));
        }
    }
    for item in pending_background_turn_items(turn_items) {
        let task_id = native_task_id(item);
        if by_task_id.has(&task_id) {
            continue;
        }
        let task = pending_task_from_turn_item(&task_id, item);
        by_task_id.set(task_id, task);
    }
    for task in pull_request_watch_tasks(pull_requests) {
        let task_id = text(&task, "taskId").unwrap_or_default().to_owned();
        by_task_id.set(task_id, task);
    }
    let mut child_thread_ids = HashSet::new();
    by_task_id
        .0
        .into_iter()
        .map(|(_, task)| task)
        .filter(|task| {
            if text(task, "kind") != Some("subagent") {
                return true;
            }
            match present(task, "childThreadId") {
                None => true,
                Some(child) => child_thread_ids.insert(child.to_string()),
            }
        })
        .collect()
}

/// `deriveRunningSubagentCount` as the shell read calls it.
fn derive_running_subagent_count(
    latest_run_status: Option<&str>,
    provider_threads: &[Value],
    turn_items: &[&Value],
    active_provider_thread_id: &Value,
) -> usize {
    if latest_run_status == Some("rolled_back") {
        return 0;
    }
    let mut by_task_id: Vec<(String, Option<Value>)> = Vec::new();
    let mut note = |task_id: String, child: Option<&Value>| match by_task_id
        .iter_mut()
        .find(|(existing, _)| *existing == task_id)
    {
        None => by_task_id.push((task_id, child.cloned())),
        Some(slot) if slot.1.is_none() && child.is_some() => slot.1 = child.cloned(),
        Some(_) => {}
    };
    for provider_thread in active_provider_threads(provider_threads, active_provider_thread_id) {
        let tasks = present(provider_thread, "pendingBackgroundTasks")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        for task in tasks {
            let task_id = text(task, "taskId").unwrap_or_default();
            if text(task, "kind") != Some("subagent") || task_id.is_empty() {
                continue;
            }
            note(task_id.to_owned(), present(task, "childThreadId"));
        }
    }
    let owned: Vec<Value> = turn_items.iter().map(|item| (*item).clone()).collect();
    for item in pending_background_turn_items(&owned) {
        if text(item, "type") != Some("subagent") {
            continue;
        }
        note(native_task_id(item), present(item, "childThreadId"));
    }
    let mut child_thread_ids = HashSet::new();
    by_task_id
        .iter()
        .filter(|(_, child)| match child {
            None => true,
            Some(child) => child_thread_ids.insert(child.to_string()),
        })
        .count()
}

/// ICU root collation's order for the ASCII a thread id is made of, close enough for
/// `localeCompare` tie-breaks: punctuation, then digits, then letters with case second.
fn collation_key(text: &str) -> (Vec<u32>, Vec<u8>) {
    const PUNCTUATION: &str = "\t\n\u{b}\u{c}\r _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    let mut primary = Vec::new();
    let mut tertiary = Vec::new();
    for c in text.chars() {
        let weight = if let Some(position) = PUNCTUATION.find(c) {
            position as u32
        } else if c.is_ascii_digit() {
            100 + c as u32
        } else if c.is_ascii_alphabetic() {
            tertiary.push(u8::from(c.is_ascii_uppercase()));
            200 + c.to_ascii_lowercase() as u32
        } else {
            1000 + c as u32
        };
        primary.push(weight);
    }
    (primary, tertiary)
}

/// `providerInstanceHistoryForShell`.
fn provider_instance_history(thread_id: &str, provider_threads: &[Value]) -> Vec<Value> {
    let mut own: Vec<&Value> = provider_threads
        .iter()
        .filter(|thread| {
            text(thread, "appThreadId") == Some(thread_id)
                && get(thread, "ownerNodeId").is_some_and(Value::is_null)
        })
        .collect();
    own.sort_by(|left, right| {
        let created = |thread: &Value| millis(get(thread, "createdAt").unwrap_or(&Value::Null));
        created(left).cmp(&created(right)).then_with(|| {
            collation_key(text(left, "id").unwrap_or_default())
                .cmp(&collation_key(text(right, "id").unwrap_or_default()))
        })
    });
    let mut history: Vec<Value> = Vec::new();
    for thread in own {
        let instance = get(thread, "providerInstanceId")
            .cloned()
            .unwrap_or(Value::Null);
        if !history.contains(&instance) {
            history.push(instance);
        }
    }
    history
}

/// `pendingGuestMessageCount`.
fn pending_guest_message_count(thread: &Value) -> usize {
    present(thread, "guestShare")
        .and_then(|share| get(share, "messages"))
        .and_then(Value::as_array)
        .map_or(0, |messages| {
            messages
                .iter()
                .filter(|message| text(message, "status") == Some("pending"))
                .count()
        })
}

/// `new URL(url).hostname`, or `None` where the constructor throws.
fn url_hostname(url: &str) -> Option<String> {
    let url = js_trim(url);
    let (scheme, rest) = url.split_once(':')?;
    if scheme.is_empty()
        || !scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c))
    {
        return None;
    }
    let Some(rest) = rest.strip_prefix("//") else {
        return Some(String::new());
    };
    let authority = rest.split(['/', '?', '#', '\\']).next().unwrap_or_default();
    let host = authority.rsplit('@').next().unwrap_or_default();
    let host = if host.starts_with('[') {
        host.split_inclusive(']').next().unwrap_or_default()
    } else {
        host.split(':').next().unwrap_or_default()
    };
    Some(host.to_lowercase())
}

/// `threadPullRequestsOf`. A legacy link's key reads its host from the URL; Node's forge registry
/// parse, which also normalizes known forges' paths, is not ported.
fn thread_pull_requests_of(thread: &Value) -> Value {
    if let Some(pull_requests) = get(thread, "pullRequests") {
        return pull_requests.clone();
    }
    let Some(linked) = present(thread, "linkedPullRequest") else {
        return json!([]);
    };
    let url = text(linked, "url").unwrap_or_default();
    let host = url_hostname(url).unwrap_or_else(|| "unknown".into());
    let host = js_trim(&host).to_lowercase();
    json!([{
        "host": if host.is_empty() { "unknown".to_owned() } else { host },
        "repository": js_trim(text(linked, "repository").unwrap_or_default()).to_lowercase(),
        "number": get(linked, "number").cloned().unwrap_or(Value::Null),
        "url": url,
        "source": "manual",
        "linkedAt": "1970-01-01T00:00:00.000Z",
        "snapshot": null,
        "stack": null,
    }])
}

/// `inheritedRunFork`.
fn inherited_run_fork(thread: &Value) -> Option<&Value> {
    let forked_from = present(thread, "forkedFrom")?;
    let side_chat = get(thread, "lineage").and_then(|lineage| get(lineage, "sideChat"));
    (text(forked_from, "type") == Some("run") && side_chat != Some(&Value::Bool(true)))
        .then_some(forked_from)
}

/// `itemCountThroughRun`.
fn item_count_through_run(
    state: &ShellThreadState,
    run_id: &str,
    fork_created_at: i64,
    inherited_run_ids: Option<&HashSet<String>>,
) -> i64 {
    let Some(run_ordinal) = state.runs_by_id.get(run_id).map(|run| run.ordinal) else {
        return 0;
    };
    let mut count = if text(&state.thread, "historyOrigin") == Some("v1_import") {
        state.runless_item_count
    } else {
        0
    };
    for (item_run_id, item_count) in &state.item_count_by_run_id {
        let Some(item_run) = state.runs_by_id.get(item_run_id) else {
            continue;
        };
        let included = match inherited_run_ids {
            Some(inherited) => inherited.contains(item_run_id),
            None => !item_run
                .rolled_back_at
                .is_some_and(|rolled_back_at| rolled_back_at < fork_created_at),
        };
        if item_run.ordinal <= run_ordinal && included {
            count += item_count;
        }
    }
    count
}

/// `visibleItemCountForShell`.
fn visible_item_count(
    thread_id: &str,
    states: &HashMap<String, &ShellThreadState>,
    seen: &HashSet<String>,
) -> i64 {
    let Some(state) = states.get(thread_id) else {
        return 0;
    };
    let Some(forked_from) = inherited_run_fork(&state.thread) else {
        return state.item_count;
    };
    let own_id = text(&state.thread, "id").unwrap_or_default().to_owned();
    if seen.contains(&own_id) {
        return state.item_count;
    }
    let Some(source) = text(forked_from, "threadId").and_then(|id| states.get(id)) else {
        return state.item_count;
    };
    let inherited_prefix = if inherited_run_fork(&source.thread).is_some() {
        let mut deeper = seen.clone();
        deeper.insert(own_id);
        visible_item_count(
            text(&source.thread, "id").unwrap_or_default(),
            states,
            &deeper,
        ) - source.item_count
    } else {
        0
    };
    inherited_prefix
        + item_count_through_run(
            source,
            text(forked_from, "runId").unwrap_or_default(),
            millis(get(&state.thread, "createdAt").unwrap_or(&Value::Null)),
            state.inherited_run_ids.as_ref(),
        )
        + 1
        + state.item_count
}

/// `shellFromState`: the decoded shell, as `OrchestrationV2ThreadShell` holds it.
fn shell_from_state(state: &ShellThreadState, visible_item_count: i64) -> Value {
    let thread = &state.thread;
    let mut shell = Map::new();
    // A field JavaScript copies as `undefined` is left out of the JSON.
    let copy = |shell: &mut Map<String, Value>, key: &str| {
        if let Some(field) = get(thread, key) {
            shell.insert(key.into(), field.clone());
        }
    };
    for key in [
        "createdBy",
        "creationSource",
        "id",
        "projectId",
        "title",
        "providerInstanceId",
        "modelSelection",
        "runtimeMode",
        "interactionMode",
        "branch",
        "worktreePath",
    ] {
        copy(&mut shell, key);
    }
    shell.insert("pullRequests".into(), thread_pull_requests_of(thread));
    for key in [
        "linkedPullRequest",
        "branchPullRequest",
        "issues",
        "activeOrderKey",
    ] {
        if let Some(field) = get(thread, key) {
            shell.insert(key.into(), field.clone());
        }
    }
    if present(thread, "activeOrderKey").is_some() {
        shell.insert(
            "activeOrderAt".into(),
            get(thread, "activeOrderAt").cloned().unwrap_or(Value::Null),
        );
    }
    for key in ["lineage", "forkedFrom", "activeProviderThreadId"] {
        copy(&mut shell, key);
    }
    for key in [
        "historyOrigin",
        "linkOrigin",
        "delegatedFrom",
        "workflowRun",
        "handoff",
    ] {
        if let Some(field) = get(thread, key) {
            shell.insert(key.into(), field.clone());
        }
    }
    let error = &state.error;
    let fields = [
        ("latestRunId", state.latest_run_id.clone()),
        (
            "latestRunRequestedAt",
            state.latest_run_requested_at.clone(),
        ),
        ("latestRunStartedAt", state.latest_run_started_at.clone()),
        (
            "latestRunCompletedAt",
            state.latest_run_completed_at.clone(),
        ),
        (
            "latestRunStopRequested",
            json!(state.latest_run_stop_requested),
        ),
        (
            "latestRunBackgroundWake",
            json!(state.latest_run_background_wake),
        ),
        ("activeRunId", state.active_run_id.clone()),
        ("blockedOnThreadWait", json!(state.blocked_on_thread_wait)),
        ("activityRunStatus", state.activity_run_status.clone()),
        (
            "activityRunStartedAt",
            state.activity_run_started_at.clone(),
        ),
        ("status", json!(state.latest_run_status)),
        ("lastError", error.last_error.clone()),
        ("lastErrorClass", error.last_error_class.clone()),
        ("lastErrorCode", error.last_error_code.clone()),
        ("usageLimitResetAt", error.usage_limit_reset_at.clone()),
        (
            "pendingRuntimeRequest",
            state.pending_runtime_request.clone(),
        ),
        (
            "pendingGuestMessageCount",
            json!(pending_guest_message_count(thread)),
        ),
        ("latestVisibleMessage", Value::Null),
        ("latestUserMessageAt", state.latest_user_message_at.clone()),
        (
            "latestUserAuthoredMessageAt",
            state.latest_user_authored_message_at.clone(),
        ),
        (
            "hasActionableProposedPlan",
            json!(state.has_actionable_proposed_plan),
        ),
        (
            "pendingBackgroundTasks",
            json!(state.pending_background_tasks),
        ),
    ];
    for (key, value) in fields {
        shell.insert(key.into(), value);
    }
    let has_subagent_task = state
        .pending_background_tasks
        .iter()
        .any(|task| text(task, "kind") == Some("subagent"));
    if state.running_subagent_count > 0 || has_subagent_task {
        shell.insert(
            "runningSubagentCount".into(),
            json!(state.running_subagent_count),
        );
    }
    shell.insert(
        "providerInstanceHistory".into(),
        json!(state.provider_instance_history),
    );
    shell.insert("goal".into(), state.goal.clone());
    shell.insert("itemCount".into(), json!(state.item_count));
    shell.insert("visibleItemCount".into(), json!(visible_item_count));
    copy(&mut shell, "createdAt");
    copy(&mut shell, "updatedAt");
    for key in ["archivedAt", "settledOverride", "settledAt"] {
        copy(&mut shell, key);
    }
    for key in [
        "unsettledAt",
        "snoozedUntil",
        "snoozedAt",
        "pinnedAt",
        "autoSettleDisabledAt",
        "pinOrderKey",
    ] {
        shell.insert(
            key.into(),
            present(thread, key).cloned().unwrap_or(Value::Null),
        );
    }
    let group = get(thread, "group");
    let truthy = |value: &Value| match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(text) => !text.is_empty(),
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        _ => true,
    };
    if let Some(group) = group.filter(|group| truthy(group)) {
        shell.insert("group".into(), group.clone());
    }
    if let Some(tags) =
        get(thread, "tags").filter(|tags| tags.as_array().is_some_and(|tags| !tags.is_empty()))
    {
        shell.insert("tags".into(), tags.clone());
    }
    if let Some(overrides) = get(thread, "toolOverrides") {
        shell.insert("toolOverrides".into(), overrides.clone());
    }
    copy(&mut shell, "lastVisitedAt");
    for key in [
        "opens",
        "titleRegeneration",
        "lastTitleRegeneration",
        "limitRecovery",
    ] {
        shell.insert(
            key.into(),
            present(thread, key).cloned().unwrap_or(Value::Null),
        );
    }
    copy(&mut shell, "deletedAt");
    Value::Object(shell)
}

/// `ShellThreadRow`, column by column.
struct ThreadRow(HashMap<&'static str, Value>);

const THREAD_COLUMNS: &[&str] = &[
    "thread_id",
    "payload_json",
    "fork_run_ids_json",
    "forked_from_run_source_thread_id",
    "worktree_path",
    "latest_run_id",
    "latest_run_status",
    "latest_run_requested_at",
    "latest_run_started_at",
    "latest_run_completed_at",
    "latest_run_stop_requested",
    "latest_run_background_wake",
    "active_run_id",
    "active_run_status",
    "activity_run_status",
    "activity_run_started_at",
    "last_error",
    "terminal_failure_payload_json",
    "blocking_run_id",
    "blocking_run_requested_at",
    "blocking_run_started_at",
    "blocking_run_completed_at",
    "blocking_run_stop_requested",
    "blocking_run_background_wake",
    "blocking_failure_payload_json",
    "pending_request_payload_json",
    "pending_secret_request_payload_json",
    "pending_link_request_payload_json",
    "latest_user_message_at",
    "latest_user_authored_message_at",
    "has_actionable_proposed_plan",
];

impl ThreadRow {
    fn read(row: &Row) -> rusqlite::Result<Self> {
        let mut columns = HashMap::new();
        for name in THREAD_COLUMNS {
            columns.insert(*name, column(row, name)?);
        }
        Ok(Self(columns))
    }
    fn get(&self, name: &str) -> &Value {
        self.0.get(name).unwrap_or(&Value::Null)
    }
    fn id(&self) -> String {
        self.get("thread_id")
            .as_str()
            .unwrap_or_default()
            .to_owned()
    }
    fn is_one(&self, name: &str) -> bool {
        self.get(name).as_i64() == Some(1)
    }
}

fn query_thread_rows(
    connection: &Connection,
    options: &ShellOptions,
    include_deleted: bool,
) -> Result<Vec<ThreadRow>, ReadError> {
    let (sql, parameters) = shell_sql::thread_rows(options, include_deleted);
    let mut statement = connection.prepare(&sql)?;
    let named: Vec<(&str, &dyn rusqlite::ToSql)> = parameters
        .iter()
        .map(|(name, value)| (*name, value as &dyn rusqlite::ToSql))
        .collect();
    let rows = statement.query_map(named.as_slice(), ThreadRow::read)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// `shellForkSourceIds`.
fn fork_source_ids(rows: &[&ThreadRow]) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for row in rows {
        if let Some(id) = row.get("forked_from_run_source_thread_id").as_str()
            && !ids.iter().any(|existing| existing == id)
        {
            ids.push(id.to_owned());
        }
    }
    ids
}

fn query_rows(
    connection: &Connection,
    sql: &str,
    parameters: &[&dyn rusqlite::ToSql],
    columns: &[&str],
) -> Result<Vec<Vec<Value>>, ReadError> {
    let mut statement = connection.prepare(sql)?;
    let rows = statement.query_map(parameters, |row| {
        columns
            .iter()
            .map(|name| column(row, name))
            .collect::<rusqlite::Result<Vec<_>>>()
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// `readShellSnapshot(options)` inside the caller's read transaction.
pub fn read_shell_snapshot(
    connection: &Connection,
    options: &ShellOptions,
) -> Result<ShellSnapshot, ReadError> {
    // readShellSnapshotRows
    let worktree_key = options
        .worktree_path
        .as_deref()
        .map(normalize_path_for_comparison);
    let target_rows: Vec<ThreadRow> = query_thread_rows(connection, options, false)?
        .into_iter()
        .filter(|row| match &worktree_key {
            None => true,
            Some(key) => row
                .get("worktree_path")
                .as_str()
                .is_some_and(|path| normalize_path_for_comparison(path) == *key),
        })
        .collect();
    let target_ids: HashSet<String> = target_rows.iter().map(ThreadRow::id).collect();
    let mut order: Vec<String> = Vec::new();
    let mut rows_by_id: HashMap<String, ThreadRow> = HashMap::new();
    for row in target_rows {
        let id = row.id();
        if !rows_by_id.contains_key(&id) {
            order.push(id.clone());
        }
        rows_by_id.insert(id, row);
    }
    let mut requested: HashSet<String> = target_ids.clone();
    let mut source_ids: Vec<String> = order.clone();
    loop {
        let source_rows: Vec<&ThreadRow> = source_ids
            .iter()
            .filter_map(|id| rows_by_id.get(id))
            .collect();
        if source_rows.is_empty() {
            break;
        }
        let next: Vec<String> = fork_source_ids(&source_rows)
            .into_iter()
            .filter(|id| !requested.contains(id))
            .collect();
        if next.is_empty() {
            break;
        }
        requested.extend(next.iter().cloned());
        let fetched = query_thread_rows(
            connection,
            &ShellOptions {
                thread_ids: Some(next),
                ..ShellOptions::default()
            },
            true,
        )?;
        source_ids = Vec::new();
        for row in fetched {
            let id = row.id();
            if !rows_by_id.contains_key(&id) {
                order.push(id.clone());
            }
            source_ids.push(id.clone());
            rows_by_id.insert(id, row);
        }
    }
    let thread_rows: Vec<&ThreadRow> = order.iter().filter_map(|id| rows_by_id.get(id)).collect();
    let thread_ids = shell_sql::id_list(&order);
    let fork_ids = shell_sql::id_list(&fork_source_ids(&thread_rows));
    let has_forks = !fork_source_ids(&thread_rows).is_empty();
    let has_threads = !order.is_empty();
    let run_rows = if has_forks {
        query_rows(
            connection,
            shell_sql::RUN_ROWS,
            &[&fork_ids],
            &["thread_id", "run_id", "ordinal", "rolled_back_at"],
        )?
    } else {
        Vec::new()
    };
    let item_count_rows = if has_forks {
        query_rows(
            connection,
            &shell_sql::run_item_counts(),
            &[&fork_ids],
            &["thread_id", "run_id", "item_count"],
        )?
    } else {
        Vec::new()
    };
    let shell_item_count_rows = if has_threads {
        query_rows(
            connection,
            &shell_sql::item_counts(),
            &[&thread_ids],
            &["thread_id", "item_count", "runless_item_count"],
        )?
    } else {
        Vec::new()
    };
    let sequence = query_rows(
        connection,
        shell_sql::SHELL_SEQUENCE,
        &[],
        &["snapshot_sequence"],
    )?;
    let provider_thread_rows = if has_threads {
        query_rows(
            connection,
            shell_sql::PROVIDER_THREAD_ROWS,
            &[&thread_ids],
            &["thread_id", "payload_json"],
        )?
    } else {
        Vec::new()
    };
    let active_run_ids: Vec<String> = thread_rows
        .iter()
        .filter(|row| row.get("active_run_status").as_str() == Some("running"))
        .filter_map(|row| row.get("active_run_id").as_str().map(str::to_owned))
        .collect();
    let pending_turn_item_rows = if has_threads {
        let active = shell_sql::id_list(&active_run_ids);
        let sql = shell_sql::pending_turn_item_rows(!active_run_ids.is_empty());
        let parameters: Vec<&dyn rusqlite::ToSql> = if active_run_ids.is_empty() {
            vec![&thread_ids]
        } else {
            vec![&thread_ids, &active]
        };
        query_rows(
            connection,
            &sql,
            &parameters,
            &[
                "thread_id",
                "payload_json",
                "owning_provider_instance_id",
                "owed_delivery",
            ],
        )?
    } else {
        Vec::new()
    };

    // decodeShellSnapshot: runMapsByThreadId
    let mut runs_by_thread: HashMap<String, HashMap<String, ShellRun>> = HashMap::new();
    for row in &run_rows {
        let rolled_back_at = make_unsafe(&row[3])?;
        runs_by_thread
            .entry(row[0].as_str().unwrap_or_default().to_owned())
            .or_default()
            .insert(
                row[1].as_str().unwrap_or_default().to_owned(),
                ShellRun {
                    ordinal: row[2].as_i64().unwrap_or_default(),
                    rolled_back_at: (!rolled_back_at.is_null()).then(|| millis(&rolled_back_at)),
                },
            );
    }
    let mut item_counts_by_thread: HashMap<String, Vec<(String, i64)>> = HashMap::new();
    for row in &item_count_rows {
        let counts = item_counts_by_thread
            .entry(row[0].as_str().unwrap_or_default().to_owned())
            .or_default();
        let run_id = row[1].as_str().unwrap_or_default().to_owned();
        let count = row[2].as_i64().unwrap_or_default();
        match counts.iter_mut().find(|(existing, _)| *existing == run_id) {
            Some(slot) => slot.1 = count,
            None => counts.push((run_id, count)),
        }
    }
    let shell_item_counts: HashMap<String, (i64, i64)> = shell_item_count_rows
        .iter()
        .map(|row| {
            (
                row[0].as_str().unwrap_or_default().to_owned(),
                (
                    row[1].as_i64().unwrap_or_default(),
                    row[2].as_i64().unwrap_or_default(),
                ),
            )
        })
        .collect();
    // pendingBackgroundDataByThreadId
    let mut provider_threads_by_thread: HashMap<String, Vec<Value>> = HashMap::new();
    for row in &provider_thread_rows {
        let provider_thread = decode_json("ProviderThread", &row[1])?;
        let row_thread = row[0].as_str().unwrap_or_default();
        let thread_id = if row_thread.is_empty() {
            match text(&provider_thread, "appThreadId") {
                Some(id) => id.to_owned(),
                None => continue,
            }
        } else {
            row_thread.to_owned()
        };
        provider_threads_by_thread
            .entry(thread_id)
            .or_default()
            .push(provider_thread);
    }
    let mut pending_items_by_thread: HashMap<String, Vec<Value>> = HashMap::new();
    for row in &pending_turn_item_rows {
        let mut item = decode_json("TurnItem", &row[1])?;
        if let Some(object) = item.as_object_mut() {
            if let Some(owner) = row[2].as_str() {
                object.insert("owningProviderInstanceId".into(), json!(owner));
            }
            if row[3].as_i64() == Some(1) {
                object.insert("owedDelivery".into(), Value::Bool(true));
            }
        }
        pending_items_by_thread
            .entry(row[0].as_str().unwrap_or_default().to_owned())
            .or_default()
            .push(item);
    }

    let maps = ShellMaps {
        runs_by_thread,
        item_counts_by_thread,
        shell_item_counts,
        provider_threads_by_thread,
        pending_items_by_thread,
    };
    let mut states = Vec::with_capacity(thread_rows.len());
    for row in &thread_rows {
        states.push(thread_state(row, &maps)?);
    }
    let by_id: HashMap<String, &ShellThreadState> = states
        .iter()
        .map(|state| {
            (
                text(&state.thread, "id").unwrap_or_default().to_owned(),
                state,
            )
        })
        .collect();
    let mut threads = Vec::new();
    let mut archived_threads = Vec::new();
    for state in &states {
        let id = text(&state.thread, "id").unwrap_or_default();
        if !target_ids.contains(id) {
            continue;
        }
        let shell = shell_from_state(state, visible_item_count(id, &by_id, &HashSet::new()));
        if get(&shell, "archivedAt").is_none_or(Value::is_null) {
            threads.push(shell);
        } else {
            archived_threads.push(shell);
        }
    }
    Ok(ShellSnapshot {
        snapshot_sequence: sequence
            .first()
            .map(|row| row[0].clone())
            .filter(|sequence| !sequence.is_null())
            .unwrap_or(json!(0)),
        threads,
        archived_threads,
    })
}

/// What `decodeShellSnapshot` gathered before the per-thread states.
struct ShellMaps {
    runs_by_thread: HashMap<String, HashMap<String, ShellRun>>,
    item_counts_by_thread: HashMap<String, Vec<(String, i64)>>,
    shell_item_counts: HashMap<String, (i64, i64)>,
    provider_threads_by_thread: HashMap<String, Vec<Value>>,
    pending_items_by_thread: HashMap<String, Vec<Value>>,
}

const NO_VALUES: &[Value] = &[];

/// `shellThreadStateFromRow`. Runs and their item counts are found by the row's id, the rest by
/// the decoded thread's.
fn thread_state(row: &ThreadRow, maps: &ShellMaps) -> Result<ShellThreadState, ReadError> {
    let thread = decode_json("AppThread", row.get("payload_json"))?;
    let thread_id = text(&thread, "id").unwrap_or_default().to_owned();
    let row_id = row.id();
    let provider_threads = maps
        .provider_threads_by_thread
        .get(&thread_id)
        .map_or(NO_VALUES, Vec::as_slice);
    let pending_items = maps
        .pending_items_by_thread
        .get(&thread_id)
        .map_or(NO_VALUES, Vec::as_slice);
    let (item_count, runless_item_count) = maps
        .shell_item_counts
        .get(&thread_id)
        .copied()
        .unwrap_or((0, 0));
    let runs_by_id = maps
        .runs_by_thread
        .get(&row_id)
        .cloned()
        .unwrap_or_default();
    let item_count_by_run_id = maps
        .item_counts_by_thread
        .get(&row_id)
        .cloned()
        .unwrap_or_default();
    let latest_user_authored_message_at = make_unsafe(row.get("latest_user_authored_message_at"))?;
    let mut waiting_cards = Vec::new();
    for column in [
        "pending_secret_request_payload_json",
        "pending_link_request_payload_json",
    ] {
        if !row.get(column).is_null() {
            waiting_cards.push(decode_json("TurnItem", row.get(column))?);
        }
    }
    waiting_cards.retain(|item| {
        text(item, "type") != Some("link_request")
            || link_card_still_asks(item, &latest_user_authored_message_at)
    });
    let mut pending_runtime_request = if row.get("pending_request_payload_json").is_null() {
        Value::Null
    } else {
        pending_runtime_request_summary(&decode_json(
            "RuntimeRequest",
            row.get("pending_request_payload_json"),
        )?)
    };
    if (pending_runtime_request.is_null()
        || text(&pending_runtime_request, "kind") == Some("user_input"))
        && !waiting_cards.is_empty()
    {
        // toSorted is stable: the first of the newest cards.
        let newest = waiting_cards
            .iter()
            .enumerate()
            .max_by(|(left_at, left), (right_at, right)| {
                millis(get(left, "updatedAt").unwrap_or(&Value::Null))
                    .cmp(&millis(get(right, "updatedAt").unwrap_or(&Value::Null)))
                    .then(right_at.cmp(left_at))
            })
            .map(|(_, card)| card);
        if let Some(card) = newest.and_then(secret_request_as_pending_input)
            && (pending_runtime_request.is_null()
                || millis(get(&card, "createdAt").unwrap_or(&Value::Null))
                    >= millis(get(&pending_runtime_request, "createdAt").unwrap_or(&Value::Null)))
        {
            pending_runtime_request = card;
        }
    }
    let mut terminal_failure_item = if row.get("terminal_failure_payload_json").is_null() {
        None
    } else {
        Some(decode_json(
            "TurnItem",
            row.get("terminal_failure_payload_json"),
        )?)
    };
    let mut latest_run_id = row.get("latest_run_id").clone();
    let mut latest_run_status = shell_status(row.get("latest_run_status"));
    let mut latest_run_requested_at = make_unsafe(row.get("latest_run_requested_at"))?;
    let mut latest_run_started_at = make_unsafe(row.get("latest_run_started_at"))?;
    let mut latest_run_completed_at = make_unsafe(row.get("latest_run_completed_at"))?;
    let mut latest_run_stop_requested = row.is_one("latest_run_stop_requested");
    let mut latest_run_background_wake = row.is_one("latest_run_background_wake");
    let last_error = row.get("last_error");
    if !row.get("blocking_run_id").is_null() && !row.get("blocking_failure_payload_json").is_null()
    {
        let blocking_failure =
            decode_json("TurnItem", row.get("blocking_failure_payload_json")).ok();
        let blocks_queue =
            thread_error_summary(error_failure(blocking_failure.as_ref()), last_error)
                .last_error_class
                == json!("usage_limit");
        if blocks_queue && blocking_failure.is_some() {
            terminal_failure_item = blocking_failure;
            latest_run_id = row.get("blocking_run_id").clone();
            latest_run_stop_requested = row.is_one("blocking_run_stop_requested");
            latest_run_background_wake = row.is_one("blocking_run_background_wake");
            latest_run_status = "failed";
            latest_run_requested_at = make_unsafe(row.get("blocking_run_requested_at"))?;
            latest_run_started_at = make_unsafe(row.get("blocking_run_started_at"))?;
            latest_run_completed_at = make_unsafe(row.get("blocking_run_completed_at"))?;
        }
    }
    let active_provider_thread_id = get(&thread, "activeProviderThreadId")
        .cloned()
        .unwrap_or(Value::Null);
    let latest_run_for_background =
        (!latest_run_id.is_null() && latest_run_status != "idle").then_some(latest_run_status);
    let pending_background_tasks = derive_pending_background_work(
        latest_run_for_background,
        provider_threads,
        pending_items,
        &active_provider_thread_id,
        !row.get("active_run_id").is_null(),
        get(&thread, "pullRequests"),
    );
    let undelivered: Vec<&Value> = pending_items
        .iter()
        .filter(|item| get(item, "owedDelivery") != Some(&Value::Bool(true)))
        .collect();
    let running_subagent_count = derive_running_subagent_count(
        latest_run_for_background,
        provider_threads,
        &undelivered,
        &active_provider_thread_id,
    );
    let active_running = row
        .get("active_run_id")
        .as_str()
        .filter(|_| row.get("active_run_status").as_str() == Some("running"));
    let activity_run_status = match row.get("activity_run_status").as_str() {
        Some(status @ ("preparing" | "starting" | "running" | "waiting")) => json!(status),
        _ => Value::Null,
    };
    Ok(ShellThreadState {
        latest_run_id,
        latest_run_status,
        latest_run_requested_at,
        latest_run_started_at,
        latest_run_completed_at,
        latest_run_stop_requested,
        latest_run_background_wake,
        active_run_id: row.get("active_run_id").clone(),
        blocked_on_thread_wait: blocked_on_thread_wait(active_running, pending_items),
        activity_run_started_at: make_unsafe(row.get("activity_run_started_at"))?,
        activity_run_status,
        error: thread_error_summary(error_failure(terminal_failure_item.as_ref()), last_error),
        pending_runtime_request,
        latest_user_message_at: make_unsafe(row.get("latest_user_message_at"))?,
        latest_user_authored_message_at,
        has_actionable_proposed_plan: row.is_one("has_actionable_proposed_plan"),
        pending_background_tasks,
        running_subagent_count,
        provider_instance_history: provider_instance_history(&thread_id, provider_threads),
        goal: provider_threads
            .iter()
            .find(|provider_thread| get(provider_thread, "id") == Some(&active_provider_thread_id))
            .and_then(|provider_thread| present(provider_thread, "goal"))
            .cloned()
            .unwrap_or(Value::Null),
        item_count,
        runless_item_count,
        runs_by_id,
        inherited_run_ids: if row.get("fork_run_ids_json").is_null() {
            None
        } else {
            Some(decode_run_ids(row.get("fork_run_ids_json"))?)
        },
        item_count_by_run_id,
        thread,
    })
}

/// A shell on the wire: `Schema.toCodecJson(OrchestrationV2ThreadShell)`.
pub fn encode_shell(shell: &Value) -> Result<Value, ReadError> {
    Schema::named("ThreadShell")
        .ok_or_else(|| ReadError::Encode("no ThreadShell schema".into()))?
        .encode(shell)
        .map_err(|issue| ReadError::Encode(format!("a shell does not encode: {issue:?}")))
}

#[cfg(test)]
mod tests {
    use super::resolve_t3_mcp_tool_id;

    #[test]
    fn tool_names_resolve_like_the_presentation_table() {
        for (name, expected) in [
            ("t3_thread_wait", Some("t3_thread_wait")),
            ("mcp__t5-code__t3_thread_wait", Some("t3_thread_wait")),
            ("mcp__other__t3_thread_wait", None),
            ("t5-code.delegate_task", Some("delegate_task")),
            ("T3 Code · delegate_task completed", None),
            ("t3code · delegate_task completed", Some("delegate_task")),
            ("t3-code-abc_def_t3_thread_wait", Some("t3_thread_wait")),
            ("mcp_t3_code__delegate_task", Some("delegate_task")),
            ("nothing", None),
        ] {
            assert_eq!(resolve_t3_mcp_tool_id(name).as_deref(), expected, "{name}");
        }
    }
}
