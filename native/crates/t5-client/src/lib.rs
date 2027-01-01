//! A T5 Code client without UI, shared by the native desktop app and the Android app: read a
//! pairing link, sign in like the web app (`/api/auth/browser-session`), get a WebSocket ticket,
//! then speak Effect RPC (JSON over WebSocket): the thread list from
//! `orchestration.subscribeShell`, one open chat from `orchestration.subscribeThread` with live
//! text deltas, and `message.dispatch` / `thread.stop` through `orchestration.dispatchCommand`.
//!
//! The connection runs on the caller's thread ([`run`]); the UI sends [`Command`]s and receives
//! [`Event`]s over channels.

pub mod addresses;
pub mod local;
pub mod markdown;
mod math;
pub mod qr_code;
pub mod agents;
pub mod alerts;
mod background;
pub mod questions;
pub mod usage;
pub mod workflows;

use std::collections::HashMap;
use std::sync::mpsc::{Receiver, Sender, TryRecvError};
use std::time::{Duration, Instant};

pub use background::BackgroundTask;
pub use questions::PendingQuestions;
use serde_json::{Value, json};
use tungstenite::Message;

/// A server and the session cookie that signs in to it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Session {
    pub origin: String,
    pub cookie: String,
}

/// A pairing link (what the desktop shows as a QR code), as origin and one-time token. Takes
/// `http://host:port/pair#token=…`, `…?token=…` and `t3code://…?pairingUrl=<link>`.
pub fn parse_pairing_link(input: &str) -> Option<(String, String)> {
    let input = input.trim();
    if let Some(rest) = input.strip_prefix("t3code:") {
        let query = rest.split_once('?')?.1;
        let link = query
            .split('&')
            .find_map(|pair| pair.strip_prefix("pairingUrl="))?;
        return parse_pairing_link(&percent_decode(link));
    }
    let (scheme, rest) = input.split_once("://")?;
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let host = rest.split(['/', '#', '?']).next()?;
    if host.is_empty() {
        return None;
    }
    let token = input
        .split(['#', '?', '&'])
        .find_map(|part| part.strip_prefix("token="))
        .map(percent_decode)?;
    (!token.is_empty()).then(|| (format!("{scheme}://{host}"), token))
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let hex = |byte: u8| (byte as char).to_digit(16);
        if bytes[index] == b'%'
            && let (Some(high), Some(low)) = (
                bytes.get(index + 1).copied().and_then(hex),
                bytes.get(index + 2).copied().and_then(hex),
            )
        {
            out.push((high * 16 + low) as u8);
            index += 3;
        } else {
            out.push(if bytes[index] == b'+' {
                b' '
            } else {
                bytes[index]
            });
            index += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn percent_encode(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (byte as char).to_string()
            }
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

impl Session {
    /// Trades a pairing token for a session, as the web app's pairing page does.
    pub fn pair(origin: &str, token: &str) -> Result<Self, String> {
        let response = ureq::post(&format!("{origin}/api/auth/browser-session"))
            .set("Origin", origin)
            .timeout(Duration::from_secs(15))
            .send_json(json!({ "credential": token }))
            .map_err(|error| match error {
                ureq::Error::Status(401 | 403, _) => {
                    "The pairing link was already used or has expired. Create a new one on the desktop.".to_owned()
                }
                other => format!("Cannot reach T5 Code at {origin}: {other}"),
            })?;
        let cookie = response
            .all("set-cookie")
            .into_iter()
            .filter_map(|cookie| cookie.split(';').next())
            .find(|pair| {
                pair.split_once('=')
                    .is_some_and(|(_, value)| !value.is_empty())
            })
            .map(str::to_owned)
            .ok_or("The server sent no session.")?;
        Ok(Self {
            origin: origin.to_owned(),
            cookie,
        })
    }

    /// A one-time ticket for `/ws`. `Err(None)` when the session is no longer valid.
    pub fn ticket(&self) -> Result<String, Option<String>> {
        let response = ureq::post(&format!("{}/api/auth/websocket-ticket/rpc", self.origin))
            .set("Cookie", &self.cookie)
            .set("Origin", &self.origin)
            .timeout(Duration::from_secs(15))
            .call();
        let response = match response {
            Ok(response) => response,
            Err(ureq::Error::Status(401 | 403, _)) => return Err(None),
            Err(error) => return Err(Some(format!("Cannot reach T5 Code: {error}"))),
        };
        let body: Value = response
            .into_json()
            .map_err(|error| Some(error.to_string()))?;
        body["ticket"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| Some("The server sent no ticket.".into()))
    }

    /// Saved form: one line each, origin then cookie.
    pub fn to_text(&self) -> String {
        format!("{}\n{}\n", self.origin, self.cookie)
    }

    pub fn from_text(text: &str) -> Option<Self> {
        let mut lines = text.lines();
        let origin = lines.next()?.trim().to_owned();
        let cookie = lines.next()?.trim().to_owned();
        (!origin.is_empty() && !cookie.is_empty()).then_some(Self { origin, cookie })
    }
}

#[derive(Clone, Debug, Default)]
pub struct Shell {
    pub projects: Vec<Project>,
    /// Newest first.
    pub threads: Vec<ThreadSummary>,
}

#[derive(Clone, Debug)]
pub struct Project {
    pub id: String,
    pub title: String,
    pub archived: bool,
    /// Pinned on the desktop: listed first.
    pub pinned: bool,
    /// The project's folder on the server's machine.
    pub workspace_root: String,
    /// The project's default model selection, as the server sends it.
    pub default_model: Option<Value>,
}

#[derive(Clone, Debug, Default)]
pub struct ThreadSummary {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub updated_at: String,
    pub archived: bool,
    /// `idle`, or the status of its run (`running`, `waiting`, …).
    pub status: String,
    /// `{instanceId, model, options?}`.
    pub model: Option<Value>,
    pub runtime_mode: String,
    pub interaction_mode: String,
    /// The worktree the thread works in, when it has its own.
    pub worktree_path: Option<String>,
    /// A run is under way (queued, starting, running or waiting).
    pub working: bool,
    /// It waits on the user: an approval, a question or a plan to accept.
    pub needs_you: bool,
    /// A run finished after the user last looked at the thread.
    pub unseen_done: bool,
    /// The last run failed.
    pub failed: bool,
    /// Thread lists show it: no subagent, side chat, workflow step or delegated task.
    pub listed: bool,
    /// `settled` or `active` when the user moved it by hand.
    pub settled_override: Option<String>,
    pub snoozed_until: Option<String>,
    /// The newest of its update, last message and last finished run.
    pub last_activity: String,
    pub latest_run_id: Option<String>,
    /// Work that goes on after its turn ended. Empty while a run is live: the chat has it then.
    pub background: Vec<BackgroundTask>,
    pub run_live: bool,
}

/// Run states in which a thread is still at work, as `isLiveSubagentShell` counts them.
const LIVE_STATUSES: [&str; 5] = ["preparing", "queued", "starting", "running", "waiting"];

impl ThreadSummary {
    /// Whether it belongs under Settled now: settled or snoozed. `now` in epoch seconds.
    pub fn is_settled(&self, now_seconds: i64) -> bool {
        if self.working || self.needs_you || self.unseen_done {
            return false;
        }
        match self.settled_override.as_deref() {
            Some("settled") => return true,
            Some("active") => return false,
            _ => {}
        }
        self.snoozed_until
            .as_deref()
            .and_then(iso_millis)
            .is_some_and(|until| until > now_seconds * 1000)
    }
}

/// A model a new thread can start with: one of a provider's models.
#[derive(Clone, Debug, PartialEq)]
pub struct ModelChoice {
    pub instance_id: String,
    pub provider: String,
    /// The provider's driver kind (`claudeAgent`, `codex`, `opencode`, …): its logo.
    pub driver: String,
    pub slug: String,
    pub name: String,
    /// The provider's own default model.
    pub is_default: bool,
    /// Added by hand in Settings: never hidden.
    pub is_custom: bool,
    /// The model's context window: its `contextWindow` option's current value, else the catalog's.
    pub context_window_tokens: Option<f64>,
    /// Its reasoning control, when it has one with at least two levels.
    pub reasoning: Option<Reasoning>,
}

/// A model's reasoning levels, as the desktop's reasoning slider shows them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Reasoning {
    /// The option id the selection carries it under, e.g. `reasoningEffort`.
    pub id: String,
    pub label: String,
    /// `(id, label)` from least to most.
    pub choices: Vec<(String, String)>,
    pub default: Option<String>,
}

/// Option ids the desktop treats as reasoning (`REASONING_EFFORT_OPTION_IDS`).
const REASONING_OPTION_IDS: [&str; 8] = [
    "reasoningEffort",
    "effort",
    "reasoning",
    "variant",
    "reasoning_effort",
    "thinking_level",
    "thought_level",
    "thinking",
];

fn declared_reasoning(model: &Value) -> Option<Reasoning> {
    let descriptor = model["capabilities"]["optionDescriptors"]
        .as_array()?
        .iter()
        .find(|option| {
            option["type"] == "select"
                && (option["role"] == "reasoning"
                    || option["id"]
                        .as_str()
                        .is_some_and(|id| REASONING_OPTION_IDS.contains(&id)))
        })?;
    let choices: Vec<(String, String)> = descriptor["options"]
        .as_array()?
        .iter()
        .filter_map(|choice| {
            let id = choice["id"].as_str()?;
            Some((id.to_owned(), choice["label"].as_str().unwrap_or(id).to_owned()))
        })
        .collect();
    if choices.len() < 2 {
        return None;
    }
    let default = descriptor["currentValue"]
        .as_str()
        .map(str::to_owned)
        .or_else(|| {
            descriptor["options"]
                .as_array()?
                .iter()
                .find(|choice| choice["isDefault"] == true)
                .and_then(|choice| choice["id"].as_str().map(str::to_owned))
        });
    Some(Reasoning {
        id: descriptor["id"].as_str().unwrap_or("reasoningEffort").to_owned(),
        label: descriptor["label"].as_str().unwrap_or("Reasoning").to_owned(),
        choices,
        default,
    })
}

/// The reasoning level a selection carries, if any.
pub fn selection_reasoning(selection: &Value) -> Option<String> {
    selection["options"]
        .as_array()?
        .iter()
        .find(|option| {
            option["id"].as_str().is_some_and(|id| {
                REASONING_OPTION_IDS.contains(&id) || id.to_ascii_lowercase().contains("effort")
            })
        })
        .and_then(|option| match &option["value"] {
            Value::String(text) => Some(text.clone()),
            Value::Bool(true) => Some("on".into()),
            _ => None,
        })
}

/// `selection` with its reasoning option (`id`) set to `value`, other options kept.
pub fn with_reasoning(selection: &Value, id: &str, value: &str) -> Value {
    let mut selection = selection.clone();
    let mut options: Vec<Value> = selection["options"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|option| option["id"] != id)
        .collect();
    options.push(json!({ "id": id, "value": value }));
    selection["options"] = Value::Array(options);
    selection
}

/// What a thread's model shows as: a routing model in place of the member it picked.
fn shown_model(selection: &Value) -> Value {
    match selection["routedBy"].as_str() {
        Some(routing_id) => json!({ "instanceId": routing_id, "model": "auto" }),
        None => selection.clone(),
    }
}

impl ModelChoice {
    pub fn selection(&self) -> Value {
        json!({ "instanceId": self.instance_id, "model": self.slug })
    }

    /// "Provider · Model".
    pub fn label(&self) -> String {
        format!("{} · {}", self.provider, self.name)
    }
}

/// Models of the enabled, installed providers, in the server's order.
fn parse_models(config: &Value) -> Vec<ModelChoice> {
    let mut choices = Vec::new();
    for provider in config["providers"].as_array().into_iter().flatten() {
        if provider["enabled"] == false || provider["installed"] == false {
            continue;
        }
        let instance_id = provider["instanceId"].as_str().unwrap_or_default();
        let name = provider["displayName"]
            .as_str()
            .or(provider["driver"].as_str())
            .unwrap_or(instance_id);
        for model in provider["models"].as_array().into_iter().flatten() {
            let Some(slug) = model["slug"].as_str() else {
                continue;
            };
            choices.push(ModelChoice {
                instance_id: instance_id.to_owned(),
                provider: name.to_owned(),
                driver: provider["driver"].as_str().unwrap_or_default().to_owned(),
                slug: slug.to_owned(),
                name: model["name"].as_str().unwrap_or(slug).to_owned(),
                is_default: model["isDefault"] == true,
                is_custom: model["isCustom"] == true,
                context_window_tokens: declared_context_window(model),
                reasoning: declared_reasoning(model),
            });
        }
    }
    choices
}

/// What a new thread in `project_id` starts with when nobody picked a model, as the web app
/// does it: the project's default, else the model of its newest thread, else the first
/// provider's default model.
pub fn default_model(shell: &Shell, project_id: &str, models: &[ModelChoice]) -> Option<Value> {
    shell
        .projects
        .iter()
        .find(|project| project.id == project_id)
        .and_then(|project| project.default_model.clone())
        .or_else(|| {
            shell
                .threads
                .iter()
                .filter(|thread| thread.project_id == project_id)
                .find_map(|thread| thread.model.clone())
        })
        .or_else(|| {
            models
                .iter()
                .find(|choice| choice.is_default)
                .or(models.first())
                .map(ModelChoice::selection)
        })
}

#[derive(Clone, Debug, Default)]
pub struct Chat {
    pub thread_id: String,
    pub title: String,
    pub messages: Vec<ChatMessage>,
    /// The snapshot arrived; before that the chat is loading.
    pub loaded: bool,
    /// How full the context is, as the provider last reported it.
    pub context: Option<ContextUsage>,
    /// Work of ended turns that goes on, for while a run is live; else the shell's list counts.
    pub background: Vec<BackgroundTask>,
    /// When the items still at work began, by [`BackgroundTask::item`].
    pub item_starts: HashMap<String, String>,
    /// What the agent asks the user and has no answer to yet.
    pub questions: Option<PendingQuestions>,
}

/// The parts of `ContextWindowSnapshot` the composer's context bar shows.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ContextUsage {
    pub used_tokens: f64,
    pub max_tokens: Option<f64>,
}

