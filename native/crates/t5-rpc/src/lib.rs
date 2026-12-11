//! The Effect RPC wire protocol, JSON over WebSocket, as T5's web UI and Android app speak it
//! (`RpcSerialization.layerJson` with `effect/rpc`'s socket protocol). Each text frame holds one
//! message or an array of them.
//!
//! From the client: `Request {id, tag, payload, headers}`, `Ack {requestId}` (after each stream
//! chunk), `Interrupt {requestId}`, `Ping`, `Eof`. From the server: `Chunk {requestId, values}`,
//! `Exit {requestId, exit}`, `Defect {defect}`, `Pong`.
//!
//! The transport is two channels of text frames, so the same code serves a WebSocket, a test, or
//! a pipe.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use serde_json::{Map, Value, json};
use tokio::sync::{Notify, mpsc};
use tokio::task::AbortHandle;

/// Why a call failed: an error of the method's declared error schema, or a defect.
#[derive(Clone, Debug, PartialEq)]
pub enum Failure {
    /// Encoded with the method's `error` schema, e.g. `{"_tag": "ServerSettingsError", ...}`.
    Fail(Value),
    /// Something the method does not declare; the client sees it as a defect.
    Die(String),
}

/// One call from the client.
#[derive(Clone, Debug)]
pub struct Request {
    pub tag: String,
    pub payload: Value,
    pub headers: Vec<(String, String)>,
}

/// Items of a streaming method; the stream ends when the sender is dropped.
pub type StreamItems = mpsc::Receiver<Result<Value, Failure>>;

enum Reply {
    Value(Value),
    Stream(StreamItems),
}

type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;
type Handler = Arc<dyn Fn(Request) -> BoxFuture<Result<Reply, Failure>> + Send + Sync>;

/// The methods a server answers, by tag (`server.probe`, ...).
/// Decides from a call's payload whether this server answers it; in front of the Node server, a
/// call it does not claim goes to Node.
type Claim = Arc<dyn Fn(&Value) -> bool + Send + Sync>;

#[derive(Clone, Default)]
pub struct Router {
    handlers: HashMap<String, Handler>,
    claims: HashMap<String, Claim>,
}

impl Router {
    pub fn new() -> Self {
        Self::default()
    }

    /// A method with one answer.
    pub fn unary<F, Fut>(mut self, tag: &str, handler: F) -> Self
    where
        F: Fn(Request) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value, Failure>> + Send + 'static,
    {
        let handler = Arc::new(handler);
        self.handlers.insert(
            tag.to_owned(),
            Arc::new(move |request| {
                let handler = Arc::clone(&handler);
                Box::pin(async move { handler(request).await.map(Reply::Value) })
            }),
        );
        self
    }

    /// A method that answers with a stream; each item waits for the client's `Ack` of the last.
    pub fn stream<F, Fut>(mut self, tag: &str, handler: F) -> Self
    where
        F: Fn(Request) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<StreamItems, Failure>> + Send + 'static,
    {
        let handler = Arc::new(handler);
        self.handlers.insert(
            tag.to_owned(),
            Arc::new(move |request| {
                let handler = Arc::clone(&handler);
                Box::pin(async move { handler(request).await.map(Reply::Stream) })
            }),
        );
        self
    }

    pub fn handles(&self, tag: &str) -> bool {
        self.handlers.contains_key(tag)
    }

    /// Answers `tag` only when `claim` says so for the call's payload (see [`Router::claims`]).
    pub fn claim<F>(mut self, tag: &str, claim: F) -> Self
    where
        F: Fn(&Value) -> bool + Send + Sync + 'static,
    {
        self.claims.insert(tag.to_owned(), Arc::new(claim));
        self
    }

    /// Whether this server answers a call; one it handles answers every call unless claimed.
    pub fn claims(&self, tag: &str, payload: &Value) -> bool {
        self.handles(tag) && self.claims.get(tag).is_none_or(|claim| claim(payload))
    }
}

struct Running {
    abort: Option<AbortHandle>,
    ack: Arc<Notify>,
}

type RunningMap = Arc<Mutex<HashMap<String, Running>>>;

/// Decides per call whether the connection may make it (the signed-in session's permissions);
/// a refusal becomes the call's failure and its handler never runs.
pub type Guard = Arc<dyn Fn(&Request) -> Result<(), Failure> + Send + Sync>;

/// A guard that lets every call through, for tests and trusted pipes.
pub fn allow_all() -> Guard {
    Arc::new(|_| Ok(()))
}

/// Serves one connection until the client goes away; then every call still running is stopped.
pub async fn serve(
    router: Arc<Router>,
    guard: Guard,
    mut inbound: mpsc::Receiver<String>,
    outbound: mpsc::Sender<String>,
) {
    let running: RunningMap = Arc::default();
    while let Some(frame) = inbound.recv().await {
        let messages = match serde_json::from_str::<Value>(&frame) {
            Ok(Value::Array(messages)) => messages,
            Ok(message) => vec![message],
            Err(error) => {
                send(
                    &outbound,
                    json!({"_tag": "Defect", "defect": format!("invalid JSON: {error}")}),
                )
                .await;
                continue;
            }
        };
        for message in messages {
            handle(&router, &guard, &running, &outbound, message).await;
        }
    }
    let calls: Vec<Running> = running
        .lock()
        .unwrap()
        .drain()
        .map(|(_, call)| call)
        .collect();
    for call in calls {
        if let Some(abort) = call.abort {
            abort.abort();
        }
    }
}

