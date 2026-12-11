//! T5's provider registry in Rust, piece by piece (`apps/server/src/provider` in Node).
//!
//! Ported so far, each checked against Node's own functions by
//! `native/contract-test/providers-parity.ts`:
//! - which provider instances exist (`deriveProviderInstanceConfigMap`),
//! - the saved status snapshots in `caches/<instanceId>.json` (`providerStatusCache.ts`: read,
//!   correlate, hydrate into the fresh fallback snapshot, model merge),
//! - the order clients see providers in (`orderProviderSnapshots`, with `localeCompare`).
//!
//! The live checks of each agent CLI (version, sign-in, models, skills) are still Node's.

mod collate;
pub mod manifest;
pub mod semver;
pub mod snapshot;

use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use serde_json::{Map, Value};

pub use collate::locale_compare;

/// `String.prototype.trim`.
pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(js_space)
}

/// JavaScript's `String.prototype.trim` whitespace: Unicode spaces, line terminators and the BOM.
pub(crate) fn js_space(c: char) -> bool {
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

struct Tables {
    default_instance_drivers: Vec<String>,
    driver_order: Vec<String>,
}

static TABLES: LazyLock<Tables> = LazyLock::new(|| {
    let raw: Value =
        serde_json::from_str(include_str!("../tables.json")).expect("tables.json is valid JSON");
    let strings = |key: &str| -> Vec<String> {
        raw[key]
            .as_array()
            .expect("tables.json lists drivers")
            .iter()
            .filter_map(|value| value.as_str().map(str::to_owned))
            .collect()
    };
    Tables {
        default_instance_drivers: strings("defaultInstanceDrivers"),
        driver_order: strings("builtInDriverOrder"),
    }
});

static SERVER_PROVIDER: LazyLock<t5_schema::Schema> = LazyLock::new(|| {
    t5_schema::Schema::named("ServerProvider").expect("shapes.json exports ServerProvider")
});

/// `deriveProviderInstanceConfigMap`: the configured instances, a default instance for every
/// built-in driver that has one and is not configured, and instances a project turns on even when
/// they are off machine-wide (project threads can still route to them).
pub fn instance_config_map(settings: &Value) -> Map<String, Value> {
    let mut merged = settings["providerInstances"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    for driver in &TABLES.default_instance_drivers {
        if !merged.contains_key(driver) {
            let mut entry = Map::new();
            entry.insert("driver".into(), Value::String(driver.clone()));
            merged.insert(driver.clone(), Value::Object(entry));
        }
    }
    let overrides = settings["projectSettingsOverrides"]
        .as_object()
        .into_iter()
        .flat_map(|projects| projects.values());
    for project in overrides {
        let Some(instances) = project["providerInstances"].as_object() else {
            continue;
        };
        for (instance_id, project_override) in instances {
            if project_override["enabled"] != Value::Bool(true) {
                continue;
            }
            let Some(existing) = merged.get(instance_id) else {
                continue;
            };
            if t5_settings::provider_instance_enabled(existing) {
                continue;
            }
            let mut next = existing.as_object().cloned().unwrap_or_default();
            next.insert("enabled".into(), Value::Bool(true));
            if let Some(config) = next.get_mut("config").and_then(Value::as_object_mut)
                && config.get("enabled") == Some(&Value::Bool(false))
            {
                config.insert("enabled".into(), Value::Bool(true));
            }
            merged.insert(instance_id.clone(), Value::Object(next));
        }
    }
    merged
}

/// `resolveProviderStatusCachePath`: `<cacheDir>/<instanceId>.json`.
pub fn status_cache_path(cache_dir: &Path, instance_id: &str) -> PathBuf {
    cache_dir.join(format!("{instance_id}.json"))
}

/// `readProviderStatusCache`: the saved snapshot, decoded as `ServerProvider`. A missing, empty or
/// unreadable file, or one that does not decode, counts as no cache.
pub fn read_status_cache(path: &Path) -> Option<Value> {
    let raw = std::fs::read(path).ok()?;
    parse_status_cache(&String::from_utf8_lossy(&raw))
}

/// The contents of a status cache file, decoded as `ServerProvider`.
pub fn parse_status_cache(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let value: Value = serde_json::from_str(trimmed).ok()?;
    SERVER_PROVIDER.normalize(&value).ok()
}

/// `isCachedProviderCorrelated`: a file name alone never decides which instance a snapshot is for.
pub fn is_correlated(cached: &Value, fallback: &Value) -> bool {
    cached["instanceId"] == fallback["instanceId"] && cached["driver"] == fallback["driver"]
}

/// `mergeProviderModels`: settings supply the current custom models; cached custom rows could
/// bring back removed ones.
fn merge_models(fallback: &[Value], cached: &[Value]) -> Vec<Value> {
    let slugs: Vec<&Value> = fallback.iter().map(|model| &model["slug"]).collect();
    fallback
        .iter()
        .cloned()
        .chain(
            cached
                .iter()
                .filter(|model| {
                    model["isCustom"] != Value::Bool(true) && !slugs.contains(&&model["slug"])
                })
                .cloned(),
        )
        .collect()
}

/// `hydrateCachedProvider`: the fresh fallback snapshot with what the last check found.
pub fn hydrate_cached(cached: &Value, fallback: &Value) -> Value {
    if !is_correlated(cached, fallback)
        || fallback["enabled"] != Value::Bool(true)
        || cached["enabled"] != fallback["enabled"]
    {
        return fallback.clone();
    }
    let mut hydrated = fallback.as_object().cloned().unwrap_or_default();
    hydrated.shift_remove("message");
    let empty = Vec::new();
    let models = merge_models(
        fallback["models"].as_array().unwrap_or(&empty),
        cached["models"].as_array().unwrap_or(&empty),
    );
    hydrated.insert("models".into(), Value::Array(models));
    for key in [
        "installed",
        "version",
        "status",
        "auth",
        "checkedAt",
        "slashCommands",
        "skills",
    ] {
        // JSON drops `undefined`, so a key the cache lacks is left out.
        match cached.get(key) {
            Some(value) => hydrated.insert(key.into(), value.clone()),
            None => hydrated.shift_remove(key),
        };
    }
    if let Some(message) = cached["message"]
        .as_str()
        .filter(|message| !message.is_empty())
    {
        hydrated.insert("message".into(), Value::String(message.into()));
    }
    Value::Object(hydrated)
}

fn driver_rank(driver: &str) -> usize {
    TABLES
        .driver_order
        .iter()
        .position(|known| known == driver)
        .unwrap_or(TABLES.driver_order.len())
}

/// `orderProviderSnapshots`: built-in drivers first in their fixed order, then by driver, display
/// name and instance id, compared like `localeCompare`.
pub fn order_snapshots(providers: &mut [Value]) {
    let text = |provider: &Value, key: &str| provider[key].as_str().unwrap_or("").to_owned();
    providers.sort_by(|left, right| {
        let (left_driver, right_driver) = (text(left, "driver"), text(right, "driver"));
        driver_rank(&left_driver)
            .cmp(&driver_rank(&right_driver))
            .then_with(|| locale_compare(&left_driver, &right_driver))
            .then_with(|| locale_compare(&text(left, "displayName"), &text(right, "displayName")))
            .then_with(|| locale_compare(&text(left, "instanceId"), &text(right, "instanceId")))
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn default_instances_fill_in_and_projects_turn_instances_on() {
        let settings = json!({
            "providerInstances": {
                "codex": {"driver": "codex", "enabled": false},
                "work": {"driver": "claudeAgent", "config": {"enabled": false}},
            },
            "projectSettingsOverrides": {
                "p": {"providerInstances": {"work": {"enabled": true}, "missing": {"enabled": true}}}
            }
        });
        let map = instance_config_map(&settings);
        assert_eq!(map["codex"], json!({"driver": "codex", "enabled": false}));
        assert_eq!(
            map["work"],
            json!({"driver": "claudeAgent", "config": {"enabled": true}, "enabled": true})
        );
        assert_eq!(map["claudeAgent"], json!({"driver": "claudeAgent"}));
        assert!(!map.contains_key("acpRegistry"));
        assert!(!map.contains_key("missing"));
    }

    #[test]
    fn hydration_needs_a_matching_enabled_instance() {
        let fallback = json!({"instanceId": "codex", "driver": "codex", "enabled": true,
            "message": "checking", "models": [{"slug": "a"}], "status": "warning"});
        let cached = json!({"instanceId": "codex", "driver": "codex", "enabled": true,
            "status": "ready", "models": [{"slug": "b"}, {"slug": "c", "isCustom": true}]});
        let hydrated = hydrate_cached(&cached, &fallback);
        assert_eq!(hydrated["status"], "ready");
        assert_eq!(hydrated["models"], json!([{"slug": "a"}, {"slug": "b"}]));
        assert!(hydrated.get("message").is_none());
        let other = json!({"instanceId": "codex", "driver": "cursor", "enabled": true});
        assert_eq!(hydrate_cached(&other, &fallback), fallback);
    }

    #[test]
    fn built_in_drivers_come_first() {
        let mut providers = vec![
            json!({"driver": "zed", "instanceId": "z"}),
            json!({"driver": "cursor", "instanceId": "c"}),
            json!({"driver": "codex", "instanceId": "work", "displayName": "b"}),
            json!({"driver": "codex", "instanceId": "codex", "displayName": "B"}),
        ];
        order_snapshots(&mut providers);
        let ids: Vec<&str> = providers
            .iter()
            .map(|p| p["instanceId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["work", "codex", "c", "z"]);
    }
}
