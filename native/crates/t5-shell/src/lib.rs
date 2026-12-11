//! Command lookup on PATH, the same as the Node server's `resolveCommandPath`,
//! `resolveCommandPaths` and `isCommandAvailable` (`packages/shared/src/shell.ts`): PATHEXT
//! candidates on Windows, case-sensitive Windows folders through their listings, quoted PATH
//! entries, explicit paths, and empty POSIX entries as the working folder. Nothing is cached.

pub mod editors;
pub mod endpoints;
pub mod network;
pub mod path;
pub mod remote;

use std::collections::HashSet;

use path::Style;

/// An environment as a JS object: names keep their spelling and order.
pub type Environment = [(String, String)];

pub(crate) fn get<'a>(env: &'a Environment, name: &str) -> Option<&'a str> {
    env.iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

fn style(platform: &str) -> Style {
    if platform == "win32" {
        Style::Win32
    } else {
        Style::Posix
    }
}

fn path_delimiter(platform: &str) -> char {
    if platform == "win32" { ';' } else { ':' }
}

/// `resolveWindowsPathExtensions`.
pub fn windows_path_extensions(env: &Environment) -> Vec<String> {
    let raw = get(env, "PATHEXT").or_else(|| {
        env.iter()
            .find(|(key, _)| key.to_uppercase() == "PATHEXT")
            .map(|(_, value)| value.as_str())
    });
    let fallback = || [".COM", ".EXE", ".BAT", ".CMD"].map(String::from).to_vec();
    let Some(raw) = raw.filter(|raw| !raw.is_empty()) else {
        return fallback();
    };
    let mut parsed: Vec<String> = Vec::new();
    for entry in raw.split(';') {
        let trimmed = js_trim(entry);
        if trimmed.is_empty() {
            continue;
        }
        let upper = trimmed.to_uppercase();
        let extension = if upper.starts_with('.') {
            upper
        } else {
            format!(".{upper}")
        };
        if !parsed.contains(&extension) {
            parsed.push(extension);
        }
    }
    if parsed.is_empty() {
        fallback()
    } else {
        parsed
    }
}

pub fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| {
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
    })
}

fn push_unique(list: &mut Vec<String>, item: String) {
    if !list.contains(&item) {
        list.push(item);
    }
}

/// `resolveCommandCandidates`.
pub fn command_candidates(command: &str, platform: &str, extensions: &[String]) -> Vec<String> {
    if platform != "win32" {
        return vec![command.to_owned()];
    }
    let extension = path::extname(Style::Win32, command);
    let upper = extension.to_uppercase();
    let mut candidates = Vec::new();
    if !extension.is_empty() && extensions.contains(&upper) {
        let kept = command.chars().count() - extension.chars().count();
        let stem: String = command.chars().take(kept).collect();
        push_unique(&mut candidates, command.to_owned());
        push_unique(&mut candidates, format!("{stem}{upper}"));
        push_unique(&mut candidates, format!("{stem}{}", upper.to_lowercase()));
        return candidates;
    }
    for extension in extensions {
        push_unique(&mut candidates, format!("{command}{extension}"));
        push_unique(
            &mut candidates,
            format!("{command}{}", extension.to_lowercase()),
        );
    }
    candidates
}

/// `normalizePathEntry`.
fn normalize_path_entry(entry: &str, platform: &str) -> String {
    if platform == "win32" {
        js_trim(entry).trim_matches('"').to_owned()
    } else {
        entry.to_owned()
    }
}

/// `pathEntriesForPlatform`.
fn path_entries(path_value: &str, platform: &str) -> Vec<String> {
    let mut entries: Vec<String> = Vec::new();
    for entry in path_value.split(path_delimiter(platform)) {
        let entry = if entry.is_empty() && !path_value.is_empty() && platform != "win32" {
            ".".to_owned()
        } else {
            normalize_path_entry(entry, platform)
        };
        if !entry.is_empty() && !entries.contains(&entry) {
            entries.push(entry);
        }
    }
    entries
}

/// `readEnvPath`.
fn env_path(env: &Environment) -> &str {
    get(env, "PATH")
        .or_else(|| get(env, "Path"))
        .or_else(|| get(env, "path"))
        .unwrap_or_default()
}

/// A folder's entry names, as `listPathDirectory` reads them.
struct Listing {
    /// Lower-cased names; None when the folder cannot be listed.
    names: Option<HashSet<String>>,
    cased: Option<Vec<String>>,
}

