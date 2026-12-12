//! A project folder's repository identity from its git remotes (`RepositoryIdentityResolver.ts`).
//! Of the hosts' `refineRepositoryIdentity` steps only Cursor Origin's is here: GitHub, GitLab and
//! Forgejo refine identities on hosts no definition recognizes by asking the configured host.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::{Map, Value, json};

use crate::remote::{
    is_ssh_remote_url, normalize_git_remote_url, parse_git_remote_host,
    repository_path_from_remote_url, without_remote_url_credentials,
};
use crate::{
    canonical_repository_path, find_by_public_host, recognize_remote, repository_key_from_remote,
};

/// `isLocalRemoteUrl`: local paths would give unrelated repositories the same identity.
fn is_local_remote_url(url: &str) -> bool {
    static FILE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^file:").expect("file"));
    static SCHEME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^[a-z][a-z0-9+.-]*://").expect("scheme"));
    static DRIVE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^[a-z]:[\\/]").expect("drive"));
    if FILE.is_match(url) {
        return true;
    }
    if SCHEME.is_match(url) {
        return false;
    }
    if DRIVE.is_match(url) {
        return true;
    }
    let colon = url.find(':');
    let slash = url.find(['\\', '/']);
    match colon {
        None => true,
        Some(colon) => slash.is_some_and(|slash| slash < colon),
    }
}

/// `isInsteadOfShorthand`: `github:owner/repo` reads as scp syntax with a dotless host.
fn is_instead_of_shorthand(url: &str) -> bool {
    static SCHEME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^[a-z][a-z0-9+.-]*://").expect("scheme"));
    !SCHEME.is_match(url)
        && parse_git_remote_host(url).is_some_and(|host| !host.hostname.contains('.'))
}

fn is_recognized_remote(url: &str) -> bool {
    recognize_remote(url).unwrap_or("unknown") != "unknown"
}

/// `parseConfiguredRemoteUrls`: the first configured URL of each remote.
fn parse_configured_remote_urls(config: &str) -> HashMap<String, String> {
    static LINE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^remote\.([^ ]+)\.url (.+)$").expect("line"));
    let mut urls = HashMap::new();
    for line in config.split('\n') {
        if let Some(found) = LINE.captures(line) {
            urls.entry(found[1].to_owned())
                .or_insert_with(|| found[2].to_owned());
        }
    }
    urls
}

/// Remotes in the order `git remote -v` first names them (a JS `Map` keeps insertion order).
type Remotes = Vec<(String, String)>;

fn remote_get<'a>(remotes: &'a Remotes, name: &str) -> Option<&'a str> {
    remotes
        .iter()
        .find(|(remote, _)| remote == name)
        .map(|(_, url)| url.as_str())
}

/// `parseRemoteFetchUrls`.
fn parse_remote_fetch_urls(stdout: &str, configured: &HashMap<String, String>) -> Remotes {
    static LINE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^([^\t]+)\t(.+) \((fetch|push)\)(?:[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+\[[^\]]+\])?$").expect("line")
    });
    let mut remotes: Remotes = Vec::new();
    for line in stdout.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let Some(found) = LINE.captures(line) else {
            continue;
        };
        let (name, fetch_url, direction) = (&found[1], &found[2], &found[3]);
        let remote_url = match configured.get(name) {
            Some(configured)
                if is_recognized_remote(configured)
                    && !(is_instead_of_shorthand(configured)
                        && is_recognized_remote(fetch_url)) =>
            {
                configured.as_str()
            }
            _ => fetch_url,
        };
        if direction != "fetch"
            || name.is_empty()
            || remote_url.is_empty()
            || is_local_remote_url(remote_url)
        {
            continue;
        }
        let url = without_remote_url_credentials(remote_url);
        match remotes.iter_mut().find(|(remote, _)| remote == name) {
            Some(entry) => entry.1 = url,
            None => remotes.push((name.to_owned(), url)),
        }
    }
    remotes
}

