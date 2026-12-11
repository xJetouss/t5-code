//! The OpenTelemetry environment (`packages/shared/src/otelEnvironment.ts`): the standard
//! `OTEL_*` variables read with T5's warnings, and which endpoint each signal exports to.

use serde_json::{Value, json};

use crate::env::{JsObject, Lookup, decode_uri_component, string};

/// One parsed variable: its value, or the warning that says why it was ignored.
#[derive(Clone, Debug)]
struct Setting<A> {
    value: Option<A>,
    warning: Option<String>,
}

impl<A> Setting<A> {
    const fn unset() -> Self {
        Self {
            value: None,
            warning: None,
        }
    }

    const fn claimed(&self) -> bool {
        self.value.is_some() || self.warning.is_some()
    }
}

/// JS `String.prototype.trim`.
fn trim(text: &str) -> &str {
    t5_shell::js_trim(text)
}

fn blank_as_unset(value: Option<String>) -> Option<String> {
    value
        .map(|value| trim(&value).to_owned())
        .filter(|value| !value.is_empty())
}

/// `flag`: a yes/no variable that warns instead of failing.
fn flag(
    env: Lookup,
    name: &str,
    truthy: &[&str],
    falsy: &[&str],
    invalid: &dyn Fn(&str) -> String,
) -> Setting<bool> {
    let Some(raw) = string(env, name) else {
        return Setting::unset();
    };
    let normalized = trim(&raw).to_lowercase();
    if truthy.contains(&normalized.as_str()) {
        return Setting {
            value: Some(true),
            warning: None,
        };
    }
    if falsy.contains(&normalized.as_str()) {
        return Setting {
            value: Some(false),
            warning: None,
        };
    }
    let value = trim(&raw);
    Setting {
        value: None,
        warning: (!value.is_empty()).then(|| invalid(value)),
    }
}

const T3CODE_TRUE: [&str; 5] = ["true", "yes", "on", "1", "y"];
const T3CODE_FALSE: [&str; 5] = ["false", "no", "off", "0", "n"];
const RESOURCE_ATTRIBUTES: &str = "OTEL_RESOURCE_ATTRIBUTES";
const NOT_EXPORTED: &str = "so the signals it configures are not exported";

/// `Config.Record(StringFromUriComponent, StringFromUriComponent, …)` over `k=v,k=v`.
fn resource_attributes(env: Lookup) -> Setting<Value> {
    let Some(raw) = string(env, RESOURCE_ATTRIBUTES) else {
        return Setting {
            value: Some(json!({})),
            warning: None,
        };
    };
    let mut record = JsObject::default();
    for pair in raw.split(',') {
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        if key.is_empty() || value.is_empty() {
            continue;
        }
        let (Some(key), Some(value)) = (decode_uri_component(key), decode_uri_component(value))
        else {
            return Setting {
                value: Some(json!({})),
                warning: Some(format!(
                    "{RESOURCE_ATTRIBUTES} is not a list of percent-encoded key=value pairs and was ignored"
                )),
            };
        };
        record.assign(key, json!(value));
    }
    Setting {
        value: Some(record.into_value()),
        warning: None,
    }
}

/// `readOrWarn`.
fn read_or_warn<A>(
    env: Lookup,
    name: &str,
    parse: &dyn Fn(&str) -> Option<A>,
    warning: String,
) -> Setting<A> {
    match blank_as_unset(string(env, name)) {
        None => Setting::unset(),
        Some(raw) => match parse(&raw) {
            Some(value) => Setting {
                value: Some(value),
                warning: None,
            },
            None => Setting {
                value: None,
                warning: Some(warning),
            },
        },
    }
}

fn parse_http_url(raw: &str) -> Option<url::Url> {
    url::Url::parse(raw)
        .ok()
        .filter(|url| matches!(url.scheme(), "http" | "https"))
}

/// `OtlpHeadersFromString`: `key=value` pairs with percent-encoded values.
pub fn parse_headers(input: &str) -> Option<Value> {
    let mut headers = JsObject::default();
    for pair in input.split(',') {
        if trim(pair).is_empty() {
            continue;
        }
        let (key, value) = match pair.find('=') {
            Some(at) => (trim(&pair[..at]), &pair[at + 1..]),
            None => ("", ""),
        };
        if key.is_empty() {
            return None;
        }
        headers.assign(key.to_owned(), json!(decode_uri_component(trim(value))?));
    }
    Some(headers.into_value())
}

#[derive(Clone, Debug)]
struct Settings {
    endpoint: Setting<url::Url>,
    protocol: Setting<String>,
    headers: Setting<Value>,
}

