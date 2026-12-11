//! The direct endpoints `server.getConfig` advertises (`DirectEndpoints` in
//! `apps/server/src/environment/DirectEndpoints.ts`): the LAN and tailnet addresses the server
//! is bound to, and its Tailscale Serve URL once that answers as this server.

use std::net::{SocketAddr, TcpStream};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde_json::{Value, json};

use crate::network::{is_wildcard_host, network_interfaces, resolve_bound_endpoints};

const SYSFS_NET: &str = "/sys/class/net";

/// `readIsolatedLinuxBridges`: bridges with no port leading to a NIC, such as container networks.
pub fn isolated_linux_bridges(names: &[String], root: &str) -> Vec<String> {
    let exists = |path: String| std::path::Path::new(&path).exists();
    let list = |path: String| -> Vec<String> {
        std::fs::read_dir(path)
            .map(|entries| {
                entries
                    .filter_map(Result::ok)
                    .map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default()
    };
    fn reaches_hardware(
        name: &str,
        depth: u32,
        root: &str,
        exists: &dyn Fn(String) -> bool,
        list: &dyn Fn(String) -> Vec<String>,
    ) -> bool {
        if exists(format!("{root}/{name}/device")) {
            return true;
        }
        if depth == 0 {
            return false;
        }
        list(format!("{root}/{name}"))
            .iter()
            .filter_map(|entry| entry.strip_prefix("lower_"))
            .any(|lower| reaches_hardware(lower, depth - 1, root, exists, list))
    }
    names
        .iter()
        .filter(|name| exists(format!("{root}/{name}/bridge")))
        .filter(|name| {
            !list(format!("{root}/{name}/brif"))
                .iter()
                .any(|port| reaches_hardware(port, 3, root, &exists, &list))
        })
        .cloned()
        .collect()
}

/// `probeCloudMetadata`: the instance metadata address takes a TCP connection within 300 ms.
fn probe_cloud_metadata() -> bool {
    let address: SocketAddr = ([169, 254, 169, 254], 80).into();
    TcpStream::connect_timeout(&address, Duration::from_millis(300)).is_ok()
}

/// `buildTailscaleHttpsBaseUrl`.
pub fn tailscale_https_base_url(magic_dns_name: &str, serve_port: u16) -> Option<String> {
    let mut url = url::Url::parse(&format!("https://{magic_dns_name}")).ok()?;
    if serve_port != 443 {
        url.set_port(Some(serve_port)).ok()?;
    }
    url.set_path("/");
    Some(url.to_string())
}

/// `probeTailscaleHttpsEndpoint`: the URL serves this server's environment descriptor.
fn probe_tailscale_https(base_url: &str, environment_id: &str, timeout: Duration) -> bool {
    let Ok(url) =
        url::Url::parse(base_url).and_then(|base| base.join("/.well-known/t3/environment"))
    else {
        return false;
    };
    let agent = ureq::AgentBuilder::new().timeout(timeout).build();
    let Ok(response) = agent.get(url.as_str()).call() else {
        return false;
    };
    if !(200..300).contains(&response.status()) {
        return false;
    }
    response
        .into_json::<Value>()
        .is_ok_and(|descriptor| descriptor["environmentId"] == json!(environment_id))
}

/// How the server listens, from `ServerConfig`.
pub struct Listen {
    pub host: Option<String>,
    pub port: u16,
    /// The service default that listens on every interface for private networks only.
    pub private_network_only: bool,
    pub tailscale_serve_enabled: bool,
    pub tailscale_serve_port: u16,
}

/// The `DirectEndpoints` service: remembers the last Serve URL that answered.
pub struct DirectEndpoints {
    listen: Listen,
    platform: String,
    environment_id: String,
    on_cloud_vm: OnceLock<bool>,
    served: Mutex<Option<String>>,
}

impl DirectEndpoints {
    pub fn new(listen: Listen, platform: &str, environment_id: &str) -> Self {
        Self {
            listen,
            platform: platform.to_owned(),
            environment_id: environment_id.to_owned(),
            on_cloud_vm: OnceLock::new(),
            served: Mutex::new(None),
        }
    }

    fn on_cloud_vm(&self) -> bool {
        self.listen.private_network_only && *self.on_cloud_vm.get_or_init(probe_cloud_metadata)
    }

    /// `resolveAvailable`: the bound addresses, plus the last Serve URL that answered.
    pub fn resolve_available(&self) -> Vec<Value> {
        let on_cloud_vm = self.on_cloud_vm();
        let interfaces = network_interfaces();
        let isolated = if self.platform == "linux" && is_wildcard_host(self.listen.host.as_deref())
        {
            let names: Vec<String> = interfaces.iter().map(|(name, _)| name.clone()).collect();
            isolated_linux_bridges(&names, SYSFS_NET)
        } else {
            Vec::new()
        };
        let mut endpoints = resolve_bound_endpoints(
            &self.platform,
            self.listen.host.as_deref(),
            self.listen.port,
            &interfaces,
            on_cloud_vm,
            &isolated,
        );
        if let Some(served) = self.served.lock().ok().and_then(|served| served.clone()) {
            endpoints.push(json!({ "kind": "tailnet", "httpBaseUrl": served }));
        }
        endpoints
    }

    /// `resolve`: checks the Tailscale Serve URL first (3 s in all), then `resolve_available`.
    pub fn resolve(&self) -> Vec<Value> {
        if self.listen.tailscale_serve_enabled {
            let (port, environment_id) = (
                self.listen.tailscale_serve_port,
                self.environment_id.clone(),
            );
            let (sender, receiver) = std::sync::mpsc::channel();
            // Node bounds the status read and the probe together (TAILSCALE_ENDPOINT_TIMEOUT).
            std::thread::spawn(move || {
                let served = crate::remote::read_tailscale_status()
                    .and_then(|status| status["magicDnsName"].as_str().map(str::to_owned))
                    .and_then(|name| tailscale_https_base_url(&name, port))
                    .filter(|url| {
                        probe_tailscale_https(url, &environment_id, Duration::from_millis(2_500))
                    });
                let _ = sender.send(served);
            });
            let served = receiver.recv_timeout(Duration::from_secs(3)).ok().flatten();
            if let Ok(mut slot) = self.served.lock() {
                *slot = served;
            }
        }
        self.resolve_available()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serve_urls() {
        assert_eq!(
            tailscale_https_base_url("Box.Tail1.ts.net", 443).as_deref(),
            Some("https://box.tail1.ts.net/")
        );
        assert_eq!(
            tailscale_https_base_url("box.ts.net", 8443).as_deref(),
            Some("https://box.ts.net:8443/")
        );
    }

    #[test]
    fn isolated_bridges() {
        let root = std::env::temp_dir().join(format!("t5-bridges-{}", std::process::id()));
        let make = |path: &str| std::fs::create_dir_all(root.join(path)).expect("dir");
        make("docker0/bridge");
        make("docker0/brif/veth1");
        make("veth1");
        make("br0/bridge");
        make("br0/brif/bond0");
        make("bond0/lower_eth0");
        make("eth0/device");
        let names = ["docker0", "br0", "eth0"].map(String::from);
        let found = isolated_linux_bridges(&names, &root.to_string_lossy());
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(found, vec!["docker0".to_owned()]);
    }
}
