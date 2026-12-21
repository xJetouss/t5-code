//! Custom agents (`CustomAgent` in the contracts): kept in the desktop app's client settings,
//! `<home>/userdata/client-settings.json`, under `customAgents`, so both apps share them. Only that
//! key is written; every other setting in the file stays as it is. The store presets are
//! `AGENT_PRESETS`, exported from the contracts into `agent_presets.json`.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

/// The settings file the desktop app keeps for its clients.
pub fn client_settings_path(home: &Path) -> PathBuf {
    home.join("userdata").join("client-settings.json")
}

fn read_object(path: &Path) -> Map<String, Value> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

pub fn load_agents(path: &Path) -> Vec<Value> {
    read_object(path)
        .get("customAgents")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|agent| agent["id"].is_string() && agent["name"].is_string())
        .collect()
}

/// Writes `customAgents`, keeping the file's other settings; through a temporary file.
pub fn save_agents(path: &Path, agents: &[Value]) -> std::io::Result<()> {
    let mut settings = read_object(path);
    settings.insert("customAgents".into(), Value::Array(agents.to_vec()));
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temp = path.with_extension("json.native-tmp");
    std::fs::write(&temp, format!("{}\n", Value::Object(settings)))?;
    std::fs::rename(&temp, path)
}

pub fn presets() -> Vec<Value> {
    serde_json::from_str(include_str!("agent_presets.json")).unwrap_or_default()
}

/// `agent-` and eight hex digits, as the web's `newAgentId`.
pub fn new_agent_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_nanos());
    format!("agent-{:08x}", (nanos ^ (nanos >> 32)) as u32)
}

/// `agentFromPreset`.
pub fn agent_from_preset(preset: &Value) -> Value {
    let mut agent = json!({
        "id": new_agent_id(),
        "name": preset["name"],
        "icon": preset["icon"],
        "color": preset["color"],
        "description": preset["description"],
        "instructions": preset["instructions"],
        "allow": preset["allow"],
        "deny": preset["deny"],
        "presetId": preset["id"],
    });
    if let Some(mode) = preset["runtimeMode"].as_str() {
        agent["runtimeMode"] = json!(mode);
    }
    if preset["planFirst"] == true {
        agent["planFirst"] = json!(true);
    }
    agent
}

/// What the editor changes; the rest of the agent (icon, color, plugins, model, preset) is kept.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AgentDraft {
    pub name: String,
    pub description: String,
    pub instructions: String,
    pub allow: Vec<String>,
    pub deny: Vec<String>,
    pub tone: String,
    pub language: String,
    pub output_format: String,
    pub knowledge: Vec<String>,
    pub verify: bool,
    pub plan_first: bool,
    /// None: the thread's choice.
    pub runtime_mode: Option<String>,
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.as_str().map(str::to_owned))
        .collect()
}

/// One entry per line, as the web editor's lists; empty lines dropped.
pub fn split_list(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .map(str::to_owned)
        .collect()
}

impl AgentDraft {
    pub fn of(agent: &Value) -> Self {
        let text = |key: &str| agent[key].as_str().unwrap_or_default().to_owned();
        Self {
            name: text("name"),
            description: text("description"),
            instructions: text("instructions"),
            allow: strings(&agent["allow"]),
            deny: strings(&agent["deny"]),
            tone: text("tone"),
            language: text("language"),
            output_format: text("outputFormat"),
            knowledge: strings(&agent["knowledge"]),
            verify: agent["verify"] == true,
            plan_first: agent["planFirst"] == true,
            runtime_mode: agent["runtimeMode"].as_str().map(str::to_owned),
        }
    }

    /// The saved agent: optional fields left out when empty, as the web editor saves them.
    pub fn apply(&self, base: Option<&Value>) -> Value {
        let mut agent = base
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_else(|| {
                let mut fresh = Map::new();
                fresh.insert("id".into(), json!(new_agent_id()));
                fresh.insert("icon".into(), json!("bot"));
                fresh.insert("color".into(), json!("blue"));
                fresh
            });
        agent.insert("name".into(), json!(self.name.trim()));
        agent.insert("instructions".into(), json!(self.instructions.trim()));
        let mut optional = |key: &str, value: Option<Value>| match value {
            Some(value) => {
                agent.insert(key.into(), value);
            }
            None => {
                agent.remove(key);
            }
        };
        let text = |value: &str| (!value.trim().is_empty()).then(|| json!(value.trim()));
        let list = |value: &[String]| (!value.is_empty()).then(|| json!(value));
        optional("description", text(&self.description));
        optional("allow", Some(json!(self.allow)));
        optional("deny", Some(json!(self.deny)));
        optional("runtimeMode", self.runtime_mode.as_ref().map(|mode| json!(mode)));
        optional("planFirst", self.plan_first.then(|| json!(true)));
        optional("tone", text(&self.tone));
        optional("language", text(&self.language));
        optional("outputFormat", text(&self.output_format));
        optional("knowledge", list(&self.knowledge));
        optional("verify", self.verify.then(|| json!(true)));
        Value::Object(agent)
    }
}

const AGENT_OPEN: &str = "<agent name=\"";

