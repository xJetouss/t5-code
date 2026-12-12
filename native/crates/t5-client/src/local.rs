//! Local models and plain chats, as in the web app's Settings › Local models and the Chats tab:
//! the `localModels.snapshot` answer, the models a chat can use, and the chats kept on this device.

use std::path::Path;

use serde_json::{Value, json};

/// How a model spreads over VRAM (hot), RAM (warm) and SSD (cold), and its estimated speed.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Plan {
    pub vram_gb: f64,
    pub ram_gb: f64,
    pub ssd_gb: f64,
    pub tokens_per_second: f64,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Hardware {
    pub gpu_name: Option<String>,
    pub vram_gb: Option<f64>,
    pub ram_gb: f64,
    pub free_ram_gb: f64,
    pub free_disk_gb: Option<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Runtime {
    pub id: String,
    pub name: String,
    pub running: bool,
    pub base_url: String,
    pub website_url: String,
    /// Spreads a model over VRAM, RAM and SSD itself (Strata, Magnitude).
    pub tiered: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Model {
    pub id: String,
    pub name: String,
    pub runtime: String,
    pub size_gb: f64,
    pub loaded: bool,
    pub plan: Plan,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CatalogEntry {
    pub id: String,
    pub name: String,
    pub family: String,
    pub description: String,
    pub size_gb: f64,
    pub parameters: String,
    pub tags: Vec<String>,
    pub recommended: bool,
    pub installed: bool,
    pub plan: Plan,
    /// The model's own maximum context.
    pub native_context_tokens: Option<f64>,
    /// The context that fits on this PC next to the weights.
    pub max_context_tokens: Option<f64>,
}

impl CatalogEntry {
    /// `ContextBadge`: the model's max context and what fits here, and whether it is long.
    pub fn context_label(&self) -> Option<(String, bool)> {
        let native = self.native_context_tokens.filter(|tokens| *tokens > 0.0);
        let fits = self.max_context_tokens.filter(|tokens| *tokens > 0.0);
        let mut label = match (native, fits) {
            (Some(native), _) => format!("Max context {}", format_tokens(native)),
            (None, Some(fits)) => format!("Context {}", format_tokens(fits)),
            (None, None) => return None,
        };
        if let (Some(native), Some(fits)) = (native, fits)
            && fits < native
        {
            label.push_str(&format!(" · {} fits here", format_tokens(fits)));
        }
        Some((label, native.unwrap_or(0.0) >= 200_000.0))
    }
}

/// `formatTokens`: 1.5M, or 128k.
pub fn format_tokens(tokens: f64) -> String {
    if tokens >= 1_000_000.0 {
        let tenths = (tokens / 100_000.0).round() / 10.0;
        format!("{tenths}M")
    } else {
        format!("{}k", (tokens / 1024.0).round() as i64)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum DownloadStatus {
    Running,
    Done,
    Failed,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Download {
    pub id: String,
    pub status: DownloadStatus,
    pub percent: f64,
    pub message: String,
}

/// `localModels.snapshot`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Snapshot {
    pub hardware: Hardware,
    pub runtimes: Vec<Runtime>,
    pub models: Vec<Model>,
    pub catalog: Vec<CatalogEntry>,
    pub downloads: Vec<Download>,
}

/// Runtimes offered for download while not found, as on the web page.
pub const GET_RUNTIMES: [(&str, &str); 4] = [
    ("Ollama", "https://ollama.com/download"),
    ("LM Studio", "https://lmstudio.ai"),
    ("Strata", "https://github.com/Niko1221/Strata"),
    ("Magnitude", "https://magnitude.dev"),
];

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

fn number(value: &Value) -> f64 {
    value.as_f64().unwrap_or_default()
}

fn list<T>(value: &Value, item: impl Fn(&Value) -> T) -> Vec<T> {
    value
        .as_array()
        .map(|items| items.iter().map(item).collect())
        .unwrap_or_default()
}

fn plan(value: &Value) -> Plan {
    Plan {
        vram_gb: number(&value["vramGb"]),
        ram_gb: number(&value["ramGb"]),
        ssd_gb: number(&value["ssdGb"]),
        tokens_per_second: number(&value["tokensPerSecond"]),
    }
}

/// Reads a `localModels.snapshot` answer; None when it is not one.
pub fn parse_snapshot(value: &Value) -> Option<Snapshot> {
    let hardware = value.get("hardware")?;
    Some(Snapshot {
        hardware: Hardware {
            gpu_name: hardware["gpuName"].as_str().map(str::to_owned),
            vram_gb: hardware["vramGb"].as_f64(),
            ram_gb: number(&hardware["ramGb"]),
            free_ram_gb: number(&hardware["freeRamGb"]),
            free_disk_gb: hardware["freeDiskGb"].as_f64(),
        },
        runtimes: list(&value["runtimes"], |runtime| Runtime {
            id: text(&runtime["id"]),
            name: text(&runtime["name"]),
            running: runtime["running"] == true,
            base_url: text(&runtime["baseUrl"]),
            website_url: text(&runtime["websiteUrl"]),
            tiered: runtime["tiered"] == true,
        }),
        models: list(&value["models"], |model| Model {
            id: text(&model["id"]),
            name: text(&model["name"]),
            runtime: text(&model["runtime"]),
            size_gb: number(&model["sizeGb"]),
            loaded: model["loaded"] == true,
            plan: plan(&model["plan"]),
        }),
        catalog: list(&value["catalog"], |entry| CatalogEntry {
            id: text(&entry["id"]),
            name: text(&entry["name"]),
            family: text(&entry["family"]),
            description: text(&entry["description"]),
            size_gb: number(&entry["sizeGb"]),
            parameters: text(&entry["parameters"]),
            tags: list(&entry["tags"], text),
            recommended: entry["recommended"] == true,
            installed: entry["installed"] == true,
            plan: plan(&entry["plan"]),
            native_context_tokens: entry["nativeContextTokens"].as_f64(),
            max_context_tokens: entry["maxContextTokens"].as_f64(),
        }),
        downloads: list(&value["downloads"], |download| Download {
            id: text(&download["id"]),
            status: match download["status"].as_str() {
                Some("done") => DownloadStatus::Done,
                Some("failed") => DownloadStatus::Failed,
                _ => DownloadStatus::Running,
            },
            percent: number(&download["percent"]),
            message: text(&download["message"]),
        }),
    })
}

impl Snapshot {
    pub fn runtime_name<'a>(&'a self, id: &'a str) -> &'a str {
        self.runtimes
            .iter()
            .find(|runtime| runtime.id == id)
            .map_or(id, |runtime| runtime.name.as_str())
    }

    pub fn download(&self, id: &str) -> Option<&Download> {
        self.downloads.iter().find(|download| download.id == id)
    }

    pub fn downloading(&self) -> bool {
        self.downloads
            .iter()
            .any(|download| download.status == DownloadStatus::Running)
    }

    /// The download store filtered like the web page's search: name or a tag.
    pub fn catalog_matching(&self, search: &str) -> Vec<&CatalogEntry> {
        let needle = search.trim().to_lowercase();
        self.catalog
            .iter()
            .filter(|entry| {
                needle.is_empty()
                    || entry.name.to_lowercase().contains(&needle)
                    || entry.tags.iter().any(|tag| tag.contains(&needle))
            })
            .collect()
    }

    /// "Get Ollama" and the like, for the runtimes not found.
    pub fn missing_runtimes(&self) -> Vec<(&'static str, &'static str)> {
        GET_RUNTIMES
            .into_iter()
            .filter(|(name, _)| !self.runtimes.iter().any(|runtime| runtime.name == *name))
            .collect()
    }
}

/// A number of GB as the web page prints it.
pub fn gb(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 1e15 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

/// Speed tone of the web page: fast from 20 tokens/s, usable from 6, slow below.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Speed {
    Fast,
    Usable,
    Slow,
}

pub fn speed(plan: &Plan) -> Speed {
    if plan.tokens_per_second >= 20.0 {
        Speed::Fast
    } else if plan.tokens_per_second >= 6.0 {
        Speed::Usable
    } else {
        Speed::Slow
    }
}

/// A model a plain chat can talk to.
#[derive(Clone, Debug, PartialEq)]
pub struct ChatOption {
    pub key: String,
    pub label: String,
    pub group: String,
    /// `PlainChatTarget`: `{baseUrl, model, providerInstanceId?}`.
    pub target: Value,
}

const CUSTOM_PREFIX: &str = "t3custom/";

fn base_url_key(url: &str) -> String {
    url.replacen("localhost", "127.0.0.1", 1)
        .trim_end_matches('/')
        .to_owned()
}

/// The chat models: each running runtime's models, then every provider instance with a custom
/// OpenAI-compatible base URL (`server.getSettings`' `providerInstances`) and its models from
/// `server.getConfig`' `providers`, as `useModelOptions` on the web.
pub fn chat_options(
    snapshot: Option<&Snapshot>,
    provider_instances: &Value,
    providers: &Value,
) -> Vec<ChatOption> {
    let mut options = Vec::new();
    let mut seen_bases = Vec::new();
    if let Some(snapshot) = snapshot {
        for runtime in snapshot.runtimes.iter().filter(|runtime| runtime.running) {
            seen_bases.push(runtime.base_url.clone());
            for model in snapshot
                .models
                .iter()
                .filter(|model| model.runtime == runtime.id)
            {
                options.push(ChatOption {
                    key: format!("local:{}:{}", runtime.id, model.id),
                    label: model.name.clone(),
                    group: runtime.name.clone(),
                    target: json!({ "baseUrl": runtime.base_url, "model": model.id }),
                });
            }
        }
    }
    for provider in providers.as_array().into_iter().flatten() {
        let instance_id = text(&provider["instanceId"]);
        let config = &provider_instances[&instance_id]["config"];
        let base_url = match &config["customProviderBaseUrl"] {
            Value::Null => String::new(),
            Value::String(url) => base_url_key(url),
            other => base_url_key(&other.to_string()),
        };
        if base_url.is_empty() || seen_bases.contains(&base_url) {
            continue;
        }
        let group = provider["displayName"]
            .as_str()
            .map_or_else(|| instance_id.clone(), str::to_owned);
        for model in provider["models"].as_array().into_iter().flatten() {
            let slug = text(&model["slug"]);
            let id = slug.strip_prefix(CUSTOM_PREFIX).unwrap_or(&slug).to_owned();
            let name = text(&model["name"]);
            options.push(ChatOption {
                key: format!("provider:{instance_id}:{id}"),
                label: if name.is_empty() { id.clone() } else { name },
                group: group.clone(),
                target: json!({ "baseUrl": base_url, "model": id, "providerInstanceId": instance_id }),
            });
        }
    }
    options
}

/// One message of a plain chat; `role` is `user`, `assistant` or `system`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
    /// The model that wrote this answer.
    pub model_label: Option<String>,
    /// Decode speed of this answer.
    pub tokens_per_second: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PlainChat {
    pub id: String,
    pub title: String,
    pub target_key: Option<String>,
    pub messages: Vec<ChatMessage>,
    pub updated_at: i64,
    /// Temporary chats are not saved and are deleted when you leave them.
    pub temporary: bool,
}

/// The chats kept on this device, newest first, at most 200 (the web keeps them per browser).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PlainChats {
    pub chats: Vec<PlainChat>,
    pub active_id: Option<String>,
    /// New chats start temporary while this is on.
    pub temporary_by_default: bool,
}

const MAX_CHATS: usize = 200;

/// `text.slice(0, 60)`: the first 60 UTF-16 units, without splitting a character.
pub fn chat_title(text: &str) -> String {
    let mut units = 0;
    text.chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 60
        })
        .collect()
}

pub fn messages_json(messages: &[ChatMessage]) -> Value {
    Value::Array(
        messages
            .iter()
            .map(|message| json!({ "role": message.role, "content": message.content }))
            .collect(),
    )
}

impl PlainChats {
    pub fn load(file: &Path) -> Self {
        let Ok(text) = std::fs::read_to_string(file) else {
            return Self::default();
        };
        let Ok(value) = serde_json::from_str::<Value>(&text) else {
            return Self::default();
        };
        Self {
            chats: list(&value["chats"], |chat| PlainChat {
                id: text_of(&chat["id"]),
                title: text_of(&chat["title"]),
                target_key: chat["targetKey"].as_str().map(str::to_owned),
                messages: list(&chat["messages"], |message| ChatMessage {
                    role: text_of(&message["role"]),
                    content: text_of(&message["content"]),
                    model_label: message["modelLabel"].as_str().map(str::to_owned),
                    tokens_per_second: message["tokensPerSecond"].as_f64(),
                }),
                updated_at: chat["updatedAt"].as_i64().unwrap_or_default(),
                temporary: false,
            }),
            active_id: value["activeId"].as_str().map(str::to_owned),
            temporary_by_default: value["temporaryByDefault"] == true,
        }
    }

    /// Writes the saved chats; temporary chats never reach the disk (`partialize` on the web).
    pub fn save(&self, file: &Path) -> std::io::Result<()> {
        let chats: Vec<Value> = self
            .chats
            .iter()
            .filter(|chat| !chat.temporary)
            .map(|chat| {
                let messages: Vec<Value> = chat
                    .messages
                    .iter()
                    .map(|message| {
                        let mut entry = json!({ "role": message.role, "content": message.content });
                        if let Some(label) = &message.model_label {
                            entry["modelLabel"] = json!(label);
                        }
                        if let Some(speed) = message.tokens_per_second {
                            entry["tokensPerSecond"] = json!(speed);
                        }
                        entry
                    })
                    .collect();
                json!({
                    "id": chat.id,
                    "title": chat.title,
                    "targetKey": chat.target_key,
                    "messages": messages,
                    "updatedAt": chat.updated_at,
                })
            })
            .collect();
        let active_id = self
            .active()
            .filter(|chat| !chat.temporary)
            .map(|chat| chat.id.clone());
        if let Some(folder) = file.parent() {
            std::fs::create_dir_all(folder)?;
        }
        std::fs::write(
            file,
            json!({
                "chats": chats,
                "activeId": active_id,
                "temporaryByDefault": self.temporary_by_default,
            })
            .to_string(),
        )
    }

    pub fn active(&self) -> Option<&PlainChat> {
        let id = self.active_id.as_ref()?;
        self.chats.iter().find(|chat| &chat.id == id)
    }

    /// Puts the chat first and makes it the active one.
    pub fn upsert(&mut self, chat: PlainChat) {
        self.chats.retain(|entry| entry.id != chat.id);
        self.active_id = Some(chat.id.clone());
        self.chats.insert(0, chat);
        self.chats.truncate(MAX_CHATS);
    }

    /// Opens a chat (or none, for a new one); the temporary chat being left is deleted.
    pub fn select(&mut self, id: Option<String>) {
        let leaving = self.active_id.clone();
        self.chats
            .retain(|chat| !chat.temporary || Some(&chat.id) == id.as_ref() || Some(&chat.id) != leaving.as_ref());
        self.active_id = id;
    }

    /// The history: saved chats and the open temporary one.
    pub fn history(&self) -> impl Iterator<Item = &PlainChat> {
        self.chats
            .iter()
            .filter(|chat| !chat.temporary || self.active_id.as_ref() == Some(&chat.id))
    }

    pub fn remove(&mut self, id: &str) {
        self.chats.retain(|entry| entry.id != id);
        if self.active_id.as_deref() == Some(id) {
            self.active_id = None;
        }
    }
}

fn text_of(value: &Value) -> String {
    text(value)
}

/// What a running plain chat has said so far (`plainChat.poll`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ChatProgress {
    pub text: String,
    pub done: bool,
    pub error: Option<String>,
    pub tokens_per_second: Option<f64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_print_as_the_web_page() {
        assert_eq!(format_tokens(131_072.0), "128k");
        assert_eq!(format_tokens(1_048_576.0), "1M");
        assert_eq!(format_tokens(1_500_000.0), "1.5M");
        assert_eq!(format_tokens(262_144.0), "256k");
    }

    #[test]
    fn titles_keep_sixty_utf16_units() {
        assert_eq!(chat_title(&"a".repeat(70)).len(), 60);
        assert_eq!(chat_title(&format!("{}😀", "a".repeat(59))), "a".repeat(59));
    }

    #[test]
    fn chat_options_skip_providers_on_a_runtime_url() {
        let snapshot = parse_snapshot(&json!({
            "hardware": {"ramGb": 32, "freeRamGb": 10},
            "runtimes": [{"id": "ollama", "name": "Ollama", "running": true, "baseUrl": "http://127.0.0.1:11434/v1"}],
            "models": [{"id": "qwen3:8b", "name": "Qwen3 8B", "runtime": "ollama", "plan": {}}],
        }))
        .unwrap();
        let instances = json!({
            "ollama": {"config": {"customProviderBaseUrl": "http://localhost:11434/v1/"}},
            "groq": {"config": {"customProviderBaseUrl": "https://api.groq.com/openai/v1"}},
        });
        let providers = json!([
            {"instanceId": "ollama", "models": [{"slug": "t3custom/qwen3:8b", "name": ""}]},
            {"instanceId": "groq", "displayName": "Groq", "models": [{"slug": "t3custom/llama", "name": ""}]},
        ]);
        let options = chat_options(Some(&snapshot), &instances, &providers);
        let keys: Vec<_> = options.iter().map(|option| option.key.as_str()).collect();
        assert_eq!(keys, ["local:ollama:qwen3:8b", "provider:groq:llama"]);
        assert_eq!(options[1].label, "llama");
        assert_eq!(options[1].target["providerInstanceId"], "groq");
    }

    #[test]
    fn chats_round_trip_and_stay_newest_first() {
        let file = std::env::temp_dir().join(format!("t5-plain-chats-{}.json", std::process::id()));
        let mut chats = PlainChats::default();
        for index in 0..3 {
            chats.upsert(PlainChat {
                id: format!("chat-{index}"),
                title: "Hi".into(),
                target_key: None,
                messages: vec![ChatMessage {
                    role: "user".into(),
                    content: "Hi".into(),
                    ..Default::default()
                }],
                updated_at: index,
                temporary: false,
            });
        }
        chats.remove("chat-1");
        chats.save(&file).unwrap();
        let loaded = PlainChats::load(&file);
        let _ = std::fs::remove_file(&file);
        assert_eq!(loaded, chats);
        assert_eq!(loaded.chats[0].id, "chat-2");
        assert_eq!(loaded.active().map(|chat| chat.id.as_str()), Some("chat-2"));
    }

    #[test]
    fn temporary_chats_stay_off_disk_and_go_when_left() {
        let file = std::env::temp_dir().join(format!("t5-temp-chats-{}.json", std::process::id()));
        let mut chats = PlainChats::default();
        chats.upsert(PlainChat { id: "kept".into(), ..Default::default() });
        chats.upsert(PlainChat { id: "temp".into(), temporary: true, ..Default::default() });
        assert_eq!(chats.history().count(), 2);
        chats.save(&file).unwrap();
        let loaded = PlainChats::load(&file);
        let _ = std::fs::remove_file(&file);
        assert_eq!(loaded.chats.len(), 1);
        assert_eq!(loaded.active_id, None);
        chats.select(Some("kept".into()));
        assert_eq!(chats.chats.len(), 1);
        assert_eq!(chats.history().count(), 1);
    }
}
