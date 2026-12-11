//! Host classification (`packages/shared/src/hostClassification.ts`, `startupAccess.ts`) and
//! the direct endpoints a server bound to `host` advertises (`resolveBoundEndpoints` in
//! `apps/server/src/environment/DirectEndpoints.ts`).

use serde_json::{Value, json};

/// `normalizeHostname`.
pub fn normalize_hostname(host: &str) -> String {
    let lower = host.to_lowercase();
    let lower = lower.strip_prefix('[').unwrap_or(&lower);
    let lower = lower.strip_suffix(']').unwrap_or(lower);
    lower.trim_end_matches('.').to_owned()
}

/// `Number(text)`: None for NaN.
fn js_number(text: &str) -> Option<f64> {
    let text = crate::js_trim(text);
    if text.is_empty() {
        return Some(0.0);
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = text.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return None;
            }
            return Some(digits.chars().fold(0.0, |value, c| {
                value * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0))
            }));
        }
    }
    match text {
        "Infinity" | "+Infinity" => return Some(f64::INFINITY),
        "-Infinity" => return Some(f64::NEG_INFINITY),
        _ => {}
    }
    let valid = text
        .chars()
        .all(|c| c.is_ascii_digit() || matches!(c, '+' | '-' | '.' | 'e' | 'E'));
    if !valid {
        return None;
    }
    text.parse::<f64>().ok()
}

