//! T5's sign-in checks, the same as the Node server's `SessionStore.verifyWebSocketToken` and
//! `EnvironmentAuth.authenticateWebSocketUpgrade`:
//!
//! - A WebSocket ticket is `base64url(JSON claims).base64url(HMAC-SHA256)`, signed with the
//!   server's key in `<state>/secrets/server-signing-key.bin`. Claims: `{v: 1, kind: "websocket",
//!   sid, aud?, jkt?, iat, exp}` (milliseconds).
//! - The session it names must exist in `<state>/statev2.sqlite` (`auth_sessions`), not be
//!   expired and not be revoked.
//!
//! Everything fails closed. Not ported yet, so refused: tickets bound to a DPoP key (`jkt`), the
//! reusable dev session, and connections without a ticket (bearer and cookie credentials).

pub mod descriptor;
pub mod scopes;

use std::path::{Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::Sha256;

const SIGNING_SECRET_NAME: &str = "server-signing-key";
const REUSABLE_DEV_SESSION_PREFIX: &str = "dev-auth-";

/// A session that passed every check.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Session {
    pub session_id: String,
    pub subject: String,
    pub method: String,
    pub scopes: Vec<String>,
}

impl Session {
    pub fn has_scope(&self, scope: &str) -> bool {
        self.scopes.iter().any(|granted| granted == scope)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AuthError {
    MissingCredential,
    Malformed,
    BadSignature,
    TicketExpired,
    WrongAudience,
    UnknownSession,
    SessionExpired,
    SessionRevoked,
    /// A kind of credential the Rust server does not check yet; refused rather than trusted.
    NotPorted(&'static str),
    Internal(String),
}

impl AuthError {
    /// What the client is told; never includes the ticket or the key.
    pub fn diagnostic(&self) -> String {
        match self {
            Self::MissingCredential => "Sign in first: no WebSocket ticket was sent.".into(),
            Self::Malformed => "The WebSocket ticket is malformed.".into(),
            Self::BadSignature => "The WebSocket ticket's signature is invalid.".into(),
            Self::TicketExpired => "The WebSocket ticket has expired.".into(),
            Self::WrongAudience => "The WebSocket ticket was issued for another route.".into(),
            Self::UnknownSession => "The session is unknown.".into(),
            Self::SessionExpired => "The session has expired.".into(),
            Self::SessionRevoked => "The session was revoked.".into(),
            Self::NotPorted(what) => format!("{what} is not supported by T5's Rust server yet."),
            Self::Internal(_) => "The server could not check the sign-in.".into(),
        }
    }

    /// Internal faults are the server's; everything else is the client's credential.
    pub fn is_internal(&self) -> bool {
        matches!(self, Self::Internal(_))
    }
}

/// What a session may do with one RPC method, as the Node server's `RpcAuthorization` decides.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MethodAccess {
    Allowed,
    /// Missing this permission; [`authorization_error`] is the error the client expects.
    Denied(&'static str),
    /// The contract declares no permission for it, so nobody may call it.
    Undeclared,
    /// Its permission depends on the request; refused until that rule is ported.
    PayloadDependent,
}

fn lookup<T: Copy>(table: &[(&str, T)], key: &str) -> Option<T> {
    table
        .binary_search_by(|(name, _)| (*name).cmp(key))
        .ok()
        .map(|index| table[index].1)
}

impl Session {
    pub fn access(&self, method: &str) -> MethodAccess {
        if scopes::PAYLOAD_DEPENDENT.binary_search(&method).is_ok() {
            return MethodAccess::PayloadDependent;
        }
        let needed: &[&'static str] = match scopes::MULTI_SCOPE_METHODS
            .iter()
            .find(|(name, _)| *name == method)
        {
            Some((_, needed)) => needed,
            None => match scopes::RPC_REQUIRED_SCOPES
                .binary_search_by(|(name, _)| (*name).cmp(method))
            {
                Ok(index) => std::slice::from_ref(&scopes::RPC_REQUIRED_SCOPES[index].1),
                Err(_) => return MethodAccess::Undeclared,
            },
        };
        match needed.iter().find(|scope| !self.has_scope(scope)) {
            Some(missing) => MethodAccess::Denied(missing),
            None => MethodAccess::Allowed,
        }
    }
}

/// `EnvironmentAuthorizationError` for a missing permission, as `rpcAuthorizationError` builds it.
pub fn authorization_error(permission: &str) -> Value {
    let required_scope =
        lookup(scopes::REQUIRED_SCOPE_FOR_PERMISSION, permission).unwrap_or(permission);
    serde_json::json!({
        "_tag": "EnvironmentAuthorizationError",
        "message": format!("The authenticated token is missing required scope: {permission}."),
        "requiredScope": required_scope,
        "requiredPermission": permission,
    })
}

/// Checks credentials against one T5 state folder (`~/.t3-fork/userdata` for T5 Code).
pub struct Authenticator {
    key: Vec<u8>,
    database: PathBuf,
}

impl Authenticator {
    /// Reads the signing key. It is never created here: without the Node server's key there is
    /// nothing a ticket could be checked against, so the server refuses to start.
    pub fn open(state_dir: &Path) -> Result<Self, String> {
        let key_path = state_dir
            .join("secrets")
            .join(format!("{SIGNING_SECRET_NAME}.bin"));
        let key = std::fs::read(&key_path)
            .map_err(|error| format!("cannot read {}: {error}", key_path.display()))?;
        if key.is_empty() {
            return Err(format!("{} is empty", key_path.display()));
        }
        Ok(Self::new(key, state_dir.join("statev2.sqlite")))
    }

    pub fn new(key: Vec<u8>, database: PathBuf) -> Self {
        Self { key, database }
    }

    /// Checks a `wsTicket` for the given route (`"rpc"` for `/ws`), at `now_ms`.
    pub fn verify_websocket_ticket(
        &self,
        ticket: &str,
        route: &str,
        now_ms: i64,
    ) -> Result<Session, AuthError> {
        let ticket = ticket.trim();
        if ticket.is_empty() {
            return Err(AuthError::MissingCredential);
        }
        let (payload, signature) = ticket.split_once('.').ok_or(AuthError::Malformed)?;
        if payload.is_empty() || signature.is_empty() || signature.contains('.') {
            return Err(AuthError::Malformed);
        }
        let tag = URL_SAFE_NO_PAD
            .decode(signature)
            .map_err(|_| AuthError::BadSignature)?;
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.key)
            .map_err(|error| AuthError::Internal(error.to_string()))?;
        mac.update(payload.as_bytes());
        // Constant-time comparison.
        mac.verify_slice(&tag)
            .map_err(|_| AuthError::BadSignature)?;

        let claims: Value = URL_SAFE_NO_PAD
            .decode(payload)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .ok_or(AuthError::Malformed)?;
        if claims["v"] != 1 || claims["kind"] != "websocket" {
            return Err(AuthError::Malformed);
        }
        let session_id = claims["sid"].as_str().ok_or(AuthError::Malformed)?;
        let expires = claims["exp"].as_f64().ok_or(AuthError::Malformed)?;
        if session_id.starts_with(REUSABLE_DEV_SESSION_PREFIX) {
            return Err(AuthError::NotPorted("The reusable dev session"));
        }
        if expires <= now_ms as f64 {
            return Err(AuthError::TicketExpired);
        }
        if let Some(audience) = claims.get("aud").and_then(Value::as_str)
            && audience != route
        {
            return Err(AuthError::WrongAudience);
        }
        if claims.get("jkt").is_some() {
            return Err(AuthError::NotPorted("A DPoP-bound WebSocket ticket"));
        }
        self.live_session(session_id, now_ms)
    }

    fn live_session(&self, session_id: &str, now_ms: i64) -> Result<Session, AuthError> {
        let internal = |error: rusqlite::Error| AuthError::Internal(error.to_string());
        // Read-only: the Node server owns the database and its migrations.
        let connection = rusqlite::Connection::open_with_flags(
            &self.database,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(internal)?;
        connection
            .busy_timeout(std::time::Duration::from_secs(5))
            .map_err(internal)?;
        let row = connection.query_row(
            "SELECT subject, scopes, method, expires_at, revoked_at FROM auth_sessions WHERE session_id = ?1",
            [session_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            },
        );
        let (subject, scopes, method, expires_at, revoked_at) = match row {
            Ok(row) => row,
            Err(rusqlite::Error::QueryReturnedNoRows) => return Err(AuthError::UnknownSession),
            Err(error) => return Err(internal(error)),
        };
        let expires_at = parse_iso_millis(&expires_at)
            .ok_or_else(|| AuthError::Internal("unreadable expires_at".into()))?;
        if expires_at <= now_ms {
            return Err(AuthError::SessionExpired);
        }
        if revoked_at.is_some() {
            return Err(AuthError::SessionRevoked);
        }
        let scopes: Vec<String> = serde_json::from_str(&scopes)
            .map_err(|_| AuthError::Internal("unreadable scopes".into()))?;
        Ok(Session {
            session_id: session_id.to_owned(),
            subject,
            method,
            scopes,
        })
    }
}

/// Milliseconds since 1970 for `2026-12-05T09:30:00.000Z` (fraction optional), as Effect writes
/// `DateTimeUtcFromString`.
pub fn parse_iso_millis(text: &str) -> Option<i64> {
    let text = text.strip_suffix('Z')?;
    let (date, time) = text.split_once('T')?;
    let mut date_parts = date.splitn(3, '-').map(str::parse::<i64>);
    let (year, month, day) = (
        date_parts.next()?.ok()?,
        date_parts.next()?.ok()?,
        date_parts.next()?.ok()?,
    );
    let (clock, fraction) = time.split_once('.').unwrap_or((time, "0"));
    let mut clock_parts = clock.splitn(3, ':').map(str::parse::<i64>);
    let (hour, minute, second) = (
        clock_parts.next()?.ok()?,
        clock_parts.next()?.ok()?,
        clock_parts.next()?.ok()?,
    );
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let millis: i64 = format!("{fraction:0<3}")[..3].parse().ok()?;
    // Days since 1970-01-01 (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let year_of_era = y - era * 400;
    let mp = (month + 9) % 12;
    let day_of_year = (153 * mp + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;
    Some(((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000 + millis)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: i64 = 1_796_000_000_000;

    fn sign(key: &[u8], claims: &Value) -> String {
        let payload = URL_SAFE_NO_PAD.encode(claims.to_string());
        let mut mac = Hmac::<Sha256>::new_from_slice(key).unwrap();
        mac.update(payload.as_bytes());
        format!(
            "{payload}.{}",
            URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
        )
    }

    fn fixture(name: &str) -> (Authenticator, Vec<u8>) {
        let dir = std::env::temp_dir().join(format!("t5-auth-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let database = dir.join("statev2.sqlite");
        let connection = rusqlite::Connection::open(&database).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY, subject TEXT NOT NULL, scopes TEXT NOT NULL,
                   method TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT);
                 INSERT INTO auth_sessions VALUES ('live', 'desktop-bootstrap', '[\"orchestration:read\"]', 'browser-session-cookie', '2099-01-01T00:00:00.000Z', NULL);
                 INSERT INTO auth_sessions VALUES ('old', 'x', '[]', 'bearer-access-token', '2020-01-01T00:00:00.000Z', NULL);
                 INSERT INTO auth_sessions VALUES ('gone', 'x', '[]', 'bearer-access-token', '2099-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');",
            )
            .unwrap();
        let key = b"0123456789abcdef0123456789abcdef".to_vec();
        (Authenticator::new(key.clone(), database), key)
    }

    fn ticket(key: &[u8], sid: &str, extra: Value) -> String {
        let mut claims = json!({"v": 1, "kind": "websocket", "sid": sid, "iat": NOW - 1000, "exp": NOW + 60_000});
        claims
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        sign(key, &claims)
    }

    #[test]
    fn accepts_a_signed_ticket_for_a_live_session() {
        let (auth, key) = fixture("live");
        let session = auth
            .verify_websocket_ticket(&ticket(&key, "live", json!({"aud": "rpc"})), "rpc", NOW)
            .unwrap();
        assert_eq!(session.subject, "desktop-bootstrap");
        assert!(session.has_scope("orchestration:read"));
    }

    #[test]
    fn refuses_everything_else() {
        let (auth, key) = fixture("refuse");
        let check = |token: &str| auth.verify_websocket_ticket(token, "rpc", NOW).unwrap_err();
        assert_eq!(check(""), AuthError::MissingCredential);
        assert_eq!(check("nodot"), AuthError::Malformed);
        assert_eq!(
            check(&ticket(b"another key", "live", json!({}))),
            AuthError::BadSignature
        );
        let good = ticket(&key, "live", json!({}));
        let tampered = format!("{good}x");
        assert_eq!(check(&tampered), AuthError::BadSignature);
        assert_eq!(
            check(&ticket(&key, "live", json!({"exp": NOW}))),
            AuthError::TicketExpired
        );
        assert_eq!(
            check(&ticket(&key, "live", json!({"aud": "terminal"}))),
            AuthError::WrongAudience
        );
        assert!(matches!(
            check(&ticket(&key, "live", json!({"jkt": "k"}))),
            AuthError::NotPorted(_)
        ));
        assert!(matches!(
            check(&ticket(&key, "dev-auth-1", json!({}))),
            AuthError::NotPorted(_)
        ));
        assert_eq!(
            check(&ticket(&key, "nobody", json!({}))),
            AuthError::UnknownSession
        );
        assert_eq!(
            check(&ticket(&key, "old", json!({}))),
            AuthError::SessionExpired
        );
        assert_eq!(
            check(&ticket(&key, "gone", json!({}))),
            AuthError::SessionRevoked
        );
        assert_eq!(
            check(&sign(
                &key,
                &json!({"v": 1, "kind": "session", "sid": "live", "exp": NOW + 1})
            )),
            AuthError::Malformed
        );
    }

    fn session(scopes: &[&str]) -> Session {
        Session {
            session_id: "s".into(),
            subject: "x".into(),
            method: "bearer-access-token".into(),
            scopes: scopes.iter().map(|scope| (*scope).to_owned()).collect(),
        }
    }

    #[test]
    fn grants_methods_by_the_generated_scope_table() {
        let reader = session(&["orchestration:read"]);
        assert_eq!(reader.access("server.probe"), MethodAccess::Allowed);
        assert_eq!(reader.access("server.getSettings"), MethodAccess::Allowed);
        assert_eq!(
            reader.access("server.updateSettings"),
            MethodAccess::PayloadDependent
        );
        assert_eq!(
            reader.access("server.upsertKeybinding"),
            MethodAccess::Denied("settings:write")
        );
        assert_eq!(reader.access("no.such.method"), MethodAccess::Undeclared);
        assert_eq!(
            session(&["diagnostics:read"]).access("server.retryResourceTelemetry"),
            MethodAccess::Denied("environment:maintain"),
            "both permissions, in Node's order"
        );
        assert_eq!(
            session(&[]).access("server.probe"),
            MethodAccess::Denied("orchestration:read")
        );
    }

    #[test]
    fn the_generated_tables_are_sorted_for_binary_search() {
        assert!(
            scopes::RPC_REQUIRED_SCOPES
                .windows(2)
                .all(|pair| pair[0].0 < pair[1].0)
        );
        assert!(
            scopes::PAYLOAD_DEPENDENT
                .windows(2)
                .all(|pair| pair[0] < pair[1])
        );
        assert!(
            scopes::REQUIRED_SCOPE_FOR_PERMISSION
                .windows(2)
                .all(|pair| pair[0].0 < pair[1].0)
        );
    }

    #[test]
    fn denials_name_the_legacy_scope_for_old_clients() {
        assert_eq!(
            authorization_error("settings:write"),
            json!({
                "_tag": "EnvironmentAuthorizationError",
                "message": "The authenticated token is missing required scope: settings:write.",
                "requiredScope": "orchestration:operate",
                "requiredPermission": "settings:write",
            })
        );
    }

    #[test]
    fn parses_effect_iso_times() {
        assert_eq!(parse_iso_millis("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(
            parse_iso_millis("2026-12-05T09:30:00.250Z"),
            Some(1_796_463_000_250)
        );
        assert_eq!(
            parse_iso_millis("2000-02-29T00:00:00Z"),
            Some(951_782_400_000)
        );
        assert_eq!(parse_iso_millis("2026-13-01T00:00:00Z"), None);
        assert_eq!(parse_iso_millis("yesterday"), None);
    }
}
