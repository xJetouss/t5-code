//! Provider snapshots that need no live check: the shared builder (`buildServerProvider`),
//! identity stamping (`withInstanceIdentity`), models from settings (`providerModelsFromSettings`),
//! the snapshot of an instance that cannot run (`buildUnavailableProviderSnapshot`), and each
//! driver's placeholder before its first check (`makePending…Provider`).

use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

use serde_json::{Map, Value, json};

static MODEL_CAPABILITIES: LazyLock<t5_schema::Schema> = LazyLock::new(|| {
    t5_schema::Schema::named("ModelCapabilities").expect("shapes.json exports ModelCapabilities")
});
static CODEX_SETTINGS: LazyLock<t5_schema::Schema> = LazyLock::new(|| {
    t5_schema::Schema::named("CodexSettings").expect("shapes.json exports CodexSettings")
});

/// `ServerProviderPresentation`.
#[derive(Default)]
pub struct Presentation<'a> {
    pub display_name: &'a str,
    pub badge_label: Option<&'a str>,
    pub show_interaction_mode_toggle: Option<bool>,
    pub reports_context_window: Option<bool>,
    pub supported_runtime_modes: Option<Vec<Value>>,
    pub supports_conversation_rollback: Option<bool>,
}

/// `ProviderProbeResult`.
pub struct Probe<'a> {
    pub installed: bool,
    pub version: Option<&'a str>,
    pub status: &'a str,
    pub auth: Value,
    pub message: Option<&'a str>,
}

/// `buildServerProvider` without a driver (no version advisory).
pub fn build_server_provider(
    presentation: &Presentation,
    enabled: bool,
    checked_at: &str,
    models: Vec<Value>,
    slash_commands: Vec<Value>,
    skills: Vec<Value>,
    probe: &Probe,
) -> Map<String, Value> {
    let mut out = Map::new();
    out.insert("displayName".into(), json!(presentation.display_name));
    if let Some(value) = presentation.supports_conversation_rollback {
        out.insert("supportsConversationRollback".into(), json!(value));
    }
    if let Some(label) = presentation.badge_label.filter(|label| !label.is_empty()) {
        out.insert("badgeLabel".into(), json!(label));
    }
    if let Some(value) = presentation.show_interaction_mode_toggle {
        out.insert("showInteractionModeToggle".into(), json!(value));
    }
    if let Some(value) = presentation.reports_context_window {
        out.insert("reportsContextWindow".into(), json!(value));
    }
    if let Some(modes) = &presentation.supported_runtime_modes {
        out.insert("supportedRuntimeModes".into(), Value::Array(modes.clone()));
    }
    out.insert("enabled".into(), json!(enabled));
    out.insert("installed".into(), json!(probe.installed));
    out.insert("version".into(), json!(probe.version));
    out.insert(
        "status".into(),
        json!(if enabled { probe.status } else { "disabled" }),
    );
    out.insert("auth".into(), probe.auth.clone());
    out.insert(
        "setup".into(),
        json!({"canAuthenticate": false, "canInstall": false}),
    );
    out.insert("checkedAt".into(), json!(checked_at));
    if let Some(message) = probe.message.filter(|message| !message.is_empty()) {
        out.insert("message".into(), json!(message));
    }
    out.insert("models".into(), Value::Array(models));
    out.insert("slashCommands".into(), Value::Array(slash_commands));
    out.insert("skills".into(), Value::Array(skills));
    out
}

/// `withInstanceIdentity`.
pub fn with_instance_identity(
    mut draft: Map<String, Value>,
    instance_id: &str,
    driver: &str,
    display_name: Option<&str>,
    accent_color: Option<&str>,
    continuation_group_key: &str,
) -> Map<String, Value> {
    draft.insert("instanceId".into(), json!(instance_id));
    draft.insert("driver".into(), json!(driver));
    if let Some(name) = display_name.filter(|name| !name.is_empty()) {
        draft.insert("displayName".into(), json!(name));
    }
    if let Some(color) = accent_color.filter(|color| !color.is_empty()) {
        draft.insert("accentColor".into(), json!(color));
    }
    draft.insert(
        "continuation".into(),
        json!({ "groupKey": continuation_group_key }),
    );
    draft
}