/// `parseContextWindowTokens`: "200k", "1m", "128000".
pub fn parse_context_window(value: &str) -> Option<f64> {
    let trimmed = value.trim().to_lowercase();
    let (number, scale) = match trimmed.strip_suffix('m') {
        Some(rest) => (rest, 1_000_000.0),
        None => match trimmed.strip_suffix('k') {
            Some(rest) => (rest, 1_000.0),
            None => (trimmed.as_str(), 1.0),
        },
    };
    let number = number.trim();
    if number.is_empty() || !number.chars().all(|ch| ch.is_ascii_digit() || ch == '.') {
        return None;
    }
    let tokens = (number.parse::<f64>().ok()? * scale).round();
    (tokens > 0.0 && tokens.is_finite()).then_some(tokens)
}

/// `modelContextWindowTokens` without an explicit option: the descriptor's current or default
/// value, else the catalog's `contextWindowTokens`.
fn declared_context_window(model: &Value) -> Option<f64> {
    let descriptor = model["capabilities"]["optionDescriptors"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|option| option["id"] == "contextWindow");
    let value = descriptor.and_then(|descriptor| {
        descriptor["currentValue"].as_str().map(str::to_owned).or_else(|| {
            descriptor["options"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|option| option["isDefault"] == true)
                .and_then(|option| option["id"].as_str().map(str::to_owned))
        })
    });
    value
        .as_deref()
        .and_then(parse_context_window)
        .or_else(|| model["contextWindowTokens"].as_f64())
}

/// The window the bar measures against for a selection: an explicit `contextWindow` option on
/// it, else the model's declared window.
pub fn selection_context_window(selection: &Value, models: &[ModelChoice]) -> Option<f64> {
    let explicit = selection["options"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|option| option["id"] == "contextWindow");
    if let Some(explicit) = explicit {
        return explicit["value"].as_str().and_then(parse_context_window);
    }
    let slug = selection["model"].as_str().unwrap_or_default();
    models
        .iter()
        .find(|choice| choice.slug == slug && selection["instanceId"] == choice.instance_id.as_str())
        .or_else(|| models.iter().find(|choice| choice.slug == slug))
        .and_then(|choice| choice.context_window_tokens)
}

/// `formatContextWindowTokens`: 950, 9.5k, 128k, 1m.
pub fn format_context_tokens(value: f64) -> String {
    let fraction = |value: f64| {
        let text = format!("{value:.1}");
        text.strip_suffix(".0").map(str::to_owned).unwrap_or(text)
    };
    if !value.is_finite() {
        "0".into()
    } else if value < 1_000.0 {
        format!("{}", value.round() as i64)
    } else if value < 10_000.0 {
        format!("{}k", fraction((value / 100.0).round() / 10.0))
    } else if value < 999_500.0 {
        format!("{}k", (value / 1_000.0).round() as i64)
    } else {
        format!("{}m", fraction((value / 100_000.0).round() / 10.0))
    }
}

/// `ComposerContextBar`: the label ("12k / 200k", "~" when the window is a guess) and the share
/// used, 0 to 100.
pub fn context_bar(usage: Option<&ContextUsage>, model_window: Option<f64>) -> (String, f64) {
    let reported = usage.and_then(|usage| usage.max_tokens).filter(|max| *max > 0.0);
    let estimated = model_window.is_none() && reported.is_none();
    let max = model_window.or(reported).unwrap_or(200_000.0);
    let used_tokens = usage.map_or(0.0, |usage| usage.used_tokens);
    let used = (used_tokens / max * 100.0).clamp(0.0, 100.0).round();
    let label = format!(
        "{} / {}{}",
        format_context_tokens(used_tokens),
        if estimated { "~" } else { "" },
        format_context_tokens(max)
    );
    (label, used)
}

fn millis(value: &Value) -> Option<i64> {
    let text = value.as_str()?;
    iso_millis(text)
}

/// ISO-8601 UTC ("2026-12-12T10:00:00.123Z") to milliseconds, enough to order reports.
pub fn iso_millis(text: &str) -> Option<i64> {
    let (date, time) = text.trim_end_matches('Z').split_once('T')?;
    let mut parts = date.split('-').map(|part| part.parse::<i64>().ok());
    let (year, month, day) = (parts.next()??, parts.next()??, parts.next()??);
    let (clock, fraction) = time.split_once('.').unwrap_or((time, "0"));
    let mut clock = clock.split(':').map(|part| part.parse::<i64>().ok());
    let (hour, minute, second) = (clock.next()??, clock.next()??, clock.next()??);
    let millis = format!("{:0<3}", &fraction[..fraction.len().min(3)]).parse::<i64>().ok()?;
    // Days from civil (Howard Hinnant's algorithm).
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let yoe = year - era * 400;
    let doy = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000 + millis)
}