fn is_hextet(part: &str) -> bool {
    (1..=4).contains(&part.len())
        && part
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

/// `parseIpv4Address`.
fn parse_ipv4(host: &str) -> Option<[u32; 4]> {
    let parts: Vec<f64> = normalize_hostname(host)
        .split('.')
        .map(|part| js_number(part).unwrap_or(f64::NAN))
        .collect();
    if parts.len() != 4
        || !parts
            .iter()
            .all(|part| part.is_finite() && part.fract() == 0.0 && (0.0..=255.0).contains(part))
    {
        return None;
    }
    Some([0, 1, 2, 3].map(|index| parts[index] as u32))
}

/// `parseIpv4MappedIpv6Address`.
fn parse_ipv4_mapped(host: &str) -> Option<[u32; 4]> {
    let normalized = normalize_hostname(host);
    let suffix = normalized.strip_prefix("::ffff:")?;
    if let Some(dotted) = parse_ipv4(suffix) {
        return Some(dotted);
    }
    let hextets: Vec<&str> = suffix.split(':').collect();
    if hextets.len() != 2 || !hextets.iter().all(|part| is_hextet(part)) {
        return None;
    }
    let high = u32::from_str_radix(hextets[0], 16).ok()?;
    let low = u32::from_str_radix(hextets[1], 16).ok()?;
    Some([high >> 8, high & 0xff, low >> 8, low & 0xff])
}

/// `parseIpv6Address`.
fn parse_ipv6(host: &str) -> Option<Vec<u32>> {
    let normalized = normalize_hostname(host);
    if !normalized.contains(':') {
        return None;
    }
    let halves: Vec<&str> = normalized.split("::").collect();
    if halves.len() > 2 {
        return None;
    }
    let split = |half: &str| -> Vec<String> {
        if half.is_empty() {
            Vec::new()
        } else {
            half.split(':').map(str::to_owned).collect()
        }
    };
    let head = split(halves[0]);
    let tail = halves.get(1).map(|half| split(half)).unwrap_or_default();
    if !head.iter().chain(&tail).all(|part| is_hextet(part)) {
        return None;
    }
    let missing = 8 - head.len() as i64 - tail.len() as i64;
    if (halves.len() == 1 && missing != 0) || (halves.len() == 2 && missing < 1) {
        return None;
    }
    let zeros = std::iter::repeat_n("0".to_owned(), missing.max(0) as usize);
    Some(
        head.iter()
            .cloned()
            .chain(zeros)
            .chain(tail)
            .map(|part| u32::from_str_radix(&part, 16).unwrap_or(0))
            .collect(),
    )
}

fn is_private_ipv4(parts: &[u32; 4]) -> bool {
    parts[0] == 0
        || parts[0] == 10
        || parts[0] == 127
        || (parts[0] == 100 && (64..=127).contains(&parts[1]))
        || (parts[0] == 172 && (16..=31).contains(&parts[1]))
        || (parts[0] == 192 && parts[1] == 168)
        || (parts[0] == 169 && parts[1] == 254)
        || (parts[0] == 198 && (18..=19).contains(&parts[1]))
}

/// `isLocalLoopbackHost`.
pub fn is_local_loopback_host(host: &str) -> bool {
    let normalized = normalize_hostname(host);
    normalized == "localhost"
        || normalized == "::1"
        || parse_ipv4(&normalized).is_some_and(|parts| parts[0] == 127)
}

/// `isTailnetHost`: MagicDNS or fd7a:115c:a1e0::/48.
pub fn is_tailnet_host(host: &str) -> bool {
    let normalized = normalize_hostname(host);
    if normalized.ends_with(".ts.net") {
        return true;
    }
    parse_ipv6(&normalized).is_some_and(|parts| parts[..3] == [0xfd7a, 0x115c, 0xa1e0])
}

/// `isPrivateNetworkHost`.
pub fn is_private_network_host(host: &str) -> bool {
    let normalized = normalize_hostname(host);
    if normalized == "::"
        || is_local_loopback_host(&normalized)
        || normalized.ends_with(".localhost")
        || normalized.ends_with(".local")
        || normalized == "home.arpa"
        || normalized.ends_with(".home.arpa")
        || (!normalized.contains('.') && !normalized.contains(':'))
    {
        return true;
    }
    if normalized.ends_with(".ts.net") {
        return true;
    }
    if let Some(parts) = parse_ipv4(&normalized).or_else(|| parse_ipv4_mapped(&normalized)) {
        return is_private_ipv4(&parts);
    }
    let first = normalized.split(':').next().unwrap_or_default();
    if !normalized.contains(':') || !is_hextet(first) {
        return false;
    }
    let hextet = u32::from_str_radix(first, 16).unwrap_or(0);
    (hextet & 0xfe00) == 0xfc00 || (hextet & 0xffc0) == 0xfe80
}

/// `net.isIPv4`.
pub fn is_ipv4(address: &str) -> bool {
    address.parse::<std::net::Ipv4Addr>().is_ok()
}

/// `net.isIPv6`, with a zone suffix allowed.
pub fn is_ipv6(address: &str) -> bool {
    let bare = match address.split_once('%') {
        Some((bare, zone))
            if !zone.is_empty()
                && zone
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | ':')) =>
        {
            bare
        }
        Some(_) => return false,
        None => address,
    };
    bare.parse::<std::net::Ipv6Addr>().is_ok()
}

/// `isLoopbackHost` (startupAccess).
pub fn is_loopback_host(host: Option<&str>) -> bool {
    match host {
        None | Some("") => true,
        Some(host) => {
            matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]") || host.starts_with("127.")
        }
    }
}

/// `isWildcardHost`.
pub fn is_wildcard_host(host: Option<&str>) -> bool {
    matches!(host, Some("0.0.0.0" | "::" | "[::]"))
}

/// `formatHostForUrl`.
pub fn format_host_for_url(host: &str) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_owned()
    }
}

/// `isPrivateNetworkAddress`.
pub fn is_private_network_address(address: &str) -> bool {
    let ipv4 = if address.len() >= 7 && address[..7].eq_ignore_ascii_case("::ffff:") {
        &address[7..]
    } else {
        address
    };
    is_ipv4(ipv4) && !ipv4.starts_with("169.254.") && is_private_network_host(ipv4)
}

const VIRTUAL_PREFIXES: [&str; 16] = [
    "docker",
    "br-",
    "veth",
    "virbr",
    "vmnet",
    "vboxnet",
    "vEthernet",
    "podman",
    "cni",
    "flannel",
    "cali",
    "tunl",
    "kube-ipvs",
    "lxcbr",
    "lxdbr",
    "bridge",
];

