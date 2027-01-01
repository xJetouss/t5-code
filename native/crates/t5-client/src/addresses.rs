//! The addresses one computer can be reached at (its Wi-Fi address, its Tailscale address, …) and
//! the pick of the one to use now. The session cookie only goes to an address that answers as the
//! paired computer: the same IP can belong to someone else's device in another network.

use std::sync::mpsc::{RecvTimeoutError, channel};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::Session;

const DEFAULT_PORT: &str = "3773";
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// How long an address further up may still answer once one further down did.
const GRACE: Duration = Duration::from_millis(700);

pub const UNREACHABLE: &str = "The computer can't be reached at any of its addresses.";
pub const OTHER_COMPUTER: &str = "Another computer answers at this address.";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Addresses {
    /// Who the paired computer is; None until it said so.
    pub environment_id: Option<String>,
    /// Origins (`http://host:port`), the preferred one first.
    pub list: Vec<String>,
}

impl Addresses {
    /// Saved form: the computer's id (or an empty line), then one address a line.
    pub fn to_text(&self) -> String {
        let mut text = self.environment_id.clone().unwrap_or_default();
        for origin in &self.list {
            text.push('\n');
            text.push_str(origin);
        }
        text.push('\n');
        text
    }

    pub fn from_text(text: &str) -> Self {
        let mut lines = text.lines().map(str::trim);
        Self {
            environment_id: lines.next().filter(|id| !id.is_empty()).map(str::to_owned),
            list: lines.filter(|line| !line.is_empty()).map(str::to_owned).collect(),
        }
    }

    /// The address among them that answers as the paired computer: the highest in the list, but
    /// `avoid` (where the connection just broke) only when no other does. All are asked at once.
    pub fn reach(&self, session: &Session, avoid: Option<&str>) -> Result<Session, String> {
        let mut list = self.list.clone();
        if list.is_empty() {
            list.push(session.origin.clone());
        }
        // Nothing to pick from: connecting says best what is wrong.
        if list.len() == 1 && list[0] == session.origin {
            return Ok(session.clone());
        }
        list.sort_by_key(|origin| Some(origin.as_str()) == avoid);
        let (sender, answers) = channel();
        for (index, origin) in list.iter().enumerate() {
            let (sender, origin, session) = (sender.clone(), origin.clone(), session.clone());
            let expected = self.environment_id.clone();
            std::thread::spawn(move || {
                let _ = sender.send((index, check(&session, &origin, expected.as_deref())));
            });
        }
        drop(sender);
        let mut waiting: Vec<usize> = (0..list.len()).collect();
        let mut best: Option<usize> = None;
        let mut stranger = false;
        let mut deadline = Instant::now() + PROBE_TIMEOUT + GRACE;
        loop {
            if let Some(best) = best
                && waiting.iter().all(|index| *index > best)
            {
                break;
            }
            match answers.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok((index, result)) => {
                    waiting.retain(|other| *other != index);
                    match result {
                        Ok(()) => {
                            if best.is_none() {
                                deadline = deadline.min(Instant::now() + GRACE);
                            }
                            best = Some(best.map_or(index, |best| best.min(index)));
                        }
                        Err(reason) => stranger |= reason == OTHER_COMPUTER,
                    }
                }
                Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break,
            }
        }
        match best {
            Some(index) => Ok(Session { origin: list.swap_remove(index), cookie: session.cookie.clone() }),
            None if stranger => Err(OTHER_COMPUTER.into()),
            None => Err(UNREACHABLE.into()),
        }
    }
}

/// Whether the paired computer answers at `origin`. Without a known id the address the phone
/// was paired at counts as right; another one has to accept the session.
pub fn check(session: &Session, origin: &str, expected: Option<&str>) -> Result<(), String> {
    let id = environment_id(origin)?;
    match expected {
        Some(expected) if expected == id => Ok(()),
        Some(_) => Err(OTHER_COMPUTER.into()),
        None if origin == session.origin => Ok(()),
        None => {
            let there = Session { origin: origin.to_owned(), cookie: session.cookie.clone() };
            there.ticket().map(drop).map_err(|error| error.unwrap_or_else(|| OTHER_COMPUTER.into()))
        }
    }
}

