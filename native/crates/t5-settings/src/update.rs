//! `server.updateSettings` written the way the Node server writes it (`updateAndPersistSettings`
//! in `apps/server/src/serverSettings.ts`): the request's patch decoded by Node's own patch
//! schema, merged as `applyServerSettingsPatch` merges it, normalized, the derived fields set
//! again, defaults stripped, and the file replaced atomically.
//!
//! Ported so far: settings that touch no secret, provider, project, MCP server or host (see
//! [`SUPPORTED_KEYS`]). Any other patch, a provider mutation, a file Node still has to migrate,
//! and an installed managed policy go to Node ([`Update::Forward`]).

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{Map, Value, json};

use super::secrets::{self, Change, Store};
use super::{
    Client, Load, TABLES, fold_provider_instance_enabled_flags, is_secret_reference, load_stored,
    load_unmanaged, managed_policy_present,
};

/// One write at a time, as Node's `writeSemaphore`.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// Patch fields the Rust server saves itself.
const SUPPORTED_KEYS: &[&str] = &[
    // Merged into the saved value (`deepMerge`), nothing else.
    "addProjectBaseDirectory",
    "agentFeedback",
    "autoResumeLimitedThreads",
    "branchNameInstructions",
    "branchNamePrefix",
    "branchNamingMode",
    "continueThreadsAfterServerUpdate",
    "defaultAutoPull",
    "defaultRuntimeMode",
    "defaultThreadEnvMode",
    "deviceOnboardingCompleted",
    "dismissedMcpSignIns",
    "enableAgentBrowserAccess",
    "enableAgentDeviceAccess",
    "enableDeviceSupport",
    "enablePreviewTunnel",
    "enableProviderUpdateChecks",
    "environmentIcon",
    "environmentName",
    "fastWorktreeCheckout",
    "ghqCloneLayout",
    "githubStarPromptDismissed",
    "guestSharingEnabled",
    "hiddenThreadTags",
    "hideTaggedThreads",
    "keepAwakeWhileAgentsWork",
    "linkedEnvironmentsEnabled",
    "mcpGatewayEnabled",
    "newWorktreesStartFromOrigin",
    "promptSuggestionsEnabled",
    "pullRequestMergeMethod",
    "removeAgentCreditsOnMerge",
    "requireConnectDeviceApproval",
    "responseStreamingMode",
    "reviewGuideInstructions",
    "reviewGuidesEnabled",
    "sidebarAutoSettleAfterDays",
    "sidebarAutoSettleKeepPullRequests",
    "sidebarAutoSettleOnMerge",
    "simlockDeviceHostsEnabled",
    "snoozeLimitedThreads",
    "speechAcceleration",
    "speechModelId",
    "speechModelUnloadTimeout",
    "speechProjectCustomWords",
    "storageCleanup",
    "threadGroupsEnabled",
    "threadTitleInstructions",
    "usageHistoryRetentionDays",
    "workflowSkippedRunsKept",
    "workflowsEnabled",
    "worktreeSubmodules",
    // Replace the saved value.
    "defaultModelSelection",
    "disabledSkills",
    "fallbackModelSelection",
    "reviewGuideModelSelection",
    "sourceControlWriterModelSelection",
    "speechPostProcessingModelSelection",
    // Merged by their own rules.
    "automaticGitFetchInterval",
    "backgroundActivity",
    "backgroundActivityProfile",
    "compactIdleThreads",
    "favorites",
    "idleCompaction",
    "providerHealthRefreshInterval",
    "providerModelPreferences",
    "setModelFavorites",
    "setModelsHidden",
    "setProviderModelOrder",
    "textGenerationModelSelection",
    "usageModelAliases",
    "usagePriceOverrides",
    "worktreeCleanup",
    "worktreesDirectory",
    // Hold secrets: typed ones move to the secret store.
    "providerInstances",
    "textGenerators",
    "usageLimitSources",
];

/// `requiredScopesForServerSettingsPatch`: these choose commands and credentials for agents.
const PROVIDER_KEYS: &[&str] = &["providerInstances", "usageLimitSources", "textGenerators"];

/// `requiredScopesForServerSettingsPatch`: these change who may connect.
const ACCESS_KEYS: &[&str] = &["requireConnectDeviceApproval", "enablePreviewTunnel"];

/// The request fields of `server.updateSettings`.
const REQUEST_KEYS: &[&str] = &[
    "patch",
    "providerInstanceMutation",
    "sparseResult",
    "settingsDefaultsDigest",
];

/// The answer to `server.updateSettings`, or why only the Node server can give it.
#[derive(Debug, PartialEq)]
pub enum Update {
    /// The saved settings as the client receives them.
    Written(Value),
    Forward(String),
}

/// The request's patch as Node decodes it (`ClientServerSettingsPatch`: unknown fields and the
/// theme fields dropped, texts trimmed), or why the Rust server does not save it.
#[cfg(test)]
fn decoded_patch(payload: &Value) -> Result<Map<String, Value>, String> {
    decoded_request(payload).map(|(patch, _)| patch)
}

