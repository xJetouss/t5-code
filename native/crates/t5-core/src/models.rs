//! Model listings of OpenAI-compatible APIs (FreeLLMAPI, OpenRouter, Cohere, LM Studio, ...):
//! which models exist, whether this key can use them, and which ones can chat.
//! Port of `parseModels` and `usableModels` in `packages/provider-opencode/src/server/customProvider.ts`.

use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ModelState {
    Ready,
    Exhausted,
    NeedsKey,
    Unavailable,
    Paid,
    NotChat,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub id: String,
    pub name: String,
    pub state: ModelState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_length: Option<f64>,
    /// Longest answer the API allows, when its listing says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output: Option<f64>,
    /// Accepts a reasoning effort; only these models get the effort picker.
    #[serde(default)]
    pub reasoning: bool,
}

const NON_CHAT_TYPES: &[&str] = &[
    "embedding",
    "embeddings",
    "image",
    "audio",
    "tts",
    "stt",
    "video",
    "moderation",
    "rerank",
];

const NON_CHAT_ID_PARTS: &[&str] = &[
    "embed",
    "tts",
    "whisper",
    "dall-e",
    "moderation",
    "transcribe",
    "speech",
    "realtime",
    "sora",
    "imagen",
    "image-generation",
    "rerank",
    "davinci-002",
    "babbage-002",
    "text-to-",
    "-tts",
    "veo-",
    "lyria",
    "orpheus",
    "prompt-guard",
    "llama-guard",
    "nemoguard",
    "content-safety",
    "safety-guard",
    "qwen3guard",
    "shieldgemma",
    "sea-guard",
    "parse-v",
];

/// Models known to take a reasoning effort, for listings that don't say. The TypeScript version
/// excludes `qwen3...instruct` with a lookahead; Rust's regex has none, so that case is checked
/// separately in [`model_reasons`].
static REASONING_ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)gpt-oss|(^|/)o[134](-mini|-pro)?($|-)|gpt-5|qwq|deepseek-(r1|reasoner)|thinking|reasoning|magistral|glm-(4\.[5-9]|5)|kimi-k[23]|gemini-(2\.5|3)|grok-(3-mini|4)|claude-(opus|sonnet|fable)|nemotron.*(super|ultra|reason)|phi-4-reason|minimax-m|step-[3-9]",
    )
    .expect("valid regex")
});

fn price_is_zero(value: &Value) -> Option<bool> {
    match value {
        Value::Null => Some(true),
        Value::Number(number) => number.as_f64().map(|price| price == 0.0),
        Value::String(text) => parse_float_prefix(text.trim()).map(|price| price == 0.0),
        _ => None,
    }
}

/// Like JavaScript's `parseFloat`: the longest number at the start of the text.
fn parse_float_prefix(text: &str) -> Option<f64> {
    let mut end = 0;
    for (index, character) in text.char_indices() {
        let ok = character.is_ascii_digit()
            || character == '.'
            || ((character == '-' || character == '+') && index == 0)
            || ((character == 'e' || character == 'E') && index > 0);
        if !ok {
            break;
        }
        end = index + character.len_utf8();
    }
    (0..=end)
        .rev()
        .find_map(|length| text[..length].parse::<f64>().ok())
}

/// Free per the listing: OpenRouter-style pricing that is all zero, or a `:free` id.
fn model_is_free(id: &str, model: &Map<String, Value>) -> Option<bool> {
    if id.ends_with(":free") {
        return Some(true);
    }
    let pricing = model.get("pricing")?.as_object()?;
    let mut any = false;
    for (key, value) in pricing {
        if key == "discount" {
            continue;
        }
        any = true;
        if !price_is_zero(value)? {
            return Some(false);
        }
    }
    any.then_some(true)
}

/// OpenRouter lists `supported_parameters`; elsewhere the model id decides.
fn model_reasons(id: &str, model: &Map<String, Value>) -> bool {
    if let Some(parameters) = model.get("supported_parameters").and_then(Value::as_array) {
        return parameters.iter().any(|parameter| {
            matches!(parameter.as_str(), Some("reasoning" | "include_reasoning"))
        });
    }
    let lower = id.to_lowercase();
    if let Some(position) = lower.find("qwen3")
        && !lower[position..].contains("instruct")
    {
        return true;
    }
    REASONING_ID.is_match(id)
}

/// Whether a listed model can chat: output modalities when listed, else well-known non-chat ids.
fn model_can_chat(id: &str, model: &Map<String, Value>) -> Option<bool> {
    if let Some(modalities) = model
        .get("architecture")
        .and_then(Value::as_object)
        .and_then(|architecture| architecture.get("output_modalities"))
        .and_then(Value::as_array)
    {
        return Some(
            modalities
                .iter()
                .any(|modality| modality.as_str() == Some("text")),
        );
    }
    if let Some(kind) = model.get("type").and_then(Value::as_str)
        && NON_CHAT_TYPES.contains(&kind)
    {
        return Some(false);
    }
    let lower = id.to_lowercase();
    NON_CHAT_ID_PARTS
        .iter()
        .any(|part| lower.contains(part))
        .then_some(false)
}

