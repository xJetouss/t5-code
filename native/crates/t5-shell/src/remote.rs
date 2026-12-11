//! Remote open targets (`apps/server/src/environment/RemoteOpenTargets.ts`): the SSH hosts a
//! client may open this machine's folders through, over Tailscale or mDNS, with the Tailscale
//! CLI reads from `packages/tailscale/src/tailscale.ts`.

use std::io::Read;
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

const SSH_PORT: u16 = 22;

/// `hasListenerOnHost`: something accepts a TCP connection within 250 ms.
pub fn has_listener_on_host(port: u16, host: &str) -> bool {
    let Ok(addresses) = (host, port).to_socket_addrs() else {
        return false;
    };
    let addresses: Vec<SocketAddr> = addresses.collect();
    addresses.first().is_some_and(|address| {
        TcpStream::connect_timeout(address, Duration::from_millis(250)).is_ok()
    })
}

/// `os.userInfo().username`, trimmed; None when empty or unknown.
pub fn username() -> Option<String> {
    let name = user_name_raw()?;
    let trimmed = crate::js_trim(&name);
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

#[cfg(windows)]
fn user_name_raw() -> Option<String> {
    use windows_sys::Win32::System::WindowsProgramming::GetUserNameW;
    let mut buffer = [0u16; 257];
    let mut size = buffer.len() as u32;
    // SAFETY: the buffer and its length are valid for the call.
    let ok = unsafe { GetUserNameW(buffer.as_mut_ptr(), &mut size) };
    (ok != 0).then(|| String::from_utf16_lossy(&buffer[..size.saturating_sub(1) as usize]))
}

#[cfg(unix)]
fn user_name_raw() -> Option<String> {
    // SAFETY: getpwuid returns a pointer into static storage or null; it is read at once.
    unsafe {
        let entry = libc::getpwuid(libc::geteuid());
        if entry.is_null() || (*entry).pw_name.is_null() {
            return None;
        }
        Some(
            std::ffi::CStr::from_ptr((*entry).pw_name)
                .to_string_lossy()
                .into_owned(),
        )
    }
}

#[cfg(not(any(windows, unix)))]
fn user_name_raw() -> Option<String> {
    None
}

/// `Number.parseInt(part, 10)`, None for NaN.
fn js_parse_int(text: &str) -> Option<i64> {
    let text = text.trim_start_matches(|c: char| crate::js_trim(&c.to_string()).is_empty());
    let (negative, digits) = match text.as_bytes().first() {
        Some(b'-') => (true, &text[1..]),
        Some(b'+') => (false, &text[1..]),
        _ => (false, text),
    };
    let digits: String = digits.chars().take_while(char::is_ascii_digit).collect();
    if digits.is_empty() {
        return None;
    }
    let value: i64 = digits.parse().unwrap_or(i64::MAX);
    Some(if negative { -value } else { value })
}

/// `isTailscaleIpv4Address`: an address in 100.64.0.0/10.
pub fn is_tailscale_ipv4(address: &str) -> bool {
    let parts: Vec<&str> = address.split('.').collect();
    if parts.len() != 4 {
        return false;
    }
    let numbers: Option<Vec<i64>> = parts.iter().map(|part| js_parse_int(part)).collect();
    let Some(numbers) = numbers else {
        return false;
    };
    numbers.iter().all(|part| (0..=255).contains(part))
        && numbers[0] == 100
        && (64..=127).contains(&numbers[1])
}

/// `parseTailscaleStatus`: None when the output is not the expected JSON.
pub fn parse_tailscale_status(raw: &str) -> Option<Value> {
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let status = parsed.as_object()?;
    let own = match status.get("Self") {
        None => None,
        Some(Value::Object(own)) => Some(own),
        Some(_) => return None,
    };
    let addresses: Vec<&str> = own
        .and_then(|own| own.get("TailscaleIPs"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|address| is_tailscale_ipv4(address))
        .collect();
    let magic_dns = own
        .and_then(|own| own.get("DNSName"))
        .and_then(Value::as_str)
        .map(|name| {
            let trimmed = crate::js_trim(name);
            trimmed.strip_suffix('.').unwrap_or(trimmed).to_owned()
        })
        .filter(|name| !name.is_empty());
    let https = match own.and_then(|own| own.get("CapMap")) {
        Some(Value::Object(map)) => json!(map.contains_key("https")),
        _ => Value::Null,
    };
    Some(json!({
        "running": status.get("BackendState").map_or(Value::Null, |state| json!(state == "Running")),
        "magicDnsName": magic_dns,
        "tailnetIpv4Addresses": addresses,
        "httpsServeEnabled": https,
    }))
}

/// `parseTailscaleSshEnabled`.
pub fn parse_tailscale_ssh_enabled(raw: &str) -> Option<bool> {
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let prefs = parsed.as_object()?;
    Some(
        prefs.get("RunSSH") == Some(&json!(true))
            && prefs.get("WantRunning") != Some(&json!(false)),
    )
}

/// Runs the Tailscale CLI for up to 3.5 s; its output when it exits with 0.
fn read_tailscale(args: &[&str]) -> Option<String> {
    let executable = if cfg!(windows) {
        "tailscale.exe"
    } else {
        "tailscale"
    };
    let mut child = Command::new(executable)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut pipe = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut out = String::new();
        let _ = pipe.read_to_string(&mut out);
        out
    });
    let deadline = Instant::now() + Duration::from_millis(3_500);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let stdout = reader.join().ok()?;
                return status.success().then_some(stdout);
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

pub fn read_tailscale_status() -> Option<Value> {
    parse_tailscale_status(&read_tailscale(&["status", "--json"])?)
}

pub fn read_tailscale_ssh_enabled() -> bool {
    read_tailscale(&["debug", "prefs"])
        .and_then(|raw| parse_tailscale_ssh_enabled(&raw))
        .unwrap_or(false)
}

/// The facts discovery reads, so the decision can be checked on its own.
pub struct Probe<'a> {
    pub sshd_listening: bool,
    pub username: Option<&'a str>,
    pub tailscale_status: Option<&'a Value>,
    pub tailnet_sshd_listening: &'a dyn Fn(&str) -> bool,
    pub tailscale_ssh_enabled: &'a dyn Fn() -> bool,
    pub hostname: &'a str,
}

