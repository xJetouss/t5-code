//! Work that runs on after its turn ended (commands, monitors, subagents), as the desktop's line at
//! the end of the chat shows it: `deriveThreadPendingBackgroundTasks` over the shell while the
//! thread is idle, over the chat's projection while a later run is live.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct BackgroundTask {
    pub id: String,
    /// `subagent`, `command`, `monitor` or `background_task`.
    pub kind: String,
    /// The command line or description on one line; empty when the provider named none.
    pub label: String,
    /// The agent goes on once this ends.
    pub waiting: bool,
    /// Only the user can finish it, such as a sign-in.
    pub needs_user: bool,
    /// The turn item that started it, a key of [`crate::Chat::item_starts`].
    pub item: String,
}

const LIVE_RUNS: [&str; 4] = ["queued", "preparing", "starting", "running"];
const SETTLED_RUNS: [&str; 5] = ["cancelled", "completed", "failed", "interrupted", "waiting"];

fn list<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value[key].as_array().into_iter().flatten()
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A `pendingBackgroundTasks` entry.
fn task(value: &Value) -> Option<BackgroundTask> {
    let id = value["taskId"].as_str().filter(|id| !id.is_empty())?;
    let kind = match value["kind"].as_str() {
        Some(kind @ ("subagent" | "command" | "monitor")) => kind,
        _ => "background_task",
    };
    Some(BackgroundTask {
        id: id.to_owned(),
        kind: kind.to_owned(),
        label: one_line(value["description"].as_str().unwrap_or_default()),
        waiting: value["awaited"] == true || matches!(kind, "subagent" | "background_task"),
        needs_user: value["needsUserAction"] == true,
        item: value["nativeItemId"].as_str().unwrap_or(id).to_owned(),
    })
}

/// The tasks a thread's shell lists, and whether a run is live, which empties that list.
pub(crate) fn of_shell(thread: &Value) -> (Vec<BackgroundTask>, bool) {
    let live = !thread["activeRunId"].is_null() || thread["status"] == "queued";
    (list(thread, "pendingBackgroundTasks").filter_map(task).collect(), live)
}

