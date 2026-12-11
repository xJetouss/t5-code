//! Editor and file manager discovery, the same as the Node server's `resolveEditorCommand`
//! (`packages/shared/src/editor.ts`) and `ExternalLauncher.resolveAvailableEditors` /
//! `resolveFileManagerRevealKind` (`apps/server/src/process/externalLauncher.ts`).

use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::path::{self, Style};
use crate::{Environment, get, is_command_available, resolve_command_path, resolve_command_paths};

/// One entry of `EDITORS` (`packages/contracts/src/editor.ts`).
pub struct Editor {
    pub id: &'static str,
    pub label: &'static str,
    /// None for the file manager.
    pub commands: Option<&'static [&'static str]>,
    pub base_args: &'static [&'static str],
    pub jetbrains: bool,
}

const fn editor(
    id: &'static str,
    label: &'static str,
    commands: &'static [&'static str],
    base_args: &'static [&'static str],
) -> Editor {
    Editor {
        id,
        label,
        commands: Some(commands),
        base_args,
        jetbrains: false,
    }
}

const fn jetbrains(
    id: &'static str,
    label: &'static str,
    commands: &'static [&'static str],
) -> Editor {
    Editor {
        id,
        label,
        commands: Some(commands),
        base_args: &[],
        jetbrains: true,
    }
}

pub const EDITORS: [Editor; 22] = [
    editor("cursor", "Cursor", &["cursor"], &["--classic"]),
    editor("trae", "Trae", &["trae"], &[]),
    editor("kiro", "Kiro", &["kiro"], &["ide"]),
    editor("vscode", "VS Code", &["code"], &[]),
    editor(
        "vscode-insiders",
        "VS Code Insiders",
        &["code-insiders"],
        &[],
    ),
    editor("vscodium", "VSCodium", &["codium"], &[]),
    editor("zed", "Zed", &["zed", "zeditor"], &[]),
    editor(
        "antigravity",
        "Antigravity",
        &["antigravity-ide", "agy-ide"],
        &[],
    ),
    jetbrains("idea", "IntelliJ IDEA", &["idea"]),
    jetbrains("aqua", "Aqua", &["aqua"]),
    jetbrains("clion", "CLion", &["clion"]),
    jetbrains("datagrip", "DataGrip", &["datagrip"]),
    jetbrains("dataspell", "DataSpell", &["dataspell"]),
    jetbrains("goland", "GoLand", &["goland"]),
    jetbrains("phpstorm", "PhpStorm", &["phpstorm"]),
    jetbrains("pycharm", "PyCharm", &["pycharm"]),
    jetbrains("rider", "Rider", &["rider"]),
    jetbrains("rubymine", "RubyMine", &["rubymine"]),
    jetbrains("rustrover", "RustRover", &["rustrover"]),
    jetbrains("webstorm", "WebStorm", &["webstorm"]),
    Editor {
        id: "file-manager",
        label: "File Manager",
        commands: None,
        base_args: &[],
        jetbrains: false,
    },
    editor("devin", "Devin", &["devin-desktop"], &[]),
];

/// The editors Node lists, in order.
pub fn editors() -> impl Iterator<Item = &'static Editor> {
    EDITORS.iter()
}

/// `installNames`.
fn install_names(editor: &Editor) -> Vec<&'static str> {
    match editor.id {
        "vscode" => vec!["Visual Studio Code"],
        "vscode-insiders" => vec!["Visual Studio Code - Insiders"],
        "antigravity" => vec!["Antigravity IDE"],
        "idea" => vec![
            "IntelliJ IDEA",
            "IntelliJ IDEA CE",
            "IntelliJ IDEA Ultimate",
        ],
        "pycharm" => vec!["PyCharm", "PyCharm CE"],
        "rider" => vec!["Rider", "JetBrains Rider"],
        _ => vec![editor.label],
    }
}

/// How to start an editor that was found.
#[derive(Debug, PartialEq, Eq)]
pub struct EditorCommand {
    pub command: String,
    pub base_args: Vec<String>,
}

/// The host's path style, as Node's `Path` service uses it.
fn host_style() -> Style {
    if cfg!(windows) {
        Style::Win32
    } else {
        Style::Posix
    }
}

fn join(parts: &[&str]) -> String {
    path::join(host_style(), parts)
}

fn read_directory(directory: &str) -> Vec<String> {
    std::fs::read_dir(directory)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default()
}

