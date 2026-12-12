//! Checks and completes JSON the way T5's Effect schemas decode it, then encode it again: missing
//! fields get their defaults, unknown fields are dropped, unions take the first member that fits,
//! and checks (ranges, lengths, integers, patterns) apply. The shapes come from
//! `packages/contracts` (`node native/contract-test/gen-schema.ts` writes `shapes.json`), so the
//! Rust server reads settings files and requests exactly as the Node server does.

mod transforms;

pub use transforms::{epoch_millis, iso_date, iso_string};

use std::collections::HashMap;
use std::sync::LazyLock;

use serde_json::{Map, Value};

static SHAPES: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../shapes.json")).expect("shapes.json is valid JSON")
});

/// Why a value does not fit, and where.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Issue {
    pub path: Vec<String>,
    pub message: String,
}

impl std::fmt::Display for Issue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.path.is_empty() {
            write!(f, "{}", self.message)
        } else {
            write!(f, "{} at {}", self.message, self.path.join("."))
        }
    }
}

/// One exported schema, e.g. `ServerSettings`.
pub struct Schema {
    root: &'static Value,
    definitions: &'static Map<String, Value>,
}

impl Schema {
    pub fn named(name: &str) -> Option<Self> {
        let root = SHAPES.get("roots")?.get(name)?;
        let definitions = SHAPES.get("definitions")?.as_object()?;
        Some(Self { root, definitions })
    }

    /// The value as the Node server would decode and encode it, or why it does not fit.
    fn decoder(&self) -> Decoder {
        Decoder {
            definitions: self.definitions,
            patterns: HashMap::new(),
            path: Vec::new(),
        }
    }

    /// Effect's `decodeUnknown`: the wire value as the decoded value (dates stay ISO strings).
    pub fn decode(&self, value: &Value) -> Result<Value, Issue> {
        self.decoder().decode(self.root, value)
    }

    /// Effect's `encode`: a decoded value back to the wire.
    pub fn encode(&self, value: &Value) -> Result<Value, Issue> {
        self.decoder().encode(self.root, value)
    }

    pub fn normalize(&self, value: &Value) -> Result<Value, Issue> {
        let mut decoder = Decoder {
            definitions: self.definitions,
            patterns: HashMap::new(),
            path: Vec::new(),
        };
        let decoded = decoder.decode(self.root, value)?;
        decoder.encode(self.root, &decoded)
    }
}

struct Decoder {
    definitions: &'static Map<String, Value>,
    patterns: HashMap<String, Option<regex::Regex>>,
    path: Vec<String>,
}

fn kind(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "a boolean",
        Value::Number(_) => "a number",
        Value::String(_) => "a string",
        Value::Array(_) => "an array",
        Value::Object(_) => "an object",
    }
}

#[derive(Clone, Copy)]
enum Direction {
    Decode,
    Encode,
}

impl Decoder {
    fn fail<T>(&self, message: impl Into<String>) -> Result<T, Issue> {
        Err(Issue {
            path: self.path.clone(),
            message: message.into(),
        })
    }

    fn at<T>(
        &mut self,
        segment: impl Into<String>,
        run: impl FnOnce(&mut Self) -> Result<T, Issue>,
    ) -> Result<T, Issue> {
        self.path.push(segment.into());
        let result = run(self);
        self.path.pop();
        result
    }

    /// A leaf (or a mismatch) the same way in both directions.
    fn leaf(&mut self, shape: &'static Value, value: &Value) -> Result<Value, Issue> {
        let tag = shape["t"].as_str().unwrap_or("unknown");
        let fitted = match tag {
            "unknown" => value.clone(),
            "never" => return self.fail("no value is allowed here"),
            "undefined" => return self.fail(format!("expected nothing, got {}", kind(value))),
            "null" if value.is_null() => Value::Null,
            "boolean" if value.is_boolean() => value.clone(),
            "string" if value.is_string() => value.clone(),
            "number" if value.is_number() => value.clone(),
            "literal" if *value == shape["v"] => value.clone(),
            "enum"
                if shape["vs"]
                    .as_array()
                    .is_some_and(|values| values.contains(value)) =>
            {
                value.clone()
            }
            "literal" => return self.fail(format!("expected {}, got {value}", shape["v"])),
            "enum" => return self.fail(format!("expected one of {}, got {value}", shape["vs"])),
            other => return self.fail(format!("expected {other}, got {}", kind(value))),
        };
        self.checks(shape, &fitted)?;
        Ok(fitted)
    }