/// `buildUnavailableProviderSnapshot`: an instance whose driver is missing, blocked, misconfigured
/// or waiting for its secrets.
pub fn unavailable_snapshot(
    driver: &str,
    instance_id: &str,
    display_name: Option<&str>,
    accent_color: Option<&str>,
    reason: &str,
    checked_at: &str,
) -> Value {
    let display_name = display_name
        .map(|name| name.trim_matches(crate::js_space))
        .filter(|name| !name.is_empty())
        .unwrap_or(driver);
    let mut base = build_server_provider(
        &Presentation {
            display_name,
            ..Presentation::default()
        },
        false,
        checked_at,
        Vec::new(),
        Vec::new(),
        Vec::new(),
        &Probe {
            installed: false,
            version: None,
            status: "error",
            auth: json!({"status": "unknown"}),
            message: Some(reason),
        },
    );
    base.shift_remove("setup");
    base.insert("instanceId".into(), json!(instance_id));
    if let Some(color) = accent_color.filter(|color| !color.is_empty()) {
        base.insert("accentColor".into(), json!(color));
    }
    base.insert("driver".into(), json!(driver));
    base.insert("availability".into(), json!("unavailable"));
    base.insert("unavailableReason".into(), json!(reason));
    Value::Object(base)
}

/// `readCustomModelEntries`: slugs and names trimmed, duplicates and blanks dropped, capabilities
/// kept only when they decode.
fn custom_model_entries(value: &Value) -> Vec<(String, String, Value)> {
    let Some(items) = value.as_array() else {
        return Vec::new();
    };
    let mut seen = Vec::new();
    let mut entries = Vec::new();
    for raw in items {
        let record = match raw {
            Value::String(slug) => json!({ "slug": slug }),
            Value::Object(_) => raw.clone(),
            _ => continue,
        };
        let trimmed = |value: &Value| {
            value
                .as_str()
                .map(|text| text.trim_matches(crate::js_space).to_owned())
                .filter(|text| !text.is_empty())
        };
        let Some(slug) = trimmed(&record["slug"]) else {
            continue;
        };
        if seen.contains(&slug) {
            continue;
        }
        seen.push(slug.clone());
        let name = trimmed(&record["name"]).unwrap_or_else(|| slug.clone());
        let capabilities = match &record["capabilities"] {
            Value::Null => Value::Null,
            capabilities => match MODEL_CAPABILITIES.normalize(capabilities) {
                Ok(decoded) => json!({
                    "optionDescriptors": decoded.get("optionDescriptors").cloned().unwrap_or(json!([]))
                }),
                Err(_) => Value::Null,
            },
        };
        entries.push((slug, name, capabilities));
    }
    entries
}

/// `providerModelsFromSettings`: built-in models (renamed where a custom entry names them), then
/// the custom ones.
pub fn models_from_settings(
    built_in: &[Value],
    custom_models: &Value,
    custom_capabilities: &Value,
) -> Vec<Value> {
    let entries = custom_model_entries(custom_models);
    if entries.is_empty() {
        return built_in.to_vec();
    }
    let mut models: Vec<Value> = built_in
        .iter()
        .map(|model| {
            let renamed = entries
                .iter()
                .find(|(slug, name, _)| name != slug && model["slug"] == json!(slug));
            match (renamed, model.as_object()) {
                (Some((_, name, _)), Some(object)) => {
                    let mut object = object.clone();
                    object.shift_remove("shortName");
                    object.insert("name".into(), json!(name));
                    Value::Object(object)
                }
                _ => model.clone(),
            }
        })
        .collect();
    let mut seen: Vec<Value> = models.iter().map(|model| model["slug"].clone()).collect();
    for (slug, name, capabilities) in entries {
        if seen.contains(&json!(slug)) {
            continue;
        }
        seen.push(json!(slug));
        let capabilities = if capabilities.is_null() {
            custom_capabilities.clone()
        } else {
            capabilities
        };
        models.push(json!({
            "slug": slug,
            "name": name,
            "isCustom": true,
            "capabilities": capabilities,
        }));
    }
    models
}