fn real_path(file: &str) -> Option<String> {
    let real = std::fs::canonicalize(file).ok()?;
    let text = real.to_string_lossy().into_owned();
    Some(match text.strip_prefix(r"\\?\UNC\") {
        Some(rest) => format!(r"\\{rest}"),
        None => text
            .strip_prefix(r"\\?\")
            .map_or(text.clone(), str::to_owned),
    })
}

/// `isPrereleaseZedPath`: the nearest folder naming Zed says nightly or preview.
fn is_prerelease_zed_path(file: &str) -> bool {
    let folders: Vec<&str> = file.split(['/', '\\']).collect();
    folders[..folders.len().saturating_sub(1)]
        .iter()
        .rev()
        .find(|folder| folder.to_lowercase().contains("zed"))
        .is_some_and(|folder| {
            let folder = folder.to_lowercase();
            folder.contains("nightly") || folder.contains("preview")
        })
}

/// `isVersionedBundle`.
fn is_versioned_bundle(entry: &str, name: &str) -> bool {
    let Some(version) = entry
        .strip_prefix(name)
        .and_then(|rest| rest.strip_prefix(' '))
        .and_then(|rest| rest.strip_suffix(".app"))
    else {
        return false;
    };
    version.starts_with(|c: char| c.is_ascii_digit())
        && version.chars().all(|c| c.is_ascii_digit() || c == '.')
}

/// Runs `command --version` for up to two seconds: its exit code and output.
fn version_probe(command: &str) -> Option<(bool, String)> {
    let mut child = Command::new(command)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut stdout = String::new();
                if let Some(mut pipe) = child.stdout.take() {
                    let _ = pipe.read_to_string(&mut stdout);
                }
                return Some((status.success(), stdout));
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// `isEditorCommand`: OpenZFS's zed and the Cursor Agent CLI reject `--version`.
fn is_editor_command(command: &str, is_zed: bool) -> bool {
    match version_probe(command) {
        Some((success, stdout)) => success && (!is_zed || stdout.starts_with("Zed")),
        // A slow first start after an update must not hide a working Cursor.
        None => !is_zed,
    }
}

/// `isKiroIdeLauncher`.
fn is_kiro_ide_launcher(command: &str) -> bool {
    let real = real_path(command).unwrap_or_else(|| command.to_owned());
    let install = path::dirname(host_style(), &path::dirname(host_style(), &real));
    let lower = install.to_lowercase().replace('\\', "/");
    if lower.ends_with("/resources/app") {
        return true;
    }
    std::path::Path::new(&join(&[&install, "resources", "app"])).exists()
}

fn owned(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| (*arg).to_owned()).collect()
}

/// `resolveEditorCommand`.
pub fn resolve_editor_command(
    editor: &Editor,
    env: &Environment,
    platform: &str,
) -> Option<EditorCommand> {
    let commands = editor.commands?;
    let base_args = editor.base_args;
    let prefer_bundle = platform == "darwin" && editor.id == "zed";
    let prefer_zeditor = platform == "linux" && editor.id == "zed";
    let probe_cursor = editor.id == "cursor" && platform != "win32";
    if platform == "win32" && editor.id == "zed" {
        let is_stable = |resolved: &str| !is_prerelease_zed_path(resolved);
        let mut first_command: Option<&str> = None;
        for command in commands {
            let matches = resolve_command_paths(command, env, platform, &is_stable);
            if let Some(stable) = matches.iter().find(|found| is_stable(found)) {
                let is_first = first_command.is_none() && Some(stable) == matches.first();
                return Some(EditorCommand {
                    command: if is_first {
                        (*command).to_owned()
                    } else {
                        stable.clone()
                    },
                    base_args: owned(base_args),
                });
            }
            if first_command.is_none() && !matches.is_empty() {
                first_command = Some(command);
            }
        }
        if let Some(command) = first_command {
            return Some(EditorCommand {
                command: command.to_owned(),
                base_args: owned(base_args),
            });
        }
    } else if !prefer_bundle && !prefer_zeditor && !probe_cursor {
        for command in commands {
            if editor.id == "kiro" {
                let Some(found) = resolve_command_paths(command, env, platform, &|_| true)
                    .into_iter()
                    .next()
                else {
                    continue;
                };
                let resolved = path::resolve(host_style(), &found);
                let ide = is_kiro_ide_launcher(&resolved);
                return Some(EditorCommand {
                    command: resolved,
                    base_args: if ide { Vec::new() } else { owned(base_args) },
                });
            }
            if is_command_available(command, env, platform) {
                return Some(EditorCommand {
                    command: (*command).to_owned(),
                    base_args: owned(base_args),
                });
            }
        }
    }

    let home = get(env, "HOME");
    let names = install_names(editor);
    let command = commands[0];
    let mut candidates: Vec<String> = if probe_cursor {
        commands
            .iter()
            .map(|command| (*command).to_owned())
            .collect()
    } else {
        Vec::new()
    };
    let mut toolbox: Option<(String, &str)> = None;

    if platform == "darwin" {
        let mut roots = Vec::new();
        if let Some(home) = home.filter(|home| !home.is_empty()) {
            roots.push(join(&[home, "Applications"]));
        }
        roots.push("/Applications".into());
        for root in &roots {
            let mut bundles: Vec<String> = names.iter().map(|name| format!("{name}.app")).collect();
            for entry in read_directory(root) {
                if names
                    .iter()
                    .any(|name| entry == format!("{name}.app") || is_versioned_bundle(&entry, name))
                    && !bundles.contains(&entry)
                {
                    bundles.push(entry);
                }
            }
            for bundle in &bundles {
                let contents = join(&[root, bundle, "Contents"]);
                if editor.jetbrains || editor.id == "zed" {
                    let binary = if editor.id == "zed" { "cli" } else { command };
                    candidates.push(join(&[&contents, "MacOS", binary]));
                } else {
                    candidates.push(join(&[&contents, "Resources/app/bin", command]));
                    candidates.push(join(&[&contents, "Resources/app/bin/code"]));
                }
            }
        }
        if let Some(home) = home.filter(|home| !home.is_empty())
            && editor.jetbrains
        {
            let dir = join(&[
                home,
                "Library/Application Support/JetBrains/Toolbox/scripts",
            ]);
            candidates.push(join(&[&dir, command]));
            toolbox = Some((dir, ""));
        }
    } else if platform == "win32" {
        let mut roots = Vec::new();
        if let Some(local) = get(env, "LOCALAPPDATA").filter(|value| !value.is_empty()) {
            roots.push(join(&[local, "Programs"]));
        }
        for name in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
            if let Some(root) = get(env, name).filter(|value| !value.is_empty()) {
                roots.push(root.to_owned());
            }
        }
        if editor.jetbrains {
            if let Some(local) = get(env, "LOCALAPPDATA").filter(|value| !value.is_empty()) {
                let dir = join(&[local, "JetBrains/Toolbox/scripts"]);
                candidates.push(join(&[&dir, &format!("{command}.cmd")]));
                toolbox = Some((dir, ".cmd"));
            }
            for root in &roots {
                for directory in [root.clone(), join(&[root, "JetBrains"])] {
                    for entry in read_directory(&directory) {
                        if names
                            .iter()
                            .any(|name| entry == *name || entry.starts_with(&format!("{name} ")))
                        {
                            candidates.push(join(&[
                                &directory,
                                &entry,
                                "bin",
                                &format!("{command}64.exe"),
                            ]));
                            candidates.push(join(&[
                                &directory,
                                &entry,
                                "bin",
                                &format!("{command}.exe"),
                            ]));
                        }
                    }
                }
            }
        } else {
            let name = match editor.id {
                "vscode" => "Microsoft VS Code",
                "vscode-insiders" => "Microsoft VS Code Insiders",
                _ => editor.label,
            };
            for root in &roots {
                candidates.push(join(&[
                    root,
                    name,
                    "resources/app/bin",
                    &format!("{command}.cmd"),
                ]));
                candidates.push(join(&[root, name, "resources/app/bin/code.cmd"]));
                candidates.push(join(&[root, name, "bin", &format!("{command}.cmd")]));
                candidates.push(join(&[root, name, "bin/code.cmd"]));
                if editor.id == "zed" {
                    candidates.push(join(&[root, name, "bin", "zed.exe"]));
                    candidates.push(join(&[root, name, "zed.exe"]));
                }
            }
        }
    } else if platform == "linux" {
        let mut dirs = Vec::new();
        if let Some(home) = home.filter(|home| !home.is_empty()) {
            dirs.push(join(&[home, ".local/bin"]));
        }
        dirs.extend(["/usr/local/bin", "/usr/bin", "/snap/bin"].map(String::from));
        let data_home = get(env, "XDG_DATA_HOME")
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                home.filter(|home| !home.is_empty())
                    .map(|home| join(&[home, ".local/share"]))
            });
        if editor.jetbrains
            && let Some(data_home) = data_home
        {
            let dir = join(&[&data_home, "JetBrains/Toolbox/scripts"]);
            dirs.push(dir.clone());
            toolbox = Some((dir, ""));
        }
        if prefer_zeditor {
            for name in ["zeditor", "zed"] {
                candidates.push(name.to_owned());
                candidates.extend(dirs.iter().map(|dir| join(&[dir, name])));
            }
        } else {
            for dir in &dirs {
                for name in commands {
                    candidates.push(join(&[dir, name]));
                }
            }
        }
    }

    if prefer_bundle {
        candidates.extend(commands.iter().map(|command| (*command).to_owned()));
    }
    if let Some((dir, suffix)) = &toolbox {
        let mut scripts: Vec<String> = read_directory(dir)
            .into_iter()
            .filter(|entry| {
                entry.starts_with(command)
                    && entry.ends_with(suffix)
                    && entry.len() >= command.len() + suffix.len()
                    && {
                        let number = &entry[command.len()..entry.len() - suffix.len()];
                        !number.is_empty() && number.chars().all(|c| c.is_ascii_digit())
                    }
            })
            .collect();
        scripts.sort_by(|a, b| a.len().cmp(&b.len()).then_with(|| a.cmp(b)));
        candidates.extend(scripts.iter().map(|entry| join(&[dir, entry])));
    }

    let probe_zed = editor.id == "zed" && platform != "win32";
    let mut rejected: Vec<String> = Vec::new();
    for candidate in &candidates {
        let matches: Vec<Option<String>> = if (probe_zed || probe_cursor) && candidate == command {
            resolve_command_paths(candidate, env, platform, &|_| false)
                .into_iter()
                .map(Some)
                .collect()
        } else {
            vec![resolve_command_path(candidate, env, platform)]
        };
        for resolved in &matches {
            let Some(resolved) = resolved else { continue };
            if rejected.contains(resolved) {
                continue;
            }
            let probed =
                probe_cursor || (probe_zed && path::basename(host_style(), candidate) == "zed");
            if probed && !is_editor_command(resolved, probe_zed) {
                rejected.push(resolved.clone());
                continue;
            }
            let first = matches.first().and_then(Option::as_ref) == Some(resolved);
            let kiro_ide =
                editor.id == "kiro" && (platform != "linux" || is_kiro_ide_launcher(resolved));
            return Some(EditorCommand {
                command: if first {
                    candidate.clone()
                } else {
                    resolved.clone()
                },
                base_args: if kiro_ide {
                    Vec::new()
                } else {
                    owned(base_args)
                },
            });
        }
    }
    None
}

