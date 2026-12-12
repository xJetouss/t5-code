//! `orchestration.subscribeShell` for a subscriber without `afterSequence` (`ws.ts`
//! `subscribeOrchestrationV2Shell`, `orchestration-v2/ShellStream.ts`). The first items are the
//! subscriber's snapshot; later ones come from the application events the Node server commits,
//! read from the database after the last sequence sent.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Instant;

use rusqlite::Connection;
use serde_json::{Map, Value, json};
use t5_schema::{Schema, epoch_millis, iso_string};

use crate::shell_sql::{self, Location, ShellOptions};
use crate::{InvalidPayload, ReadError, encode_id, enrichment, projects, shell, shell_wire};

/// `OrchestrationV2SubscribeShellInput`.
#[derive(Clone, Debug, Default)]
pub struct SubscribeInput {
    pub after_sequence: Option<i64>,
    pub request_completion_marker: bool,
    pub omit_idle_subagents: bool,
    pub omit_older_settled: bool,
    pub compact_shell: bool,
    pub compact_ids: bool,
    pub accept_shell_deltas: bool,
    pub http_snapshot_fallback: bool,
    pub known_project_identities: Option<String>,
}

pub fn decode_subscribe_input(payload: &Value) -> Result<SubscribeInput, InvalidPayload> {
    let Some(object) = payload.as_object() else {
        return Err(InvalidPayload("the payload must be an object".into()));
    };
    let flag = |name: &str| match object.get(name) {
        None => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(InvalidPayload(format!("{name} must be a boolean"))),
    };
    let after_sequence = match object.get("afterSequence") {
        None => None,
        Some(value) => match value.as_f64() {
            Some(number) if number >= 0.0 && number.fract() == 0.0 => Some(number as i64),
            _ => {
                return Err(InvalidPayload(
                    "afterSequence must be a non-negative integer".into(),
                ));
            }
        },
    };
    if object
        .get("httpSnapshotFallback")
        .is_some_and(|value| value != &Value::Bool(true))
    {
        return Err(InvalidPayload("httpSnapshotFallback must be true".into()));
    }
    if object
        .get("knownProjectIdentities")
        .is_some_and(|value| !value.is_string())
    {
        return Err(InvalidPayload(
            "knownProjectIdentities must be a string".into(),
        ));
    }
    Ok(SubscribeInput {
        after_sequence,
        request_completion_marker: flag("requestCompletionMarker")?,
        omit_idle_subagents: flag("omitIdleSubagents")?,
        omit_older_settled: flag("omitOlderSettled")?,
        compact_shell: flag("compactShell")?,
        compact_ids: flag("compactIds")?,
        accept_shell_deltas: flag("acceptShellDeltas")?,
        http_snapshot_fallback: object.contains_key("httpSnapshotFallback"),
        known_project_identities: object
            .get("knownProjectIdentities")
            .and_then(Value::as_str)
            .map(str::to_owned),
    })
}

const NEWEST_SETTLED_KEPT: usize = 25;
const UNCHANGED_THREAD_SHELL_RESEND_MS: u128 = 5_000;
const MAX_SHELL_PATCH_FIELDS: usize = 12;
const MAX_TRACKED_SHELL_THREADS: usize = 2_048;
const SHELL_EVENT_BATCH_SIZE: usize = 512;
const LIVE_SHELL_STATUSES: [&str; 5] = ["queued", "preparing", "starting", "running", "waiting"];

/// `ACKNOWLEDGED_THREAD_EVENTS`: optimistic client updates wait for these.
const ACKNOWLEDGED_THREAD_EVENTS: [&str; 11] = [
    "thread.settled",
    "thread.unsettled",
    "thread.snoozed",
    "thread.unsnoozed",
    "thread.auto-settle-set",
    "thread.pinned",
    "thread.unpinned",
    "thread.pin-reordered",
    "thread.active-reordered",
    "thread.model-selection-updated",
    "thread.provider-switched",
];

fn indexed_field(path: &str) -> String {
    format!("CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '{path}') END")
}

/// `listActiveShellIndex`: what the trims read from every active thread.
fn index_sql() -> String {
    let field = indexed_field;
    format!(
        "SELECT
  t.thread_id,
  t.project_id,
  {rel} AS relationship_to_parent,
  {parent} AS parent_thread_id,
  {root} AS root_thread_id,
  {side} AS side_chat,
  {env} AS delegated_from_environment_id,
  {dthread} AS delegated_from_thread_id,
  {settled_override} AS settled_override,
  {settled_at} AS settled_at,
  {pinned_at} AS pinned_at,
  {snoozed_until} AS snoozed_until,
  (
    t.thread_id IN (
      SELECT r.thread_id FROM orchestration_v2_projection_runs r
      WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
    )
    OR t.thread_id IN (
      SELECT r.thread_id FROM orchestration_v2_projection_runs r
      WHERE CASE WHEN json_valid(r.payload_json)
        THEN json_type(r.payload_json, '$.delegatedCompletion.delivery') = 'object'
        ELSE 0 END
    )
    OR t.thread_id IN (
      SELECT request.thread_id FROM orchestration_v2_projection_runtime_requests request
      WHERE request.status = 'pending'
    )
    OR t.thread_id IN (
      SELECT item.thread_id
      FROM orchestration_v2_projection_turn_items item
        INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx
      WHERE item.type IN ('command_execution', 'dynamic_tool', 'subagent')
        AND item.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
    )
    OR t.thread_id IN (
      SELECT link_request.thread_id FROM orchestration_v2_projection_turn_items link_request
      WHERE link_request.type = 'link_request' AND link_request.status = 'waiting'
    )
    OR t.thread_id IN (
      SELECT provider_thread.thread_id
      FROM orchestration_v2_projection_provider_threads provider_thread
      WHERE CASE WHEN json_valid(provider_thread.payload_json)
        THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
        ELSE 0 END
    )
    OR CASE WHEN {pull_requests} IS NOT NULL
      THEN EXISTS (
        SELECT 1 FROM json_each(t.payload_json, '$.pullRequests') link
        WHERE json_type(link.value, '$.watch') IS NOT NULL
      )
      ELSE 0 END
  ) AS may_be_live,
  t.thread_id IN (
    SELECT subagent.thread_id FROM orchestration_v2_projection_subagents subagent
    WHERE subagent.origin = 'app_owned'
      AND subagent.child_thread_id IS NULL
      AND json_type(subagent.payload_json, '$.remoteChild') = 'object'
  ) AS has_remote_tasks
FROM orchestration_v2_projection_threads t
WHERE t.deleted_at IS NULL
  AND t.archived_at IS NULL
ORDER BY t.updated_at ASC, t.thread_id ASC",
        rel = field("$.lineage.relationshipToParent"),
        parent = field("$.lineage.parentThreadId"),
        root = field("$.lineage.rootThreadId"),
        side = field("$.lineage.sideChat"),
        env = field("$.delegatedFrom.environmentId"),
        dthread = field("$.delegatedFrom.threadId"),
        settled_override = field("$.settledOverride"),
        settled_at = field("$.settledAt"),
        pinned_at = field("$.pinnedAt"),
        snoozed_until = field("$.snoozedUntil"),
        pull_requests = "CASE WHEN json_valid(t.payload_json) THEN json_type(t.payload_json, '$.pullRequests[0]') END",
    )
}

/// What the trims read from a thread: an index entry or a shell.
#[derive(Clone, Debug)]
struct TrimRow {
    id: String,
    project_id: String,
    subagent: bool,
    parent: Option<String>,
    root: String,
    /// `isListedThreadLineage`; the index has no `workflowStep`.
    listed: bool,
    side_chat: bool,
    delegated: bool,
    settled: bool,
    settled_at: Option<i64>,
    has_remote_tasks: bool,
    pinned: bool,
    snoozed: bool,
    may_be_live: bool,
}

impl TrimRow {
    /// `isOlderSettledThreadShell`.
    fn older_settled(&self, before_ms: i64) -> bool {
        self.listed
            && !self.delegated
            && self.settled
            && self.settled_at.is_some_and(|at| at < before_ms)
    }