/// Which computer answers at `origin`; needs no sign-in.
pub fn environment_id(origin: &str) -> Result<String, String> {
    let unreachable = |_| UNREACHABLE.to_owned();
    // No redirects: a Wi-Fi's sign-in page answers for every address.
    let agent = ureq::AgentBuilder::new().redirects(0).timeout(PROBE_TIMEOUT).build();
    let text = agent
        .get(&format!("{origin}/.well-known/t3/environment"))
        .call()
        .map_err(|error| match error {
            ureq::Error::Status(..) => OTHER_COMPUTER.to_owned(),
            ureq::Error::Transport(_) => UNREACHABLE.to_owned(),
        })?
        .into_string()
        .map_err(unreachable)?;
    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|value| value["environmentId"].as_str().map(str::to_owned))
        .ok_or_else(|| OTHER_COMPUTER.to_owned())
}

/// What the user typed (`100.64.1.2`, `pc.tail1.ts.net:3773`, `https://…`) as an origin. Without a
/// port it gets the one of `like`, an address that is known.
pub fn parse_address(input: &str, like: Option<&str>) -> Option<String> {
    let input = input.trim();
    let (scheme, rest) = match input.split_once("://") {
        Some((scheme, rest)) => (scheme.to_ascii_lowercase(), rest),
        None => ("http".to_owned(), input),
    };
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?.to_ascii_lowercase();
    let (host, port) = if let Ok(ip) = authority.parse::<std::net::Ipv6Addr>() {
        (format!("[{ip}]"), None)
    } else if let Some(rest) = authority.strip_prefix('[') {
        let (ip, after) = rest.split_once(']')?;
        let ip = ip.parse::<std::net::Ipv6Addr>().ok()?;
        let port = if after.is_empty() { None } else { Some(after.strip_prefix(':')?) };
        (format!("[{ip}]"), port.map(str::to_owned))
    } else {
        let (host, port) = match authority.split_once(':') {
            Some((host, port)) => (host, Some(port.to_owned())),
            None => (authority.as_str(), None),
        };
        let numeric = host.chars().all(|ch| ch.is_ascii_digit() || ch == '.');
        let valid = if numeric {
            host.parse::<std::net::Ipv4Addr>().is_ok()
        } else {
            host.split('.').all(|label| {
                !label.is_empty()
                    && label.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
            })
        };
        if !valid {
            return None;
        }
        (host.to_owned(), port)
    };
    let port = match port {
        Some(port) => Some(port.parse::<u16>().ok().filter(|port| *port > 0)?.to_string()),
        None if scheme == "https" => None,
        None => Some(like.and_then(port_of).unwrap_or(DEFAULT_PORT).to_owned()),
    };
    Some(match port {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    })
}

fn port_of(origin: &str) -> Option<&str> {
    let (_, port) = origin.strip_prefix("http://")?.rsplit_once(':')?;
    port.parse::<u16>().is_ok().then_some(port)
}

