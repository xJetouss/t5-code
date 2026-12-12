//! Git remote URL parsing: `packages/shared/src/git.ts` (`canonicalRepositoryPath`,
//! `parseGitRemoteRepository`, `normalizeGitRemoteUrl`), `cloneUrl.ts`'
//! `withoutRemoteUrlCredentials`, `sourceControl.ts`' SSH checks, the core definition's
//! `parseGitRemoteHost`, and `repositoryPathFromRemoteUrl`.

use std::sync::LazyLock;

use regex::Regex;
use url::Url;

/// The characters of JavaScript's `\s`, for use inside a character class.
const SPACE: &str = r"\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

pub fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// `String.prototype.trim`.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

fn regex(pattern: &str) -> Regex {
    Regex::new(&pattern.replace("SP", SPACE)).expect("remote pattern")
}

/// `/\.git$/i`.
fn strip_git_suffix(path: &str) -> &str {
    let bytes = path.as_bytes();
    if bytes.len() >= 4 && bytes[bytes.len() - 4..].eq_ignore_ascii_case(b".git") {
        &path[..path.len() - 4]
    } else {
        path
    }
}

fn trim_trailing_slashes(text: &str) -> &str {
    text.trim_end_matches('/')
}

/// `decodeURIComponent`, or `None` where it throws (a malformed escape or invalid UTF-8).
fn decode_uri_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = text.get(index + 1..index + 3)?;
            out.push(
                u8::from_str_radix(hex, 16)
                    .ok()
                    .filter(|_| hex.bytes().all(|b| b.is_ascii_hexdigit()))?,
            );
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `encodeURIComponent`.
fn encode_uri_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn canonical_path_segment(segment: &str) -> String {
    match decode_uri_component(segment) {
        Some(decoded) => encode_uri_component(&decoded.to_lowercase()).to_lowercase(),
        None => segment.to_lowercase(),
    }
}

/// `canonicalRepositoryPath`: a repository path in one lower-case spelling.
pub fn canonical_repository_path(path: &str) -> String {
    path.split('/')
        .map(canonical_path_segment)
        .collect::<Vec<_>>()
        .join("/")
}

static GIT_REMOTE_HELPER: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?i)^[SP]*([a-z][a-z0-9+.-]*)::([\s\S]*)$"));

fn lower_case_remote(value: &str, drop_suffix: bool) -> String {
    let trimmed = trim_trailing_slashes(js_trim(value));
    let dropped = if drop_suffix {
        strip_git_suffix(trimmed)
    } else {
        trimmed
    };
    dropped.to_lowercase()
}

/// A WHATWG URL's `hostname`.
fn url_hostname(url: &Url) -> String {
    url.host_str().unwrap_or_default().to_owned()
}

/// A WHATWG URL's `host`: the hostname and a port other than the scheme's default.
fn url_host(url: &Url) -> String {
    match url.port() {
        Some(port) => format!("{}:{port}", url_hostname(url)),
        None => url_hostname(url),
    }
}

/// The host and repository path a remote names (`parseGitRemoteRepository`).
pub fn parse_git_remote_repository(value: &str, keep_git_suffix: bool) -> Option<(String, String)> {
    static SCHEME: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)^(?:ssh|https?|git)://"));
    static DRIVE: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)^[a-z]:"));
    static SCP: LazyLock<Regex> = LazyLock::new(|| {
        regex(
            r"(?i)^(?:[^-@/\\:SP][^/\\:SP]*@)?(\[[0-9a-f:.]+\]|[^@:/\\SP\[\]]+):/?((?:[^/SP]| )+(?:/+(?:[^/SP]| )+)+)$",
        )
    });
    if GIT_REMOTE_HELPER.is_match(value) {
        return None;
    }
    let drop = |path: &str| -> String {
        if keep_git_suffix {
            path.to_owned()
        } else {
            strip_git_suffix(path).to_owned()
        }
    };
    let normalized = lower_case_remote(value, false);
    if SCHEME.is_match(&normalized) {
        let url = Url::parse(&js_trim(value).to_lowercase()).ok()?;
        let path = canonical_repository_path(trim_trailing_slashes(url.path()));
        let segments: Vec<&str> = path
            .split('/')
            .filter(|segment| !segment.is_empty())
            .collect();
        let hostname = url_hostname(&url);
        if !hostname.is_empty() && segments.len() > 1 {
            return Some((
                hostname,
                trim_trailing_slashes(&drop(&segments.join("/"))).to_owned(),
            ));
        }
    }
    if DRIVE.is_match(&normalized) {
        return None;
    }
    let captures = SCP.captures(&normalized)?;
    let host = captures.get(1)?.as_str();
    let scp_path = captures.get(2)?.as_str();
    static SLASHES: LazyLock<Regex> = LazyLock::new(|| Regex::new("/+").expect("slashes"));
    let path = trim_trailing_slashes(&drop(&canonical_repository_path(
        &SLASHES.replace_all(scp_path, "/"),
    )))
    .to_owned();
    if !host.starts_with('[') {
        return Some((host.to_owned(), path));
    }
    let url = Url::parse(&format!("ssh://{host}")).ok()?;
    Some((url_hostname(&url), path))
}

