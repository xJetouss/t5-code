//! The execution environment descriptor (`apps/server/src/environment/ServerEnvironment.ts`):
//! the environment ID kept in `<state>/environment-id`, the machine's name and kind, and what
//! this server can do. The capabilities come from Node's own builder per platform
//! (`node native/contract-test/gen-environment-tables.ts` writes `environment.json`).

use std::path::Path;
use std::sync::LazyLock;

use serde_json::{Map, Value, json};

use crate::secrets::Store;

static TABLE: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../environment.json")).expect("environment.json is JSON")
});

/// What the descriptor reads from the host; [`Host::current`] fills it from this process.
pub struct Host {
    /// `process.platform`: `darwin`, `linux`, `win32`, …
    pub platform: String,
    /// `process.arch`: `x64`, `arm64`, …
    pub arch: String,
    /// `gnu` or `musl` on Linux.
    pub libc: Option<String>,
    pub hostname: String,
    /// Looks up an environment variable.
    pub env: fn(&str) -> Option<String>,
}

impl Host {
    pub fn current() -> Self {
        let platform = match std::env::consts::OS {
            "macos" => "darwin",
            "windows" => "win32",
            other => other,
        };
        let arch = match std::env::consts::ARCH {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            other => other,
        };
        Self {
            platform: platform.into(),
            arch: arch.into(),
            libc: (platform == "linux").then(|| {
                if cfg!(target_env = "musl") {
                    "musl"
                } else {
                    "gnu"
                }
                .to_owned()
            }),
            hostname: gethostname::gethostname().to_string_lossy().into_owned(),
            env: |name| std::env::var(name).ok(),
        }
    }
}

/// How this server was started (`ServerConfig`).
pub struct Launch<'a> {
    pub state_dir: &'a Path,
    pub cwd: &'a Path,
    pub db_path: &'a Path,
    /// The desktop app installs updates for this server (`desktopAppUpdate` with a control fd).
    pub desktop_app_update: bool,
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

fn normalize(value: Option<&str>) -> Option<String> {
    value
        .map(|text| text.trim_matches(is_js_space))
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

/// The environment ID: the trimmed contents of `<state>/environment-id`, created once with a
/// new random UUID when there is none. A file another process created first wins.
pub fn environment_id(state_dir: &Path) -> Result<String, String> {
    let path = state_dir.join("environment-id");
    let read = || -> Result<Option<String>, String> {
        match std::fs::read(&path) {
            Ok(bytes) => Ok(normalize(Some(&String::from_utf8_lossy(&bytes)))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("could not read {}: {error}", path.display())),
        }
    };
    if let Some(id) = read()? {
        return Ok(id);
    }
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|error| format!("no random bytes: {error}"))?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    let id = format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    );
    std::fs::create_dir_all(state_dir).map_err(|error| error.to_string())?;
    let failed = |error: std::io::Error| format!("could not write {}: {error}", path.display());
    // Publish a complete file without replacing one another process made meanwhile.
    let publish = |destination: &Path| -> Result<std::path::PathBuf, String> {
        let temp = state_dir.join(format!(".environment-id-{}", &hex[..12]));
        std::fs::write(&temp, format!("{id}\n")).map_err(failed)?;
        match std::fs::hard_link(&temp, destination) {
            Ok(()) => Ok(temp),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(temp),
            Err(error) => {
                let _ = std::fs::remove_file(&temp);
                Err(failed(error))
            }
        }
    };
    let temp = publish(&path)?;
    let _ = std::fs::remove_file(&temp);
    if let Some(winner) = read()? {
        return Ok(winner);
    }
    // A blank file stays: publish through `<path>.recovery`, which delayed initializers share.
    let recovery = state_dir.join("environment-id.recovery");
    let temp = publish(&recovery)?;
    std::fs::remove_file(&temp).map_err(failed)?;
    std::fs::copy(&recovery, &temp).map_err(failed)?;
    std::fs::rename(&temp, &path).map_err(failed)?;
    read()?.ok_or_else(|| format!("{} stayed empty", path.display()))
}

