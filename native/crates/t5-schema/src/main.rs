//! `t5-schema <Schema>`: reads one JSON value per line on stdin and writes, per line, the value as
//! the Node server would decode and encode it (`{"ok": ...}`) or why it does not fit
//! (`{"error": "..."}`). Used by the parity test.

use std::io::{BufRead, Write};

fn main() {
    let Some(name) = std::env::args().nth(1) else {
        eprintln!("usage: t5-schema <Schema>  (reads JSON lines on stdin)");
        std::process::exit(2);
    };
    let Some(schema) = t5_schema::Schema::named(&name) else {
        eprintln!("unknown schema {name}");
        std::process::exit(2);
    };
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let answer = match serde_json::from_str::<serde_json::Value>(&line) {
            Ok(value) => match schema.normalize(&value) {
                Ok(normalized) => serde_json::json!({ "ok": normalized }),
                Err(issue) => serde_json::json!({ "error": issue.to_string() }),
            },
            Err(error) => serde_json::json!({ "error": format!("invalid JSON: {error}") }),
        };
        if writeln!(out, "{answer}").is_err() {
            break;
        }
    }
}
