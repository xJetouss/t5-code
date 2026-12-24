//! What to notify about (`subscribeQuestionAlerts`): questions that wait while nobody is at the
//! computer. Its own quiet connection, apart from [`crate::run`], so a phone can ask while the
//! app is closed.

use std::time::{Duration, SystemTime};

use serde_json::{Value, json};
use tungstenite::Message;

use crate::{Session, failure_text, open_socket};

/// A question that waits for an answer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QuestionAlert {
    pub request_id: String,
    pub thread_id: String,
    pub thread_title: String,
    pub question: String,
}

const REQUEST: &str = "1";
const READ_TIMEOUT: Duration = Duration::from_secs(5);
const PING_EVERY: Duration = Duration::from_secs(60);
/// Reads in a row without the ping's answer after which the connection counts as dead. Counted
/// in reads, not time: a sleeping phone's clock runs on while nothing could have arrived.
const SILENT_READS: u32 = 3;

/// Hands every new list to `on_alerts` until `stopped`. `Ok(false)` when the session no longer
/// works, `Ok(true)` when stopped, `Err` when the connection broke (the caller retries).
pub fn watch_questions(
    session: &Session,
    stopped: impl Fn() -> bool,
    mut on_alerts: impl FnMut(Vec<QuestionAlert>),
) -> Result<bool, String> {
    let Some(mut socket) = open_socket(session, READ_TIMEOUT)? else {
        return Ok(false);
    };
    let send = |socket: &mut crate::Socket, value: Value| {
        socket
            .send(Message::Text(value.to_string().into()))
            .map_err(|error| format!("Connection lost: {error}"))
    };
    send(
        &mut socket,
        json!({ "_tag": "Request", "id": REQUEST, "tag": "subscribeQuestionAlerts", "payload": {}, "headers": [] }),
    )?;
    let mut last_ping = SystemTime::now();
    let mut silent = None;
    loop {
        if stopped() {
            let _ = socket.close(None);
            return Ok(true);
        }
        // An error means the clock was set back: ping then too.
        if silent.is_none() && last_ping.elapsed().map_or(true, |since| since >= PING_EVERY) {
            send(&mut socket, json!({ "_tag": "Ping" }))?;
            last_ping = SystemTime::now();
            silent = Some(0);
        }
        let message = match socket.read() {
            Ok(message) => message,
            Err(tungstenite::Error::Io(error))
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                if let Some(reads) = &mut silent {
                    *reads += 1;
                    if *reads >= SILENT_READS {
                        return Err("The connection went quiet.".into());
                    }
                }
                continue;
            }
            Err(error) => return Err(format!("Connection lost: {error}")),
        };
        silent = None;
        let Message::Text(text) = message else {
            continue;
        };
        let Ok(frame) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let frames = match frame {
            Value::Array(items) => items,
            other => vec![other],
        };
        for frame in frames {
            match frame["_tag"].as_str() {
                Some("Chunk") => {
                    send(&mut socket, json!({ "_tag": "Ack", "requestId": REQUEST }))?;
                    if let Some(value) = frame["values"].as_array().and_then(|values| values.last())
                        && !stopped()
                    {
                        on_alerts(parse_alerts(value));
                    }
                }
                Some("Exit") => return Err(failure_text(&frame["exit"])),
                // A server older than this app does not know the request.
                Some("Defect") => return Err("The server cannot send notifications.".into()),
                _ => {}
            }
        }
    }
}

fn parse_alerts(value: &Value) -> Vec<QuestionAlert> {
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    value["alerts"]
        .as_array()
        .into_iter()
        .flatten()
        // Older servers also send finished threads, which have a kind.
        .filter(|alert| alert["kind"].is_null())
        .map(|alert| QuestionAlert {
            request_id: text(&alert["requestId"]),
            thread_id: text(&alert["threadId"]),
            thread_title: text(&alert["threadTitle"]),
            question: text(&alert["question"]),
        })
        .filter(|alert| !alert.request_id.is_empty() && !alert.thread_id.is_empty())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// Signs in one client, then hands its socket to `serve`.
    fn server(
        ticket: &'static str,
        serve: impl FnOnce(tungstenite::WebSocket<std::net::TcpStream>) + Send + 'static,
    ) -> Session {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let _ = stream.read(&mut request).unwrap();
            stream.write_all(ticket.as_bytes()).unwrap();
            drop(stream);
            if let Ok((stream, _)) = listener.accept() {
                serve(tungstenite::accept(stream).unwrap());
            }
        });
        Session { origin, cookie: "a=b".into() }
    }

    const TICKET: &str = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 14\r\nConnection: close\r\n\r\n{\"ticket\":\"t\"}";

    #[test]
    fn lists_reach_the_caller_until_it_stops() {
        let session = server(TICKET, |mut socket| {
            let request: Value =
                serde_json::from_str(socket.read().unwrap().to_text().unwrap()).unwrap();
            assert_eq!(request["tag"], "subscribeQuestionAlerts");
            let list = |alerts: Value| {
                json!({ "_tag": "Chunk", "requestId": "1", "values": [{ "alerts": alerts }] }).to_string()
            };
            let one = json!([{ "requestId": "r", "threadId": "t", "threadTitle": "Chat", "question": "Which day?" }]);
            let finished = json!([{ "requestId": "f", "threadId": "t", "threadTitle": "Chat", "question": "Yes.", "kind": "finished" }]);
            for alerts in [one, finished, json!([])] {
                socket.send(Message::Text(list(alerts).into())).unwrap();
                let ack: Value =
                    serde_json::from_str(socket.read().unwrap().to_text().unwrap()).unwrap();
                assert_eq!(ack["_tag"], "Ack");
            }
            let _ = socket.read();
        });
        let seen = std::cell::RefCell::new(Vec::new());
        let ended = watch_questions(
            &session,
            || seen.borrow().len() == 3,
            |alerts| seen.borrow_mut().push(alerts),
        );
        assert_eq!(ended, Ok(true));
        let alert = QuestionAlert {
            request_id: "r".into(),
            thread_id: "t".into(),
            thread_title: "Chat".into(),
            question: "Which day?".into(),
        };
        assert_eq!(seen.into_inner(), [vec![alert], vec![], vec![]]);
    }

    #[test]
    fn a_rejected_session_ends_it_and_an_old_server_is_an_error() {
        let signed_out = server(
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            |_| {},
        );
        assert_eq!(watch_questions(&signed_out, || false, |_| {}), Ok(false));
        let old = server(TICKET, |mut socket| {
            let _ = socket.read();
            let defect = json!({ "_tag": "Defect", "defect": "Unknown request tag" });
            let _ = socket.send(Message::Text(defect.to_string().into()));
            let _ = socket.read();
        });
        assert!(watch_questions(&old, || false, |_| {}).is_err());
    }
}