fn run(command: &str, args: &[&str]) -> Option<String> {
    let output = std::process::Command::new(command)
        .args(args)
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// `parseMachineInfoValue`.
fn machine_info_value(raw: &str, key: &str) -> Option<String> {
    for line in raw.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let trimmed = line.trim_matches(is_js_space);
        let Some(value) = trimmed
            .strip_prefix(key)
            .and_then(|rest| rest.strip_prefix('='))
            .filter(|_| !trimmed.starts_with('#'))
        else {
            continue;
        };
        let value = value.trim_matches(is_js_space);
        let quoted = value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\'')));
        return normalize(Some(if quoted {
            &value[1..value.len() - 1]
        } else {
            value
        }));
    }
    None
}

/// `resolveServerEnvironmentLabel`: the override, the machine's friendly name, its hostname
/// (marked on WSL), or the working folder's name.
pub fn label(host: &Host, cwd: &Path) -> String {
    if let Some(label) = normalize((host.env)("T3CODE_ENVIRONMENT_LABEL").as_deref()) {
        return label;
    }
    let friendly = match host.platform.as_str() {
        "darwin" => normalize(run("scutil", &["--get", "ComputerName"]).as_deref()),
        "linux" => std::fs::read_to_string("/etc/machine-info")
            .ok()
            .and_then(|raw| normalize(Some(&raw)))
            .and_then(|raw| machine_info_value(&raw, "PRETTY_HOSTNAME"))
            .or_else(|| normalize(run("hostnamectl", &["--pretty"]).as_deref())),
        _ => None,
    };
    if let Some(friendly) = friendly {
        return friendly;
    }
    if let Some(hostname) = normalize(Some(&host.hostname)) {
        let wsl = host.platform == "linux"
            && std::fs::read_to_string("/proc/sys/kernel/osrelease")
                .is_ok_and(|release| release.to_lowercase().contains("microsoft"));
        if wsl {
            return match normalize((host.env)("WSL_DISTRO_NAME").as_deref()) {
                Some(distro) => format!("{hostname} WSL ({distro})"),
                None => format!("{hostname} WSL"),
            };
        }
        return hostname;
    }
    let base = cwd
        .file_name()
        .map(|name| name.to_string_lossy().into_owned());
    normalize(base.as_deref()).unwrap_or_else(|| "T3 environment".into())
}

fn apple_kind(name: &str) -> Option<&'static str> {
    let normalized: String = name
        .trim_matches(is_js_space)
        .to_lowercase()
        .chars()
        .filter(|c| !is_js_space(*c))
        .collect();
    if normalized.starts_with("macmini") {
        Some("mac-mini")
    } else if normalized.starts_with("macstudio") {
        Some("mac-studio")
    } else if normalized.starts_with("macbook") {
        Some("laptop")
    } else if normalized.starts_with("imac") || normalized.starts_with("macpro") {
        Some("desktop")
    } else {
        None
    }
}

const VIRTUALIZATION_MARKERS: [&str; 18] = [
    "qemu",
    "kvm",
    "bochs",
    "vmware",
    "virtualbox",
    "innotek",
    "xen",
    "parallels",
    "amazon ec2",
    "google compute engine",
    "digitalocean",
    "hetzner",
    "linode",
    "vultr",
    "scaleway",
    "openstack",
    "cloud",
    "virtual machine",
];

/// `machineKindFromDmi`.
fn dmi_kind(
    chassis: Option<&str>,
    vendor: Option<&str>,
    product: Option<&str>,
) -> Option<&'static str> {
    let product = product.unwrap_or_default();
    let both = format!("{} {product}", vendor.unwrap_or_default()).to_lowercase();
    if VIRTUALIZATION_MARKERS
        .iter()
        .any(|marker| both.contains(marker))
    {
        return Some("cloud");
    }
    if let Some(kind) = apple_kind(product) {
        return Some(kind);
    }
    Some(match chassis? {
        "3" | "4" | "5" | "6" | "7" | "13" | "15" | "16" | "35" => "desktop",
        "8" | "9" | "10" | "14" | "31" | "32" => "laptop",
        "17" | "18" | "19" | "20" | "21" | "22" | "23" | "24" | "28" => "server",
        _ => return None,
    })
}