/// Whether an origin is in a Tailscale network: its address ranges, or a MagicDNS name.
pub fn is_tailscale(origin: &str) -> bool {
    let authority = origin.split_once("://").map_or(origin, |(_, rest)| rest);
    if let Some(ip) = authority.strip_prefix('[') {
        return ip.starts_with("fd7a:115c:a1e0:");
    }
    let host = authority.split(':').next().unwrap_or_default();
    match host.parse::<std::net::Ipv4Addr>() {
        Ok(ip) => ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1]),
        Err(_) => host.ends_with(".ts.net"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// A computer that says it is `id`; the flag tells whether it was shown a cookie.
    fn computer(id: &'static str, delay: Duration) -> (String, Arc<AtomicBool>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let saw_cookie = Arc::new(AtomicBool::new(false));
        let saw = saw_cookie.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut buffer = [0; 4096];
                let read = stream.read(&mut buffer).unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..read]).to_lowercase();
                saw.fetch_or(request.contains("cookie:"), Ordering::SeqCst);
                std::thread::sleep(delay);
                let body = format!("{{\"environmentId\":\"{id}\",\"ticket\":\"t\"}}");
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        (origin, saw_cookie)
    }

    /// An address nothing listens at.
    fn nobody() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        format!("http://{}", listener.local_addr().unwrap())
    }

    fn session(origin: &str) -> Session {
        Session { origin: origin.into(), cookie: "a=b".into() }
    }

    fn known(list: &[&String]) -> Addresses {
        Addresses {
            environment_id: Some("mine".into()),
            list: list.iter().map(|origin| (*origin).clone()).collect(),
        }
    }

    #[test]
    fn the_second_address_takes_over_when_the_first_is_gone() {
        let (gone, (second, _)) = (nobody(), computer("mine", Duration::ZERO));
        let reached = known(&[&gone, &second]).reach(&session(&gone), None).unwrap();
        assert_eq!((reached.origin, reached.cookie), (second, "a=b".into()));
        let nowhere = known(&[&gone, &nobody()]).reach(&session(&gone), None);
        assert_eq!(nowhere, Err(UNREACHABLE.into()));
    }

    #[test]
    fn the_first_address_wins_even_a_little_later_unless_it_just_broke() {
        let (first, _) = computer("mine", Duration::from_millis(200));
        let (second, _) = computer("mine", Duration::ZERO);
        let both = known(&[&first, &second]);
        assert_eq!(both.reach(&session(&second), None).unwrap().origin, first);
        assert_eq!(both.reach(&session(&first), Some(&first)).unwrap().origin, second);
    }

    #[test]
    fn another_computer_is_left_out_and_never_sees_the_cookie() {
        let (stranger, saw_cookie) = computer("other", Duration::ZERO);
        let (mine, _) = computer("mine", Duration::ZERO);
        assert_eq!(known(&[&stranger, &mine]).reach(&session(&stranger), None).unwrap().origin, mine);
        assert_eq!(known(&[&stranger, &nobody()]).reach(&session(&stranger), None), Err(OTHER_COMPUTER.into()));
        assert!(!saw_cookie.load(Ordering::SeqCst));
    }

    #[test]
    fn typed_addresses_become_origins() {
        let like = Some("http://192.168.1.20:3774");
        for (typed, origin) in [
            (" 100.64.1.2 ", "http://100.64.1.2:3774"),
            ("100.64.1.2:4000", "http://100.64.1.2:4000"),
            ("PC.Tail1.ts.net", "http://pc.tail1.ts.net:3774"),
            ("https://pc.tail1.ts.net/", "https://pc.tail1.ts.net"),
            ("http://10.0.0.5:3773/pair#token=x", "http://10.0.0.5:3773"),
            ("fd7a:115c:a1e0::1", "http://[fd7a:115c:a1e0::1]:3774"),
            ("[fd7a:115c:a1e0::1]:80", "http://[fd7a:115c:a1e0::1]:80"),
        ] {
            assert_eq!(parse_address(typed, like).as_deref(), Some(origin), "{typed}");
        }
        assert_eq!(parse_address("pc", Some("https://pc.ts.net")).as_deref(), Some("http://pc:3773"));
        for typed in ["", "300.1.1.1", "192.168.1", "a b", "ftp://x", "user@host", "x:0", "x:99999", "a..b", ":80"] {
            assert_eq!(parse_address(typed, like), None, "{typed}");
        }
    }

    #[test]
    fn tells_tailscale_addresses() {
        for origin in ["http://100.64.0.1:1", "http://100.127.9.9:1", "https://a.b.ts.net", "http://[fd7a:115c:a1e0::1]:1"] {
            assert!(is_tailscale(origin), "{origin}");
        }
        for origin in ["http://100.128.0.1:1", "http://192.168.1.2:1", "http://ts.net.example:1"] {
            assert!(!is_tailscale(origin), "{origin}");
        }
    }

    #[test]
    fn keeps_what_was_saved() {
        let mut addresses = known(&[&"http://a:1".into(), &"http://b:2".into()]);
        assert_eq!(Addresses::from_text(&addresses.to_text()), addresses);
        addresses.environment_id = None;
        assert_eq!(Addresses::from_text(&addresses.to_text()), addresses);
        assert_eq!(Addresses::from_text(""), Addresses::default());
    }
}