    /// Wire value to the decoded value, as Effect's decode does.
    fn decode(&mut self, shape: &'static Value, value: &Value) -> Result<Value, Issue> {
        match shape["t"].as_str().unwrap_or("unknown") {
            "ref" => {
                let resolved = self.resolve(shape);
                if resolved["t"] == "ref" {
                    return self.fail(format!("unknown definition {}", shape["ref"]));
                }
                self.decode(resolved, value)
            }
            "array" => self.array(shape, value, Direction::Decode),
            "forwardArray" => {
                let Some(items) = value.as_array() else {
                    return self.fail(format!("expected an array, got {}", kind(value)));
                };
                let depth = self.path.len();
                let kept = items
                    .iter()
                    .filter_map(|item| {
                        let result = self.decode(&shape["s"], item).ok();
                        self.path.truncate(depth);
                        result
                    })
                    .collect();
                Ok(Value::Array(kept))
            }
            "object" => self.object(shape, value, Direction::Decode),
            "union" => {
                let members = shape["of"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or_default();
                let mut first_issue = None;
                for member in members {
                    match self.decode(member, value) {
                        Ok(decoded) => return Ok(decoded),
                        Err(issue) => {
                            first_issue.get_or_insert(issue);
                        }
                    }
                }
                Err(first_issue.unwrap_or_else(|| Issue {
                    path: self.path.clone(),
                    message: "no member of the union fits".into(),
                }))
            }
            "transform" => {
                let name = shape["name"].as_str().unwrap_or_default();
                // `catchDecoding`: a value that does not decode becomes the fallback.
                if let Some(fallback) = name.strip_prefix("catch:") {
                    let depth = self.path.len();
                    return match self.decode(&shape["to"], value) {
                        Ok(decoded) => Ok(decoded),
                        Err(_) => {
                            self.path.truncate(depth);
                            serde_json::from_str(fallback)
                                .or_else(|_| self.fail("a bad catch fallback"))
                        }
                    };
                }
                let from = self.decode(&shape["from"], value)?;
                let Some(middle) = transforms::decode(name, from) else {
                    return self.fail(format!(
                        "the {name} transformation does not take this value"
                    ));
                };
                let decoded = self.decode(&shape["to"], &middle)?;
                if let Some(message) = transforms::check(name, &decoded) {
                    return self.fail(message);
                }
                Ok(decoded)
            }
            _ => self.leaf(shape, value),
        }
    }

    /// Decoded value back to the wire, as Effect's encode does.
    fn encode(&mut self, shape: &'static Value, value: &Value) -> Result<Value, Issue> {
        match shape["t"].as_str().unwrap_or("unknown") {
            "ref" => {
                let resolved = self.resolve(shape);
                if resolved["t"] == "ref" {
                    return self.fail(format!("unknown definition {}", shape["ref"]));
                }
                self.encode(resolved, value)
            }
            "array" => self.array(shape, value, Direction::Encode),
            "forwardArray" => {
                let Some(items) = value.as_array() else {
                    return self.fail(format!("expected an array, got {}", kind(value)));
                };
                let mut out = Vec::with_capacity(items.len());
                for (index, item) in items.iter().enumerate() {
                    out.push(self.at(index.to_string(), |this| this.encode(&shape["s"], item))?);
                }
                Ok(Value::Array(out))
            }
            "object" => self.object(shape, value, Direction::Encode),
            // The first member that takes the value encodes it, like Effect's union.
            "union" => {
                let members = shape["of"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or_default();
                let mut first_issue = None;
                for member in members {
                    match self.encode(member, value) {
                        Ok(encoded) => return Ok(encoded),
                        Err(issue) => {
                            first_issue.get_or_insert(issue);
                        }
                    }
                }
                Err(first_issue.unwrap_or_else(|| Issue {
                    path: self.path.clone(),
                    message: "no member of the union fits".into(),
                }))
            }
            "transform" => {
                let name = shape["name"].as_str().unwrap_or_default();
                if name.starts_with("catch:") {
                    return self.encode(&shape["to"], value);
                }
                let middle = self.encode(&shape["to"], value)?;
                let Some(from) = transforms::encode(name, middle) else {
                    return self.fail(format!("the {name} transformation only decodes"));
                };
                self.encode(&shape["from"], &from)
            }
            _ => self.leaf(shape, value),
        }
    }

    fn array(
        &mut self,
        shape: &'static Value,
        value: &Value,
        direction: Direction,
    ) -> Result<Value, Issue> {
        let Some(items) = value.as_array() else {
            return self.fail(format!("expected an array, got {}", kind(value)));
        };
        let elements = shape["items"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let rest = shape["rest"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let mut out = Vec::with_capacity(items.len());
        for (index, element) in elements.iter().enumerate() {
            match items.get(index) {
                Some(item) => out.push(self.at(index.to_string(), |this| {
                    this.run(direction, &element["s"], item)
                })?),
                None if element["o"].as_bool() == Some(true) => break,
                None => return self.fail(format!("expected an item at {index}")),
            }
        }
        if items.len() > elements.len() {
            let Some(rest_shape) = rest.first() else {
                return self.fail(format!("expected at most {} items", elements.len()));
            };
            for (index, item) in items.iter().enumerate().skip(elements.len()) {
                out.push(self.at(index.to_string(), |this| {
                    this.run(direction, rest_shape, item)
                })?);
            }
        }
        let out = Value::Array(out);
        self.checks(shape, &out)?;
        Ok(out)
    }

    fn run(
        &mut self,
        direction: Direction,
        shape: &'static Value,
        value: &Value,
    ) -> Result<Value, Issue> {
        match direction {
            Direction::Decode => self.decode(shape, value),
            Direction::Encode => self.encode(shape, value),
        }
    }

    fn object(
        &mut self,
        shape: &'static Value,
        value: &Value,
        direction: Direction,
    ) -> Result<Value, Issue> {
        let Some(input) = value.as_object() else {
            return self.fail(format!("expected an object, got {}", kind(value)));
        };
        let decoding = matches!(direction, Direction::Decode);
        let props = shape["props"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let mut out = Map::new();
        for prop in props {
            let name = prop["n"].as_str().unwrap_or_default();
            match input.get(name) {
                Some(field) => {
                    let result = self.at(name, |this| this.run(direction, &prop["s"], field));
                    match (result, prop["l"].as_str()) {
                        (Ok(fitted), _) => {
                            out.insert(name.to_owned(), fitted);
                        }
                        // A misfit decodes as null and stays null on the way out.
                        (Err(_), Some("null")) if decoding || field.is_null() => {
                            out.insert(name.to_owned(), Value::Null);
                        }
                        (Err(_), Some("omit")) if decoding => {}
                        (Err(issue), _) => return Err(issue),
                    }
                }
                None => {
                    if let Some(fallback) = prop.get("d").filter(|_| decoding) {
                        out.insert(name.to_owned(), fallback.clone());
                    } else if prop["o"].as_bool() != Some(true) {
                        return self.at(name, |this| this.fail("missing"));
                    }
                }
            }
        }
        let index = shape["index"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        if !index.is_empty() {
            for (key, field) in input {
                if props.iter().any(|prop| prop["n"] == key.as_str()) {
                    continue;
                }
                self.path.push(key.clone());
                let key_value = Value::String(key.clone());
                let mut fitted = None;
                let mut key_issue = None;
                for entry in index {
                    match self.run(direction, &entry["k"], &key_value) {
                        Ok(normalized) => {
                            fitted = Some((entry, normalized));
                            break;
                        }
                        Err(issue) => {
                            key_issue.get_or_insert(issue);
                        }
                    }
                }
                let Some((entry, fitted_key)) = fitted else {
                    self.path.pop();
                    return Err(key_issue.unwrap_or_else(|| Issue {
                        path: self.path.clone(),
                        message: "no key fits".into(),
                    }));
                };
                let result = self.run(direction, &entry["s"], field);
                self.path.pop();
                let name = fitted_key.as_str().unwrap_or(key).to_owned();
                out.insert(name, result?);
            }
        }
        let out = Value::Object(out);
        self.checks(shape, &out)?;
        Ok(out)
    }

    fn resolve(&self, mut shape: &'static Value) -> &'static Value {
        while shape["t"] == "ref" {
            match self
                .definitions
                .get(shape["ref"].as_str().unwrap_or_default())
            {
                Some(definition) => shape = definition,
                None => break,
            }
        }
        shape
    }

    fn checks(&mut self, shape: &Value, value: &Value) -> Result<(), Issue> {
        let Some(checks) = shape.get("c").and_then(Value::as_object) else {
            return Ok(());
        };
        if let Some(number) = value.as_f64() {
            let integer = checks.get("type").and_then(Value::as_str) == Some("integer");
            if integer && number.fract() != 0.0 {
                return self.fail(format!("expected an integer, got {number}"));
            }
            let bound = |key: &str| checks.get(key).and_then(Value::as_f64);
            if let Some(minimum) = bound("minimum")
                && number < minimum
            {
                return self.fail(format!("expected at least {minimum}, got {number}"));
            }
            if let Some(maximum) = bound("maximum")
                && number > maximum
            {
                return self.fail(format!("expected at most {maximum}, got {number}"));
            }
            if let Some(minimum) = bound("exclusiveMinimum")
                && number <= minimum
            {
                return self.fail(format!("expected more than {minimum}, got {number}"));
            }
            if let Some(maximum) = bound("exclusiveMaximum")
                && number >= maximum
            {
                return self.fail(format!("expected less than {maximum}, got {number}"));
            }
        }
        if let Some(text) = value.as_str() {
            // JavaScript counts UTF-16 code units.
            let length = text.encode_utf16().count() as u64;
            if let Some(minimum) = checks.get("minLength").and_then(Value::as_u64)
                && length < minimum
            {
                return self.fail(format!("expected at least {minimum} characters"));
            }
            if let Some(maximum) = checks.get("maxLength").and_then(Value::as_u64)
                && length > maximum
            {
                return self.fail(format!("expected at most {maximum} characters"));
            }
            if let Some(pattern) = checks.get("pattern").and_then(Value::as_str) {
                let compiled = self
                    .patterns
                    .entry(pattern.to_owned())
                    .or_insert_with(|| regex::Regex::new(pattern).ok());
                // A JavaScript-only pattern (lookaround) is not checked here.
                if let Some(compiled) = compiled
                    && !compiled.is_match(text)
                {
                    return self.fail(format!("expected a string matching {pattern}"));
                }
            }
        }
        if let Some(items) = value.as_array() {
            let length = items.len() as u64;
            if let Some(minimum) = checks.get("minItems").and_then(Value::as_u64)
                && length < minimum
            {
                return self.fail(format!("expected at least {minimum} items"));
            }
            if let Some(maximum) = checks.get("maxItems").and_then(Value::as_u64)
                && length > maximum
            {
                return self.fail(format!("expected at most {maximum} items"));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn empty_settings_get_every_default() {
        let settings = Schema::named("ServerSettings").unwrap();
        let normalized = settings.normalize(&json!({})).unwrap();
        let object = normalized.as_object().unwrap();
        assert!(object.len() > 50, "{} fields", object.len());
        assert_eq!(object["worktreesDirectory"], json!(""));
    }

    #[test]
    fn unknown_fields_go_and_wrong_types_fail() {
        let settings = Schema::named("ServerSettings").unwrap();
        let normalized = settings.normalize(&json!({"notASetting": 1})).unwrap();
        assert!(normalized.get("notASetting").is_none());
        let issue = settings
            .normalize(&json!({"worktreesDirectory": 5}))
            .unwrap_err();
        assert_eq!(issue.path, vec!["worktreesDirectory".to_owned()]);
        assert!(settings.normalize(&json!([])).is_err());
    }

    #[test]
    fn transformations_run_like_effect() {
        let settings = Schema::named("ServerSettings").unwrap();
        let normalized = settings
            .normalize(&json!({
                "worktreesDirectory": "\u{feff} ~/trees \n",
                "sourceControlWritingStyle": "Short subjects",
                "hiddenThreadTags": ["a", 1, null, "b"],
                "automaticGitFetchInterval": 1.0000004,
                "textGenerationModelSelection": {"provider": "codex", "model": " gpt ", "options": null},
                "defaultThreadEnvMode": "no such mode",
                "environmentIcon": 7,
            }))
            .unwrap();
        assert_eq!(normalized["worktreesDirectory"], json!("~/trees"));
        assert_eq!(
            normalized["sourceControlWritingStyle"],
            json!({"mode": "custom", "customInstructions": "Short subjects", "followChangeRequestTemplates": true})
        );
        assert_eq!(normalized["hiddenThreadTags"], json!(["a", "b"]));
        assert_eq!(normalized["automaticGitFetchInterval"], json!(1.0));
        assert_eq!(
            normalized["textGenerationModelSelection"],
            json!({"instanceId": "codex", "model": "gpt"})
        );
        assert!(normalized.get("defaultThreadEnvMode").is_none());
        assert_eq!(normalized["environmentIcon"], Value::Null);
    }
}