/// The decoded patch and provider instance mutation of a request.
fn decoded_request(payload: &Value) -> Result<(Map<String, Value>, Option<Value>), String> {
    let request = payload.as_object().ok_or("the request is not an object")?;
    if let Some(key) = request
        .keys()
        .find(|key| !REQUEST_KEYS.contains(&key.as_str()))
    {
        return Err(format!("the request has the field {key}"));
    }
    let mutation = match request.get("providerInstanceMutation") {
        None => None,
        Some(raw) => Some(
            t5_schema::Schema::named("ProviderInstanceMutation")
                .expect("ProviderInstanceMutation is exported")
                .normalize(raw)
                .map_err(|issue| {
                    format!("the provider instance mutation does not decode: {issue}")
                })?,
        ),
    };
    if request
        .get("sparseResult")
        .is_some_and(|value| !value.is_boolean())
        || request
            .get("settingsDefaultsDigest")
            .is_some_and(|value| !value.is_string())
    {
        return Err("the request does not decode".into());
    }
    let raw = request.get("patch").ok_or("the request has no patch")?;
    let schema = t5_schema::Schema::named("ClientServerSettingsPatch")
        .expect("ClientServerSettingsPatch is exported");
    let Value::Object(patch) = schema
        .normalize(raw)
        .map_err(|issue| format!("the patch does not decode: {issue}"))?
    else {
        return Err("the patch is not an object".into());
    };
    if let Some(key) = patch
        .keys()
        .find(|key| !SUPPORTED_KEYS.contains(&key.as_str()))
    {
        return Err(format!("the patch changes {key}"));
    }
    Ok((patch, mutation))
}

/// The permissions a patch the Rust server saves needs, as
/// `requiredScopesForServerSettingsPatch` names them; `None` for any other request.
pub fn plain_patch_scopes(payload: &Value) -> Option<Vec<&'static str>> {
    let (patch, mutation) = decoded_request(payload).ok()?;
    // `requiredScopesForSettingsUpdate`: a mutation needs provider authority on top.
    if mutation.is_some() {
        if patch.is_empty() {
            return Some(vec!["providers:manage"]);
        }
        let mut scopes = patch_scopes(&patch);
        if !scopes.contains(&"providers:manage") {
            scopes.push("providers:manage");
        }
        return Some(scopes);
    }
    Some(patch_scopes(&patch))
}

/// `requiredScopesForServerSettingsPatch`.
fn patch_scopes(patch: &Map<String, Value>) -> Vec<&'static str> {
    let access = patch.keys().any(|key| ACCESS_KEYS.contains(&key.as_str()));
    // A reference can name any secret the store holds; choosing one is provider authority.
    let providers = patch
        .keys()
        .any(|key| PROVIDER_KEYS.contains(&key.as_str()))
        || contains_secret_reference(&Value::Object(patch.clone()));
    let settings = patch
        .keys()
        .any(|key| !ACCESS_KEYS.contains(&key.as_str()) && !PROVIDER_KEYS.contains(&key.as_str()));
    let mut scopes = Vec::new();
    if settings || (!providers && !access) {
        scopes.push("settings:write");
    }
    if providers {
        scopes.push("providers:manage");
    }
    if access {
        scopes.push("access:write");
    }
    scopes
}

/// `containsSecretReference`.
fn contains_secret_reference(value: &Value) -> bool {
    match value {
        _ if is_secret_reference(value) => true,
        Value::Object(fields) => fields.values().any(contains_secret_reference),
        Value::Array(items) => items.iter().any(contains_secret_reference),
        _ => false,
    }
}

fn schema() -> t5_schema::Schema {
    t5_schema::Schema::named("ServerSettings").expect("ServerSettings is exported")
}

/// `DEFAULT_SERVER_SETTINGS`, encoded.
fn defaults() -> Value {
    schema().normalize(&json!({})).expect("the defaults decode")
}

/// Writes a plain patch into `<state_dir>/settings.json` and answers as Node would.
pub fn update(state_dir: &Path, payload: &Value, client: Client) -> Update {
    match prepare(state_dir, payload) {
        Ok(plan) => plan.commit(state_dir, client),
        Err(why) => Update::Forward(why),
    }
}

/// Whether [`update`] would answer this request itself (nothing is written).
pub fn can_update(state_dir: &Path, payload: &Value) -> bool {
    prepare(state_dir, payload).is_ok()
}

struct Plan {
    contents: String,
    changes: Vec<Change>,
    settings: Value,
    sparse: bool,
    _lock: std::sync::MutexGuard<'static, ()>,
}

fn prepare(state_dir: &Path, payload: &Value) -> Result<Plan, String> {
    if managed_policy_present() {
        return Err("a managed policy is installed".into());
    }
    let (patch, mutation) = decoded_request(payload)?;
    let lock = WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let current = load_stored(state_dir)?;
    if current["providerDisplayNamesMigrated"] != Value::Bool(true) {
        return Err("provider display names are not migrated yet".into());
    }
    // `updateAndPersistSettings`: echoed references restored, redirected secrets cleared,
    // normalized, then secrets split off for the store.
    let mut updated = apply_patch(&current, &patch);
    if let Some(mutation) = &mutation {
        // `ensureProviderInstanceMutationAllowed`: Node answers the conflict.
        let id = mutation["instanceId"].as_str().unwrap_or_default();
        if mutation["operation"] == "create" && current["providerInstances"].get(id).is_some() {
            return Err("the provider instance to create exists".into());
        }
        apply_provider_instance_mutation(&mut updated, mutation);
    }
    secrets::with_echoed_secret_references(&current, &mut updated);
    secrets::without_redirected_secrets(&current, &mut updated);
    let vetted = normalize_settings(updated)?;
    let (persisted, changes) = secrets::persist_settings_secrets(&current, &vetted);
    let next = normalize_settings(persisted)?;
    let sparse = strip_defaults(&next, &defaults()).unwrap_or_else(|| json!({}));
    let contents = format!(
        "{}\n",
        serde_json::to_string_pretty(&sparse).map_err(|error| error.to_string())?
    );
    let sparse_result = payload["sparseResult"] == Value::Bool(true)
        && payload["settingsDefaultsDigest"] == TABLES.raw["settingsDefaultsDigest"];
    Ok(Plan {
        contents,
        changes,
        settings: next,
        sparse: sparse_result,
        _lock: lock,
    })
}