    fn from_shell(shell: &Value) -> Self {
        let lineage = &shell["lineage"];
        let text = |value: &Value| value.as_str().map(str::to_owned);
        let subagent = lineage["relationshipToParent"] == "subagent";
        TrimRow {
            id: text(&shell["id"]).unwrap_or_default(),
            project_id: text(&shell["projectId"]).unwrap_or_default(),
            subagent,
            parent: text(&lineage["parentThreadId"]),
            root: text(&lineage["rootThreadId"]).unwrap_or_default(),
            listed: is_listed(lineage),
            side_chat: lineage["sideChat"] == true,
            delegated: !shell["delegatedFrom"].is_null(),
            settled: shell["settledOverride"] == "settled",
            settled_at: shell["settledAt"].as_str().and_then(epoch_millis),
            has_remote_tasks: false,
            pinned: !shell["pinnedAt"].is_null(),
            snoozed: !shell["snoozedUntil"].is_null(),
            may_be_live: false,
        }
    }
}

/// `isListedThreadLineage`.
fn is_listed(lineage: &Value) -> bool {
    lineage["relationshipToParent"] != "subagent"
        && lineage["sideChat"] != true
        && lineage["workflowStep"] != true
}

/// `isLiveSubagentShell`.
fn is_live_subagent_shell(shell: &Value) -> bool {
    !shell["activityRunStatus"].is_null()
        || shell["status"]
            .as_str()
            .is_some_and(|status| LIVE_SHELL_STATUSES.contains(&status))
        || shell.get("pendingRuntimeRequest") != Some(&Value::Null)
        || shell["pendingBackgroundTasks"]
            .as_array()
            .is_some_and(|tasks| !tasks.is_empty())
}

