//! The `observability` and `featureFlags` parts of `server.getConfig` (`ws.ts`
//! `loadServerConfig`), with the URL redaction and relay-tracing rules they use.

use serde_json::{Map, Value, json};

use crate::env::{JsObject, Lookup};

/// `UrlParams.redactUrl(url, [/^/])` (`redactConfiguredUrl`): userinfo and every query value.
pub fn redact_configured_url(url: &str) -> String {
    let url = if url.contains('@') {
        redact_userinfo(url)
    } else {
        url.to_owned()
    };
    let Some(query_start) = url.find('?') else {
        return url;
    };
    let hash_start = url.find('#');
    if hash_start.is_some_and(|hash| hash < query_start) {
        return url;
    }
    let query_end = hash_start.unwrap_or(url.len());
    let query = url[query_start + 1..query_end]
        .split('&')
        .map(|part| match part.find('=') {
            Some(index) => format!("{}REDACTED", &part[..=index]),
            None => part.to_owned(),
        })
        .collect::<Vec<_>>()
        .join("&");
    format!("{}{query}{}", &url[..=query_start], &url[query_end..])
}

/// Effect's `redactUserinfo`: offsets are UTF-16 in JS, but every character it skips or matches
/// is ASCII, so byte offsets of the same characters work.
fn redact_userinfo(url: &str) -> String {
    let mut normalized = String::new();
    let mut offsets = Vec::new();
    for (index, c) in url.char_indices() {
        let code = c as u32;
        if code == 9 || code == 10 || code == 13 || (normalized.is_empty() && code <= 32) {
            continue;
        }
        normalized.push(c);
        offsets.push(index);
    }
    let Some((start, special)) = authority_start(&normalized) else {
        return url.to_owned();
    };
    // `start` counts characters of `normalized`.
    let rest: Vec<char> = normalized.chars().skip(start).collect();
    let end = rest
        .iter()
        .position(|&c| c == '/' || c == '?' || c == '#' || (special && c == '\\'))
        .unwrap_or(rest.len());
    let Some(userinfo_end) = rest[..end].iter().rposition(|&c| c == '@') else {
        return url.to_owned();
    };
    let offset = |chars: usize| offsets.get(chars).copied().unwrap_or(url.len());
    format!(
        "{}REDACTED:REDACTED{}",
        &url[..offset(start)],
        &url[offset(start + userinfo_end)..]
    )
}

/// `/^(?:(https?|ftp|wss?):[/\\]*|[a-z][a-z\d+.-]*:\/\/|[/\\]{2,})/i`: the length in characters
/// and whether the authority is special (ends at a backslash too).
fn authority_start(text: &str) -> Option<(usize, bool)> {
    let chars: Vec<char> = text.chars().collect();
    let lower: String = text.to_ascii_lowercase();
    for scheme in ["https", "http", "ftp", "wss", "ws"] {
        if lower.starts_with(scheme) && chars.get(scheme.len()) == Some(&':') {
            let mut at = scheme.len() + 1;
            while matches!(chars.get(at), Some('/' | '\\')) {
                at += 1;
            }
            return Some((at, true));
        }
    }
    if chars.first().is_some_and(char::is_ascii_alphabetic) {
        let mut at = 1;
        while chars
            .get(at)
            .is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
        {
            at += 1;
        }
        if chars.get(at) == Some(&':')
            && chars.get(at + 1) == Some(&'/')
            && chars.get(at + 2) == Some(&'/')
        {
            // Special only when the match has no colon, which this branch always has.
            return Some((at + 3, false));
        }
    }
    let slashes = chars.iter().take_while(|c| matches!(c, '/' | '\\')).count();
    (slashes >= 2).then_some((slashes, true))
}

/// `LogLevel.isGreaterThanOrEqualTo(level, "Info")`.
fn at_least_info(level: &str) -> bool {
    matches!(level, "Info" | "Warn" | "Error" | "Fatal" | "None")
}

/// `ServerConfig.sampleRoutineSpans`.
pub fn sample_routine_spans(config: &Value) -> bool {
    config["traceTimingEnabled"] == true
        && at_least_info(config["traceMinLevel"].as_str().unwrap_or_default())
}

const T3CODE_TRUE: [&str; 5] = ["true", "yes", "on", "1", "y"];
const T3CODE_FALSE: [&str; 5] = ["false", "no", "off", "0", "n"];

fn yes_no(env: Lookup, name: &str, truthy: &[&str], falsy: &[&str]) -> Option<bool> {
    let value = crate::env::string(env, name)?;
    let value = t5_shell::js_trim(&value).to_lowercase();
    if truthy.contains(&value.as_str()) {
        Some(true)
    } else if falsy.contains(&value.as_str()) {
        Some(false)
    } else {
        None
    }
}

const CI_VARIABLES: [&str; 13] = [
    "CI",
    "GITHUB_ACTIONS",
    "GITLAB_CI",
    "CIRCLECI",
    "TRAVIS",
    "BUILDKITE",
    "JENKINS_URL",
    "TEAMCITY_VERSION",
    "TF_BUILD",
    "BITBUCKET_BUILD_NUMBER",
    "CODEBUILD_BUILD_ID",
    "DRONE",
    "APPVEYOR",
];