/// Node's `path.resolve` for one path on this machine's platform.
pub fn resolve_path(cwd: &Path, path: &str) -> String {
    let joined = if Path::new(path).is_absolute() {
        PathBuf::from(path)
    } else if cfg!(windows) && (path.starts_with('\\') || path.starts_with('/')) {
        let mut root = PathBuf::new();
        if let Some(prefix) = cwd.components().next() {
            root.push(prefix.as_os_str());
        }
        root.push(path);
        root
    } else {
        cwd.join(path)
    };
    let mut parts: Vec<Component> = Vec::new();
    for component in joined.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(parts.last(), Some(Component::Normal(_))) {
                    parts.pop();
                }
            }
            other => parts.push(other),
        }
    }
    let mut out = PathBuf::new();
    for part in parts {
        out.push(part.as_os_str());
    }
    let text = out.to_string_lossy().into_owned();
    if cfg!(windows) {
        text.replace('/', "\\")
    } else {
        text
    }
}

/// `expandHomePath` from `provider-core`: `~` and `~/…` (or `~\…`) under the home folder.
pub fn expand_home_path(value: &str, home: &str) -> String {
    if value == "~" {
        return home.to_owned();
    }
    if let Some(rest) = value
        .strip_prefix("~/")
        .or_else(|| value.strip_prefix("~\\"))
    {
        return resolve_path(Path::new(home), rest);
    }
    value.to_owned()
}

/// What a placeholder needs to know about the machine.
pub struct Host<'a> {
    pub home: &'a str,
    pub cwd: &'a Path,
    /// The instance's environment merged over the server's, already resolved.
    pub environment: &'a Map<String, Value>,
    pub checked_at: &'a str,
}

/// An instance entry from `instance_config_map`, ready for its driver.
pub struct Entry<'a> {
    pub instance_id: &'a str,
    pub entry: &'a Value,
}

impl Entry<'_> {
    fn text(&self, key: &str) -> Option<&str> {
        self.entry[key].as_str()
    }

    /// `resolveEntryEnabled`.
    fn enabled(&self, typed_config: &Value) -> bool {
        let raw = self.entry["config"]
            .as_object()
            .and_then(|config| config.get("enabled"))
            .and_then(Value::as_bool);
        let instance = self.entry["enabled"].as_bool();
        if instance == Some(false) || raw == Some(false) {
            return false;
        }
        instance
            .or_else(|| typed_config["enabled"].as_bool())
            .unwrap_or(true)
    }
}

static CLAUDE_SETTINGS: LazyLock<t5_schema::Schema> = LazyLock::new(|| {
    t5_schema::Schema::named("ClaudeSettings").expect("shapes.json exports ClaudeSettings")
});

/// `withUltracodeToggle`: Ultracode leaves the effort list (it ran at Extra High) and becomes a
/// switch of its own after it.
pub fn with_ultracode_toggle(capabilities: &Value) -> Value {
    let empty = Vec::new();
    let descriptors = capabilities["optionDescriptors"]
        .as_array()
        .unwrap_or(&empty);
    let Some(effort_index) = descriptors.iter().position(|descriptor| {
        descriptor["id"] == "effort"
            && descriptor["type"] == "select"
            && descriptor["options"]
                .as_array()
                .is_some_and(|options| options.iter().any(|option| option["id"] == "ultracode"))
    }) else {
        return capabilities.clone();
    };
    let effort = &descriptors[effort_index];
    let options = effort["options"].as_array().unwrap_or(&empty);
    let truthy = |value: &Value| match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(text) => !text.is_empty(),
        _ => true,
    };
    let default_id = match &effort["currentValue"] {
        Value::Null => options
            .iter()
            .find(|option| truthy(&option["isDefault"]))
            .map(|option| option["id"].clone())
            .unwrap_or(Value::Null),
        current => current.clone(),
    };
    let ultracode_by_default = default_id == "ultracode";
    let has_xhigh = options.iter().any(|option| option["id"] == "xhigh");
    let mut next_options = Vec::new();
    for option in options {
        let mut rest = option.as_object().cloned().unwrap_or_default();
        let is_default = rest.shift_remove("isDefault").unwrap_or(Value::Null);
        if option["id"] == "ultracode" {
            if !has_xhigh {
                let mut xhigh = json!({"id": "xhigh", "label": "Extra High"});
                if truthy(&is_default) {
                    xhigh["isDefault"] = is_default;
                }
                next_options.push(xhigh);
            }
            continue;
        }
        if ultracode_by_default && option["id"] == "xhigh" {
            rest.insert("isDefault".into(), json!(true));
        } else if truthy(&is_default) && !ultracode_by_default {
            rest.insert("isDefault".into(), is_default);
        }
        next_options.push(Value::Object(rest));
    }
    let mut next_effort = effort.as_object().cloned().unwrap_or_default();
    if effort["currentValue"] == "ultracode" {
        next_effort.insert("currentValue".into(), json!("xhigh"));
    }
    next_effort.insert("options".into(), Value::Array(next_options));
    let mut toggle = json!({"id": "ultracode", "label": "Ultracode", "type": "boolean"});
    if ultracode_by_default {
        toggle["currentValue"] = json!(true);
    }
    let mut next = descriptors.clone();
    next.splice(
        effort_index..=effort_index,
        [Value::Object(next_effort), toggle],
    );
    json!({ "optionDescriptors": next })
}

