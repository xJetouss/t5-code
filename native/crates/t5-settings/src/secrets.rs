//! Saving settings that hold secrets, as `apps/server/src/serverSettings.ts` and
//! `settingsSecrets.ts` do: a typed secret moves to the secret store (`secrets/<name>.bin`) and
//! the file keeps only the redacted marker, a cleared one is removed, a marker sent back keeps
//! the stored value, a reference sent back as the marker keeps the reference, and a kept secret
//! is cleared when the address it goes to changes. Store changes are rolled back when a later
//! step fails.

use std::collections::{HashMap, HashSet};
use std::io::ErrorKind;
use std::path::PathBuf;

use serde_json::Value;

use super::{
    base64url, is_secret_reference, read_secret_field_values, secret_redacted,
    visit_secret_field_groups, write_secret_field_values,
};

/// One secret slot, as `mapSettingsSecrets` hands it to its mapper.
pub(crate) struct Secret {
    pub name: String,
    pub value: String,
    pub redacted: bool,
    pub sensitive: bool,
}

/// `mapSettingsSecrets`: `map` returns each slot's new value and whether it is redacted.
pub(crate) fn map_settings_secrets(
    settings: &mut Value,
    map: &mut dyn FnMut(&Secret) -> (String, bool),
) {
    let marker = secret_redacted();
    visit_secret_field_groups(settings, &mut |fields, secret_fields, name| {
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
                    let (value, redacted) = map(&Secret {
                        name: name(field, host.as_deref()),
                        redacted: text == marker,
                        value: text,
                        sensitive: true,
                    });
                    (host, if redacted { marker.to_owned() } else { value })
                })
                .collect();
            let written = write_secret_field_values(value, values);
            fields.insert((*field).to_owned(), written);
        }
    });
    let Some(instances) = settings
        .get_mut("providerInstances")
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    for (instance_id, instance) in instances.iter_mut() {
        let Some(environment) = instance
            .get_mut("environment")
            .and_then(Value::as_array_mut)
        else {
            continue;
        };
        for variable in environment.iter_mut() {
            let Some(fields) = variable.as_object_mut() else {
                continue;
            };
            let reference = match fields.get("value") {
                Some(Value::String(_)) | None => None,
                Some(other) => Some(other.clone()),
            };
            let (value, redacted) = map(&Secret {
                name: format!(
                    "provider-env-{}-{}",
                    base64url(instance_id),
                    base64url(
                        fields
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                    )
                ),
                value: fields
                    .get("value")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                redacted: reference.is_none()
                    && fields.get("valueRedacted") == Some(&Value::Bool(true)),
                sensitive: fields.get("sensitive") == Some(&Value::Bool(true)),
            });
            fields.shift_remove("valueRedacted");
            match reference {
                Some(reference) => {
                    fields.insert("value".into(), reference);
                }
                None => {
                    fields.insert("value".into(), Value::String(value));
                    if redacted {
                        fields.insert("valueRedacted".into(), Value::Bool(true));
                    }
                }
            }
        }
    }
}

/// `mapSettingsSecretValues`: every literal or reference a secret field holds, with its slot's
/// name; provider environment variables are left alone.
fn map_secret_values(settings: &mut Value, map: &mut dyn FnMut(&Value, &str) -> Value) {
    visit_secret_field_groups(settings, &mut |fields, secret_fields, name| {
        for field in secret_fields {
            let Some(value) = fields.get(*field).cloned() else {
                continue;
            };
            let mapped = match &value {
                Value::Object(hosts) if !is_secret_reference(&value) => Value::Object(
                    hosts
                        .iter()
                        .map(|(host, entry)| {
                            let slot = name(field, Some(&super::js_trim(host).to_lowercase()));
                            let entry = if entry.is_string() || is_secret_reference(entry) {
                                map(entry, &slot)
                            } else {
                                entry.clone()
                            };
                            (host.clone(), entry)
                        })
                        .collect(),
                ),
                _ if value.is_string() || is_secret_reference(&value) => {
                    map(&value, &name(field, None))
                }
                _ => value.clone(),
            };
            fields.insert((*field).to_owned(), mapped);
        }
    });
}

/// `withEchoedSecretReferences`: a reference shown to a client as the marker and sent back
/// stays the reference.
pub(crate) fn with_echoed_secret_references(current: &Value, next: &mut Value) {
    let mut references = HashMap::new();
    let mut scratch = current.clone();
    map_secret_values(&mut scratch, &mut |value, name| {
        if is_secret_reference(value) {
            references.insert(name.to_owned(), value.clone());
        }
        value.clone()
    });
    if references.is_empty() {
        return;
    }
    let marker = secret_redacted();
    map_secret_values(next, &mut |value, name| {
        if value.as_str() == Some(marker) {
            references
                .get(name)
                .cloned()
                .unwrap_or_else(|| value.clone())
        } else {
            value.clone()
        }
    });
}