/// `deriveLatestContextWindowSnapshot` over a thread projection: the newest token report of the
/// active provider thread's kept turns, else the provider thread's own usage; a compaction that
/// finished after that report wins with its after-count.
pub fn context_usage(projection: &Value) -> Option<ContextUsage> {
    let active = projection["thread"]["activeProviderThreadId"].as_str();
    let provider_thread = projection["providerThreads"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|thread| active.is_some() && thread["id"].as_str() == active);
    let rolled_back: Vec<&str> = projection["runs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|run| run["status"] == "rolled_back")
        .filter_map(|run| run["id"].as_str())
        .collect();
    let discarded: Vec<&str> = projection["attempts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|attempt| attempt["runId"].as_str().is_some_and(|run| rolled_back.contains(&run)))
        .filter_map(|attempt| attempt["id"].as_str())
        .collect();
    let live = projection["providerTurns"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|turn| turn["providerThreadId"].as_str() == active || active.is_none())
        .filter(|turn| !turn["attemptId"].as_str().is_some_and(|attempt| discarded.contains(&attempt)))
        .filter(|turn| turn["tokenUsage"].is_object())
        .map(|turn| &turn["tokenUsage"])
        .fold(None::<&Value>, |latest, usage| match latest {
            Some(latest) if millis(&usage["updatedAt"]) < millis(&latest["updatedAt"]) => Some(latest),
            _ => Some(usage),
        });
    let provider_usage = provider_thread
        .map(|thread| &thread["contextUsage"])
        .filter(|usage| usage.is_object());
    let usage_at = live
        .and_then(|usage| millis(&usage["updatedAt"]))
        .or_else(|| provider_usage.and(provider_thread).and_then(|thread| millis(&thread["updatedAt"])));
    let provider_id = provider_thread.and_then(|thread| thread["id"].as_str());
    let compaction = projection["visibleTurnItems"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|entry| {
            let item = &entry["item"];
            item["type"] == "compaction"
                && item["status"] == "completed"
                && (provider_id.is_none()
                    || item["providerThreadId"].is_null()
                    || item["providerThreadId"].as_str() == provider_id)
        })
        .max_by_key(|entry| entry["position"].as_u64().unwrap_or(0))
        .map(|entry| &entry["item"]);
    if let Some(item) = compaction {
        let at = millis(&item["completedAt"]).or_else(|| millis(&item["updatedAt"]));
        if usage_at.is_none() || at > usage_at {
            let max = live
                .and_then(|usage| usage["maxTokens"].as_f64())
                .or_else(|| provider_usage.and_then(|usage| usage["maxTokens"].as_f64()));
            if let Some(used) = item["afterTokenCount"].as_f64().filter(|used| *used >= 0.0) {
                return Some(ContextUsage {
                    used_tokens: used,
                    max_tokens: max,
                });
            }
        }
    }
    if let Some(live) = live {
        return Some(ContextUsage {
            used_tokens: live["usedTokens"].as_f64().unwrap_or(0.0).max(0.0),
            max_tokens: live["maxTokens"].as_f64(),
        });
    }
    provider_usage.map(|usage| ContextUsage {
        used_tokens: usage["usedTokens"].as_f64().unwrap_or(0.0),
        max_tokens: usage["maxTokens"].as_f64(),
    })
}

#[derive(Clone, Debug, PartialEq)]
pub struct ChatMessage {
    pub id: String,
    /// `user`, `assistant`, `reasoning` (the model's thinking), `system`, or `tool` for a
    /// [`ToolCall`].
    pub role: String,
    pub text: String,
    pub streaming: bool,
    pub created_at: String,
    pub tool: Option<ToolCall>,
    /// Pictures sent with a user message.
    pub images: Vec<ImageAttachment>,
}

/// A picture attached to a message: the server hands out its address on request.
#[derive(Clone, Debug, PartialEq)]
pub struct ImageAttachment {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    /// Another kind of file: shown by its name.
    pub file: bool,
}

/// A message's attachments, in order.
pub fn image_attachments(message: &Value) -> Vec<ImageAttachment> {
    message["attachments"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|attachment| {
            Some(ImageAttachment {
                file: attachment["type"] != "image",
                id: attachment["id"].as_str()?.to_owned(),
                name: attachment["name"].as_str().unwrap_or("image").to_owned(),
                mime_type: attachment["mimeType"].as_str().unwrap_or("image/png").to_owned(),
            })
        })
        .collect()
}

/// Work the agent did between messages: a command, a file edit, a search, a tool.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ToolCall {
    pub kind: ToolKind,
    /// What the row says: "Ran", "Edited", "Searched", or the tool's title.
    pub title: String,
    /// The command line, file name or search pattern.
    pub detail: String,
    /// `inProgress`, `completed`, `failed`, … as the server says.
    pub status: String,
    /// The last lines of a command's output.
    pub output: String,
    pub additions: u32,
    pub deletions: u32,
    pub diff: Vec<DiffLine>,
    /// The desktop's icon for the row, by its lucide name.
    pub icon: &'static str,
    /// The file the row is about, when it reads or views one.
    pub path: Option<String>,
}

impl ToolCall {
    pub fn running(&self) -> bool {
        matches!(
            self.status.as_str(),
            "running" | "pending" | "waiting" | "inProgress" | "in_progress"
        )
    }

    pub fn failed(&self) -> bool {
        self.status == "failed" || self.status == "declined"
    }
}

/// The icon of a provider's own tool, by what it does (`workEntryIconName` on the desktop).
fn tool_icon(name: &str) -> &'static str {
    let lower = name.to_lowercase();
    if lower.contains("__preview_") || lower.contains("browser") {
        return "browser";
    }
    if lower.contains("__device_") {
        return "smartphone";
    }
    match lower.rsplit("__").next().unwrap_or_default().replace('_', "").as_str() {
        "read" | "readfile" | "viewimage" | "view" => "eye",
        "find" | "grep" | "glob" | "rg" | "ls" | "search" | "toolsearch" => "search",
        "websearch" | "webfetch" | "fetch" => "globe",
        "bash" | "shell" | "terminal" | "powershell" => "terminal",
        "edit" | "write" | "multiedit" | "notebookedit" => "square-pen",
        "task" | "agent" | "delegatetask" => "bot",
        "todowrite" => "list-todo",
        "execute" => "code-xml",
        _ => "wrench",
    }
}

