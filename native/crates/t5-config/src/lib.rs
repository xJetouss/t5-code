//! T5's server configuration (`apps/server/src/cli/config.ts` `resolveServerConfig`): command-line
//! flags over `T3CODE_*` variables over the desktop's bootstrap envelope, the derived state paths,
//! and the OpenTelemetry endpoints.

pub mod env;
pub mod folders;
pub mod observability;
pub mod otel;

use serde_json::{Map, Value, json};
use t5_shell::network::{is_wildcard_host, normalize_hostname};
use t5_shell::path::{self, Style};

pub use env::{ConfigError, Lookup};

/// `ServerConfig.DEFAULT_PORT`.
pub const DEFAULT_PORT: u16 = 3773;

/// The command-line flags; None where a flag was not given.
#[derive(Clone, Debug, Default)]
pub struct Flags {
    pub mode: Option<String>,
    pub port: Option<u16>,
    pub host: Option<String>,
    pub base_dir: Option<String>,
    pub cwd: Option<String>,
    pub dev_url: Option<String>,
    pub no_browser: Option<bool>,
    pub bootstrap_fd: Option<i64>,
    pub auto_bootstrap_project_from_cwd: Option<bool>,
    pub log_web_socket_events: Option<bool>,
    pub tailscale_serve_enabled: Option<bool>,
    pub tailscale_serve_port: Option<u16>,
    pub lan: Option<bool>,
}

/// `selectAutomaticPort(preferred, host)`.
pub type SelectPort<'a> = dyn Fn(u16, Option<&str>) -> Result<u16, ConfigError> + 'a;

/// What the resolution reads from its host besides the environment.
pub struct Host<'a> {
    pub style: Style,
    pub home: String,
    /// `process.cwd()`.
    pub process_cwd: String,
    /// The bundled web client, when one ships with this server.
    pub static_dir: Option<String>,
    /// Whether T3's service launcher started this server.
    pub service_launcher_managed: bool,
    /// `selectAutomaticPort(preferred, host)`.
    pub select_port: &'a SelectPort<'a>,
}

/// `startupPresentation` and the other options of `resolveServerConfig`.
#[derive(Clone, Debug, Default)]
pub struct Options {
    pub headless: bool,
    pub force_auto_bootstrap_project_from_cwd: Option<bool>,
}

