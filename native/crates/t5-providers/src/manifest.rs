//! The model manifest (`apps/server/src/provider/ModelManifest.ts`): which models each driver
//! offers, their profiles, and which CLI versions work with this T5 release. Bundled with the
//! server; a newer copy fetched by Node lives in `<stateDir>/model-manifest.json`.
//!
//! Validation follows Node's schemas: values are trimmed where Node trims, keys Node does not
//! know are dropped, and a manifest that breaks any rule is rejected whole (the bundled one is
//! used instead).

use std::path::Path;
use std::sync::LazyLock;

use serde_json::{Map, Value, json};

use crate::semver;

static BUNDLED_JSON: &str =
    include_str!("../../../../apps/server/src/provider/model-manifest.json");
static SERVER_PACKAGE: &str = include_str!("../../../../apps/server/package.json");

static MODEL_CAPABILITIES: LazyLock<t5_schema::Schema> = LazyLock::new(|| {
    t5_schema::Schema::named("ModelCapabilities").expect("shapes.json exports ModelCapabilities")
});

/// The manifest built into this server, decoded.
pub static BUNDLED: LazyLock<Value> = LazyLock::new(|| {
    let raw: Value = serde_json::from_str(BUNDLED_JSON).expect("model-manifest.json is JSON");
    decode(&raw).expect("the bundled model manifest is valid")
});

/// The server's own version (`apps/server/package.json`), which policies are chosen by.
pub static T3_CODE_VERSION: LazyLock<String> = LazyLock::new(|| {
    serde_json::from_str::<Value>(SERVER_PACKAGE)
        .ok()
        .and_then(|package| package["version"].as_str().map(str::to_owned))
        .unwrap_or_default()
});

const NEW_BADGE_MS: f64 = 7.0 * 24.0 * 60.0 * 60.0 * 1000.0;

/// `TrimmedNonEmptyString`.
fn trimmed(value: &Value) -> Option<String> {
    let text = crate::js_trim(value.as_str()?);
    (!text.is_empty()).then(|| text.to_owned())
}

