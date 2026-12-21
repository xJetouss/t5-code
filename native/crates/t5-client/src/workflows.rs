//! The workflow calendar of the web `WorkflowCalendarPage`: scheduled tasks placed in a week,
//! Monday to Sunday, at the time they run; repeating and webhook tasks listed beside it. Times
//! are "local milliseconds": UTC plus the caller's offset, so days and hours read as on the wall.

use serde_json::{Value, json};

use crate::iso_millis;

const DAY: i64 = 86_400_000;
const HOUR: i64 = 3_600_000;

#[derive(Clone, Debug, PartialEq)]
pub enum Schedule {
    Interval { every_ms: i64 },
    /// "HH:MM" on these weekdays (0 = Sunday); every day when empty.
    FixedTime { time: String, weekdays: Vec<u8> },
    Once { run_at: i64 },
    Webhook,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ScheduledTask {
    pub id: String,
    pub title: String,
    pub enabled: bool,
    pub model: String,
    pub schedule: Schedule,
    pub next_run_at: Option<i64>,
    pub last_run_at: Option<i64>,
    /// The task as the server sent it, for editing without losing what the editor does not show.
    pub raw: Value,
}

/// The tasks of a `scheduledTasks.subscribe` value.
pub fn parse_tasks(value: &Value) -> Vec<ScheduledTask> {
    value["tasks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|task| {
            let schedule = &task["schedule"];
            let schedule = match schedule["type"].as_str()? {
                "interval" => Schedule::Interval {
                    every_ms: schedule["everyMs"].as_i64()?,
                },
                "fixed_time" => Schedule::FixedTime {
                    time: schedule["timeOfDay"].as_str()?.to_owned(),
                    weekdays: schedule["weekdays"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|day| day.as_u64().map(|day| day as u8))
                        .collect(),
                },
                "once" => Schedule::Once {
                    run_at: iso_millis(schedule["runAt"].as_str()?)?,
                },
                _ => Schedule::Webhook,
            };
            Some(ScheduledTask {
                id: task["id"].as_str()?.to_owned(),
                title: task["title"].as_str().unwrap_or_default().to_owned(),
                enabled: task["enabled"] != false,
                model: task["modelSelection"]["model"].as_str().unwrap_or_default().to_owned(),
                schedule,
                next_run_at: task["nextRunAt"].as_str().and_then(iso_millis),
                last_run_at: task["lastRunAt"].as_str().and_then(iso_millis),
                raw: task.clone(),
            })
        })
        .collect()
}

/// 0 = Sunday, for a local time.
pub fn weekday(local: i64) -> u8 {
    (local.div_euclid(DAY) + 4).rem_euclid(7) as u8
}

/// Local midnight of the Monday of `local`'s week, moved by whole weeks.
pub fn week_start(local: i64, weeks: i64) -> i64 {
    let midnight = local.div_euclid(DAY) * DAY;
    let since_monday = (i64::from(weekday(local)) + 6) % 7;
    midnight - since_monday * DAY + weeks * 7 * DAY
}

fn clock(local: i64) -> String {
    let minutes = local.rem_euclid(DAY) / 60_000;
    format!("{:02}:{:02}", minutes / 60, minutes % 60)
}

/// Minutes after midnight of "HH:MM".
pub fn minutes_of(time: &str) -> i64 {
    let mut parts = time.split(':').map(|part| part.trim().parse::<i64>().unwrap_or(0));
    parts.next().unwrap_or(0) * 60 + parts.next().unwrap_or(0)
}

#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    /// Index into the tasks.
    pub task: usize,
    pub time: String,
}

pub struct Week {
    /// Monday first.
    pub days: [Vec<Entry>; 7],
    /// Interval and webhook tasks, by index.
    pub repeating: Vec<usize>,
}

