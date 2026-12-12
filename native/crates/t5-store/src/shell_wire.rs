//! The opt-in compact shell wire (`packages/contracts/src/orchestrationV2ShellWire.ts`): rows
//! without their default and derived fields (`compactShell`), and repeated ids moved into an `ids`
//! table (`compactIds`).

use std::collections::HashMap;

use serde_json::{Map, Value, json};

/// `THREAD_SHELL_WIRE_POLICY`'s `"null"` fields.
const THREAD_NULL_KEYS: &[&str] = &[
    "branch",
    "worktreePath",
    "forkedFrom",
    "activeProviderThreadId",
    "latestRunId",
    "latestRunRequestedAt",
    "latestRunStartedAt",
    "latestRunCompletedAt",
    "activeRunId",
    "activityRunStartedAt",
    "activityRunStatus",
    "lastError",
    "lastErrorClass",
    "lastErrorCode",
    "usageLimitResetAt",
    "pendingRuntimeRequest",
    "latestVisibleMessage",
    "latestUserMessageAt",
    "latestUserAuthoredMessageAt",
    "goal",
    "archivedAt",
    "settledOverride",
    "settledAt",
    "unsettledAt",
    "snoozedUntil",
    "snoozedAt",
    "limitRecovery",
    "pinnedAt",
    "autoSettleDisabledAt",
    "pinOrderKey",
    "lastVisitedAt",
    "opens",
    "titleRegeneration",
    "lastTitleRegeneration",
    "deletedAt",
];
const THREAD_EMPTY_ARRAY_KEYS: &[&str] = &["pendingBackgroundTasks", "providerInstanceHistory"];
const PROJECT_NULL_KEYS: &[&str] = &["defaultModelSelection"];
const PROJECT_EMPTY_ARRAY_KEYS: &[&str] = &["scripts"];
const LINEAGE_NULL_KEYS: &[&str] = &["parentThreadId", "relationshipToParent"];

/// `THREAD_SHELL_WIRE_POLICY`'s `{default}` fields.
fn thread_value_defaults() -> [(&'static str, Value); 11] {
    [
        ("createdBy", json!("user")),
        ("creationSource", json!("web")),
        ("runtimeMode", json!("full-access")),
        ("interactionMode", json!("default")),
        ("latestRunStopRequested", json!(false)),
        ("latestRunBackgroundWake", json!(false)),
        ("blockedOnThreadWait", json!(false)),
        ("status", json!("idle")),
        ("pendingGuestMessageCount", json!(0)),
        ("hasActionableProposedPlan", json!(false)),
        ("itemCount", json!(0)),
    ]
}

fn compact_by_defaults(
    out: &mut Map<String, Value>,
    null_keys: &[&str],
    value_defaults: &[(&str, Value)],
    empty_array_keys: &[&str],
) {
    for key in null_keys {
        if out.get(*key) == Some(&Value::Null) {
            out.shift_remove(*key);
        }
    }
    for (key, fallback) in value_defaults {
        if out
            .get(*key)
            .is_some_and(|value| same_number_or_value(value, fallback))
        {
            out.shift_remove(*key);
        }
    }
    for key in empty_array_keys {
        if out
            .get(*key)
            .and_then(Value::as_array)
            .is_some_and(Vec::is_empty)
        {
            out.shift_remove(*key);
        }
    }
}

/// `===` between JSON values (a number equals the same number written either way).
fn same_number_or_value(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => left.as_f64() == right.as_f64(),
        _ => left == right,
    }
}

/// `compactThreadShell`.
pub fn compact_thread_shell(row: &Map<String, Value>) -> Map<String, Value> {
    let mut out = row.clone();
    let item_count = row
        .get("itemCount")
        .filter(|count| count.is_number())
        .cloned()
        .unwrap_or(json!(0));
    let baseline = match row.get("settledAt") {
        Some(Value::String(settled)) => Some(Value::String(settled.clone())),
        _ => row.get("createdAt").cloned(),
    };
    compact_by_defaults(
        &mut out,
        THREAD_NULL_KEYS,
        &thread_value_defaults(),
        THREAD_EMPTY_ARRAY_KEYS,
    );
    let instance = out
        .get("modelSelection")
        .and_then(|selection| selection.get("instanceId"))
        .filter(|instance| instance.is_string())
        .cloned();
    if instance.is_some() && out.get("providerInstanceId") == instance.as_ref() {
        out.shift_remove("providerInstanceId");
    }
    if out
        .get("visibleItemCount")
        .is_some_and(|count| same_number_or_value(count, &item_count))
    {
        out.shift_remove("visibleItemCount");
    }
    if let Some(baseline @ Value::String(_)) = &baseline
        && out.get("updatedAt") == Some(baseline)
    {
        out.shift_remove("updatedAt");
    }
    if let Some(Value::Object(lineage)) = out.get("lineage") {
        let mut lineage = lineage.clone();
        for key in LINEAGE_NULL_KEYS {
            if lineage.get(*key) == Some(&Value::Null) {
                lineage.shift_remove(*key);
            }
        }
        if lineage.get("rootThreadId").is_some() && lineage.get("rootThreadId") == out.get("id") {
            lineage.shift_remove("rootThreadId");
        }
        if lineage.is_empty() {
            out.shift_remove("lineage");
        } else {
            out.insert("lineage".into(), Value::Object(lineage));
        }
    }
    out
}