fn list_directory(directory: &str) -> Listing {
    match std::fs::metadata(directory) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Listing {
            names: Some(HashSet::new()),
            cased: Some(Vec::new()),
        },
        Ok(meta) if meta.is_dir() => {
            let entries: Option<Vec<String>> = std::fs::read_dir(directory).ok().map(|entries| {
                entries
                    .filter_map(Result::ok)
                    .map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .collect()
            });
            Listing {
                names: entries
                    .as_ref()
                    .map(|entries| entries.iter().map(|entry| entry.to_lowercase()).collect()),
                cased: entries,
            }
        }
        _ => Listing {
            names: None,
            cased: None,
        },
    }
}

/// `LISTED_NAME_PATTERN`: `^[\w.+ ()-]*[\w+()-]$`.
fn is_listed_name(name: &str) -> bool {
    let inner = |c: char| c.is_ascii_alphanumeric() || "_.+ ()-".contains(c);
    let last = |c: char| c.is_ascii_alphanumeric() || "_+()-".contains(c);
    name.chars().last().is_some_and(last) && name.chars().all(inner)
}

fn is_absent(names: Option<&HashSet<String>>, candidate: &str) -> bool {
    names.is_some_and(|names| {
        is_listed_name(candidate) && !names.contains(&candidate.to_lowercase())
    })
}

/// `listedCandidateName`.
fn listed_candidate_name(cased: Option<&Vec<String>>, candidate: &str) -> String {
    let Some(cased) = cased else {
        return candidate.to_owned();
    };
    if cased.iter().any(|entry| entry == candidate) || !is_listed_name(candidate) {
        return candidate.to_owned();
    }
    cased
        .iter()
        .find(|entry| is_listed_name(entry) && entry.to_lowercase() == candidate.to_lowercase())
        .cloned()
        .unwrap_or_else(|| candidate.to_owned())
}

/// `listedSpellings`.
fn listed_spellings(candidates: &[String], index: usize, cased: &[String]) -> Vec<String> {
    let candidate = &candidates[index];
    let folded = candidate.to_lowercase();
    if candidates
        .get(index + 1)
        .is_some_and(|next| next.to_lowercase() == folded)
    {
        return Vec::new();
    }
    if !is_listed_name(candidate) {
        return Vec::new();
    }
    cased
        .iter()
        .filter(|entry| {
            is_listed_name(entry) && entry.to_lowercase() == folded && !candidates.contains(entry)
        })
        .cloned()
        .collect()
}

/// `candidateProbeOrder`.
fn probe_order(candidates: &[String], cased: Option<&Vec<String>>) -> Vec<String> {
    let Some(cased) = cased else {
        return candidates.to_vec();
    };
    (0..candidates.len())
        .flat_map(|index| {
            std::iter::once(candidates[index].clone())
                .chain(listed_spellings(candidates, index, cased))
        })
        .collect()
}

#[cfg(unix)]
fn can_execute(file: &str) -> bool {
    let Ok(path) = std::ffi::CString::new(file) else {
        return false;
    };
    // SAFETY: `path` is a valid NUL-terminated string for the call.
    unsafe { libc::access(path.as_ptr(), libc::X_OK) == 0 }
}

#[cfg(not(unix))]
fn can_execute(file: &str) -> bool {
    std::path::Path::new(file).is_file()
}

/// `isExecutableFile`.
fn is_executable_file(file: &str, platform: &str, extensions: &[String]) -> bool {
    if !std::fs::metadata(file).is_ok_and(|meta| meta.is_file()) {
        return false;
    }
    if platform == "win32" {
        let extension = path::extname(Style::Win32, file);
        return !extension.is_empty() && extensions.contains(&extension.to_uppercase());
    }
    can_execute(file)
}

/// `pathSearchCwd`: None for no relative entry, Some(None) when the working folder is unreadable.
fn path_search_cwd(path_value: &str, platform: &str) -> Option<Option<String>> {
    if platform == "win32"
        || path_entries(path_value, platform)
            .iter()
            .all(|entry| entry.starts_with('/'))
    {
        return None;
    }
    Some(
        std::env::current_dir()
            .ok()
            .map(|cwd| cwd.to_string_lossy().into_owned()),
    )
}