fn settings(env: Lookup, prefix: &str) -> Settings {
    let endpoint = format!("{prefix}ENDPOINT");
    let protocol = format!("{prefix}PROTOCOL");
    let headers = format!("{prefix}HEADERS");
    Settings {
        endpoint: read_or_warn(
            env,
            &endpoint,
            &parse_http_url,
            format!("{endpoint} is not an http or https URL, {NOT_EXPORTED}"),
        ),
        protocol: read_or_warn(
            env,
            &protocol,
            &|raw| {
                let lower = raw.to_lowercase();
                matches!(lower.as_str(), "http/json" | "http/protobuf").then_some(lower)
            },
            format!("{protocol} is not http/protobuf or http/json, {NOT_EXPORTED}"),
        ),
        headers: read_or_warn(
            env,
            &headers,
            &parse_headers,
            format!(
                "{headers} is not a list of key=value pairs with percent-encoded values, {NOT_EXPORTED}"
            ),
        ),
    }
}

/// `exporter`: `otlp` wins over `none`; anything else is named in a warning.
fn exporter(env: Lookup, name: &str) -> Setting<String> {
    let raw = string(env, name).unwrap_or_default();
    let entries: Vec<String> = raw
        .split(',')
        .map(|entry| trim(entry).to_lowercase())
        .filter(|entry| !entry.is_empty())
        .collect();
    let mut ignored: Vec<&str> = Vec::new();
    for entry in &entries {
        if entry != "otlp" && entry != "none" && !ignored.contains(&entry.as_str()) {
            ignored.push(entry);
        }
    }
    let value = if entries.iter().any(|entry| entry == "otlp") {
        Some("otlp".to_owned())
    } else if entries.iter().any(|entry| entry == "none") {
        Some("none".to_owned())
    } else {
        None
    };
    let warning = (!ignored.is_empty()).then(|| {
        format!(
            "{name} names {}, which T5 Code does not export to, so {} ignored",
            ignored.join(", "),
            if ignored.len() == 1 {
                "it was"
            } else {
                "they were"
            }
        )
    });
    Setting { value, warning }
}

/// A resolved signal and the warnings of the variables it used.
struct Resolved {
    signal: Value,
    warnings: Vec<Option<String>>,
}

fn endpoint_signal(name: &str, own: &Settings, generic: &Settings) -> Resolved {
    let own_endpoint = own.endpoint.claimed();
    let endpoint = if own_endpoint {
        &own.endpoint
    } else {
        &generic.endpoint
    };
    let Some(url) = &endpoint.value else {
        return Resolved {
            signal: json!({ "_tag": if endpoint.warning.is_none() { "Unset" } else { "Off" } }),
            warnings: vec![endpoint.warning.clone()],
        };
    };
    let protocol = if own.protocol.claimed() {
        &own.protocol
    } else {
        &generic.protocol
    };
    let headers = if own.headers.claimed() {
        &own.headers
    } else {
        &generic.headers
    };
    let warnings = vec![
        endpoint.warning.clone(),
        protocol.warning.clone(),
        headers.warning.clone(),
    ];
    if protocol.warning.is_some() || headers.warning.is_some() {
        return Resolved {
            signal: json!({ "_tag": "Off" }),
            warnings,
        };
    }
    let url = if own_endpoint {
        url.to_string()
    } else {
        // `withSignalPath`: the signal's path after the base path, keeping the query.
        let mut url = url.clone();
        let path = url.path().to_owned();
        let slash = if path.ends_with('/') { "" } else { "/" };
        url.set_path(&format!("{path}{slash}v1/{}", name.to_lowercase()));
        url.to_string()
    };
    // `Data.taggedEnum` writes the fields first and `_tag` last.
    let mut signal = json!({
        "url": url,
        "variable": if own_endpoint {
            format!("OTEL_EXPORTER_OTLP_{name}_ENDPOINT")
        } else {
            "OTEL_EXPORTER_OTLP_ENDPOINT".to_owned()
        },
        "protocol": protocol.value.clone().unwrap_or_else(|| "http/protobuf".into()),
    });
    if let Some(headers) = &headers.value {
        signal["headers"] = headers.clone();
    }
    signal["_tag"] = json!("Export");
    Resolved { signal, warnings }
}

fn signal(name: &str, exporter: &Setting<String>, own: &Settings, generic: &Settings) -> Resolved {
    if exporter.value.as_deref() == Some("none") {
        return Resolved {
            signal: json!({ "_tag": "Off" }),
            warnings: vec![exporter.warning.clone()],
        };
    }
    let resolved = endpoint_signal(name, own, generic);
    let mut warnings = vec![exporter.warning.clone()];
    warnings.extend(resolved.warnings);
    Resolved {
        signal: resolved.signal,
        warnings,
    }
}

fn sdk_flags(env: Lookup) -> (Setting<bool>, Setting<bool>) {
    let t3 = flag(
        env,
        "T3CODE_OTEL_SDK_DISABLED",
        &T3CODE_TRUE,
        &T3CODE_FALSE,
        &|value| format!("T3CODE_OTEL_SDK_DISABLED={value} is not a yes or a no and was ignored"),
    );
    let spec = flag(env, "OTEL_SDK_DISABLED", &["true"], &["false"], &|value| {
        format!(
            "OTEL_SDK_DISABLED={value} was read as false; the OpenTelemetry specification recognizes only the string true, so use OTEL_SDK_DISABLED=true or T3CODE_OTEL_SDK_DISABLED to say it any other way"
        )
    });
    (t3, spec)
}