fn target(kind: &str, host: &str, username: Option<&str>) -> Value {
    let mut target = json!({ "kind": kind, "host": host });
    if let Some(username) = username {
        target["username"] = json!(username);
    }
    target
}

/// `discoverTargets` over the probed facts.
pub fn targets_from(probe: &Probe) -> Vec<Value> {
    let magic_dns = probe
        .tailscale_status
        .filter(|status| status["running"] != json!(false))
        .and_then(|status| status["magicDnsName"].as_str());
    let mut targets = Vec::new();
    if !probe.sshd_listening {
        let Some(magic_dns) = magic_dns else {
            return targets;
        };
        let addresses: Vec<&str> = probe
            .tailscale_status
            .and_then(|status| status["tailnetIpv4Addresses"].as_array())
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let tailnet = addresses
            .iter()
            .map(|address| (probe.tailnet_sshd_listening)(address))
            .fold(false, |any, listening| any || listening);
        if tailnet || (probe.tailscale_ssh_enabled)() {
            targets.push(target("tailscale", magic_dns, probe.username));
        }
        return targets;
    }
    if let Some(magic_dns) = magic_dns {
        targets.push(target("tailscale", magic_dns, probe.username));
    }
    let short = probe
        .hostname
        .split('.')
        .next()
        .map(crate::js_trim)
        .unwrap_or_default();
    if !short.is_empty() {
        targets.push(target("mdns", &format!("{short}.local"), probe.username));
    }
    targets
}

/// `RemoteOpenTargets.resolveTargets` on this machine.
pub fn resolve_targets(hostname: &str) -> Vec<Value> {
    let sshd = has_listener_on_host(SSH_PORT, "127.0.0.1") || has_listener_on_host(SSH_PORT, "::1");
    let username = username();
    let status = read_tailscale_status();
    targets_from(&Probe {
        sshd_listening: sshd,
        username: username.as_deref(),
        tailscale_status: status.as_ref(),
        tailnet_sshd_listening: &|address| has_listener_on_host(SSH_PORT, address),
        tailscale_ssh_enabled: &read_tailscale_ssh_enabled,
        hostname,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn probe<'a>(sshd: bool, status: Option<&'a Value>, ssh: &'a dyn Fn() -> bool) -> Probe<'a> {
        Probe {
            sshd_listening: sshd,
            username: Some("me"),
            tailscale_status: status,
            tailnet_sshd_listening: &|_| false,
            tailscale_ssh_enabled: ssh,
            hostname: "Box.example.com",
        }
    }

    #[test]
    fn targets() {
        let running =
            json!({"running": true, "magicDnsName": "box.ts.net", "tailnetIpv4Addresses": []});
        let down =
            json!({"running": false, "magicDnsName": "box.ts.net", "tailnetIpv4Addresses": []});
        assert_eq!(
            targets_from(&probe(true, Some(&running), &|| false)),
            vec![
                json!({"kind": "tailscale", "host": "box.ts.net", "username": "me"}),
                json!({"kind": "mdns", "host": "Box.local", "username": "me"}),
            ]
        );
        assert_eq!(targets_from(&probe(true, Some(&down), &|| true)).len(), 1);
        assert!(targets_from(&probe(false, Some(&running), &|| false)).is_empty());
        assert_eq!(
            targets_from(&probe(false, Some(&running), &|| true)).len(),
            1
        );
        assert!(targets_from(&probe(false, None, &|| true)).is_empty());
    }
}