/// Router status (FreeLLMAPI `execution_status`, or `available`/`unavailable_reason`).
fn router_state(model: &Map<String, Value>) -> Option<ModelState> {
    if let Some(status) = model.get("execution_status").and_then(Value::as_str) {
        return Some(match status {
            "ready" => ModelState::Ready,
            "exhausted" => ModelState::Exhausted,
            "needsKey" | "needs_key" => ModelState::NeedsKey,
            _ => ModelState::Unavailable,
        });
    }
    if model.get("unavailable_reason").and_then(Value::as_str) == Some("no_key") {
        return Some(ModelState::NeedsKey);
    }
    if model.get("available") == Some(&Value::Bool(false)) {
        return Some(ModelState::Unavailable);
    }
    None
}

fn positive_number(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64).filter(|number| *number > 0.0)
}

/// The models of a `/models` listing, each with what this key can do with it.
pub fn parse_models(body: &Value, free_only: bool) -> Vec<Model> {
    let Some(data) = body.get("data").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut models = Vec::new();
    for entry in data {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        let Some(id) = entry.get("id").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if id.is_empty() {
            continue;
        }
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or(id);
        let mut state = router_state(entry).unwrap_or(ModelState::Ready);
        if state == ModelState::Ready && model_can_chat(id, entry) == Some(false) {
            state = ModelState::NotChat;
        }
        if state == ModelState::Ready && free_only && model_is_free(id, entry) == Some(false) {
            state = ModelState::Paid;
        }
        let top_provider = entry.get("top_provider").and_then(Value::as_object);
        let max_output = positive_number(entry.get("max_output_tokens"))
            .or_else(|| positive_number(entry.get("max_completion_tokens")))
            .or_else(|| {
                positive_number(top_provider.and_then(|top| top.get("max_completion_tokens")))
            });
        models.push(Model {
            id: id.to_owned(),
            name: name.to_owned(),
            state,
            context_length: entry.get("context_length").and_then(Value::as_f64),
            max_output,
            reasoning: model_reasons(id, entry),
        });
    }
    models
}

/// The chat models worth offering. With `only_usable`, the ready ones; a router whose models all
/// cool down at once (FreeLLMAPI right after it starts) still gets its models listed.
pub fn usable_models(models: &[Model], only_usable: bool) -> Vec<Model> {
    let chat: Vec<Model> = models
        .iter()
        .filter(|model| model.state != ModelState::NotChat)
        .cloned()
        .collect();
    if !only_usable {
        return chat;
    }
    let ready: Vec<Model> = chat
        .iter()
        .filter(|model| model.state == ModelState::Ready)
        .cloned()
        .collect();
    if !ready.is_empty() {
        return ready;
    }
    chat.into_iter()
        .filter(|model| model.state != ModelState::NeedsKey)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_states_limits_and_reasoning() {
        let body = json!({ "data": [
            { "id": "openai/gpt-oss-120b:free", "context_length": 131072, "max_completion_tokens": 8192 },
            { "id": "text-embedding-3-small" },
            { "id": "paid-model", "pricing": { "prompt": "0.000001", "completion": "0" } },
            { "id": "cooling", "execution_status": "exhausted" },
            { "id": "no-key", "unavailable_reason": "no_key" },
            { "id": "qwen3-30b-instruct", "name": "  Qwen Instruct " },
            { "id": "qwen3-32b" },
            { "id": "  " },
            { "id": "command-r7b-12-2024", "top_provider": { "max_completion_tokens": 4096 } }
        ]});
        let models = parse_models(&body, true);
        let by_id = |id: &str| models.iter().find(|model| model.id == id).unwrap().clone();
        assert_eq!(models.len(), 8);
        let free = by_id("openai/gpt-oss-120b:free");
        assert_eq!(free.state, ModelState::Ready);
        assert_eq!(free.context_length, Some(131072.0));
        assert_eq!(free.max_output, Some(8192.0));
        assert!(free.reasoning);
        assert_eq!(by_id("text-embedding-3-small").state, ModelState::NotChat);
        assert_eq!(by_id("paid-model").state, ModelState::Paid);
        assert_eq!(by_id("cooling").state, ModelState::Exhausted);
        assert_eq!(by_id("no-key").state, ModelState::NeedsKey);
        let instruct = by_id("qwen3-30b-instruct");
        assert_eq!(instruct.name, "Qwen Instruct");
        assert!(!instruct.reasoning);
        assert!(by_id("qwen3-32b").reasoning);
        assert_eq!(by_id("command-r7b-12-2024").max_output, Some(4096.0));
    }

    #[test]
    fn usable_models_fall_back_while_a_router_cools_down() {
        let model = |id: &str, state| Model {
            id: id.into(),
            name: id.into(),
            state,
            context_length: None,
            max_output: None,
            reasoning: false,
        };
        let cooling = [
            model("a", ModelState::Exhausted),
            model("b", ModelState::NeedsKey),
            model("c", ModelState::NotChat),
        ];
        let usable = usable_models(&cooling, true);
        assert_eq!(
            usable.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["a"]
        );
        let mixed = [
            model("a", ModelState::Exhausted),
            model("d", ModelState::Ready),
        ];
        assert_eq!(usable_models(&mixed, true).len(), 1);
        assert_eq!(usable_models(&mixed, false).len(), 2);
    }

    #[test]
    fn parses_prices_like_javascript() {
        assert_eq!(parse_float_prefix("0.000"), Some(0.0));
        assert_eq!(parse_float_prefix("0.5 USD"), Some(0.5));
        assert_eq!(parse_float_prefix("free"), None);
    }
}