/// `compactProjectShell`.
pub fn compact_project_shell(row: &Map<String, Value>) -> Map<String, Value> {
    let mut out = row.clone();
    compact_by_defaults(&mut out, PROJECT_NULL_KEYS, &[], PROJECT_EMPTY_ARRAY_KEYS);
    if let Some(created @ Value::String(_)) = out.get("createdAt").cloned()
        && out.get("updatedAt") == Some(&created)
    {
        out.shift_remove("updatedAt");
    }
    out
}

/// `compactSnapshotContainer`.
fn compact_snapshot_container(
    container: &Map<String, Value>,
    empty_arrays: &[&str],
) -> Map<String, Value> {
    let mut out = container.clone();
    let rows = |value: &mut Value, compact: fn(&Map<String, Value>) -> Map<String, Value>| {
        if let Value::Array(rows) = value {
            for row in rows.iter_mut() {
                if let Value::Object(object) = row {
                    *row = Value::Object(compact(object));
                }
            }
        }
    };
    if let Some(projects) = out.get_mut("projects") {
        rows(projects, compact_project_shell);
    }
    for key in ["threads", "archivedThreads"] {
        if let Some(threads) = out.get_mut(key) {
            rows(threads, compact_thread_shell);
        }
    }
    for key in empty_arrays {
        if out
            .get(*key)
            .and_then(Value::as_array)
            .is_some_and(Vec::is_empty)
        {
            out.shift_remove(*key);
        }
    }
    out
}

const PROJECT_INTERN_KEYS: &[&str] = &["id", "workspaceRoot"];
const THREAD_INTERN_KEYS: &[&str] = &[
    "id",
    "projectId",
    "providerInstanceId",
    "branch",
    "worktreePath",
    "activeProviderThreadId",
    "latestRunId",
    "activeRunId",
];

/// Strings of two or more UTF-16 units, counted the way `collectStrings` sees them.
fn observe(value: Option<&Value>, counts: &mut HashMap<String, usize>) {
    if let Some(Value::String(text)) = value
        && text.encode_utf16().count() >= 2
    {
        *counts.entry(text.clone()).or_default() += 1;
    }
}

fn observe_selection(selection: Option<&Value>, counts: &mut HashMap<String, usize>) {
    if let Some(Value::Object(selection)) = selection {
        observe(selection.get("instanceId"), counts);
        observe(selection.get("model"), counts);
    }
}

fn each_row<'a>(
    container: &'a Map<String, Value>,
    key: &str,
) -> impl Iterator<Item = &'a Map<String, Value>> {
    container
        .get(key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_object)
}

/// `collectStrings`.
fn collect_strings(container: &Map<String, Value>) -> HashMap<String, usize> {
    let mut counts = HashMap::new();
    for project in each_row(container, "projects") {
        for key in PROJECT_INTERN_KEYS {
            observe(project.get(*key), &mut counts);
        }
        observe_selection(project.get("defaultModelSelection"), &mut counts);
    }
    for key in ["threads", "archivedThreads"] {
        for thread in each_row(container, key) {
            for key in THREAD_INTERN_KEYS {
                observe(thread.get(*key), &mut counts);
            }
            observe_selection(thread.get("modelSelection"), &mut counts);
            if let Some(Value::Object(lineage)) = thread.get("lineage") {
                observe(lineage.get("parentThreadId"), &mut counts);
                observe(lineage.get("rootThreadId"), &mut counts);
            }
            if let Some(Value::Array(history)) = thread.get("providerInstanceHistory") {
                for entry in history {
                    observe(Some(entry), &mut counts);
                }
            }
        }
    }
    let observe_counts = |entries: Option<&Value>, counts: &mut HashMap<String, usize>| {
        for entry in entries.and_then(Value::as_array).into_iter().flatten() {
            if let Value::Object(entry) = entry {
                observe(entry.get("projectId"), counts);
            }
        }
    };
    if let Some(Value::Object(older)) = container.get("olderSettled") {
        observe_counts(older.get("counts"), &mut counts);
    }
    observe_counts(container.get("counts"), &mut counts);
    counts
}

struct Interner {
    counts: HashMap<String, usize>,
    ids: Vec<String>,
    index: HashMap<String, usize>,
}

