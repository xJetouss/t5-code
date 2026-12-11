//! For `native/contract-test/providers-parity.ts`: one JSON request per line on stdin, one JSON
//! answer per line on stdout.

use std::io::{BufRead, Write};

use serde_json::{Value, json};
use t5_providers::snapshot;

fn answer(request: &Value) -> Value {
    match request["op"].as_str().unwrap_or_default() {
        "instances" => Value::Object(t5_providers::instance_config_map(&request["settings"])),
        "cache" => t5_providers::parse_status_cache(request["raw"].as_str().unwrap_or_default())
            .unwrap_or(Value::Null),
        "hydrate" => t5_providers::hydrate_cached(&request["cached"], &request["fallback"]),
        "order" => {
            let mut providers = request["providers"].as_array().cloned().unwrap_or_default();
            t5_providers::order_snapshots(&mut providers);
            Value::Array(providers)
        }
        "compare" => json!(t5_providers::locale_compare(
            request["a"].as_str().unwrap_or_default(),
            request["b"].as_str().unwrap_or_default(),
        ) as i8),
        "unavailable" => snapshot::unavailable_snapshot(
            request["driver"].as_str().unwrap_or_default(),
            request["instanceId"].as_str().unwrap_or_default(),
            request["displayName"].as_str(),
            request["accentColor"].as_str(),
            request["reason"].as_str().unwrap_or_default(),
            request["checkedAt"].as_str().unwrap_or_default(),
        ),
        "modelsFromSettings" => Value::Array(snapshot::models_from_settings(
            request["builtIn"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default(),
            &request["customModels"],
            &request["capabilities"],
        )),
        "codexSettings" => t5_schema::Schema::named("CodexSettings")
            .and_then(|schema| schema.normalize(&request["config"]).ok())
            .unwrap_or(Value::Null),
        "pendingCodex" => {
            let environment = request["environment"]
                .as_object()
                .cloned()
                .unwrap_or_default();
            let cwd = std::path::PathBuf::from(request["cwd"].as_str().unwrap_or_default());
            snapshot::pending_codex(
                &snapshot::Entry {
                    instance_id: request["instanceId"].as_str().unwrap_or_default(),
                    entry: &request["entry"],
                },
                &snapshot::Host {
                    home: request["home"].as_str().unwrap_or_default(),
                    cwd: &cwd,
                    environment: &environment,
                    checked_at: request["checkedAt"].as_str().unwrap_or_default(),
                },
            )
            .unwrap_or(Value::Null)
        }
        "pendingClaude" => {
            let environment = request["environment"]
                .as_object()
                .cloned()
                .unwrap_or_default();
            let cwd = std::path::PathBuf::from(request["cwd"].as_str().unwrap_or_default());
            snapshot::pending_claude(
                &snapshot::Entry {
                    instance_id: request["instanceId"].as_str().unwrap_or_default(),
                    entry: &request["entry"],
                },
                &snapshot::Host {
                    home: request["home"].as_str().unwrap_or_default(),
                    cwd: &cwd,
                    environment: &environment,
                    checked_at: request["checkedAt"].as_str().unwrap_or_default(),
                },
                &t5_providers::manifest::BUNDLED,
            )
            .unwrap_or(Value::Null)
        }
        "pendingTemplate" => {
            let environment = request["environment"]
                .as_object()
                .cloned()
                .unwrap_or_default();
            let cwd = std::path::PathBuf::from(request["cwd"].as_str().unwrap_or_default());
            let driver = request["driver"].as_str().unwrap_or_default();
            let entry = snapshot::Entry {
                instance_id: request["instanceId"].as_str().unwrap_or_default(),
                entry: &request["entry"],
            };
            let host = snapshot::Host {
                home: request["home"].as_str().unwrap_or_default(),
                cwd: &cwd,
                environment: &environment,
                checked_at: request["checkedAt"].as_str().unwrap_or_default(),
            };
            if driver == "acpRegistry" {
                snapshot::pending_acp_registry(&entry, &host)
            } else {
                snapshot::pending_from_template(driver, &entry, &host)
            }
            .unwrap_or(Value::Null)
        }
        "ultracode" => snapshot::with_ultracode_toggle(&request["capabilities"]),
        "semver" => {
            let (a, b) = (
                request["a"].as_str().unwrap_or_default(),
                request["b"].as_str().unwrap_or_default(),
            );
            json!({
                "parsed": t5_providers::semver::is_semver(a),
                "compare": t5_providers::semver::compare(a, b) as i8,
                "satisfies": t5_providers::semver::satisfies(a, request["range"].as_str().unwrap_or_default()),
            })
        }
        "manifestCache" => {
            t5_providers::manifest::from_cache_file(request["raw"].as_str().unwrap_or_default())
                .unwrap_or_else(|| t5_providers::manifest::BUNDLED.clone())
        }
        "manifestCatalog" => t5_providers::manifest::resolve_catalog(
            &request["manifest"],
            request["driver"].as_str().unwrap_or_default(),
            request["nowMs"].as_f64().unwrap_or_default(),
        )
        .unwrap_or(Value::Null),
        "manifestCompat" => t5_providers::manifest::resolve_compatibility(
            Some(&request["policies"]).filter(|value| !value.is_null()),
            request["driver"].as_str().unwrap_or_default(),
            request["version"].as_str(),
            request["t3Version"].as_str().unwrap_or_default(),
        )
        .unwrap_or(Value::Null),
        "manifestApply" => t5_providers::manifest::apply_compatibility(
            &request["snapshot"],
            Some(&request["policies"]).filter(|value| !value.is_null()),
            Some(&request["fallback"]).filter(|value| !value.is_null()),
            &t5_providers::manifest::T3_CODE_VERSION,
        ),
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