impl Plan {
    fn commit(self, state_dir: &Path, client: Client) -> Update {
        let store = Store::new(state_dir.join("secrets"));
        let applied = match store.apply(&self.changes) {
            Ok(applied) => applied,
            Err(why) => return Update::Forward(why),
        };
        if let Err(why) = secrets::materializable(&self.settings, &store) {
            store.rollback(&applied);
            return Update::Forward(why);
        }
        if let Err(error) = write_atomically(&state_dir.join("settings.json"), &self.contents) {
            store.rollback(&applied);
            return Update::Forward(format!("the settings file cannot be written: {error}"));
        }
        let answer = match load_unmanaged(state_dir) {
            Load::Ready(settings) => settings.for_client(client),
            Load::Forward(why) => Err(why),
        };
        match answer {
            Ok(answer) if self.sparse => Update::Written(json!({
                "_tag": "SparseServerSettings",
                "settings": sparse_wire(&answer),
            })),
            Ok(answer) => Update::Written(answer),
            Err(why) => Update::Forward(format!("the saved settings cannot be read: {why}")),
        }
    }
}

/// Patch fields `applyServerSettingsPatch` keeps out of `deepMerge` and applies by their own
/// rules below.
const NOT_MERGED: &[&str] = &[
    "setModelFavorites",
    "setModelsHidden",
    "setProviderModelOrder",
    "providerModelPreferences",
    "automaticGitFetchInterval",
    "providerHealthRefreshInterval",
    "backgroundActivityProfile",
    "backgroundActivity",
    "worktreeCleanup",
    "usagePriceOverrides",
    "usageModelAliases",
    "usageLimitSources",
    "textGenerators",
];

/// Fields a patch replaces whole after the merge.
const REPLACED: &[&str] = &[
    "defaultModelSelection",
    "fallbackModelSelection",
    "speechPostProcessingModelSelection",
    "sourceControlWriterModelSelection",
    "reviewGuideModelSelection",
    "disabledSkills",
    "providerInstances",
];

fn empty_preferences() -> Value {
    json!({ "hiddenModels": [], "modelOrder": [] })
}