/// `267572` as "268k".
fn short_tokens(count: f64) -> String {
    if count >= 1000.0 {
        format!("{:.0}k", count / 1000.0)
    } else {
        format!("{count:.0}")
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ToolKind {
    Command,
    FileChange,
    Search,
    Todo,
    Notice,
    #[default]
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DiffLine {
    Hunk(String),
    Added(String),
    Removed(String),
    Context(String),
}

/// Lines of a unified diff, or of old and new text when there is no diff; at most `limit`.
pub fn diff_lines(
    diff: Option<&str>,
    old: Option<&str>,
    new: Option<&str>,
    limit: usize,
) -> Vec<DiffLine> {
    let mut lines = Vec::new();
    if let Some(diff) = diff.filter(|diff| !diff.is_empty()) {
        for line in diff.lines() {
            if line.starts_with("+++")
                || line.starts_with("---")
                || line.starts_with("diff ")
                || line.starts_with("index ")
            {
                continue;
            }
            lines.push(match line.chars().next() {
                Some('@') => DiffLine::Hunk(line.to_owned()),
                Some('+') => DiffLine::Added(line[1..].to_owned()),
                Some('-') => DiffLine::Removed(line[1..].to_owned()),
                Some(' ') => DiffLine::Context(line[1..].to_owned()),
                _ => DiffLine::Context(line.to_owned()),
            });
        }
    } else {
        lines.extend(
            old.into_iter()
                .flat_map(str::lines)
                .map(|line| DiffLine::Removed(line.to_owned())),
        );
        lines.extend(
            new.into_iter()
                .flat_map(str::lines)
                .map(|line| DiffLine::Added(line.to_owned())),
        );
    }
    lines.truncate(limit);
    lines
}

/// The last `count` lines of `text`.
fn tail_lines(text: &str, count: usize) -> String {
    let lines: Vec<&str> = text.trim_end().lines().collect();
    lines[lines.len().saturating_sub(count)..].join("\n")
}

/// One turn item as a tool row; None for items the chat does not show.
fn tool_call(item: &Value) -> Option<ToolCall> {
    let text = |key: &str| item[key].as_str().unwrap_or_default().to_owned();
    let status = text("status");
    let title = item["title"].as_str().map(str::to_owned);
    let call = match item["type"].as_str()? {
        "command_execution" => ToolCall {
            kind: ToolKind::Command,
            title: "Ran".into(),
            detail: text("input"),
            output: tail_lines(item["output"].as_str().unwrap_or_default(), 12),
            icon: "terminal",
            ..ToolCall::default()
        },
        "file_change" => {
            let diff = diff_lines(
                item["diffStr"].as_str(),
                item["oldStr"].as_str(),
                item["newStr"].as_str(),
                400,
            );
            let count = |wanted: fn(&DiffLine) -> bool| {
                diff.iter().filter(|line| wanted(line)).count() as u32
            };
            ToolCall {
                kind: ToolKind::FileChange,
                title: "Edited".into(),
                detail: text("fileName"),
                additions: item["additions"].as_u64().map_or_else(
                    || count(|line| matches!(line, DiffLine::Added(_))),
                    |n| n as u32,
                ),
                deletions: item["deletions"].as_u64().map_or_else(
                    || count(|line| matches!(line, DiffLine::Removed(_))),
                    |n| n as u32,
                ),
                diff,
                icon: "square-pen",
                ..ToolCall::default()
            }
        }
        "file_search" => ToolCall {
            kind: ToolKind::Search,
            title: "Searched files".into(),
            detail: text("pattern"),
            output: format!("{} results", item["results"].as_array().map_or(0, Vec::len)),
            icon: "search",
            ..ToolCall::default()
        },
        "web_search" => ToolCall {
            kind: ToolKind::Search,
            title: "Searched the web".into(),
            detail: item["patterns"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", "),
            icon: "globe",
            ..ToolCall::default()
        },
        "dynamic_tool" => {
            let name = item["toolName"].as_str().unwrap_or("Tool");
            let input = |keys: &[&str]| {
                keys.iter()
                    .find_map(|key| item["input"][*key].as_str())
                    .map(str::to_owned)
            };
            let icon = if item["viewedImagePath"].is_string() {
                "eye"
            } else {
                tool_icon(name)
            };
            ToolCall {
                kind: ToolKind::Other,
                // An MCP tool is `mcp__<server>__<tool>`: its own name says enough.
                title: title.clone().unwrap_or_else(|| {
                    name.rsplit("__").next().unwrap_or(name).replace('_', " ")
                }),
                detail: if title.is_some() {
                    String::new()
                } else {
                    input(&["description", "query", "pattern", "path", "file_path", "url"])
                        .unwrap_or_default()
                },
                icon,
                path: item["viewedImagePath"]
                    .as_str()
                    .map(str::to_owned)
                    .or_else(|| input(&["file_path", "path"]).filter(|_| icon == "eye")),
                ..ToolCall::default()
            }
        }
        "compaction" => {
            let count = |key: &str| item[key].as_f64().map(short_tokens);
            ToolCall {
                kind: ToolKind::Other,
                title: match status.as_str() {
                    "failed" => "Context compaction failed",
                    "cancelled" | "interrupted" => "Context compaction stopped",
                    "completed" => "Context compacted",
                    _ => "Compacting context",
                }
                .into(),
                detail: match (count("beforeTokenCount"), count("afterTokenCount")) {
                    (Some(before), Some(after)) if status == "completed" => {
                        format!("({before} → {after} tokens)")
                    }
                    _ => String::new(),
                },
                icon: "minimize-2",
                ..ToolCall::default()
            }
        }
        "todo_list" => ToolCall {
            kind: ToolKind::Todo,
            title: "Plan".into(),
            output: item["steps"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|step| {
                    let mark = match step["status"].as_str() {
                        Some("completed") => "☑",
                        Some("inProgress" | "in_progress") => "▸",
                        _ => "☐",
                    };
                    format!(
                        "{mark} {}",
                        step["step"]
                            .as_str()
                            .or(step["text"].as_str())
                            .unwrap_or_default()
                    )
                })
                .collect::<Vec<_>>()
                .join("\n"),
            icon: "list-todo",
            ..ToolCall::default()
        },
        "error" => ToolCall {
            kind: ToolKind::Notice,
            title: "Error".into(),
            detail: item["failure"]["message"]
                .as_str()
                .unwrap_or("The provider failed.")
                .to_owned(),
            icon: "circle-alert",
            ..ToolCall::default()
        },
        "system_notice" | "run_interrupt_result" => ToolCall {
            kind: ToolKind::Notice,
            title: String::new(),
            detail: text("message"),
            icon: if item["level"].as_str().is_none_or(|level| level == "info") {
                "zap"
            } else {
                "circle-alert"
            },
            ..ToolCall::default()
        },
        "subagent" => ToolCall {
            kind: ToolKind::Other,
            title: "Subagent".into(),
            icon: "bot",
            detail: title.clone().unwrap_or_default(),
            ..ToolCall::default()
        },
        "approval_request" => ToolCall {
            kind: ToolKind::Notice,
            title: "Waiting for approval".into(),
            icon: "message-circle",
            detail: item["prompt"]
                .as_str()
                .or(item["reason"].as_str())
                .unwrap_or_default()
                .to_owned(),
            ..ToolCall::default()
        },
        _ => return None,
    };
    Some(ToolCall { status, ..call })
}

/// What the UI asks the connection to do.
#[derive(Clone, Debug)]
pub enum Command {
    /// Opens this chat and closes any other.
    OpenChat(String),
    /// Keeps exactly these chats open (split view shows two); each comes as [`Event::Chat`].
    OpenChats(Vec<String>),
    CloseChat,
    /// The access mode of a thread (`full-access`, `approval-required`, …).
    SetRuntimeMode {
        thread_id: String,
        runtime_mode: String,
    },
    /// `plan` or `default`: whether the thread plans before it changes anything.
    SetInteractionMode {
        thread_id: String,
        interaction_mode: String,
    },
    /// `model` switches the thread to another model with this message.
    Send {
        thread_id: String,
        text: String,
        /// Uploaded files: an array of `{type, id, name, mimeType, sizeBytes}`.
        attachments: Value,
        model: Option<Value>,
    },
    /// Creates a thread in a project and sends its first message.
    CreateThread {
        project_id: String,
        text: String,
        /// As in [`Command::Send`].
        attachments: Value,
        model: Value,
        runtime_mode: String,
        interaction_mode: String,
    },
    Stop {
        thread_id: String,
    },
    /// Answers all questions of a request; `answers` from [`PendingQuestions::answers`].
    AnswerQuestions {
        thread_id: String,
        request_id: String,
        answers: Value,
    },
    /// Puts a request away without an answer.
    DismissQuestions {
        thread_id: String,
        request_id: String,
    },
    /// Switches the thread's model or its options (reasoning) without a message.
    SetModel {
        thread_id: String,
        selection: Value,
    },
    /// Moves the thread to Settled, or back to the active threads.
    Settle {
        thread_id: String,
        settled: bool,
    },
    /// Any unary method, e.g. `localModels.snapshot` or `plainChat.poll`; the answer comes back
    /// as [`Event::Reply`] with the same `key`. A stream method (`scheduledTasks.subscribe`)
    /// replies once per chunk with its newest value, until the stream ends.
    Call {
        key: String,
        tag: String,
        payload: Value,
    },
    /// Starts a plain chat answer (`plainChat.start`, then `plainChat.poll` every 250 ms) and
    /// reports it as [`Event::PlainChat`]. `target` is a `PlainChatTarget`, `messages` the chat,
    /// `options` its `PlainChatOptions` (null for none).
    ChatStart {
        target: Value,
        messages: Value,
        options: Value,
    },
    /// `plainChat.stop` for the running answer.
    ChatStop,
    Disconnect,
}

/// What the connection tells the UI.
#[derive(Clone, Debug)]
pub enum Event {
    Status(String),
    Connected,
    Shell(Shell),
    Chat(Chat),
    /// A command failed, with the server's reason.
    Failed(String),
    /// The saved session no longer works: pair again.
    SignedOut,
    /// Load of the machine the server runs on, every few seconds.
    Host(HostLoad),
    /// The models new threads can use, after connecting.
    Models(Vec<ModelChoice>),
    /// A thread made with [`Command::CreateThread`] exists; its id.
    Created(String),
    /// The answer to [`Command::Call`]: the value, or the failure as text.
    Reply {
        key: String,
        result: Result<Value, String>,
    },
    /// The plain chat answer so far; `done` once it ended.
    PlainChat(local::ChatProgress),
    /// The theme the desktop shows, after connecting and whenever it changes there.
    Theme(DesktopTheme),
    /// Subscription limits per provider, as the Usage page shows them.
    Limits(Vec<usage::ProviderLimits>),
    /// Who the server is, from its config.
    Server(ServerInfo),
}

/// `settings.desktopTheme`: the desktop's theme colours by role (`canvas`, `text`, …) per mode,
/// and the mode it shows (`light`, `dark` or `system`). No colours means the stock theme.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DesktopTheme {
    pub theme_id: Option<String>,
    pub appearance: Option<String>,
    pub light: Option<HashMap<String, String>>,
    pub dark: Option<HashMap<String, String>>,
    /// The thinking animation picked there (`random` for one per chat).
    pub thinking_animation: Option<String>,
    /// Whether the word beside it changes.
    pub thinking_words: Option<bool>,
}

impl DesktopTheme {
    pub fn parse(value: &Value) -> Self {
        let colors = |value: &Value| {
            value.as_object().map(|object| {
                object
                    .iter()
                    .filter_map(|(role, color)| Some((role.clone(), color.as_str()?.to_owned())))
                    .collect::<HashMap<_, _>>()
            })
        };
        Self {
            theme_id: value["themeId"].as_str().map(str::to_owned),
            appearance: value["appearance"].as_str().map(str::to_owned),
            light: colors(&value["light"]),
            dark: colors(&value["dark"]),
            thinking_animation: value["thinkingAnimation"].as_str().map(str::to_owned),
            thinking_words: value["thinkingWords"].as_bool(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ServerInfo {
    pub label: String,
    pub version: String,
    pub platform: String,
    pub environment_id: String,
    /// Where it says it can be reached: home network and Tailscale, as origins.
    pub addresses: Vec<String>,
}

fn parse_server_info(config: &Value) -> ServerInfo {
    let environment = &config["environment"];
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    ServerInfo {
        label: text(&environment["label"]),
        version: text(&environment["serverVersion"]),
        platform: environment["platform"]["os"]
            .as_str()
            .or(environment["platform"].as_str())
            .unwrap_or_default()
            .to_owned(),
        environment_id: text(&environment["environmentId"]),
        addresses: config["directEndpoints"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|endpoint| endpoint["httpBaseUrl"].as_str())
            .map(|url| url.trim_end_matches('/').to_owned())
            .collect(),
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct HostLoad {
    /// GPU load (or VRAM use) from 0 to 1; None without a readable GPU.
    pub gpu: Option<f32>,
    pub cpu: Option<f32>,
    pub ram: f32,
}

/// One event of `subscribeServerConfig`; false once the UI is gone.
fn config_event(value: &Value, events: &Sender<Event>) -> bool {
    let mut out = Vec::new();
    match value["type"].as_str() {
        Some("snapshot") => {
            let config = &value["config"];
            out.push(Event::Models(parse_models(config)));
            out.push(Event::Server(parse_server_info(config)));
            out.push(Event::Theme(DesktopTheme::parse(
                &config["settings"]["desktopTheme"],
            )));
            out.push(Event::Limits(usage::parse_limits(config)));
        }
        Some("settingsUpdated") => out.push(Event::Theme(DesktopTheme::parse(
            &value["payload"]["settings"]["desktopTheme"],
        ))),
        Some("settingsPatched") if value["payload"].get("desktopTheme").is_some() => out.push(
            Event::Theme(DesktopTheme::parse(&value["payload"]["desktopTheme"])),
        ),
        Some("providerStatuses") => {
            let models = parse_models(&value["payload"]);
            if !models.is_empty() {
                out.push(Event::Models(models));
            }
            out.push(Event::Limits(usage::parse_limits(&value["payload"])));
        }
        _ => {}
    }
    out.into_iter().all(|event| events.send(event).is_ok())
}

fn parse_host(value: &Value) -> Option<HostLoad> {
    let total = value["totalMemoryBytes"].as_f64()?;
    let available = value["availableMemoryBytes"].as_f64()?;
    if total <= 0.0 {
        return None;
    }
    let gpu = value["gpus"].get(0).and_then(|gpu| {
        gpu["utilization"]
            .as_f64()
            .or_else(|| Some(gpu["memoryUsedBytes"].as_f64()? / gpu["memoryTotalBytes"].as_f64()?))
    });
    Some(HostLoad {
        gpu: gpu.map(|value| value as f32),
        cpu: value["cpuUtilization"].as_f64().map(|value| value as f32),
        ram: (1.0 - available / total) as f32,
    })
}

const SHELL_REQUEST: &str = "1";
const PING_EVERY: Duration = Duration::from_secs(5);
const HOST_EVERY: Duration = Duration::from_secs(5);
/// How long a ping may go unanswered. Without this a phone that left the Wi-Fi waits for minutes.
const SILENCE: Duration = Duration::from_secs(10);
/// Thread events other than text deltas reload the chat, at most this often.
const RELOAD_AFTER: Duration = Duration::from_millis(700);

/// A random v4 UUID for command and message ids.
pub fn uuid() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut bytes = [0u8; 16];
    for (index, chunk) in bytes.chunks_mut(8).enumerate() {
        let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
        hasher.write_usize(index);
        hasher.write_u128(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |time| time.as_nanos()),
        );
        chunk.copy_from_slice(&hasher.finish().to_le_bytes());
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

/// How [`run`] ended without an error.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ended {
    /// The UI asked to disconnect or went away.
    Closed,
    /// The session no longer works (also sent as [`Event::SignedOut`]): pair again.
    SignedOut,
}

type Socket = tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>;

/// A socket whose reads give up after `read_timeout`; None when the session no longer works.
fn open_socket(session: &Session, read_timeout: Duration) -> Result<Option<Socket>, String> {
    let ticket = match session.ticket() {
        Ok(ticket) => ticket,
        Err(None) => return Ok(None),
        Err(Some(error)) => return Err(error),
    };
    let socket_url = format!(
        "{}/ws?orchestrationProtocol=2&wsTicket={}",
        session.origin.replacen("http", "ws", 1),
        percent_encode(&ticket)
    );
    let (socket, _) =
        tungstenite::connect(&socket_url).map_err(|error| format!("WebSocket: {error}"))?;
    let timeout = Some(read_timeout);
    match socket.get_ref() {
        tungstenite::stream::MaybeTlsStream::Plain(stream) => {
            let _ = stream.set_read_timeout(timeout);
        }
        tungstenite::stream::MaybeTlsStream::Rustls(stream) => {
            let _ = stream.get_ref().set_read_timeout(timeout);
        }
        _ => {}
    }
    Ok(Some(socket))
}

/// Connects with `session` and serves `commands` until the connection ends; `Err` with a reason
/// to show when it broke (the caller retries).
pub fn run(
    session: &Session,
    creation_source: &str,
    events: &Sender<Event>,
    commands: &Receiver<Command>,
) -> Result<Ended, String> {
    // Short reads, so commands from the UI go out while the server is quiet.
    let Some(socket) = open_socket(session, Duration::from_millis(100))? else {
        let _ = events.send(Event::SignedOut);
        return Ok(Ended::SignedOut);
    };
    let _ = events.send(Event::Connected);
    let mut connection = Connection {
        socket,
        next_id: 10,
        shell: ShellState::default(),
        chats: Vec::new(),
        pending: HashMap::new(),
        creation_source: creation_source.to_owned(),
        plain: None,
    };
    connection.request(
        SHELL_REQUEST.into(),
        "orchestration.subscribeShell",
        json!({ "requestCompletionMarker": true }),
    )?;
    let config_id = connection.fresh_id();
    connection
        .pending
        .insert(config_id.clone(), Pending::Config);
    connection.request(config_id, "server.getConfig", json!({}))?;
    let stream_id = connection.fresh_id();
    connection
        .pending
        .insert(stream_id.clone(), Pending::ConfigStream);
    connection.request(
        stream_id,
        "subscribeServerConfig",
        json!({
            "omitKeybindings": true,
            "workspaceSnapshotsOnDemand": true,
            "providerCatalogsOnDemand": true,
        }),
    )?;
    let mut last_ping = Instant::now();
    // From the first ping nothing was heard after.
    let mut unanswered: Option<Instant> = None;
    let mut last_host = Instant::now() - HOST_EVERY;
    loop {
        loop {
            match commands.try_recv() {
                Ok(Command::Disconnect) | Err(TryRecvError::Disconnected) => {
                    let _ = connection.socket.close(None);
                    return Ok(Ended::Closed);
                }
                Ok(command) => connection.command(command, creation_source, events)?,
                Err(TryRecvError::Empty) => break,
            }
        }
        if last_ping.elapsed() >= PING_EVERY {
            connection.send(json!({ "_tag": "Ping" }))?;
            last_ping = Instant::now();
            unanswered.get_or_insert(last_ping);
        }
        if last_host.elapsed() >= HOST_EVERY {
            let id = connection.fresh_id();
            connection.pending.insert(id.clone(), Pending::Host);
            connection.request(id, "server.getHostResources", json!({}))?;
            last_host = Instant::now();
        }
        if let Some(job) = &mut connection.plain
            && !job.asking
            && Instant::now() >= job.next_poll
            && let Some(job_id) = job.job_id.clone()
        {
            job.asking = true;
            let id = connection.fresh_id();
            connection.pending.insert(id.clone(), Pending::ChatPoll);
            connection.request(id, "plainChat.poll", json!({ "jobId": job_id }))?;
        }
        let due: Vec<String> = connection
            .chats
            .iter()
            .filter(|chat| chat.reload_at.is_some_and(|at| Instant::now() >= at))
            .map(|chat| chat.view.thread_id.clone())
            .collect();
        for thread_id in due {
            connection.subscribe_chat(thread_id, false)?;
        }
        let message = match connection.socket.read() {
            Ok(message) => message,
            Err(tungstenite::Error::Io(error))
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                if unanswered.is_some_and(|since| since.elapsed() >= SILENCE) {
                    return Err("Connection lost: the computer went quiet.".into());
                }
                continue;
            }
            Err(error) => return Err(format!("Connection lost: {error}")),
        };
        unanswered = None;
        let Message::Text(text) = message else {
            continue;
        };
        let Ok(frame) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let frames = match frame {
            Value::Array(items) => items,
            other => vec![other],
        };
        for frame in frames {
            if !connection.frame(&frame, events)? {
                return Ok(Ended::Closed);
            }
        }
    }
}

struct ChatState {
    request_id: String,
    view: Chat,
    reload_at: Option<Instant>,
}

/// What a pending one-shot request was for.
enum Pending {
    Dispatch,
    Host,
    Config,
    /// `subscribeServerConfig`: theme, limits and models as they change.
    ConfigStream,
    /// `thread.create`; the first message goes out once it succeeded.
    Create {
        thread_id: String,
        text: String,
        attachments: Value,
    },
    /// [`Command::Call`], answered with [`Event::Reply`].
    Call(String),
    /// `plainChat.start` / `plainChat.poll` of the running plain chat.
    ChatStart,
    ChatPoll,
}

/// The plain chat answer that runs: its job once started, and when to ask again.
struct PlainJob {
    job_id: Option<String>,
    asking: bool,
    next_poll: Instant,
}

const PLAIN_CHAT_POLL_EVERY: Duration = Duration::from_millis(250);

struct Connection {
    socket: Socket,
    next_id: u64,
    shell: ShellState,
    chats: Vec<ChatState>,
    pending: HashMap<String, Pending>,
    creation_source: String,
    plain: Option<PlainJob>,
}

impl Connection {
    fn send(&mut self, value: Value) -> Result<(), String> {
        self.socket
            .send(Message::Text(value.to_string().into()))
            .map_err(|error| format!("Connection lost: {error}"))
    }

    fn request(&mut self, id: String, tag: &str, payload: Value) -> Result<(), String> {
        self.send(
            json!({ "_tag": "Request", "id": id, "tag": tag, "payload": payload, "headers": [] }),
        )
    }

    fn fresh_id(&mut self) -> String {
        self.next_id += 1;
        self.next_id.to_string()
    }

    /// Closes the chats not in `thread_ids` and opens the missing ones (all of them again when
    /// `fresh`), announcing each opened one.
    fn open_chats(
        &mut self,
        thread_ids: Vec<String>,
        fresh: bool,
        events: &Sender<Event>,
    ) -> Result<(), String> {
        let closing: Vec<ChatState> = {
            let (keep, close) = std::mem::take(&mut self.chats)
                .into_iter()
                .partition(|chat| !fresh && thread_ids.contains(&chat.view.thread_id));
            self.chats = keep;
            close
        };
        for old in closing {
            self.send(json!({ "_tag": "Interrupt", "requestId": old.request_id }))?;
        }
        for thread_id in thread_ids {
            if self.chats.iter().any(|chat| chat.view.thread_id == thread_id) {
                continue;
            }
            self.subscribe_chat(thread_id, true)?;
            if let Some(chat) = self.chats.last() {
                let _ = events.send(Event::Chat(chat.view.clone()));
            }
        }
        Ok(())
    }

    fn subscribe_chat(&mut self, thread_id: String, fresh: bool) -> Result<(), String> {
        let mut view = Chat {
            thread_id: thread_id.clone(),
            ..Chat::default()
        };
        if let Some(index) = self
            .chats
            .iter()
            .position(|chat| chat.view.thread_id == thread_id)
        {
            let old = self.chats.remove(index);
            self.send(json!({ "_tag": "Interrupt", "requestId": old.request_id }))?;
            // A reload keeps showing the old messages until the new snapshot arrives.
            if !fresh {
                view = old.view;
            }
        }
        let request_id = self.fresh_id();
        self.chats.push(ChatState {
            request_id: request_id.clone(),
            view,
            reload_at: None,
        });
        self.request(
            request_id,
            "orchestration.subscribeThread",
            json!({ "threadId": thread_id, "requestCompletionMarker": true, "acceptTextDeltas": true }),
        )
    }

    fn command(
        &mut self,
        command: Command,
        creation_source: &str,
        events: &Sender<Event>,
    ) -> Result<(), String> {
        match command {
            Command::OpenChat(thread_id) => {
                self.open_chats(vec![thread_id], true, events)?;
            }
            Command::OpenChats(thread_ids) => self.open_chats(thread_ids, false, events)?,
            Command::CloseChat => self.open_chats(Vec::new(), true, events)?,
            Command::CreateThread {
                project_id,
                text,
                attachments,
                model,
                runtime_mode,
                interaction_mode,
            } => {
                let thread_id = uuid();
                let id = self.fresh_id();
                self.pending.insert(
                    id.clone(),
                    Pending::Create {
                        thread_id: thread_id.clone(),
                        text,
                        attachments,
                    },
                );
                self.request(
                    id,
                    "orchestration.dispatchCommand",
                    json!({
                        "type": "thread.create",
                        "commandId": uuid(),
                        "createdBy": "user",
                        "creationSource": creation_source,
                        "threadId": thread_id,
                        "projectId": project_id,
                        "title": "New thread",
                        "modelSelection": model,
                        "runtimeMode": runtime_mode,
                        "interactionMode": interaction_mode,
                        "branch": null,
                        "worktreePath": null,
                    }),
                )?;
            }
            Command::Send {
                thread_id,
                text,
                attachments,
                model,
            } => {
                let command_id = uuid();
                let id = self.fresh_id();
                self.pending.insert(id.clone(), Pending::Dispatch);
                let mut command = json!({
                        "type": "message.dispatch",
                        "commandId": command_id,
                        "createdBy": "user",
                        "creationSource": creation_source,
                        "threadId": thread_id,
                        "messageId": uuid(),
                        "text": text,
                        "attachments": if attachments.is_array() { attachments } else { json!([]) },
                        "deliveryIntent": "auto",
                        "dispatchMode": { "type": "start_immediately" },
                });
                if let Some(model) = model {
                    command["modelSelection"] = model;
                }
                self.request(id, "orchestration.dispatchCommand", command)?;
            }
            Command::SetRuntimeMode {
                thread_id,
                runtime_mode,
            } => {
                let id = self.fresh_id();
                self.pending.insert(id.clone(), Pending::Dispatch);
                self.request(
                    id,
                    "orchestration.dispatchCommand",
                    json!({
                        "type": "thread.runtime-mode.set",
                        "commandId": uuid(),
                        "threadId": thread_id,
                        "runtimeMode": runtime_mode,
                    }),
                )?;
            }
            Command::SetInteractionMode {
                thread_id,
                interaction_mode,
            } => {
                let id = self.fresh_id();
                self.pending.insert(id.clone(), Pending::Dispatch);
                self.request(
                    id,
                    "orchestration.dispatchCommand",
                    json!({
                        "type": "thread.interaction-mode.set",
                        "commandId": uuid(),
                        "threadId": thread_id,
                        "interactionMode": interaction_mode,
                    }),
                )?;
            }
            Command::SetModel {
                thread_id,
                selection,
            } => {
                let id = self.fresh_id();
                self.pending.insert(id.clone(), Pending::Dispatch);
                self.request(
                    id,
                    "orchestration.dispatchCommand",
                    json!({
                        "type": "thread.model-selection.set",
                        "commandId": uuid(),
                        "threadId": thread_id,
                        "modelSelection": selection,
                    }),
                )?;
            }
            Command::Settle { thread_id, settled } => {
                let id = self.fresh_id();
                self.pending.insert(id.clone(), Pending::Dispatch);
                let command = if settled {
                    json!({ "type": "thread.settle", "commandId": uuid(), "threadId": thread_id })
                } else {
                    json!({
                        "type": "thread.unsettle",
                        "commandId": uuid(),
                        "threadId": thread_id,
                        "reason": "user",
                    })
                };
                self.request(id, "orchestration.dispatchCommand", command)?;
            }
            Command::Stop { thread_id } => {
                let id = self.fresh_id();
                self.pending.insert(id.clone(), Pending::Dispatch);
                self.request(
                    id,
                    "orchestration.dispatchCommand",
                    json!({ "type": "thread.stop", "commandId": uuid(), "threadId": thread_id }),
                )?;
            }
            Command::AnswerQuestions { thread_id, request_id, answers } => {
                let id = self.fresh_id();
                self.pending.insert(id.clone(), Pending::Dispatch);
                self.request(
                    id,
                    "orchestration.dispatchCommand",
                    json!({
                        "type": "runtime-request.respond",
                        "commandId": uuid(),
                        "threadId": thread_id,
                        "requestId": request_id,
                        "answers": answers,
                    }),
                )?;
            }
            Command::DismissQuestions { thread_id, request_id } => {
                let id = self.fresh_id();
                self.pending.insert(id.clone(), Pending::Dispatch);
                self.request(
                    id,
                    "orchestration.dispatchCommand",
                    json!({
                        "type": "thread.user-input.dismiss",
                        "commandId": uuid(),
                        "threadId": thread_id,
                        "requestId": request_id,
                    }),
                )?;
            }
            Command::ChatStart { target, messages, options } => {
                self.plain = Some(PlainJob {
                    job_id: None,
                    asking: true,
                    next_poll: Instant::now(),
                });
                let id = self.fresh_id();
                self.pending.insert(id.clone(), Pending::ChatStart);
                let mut payload = json!({ "target": target, "messages": messages });
                if !options.is_null() {
                    payload["options"] = options;
                }
                self.request(id, "plainChat.start", payload)?;
            }
            Command::ChatStop => {
                if let Some(job_id) = self.plain.as_ref().and_then(|job| job.job_id.clone()) {
                    let id = self.fresh_id();
                    self.request(id, "plainChat.stop", json!({ "jobId": job_id }))?;
                }
            }
            Command::Call { key, tag, payload } => {
                let id = self.fresh_id();
                self.pending.insert(id.clone(), Pending::Call(key));
                self.request(id, &tag, payload)?;
            }
            Command::Disconnect => {}
        }
        Ok(())
    }

    /// Handles one server frame; false when the UI went away.
    fn frame(&mut self, frame: &Value, events: &Sender<Event>) -> Result<bool, String> {
        let id = frame["requestId"].as_str().unwrap_or_default().to_owned();
        match frame["_tag"].as_str() {
            Some("Chunk") => {
                let mut shell_changed = false;
                let mut chat_changed = false;
                for value in frame["values"].as_array().into_iter().flatten() {
                    if id == SHELL_REQUEST {
                        shell_changed |= self.shell.apply(value);
                    } else if let Some(chat) =
                        self.chats.iter_mut().find(|chat| chat.request_id == id)
                    {
                        chat_changed |= apply_chat(chat, value);
                    }
                }
                self.send(json!({ "_tag": "Ack", "requestId": id }))?;
                if let Some(Pending::ConfigStream) = self.pending.get(&id) {
                    for value in frame["values"].as_array().into_iter().flatten() {
                        if !config_event(value, events) {
                            return Ok(false);
                        }
                    }
                }
                if let Some(Pending::Call(key)) = self.pending.get(&id)
                    && let Some(value) = frame["values"].as_array().and_then(|values| values.last())
                    && events
                        .send(Event::Reply {
                            key: key.clone(),
                            result: Ok(value.clone()),
                        })
                        .is_err()
                {
                    return Ok(false);
                }
                if shell_changed && events.send(Event::Shell(self.shell.view())).is_err() {
                    return Ok(false);
                }
                if chat_changed
                    && let Some(chat) = self.chats.iter().find(|chat| chat.request_id == id)
                    && events.send(Event::Chat(chat.view.clone())).is_err()
                {
                    return Ok(false);
                }
            }
            Some("Exit") => {
                if id == SHELL_REQUEST {
                    return Err("The server ended the thread list.".into());
                }
                let failed = frame["exit"]["_tag"] == "Failure";
                match self.pending.remove(&id) {
                    Some(Pending::Dispatch) if failed => {
                        let _ = events.send(Event::Failed(failure_text(&frame["exit"])));
                    }
                    Some(Pending::Create { thread_id, text, attachments }) => {
                        if failed {
                            let _ = events.send(Event::Failed(failure_text(&frame["exit"])));
                        } else {
                            let _ = events.send(Event::Created(thread_id.clone()));
                            self.command(
                                Command::Send {
                                    thread_id,
                                    text,
                                    attachments,
                                    model: None,
                                },
                                &self.creation_source.clone(),
                                events,
                            )?;
                        }
                    }
                    Some(Pending::Config) if !failed => {
                        let config = &frame["exit"]["value"];
                        let _ = events.send(Event::Models(parse_models(config)));
                        let _ = events.send(Event::Server(parse_server_info(config)));
                        let _ = events.send(Event::Theme(DesktopTheme::parse(
                            &config["settings"]["desktopTheme"],
                        )));
                        let _ = events.send(Event::Limits(usage::parse_limits(config)));
                    }
                    Some(Pending::ChatStart) => {
                        let value = &frame["exit"]["value"];
                        match (failed, value["jobId"].as_str(), &mut self.plain) {
                            (false, Some(job_id), Some(job)) => {
                                job.job_id = Some(job_id.to_owned());
                                job.asking = false;
                                job.next_poll = Instant::now() + PLAIN_CHAT_POLL_EVERY;
                            }
                            _ => {
                                self.plain = None;
                                let progress = local::ChatProgress {
                                    done: true,
                                    error: Some("The chat could not start.".into()),
                                    ..Default::default()
                                };
                                if events.send(Event::PlainChat(progress)).is_err() {
                                    return Ok(false);
                                }
                            }
                        }
                    }
                    Some(Pending::ChatPoll) => {
                        let value = &frame["exit"]["value"];
                        let progress = if failed {
                            local::ChatProgress {
                                done: true,
                                error: Some("The answer stopped.".into()),
                                ..Default::default()
                            }
                        } else {
                            local::ChatProgress {
                                text: value["text"].as_str().unwrap_or_default().to_owned(),
                                done: value["done"] == true,
                                error: value["error"].as_str().map(str::to_owned),
                                tokens_per_second: value["tokensPerSecond"]
                                    .as_f64()
                                    .filter(|speed| *speed != 0.0),
                            }
                        };
                        if progress.done {
                            self.plain = None;
                        } else if let Some(job) = &mut self.plain {
                            job.asking = false;
                            job.next_poll = Instant::now() + PLAIN_CHAT_POLL_EVERY;
                        }
                        if events.send(Event::PlainChat(progress)).is_err() {
                            return Ok(false);
                        }
                    }
                    Some(Pending::Call(key)) => {
                        let result = if failed {
                            Err(failure_text(&frame["exit"]))
                        } else {
                            Ok(frame["exit"]["value"].clone())
                        };
                        if events.send(Event::Reply { key, result }).is_err() {
                            return Ok(false);
                        }
                    }
                    Some(Pending::Host) => {
                        if let Some(host) = parse_host(&frame["exit"]["value"])
                            && events.send(Event::Host(host)).is_err()
                        {
                            return Ok(false);
                        }
                    }
                    _ => {}
                }
                // A chat stream that ends on its own (not interrupted by us) is reloaded.
                if let Some(chat) = self.chats.iter_mut().find(|chat| chat.request_id == id) {
                    if failed {
                        let _ = events.send(Event::Failed(failure_text(&frame["exit"])));
                    } else {
                        chat.reload_at = Some(Instant::now() + RELOAD_AFTER);
                    }
                }
            }
            Some("Defect") => {
                return Err(format!(
                    "Server error: {}",
                    frame["defect"].as_str().unwrap_or("unknown")
                ));
            }
            _ => {}
        }
        Ok(true)
    }
}

fn failure_text(exit: &Value) -> String {
    let cause = &exit["cause"][0];
    let error = &cause["error"];
    error["message"]
        .as_str()
        .or_else(|| cause["defect"].as_str())
        .or_else(|| error["_tag"].as_str())
        .unwrap_or("The server refused this.")
        .to_owned()
}

/// Applies one chat stream item; true when the chat should redraw.
/// The chat in turn-item order (messages with the work between them), or None when the
/// projection has no visible items.
fn chat_from_items(projection: &Value) -> Option<Vec<ChatMessage>> {
    let items = projection["visibleTurnItems"]
        .as_array()
        .filter(|items| !items.is_empty())?;
    let message_text: HashMap<&str, (&str, bool)> = projection["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|message| {
            Some((
                message["id"].as_str()?,
                (
                    message["text"].as_str().unwrap_or_default(),
                    message["streaming"] == true,
                ),
            ))
        })
        .collect();
    let message_images: HashMap<&str, Vec<ImageAttachment>> = projection["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|message| Some((message["id"].as_str()?, image_attachments(message))))
        .collect();
    let contexts: HashMap<&str, &Value> = projection["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|message| Some((message["id"].as_str()?, &message["context"])))
        .collect();
    let mut ordered: Vec<&Value> = items.iter().collect();
    ordered.sort_by_key(|projected| projected["position"].as_u64().unwrap_or(0));
    let mut entries = Vec::new();
    for projected in ordered {
        let item = &projected["item"];
        let created_at = item["startedAt"]
            .as_str()
            .or(item["updatedAt"].as_str())
            .unwrap_or_default()
            .to_owned();
        match item["type"].as_str() {
            Some(kind @ ("user_message" | "assistant_message")) => {
                let message_id = item["messageId"].as_str().unwrap_or_default();
                let (stored, streaming) =
                    message_text.get(message_id).copied().unwrap_or(("", false));
                let text = item["text"]
                    .as_str()
                    .filter(|text| !text.is_empty())
                    .unwrap_or(stored);
                let text = if item["context"].is_object() {
                    markdown::resolve_context_links(text, &item["context"])
                } else {
                    let context = contexts.get(message_id).copied().unwrap_or(&Value::Null);
                    markdown::resolve_context_links(text, context)
                };
                entries.push(ChatMessage {
                    id: message_id.to_owned(),
                    role: if kind == "user_message" {
                        "user"
                    } else {
                        "assistant"
                    }
                    .to_owned(),
                    text,
                    streaming: item["streaming"] == true || streaming,
                    created_at,
                    tool: None,
                    images: message_images
                        .get(message_id)
                        .filter(|images| !images.is_empty())
                        .cloned()
                        .unwrap_or_else(|| image_attachments(item)),
                });
            }
            // What the model thought before it answered: the phone shows it greyed, in the work.
            Some("reasoning") => {
                let text = item["text"].as_str().unwrap_or_default().trim();
                if !text.is_empty() {
                    entries.push(ChatMessage {
                        id: item["id"].as_str().unwrap_or_default().to_owned(),
                        role: "reasoning".into(),
                        text: text.to_owned(),
                        streaming: item["streaming"] == true,
                        created_at,
                        tool: None,
                        images: Vec::new(),
                    });
                }
            }
            Some("proposed_plan") => entries.push(ChatMessage {
                id: item["id"].as_str().unwrap_or_default().to_owned(),
                role: "assistant".into(),
                text: item["markdown"].as_str().unwrap_or_default().to_owned(),
                streaming: item["streaming"] == true,
                created_at,
                tool: None,
                images: Vec::new(),
            }),
            _ => {
                if let Some(tool) = tool_call(item).or_else(|| questions::answered(item, projection)) {
                    entries.push(ChatMessage {
                        id: item["id"].as_str().unwrap_or_default().to_owned(),
                        role: "tool".into(),
                        text: String::new(),
                        streaming: false,
                        created_at,
                        tool: Some(tool),
                        images: Vec::new(),
                    });
                }
            }
        }
    }
    Some(entries)
}

fn apply_chat(chat: &mut ChatState, item: &Value) -> bool {
    match item["kind"].as_str() {
        Some("snapshot") => {
            let projection = &item["projection"];
            let from_items = chat_from_items(projection);
            let mut messages: Vec<ChatMessage> = projection["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|message| message["role"] != "system")
                .map(|message| ChatMessage {
                    id: message["id"].as_str().unwrap_or_default().to_owned(),
                    role: message["role"].as_str().unwrap_or_default().to_owned(),
                    text: markdown::resolve_context_links(
                        message["text"].as_str().unwrap_or_default(),
                        &message["context"],
                    ),
                    streaming: message["streaming"].as_bool().unwrap_or(false),
                    created_at: message["createdAt"].as_str().unwrap_or_default().to_owned(),
                    tool: None,
                    images: image_attachments(message),
                })
                .collect();
            messages.sort_by(|left, right| left.created_at.cmp(&right.created_at));
            if let Some(entries) = from_items {
                messages = entries;
            }
            chat.view.title = projection["thread"]["title"]
                .as_str()
                .unwrap_or_default()
                .to_owned();
            chat.view.messages = messages;
            chat.view.context = context_usage(projection);
            chat.view.background = background::of_projection(projection);
            chat.view.item_starts = background::item_starts(projection);
            chat.view.questions = questions::of_projection(projection);
            chat.view.loaded = true;
            chat.reload_at = None;
            true
        }
        Some("text-delta") if item["target"] == "message" => {
            let id = item["id"].as_str().unwrap_or_default();
            let Some(message) = chat
                .view
                .messages
                .iter_mut()
                .find(|message| message.id == id)
            else {
                chat.reload_at.get_or_insert(Instant::now() + RELOAD_AFTER);
                return false;
            };
            // Offsets count UTF-16 code units, as JavaScript strings do.
            let offset = item["offset"].as_u64().unwrap_or(0) as usize;
            let mut units: Vec<u16> = message.text.encode_utf16().collect();
            units.truncate(offset);
            units.extend(item["chunk"].as_str().unwrap_or_default().encode_utf16());
            message.text = String::from_utf16_lossy(&units);
            message.streaming = item["done"] != true;
            true
        }
        Some("event" | "unknown-event") => {
            chat.reload_at.get_or_insert(Instant::now() + RELOAD_AFTER);
            false
        }
        _ => false,
    }
}

#[derive(Default)]
struct ShellState {
    projects: Vec<Value>,
    threads: Vec<(Value, bool)>,
    sequence: Option<u64>,
}

impl ShellState {
    /// Applies one stream item; true when the UI should redraw.
    fn apply(&mut self, item: &Value) -> bool {
        let id = |value: &Value| value["id"].as_str().unwrap_or_default().to_owned();
        match item["kind"].as_str() {
            // A snapshot comes in pages (one per batch of projects) until `synchronized`; pages of
            // one snapshot share its sequence, a new sequence is a fresh snapshot.
            Some("snapshot") => {
                let snapshot = &item["snapshot"];
                let sequence = snapshot["snapshotSequence"].as_u64();
                if self.sequence != sequence {
                    *self = Self {
                        sequence,
                        ..Self::default()
                    };
                }
                // Pages can repeat (a resent snapshot keeps its sequence): replace by id.
                for project in snapshot["projects"].as_array().into_iter().flatten() {
                    let key = id(project);
                    self.projects.retain(|other| id(other) != key);
                    self.projects.push(project.clone());
                }
                for (key, archived) in [("threads", false), ("archivedThreads", true)] {
                    for thread in snapshot[key].as_array().into_iter().flatten() {
                        let thread_id = id(thread);
                        self.threads.retain(|(other, _)| id(other) != thread_id);
                        self.threads.push((thread.clone(), archived));
                    }
                }
            }
            Some("project.updated") => {
                let project = item["project"].clone();
                let key = id(&project);
                self.projects.retain(|other| id(other) != key);
                self.projects.push(project);
            }
            Some("project.removed") => {
                let key = item["projectId"].as_str().unwrap_or_default();
                self.projects.retain(|other| id(other) != key);
            }
            Some("thread.updated") => {
                let thread = item["thread"].clone();
                let key = id(&thread);
                self.threads.retain(|(other, _)| id(other) != key);
                self.threads.push((thread, item["location"] == "archive"));
            }
            Some("thread.removed") => {
                let key = item["threadId"].as_str().unwrap_or_default();
                self.threads.retain(|(other, _)| id(other) != key);
            }
            _ => return false,
        }
        true
    }

    fn view(&self) -> Shell {
        // What the sidebar reads besides the basics: work, waits, settling, the list it is in.
        fn thread_state(thread: &Value) -> ThreadSummary {
            let text = |key: &str| thread[key].as_str().map(str::to_owned);
            let status = thread["status"].as_str().unwrap_or("idle");
            let live = LIVE_STATUSES.contains(&status) || !thread["activityRunStatus"].is_null();
            let needs_you = !thread["pendingRuntimeRequest"].is_null()
                || thread["hasActionableProposedPlan"] == true
                    && thread["interactionMode"] == "plan"
                    && !live;
            // Like `isThreadWorking`: a run that waits on the user is not working.
            let working = live && thread["pendingRuntimeRequest"].is_null();
            let completed = text("latestRunCompletedAt");
            let unseen_done = !working
                && thread["latestRunQuiet"] != true
                && !matches!(status, "interrupted" | "cancelled")
                && match (completed.as_deref().and_then(iso_millis), text("lastVisitedAt")) {
                    (Some(done), Some(visited)) => {
                        iso_millis(&visited).is_none_or(|visited| done > visited)
                    }
                    _ => false,
                };
            let lineage = &thread["lineage"];
            let listed = lineage["relationshipToParent"] != "subagent"
                && lineage["sideChat"] != true
                && lineage["workflowStep"] != true
                && thread["delegatedFrom"].is_null();
            let last_activity = ["updatedAt", "latestUserMessageAt", "latestRunCompletedAt"]
                .iter()
                .filter_map(|key| thread[*key].as_str())
                .max_by_key(|at| iso_millis(at).unwrap_or(0))
                .unwrap_or_default()
                .to_owned();
            let (background, run_live) = background::of_shell(thread);
            ThreadSummary {
                background,
                run_live,
                working,
                needs_you,
                unseen_done,
                failed: status == "failed",
                listed,
                settled_override: text("settledOverride"),
                snoozed_until: text("snoozedUntil"),
                last_activity,
                latest_run_id: text("latestRunId"),
                ..ThreadSummary::default()
            }
        }
        let text = |value: &Value, key: &str| value[key].as_str().unwrap_or_default().to_owned();
        let mut threads: Vec<ThreadSummary> = self
            .threads
            .iter()
            .map(|(thread, archived)| ThreadSummary {
                id: text(thread, "id"),
                project_id: text(thread, "projectId"),
                title: text(thread, "title"),
                updated_at: ["latestUserMessageAt", "updatedAt", "createdAt"]
                    .iter()
                    .find_map(|key| thread[*key].as_str())
                    .unwrap_or_default()
                    .to_owned(),
                archived: *archived,
                status: thread["status"].as_str().unwrap_or("idle").to_owned(),
                model: thread
                    .get("modelSelection")
                    .filter(|value| value.is_object())
                    .map(shown_model),
                runtime_mode: thread["runtimeMode"]
                    .as_str()
                    .unwrap_or("full-access")
                    .to_owned(),
                interaction_mode: thread["interactionMode"]
                    .as_str()
                    .unwrap_or("default")
                    .to_owned(),
                worktree_path: thread["worktreePath"]
                    .as_str()
                    .filter(|path| !path.is_empty())
                    .map(str::to_owned),
                ..thread_state(thread)
            })
            .collect();
        threads.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
        Shell {
            projects: self
                .projects
                .iter()
                .map(|project| Project {
                    id: text(project, "id"),
                    title: text(project, "title"),
                    archived: !project["archivedAt"].is_null(),
                    pinned: !project["pinnedAt"].is_null(),
                    workspace_root: text(project, "workspaceRoot"),
                    default_model: project
                        .get("defaultModelSelection")
                        .filter(|value| value.is_object())
                        .cloned(),
                })
                .collect(),
            threads,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settled_follows_the_desktop_rule() {
        let now = iso_millis("2026-01-01T12:00:00.000Z").unwrap() / 1000;
        let old = ThreadSummary {
            last_activity: "2026-01-01T08:00:00.000Z".into(),
            ..Default::default()
        };
        assert!(!old.is_settled(now));
        let snoozed = ThreadSummary {
            snoozed_until: Some("2026-01-01T13:00:00.000Z".into()),
            ..old.clone()
        };
        assert!(snoozed.is_settled(now));
        let pinned = ThreadSummary {
            settled_override: Some("active".into()),
            ..old.clone()
        };
        assert!(!pinned.is_settled(now));
        let settled = ThreadSummary {
            settled_override: Some("settled".into()),
            ..old.clone()
        };
        assert!(settled.is_settled(now));
        let unseen = ThreadSummary {
            unseen_done: true,
            ..snoozed.clone()
        };
        assert!(!unseen.is_settled(now));
    }

    #[test]
    fn context_tokens_print_as_the_web_app() {
        assert_eq!(format_context_tokens(950.0), "950");
        assert_eq!(format_context_tokens(9_540.0), "9.5k");
        assert_eq!(format_context_tokens(128_000.0), "128k");
        assert_eq!(format_context_tokens(1_000_000.0), "1m");
        assert_eq!(parse_context_window("200k"), Some(200_000.0));
        assert_eq!(parse_context_window("1M"), Some(1_000_000.0));
        assert_eq!(parse_context_window("auto"), None);
        assert_eq!(context_bar(None, None), ("0 / ~200k".into(), 0.0));
        let usage = ContextUsage { used_tokens: 50_000.0, max_tokens: Some(400_000.0) };
        assert_eq!(context_bar(Some(&usage), Some(200_000.0)), ("50k / 200k".into(), 25.0));
        assert_eq!(context_bar(Some(&usage), None), ("50k / 400k".into(), 13.0));
    }

    #[test]
    fn context_usage_takes_the_newest_report_unless_a_compaction_came_later() {
        let projection = json!({
            "thread": {"activeProviderThreadId": "pt"},
            "providerThreads": [{"id": "pt", "updatedAt": "2026-01-01T00:00:00Z",
                "contextUsage": {"usedTokens": 10, "maxTokens": 100}}],
            "runs": [], "attempts": [],
            "providerTurns": [
                {"providerThreadId": "pt", "tokenUsage": {"usedTokens": 30000, "maxTokens": 200000, "updatedAt": "2026-01-01T00:00:05Z"}},
                {"providerThreadId": "pt", "tokenUsage": {"usedTokens": 20000, "maxTokens": 200000, "updatedAt": "2026-01-01T00:00:02Z"}},
                {"providerThreadId": "old", "tokenUsage": {"usedTokens": 99999, "updatedAt": "2026-01-01T00:00:09Z"}}
            ],
            "visibleTurnItems": []
        });
        assert_eq!(
            context_usage(&projection),
            Some(ContextUsage { used_tokens: 30_000.0, max_tokens: Some(200_000.0) })
        );
        let mut compacted = projection.clone();
        compacted["visibleTurnItems"] = json!([{"position": 3, "item": {"type": "compaction",
            "status": "completed", "afterTokenCount": 4000, "completedAt": "2026-01-01T00:00:07Z"}}]);
        assert_eq!(
            context_usage(&compacted),
            Some(ContextUsage { used_tokens: 4_000.0, max_tokens: Some(200_000.0) })
        );
        let mut provider_only = projection.clone();
        provider_only["providerTurns"] = json!([]);
        assert_eq!(
            context_usage(&provider_only),
            Some(ContextUsage { used_tokens: 10.0, max_tokens: Some(100.0) })
        );
    }

    #[test]
    fn pairing_links() {
        assert_eq!(
            parse_pairing_link("http://192.168.1.5:3773/pair#token=abc"),
            Some(("http://192.168.1.5:3773".into(), "abc".into()))
        );
        assert_eq!(
            parse_pairing_link(" http://host:1/?token=x%2By "),
            Some(("http://host:1".into(), "x+y".into()))
        );
        assert_eq!(
            parse_pairing_link(
                "t3code://pair?pairingUrl=http%3A%2F%2F10.0.0.2%3A80%2Fpair%23token%3Dq"
            ),
            Some(("http://10.0.0.2:80".into(), "q".into()))
        );
        assert_eq!(parse_pairing_link("http://host/pair"), None);
        assert_eq!(parse_pairing_link("ftp://host#token=a"), None);
    }

    #[test]
    fn sessions_and_ids() {
        let session = Session {
            origin: "http://a:1".into(),
            cookie: "s=1".into(),
        };
        assert_eq!(Session::from_text(&session.to_text()), Some(session));
        let (a, b) = (uuid(), uuid());
        assert_eq!(a.len(), 36);
        assert_ne!(a, b);
        assert_eq!(&a[14..15], "4");
    }

    #[test]
    fn turn_items_become_chat_entries() {
        let projection = json!({
            "messages": [{ "id": "m2", "role": "assistant", "text": "Done **now**", "streaming": false }],
            "visibleTurnItems": [
                { "position": 2, "item": { "type": "assistant_message", "id": "i3", "messageId": "m2", "text": "", "textOmitted": true, "streaming": false, "status": "completed" } },
                { "position": 0, "item": { "type": "user_message", "id": "i1", "messageId": "m1", "text": "Fix it", "status": "completed" } },
                { "position": 1, "item": { "type": "file_change", "id": "i2", "fileName": "src/a.rs", "status": "completed",
                    "diffStr": "--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1,2 +1,2 @@\n fn a() {}\n-old\n+new\n" } },
                { "position": 3, "item": { "type": "reasoning", "id": "i4", "text": "hmm", "status": "completed" } },
            ]
        });
        let entries = chat_from_items(&projection).unwrap();
        assert_eq!(entries.len(), 4);
        assert_eq!(
            (entries[3].role.as_str(), entries[3].text.as_str()),
            ("reasoning", "hmm")
        );
        assert_eq!(
            (entries[0].role.as_str(), entries[0].text.as_str()),
            ("user", "Fix it")
        );
        let tool = entries[1].tool.as_ref().unwrap();
        assert_eq!(
            (
                tool.kind,
                tool.detail.as_str(),
                tool.additions,
                tool.deletions
            ),
            (ToolKind::FileChange, "src/a.rs", 1, 1)
        );
        assert_eq!(tool.diff[0], DiffLine::Hunk("@@ -1,2 +1,2 @@".into()));
        assert_eq!(entries[2].text, "Done **now**");
    }

    #[test]
    fn shows_the_routing_model_instead_of_its_pick() {
        let own = json!({"instanceId": "claudeAgent", "model": "claude-opus-5-6"});
        assert_eq!(shown_model(&own), own);
        let mut routed = own.clone();
        routed["routedBy"] = json!("t5_auto_fast");
        assert_eq!(
            shown_model(&routed),
            json!({"instanceId": "t5_auto_fast", "model": "auto"})
        );
    }

    #[test]
    fn text_deltas_count_utf16() {
        let mut chat = ChatState {
            request_id: "2".into(),
            view: Chat {
                messages: vec![ChatMessage {
                    id: "m".into(),
                    role: "assistant".into(),
                    text: "😀ab".into(),
                    streaming: true,
                    created_at: String::new(),
                    tool: None,
                    images: Vec::new(),
                }],
                ..Chat::default()
            },
            reload_at: None,
        };
        assert!(apply_chat(
            &mut chat,
            &json!({"kind": "text-delta", "target": "message", "id": "m", "offset": 3, "chunk": "Z", "done": true})
        ));
        assert_eq!(chat.view.messages[0].text, "😀aZ");
        assert!(!chat.view.messages[0].streaming);
    }
}

#[cfg(test)]
mod tls_tests {
    /// Needs the network: `cargo test -p t5-client -- --ignored`.
    #[test]
    #[ignore]
    fn https_reaches_a_server() {
        let session = super::Session {
            origin: "https://example.com".into(),
            cookie: "s=1".into(),
        };
        // The site has no T5 API: any HTTP answer proves the TLS handshake worked.
        match session.ticket() {
            Err(Some(error)) => assert!(!error.contains("scheme"), "{error}"),
            other => assert!(other.is_err() || other.is_ok()),
        }
    }
}