/// `pickMarkedRemote`: the remote `gh repo set-default` marked.
fn pick_marked_remote(remotes: &Remotes, resolved: &str) -> Option<(String, String)> {
    static MARK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^remote\.(.+)\.gh-resolved[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+([^\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+)$").expect("mark")
    });
    let marks: Vec<(String, String, String)> = resolved
        .split('\n')
        .filter_map(|line| {
            let found = MARK.captures(crate::remote::js_trim(line))?;
            let url = remote_get(remotes, &found[1])?;
            Some((found[1].to_owned(), url.to_owned(), found[2].to_owned()))
        })
        .collect();
    let [(name, url, value)] = marks.as_slice() else {
        return None;
    };
    if value == "base" {
        return Some((name.clone(), url.clone()));
    }
    let host = parse_git_remote_host(url).map(|remote| remote.host);
    let marked = value.to_lowercase();
    remotes
        .iter()
        .find(|(_, candidate)| {
            parse_git_remote_host(candidate).map(|remote| remote.host) == host
                && normalize_git_remote_url(candidate)
                    .split('/')
                    .skip(1)
                    .collect::<Vec<_>>()
                    .join("/")
                    == marked
        })
        .cloned()
}

/// `pickPrimaryRemote`: the marked remote, else `upstream`, `origin`, then the first by name.
fn pick_primary_remote(remotes: &Remotes, resolved: &str) -> Option<(String, String)> {
    if let Some(marked) = pick_marked_remote(remotes, resolved) {
        return Some(marked);
    }
    for preferred in ["upstream", "origin"] {
        if let Some(url) = remote_get(remotes, preferred).filter(|url| !url.is_empty()) {
            return Some((preferred.to_owned(), url.to_owned()));
        }
    }
    let mut sorted: Vec<&(String, String)> = remotes.iter().collect();
    // `localeCompare` on remote names, approximated by case-insensitive order then code points.
    sorted.sort_by(|left, right| {
        left.0
            .to_lowercase()
            .cmp(&right.0.to_lowercase())
            .then_with(|| left.0.cmp(&right.0))
    });
    sorted
        .first()
        .filter(|(name, url)| !name.is_empty() && !url.is_empty())
        .map(|entry| (*entry).clone())
}

/// `repositoryPathOf`: the display path, keeping a literal `.git` the key has.
fn repository_path_of(canonical_key: &str, remote_url: &str) -> String {
    let canonical_path = canonical_key
        .split('/')
        .skip(1)
        .collect::<Vec<_>>()
        .join("/");
    let Some(display) = repository_path_from_remote_url(remote_url) else {
        return canonical_path;
    };
    let wanted = canonical_repository_path(&canonical_path);
    [display.clone(), format!("{display}.git")]
        .into_iter()
        .find(|path| canonical_repository_path(path) == wanted)
        .unwrap_or(canonical_path)
}

/// `sshResolvedRemoteUrl`: an SSH remote keyed by the host its ssh config alias points at.
fn ssh_resolved_remote_url(remote_url: &str) -> String {
    static SSH_REMOTE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?s)^((?:ssh://)?)((?:[^-@/:][^@/:]*@)?)([A-Za-z0-9][A-Za-z0-9._-]*)([:/].*)$")
            .expect("ssh")
    });
    static HOST_NAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9.-]*$").expect("host"));
    static IPV4: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\d.]+$").expect("ipv4"));
    let trimmed = crate::remote::js_trim(remote_url);
    let Some(found) = is_ssh_remote_url(remote_url)
        .then(|| SSH_REMOTE.captures(trimmed))
        .flatten()
    else {
        return remote_url.to_owned();
    };
    let (scheme, user, host, rest) = (&found[1], &found[2], &found[3], &found[4]);
    if find_by_public_host(host).is_some() {
        return remote_url.to_owned();
    }
    let Some(stdout) = run(
        "ssh",
        &["-G", &format!("{user}{host}")],
        None,
        Duration::from_secs(5),
    ) else {
        return remote_url.to_owned();
    };
    let stdout: String = stdout.chars().take(64_000).collect();
    let Some(hostname) = stdout
        .split('\n')
        .find_map(|line| line.strip_prefix("hostname "))
        .map(|name| crate::remote::js_trim(name).to_lowercase())
    else {
        return remote_url.to_owned();
    };
    if !HOST_NAME.is_match(&hostname)
        || IPV4.is_match(&hostname)
        || hostname == host.to_lowercase()
        || (host.contains('.') && find_by_public_host(&hostname).is_none())
    {
        return remote_url.to_owned();
    }
    format!("{scheme}{user}{hostname}{rest}")
}

