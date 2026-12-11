//! The auth descriptor `server.getConfig` reports (`EnvironmentAuthPolicy.make` with
//! `resolveSessionCookieName` from `apps/server/src/auth/utils.ts`).

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const SESSION_COOKIE_NAME: &str = "t3_session";

/// How the server was started (`ServerConfig`'s `mode`, `host`, `port`, `stateDir`, `devUrl`).
pub struct ServerLaunch<'a> {
    /// `web` or `desktop`.
    pub mode: &'a str,
    pub host: Option<&'a str>,
    pub port: u16,
    /// The state folder as Node was given it.
    pub state_dir: &'a str,
    pub development: bool,
}

/// `normalizeHostname`: lower case, no IPv6 brackets, no trailing dots.
fn normalize_hostname(host: &str) -> String {
    let lower = host.to_lowercase();
    let lower = lower.strip_prefix('[').unwrap_or(&lower);
    let lower = lower.strip_suffix(']').unwrap_or(lower);
    lower.trim_end_matches('.').to_owned()
}

/// `loopbackBindAddress`: the loopback address for `host`, or None when it may listen beyond
/// this machine.
pub fn loopback_bind_address(host: Option<&str>) -> Option<String> {
    let Some(host) = host else {
        return Some("127.0.0.1".into());
    };
    let address = normalize_hostname(host);
    if address == "localhost" {
        return Some("127.0.0.1".into());
    }
    let ipv4_loopback =
        address.parse::<std::net::Ipv4Addr>().is_ok() && address.starts_with("127.");
    (ipv4_loopback || address == "::1").then_some(address)
}

pub fn is_remote_reachable_host(host: Option<&str>) -> bool {
    loopback_bind_address(host).is_none()
}

/// `resolveSessionCookieName`.
pub fn session_cookie_name(launch: &ServerLaunch, environment_id: &str) -> String {
    if launch.mode == "desktop" {
        return format!("{SESSION_COOKIE_NAME}_{}", launch.port);
    }
    let remote = !launch.development && is_remote_reachable_host(launch.host);
    let key = if remote {
        environment_id
    } else {
        launch.state_dir
    };
    let digest = Sha256::digest(key.as_bytes());
    let hash: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    let hash = &hash[..12];
    if remote {
        format!("{SESSION_COOKIE_NAME}_{hash}")
    } else {
        format!("{SESSION_COOKIE_NAME}_{}_{hash}", launch.port)
    }
}

/// `resolveServerAuthPolicy`.
pub fn policy(launch: &ServerLaunch) -> &'static str {
    if is_remote_reachable_host(launch.host) {
        "remote-reachable"
    } else if launch.mode == "desktop" {
        "desktop-managed-local"
    } else {
        "loopback-browser"
    }
}

/// The `ServerAuthDescriptor`.
pub fn descriptor(launch: &ServerLaunch, environment_id: &str) -> Value {
    let policy = policy(launch);
    let bootstrap_methods: &[&str] = if policy == "desktop-managed-local" {
        &["desktop-bootstrap"]
    } else if launch.mode == "desktop" && policy == "remote-reachable" {
        &["desktop-bootstrap", "one-time-token"]
    } else {
        &["one-time-token"]
    };
    json!({
        "policy": policy,
        "bootstrapMethods": bootstrap_methods,
        "sessionMethods": ["browser-session-cookie", "bearer-access-token", "dpop-access-token"],
        "serverUpdateScope": "environment:maintain",
        "sessionCookieName": session_cookie_name(launch, environment_id),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_hosts() {
        assert_eq!(loopback_bind_address(None).as_deref(), Some("127.0.0.1"));
        assert_eq!(
            loopback_bind_address(Some("LOCALHOST.")).as_deref(),
            Some("127.0.0.1")
        );
        assert_eq!(loopback_bind_address(Some("[::1]")).as_deref(), Some("::1"));
        assert_eq!(
            loopback_bind_address(Some("127.0.0.5")).as_deref(),
            Some("127.0.0.5")
        );
        assert!(is_remote_reachable_host(Some("")));
        assert!(is_remote_reachable_host(Some("0.0.0.0")));
        assert!(is_remote_reachable_host(Some("127.00.0.1")));
    }
}