/// `destination`: the URL as `new URL(...).href` spells it, without trailing slashes on the
/// path; anything else as it is.
fn destination(url: &Value) -> Value {
    let Some(text) = url.as_str() else {
        return url.clone();
    };
    match url::Url::parse(text) {
        Ok(mut parsed) => {
            let path = parsed.path().trim_end_matches('/').to_owned();
            parsed.set_path(&path);
            Value::String(parsed.to_string())
        }
        Err(_) => url.clone(),
    }
}

/// `withoutRedirectedSecrets`: a kept secret is cleared when the address it is sent to changed.
pub(crate) fn without_redirected_secrets(current: &Value, next: &mut Value) {
    let marker = secret_redacted();
    let kept = |secret: &Value, saved: &Value| {
        secret.as_str() == Some(marker)
            || (is_secret_reference(secret)
                && is_secret_reference(saved)
                && secret["provider"] == saved["provider"]
                && secret["reference"] == saved["reference"])
    };
    let rebound = |entry: &mut Value, previous: Option<&Value>, secret: &str, url: &str| {
        let Some(previous) = previous.filter(|previous| !previous.is_null()) else {
            return;
        };
        let changed = destination(&previous[url]) != destination(&entry[url]);
        if changed && kept(&entry[secret], &previous[secret]) && entry.is_object() {
            entry[secret] = Value::String(String::new());
        }
    };
    if let Some(instances) = next
        .get_mut("providerInstances")
        .and_then(Value::as_object_mut)
    {
        for (id, instance) in instances.iter_mut() {
            let previous = &current["providerInstances"][id.as_str()];
            if instance["driver"] == "opencode"
                && previous["driver"] == instance["driver"]
                && instance["config"].is_object()
                && previous["config"].is_object()
            {
                rebound(
                    &mut instance["config"],
                    Some(&previous["config"]),
                    "serverPassword",
                    "serverUrl",
                );
            }
        }
    }
    for (key, secret, url) in [
        ("usageLimitSources", "managementKey", "url"),
        ("textGenerators", "apiKey", "baseUrl"),
    ] {
        if let Some(entries) = next.get_mut(key).and_then(Value::as_object_mut) {
            for (id, entry) in entries.iter_mut() {
                rebound(entry, current[key].get(id.as_str()), secret, url);
            }
        }
    }
}

/// One change to the secret store.
pub(crate) enum Change {
    Write(String, Vec<u8>),
    Remove(String),
}

impl Change {
    fn name(&self) -> &str {
        match self {
            Self::Write(name, _) | Self::Remove(name) => name,
        }
    }
}

/// `persistSettingsSecrets` (without MCP servers): the settings as the file keeps them and the
/// store changes that go with them.
pub(crate) fn persist_settings_secrets(current: &Value, next: &Value) -> (Value, Vec<Change>) {
    let mut previous: Vec<String> = Vec::new();
    let mut inline_values: HashMap<String, String> = HashMap::new();
    let mut scratch = current.clone();
    map_settings_secrets(&mut scratch, &mut |secret| {
        if secret.sensitive {
            if !previous.contains(&secret.name) {
                previous.push(secret.name.clone());
            }
            if !secret.redacted && !secret.value.is_empty() {
                inline_values.insert(secret.name.clone(), secret.value.clone());
            }
        }
        (secret.value.clone(), secret.redacted)
    });
    let mut changes: Vec<Change> = Vec::new();
    let mut next_names: HashSet<String> = HashSet::new();
    let mut kept_names: HashSet<String> = HashSet::new();
    let mut written_names: HashSet<String> = HashSet::new();
    let mut inline_writes: Vec<(String, Change)> = Vec::new();
    let mut settings = next.clone();
    with_echoed_secret_references(current, &mut settings);
    map_settings_secrets(&mut settings, &mut |secret| {
        if !secret.sensitive {
            changes.push(Change::Remove(secret.name.clone()));
            return (secret.value.clone(), false);
        }
        if secret.redacted {
            kept_names.insert(secret.name.clone());
            next_names.insert(secret.name.clone());
            if let Some(value) = inline_values.get(&secret.name)
                && !inline_writes.iter().any(|(name, _)| *name == secret.name)
            {
                inline_writes.push((
                    secret.name.clone(),
                    Change::Write(secret.name.clone(), value.clone().into_bytes()),
                ));
            }
            return (String::new(), true);
        }
        if secret.value.is_empty() {
            changes.push(Change::Remove(secret.name.clone()));
            return (String::new(), false);
        }
        next_names.insert(secret.name.clone());
        written_names.insert(secret.name.clone());
        changes.push(Change::Write(
            secret.name.clone(),
            secret.value.clone().into_bytes(),
        ));
        (String::new(), true)
    });
    for (name, change) in inline_writes {
        if !written_names.contains(&name) {
            changes.push(change);
        }
    }
    for name in previous {
        if next_names.contains(&name) || changes.iter().any(|change| change.name() == name) {
            continue;
        }
        changes.push(Change::Remove(name));
    }
    let kept = changes
        .into_iter()
        .filter(|change| matches!(change, Change::Write(..)) || !kept_names.contains(change.name()))
        .collect();
    (settings, kept)
}

/// What [`Store::apply`] changed: each name with its value before, to roll back.
pub(crate) type Undo = Vec<(String, Option<Vec<u8>>)>;

