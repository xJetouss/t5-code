//! T5's orchestration read side (`apps/server/src/orchestration-v2/ProjectionStore.ts`) over the
//! Node server's `statev2.sqlite`. Read-only: Node owns the database, its writes and migrations.

use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};

pub mod enrichment;
pub mod projects;
pub mod shell;
pub mod shell_sql;
pub mod shell_stream;
pub mod shell_wire;
use serde_json::{Map, Value, json};

/// The projection database of a state folder.
pub struct Store {
    database: PathBuf,
}

/// A read that failed.
#[derive(Debug)]
pub enum ReadError {
    /// The database could not answer: Node fails with `OrchestrationV2GetShellSnapshotError`.
    Database(String),
    /// A row the method's output schema cannot encode (a blank id): a defect in Node.
    Encode(String),
}

impl From<rusqlite::Error> for ReadError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error.to_string())
    }
}

/// An entity id (`TrimmedNonEmptyString`) as the output schema encodes it: trimmed, never blank.
pub(crate) fn encode_id(id: &str) -> Result<String, ReadError> {
    let trimmed = id.trim_matches(is_js_space);
    if trimmed.is_empty() {
        Err(ReadError::Encode(format!(
            "{id:?} is not a non-blank string"
        )))
    } else {
        Ok(trimmed.to_owned())
    }
}

/// A request Node's payload schema would reject.
#[derive(Debug, PartialEq, Eq)]
pub struct InvalidPayload(pub String);

/// JS `String.prototype.trim`'s whitespace.
pub(crate) fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}'..='\u{d}'
            | ' '
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

/// `OrchestrationV2GetThreadFamilyInput`: `{threadId, compactShell?, compactIds?}`.
pub struct FamilyInput {
    pub thread_id: String,
    pub compact_shell: bool,
    pub compact_ids: bool,
}

/// `{compactShell?, compactIds?}`, the opt-ins of a shell snapshot read.
pub struct CompactInput {
    pub compact_shell: bool,
    pub compact_ids: bool,
}

pub fn decode_compact_input(payload: &Value) -> Result<CompactInput, InvalidPayload> {
    if !payload.is_object() {
        return Err(InvalidPayload("the payload must be an object".into()));
    }
    let flag = |name: &str| match payload.get(name) {
        None => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(InvalidPayload(format!("{name} must be a boolean"))),
    };
    Ok(CompactInput {
        compact_shell: flag("compactShell")?,
        compact_ids: flag("compactIds")?,
    })
}

pub fn decode_family_input(payload: &Value) -> Result<FamilyInput, InvalidPayload> {
    let CompactInput {
        compact_shell,
        compact_ids,
    } = decode_compact_input(payload)?;
    let id = payload
        .get("threadId")
        .and_then(Value::as_str)
        .ok_or_else(|| InvalidPayload("threadId must be a string".into()))?
        .trim_matches(is_js_space);
    if id.is_empty() {
        return Err(InvalidPayload("threadId must not be blank".into()));
    }
    Ok(FamilyInput {
        thread_id: id.to_owned(),
        compact_shell,
        compact_ids,
    })
}

/// `{threadIds: Array<ThreadId>}`, ids trimmed and non-blank as `TrimmedNonEmptyString` decodes.
pub fn decode_thread_ids(payload: &Value) -> Result<Vec<String>, InvalidPayload> {
    let ids = payload
        .get("threadIds")
        .and_then(Value::as_array)
        .ok_or_else(|| InvalidPayload("threadIds must be an array".into()))?;
    ids.iter()
        .map(|id| {
            let id = id
                .as_str()
                .ok_or_else(|| InvalidPayload("a thread id must be a string".into()))?
                .trim_matches(is_js_space);
            if id.is_empty() {
                Err(InvalidPayload("a thread id must not be blank".into()))
            } else {
                Ok(id.to_owned())
            }
        })
        .collect()
}

/// `Object.fromEntries`: array-index keys first in ascending order, then the rest in order.
fn js_object(entries: Vec<(String, Value)>) -> Value {
    let index = |key: &str| -> Option<u32> {
        let value: u32 = key.parse().ok()?;
        (value != u32::MAX && value.to_string() == key).then_some(value)
    };
    let mut indexed: Vec<(u32, String, Value)> = Vec::new();
    let mut named = Map::new();
    for (key, value) in entries {
        match index(&key) {
            Some(position) => {
                indexed.retain(|(_, existing, _)| *existing != key);
                indexed.push((position, key, value));
            }
            None => {
                named.insert(key, value);
            }
        }
    }
    indexed.sort_by_key(|(position, _, _)| *position);
    let mut out: Map<String, Value> = indexed
        .into_iter()
        .map(|(_, key, value)| (key, value))
        .collect();
    out.extend(named);
    Value::Object(out)
}

impl Store {
    pub fn new(state_dir: &Path) -> Self {
        Self {
            database: state_dir.join("statev2.sqlite"),
        }
    }