/// `isVirtualInterface`.
pub fn is_virtual_interface(name: &str, platform: &str) -> bool {
    let virtual_name = VIRTUAL_PREFIXES.iter().any(|prefix| {
        if *prefix == "bridge" {
            let rest = name.strip_prefix("bridge").unwrap_or_default().as_bytes();
            name.starts_with("bridge")
                && rest.len() >= 3
                && (b'1'..=b'9').contains(&rest[0])
                && rest[1].is_ascii_digit()
                && rest[2].is_ascii_digit()
        } else {
            name.starts_with(prefix)
        }
    });
    virtual_name
        || (platform == "linux"
            && ["ve-", "vb-", "vz-"]
                .iter()
                .any(|prefix| name.starts_with(prefix)))
}

/// One address of `os.networkInterfaces()`.
#[derive(Clone, Debug)]
pub struct InterfaceAddress {
    pub address: String,
    /// `IPv4` or `IPv6`.
    pub family: String,
    pub internal: bool,
    pub mac: String,
}

/// `WINDOWS_HOST_ADAPTER_MAC`: VirtualBox and VMware host-only adapters.
fn is_host_adapter_mac(mac: &str) -> bool {
    let lower = mac.to_lowercase();
    lower.starts_with("0a:00:27:") || lower.starts_with("00:50:56:c0:00:")
}

/// A canonical array index sorts first among a JS object's keys.
fn array_index(name: &str) -> Option<u32> {
    let value: u32 = name.parse().ok()?;
    (value != u32::MAX && value.to_string() == name).then_some(value)
}

/// The interfaces in the order `Object.entries` lists them.
fn js_key_order(
    interfaces: &[(String, Vec<InterfaceAddress>)],
) -> Vec<&(String, Vec<InterfaceAddress>)> {
    let mut indexed: Vec<_> = interfaces
        .iter()
        .filter_map(|entry| array_index(&entry.0).map(|index| (index, entry)))
        .collect();
    indexed.sort_by_key(|(index, _)| *index);
    indexed
        .into_iter()
        .map(|(_, entry)| entry)
        .chain(
            interfaces
                .iter()
                .filter(|entry| array_index(&entry.0).is_none()),
        )
        .collect()
}

/// `isAdvertisableAddress`.
fn is_advertisable(address: &str) -> bool {
    is_ipv4(address) && !address.starts_with("127.") && is_private_network_address(address)
}

/// `isTailscaleInterface`.
fn is_tailscale_interface(name: &str, entries: &[InterfaceAddress]) -> bool {
    name.get(..9)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("tailscale"))
        || entries
            .iter()
            .any(|entry| entry.family == "IPv6" && is_tailnet_host(&entry.address))
}

/// `resolveBoundEndpoints`.
pub fn resolve_bound_endpoints(
    platform: &str,
    host: Option<&str>,
    port: u16,
    interfaces: &[(String, Vec<InterfaceAddress>)],
    on_cloud_vm: bool,
    isolated_bridges: &[String],
) -> Vec<Value> {
    if is_loopback_host(host) {
        return Vec::new();
    }
    let ordered = js_key_order(interfaces);
    let tailscale: Vec<&str> = ordered
        .iter()
        .filter(|(name, entries)| is_tailscale_interface(name, entries))
        .flat_map(|(_, entries)| entries.iter().map(|entry| entry.address.as_str()))
        .collect();
    let addresses: Vec<String> = if is_wildcard_host(host) {
        ordered
            .iter()
            .filter(|(name, _)| {
                !is_virtual_interface(name, platform) && !isolated_bridges.contains(name)
            })
            .flat_map(|(_, entries)| entries.iter())
            .filter(|entry| {
                !entry.internal
                    && entry.family == "IPv4"
                    && is_advertisable(&entry.address)
                    && !(platform == "win32" && is_host_adapter_mac(&entry.mac))
            })
            .map(|entry| entry.address.clone())
            .collect()
    } else {
        host.into_iter()
            .filter(|address| {
                is_advertisable(address) || (is_ipv6(address) && is_tailnet_host(address))
            })
            .map(str::to_owned)
            .collect()
    };
    let mut unique: Vec<String> = Vec::new();
    for address in addresses {
        if !unique.contains(&address) {
            unique.push(address);
        }
    }
    unique
        .into_iter()
        .filter(|address| !on_cloud_vm || tailscale.contains(&address.as_str()))
        .map(|address| {
            json!({
                "kind": if tailscale.contains(&address.as_str()) { "tailnet" } else { "lan" },
                "httpBaseUrl": format!("http://{}:{port}/", format_host_for_url(&address)),
            })
        })
        .collect()
}