/// The secret store: `<state>/secrets/<name>.bin`, raw bytes.
pub(crate) struct Store {
    directory: PathBuf,
}

impl Store {
    pub fn new(directory: PathBuf) -> Self {
        Self { directory }
    }

    fn path(&self, name: &str) -> std::io::Result<PathBuf> {
        if name.contains(['/', '\\', '\0']) {
            return Err(std::io::Error::other(format!("refused secret name {name}")));
        }
        Ok(self.directory.join(format!("{name}.bin")))
    }

    pub fn get(&self, name: &str) -> std::io::Result<Option<Vec<u8>>> {
        match std::fs::read(self.path(name)?) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub fn set(&self, name: &str, value: &[u8]) -> std::io::Result<()> {
        use std::io::Write;
        let path = self.path(name)?;
        std::fs::create_dir_all(&self.directory)?;
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos())
            .unwrap_or_default();
        let temp = self
            .directory
            .join(format!("{name}.bin.{nanos:x}-{}.tmp", std::process::id()));
        let result = (|| {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(&temp)?;
            file.write_all(value)?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&temp, &path)
        })();
        let _ = std::fs::remove_file(&temp);
        result
    }

    pub fn remove(&self, name: &str) -> std::io::Result<()> {
        match std::fs::remove_file(self.path(name)?) {
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            other => other,
        }
    }

    /// `applySettingsSecretChanges`: applies every change, or none (rolled back on failure).
    /// The returned undo log rolls them back later.
    pub fn apply(&self, changes: &[Change]) -> Result<Undo, String> {
        let mut applied: Undo = Vec::new();
        for change in changes {
            let name = change.name();
            let previous = match self.get(name) {
                Ok(previous) => previous,
                Err(error) => {
                    self.rollback(&applied);
                    return Err(format!("cannot read secret {name}: {error}"));
                }
            };
            applied.push((name.to_owned(), previous));
            let result = match change {
                Change::Write(_, value) => self.set(name, value),
                Change::Remove(_) => self.remove(name),
            };
            if let Err(error) = result {
                self.rollback(&applied);
                return Err(format!("cannot save secret {name}: {error}"));
            }
        }
        Ok(applied)
    }

    pub fn rollback(&self, applied: &[(String, Option<Vec<u8>>)]) {
        for (name, previous) in applied.iter().rev() {
            let _ = match previous {
                Some(value) => self.set(name, value),
                None => self.remove(name),
            };
        }
    }
}

/// Whether the store has every secret the settings name as saved, readable.
pub(crate) fn materializable(settings: &Value, store: &Store) -> Result<(), String> {
    let mut failure = None;
    let mut scratch = settings.clone();
    map_settings_secrets(&mut scratch, &mut |secret| {
        if secret.sensitive
            && secret.redacted
            && failure.is_none()
            && let Err(error) = store.get(&secret.name)
        {
            failure = Some(format!("cannot read secret {}: {error}", secret.name));
        }
        (secret.value.clone(), secret.redacted)
    });
    failure.map_or(Ok(()), Err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn typed_secrets_move_to_the_store_and_markers_keep_them() {
        let marker = secret_redacted();
        let current = json!({
            "textGenerators": { "a": { "kind": "openaiCompatible", "apiKey": marker },
                                "b": { "kind": "openaiCompatible", "apiKey": marker } }
        });
        let next = json!({
            "textGenerators": { "a": { "kind": "openaiCompatible", "apiKey": "sk-new" },
                                "c": { "kind": "openaiCompatible", "apiKey": "" } }
        });
        let (settings, changes) = persist_settings_secrets(&current, &next);
        assert_eq!(settings["textGenerators"]["a"]["apiKey"], marker);
        assert_eq!(settings["textGenerators"]["c"]["apiKey"], "");
        let names: Vec<String> = changes
            .iter()
            .map(|change| match change {
                Change::Write(name, _) => format!("write {name}"),
                Change::Remove(name) => format!("remove {name}"),
            })
            .collect();
        assert_eq!(
            names,
            [
                format!(
                    "write text-generator-{}-{}",
                    base64url("a"),
                    base64url("apiKey")
                ),
                format!(
                    "remove text-generator-{}-{}",
                    base64url("c"),
                    base64url("apiKey")
                ),
                format!(
                    "remove text-generator-{}-{}",
                    base64url("b"),
                    base64url("apiKey")
                ),
            ]
        );
    }

    #[test]
    fn a_kept_secret_is_cleared_when_its_address_changes() {
        let marker = secret_redacted();
        let current = json!({ "usageLimitSources": { "p": { "url": "http://a/x/", "managementKey": marker } } });
        let mut same = json!({ "usageLimitSources": { "p": { "url": "http://a/x", "managementKey": marker } } });
        without_redirected_secrets(&current, &mut same);
        assert_eq!(same["usageLimitSources"]["p"]["managementKey"], marker);
        let mut moved = json!({ "usageLimitSources": { "p": { "url": "http://b/x", "managementKey": marker } } });
        without_redirected_secrets(&current, &mut moved);
        assert_eq!(moved["usageLimitSources"]["p"]["managementKey"], "");
    }
}
