//! The connection to the T5 server, on a background thread: sign in with a pairing link from the
//! `t3` CLI (as the WebView app does) and keep the session, then [`t5_client`] speaks Effect RPC
//! over the WebSocket and sends what changes to the UI as [`Update`]s.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::Duration;

use serde_json::{Value, json};
pub use t5_client::{Chat, Command as Request, Event as Update, Shell};
use t5_client::{Ended, Session};

/// The server this app started when none was running; stopped by [`shutdown`].
static STARTED_SERVER: Mutex<Option<Child>> = Mutex::new(None);
/// Where [`send`] puts requests for the connection thread.
static REQUESTS: Mutex<Option<Sender<Request>>> = Mutex::new(None);

/// Stops the server this app started, if any. Called when the app quits.
/// T5's home folder (`T3CODE_HOME`, else `~/.t3-fork`), where the app keeps its own files.
pub fn data_home() -> Option<PathBuf> {
    std::env::var_os("T3CODE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(|p| PathBuf::from(p).join(".t3-fork")))
}

pub fn shutdown() {
    if let Some(sender) = REQUESTS.lock().ok().and_then(|mut slot| slot.take()) {
        let _ = sender.send(Request::Disconnect);
    }
    if let Some(mut child) = STARTED_SERVER.lock().ok().and_then(|mut slot| slot.take()) {
        let _ = child.kill();
    }
}

/// Asks the connection to open a chat, send a message, stop a run …
pub fn send(request: Request) {
    if let Some(sender) = REQUESTS.lock().ok().and_then(|slot| slot.clone()) {
        let _ = sender.send(request);
    }
}

/// Starts the connection thread; updates arrive on the returned receiver.
pub fn start() -> Receiver<Update> {
    let (sender, receiver) = channel();
    let (requests, incoming) = channel();
    if let Ok(mut slot) = REQUESTS.lock() {
        *slot = Some(requests);
    }
    std::thread::Builder::new()
        .name("t5-server".into())
        .spawn(move || {
            loop {
                match run(&sender, &incoming) {
                    Ok(Ended::Closed) => return,
                    Ok(Ended::SignedOut) => continue,
                    Err(error) => {
                        if sender.send(Update::Status(error)).is_err() {
                            return;
                        }
                    }
                }
                std::thread::sleep(Duration::from_secs(3));
            }
        })
        .expect("spawn the server thread");
    receiver
}

fn read_session(file: &Path) -> Option<Session> {
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    Some(Session {
        origin: saved["origin"].as_str()?.to_owned(),
        cookie: saved["cookie"].as_str()?.to_owned(),
    })
}

fn run(updates: &Sender<Update>, requests: &Receiver<Request>) -> Result<Ended, String> {
    let cli = Cli::find()?;
    let session_file = cli.home.join("native-ui-session.json");
    // A saved session first, if its server answers; otherwise pair again, which starts the
    // server when none runs.
    let saved = read_session(&session_file).filter(|session| session.ticket().is_ok());
    let session = match saved {
        Some(session) => session,
        None => {
            let _ = updates.send(Update::Status("Signing in to the T5 server …".into()));
            let url = match cli.pair() {
                Some(url) => url,
                None => {
                    let _ = updates.send(Update::Status("Starting the T5 server …".into()));
                    let (child, url) = cli.serve()?;
                    if let Ok(mut slot) = STARTED_SERVER.lock() {
                        *slot = Some(child);
                    }
                    url
                }
            };
            let (origin, token) = t5_client::parse_pairing_link(&url)
                .ok_or("The pairing link has an unknown form.")?;
            let origin = loopback_origin(&origin);
            let session = Session::pair(&origin, &token)?;
            // The session token is a secret: the file sits in the user's own T5 folder.
            let _ = std::fs::write(
                &session_file,
                json!({ "origin": session.origin, "cookie": session.cookie }).to_string(),
            );
            session
        }
    };
    let ended = t5_client::run(&session, "web", updates, requests)?;
    if ended == Ended::SignedOut {
        let _ = std::fs::remove_file(&session_file);
    }
    Ok(ended)
}

/// The `t3` CLI of the installed Electron app, run as Node without a console window.
struct Cli {
    home: PathBuf,
    executable: PathBuf,
    entry: PathBuf,
}

impl Cli {
    fn find() -> Result<Self, String> {
        let home = data_home().ok_or("No home folder found.")?;
        let shim = home.join("bin").join("t3.cmd");
        let text = std::fs::read_to_string(&shim)
            .map_err(|_| "Install and open T5 Code Electron once; it sets up the T5 server.")?;
        let line = text
            .lines()
            .skip_while(|line| line.trim() != ":run")
            .nth(1)
            .ok_or("The t3 command has an unknown format.")?;
        let quoted: Vec<&str> = line.split('"').skip(1).step_by(2).collect();
        let [executable, entry, ..] = quoted.as_slice() else {
            return Err("The t3 command has an unknown format.".into());
        };
        let mut executable = PathBuf::from(executable);
        if !executable.exists() {
            executable = executable.with_file_name("T5 Code Electron.exe");
        }
        Ok(Self {
            home,
            executable,
            entry: entry.into(),
        })
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(&self.executable);
        command
            .arg(&self.entry)
            .args(args)
            .env("ELECTRON_RUN_AS_NODE", "1")
            .env("T3CODE_HOME", &self.home)
            .env("T3CODE_CLI_PATH", self.home.join("bin").join("t3.cmd"))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        hide_console(&mut command);
        command
    }

    /// Starts the server as the desktop app would: on this machine only, or on every network
    /// interface when the desktop app's network access is on, so paired phones reach it at the
    /// same address (port 3773, else the next free one). Returns it with its first pairing link.
    fn serve(&self) -> Result<(Child, String), String> {
        let host = bind_host(&self.home);
        let mut child = self
            .command(&["--mode", "web", "--no-browser", "--host", host])
            .spawn()
            .map_err(|error| format!("Could not start the T5 server: {error}"))?;
        let stdout = child.stdout.take().ok_or("No server output.")?;
        let (sender, receiver) = channel();
        std::thread::spawn(move || {
            let mut sender = Some(sender);
            // Keep reading, so the server never blocks on a full pipe.
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Some(url) = line.split("pairingUrl: ").nth(1)
                    && let Some(sender) = sender.take()
                {
                    let _ = sender.send(url.trim().to_owned());
                }
            }
        });
        match receiver.recv_timeout(Duration::from_secs(90)) {
            Ok(url) => Ok((child, url)),
            Err(_) => {
                let _ = child.kill();
                Err("The T5 server did not start within 90 seconds.".into())
            }
        }
    }

    fn pair(&self) -> Option<String> {
        let output = self
            .command(&["pair", "--label", "T5 Code (native)", "--ttl", "2m"])
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        BufReader::new(&output.stdout[..])
            .lines()
            .map_while(Result::ok)
            .find_map(|line| line.trim().strip_prefix("Pairing URL: ").map(str::to_owned))
    }
}