/// The agent block a prompt starts with: (name, length of the block with its blank lines).
fn agent_block(prompt: &str) -> Option<(&str, usize)> {
    let rest = prompt.strip_prefix(AGENT_OPEN)?;
    let (name, rest) = rest.split_once("\">\n")?;
    if name.contains('"') {
        return None;
    }
    let end = rest.find("\n</agent>")?;
    let mut length = AGENT_OPEN.len() + name.len() + 3 + end + "\n</agent>".len();
    length += prompt[length..].len() - prompt[length..].trim_start_matches('\n').len();
    Some((name, length))
}

/// `promptAgentName`: the agent a prompt starts with.
pub fn prompt_agent_name(prompt: &str) -> Option<&str> {
    agent_block(prompt).map(|(name, _)| name)
}

/// `withAgent`: the prompt with the agent's block at the top (replacing any), or without one.
pub fn with_agent(prompt: &str, agent: Option<&Value>) -> String {
    let rest = &prompt[agent_block(prompt).map_or(0, |(_, length)| length)..];
    let Some(agent) = agent else {
        return rest.to_owned();
    };
    let name = agent["name"].as_str().unwrap_or_default().replace('"', "'");
    let list = |key: &str| strings(&agent[key]);
    let bullets = |rules: &[String]| rules.iter().map(|rule| format!("- {rule}")).collect::<Vec<_>>().join("\n");
    let text = |key: &str| agent[key].as_str().filter(|value| !value.is_empty());
    let mut parts: Vec<String> = vec![agent["instructions"].as_str().unwrap_or_default().to_owned()];
    let (allow, deny, knowledge) = (list("allow"), list("deny"), list("knowledge"));
    if !allow.is_empty() {
        parts.push(format!("You may:\n{}", bullets(&allow)));
    }
    if !deny.is_empty() {
        parts.push(format!("You must not:\n{}", bullets(&deny)));
    }
    if let Some(tone) = text("tone") {
        parts.push(format!("Tone: {tone}."));
    }
    if let Some(language) = text("language") {
        parts.push(format!("Always answer in {language}."));
    }
    if let Some(format) = text("outputFormat") {
        parts.push(format!("Answer format: {format}."));
    }
    if !knowledge.is_empty() {
        parts.push(format!("Read these first and use them as your knowledge:\n{}", bullets(&knowledge)));
    }
    if agent["verify"] == true {
        parts.push(
            "Before you say you are done, check your work: run the tests or the build where there are any, and re-read your changes."
                .into(),
        );
    }
    if let Some(plugins) = agent["plugins"].as_array() {
        let ids: Vec<String> = plugins.iter().filter_map(Value::as_str).map(|id| format!("t5-{id}")).collect();
        parts.push(if ids.is_empty() {
            "Do not use any plugins (MCP servers).".into()
        } else {
            format!("Use only these plugins (MCP servers): {}.", ids.join(", "))
        });
    }
    let body = parts.into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n\n");
    format!("<agent name=\"{name}\">\n{body}\n</agent>\n\n{rest}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presets_and_drafts_round_trip() {
        let presets = presets();
        assert_eq!(presets.len(), 40);
        let agent = agent_from_preset(&presets[0]);
        assert_eq!(agent["presetId"], "code-reviewer");
        assert!(agent["id"].as_str().unwrap().starts_with("agent-"));
        let mut draft = AgentDraft::of(&agent);
        assert_eq!(draft.allow, ["Read files", "Run tests"]);
        draft.tone = "concise".into();
        draft.knowledge = split_list("docs/a.md\n https://x.test \n\n");
        draft.verify = true;
        let saved = draft.apply(Some(&agent));
        assert_eq!(saved["tone"], "concise");
        assert_eq!(saved["knowledge"], json!(["docs/a.md", "https://x.test"]));
        assert_eq!(saved["verify"], true);
        assert_eq!(saved["icon"], "search-code", "kept from the preset");
        draft.tone.clear();
        assert!(draft.apply(Some(&saved)).get("tone").is_none());
    }

    #[test]
    fn agents_go_at_the_top_of_the_prompt() {
        let agent = json!({"name": "Rev\"iewer", "instructions": "Review.", "allow": ["Read files"],
            "tone": "concise", "verify": true, "plugins": []});
        let prompt = with_agent("Check main.rs", Some(&agent));
        assert_eq!(
            prompt,
            "<agent name=\"Rev'iewer\">\nReview.\n\nYou may:\n- Read files\n\nTone: concise.\n\nBefore you say you are done, check your work: run the tests or the build where there are any, and re-read your changes.\n\nDo not use any plugins (MCP servers).\n</agent>\n\nCheck main.rs"
        );
        assert_eq!(prompt_agent_name(&prompt), Some("Rev'iewer"));
        let other = json!({"name": "Docs", "instructions": "Write docs."});
        let swapped = with_agent(&prompt, Some(&other));
        assert_eq!(swapped, "<agent name=\"Docs\">\nWrite docs.\n</agent>\n\nCheck main.rs");
        assert_eq!(with_agent(&swapped, None), "Check main.rs");
        assert_eq!(prompt_agent_name("plain"), None);
    }

    #[test]
    fn saving_keeps_the_other_settings() {
        let dir = std::env::temp_dir().join(format!("t5-agents-{}", new_agent_id()));
        let path = client_settings_path(&dir);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, r#"{"theme":"dark","customAgents":[]}"#).unwrap();
        let agent = agent_from_preset(&presets()[1]);
        save_agents(&path, std::slice::from_ref(&agent)).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["theme"], "dark");
        assert_eq!(load_agents(&path), vec![agent]);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
