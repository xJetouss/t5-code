//! Local model servers (FreeLLMAPI, Ollama, LM Studio / Bionic) run while T5 runs: they start
//! without a window when T5 starts, when one of their models is picked, or when a message goes to
//! one, and a server T5 started stops when T5 quits. One the user opened is never stopped. Only these known programs, from their usual install
//! folders, are ever started. Port of `packages/provider-opencode/src/server/localServices.ts`.

use std::collections::HashMap;
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
struct Program {
    file: PathBuf,
    args: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct Launcher {
    pub name: &'static str,
    pub port: u16,
    programs: Vec<Program>,
    /// Run once when the program is up but its server is not (LM Studio keeps it off by default).
    server_start: Option<Program>,
    /// Stops the server when the started process is gone (a launcher that handed over and exited).
    server_stop: Vec<Program>,
}

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).map(PathBuf::from)
}

fn home() -> PathBuf {
    env_path("USERPROFILE")
        .or_else(|| env_path("HOME"))
        .unwrap_or_default()
}

fn local_app_data() -> PathBuf {
    env_path("LOCALAPPDATA").unwrap_or_else(|| home().join("AppData").join("Local"))
}

fn program(file: PathBuf, args: &[&str]) -> Program {
    Program {
        file,
        args: args.iter().map(|arg| (*arg).to_owned()).collect(),
    }
}

fn lms(args: &[&str]) -> Option<Program> {
    [
        home().join(".lmstudio").join("bin").join("lms.exe"),
        home().join(".lmstudio").join("bin").join("lms"),
        local_app_data().join("Programs/Bionic/resources/app/.webpack-bionic/lms.exe"),
    ]
    .into_iter()
    .find(|file| file.exists())
    .map(|file| program(file, args))
}

fn free_llm_port() -> u16 {
    let config = env_path("APPDATA")
        .unwrap_or_else(|| home().join("AppData").join("Roaming"))
        .join("FreeLLMAPI")
        .join("config.json");
    std::fs::read_to_string(config)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|config| config.get("port")?.as_u64())
        .and_then(|port| u16::try_from(port).ok())
        .filter(|port| *port > 0)
        .unwrap_or(31415)
}

/// The programs T5 may start, with their usual ports.
pub fn launchers() -> Vec<Launcher> {
    let programs_dir = local_app_data().join("Programs");
    let program_files =
        env_path("ProgramFiles").unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
    vec![
        Launcher {
            // A tray app: it starts without a window.
            name: "FreeLLMAPI",
            port: free_llm_port(),
            programs: vec![program(
                programs_dir
                    .join("freellmapi-desktop")
                    .join("FreeLLMAPI.exe"),
                &[],
            )],
            server_start: None,
            server_stop: Vec::new(),
        },
        Launcher {
            name: "Ollama",
            port: 11434,
            programs: vec![
                program(programs_dir.join("Ollama").join("ollama.exe"), &["serve"]),
                program(program_files.join("Ollama").join("ollama.exe"), &["serve"]),
                program(PathBuf::from("/usr/local/bin/ollama"), &["serve"]),
                program(PathBuf::from("/opt/homebrew/bin/ollama"), &["serve"]),
            ],
            server_start: None,
            server_stop: Vec::new(),
        },
        Launcher {
            // `--run-as-service` is LM Studio's own background mode: tray only, no window.
            name: "LM Studio",
            port: 1234,
            programs: vec![
                program(
                    programs_dir.join("Bionic").join("Bionic.exe"),
                    &["--run-as-service"],
                ),
                program(
                    programs_dir.join("LM Studio").join("LM Studio.exe"),
                    &["--run-as-service"],
                ),
                program(
                    program_files.join("LM Studio").join("LM Studio.exe"),
                    &["--run-as-service"],
                ),
            ],
            server_start: lms(&["server", "start"]),
            server_stop: [lms(&["unload", "--all"]), lms(&["server", "stop"])]
                .into_iter()
                .flatten()
                .collect(),
        },
    ]
}

/// The launcher for a local API URL, or `None` for remote or unknown servers.
pub fn launcher_for(base_url: &str) -> Option<Launcher> {
    let rest = base_url
        .strip_prefix("http://")
        .or_else(|| base_url.strip_prefix("https://"))?;
    let authority = rest.split('/').next()?;
    let default_port = if base_url.starts_with("https://") {
        443
    } else {
        80
    };
    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let (host, after) = bracketed.split_once(']')?;
        let port = match after.strip_prefix(':') {
            Some(port) => port.parse::<u16>().ok()?,
            None => default_port,
        };
        (host, port)
    } else {
        match authority.rsplit_once(':') {
            Some((host, port)) => (host, port.parse::<u16>().ok()?),
            None => (authority, default_port),
        }
    };
    if !matches!(host, "127.0.0.1" | "localhost" | "::1") {
        return None;
    }
    launchers()
        .into_iter()
        .find(|launcher| launcher.port == port)
}

pub fn port_open(port: u16) -> bool {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&address, Duration::from_millis(800)).is_ok()
}

