//! T5's server in Rust (phase 1). It answers the web UI's WebSocket RPC at `/ws`, in the same
//! protocol as the Node server, one method at a time; methods it does not handle yet fail with a
//! defect that names them. It listens on loopback only, and a connection opens only with a valid
//! `wsTicket` from T5's own sign-in (`t5-auth`), checked against the same key and sessions as
//! the Node server.
//!
//! `t5-server [--port 3774] [--state-dir ~/.t3-fork/userdata] [--upstream http://127.0.0.1:3773]
//! [--exit-with-stdin]`
//!
//! With `--upstream` it runs in front of the Node server (see `proxy.rs`). With
//! `--exit-with-stdin` it stops when its standard input closes: the desktop app keeps that pipe
//! open, so the server never outlives it, even when the app is killed.

mod proxy;

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use serde_json::json;
use t5_auth::{Authenticator, MethodAccess, Session, authorization_error};
use t5_rpc::{Failure, Guard, Router};
use tokio::sync::mpsc;

/// `ORCHESTRATION_PROTOCOL_VERSION` in `packages/contracts/src/environment.ts`.
const ORCHESTRATION_PROTOCOL_VERSION: u32 = 2;
const ORCHESTRATION_PROTOCOL_QUERY_PARAM: &str = "orchestrationProtocol";

/// `2026-12-05T09:30:00.000Z`, as Effect's `DateTime.formatIso` writes it.
fn iso_now() -> String {
    let since_epoch = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let seconds = since_epoch.as_secs();
    let (days, rest) = ((seconds / 86_400) as i64, seconds % 86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3600,
        rest % 3600 / 60,
        rest % 60,
        since_epoch.subsec_millis()
    )
}

/// The methods ported so far.
fn router() -> Router {
    let router = Router::new().unary("server.probe", |_| async {
        Ok(json!({ "serverTime": iso_now() }))
    });
    // A streaming method for the contract test only (`native/contract-test`).
    if std::env::var_os("T5_CONTRACT_TEST").is_none() {
        return router;
    }
    router.stream("t5.contractTest.count", |request| async move {
        let count = request.payload["count"].as_u64().unwrap_or(0);
        let (items, rx) = mpsc::channel(4);
        tokio::spawn(async move {
            for n in 0..count {
                if items.send(Ok(json!(n))).await.is_err() {
                    return;
                }
            }
        });
        Ok(rx)
    })
}

/// `CLIENT_CAPABILITIES_QUERY_PARAM` in `packages/contracts/src/environment.ts`.
const CLIENT_CAPABILITIES_QUERY_PARAM: &str = "clientCapabilities";

/// A failed projection read as Node reports it.
fn store_failure(error: t5_store::ReadError, message: &str) -> Failure {
    match error {
        t5_store::ReadError::Encode(why) => Failure::Die(why),
        t5_store::ReadError::Database(_) => Failure::Fail(json!({
            "_tag": "OrchestrationV2GetShellSnapshotError",
            "message": message,
        })),
    }
}

/// How often a shell stream reads the events the Node server committed.
const SHELL_POLL: std::time::Duration = std::time::Duration::from_millis(50);
/// Items a shell stream hands to the socket ahead of the client's acknowledgements.
const SHELL_CHANNEL: usize = 4;

fn shell_stream_failure(error: t5_store::shell_stream::StreamError) -> Failure {
    match error {
        t5_store::shell_stream::StreamError::Defect(why) => Failure::Die(why),
        t5_store::shell_stream::StreamError::Failed(message) => Failure::Fail(json!({
            "_tag": "OrchestrationV2GetShellSnapshotError",
            "message": message,
        })),
    }
}

