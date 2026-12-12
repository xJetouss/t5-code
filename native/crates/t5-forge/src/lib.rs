//! The source control host registry (`packages/source-control-definitions/src/registry.ts` and
//! each host's `shared/definition.ts`), as far as repository identities need it, and the
//! repository identity a project folder's git remotes give (`RepositoryIdentityResolver.ts`).

pub mod identity;
pub mod remote;

use std::sync::LazyLock;

use regex::Regex;

pub use remote::{
    canonical_repository_path, is_ssh_remote_url, normalize_git_remote_url, parse_git_remote_host,
    parse_git_remote_repository, repository_path_from_remote_url, without_remote_url_credentials,
};

fn labels_include(hostname: &str, label: &str) -> bool {
    hostname.split('.').any(|part| part == label)
}

fn is_azure_hostname(hostname: &str) -> bool {
    hostname == "dev.azure.com"
        || hostname.ends_with(".dev.azure.com")
        || hostname.ends_with(".visualstudio.com")
}

/// The host kind that claims a remote's hostname, in the registry's `recognizeRemotesIn` order.
fn recognize_hostname(hostname: &str) -> Option<&'static str> {
    if hostname == "git.cafe" || hostname == "staging.git.cafe" {
        Some("gitcafe")
    } else if hostname == "source.tanstack.com" {
        Some("tanstack-source")
    } else if hostname == "origin.cursor.com" {
        Some("cursor-origin")
    } else if hostname == "codeberg.org"
        || labels_include(hostname, "forgejo")
        || labels_include(hostname, "gitea")
    {
        Some("forgejo")
    } else if hostname == "github.com"
        || hostname.ends_with(".ghe.com")
        || labels_include(hostname, "github")
    {
        Some("github")
    } else if hostname == "altssh.gitlab.com"
        || hostname == "gitlab.com"
        || labels_include(hostname, "gitlab")
    {
        Some("gitlab")
    } else if is_azure_hostname(hostname) {
        Some("azure-devops")
    } else if hostname == "bitbucket.org"
        || hostname.ends_with(".bitbucket.org")
        || labels_include(hostname, "bitbucket")
    {
        Some("bitbucket")
    } else {
        None
    }
}

/// `recognizeRemote(url)?.kind`: `None` for a remote without a host, `"unknown"` for a host no
/// definition claims.
pub fn recognize_remote(remote_url: &str) -> Option<&'static str> {
    let remote = parse_git_remote_host(remote_url)?;
    Some(recognize_hostname(&remote.hostname).unwrap_or("unknown"))
}

/// `findByPublicHost`: the kind whose public host this is.
pub fn find_by_public_host(hostname: &str) -> Option<&'static str> {
    match hostname.to_lowercase().as_str() {
        "github.com" => Some("github"),
        "origin.cursor.com" => Some("cursor-origin"),
        "gitlab.com" => Some("gitlab"),
        "git.cafe" => Some("gitcafe"),
        "source.tanstack.com" => Some("tanstack-source"),
        "codeberg.org" => Some("forgejo"),
        "bitbucket.org" => Some("bitbucket"),
        _ => None,
    }
}

fn without_git(text: &str) -> String {
    text.strip_suffix(".git").unwrap_or(text).to_owned()
}

/// The hosts' own `repositoryKeyFromRemote`, in definition order (GitLab, TanStack Source,
/// Bitbucket, Azure DevOps; the others have none).
fn host_repository_key(key: &str) -> Option<String> {
    static GITLAB: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^altssh\.gitlab\.com/(.+)$").expect("gitlab"));
    static TANSTACK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^source\.tanstack\.com/(?:@|%40)([^/@%]+/[^/]+)$").expect("tanstack")
    });
    static BITBUCKET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:alt)?ssh\.bitbucket\.org/([^/]+/[^/]+)$").expect("bitbucket")
    });
    static AZURE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)/v3/([^/]+)/([^/]+)/([^/]+)$")
            .expect("azure")
    });
    if let Some(found) = GITLAB.captures(key) {
        return Some(without_git(&format!("gitlab.com/{}", &found[1])));
    }
    if let Some(found) = TANSTACK.captures(key) {
        return Some(format!("source.tanstack.com/{}", without_git(&found[1])));
    }
    if let Some(found) = BITBUCKET.captures(key) {
        return Some(without_git(&format!("bitbucket.org/{}", &found[1])));
    }
    match AZURE.captures(key) {
        Some(found) if &found[1] == "ssh.dev.azure.com" => Some(format!(
            "dev.azure.com/{}/{}/_git/{}",
            &found[2], &found[3], &found[4]
        )),
        Some(found) => Some(format!(
            "{}.visualstudio.com/{}/_git/{}",
            &found[2], &found[3], &found[4]
        )),
        None => {
            is_azure_hostname(key.split('/').next().unwrap_or_default()).then(|| key.to_owned())
        }
    }
}

/// `repositoryKeyFromRemote`: the persisted key of the repository a remote names.
pub fn repository_key_from_remote(remote_url: &str) -> String {
    let key = normalize_git_remote_url(remote_url);
    match parse_git_remote_repository(remote_url, true) {
        Some((host, path)) => host_repository_key(&format!("{host}/{path}")).unwrap_or(key),
        None => key,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_recognize_and_key_like_the_registry() {
        assert_eq!(recognize_remote("git@github.com:a/b.git"), Some("github"));
        assert_eq!(
            recognize_remote("https://gitea.example.org/a/b"),
            Some("forgejo")
        );
        assert_eq!(recognize_remote("https://example.org/a/b"), Some("unknown"));
        assert_eq!(recognize_remote("/local/path"), None);
        assert_eq!(
            repository_key_from_remote("git@altssh.gitlab.com:g/p.git"),
            "gitlab.com/g/p"
        );
        assert_eq!(
            repository_key_from_remote("git@ssh.dev.azure.com:v3/org/proj/repo"),
            "dev.azure.com/org/proj/_git/repo"
        );
        assert_eq!(
            repository_key_from_remote("https://dev.azure.com/o/p/_git/r.git"),
            "dev.azure.com/o/p/_git/r.git"
        );
        assert_eq!(
            repository_key_from_remote("https://github.com/A/B.git"),
            "github.com/a/b"
        );
    }
}