fn wait_for_port(port: u16, within: Duration) -> bool {
    let started = Instant::now();
    while started.elapsed() < within {
        if port_open(port) {
            return true;
        }
        thread::sleep(Duration::from_millis(750));
    }
    false
}

#[cfg(windows)]
fn hide_window(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    command.creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS);
}

#[cfg(not(windows))]
fn hide_window(_command: &mut Command) {}

fn run_hidden(program: &Program) {
    let mut command = Command::new(&program.file);
    command
        .args(&program.args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    hide_window(&mut command);
    if let Ok(mut child) = command.spawn() {
        let _ = child.wait();
    }
}

struct Started {
    launcher: Launcher,
    pid: Option<u32>,
}

#[derive(Default)]
struct State {
    /// Servers T5 started itself, by port: only these are stopped when T5 quits.
    started: HashMap<u16, Started>,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(Mutex::default);
/// One start at a time per port.
static STARTING: LazyLock<Mutex<HashMap<u16, std::sync::Arc<Mutex<()>>>>> =
    LazyLock::new(Mutex::default);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ServiceState {
    Remote,
    Up,
    Down,
}

/// Whether a URL points at a known local model server, and whether that server is up now.
pub fn service_state(base_url: &str) -> ServiceState {
    match launcher_for(base_url) {
        None => ServiceState::Remote,
        Some(launcher) if port_open(launcher.port) => ServiceState::Up,
        Some(_) => ServiceState::Down,
    }
}

fn start(launcher: &Launcher) -> bool {
    let Some(found) = launcher
        .programs
        .iter()
        .find(|candidate| candidate.file.exists())
    else {
        return false;
    };
    let mut command = Command::new(&found.file);
    command
        .args(&found.args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    hide_window(&mut command);
    let pid = match command.spawn() {
        Ok(child) => Some(child.id()),
        Err(_) => return false,
    };
    {
        let mut state = STATE.lock().unwrap();
        state.started.insert(
            launcher.port,
            Started {
                launcher: launcher.clone(),
                pid,
            },
        );
    }
    // Desktop apps take a few seconds to bring their server up.
    let first_wait = if launcher.server_start.is_some() {
        20
    } else {
        45
    };
    if wait_for_port(launcher.port, Duration::from_secs(first_wait)) {
        return true;
    }
    let Some(server_start) = &launcher.server_start else {
        return false;
    };
    run_hidden(server_start);
    wait_for_port(launcher.port, Duration::from_secs(25))
}

/// Makes sure a local model server is running: starts FreeLLMAPI, Ollama or LM Studio, without a
/// window, when its port is closed. True when the server answers (or the URL is not a known local
/// one). Blocks while the program starts, at most about a minute.
pub fn ensure(base_url: &str) -> bool {
    let Some(launcher) = launcher_for(base_url) else {
        return true;
    };
    if port_open(launcher.port) {
        return true;
    }
    let gate = STARTING
        .lock()
        .unwrap()
        .entry(launcher.port)
        .or_default()
        .clone();
    let _one_at_a_time = gate.lock().unwrap();
    // Another caller may have started it while this one waited.
    if port_open(launcher.port) {
        return true;
    }
    start(&launcher)
}

fn process_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        let output = Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
            .stdin(Stdio::null())
            .output();
        output
            .map(|output| String::from_utf8_lossy(&output.stdout).contains(&format!("\"{pid}\"")))
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        std::path::Path::new(&format!("/proc/{pid}")).exists()
    }
}

fn kill_tree(pid: u32) {
    // Only the process tree T5 itself started, found by its id.
    #[cfg(windows)]
    let program = program(
        PathBuf::from("taskkill"),
        &["/PID", &pid.to_string(), "/T", "/F"],
    );
    #[cfg(not(windows))]
    let program = program(PathBuf::from("kill"), &["-TERM", &pid.to_string()]);
    run_hidden(&program);
}

fn stop_started(started: Started) {
    match started.pid {
        Some(pid) if process_alive(pid) => kill_tree(pid),
        _ => started.launcher.server_stop.iter().for_each(run_hidden),
    }
}

/// When T5 quits, what it started goes too; nothing is left running in the background.
pub fn stop_all_started() {
    let all: Vec<Started> = STATE
        .lock()
        .unwrap()
        .started
        .drain()
        .map(|(_, started)| started)
        .collect();
    all.into_iter().for_each(stop_started);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_loopback_ports_have_a_launcher() {
        assert_eq!(
            launcher_for("http://127.0.0.1:1234/v1").map(|l| l.name),
            Some("LM Studio")
        );
        assert_eq!(
            launcher_for("http://localhost:11434").map(|l| l.name),
            Some("Ollama")
        );
        assert!(launcher_for("https://api.cohere.ai/compatibility/v1").is_none());
        assert!(launcher_for("http://192.168.1.5:1234/v1").is_none());
        assert!(launcher_for("http://127.0.0.1:9/v1").is_none());
    }
}
