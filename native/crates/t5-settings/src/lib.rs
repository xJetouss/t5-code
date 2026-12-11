//! T5's server settings as `server.getSettings` returns them, read the way the Node server reads
//! them (`apps/server/src/serverSettings.ts`): `settings.json` completed by the `ServerSettings`
//! schema, provider `enabled` flags folded, the idle compaction mode set, the text generation
//! model moved to an enabled provider, and secrets redacted for the client that asks.
//!
//! The Node server also migrates old files on load (legacy provider and source control fields,
//! project settings from the database, secrets written inline) and writes the result back, and it
//! lays an administrator's managed policy over the settings. The Rust side does neither: for such
//! a file, or while a policy is installed, [`load`] answers [`Load::Forward`] and the call goes to
//! Node, which then writes the migrated file, so the next call is answered here.
//!
//! The secret field tables come from the server's own schemas
//! (`node native/contract-test/gen-settings-tables.ts` writes `tables.json`).

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use serde_json::{Map, Value, json};

pub mod environment;
pub mod keybindings;
mod secrets;
mod update;
pub use update::{Update, can_update, plain_patch_scopes, update};

struct Tables {
    raw: Value,
    redacted: String,
}

static TABLES: LazyLock<Tables> = LazyLock::new(|| {
    let raw: Value =
        serde_json::from_str(include_str!("../tables.json")).expect("tables.json is valid JSON");
    let redacted = raw["secretRedacted"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    Tables { raw, redacted }
});

/// `SECRET_REDACTED`: what a client sees in place of a saved secret.
pub fn secret_redacted() -> &'static str {
    &TABLES.redacted
}

fn names(value: &Value) -> Vec<&str> {
    value
        .as_array()
        .map(|items| items.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

fn secret_fields(group: &str) -> Vec<&'static str> {
    names(&TABLES.raw["secretFields"][group])
}

fn provider_secret_fields(driver: &str) -> Vec<&'static str> {
    names(&TABLES.raw["secretFields"]["providers"][driver])
}

fn source_control_secret_fields(kind: &str) -> Vec<&'static str> {
    names(&TABLES.raw["secretFields"]["sourceControlHosts"][kind])
}

/// What the client said it understands, from `clientCapabilities` in its WebSocket URL.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Client {
    /// `settingsSecretReferences`: it decodes a secret reference in a credential field.
    pub secret_references: bool,
    /// `httpUsageLimitSources`: it decodes usage limit sources of every kind.
    pub http_usage_limit_sources: bool,
}

impl Client {
    /// From the raw value of the `clientCapabilities` query parameter, if any.
    pub fn from_capabilities(capabilities: Option<&str>) -> Self {
        let listed: Vec<&str> = capabilities.map_or(Vec::new(), |value| value.split(',').collect());
        Self {
            secret_references: listed.contains(&"settingsSecretReferences"),
            http_usage_limit_sources: listed.contains(&"httpUsageLimitSources"),
        }
    }
}

/// The settings, or why only the Node server can answer.
#[derive(Debug, PartialEq)]
pub enum Load {
    /// The effective settings, secrets still as stored in the file.
    Ready(Settings),
    Forward(String),
}

/// Settings read from one state folder.
#[derive(Clone, Debug, PartialEq)]
pub struct Settings {
    value: Value,
    secrets_dir: PathBuf,
}

impl Settings {
    /// The settings as the Node server sends them to `client`.
    pub fn for_client(&self, client: Client) -> Result<Value, String> {
        redact_for_client(&self.value, &self.secrets_dir, client)
    }
}

/// Where an administrator installs a policy file for T5 on this system.
fn policy_paths() -> &'static [&'static str] {
    if cfg!(windows) {
        &["C:\\Program Files\\T3Code\\policy.json"]
    } else if cfg!(target_os = "macos") {
        &[
            "/Library/Application Support/T3Code/policy.json",
            "/Library/Managed Preferences/com.t3tools.t3code.plist",
        ]
    } else {
        &["/etc/t3code/policy.json"]
    }
}

/// Whether a managed policy may apply. A check that cannot tell counts as yes.
pub fn managed_policy_present() -> bool {
    static PRESENT: LazyLock<bool> = LazyLock::new(|| {
        policy_paths()
            .iter()
            .any(|path| !matches!(std::fs::metadata(path), Err(error) if error.kind() == ErrorKind::NotFound))
            || windows_policy_key_present()
    });
    *PRESENT
}