/// `tryResolveClaudeModelCatalog`: the catalog's models as Claude serves them.
fn claude_catalog_models(catalog: Option<Value>) -> Option<Vec<Value>> {
    let catalog = catalog?;
    let mut models = Vec::new();
    for entry in catalog["models"].as_array()? {
        let or_empty = |value: &Value| {
            if value.is_null() {
                json!({})
            } else {
                value.clone()
            }
        };
        let profile = or_empty(&entry["profileAdapter"]);
        if !crate::manifest::claude_profile_adapter_valid(&profile)
            || !crate::manifest::claude_model_adapter_valid(&or_empty(&entry["adapter"]))
        {
            return None;
        }
        // `catalogServerModel`.
        let mut model = Map::new();
        model.insert("slug".into(), entry["slug"].clone());
        model.insert("name".into(), entry["name"].clone());
        for key in ["shortName", "subProvider"] {
            if entry[key].as_str().is_some_and(|text| !text.is_empty()) {
                model.insert(key.into(), entry[key].clone());
            }
        }
        for key in ["aliases", "badge"] {
            if let Some(value) = entry.get(key).filter(|value| !value.is_null()) {
                model.insert(key.into(), value.clone());
            }
        }
        model.insert("isCustom".into(), json!(false));
        if catalog["defaultChatModel"].is_string() && catalog["defaultChatModel"] == entry["slug"] {
            model.insert("isDefault".into(), json!(true));
        }
        if entry["status"] == "legacy" {
            model.insert("isLegacy".into(), json!(true));
        }
        model.insert(
            "capabilities".into(),
            with_ultracode_toggle(&entry["capabilities"]),
        );
        let fixed = &profile["claudeCode"]["fixedContextWindowTokens"];
        if fixed
            .as_f64()
            .is_some_and(|n| n.fract() == 0.0 && n > 0.0 && n.is_finite())
        {
            model.insert("contextWindowTokens".into(), fixed.clone());
        }
        models.push(Value::Object(model));
    }
    Some(models)
}

/// `resolveClaudeModelCatalog` on the manifest Node uses: its Claude models, else the bundled ones.
pub fn claude_models(manifest: &Value, now_ms: f64) -> Vec<Value> {
    claude_catalog_models(crate::manifest::resolve_catalog(
        manifest,
        "claudeAgent",
        now_ms,
    ))
    .or_else(|| {
        claude_catalog_models(crate::manifest::resolve_catalog(
            &crate::manifest::BUNDLED,
            "claudeAgent",
            now_ms,
        ))
    })
    .unwrap_or_default()
}