/// `applyServerSettingsPatch`.
fn apply_patch(current: &Value, patch: &Map<String, Value>) -> Value {
    let mut next = current.clone();
    let object = next.as_object_mut().expect("settings are an object");
    for (key, value) in patch {
        if NOT_MERGED.contains(&key.as_str()) {
            continue;
        }
        let merged = deep_merge(object.get(key), value);
        object.insert(key.clone(), merged);
    }
    for key in REPLACED {
        if let Some(value) = patch.get(*key) {
            object.insert((*key).into(), value.clone());
        }
    }

    // Favorites and per-provider model preferences.
    let initial_favorites = patch
        .get("favorites")
        .filter(|value| !value.is_null())
        .or_else(|| current.get("favorites").filter(|value| !value.is_null()))
        .cloned()
        .unwrap_or(Value::Null);
    let favorites = match patch.get("setModelFavorites").and_then(Value::as_array) {
        Some(changes) => {
            let mut list: Vec<Value> = initial_favorites.as_array().cloned().unwrap_or_default();
            for change in changes {
                let same = |favorite: &Value| {
                    favorite["provider"] == change["provider"]
                        && favorite["model"] == change["model"]
                };
                if change["favorite"] == Value::Bool(true) {
                    if !list.iter().any(same) {
                        list.push(
                            json!({ "provider": change["provider"], "model": change["model"] }),
                        );
                    }
                } else {
                    list.retain(|favorite| !same(favorite));
                }
            }
            Value::Array(list)
        }
        None => initial_favorites,
    };
    object.insert("favorites".into(), favorites);
    let mut preferences = patch
        .get("providerModelPreferences")
        .filter(|value| !value.is_null())
        .or_else(|| {
            current
                .get("providerModelPreferences")
                .filter(|value| !value.is_null())
        })
        .cloned()
        .unwrap_or(Value::Null);
    if let Some(changes) = patch
        .get("setModelsHidden")
        .and_then(Value::as_array)
        .filter(|changes| !changes.is_empty())
    {
        let mut updated = preferences.as_object().cloned().unwrap_or_default();
        for change in changes {
            let provider = change["provider"].as_str().unwrap_or_default().to_owned();
            let mut entry = updated
                .get(&provider)
                .filter(|value| !value.is_null())
                .cloned()
                .unwrap_or_else(empty_preferences);
            let mut hidden: Vec<Value> = entry["hiddenModels"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|model| *model != change["model"])
                .collect();
            if change["hidden"] == Value::Bool(true) {
                hidden.push(change["model"].clone());
            }
            entry["hiddenModels"] = Value::Array(hidden);
            updated.insert(provider, entry);
        }
        preferences = Value::Object(updated);
    }
    if let Some(order) = patch.get("setProviderModelOrder") {
        let provider = order["provider"].as_str().unwrap_or_default().to_owned();
        let mut updated = preferences.as_object().cloned().unwrap_or_default();
        let mut entry = updated
            .get(&provider)
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or_else(empty_preferences);
        entry["modelOrder"] = order["modelOrder"].clone();
        updated.insert(provider, entry);
        preferences = Value::Object(updated);
    }
    object.insert("providerModelPreferences".into(), preferences);

    // Worktree cleanup: custom rules start from the storage cleanup rules.
    if let Some(cleanup) = patch.get("worktreeCleanup") {
        let value = if cleanup["mode"] == "custom" {
            let mut rules = Map::new();
            let storage = &object["storageCleanup"];
            for key in [
                "worktreeKeepWhen",
                "worktreeAfterDays",
                "worktreeSettledAfterDays",
                "worktreeOnMerge",
                "worktreeOnDelete",
                "worktreeUnchanged",
            ] {
                if let Some(value) = storage.get(key) {
                    rules.insert(key.into(), value.clone());
                }
            }
            if current["worktreeCleanup"]["mode"] == "custom"
                && let Some(saved) = current["worktreeCleanup"]["rules"].as_object()
            {
                rules.extend(saved.clone());
            }
            if let Some(patched) = cleanup["rules"].as_object() {
                rules.extend(patched.clone());
            }
            json!({ "mode": "custom", "rules": rules })
        } else {
            cleanup.clone()
        };
        object.insert("worktreeCleanup".into(), value);
    }

    // Background activity.
    let current_background = normalize_server_background_activity(current);
    let git = patch.get("automaticGitFetchInterval");
    let health = patch.get("providerHealthRefreshInterval");
    let intervals = git.is_some() || health.is_some();
    let mut interval_overrides = Map::new();
    if let Some(git) = git {
        interval_overrides.insert("automaticGitFetchInterval".into(), git.clone());
    }
    if let Some(health) = health {
        interval_overrides.insert("providerHealthRefreshInterval".into(), health.clone());
    }
    let profile_patch = match patch.get("backgroundActivityProfile") {
        Some(profile) => {
            let mut value = json!({
                "schemaVersion": 1,
                "profile": if intervals { json!("custom") } else { profile.clone() },
                "overrides": interval_overrides,
            });
            if intervals {
                value["baseProfile"] = profile.clone();
            }
            Some(value)
        }
        None if intervals => {
            let mut overrides = if current_background["profile"] == "custom" {
                current_background["overrides"]
                    .as_object()
                    .cloned()
                    .unwrap_or_default()
            } else {
                Map::new()
            };
            overrides.extend(interval_overrides);
            Some(json!({
                "schemaVersion": 1,
                "profile": "custom",
                "baseProfile": base_profile(&current_background),
                "overrides": overrides,
            }))
        }
        None => None,
    };
    let background = match (patch.get("backgroundActivity"), profile_patch) {
        (Some(patched), _) => {
            let mut merged = deep_merge(Some(&current_background), patched);
            if let Some(overrides) = patched.get("overrides") {
                merged["overrides"] = overrides.clone();
            }
            merged
        }
        (None, Some(profile_patch)) => profile_patch,
        (None, None) => current_background,
    };
    let background = normalize_background_activity(&background);
    let resolved = resolve_background_activity(&background);
    object.insert("backgroundActivity".into(), background);
    object.insert(
        "automaticGitFetchInterval".into(),
        resolved.durations[0].clone(),
    );
    object.insert(
        "providerHealthRefreshInterval".into(),
        resolved.durations[1].clone(),
    );
    object.insert(
        "backgroundActivityProfile".into(),
        Value::String(resolved.profile.clone()),
    );

    // A new worktrees folder remembers the old one.
    if let Some(directory) = patch.get("worktreesDirectory")
        && *directory != current["worktreesDirectory"]
    {
        let saved = current["worktreesDirectory"].as_str().unwrap_or_default();
        let previous: Vec<Value> = current["previousWorktreesDirectories"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut next_previous: Vec<Value> = previous
            .iter()
            .filter(|entry| *entry != directory)
            .cloned()
            .collect();
        if !saved.is_empty() && !previous.iter().any(|entry| entry == saved) {
            next_previous.push(Value::String(saved.into()));
        }
        object.insert(
            "previousWorktreesDirectories".into(),
            Value::Array(next_previous),
        );
    }

    // `mergeSettingsEntries`: `null` removes an entry, anything else replaces it.
    for key in [
        "usagePriceOverrides",
        "usageModelAliases",
        "usageLimitSources",
        "textGenerators",
    ] {
        if let Some(entries) = patch.get(key).and_then(Value::as_object) {
            let mut merged = current[key].as_object().cloned().unwrap_or_default();
            for (id, config) in entries {
                if config.is_null() {
                    merged.shift_remove(id);
                } else {
                    merged.insert(id.clone(), config.clone());
                }
            }
            object.insert(key.into(), Value::Object(merged));
        }
    }

    // `patchedIdleCompaction`.
    let mode = match (patch.get("idleCompaction"), patch.get("compactIdleThreads")) {
        (Some(Value::String(mode)), _) => mode.clone(),
        (None, Some(Value::String(mode))) => mode.clone(),
        (None, Some(Value::Bool(true))) => "beforeCacheExpires".into(),
        (None, Some(_)) if global_idle_compaction(current) == "off" => "off".into(),
        (None, Some(_)) => "onReturn".into(),
        _ => global_idle_compaction(current),
    };
    set_idle_compaction(&mut next, &mode);
    derive_legacy_project_overrides(&mut next);

    if let Some(selection) = patch.get("textGenerationModelSelection") {
        let saved = &current["textGenerationModelSelection"];
        let replace = selection.get("instanceId").is_some() || selection.get("model").is_some();
        let options: Option<Vec<Value>> = if replace {
            selection["options"].as_array().cloned()
        } else {
            match selection.get("options").and_then(Value::as_array) {
                None => saved["options"].as_array().cloned(),
                Some(patched) if patched.is_empty() => None,
                Some(patched) => {
                    let mut merged: Vec<(Value, Value)> = saved["options"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(|option| (option["id"].clone(), option["value"].clone()))
                        .collect();
                    for option in patched {
                        match merged.iter_mut().find(|(id, _)| *id == option["id"]) {
                            Some(entry) => entry.1 = option["value"].clone(),
                            None => merged.push((option["id"].clone(), option["value"].clone())),
                        }
                    }
                    Some(
                        merged
                            .into_iter()
                            .map(|(id, value)| json!({ "id": id, "value": value }))
                            .collect(),
                    )
                }
            }
        };
        let mut value = json!({
            "instanceId": selection.get("instanceId").unwrap_or(&saved["instanceId"]),
            "model": selection.get("model").unwrap_or(&saved["model"]),
        });
        if let Some(options) = options.filter(|options| !options.is_empty()) {
            value["options"] = Value::Array(options);
        }
        next["textGenerationModelSelection"] = value;
    }
    next
}

/// `applyProviderInstanceMutation`.
fn apply_provider_instance_mutation(settings: &mut Value, mutation: &Value) {
    let id = mutation["instanceId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let Some(instances) = settings
        .get_mut("providerInstances")
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    if mutation["operation"] != "remove" {
        instances.insert(id, mutation["instance"].clone());
        return;
    }
    let driver = instances
        .get(&id)
        .and_then(|instance| instance["driver"].as_str())
        .map(str::to_owned);
    instances.shift_remove(&id);
    // Resetting a built-in default keeps its per-project switches; a custom id may be reused.
    if driver.as_ref().is_none_or(|driver| *driver == id) {
        return;
    }
    if let Some(projects) = settings
        .get_mut("projectSettingsOverrides")
        .and_then(Value::as_object_mut)
    {
        for entry in projects.values_mut() {
            if let Some(instances) = entry
                .get_mut("providerInstances")
                .and_then(Value::as_object_mut)
            {
                instances.shift_remove(&id);
            }
        }
    }
}

/// `normalizeServerSettings`: encoded and decoded again, flags folded, derived fields set.
fn normalize_settings(settings: Value) -> Result<Value, String> {
    let mut next = schema()
        .normalize(&settings)
        .map_err(|issue| format!("the patched settings do not decode: {issue}"))?;
    fold_provider_instance_enabled_flags(&mut next);
    let mode = global_idle_compaction(&next);
    set_idle_compaction(&mut next, &mode);
    derive_legacy_project_overrides(&mut next);
    Ok(next)
}

/// `deepMerge` on JSON: objects merge key by key, anything else replaces.
fn deep_merge(current: Option<&Value>, patch: &Value) -> Value {
    match (current, patch) {
        (Some(Value::Object(current)), Value::Object(patch)) => {
            let mut next = current.clone();
            for (key, value) in patch {
                let merged = deep_merge(next.get(key), value);
                next.insert(key.clone(), merged);
            }
            Value::Object(next)
        }
        _ => patch.clone(),
    }
}

/// `globalIdleCompaction`.
fn global_idle_compaction(settings: &Value) -> String {
    match settings.get("idleCompaction") {
        Some(Value::String(mode)) => mode.clone(),
        _ => match settings.get("compactIdleThreads") {
            Some(Value::String(mode)) => mode.clone(),
            Some(Value::Bool(true)) => "beforeCacheExpires".into(),
            _ => "onReturn".into(),
        },
    }
}

/// `withIdleCompaction`.
fn set_idle_compaction(settings: &mut Value, mode: &str) {
    let Some(object) = settings.as_object_mut() else {
        return;
    };
    object.insert(
        "compactIdleThreads".into(),
        Value::Bool(mode == "beforeCacheExpires"),
    );
    object.insert("idleCompaction".into(), Value::String(mode.into()));
}

/// `deriveLegacyProjectOverrides`: the per-project maps older clients read.
fn derive_legacy_project_overrides(settings: &mut Value) {
    let mut browser = Map::new();
    let mut auto_pull = Map::new();
    let mut scripts = Map::new();
    if let Some(entries) = settings
        .get("projectSettingsOverrides")
        .and_then(Value::as_object)
    {
        for (project, entry) in entries {
            if let Some(value) = entry.get("enableAgentBrowserAccess") {
                browser.insert(project.clone(), value.clone());
            }
            if let Some(value) = entry.get("defaultAutoPull") {
                auto_pull.insert(project.clone(), value.clone());
            }
            if let Some(value) = entry.get("defaultProjectScripts") {
                scripts.insert(project.clone(), value.clone());
            }
        }
    }
    if let Some(object) = settings.as_object_mut() {
        object.insert(
            "projectAgentBrowserAccessOverrides".into(),
            Value::Object(browser),
        );
        object.insert("projectAutoPullOverrides".into(), Value::Object(auto_pull));
        object.insert("projectScriptOverrides".into(), Value::Object(scripts));
    }
}

// Background activity (`packages/shared/src/backgroundActivitySettings.ts`), with durations in
// milliseconds as they are encoded.

const DURATION_KEYS: [&str; 4] = [
    "automaticGitFetchInterval",
    "providerHealthRefreshInterval",
    "hostPowerMonitorActiveInterval",
    "hostPowerMonitorIdleInterval",
];
const PAUSE_KEYS: [&str; 4] = [
    "pauseWhenHostLocked",
    "pauseWhenHostLowPower",
    "pauseWhenClientLowPower",
    "pauseWhenOnBattery",
];
const PROFILES: [&str; 3] = ["balanced", "performance", "battery-saver"];

#[derive(Clone, Debug)]
struct Resolved {
    profile: String,
    durations: [Value; 4],
    pauses: [bool; 4],
}

impl Resolved {
    fn same(&self, other: &Self) -> bool {
        self.pauses == other.pauses
            && self
                .durations
                .iter()
                .zip(&other.durations)
                .all(|(a, b)| a.as_f64() == b.as_f64())
    }
}

/// `PRESET_SETTINGS`; `balanced` uses the defaults of the two intervals.
fn preset(profile: &str) -> Resolved {
    let defaults = defaults();
    let (durations, pauses) = match profile {
        "performance" => (
            [json!(15_000), json!(60_000), json!(30_000), json!(120_000)],
            [true, false, false, false],
        ),
        "battery-saver" => (
            [json!(0), json!(900_000), json!(60_000), json!(600_000)],
            [true, true, true, true],
        ),
        _ => (
            [
                defaults["automaticGitFetchInterval"].clone(),
                defaults["providerHealthRefreshInterval"].clone(),
                json!(30_000),
                json!(300_000),
            ],
            [true, true, true, false],
        ),
    };
    Resolved {
        profile: if PROFILES.contains(&profile) {
            profile.into()
        } else {
            "balanced".into()
        },
        durations,
        pauses,
    }
}

/// `getBackgroundActivityBaseProfile`.
fn base_profile(activity: &Value) -> String {
    let profile = activity["profile"].as_str().unwrap_or("balanced");
    if profile == "custom" {
        activity["baseProfile"]
            .as_str()
            .unwrap_or("balanced")
            .into()
    } else {
        profile.into()
    }
}

/// `resolveBackgroundActivitySettings`.
fn resolve_background_activity(activity: &Value) -> Resolved {
    let mut resolved = preset(&base_profile(activity));
    if activity["profile"] == "custom" {
        let overrides = &activity["overrides"];
        for (slot, key) in resolved.durations.iter_mut().zip(DURATION_KEYS) {
            if let Some(value) = overrides.get(key) {
                *slot = value.clone();
            }
        }
        for (slot, key) in resolved.pauses.iter_mut().zip(PAUSE_KEYS) {
            if let Some(value) = overrides.get(key).and_then(Value::as_bool) {
                *slot = value;
            }
        }
    }
    resolved
}

/// `normalizeBackgroundActivitySettings`.
fn normalize_background_activity(activity: &Value) -> Value {
    if activity["profile"] != "custom" {
        return json!({ "schemaVersion": 1, "profile": activity["profile"], "overrides": {} });
    }
    let resolved = resolve_background_activity(activity);
    let base = base_profile(activity);
    for profile in [base.as_str(), "balanced", "performance", "battery-saver"] {
        if resolved.same(&preset(profile)) {
            return json!({ "schemaVersion": 1, "profile": profile, "overrides": {} });
        }
    }
    let preset = preset(&base);
    let mut overrides = Map::new();
    for (index, key) in DURATION_KEYS.into_iter().enumerate() {
        if resolved.durations[index].as_f64() != preset.durations[index].as_f64() {
            overrides.insert(key.into(), resolved.durations[index].clone());
        }
    }
    for (index, key) in PAUSE_KEYS.into_iter().enumerate() {
        if resolved.pauses[index] != preset.pauses[index] {
            overrides.insert(key.into(), Value::Bool(resolved.pauses[index]));
        }
    }
    json!({
        "schemaVersion": 1,
        "profile": "custom",
        "baseProfile": base,
        "overrides": overrides,
    })
}

/// `resolveServerBackgroundActivitySettings`: older files keep the profile and intervals at
/// the top level.
fn resolve_server_background_activity(settings: &Value) -> Resolved {
    let activity = &settings["backgroundActivity"];
    let is_default = activity["profile"] == "balanced"
        && activity.get("baseProfile").is_none()
        && activity["overrides"].as_object().is_none_or(Map::is_empty);
    let defaults = defaults();
    let millis = |value: &Value| value.as_f64();
    let git = &settings["automaticGitFetchInterval"];
    let health = &settings["providerHealthRefreshInterval"];
    let legacy = settings["backgroundActivityProfile"]
        .as_str()
        .unwrap_or("balanced");
    let has_legacy_overrides = legacy != "balanced"
        || millis(git) != millis(&defaults["automaticGitFetchInterval"])
        || millis(health) != millis(&defaults["providerHealthRefreshInterval"]);
    if !(is_default && has_legacy_overrides) {
        return resolve_background_activity(activity);
    }
    let preset = preset(legacy);
    let git_differs = millis(git) != preset.durations[0].as_f64();
    let health_differs = millis(health) != preset.durations[1].as_f64();
    let mut overrides = Map::new();
    if git_differs {
        overrides.insert("automaticGitFetchInterval".into(), git.clone());
    }
    if health_differs {
        overrides.insert("providerHealthRefreshInterval".into(), health.clone());
    }
    resolve_background_activity(&json!({
        "schemaVersion": 1,
        "profile": if git_differs || health_differs { "custom" } else { legacy },
        "baseProfile": legacy,
        "overrides": overrides,
    }))
}

/// `normalizeServerBackgroundActivitySettings`.
fn normalize_server_background_activity(settings: &Value) -> Value {
    let resolved = resolve_server_background_activity(settings);
    let mut overrides = Map::new();
    for (index, key) in DURATION_KEYS.into_iter().enumerate() {
        overrides.insert(key.into(), resolved.durations[index].clone());
    }
    for (index, key) in PAUSE_KEYS.into_iter().enumerate() {
        overrides.insert(key.into(), Value::Bool(resolved.pauses[index]));
    }
    normalize_background_activity(&json!({
        "schemaVersion": 1,
        "profile": "custom",
        "baseProfile": resolved.profile,
        "overrides": overrides,
    }))
}

/// `ATOMIC_SETTINGS_KEYS`: kept whole when they differ from the default.
fn atomic_key(key: &str, defaults: &Value) -> bool {
    [
        "backgroundActivity",
        "automaticGitFetchInterval",
        "providerHealthRefreshInterval",
        "sourceControlWriterModelSelection",
        "reviewGuideModelSelection",
        "textGenerationModelSelection",
        "fallbackModelSelection",
        "pullRequestMergeMethod",
        "taskRouting",
    ]
    .contains(&key)
        || defaults.get(key) == Some(&Value::Null)
}

/// `stripDefaultServerSettings`: only what differs from the defaults is written.
fn strip_defaults(current: &Value, defaults: &Value) -> Option<Value> {
    strip(current, Some(defaults), Some(defaults))
}

fn strip(current: &Value, defaults: Option<&Value>, root: Option<&Value>) -> Option<Value> {
    match (current, defaults) {
        (Value::Array(_), _) | (_, Some(Value::Array(_))) => {
            (!defaults.is_some_and(|d| same_json(current, d))).then(|| current.clone())
        }
        (Value::Object(current), Some(Value::Object(defaults))) => {
            let mut next = Map::new();
            for (key, value) in current {
                let default = defaults.get(key);
                let atomic = root.is_some_and(|root| atomic_key(key, root));
                let kept = if atomic {
                    (!default.is_some_and(|d| same_json(value, d))).then(|| value.clone())
                } else {
                    strip(value, default, None)
                };
                if let Some(kept) = kept {
                    next.insert(key.clone(), kept);
                }
            }
            (!next.is_empty()).then_some(Value::Object(next))
        }
        _ => (!defaults.is_some_and(|d| same_json(current, d))).then(|| current.clone()),
    }
}

/// `sameJsonValue`: numbers compare by value.
fn same_json(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_json(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, value)| b.get(key).is_some_and(|other| same_json(value, other)))
        }
        _ => left == right,
    }
}