/// `findOnPath`.
fn find_on_path(
    path_value: &str,
    candidates: &[String],
    platform: &str,
    extensions: &[String],
    until: &dyn Fn(&str) -> bool,
    cwd: Option<Option<String>>,
) -> Vec<String> {
    let style = style(platform);
    let anchor = match &cwd {
        Some(Some(cwd))
            if path_value
                .split(path_delimiter(platform))
                .find(|entry| entry.is_empty() || *entry == ".")
                == Some("") =>
        {
            Some(cwd.clone())
        }
        _ => None,
    };
    let mut matches = Vec::new();
    for entry in path_entries(path_value, platform) {
        let listing = (platform == "win32").then(|| list_directory(&entry));
        let names = listing.as_ref().and_then(|listing| listing.names.as_ref());
        let cased = listing.as_ref().and_then(|listing| listing.cased.as_ref());
        let base = match &anchor {
            Some(cwd) if entry == "." => cwd.clone(),
            _ => entry.clone(),
        };
        for candidate in probe_order(candidates, cased) {
            if is_absent(names, &candidate) {
                continue;
            }
            let found = path::join(style, &[&base, &candidate]);
            if is_executable_file(&found, platform, extensions) {
                let spelled = listed_candidate_name(cased, &candidate);
                let returned = if spelled == candidate {
                    found
                } else {
                    path::join(style, &[&base, &spelled])
                };
                let last = until(&returned);
                matches.push(returned);
                if last {
                    return matches;
                }
                break;
            }
        }
    }
    matches
}

/// `resolveCommandPath`: the first match, or None.
pub fn resolve_command_path(command: &str, env: &Environment, platform: &str) -> Option<String> {
    let extensions = if platform == "win32" {
        windows_path_extensions(env)
    } else {
        Vec::new()
    };
    let candidates = command_candidates(command, platform, &extensions);
    let explicit = command.contains('/') || (platform == "win32" && command.contains('\\'));
    if explicit {
        let prefix = (platform == "win32")
            .then(|| path::win32_basename(command))
            .filter(|name| !name.is_empty() && command.ends_with(name))
            .map(|name| &command[..command.len() - name.len()]);
        let mut cased: Option<Option<Vec<String>>> = None;
        for (index, candidate) in candidates.iter().enumerate() {
            if is_executable_file(candidate, platform, &extensions) {
                return Some(candidate.clone());
            }
            let Some(prefix) = prefix else { continue };
            let ends_group = candidates
                .get(index + 1)
                .is_none_or(|next| next.to_lowercase() != candidate.to_lowercase());
            if !ends_group {
                continue;
            }
            let listed = cased
                .get_or_insert_with(|| list_directory(&path::dirname(Style::Win32, command)).cased);
            let Some(listed) = listed else { continue };
            let names: Vec<String> = candidates
                .iter()
                .map(|candidate| candidate[prefix.len()..].to_owned())
                .collect();
            for name in listed_spellings(&names, index, listed) {
                let spelling = format!("{prefix}{name}");
                if is_executable_file(&spelling, platform, &extensions) {
                    return Some(spelling);
                }
            }
        }
        return None;
    }
    let path_value = env_path(env);
    if path_value.is_empty() {
        return None;
    }
    find_on_path(
        path_value,
        &candidates,
        platform,
        &extensions,
        &|_| true,
        path_search_cwd(path_value, platform),
    )
    .into_iter()
    .next()
}

/// `resolveCommandPaths`: matches in PATH order up to the first `until` accepts.
pub fn resolve_command_paths(
    command: &str,
    env: &Environment,
    platform: &str,
    until: &dyn Fn(&str) -> bool,
) -> Vec<String> {
    let extensions = if platform == "win32" {
        windows_path_extensions(env)
    } else {
        Vec::new()
    };
    let path_value = env_path(env);
    find_on_path(
        path_value,
        &command_candidates(command, platform, &extensions),
        platform,
        &extensions,
        until,
        path_search_cwd(path_value, platform),
    )
}

/// `isCommandAvailable`.
pub fn is_command_available(command: &str, env: &Environment, platform: &str) -> bool {
    resolve_command_path(command, env, platform).is_some()
}

/// The platform as Node names it (`process.platform`).
pub fn current_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// This process's environment as Node sees it.
pub fn current_environment() -> Vec<(String, String)> {
    std::env::vars_os()
        .map(|(key, value)| {
            (
                key.to_string_lossy().into_owned(),
                value.to_string_lossy().into_owned(),
            )
        })
        .collect()
}