/// Runs a command; its stdout when it exits 0, `None` otherwise or on a timeout.
fn run(command: &str, args: &[&str], git_env: Option<()>, timeout: Duration) -> Option<String> {
    let mut process = Command::new(command);
    process
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if git_env.is_some() {
        apply_git_env(&mut process);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        process.creation_flags(0x0800_0000);
    }
    let mut child = process.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut text = Vec::new();
        let _ = std::io::Read::read_to_end(&mut stdout, &mut text);
        text
    });
    let started = Instant::now();
    let status = loop {
        match child.try_wait().ok()? {
            Some(status) => break status,
            None if started.elapsed() > timeout => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            None => std::thread::sleep(Duration::from_millis(5)),
        }
    };
    let text = String::from_utf8_lossy(&reader.join().ok()?).into_owned();
    status.success().then_some(text)
}

/// `gitEnv`: no inherited repository selectors, and `safe.bareRepository=explicit` appended to
/// the `GIT_CONFIG_*` list (`unsetInheritedRepositoryEnv`, `explicitBareRepositoryEnv`).
fn apply_git_env(process: &mut Command) {
    const SELECTORS: [&str; 6] = [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ];
    let windows = cfg!(windows);
    let normalize = |name: &str| {
        if windows {
            name.to_uppercase()
        } else {
            name.to_owned()
        }
    };
    let names: Vec<String> = std::env::vars_os()
        .filter_map(|(name, _)| name.into_string().ok())
        .collect();
    for name in &names {
        if SELECTORS.contains(&normalize(name).as_str()) {
            process.env_remove(name);
        }
    }
    static COUNT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[ \t\r\n\x0B\x0C]*(?:\+?\d+|-0+)").expect("count"));
    let count_keys: Vec<&String> = names
        .iter()
        .filter(|name| normalize(name) == "GIT_CONFIG_COUNT")
        .collect();
    let count_key = count_keys
        .last()
        .map_or("GIT_CONFIG_COUNT".to_owned(), |key| (*key).clone());
    let inherited = std::env::var(&count_key).ok();
    let count = match inherited.as_deref() {
        None | Some("") => 0,
        Some(value) => {
            if COUNT.find(value).map(|found| found.as_str()) != Some(value) {
                return;
            }
            // `Number.parseInt`: leading whitespace and sign, then digits.
            let digits: String = value
                .trim_start_matches([' ', '\t', '\r', '\n', '\u{b}', '\u{c}'])
                .trim_start_matches('+')
                .chars()
                .take_while(char::is_ascii_digit)
                .collect();
            digits.parse::<u64>().unwrap_or(0)
        }
    };
    for key in count_keys
        .iter()
        .map(|key| key.as_str())
        .chain([count_key.as_str()])
    {
        process.env(key, (count + 1).to_string());
    }
    process.env(format!("GIT_CONFIG_KEY_{count}"), "safe.bareRepository");
    process.env(format!("GIT_CONFIG_VALUE_{count}"), "explicit");
}

fn git(args: &[&str]) -> Option<String> {
    run("git", args, Some(()), Duration::from_secs(30))
}

/// `RepositoryIdentityCacheKey`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct RootKey {
    root_path: String,
    is_bare: bool,
}

