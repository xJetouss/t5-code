//! T5's managed folders (`project/ManagedProjectFolders.ts`): the scratch folder of the
//! "No project" project and the folder new named projects go in.

use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use t5_shell::path::{self, Style};

fn separator(style: Style) -> char {
    if style == Style::Win32 { '\\' } else { '/' }
}

/// `path.resolve(baseDir, "projects")`.
pub fn named_projects_root(style: Style, base_dir: &str) -> String {
    path::resolve(style, &format!("{base_dir}{}projects", separator(style)))
}

/// `scratchFolderRoot`: `path.resolve(baseDir, "scratch")`.
pub fn scratch_folder_root(style: Style, base_dir: &str) -> String {
    path::resolve(style, &format!("{base_dir}{}scratch", separator(style)))
}

/// What `git rev-parse --is-inside-work-tree …` says about a folder.
#[derive(Debug, PartialEq, Eq)]
pub enum Probe {
    /// Inside a Git work tree.
    WorkTree,
    /// Not in a repository, or Git is missing.
    None,
    /// Git failed in another way, or did not answer in five seconds.
    Failed,
}

/// `GitVcsDriver.detectRepository` as far as `scratchRoot` needs it: whether `cwd` is inside a
/// Git work tree. A Git that answers anything but `true` first (inside `.git`, say) reads as none.
pub fn probe_work_tree(cwd: &str) -> Probe {
    if !Path::new(cwd).is_dir() {
        // The spawner refuses a missing working folder before it starts Git.
        return Probe::Failed;
    }
    let mut command = Command::new("git");
    command
        .args([
            "rev-parse",
            "--is-inside-work-tree",
            "--show-toplevel",
            "--git-common-dir",
        ])
        .current_dir(cwd)
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Probe::None,
        Err(_) => return Probe::Failed,
    };
    let read = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut text = String::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_string(&mut text);
            }
            text
        })
    };
    let stdout = read(
        child
            .stdout
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
    );
    let stderr = read(
        child
            .stderr
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Probe::Failed;
            }
        }
    };
    let stdout = stdout.join().unwrap_or_default();
    let stderr = stderr.join().unwrap_or_default();
    if status.success() {
        let first = stdout
            .strip_suffix('\n')
            .unwrap_or(&stdout)
            .split('\n')
            .next()
            .unwrap_or("");
        return if t5_shell::js_trim(first) == "true" {
            Probe::WorkTree
        } else {
            Probe::None
        };
    }
    let fatal = stderr.lines().any(|line| {
        line.starts_with("fatal: not a git repository")
            || line.starts_with("fatal: cannot use bare repository")
    });
    if stdout.starts_with("false") || fatal {
        Probe::None
    } else {
        Probe::Failed
    }
}

/// `managedFolders.scratchRoot`: the scratch folder, unless the data folder sits in a Git work
/// tree (scratch there would inherit its status) or Git could not tell.
///
/// Node follows a symlinked scratch folder to its target when a project already lives there;
/// that needs the project table, so a symlinked folder is reported as such and the caller asks
/// Node.
/// `scratch_root`'s answer.
#[derive(Debug, PartialEq, Eq)]
pub enum ScratchRoot {
    Unavailable,
    At(String),
    /// Behind a symbolic link: Node may answer the link's target.
    BehindLink,
}

pub fn scratch_root(style: Style, base_dir: &str) -> ScratchRoot {
    match probe_work_tree(base_dir) {
        Probe::WorkTree | Probe::Failed => ScratchRoot::Unavailable,
        Probe::None => {
            let root = scratch_folder_root(style, base_dir);
            if is_behind_link(&root) {
                ScratchRoot::BehindLink
            } else {
                ScratchRoot::At(root)
            }
        }
    }
}

/// Whether any existing part of `path` is a symbolic link or junction.
fn is_behind_link(path: &str) -> bool {
    Path::new(path).ancestors().any(|part| {
        std::fs::symlink_metadata(part).is_ok_and(|metadata| {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                // FILE_ATTRIBUTE_REPARSE_POINT: symlinks and junctions.
                metadata.file_attributes() & 0x400 != 0
            }
            #[cfg(not(windows))]
            {
                metadata.file_type().is_symlink()
            }
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(cwd: &Path, args: &[&str]) {
        let status = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        assert!(status.is_ok_and(|status| status.success()), "git {args:?}");
    }

    #[test]
    fn probes_work_trees_like_node() {
        if Command::new("git").arg("--version").output().is_err() {
            return;
        }
        let root = std::env::temp_dir().join(format!("t5-folders-{}", std::process::id()));
        let plain = root.join("plain");
        let repo = root.join("repo");
        let bare = root.join("bare.git");
        for dir in [&plain, &repo, &bare] {
            std::fs::create_dir_all(dir).unwrap();
        }
        git(&repo, &["init", "-q"]);
        git(&bare, &["init", "-q", "--bare"]);
        let text = |path: &Path| path.to_string_lossy().into_owned();
        // A temp folder can itself sit in a work tree on odd machines; then this test says nothing.
        if probe_work_tree(&text(&plain)) == Probe::None {
            assert_eq!(probe_work_tree(&text(&repo)), Probe::WorkTree);
            assert_eq!(probe_work_tree(&text(&repo.join(".git"))), Probe::None);
            assert_eq!(probe_work_tree(&text(&bare)), Probe::None);
            assert_eq!(probe_work_tree(&text(&root.join("missing"))), Probe::Failed);
            let style = if cfg!(windows) {
                Style::Win32
            } else {
                Style::Posix
            };
            assert_eq!(scratch_root(style, &text(&repo)), ScratchRoot::Unavailable);
            assert_eq!(
                scratch_root(style, &text(&plain)),
                ScratchRoot::At(text(&plain.join("scratch")))
            );
        }
        let _ = std::fs::remove_dir_all(&root);
    }
}
