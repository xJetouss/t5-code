//! Effect's `Config` readers over environment variables, with the rules Effect applies
//! (`ConfigProvider.fromEnv`): an empty variable is unset, a set variable that does not parse
//! fails the whole configuration.

use serde_json::{Map, Value};

/// Reads one environment variable.
pub type Lookup<'a> = &'a dyn Fn(&str) -> Option<String>;

/// A configuration that cannot be read, with Effect's reason.
#[derive(Debug, PartialEq, Eq)]
pub struct ConfigError(pub String);

/// `Config.String(name)` with `Config.option`: None when unset or empty.
pub fn string(env: Lookup, name: &str) -> Option<String> {
    env(name).filter(|value| !value.is_empty())
}

/// `Config.Boolean`: `true yes on 1 y` / `false no off 0 n`, exactly.
pub fn boolean(env: Lookup, name: &str) -> Result<Option<bool>, ConfigError> {
    match string(env, name).as_deref() {
        None => Ok(None),
        Some("true" | "yes" | "on" | "1" | "y") => Ok(Some(true)),
        Some("false" | "no" | "off" | "0" | "n") => Ok(Some(false)),
        Some(other) => Err(ConfigError(format!(
            "{name}: expected a boolean, got {other:?}"
        ))),
    }
}

/// Effect's number syntax: `[+-]digits[.digits][e[+-]digits]`.
fn number(text: &str) -> Option<f64> {
    let bytes = text.as_bytes();
    let mut at = usize::from(matches!(bytes.first(), Some(b'+' | b'-')));
    let digits = |at: &mut usize| {
        let start = *at;
        while bytes.get(*at).is_some_and(u8::is_ascii_digit) {
            *at += 1;
        }
        *at > start
    };
    if !digits(&mut at) {
        return None;
    }
    if bytes.get(at) == Some(&b'.') {
        at += 1;
        if !digits(&mut at) {
            return None;
        }
    }
    if matches!(bytes.get(at), Some(b'e' | b'E')) {
        at += 1;
        if matches!(bytes.get(at), Some(b'+' | b'-')) {
            at += 1;
        }
        if !digits(&mut at) {
            return None;
        }
    }
    (at == bytes.len())
        .then(|| text.parse::<f64>().ok())
        .flatten()
}

/// A safe integer, as `Schema.Int` accepts it.
pub fn safe_integer(value: f64) -> Option<i64> {
    (value.is_finite() && value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_991.0)
        .then_some(value as i64)
}

/// `Config.Int`.
pub fn int(env: Lookup, name: &str) -> Result<Option<i64>, ConfigError> {
    match string(env, name) {
        None => Ok(None),
        Some(raw) => number(&raw)
            .and_then(safe_integer)
            .map(Some)
            .ok_or_else(|| ConfigError(format!("{name}: expected an integer, got {raw:?}"))),
    }
}

/// `Config.Port`: an integer from 1 to 65535.
pub fn port(env: Lookup, name: &str) -> Result<Option<u16>, ConfigError> {
    match int(env, name)? {
        None => Ok(None),
        Some(value) if (1..=65_535).contains(&value) => Ok(Some(value as u16)),
        Some(value) => Err(ConfigError(format!("{name}: {value} is not a port"))),
    }
}

pub const LOG_LEVELS: [&str; 8] = [
    "All", "Fatal", "Error", "Warn", "Info", "Debug", "Trace", "None",
];

/// `Config.LogLevel`.
pub fn log_level(env: Lookup, name: &str) -> Result<Option<String>, ConfigError> {
    match string(env, name) {
        None => Ok(None),
        Some(raw) if LOG_LEVELS.contains(&raw.as_str()) => Ok(Some(raw)),
        Some(raw) => Err(ConfigError(format!("{name}: {raw:?} is not a log level"))),
    }
}

/// `Config.URL`: the WHATWG serialization.
pub fn url(env: Lookup, name: &str) -> Result<Option<String>, ConfigError> {
    match string(env, name) {
        None => Ok(None),
        Some(raw) => url::Url::parse(&raw)
            .map(|url| Some(url.to_string()))
            .map_err(|_| ConfigError(format!("{name}: {raw:?} is not a URL"))),
    }
}

/// `decodeURIComponent`: None where JS throws.
pub fn decode_uri_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let hex = text.get(at + 1..at + 3)?;
            out.push(
                u8::from_str_radix(hex, 16)
                    .ok()
                    .filter(|_| hex.bytes().all(|b| b.is_ascii_hexdigit()))?,
            );
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// A JS object built by assignment: a key keeps its first place, and array-index keys list
/// first in ascending order, as `JSON.stringify` writes them.
#[derive(Default, Clone, Debug)]
pub struct JsObject(pub Vec<(String, Value)>);

impl JsObject {
    pub fn assign(&mut self, key: String, value: Value) {
        match self.0.iter_mut().find(|(existing, _)| *existing == key) {
            Some(slot) => slot.1 = value,
            None => self.0.push((key, value)),
        }
    }

    pub fn into_value(self) -> Value {
        let index = |key: &str| -> Option<u32> {
            let value: u32 = key.parse().ok()?;
            (value != u32::MAX && value.to_string() == key).then_some(value)
        };
        let mut indexed: Vec<(u32, String, Value)> = Vec::new();
        let mut named = Map::new();
        for (key, value) in self.0 {
            match index(&key) {
                Some(position) => indexed.push((position, key, value)),
                None => {
                    named.insert(key, value);
                }
            }
        }
        indexed.sort_by_key(|(position, _, _)| *position);
        let mut out = Map::new();
        for (_, key, value) in indexed {
            out.insert(key, value);
        }
        out.extend(named);
        Value::Object(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_like_effect() {
        for (text, expected) in [
            ("+5", Some(5)),
            ("1e3", Some(1000)),
            ("1.0", Some(1)),
            ("-0", Some(0)),
            ("00012", Some(12)),
            (".5", None),
            ("5.", None),
            ("1_0", None),
            ("0x10", None),
            (" 42", None),
            ("9007199254740993", None),
        ] {
            assert_eq!(number(text).and_then(safe_integer), expected, "{text}");
        }
    }

    #[test]
    fn uri_components() {
        assert_eq!(decode_uri_component("a%20b%C3%A9").as_deref(), Some("a bé"));
        assert_eq!(decode_uri_component("%E0%A4%A"), None);
        assert_eq!(decode_uri_component("%C3x%A9"), None);
        assert_eq!(decode_uri_component("%zz"), None);
    }
}