/// `stripDefaultEncodedServerSettings`: the sparse answer for clients that ask for it.
fn sparse_wire(settings: &Value) -> Value {
    let defaults = defaults();
    let nested: Vec<&str> = TABLES.raw["sparseNestedSettingsKeys"]
        .as_array()
        .map(|keys| keys.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut derived = json!({ "projectSettingsOverrides": settings["projectSettingsOverrides"] });
    derive_legacy_project_overrides(&mut derived);
    let mut sparse = Map::new();
    let Some(object) = settings.as_object() else {
        return Value::Object(sparse);
    };
    for (key, value) in object {
        if matches!(
            key.as_str(),
            "projectAgentBrowserAccessOverrides"
                | "projectAutoPullOverrides"
                | "projectScriptOverrides"
        ) {
            if !same_json(value, &derived[key]) {
                sparse.insert(key.clone(), value.clone());
            }
            continue;
        }
        let default = &defaults[key];
        if nested.contains(&key.as_str())
            && let (Some(value), Some(default)) = (value.as_object(), default.as_object())
        {
            let fields: Map<String, Value> = value
                .iter()
                .filter(|(field, value)| {
                    !default
                        .get(*field)
                        .is_some_and(|default| same_json(value, default))
                })
                .map(|(field, value)| (field.clone(), value.clone()))
                .collect();
            if !fields.is_empty() {
                sparse.insert(key.clone(), Value::Object(fields));
            }
            continue;
        }
        if defaults
            .get(key)
            .is_none_or(|default| !same_json(value, default))
        {
            sparse.insert(key.clone(), value.clone());
        }
    }
    Value::Object(sparse)
}

/// `writeFileStringAtomically`: a temporary file in a fresh folder beside the target, synced,
/// then renamed over it; a link is followed so the link stays.
fn write_atomically(path: &Path, contents: &str) -> std::io::Result<()> {
    use std::io::Write;
    let target = resolve_link(path);
    let directory = target
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    std::fs::create_dir_all(&directory)?;
    let temp_dir = temp_directory(&directory)?;
    let temp_path = temp_dir.join("contents.tmp");
    let result = (|| {
        {
            let mut file = std::fs::File::create(&temp_path)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::metadata(&target)
                    .map(|meta| meta.permissions().mode() & 0o777)
                    .unwrap_or(0o600);
                file.set_permissions(std::fs::Permissions::from_mode(mode))?;
            }
            file.write_all(contents.as_bytes())?;
            file.sync_all()?;
        }
        rename_with_retries(&temp_path, &target)
    })();
    let _ = std::fs::remove_dir_all(&temp_dir);
    result
}