/// `DesktopBackendBootstrap`, decoded from one JSON line; None where it does not decode.
pub fn decode_bootstrap(line: &str) -> Option<Map<String, Value>> {
    let raw: Value = serde_json::from_str(line).ok()?;
    let raw = raw.as_object()?;
    let mut out = Map::new();
    let positive = |value: &Value| {
        value
            .as_f64()
            .and_then(env::safe_integer)
            .is_some_and(|v| v >= 1)
    };
    let port = |value: &Value| {
        value
            .as_f64()
            .and_then(env::safe_integer)
            .is_some_and(|v| (1..=65_535).contains(&v))
    };
    let mut take = |key: &str, required: bool, check: &dyn Fn(&Value) -> bool| -> Option<()> {
        match raw.get(key) {
            Some(value) if check(value) => {
                // `3773.0` is the number 3773 in JS.
                let value = match value.as_f64().and_then(env::safe_integer) {
                    Some(integer) if value.is_number() => json!(integer),
                    _ => value.clone(),
                };
                out.insert(key.to_owned(), value);
                Some(())
            }
            None if !required => Some(()),
            _ => None,
        }
    };
    take("mode", true, &|v| v == "desktop")?;
    take("noBrowser", true, &Value::is_boolean)?;
    take("port", true, &port)?;
    take("t3Home", false, &Value::is_string)?;
    take("host", true, &Value::is_string)?;
    take("desktopBootstrapToken", true, &Value::is_string)?;
    take("desktopBootstrapSecret", false, &Value::is_string)?;
    take("desktopReadinessSecret", false, &Value::is_string)?;
    take("shellEnvironmentPrepared", false, &Value::is_boolean)?;
    take("tailscaleServeEnabled", true, &Value::is_boolean)?;
    take("tailscaleServePort", true, &port)?;
    take("otlpTracesUrl", false, &Value::is_string)?;
    take("otlpMetricsUrl", false, &Value::is_string)?;
    take("otlpLogsUrl", false, &Value::is_string)?;
    take("desktopTelemetryFd", false, &positive)?;
    take("desktopTelemetryControlFd", false, &positive)?;
    take("desktopAppUpdate", false, &Value::is_boolean)?;
    take("desktopBrowserFd", false, &positive)?;
    take("desktopBrowserControlFd", false, &positive)?;
    if let Some(value) = raw.get("resourceMonitorPath") {
        let trimmed = value.as_str().map(t5_shell::js_trim)?;
        if trimmed.is_empty() {
            return None;
        }
        out.insert("resourceMonitorPath".into(), json!(trimmed));
    }
    // Schema keeps the struct's key order.
    let order = [
        "mode",
        "noBrowser",
        "port",
        "t3Home",
        "host",
        "desktopBootstrapToken",
        "desktopBootstrapSecret",
        "desktopReadinessSecret",
        "shellEnvironmentPrepared",
        "tailscaleServeEnabled",
        "tailscaleServePort",
        "otlpTracesUrl",
        "otlpMetricsUrl",
        "otlpLogsUrl",
        "desktopTelemetryFd",
        "desktopTelemetryControlFd",
        "desktopAppUpdate",
        "desktopBrowserFd",
        "desktopBrowserControlFd",
        "resourceMonitorPath",
    ];
    let mut ordered = Map::new();
    for key in order {
        if let Some(value) = out.remove(key) {
            ordered.insert(key.to_owned(), value);
        }
    }
    Some(ordered)
}

/// `expandHomePath`.
pub fn expand_home_path(style: Style, home: &str, input: &str) -> String {
    if input == "~" {
        return home.to_owned();
    }
    match input
        .strip_prefix("~/")
        .or_else(|| input.strip_prefix("~\\"))
    {
        Some(rest) => path::join(style, &[home, rest]),
        None => input.to_owned(),
    }
}

/// `resolveBaseDir`: the fork keeps its data in `~/.t3-fork`.
pub fn resolve_base_dir(style: Style, home: &str, raw: Option<&str>) -> String {
    match raw.map(t5_shell::js_trim).filter(|raw| !raw.is_empty()) {
        None => path::join(style, &[home, ".t3-fork"]),
        Some(raw) => path::resolve(style, &expand_home_path(style, home, raw)),
    }
}

/// `path.parse(path).root`.
fn parse_root(style: Style, input: &str) -> String {
    let bytes = input.as_bytes();
    let separator = |b: u8| b == b'/' || (style == Style::Win32 && b == b'\\');
    if style == Style::Posix {
        return if bytes.first() == Some(&b'/') {
            "/".into()
        } else {
            String::new()
        };
    }
    if bytes.is_empty() {
        return String::new();
    }
    if separator(bytes[0]) {
        // `\\server\share\` (UNC) or a lone separator.
        if bytes.len() > 1 && separator(bytes[1]) {
            let mut at = 2;
            let start = at;
            while at < bytes.len() && !separator(bytes[at]) {
                at += 1;
            }
            if at < bytes.len() && at != start {
                at += 1;
                let share = at;
                while at < bytes.len() && !separator(bytes[at]) {
                    at += 1;
                }
                if at == bytes.len() {
                    return input.to_owned();
                }
                if at != share {
                    return input[..=at].to_owned();
                }
            }
        }
        return input[..1].to_owned();
    }
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        if bytes.len() >= 3 && separator(bytes[2]) {
            return input[..3].to_owned();
        }
        return input[..2].to_owned();
    }
    String::new()
}