/// `orchestration.subscribeShell`, answered here unless `T5_RUST_SHELL_STREAM=0` sends it back
/// to Node.
fn shell_stream(router: Router, state_dir: &std::path::Path) -> Router {
    let state_dir = state_dir.to_path_buf();
    router
        .stream("orchestration.subscribeShell", move |request| {
            let state_dir = state_dir.clone();
            async move {
                let input = t5_store::shell_stream::decode_subscribe_input(&request.payload)
                    .map_err(|invalid| Failure::Die(invalid.0))?;
                let (mut stream, first) = tokio::task::spawn_blocking(move || {
                    t5_store::Store::new(&state_dir).open_shell_stream(input)
                })
                .await
                .map_err(|_| Failure::Die("opening the shell stream stopped".into()))?
                .map_err(shell_stream_failure)?;
                let (items, rx) = mpsc::channel(SHELL_CHANNEL);
                tokio::spawn(async move {
                    for item in first {
                        if items.send(Ok(item)).await.is_err() {
                            return;
                        }
                    }
                    if stream.finished() {
                        return;
                    }
                    loop {
                        tokio::time::sleep(SHELL_POLL).await;
                        if items.is_closed() {
                            return;
                        }
                        // Live rows wait in the stream's buffer, the latest per row, until the
                        // client has taken what was sent before (`bufferShellLiveStream`).
                        let caught_up = items.capacity() == SHELL_CHANNEL;
                        let Ok((back, polled)) = tokio::task::spawn_blocking(move || {
                            let polled = stream.poll().and_then(|mut sent| {
                                if caught_up {
                                    sent.extend(stream.take()?);
                                }
                                Ok(sent)
                            });
                            (stream, polled)
                        })
                        .await
                        else {
                            return;
                        };
                        stream = back;
                        match polled {
                            Ok(polled) => {
                                for item in polled {
                                    if items.send(Ok(item)).await.is_err() {
                                        return;
                                    }
                                }
                            }
                            Err(error) => {
                                let _ = items.send(Err(shell_stream_failure(error))).await;
                                return;
                            }
                        }
                    }
                });
                Ok(rx)
            }
        })
        .claim("orchestration.subscribeShell", |_| {
            std::env::var("T5_RUST_SHELL_STREAM").map_or(true, |value| value != "0")
        })
}

/// One read of the orchestration projections (`t5-store`) as a unary method.
fn store_read<I, D, R>(
    router: Router,
    state_dir: &std::path::Path,
    tag: &str,
    message: &'static str,
    decode: D,
    read: R,
) -> Router
where
    I: Send + 'static,
    D: Fn(&serde_json::Value) -> Result<I, t5_store::InvalidPayload> + Send + Sync + Copy + 'static,
    R: Fn(&t5_store::Store, I) -> Result<serde_json::Value, t5_store::ReadError>
        + Send
        + Sync
        + Copy
        + 'static,
{
    let state_dir = state_dir.to_path_buf();
    router.unary(tag, move |request| {
        let state_dir = state_dir.clone();
        async move {
            let input = decode(&request.payload).map_err(|invalid| Failure::Die(invalid.0))?;
            tokio::task::spawn_blocking(move || read(&t5_store::Store::new(&state_dir), input))
                .await
                .map_err(|_| Failure::Die("reading the projections stopped".into()))?
                .map_err(|error| store_failure(error, message))
        }
    })
}

/// Reads from the orchestration projections, answered with Node's error on failure.
fn with_store_methods(router: Router, state_dir: &std::path::Path) -> Router {
    let router = store_read(
        router,
        state_dir,
        "orchestration.getThreadTitles",
        "Failed to load thread titles",
        t5_store::decode_thread_ids,
        |store, ids| store.thread_titles(&ids),
    );
    let router = store_read(
        router,
        state_dir,
        "orchestration.getThreadLinkMetadata",
        "Failed to load thread link metadata",
        t5_store::decode_thread_ids,
        |store, ids| store.thread_link_metadata(&ids),
    );
    let router = store_read(
        router,
        state_dir,
        "orchestration.getThreadFamily",
        "Failed to load the thread family",
        t5_store::decode_family_input,
        |store, input| store.thread_family(&input),
    );
    let router = shell_stream(router, state_dir);
    let router = store_read(
        router,
        state_dir,
        "orchestration.getArchivedShellSnapshot",
        "Failed to load archived thread snapshot",
        t5_store::decode_compact_input,
        |store, input| store.archived_shell_snapshot(&input),
    );
    store_read(
        router,
        state_dir,
        "orchestration.getWorktreeThreadIds",
        "Failed to load the worktree's threads",
        t5_store::decode_worktree_path,
        |store, path| store.worktree_thread_ids(&path),
    )
}