fn item_key(item: &Value) -> &str {
    item["nativeItemRef"]["nativeId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .or(item["id"].as_str())
        .unwrap_or_default()
}

fn active(item: &Value) -> bool {
    matches!(item["status"].as_str(), Some("pending" | "running" | "waiting"))
        && matches!(item["type"].as_str(), Some("command_execution" | "dynamic_tool" | "subagent"))
}

/// When each item still at work began. By native id and by own id: tasks name either.
pub(crate) fn item_starts(projection: &Value) -> HashMap<String, String> {
    list(projection, "turnItems")
        .filter(|item| active(item))
        .filter_map(|item| Some((item, item["startedAt"].as_str()?)))
        .flat_map(|(item, at)| {
            [item_key(item), item["id"].as_str().unwrap_or_default()]
                .map(|key| (key.to_owned(), at.to_owned()))
        })
        .collect()
}

/// Work of ended runs that still goes on, from a chat's projection.
pub(crate) fn of_projection(projection: &Value) -> Vec<BackgroundTask> {
    let mut live = HashSet::new();
    let mut rolled_back = HashSet::new();
    let mut latest: Option<&Value> = None;
    for run in list(projection, "runs") {
        let (id, status) = (run["id"].as_str().unwrap_or_default(), run["status"].as_str().unwrap_or_default());
        if LIVE_RUNS.contains(&status) {
            live.insert(id);
            continue;
        }
        if status == "rolled_back" {
            rolled_back.insert(id);
        }
        if latest.is_none_or(|latest| run["ordinal"].as_u64() >= latest["ordinal"].as_u64()) {
            latest = Some(run);
        }
    }
    if !latest
        .and_then(|run| run["status"].as_str())
        .is_some_and(|status| SETTLED_RUNS.contains(&status))
    {
        return Vec::new();
    }
    let run_of = |item: &Value| item["runId"].as_str().unwrap_or_default().to_owned();
    let foreground: HashSet<&str> = list(projection, "turnItems")
        .filter(|item| live.contains(run_of(item).as_str()))
        .map(item_key)
        .collect();
    let current = projection["thread"]["activeProviderThreadId"].as_str();
    let mut seen = HashSet::new();
    // Follow-ups sent to one child thread are one agent.
    let mut children = HashSet::new();
    let mut tasks = Vec::new();
    for provider in list(projection, "providerThreads")
        .filter(|thread| current.is_none() || thread["id"].as_str() == current)
    {
        for value in list(provider, "pendingBackgroundTasks") {
            let Some(task) = task(value).filter(|task| !foreground.contains(task.id.as_str())) else {
                continue;
            };
            let child = value["childThreadId"].as_str();
            if seen.insert(task.id.clone()) && child.is_none_or(|child| children.insert(child)) {
                tasks.push(task);
            }
        }
    }
    for item in list(projection, "turnItems").filter(|item| active(item)) {
        let run = run_of(item);
        let id = match item["subagentId"].as_str() {
            Some(id) if item["type"] == "subagent" && item["origin"] == "app_owned" => id,
            _ => item_key(item),
        };
        if live.contains(run.as_str())
            || rolled_back.contains(run.as_str())
            || item["type"] == "dynamic_tool" && item["input"]["persistent"] == true
            || !seen.insert(id.to_owned())
            || item["childThreadId"].as_str().is_some_and(|child| !children.insert(child))
        {
            continue;
        }
        let kind = match item["type"].as_str() {
            Some("subagent") => "subagent",
            Some("command_execution") if item["monitor"] == true => "monitor",
            Some("command_execution") => "command",
            _ => "background_task",
        };
        let label = ["title", "input", "toolName", "prompt"]
            .iter()
            .filter_map(|key| item[*key].as_str())
            .map(one_line)
            .find(|label| !label.is_empty())
            .unwrap_or_default();
        tasks.push(BackgroundTask {
            id: id.to_owned(),
            kind: kind.to_owned(),
            label,
            waiting: matches!(kind, "subagent" | "background_task"),
            needs_user: false,
            item: item_key(item).to_owned(),
        });
    }
    tasks
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_idle_thread_lists_what_its_shell_says() {
        let (tasks, live) = of_shell(&json!({ "status": "completed", "pendingBackgroundTasks": [
            { "taskId": "b1", "kind": "command", "description": "npm run\n  dev", "nativeItemId": "i1" },
            { "taskId": "b2", "kind": "monitor", "awaited": true, "needsUserAction": true },
        ] }));
        assert!(!live);
        assert_eq!((tasks[0].label.as_str(), tasks[0].waiting, tasks[0].item.as_str()), ("npm run dev", false, "i1"));
        assert!(tasks[1].waiting && tasks[1].needs_user && tasks[1].item == "b2");
        assert!(of_shell(&json!({ "activeRunId": "r" })).1);
    }

    #[test]
    fn a_live_run_keeps_its_own_commands_out() {
        let item = |id: &str, run: &str, status: &str| {
            json!({ "id": id, "type": "command_execution", "runId": run, "status": status, "input": id,
                "startedAt": "2026-12-22T10:00:00.000Z", "nativeItemRef": { "nativeId": format!("n-{id}") } })
        };
        let mut projection = json!({
            "thread": { "activeProviderThreadId": "p" },
            "runs": [
                { "id": "r0", "ordinal": 0, "status": "rolled_back" },
                { "id": "r1", "ordinal": 1, "status": "completed" },
                { "id": "r2", "ordinal": 2, "status": "running" },
            ],
            "providerThreads": [{ "id": "p", "pendingBackgroundTasks": [
                { "taskId": "n-old", "kind": "command", "description": "old" },
                { "taskId": "n-new", "kind": "command", "description": "new" },
            ] }],
            "turnItems": [
                item("gone", "r0", "running"), item("old", "r1", "running"), item("other", "r1", "running"),
                item("ended", "r1", "completed"), item("new", "r2", "running"),
            ],
        });
        let labels = |projection: &Value| -> Vec<String> {
            of_projection(projection).into_iter().map(|task| task.label).collect()
        };
        assert_eq!(labels(&projection), ["old", "other"]);
        let starts = item_starts(&projection);
        assert!(starts.contains_key("n-old") && starts.contains_key("old") && !starts.contains_key("ended"));
        projection["runs"][1]["status"] = json!("rolled_back");
        assert!(labels(&projection).is_empty());
    }
}