/// `hasGraphicalLinuxSession`.
fn has_graphical_session(env: &Environment) -> bool {
    ["DISPLAY", "WAYLAND_DISPLAY"]
        .iter()
        .any(|name| get(env, name).is_some_and(|value| !crate::js_trim(value).is_empty()))
}

/// `shouldUseWindowsHostFromWsl`.
fn windows_host_from_wsl(platform: &str, env: &Environment) -> bool {
    platform == "linux"
        && (get(env, "WSL_DISTRO_NAME").is_some() || get(env, "WSL_INTEROP").is_some())
        && get(env, "SSH_CONNECTION").is_none()
        && get(env, "SSH_TTY").is_none()
        && get(env, "container").is_none()
}

/// `fileManagerCommandForPlatform`.
fn file_manager_command(platform: &str, env: &Environment) -> Option<&'static str> {
    match platform {
        "darwin" => Some("open"),
        "win32" => Some("explorer"),
        _ if windows_host_from_wsl(platform, env) => get(env, "WSL_DISTRO_NAME")
            .is_some_and(|name| !crate::js_trim(name).is_empty())
            .then_some("explorer.exe"),
        _ => has_graphical_session(env).then_some("xdg-open"),
    }
}

/// `hasUsableLinuxDirectoryHandler`: `xdg-mime` names a handler for folders.
fn has_linux_directory_handler(env: &Environment, platform: &str) -> bool {
    if !is_command_available("xdg-mime", env, platform) {
        return false;
    }
    let Ok(mut child) = Command::new("xdg-mime")
        .args(["query", "default", "inode/directory"])
        .env_remove("DISPLAY")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut stdout = String::new();
                if let Some(mut pipe) = child.stdout.take() {
                    let _ = pipe.read_to_string(&mut stdout);
                }
                return status.success() && !crate::js_trim(&stdout).is_empty();
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// `isUsableFileManagerCommand`.
fn is_usable_file_manager(command: &str, env: &Environment, platform: &str) -> bool {
    is_command_available(command, env, platform)
        && (command != "xdg-open" || has_linux_directory_handler(env, platform))
}

/// `resolveUsableFileManagerCommand`.
fn usable_file_manager(platform: &str, env: &Environment) -> Option<&'static str> {
    if let Some(command) = file_manager_command(platform, env)
        && is_usable_file_manager(command, env, platform)
    {
        return Some(command);
    }
    (windows_host_from_wsl(platform, env)
        && has_graphical_session(env)
        && is_usable_file_manager("xdg-open", env, platform))
    .then_some("xdg-open")
}