/// Methods whose answer depends on the connection: the client's capabilities.
fn with_connection_methods(
    router: Router,
    state_dir: PathBuf,
    client: t5_settings::Client,
    behind_node: bool,
) -> Router {
    let claim_dir = state_dir.clone();
    let router = with_store_methods(router, &state_dir);
    let router = router.unary("server.getSettings", move |_| {
        let state_dir = state_dir.clone();
        async move {
            let answer = tokio::task::spawn_blocking(move || match t5_settings::load(&state_dir) {
                t5_settings::Load::Ready(settings) => settings.for_client(client),
                t5_settings::Load::Forward(why) => Err(format!(
                    "T5's Rust server cannot read the settings yet: {why}"
                )),
            })
            .await
            .map_err(|_| Failure::Die("reading the settings stopped".into()))?;
            answer.map_err(Failure::Die)
        }
    });
    let update_dir = claim_dir.clone();
    let router = router.unary("server.updateSettings", move |request| {
        let state_dir = update_dir.clone();
        async move {
            let answer = tokio::task::spawn_blocking(move || {
                t5_settings::update(&state_dir, &request.payload, client)
            })
            .await
            .map_err(|_| Failure::Die("saving the settings stopped".into()))?;
            match answer {
                t5_settings::Update::Written(settings) => Ok(settings),
                t5_settings::Update::Forward(why) => Err(Failure::Die(format!(
                    "T5's Rust server cannot save these settings yet: {why}"
                ))),
            }
        }
    });
    if !behind_node {
        return router;
    }
    // Node answers whatever the Rust side cannot reproduce exactly.
    let update_claim_dir = claim_dir.clone();
    router
        .claim("server.getSettings", move |_| {
            matches!(t5_settings::load(&claim_dir), t5_settings::Load::Ready(settings) if settings.for_client(client).is_ok())
        })
        .claim("server.updateSettings", move |payload| {
            t5_settings::can_update(&update_claim_dir, payload)
        })
}

struct App {
    router: Router,
    /// T5's state folder (`settings.json`, `secrets/`, the database).
    state_dir: PathBuf,
    auth: Arc<Authenticator>,
    /// The Node server, while the Rust server runs in front of it.
    upstream: Option<proxy::Upstream>,
}

fn json_response(status: StatusCode, body: serde_json::Value) -> Response {
    (
        status,
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
        .into_response()
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as i64)
}

async fn ws(
    State(app): State<Arc<App>>,
    Query(query): Query<HashMap<String, String>>,
    uri: axum::http::Uri,
    upgrade: WebSocketUpgrade,
) -> Response {
    let version = ORCHESTRATION_PROTOCOL_VERSION.to_string();
    if query.get(ORCHESTRATION_PROTOCOL_QUERY_PARAM) != Some(&version) {
        let body = json!({
            "code": "orchestration_protocol_incompatible",
            "message": format!("Update this client to one that supports orchestration protocol {version}."),
            "orchestrationProtocolVersion": ORCHESTRATION_PROTOCOL_VERSION,
        });
        return json_response(StatusCode::UPGRADE_REQUIRED, body);
    }
    let ticket = query.get("wsTicket").cloned().unwrap_or_default();
    let auth = Arc::clone(&app.auth);
    // SQLite is blocking; keep it off the async workers.
    let checked = tokio::task::spawn_blocking(move || {
        auth.verify_websocket_ticket(&ticket, "rpc", now_millis())
    })
    .await;
    match checked {
        Ok(Ok(session)) => {
            let client = t5_settings::Client::from_capabilities(
                query
                    .get(CLIENT_CAPABILITIES_QUERY_PARAM)
                    .map(String::as_str),
            );
            let router = Arc::new(with_connection_methods(
                app.router.clone(),
                app.state_dir.clone(),
                client,
                app.upstream.is_some(),
            ));
            let upstream = app.upstream.clone();
            let path_and_query = uri
                .path_and_query()
                .map_or("/ws", |value| value.as_str())
                .to_owned();
            upgrade.on_upgrade(move |socket| {
                proxy::connection(router, guard_for(session), socket, upstream, path_and_query)
            })
        }
        Ok(Err(error)) => {
            let status = if error.is_internal() {
                eprintln!("sign-in check failed: {error:?}");
                StatusCode::INTERNAL_SERVER_ERROR
            } else {
                StatusCode::UNAUTHORIZED
            };
            let code = if error.is_internal() {
                "internal_error"
            } else {
                "auth_invalid"
            };
            json_response(
                status,
                json!({ "code": code, "reason": error.diagnostic() }),
            )
        }
        Err(_) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "code": "internal_error", "reason": "sign-in check stopped" }),
        ),
    }
}