/// `resolveRepositoryIdentityCacheKey`: the work tree root, or a bare repository's git dir.
fn resolve_root(cwd: &str) -> Option<RootKey> {
    match std::fs::metadata(cwd) {
        Ok(info) if !info.is_dir() => return None,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
        _ => {}
    }
    // `git rev-parse` exits non-zero outside a work tree; that and a timeout differ in Node only
    // by the timeout, which is not set for these calls.
    if let Some(stdout) = git(&["-C", cwd, "rev-parse", "--show-toplevel"]) {
        let root = stdout.strip_suffix('\n').unwrap_or(&stdout).to_owned();
        return (!root.is_empty()).then_some(RootKey {
            root_path: root,
            is_bare: false,
        });
    }
    for (git_dir, entry) in [(".", "HEAD"), (".git", ".git")] {
        let target = Path::new(cwd).join(entry);
        let has_entry = target.exists() || std::fs::read_link(&target).is_ok();
        if !has_entry {
            continue;
        }
        let Some(stdout) = git(&[
            "-C",
            cwd,
            &format!("--git-dir={git_dir}"),
            "rev-parse",
            "--is-bare-repository",
            "--absolute-git-dir",
        ]) else {
            continue;
        };
        let mut lines = stdout.split('\n');
        let is_bare = lines.next() == Some("true");
        let rest = lines.collect::<Vec<_>>().join("\n");
        let root = rest.strip_suffix('\n').unwrap_or(&rest).to_owned();
        return (is_bare && !root.is_empty()).then_some(RootKey {
            root_path: root,
            is_bare: true,
        });
    }
    None
}

fn insert_text(map: &mut Map<String, Value>, key: &str, value: &str) {
    if !value.is_empty() {
        map.insert(key.into(), json!(value));
    }
}

/// `resolveRepositoryIdentityFromCacheKey` and `buildRepositoryIdentity`.
fn resolve_identity(key: &RootKey) -> Option<Value> {
    let mut base = vec!["-C", key.root_path.as_str()];
    if key.is_bare {
        base.push("--git-dir=.");
    }
    let with = |args: &[&'static str]| -> Vec<&str> {
        base.iter().copied().chain(args.iter().copied()).collect()
    };
    let remote_out = git(&with(&["remote", "-v"]))?;
    let resolved = git(&with(&[
        "config",
        "--get-regexp",
        r"^remote\..*\.(url|gh-resolved)$",
    ]))
    .unwrap_or_default();
    let remotes = parse_remote_fetch_urls(&remote_out, &parse_configured_remote_urls(&resolved));
    let (remote_name, remote_url) = pick_primary_remote(&remotes, &resolved)?;
    let origin_url = remote_get(&remotes, "origin").map(str::to_owned);
    let key_url = ssh_resolved_remote_url(&remote_url);
    let origin_key_url = match &origin_url {
        Some(origin) if origin != &remote_url => ssh_resolved_remote_url(origin),
        _ => key_url.clone(),
    };

    let canonical_key = repository_key_from_remote(&key_url);
    let provider = recognize_remote(&remote_url);
    let repository_path = repository_path_of(&canonical_key, &remote_url);
    let segments: Vec<&str> = repository_path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    let origin = origin_url
        .filter(|url| !url.is_empty())
        .and_then(|origin_url| {
            let origin_key = repository_key_from_remote(&origin_key_url);
            (origin_key != canonical_key).then(|| {
                let mut origin = Map::new();
                origin.insert("canonicalKey".into(), json!(origin_key));
                origin.insert("remoteUrl".into(), json!(origin_url));
                insert_text(
                    &mut origin,
                    "displayName",
                    &repository_path_of(&origin_key, &origin_url),
                );
                Value::Object(origin)
            })
        });

    let mut identity = Map::new();
    identity.insert("canonicalKey".into(), json!(canonical_key));
    identity.insert(
        "locator".into(),
        json!({ "source": "git-remote", "remoteName": remote_name, "remoteUrl": remote_url }),
    );
    identity.insert("rootPath".into(), json!(key.root_path));
    insert_text(&mut identity, "displayName", &repository_path);
    if let Some(provider) = provider {
        identity.insert("provider".into(), json!(provider));
    }
    if let Some(owner) = segments.first() {
        identity.insert("owner".into(), json!(owner));
    }
    if let Some(name) = segments.last() {
        identity.insert("name".into(), json!(name));
    }
    if let Some(origin) = origin {
        identity.insert("origin".into(), origin);
    }
    // Cursor Origin's `refineRepositoryIdentity`: its repositories browse under cursor.com.
    if provider == Some("cursor-origin")
        && let Some(path) = repository_path_from_remote_url(&remote_url)
    {
        identity.insert(
            "webUrl".into(),
            json!(format!("https://cursor.com/codebase/{path}")),
        );
    }
    Some(Value::Object(identity))
}

