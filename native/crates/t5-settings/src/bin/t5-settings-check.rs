//! Answers the t5-settings parity tests (`keybindings-parity.ts`, `environment-parity.ts`): one
//! JSON request per line on stdin, one JSON answer per line on stdout.
use std::io::{BufRead, Write};

use serde_json::{Value, json};
use t5_settings::{environment, keybindings};

fn answer(request: &Value) -> Value {
    match request["op"].as_str().unwrap_or_default() {
        "state" => keybindings::config_state_from_text(request["raw"].as_str().unwrap_or_default()),
        "shortcut" => keybindings::parse_shortcut(request["value"].as_str().unwrap_or_default())
            .unwrap_or(Value::Null),
        "when" => keybindings::parse_when(request["value"].as_str().unwrap_or_default())
            .unwrap_or(Value::Null),
        "environment" => {
            // The descriptor reads its overrides from the environment, as Node does.
            for name in [
                "T3CODE_ENVIRONMENT_LABEL",
                "T3CODE_ENVIRONMENT_MACHINE_KIND",
            ] {
                match request["env"][name].as_str() {
                    // SAFETY: this check runs on one thread.
                    Some(value) => unsafe { std::env::set_var(name, value) },
                    None => unsafe { std::env::remove_var(name) },
                }
            }
            let path =
                |key: &str| std::path::PathBuf::from(request[key].as_str().unwrap_or_default());
            let (state_dir, cwd, db_path) = (path("stateDir"), path("cwd"), path("dbPath"));
            match environment::environment_id(&state_dir) {
                Ok(id) => environment::descriptor(
                    &environment::Host::current(),
                    &environment::Launch {
                        state_dir: &state_dir,
                        cwd: &cwd,
                        db_path: &db_path,
                        desktop_app_update: request["desktopAppUpdate"] == true,
                    },
                    &id,
                    request["environmentName"].as_str().unwrap_or_default(),
                    request["nowMs"].as_i64().unwrap_or_default(),
                ),
                Err(error) => json!({ "error": error }),
            }
        }
        other => json!({ "error": format!("unknown op {other}") }),
    }
}

fn main() {
    let stdout = std::io::stdout();
    let mut out = std::io::BufWriter::new(stdout.lock());
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let request: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        let _ = writeln!(out, "{}", answer(&request));
    }
}