async fn send(outbound: &mpsc::Sender<String>, message: Value) {
    // A closed channel means the client is gone; there is nobody left to tell.
    let _ = outbound.send(message.to_string()).await;
}

fn key(id: &Value) -> String {
    id.to_string()
}

fn exit_message(request_id: &Value, result: Result<Option<Value>, Failure>) -> Value {
    let exit = match result {
        Ok(Some(value)) => json!({"_tag": "Success", "value": value}),
        // A stream's end: Effect encodes its `void` value as `null` (the key must be there).
        Ok(None) => json!({"_tag": "Success", "value": null}),
        Err(Failure::Fail(error)) => {
            json!({"_tag": "Failure", "cause": [{"_tag": "Fail", "error": error}]})
        }
        Err(Failure::Die(defect)) => {
            json!({"_tag": "Failure", "cause": [{"_tag": "Die", "defect": defect}]})
        }
    };
    json!({"_tag": "Exit", "requestId": request_id, "exit": exit})
}

async fn handle(
    router: &Arc<Router>,
    guard: &Guard,
    running: &RunningMap,
    outbound: &mpsc::Sender<String>,
    message: Value,
) {
    let Value::Object(message) = message else {
        send(
            outbound,
            json!({"_tag": "Defect", "defect": "message is not an object"}),
        )
        .await;
        return;
    };
    match message.get("_tag").and_then(Value::as_str) {
        Some("Request") => start_call(router, guard, running, outbound, message),
        Some("Ack") => {
            if let Some(id) = message.get("requestId")
                && let Some(call) = running.lock().unwrap().get(&key(id))
            {
                call.ack.notify_one();
            }
        }
        Some("Interrupt") => {
            let Some(id) = message.get("requestId") else {
                return;
            };
            let call = running.lock().unwrap().remove(&key(id));
            if let Some(call) = call {
                if let Some(abort) = call.abort {
                    abort.abort();
                }
                let exit =
                    json!({"_tag": "Failure", "cause": [{"_tag": "Interrupt", "fiberId": null}]});
                send(
                    outbound,
                    json!({"_tag": "Exit", "requestId": id, "exit": exit}),
                )
                .await;
            }
        }
        Some("Ping") => send(outbound, json!({"_tag": "Pong"})).await,
        // The client sends nothing more; running calls still finish.
        Some("Eof") => {}
        other => {
            let defect = format!("unknown message {}", other.unwrap_or("without _tag"));
            send(outbound, json!({"_tag": "Defect", "defect": defect})).await;
        }
    }
}

