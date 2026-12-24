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
    /// A speculative-decoding helper file, no chat model.
    pub draft_only: bool,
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
    /// The gateway every local model is reached through (it starts the engine on demand).
    pub engine_base_url: String,
    /// The runtime behind the gateway: `t5engine` (llama.cpp) or another runtime's id.
    pub engine_backend: String,
    /// llama.cpp is installed: the gateway runs GGUF files on it whichever engine is chosen.
    pub engine_installed: bool,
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
        engine_base_url: text(&value["engine"]["baseUrl"]),
        engine_backend: value["engine"]["backend"]
            .as_str()
            .unwrap_or("t5engine")
            .to_owned(),
        engine_installed: value["engine"]["installed"].as_bool().unwrap_or(false),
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
            draft_only: model["draftOnly"] == true,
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

/// A custom API's model as the API names it: OpenCode and Pi put their own prefix before it.
pub fn upstream_model(slug: &str) -> &str {
    slug.strip_prefix("t3custom/")
        .or_else(|| slug.strip_prefix("t5custom/"))
        .unwrap_or(slug)
}

/// Whether Settings hides this model of an instance (`providerModelPreferences`).
pub fn model_hidden(preferences: &Value, instance_id: &str, slug: &str) -> bool {
    preferences[instance_id]["hiddenModels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .any(|hidden| upstream_model(hidden) == upstream_model(slug))
}

/// A base URL in the form two of them can be compared in.
pub fn base_url_key(url: &str) -> String {
    url.replacen("localhost", "127.0.0.1", 1)
        .trim_end_matches('/')
        .to_owned()
}

/// The chat models: each running runtime's models, then every provider instance with a custom
/// OpenAI-compatible base URL (`server.getSettings`' `providerInstances`) and its models from
/// `server.getConfig`' `providers`, as `useModelOptions` on the web. `preferences` is the settings'
/// `providerModelPreferences`: models switched off there stay out.
pub fn chat_options(
    snapshot: Option<&Snapshot>,
    provider_instances: &Value,
    providers: &Value,
    preferences: &Value,
) -> Vec<ChatOption> {
    let mut options = Vec::new();
    let mut seen_bases = Vec::new();
    // Every model on the computer sits under one "Local models" entry, as on the desktop: the
    // chosen engine's through the gateway, then those of other runtimes that already run.
    if let Some(snapshot) = snapshot {
        let mut add = |key: String, model: &Model, base_url: &str| {
            options.push(ChatOption {
                key,
                label: model.name.clone(),
                group: LOCAL_MODELS.into(),
                target: json!({ "baseUrl": base_url, "model": model.id }),
            });
        };
        if !snapshot.engine_base_url.is_empty() {
            seen_bases.push(base_url_key(&snapshot.engine_base_url));
            if let Some(runtime) = snapshot
                .runtimes
                .iter()
                .find(|runtime| runtime.id == snapshot.engine_backend)
            {
                seen_bases.push(base_url_key(&runtime.base_url));
            }
            for model in snapshot
                .models
                .iter()
                .filter(|model| {
                    (model.runtime == snapshot.engine_backend
                        || (snapshot.engine_installed && model.runtime == "t5engine"))
                        && !model.draft_only
                })
            {
                add(format!("local:{}", model.id), model, &snapshot.engine_base_url);
            }
        }
        for runtime in snapshot.runtimes.iter().filter(|runtime| runtime.running) {
            let base = base_url_key(&runtime.base_url);
            if seen_bases.contains(&base) {
                continue;
            }
            seen_bases.push(base);
            for model in snapshot
                .models
                .iter()
                .filter(|model| model.runtime == runtime.id && !model.draft_only)
            {
                add(
                    format!("local:{}/{}", runtime.id, model.id),
                    model,
                    &runtime.base_url,
                );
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
        // Runtimes on this computer already sit under Local models; other local APIs
        // (FreeLLMAPI) keep their own entry.
        let on_this_computer = (base_url.starts_with("http://127.0.0.1")
            || base_url.starts_with("http://[::1]"))
            && snapshot.is_some_and(|snapshot| {
                snapshot.runtimes.iter().any(|runtime| {
                    let runtime_base = base_url_key(&runtime.base_url);
                    base_url.starts_with(runtime_base.trim_end_matches("/v1"))
                })
            });
        if base_url.is_empty()
            || seen_bases.contains(&base_url)
            || on_this_computer
            || provider["enabled"] == false
        {
            continue;
        }
        let group = provider["displayName"]
            .as_str()
            .map_or_else(|| instance_id.clone(), str::to_owned);
        for model in provider["models"].as_array().into_iter().flatten() {
            let slug = text(&model["slug"]);
            if model["isCustom"] != true && model_hidden(preferences, &instance_id, &slug) {
                continue;
            }
            let id = upstream_model(&slug).to_owned();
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

/// The group every local model is listed under.
pub const LOCAL_MODELS: &str = "Local models";

/// Keys saved before every local model sat under "Local models" (`local:<runtime>:<model>`).
pub fn migrate_target_key(key: &str) -> String {
    if let Some(model) = key.strip_prefix("local:gateway:") {
        return format!("local:{model}");
    }
    if let Some(rest) = key.strip_prefix("local:")
        && let Some((runtime, model)) = rest.split_once(':')
        && !runtime.contains('/')
        && !model.is_empty()
    {
        return format!("local:{runtime}/{model}");
    }
    key.to_owned()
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

impl PlainChat {
    /// The shape the web app and the server's `plainChats` store use.
    pub fn from_json(chat: &Value) -> Self {
        Self {
            id: text_of(&chat["id"]),
            title: text_of(&chat["title"]),
            target_key: chat["targetKey"].as_str().map(str::to_owned),
            messages: list(&chat["messages"], |message| ChatMessage {
                role: text_of(&message["role"]),
                content: text_of(&message["content"]),
                model_label: message["modelLabel"].as_str().map(str::to_owned),
                tokens_per_second: message["tokensPerSecond"].as_f64(),
            }),
            updated_at: chat["updatedAt"].as_f64().unwrap_or_default() as i64,
            temporary: false,
        }
    }

    pub fn to_json(&self) -> Value {
        let messages: Vec<Value> = self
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
            "id": self.id,
            "title": self.title,
            "targetKey": self.target_key,
            "messages": messages,
            "updatedAt": self.updated_at,
        })
    }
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
            chats: list(&value["chats"], PlainChat::from_json),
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
            .map(PlainChat::to_json)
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

    /// A newer copy from another device: replaces or adds the chat without opening it.
    pub fn apply_remote(&mut self, chat: PlainChat) {
        self.chats.retain(|entry| entry.id != chat.id);
        let at = self
            .chats
            .iter()
            .position(|entry| entry.updated_at < chat.updated_at)
            .unwrap_or(self.chats.len());
        self.chats.insert(at, chat);
        self.chats.truncate(MAX_CHATS);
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
            {"instanceId": "groq", "displayName": "Groq", "models": [
                {"slug": "t5custom/llama", "name": ""},
                {"slug": "t5custom/off", "name": ""},
            ]},
        ]);
        let preferences = json!({ "groq": { "hiddenModels": ["t3custom/off"] } });
        let options = chat_options(Some(&snapshot), &instances, &providers, &preferences);
        let keys: Vec<_> = options.iter().map(|option| option.key.as_str()).collect();
        assert_eq!(keys, ["local:ollama/qwen3:8b", "provider:groq:llama"]);
        assert_eq!(options[0].group, LOCAL_MODELS);
        assert_eq!(migrate_target_key("local:ollama:qwen3:8b"), "local:ollama/qwen3:8b");
        assert_eq!(options[1].label, "llama");
        assert_eq!(options[1].target["model"], "llama");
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