/// `fs.realpath`: the path with links resolved, as Windows names it; the path itself when it
/// does not exist.
fn real_path(path: &str) -> String {
    match std::fs::canonicalize(path) {
        Ok(real) => {
            let real = real.to_string_lossy().into_owned();
            if let Some(unc) = real.strip_prefix(r"\\?\UNC\") {
                format!(r"\\{unc}")
            } else {
                real.strip_prefix(r"\\?\")
                    .map(str::to_owned)
                    .unwrap_or(real)
            }
        }
        Err(_) => path.to_owned(),
    }
}

/// The Claude driver's snapshot before its first check (`ClaudeDriver.create` with
/// `makePendingClaudeProvider`). `None` when the config does not decode.
pub fn pending_claude(entry: &Entry, host: &Host, manifest: &Value) -> Option<Value> {
    let config = CLAUDE_SETTINGS
        .normalize(entry.entry.get("config").unwrap_or(&json!({})))
        .ok()?;
    let enabled = entry.enabled(&config);
    let text = |key: &str| config[key].as_str().unwrap_or_default().to_owned();
    // `resolveClaudeHomePath`, then the real path for the continuation key.
    let home_path = text("homePath");
    let inherited = host
        .environment
        .get("CLAUDE_CONFIG_DIR")
        .and_then(Value::as_str)
        .map(crate::js_trim)
        .unwrap_or_default();
    let resolved_home = if !crate::js_trim(&home_path).is_empty() {
        resolve_path(
            host.cwd,
            &expand_home_path(crate::js_trim(&home_path), host.home),
        )
    } else if !inherited.is_empty() {
        resolve_path(host.cwd, inherited)
    } else {
        resolve_path(host.cwd, &resolve_path(Path::new(host.home), ".claude"))
    };
    let continuation_key = format!("claude:home:{}", real_path(&resolved_home));

    let now_ms = crate::manifest::parse_date(host.checked_at).unwrap_or_default();
    let mut models = models_from_settings(
        &claude_models(manifest, now_ms),
        &config["customModels"],
        &json!({"optionDescriptors": []}),
    );
    for model in &mut models {
        if model["isCustom"] == true {
            model["capabilities"] = with_ultracode_toggle(&model["capabilities"]);
        }
    }
    let presentation = Presentation {
        display_name: "Claude",
        show_interaction_mode_toggle: Some(true),
        reports_context_window: Some(true),
        ..Presentation::default()
    };
    let message = if enabled {
        "Claude provider status has not been checked in this session yet."
    } else {
        "Claude is disabled in T5 Code settings."
    };
    let draft = build_server_provider(
        &presentation,
        enabled,
        host.checked_at,
        models,
        Vec::new(),
        Vec::new(),
        &Probe {
            installed: false,
            version: None,
            status: "warning",
            auth: json!({"status": "unknown"}),
            message: Some(message),
        },
    );
    let mut stamped = with_instance_identity(
        draft,
        entry.instance_id,
        "claudeAgent",
        entry.text("displayName"),
        entry.text("accentColor"),
        &continuation_key,
    );
    let binary_path = text("binaryPath");
    let binary_path = crate::js_trim(&binary_path);
    stamped.insert(
        "setup".into(),
        json!({
            "canAuthenticate": true,
            "canInstall": binary_path.is_empty() || binary_path == "claude",
        }),
    );
    Some(Value::Object(stamped))
}

static PLACEHOLDERS: LazyLock<Value> = LazyLock::new(|| {
    let tables: Value =
        serde_json::from_str(include_str!("../tables.json")).expect("tables.json is valid JSON");
    tables["placeholders"].clone()
});

/// The schema name of a driver's settings in shapes.json.
fn settings_schema(driver: &str) -> Option<&'static str> {
    Some(match driver {
        "fx" => "FxSettings",
        "kiro" => "KiroSettings",
        "pi" => "PiSettings",
        "cursor" => "CursorSettings",
        "muse" => "MuseSettings",
        "opencode" => "OpenCodeSettings",
        _ => return None,
    })
}