fn start_call(
    router: &Arc<Router>,
    guard: &Guard,
    running: &RunningMap,
    outbound: &mpsc::Sender<String>,
    message: Map<String, Value>,
) {
    let id = message.get("id").cloned().unwrap_or(Value::Null);
    let tag = message
        .get("tag")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let headers = message
        .get("headers")
        .and_then(Value::as_array)
        .map(|pairs| {
            pairs
                .iter()
                .filter_map(|pair| {
                    let pair = pair.as_array()?;
                    Some((
                        pair.first()?.as_str()?.to_owned(),
                        pair.get(1)?.as_str()?.to_owned(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    let request = Request {
        tag: tag.clone(),
        payload: message.get("payload").cloned().unwrap_or(Value::Null),
        headers,
    };
    let silent = message.get("discard") == Some(&Value::Bool(true));
    let handler = router.handlers.get(&tag).cloned();
    let guard = Arc::clone(guard);
    let ack = Arc::new(Notify::new());
    let call_key = key(&id);

    // Hold the map while starting, so a call that ends at once cannot remove itself first.
    let mut calls = running.lock().unwrap();
    let task = {
        let running = Arc::clone(running);
        let outbound = outbound.clone();
        let ack = Arc::clone(&ack);
        let call_key = call_key.clone();
        tokio::spawn(async move {
            let reply = match (guard(&request), handler) {
                (Err(refused), _) => Err(refused),
                (Ok(()), Some(handler)) => handler(request).await,
                (Ok(()), None) => Err(Failure::Die(format!(
                    "T5's Rust server does not handle {tag} yet"
                ))),
            };
            let exit = match reply {
                Ok(Reply::Value(value)) => exit_message(&id, Ok(Some(value))),
                Ok(Reply::Stream(mut items)) => loop {
                    match items.recv().await {
                        Some(Ok(value)) => {
                            send(
                                &outbound,
                                json!({"_tag": "Chunk", "requestId": id, "values": [value]}),
                            )
                            .await;
                            ack.notified().await;
                        }
                        Some(Err(failure)) => break exit_message(&id, Err(failure)),
                        None => break exit_message(&id, Ok(None)),
                    }
                },
                Err(failure) => exit_message(&id, Err(failure)),
            };
            // An interrupted call was removed already and has had its exit.
            if running.lock().unwrap().remove(&call_key).is_some() && !silent {
                send(&outbound, exit).await;
            }
        })
    };
    calls.insert(
        call_key,
        Running {
            abort: Some(task.abort_handle()),
            ack,
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    struct Client {
        to_server: mpsc::Sender<String>,
        from_server: mpsc::Receiver<String>,
    }

    impl Client {
        fn start(router: Router) -> Self {
            Self::start_guarded(router, allow_all())
        }

        fn start_guarded(router: Router, guard: Guard) -> Self {
            let (to_server, inbound) = mpsc::channel(16);
            let (outbound, from_server) = mpsc::channel(16);
            tokio::spawn(serve(Arc::new(router), guard, inbound, outbound));
            Self {
                to_server,
                from_server,
            }
        }

        async fn send(&self, message: Value) {
            self.to_server.send(message.to_string()).await.unwrap();
        }

        async fn next(&mut self) -> Value {
            let frame = tokio::time::timeout(Duration::from_secs(5), self.from_server.recv())
                .await
                .expect("an answer within 5 s")
                .expect("server still running");
            serde_json::from_str(&frame).unwrap()
        }
    }

    fn request(id: u64, tag: &str, payload: Value) -> Value {
        json!({"_tag": "Request", "id": id.to_string(), "tag": tag, "payload": payload, "headers": []})
    }

    fn counter(count: u64) -> Router {
        Router::new()
            .unary("echo", |request| async move { Ok(request.payload) })
            .unary("fails", |_| async {
                Err(Failure::Fail(json!({"_tag": "Nope"})))
            })
            .stream("count", move |_| async move {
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
            .unary("forever", |_| async {
                std::future::pending::<()>().await;
                Ok(Value::Null)
            })
    }

    #[tokio::test]
    async fn answers_unary_calls_failures_and_unknown_methods() {
        let mut client = Client::start(counter(0));
        client.send(request(1, "echo", json!({"a": 1}))).await;
        assert_eq!(
            client.next().await,
            json!({"_tag": "Exit", "requestId": "1", "exit": {"_tag": "Success", "value": {"a": 1}}})
        );
        client.send(request(2, "fails", json!({}))).await;
        assert_eq!(
            client.next().await["exit"]["cause"][0],
            json!({"_tag": "Fail", "error": {"_tag": "Nope"}})
        );
        client.send(request(3, "missing", json!({}))).await;
        assert_eq!(client.next().await["exit"]["cause"][0]["_tag"], "Die");
        client.send(json!([{"_tag": "Ping"}])).await;
        assert_eq!(client.next().await, json!({"_tag": "Pong"}));
    }

    #[tokio::test]
    async fn streams_wait_for_each_ack() {
        let mut client = Client::start(counter(2));
        client.send(request(7, "count", Value::Null)).await;
        assert_eq!(
            client.next().await,
            json!({"_tag": "Chunk", "requestId": "7", "values": [0]})
        );
        // Nothing more until the Ack.
        assert!(
            tokio::time::timeout(Duration::from_millis(200), client.from_server.recv())
                .await
                .is_err()
        );
        client.send(json!({"_tag": "Ack", "requestId": "7"})).await;
        assert_eq!(client.next().await["values"], json!([1]));
        client.send(json!({"_tag": "Ack", "requestId": "7"})).await;
        assert_eq!(
            client.next().await,
            json!({"_tag": "Exit", "requestId": "7", "exit": {"_tag": "Success", "value": null}})
        );
    }

    #[tokio::test]
    async fn a_refused_call_fails_without_running_its_handler() {
        let ran = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let seen = Arc::clone(&ran);
        let router = Router::new().unary("secret", move |_| {
            seen.store(true, std::sync::atomic::Ordering::SeqCst);
            async { Ok(json!("data")) }
        });
        let guard: Guard = Arc::new(|request| match request.tag.as_str() {
            "secret" => Err(Failure::Fail(
                json!({"_tag": "EnvironmentAuthorizationError"}),
            )),
            _ => Ok(()),
        });
        let mut client = Client::start_guarded(router, guard);
        client.send(request(1, "secret", Value::Null)).await;
        assert_eq!(
            client.next().await["exit"]["cause"][0]["error"]["_tag"],
            "EnvironmentAuthorizationError"
        );
        assert!(!ran.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[tokio::test]
    async fn interrupt_stops_a_running_call() {
        let mut client = Client::start(counter(0));
        client.send(request(9, "forever", Value::Null)).await;
        client
            .send(json!({"_tag": "Interrupt", "requestId": "9"}))
            .await;
        assert_eq!(client.next().await["exit"]["cause"][0]["_tag"], "Interrupt");
        client.send(request(10, "echo", json!(1))).await;
        assert_eq!(
            client.next().await["requestId"],
            "10",
            "the connection keeps working"
        );
    }
}