/// `detectServerEnvironmentMachineKind`.
pub fn machine_kind(host: &Host) -> Option<String> {
    if let Some(kind) = (host.env)("T3CODE_ENVIRONMENT_MACHINE_KIND")
        && TABLE["machineKinds"]
            .as_array()
            .is_some_and(|kinds| kinds.iter().any(|known| known == kind.as_str()))
    {
        return Some(kind);
    }
    let file = |path: &str| {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|text| normalize(Some(&text)))
    };
    let kind = match host.platform.as_str() {
        "darwin" => {
            let ioreg =
                run("ioreg", &["-rd1", "-n", "product"]).and_then(|out| normalize(Some(&out)));
            let product = ioreg.as_deref().and_then(|out| {
                let at = out.find("\"product-name\"")?;
                let rest = out[at + "\"product-name\"".len()..].trim_start_matches(is_js_space);
                let rest = rest.strip_prefix('=')?.trim_start_matches(is_js_space);
                let rest = rest.strip_prefix("<\"")?;
                let end = rest.find('"')?;
                (end > 0 && rest[end..].starts_with("\">")).then(|| rest[..end].to_owned())
            });
            product.as_deref().and_then(apple_kind).or_else(|| {
                run("sysctl", &["-n", "hw.model"])
                    .and_then(|model| normalize(Some(&model)))
                    .as_deref()
                    .and_then(apple_kind)
            })
        }
        "linux" => {
            if file("/proc/sys/kernel/osrelease")
                .is_some_and(|release| release.to_lowercase().contains("microsoft"))
            {
                Some("linux")
            } else {
                dmi_kind(
                    file("/sys/class/dmi/id/chassis_type").as_deref(),
                    file("/sys/class/dmi/id/sys_vendor").as_deref(),
                    file("/sys/class/dmi/id/product_name").as_deref(),
                )
            }
        }
        _ => None,
    };
    kind.map(str::to_owned)
}

/// `databaseMigrationHead`: the highest migration the database holds once this build's
/// migrations ran; None when the database cannot be read.
pub fn database_migration(db_path: &Path) -> Option<i64> {
    let build_head = TABLE["buildMigrationHead"].as_i64().unwrap_or_default();
    let db = match rusqlite::Connection::open_with_flags(
        db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        Ok(db) => db,
        Err(_) => return (!db_path.exists()).then_some(build_head),
    };
    let has_table = db
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
            [],
            |_| Ok(()),
        )
        .map(|()| true)
        .or_else(|error| match error {
            rusqlite::Error::QueryReturnedNoRows => Ok(false),
            other => Err(other),
        })
        .ok()?;
    if !has_table {
        return Some(build_head);
    }
    let mut statement = db
        .prepare("SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id")
        .ok()?;
    let ids = statement
        .query_map([], |row| row.get::<_, f64>(0))
        .ok()?
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    Some(
        ids.into_iter()
            .fold(build_head, |head, id| head.max(id as i64)),
    )
}

/// `classifyAlwaysOn` over the uptime history the reachability check saves.
pub fn always_on(history: &Value, now_millis: i64) -> Option<bool> {
    const SLOT: i64 = 5 * 60_000;
    const PER_DAY: i64 = 288;
    let since = history["since"].as_i64()?;
    let slots: Vec<i64> = history["slots"]
        .as_array()?
        .iter()
        .map(Value::as_i64)
        .collect::<Option<_>>()?;
    let end = now_millis.div_euclid(SLOT);
    let (mut on, mut off) = (0, 0);
    for day in 0..3 {
        let from = end - PER_DAY * (day + 1);
        if from < since {
            break;
        }
        let to = from + PER_DAY;
        let answered = slots
            .iter()
            .filter(|slot| **slot >= from && **slot < to)
            .count();
        if answered >= 264 {
            on += 1;
        } else {
            off += 1;
        }
    }
    if on >= 2 {
        Some(true)
    } else if off >= 2 {
        Some(false)
    } else {
        None
    }
}