fn format_mac(bytes: &[u8]) -> String {
    let mut mac = [0u8; 6];
    for (slot, byte) in mac.iter_mut().zip(bytes) {
        *slot = *byte;
    }
    mac.iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<Vec<_>>()
        .join(":")
}

fn push_address(
    interfaces: &mut Vec<(String, Vec<InterfaceAddress>)>,
    name: String,
    address: InterfaceAddress,
) {
    match interfaces
        .iter_mut()
        .find(|(existing, _)| *existing == name)
    {
        Some((_, entries)) => entries.push(address),
        None => interfaces.push((name, vec![address])),
    }
}

/// `os.networkInterfaces()`: running interfaces and their IPv4/IPv6 addresses, as libuv lists
/// them (Windows: adapters that are up, by friendly name).
#[cfg(windows)]
pub fn network_interfaces() -> Vec<(String, Vec<InterfaceAddress>)> {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST,
        GetAdaptersAddresses, IF_TYPE_SOFTWARE_LOOPBACK, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows_sys::Win32::Networking::WinSock::{
        AF_INET, AF_INET6, AF_UNSPEC, SOCKADDR_IN, SOCKADDR_IN6,
    };

    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut size: u32 = 15_000;
    let mut buffer: Vec<u64> = Vec::new();
    for _ in 0..4 {
        buffer = vec![0u64; (size as usize).div_ceil(8)];
        // SAFETY: the buffer holds `size` bytes, aligned for the adapter records.
        let result = unsafe {
            GetAdaptersAddresses(
                u32::from(AF_UNSPEC),
                flags,
                std::ptr::null(),
                buffer.as_mut_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>(),
                &mut size,
            )
        };
        match result {
            0 => break,
            111 => continue, // ERROR_BUFFER_OVERFLOW: `size` now holds what is needed.
            _ => return Vec::new(),
        }
    }
    let mut interfaces = Vec::new();
    let mut adapter = buffer.as_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
    // SAFETY: GetAdaptersAddresses filled a linked list of valid records inside `buffer`.
    unsafe {
        while !adapter.is_null() {
            let record = &*adapter;
            adapter = record.Next;
            if record.OperStatus != IfOperStatusUp || record.FirstUnicastAddress.is_null() {
                continue;
            }
            let mut length = 0;
            while *record.FriendlyName.add(length) != 0 {
                length += 1;
            }
            let name =
                String::from_utf16_lossy(std::slice::from_raw_parts(record.FriendlyName, length));
            let mac = format_mac(&record.PhysicalAddress[..6]);
            let internal = record.IfType == IF_TYPE_SOFTWARE_LOOPBACK;
            let mut unicast = record.FirstUnicastAddress;
            while !unicast.is_null() {
                let entry = &*unicast;
                unicast = entry.Next;
                let socket = entry.Address.lpSockaddr;
                if socket.is_null() {
                    continue;
                }
                let (address, family) = match (*socket).sa_family {
                    AF_INET => {
                        let v4 = &*socket.cast::<SOCKADDR_IN>();
                        let octets = v4.sin_addr.S_un.S_addr.to_ne_bytes();
                        (std::net::Ipv4Addr::from(octets).to_string(), "IPv4")
                    }
                    AF_INET6 => {
                        let v6 = &*socket.cast::<SOCKADDR_IN6>();
                        (
                            std::net::Ipv6Addr::from(v6.sin6_addr.u.Byte).to_string(),
                            "IPv6",
                        )
                    }
                    _ => continue,
                };
                push_address(
                    &mut interfaces,
                    name.clone(),
                    InterfaceAddress {
                        address,
                        family: family.into(),
                        internal,
                        mac: mac.clone(),
                    },
                );
            }
        }
    }
    interfaces
}