/// The snapshot before the first check of a driver whose placeholder Node builds from
/// `enabled` and the custom models alone (fx, Kiro, Pi, Cursor, Muse, OpenCode), from the
/// templates `gen-provider-tables.ts` records. `None` for other drivers or a config that does
/// not decode.
pub fn pending_from_template(driver: &str, entry: &Entry, host: &Host) -> Option<Value> {
    let template = PLACEHOLDERS.get(driver)?;
    let schema = t5_schema::Schema::named(settings_schema(driver)?)?;
    let config = schema
        .normalize(entry.entry.get("config").unwrap_or(&json!({})))
        .ok()?;
    let enabled = entry.enabled(&config);
    let mut draft = template[if enabled { "enabled" } else { "disabled" }]
        .as_object()?
        .clone();
    draft.insert("checkedAt".into(), json!(host.checked_at));
    if let Some(advisory) = draft.get_mut("versionAdvisory") {
        advisory["checkedAt"] = json!(host.checked_at);
    }
    let built_in = draft["models"].as_array().cloned().unwrap_or_default();
    draft.insert(
        "models".into(),
        Value::Array(models_from_settings(
            &built_in,
            &config["customModels"],
            &template["customCapabilities"],
        )),
    );
    if driver == "opencode" && !enabled {
        // The instance's own custom provider runs on a spawned server, so its URL is cleared.
        let custom_base = config["customProviderBaseUrl"]
            .as_str()
            .map(crate::js_trim)
            .unwrap_or_default();
        let server_url = if custom_base.is_empty() {
            config["serverUrl"].as_str().unwrap_or_default()
        } else {
            ""
        };
        if !crate::js_trim(server_url).is_empty() {
            draft.insert("message".into(), template["disabledWithServerUrl"].clone());
        }
    }
    let mut display_name = entry.text("displayName");
    if driver == "cursor" {
        let uses_api_key = host
            .environment
            .get("CURSOR_API_KEY")
            .and_then(Value::as_str)
            .is_some_and(|key| !crate::js_trim(key).is_empty());
        draft.insert(
            "setup".into(),
            json!({"canAuthenticate": !uses_api_key, "canInstall": false}),
        );
        if let Some(auth) = draft.get_mut("auth").and_then(Value::as_object_mut) {
            auth.insert("canLogout".into(), json!(!uses_api_key));
        }
        if entry.entry.get("displayName").is_none_or(Value::is_null) {
            display_name = Some("Grok Build");
        }
    }
    let stamped = with_instance_identity(
        draft,
        entry.instance_id,
        driver,
        display_name,
        entry.text("accentColor"),
        &format!("{driver}:instance:{}", entry.instance_id),
    );
    Some(Value::Object(stamped))
}

const CODEX_COMPACT: &str = "Summarize the conversation and reduce context usage";

/// The Codex driver's snapshot before its first check (`CodexDriver.create` with
/// `makePendingCodexProvider`), for an instance in the `existing` setup mode. `None` when Rust
/// cannot build it the way Node does yet (the managed setup mode, a config that does not decode).
pub fn pending_codex(entry: &Entry, host: &Host) -> Option<Value> {
    let config = CODEX_SETTINGS
        .normalize(entry.entry.get("config").unwrap_or(&json!({})))
        .ok()?;
    if config["setupMode"] == "managed" {
        return None;
    }
    let enabled = entry.enabled(&config);
    let text = |key: &str| config[key].as_str().unwrap_or_default().to_owned();
    let mut home_path = text("homePath");
    if home_path.trim_matches(crate::js_space).is_empty()
        && let Some(codex_home) = host.environment.get("CODEX_HOME").and_then(Value::as_str)
        && !codex_home.trim_matches(crate::js_space).is_empty()
    {
        home_path = codex_home.to_owned();
    }
    // `resolveCodexHomeLayout`.
    let shared_home = if home_path.trim_matches(crate::js_space).is_empty() {
        resolve_path(host.cwd, &resolve_path(Path::new(host.home), ".codex"))
    } else {
        resolve_path(host.cwd, &expand_home_path(&home_path, host.home))
    };
    let continuation_key = format!("codex:home:{shared_home}");

    let models = models_from_settings(&[], &config["customModels"], &Value::Null);
    let presentation = Presentation {
        display_name: "Codex",
        show_interaction_mode_toggle: Some(true),
        reports_context_window: Some(true),
        ..Presentation::default()
    };
    let slash_commands = if enabled {
        vec![
            json!({"name": "compact", "description": CODEX_COMPACT}),
            json!({"name": "goal", "description": "Set a goal Codex keeps working toward until it is done", "input": {"hint": "Objective, or pause, resume, clear"}}),
            json!({"name": "feedback", "description": "Send this thread and Codex logs to OpenAI", "input": {"hint": "Describe the issue (optional)"}}),
        ]
    } else {
        Vec::new()
    };
    let message = if enabled {
        "Codex provider status has not been checked in this session yet."
    } else {
        "Codex is disabled in T5 Code settings."
    };
    let draft = build_server_provider(
        &presentation,
        enabled,
        host.checked_at,
        models,
        slash_commands,
        Vec::new(),
        &Probe {
            installed: false,
            version: None,
            status: "warning",
            auth: json!({"status": "unknown"}),
            message: Some(message),
        },
    );
    let mut stamped = with_instance_identity(
        draft,
        entry.instance_id,
        "codex",
        entry.text("displayName"),
        entry.text("accentColor"),
        &continuation_key,
    );
    let binary_path = text("binaryPath");
    let binary_path = binary_path.trim_matches(crate::js_space);
    stamped.insert(
        "setup".into(),
        json!({
            "canAuthenticate": true,
            "canInstall": binary_path.is_empty() || binary_path == "codex",
        }),
    );
    Some(Value::Object(stamped))
}