/// `normalizeGitRemoteUrl`: `host/path` for a remote that names a host, else the remote itself.
pub fn normalize_git_remote_url(value: &str) -> String {
    static URLISH: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^([a-z][a-z0-9+.-]*)://(?:([^/?#]*)@)?([^?#]*)").expect("url")
    });
    if let Some(helper) = GIT_REMOTE_HELPER.captures(value) {
        return format!(
            "{}::{}",
            helper[1].to_lowercase(),
            normalize_git_remote_url(&helper[2])
        );
    }
    if let Some((host, path)) = parse_git_remote_repository(value, false) {
        return format!("{host}/{path}");
    }
    let remote = lower_case_remote(value, true);
    let Some(url) = URLISH.captures(&remote) else {
        return remote;
    };
    let scheme = &url[1];
    let userinfo = url.get(2).map_or("", |m| m.as_str());
    let rest = &url[3];
    let user = userinfo.split(':').next().unwrap_or_default();
    let login = if scheme == "ssh" && !user.is_empty() {
        format!("{user}@")
    } else {
        String::new()
    };
    lower_case_remote(&format!("{scheme}://{login}{rest}"), true)
}

/// `withoutRemoteUrlCredentials`: the remote without a password, and without a user unless SSH.
pub fn without_remote_url_credentials(url: &str) -> String {
    static HELPER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^([a-z][a-z0-9+.-]*::)([\s\S]*)$").expect("helper"));
    static PARTS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^([a-z][a-z0-9+.-]*://)([^/]*)([\s\S]*)$").expect("parts")
    });
    static QUERY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\?[^#]*").expect("query"));
    let trimmed = url.trim_start_matches(is_js_space);
    if let Some(helper) = HELPER.captures(trimmed) {
        return format!(
            "{}{}",
            &helper[1],
            without_remote_url_credentials(&helper[2])
        );
    }
    let Some(parts) = PARTS.captures(trimmed) else {
        return trimmed.to_owned();
    };
    let (scheme, authority, path) = (&parts[1], &parts[2], &parts[3]);
    let (login, host) = match authority.rfind('@') {
        Some(at) => (Some(&authority[..at]), &authority[at + 1..]),
        None => (None, authority),
    };
    let address = format!("{host}{path}");
    if !matches!(scheme, "ssh://" | "git+ssh://" | "ssh+git://") {
        return format!("{scheme}{}", QUERY.replace(&address, ""));
    }
    let user = login
        .and_then(|login| login.split(':').next())
        .unwrap_or_default();
    let login = if user.is_empty() {
        String::new()
    } else {
        format!("{user}@")
    };
    format!("{scheme}{login}{address}")
}

/// `userlessScpRemoteHost`: the host of a `host:path` remote with no user.
pub fn userless_scp_remote_host(remote_url: &str) -> Option<String> {
    // The `(?!:)` after the colon is checked by hand: the regex crate has no lookahead.
    static USERLESS: LazyLock<Regex> = LazyLock::new(|| {
        regex(r"^([^@:/\\SP-][^@:/\\SP]+):/?(?:[^/SP]| )+(?:/+(?:[^/SP]| )+)*/*$")
    });
    let trimmed = js_trim(remote_url);
    let host = USERLESS.captures(trimmed)?.get(1)?.as_str();
    (!trimmed[host.len() + 1..].starts_with(':')).then(|| host.to_owned())
}

/// `isSshRemoteUrl`.
pub fn is_ssh_remote_url(remote_url: &str) -> bool {
    static SCP_SSH: LazyLock<Regex> = LazyLock::new(|| regex(r"^[^-@/\\:SP][^/\\:SP]*@[^@:/]+:"));
    let trimmed = js_trim(remote_url);
    SCP_SSH.is_match(trimmed)
        || trimmed.to_lowercase().starts_with("ssh://")
        || userless_scp_remote_host(trimmed).is_some()
}

fn has_bracketed_host(text: &str) -> bool {
    let start = text.find("@[").map_or(0, |at| at + 1);
    text[start..].starts_with('[') && text.get(start + 1..).is_some_and(|rest| rest.contains(']'))
}

