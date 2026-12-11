//! `keybindings.json` as `server.getConfig` reports it (`apps/server/src/keybindings.ts` and
//! `packages/shared/src/keybindings.ts`): the user's rules, checked one by one, compiled, and
//! merged over the default rules; every rule that does not fit becomes an issue with Effect's own
//! message.

use std::path::Path;
use std::sync::LazyLock;

use serde_json::{Map, Value, json};

struct Limits {
    static_commands: Vec<String>,
    max_count: usize,
    max_when_depth: usize,
    max_value_length: usize,
    max_when_length: usize,
    max_script_id_length: usize,
    defaults: Vec<Value>,
}

static LIMITS: LazyLock<Limits> = LazyLock::new(|| {
    let table = &crate::TABLES.raw["keybindings"];
    let number = |key: &str| table[key].as_u64().unwrap_or_default() as usize;
    Limits {
        static_commands: table["staticCommands"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|command| command.as_str().map(str::to_owned))
            .collect(),
        max_count: number("maxCount"),
        max_when_depth: number("maxWhenDepth"),
        max_value_length: number("maxValueLength"),
        max_when_length: number("maxWhenLength"),
        max_script_id_length: number("maxScriptIdLength"),
        defaults: table["defaults"].as_array().cloned().unwrap_or_default(),
    }
});

/// `DEFAULT_RESOLVED_KEYBINDINGS`.
static DEFAULT_RESOLVED: LazyLock<Vec<Value>> = LazyLock::new(|| {
    let rules: Vec<Rule> = LIMITS
        .defaults
        .iter()
        .filter_map(|rule| {
            Some(Rule {
                key: rule["key"].as_str()?.to_owned(),
                command: rule["command"].as_str()?.to_owned(),
                when: rule["when"].as_str().map(str::to_owned),
            })
        })
        .collect();
    compile_config(&rules)
});

/// `KeybindingRule`, decoded.
#[derive(Clone, Debug)]
pub struct Rule {
    pub key: String,
    pub command: String,
    pub when: Option<String>,
}