/// `^\d+\.\d+\.\d+$`.
fn is_stable(value: &str) -> bool {
    let parts: Vec<&str> = value.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

/// `^(?:\^|>=|>|<=|<|=)?v?\d+(?:\.\d+){0,2}$`.
fn is_range_token(token: &str) -> bool {
    let rest = [">=", "<=", "^", ">", "<", "="]
        .iter()
        .find_map(|op| token.strip_prefix(op))
        .unwrap_or(token);
    let rest = rest.strip_prefix('v').unwrap_or(rest);
    let parts: Vec<&str> = rest.split('.').collect();
    (1..=3).contains(&parts.len())
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

/// `VersionRange`: groups split on `||`, each a list of tokens split on whitespace.
fn version_range(value: &Value) -> Option<String> {
    let text = trimmed(value)?;
    // `group.trim().split(/\s+/)`: runs of spaces split once; an empty group is one empty token.
    text.split("||")
        .all(|group| {
            let group = crate::js_trim(group);
            group.is_empty().then(|| false).unwrap_or_else(|| {
                group
                    .split(crate::js_space)
                    .filter(|t| !t.is_empty())
                    .all(is_range_token)
            })
        })
        .then_some(text)
}

/// A JavaScript `u` regex as Rust's engine reads it; None when it does not compile.
fn compile_pattern(pattern: &str) -> Option<regex::Regex> {
    regex::Regex::new(pattern).ok()
}

fn decode_policy(value: &Value) -> Option<Value> {
    let object = value.as_object()?;
    let mut out = Map::new();
    out.insert(
        "driver".into(),
        Value::String(trimmed(object.get("driver")?)?),
    );
    out.insert(
        "t3CodeRange".into(),
        Value::String(version_range(object.get("t3CodeRange")?)?),
    );
    if let Some(pattern) = object.get("versionPattern") {
        let pattern = trimmed(pattern)?;
        compile_pattern(&pattern)?;
        out.insert("versionPattern".into(), Value::String(pattern));
    }
    if let Some(range) = object.get("recommendedRange") {
        out.insert(
            "recommendedRange".into(),
            Value::String(version_range(range)?),
        );
    }
    if let Some(version) = object.get("recommendedVersion") {
        let version = trimmed(version)?;
        if !is_stable(&version) {
            return None;
        }
        out.insert("recommendedVersion".into(), Value::String(version));
    }
    let mut ranges = Vec::new();
    for entry in object.get("ranges")?.as_array()? {
        let entry = entry.as_object()?;
        let range = version_range(entry.get("range")?)?;
        let status = entry.get("status")?.as_str()?;
        if !["unknown", "supported", "graceful", "unsupported", "broken"].contains(&status) {
            return None;
        }
        ranges.push(json!({ "range": range, "status": status }));
    }
    out.insert("ranges".into(), Value::Array(ranges));
    let policy = Value::Object(out);
    // A recommended version must sit in its recommended range and in a supported range.
    if let Some(version) = policy["recommendedVersion"].as_str() {
        let in_range = policy["recommendedRange"]
            .as_str()
            .is_none_or(|range| semver::satisfies(version, range));
        let supported = policy["ranges"]
            .as_array()?
            .iter()
            .find(|entry| semver::satisfies(version, entry["range"].as_str().unwrap_or_default()))
            .is_some_and(|entry| entry["status"] == "supported");
        if !in_range || !supported {
            return None;
        }
    }
    Some(policy)
}

fn decode_optional_trimmed(
    object: &Map<String, Value>,
    key: &str,
    out: &mut Map<String, Value>,
) -> Option<()> {
    if let Some(value) = object.get(key) {
        out.insert(key.into(), Value::String(trimmed(value)?));
    }
    Some(())
}

fn decode_model(value: &Value) -> Option<Value> {
    let object = value.as_object()?;
    let mut out = Map::new();
    out.insert("slug".into(), Value::String(trimmed(object.get("slug")?)?));
    out.insert("name".into(), Value::String(trimmed(object.get("name")?)?));
    decode_optional_trimmed(object, "shortName", &mut out)?;
    decode_optional_trimmed(object, "subProvider", &mut out)?;
    if let Some(aliases) = object.get("aliases") {
        let aliases = aliases
            .as_array()?
            .iter()
            .map(|alias| trimmed(alias).map(Value::String))
            .collect::<Option<Vec<_>>>()?;
        out.insert("aliases".into(), Value::Array(aliases));
    }
    let status = object.get("status")?.as_str()?;
    if status != "current" && status != "legacy" {
        return None;
    }
    out.insert("status".into(), Value::String(status.into()));
    if let Some(released) = object.get("releasedAt") {
        out.insert(
            "releasedAt".into(),
            Value::String(released.as_str()?.to_owned()),
        );
    }
    decode_optional_trimmed(object, "profile", &mut out)?;
    if let Some(adapter) = object.get("adapter") {
        out.insert("adapter".into(), adapter.clone());
    }
    Some(Value::Object(out))
}

fn decode_catalog(value: &Value) -> Option<Value> {
    let object = value.as_object()?;
    let mut out = Map::new();
    if let Some(defaults) = object.get("defaults") {
        let defaults = defaults.as_object()?;
        let mut decoded = Map::new();
        decode_optional_trimmed(defaults, "chat", &mut decoded)?;
        out.insert("defaults".into(), Value::Object(decoded));
    }
    let mut profiles = Map::new();
    for (name, profile) in object.get("profiles")?.as_object()? {
        let profile = profile.as_object()?;
        let mut decoded = Map::new();
        if let Some(capabilities) = profile.get("capabilities") {
            decoded.insert(
                "capabilities".into(),
                MODEL_CAPABILITIES.normalize(capabilities).ok()?,
            );
        }
        if let Some(adapter) = profile.get("adapter") {
            decoded.insert("adapter".into(), adapter.clone());
        }
        profiles.insert(name.clone(), Value::Object(decoded));
    }
    out.insert("profiles".into(), Value::Object(profiles));
    let models = object
        .get("models")?
        .as_array()?
        .iter()
        .map(decode_model)
        .collect::<Option<Vec<_>>>()?;
    out.insert("models".into(), Value::Array(models));
    Some(Value::Object(out))
}

/// Unique slugs, profiles that exist, and a default chat model that is one of the models.
fn catalog_references_valid(catalog: &Value) -> bool {
    let mut slugs = Vec::new();
    for model in catalog["models"].as_array().into_iter().flatten() {
        let slug = model["slug"].as_str().unwrap_or_default();
        if slugs.contains(&slug) {
            return false;
        }
        slugs.push(slug);
        if let Some(profile) = model["profile"].as_str()
            && catalog["profiles"].get(profile).is_none()
        {
            return false;
        }
    }
    catalog["defaults"]["chat"]
        .as_str()
        .is_none_or(|chat| slugs.contains(&chat))
}

/// `Record(TrimmedNonEmptyString, …)`: every key trimmed and not empty, every value valid.
fn record_of(value: &Value, valid: impl Fn(&Value) -> bool) -> bool {
    value.as_object().is_some_and(|object| {
        object
            .iter()
            .all(|(key, value)| !crate::js_trim(key).is_empty() && valid(value))
    })
}

fn optional(object: &Map<String, Value>, key: &str, valid: impl Fn(&Value) -> bool) -> bool {
    object.get(key).is_none_or(valid)
}

/// `ClaudeProfileAdapterSchema`.
pub(crate) fn claude_profile_adapter_valid(adapter: &Value) -> bool {
    let Some(object) = adapter.as_object() else {
        return false;
    };
    optional(object, "claudeCode", |code| {
        code.as_object().is_some_and(|code| {
            optional(code, "effortMap", |map| {
                record_of(map, |value| value.is_null() || trimmed(value).is_some())
            }) && optional(code, "modelSuffixes", |map| {
                record_of(map, |inner| {
                    record_of(inner, |value| trimmed(value).is_some())
                })
            }) && optional(code, "contextWindowTokens", |map| {
                record_of(map, Value::is_number)
            }) && optional(code, "fixedContextWindowTokens", Value::is_number)
        })
    })
}

/// `ClaudeModelAdapterSchema`: versions that parse, the minimum below the maximum.
pub(crate) fn claude_model_adapter_valid(adapter: &Value) -> bool {
    let Some(object) = adapter.as_object() else {
        return false;
    };
    optional(object, "claudeCode", |code| {
        let Some(code) = code.as_object() else {
            return false;
        };
        let version = |key: &str| -> Result<Option<String>, ()> {
            match code.get(key) {
                None => Ok(None),
                Some(value) => match trimmed(value) {
                    Some(text) if semver::is_semver(&text) => Ok(Some(text)),
                    _ => Err(()),
                },
            }
        };
        match (version("minVersion"), version("maxVersionExclusive")) {
            (Ok(Some(min)), Ok(Some(max))) => semver::compare(&min, &max).is_lt(),
            (Ok(_), Ok(_)) => true,
            _ => false,
        }
    })
}

fn claude_adapters_valid(manifest: &Value) -> bool {
    let catalog = &manifest["providers"]["claudeAgent"];
    if catalog.is_null() {
        return true;
    }
    let or_empty = |value: &Value| match value {
        Value::Null => json!({}),
        other => other.clone(),
    };
    catalog["profiles"]
        .as_object()
        .into_iter()
        .flatten()
        .all(|(_, profile)| claude_profile_adapter_valid(&or_empty(&profile["adapter"])))
        && catalog["models"]
            .as_array()
            .into_iter()
            .flatten()
            .all(|model| claude_model_adapter_valid(&or_empty(&model["adapter"])))
}

/// Decodes a manifest as Node's `ModelManifestSchema` does; None when Node would reject it.
pub fn decode(value: &Value) -> Option<Value> {
    let object = value.as_object()?;
    if object.get("version")?.as_f64()? != 1.0 {
        return None;
    }
    let mut out = Map::new();
    out.insert("version".into(), json!(1));
    if let Some(updated) = object.get("updatedAt") {
        out.insert(
            "updatedAt".into(),
            Value::String(updated.as_str()?.to_owned()),
        );
    }
    if let Some(policies) = object.get("compatibility") {
        let policies = policies
            .as_array()?
            .iter()
            .map(decode_policy)
            .collect::<Option<Vec<_>>>()?;
        out.insert("compatibility".into(), Value::Array(policies));
    }
    let mut current = Map::new();
    for (driver, models) in object.get("currentModels")?.as_object()? {
        let models = models
            .as_array()?
            .iter()
            .map(|model| model.as_str().map(|text| Value::String(text.to_owned())))
            .collect::<Option<Vec<_>>>()?;
        current.insert(driver.clone(), Value::Array(models));
    }
    out.insert("currentModels".into(), Value::Object(current));
    if let Some(providers) = object.get("providers") {
        let mut decoded = Map::new();
        for (driver, catalog) in providers.as_object()? {
            decoded.insert(driver.clone(), decode_catalog(catalog)?);
        }
        out.insert("providers".into(), Value::Object(decoded));
    }
    let manifest = Value::Object(out);
    let references = manifest["providers"]
        .as_object()
        .into_iter()
        .flatten()
        .all(|(_, catalog)| catalog_references_valid(catalog));
    (references && claude_adapters_valid(&manifest)).then_some(manifest)
}

/// Milliseconds since 1970 for the ISO 8601 forms `Date.parse` reads; None for anything else.
/// Date-only forms are UTC, as in JavaScript; a date with a time and no offset is read as UTC
/// too (JavaScript would use local time).
pub fn parse_date(text: &str) -> Option<f64> {
    let bytes = text.as_bytes();
    let number = |range: std::ops::Range<usize>| -> Option<i64> {
        let part = text.get(range)?;
        part.bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| part.parse().ok())?
    };
    let (year, mut at) = match bytes.first()? {
        b'+' | b'-' => {
            let sign = if bytes[0] == b'-' { -1 } else { 1 };
            let year = number(1..7)? * sign;
            if sign == -1 && year == 0 {
                return None;
            }
            (year, 7)
        }
        _ => (number(0..4)?, 4),
    };
    let (mut month, mut day) = (1, 1);
    if bytes.get(at) == Some(&b'-') {
        month = number(at + 1..at + 3)?;
        at += 3;
        if bytes.get(at) == Some(&b'-') {
            day = number(at + 1..at + 3)?;
            at += 3;
        }
    }
    let (mut hour, mut minute, mut second, mut millis, mut offset) = (0, 0, 0, 0.0, 0i64);
    if at < bytes.len() {
        if bytes[at] != b'T' && bytes[at] != b't' {
            return None;
        }
        hour = number(at + 1..at + 3)?;
        if bytes.get(at + 3) != Some(&b':') {
            return None;
        }
        minute = number(at + 4..at + 6)?;
        at += 6;
        if bytes.get(at) == Some(&b':') {
            second = number(at + 1..at + 3)?;
            at += 3;
            if bytes.get(at) == Some(&b'.') {
                let digits = text[at + 1..]
                    .bytes()
                    .take_while(u8::is_ascii_digit)
                    .count();
                if digits == 0 {
                    return None;
                }
                let fraction = &text[at + 1..at + 1 + digits.min(3)];
                millis = fraction.parse::<f64>().ok()? * 10f64.powi(3 - fraction.len() as i32);
                at += 1 + digits;
            }
        }
        match bytes.get(at) {
            None => {}
            Some(b'Z' | b'z') if at + 1 == bytes.len() => {}
            Some(sign @ (b'+' | b'-')) if at + 6 == bytes.len() && bytes[at + 3] == b':' => {
                let minutes = number(at + 1..at + 3)? * 60 + number(at + 4..at + 6)?;
                offset = if *sign == b'+' { minutes } else { -minutes };
            }
            _ => return None,
        }
    }
    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || hour > 24
        || minute > 59
        || second > 59
        || (hour == 24 && (minute, second, millis) != (0, 0, 0.0))
    {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let ms = ((days * 24 + hour) * 60 + minute - offset) as f64 * 60_000.0
        + second as f64 * 1000.0
        + millis;
    (ms.abs() <= 8.64e15).then_some(ms)
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Days since 1970-01-01 (Howard Hinnant's algorithm).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let month_index = (month + 9) % 12;
    let day_of_year = (153 * month_index + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn updated_at_ms(manifest: &Value) -> f64 {
    manifest["updatedAt"]
        .as_str()
        .and_then(parse_date)
        .unwrap_or(0.0)
}

/// The manifest Node uses right now: its disk cache when valid and not older than the bundled
/// one, else the bundled manifest.
pub fn current(state_dir: &Path) -> Value {
    std::fs::read_to_string(state_dir.join("model-manifest.json"))
        .ok()
        .and_then(|raw| from_cache_file(&raw))
        .unwrap_or_else(|| BUNDLED.clone())
}

/// A cache file's manifest, when it is valid and not older than the bundled manifest.
pub fn from_cache_file(raw: &str) -> Option<Value> {
    let file: Value = serde_json::from_str(raw).ok()?;
    file.get("fetchedAtMs")?.as_f64()?;
    let manifest = decode(file.get("manifest")?)?;
    (updated_at_ms(&BUNDLED) <= updated_at_ms(&manifest)).then_some(manifest)
}

/// `resolveProviderCatalog`: the driver's models with profile capabilities and the "new" badge
/// for current models released in the last seven days.
pub fn resolve_catalog(manifest: &Value, driver: &str, now_ms: f64) -> Option<Value> {
    let catalog = manifest["providers"].get(driver)?;
    let mut seen = Vec::new();
    let mut models = Vec::new();
    for entry in catalog["models"].as_array()? {
        let slug = entry["slug"].as_str().unwrap_or_default();
        if seen.contains(&slug) {
            return None;
        }
        seen.push(slug);
        let profile = match entry["profile"].as_str().filter(|name| !name.is_empty()) {
            Some(name) => Some(catalog["profiles"].get(name)?),
            None => None,
        };
        let released = entry["releasedAt"]
            .as_str()
            .and_then(parse_date)
            .unwrap_or(f64::NAN);
        let new =
            entry["status"] == "current" && now_ms >= released && now_ms - released < NEW_BADGE_MS;
        let mut model = Map::new();
        model.insert("slug".into(), entry["slug"].clone());
        model.insert("name".into(), entry["name"].clone());
        for key in ["shortName", "subProvider"] {
            if entry[key].as_str().is_some_and(|text| !text.is_empty()) {
                model.insert(key.into(), entry[key].clone());
            }
        }
        if let Some(aliases) = entry.get("aliases") {
            model.insert("aliases".into(), aliases.clone());
        }
        if new {
            model.insert("badge".into(), json!("new"));
        }
        model.insert("status".into(), entry["status"].clone());
        model.insert(
            "capabilities".into(),
            profile
                .and_then(|p| p.get("capabilities"))
                .cloned()
                .unwrap_or(Value::Null),
        );
        if let Some(adapter) = entry.get("adapter") {
            model.insert("adapter".into(), adapter.clone());
        }
        if let Some(adapter) = profile.and_then(|p| p.get("adapter")) {
            model.insert("profileAdapter".into(), adapter.clone());
        }
        models.push(Value::Object(model));
    }
    let default_chat = catalog["defaults"]["chat"].as_str();
    if default_chat.is_some_and(|chat| !seen.contains(&chat)) {
        return None;
    }
    let mut out = json!({ "models": models });
    if let Some(chat) = default_chat {
        out["defaultChatModel"] = json!(chat);
    }
    Some(out)
}

/// `resolveProviderCompatibility`: the advisory for a driver's reported version.
pub fn resolve_compatibility(
    policies: Option<&Value>,
    driver: &str,
    version: Option<&str>,
    t3_code_version: &str,
) -> Option<Value> {
    let policy = policies?.as_array()?.iter().find(|entry| {
        entry["driver"] == driver
            && semver::satisfies(
                t3_code_version,
                entry["t3CodeRange"].as_str().unwrap_or_default(),
            )
    })?;
    let unprefixed = version.map(|version| version.strip_prefix('v').unwrap_or(version));
    let pattern = policy["versionPattern"].as_str().and_then(compile_pattern);
    let matched = match (&pattern, unprefixed) {
        (Some(pattern), Some(text)) => pattern
            .captures(text)
            .and_then(|captures| captures.get(1))
            .map(|group| group.as_str())
            .filter(|group| !group.is_empty()),
        _ => None,
    };
    let stable = matched.or(unprefixed.filter(|text| !text.is_empty()));
    let status = match stable {
        Some(stable) if is_stable(stable) => policy["ranges"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|entry| semver::satisfies(stable, entry["range"].as_str().unwrap_or_default()))
            .and_then(|entry| entry["status"].as_str())
            .unwrap_or("unknown"),
        _ => "unknown",
    };
    let message = match status {
        "broken" => {
            Some("This provider version is known to be incompatible with this T5 Code release.")
        }
        "unsupported" => {
            Some("This provider version is outside the supported range for this T5 Code release.")
        }
        "graceful" => {
            Some("This provider version has limited compatibility with this T5 Code release.")
        }
        _ => None,
    };
    let recommended_version = policy
        .get("recommendedVersion")
        .cloned()
        .unwrap_or(Value::Null);
    let recommended_range = policy
        .get("recommendedRange")
        .cloned()
        .unwrap_or(Value::Null);
    let recommendation = recommended_version
        .as_str()
        .or(recommended_range.as_str())
        .filter(|text| !text.is_empty());
    let message = match (message, recommendation) {
        (Some(message), Some(recommendation)) => json!(format!("{message} Use {recommendation}.")),
        (Some(message), None) => json!(message),
        (None, _) => Value::Null,
    };
    Some(json!({
        "status": status,
        "message": message,
        "recommendedVersion": recommended_version,
        "recommendedRange": recommended_range,
    }))
}

/// `providerCompatibility`: the manifest's policy, else the bundled one.
pub fn provider_compatibility(
    manifest: &Value,
    driver: &str,
    version: Option<&str>,
) -> Option<Value> {
    resolve_compatibility(
        manifest.get("compatibility"),
        driver,
        version,
        &T3_CODE_VERSION,
    )
    .or_else(|| {
        resolve_compatibility(
            BUNDLED.get("compatibility"),
            driver,
            version,
            &T3_CODE_VERSION,
        )
    })
}

/// `applyProviderCompatibility`: sets (or drops) the snapshot's `compatibilityAdvisory`.
pub fn apply_compatibility(
    snapshot: &Value,
    policies: Option<&Value>,
    fallback: Option<&Value>,
    t3_code_version: &str,
) -> Value {
    let mut base = snapshot.clone();
    if let Some(object) = base.as_object_mut() {
        object.remove("compatibilityAdvisory");
    }
    if snapshot["enabled"] != true || snapshot["installed"] != true {
        return base;
    }
    let driver = snapshot["driver"].as_str().unwrap_or_default();
    let resolve = |version: Option<&str>| {
        resolve_compatibility(policies, driver, version, t3_code_version)
            .or_else(|| resolve_compatibility(fallback, driver, version, t3_code_version))
    };
    let Some(mut advisory) = resolve(snapshot["version"].as_str()) else {
        return base;
    };
    let latest = snapshot["versionAdvisory"]["latestVersion"]
        .as_str()
        .filter(|text| !text.is_empty())
        .and_then(|version| resolve(Some(version)));
    let bad = |advisory: Option<&Value>| {
        advisory.is_some_and(|advisory| {
            advisory["status"] == "unsupported" || advisory["status"] == "broken"
        })
    };
    let update = snapshot["versionAdvisory"]["updateCommand"].as_str();
    if let Some(update) = update
        && update.starts_with("brew upgrade ")
        && bad(Some(&advisory))
        && bad(latest.as_ref())
    {
        let message = match &advisory["message"] {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        };
        advisory["message"] = json!(format!(
            "{message} Homebrew's local package metadata may be stale. Run brew update && {update} on this environment's host, then refresh provider status."
        ));
    }
    if let Some(latest) = latest {
        advisory["latestVersionStatus"] = latest["status"].clone();
    }
    base["compatibilityAdvisory"] = advisory;
    base
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_manifest_decodes() {
        assert!(BUNDLED["providers"].is_object());
        assert!(resolve_catalog(&BUNDLED, "codex", 0.0).is_some());
    }

    #[test]
    fn dates_parse_like_javascript() {
        assert_eq!(parse_date("1970-01-01"), Some(0.0));
        assert_eq!(
            parse_date("2026-12-06T09:00:00Z"),
            Some(1_796_547_600_000.0)
        );
        assert_eq!(
            parse_date("2026-12-06T10:00:00+01:00"),
            Some(1_796_547_600_000.0)
        );
        assert_eq!(parse_date("2024-02-30"), None);
        assert_eq!(parse_date("yesterday"), None);
    }
}