/// Group Policy and Intune write `HKLM\SOFTWARE\Policies\T3Tools\T3Code` (64-bit view).
#[cfg(windows)]
fn windows_policy_key_present() -> bool {
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    let reg = PathBuf::from(root).join("System32").join("reg.exe");
    match std::process::Command::new(reg)
        .args([
            "query",
            "HKLM\\SOFTWARE\\Policies\\T3Tools\\T3Code",
            "/reg:64",
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
    {
        // `reg query` exits with 1 when the key is not there.
        Ok(status) => status.code() != Some(1),
        Err(_) => true,
    }
}

#[cfg(not(windows))]
fn windows_policy_key_present() -> bool {
    false
}

/// Reads `<state_dir>/settings.json` as the Node server would hand it to clients.
pub fn load(state_dir: &Path) -> Load {
    if managed_policy_present() {
        return Load::Forward("a managed policy is installed".into());
    }
    load_unmanaged(state_dir)
}

fn load_unmanaged(state_dir: &Path) -> Load {
    match load_stored(state_dir) {
        Ok(mut settings) => {
            resolve_text_generation_provider(&mut settings);
            Load::Ready(Settings {
                value: settings,
                secrets_dir: state_dir.join("secrets"),
            })
        }
        Err(why) => Load::Forward(why),
    }
}

/// The settings as the Node server holds them after loading the file (before `toEffective`), or
/// why only Node can read them.
fn load_stored(state_dir: &Path) -> Result<Value, String> {
    let raw = match std::fs::read_to_string(state_dir.join("settings.json")) {
        Ok(raw) => raw,
        // The defaults may still take project settings from the database.
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Err("there is no settings file yet".into());
        }
        Err(error) => return Err(format!("the settings file cannot be read: {error}")),
    };
    let parsed = match parse_lenient_json(&raw) {
        Ok(parsed) => parsed,
        Err(error) => return Err(format!("the settings file is not JSON: {error}")),
    };
    if let Some(object) = parsed.as_object()
        && let Some(key) = ["providers", "bitbucket", "github"]
            .into_iter()
            .find(|key| object.contains_key(*key))
    {
        return Err(format!("the settings file has the legacy field {key}"));
    }
    let schema = t5_schema::Schema::named("ServerSettings").expect("ServerSettings is exported");
    let mut settings = match schema.normalize(&parsed) {
        Ok(settings) => settings,
        Err(issue) => return Err(format!("the settings file does not decode: {issue}")),
    };
    if settings["projectSettingsFolded"] != Value::Bool(true) {
        // Node folds the per-project maps and the projects table into the file; with neither
        // there is nothing to fold and the flag stays off.
        let legacy_maps = [
            "projectAgentBrowserAccessOverrides",
            "projectAutoPullOverrides",
            "projectScriptOverrides",
        ];
        if legacy_maps.iter().any(|key| {
            settings[*key]
                .as_object()
                .is_some_and(|map| !map.is_empty())
        }) {
            return Err("project settings are not folded into the file yet".into());
        }
        match live_project_count(&state_dir.join("statev2.sqlite")) {
            Ok(0) => {}
            Ok(_) => {
                return Err("project settings are not folded into the file yet".into());
            }
            Err(error) => return Err(format!("cannot read the projects: {error}")),
        }
    }
    if has_inline_secret(&settings) {
        return Err("a secret is still written in the settings file".into());
    }
    with_idle_compaction(&mut settings);
    fold_provider_instance_enabled_flags(&mut settings);
    Ok(settings)
}

/// Projects not deleted, whose settings Node folds into the file on load.
fn live_project_count(database: &Path) -> Result<i64, rusqlite::Error> {
    let connection = rusqlite::Connection::open_with_flags(
        database,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    connection.busy_timeout(std::time::Duration::from_secs(2))?;
    connection.query_row(
        "SELECT COUNT(*) FROM projection_projects WHERE deleted_at IS NULL",
        [],
        |row| row.get(0),
    )
}

/// `fromLenientJson`: JSON with `//` and `/* */` comments and trailing commas.
pub fn parse_lenient_json(raw: &str) -> Result<Value, serde_json::Error> {
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    if let Ok(value) = serde_json::from_str(raw) {
        return Ok(value);
    }
    let without_comments = outside_strings(raw, |_, rest| {
        if rest.starts_with("//") {
            let end = rest.find(['\r', '\n']).unwrap_or(rest.len());
            Some((end, " "))
        } else if let Some(body) = rest.strip_prefix("/*") {
            body.find("*/").map(|end| (end + 4, " "))
        } else {
            None
        }
    });
    // A comma right after an opener trails nothing; Node leaves it for the parser to reject.
    let without_trailing_commas = outside_strings(&without_comments, |before, rest| {
        let after = rest.strip_prefix(',')?;
        if before
            .trim_end_matches(js_regex_space)
            .ends_with(['[', '{'])
        {
            return None;
        }
        let next = after.trim_start_matches(js_regex_space);
        (next.starts_with('}') || next.starts_with(']')).then_some((1, ""))
    });
    serde_json::from_str(&without_trailing_commas)
}

/// JavaScript's `\s`.
fn js_regex_space(c: char) -> bool {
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

/// Rewrites `text` outside string literals: `replace` sees what is written so far and the rest of
/// the text at each position, and may return how many bytes to drop and what to put there instead.
fn outside_strings(
    text: &str,
    replace: impl Fn(&str, &str) -> Option<(usize, &'static str)>,
) -> String {
    let mut out = String::with_capacity(text.len());
    let mut index = 0;
    while index < text.len() {
        let rest = &text[index..];
        if rest.starts_with('"') {
            // A string literal ends at the next unescaped quote; an unclosed one runs to the end.
            let mut end = 1;
            let bytes = rest.as_bytes();
            let mut closed = false;
            while end < bytes.len() {
                match bytes[end] {
                    b'\\' => end += 2,
                    b'"' => {
                        end += 1;
                        closed = true;
                        break;
                    }
                    _ => end += 1,
                }
            }
            if !closed {
                // The regex in Node only matches closed literals; the quote alone is plain text.
                out.push('"');
                index += 1;
                continue;
            }
            let end = end.min(rest.len());
            out.push_str(&rest[..end]);
            index += end;
            continue;
        }
        if let Some((skip, with)) = replace(&out, rest) {
            out.push_str(with);
            index += skip;
            continue;
        }
        let character = rest.chars().next().expect("rest is not empty");
        out.push(character);
        index += character.len_utf8();
    }
    out
}

/// `withIdleCompaction(settings, globalIdleCompaction(settings))`.
fn with_idle_compaction(settings: &mut Value) {
    let mode = match settings.get("idleCompaction") {
        Some(Value::String(mode)) => mode.clone(),
        _ => match settings.get("compactIdleThreads") {
            Some(Value::String(mode)) => mode.clone(),
            Some(Value::Bool(true)) => "beforeCacheExpires".into(),
            _ => "onReturn".into(),
        },
    };
    let Some(object) = settings.as_object_mut() else {
        return;
    };
    object.insert(
        "compactIdleThreads".into(),
        Value::Bool(mode == "beforeCacheExpires"),
    );
    object.insert("idleCompaction".into(), Value::String(mode));
}

/// `foldProviderInstanceEnabledFlags`: an `enabled` flag kept in a provider's config moves to the
/// instance; a conflict resolves to off.
fn fold_provider_instance_enabled_flags(settings: &mut Value) {
    let Some(instances) = settings
        .get_mut("providerInstances")
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    for instance in instances.values_mut() {
        let Some(instance) = instance.as_object_mut() else {
            continue;
        };
        let Some(config_enabled) = instance
            .get("config")
            .and_then(Value::as_object)
            .and_then(|config| config.get("enabled"))
            .and_then(Value::as_bool)
        else {
            continue;
        };
        let instance_enabled = instance.get("enabled").and_then(Value::as_bool);
        let resolved = if instance_enabled == Some(false) || !config_enabled {
            false
        } else {
            instance_enabled.unwrap_or(config_enabled)
        };
        if let Some(config) = instance.get_mut("config").and_then(Value::as_object_mut) {
            config.shift_remove("enabled");
        }
        instance.insert("enabled".into(), Value::Bool(resolved));
    }
}

/// `resolveProviderInstanceEnabled`.
pub fn provider_instance_enabled(instance: &Value) -> bool {
    // The removed Grok driver stays off whatever the file says.
    if instance.get("driver").and_then(Value::as_str) == Some("grok") {
        return false;
    }
    let config_enabled = instance
        .get("config")
        .and_then(Value::as_object)
        .and_then(|config| config.get("enabled"))
        .and_then(Value::as_bool);
    let instance_enabled = instance.get("enabled").and_then(Value::as_bool);
    if instance_enabled == Some(false) || config_enabled == Some(false) {
        return false;
    }
    instance_enabled.or(config_enabled).unwrap_or_else(|| {
        let driver = instance
            .get("driver")
            .and_then(Value::as_str)
            .unwrap_or_default();
        TABLES.raw["driverEnabledByDefault"][driver]
            .as_bool()
            .unwrap_or(true)
    })
}

/// `isModelSelectionProviderEnabled`.
fn selection_enabled(settings: &Value, instance_id: &str) -> bool {
    if let Some(generator) = settings["textGenerators"].get(instance_id) {
        return generator["enabled"] == Value::Bool(true);
    }
    if let Some(instance) = settings["providerInstances"].get(instance_id) {
        return provider_instance_enabled(instance);
    }
    names(&TABLES.raw["defaultEnabledInstances"]).contains(&instance_id)
}

/// `readCustomModelEntries(...).some(entry => entry.slug === model)`.
fn has_custom_model(config: Option<&Value>, model: &str) -> bool {
    let Some(entries) = config
        .and_then(|config| config.get("customModels"))
        .and_then(Value::as_array)
    else {
        return false;
    };
    entries.iter().any(|entry| {
        let slug = match entry {
            Value::String(slug) => Some(slug.as_str()),
            Value::Object(record) => record.get("slug").and_then(Value::as_str),
            Value::Array(_) => None,
            _ => None,
        };
        slug.map(js_trim)
            .is_some_and(|slug| !slug.is_empty() && slug == model)
    })
}

/// `String.prototype.trim`.
fn js_trim(value: &str) -> &str {
    value.trim_matches(|character: char| character.is_whitespace() || character == '\u{feff}')
}

/// `resolveTextGenerationProvider`: a text generation model on a provider that is off moves to
/// the first enabled default (or configured) provider.
fn resolve_text_generation_provider(settings: &mut Value) {
    let instance_id = settings["textGenerationModelSelection"]["instanceId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    if selection_enabled(settings, &instance_id) {
        return;
    }
    if let Some(fallback) = fallback_text_generation_selection(settings) {
        settings["textGenerationModelSelection"] = fallback;
    }
}

/// `fallbackTextGenerationModelSelection` with every driver allowed.
fn fallback_text_generation_selection(settings: &Value) -> Option<Value> {
    let instances = settings["providerInstances"].as_object();
    let fallbacks = TABLES.raw["textGenerationFallbackDrivers"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let model_for = |driver: &str| {
        fallbacks
            .iter()
            .find(|entry| entry["driver"] == driver)
            .and_then(|entry| entry["model"].as_str())
            .unwrap_or_default()
            .to_owned()
    };
    let mut candidates: Vec<(String, String)> = fallbacks
        .iter()
        .map(|entry| {
            (
                entry["instanceId"].as_str().unwrap_or_default().to_owned(),
                entry["driver"].as_str().unwrap_or_default().to_owned(),
            )
        })
        .collect();
    for (instance_id, instance) in js_entries(instances) {
        let driver = instance["driver"].as_str().unwrap_or_default();
        if fallbacks.iter().any(|entry| entry["driver"] == driver) {
            candidates.push((instance_id.clone(), driver.to_owned()));
        }
    }
    let thread_default = settings
        .get("defaultModelSelection")
        .filter(|value| value.is_object());
    for (instance_id, driver) in candidates {
        let instance = instances.and_then(|instances| instances.get(&instance_id));
        let driver_default = json!({"instanceId": instance_id, "model": model_for(&driver)});
        let mut selections = Vec::new();
        if let Some(thread_default) = thread_default
            && thread_default["instanceId"] == Value::String(instance_id.clone())
            && has_custom_model(
                instance.and_then(|instance| instance.get("config")),
                thread_default["model"].as_str().unwrap_or_default(),
            )
        {
            selections.push(thread_default.clone());
        }
        selections.push(driver_default);
        let enabled = match instance {
            Some(instance) => provider_instance_enabled(instance),
            None => provider_instance_enabled(&json!({"driver": driver, "config": {}})),
        };
        if enabled {
            return selections.into_iter().next();
        }
    }
    None
}

/// `Object.entries` order: integer-like keys first, ascending, then the rest as inserted.
fn js_entries(object: Option<&Map<String, Value>>) -> Vec<(String, &Value)> {
    let Some(object) = object else {
        return Vec::new();
    };
    let is_index = |key: &str| {
        key == "0"
            || (!key.starts_with('0')
                && !key.is_empty()
                && key.len() <= 10
                && key.bytes().all(|byte| byte.is_ascii_digit())
                && key.parse::<u64>().is_ok_and(|n| n < u64::from(u32::MAX)))
    };
    let mut indexed: Vec<(u64, String, &Value)> = Vec::new();
    let mut named = Vec::new();
    for (key, value) in object {
        if is_index(key) {
            indexed.push((key.parse().unwrap_or(0), key.clone(), value));
        } else {
            named.push((key.clone(), value));
        }
    }
    indexed.sort_by_key(|(n, _, _)| *n);
    indexed
        .into_iter()
        .map(|(_, key, value)| (key, value))
        .chain(named)
        .collect()
}

/// `isSecretReference`: `{provider, reference}` with a valid provider id and path.
fn is_secret_reference(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    let trimmed_non_empty = |text: &str| !text.is_empty() && js_trim(text) == text;
    let provider_ok = object
        .get("provider")
        .and_then(Value::as_str)
        .is_some_and(|provider| {
            trimmed_non_empty(provider)
                && provider.chars().count() <= 64
                && provider
                    .bytes()
                    .next()
                    .is_some_and(|first| first.is_ascii_alphanumeric())
                && provider
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        });
    let reference_ok = object
        .get("reference")
        .and_then(Value::as_str)
        .is_some_and(|reference| {
            trimmed_non_empty(reference)
                && reference.encode_utf16().count() <= 1024
                && !reference.contains(['\r', '\n'])
        });
    provider_ok && reference_ok
}

/// `Buffer.from(value, "utf8").toString("base64url")`.
fn base64url(value: &str) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let bytes = value.as_bytes();
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        let emit = chunk.len() + 1;
        for shift in [18, 12, 6, 0].into_iter().take(emit) {
            out.push(ALPHABET[((n >> shift) & 63) as usize] as char);
        }
    }
    out
}

/// The secret store entry name of one secret field slot, by settings group.
type SlotName<'a> = &'a dyn Fn(&str, Option<&str>) -> String;

/// Visits one group: its fields, which of them hold secrets, and how their slots are named.
type GroupVisitor<'a> = &'a mut dyn FnMut(&mut Map<String, Value>, &[&str], SlotName);

fn host_suffix(server_host: Option<&str>) -> String {
    server_host.map_or_else(String::new, |host| format!("-{}", base64url(host)))
}

/// Calls `visit` with every secret field group: its fields, its secret field names, and how
/// its slots are named, as `mapSecretFieldGroups` walks them.
fn visit_secret_field_groups(settings: &mut Value, visit: GroupVisitor) {
    if let Some(instances) = settings
        .get_mut("providerInstances")
        .and_then(Value::as_object_mut)
    {
        for (instance_id, instance) in instances.iter_mut() {
            let driver = instance["driver"].as_str().unwrap_or_default().to_owned();
            if let Some(config) = instance.get_mut("config").and_then(Value::as_object_mut) {
                let name = |field: &str, host: Option<&str>| {
                    format!(
                        "provider-config-{}-{}-{}{}",
                        base64url(instance_id),
                        base64url(&driver),
                        base64url(field),
                        host_suffix(host)
                    )
                };
                visit(config, &provider_secret_fields(&driver), &name);
            }
        }
    }
    if let Some(hosts) = settings
        .get_mut("sourceControlHosts")
        .and_then(Value::as_object_mut)
    {
        for (kind, fields) in hosts.iter_mut() {
            if let Some(fields) = fields.as_object_mut() {
                let name = |field: &str, host: Option<&str>| {
                    format!(
                        "source-control-{}-{}{}",
                        base64url(kind),
                        base64url(field),
                        host_suffix(host)
                    )
                };
                visit(fields, &source_control_secret_fields(kind), &name);
            }
        }
    }
    if let Some(sources) = settings
        .get_mut("usageLimitSources")
        .and_then(Value::as_object_mut)
    {
        for (id, source) in sources.iter_mut() {
            if let Some(source) = source.as_object_mut() {
                let name = |field: &str, host: Option<&str>| {
                    if field == "managementKey" && host.is_none() {
                        format!("usage-limit-source-{}", base64url(id))
                    } else {
                        format!(
                            "usage-limit-source-{}-{}{}",
                            base64url(id),
                            base64url(field),
                            host_suffix(host)
                        )
                    }
                };
                visit(source, &secret_fields("usageLimitSource"), &name);
            }
        }
    }
    if let Some(generators) = settings
        .get_mut("textGenerators")
        .and_then(Value::as_object_mut)
    {
        for (id, generator) in generators.iter_mut() {
            if let Some(generator) = generator.as_object_mut() {
                let name = |field: &str, host: Option<&str>| {
                    format!(
                        "text-generator-{}-{}{}",
                        base64url(id),
                        base64url(field),
                        host_suffix(host)
                    )
                };
                visit(generator, &secret_fields("textGenerator"), &name);
            }
        }
    }
    for (key, prefix, group) in [
        ("easDeviceHosts", "device-host", "easDeviceHost"),
        (
            "simlockDeviceHosts",
            "simlock-device-host",
            "simlockDeviceHost",
        ),
    ] {
        if let Some(hosts) = settings.get_mut(key).and_then(Value::as_array_mut) {
            for host in hosts {
                let id = host["id"].as_str().unwrap_or_default().to_owned();
                if let Some(host) = host.as_object_mut() {
                    let name = |field: &str, server_host: Option<&str>| {
                        format!(
                            "{prefix}-{}-{}{}",
                            base64url(&id),
                            base64url(field),
                            host_suffix(server_host)
                        )
                    };
                    visit(host, &secret_fields(group), &name);
                }
            }
        }
    }
    if let Some(credentials) = settings
        .get_mut("cloudSpeechCredentials")
        .and_then(Value::as_object_mut)
    {
        let name = |field: &str, _host: Option<&str>| format!("voice-cloud-{field}");
        visit(credentials, &secret_fields("cloudSpeech"), &name);
    }
}

/// `readSecretFieldValues`: a literal, or literals by server host (trimmed, lower case).
fn read_secret_field_values(value: &Value) -> Vec<(Option<String>, String)> {
    match value {
        Value::String(text) => vec![(None, text.clone())],
        _ if is_secret_reference(value) => Vec::new(),
        Value::Object(hosts) => hosts
            .iter()
            .filter_map(|(host, entry)| {
                entry
                    .as_str()
                    .map(|text| (Some(js_trim(host).to_lowercase()), text.to_owned()))
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// `writeSecretFieldValues`.
fn write_secret_field_values(original: &Value, values: Vec<(Option<String>, String)>) -> Value {
    match original {
        Value::String(_) => Value::String(
            values
                .into_iter()
                .next()
                .map(|(_, value)| value)
                .unwrap_or_default(),
        ),
        _ if is_secret_reference(original) => original.clone(),
        _ => {
            let mut out = Map::new();
            if let Some(hosts) = original.as_object() {
                for (host, entry) in hosts {
                    if is_secret_reference(entry) {
                        out.insert(js_trim(host).to_lowercase(), entry.clone());
                    }
                }
            }
            for (host, value) in values {
                out.insert(host.unwrap_or_default(), Value::String(value));
            }
            Value::Object(out)
        }
    }
}

/// Whether a secret field still holds its literal, which the Node server moves to the secret
/// store on load (`moveInlineSettingsSecrets`).
fn has_inline_secret(settings: &Value) -> bool {
    let mut settings = settings.clone();
    let mut found = false;
    let redacted = secret_redacted();
    visit_secret_field_groups(&mut settings, &mut |fields, secret_fields, _name| {
        for field in secret_fields {
            if let Some(value) = fields.get(*field)
                && read_secret_field_values(value)
                    .iter()
                    .any(|(_, text)| text != redacted && !text.is_empty())
            {
                found = true;
            }
        }
    });
    found
}

/// Whether the secret store holds a non-empty value under `name`, as `TextDecoder` reads it.
fn stored_secret_present(secrets_dir: &Path, name: &str) -> Result<bool, String> {
    if name.contains(['/', '\\', '\0']) {
        return Err(format!("refused secret name {name}"));
    }
    match std::fs::read(secrets_dir.join(format!("{name}.bin"))) {
        // A lone byte order mark decodes to nothing.
        Ok(bytes) => Ok(!bytes.is_empty() && bytes != [0xEF, 0xBB, 0xBF]),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("cannot read secret {name}: {error}")),
    }
}

/// `redactServerSettingsForClient` over the materialized settings: a saved secret shows as
/// `SECRET_REDACTED`, an empty one as `""`.
fn redact_for_client(
    settings: &Value,
    secrets_dir: &Path,
    client: Client,
) -> Result<Value, String> {
    let mut out = settings.clone();
    let redacted = secret_redacted();
    let mut failure = None;
    visit_secret_field_groups(&mut out, &mut |fields, secret_fields, name| {
        for field in secret_fields {
            let Some(value) = fields.get(*field) else {
                continue;
            };
            if is_secret_reference(value) {
                continue;
            }
            let values = read_secret_field_values(value)
                .into_iter()
                .map(|(host, text)| {
                    // Materialized: a redacted slot holds the stored secret; then any value shows
                    // as redacted.
                    let present = if text == redacted {
                        stored_secret_present(secrets_dir, &name(field, host.as_deref()))
                            .unwrap_or_else(|error| {
                                failure.get_or_insert(error);
                                false
                            })
                    } else {
                        !text.is_empty()
                    };
                    (
                        host,
                        if present {
                            redacted.to_owned()
                        } else {
                            String::new()
                        },
                    )
                })
                .collect();
            let next = write_secret_field_values(value, values);
            fields.insert((*field).to_owned(), next);
        }
    });
    if let Some(error) = failure {
        return Err(error);
    }
    redact_provider_environments(&mut out);
    if !client.secret_references {
        visit_secret_field_groups(&mut out, &mut |fields, secret_fields, _name| {
            for field in secret_fields {
                match fields.get_mut(*field) {
                    Some(value) if is_secret_reference(value) => {
                        *value = Value::String(redacted.to_owned());
                    }
                    Some(Value::Object(hosts)) => {
                        for entry in hosts.values_mut() {
                            if is_secret_reference(entry) {
                                *entry = Value::String(redacted.to_owned());
                            }
                        }
                    }
                    _ => {}
                }
            }
        });
    }
    let known_kinds = names(&TABLES.raw["secretProviderKinds"]);
    if let Some(providers) = out
        .get_mut("secretProviders")
        .and_then(Value::as_object_mut)
    {
        for entry in providers.values_mut() {
            let kind = entry["kind"].as_str().unwrap_or_default();
            if !known_kinds.contains(&kind)
                && let Some(entry) = entry.as_object_mut()
            {
                entry.shift_remove("config");
            }
        }
    }
    if !client.http_usage_limit_sources
        && let Some(sources) = out
            .get_mut("usageLimitSources")
            .and_then(Value::as_object_mut)
    {
        sources.retain(|_, source| source["kind"] == "cliproxy");
    }
    Ok(out)
}

/// Provider environment variables: a sensitive value is never sent, only whether it is set.
fn redact_provider_environments(settings: &mut Value) {
    let Some(instances) = settings
        .get_mut("providerInstances")
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    for instance in instances.values_mut() {
        let Some(environment) = instance
            .get_mut("environment")
            .and_then(Value::as_array_mut)
        else {
            continue;
        };
        for variable in environment {
            let Some(variable) = variable.as_object_mut() else {
                continue;
            };
            let was_redacted = variable.shift_remove("valueRedacted") == Some(Value::Bool(true));
            // Encoded, a reference sits in `secret` beside an empty value; it is sent as it is.
            if variable.contains_key("secret") {
                continue;
            }
            let sensitive = variable.get("sensitive") == Some(&Value::Bool(true));
            if let Some(Value::String(text)) = variable.get("value")
                && sensitive
            {
                let shown_redacted = was_redacted || !text.is_empty();
                variable.insert("value".into(), Value::String(String::new()));
                if shown_redacted {
                    variable.insert("valueRedacted".into(), Value::Bool(true));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(settings: &Value, secrets: &[(&str, &str)]) -> PathBuf {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "t5-settings-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("secrets")).unwrap();
        std::fs::write(dir.join("settings.json"), settings.to_string()).unwrap();
        for (name, value) in secrets {
            std::fs::write(dir.join("secrets").join(format!("{name}.bin")), value).unwrap();
        }
        dir
    }

    fn ready(dir: &Path) -> Settings {
        match load_unmanaged(dir) {
            Load::Ready(settings) => settings,
            Load::Forward(why) => panic!("forwarded: {why}"),
        }
    }

    #[test]
    fn base64url_matches_node() {
        assert_eq!(base64url("opencode"), "b3BlbmNvZGU");
        assert_eq!(base64url("ab"), "YWI");
        assert_eq!(base64url("a?>"), "YT8-");
        assert_eq!(base64url(""), "");
    }

    #[test]
    fn lenient_json_drops_comments_and_trailing_commas() {
        let parsed = parse_lenient_json(
            "{\n // note\n \"a\": \"http://x/*y*/\", /* b */ \"b\": [1, 2,],\n}",
        )
        .unwrap();
        assert_eq!(parsed, json!({"a": "http://x/*y*/", "b": [1, 2]}));
    }

    #[test]
    fn unfolded_and_legacy_files_go_to_node() {
        let dir = state(&json!({}), &[]);
        assert!(matches!(load_unmanaged(&dir), Load::Forward(_)));
        let dir = state(
            &json!({"projectSettingsFolded": true, "providers": {}}),
            &[],
        );
        assert!(matches!(load_unmanaged(&dir), Load::Forward(_)));
        let dir = state(&json!({"projectSettingsFolded": true}), &[]);
        assert!(matches!(load_unmanaged(&dir), Load::Ready(_)));
    }

    #[test]
    fn saved_secrets_show_as_redacted_and_missing_ones_as_empty() {
        let instance = "opencode_lm";
        let dir = state(
            &json!({
                "projectSettingsFolded": true,
                "providerInstances": {
                    instance: {
                        "driver": "opencode",
                        "config": {"customProviderApiKey": SECRET, "serverPassword": SECRET},
                        "environment": [
                            {"name": "A", "value": "", "sensitive": true, "valueRedacted": true},
                            {"name": "B", "value": "plain", "sensitive": false},
                        ],
                    },
                },
            }),
            &[(
                &format!(
                    "provider-config-{}-{}-{}",
                    base64url(instance),
                    base64url("opencode"),
                    base64url("customProviderApiKey")
                ),
                "sk-test",
            )],
        );
        let client = ready(&dir).for_client(Client::default()).unwrap();
        let config = &client["providerInstances"][instance]["config"];
        assert_eq!(config["customProviderApiKey"], SECRET);
        assert_eq!(config["serverPassword"], "");
        let environment = &client["providerInstances"][instance]["environment"];
        assert_eq!(environment[0]["value"], "");
        assert_eq!(environment[0]["valueRedacted"], true);
        assert_eq!(environment[1]["value"], "plain");
    }

    const SECRET: &str = "\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}";

    #[test]
    fn unfolded_files_are_read_when_there_are_no_projects() {
        let dir = state(&json!({}), &[]);
        let database = rusqlite::Connection::open(dir.join("statev2.sqlite")).unwrap();
        database
            .execute_batch("CREATE TABLE projection_projects (project_id TEXT, deleted_at TEXT)")
            .unwrap();
        assert!(matches!(load_unmanaged(&dir), Load::Ready(_)));
        database
            .execute_batch("INSERT INTO projection_projects VALUES ('p', NULL)")
            .unwrap();
        assert!(matches!(load_unmanaged(&dir), Load::Forward(_)));
    }

    #[test]
    fn inline_secrets_go_to_node() {
        let dir = state(
            &json!({
                "projectSettingsFolded": true,
                "providerInstances": {
                    "oc": {"driver": "opencode", "config": {"serverPassword": "hunter2"}},
                },
            }),
            &[],
        );
        assert!(matches!(load_unmanaged(&dir), Load::Forward(_)));
    }

    #[test]
    fn text_generation_moves_off_a_disabled_provider() {
        let dir = state(
            &json!({
                "projectSettingsFolded": true,
                "providerInstances": {"codex": {"driver": "codex", "enabled": false, "config": {}}},
                "textGenerationModelSelection": {"instanceId": "codex", "model": "gpt-6-luna"},
            }),
            &[],
        );
        let client = ready(&dir).for_client(Client::default()).unwrap();
        assert_eq!(
            client["textGenerationModelSelection"],
            json!({"instanceId": "claudeAgent", "model": "claude-haiku-5-5"})
        );
    }

    #[test]
    fn config_enabled_flags_fold_into_the_instance() {
        let dir = state(
            &json!({
                "projectSettingsFolded": true,
                "providerInstances": {"pi": {"driver": "pi", "config": {"enabled": true}}},
            }),
            &[],
        );
        let client = ready(&dir).for_client(Client::default()).unwrap();
        assert_eq!(client["providerInstances"]["pi"]["enabled"], true);
        assert!(
            client["providerInstances"]["pi"]["config"]
                .get("enabled")
                .is_none()
        );
    }

    #[test]
    fn capabilities_come_from_the_query() {
        let client =
            Client::from_capabilities(Some("settingsSecretReferences,httpUsageLimitSources"));
        assert!(client.secret_references && client.http_usage_limit_sources);
        assert_eq!(Client::from_capabilities(None), Client::default());
    }
}
