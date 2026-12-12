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
pub use t5_client::{Chat, Command as Request, Event as Update, HostLoad as Host, Shell};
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

    /// Starts a server on this machine only; returns it with its first pairing link.
    fn serve(&self) -> Result<(Child, String), String> {
        let mut child = self
            .command(&["--mode", "web", "--no-browser", "--host", "127.0.0.1"])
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

#[cfg(windows)]
fn hide_console(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    command.creation_flags(0x0800_0000);
}

#[cfg(not(windows))]
fn hide_console(_: &mut Command) {}