/// `officialAcpRegistryIconUrlForAgentId`: the registry CDN icon of a well-formed agent ID.
pub fn official_acp_registry_icon_url(agent_id: &str) -> Option<String> {
    let mut chars = agent_id.chars();
    let first = chars.next()?;
    let allowed = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    (allowed(first) && chars.all(|c| allowed(c) || matches!(c, '.' | '_' | '-')))
        .then(|| format!("https://cdn.agentclientprotocol.com/registry/v1/latest/{agent_id}.svg"))
}

/// The ACP Registry driver's snapshot before its first check (`buildInitialAcpRegistrySnapshot`
/// through `baseSnapshot`). `None` when the config does not decode.
pub fn pending_acp_registry(entry: &Entry, host: &Host) -> Option<Value> {
    let schema = t5_schema::Schema::named("AcpRegistrySettings")?;
    let config = schema
        .normalize(entry.entry.get("config").unwrap_or(&json!({})))
        .ok()?;
    let enabled = entry.enabled(&config);
    let empty = json!({ "optionDescriptors": [] });
    let mut out = Map::new();
    out.insert("instanceId".into(), json!(entry.instance_id));
    out.insert("driver".into(), json!("acpRegistry"));
    // JS truthiness: an empty name or color is left out.
    for key in ["displayName", "accentColor"] {
        if let Some(text) = entry.text(key).filter(|text| !text.is_empty()) {
            out.insert(key.into(), json!(text));
        }
    }
    if config["source"] != "local" {
        if let Some(icon) =
            official_acp_registry_icon_url(config["agentId"].as_str().unwrap_or_default())
        {
            out.insert("iconUrl".into(), json!(icon));
        }
    }
    out.insert(
        "continuation".into(),
        json!({ "groupKey": format!("acpRegistry:instance:{}", entry.instance_id) }),
    );
    out.insert("enabled".into(), json!(enabled));
    out.insert("installed".into(), json!(false));
    out.insert("version".into(), Value::Null);
    out.insert(
        "status".into(),
        json!(if enabled { "warning" } else { "disabled" }),
    );
    out.insert(
        "auth".into(),
        json!({ "status": "unknown", "canLogout": false }),
    );
    out.insert("checkedAt".into(), json!(host.checked_at));
    out.insert(
        "setup".into(),
        json!({ "canInstall": false, "canAuthenticate": false }),
    );
    out.insert(
        "message".into(),
        json!(if enabled {
            "Checking ACP Registry agent readiness..."
        } else {
            "ACP Registry is disabled in T5 Code settings."
        }),
    );
    let built_in = [json!({
        "slug": "default",
        "name": "Default",
        "isCustom": false,
        "isDefault": true,
        "capabilities": empty,
    })];
    out.insert(
        "models".into(),
        Value::Array(models_from_settings(
            &built_in,
            &config["customModels"],
            &empty,
        )),
    );
    out.insert("slashCommands".into(), json!([]));
    out.insert("skills".into(), json!([]));
    Some(Value::Object(out))
}