/// Each call needs the permission the Node server asks for (`RpcAuthorization`).
fn guard_for(session: Session) -> Guard {
    let contract_test = std::env::var_os("T5_CONTRACT_TEST").is_some();
    Arc::new(move |request| match session.access(&request.tag) {
        // The contract test's own stream method is in no contract.
        MethodAccess::Undeclared
            if contract_test && request.tag.starts_with("t5.contractTest.") =>
        {
            Ok(())
        }
        MethodAccess::Allowed => Ok(()),
        MethodAccess::Denied(permission) => Err(Failure::Fail(authorization_error(permission))),
        MethodAccess::Undeclared => Err(Failure::Die(format!(
            "RPC method {} has no declared authorization scope.",
            request.tag
        ))),
        // `requiredScopesForSettingsUpdate`, for the patches the Rust server saves itself.
        MethodAccess::PayloadDependent if request.tag == "server.updateSettings" => {
            match t5_settings::plain_patch_scopes(&request.payload) {
                Some(needed) => match needed.into_iter().find(|scope| !session.has_scope(scope)) {
                    Some(missing) => Err(Failure::Fail(authorization_error(missing))),
                    None => Ok(()),
                },
                None => Err(Failure::Die(format!(
                    "T5's Rust server does not handle {} yet (its permission depends on the request)",
                    request.tag
                ))),
            }
        }
        MethodAccess::PayloadDependent => Err(Failure::Die(format!(
            "T5's Rust server does not handle {} yet (its permission depends on the request)",
            request.tag
        ))),
    })
}

/// T5 Code's state folder: `$T3CODE_HOME/userdata`, else `~/.t3-fork/userdata`.
fn default_state_dir() -> PathBuf {
    let home = std::env::var_os("T3CODE_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .or_else(|| std::env::var_os("HOME"))
                .map(|home| PathBuf::from(home).join(".t3-fork"))
        })
        .unwrap_or_else(|| PathBuf::from(".t3-fork"));
    home.join("userdata")
}

struct Args {
    port: u16,
    state_dir: PathBuf,
    upstream: Option<String>,
    exit_with_stdin: bool,
}

fn args() -> Result<Args, String> {
    let mut args = std::env::args().skip(1);
    let mut port = 3774;
    let mut state_dir = default_state_dir();
    let mut upstream = None;
    let mut exit_with_stdin = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--port" => {
                port = args
                    .next()
                    .and_then(|value| value.parse().ok())
                    .ok_or("--port needs a number")?;
            }
            "--state-dir" => {
                state_dir = args
                    .next()
                    .map(PathBuf::from)
                    .ok_or("--state-dir needs a folder")?;
            }
            "--upstream" => {
                upstream = Some(
                    args.next()
                        .ok_or("--upstream needs the Node server's URL")?,
                );
            }
            "--exit-with-stdin" => exit_with_stdin = true,
            "--help" | "-h" => return Err(USAGE.into()),
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(Args {
        port,
        state_dir,
        upstream,
        exit_with_stdin,
    })
}

const USAGE: &str = "usage: t5-server [--port 3774] [--state-dir ~/.t3-fork/userdata] [--upstream http://127.0.0.1:3773] [--exit-with-stdin]";

#[tokio::main]
async fn main() {
    let Args {
        port,
        state_dir,
        upstream,
        exit_with_stdin,
    } = match args() {
        Ok(parsed) => parsed,
        Err(message) => {
            eprintln!("{message}");
            std::process::exit(2);
        }
    };
    if exit_with_stdin {
        // Reads until the parent closes the pipe (or dies), then stops the whole server.
        std::thread::spawn(|| {
            let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
            std::process::exit(0);
        });
    }
    let auth = match Authenticator::open(&state_dir) {
        Ok(auth) => Arc::new(auth),
        Err(message) => {
            eprintln!("{message}; start T5 once so it creates its sign-in key");
            std::process::exit(1);
        }
    };
    let upstream = match upstream.as_deref().map(proxy::Upstream::new).transpose() {
        Ok(upstream) => upstream,
        Err(message) => {
            eprintln!("{message}");
            std::process::exit(2);
        }
    };
    // Checked once, before the first call needs it (it may run `reg query` on Windows).
    if t5_settings::managed_policy_present() {
        eprintln!("a managed policy is installed; the Node server answers server.getSettings");
    }
    let app = axum::Router::new()
        .route("/ws", get(ws))
        .fallback({
            let upstream = upstream.clone();
            move |request| proxy::http_fallback(upstream.clone(), request)
        })
        .with_state(Arc::new(App {
            router: router(),
            state_dir,
            auth,
            upstream,
        }));
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let listener = match tokio::net::TcpListener::bind(address).await {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("cannot listen on {address}: {error}");
            std::process::exit(1);
        }
    };
    // The contract test and the desktop app read this line to learn the port.
    println!("listening on {}", listener.local_addr().unwrap_or(address));
    let shutdown = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    if let Err(error) = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown)
        .await
    {
        eprintln!("server stopped: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn iso_time_looks_like_effects() {
        let now = super::iso_now();
        assert_eq!(now.len(), "2026-12-05T09:30:00.000Z".len(), "{now}");
        assert!(now.starts_with("20") && now.ends_with('Z') && now.as_bytes()[10] == b'T');
    }
}