/// `calendarEntries`: where each task falls in the week starting at `start` (local ms).
pub fn calendar(tasks: &[ScheduledTask], start: i64, offset_ms: i64) -> Week {
    let mut days: [Vec<Entry>; 7] = Default::default();
    let mut repeating = Vec::new();
    let end = start + 7 * DAY;
    let column = |sunday_based: u8| (usize::from(sunday_based) + 6) % 7;
    let place = |days: &mut [Vec<Entry>; 7], task: usize, local: i64| {
        days[column(weekday(local))].push(Entry {
            task,
            time: clock(local),
        });
    };
    for (index, task) in tasks.iter().enumerate() {
        match &task.schedule {
            Schedule::FixedTime { time, weekdays } => {
                let all = [1, 2, 3, 4, 5, 6, 0];
                let on: &[u8] = if weekdays.is_empty() { &all } else { weekdays };
                for day in on.iter().filter(|day| **day < 7) {
                    days[column(*day)].push(Entry {
                        task: index,
                        time: time.clone(),
                    });
                }
            }
            Schedule::Once { run_at } => {
                let local = run_at + offset_ms;
                if (start..end).contains(&local) {
                    place(&mut days, index, local);
                }
            }
            Schedule::Interval { every_ms } => {
                repeating.push(index);
                // Every few hours or longer: each run also sits in the grid at its time.
                let Some(anchor) = task.next_run_at.or(task.last_run_at) else {
                    continue;
                };
                if *every_ms < 3 * HOUR {
                    continue;
                }
                let anchor = anchor + offset_ms;
                let steps = (start - anchor).div_euclid(*every_ms)
                    + i64::from((start - anchor).rem_euclid(*every_ms) != 0);
                let mut at = anchor + steps * every_ms;
                while at < end {
                    place(&mut days, index, at);
                    at += every_ms;
                }
            }
            Schedule::Webhook => repeating.push(index),
        }
    }
    Week { days, repeating }
}

/// `everyLabel`: "30 min", "2 h", "1.5 h".
pub fn every_label(ms: i64) -> String {
    let minutes = (ms as f64 / 60_000.0).round() as i64;
    if minutes < 60 {
        return format!("{minutes} min");
    }
    if minutes % 60 == 0 {
        format!("{} h", minutes / 60)
    } else {
        format!("{:.1} h", minutes as f64 / 60.0)
    }
}

/// The seven block colors (Tailwind 500s of the web `TONES`), stable per task id.
pub fn tone(id: &str) -> u32 {
    const TONES: [u32; 7] = [
        0x0ea5e9ff, 0x8b5cf6ff, 0x10b981ff, 0xf59e0bff, 0xf43f5eff, 0x14b8a6ff, 0x6366f1ff,
    ];
    let mut hash: i32 = 0;
    for unit in id.encode_utf16() {
        hash = hash.wrapping_mul(31).wrapping_add(i32::from(unit));
    }
    TONES[(hash.unsigned_abs() % 7) as usize]
}

/// (day of month, month 1-12, year) for a local time.
pub fn civil(local: i64) -> (u32, u32, i64) {
    let days = local.div_euclid(DAY) + 719_468;
    let era = days.div_euclid(146_097);
    let doe = days - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (day, month, year)
}

pub const WEEKDAY_NAMES: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
pub const MONTH_NAMES: [&str; 12] = [
    "January", "February", "March", "April", "May", "June", "July", "August", "September",
    "October", "November", "December",
];

/// A prebuilt agent (`WORKFLOW_TEMPLATES`): picking one fills a new task's title, prompt and
/// schedule; everything stays editable.
pub struct Template {
    pub id: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    pub prompt: &'static str,
    /// "HH:MM" and weekdays, or None for an interval.
    pub fixed: Option<(&'static str, &'static [u8])>,
    pub interval_minutes: Option<&'static str>,
    /// Plan mode: it reports and proposes, it changes no files.
    pub plan_only: bool,
}

const WEEKDAYS: &[u8] = &[1, 2, 3, 4, 5];

