//! The transformations in `packages/contracts` that run code, ported by name. `gen-schema.ts`
//! names each one and refuses to export a schema with a transformation that is not listed here.
//! `decode` maps the `from` side's value to the `to` side's wire form; `encode` maps it back.

use serde_json::{Map, Value};

/// JavaScript's `String.prototype.trim` whitespace: Unicode spaces, line terminators and the BOM.
fn js_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}'..='\u{d}'
            | ' '
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

fn ascii_space(c: char) -> bool {
    matches!(c, ' ' | '\u{9}'..='\u{d}')
}

fn trim_with(value: Value, space: fn(char) -> bool) -> Value {
    match value {
        Value::String(text) => Value::String(text.trim_matches(space).to_owned()),
        other => other,
    }
}

/// Milliseconds through Effect's `Duration.millis` and `Duration.toMillis`: a fraction becomes
/// whole nanoseconds (ties away from zero). `None` where Effect throws (a fraction too large).
fn duration_millis(value: Value) -> Option<Value> {
    let Some(millis) = value.as_f64() else {
        return Some(value);
    };
    if millis == 0.0 || millis.fract() == 0.0 {
        return Some(if millis == 0.0 { Value::from(0) } else { value });
    }
    let nanos = (millis * 1_000_000.0).abs().round() * millis.signum();
    if !nanos.is_finite() {
        return None;
    }
    let back = if nanos == 0.0 {
        0.0
    } else {
        nanos / 1_000_000.0
    };
    Some(serde_json::Number::from_f64(back).map_or(Value::Null, Value::Number))
}

/// `from` value to `to` wire value. `None` for a name this crate does not know.
/// `trimUnescapedCliArgEdges`: trimmed at both edges, but a trailing backslash-escaped space
/// stays part of the last argument.
fn cli_args(value: Value) -> Value {
    match value {
        Value::String(text) => {
            let start = text.trim_start_matches(js_space);
            let trimmed = start.trim_end_matches(js_space);
            let kept = if trimmed.len() < start.len() && trimmed.ends_with('\\') {
                let next = start[trimmed.len()..]
                    .chars()
                    .next()
                    .map_or(0, char::len_utf8);
                &start[..trimmed.len() + next]
            } else {
                trimmed
            };
            Value::String(kept.to_owned())
        }
        other => other,
    }
}

pub fn decode(name: &str, value: Value) -> Option<Value> {
    // `makeBinaryPathSetting(fallback)`: an empty path means the fallback.
    if let Some(fallback) = name.strip_prefix("orFallback:") {
        return Some(match value {
            Value::String(text) if text.is_empty() => Value::String(fallback.to_owned()),
            other => other,
        });
    }
    Some(match name {
        "cliArgs" => cli_args(value),
        "trim" => trim_with(value, js_space),
        "trimAscii" => trim_with(value, ascii_space),
        "durationMillis" => duration_millis(value)?,
        "keepStrings" => match value {
            Value::Array(items) => {
                Value::Array(items.into_iter().filter(Value::is_string).collect())
            }
            other => other,
        },
        "legacyWritingStyle" => {
            let text = value.as_str().unwrap_or_default();
            let mode = if text.is_empty() {
                "repo_conventions"
            } else {
                "custom"
            };
            serde_json::json!({
                "mode": mode,
                "customInstructions": text,
                "followChangeRequestTemplates": true,
            })
        }
        "modelSelection" => {
            let raw = value.as_object().cloned().unwrap_or_default();
            let mut out = Map::new();
            let instance_id = match raw.get("instanceId") {
                Some(id) => Some(id.clone()),
                None => raw
                    .get("provider")
                    .filter(|provider| provider.is_string())
                    .cloned(),
            };
            if let Some(id) = instance_id {
                out.insert("instanceId".into(), id);
            }
            if let Some(model) = raw.get("model") {
                out.insert("model".into(), model.clone());
            }
            if let Some(options) = raw.get("options").filter(|options| !options.is_null()) {
                out.insert("options".into(), options.clone());
            }
            Value::Object(out)
        }
        "legacyOptionSelections" => {
            let record = value.as_object().cloned().unwrap_or_default();
            let mut entries = Vec::new();
            for (key, raw) in record {
                let id = key.trim_matches(js_space);
                if id.is_empty() {
                    continue;
                }
                match raw {
                    Value::String(text) => {
                        let trimmed = text.trim_matches(js_space);
                        if !trimmed.is_empty() {
                            entries.push(serde_json::json!({ "id": id, "value": trimmed }));
                        }
                    }
                    Value::Bool(flag) => {
                        entries.push(serde_json::json!({ "id": id, "value": flag }))
                    }
                    _ => {}
                }
            }
            Value::Array(entries)
        }
        "environmentVariable" => {
            let mut variable = value.as_object().cloned().unwrap_or_default();
            if let Some(secret) = variable.remove("secret") {
                variable.insert("value".into(), secret);
                variable.insert("sensitive".into(), Value::Bool(true));
            }
            Value::Object(variable)
        }
        _ => return None,
    })
}

/// `to` wire value back to the `from` side's wire form.
pub fn encode(name: &str, value: Value) -> Value {
    if name.starts_with("orFallback:") {
        return value;
    }
    match name {
        "cliArgs" => cli_args(value),
        "trim" => trim_with(value, js_space),
        "trimAscii" => trim_with(value, ascii_space),
        "legacyWritingStyle" => value
            .get("customInstructions")
            .cloned()
            .unwrap_or(Value::String(String::new())),
        "modelSelection" => {
            let mut out = Map::new();
            for key in ["instanceId", "model", "options"] {
                if let Some(field) = value.get(key) {
                    out.insert(key.into(), field.clone());
                }
            }
            Value::Object(out)
        }
        "legacyOptionSelections" => {
            let mut out = Map::new();
            for selection in value.as_array().into_iter().flatten() {
                if let (Some(id), Some(field)) = (selection["id"].as_str(), selection.get("value"))
                {
                    out.insert(id.to_owned(), field.clone());
                }
            }
            Value::Object(out)
        }
        "environmentVariable" => {
            let mut variable = value.as_object().cloned().unwrap_or_default();
            if let Some(secret) = variable
                .get("value")
                .filter(|field| !field.is_string())
                .cloned()
            {
                variable.insert("value".into(), Value::String(String::new()));
                variable.insert("secret".into(), secret);
            }
            Value::Object(variable)
        }
        _ => value,
    }
}