const fn is_js_space(c: char) -> bool {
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

fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn schema_error(message: &str, key: Option<&str>) -> String {
    match key {
        Some(key) => format!("SchemaError: {message}\n  at [\"{key}\"]"),
        None => format!("SchemaError: {message}"),
    }
}

/// `TrimmedString.check(isMinLength(1), isMaxLength(max))`.
fn trimmed_value(value: &Value, key: &str, max: usize) -> Result<String, String> {
    let Some(text) = value.as_str() else {
        return Err(schema_error("Expected string", Some(key)));
    };
    let text = js_trim(text);
    let length = utf16_len(text);
    if length < 1 {
        return Err(schema_error(
            "Expected a value with a length of at least 1",
            Some(key),
        ));
    }
    if length > max {
        return Err(schema_error(
            &format!("Expected a value with a length of at most {max}"),
            Some(key),
        ));
    }
    Ok(text.to_owned())
}

/// `script.<id>.run`, the id `^[a-z0-9][a-z0-9-]*$` and at most 24 long.
fn is_script_command(command: &str) -> bool {
    let Some(id) = command
        .strip_prefix("script.")
        .and_then(|rest| rest.strip_suffix(".run"))
    else {
        return false;
    };
    let mut bytes = id.bytes();
    bytes
        .next()
        .is_some_and(|first| first.is_ascii_lowercase() || first.is_ascii_digit())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && utf16_len(id) <= LIMITS.max_script_id_length
}

/// Decodes one entry as `KeybindingRule`; the error is Effect's `Cause.pretty` of the failure.
pub fn decode_rule(value: &Value) -> Result<Rule, String> {
    let Some(object) = value.as_object() else {
        return Err(schema_error("Expected object", None));
    };
    let Some(key) = object.get("key") else {
        return Err(schema_error("Missing key", Some("key")));
    };
    let key = trimmed_value(key, "key", LIMITS.max_value_length)?;
    let Some(command) = object.get("command") else {
        return Err(schema_error("Missing key", Some("command")));
    };
    let literals = LIMITS
        .static_commands
        .iter()
        .map(|command| format!("\"{command}\""))
        .collect::<Vec<_>>()
        .join(" | ");
    let command = match command.as_str() {
        None => {
            return Err(schema_error(
                &format!("Expected {literals} | string"),
                Some("command"),
            ));
        }
        Some(text) if LIMITS.static_commands.iter().any(|known| known == text) => text.to_owned(),
        Some(text) if is_script_command(text) => text.to_owned(),
        Some(_) => {
            return Err(format!(
                "{}\nExpected a string matching template literal parts\n  at [\"command\"]",
                schema_error(&format!("Expected {literals}"), Some("command"))
            ));
        }
    };
    let when = match object.get("when") {
        None => None,
        Some(Value::String(_)) => Some(trimmed_value(
            &object["when"],
            "when",
            LIMITS.max_when_length,
        )?),
        Some(_) => return Err(schema_error("Expected string | undefined", Some("when"))),
    };
    Ok(Rule { key, command, when })
}

/// `parseKeybindingShortcut`.
pub fn parse_shortcut(value: &str) -> Option<Value> {
    let lower = value.to_lowercase();
    let mut tokens: Vec<&str> = lower.split('+').map(js_trim).collect();
    let mut trailing_empty = 0;
    while tokens.last() == Some(&"") {
        trailing_empty += 1;
        tokens.pop();
    }
    if trailing_empty == 2 {
        tokens.push("+");
    } else if trailing_empty != 0 {
        return None;
    }
    if tokens.is_empty() || tokens.iter().any(|token| token.is_empty()) {
        return None;
    }
    let (mut meta, mut ctrl, mut shift, mut alt, mut modifier) =
        (false, false, false, false, false);
    let mut key: Option<&str> = None;
    for token in tokens {
        match token {
            "cmd" | "meta" => meta = true,
            "ctrl" | "control" => ctrl = true,
            "shift" => shift = true,
            "alt" | "option" => alt = true,
            "mod" => modifier = true,
            _ => {
                if key.is_some() || token.chars().any(is_js_space) {
                    return None;
                }
                key = Some(match token {
                    "space" => " ",
                    "esc" => "escape",
                    other => other,
                });
            }
        }
    }
    Some(json!({
        "key": key?,
        "metaKey": meta,
        "ctrlKey": ctrl,
        "shiftKey": shift,
        "altKey": alt,
        "modKey": modifier,
    }))
}

#[derive(Clone, Debug, PartialEq)]
enum Token {
    Identifier(String),
    Not,
    And,
    Or,
    Open,
    Close,
}

fn tokenize_when(expression: &str) -> Option<Vec<Token>> {
    let mut tokens = Vec::new();
    let mut rest = expression;
    while let Some(current) = rest.chars().next() {
        if is_js_space(current) {
            rest = &rest[current.len_utf8()..];
        } else if let Some(after) = rest.strip_prefix("&&") {
            tokens.push(Token::And);
            rest = after;
        } else if let Some(after) = rest.strip_prefix("||") {
            tokens.push(Token::Or);
            rest = after;
        } else if let Some(after) = rest.strip_prefix('!') {
            tokens.push(Token::Not);
            rest = after;
        } else if let Some(after) = rest.strip_prefix('(') {
            tokens.push(Token::Open);
            rest = after;
        } else if let Some(after) = rest.strip_prefix(')') {
            tokens.push(Token::Close);
            rest = after;
        } else if current.is_ascii_alphabetic() || current == '_' {
            let length = rest
                .bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
                .count();
            tokens.push(Token::Identifier(rest[..length].to_owned()));
            rest = &rest[length..];
        } else {
            return None;
        }
    }
    Some(tokens)
}

struct WhenParser {
    tokens: Vec<Token>,
    index: usize,
    max_depth: usize,
}

impl WhenParser {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.index)
    }

    fn primary(&mut self, depth: usize) -> Option<Value> {
        if depth > self.max_depth {
            return None;
        }
        match self.peek()?.clone() {
            Token::Identifier(name) => {
                self.index += 1;
                Some(json!({"type": "identifier", "name": name}))
            }
            Token::Open => {
                self.index += 1;
                let node = self.or(depth + 1)?;
                if self.peek() != Some(&Token::Close) {
                    return None;
                }
                self.index += 1;
                Some(node)
            }
            _ => None,
        }
    }

    fn unary(&mut self, depth: usize) -> Option<Value> {
        let mut nots = 0;
        while self.peek() == Some(&Token::Not) {
            self.index += 1;
            nots += 1;
            if nots > self.max_depth {
                return None;
            }
        }
        let mut node = self.primary(depth)?;
        for _ in 0..nots {
            node = json!({"type": "not", "node": node});
        }
        Some(node)
    }

    fn and(&mut self, depth: usize) -> Option<Value> {
        let mut left = self.unary(depth)?;
        while self.peek() == Some(&Token::And) {
            self.index += 1;
            let right = self.unary(depth)?;
            left = json!({"type": "and", "left": left, "right": right});
        }
        Some(left)
    }

    fn or(&mut self, depth: usize) -> Option<Value> {
        let mut left = self.and(depth)?;
        while self.peek() == Some(&Token::Or) {
            self.index += 1;
            let right = self.and(depth)?;
            left = json!({"type": "or", "left": left, "right": right});
        }
        Some(left)
    }
}

/// `parseKeybindingWhenExpression`.
pub fn parse_when(expression: &str) -> Option<Value> {
    let tokens = tokenize_when(expression)?;
    if tokens.is_empty() {
        return None;
    }
    let mut parser = WhenParser {
        tokens,
        index: 0,
        max_depth: LIMITS.max_when_depth,
    };
    let ast = parser.or(0)?;
    (parser.index == parser.tokens.len()).then_some(ast)
}