pub const TEMPLATES: [Template; 8] = [
    Template {
        id: "morning-brief",
        title: "Morning brief",
        description: "Weekdays 08:30: what changed in the project since yesterday.",
        prompt: "Write a short morning brief for this project: commits and merged pull requests since yesterday, open pull requests waiting for review, failing CI, and the three most important open issues. Use short bullet points.",
        fixed: Some(("08:30", WEEKDAYS)),
        interval_minutes: None,
        plan_only: true,
    },
    Template {
        id: "issue-triage",
        title: "Issue triage",
        description: "Daily 10:00: label, deduplicate and prioritise new issues.",
        prompt: "Look at the issues opened in the last 24 hours. For each: suggest labels, link likely duplicates, estimate severity and say who or which area it belongs to. End with a prioritised list.",
        fixed: Some(("10:00", WEEKDAYS)),
        interval_minutes: None,
        plan_only: true,
    },
    Template {
        id: "dependency-check",
        title: "Dependency check",
        description: "Mondays 09:00: outdated and vulnerable packages, with an update plan.",
        prompt: "Check this project's dependencies for outdated versions and known vulnerabilities. Group them by risk, say which updates are safe, and propose the exact commands to update the safe ones.",
        fixed: Some(("09:00", &[1])),
        interval_minutes: None,
        plan_only: true,
    },
    Template {
        id: "test-watch",
        title: "Test watcher",
        description: "Every 6 hours: run the tests and fix what broke.",
        prompt: "Run the project's test suite. If tests fail, find the cause, fix it with the smallest change, run the tests again and summarise what you changed. If everything passes, say so in one line.",
        fixed: None,
        interval_minutes: Some("360"),
        plan_only: false,
    },
    Template {
        id: "code-review",
        title: "Evening code review",
        description: "Weekdays 18:00: review today's changes for bugs.",
        prompt: "Review the changes committed today. Look for bugs, missing error handling, security problems and missing tests. List findings by severity with file and line.",
        fixed: Some(("18:00", WEEKDAYS)),
        interval_minutes: None,
        plan_only: true,
    },
    Template {
        id: "weekly-report",
        title: "Weekly report",
        description: "Fridays 16:00: what shipped this week, for the team.",
        prompt: "Write a weekly report: features shipped, bugs fixed, pull requests merged, open risks, and next week's focus. Keep it under 300 words and ready to paste into a team channel.",
        fixed: Some(("16:00", &[5])),
        interval_minutes: None,
        plan_only: true,
    },
    Template {
        id: "docs-sync",
        title: "Docs in sync",
        description: "Wednesdays 11:00: update the docs where the code changed.",
        prompt: "Compare the README and docs with this week's code changes. Update documentation that no longer matches the code, and list what you changed.",
        fixed: Some(("11:00", &[3])),
        interval_minutes: None,
        plan_only: false,
    },
    Template {
        id: "cleanup",
        title: "Tidy up",
        description: "Sundays 20:00: dead code, unused files and TODOs.",
        prompt: "Find dead code, unused exports and files, and stale TODO comments. Remove what is clearly unused, keep anything uncertain, and summarise the changes.",
        fixed: Some(("20:00", &[0])),
        interval_minutes: None,
        plan_only: false,
    },
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScheduleMode {
    Fixed,
    Interval,
    Once,
    Webhook,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkspaceMode {
    /// A new worktree from `base_ref` (the web default).
    Worktree,
    /// The project checkout itself.
    Root,
    /// A checkout the user names.
    Existing,
}

/// The editor's fields (`DraftState`).
#[derive(Clone, Debug, PartialEq)]
pub struct TaskDraft {
    pub title: String,
    pub prompt: String,
    pub enabled: bool,
    pub mode: ScheduleMode,
    pub time_of_day: String,
    pub weekdays: Vec<u8>,
    pub interval_minutes: String,
    /// Local "YYYY-MM-DD HH:MM", and the saved ISO time it came from.
    pub run_at: String,
    pub saved_run_at: String,
    pub signature_enabled: bool,
    pub signature_header: String,
    /// "hex" or "base64".
    pub signature_encoding: String,
    pub signature_prefix: String,
    /// Blank keeps the stored secret.
    pub signature_secret: String,
    pub max_age_minutes: String,
    pub project_id: String,
    pub model: Option<Value>,
    pub plan_only: bool,
    pub workspace: WorkspaceMode,
    /// Blank: the project's default branch.
    pub base_ref: String,
    pub start_from_origin: bool,
    pub existing_path: String,
}

impl Default for TaskDraft {
    /// `EMPTY_DRAFT`.
    fn default() -> Self {
        Self {
            title: String::new(),
            prompt: String::new(),
            enabled: true,
            mode: ScheduleMode::Fixed,
            time_of_day: "09:00".into(),
            weekdays: WEEKDAYS.to_vec(),
            interval_minutes: "15".into(),
            run_at: String::new(),
            saved_run_at: String::new(),
            signature_enabled: false,
            signature_header: "x-hub-signature-256".into(),
            signature_encoding: "hex".into(),
            signature_prefix: "sha256=".into(),
            signature_secret: String::new(),
            max_age_minutes: String::new(),
            project_id: String::new(),
            model: None,
            plan_only: false,
            workspace: WorkspaceMode::Worktree,
            base_ref: String::new(),
            start_from_origin: true,
            existing_path: String::new(),
        }
    }
}

fn valid_time(time: &str) -> bool {
    let Some((hours, minutes)) = time.trim().split_once(':') else {
        return false;
    };
    matches!((hours.parse::<u8>(), minutes.parse::<u8>()), (Ok(h), Ok(m)) if h < 24 && m < 60 && minutes.len() == 2)
}

/// Milliseconds as local "YYYY-MM-DD HH:MM".
pub fn local_minutes(local: i64) -> String {
    let (day, month, year) = civil(local);
    let minutes = local.rem_euclid(DAY) / 60_000;
    format!("{year:04}-{month:02}-{day:02} {:02}:{:02}", minutes / 60, minutes % 60)
}

/// Milliseconds as ISO-8601 UTC, as the server stores times.
pub fn iso_from_millis(utc: i64) -> String {
    let (day, month, year) = civil(utc);
    let millis = utc.rem_euclid(DAY);
    let (seconds, millis) = (millis / 1000, millis % 1000);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        seconds / 3600,
        seconds / 60 % 60,
        seconds % 60
    )
}

/// Local "YYYY-MM-DD HH:MM" to UTC milliseconds, given the local offset.
pub fn parse_local_minutes(text: &str, offset_ms: i64) -> Option<i64> {
    let text = text.trim();
    let (date, time) = text.split_once([' ', 'T'])?;
    if !valid_time(time) || date.len() != 10 {
        return None;
    }
    let local = crate::iso_millis(&format!("{date}T{}:00", time.trim()))?;
    // Reject dates that roll over, such as 2026-02-31.
    (local_minutes(local) == format!("{date} {}", time.trim())).then_some(local - offset_ms)
}

/// `scheduledTaskWorktreeBaseRef` for a blank base: the checkout's default branch (origin's
/// HEAD), else `main` or `master`, else `main`.
pub fn default_base_ref(workspace_root: &str) -> String {
    let git = |args: &[&str]| {
        let mut command = std::process::Command::new("git");
        command.arg("-C").arg(workspace_root).args(args);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        command
            .output()
            .ok()
            .filter(|output| output.status.success())
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
    };
    if workspace_root.is_empty() {
        return "main".into();
    }
    if let Some(head) = git(&["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
        && let Some(name) = head.strip_prefix("origin/").filter(|name| !name.is_empty())
    {
        return name.to_owned();
    }
    let refs = git(&["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes"]).unwrap_or_default();
    for name in ["main", "master"] {
        if let Some(found) = refs.lines().find(|line| *line == name || *line == format!("origin/{name}")) {
            return found.to_owned();
        }
    }
    "main".into()
}

impl TaskDraft {
    pub fn from_template(template: &Template, base: TaskDraft) -> Self {
        let mut draft = TaskDraft {
            title: template.title.into(),
            prompt: template.prompt.into(),
            plan_only: template.plan_only,
            ..base
        };
        if let Some((time, days)) = template.fixed {
            draft.mode = ScheduleMode::Fixed;
            draft.time_of_day = time.into();
            draft.weekdays = days.to_vec();
        }
        if let Some(minutes) = template.interval_minutes {
            draft.mode = ScheduleMode::Interval;
            draft.interval_minutes = minutes.into();
        }
        draft
    }

    /// `taskToDraft`.
    pub fn of(task: &ScheduledTask, offset_ms: i64) -> Self {
        let raw = &task.raw;
        let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
        let mut draft = TaskDraft {
            title: task.title.clone(),
            prompt: text(&raw["prompt"]),
            enabled: task.enabled,
            project_id: text(&raw["projectId"]),
            model: raw["modelSelection"].is_object().then(|| raw["modelSelection"].clone()),
            plan_only: raw["interactionMode"] == "plan",
            ..TaskDraft::default()
        };
        let workspace = &raw["workspaceStrategy"];
        match workspace["type"].as_str() {
            Some("root") => draft.workspace = WorkspaceMode::Root,
            Some("existing_worktree") => {
                draft.workspace = WorkspaceMode::Existing;
                draft.existing_path = text(&workspace["worktreePath"]);
            }
            _ => {
                draft.base_ref = text(&workspace["baseRef"]);
                draft.start_from_origin = workspace["startFromOrigin"] != false;
            }
        }
        match &task.schedule {
            Schedule::FixedTime { time, weekdays } => {
                draft.time_of_day = time.clone();
                draft.weekdays = if weekdays.is_empty() { vec![1, 2, 3, 4, 5, 6, 0] } else { weekdays.clone() };
            }
            Schedule::Interval { every_ms } => {
                draft.mode = ScheduleMode::Interval;
                draft.interval_minutes = (every_ms / 60_000).to_string();
            }
            Schedule::Once { run_at } => {
                draft.mode = ScheduleMode::Once;
                draft.run_at = local_minutes(run_at + offset_ms);
                draft.saved_run_at = text(&raw["schedule"]["runAt"]);
            }
            Schedule::Webhook => {
                draft.mode = ScheduleMode::Webhook;
                let schedule = &raw["schedule"];
                let signature = &schedule["signature"];
                if signature.is_object() {
                    draft.signature_enabled = true;
                    draft.signature_header = text(&signature["header"]);
                    draft.signature_encoding = text(&signature["encoding"]);
                    draft.signature_prefix = text(&signature["prefix"]);
                }
                if let Some(age) = schedule["maxDeliveryAgeMinutes"].as_i64() {
                    draft.max_age_minutes = age.to_string();
                }
            }
        }
        draft
    }

    fn schedule(&self, editing: Option<&ScheduledTask>, offset_ms: i64) -> Result<Value, String> {
        Ok(match self.mode {
            ScheduleMode::Fixed => {
                if !valid_time(&self.time_of_day) {
                    return Err("Enter the time as HH:MM.".into());
                }
                let mut days = self.weekdays.clone();
                days.sort_unstable();
                days.dedup();
                if days.is_empty() || days.len() == 7 {
                    json!({ "type": "fixed_time", "timeOfDay": self.time_of_day.trim() })
                } else {
                    json!({ "type": "fixed_time", "timeOfDay": self.time_of_day.trim(), "weekdays": days })
                }
            }
            ScheduleMode::Interval => {
                let minutes: f64 = self.interval_minutes.trim().parse().unwrap_or(0.0);
                let every_ms = (minutes * 60_000.0).round();
                if !(every_ms >= 60_000.0 && every_ms.is_finite()) {
                    return Err("Enter an interval of at least one minute.".into());
                }
                json!({ "type": "interval", "everyMs": every_ms as i64 })
            }
            ScheduleMode::Once => {
                let unchanged = crate::iso_millis(&self.saved_run_at)
                    .is_some_and(|saved| local_minutes(saved + offset_ms) == self.run_at.trim());
                let run_at = if unchanged {
                    self.saved_run_at.clone()
                } else {
                    let utc = parse_local_minutes(&self.run_at, offset_ms)
                        .ok_or("Pick a date and time as YYYY-MM-DD HH:MM.")?;
                    iso_from_millis(utc)
                };
                json!({ "type": "once", "runAt": run_at })
            }
            ScheduleMode::Webhook => {
                let age = self.max_age_minutes.trim();
                let age = if age.is_empty() {
                    Value::Null
                } else {
                    match age.parse::<i64>() {
                        Ok(minutes) if (1..=1440).contains(&minutes) => json!(minutes),
                        _ => return Err("Enter whole minutes from 1 to 1440, or leave it blank.".into()),
                    }
                };
                let signature = if self.signature_enabled {
                    let header = self.signature_header.trim();
                    let secret = self.signature_secret.trim();
                    let stored = editing.is_some_and(|task| task.raw["webhook"]["hasSecret"] == true);
                    if header.is_empty() || (secret.is_empty() && !stored) {
                        return Err("Enter the signature header and secret.".into());
                    }
                    let mut signature = json!({
                        "header": header,
                        "encoding": if self.signature_encoding == "base64" { "base64" } else { "hex" },
                        "prefix": self.signature_prefix,
                    });
                    if !secret.is_empty() {
                        signature["secret"] = json!(secret);
                    }
                    signature
                } else {
                    Value::Null
                };
                // Request keys and filters are edited in the desktop app; they stay as saved.
                let dedupe = editing
                    .map(|task| task.raw["schedule"]["dedupe"].clone())
                    .filter(Value::is_object)
                    .unwrap_or_else(|| json!({}));
                json!({ "type": "webhook", "signature": signature, "maxDeliveryAgeMinutes": age, "dedupe": dedupe })
            }
        })
    }

    /// The `scheduledTasks.upsert` input, or what is missing. `base_ref` is the automatic base
    /// for a worktree when none is typed. An edit keeps the task's thread and runtime mode.
    pub fn upsert_input(
        &self,
        editing: Option<&ScheduledTask>,
        offset_ms: i64,
        base_ref: &str,
    ) -> Result<Value, String> {
        let (title, prompt) = (self.title.trim(), self.prompt.trim());
        let Some(model) = self.model.clone() else {
            return Err("Add a title, prompt, project, and model.".into());
        };
        if title.is_empty() || prompt.is_empty() || self.project_id.is_empty() {
            return Err("Add a title, prompt, project, and model.".into());
        }
        let schedule = self.schedule(editing, offset_ms)?;
        let workspace = match self.workspace {
            WorkspaceMode::Root => json!({ "type": "root" }),
            WorkspaceMode::Existing => {
                let path = self.existing_path.trim();
                if path.is_empty() {
                    return Err("Enter the path of the checkout to run in.".into());
                }
                json!({ "type": "existing_worktree", "worktreePath": path })
            }
            WorkspaceMode::Worktree => {
                let typed = self.base_ref.trim();
                json!({
                    "type": "worktree",
                    "baseRef": if typed.is_empty() { base_ref } else { typed },
                    "startFromOrigin": self.start_from_origin,
                })
            }
        };
        let mut input = json!({
            "title": title,
            "prompt": prompt,
            "enabled": self.enabled,
            "schedule": schedule,
            "projectId": self.project_id,
            "workspaceStrategy": workspace,
            "modelSelection": model,
            "runtimeMode": "full-access",
            "interactionMode": if self.plan_only { "plan" } else { "default" },
            "creationSource": "web",
        });
        match editing {
            Some(task) => {
                input["id"] = json!(task.id);
                input["requireExisting"] = json!(true);
                input["threadId"] = task.raw["threadId"].clone();
                for key in ["runtimeMode", "threadMode"] {
                    if !task.raw[key].is_null() {
                        input[key] = task.raw[key].clone();
                    }
                }
            }
            None => input["threadId"] = Value::Null,
        }
        Ok(input)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tasks_land_on_their_days() {
        let value = json!({"tasks": [
            {"id": "a", "title": "Brief", "enabled": true, "modelSelection": {"model": "m"},
             "schedule": {"type": "fixed_time", "timeOfDay": "13:00", "weekdays": [1]},
             "nextRunAt": null, "lastRunAt": null},
            {"id": "b", "title": "Every 6 h", "enabled": true, "modelSelection": {"model": "m"},
             "schedule": {"type": "interval", "everyMs": 21600000},
             "nextRunAt": "2026-12-14T06:00:00Z", "lastRunAt": null},
            {"id": "c", "title": "Hook", "enabled": false, "modelSelection": {"model": "m"},
             "schedule": {"type": "webhook"}, "nextRunAt": null, "lastRunAt": null},
            {"id": "d", "title": "Once", "enabled": true, "modelSelection": {"model": "m"},
             "schedule": {"type": "once", "runAt": "2026-12-17T08:30:00Z"}, "nextRunAt": null, "lastRunAt": null}
        ]});
        let tasks = parse_tasks(&value);
        assert_eq!(tasks.len(), 4);
        // Saturday 2026-12-12 in UTC+1: the week starts Monday 2026-12-07.
        let offset = HOUR;
        let now = iso_millis("2026-12-12T10:00:00Z").unwrap() + offset;
        assert_eq!(weekday(now), 6);
        let start = week_start(now, 1);
        assert_eq!(civil(start), (14, 12, 2026));
        let week = calendar(&tasks, start, offset);
        assert_eq!(week.days[0][0], Entry { task: 0, time: "13:00".into() });
        assert_eq!(week.repeating, [1, 2]);
        // Every 6 h from 07:00 local on Monday: four a day from Monday, back to 01:00.
        let interval: Vec<&Entry> = week.days.iter().flatten().filter(|e| e.task == 1).collect();
        assert_eq!(interval.len(), 28);
        assert_eq!(interval[0].time, "01:00");
        let once: Vec<&Entry> = week.days[3].iter().filter(|e| e.task == 3).collect();
        assert_eq!(once[0].time, "09:30");
        assert_eq!(every_label(5_400_000), "1.5 h");
        assert_eq!(every_label(1_800_000), "30 min");
    }

    #[test]
    fn drafts_save_like_the_web_editor() {
        let template = &TEMPLATES[0];
        let mut draft = TaskDraft::from_template(template, TaskDraft::default());
        assert!(draft.upsert_input(None, 0, "main").is_err(), "no project or model yet");
        draft.project_id = "p1".into();
        draft.model = Some(json!({"instanceId": "codex", "model": "gpt-5"}));
        let input = draft.upsert_input(None, 0, "main").unwrap();
        assert_eq!(input["schedule"], json!({"type": "fixed_time", "timeOfDay": "08:30", "weekdays": [1, 2, 3, 4, 5]}));
        assert_eq!(input["interactionMode"], "plan");
        assert_eq!(input["workspaceStrategy"], json!({"type": "worktree", "baseRef": "main", "startFromOrigin": true}));
        draft.weekdays = vec![0, 1, 2, 3, 4, 5, 6];
        assert_eq!(draft.upsert_input(None, 0, "main").unwrap()["schedule"], json!({"type": "fixed_time", "timeOfDay": "08:30"}));
        draft.time_of_day = "8:3".into();
        assert!(draft.upsert_input(None, 0, "main").is_err());
        let watcher = TaskDraft::from_template(&TEMPLATES[3], draft.clone());
        assert_eq!(watcher.upsert_input(None, 0, "main").unwrap()["schedule"], json!({"type": "interval", "everyMs": 21_600_000}));

        let mut once = draft.clone();
        once.mode = ScheduleMode::Once;
        once.run_at = "2026-12-24 18:30".into();
        let hour = 3_600_000;
        assert_eq!(once.upsert_input(None, hour, "main").unwrap()["schedule"]["runAt"], "2026-12-24T17:30:00.000Z");
        once.run_at = "2026-02-31 10:00".into();
        assert!(once.upsert_input(None, hour, "main").is_err());

        let mut hook = draft.clone();
        hook.mode = ScheduleMode::Webhook;
        hook.signature_enabled = true;
        assert!(hook.upsert_input(None, 0, "main").is_err(), "a new signature needs a secret");
        hook.signature_secret = "s3".into();
        hook.max_age_minutes = "30".into();
        let schedule = hook.upsert_input(None, 0, "main").unwrap()["schedule"].clone();
        assert_eq!(schedule["signature"]["secret"], "s3");
        assert_eq!(schedule["maxDeliveryAgeMinutes"], 30);

        let task = ScheduledTask {
            id: "t1".into(),
            title: "x".into(),
            enabled: true,
            model: "gpt-5".into(),
            schedule: Schedule::Once { run_at: crate::iso_millis("2026-12-24T17:30:00.000Z").unwrap() },
            next_run_at: None,
            last_run_at: None,
            raw: json!({"prompt": "p", "projectId": "p1", "modelSelection": {"instanceId": "codex", "model": "gpt-5"},
                "schedule": {"type": "once", "runAt": "2026-12-24T17:30:00.000Z"},
                "interactionMode": "default", "runtimeMode": "approval-required", "threadId": "th1",
                "workspaceStrategy": {"type": "existing_worktree", "worktreePath": "E:/w"}}),
        };
        let edit = TaskDraft::of(&task, hour);
        assert_eq!(edit.run_at, "2026-12-24 18:30");
        assert_eq!(edit.workspace, WorkspaceMode::Existing);
        let input = edit.upsert_input(Some(&task), hour, "main").unwrap();
        assert_eq!(input["id"], "t1");
        assert_eq!(input["schedule"]["runAt"], "2026-12-24T17:30:00.000Z", "unchanged time kept");
        assert_eq!(input["runtimeMode"], "approval-required", "kept");
        assert_eq!(input["threadId"], "th1", "kept");
        assert_eq!(input["workspaceStrategy"]["worktreePath"], "E:/w");
    }
}