/// `OtelEnvironment.load`: `{disabled, warnings, resourceAttributes, traces, metrics, logs}`.
pub fn load(env: Lookup) -> Value {
    let (t3, spec) = sdk_flags(env);
    let resource = resource_attributes(env);
    let generic = settings(env, "OTEL_EXPORTER_OTLP_");
    let own = [
        (
            "TRACES",
            settings(env, "OTEL_EXPORTER_OTLP_TRACES_"),
            exporter(env, "OTEL_TRACES_EXPORTER"),
        ),
        (
            "METRICS",
            settings(env, "OTEL_EXPORTER_OTLP_METRICS_"),
            exporter(env, "OTEL_METRICS_EXPORTER"),
        ),
        (
            "LOGS",
            settings(env, "OTEL_EXPORTER_OTLP_LOGS_"),
            exporter(env, "OTEL_LOGS_EXPORTER"),
        ),
    ];
    let disabled = t3.value.or(spec.value).unwrap_or(false);
    let resolved: Vec<Resolved> = if disabled {
        Vec::new()
    } else {
        own.iter()
            .map(|(name, settings, exporter)| signal(name, exporter, settings, &generic))
            .collect()
    };
    // `new Set(used)`: a variable that two signals used warns once. Identity is per variable,
    // and only the generic settings and the exporters can be shared, which repeat their text.
    let mut warnings: Vec<String> = [
        t3.warning.clone(),
        spec.warning.clone(),
        resource.warning.clone(),
    ]
    .into_iter()
    .flatten()
    .collect();
    let mut seen_generic: Vec<String> = Vec::new();
    for resolved in &resolved {
        for warning in resolved.warnings.iter().flatten() {
            let shared = warning.starts_with("OTEL_EXPORTER_OTLP_ENDPOINT ")
                || warning.starts_with("OTEL_EXPORTER_OTLP_PROTOCOL ")
                || warning.starts_with("OTEL_EXPORTER_OTLP_HEADERS ");
            if shared {
                if seen_generic.contains(warning) {
                    continue;
                }
                seen_generic.push(warning.clone());
            }
            warnings.push(warning.clone());
        }
    }
    if disabled {
        warnings.push(if t3.value == Some(true) {
            "T3CODE_OTEL_SDK_DISABLED is set, so no telemetry is exported, whatever configured it".into()
        } else {
            "OTEL_SDK_DISABLED is set, so no telemetry is exported, whatever configured it; set T3CODE_OTEL_SDK_DISABLED=false to export anyway".into()
        });
    }
    let signal_of = |index: usize| {
        resolved.get(index).map_or_else(
            || json!({ "_tag": "Unset" }),
            |resolved| resolved.signal.clone(),
        )
    };
    json!({
        "disabled": disabled,
        "warnings": warnings,
        "resourceAttributes": resource.value.unwrap_or_else(|| json!({})),
        "traces": signal_of(0),
        "metrics": signal_of(1),
        "logs": signal_of(2),
    })
}

/// `resolveSignalEndpoint`: `{url, export, source, variable?}` or None.
pub fn resolve_signal_endpoint(
    otel: &Value,
    signal: &str,
    t3_url: Option<&str>,
    export: &Value,
    bootstrap_url: Option<&str>,
    settings_url: Option<&str>,
) -> Option<Value> {
    if otel["disabled"] == true {
        return None;
    }
    if let Some(url) = blank_as_unset(t3_url.map(str::to_owned)) {
        return Some(json!({
            "url": url,
            "export": export,
            "source": "environment",
            "variable": format!("T3CODE_OTLP_{}_URL", signal.to_uppercase()),
        }));
    }
    let own = &otel[signal];
    match own["_tag"].as_str() {
        Some("Export") => {
            let mut signal_export = json!({ "protocol": own["protocol"] });
            if own.get("headers").is_some() {
                signal_export["headers"] = own["headers"].clone();
            }
            signal_export["exportIntervalMs"] = export["exportIntervalMs"].clone();
            Some(json!({
                "url": own["url"],
                "export": signal_export,
                "source": "environment",
                "variable": own["variable"],
            }))
        }
        Some("Off") => None,
        _ => {
            let settings_url = blank_as_unset(settings_url.map(str::to_owned));
            let url = blank_as_unset(bootstrap_url.map(str::to_owned))
                .or_else(|| settings_url.clone())?;
            if Some(&url) != settings_url.as_ref() {
                return Some(json!({ "url": url, "export": export, "source": "bootstrap" }));
            }
            let mut without_headers = export.clone();
            if let Some(object) = without_headers.as_object_mut() {
                object.remove("headers");
            }
            Some(json!({ "url": url, "export": without_headers, "source": "settings" }))
        }
    }
}
