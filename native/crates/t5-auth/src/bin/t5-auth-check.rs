//! Answers `native/contract-test/auth-descriptor-parity.ts`: one JSON request per line on
//! stdin, one JSON auth descriptor per line on stdout.

use std::io::{BufRead, Write};

use serde_json::Value;
use t5_auth::descriptor::{ServerLaunch, descriptor};

fn main() {
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    for line in std::io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line.expect("stdin")).expect("JSON request");
        let launch = ServerLaunch {
            mode: request["mode"].as_str().unwrap_or("web"),
            host: request["host"].as_str(),
            port: request["port"].as_u64().unwrap_or_default() as u16,
            state_dir: request["stateDir"].as_str().unwrap_or_default(),
            development: request["development"] == true,
        };
        let answer = descriptor(
            &launch,
            request["environmentId"].as_str().unwrap_or_default(),
        );
        writeln!(out, "{answer}").expect("stdout");
    }
}