fn resolve_link(path: &Path) -> PathBuf {
    let mut current = path.to_path_buf();
    for _ in 0..40 {
        match std::fs::read_link(&current) {
            Ok(target) => {
                current = match current.parent() {
                    Some(parent) if target.is_relative() => parent.join(target),
                    _ => target,
                };
            }
            Err(_) => break,
        }
    }
    current
}

fn temp_directory(directory: &Path) -> std::io::Result<PathBuf> {
    let seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or_default();
    for attempt in 0..100u128 {
        let name = format!(
            "t3-write-{:x}",
            seed.wrapping_add(attempt) ^ u128::from(std::process::id())
        );
        let candidate = directory.join(name);
        match std::fs::create_dir(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(std::io::Error::other("no free temporary folder name"))
}

/// Windows refuses a rename while another process has the file open; Node retries 20 times.
fn rename_with_retries(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut attempt = 0;
    loop {
        match std::fs::rename(from, to) {
            Err(error) if attempt < 20 && error.kind() == std::io::ErrorKind::PermissionDenied => {
                attempt += 1;
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            other => return other,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_patches_need_the_right_permissions() {
        let scopes = |patch: Value| plain_patch_scopes(&json!({ "patch": patch }));
        assert_eq!(scopes(json!({})), Some(vec!["settings:write"]));
        assert_eq!(
            scopes(json!({ "defaultAutoPull": true })),
            Some(vec!["settings:write"])
        );
        assert_eq!(
            scopes(json!({ "enablePreviewTunnel": true })),
            Some(vec!["access:write"])
        );
        assert_eq!(
            scopes(json!({ "enablePreviewTunnel": true, "defaultAutoPull": true })),
            Some(vec!["settings:write", "access:write"])
        );
        assert_eq!(
            scopes(json!({ "providerInstances": {}, "defaultAutoPull": true })),
            Some(vec!["settings:write", "providers:manage"])
        );
        assert_eq!(scopes(json!({ "mcpServers": {} })), None);
        // Dropped while decoding, so they need nothing more.
        assert_eq!(
            scopes(json!({ "defaultTheme": "x", "enablePreviewTunnel": true })),
            Some(vec!["access:write"])
        );
        assert_eq!(
            plain_patch_scopes(&json!({ "patch": {}, "providerInstanceMutation": {} })),
            None
        );
        let remove = json!({ "operation": "remove", "instanceId": "x" });
        assert_eq!(
            plain_patch_scopes(&json!({ "patch": {}, "providerInstanceMutation": remove })),
            Some(vec!["providers:manage"])
        );
    }

    #[test]
    fn presets_match_the_defaults() {
        let defaults = defaults();
        let resolved = resolve_server_background_activity(&defaults);
        assert!(resolved.same(&preset("balanced")));
        assert_eq!(
            normalize_server_background_activity(&defaults),
            defaults["backgroundActivity"]
        );
    }

    #[test]
    fn defaults_strip_to_nothing() {
        let defaults = defaults();
        let mut normalized = normalize_settings(defaults.clone()).unwrap();
        // `idleCompaction` is not a default; Node writes it like this too.
        assert_eq!(
            strip_defaults(&normalized, &defaults),
            Some(json!({ "idleCompaction": "onReturn" }))
        );
        normalized.as_object_mut().unwrap().remove("idleCompaction");
        assert_eq!(strip_defaults(&normalized, &defaults), None);
    }

    #[test]
    fn patches_decode_as_node_decodes_them() {
        let patch = |patch: Value| decoded_patch(&json!({ "patch": patch }));
        assert!(patch(json!({ "defaultAutoPull": "yes" })).is_err());
        assert!(patch(json!({ "agentFeedback": {} })).is_err());
        assert_eq!(
            patch(json!({ "environmentName": " padded ", "defaultTheme": "x" })).unwrap(),
            *json!({ "environmentName": "padded" }).as_object().unwrap()
        );
        assert!(patch(json!({ "mcpServers": {} })).is_err());
    }
}