/// `scpRemoteHost`: Git's connect.c split and ssh's last-`@` split.
fn scp_remote_host(remote: &str) -> Option<String> {
    let colon = remote.find(':')?;
    if remote.contains("://") {
        return None;
    }
    if remote.find('/').is_some_and(|slash| slash < colon) {
        return None;
    }
    let user_host = &remote[..colon];
    if has_bracketed_host(remote) || has_bracketed_host(user_host) {
        return None;
    }
    if user_host.starts_with('-') || remote[colon + 1..].starts_with('-') {
        return None;
    }
    let host = match user_host.rfind('@') {
        Some(at) if at > 0 => &user_host[at + 1..],
        _ => "",
    };
    (!js_trim(host).is_empty()).then(|| host.to_owned())
}

/// `GitRemoteHost`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteHost {
    pub remote_url: String,
    /// With the port.
    pub host: String,
    pub hostname: String,
}

/// `parseGitRemoteHost`: `None` when the remote names no host, such as a local path.
pub fn parse_git_remote_host(remote_url: &str) -> Option<RemoteHost> {
    static PORT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r":\d+$").expect("port"));
    let trimmed = js_trim(remote_url);
    if trimmed.is_empty() {
        return None;
    }
    let host = match scp_remote_host(trimmed).or_else(|| userless_scp_remote_host(trimmed)) {
        Some(host) => host.to_lowercase(),
        None => {
            let url = Url::parse(trimmed).ok()?;
            if url.scheme() == "ssh" {
                url_hostname(&url)
            } else {
                url_host(&url)
            }
            .to_lowercase()
        }
    };
    if host.is_empty() {
        return None;
    }
    let hostname = match Url::parse(&format!("https://{host}")) {
        Ok(url) => url_hostname(&url).to_lowercase(),
        Err(_) => PORT.replace(&host, "").to_lowercase(),
    };
    Some(RemoteHost {
        remote_url: trimmed.to_owned(),
        host,
        hostname,
    })
}

/// `repositoryPathFromRemoteUrl`: the repository path as the remote writes it.
pub fn repository_path_from_remote_url(url: &str) -> Option<String> {
    static SCHEME: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)^(?:ssh|https?|git)://"));
    static PATH: LazyLock<Regex> = LazyLock::new(|| {
        regex(
            r"(?i)^(?:[^@/:SP]+@[^:/SP]+:/?|([^@:/\\SP]{2,}):/?|(?:ssh|https?|git)://[^/SP]+/)((?:[^/SP]+(?: +[^/SP]+)*/)+[^/SP]+?(?: +[^/SP]+?)*)(?:\.git)?/?$",
        )
    });
    let remote = js_trim(url);
    let trimmed = if SCHEME.is_match(remote) {
        remote.split(['?', '#']).next().unwrap_or_default()
    } else {
        remote
    };
    if trimmed.is_empty() {
        return None;
    }
    let captures = PATH.captures(trimmed)?;
    // The second form has `(?!:)` after its colon, checked by hand.
    if let Some(prefix) = captures.get(1)
        && trimmed[prefix.end() + 1..].starts_with(':')
    {
        return None;
    }
    let path = js_trim(captures.get(2)?.as_str());
    (!path.is_empty()).then(|| path.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remotes_normalize_like_the_shared_helpers() {
        assert_eq!(
            normalize_git_remote_url("git@github.com:Owner/Repo.git"),
            "github.com/owner/repo"
        );
        assert_eq!(
            normalize_git_remote_url("https://github.com/Owner/Repo.git/"),
            "github.com/owner/repo"
        );
        assert_eq!(
            normalize_git_remote_url("ssh://git@host:2222/a/b.git"),
            "host/a/b"
        );
        assert_eq!(
            normalize_git_remote_url("https://h/a%20(b)/c"),
            "h/a%20(b)/c"
        );
        assert_eq!(
            without_remote_url_credentials("https://user:secret@host/a/b?x=1#f"),
            "https://host/a/b#f"
        );
        assert_eq!(
            without_remote_url_credentials("ssh://me:pw@host/a"),
            "ssh://me@host/a"
        );
        assert!(is_ssh_remote_url("host:a/b"));
        assert!(!is_ssh_remote_url("host::a/b"));
        let host = parse_git_remote_host("git@GitHub.com:a/b").unwrap();
        assert_eq!(
            (host.host.as_str(), host.hostname.as_str()),
            ("github.com", "github.com")
        );
        let host = parse_git_remote_host("https://h.example:8443/a/b").unwrap();
        assert_eq!(
            (host.host.as_str(), host.hostname.as_str()),
            ("h.example:8443", "h.example")
        );
        assert_eq!(
            repository_path_from_remote_url("git@github.com:Owner/Repo.git").as_deref(),
            Some("Owner/Repo")
        );
        assert_eq!(
            repository_path_from_remote_url("https://h/x/y/z").as_deref(),
            Some("x/y/z")
        );
    }
}
