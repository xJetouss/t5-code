//! Answers `native/contract-test/shell-parity.ts`: one JSON request per line on stdin, one JSON
//! answer per line on stdout.

use std::io::{BufRead, Write};

use serde_json::{Value, json};

fn main() {
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    for line in std::io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line.expect("stdin")).expect("JSON request");
        let env: Vec<(String, String)> = request["env"]
            .as_object()
            .map(|env| {
                env.iter()
                    .filter_map(|(key, value)| Some((key.clone(), value.as_str()?.to_owned())))
                    .collect()
            })
            .unwrap_or_default();
        let platform = t5_shell::current_platform();
        let command = request["command"].as_str().unwrap_or_default();
        let answer = match request["op"].as_str() {
            Some("path") => json!(t5_shell::resolve_command_path(command, &env, platform)),
            Some("paths") => {
                let stop = request["until"].as_str().map(str::to_owned);
                json!(t5_shell::resolve_command_paths(
                    command,
                    &env,
                    platform,
                    &|found| { stop.as_deref().is_some_and(|stop| found.contains(stop)) }
                ))
            }
            Some("join") => {
                let style = if request["style"] == "win32" {
                    t5_shell::path::Style::Win32
                } else {
                    t5_shell::path::Style::Posix
                };
                let parts: Vec<&str> = request["parts"]
                    .as_array()
                    .map(|parts| parts.iter().filter_map(Value::as_str).collect())
                    .unwrap_or_default();
                json!({
                    "join": t5_shell::path::join(style, &parts),
                    "extname": t5_shell::path::extname(style, parts.last().copied().unwrap_or_default()),
                    "dirname": t5_shell::path::dirname(style, parts.last().copied().unwrap_or_default()),
                    "basename": t5_shell::path::basename(style, parts.last().copied().unwrap_or_default()),
                })
            }
            Some("editors") => json!(
                t5_shell::editors::editors()
                    .map(|editor| json!({
                        "id": editor.id,
                        "label": editor.label,
                        "commands": editor.commands,
                        "baseArgs": editor.base_args,
                    }))
                    .collect::<Vec<_>>()
            ),
            Some("editor") => {
                let id = request["id"].as_str().unwrap_or_default();
                t5_shell::editors::editors()
                    .find(|editor| editor.id == id)
                    .and_then(|editor| {
                        t5_shell::editors::resolve_editor_command(editor, &env, platform)
                    })
                    .map_or(
                        Value::Null,
                        |found| json!({ "command": found.command, "baseArgs": found.base_args }),
                    )
            }
            Some("tailscaleStatus") => t5_shell::remote::parse_tailscale_status(
                request["raw"].as_str().unwrap_or_default(),
            )
            .unwrap_or(Value::Null),
            Some("tailscaleSsh") => json!(t5_shell::remote::parse_tailscale_ssh_enabled(
                request["raw"].as_str().unwrap_or_default()
            )),
            Some("classify") => {
                use t5_shell::network as n;
                let host = request["host"].as_str().unwrap_or_default();
                json!({
                    "privateHost": n::is_private_network_host(host),
                    "tailnet": n::is_tailnet_host(host),
                    "loopback": n::is_local_loopback_host(host),
                    "privateAddress": n::is_private_network_address(host),
                    "ipv4": n::is_ipv4(host),
                    "ipv6": n::is_ipv6(host),
                })
            }
            Some("endpoints") => {
                let interfaces: Vec<(String, Vec<t5_shell::network::InterfaceAddress>)> =
                    request["interfaces"]
                        .as_object()
                        .into_iter()
                        .flatten()
                        .map(|(name, entries)| {
                            let entries = entries
                                .as_array()
                                .into_iter()
                                .flatten()
                                .map(|entry| t5_shell::network::InterfaceAddress {
                                    address: entry["address"]
                                        .as_str()
                                        .unwrap_or_default()
                                        .to_owned(),
                                    family: entry["family"].as_str().unwrap_or_default().to_owned(),
                                    internal: entry["internal"] == true,
                                    mac: entry["mac"].as_str().unwrap_or_default().to_owned(),
                                })
                                .collect();
                            (name.clone(), entries)
                        })
                        .collect();
                let isolated: Vec<String> = request["isolated"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|name| name.as_str().map(str::to_owned))
                    .collect();
                json!(t5_shell::network::resolve_bound_endpoints(
                    request["platform"].as_str().unwrap_or_default(),
                    request["host"].as_str(),
                    request["port"].as_u64().unwrap_or_default() as u16,
                    &interfaces,
                    request["onCloudVm"] == true,
                    &isolated,
                ))
            }
            Some("interfaces") => {
                let mut map = serde_json::Map::new();
                for (name, entries) in t5_shell::network::network_interfaces() {
                    map.insert(
                        name,
                        json!(
                            entries
                                .iter()
                                .map(|entry| json!({
                                    "address": entry.address,
                                    "family": entry.family,
                                    "internal": entry.internal,
                                    "mac": entry.mac,
                                }))
                                .collect::<Vec<_>>()
                        ),
                    );
                }
                Value::Object(map)
            }
            other => json!({ "error": format!("unknown op {other:?}") }),
        };
        writeln!(out, "{answer}").expect("stdout");
    }
}