/// Found identities live 15 minutes and misses one, as in the Node resolver's caches.
const POSITIVE_TTL: Duration = Duration::from_secs(15 * 60);
const NEGATIVE_TTL: Duration = Duration::from_secs(60);
const CAPACITY: usize = 512;

#[derive(Default)]
struct Caches {
    roots: BTreeMap<String, (Instant, Option<RootKey>)>,
    identities: HashMap<RootKey, (Instant, Option<Value>)>,
}

static CACHES: LazyLock<Mutex<Caches>> = LazyLock::new(Default::default);

fn fresh<T: Clone>(entry: Option<&(Instant, Option<T>)>) -> Option<Option<T>> {
    let (at, value) = entry?;
    let ttl = if value.is_some() {
        POSITIVE_TTL
    } else {
        NEGATIVE_TTL
    };
    (at.elapsed() < ttl).then(|| value.clone())
}

/// `resolve(cwd, { refresh: true })` before its lookup: the next `resolve` reads `cwd` afresh.
pub fn forget(cwd: &str) {
    if let Ok(mut caches) = CACHES.lock()
        && let Some((_, root)) = caches.roots.remove(cwd)
        && let Some(root) = root
    {
        caches.identities.remove(&root);
    }
}

/// `RepositoryIdentityResolver.resolve`: the identity of the repository `cwd` is in, or `None`.
pub fn resolve(cwd: &str) -> Option<Value> {
    let cached_root = CACHES
        .lock()
        .ok()
        .and_then(|caches| fresh(caches.roots.get(cwd)));
    let root = match cached_root {
        Some(root) => root,
        None => {
            let root = resolve_root(cwd);
            if let Ok(mut caches) = CACHES.lock() {
                if caches.roots.len() >= CAPACITY {
                    caches.roots.clear();
                }
                caches
                    .roots
                    .insert(cwd.to_owned(), (Instant::now(), root.clone()));
            }
            root
        }
    }?;
    let cached = CACHES
        .lock()
        .ok()
        .and_then(|caches| fresh(caches.identities.get(&root)));
    if let Some(identity) = cached {
        return identity;
    }
    let identity = resolve_identity(&root);
    if let Ok(mut caches) = CACHES.lock() {
        if caches.identities.len() >= CAPACITY {
            caches.identities.clear();
        }
        caches
            .identities
            .insert(root, (Instant::now(), identity.clone()));
    }
    identity
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::userless_scp_remote_host;

    #[test]
    fn remotes_parse_and_pick_like_the_resolver() {
        let stdout = "origin\tgit@github.com:me/app.git (fetch)\norigin\tgit@github.com:me/app.git (push)\nupstream\thttps://tok@github.com/org/app (fetch)\nlocal\t../other (fetch)\n";
        let remotes = parse_remote_fetch_urls(stdout, &HashMap::new());
        assert_eq!(remotes.len(), 2);
        assert_eq!(
            remote_get(&remotes, "upstream"),
            Some("https://github.com/org/app")
        );
        assert_eq!(pick_primary_remote(&remotes, "").unwrap().0, "upstream");
        let marked = pick_primary_remote(&remotes, "remote.origin.gh-resolved base\n").unwrap();
        assert_eq!(marked.0, "origin");
        assert_eq!(
            repository_path_of("github.com/me/app", "git@github.com:Me/App.git"),
            "Me/App"
        );
        assert!(userless_scp_remote_host("host:a/b").is_some());
    }
}
