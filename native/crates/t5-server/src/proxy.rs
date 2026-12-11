//! Running in front of the Node server while T5 moves to Rust ("strangler"): the Rust server
//! takes every connection, answers the RPC methods it has ported, and passes everything else to
//! the Node server unchanged — RPC calls over a second WebSocket with the client's own ticket, and
//! all other HTTP requests as they are. Node checks the permissions of what it gets; the Rust
//! server checks those of what it answers itself.

use std::collections::HashSet;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::ws::{Message, WebSocket};
use axum::http::{HeaderName, Request, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;
use serde_json::{Value, json};
use t5_rpc::{Guard, Router};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite;

/// Where the Node server listens, e.g. `http://127.0.0.1:3773`.
#[derive(Clone)]
pub struct Upstream {
    pub base: Uri,
    client: Client<HttpConnector, Body>,
}

impl Upstream {
    pub fn new(base: &str) -> Result<Self, String> {
        let base: Uri = base
            .trim_end_matches('/')
            .parse()
            .map_err(|error| format!("--upstream: {error}"))?;
        if base.scheme_str() != Some("http") || base.authority().is_none() {
            return Err(
                "--upstream must be http://host:port (the Node server on this machine)".into(),
            );
        }
        Ok(Self {
            base,
            client: Client::builder(TokioExecutor::new()).build_http(),
        })
    }

    fn url(&self, scheme: &str, path_and_query: &str) -> String {
        let authority = self
            .base
            .authority()
            .map_or("", |authority| authority.as_str());
        format!("{scheme}://{authority}{path_and_query}")
    }
}

type UpstreamSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Opens the RPC WebSocket to Node with the client's own query (ticket included).
async fn connect_rpc(upstream: &Upstream, path_and_query: &str) -> Result<UpstreamSocket, String> {
    let url = upstream.url("ws", path_and_query);
    match tokio_tungstenite::connect_async(url.as_str()).await {
        Ok((socket, _response)) => Ok(socket),
        Err(tungstenite::Error::Http(response)) => Err(format!(
            "the Node server refused the connection ({})",
            response.status()
        )),
        Err(error) => Err(format!("the Node server is not reachable ({error})")),
    }
}

fn messages(frame: &str) -> Result<Vec<Value>, String> {
    match serde_json::from_str::<Value>(frame) {
        Ok(Value::Array(messages)) => Ok(messages),
        Ok(message) => Ok(vec![message]),
        Err(error) => Err(error.to_string()),
    }
}

fn frame(messages: Vec<Value>) -> Option<String> {
    match messages.len() {
        0 => None,
        1 => messages
            .into_iter()
            .next()
            .map(|message| message.to_string()),
        _ => Some(Value::Array(messages).to_string()),
    }
}

fn request_key(message: &Value, field: &str) -> Option<String> {
    message.get(field).map(Value::to_string)
}

fn upstream_gone(id: &str, reason: &str) -> Value {
    let id: Value = serde_json::from_str(id).unwrap_or(Value::Null);
    json!({
        "_tag": "Exit",
        "requestId": id,
        "exit": {"_tag": "Failure", "cause": [{"_tag": "Die", "defect": reason}]},
    })
}

/// One client connection: local calls go to `t5_rpc::serve`, the rest to Node.
pub async fn connection(
    router: Arc<Router>,
    guard: Guard,
    mut socket: WebSocket,
    upstream: Option<Upstream>,
    path_and_query: String,
) {
    let (to_rpc, inbound) = mpsc::channel::<String>(64);
    let (outbound, mut from_rpc) = mpsc::channel::<String>(64);
    let rpc = tokio::spawn(t5_rpc::serve(Arc::clone(&router), guard, inbound, outbound));

    let (mut up_sink, mut up_stream, mut up_error) = match &upstream {
        Some(upstream) => match connect_rpc(upstream, &path_and_query).await {
            Ok(socket) => {
                let (sink, stream) = socket.split();
                (Some(sink), Some(stream), None)
            }
            Err(error) => (None, None, Some(error)),
        },
        None => (None, None, None),
    };
    // Calls passed to Node, by request id, so their Acks and Interrupts follow them.
    let mut forwarded: HashSet<String> = HashSet::new();

    loop {
        tokio::select! {
            frame_in = socket.recv() => {
                let text = match frame_in {
                    Some(Ok(Message::Text(text))) => text.to_string(),
                    Some(Ok(Message::Binary(bytes))) => match String::from_utf8(bytes.to_vec()) {
                        Ok(text) => text,
                        Err(_) => break,
                    },
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                };
                let Ok(all) = messages(&text) else {
                    // Let the local side answer the broken frame with a defect.
                    if to_rpc.send(text).await.is_err() { break; }
                    continue;
                };
                let (mut local, mut remote, mut failed) = (Vec::new(), Vec::new(), Vec::new());
                for message in all {
                    let tag = message.get("_tag").and_then(Value::as_str).unwrap_or_default();
                    let goes_upstream = match tag {
                        "Request" => {
                            let method = message.get("tag").and_then(Value::as_str).unwrap_or_default();
                            let payload = message.get("payload").unwrap_or(&Value::Null);
                            upstream.is_some() && !router.claims(method, payload)
                        }
                        "Ack" | "Interrupt" => request_key(&message, "requestId")
                            .is_some_and(|id| forwarded.contains(&id)),
                        _ => false,
                    };
                    if tag == "Eof" && up_sink.is_some() {
                        remote.push(message.clone());
                    }
                    if !goes_upstream {
                        local.push(message);
                    } else if tag == "Request" && up_sink.is_none() {
                        if let Some(id) = request_key(&message, "id") {
                            let reason = up_error.clone().unwrap_or_else(|| "the Node server connection closed".into());
                            failed.push(upstream_gone(&id, &reason));
                        }
                    } else {
                        if tag == "Request" && let Some(id) = request_key(&message, "id") {
                            forwarded.insert(id);
                        }
                        remote.push(message);
                    }
                }
                if let Some(text) = frame(local) && to_rpc.send(text).await.is_err() { break; }
                if let Some(text) = frame(remote) && let Some(sink) = up_sink.as_mut()
                    && sink.send(tungstenite::Message::text(text)).await.is_err() {
                    up_sink = None;
                    up_error = Some("the Node server connection closed".into());
                }
                if let Some(text) = frame(failed) && socket.send(Message::Text(text.into())).await.is_err() { break; }
            }
            reply = from_rpc.recv() => match reply {
                Some(text) => if socket.send(Message::Text(text.into())).await.is_err() { break; },
                None => break,
            },
            frame_up = async {
                match up_stream.as_mut() {
                    Some(stream) => stream.next().await,
                    None => std::future::pending().await,
                }
            } => {
                let text = match frame_up {
                    Some(Ok(tungstenite::Message::Text(text))) => text.to_string(),
                    Some(Ok(tungstenite::Message::Binary(bytes))) => String::from_utf8_lossy(&bytes).into_owned(),
                    Some(Ok(_)) => continue,
                    Some(Err(_)) | None => {
                        // Node went away: every call still with it fails, later ones too.
                        up_stream = None;
                        up_sink = None;
                        up_error = Some("the Node server connection closed".into());
                        let lost: Vec<Value> = forwarded.drain().map(|id| upstream_gone(&id, "the Node server connection closed")).collect();
                        if let Some(text) = frame(lost) && socket.send(Message::Text(text.into())).await.is_err() { break; }
                        continue;
                    }
                };
                let Ok(all) = messages(&text) else { continue };
                let mut out = Vec::new();
                for message in all {
                    match message.get("_tag").and_then(Value::as_str) {
                        // The client's pings are answered here.
                        Some("Pong") => {}
                        Some("Exit") => {
                            if let Some(id) = request_key(&message, "requestId") {
                                forwarded.remove(&id);
                            }
                            out.push(message);
                        }
                        _ => out.push(message),
                    }
                }
                if let Some(text) = frame(out) && socket.send(Message::Text(text.into())).await.is_err() { break; }
            }
        }
    }
    if let Some(mut sink) = up_sink {
        let _ = sink.close().await;
    }
    drop(to_rpc);
    let _ = rpc.await;
}

/// Headers that belong to one hop and are not passed on.
const HOP_BY_HOP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

/// Every HTTP request the Rust server does not answer goes to Node as it is, streamed both ways.
pub async fn http_fallback(upstream: Option<Upstream>, mut request: Request<Body>) -> Response {
    let Some(upstream) = upstream else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    let path_and_query = request
        .uri()
        .path_and_query()
        .map_or("/", |value| value.as_str())
        .to_owned();
    let Ok(uri) = upstream.url("http", &path_and_query).parse::<Uri>() else {
        return (StatusCode::BAD_REQUEST, "bad path").into_response();
    };
    *request.uri_mut() = uri;
    if is_websocket_upgrade(&request) {
        return upgrade_fallback(upstream, request).await;
    }
    for name in HOP_BY_HOP {
        request.headers_mut().remove(HeaderName::from_static(name));
    }
    match upstream.client.request(request).await {
        Ok(response) => {
            let (mut parts, body) = response.into_parts();
            for name in HOP_BY_HOP {
                parts.headers.remove(HeaderName::from_static(name));
            }
            Response::from_parts(parts, Body::new(body))
        }
        Err(error) => (
            StatusCode::BAD_GATEWAY,
            [(axum::http::header::CONTENT_TYPE, "application/json")],
            json!({"code": "upstream_unavailable", "reason": format!("the Node server is not reachable: {error}")}).to_string(),
        )
            .into_response(),
    }
}

fn is_websocket_upgrade<B>(request: &Request<B>) -> bool {
    request
        .headers()
        .get(axum::http::header::UPGRADE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
}

/// Node's other WebSocket endpoints (speech, browser preview, device hub): the upgrade goes to
/// Node with its `Connection`/`Upgrade` headers, and once Node switches protocols the two
/// connections are joined byte for byte.
async fn upgrade_fallback(upstream: Upstream, mut request: Request<Body>) -> Response {
    let client_upgrade = hyper::upgrade::on(&mut request);
    let (mut parts, _) = request.into_parts();
    for name in HOP_BY_HOP {
        if *name != "connection" && *name != "upgrade" {
            parts.headers.remove(HeaderName::from_static(name));
        }
    }
    let outgoing = Request::from_parts(parts, Body::empty());
    let mut response = match upstream.client.request(outgoing).await {
        Ok(response) => response,
        Err(error) => {
            return (
                StatusCode::BAD_GATEWAY,
                format!("the Node server is not reachable: {error}"),
            )
                .into_response();
        }
    };
    if response.status() != StatusCode::SWITCHING_PROTOCOLS {
        let (mut parts, body) = response.into_parts();
        for name in HOP_BY_HOP {
            parts.headers.remove(HeaderName::from_static(name));
        }
        return Response::from_parts(parts, Body::new(body));
    }
    let upstream_upgrade = hyper::upgrade::on(&mut response);
    tokio::spawn(async move {
        let (Ok(client), Ok(node)) = tokio::join!(client_upgrade, upstream_upgrade) else {
            return;
        };
        let mut client = hyper_util::rt::TokioIo::new(client);
        let mut node = hyper_util::rt::TokioIo::new(node);
        let _ = tokio::io::copy_bidirectional(&mut client, &mut node).await;
    });
    let (parts, _) = response.into_parts();
    Response::from_parts(parts, Body::empty())
}