/// `compileResolvedKeybindingRule`.
pub fn compile_rule(rule: &Rule) -> Option<Value> {
    let shortcut = parse_shortcut(&rule.key)?;
    let mut out = Map::new();
    out.insert("command".into(), json!(rule.command));
    out.insert("shortcut".into(), shortcut);
    if let Some(when) = &rule.when {
        out.insert("whenAst".into(), parse_when(when)?);
    }
    Some(Value::Object(out))
}

fn last(mut items: Vec<Value>, count: usize) -> Vec<Value> {
    if items.len() > count {
        items.drain(..items.len() - count);
    }
    items
}

/// `compileResolvedKeybindingsConfig`.
pub fn compile_config(rules: &[Rule]) -> Vec<Value> {
    last(
        rules.iter().filter_map(compile_rule).collect(),
        LIMITS.max_count,
    )
}

/// `mergeWithDefaultKeybindings`.
pub fn merge_with_defaults(custom: Vec<Value>) -> Vec<Value> {
    if custom.is_empty() {
        return DEFAULT_RESOLVED.clone();
    }
    let overridden: Vec<&Value> = custom.iter().map(|binding| &binding["command"]).collect();
    let mut merged: Vec<Value> = DEFAULT_RESOLVED
        .iter()
        .filter(|binding| !overridden.contains(&&binding["command"]))
        .cloned()
        .collect();
    merged.extend(custom);
    last(merged, LIMITS.max_count)
}

fn trim_issue(message: &str) -> String {
    let trimmed = js_trim(message);
    if trimmed.is_empty() {
        "Invalid keybindings configuration.".into()
    } else {
        trimmed.to_owned()
    }
}

/// The rules and issues of a keybindings file's text (`loadRuntimeCustomKeybindingsConfig`
/// merged over the defaults).
pub fn config_state_from_text(raw: &str) -> Value {
    let entries = match crate::parse_lenient_json(raw) {
        Ok(Value::Array(entries)) => entries,
        Ok(_) => {
            return json!({
                "keybindings": merge_with_defaults(Vec::new()),
                "issues": [{
                    "kind": "keybindings.malformed-config",
                    "message": trim_issue("expected JSON array (SchemaError: Expected array)"),
                }],
            });
        }
        Err(_) => {
            return json!({
                "keybindings": merge_with_defaults(Vec::new()),
                "issues": [{
                    "kind": "keybindings.malformed-config",
                    "message": trim_issue(
                        "expected JSON array (SchemaError: Expected a valid JSON string)"
                    ),
                }],
            });
        }
    };
    let mut rules = Vec::new();
    let mut issues = Vec::new();
    for (index, entry) in entries.iter().enumerate() {
        let rule = decode_rule(entry).and_then(|rule| match compile_rule(&rule) {
            Some(_) => Ok(rule),
            None => Err(schema_error("Invalid keybinding rule", None)),
        });
        match rule {
            Ok(rule) => rules.push(rule),
            Err(detail) => issues.push(json!({
                "kind": "keybindings.invalid-entry",
                "index": index,
                "message": trim_issue(&detail),
            })),
        }
    }
    json!({
        "keybindings": merge_with_defaults(compile_config(&rules)),
        "issues": issues,
    })
}

/// `Keybindings.loadConfigState`: the file's state, the defaults when there is no file.
pub fn load_config_state(path: &Path) -> Result<Value, String> {
    if !path.exists() {
        return Ok(json!({ "keybindings": merge_with_defaults(Vec::new()), "issues": [] }));
    }
    let raw = std::fs::read(path).map_err(|_| "failed to read keybindings config".to_owned())?;
    Ok(config_state_from_text(&String::from_utf8_lossy(&raw)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shortcuts_parse_like_node() {
        assert_eq!(parse_shortcut("mod+shift+k").unwrap()["key"], "k");
        assert_eq!(parse_shortcut("ctrl++").unwrap()["key"], "+");
        assert_eq!(parse_shortcut("space").unwrap()["key"], " ");
        assert!(parse_shortcut("a+b").is_none());
        assert!(parse_shortcut("ctrl+").is_none());
    }

    #[test]
    fn when_expressions_parse_like_node() {
        let ast = parse_when("a && !(b || c)").unwrap();
        assert_eq!(ast["type"], "and");
        assert_eq!(ast["right"]["type"], "not");
        assert!(parse_when("a &&").is_none());
        assert!(parse_when("ä").is_none());
    }

    #[test]
    fn no_file_gives_the_defaults() {
        let state = config_state_from_text("[]");
        assert_eq!(
            state["keybindings"].as_array().unwrap().len(),
            DEFAULT_RESOLVED.len()
        );
    }
}