/// `os.networkInterfaces()`: running interfaces and their IPv4/IPv6 addresses, as libuv lists
/// them (`getifaddrs`, up and running, MACs from the link-layer entries).
#[cfg(unix)]
pub fn network_interfaces() -> Vec<(String, Vec<InterfaceAddress>)> {
    let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills `head` with a list freed below.
    if unsafe { libc::getifaddrs(&mut head) } != 0 {
        return Vec::new();
    }
    let mut entries = Vec::new();
    let mut macs: Vec<(String, String)> = Vec::new();
    // SAFETY: the list stays valid until freeifaddrs.
    unsafe {
        let mut current = head;
        while !current.is_null() {
            let entry = &*current;
            current = entry.ifa_next;
            let up = (entry.ifa_flags & libc::IFF_UP as u32) != 0
                && (entry.ifa_flags & libc::IFF_RUNNING as u32) != 0;
            if !up || entry.ifa_addr.is_null() {
                continue;
            }
            let name = std::ffi::CStr::from_ptr(entry.ifa_name)
                .to_string_lossy()
                .into_owned();
            let family = i32::from((*entry.ifa_addr).sa_family);
            #[cfg(any(target_os = "linux", target_os = "android"))]
            if family == libc::AF_PACKET {
                let link = &*entry.ifa_addr.cast::<libc::sockaddr_ll>();
                macs.push((name, format_mac(&link.sll_addr[..6])));
                continue;
            }
            #[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))]
            if family == libc::AF_LINK {
                let link = &*entry.ifa_addr.cast::<libc::sockaddr_dl>();
                let data = link
                    .sdl_data
                    .as_ptr()
                    .cast::<u8>()
                    .add(usize::from(link.sdl_nlen));
                macs.push((name, format_mac(std::slice::from_raw_parts(data, 6))));
                continue;
            }
            let (address, family) = match family {
                libc::AF_INET => {
                    let v4 = &*entry.ifa_addr.cast::<libc::sockaddr_in>();
                    (
                        std::net::Ipv4Addr::from(u32::from_be(v4.sin_addr.s_addr)).to_string(),
                        "IPv4",
                    )
                }
                libc::AF_INET6 => {
                    let v6 = &*entry.ifa_addr.cast::<libc::sockaddr_in6>();
                    (
                        std::net::Ipv6Addr::from(v6.sin6_addr.s6_addr).to_string(),
                        "IPv6",
                    )
                }
                _ => continue,
            };
            let internal = (entry.ifa_flags & libc::IFF_LOOPBACK as u32) != 0;
            entries.push((name, address, family, internal));
        }
        libc::freeifaddrs(head);
    }
    let mut interfaces = Vec::new();
    for (name, address, family, internal) in entries {
        let mac = macs
            .iter()
            .find(|(owner, _)| *owner == name)
            .map_or_else(|| "00:00:00:00:00:00".to_owned(), |(_, mac)| mac.clone());
        push_address(
            &mut interfaces,
            name,
            InterfaceAddress {
                address,
                family: family.into(),
                internal,
                mac,
            },
        );
    }
    interfaces
}

#[cfg(not(any(windows, unix)))]
pub fn network_interfaces() -> Vec<(String, Vec<InterfaceAddress>)> {
    Vec::new()
}