/// `buildAvailableEditors`.
pub fn available_editors(platform: &str, env: &Environment) -> Vec<&'static str> {
    editors()
        .filter(|editor| match editor.commands {
            None => usable_file_manager(platform, env).is_some(),
            Some(_) => resolve_editor_command(editor, env, platform).is_some(),
        })
        .map(|editor| editor.id)
        .collect()
}

/// `fileManagerRevealKindForPlatform`.
pub fn file_manager_reveal_kind(platform: &str, env: &Environment) -> Option<&'static str> {
    match platform {
        "darwin" => return Some("finder"),
        "win32" => {
            let root = get(env, "SYSTEMROOT")
                .filter(|value| !value.is_empty())
                .or_else(|| get(env, "windir").filter(|value| !value.is_empty()))
                .unwrap_or(r"C:\Windows");
            let powershell = format!(r"{root}\System32\WindowsPowerShell\v1.0\powershell.exe");
            return is_command_available(&powershell, env, platform).then_some("file-explorer");
        }
        _ => {}
    }
    if windows_host_from_wsl(platform, env) {
        if get(env, "WSL_DISTRO_NAME").is_some_and(|name| !crate::js_trim(name).is_empty())
            && is_command_available("explorer.exe", env, platform)
            && is_command_available("powershell.exe", env, platform)
        {
            return Some("file-explorer");
        }
        return (has_graphical_session(env) && is_usable_file_manager("xdg-open", env, platform))
            .then_some("files");
    }
    has_graphical_session(env).then_some("files")
}