/// `0.0.0.0` when T5 Code Electron's network access is on (`serverExposureMode` in its
/// `desktop-settings.json`), else loopback, like `DesktopServerExposure`.
fn bind_host(home: &Path) -> &'static str {
    let file = home.join("userdata").join("desktop-settings.json");
    let mode = std::fs::read_to_string(file)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|settings| settings["serverExposureMode"].as_str().map(str::to_owned));
    if mode.as_deref() == Some("network-accessible") {
        "0.0.0.0"
    } else {
        "127.0.0.1"
    }
}

/// The app talks to its own machine's server over loopback, whatever address the pairing link
/// names for other devices (a LAN address changes with the network).
fn loopback_origin(origin: &str) -> String {
    let Some((scheme, rest)) = origin.split_once("://") else {
        return origin.to_owned();
    };
    let authority = rest.split('/').next().unwrap_or(rest);
    let port = authority
        .rsplit_once(':')
        .map(|(_, port)| port)
        .filter(|port| port.chars().all(|c| c.is_ascii_digit()));
    let host = port.map_or(authority, |port| {
        &authority[..authority.len() - port.len() - 1]
    });
    let local = ["127.0.0.1", "localhost", "[::1]"].contains(&host);
    if local || scheme != "http" {
        return origin.to_owned();
    }
    match port {
        Some(port) => format!("http://127.0.0.1:{port}"),
        None => "http://127.0.0.1".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_access_follows_the_desktop_setting() {
        let home = std::env::temp_dir().join(format!("t5-exposure-{}", std::process::id()));
        std::fs::create_dir_all(home.join("userdata")).unwrap();
        assert_eq!(bind_host(&home), "127.0.0.1");
        std::fs::write(
            home.join("userdata/desktop-settings.json"),
            r#"{"serverExposureMode":"network-accessible"}"#,
        )
        .unwrap();
        assert_eq!(bind_host(&home), "0.0.0.0");
        std::fs::remove_dir_all(home).unwrap();
        assert_eq!(
            loopback_origin("http://192.168.1.20:3773"),
            "http://127.0.0.1:3773"
        );
        assert_eq!(
            loopback_origin("http://127.0.0.1:3774"),
            "http://127.0.0.1:3774"
        );
        assert_eq!(
            loopback_origin("https://t5.example.ts.net"),
            "https://t5.example.ts.net"
        );
    }
}

#[cfg(windows)]
fn hide_console(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    command.creation_flags(0x0800_0000);
}

#[cfg(not(windows))]
fn hide_console(_: &mut Command) {}