impl Interner {
    fn reference(&mut self, value: &Value) -> Value {
        let Value::String(text) = value else {
            return value.clone();
        };
        if self.counts.get(text).copied().unwrap_or(0) < 2 {
            return value.clone();
        }
        let position = *self.index.entry(text.clone()).or_insert_with(|| {
            self.ids.push(text.clone());
            self.ids.len() - 1
        });
        json!(position)
    }

    fn keys(&mut self, row: &mut Map<String, Value>, keys: &[&str]) {
        for key in keys {
            if let Some(value) = row.get(*key).cloned() {
                row.insert((*key).into(), self.reference(&value));
            }
        }
    }

    fn selection(&mut self, row: &mut Map<String, Value>, key: &str) {
        let Some(Value::Object(selection)) = row.get(key).cloned() else {
            return;
        };
        let mut changed = selection.clone();
        for field in ["instanceId", "model"] {
            // `ref(undefined)` stays undefined, which the spread then leaves out.
            if let Some(value) = selection.get(field) {
                changed.insert(field.into(), self.reference(value));
            }
        }
        if changed != selection {
            row.insert(key.into(), Value::Object(changed));
        }
    }

    fn counts(&mut self, entries: &mut Value) {
        if let Value::Array(entries) = entries {
            for entry in entries.iter_mut() {
                if let Value::Object(entry) = entry
                    && let Some(project) = entry.get("projectId").cloned()
                {
                    entry.insert("projectId".into(), self.reference(&project));
                }
            }
        }
    }
}

/// `internSnapshotStrings`.
fn intern_snapshot_strings(container: &Map<String, Value>) -> (Map<String, Value>, Vec<String>) {
    let mut interner = Interner {
        counts: collect_strings(container),
        ids: Vec::new(),
        index: HashMap::new(),
    };
    let mut out = container.clone();
    if let Some(Value::Array(projects)) = out.get_mut("projects") {
        for project in projects.iter_mut() {
            if let Value::Object(project) = project {
                interner.keys(project, PROJECT_INTERN_KEYS);
                interner.selection(project, "defaultModelSelection");
            }
        }
    }
    for key in ["threads", "archivedThreads"] {
        if let Some(Value::Array(threads)) = out.get_mut(key) {
            for thread in threads.iter_mut() {
                let Value::Object(thread) = thread else {
                    continue;
                };
                interner.keys(thread, THREAD_INTERN_KEYS);
                interner.selection(thread, "modelSelection");
                if let Some(Value::Object(lineage)) = thread.get_mut("lineage") {
                    for key in ["parentThreadId", "rootThreadId"] {
                        if let Some(value) = lineage.get(key).cloned() {
                            lineage.insert(key.into(), interner.reference(&value));
                        }
                    }
                }
                if let Some(Value::Array(history)) = thread.get_mut("providerInstanceHistory") {
                    for entry in history.iter_mut() {
                        *entry = interner.reference(entry);
                    }
                }
            }
        }
    }
    if let Some(Value::Object(older)) = out.get_mut("olderSettled")
        && let Some(counts) = older.get_mut("counts")
    {
        interner.counts(counts);
    }
    if let Some(counts) = out.get_mut("counts") {
        interner.counts(counts);
    }
    (out, interner.ids)
}

/// The `withCompactShellWire` encode of a snapshot-kind value whose container is the value
/// itself (`key: null`), the markers already left out of `value`.
pub fn compact_snapshot(
    value: Map<String, Value>,
    empty_arrays: &[&str],
    compact_shell: bool,
    compact_ids: bool,
) -> Map<String, Value> {
    let mut out = value;
    if compact_shell {
        out = compact_snapshot_container(&out, empty_arrays);
        out.insert("compactShell".into(), Value::Bool(true));
    }
    if compact_ids {
        let (container, ids) = intern_snapshot_strings(&out);
        if !ids.is_empty() {
            out = container;
            out.insert("ids".into(), json!(ids));
        }
    }
    out
}

/// The `withCompactShellWire` encode of a snapshot-kind value whose container sits under `key`
/// (a stream item's `snapshot`), the markers already left out of `value`.
pub fn compact_keyed_snapshot(
    value: Map<String, Value>,
    key: &str,
    empty_arrays: &[&str],
    compact_shell: bool,
    compact_ids: bool,
) -> Map<String, Value> {
    let mut out = value;
    if compact_shell {
        if let Some(Value::Object(container)) = out.get(key) {
            let compacted = compact_snapshot_container(container, empty_arrays);
            out.insert(key.to_owned(), Value::Object(compacted));
        }
        out.insert("compactShell".into(), Value::Bool(true));
    }
    if compact_ids && let Some(Value::Object(container)) = out.get(key) {
        let (container, ids) = intern_snapshot_strings(container);
        if !ids.is_empty() {
            out.insert(key.to_owned(), Value::Object(container));
            out.insert("ids".into(), json!(ids));
        }
    }
    out
}