fn read_index(connection: &Connection) -> Result<Vec<TrimRow>, ReadError> {
    let mut statement = connection.prepare(&index_sql())?;
    let rows = statement.query_map([], |row| {
        let text = |index: usize| -> rusqlite::Result<Option<String>> {
            Ok(match row.get_ref(index)? {
                rusqlite::types::ValueRef::Text(text) => {
                    Some(String::from_utf8_lossy(text).into_owned())
                }
                rusqlite::types::ValueRef::Integer(number) => Some(number.to_string()),
                rusqlite::types::ValueRef::Real(number) => Some(number.to_string()),
                _ => None,
            })
        };
        let integer = |index: usize| -> rusqlite::Result<Option<i64>> {
            Ok(match row.get_ref(index)? {
                rusqlite::types::ValueRef::Integer(number) => Some(number),
                _ => None,
            })
        };
        let relationship = text(2)?;
        let subagent = relationship.as_deref() == Some("subagent");
        let side_chat = integer(5)? == Some(1);
        let settled_override = text(8)?;
        Ok(TrimRow {
            id: text(0)?.unwrap_or_default(),
            project_id: text(1)?.unwrap_or_default(),
            subagent,
            parent: text(3)?,
            root: text(4)?.unwrap_or_default(),
            listed: !subagent && !side_chat,
            side_chat,
            delegated: text(6)?.is_some() && text(7)?.is_some(),
            settled: settled_override.as_deref() == Some("settled"),
            settled_at: text(9)?.as_deref().and_then(epoch_millis),
            has_remote_tasks: integer(13)? == Some(1),
            pinned: text(10)?.is_some(),
            snoozed: text(11)?.is_some(),
            may_be_live: integer(12)? == Some(1),
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// `ShellTrimFacts`.
struct Facts {
    subagent_ids: HashSet<String>,
    remote_task_parent_ids: HashSet<String>,
    nested_subagent_ancestor_ids: HashSet<String>,
    older_settled_before_ms: Option<i64>,
    older_settled_counts: Vec<(String, u64)>,
}

/// `shellTrimFacts`.
fn trim_facts(rows: &[TrimRow]) -> Facts {
    let mut subagent_parent_ids = HashSet::new();
    let mut subagent_ids = HashSet::new();
    let mut remote_task_parent_ids = HashSet::new();
    let mut settled_times = Vec::new();
    for row in rows {
        if row.has_remote_tasks {
            remote_task_parent_ids.insert(row.id.clone());
        }
        if row.subagent {
            subagent_ids.insert(row.id.clone());
            if let Some(parent) = &row.parent {
                subagent_parent_ids.insert(parent.clone());
            }
        } else if row.listed
            && row.settled
            && let Some(at) = row.settled_at
        {
            settled_times.push(at);
        }
    }
    settled_times.sort_by(|left, right| right.cmp(left));
    let before = settled_times
        .get(NEWEST_SETTLED_KEPT - 1)
        .or(settled_times.last())
        .copied();
    let mut counts: Vec<(String, u64)> = Vec::new();
    let mut nested = HashSet::new();
    for row in rows {
        if let Some(before) = before
            && row.older_settled(before)
        {
            match counts
                .iter_mut()
                .find(|(project, _)| *project == row.project_id)
            {
                Some((_, count)) => *count += 1,
                None => counts.push((row.project_id.clone(), 1)),
            }
        }
        if row.subagent && subagent_parent_ids.contains(&row.id) {
            if let Some(parent) = &row.parent {
                nested.insert(parent.clone());
            }
            nested.insert(row.root.clone());
        }
    }
    Facts {
        subagent_ids,
        remote_task_parent_ids,
        nested_subagent_ancestor_ids: nested,
        older_settled_before_ms: before,
        older_settled_counts: counts,
    }
}

/// `subagentChainIds`: the kept subagents and every subagent above them.
fn subagent_chain_ids(rows: &[TrimRow], keep: impl Fn(&TrimRow) -> bool) -> HashSet<String> {
    let by_id: HashMap<&str, &TrimRow> = rows.iter().map(|row| (row.id.as_str(), row)).collect();
    let mut kept = HashSet::new();
    for row in rows {
        if !row.subagent || !keep(row) {
            continue;
        }
        let mut current = Some(row);
        while let Some(at) = current {
            if !at.subagent || kept.contains(&at.id) {
                break;
            }
            kept.insert(at.id.clone());
            current = at
                .parent
                .as_deref()
                .and_then(|parent| by_id.get(parent).copied());
        }
    }
    kept
}

/// `hiddenChildAncestorIds`.
fn hidden_child_ancestor_ids<'a>(rows: impl Iterator<Item = &'a TrimRow>) -> HashSet<String> {
    let mut ids = HashSet::new();
    for row in rows {
        if row.listed {
            continue;
        }
        if let Some(parent) = &row.parent {
            ids.insert(parent.clone());
        }
        ids.insert(row.root.clone());
    }
    ids
}

/// `shellSubscriberThreadIds`: a superset of the threads the trims keep.
fn subscriber_thread_ids(index: &[TrimRow], input: &SubscribeInput) -> Vec<String> {
    let facts = trim_facts(index);
    let kept = subagent_chain_ids(index, |entry| {
        !input.omit_idle_subagents || entry.may_be_live || entry.has_remote_tasks
    });
    let ancestors = hidden_child_ancestor_ids(
        index
            .iter()
            .filter(|entry| kept.contains(&entry.id) || entry.side_chat),
    );
    let before = facts.older_settled_before_ms;
    index
        .iter()
        .filter(|entry| {
            if entry.subagent {
                return kept.contains(&entry.id);
            }
            !input.omit_older_settled
                || before.is_none_or(|before| !entry.older_settled(before))
                || entry.pinned
                || entry.snoozed
                || entry.may_be_live
                || entry.has_remote_tasks
                || ancestors.contains(&entry.id)
                || facts.nested_subagent_ancestor_ids.contains(&entry.id)
        })
        .map(|entry| entry.id.clone())
        .collect()
}

/// `trimShellSnapshot`: the threads it keeps and its `olderSettled`.
fn trim_threads(
    threads: Vec<Value>,
    facts: &Facts,
    input: &SubscribeInput,
    sequence: i64,
    now_ms: i64,
) -> (Vec<Value>, Option<Value>) {
    let mut threads = threads;
    if input.omit_idle_subagents {
        let rows: Vec<TrimRow> = threads.iter().map(TrimRow::from_shell).collect();
        let live: HashSet<&str> = threads
            .iter()
            .filter(|thread| is_live_subagent_shell(thread))
            .filter_map(|thread| thread["id"].as_str())
            .collect();
        let kept = subagent_chain_ids(&rows, |row| {
            live.contains(row.id.as_str()) || facts.remote_task_parent_ids.contains(&row.id)
        });
        threads = threads
            .into_iter()
            .zip(rows)
            .filter(|(_, row)| !row.subagent || kept.contains(&row.id))
            .map(|(thread, _)| thread)
            .collect();
    }
    if !input.omit_older_settled {
        return (threads, None);
    }
    let before = facts.older_settled_before_ms.unwrap_or(now_ms);
    let rows: Vec<TrimRow> = threads.iter().map(TrimRow::from_shell).collect();
    let ancestors = hidden_child_ancestor_ids(rows.iter());
    let kept: Vec<Value> = threads
        .into_iter()
        .zip(rows)
        .filter(|(thread, row)| {
            !row.older_settled(before)
                || row.pinned
                || thread["snoozedUntil"]
                    .as_str()
                    .and_then(epoch_millis)
                    .is_some_and(|until| until > now_ms)
                || is_live_subagent_shell(thread)
                || ancestors.contains(&row.id)
                || facts.nested_subagent_ancestor_ids.contains(&row.id)
                || facts.remote_task_parent_ids.contains(&row.id)
        })
        .map(|(thread, _)| thread)
        .collect();
    let counts: Vec<Value> = facts
        .older_settled_counts
        .iter()
        .map(|(project, count)| json!({ "projectId": project, "count": count }))
        .collect();
    let older = json!({
        "before": iso_string(before),
        "asOfSequence": sequence,
        "counts": counts,
    });
    (kept, Some(older))
}

/// A subscriber's snapshot with its enrichment (`loadSnapshot` in `ws.ts`).
#[derive(Clone)]
struct Loaded {
    snapshot: Snapshot,
    subagent_ids: HashSet<String>,
    resolved_roots: Vec<String>,
}

/// `OrchestrationV2ShellSnapshot`, threads as shells, projects already encoded.
#[derive(Clone, Debug)]
struct Snapshot {
    sequence: i64,
    threads: Vec<Value>,
    projects: Vec<Value>,
    older_settled: Option<Value>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

fn load_snapshot(connection: &mut Connection, input: &SubscribeInput) -> Result<Loaded, ReadError> {
    let trims = input.omit_idle_subagents || input.omit_older_settled;
    let transaction = connection.transaction()?;
    let index = if trims {
        Some(read_index(&transaction)?)
    } else {
        None
    };
    let threads = shell::read_shell_snapshot(
        &transaction,
        &ShellOptions {
            location: Some(Location::Active),
            thread_ids: index
                .as_ref()
                .map(|index| subscriber_thread_ids(index, input)),
            ..ShellOptions::default()
        },
    );
    // Node decodes thread rows after the transaction, so a project row fails the read first.
    let project_rows = projects::project_rows(&transaction)?;
    let sequence: Option<i64> =
        transaction.query_row(shell_sql::APPLICATION_SEQUENCE, [], |row| row.get(0))?;
    transaction.commit()?;
    let sequence = sequence.unwrap_or(0);
    let threads = threads?.threads;
    let facts = match &index {
        Some(index) => trim_facts(index),
        None => trim_facts(&threads.iter().map(TrimRow::from_shell).collect::<Vec<_>>()),
    };
    let (threads, older_settled) = if trims {
        trim_threads(threads, &facts, input, sequence, now_ms())
    } else {
        (threads, None)
    };
    let (projects, resolved_roots) = projects::enrich_project_shells(&project_rows)?;
    remember_project_roots(&projects);
    Ok(Loaded {
        snapshot: Snapshot {
            sequence,
            threads,
            projects,
            older_settled,
        },
        subagent_ids: facts.subagent_ids,
        resolved_roots,
    })
}

/// A stream item before the wire options (`OrchestrationV2ShellStreamItem`).
#[derive(Clone, Debug)]
enum Item {
    Snapshot {
        snapshot: Snapshot,
        resolved_roots: Option<Vec<String>>,
    },
    Synchronized {
        through: Option<i64>,
    },
    SnapshotRequired,
    ThreadUpdated {
        sequence: i64,
        thread: Value,
        acknowledges_command: bool,
    },
    ThreadRemoved {
        sequence: i64,
        thread_id: String,
    },
    ProjectUpdated {
        sequence: i64,
        project: Value,
    },
    ProjectRemoved {
        sequence: i64,
        project_id: String,
    },
}

impl Item {
    /// `bufferShellLiveStream`'s key: one waiting item per row.
    fn buffer_key(&self) -> String {
        match self {
            Item::ThreadUpdated { thread, .. } => {
                format!("thread:active:{}", thread["id"].as_str().unwrap_or_default())
            }
            Item::ThreadRemoved { thread_id, .. } => format!("thread:active:{thread_id}"),
            Item::ProjectUpdated { project, .. } => {
                format!("project:{}", project["id"].as_str().unwrap_or_default())
            }
            Item::ProjectRemoved { project_id, .. } => format!("project:{project_id}"),
            Item::Snapshot { .. } | Item::Synchronized { .. } | Item::SnapshotRequired => {
                String::new()
            }
        }
    }

    fn sequence(&self) -> Option<i64> {
        match self {
            Item::ThreadUpdated { sequence, .. }
            | Item::ThreadRemoved { sequence, .. }
            | Item::ProjectUpdated { sequence, .. }
            | Item::ProjectRemoved { sequence, .. } => Some(*sequence),
            Item::Snapshot { .. } | Item::Synchronized { .. } | Item::SnapshotRequired => None,
        }
    }
}

/// `enrichmentSnapshotItem`.
fn enrichment_item(snapshot: &Snapshot, roots: &[String]) -> Item {
    let mut unique: Vec<String> = Vec::new();
    for root in roots {
        if !unique.contains(root) {
            unique.push(root.clone());
        }
    }
    Item::Snapshot {
        snapshot: Snapshot {
            sequence: snapshot.sequence,
            threads: Vec::new(),
            projects: snapshot
                .projects
                .iter()
                .filter(|project| {
                    project["workspaceRoot"]
                        .as_str()
                        .is_some_and(|root| unique.iter().any(|known| known == root))
                })
                .cloned()
                .collect(),
            older_settled: snapshot.older_settled.clone(),
        },
        resolved_roots: Some(unique),
    }
}

/// `shellStreamItemsFromInitialSnapshot`.
fn initial_items(loaded: &Loaded) -> Vec<Item> {
    let authoritative = Item::Snapshot {
        snapshot: loaded.snapshot.clone(),
        resolved_roots: None,
    };
    if loaded.resolved_roots.is_empty() {
        return vec![authoritative];
    }
    let has_identity = |root: &str| {
        let mut matched = false;
        for project in &loaded.snapshot.projects {
            if project["workspaceRoot"].as_str() != Some(root) {
                continue;
            }
            matched = true;
            if project["repositoryIdentity"].is_null() {
                return false;
            }
        }
        matched
    };
    let mut confirm_null: Vec<String> = Vec::new();
    for root in &loaded.resolved_roots {
        if !confirm_null.contains(root) && !has_identity(root) {
            confirm_null.push(root.clone());
        }
    }
    if confirm_null.is_empty() {
        return vec![authoritative];
    }
    vec![
        authoritative,
        enrichment_item(&loaded.snapshot, &confirm_null),
    ]
}

/// `ShellChainState` of `guardShellChains`.
struct ChainState {
    held: HashMap<String, Option<String>>,
    complete: bool,
    covered_through: i64,
    absent: HashSet<String>,
}

fn next_in_walk(thread: &Value) -> Option<String> {
    if is_listed(&thread["lineage"]) {
        None
    } else {
        thread["lineage"]["parentThreadId"]
            .as_str()
            .map(str::to_owned)
    }
}

fn needs_chain(thread: &Value) -> bool {
    !is_listed(&thread["lineage"]) && is_live_subagent_shell(thread)
}

fn first_missing_ancestor(
    thread: &Value,
    held: &HashMap<String, Option<String>>,
) -> Option<String> {
    let mut seen = HashSet::new();
    let mut id = next_in_walk(thread);
    while let Some(at) = id {
        if !seen.insert(at.clone()) {
            return None;
        }
        match held.get(&at) {
            None => return Some(at),
            Some(next) => id = next.clone(),
        }
    }
    None
}

impl Default for ChainState {
    fn default() -> Self {
        ChainState {
            held: HashMap::new(),
            complete: false,
            covered_through: -1,
            absent: HashSet::new(),
        }
    }
}

impl ChainState {
    fn hold(&mut self, snapshot: &Snapshot) {
        self.held = snapshot
            .threads
            .iter()
            .filter_map(|thread| Some((thread["id"].as_str()?.to_owned(), next_in_walk(thread))))
            .collect();
        self.complete = true;
        self.covered_through = snapshot.sequence;
        self.absent = snapshot
            .threads
            .iter()
            .filter(|thread| needs_chain(thread))
            .filter_map(|thread| first_missing_ancestor(thread, &self.held))
            .collect();
    }
}

/// One thread the client was last sent, for skipping unchanged shells and sending patches.
struct Sent {
    thread: Value,
    at: Instant,
    order: u64,
}

/// `rememberSentThread`'s map: insertion order, oldest dropped past the cap.
#[derive(Default)]
struct SentThreads {
    entries: HashMap<String, Sent>,
    order: BTreeMap<u64, String>,
    next: u64,
}

impl SentThreads {
    fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
    }

    fn get(&self, id: &str) -> Option<&Sent> {
        self.entries.get(id)
    }

    fn delete(&mut self, id: &str) {
        if let Some(sent) = self.entries.remove(id) {
            self.order.remove(&sent.order);
        }
    }

    fn remember(&mut self, thread: &Value, at: Instant, cap: Option<usize>) {
        let id = thread["id"].as_str().unwrap_or_default().to_owned();
        self.delete(&id);
        self.next += 1;
        self.order.insert(self.next, id.clone());
        self.entries.insert(
            id,
            Sent {
                thread: thread.clone(),
                at,
                order: self.next,
            },
        );
        if let Some(cap) = cap
            && self.entries.len() > cap
            && let Some((_, oldest)) = self.order.pop_first()
        {
            self.entries.remove(&oldest);
        }
    }
}

/// `sameThreadShell` after `updatedAt` is taken from the one sent before.
fn same_but_updated_at(thread: &Value, previous: &Value) -> bool {
    let (Some(thread), Some(previous)) = (thread.as_object(), previous.as_object()) else {
        return false;
    };
    let mut thread = thread.clone();
    match previous.get("updatedAt") {
        Some(at) => thread.insert("updatedAt".into(), at.clone()),
        None => thread.remove("updatedAt"),
    };
    &thread == previous
}

/// `shellValuesEqual`: keys whose value is missing do not count.
fn values_equal(left: Option<&Value>, right: Option<&Value>) -> bool {
    left == right
}

/// `diffThreadShell`: the changed fields, or `None` for a full row.
fn diff_thread_shell(previous: &Value, next: &Value) -> Option<Map<String, Value>> {
    let (previous, next) = (previous.as_object()?, next.as_object()?);
    if previous.get("id") != next.get("id") {
        return None;
    }
    if previous
        .keys()
        .any(|key| key != "id" && !next.contains_key(key))
    {
        return None;
    }
    let mut patch = Map::new();
    for (key, value) in next {
        if key == "id" || values_equal(previous.get(key), Some(value)) {
            continue;
        }
        if patch.len() == MAX_SHELL_PATCH_FIELDS {
            return None;
        }
        patch.insert(key.clone(), value.clone());
    }
    Some(patch)
}

/// One application event as the shell stream reads it (`toShellApplicationEvent`).
#[derive(Clone, Debug)]
enum ShellEvent {
    Project {
        id: String,
        event_type: String,
        workspace_root: Option<String>,
        names_favicon: bool,
        clone_finished: bool,
        sequence: i64,
    },
    Thread {
        id: String,
        sequence: i64,
        acknowledges_command: bool,
    },
}

impl ShellEvent {
    fn sequence(&self) -> i64 {
        match self {
            ShellEvent::Project { sequence, .. } | ShellEvent::Thread { sequence, .. } => *sequence,
        }
    }

    fn key(&self) -> String {
        match self {
            ShellEvent::Project { id, .. } => format!("project:{id}"),
            ShellEvent::Thread { id, .. } => format!("thread:{id}"),
        }
    }
}

/// `coalesceShellApplicationEvents`: the latest event per aggregate, an acknowledgement kept.
fn coalesce(events: Vec<ShellEvent>) -> Vec<ShellEvent> {
    let mut latest: Vec<(String, ShellEvent)> = Vec::new();
    for event in events {
        let key = event.key();
        match latest.iter_mut().find(|(known, _)| *known == key) {
            Some((_, previous)) => {
                let acknowledged = matches!(
                    previous,
                    ShellEvent::Thread {
                        acknowledges_command: true,
                        ..
                    }
                );
                let mut event = event;
                if acknowledged
                    && let ShellEvent::Thread {
                        acknowledges_command,
                        ..
                    } = &mut event
                {
                    *acknowledges_command = true;
                }
                *previous = event;
            }
            None => latest.push((key, event)),
        }
    }
    let mut events: Vec<ShellEvent> = latest.into_iter().map(|(_, event)| event).collect();
    events.sort_by_key(ShellEvent::sequence);
    events
}

/// Application events after a sequence (`readApplicationRows`), with what the shell stream reads
/// from their payloads.
const APPLICATION_EVENTS: &str = "SELECT sequence, aggregate_kind, stream_id, event_type,
  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.type') END,
  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.workspaceRoot') END,
  CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.faviconPath') IS NOT NULL ELSE 0 END,
  command_id
FROM orchestration_events
WHERE sequence > ?1 AND sequence <= ?2
  AND (aggregate_kind = 'project' OR (application_event_version = 2 AND aggregate_kind = 'thread'))
ORDER BY sequence ASC
LIMIT 4096";

/// `getReplayStats`' payload bytes, prompts restored as `readApplicationRows` restores them.
const REPLAY_PAYLOAD_BYTES: &str = "SELECT COALESCE(SUM(octet_length(CASE
    WHEN orchestration_events.event_type IN ('subagent.updated', 'turn-item.updated')
      AND json_type(orchestration_events.payload_json, '$.promptSequence') = 'integer'
    THEN json_set(
      json_remove(orchestration_events.payload_json, '$.promptSequence'),
      '$.prompt',
      (SELECT json_extract(anchor.payload_json, '$.prompt')
       FROM orchestration_events AS anchor
       WHERE anchor.sequence = json_extract(orchestration_events.payload_json, '$.promptSequence'))
    )
    ELSE orchestration_events.payload_json
  END)), 0)
FROM orchestration_events
WHERE sequence > ?1 AND sequence <= ?2
  AND (aggregate_kind = 'project' OR (application_event_version = 2 AND aggregate_kind = 'thread'))";

const PRUNED_THROUGH: &str = "SELECT last_sequence FROM orchestration_v2_projection_metadata
WHERE projection_name = 'event-log-pruned-through'";

const ACTIVE_SUBAGENT_IDS: &str = "SELECT thread_id
FROM orchestration_v2_projection_threads t
WHERE deleted_at IS NULL
  AND archived_at IS NULL
  AND CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.lineage.relationshipToParent') END = 'subagent'
ORDER BY updated_at";

const SHELL_RESUME_MAX_GAP: i64 = 1_000;
const SHELL_REPLAY_PAYLOAD_BUDGET_BYTES: i64 = 8 * 1024 * 1024;
/// `MAX_CHANGED_AGGREGATES` of the shell change log.
const MAX_CHANGED_AGGREGATES: usize = 50;
/// `LIVE_STREAM_MAX_ITEMS`: a slow client with more distinct changes waiting fails the stream.
const LIVE_STREAM_MAX_ITEMS: usize = 1_000;

/// One application event row.
struct EventRow {
    sequence: i64,
    project: bool,
    stream_id: String,
    event_type: String,
    relationship: Option<String>,
    item_type: Option<String>,
    workspace_root: Option<String>,
    names_favicon: bool,
    /// The project update ws.ts commits when a clone into the project's folder finished.
    clone_finished: bool,
}

/// The rows after `after` through `through`, in order.
fn event_rows(connection: &Connection, after: i64, through: i64) -> Result<Vec<EventRow>, ReadError> {
    let mut rows = Vec::new();
    let mut cursor = after;
    loop {
        let mut statement = connection.prepare_cached(APPLICATION_EVENTS)?;
        let page = statement
            .query_map([cursor, through], |row| {
                Ok(EventRow {
                    sequence: row.get(0)?,
                    project: row.get::<_, String>(1)? == "project",
                    stream_id: row.get(2)?,
                    event_type: row.get(3)?,
                    relationship: row.get(4).ok().flatten(),
                    item_type: row.get(5).ok().flatten(),
                    workspace_root: row.get(6).ok().flatten(),
                    names_favicon: row.get::<_, Option<i64>>(7).ok().flatten() == Some(1),
                    clone_finished: row
                        .get::<_, Option<String>>(8)
                        .ok()
                        .flatten()
                        .is_some_and(|id| id.starts_with("project-clone-done:")),
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let full = page.len() == 4096;
        if let Some(last) = page.last() {
            cursor = last.sequence;
        }
        rows.extend(page);
        if !full {
            return Ok(rows);
        }
    }
}

fn latest_sequence(connection: &Connection) -> Result<i64, ReadError> {
    let sequence: Option<i64> =
        connection.query_row(shell_sql::APPLICATION_SEQUENCE, [], |row| row.get(0))?;
    Ok(sequence.unwrap_or(0))
}

fn pruned_through(connection: &Connection) -> Result<i64, ReadError> {
    match connection.query_row(PRUNED_THROUGH, [], |row| row.get::<_, i64>(0)) {
        Ok(sequence) => Ok(sequence),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(0),
        Err(error) => Err(error.into()),
    }
}

/// `isSubagentTranscriptEvent`.
fn is_subagent_transcript(row: &EventRow) -> bool {
    match row.event_type.as_str() {
        "turn-item.updated" => !can_change_user_wait(row.item_type.as_deref()),
        "node.updated" | "provider-turn.updated" | "message.updated" => true,
        _ => false,
    }
}

/// `shouldPublishShellApplicationEvent` and `toShellApplicationEvent`.
fn shell_event(row: EventRow, subagent_ids: &mut HashSet<String>) -> Option<ShellEvent> {
    if row.project {
        return Some(ShellEvent::Project {
            id: row.stream_id,
            event_type: row.event_type,
            workspace_root: row.workspace_root,
            names_favicon: row.names_favicon,
            clone_finished: row.clone_finished,
            sequence: row.sequence,
        });
    }
    if row.event_type == "thread.created" {
        if row.relationship.as_deref() == Some("subagent") {
            subagent_ids.insert(row.stream_id.clone());
        }
    } else if row.event_type != "thread.deleted"
        && subagent_ids.contains(&row.stream_id)
        && is_subagent_transcript(&row)
    {
        return None;
    }
    Some(ShellEvent::Thread {
        acknowledges_command: ACKNOWLEDGED_THREAD_EVENTS.contains(&row.event_type.as_str()),
        id: row.stream_id,
        sequence: row.sequence,
    })
}

/// A thread's entry in the shell change log (`ThreadChange`).
struct ThreadChange {
    sequence: i64,
    subagent_sequence: i64,
    acknowledged_sequence: i64,
    subagent_created_sequence: i64,
}

/// `shellChangesAfter` then `shellReplayFromChanges`: the last change of each project and thread
/// after the cursor, read from the event log; `None` past the log's limit of changed aggregates.
fn replay_from_changes(
    rows: Vec<EventRow>,
    after: i64,
    subagent_ids: &mut HashSet<String>,
) -> Option<Vec<ShellEvent>> {
    let mut order: Vec<String> = Vec::new();
    let mut projects: HashMap<String, ShellEvent> = HashMap::new();
    let mut threads: HashMap<String, ThreadChange> = HashMap::new();
    for row in rows {
        let key = if row.project {
            format!("project:{}", row.stream_id)
        } else {
            format!("thread:{}", row.stream_id)
        };
        order.retain(|known| *known != key);
        order.push(key);
        if row.project {
            projects.insert(
                row.stream_id.clone(),
                ShellEvent::Project {
                    id: row.stream_id,
                    event_type: row.event_type,
                    workspace_root: row.workspace_root,
                    names_favicon: row.names_favicon,
                    clone_finished: row.clone_finished,
                    sequence: row.sequence,
                },
            );
            continue;
        }
        let previous = threads.remove(&row.stream_id);
        let change = ThreadChange {
            sequence: row.sequence,
            subagent_sequence: if is_subagent_transcript(&row) {
                previous.as_ref().map_or(0, |change| change.subagent_sequence)
            } else {
                row.sequence
            },
            acknowledged_sequence: if ACKNOWLEDGED_THREAD_EVENTS.contains(&row.event_type.as_str())
            {
                row.sequence
            } else {
                previous.as_ref().map_or(0, |change| change.acknowledged_sequence)
            },
            subagent_created_sequence: if row.event_type == "thread.created"
                && row.relationship.as_deref() == Some("subagent")
            {
                row.sequence
            } else {
                previous.as_ref().map_or(0, |change| change.subagent_created_sequence)
            },
        };
        threads.insert(row.stream_id, change);
    }
    if order.len() > MAX_CHANGED_AGGREGATES {
        return None;
    }
    let mut events = Vec::new();
    for key in order {
        if let Some(id) = key.strip_prefix("project:") {
            events.extend(projects.remove(id));
            continue;
        }
        let id = key.strip_prefix("thread:").unwrap_or_default().to_owned();
        let Some(change) = threads.remove(&id) else {
            continue;
        };
        if change.subagent_created_sequence > after {
            subagent_ids.insert(id.clone());
        }
        let sequence = if subagent_ids.contains(&id) {
            change.subagent_sequence
        } else {
            change.sequence
        };
        if sequence <= after {
            continue;
        }
        events.push(ShellEvent::Thread {
            acknowledges_command: change.acknowledged_sequence > after,
            id,
            sequence,
        });
    }
    events.sort_by_key(ShellEvent::sequence);
    Some(events)
}

/// `projectIdentitiesDigest`: SHA-256 of `[id, identity]` per project, base64url.
fn project_identities_digest(projects: &[Value]) -> String {
    use base64::Engine as _;
    use sha2::Digest as _;
    let mut hash = sha2::Sha256::new();
    for project in projects {
        let identity = project
            .get("repositoryIdentity")
            .cloned()
            .unwrap_or(Value::Null);
        hash.update(serde_json::to_string(&json!([project["id"], identity])).unwrap_or_default());
    }
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(hash.finalize())
}

/// `resumeIdentityRoots`.
fn resume_identity_roots(projects: &[Value], resolved: Vec<String>, known: Option<&str>) -> Vec<String> {
    if known != Some(project_identities_digest(projects).as_str()) {
        return resolved;
    }
    let without: HashSet<&str> = projects
        .iter()
        .filter(|project| project["repositoryIdentity"].is_null())
        .filter_map(|project| project["workspaceRoot"].as_str())
        .collect();
    resolved
        .into_iter()
        .filter(|root| without.contains(root.as_str()))
        .collect()
}

/// The item every stream sends for one project event, read once so that every subscriber gets
/// the same row, after Node's `ProjectService` invalidations.
static PROJECT_ITEMS: std::sync::LazyLock<std::sync::Mutex<ProjectItems>> =
    std::sync::LazyLock::new(Default::default);

#[derive(Default)]
struct ProjectItems {
    by_sequence: HashMap<i64, Option<Value>>,
    order: std::collections::VecDeque<i64>,
    /// The workspace root each project had when last read.
    roots: HashMap<String, String>,
}

fn remember_project_roots(projects: &[Value]) {
    let mut items = PROJECT_ITEMS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    for project in projects {
        if let (Some(id), Some(root)) = (project["id"].as_str(), project["workspaceRoot"].as_str()) {
            items.roots.insert(id.to_owned(), root.to_owned());
        }
    }
}

/// The encoded project an event leaves, or `None` when it is gone (`projectItem`).
fn project_item(
    connection: &Connection,
    id: &str,
    event_type: &str,
    workspace_root: Option<&str>,
    names_favicon: bool,
    clone_finished: bool,
    sequence: i64,
) -> Result<Option<Value>, ReadError> {
    let mut items = PROJECT_ITEMS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(item) = items.by_sequence.get(&sequence) {
        return Ok(item.clone());
    }
    let previous_root = items.roots.get(id).cloned();
    // `ProjectService.create`, `update` and `delete` invalidate these roots after their commit.
    match event_type {
        "project.created" => enrichment::invalidate(workspace_root),
        "project.deleted" => enrichment::invalidate(previous_root.as_deref()),
        // ws.ts invalidates the cloned folder: it was empty when the project was created.
        "project.meta-updated" if clone_finished => {
            if let Some(root) = previous_root.as_deref() {
                enrichment::refresh(root);
            }
        }
        "project.meta-updated"
            if names_favicon || workspace_root.is_some_and(|root| Some(root) != previous_root.as_deref()) =>
        {
            enrichment::invalidate(previous_root.as_deref().into_iter().chain(workspace_root));
        }
        _ => {}
    }
    let item = if event_type == "project.deleted" {
        None
    } else {
        match projects::project_row(connection, id)? {
            None => None,
            Some(row) => {
                let root = row["workspaceRoot"].as_str().unwrap_or_default().to_owned();
                let available = enrichment::get_available(&root);
                items.roots.insert(id.to_owned(), root);
                Some(projects::encode_project_shell(&row, available.repository_identity)?)
            }
        }
    };
    items.by_sequence.insert(sequence, item.clone());
    items.order.push_back(sequence);
    if items.order.len() > 1024
        && let Some(oldest) = items.order.pop_front()
    {
        items.by_sequence.remove(&oldest);
    }
    Ok(item)
}

/// `turnItemCanChangeUserWait`.
fn can_change_user_wait(item_type: Option<&str>) -> bool {
    matches!(
        item_type,
        Some("secret_request" | "link_request" | "user_message")
    )
}

/// A subscriber's shell stream: what it starts with, then what later events change.
pub struct ShellStream {
    input: SubscribeInput,
    connection: Connection,
    after: i64,
    subagent_ids: HashSet<String>,
    chain: Option<ChainState>,
    skip_sent: SentThreads,
    delta_sent: SentThreads,
    enrichment: Option<(Vec<Value>, HashSet<String>)>,
    changes: std::sync::mpsc::Receiver<enrichment::Change>,
    /// `bufferShellLiveStream`: live items the client has not taken yet, the latest per row.
    pending: Vec<(String, Item)>,
    finished: bool,
}

/// Why the stream stopped: Node's message for it, or a defect.
pub enum StreamError {
    Failed(&'static str),
    Defect(String),
}

fn stream_error(error: ReadError, message: &'static str) -> StreamError {
    match error {
        ReadError::Encode(why) => StreamError::Defect(why),
        ReadError::Database(_) => StreamError::Failed(message),
    }
}

const PREPARE_FAILED: &str = "Failed to prepare the application shell stream";
const STREAM_FAILED: &str = "Failed while streaming the application shell";

/// How a resume catches up (`ShellResumePlan`).
enum ResumePlan {
    Snapshot,
    Events { through: i64 },
    Changes { through: i64, events: Vec<ShellEvent> },
}

impl ShellStream {
    /// The first items: a snapshot (or `snapshot-required`), or for a resume what it missed.
    pub fn open(
        connection: Connection,
        input: SubscribeInput,
    ) -> Result<(Self, Vec<Value>), StreamError> {
        let trims = input.omit_idle_subagents || input.omit_older_settled;
        let mut stream = ShellStream {
            chain: trims.then(ChainState::default),
            input,
            connection,
            after: 0,
            subagent_ids: HashSet::new(),
            skip_sent: SentThreads::default(),
            delta_sent: SentThreads::default(),
            enrichment: None,
            // Subscribed before loading, so a lookup that finishes meanwhile is not missed.
            changes: enrichment::subscribe(),
            pending: Vec::new(),
            finished: false,
        };
        let items = stream
            .first_items()
            .map_err(|error| stream_error(error, PREPARE_FAILED))?;
        let sent = stream
            .deliver(items)
            .map_err(|error| stream_error(error, STREAM_FAILED))?;
        Ok((stream, sent))
    }

    /// Whether the stream has ended (after `snapshot-required`).
    pub fn finished(&self) -> bool {
        self.finished
    }

    fn snapshot_items(&mut self) -> Result<Vec<Item>, ReadError> {
        let loaded = load_snapshot(&mut self.connection, &self.input)?;
        self.subagent_ids = loaded.subagent_ids.clone();
        self.after = loaded.snapshot.sequence;
        let mut items = initial_items(&loaded);
        if self.input.request_completion_marker {
            items.push(Item::Synchronized { through: None });
        }
        Ok(items)
    }

    fn first_items(&mut self) -> Result<Vec<Item>, ReadError> {
        let Some(after) = self.input.after_sequence else {
            return self.snapshot_items();
        };
        let from_snapshot = |stream: &mut Self| {
            if stream.input.http_snapshot_fallback {
                stream.finished = true;
                Ok(vec![Item::SnapshotRequired])
            } else {
                stream.snapshot_items()
            }
        };
        let head = latest_sequence(&self.connection)?;
        let plan = self.plan_resume(after, head)?;
        let through = match &plan {
            ResumePlan::Snapshot => return from_snapshot(self),
            ResumePlan::Events { through } | ResumePlan::Changes { through, .. } => *through,
        };
        let project_rows = projects::project_rows(&self.connection)?;
        let (projects, resolved) = projects::enrich_project_shells(&project_rows)?;
        remember_project_roots(&projects);
        self.subagent_ids = {
            let mut statement = self.connection.prepare(ACTIVE_SUBAGENT_IDS)?;
            statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<Result<_, _>>()?
        };
        let mut replayed: Option<Vec<ShellEvent>> = None;
        if after < through {
            match plan {
                ResumePlan::Changes { events, .. } => replayed = Some(events),
                _ => {
                    let rows = event_rows(&self.connection, after, through)?;
                    if after < pruned_through(&self.connection)? {
                        return from_snapshot(self);
                    }
                    let mut events = Vec::new();
                    for row in rows {
                        events.extend(shell_event(row, &mut self.subagent_ids));
                    }
                    replayed = Some(events);
                }
            }
        }
        let roots = resume_identity_roots(
            &projects,
            resolved,
            self.input.known_project_identities.as_deref(),
        );
        let snapshot = Snapshot {
            sequence: through,
            threads: Vec::new(),
            projects,
            older_settled: None,
        };
        let mut items = if roots.is_empty() {
            Vec::new()
        } else {
            vec![enrichment_item(&snapshot, &roots)]
        };
        self.after = through;
        let marked = replayed.is_some();
        for batch in replayed.unwrap_or_default().chunks(SHELL_EVENT_BATCH_SIZE) {
            items.extend(self.shell_items(batch.to_vec())?);
        }
        if self.input.request_completion_marker {
            items.push(Item::Synchronized {
                through: marked.then_some(through),
            });
        }
        Ok(items)
    }

    /// `planShellResume`.
    fn plan_resume(&mut self, after: i64, head: i64) -> Result<ResumePlan, ReadError> {
        if after == head {
            return Ok(ResumePlan::Events { through: head });
        }
        let gap = head - after;
        if gap < 0 {
            return Ok(ResumePlan::Snapshot);
        }
        let pruned = pruned_through(&self.connection)?;
        if gap <= SHELL_RESUME_MAX_GAP && after >= pruned {
            let bytes: i64 = self
                .connection
                .query_row(REPLAY_PAYLOAD_BYTES, [after, head], |row| row.get(0))?;
            if bytes <= SHELL_REPLAY_PAYLOAD_BUDGET_BYTES {
                return Ok(ResumePlan::Events { through: head });
            }
        }
        // The change log: Node keeps it in memory; here the event log stands in, so a range
        // already pruned has no changes to tell.
        if after < pruned {
            return Ok(ResumePlan::Snapshot);
        }
        let rows = event_rows(&self.connection, after, head)?;
        let mut subagent_ids = {
            let mut statement = self.connection.prepare(ACTIVE_SUBAGENT_IDS)?;
            statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<Result<HashSet<String>, _>>()?
        };
        Ok(match replay_from_changes(rows, after, &mut subagent_ids) {
            Some(events) => ResumePlan::Changes {
                through: head,
                events,
            },
            None => ResumePlan::Snapshot,
        })
    }

    /// Reads what was committed since the last call: refresh snapshots for finished identity
    /// lookups, ready now, and live rows into the buffer until the client takes them.
    pub fn poll(&mut self) -> Result<Vec<Value>, StreamError> {
        let refresh = self
            .refresh_items()
            .and_then(|items| self.deliver(items))
            .map_err(|error| stream_error(error, STREAM_FAILED))?;
        self.read_events()
            .map_err(|error| stream_error(error, STREAM_FAILED))?;
        if self.pending.len() > LIVE_STREAM_MAX_ITEMS {
            return Err(StreamError::Failed(STREAM_FAILED));
        }
        Ok(refresh)
    }

    /// The buffered live rows, oldest first, for a client that took everything sent before.
    pub fn take(&mut self) -> Result<Vec<Value>, StreamError> {
        if self.pending.is_empty() {
            return Ok(Vec::new());
        }
        let mut items: Vec<Item> = self.pending.drain(..).map(|(_, item)| item).collect();
        items.sort_by_key(|item| item.sequence().unwrap_or(0));
        self.deliver(items)
            .map_err(|error| stream_error(error, STREAM_FAILED))
    }

    /// `enrichmentRefreshes`: one snapshot for the lookups that finished since the last call.
    fn refresh_items(&mut self) -> Result<Vec<Item>, ReadError> {
        let mut identities: Vec<(String, Value)> = Vec::new();
        while let Ok(change) = self.changes.try_recv() {
            identities.retain(|(root, _)| *root != change.workspace_root);
            identities.push((change.workspace_root, change.repository_identity));
        }
        if identities.is_empty() {
            return Ok(Vec::new());
        }
        let sequence = latest_sequence(&self.connection)?;
        let roots: Vec<String> = identities.iter().map(|(root, _)| root.clone()).collect();
        let mut projects = Vec::new();
        for row in projects::project_rows(&self.connection)? {
            let Some(root) = row["workspaceRoot"].as_str() else {
                continue;
            };
            if let Some((_, identity)) = identities.iter().find(|(known, _)| known == root) {
                projects.push(projects::encode_project_shell(&row, identity.clone())?);
            }
        }
        Ok(vec![Item::Snapshot {
            snapshot: Snapshot {
                sequence,
                threads: Vec::new(),
                projects,
                older_settled: None,
            },
            resolved_roots: Some(roots),
        }])
    }

    fn read_events(&mut self) -> Result<(), ReadError> {
        let rows = event_rows(&self.connection, self.after, i64::MAX)?;
        let mut events = Vec::new();
        for row in rows {
            self.after = row.sequence;
            events.extend(shell_event(row, &mut self.subagent_ids));
        }
        for batch in events.chunks(SHELL_EVENT_BATCH_SIZE) {
            for item in self.shell_items(batch.to_vec())? {
                let key = item.buffer_key();
                match self.pending.iter_mut().find(|(known, _)| *known == key) {
                    Some((_, previous)) => {
                        if previous.sequence() < item.sequence() {
                            *previous = item;
                        }
                    }
                    None => self.pending.push((key, item)),
                }
            }
        }
        Ok(())
    }

    /// `projectShellItems`.
    fn shell_items(&mut self, events: Vec<ShellEvent>) -> Result<Vec<Item>, ReadError> {
        let events = coalesce(events);
        let thread_ids: Vec<String> = events
            .iter()
            .filter_map(|event| match event {
                ShellEvent::Thread { id, .. } => Some(id.clone()),
                ShellEvent::Project { .. } => None,
            })
            .collect();
        let batched: Option<HashMap<String, Value>> = if thread_ids.len() > 1 {
            self.thread_shells(&thread_ids).ok()
        } else {
            None
        };
        let mut items = Vec::new();
        for event in events {
            items.push(match event {
                ShellEvent::Project {
                    id,
                    event_type,
                    workspace_root,
                    names_favicon,
                    clone_finished,
                    sequence,
                } => match project_item(
                    &self.connection,
                    &id,
                    &event_type,
                    workspace_root.as_deref(),
                    names_favicon,
                    clone_finished,
                    sequence,
                )? {
                    None => Item::ProjectRemoved {
                        sequence,
                        project_id: id,
                    },
                    Some(project) => Item::ProjectUpdated { sequence, project },
                },
                ShellEvent::Thread {
                    id,
                    sequence,
                    acknowledges_command,
                } => {
                    let shell = match &batched {
                        Some(shells) => shells.get(&id).cloned(),
                        None => self.thread_shells(std::slice::from_ref(&id))?.remove(&id),
                    };
                    // `shellStreamItemFromThreadShell`.
                    match shell {
                        Some(thread) if thread["archivedAt"].is_null() => Item::ThreadUpdated {
                            sequence,
                            thread,
                            acknowledges_command,
                        },
                        Some(thread) => Item::ThreadRemoved {
                            sequence,
                            thread_id: thread["id"].as_str().unwrap_or(&id).to_owned(),
                        },
                        None => Item::ThreadRemoved {
                            sequence,
                            thread_id: id,
                        },
                    }
                }
            });
        }
        Ok(items)
    }

    fn thread_shells(&mut self, ids: &[String]) -> Result<HashMap<String, Value>, ReadError> {
        let transaction = self.connection.transaction()?;
        let snapshot = shell::read_shell_snapshot(
            &transaction,
            &ShellOptions {
                thread_ids: Some(ids.to_vec()),
                ..ShellOptions::default()
            },
        )?;
        transaction.commit()?;
        Ok(snapshot
            .threads
            .into_iter()
            .chain(snapshot.archived_threads)
            .filter_map(|thread| Some((thread["id"].as_str()?.to_owned(), thread)))
            .collect())
    }

    /// The stages after the source: `guardShellChains` (with a trim), `skipUnchangedThreadShells`
    /// (without deltas), `dedupeShellEnrichment` and `applyShellStreamWireOptions`.
    fn deliver(&mut self, items: Vec<Item>) -> Result<Vec<Value>, ReadError> {
        let items = if self.chain.is_some() {
            self.guard(items)?
        } else {
            items
        };
        let now = Instant::now();
        let items = if self.input.accept_shell_deltas {
            items
        } else {
            self.skip_unchanged(items, now)
        };
        let items = self.dedupe_enrichment(items);
        let mut sent = Vec::new();
        for item in items {
            if let Some(value) = self.wire(item, now)? {
                sent.push(value);
            }
        }
        Ok(sent)
    }

    fn guard(&mut self, items: Vec<Item>) -> Result<Vec<Item>, ReadError> {
        let mut sent = Vec::new();
        for item in items {
            let state = self
                .chain
                .as_mut()
                .expect("guarded streams have a chain state");
            if let Item::Snapshot {
                snapshot,
                resolved_roots,
            } = &item
            {
                if resolved_roots.is_none() {
                    state.hold(snapshot);
                }
                sent.push(item);
                continue;
            }
            if item
                .sequence()
                .is_some_and(|sequence| sequence <= state.covered_through)
            {
                continue;
            }
            if let Item::ThreadRemoved { thread_id, .. } = &item {
                state.held.remove(thread_id);
            }
            if let Item::ThreadUpdated {
                sequence, thread, ..
            } = &item
            {
                let missing = if needs_chain(thread) {
                    first_missing_ancestor(thread, &state.held)
                } else {
                    None
                };
                let root = thread["lineage"]["rootThreadId"].as_str();
                if let Some(missing) = missing
                    && !state.absent.contains(&missing)
                    && (state.complete || Some(missing.as_str()) != root)
                {
                    let loaded = load_snapshot(&mut self.connection, &self.input)?;
                    self.subagent_ids = loaded.subagent_ids;
                    let state = self
                        .chain
                        .as_mut()
                        .expect("guarded streams have a chain state");
                    state.hold(&loaded.snapshot);
                    let covered = state.covered_through;
                    sent.push(Item::Snapshot {
                        snapshot: loaded.snapshot,
                        resolved_roots: None,
                    });
                    if *sequence <= covered {
                        continue;
                    }
                }
                let state = self
                    .chain
                    .as_mut()
                    .expect("guarded streams have a chain state");
                if let Some(id) = thread["id"].as_str() {
                    state.held.insert(id.to_owned(), next_in_walk(thread));
                }
            }
            sent.push(item);
        }
        Ok(sent)
    }

    fn skip_unchanged(&mut self, items: Vec<Item>, now: Instant) -> Vec<Item> {
        items
            .into_iter()
            .filter(|item| match item {
                Item::Snapshot { resolved_roots, .. } => {
                    if resolved_roots.is_none() {
                        self.skip_sent.clear();
                    }
                    true
                }
                Item::ThreadRemoved { thread_id, .. } => {
                    self.skip_sent.delete(thread_id);
                    true
                }
                Item::ThreadUpdated {
                    thread,
                    acknowledges_command,
                    ..
                } => {
                    let id = thread["id"].as_str().unwrap_or_default();
                    if let Some(previous) = self.skip_sent.get(id)
                        && !acknowledges_command
                        && now.duration_since(previous.at).as_millis()
                            < UNCHANGED_THREAD_SHELL_RESEND_MS
                        && same_but_updated_at(thread, &previous.thread)
                    {
                        return false;
                    }
                    self.skip_sent.remember(thread, now, None);
                    true
                }
                _ => true,
            })
            .collect()
    }

    fn dedupe_enrichment(&mut self, items: Vec<Item>) -> Vec<Item> {
        items
            .into_iter()
            .filter(|item| match item {
                Item::ProjectUpdated { .. } | Item::ProjectRemoved { .. } => {
                    self.enrichment = None;
                    true
                }
                Item::Snapshot {
                    snapshot,
                    resolved_roots,
                } => {
                    let Some(roots) = resolved_roots else {
                        self.enrichment = None;
                        return true;
                    };
                    if !snapshot.threads.is_empty() {
                        self.enrichment = None;
                        return true;
                    }
                    let roots: HashSet<String> = roots.iter().cloned().collect();
                    if let Some((projects, known)) = &self.enrichment
                        && *known == roots
                        && *projects == snapshot.projects
                    {
                        return false;
                    }
                    self.enrichment = Some((snapshot.projects.clone(), roots));
                    true
                }
                _ => true,
            })
            .collect()
    }

    /// `applyShellStreamWireOptions` and the item's encoding.
    fn wire(&mut self, item: Item, now: Instant) -> Result<Option<Value>, ReadError> {
        let compact_shell = self.input.compact_shell;
        let deltas = self.input.accept_shell_deltas;
        Ok(Some(match item {
            Item::Snapshot {
                snapshot,
                resolved_roots,
            } => {
                if deltas && resolved_roots.is_none() {
                    self.delta_sent.clear();
                    for thread in &snapshot.threads {
                        self.delta_sent
                            .remember(thread, now, Some(MAX_TRACKED_SHELL_THREADS));
                    }
                }
                let mut container = Map::new();
                container.insert(
                    "schemaVersion".into(),
                    json!(shell::PROJECTION_SCHEMA_VERSION),
                );
                container.insert("snapshotSequence".into(), json!(snapshot.sequence));
                container.insert(
                    "threads".into(),
                    Value::Array(
                        snapshot
                            .threads
                            .iter()
                            .map(shell::encode_shell)
                            .collect::<Result<_, _>>()?,
                    ),
                );
                container.insert("archivedThreads".into(), json!([]));
                container.insert("projects".into(), Value::Array(snapshot.projects));
                if let Some(older) = snapshot.older_settled {
                    container.insert("olderSettled".into(), older);
                }
                let mut out = Map::new();
                out.insert("kind".into(), json!("snapshot"));
                out.insert("snapshot".into(), Value::Object(container));
                if let Some(roots) = resolved_roots {
                    out.insert("resolvedRepositoryIdentityRoots".into(), json!(roots));
                }
                Value::Object(shell_wire::compact_keyed_snapshot(
                    out,
                    "snapshot",
                    &["projects", "threads", "archivedThreads"],
                    compact_shell,
                    self.input.compact_ids,
                ))
            }
            Item::Synchronized { through: None } => json!({ "kind": "synchronized" }),
            Item::Synchronized {
                through: Some(through),
            } => json!({ "kind": "synchronized", "throughSequence": through }),
            Item::SnapshotRequired => json!({ "kind": "snapshot-required" }),
            Item::ProjectUpdated { sequence, project } => {
                let mut out = Map::new();
                out.insert("kind".into(), json!("project.updated"));
                out.insert("sequence".into(), json!(sequence));
                match project {
                    Value::Object(project) if compact_shell => {
                        out.insert(
                            "project".into(),
                            Value::Object(shell_wire::compact_project_shell(&project)),
                        );
                        out.insert("compactShell".into(), json!(true));
                    }
                    project => {
                        out.insert("project".into(), project);
                    }
                }
                Value::Object(out)
            }
            Item::ProjectRemoved {
                sequence,
                project_id,
            } => json!({
                "kind": "project.removed",
                "sequence": sequence,
                "projectId": encode_id(&project_id)?,
            }),
            Item::ThreadRemoved {
                sequence,
                thread_id,
            } => {
                self.delta_sent.delete(&thread_id);
                json!({
                    "kind": "thread.removed",
                    "sequence": sequence,
                    "location": "active",
                    "threadId": encode_id(&thread_id)?,
                })
            }
            Item::ThreadUpdated {
                sequence,
                thread,
                acknowledges_command,
            } => {
                if deltas {
                    let id = thread["id"].as_str().unwrap_or_default().to_owned();
                    if let Some(previous) = self.delta_sent.get(&id) {
                        if !acknowledges_command
                            && now.duration_since(previous.at).as_millis()
                                < UNCHANGED_THREAD_SHELL_RESEND_MS
                            && same_but_updated_at(&thread, &previous.thread)
                        {
                            return Ok(None);
                        }
                        if let Some(patch) = diff_thread_shell(&previous.thread, &thread) {
                            self.delta_sent
                                .remember(&thread, now, Some(MAX_TRACKED_SHELL_THREADS));
                            if patch.is_empty() {
                                return Ok(Some(json!({ "kind": "cursor", "sequence": sequence })));
                            }
                            let patch = Schema::named("ThreadShellPatch")
                                .ok_or_else(|| {
                                    ReadError::Encode("no ThreadShellPatch schema".into())
                                })?
                                .encode(&Value::Object(patch))
                                .map_err(|issue| {
                                    ReadError::Encode(format!("a patch does not encode: {issue:?}"))
                                })?;
                            return Ok(Some(json!({
                                "kind": "thread.patched",
                                "sequence": sequence,
                                "location": "active",
                                "threadId": encode_id(&id)?,
                                "patch": patch,
                            })));
                        }
                    }
                    self.delta_sent
                        .remember(&thread, now, Some(MAX_TRACKED_SHELL_THREADS));
                }
                let encoded = shell::encode_shell(&thread)?;
                let mut out = Map::new();
                out.insert("kind".into(), json!("thread.updated"));
                out.insert("sequence".into(), json!(sequence));
                out.insert("location".into(), json!("active"));
                match encoded {
                    Value::Object(row) if compact_shell => {
                        out.insert(
                            "thread".into(),
                            Value::Object(shell_wire::compact_thread_shell(&row)),
                        );
                        out.insert("compactShell".into(), json!(true));
                    }
                    row => {
                        out.insert("thread".into(), row);
                    }
                }
                Value::Object(out)
            }
        }))
    }
}