/// `normalizeServerCwdArgument`: leading blanks stay only where trimming them would make the
/// folder absolute.
pub fn normalize_cwd_argument(style: Style, home: &str, argument: &str) -> String {
    let cwd = argument.trim_end_matches(is_js_space);
    let trimmed = cwd.trim_start_matches(is_js_space);
    if cwd == trimmed || trimmed == "." || trimmed == ".." {
        return trimmed.to_owned();
    }
    if parse_root(style, &expand_home_path(style, home, trimmed)).is_empty() {
        cwd.to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn is_js_space(c: char) -> bool {
    t5_shell::js_trim(c.encode_utf8(&mut [0; 4])).is_empty()
}

/// `deriveServerPaths`, in Node's key order.
pub fn derive_server_paths(
    style: Style,
    base_dir: &str,
    dev_url: bool,
    explicit: bool,
) -> Map<String, Value> {
    let join = |parts: &[&str]| path::join(style, parts);
    let state_dir = join(&[
        base_dir,
        if dev_url && !explicit {
            "dev"
        } else {
            "userdata"
        },
    ]);
    let logs_dir = join(&[&state_dir, "logs"]);
    let provider_logs_dir = join(&[&logs_dir, "provider"]);
    let cache_dir = join(&[base_dir, "caches"]);
    let entries = [
        ("stateDir", state_dir.clone()),
        ("dbPath", join(&[&state_dir, "statev2.sqlite"])),
        (
            "keybindingsConfigPath",
            join(&[&state_dir, "keybindings.json"]),
        ),
        ("settingsPath", join(&[&state_dir, "settings.json"])),
        ("environmentThemesDir", join(&[&state_dir, "themes"])),
        ("providerStatusCacheDir", cache_dir.clone()),
        ("worktreesDir", join(&[base_dir, "worktrees"])),
        ("workflowsDir", join(&[base_dir, "workflows"])),
        (
            "worktreeCheckoutCacheDir",
            join(&[&cache_dir, "worktree-checkouts"]),
        ),
        ("attachmentsDir", join(&[&state_dir, "attachments"])),
        (
            "browserArtifactsDir",
            join(&[&state_dir, "browser-artifacts"]),
        ),
        ("logsDir", logs_dir.clone()),
        ("serverTracePath", join(&[&logs_dir, "server.trace.ndjson"])),
        ("providerLogsDir", provider_logs_dir.clone()),
        (
            "providerEventLogPath",
            join(&[&provider_logs_dir, "events.log"]),
        ),
        ("terminalLogsDir", join(&[&logs_dir, "terminals"])),
        ("anonymousIdPath", join(&[&state_dir, "anonymous-id"])),
        ("environmentIdPath", join(&[&state_dir, "environment-id"])),
        (
            "serverRuntimeStatePath",
            join(&[&state_dir, "server-runtime.json"]),
        ),
        ("secretsDir", join(&[&state_dir, "secrets"])),
    ];
    entries
        .into_iter()
        .map(|(key, value)| (key.to_owned(), json!(value)))
        .collect()
}

/// `parsePersistedServerObservabilitySettings` over `settings.json`.
pub fn persisted_observability(settings_path: &str) -> [Option<String>; 3] {
    let Ok(raw) = std::fs::read_to_string(settings_path) else {
        return [None, None, None];
    };
    let Ok(value) = t5_settings::parse_lenient_json(&raw) else {
        return [None, None, None];
    };
    let Some(object) = value.as_object() else {
        return [None, None, None];
    };
    let observability = match object.get("observability") {
        None => return [None, None, None],
        Some(Value::Object(observability)) => observability,
        Some(_) => return [None, None, None],
    };
    let mut out = [None, None, None];
    for (slot, key) in out
        .iter_mut()
        .zip(["otlpTracesUrl", "otlpMetricsUrl", "otlpLogsUrl"])
    {
        match observability.get(key) {
            None => {}
            Some(Value::String(value)) => {
                let value = t5_shell::js_trim(value);
                *slot = (!value.is_empty()).then(|| value.to_owned());
            }
            Some(_) => return [None, None, None],
        }
    }
    out
}

/// Every `T3CODE_*` variable the server reads, decoded as `EnvServerConfig` does.
struct EnvConfig {
    log_level: String,
    trace_min_level: String,
    trace_timing_enabled: bool,
    trace_file: Option<String>,
    trace_max_bytes: i64,
    trace_max_files: i64,
    trace_batch_window_ms: i64,
    dev_allowed_origins: Vec<String>,
    otlp_urls: [Option<String>; 3],
    otlp_export_interval_ms: i64,
    otlp_headers: Option<Value>,
    otlp_protocol: String,
    mode: Option<String>,
    port: Option<u16>,
    host: Option<String>,
    t3_home: Option<String>,
    dev_url: Option<String>,
    no_browser: Option<bool>,
    auto_bootstrap: Option<bool>,
    log_web_socket_events: Option<bool>,
    tailscale_serve_enabled: Option<bool>,
    tailscale_serve_port: Option<u16>,
    lan: Option<bool>,
}

fn env_config(env: Lookup) -> Result<EnvConfig, ConfigError> {
    use env::{boolean, int, log_level, port, string, url};
    let literal = |name: &str, allowed: &[&str]| -> Result<Option<String>, ConfigError> {
        match string(env, name) {
            None => Ok(None),
            Some(raw) if allowed.contains(&raw.as_str()) => Ok(Some(raw)),
            Some(raw) => Err(ConfigError(format!(
                "{name}: {raw:?} is not one of {allowed:?}"
            ))),
        }
    };
    // Read by `bootstrap_fd`; a bad value fails here as it does in Node.
    int(env, "T3CODE_BOOTSTRAP_FD")?;
    Ok(EnvConfig {
        log_level: log_level(env, "T3CODE_LOG_LEVEL")?.unwrap_or_else(|| "Info".into()),
        trace_min_level: log_level(env, "T3CODE_TRACE_MIN_LEVEL")?.unwrap_or_else(|| "Info".into()),
        trace_timing_enabled: boolean(env, "T3CODE_TRACE_TIMING_ENABLED")?.unwrap_or(true),
        trace_file: string(env, "T3CODE_TRACE_FILE"),
        trace_max_bytes: int(env, "T3CODE_TRACE_MAX_BYTES")?.unwrap_or(10 * 1024 * 1024),
        trace_max_files: int(env, "T3CODE_TRACE_MAX_FILES")?.unwrap_or(10),
        trace_batch_window_ms: int(env, "T3CODE_TRACE_BATCH_WINDOW_MS")?.unwrap_or(1_000),
        dev_allowed_origins: string(env, "T3CODE_DEV_ALLOWED_ORIGINS")
            .unwrap_or_default()
            .split(',')
            .map(t5_shell::js_trim)
            .filter(|entry| !entry.is_empty())
            .map(str::to_owned)
            .collect(),
        otlp_urls: [
            string(env, "T3CODE_OTLP_TRACES_URL"),
            string(env, "T3CODE_OTLP_METRICS_URL"),
            string(env, "T3CODE_OTLP_LOGS_URL"),
        ],
        otlp_export_interval_ms: int(env, "T3CODE_OTLP_EXPORT_INTERVAL_MS")?.unwrap_or(10_000),
        otlp_headers: match string(env, "T3CODE_OTLP_HEADERS") {
            None => None,
            Some(raw) => Some(otel::parse_headers(&raw).ok_or_else(|| {
                ConfigError("T3CODE_OTLP_HEADERS: expected key=value pairs".into())
            })?),
        },
        otlp_protocol: literal("T3CODE_OTLP_PROTOCOL", &["http/json", "http/protobuf"])?
            .unwrap_or_else(|| "http/json".into()),
        mode: literal("T3CODE_MODE", &["web", "desktop"])?,
        port: port(env, "T3CODE_PORT")?,
        host: string(env, "T3CODE_HOST"),
        t3_home: string(env, "T3CODE_HOME"),
        dev_url: url(env, "VITE_DEV_SERVER_URL")?,
        no_browser: boolean(env, "T3CODE_NO_BROWSER")?,
        auto_bootstrap: boolean(env, "T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD")?,
        log_web_socket_events: boolean(env, "T3CODE_LOG_WS_EVENTS")?,
        tailscale_serve_enabled: boolean(env, "T3CODE_TAILSCALE_SERVE")?,
        tailscale_serve_port: port(env, "T3CODE_TAILSCALE_SERVE_PORT")?,
        lan: boolean(env, "T3CODE_LAN")?,
    })
}

/// Reads every `T3CODE_*` variable, as Node does before it reads the bootstrap envelope: a bad
/// variable is reported before a bad envelope.
pub fn check_env(env: Lookup) -> Result<(), ConfigError> {
    env_config(env).map(|_| ())
}

/// `T3CODE_DEV_AUTH_TOKEN`: trimmed, at least 32 characters, or none.
fn dev_auth_token(env: Lookup) -> Result<Option<String>, ConfigError> {
    let Some(raw) = env::string(env, "T3CODE_DEV_AUTH_TOKEN") else {
        return Ok(None);
    };
    let token = t5_shell::js_trim(&raw);
    match token.encode_utf16().count() {
        0 => Ok(None),
        n if n >= 32 => Ok(Some(token.to_owned())),
        _ => Err(ConfigError(
            "T3CODE_DEV_AUTH_TOKEN must contain at least 32 characters.".into(),
        )),
    }
}

/// The bootstrap file descriptor to read the envelope from, as flag or `T3CODE_BOOTSTRAP_FD`.
pub fn bootstrap_fd(flags: &Flags, env: Lookup) -> Result<Option<i64>, ConfigError> {
    Ok(flags.bootstrap_fd.or(env::int(env, "T3CODE_BOOTSTRAP_FD")?))
}

/// `resolveServerConfig`, without preparing folders. `bootstrap` is the envelope already read
/// from the bootstrap descriptor. The answer is the config as JSON, with `devAuthToken` in clear.
pub fn resolve(
    flags: &Flags,
    cli_log_level: Option<&str>,
    env: Lookup,
    bootstrap: Option<&Map<String, Value>>,
    host_info: &Host,
    options: &Options,
) -> Result<Value, ConfigError> {
    let style = host_info.style;
    let config = env_config(env)?;
    let boot = |key: &str| bootstrap.and_then(|bootstrap| bootstrap.get(key));
    let boot_str = |key: &str| boot(key).and_then(Value::as_str).map(str::to_owned);
    let boot_bool = |key: &str| boot(key).and_then(Value::as_bool);
    let mode = flags
        .mode
        .clone()
        .or(config.mode.clone())
        .or_else(|| boot_str("mode"))
        .unwrap_or_else(|| "web".into());
    let dev_url = flags.dev_url.clone().or(config.dev_url.clone());
    let dev_auth_token = if mode == "web" && dev_url.is_some() {
        dev_auth_token(env)?
    } else {
        None
    };
    let explicit_base_dir = flags
        .base_dir
        .clone()
        .or(config.t3_home.clone())
        .filter(|value| !t5_shell::js_trim(value).is_empty());
    let base_dir = resolve_base_dir(
        style,
        &host_info.home,
        explicit_base_dir
            .clone()
            .or_else(|| boot_str("t3Home"))
            .as_deref(),
    );
    let raw_cwd = match &flags.cwd {
        Some(cwd) => normalize_cwd_argument(style, &host_info.home, cwd),
        None => t5_shell::js_trim(&host_info.process_cwd).to_owned(),
    };
    let cwd = path::resolve(style, &expand_home_path(style, &host_info.home, &raw_cwd));
    let derived = derive_server_paths(
        style,
        &base_dir,
        dev_url.is_some(),
        explicit_base_dir.is_some(),
    );
    let server_trace_path = config.trace_file.clone().unwrap_or_else(|| {
        derived["serverTracePath"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    });
    let persisted = persisted_observability(derived["settingsPath"].as_str().unwrap_or_default());
    let no_browser = options
        .headless
        .then_some(true)
        .or(flags.no_browser)
        .or(config.no_browser)
        .or_else(|| boot_bool("noBrowser"))
        .unwrap_or(mode == "desktop");
    let auto_bootstrap = options
        .force_auto_bootstrap_project_from_cwd
        .or(options.headless.then_some(false))
        .or(flags.auto_bootstrap_project_from_cwd)
        .or(config.auto_bootstrap)
        .unwrap_or(mode == "web");
    let log_web_socket_events = flags
        .log_web_socket_events
        .or(config.log_web_socket_events)
        .unwrap_or(dev_url.is_some());
    let tailscale_serve_enabled = flags
        .tailscale_serve_enabled
        .or(config.tailscale_serve_enabled)
        .or_else(|| boot_bool("tailscaleServeEnabled"))
        .unwrap_or(false);
    let tailscale_serve_port = flags
        .tailscale_serve_port
        .or(config.tailscale_serve_port)
        .or_else(|| {
            boot("tailscaleServePort")
                .and_then(Value::as_u64)
                .map(|port| port as u16)
        })
        .unwrap_or(443);
    let static_dir = if dev_url.is_some() {
        None
    } else {
        host_info.static_dir.clone()
    };
    let explicit_host = flags
        .host
        .clone()
        .or(config.host.clone())
        .or_else(|| boot_str("host"))
        .map(|host| {
            if is_wildcard_host(Some(&host)) {
                normalize_hostname(&host)
            } else if normalize_hostname(&host) == "localhost" {
                "127.0.0.1".to_owned()
            } else {
                host
            }
        });
    let lan = flags.lan.or(config.lan);
    let private_network_only = explicit_host.is_none()
        && mode == "web"
        && lan.unwrap_or(host_info.service_launcher_managed);
    let host = explicit_host.or_else(|| {
        if private_network_only {
            Some("0.0.0.0".into())
        } else if mode == "desktop" {
            Some("127.0.0.1".into())
        } else {
            None
        }
    });
    let port = match flags
        .port
        .or(config.port)
        .or_else(|| boot("port").and_then(Value::as_u64).map(|port| port as u16))
    {
        Some(port) => port,
        None if mode == "desktop" => DEFAULT_PORT,
        None => (host_info.select_port)(DEFAULT_PORT, host.as_deref())?,
    };
    let log_level = cli_log_level.map_or(config.log_level.clone(), str::to_owned);
    let otel = otel::load(env);
    let mut signal_export = json!({ "protocol": config.otlp_protocol });
    if let Some(headers) = &config.otlp_headers {
        signal_export["headers"] = headers.clone();
    }
    signal_export["exportIntervalMs"] = json!(config.otlp_export_interval_ms);
    let signals: Vec<Option<Value>> = [
        ("traces", "otlpTracesUrl"),
        ("metrics", "otlpMetricsUrl"),
        ("logs", "otlpLogsUrl"),
    ]
    .iter()
    .enumerate()
    .map(|(index, (signal, key))| {
        otel::resolve_signal_endpoint(
            &otel,
            signal,
            config.otlp_urls[index].as_deref(),
            &signal_export,
            boot_str(key).as_deref(),
            persisted[index].as_deref(),
        )
    })
    .collect();
    let mut out = Map::new();
    let mut put = |key: &str, value: Value| {
        out.insert(key.to_owned(), value);
    };
    put("logLevel", json!(log_level));
    put("traceMinLevel", json!(config.trace_min_level));
    put("traceTimingEnabled", json!(config.trace_timing_enabled));
    put("traceBatchWindowMs", json!(config.trace_batch_window_ms));
    put("traceMaxBytes", json!(config.trace_max_bytes));
    put("traceMaxFiles", json!(config.trace_max_files));
    for (signal, name) in signals.iter().zip(["Traces", "Metrics", "Logs"]) {
        if let Some(url) = signal.as_ref().map(|signal| signal["url"].clone()) {
            put(&format!("otlp{name}Url"), url);
        }
    }
    for (signal, name) in signals.iter().zip(["Traces", "Metrics", "Logs"]) {
        let export = signal
            .as_ref()
            .map_or_else(|| signal_export.clone(), |signal| signal["export"].clone());
        put(&format!("otlp{name}Export"), export);
    }
    for (signal, name) in signals.iter().zip(["Traces", "Metrics", "Logs"]) {
        if let Some(signal) = signal {
            put(&format!("otlp{name}Source"), signal["source"].clone());
            if let Some(variable) = signal.get("variable") {
                put(&format!("otlp{name}Variable"), variable.clone());
            }
        }
    }
    put("otelEnvironment", otel);
    put("mode", json!(mode));
    put("port", json!(port));
    put("cwd", json!(cwd));
    put("baseDir", json!(base_dir));
    for (key, value) in derived {
        put(&key, value);
    }
    put("serverTracePath", json!(server_trace_path));
    if let Some(host) = host {
        put("host", json!(host));
    }
    if private_network_only {
        put("privateNetworkOnly", json!(true));
    }
    if let Some(static_dir) = static_dir {
        put("staticDir", json!(static_dir));
    }
    if let Some(dev_url) = dev_url {
        put("devUrl", json!(dev_url));
    }
    if let Some(token) = dev_auth_token {
        put("devAuthToken", json!(token));
    }
    put("devAllowedOrigins", json!(config.dev_allowed_origins));
    put("noBrowser", json!(no_browser));
    put(
        "startupPresentation",
        json!(if options.headless {
            "headless"
        } else {
            "browser"
        }),
    );
    for key in [
        "desktopBootstrapToken",
        "desktopBootstrapSecret",
        "desktopReadinessSecret",
        "shellEnvironmentPrepared",
        "desktopTelemetryFd",
        "desktopTelemetryControlFd",
        "desktopAppUpdate",
        "desktopBrowserFd",
        "desktopBrowserControlFd",
        "resourceMonitorPath",
    ] {
        if let Some(value) = boot(key) {
            put(key, value.clone());
        }
    }
    put("autoBootstrapProjectFromCwd", json!(auto_bootstrap));
    put("logWebSocketEvents", json!(log_web_socket_events));
    put("tailscaleServeEnabled", json!(tailscale_serve_enabled));
    put("tailscaleServePort", json!(tailscale_serve_port));
    Ok(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roots_like_node() {
        for (input, root) in [
            ("C:\\a", "C:\\"),
            ("C:a", "C:"),
            ("\\a", "\\"),
            ("\\\\srv\\share\\x", "\\\\srv\\share\\"),
            ("\\\\srv\\share", "\\\\srv\\share"),
            ("\\\\srv", "\\"),
            ("a\\b", ""),
        ] {
            assert_eq!(parse_root(Style::Win32, input), root, "{input}");
        }
    }

    #[test]
    fn bootstrap_needs_its_fields() {
        let line = r#"{"mode":"desktop","noBrowser":true,"port":3773,"host":"127.0.0.1","desktopBootstrapToken":"t","tailscaleServeEnabled":false,"tailscaleServePort":443,"extra":1}"#;
        let decoded = decode_bootstrap(line).expect("decodes");
        assert!(!decoded.contains_key("extra"));
        assert!(decode_bootstrap(&line.replace("3773", "0")).is_none());
        assert!(decode_bootstrap(&line.replace("\"desktop\"", "\"web\"")).is_none());
    }
}