    fn connect(&self) -> Result<Connection, ReadError> {
        let connection = Connection::open_with_flags(
            &self.database,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        connection.busy_timeout(Duration::from_secs(5))?;
        Ok(connection)
    }

    /// Rows of the live (not deleted) threads among `ids`, in SQLite's order.
    fn live_threads<T>(
        &self,
        columns: &str,
        ids: &[String],
        row: impl Fn(&rusqlite::Row) -> rusqlite::Result<T>,
    ) -> Result<Vec<T>, ReadError> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let connection = self.connect()?;
        let placeholders = vec!["?"; ids.len()].join(", ");
        let mut statement = connection.prepare(&format!(
            "SELECT {columns} FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL AND thread_id IN ({placeholders})"
        ))?;
        let rows = statement.query_map(rusqlite::params_from_iter(ids), row)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// `getThreadFamily`: the active threads that share the thread's root, read with the
    /// application sequence in one transaction (`readOmittableShellRows`).
    pub fn thread_family(&self, input: &FamilyInput) -> Result<Value, ReadError> {
        let thread_id = input.thread_id.as_str();
        let mut connection = self.connect()?;
        let transaction = connection.transaction()?;
        let snapshot = shell::read_shell_snapshot(
            &transaction,
            &shell_sql::ShellOptions {
                location: Some(shell_sql::Location::Active),
                family_of: Some(thread_id.to_owned()),
                ..shell_sql::ShellOptions::default()
            },
        )?;
        let sequence: Option<i64> =
            transaction.query_row(shell_sql::APPLICATION_SEQUENCE, [], |row| row.get(0))?;
        transaction.commit()?;
        let threads = snapshot
            .threads
            .iter()
            .chain(&snapshot.archived_threads)
            .map(shell::encode_shell)
            .collect::<Result<Vec<_>, _>>()?;
        let mut family = Map::new();
        family.insert("snapshotSequence".into(), json!(sequence.unwrap_or(0)));
        family.insert("threads".into(), Value::Array(threads));
        Ok(Value::Object(shell_wire::compact_snapshot(
            family,
            &["threads"],
            input.compact_shell,
            input.compact_ids,
        )))
    }

    /// `getArchivedShellSnapshot`: the live projects with their repository identities and the
    /// archived threads, read with the application sequence in one transaction.
    pub fn archived_shell_snapshot(&self, input: &CompactInput) -> Result<Value, ReadError> {
        let mut connection = self.connect()?;
        let transaction = connection.transaction()?;
        let snapshot = shell::read_shell_snapshot(
            &transaction,
            &shell_sql::ShellOptions {
                location: Some(shell_sql::Location::Archive),
                ..shell_sql::ShellOptions::default()
            },
        );
        // Node decodes the thread rows after the transaction, so a project row that does not
        // decode fails the read first.
        let projects = projects::project_rows(&transaction)?;
        let snapshot = snapshot?;
        let sequence: Option<i64> =
            transaction.query_row(shell_sql::APPLICATION_SEQUENCE, [], |row| row.get(0))?;
        transaction.commit()?;
        let (projects, _) = projects::enrich_project_shells(&projects)?;
        let threads = snapshot
            .archived_threads
            .iter()
            .map(shell::encode_shell)
            .collect::<Result<Vec<_>, _>>()?;
        let mut out = Map::new();
        out.insert(
            "schemaVersion".into(),
            json!(shell::PROJECTION_SCHEMA_VERSION),
        );
        out.insert("snapshotSequence".into(), json!(sequence.unwrap_or(0)));
        out.insert("projects".into(), Value::Array(projects));
        out.insert("threads".into(), Value::Array(threads));
        Ok(Value::Object(shell_wire::compact_snapshot(
            out,
            &["projects", "threads"],
            input.compact_shell,
            input.compact_ids,
        )))
    }

    /// `subscribeShell` for a subscriber without `afterSequence`: the stream and its first items.
    pub fn open_shell_stream(
        &self,
        input: shell_stream::SubscribeInput,
    ) -> Result<(shell_stream::ShellStream, Vec<Value>), shell_stream::StreamError> {
        let connection = self.connect().map_err(|_| {
            shell_stream::StreamError::Failed("Failed to prepare the application shell stream")
        })?;
        shell_stream::ShellStream::open(connection, input)
    }

    /// `getThreadTitles`: `{threadId: title}` for the threads that exist, archived ones included.
    pub fn thread_titles(&self, ids: &[String]) -> Result<Value, ReadError> {
        let rows = self.live_threads("thread_id, title", ids, |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        let entries = rows
            .into_iter()
            .map(|(id, title)| Ok((encode_id(&id)?, json!(title))))
            .collect::<Result<_, ReadError>>()?;
        Ok(js_object(entries))
    }

    /// `getThreadLinkMetadata`: `{threadId: {title, projectId}}`.
    pub fn thread_link_metadata(&self, ids: &[String]) -> Result<Value, ReadError> {
        let rows = self.live_threads("thread_id, title, project_id", ids, |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        let entries = rows
            .into_iter()
            .map(|(id, title, project)| {
                let project = project.as_deref().map(encode_id).transpose()?;
                Ok((
                    encode_id(&id)?,
                    json!({ "title": title, "projectId": project }),
                ))
            })
            .collect::<Result<_, ReadError>>()?;
        Ok(js_object(entries))
    }
}

/// `trimTrailingPathSeparators` of `packages/shared/src/path.ts`.
fn trim_trailing_separators(value: &str) -> String {
    let bytes = value.as_bytes();
    let drive = |b: &[u8]| b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':';
    let is_root = value == "/"
        || value == "\\"
        || (bytes.len() == 3 && drive(bytes) && (bytes[2] == b'/' || bytes[2] == b'\\'));
    if value.is_empty() || is_root {
        return value.to_owned();
    }
    let trimmed = if value.starts_with('/') {
        value.trim_end_matches('/')
    } else {
        value.trim_end_matches(['/', '\\'])
    };
    if trimmed.is_empty() {
        return value.to_owned();
    }
    if trimmed.len() == 2 && drive(trimmed.as_bytes()) {
        format!("{trimmed}\\")
    } else {
        trimmed.to_owned()
    }
}

/// `normalizeProjectPathForComparison`: Windows paths compare with `\\` and in lower case.
pub fn normalize_path_for_comparison(value: &str) -> String {
    let normalized = trim_trailing_separators(value.trim_matches(is_js_space));
    let bytes = normalized.as_bytes();
    let windows_drive = bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || bytes[2] == b'/' || bytes[2] == b'\\');
    if windows_drive || normalized.starts_with("\\\\") {
        normalized.replace('/', "\\").to_lowercase()
    } else {
        normalized
    }
}

/// `{worktreePath: TrimmedNonEmptyString}`.
pub fn decode_worktree_path(payload: &Value) -> Result<String, InvalidPayload> {
    let path = payload
        .get("worktreePath")
        .and_then(Value::as_str)
        .ok_or_else(|| InvalidPayload("worktreePath must be a string".into()))?
        .trim_matches(is_js_space);
    if path.is_empty() {
        return Err(InvalidPayload("worktreePath must not be blank".into()));
    }
    Ok(path.to_owned())
}

impl Store {
    /// `getWorktreeThreadIds`: the live threads whose checkout is `worktree_path`, active ones
    /// first, each group by `updated_at` then id, as `readShellSnapshot({worktreePath})` lists them.
    /// Trusts the payloads Node wrote: Node fails the read when one no longer decodes.
    pub fn worktree_thread_ids(&self, worktree_path: &str) -> Result<Value, ReadError> {
        let connection = self.connect()?;
        // The same ASCII-only prefilter as Node's query; the exact comparison follows.
        let mut statement = connection.prepare(
            "SELECT t.thread_id, json_extract(t.payload_json, '$.worktreePath'),
               json_extract(t.payload_json, '$.archivedAt') IS NOT NULL
             FROM orchestration_v2_projection_threads t
             WHERE t.deleted_at IS NULL
               AND CASE WHEN json_valid(t.payload_json)
                 THEN lower(rtrim(replace(trim(json_extract(t.payload_json, '$.worktreePath')), '\\', '/'), '/'))
               END = lower(rtrim(replace(trim(?1), '\\', '/'), '/'))
             ORDER BY t.updated_at ASC, t.thread_id ASC",
        )?;
        let rows = statement
            .query_map([worktree_path], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, bool>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let key = normalize_path_for_comparison(worktree_path);
        let mut active = Vec::new();
        let mut archived = Vec::new();
        for (id, path, is_archived) in rows {
            if path.is_none_or(|path| normalize_path_for_comparison(&path) != key) {
                continue;
            }
            let id = json!(encode_id(&id)?);
            if is_archived {
                archived.push(id)
            } else {
                active.push(id)
            }
        }
        active.extend(archived);
        Ok(json!({ "threadIds": active }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thread_ids_decode_like_trimmed_non_empty_strings() {
        assert_eq!(
            decode_thread_ids(&json!({"threadIds": [" a ", "b"]})),
            Ok(vec!["a".into(), "b".into()])
        );
        assert!(decode_thread_ids(&json!({"threadIds": ["  "]})).is_err());
        assert!(decode_thread_ids(&json!({"threadIds": [1]})).is_err());
        assert!(decode_thread_ids(&json!({})).is_err());
    }

    #[test]
    fn integer_keys_come_first() {
        let object = js_object(vec![
            ("b".into(), json!(1)),
            ("2".into(), json!(2)),
            ("1".into(), json!(3)),
        ]);
        assert_eq!(
            object.as_object().unwrap().keys().collect::<Vec<_>>(),
            ["1", "2", "b"]
        );
    }
}
