//! Checks an OpenAI-compatible API: lists its models and remembers the list, so pickers show it
//! at once and while a local server (LM Studio, FreeLLMAPI) is not running. Background checks never
//! start a local server; only `wake` (a model was picked or used) does.
//! Port of `checkCustomProvider` in `packages/provider-opencode/src/server/customProvider.ts`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::local_services::{self, ServiceState};
use crate::models::{Model, parse_models};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    /// Seconds since 1970 when the API was asked.
    pub checked_at: u64,
    pub models: Vec<Model>,
    #[serde(default)]
    pub free_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// A local server that is not running: the models are the ones it listed last time.
    #[serde(default)]
    pub sleeping: bool,
}

pub fn normalize_base_url(base_url: &str) -> String {
    base_url.trim().trim_end_matches('/').to_owned()
}

fn now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0)
}

/// The last model list of each API, by base URL. Model names only, never keys.
pub struct ModelCache {
    file: PathBuf,
    lists: BTreeMap<String, Check>,
}

impl ModelCache {
    /// The cache T5 keeps at `<T5 home>/caches/custom-provider-models.json`, shared with the
    /// TypeScript server, so both read the same lists.
    pub fn default_file() -> PathBuf {
        let home = std::env::var_os("T3CODE_HOME")
            .map(PathBuf::from)
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| {
                std::env::var_os("USERPROFILE")
                    .or_else(|| std::env::var_os("HOME"))
                    .map(PathBuf::from)
                    .unwrap_or_default()
                    .join(".t3-fork")
            });
        home.join("caches").join("custom-provider-models.json")
    }

    pub fn open(file: impl AsRef<Path>) -> Self {
        let file = file.as_ref().to_path_buf();
        let lists = std::fs::read_to_string(&file)
            .ok()
            .and_then(|text| serde_json::from_str::<BTreeMap<String, Value>>(&text).ok())
            .map(|raw| {
                raw.into_iter()
                    .filter_map(|(base, value)| {
                        let models = parse_cached_models(value.get("models")?)?;
                        Some((
                            base,
                            Check {
                                checked_at: 0,
                                models,
                                free_only: value
                                    .get("freeOnly")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false),
                                error: None,
                                sleeping: false,
                            },
                        ))
                    })
                    .collect()
            })
            .unwrap_or_default();
        Self { file, lists }
    }

    pub fn get(&self, base_url: &str) -> Option<&Check> {
        self.lists
            .get(&normalize_base_url(base_url))
            .filter(|check| !check.models.is_empty())
    }

    fn save(&mut self, base_url: &str, check: &Check) {
        self.lists.insert(
            normalize_base_url(base_url),
            Check {
                models: check.models.clone(),
                free_only: check.free_only,
                ..Check::default()
            },
        );
        // Written in the TypeScript server's shape, so it keeps reading the file.
        let shaped: BTreeMap<&String, Value> = self
            .lists
            .iter()
            .map(|(base, check)| {
                (
                    base,
                    serde_json::json!({
                        "checkedAt": check.checked_at,
                        "models": check.models,
                        "freeOnly": check.free_only,
                        "credits": null,
                        "usage": null,
                    }),
                )
            })
            .collect();
        if let Some(parent) = self.file.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(text) = serde_json::to_string_pretty(&shaped) {
            let _ = std::fs::write(&self.file, text);
        }
    }
}

fn parse_cached_models(value: &Value) -> Option<Vec<Model>> {
    serde_json::from_value::<Vec<Model>>(value.clone()).ok()
}

fn get_json(url: &str, api_key: Option<&str>) -> Result<Value, String> {
    let mut request = ureq::get(url)
        .timeout(REQUEST_TIMEOUT)
        .set("accept", "application/json");
    if let Some(key) = api_key.filter(|key| !key.is_empty()) {
        request = request.set("authorization", &format!("Bearer {key}"));
    }
    match request.call() {
        Ok(response) => response
            .into_json::<Value>()
            .map_err(|error| error.to_string()),
        Err(ureq::Error::Status(status, _)) => Err(format!("HTTP {status} from {url}")),
        Err(error) => Err(error.to_string()),
    }
}

/// Lists the API's models. A local server that is down is started only with `wake`; otherwise the
/// list from last time comes back with `sleeping` set.
pub fn check(cache: &mut ModelCache, base_url: &str, api_key: Option<&str>, wake: bool) -> Check {
    let base = normalize_base_url(base_url);
    let checked_at = now_seconds();
    if local_services::service_state(&base) == ServiceState::Down
        && (!wake || !local_services::ensure(&base))
    {
        let cached = cache.get(&base);
        return Check {
            checked_at,
            models: cached.map(|check| check.models.clone()).unwrap_or_default(),
            free_only: cached.is_some_and(|check| check.free_only),
            error: None,
            sleeping: true,
        };
    }
    match get_json(&format!("{base}/models"), api_key) {
        Ok(listing) => {
            let result = Check {
                checked_at,
                models: parse_models(&listing, false),
                free_only: false,
                error: None,
                sleeping: false,
            };
            if !result.models.is_empty() {
                cache.save(&base, &result);
            }
            result
        }
        Err(error) => Check {
            checked_at,
            models: cache
                .get(&base)
                .map(|check| check.models.clone())
                .unwrap_or_default(),
            free_only: false,
            error: Some(error),
            sleeping: false,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn temp_file(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("t5-core-{name}-{}.json", std::process::id()))
    }

    /// A one-request HTTP server that answers `/models` with `body`.
    fn serve_once(body: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buffer = [0u8; 2048];
                let _ = stream.read(&mut buffer);
                let response = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });
        // Not 127.0.0.1 on a launcher port, so it counts as a remote API and is never started.
        format!("http://localhost:{}/v1/", address.port())
    }

    #[test]
    fn lists_models_and_remembers_them() {
        let file = temp_file("cache");
        let _ = std::fs::remove_file(&file);
        let mut cache = ModelCache::open(&file);
        let base =
            serve_once(r#"{"data":[{"id":"m1","context_length":8192},{"id":"text-embedding"}]}"#);
        let result = check(&mut cache, &base, None, false);
        assert_eq!(result.error, None);
        assert_eq!(result.models.len(), 2);
        let reopened = ModelCache::open(&file);
        assert_eq!(reopened.get(&base).map(|check| check.models.len()), Some(2));
        // A failed check still offers the remembered models.
        let failed = check(&mut cache, &base, None, false);
        assert!(failed.error.is_some());
        assert_eq!(failed.models.len(), 2);
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn reads_the_cache_the_typescript_server_writes() {
        let file = temp_file("ts-cache");
        std::fs::write(
            &file,
            r#"{"http://127.0.0.1:1234/v1":{"checkedAt":"2026-12-05T09:00:00.000Z","models":[{"id":"qwen3-32b","name":"qwen3-32b","state":"ready","reasoning":true}],"freeOnly":false,"credits":null,"usage":null}}"#,
        )
        .unwrap();
        let cache = ModelCache::open(&file);
        let cached = cache.get("http://127.0.0.1:1234/v1/").unwrap();
        assert_eq!(cached.models[0].id, "qwen3-32b");
        assert!(cached.models[0].reasoning);
        let _ = std::fs::remove_file(&file);
    }
}