const EDITOR_ENV_KEYS: [&str; 19] = [
    "SYSTEMROOT",
    "windir",
    "WSL_DISTRO_NAME",
    "WSL_INTEROP",
    "SSH_CONNECTION",
    "SSH_TTY",
    "container",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "PATH",
    "Path",
    "path",
    "PATHEXT",
    "HOME",
    "LOCALAPPDATA",
    "ProgramFiles",
    "ProgramW6432",
    "XDG_DATA_HOME",
    "ProgramFiles(x86)",
];

/// The user manager's graphical session variables over D-Bus (`readGraphicalSessionEnv`), for
/// a server started at boot before the desktop.
fn graphical_session_env() -> Vec<(String, String)> {
    let Ok(output) = Command::new("busctl")
        .args([
            "--user",
            "--json=short",
            "get-property",
            "org.freedesktop.systemd1",
            "/org/freedesktop/systemd1",
            "org.freedesktop.systemd1.Manager",
            "Environment",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&output.stdout) else {
        return Vec::new();
    };
    parsed["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(serde_json::Value::as_str)
        .filter_map(|line| {
            let (key, value) = line.split_once('=')?;
            (!key.is_empty() && ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"].contains(&key))
                .then(|| (key.to_owned(), value.to_owned()))
        })
        .collect()
}

/// `readEditorEnv`: the variables discovery reads from this process, plus the desktop
/// session's display on Linux when this process has none.
pub fn editor_env(platform: &str) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = EDITOR_ENV_KEYS
        .iter()
        .filter_map(|key| Some(((*key).to_owned(), std::env::var(key).ok()?)))
        .collect();
    if platform == "linux" && !has_graphical_session(&env) {
        let host = crate::current_environment();
        if !has_graphical_session(&host) {
            for (key, value) in graphical_session_env() {
                env.retain(|(existing, _)| *existing != key);
                env.push((key, value));
            }
        }
    }
    env
}
