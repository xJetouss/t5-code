//! Answers `config-parity.ts`: one JSON request per line on stdin, one JSON answer per line.
use std::collections::HashMap;
use std::io::{BufRead, Write};

use serde_json::{Value, json};
use t5_config::{
    ConfigError, Flags, Host, Options, check_env, decode_bootstrap, observability, otel, resolve,
};
use t5_shell::path::Style;

fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn flags(value: &Value) -> Flags {
    let port = |key: &str| value[key].as_u64().map(|port| port as u16);
    Flags {
        mode: text(&value["mode"]),
        port: port("port"),
        host: text(&value["host"]),
        base_dir: text(&value["baseDir"]),
        cwd: text(&value["cwd"]),
        dev_url: text(&value["devUrl"]),
        no_browser: value["noBrowser"].as_bool(),
        bootstrap_fd: value["bootstrapFd"].as_i64(),
        auto_bootstrap_project_from_cwd: value["autoBootstrapProjectFromCwd"].as_bool(),
        log_web_socket_events: value["logWebSocketEvents"].as_bool(),
        tailscale_serve_enabled: value["tailscaleServeEnabled"].as_bool(),
        tailscale_serve_port: port("tailscaleServePort"),
        lan: value["lan"].as_bool(),
    }
}

fn answer(request: &Value) -> Value {
    let env: HashMap<String, String> = request["env"]
        .as_object()
        .map(|env| {
            env.iter()
                .filter_map(|(key, value)| Some((key.clone(), value.as_str()?.to_owned())))
                .collect()
        })
        .unwrap_or_default();
    let lookup = |name: &str| env.get(name).cloned();
    match request["op"].as_str().unwrap_or_default() {
        "otel" => otel::load(&lookup),
        "redact" => json!(observability::redact_configured_url(
            request["url"].as_str().unwrap_or_default()
        )),
        "flags" => observability::feature_flags(request["list"].as_str()),
        "observability" => {
            let policy = request.get("policy").filter(|policy| !policy.is_null());
            observability::observability(&request["config"], &lookup, policy)
        }
        "resolve" => {
            if check_env(&lookup).is_err() {
                return json!({ "error": "config" });
            }
            let bootstrap = match request["bootstrapLine"].as_str() {
                None => None,
                Some(line) => match decode_bootstrap(line) {
                    Some(bootstrap) => Some(bootstrap),
                    None => return json!({ "error": "bootstrap" }),
                },
            };
            let selected = request["selectedPort"].as_u64().unwrap_or(0) as u16;
            let select_port = |preferred: u16, host: Option<&str>| -> Result<u16, ConfigError> {
                let _ = (preferred, host);
                Ok(selected)
            };
            let host = Host {
                style: if cfg!(windows) {
                    Style::Win32
                } else {
                    Style::Posix
                },
                home: text(&request["home"]).unwrap_or_default(),
                process_cwd: text(&request["processCwd"]).unwrap_or_default(),
                static_dir: text(&request["staticDir"]),
                service_launcher_managed: false,
                select_port: &select_port,
            };
            let options = Options {
                headless: request["headless"] == true,
                force_auto_bootstrap_project_from_cwd: request["forceAutoBootstrap"].as_bool(),
            };
            match resolve(
                &flags(&request["flags"]),
                request["cliLogLevel"].as_str(),
                &lookup,
                bootstrap.as_ref(),
                &host,
                &options,
            ) {
                Ok(mut config) => {
                    if config.get("devAuthToken").is_some() {
                        config["devAuthToken"] = json!("<redacted>");
                    }
                    config
                }
                Err(_) => json!({ "error": "config" }),
            }
        }
        other => json!({ "error": format!("unknown op {other}") }),
    }
}

fn main() {
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let request: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        let _ = writeln!(out, "{}", answer(&request));
        let _ = out.flush();
    }
}