/// `isCiEnvironment`.
pub fn is_ci_environment(env: Lookup) -> bool {
    CI_VARIABLES.iter().any(|name| {
        env(name).is_some_and(|value| {
            let value = t5_shell::js_trim(&value).to_lowercase();
            !value.is_empty() && value != "false" && value != "0"
        })
    })
}

/// `isDoNotTrackSet`.
pub fn is_do_not_track_set(env: Lookup) -> bool {
    let value = env("DO_NOT_TRACK").map(|value| t5_shell::js_trim(&value).to_lowercase());
    T3CODE_TRUE.contains(&value.as_deref().unwrap_or(""))
}

/// `isRelayTracingEnabled`.
pub fn is_relay_tracing_enabled(env: Lookup) -> bool {
    let telemetry = yes_no(env, "T3CODE_TELEMETRY_ENABLED", &T3CODE_TRUE, &T3CODE_FALSE);
    let disabled = yes_no(env, "T3CODE_OTEL_SDK_DISABLED", &T3CODE_TRUE, &T3CODE_FALSE)
        .or_else(|| yes_no(env, "OTEL_SDK_DISABLED", &["true"], &["false"]))
        .unwrap_or(false);
    telemetry.unwrap_or_else(|| !is_ci_environment(env)) && !is_do_not_track_set(env) && !disabled
}

/// `RelayTracing.allowedFor(env, policy)`.
pub fn relay_tracing_allowed(env: Lookup, policy: Option<&Value>) -> bool {
    policy.is_none_or(|policy| policy["limits"]["telemetry"] != false)
        && env("T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING").as_deref() != Some("1")
        && is_relay_tracing_enabled(env)
}

/// `FeatureFlags.resolve(T3CODE_FEATURE_FLAGS)`: `{secretProviders, tanstackSource}`; one
/// unreadable flag turns every flag off.
pub fn feature_flags(list: Option<&str>) -> Value {
    let mut record = JsObject::default();
    for entry in list.unwrap_or_default().split(',') {
        let (name, value) = match entry.find('=') {
            Some(at) => (
                t5_shell::js_trim(&entry[..at]),
                t5_shell::js_trim(&entry[at + 1..]),
            ),
            None => (t5_shell::js_trim(entry), "true"),
        };
        if name.is_empty() {
            continue;
        }
        record.assign(name.to_owned(), json!(value));
    }
    let record = record.into_value();
    let boolean = |name: &str| -> Result<bool, ()> {
        match record.get(name).and_then(Value::as_str) {
            None => Ok(false),
            Some(value) if T3CODE_TRUE.contains(&value) => Ok(true),
            Some(value) if T3CODE_FALSE.contains(&value) => Ok(false),
            Some(_) => Err(()),
        }
    };
    match (boolean("secret_providers"), boolean("tanstack_source")) {
        (Ok(secret_providers), Ok(tanstack_source)) => {
            json!({ "secretProviders": secret_providers, "tanstackSource": tanstack_source })
        }
        _ => json!({ "secretProviders": false, "tanstackSource": false }),
    }
}

/// The `observability` object of `server.getConfig`, from the resolved server config.
pub fn observability(config: &Value, env: Lookup, policy: Option<&Value>) -> Value {
    let traces = config.get("otlpTracesUrl").and_then(Value::as_str);
    let mut out = Map::new();
    out.insert("logsDirectoryPath".into(), config["logsDir"].clone());
    out.insert("localTracingEnabled".into(), json!(true));
    out.insert(
        "browserTraceUpload".into(),
        json!({ "gzip": true, "sampleRoutineSpans": traces.is_none() && sample_routine_spans(config) }),
    );
    for name in ["Traces", "Metrics", "Logs"] {
        let url = config.get(format!("otlp{name}Url")).and_then(Value::as_str);
        if let Some(url) = url {
            out.insert(format!("otlp{name}Url"), json!(redact_configured_url(url)));
            for field in ["Source", "Variable"] {
                if let Some(value) = config.get(format!("otlp{name}{field}")) {
                    out.insert(format!("otlp{name}{field}"), value.clone());
                }
            }
        }
        out.insert(format!("otlp{name}Enabled"), json!(url.is_some()));
    }
    out.insert(
        "relayTracingAllowed".into(),
        json!(relay_tracing_allowed(env, policy)),
    );
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_like_effect() {
        for (input, expected) in [
            (
                "http://u:p@h/x?k=v&a",
                "http://REDACTED:REDACTED@h/x?k=REDACTED&a",
            ),
            ("https://h/p?key=1#f?x=2", "https://h/p?key=REDACTED#f?x=2"),
            ("https://h/p#f?x=2", "https://h/p#f?x=2"),
            ("custom://a@b/c", "custom://REDACTED:REDACTED@b/c"),
            ("http://h/a@b", "http://h/a@b"),
        ] {
            assert_eq!(redact_configured_url(input), expected, "{input}");
        }
    }

    #[test]
    fn feature_flag_lists() {
        assert_eq!(
            feature_flags(Some("tanstack_source")),
            json!({"secretProviders": false, "tanstackSource": true})
        );
        assert_eq!(
            feature_flags(Some("secret_providers=maybe,tanstack_source")),
            json!({"secretProviders": false, "tanstackSource": false})
        );
    }
}