fn secret_text(store: &Store, name: &str) -> Option<String> {
    store
        .get(name)
        .ok()
        .flatten()
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// `readAgentActivityPublishingActive`.
fn agent_activity_publishing(store: &Store) -> bool {
    let filled = |name: &str| secret_text(store, name).is_some_and(|text| !text.is_empty());
    secret_text(store, "cloud-publish-agent-activity").as_deref() == Some("true")
        && filled("cloud-relay-url")
        && filled("cloud-relay-environment-credential")
}

/// The capabilities Node reports on this platform.
pub fn capabilities(host: &Host, desktop_app_update: bool) -> Map<String, Value> {
    let platform = match host.platform.as_str() {
        "darwin" | "win32" => host.platform.as_str(),
        _ => "linux",
    };
    let key = if desktop_app_update {
        format!("{platform}+desktopAppUpdate")
    } else {
        platform.to_owned()
    };
    let mut capabilities = TABLE["capabilities"][key]
        .as_object()
        .cloned()
        .unwrap_or_default();
    // `isSpeechPlatformSupported`.
    let supported = [
        "darwin-arm64",
        "darwin-x64",
        "win32-x64",
        "linux-x64",
        "linux-arm64",
    ]
    .contains(&format!("{}-{}", host.platform, host.arch).as_str())
        && (host.platform != "linux" || host.libc.as_deref() == Some("gnu"));
    capabilities.insert("voiceTranscription".into(), json!(supported));
    capabilities
}

/// `ServerEnvironment.getDescriptor` for a server the desktop app started.
pub fn descriptor(
    host: &Host,
    launch: &Launch,
    environment_id: &str,
    environment_name: &str,
    now_millis: i64,
) -> Value {
    let store = Store::new(launch.state_dir.join("secrets"));
    let mut capabilities = capabilities(host, launch.desktop_app_update);
    capabilities.insert(
        "agentActivityPublishing".into(),
        json!(agent_activity_publishing(&store)),
    );
    let mut out = Map::new();
    out.insert("environmentId".into(), json!(environment_id));
    out.insert("serverVersion".into(), TABLE["serverVersion"].clone());
    out.insert("orchestrationProtocolVersion".into(), json!(2));
    if let Some(head) = database_migration(launch.db_path) {
        out.insert("databaseMigration".into(), json!(head));
    }
    out.insert("capabilities".into(), Value::Object(capabilities));
    let name = environment_name.trim_matches(is_js_space);
    out.insert(
        "label".into(),
        json!(if name.is_empty() {
            label(host, launch.cwd)
        } else {
            name.to_owned()
        }),
    );
    let os = match host.platform.as_str() {
        "darwin" => "darwin",
        "linux" => "linux",
        "win32" => "windows",
        _ => "unknown",
    };
    let arch = match host.arch.as_str() {
        "arm64" | "x64" => host.arch.as_str(),
        _ => "other",
    };
    let mut platform = json!({ "os": os, "arch": arch });
    if let Some(machine) = machine_kind(host) {
        platform["machine"] = json!(machine);
    }
    out.insert("platform".into(), platform);
    let history = secret_text(&store, "environment-uptime")
        .and_then(|text| serde_json::from_str::<Value>(&text).ok());
    if let Some(always_on) = history.and_then(|history| always_on(&history, now_millis)) {
        out.insert("alwaysOn".into(), json!(always_on));
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn machine_info_reads_quoted_values() {
        let raw = "# note\nPRETTY_HOSTNAME=\"Studio Box\"\nCHASSIS=desktop\n";
        assert_eq!(
            machine_info_value(raw, "PRETTY_HOSTNAME").as_deref(),
            Some("Studio Box")
        );
        assert_eq!(
            machine_info_value(raw, "CHASSIS").as_deref(),
            Some("desktop")
        );
        assert_eq!(machine_info_value(raw, "MISSING"), None);
    }

    #[test]
    fn dmi_kinds() {
        assert_eq!(
            dmi_kind(Some("10"), Some("LENOVO"), Some("ThinkPad")),
            Some("laptop")
        );
        assert_eq!(dmi_kind(Some("3"), Some("QEMU"), None), Some("cloud"));
        assert_eq!(
            dmi_kind(None, Some("Apple"), Some("Mac mini")),
            Some("mac-mini")
        );
    }

    #[test]
    fn uptime_classification() {
        let now = 1_000 * 288 * 5 * 60_000;
        let end = now / (5 * 60_000);
        let slots: Vec<i64> = (end - 288 * 3..end).collect();
        assert_eq!(
            always_on(&json!({"since": end - 288 * 3, "slots": slots}), now),
            Some(true)
        );
        assert_eq!(always_on(&json!({"since": end, "slots": []}), now), None);
    }
}
