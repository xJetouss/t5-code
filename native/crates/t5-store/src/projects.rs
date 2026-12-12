//! Project shells: `ProjectStoreV2.listShells` (`apps/server/src/orchestration-v2/ProjectStore.ts`)
//! and the repository identity `enrichProjectShells` adds (`ws.ts`).

use rusqlite::Connection;
use serde_json::{Map, Value, json};
use t5_schema::Schema;

use crate::ReadError;

const PROJECT_ROWS: &str = r#"
SELECT
  project_id, title, has_custom_title, workspace_root, default_model_selection_json,
  default_thread_env_mode, auto_pull, favicon_path, project_icon_json, scripts_json,
  tracked_folders_json, pinned_at, archived_at, created_at, updated_at, deleted_at
FROM projection_projects
WHERE deleted_at IS NULL
ORDER BY created_at ASC, project_id ASC
"#;

fn sql_value(row: &rusqlite::Row, index: usize) -> rusqlite::Result<Value> {
    use rusqlite::types::ValueRef;
    Ok(match row.get_ref(index)? {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(number) => json!(number),
        ValueRef::Real(number) => json!(number),
        ValueRef::Text(text) => Value::String(String::from_utf8_lossy(text).into_owned()),
        ValueRef::Blob(_) => Value::String("[blob]".into()),
    })
}

fn invalid(what: &str) -> ReadError {
    ReadError::Database(format!("a project row does not decode: {what}"))
}

/// `Schema.fromJsonString`: the column's text parsed as JSON.
fn from_json_string(value: Value, column: &str, nullable: bool) -> Result<Value, ReadError> {
    match value {
        Value::Null if nullable => Ok(Value::Null),
        Value::String(text) => serde_json::from_str(&text).map_err(|_| invalid(column)),
        _ => Err(invalid(column)),
    }
}

/// `Schema.BooleanFromBit`: exactly 0 or 1.
fn from_bit(value: &Value, column: &str) -> Result<Value, ReadError> {
    match value.as_f64() {
        Some(0.0) => Ok(Value::Bool(false)),
        Some(1.0) => Ok(Value::Bool(true)),
        _ => Err(invalid(column)),
    }
}

/// The `ProjectRow` a database row decodes to (`ProjectDbRow`).
fn decode_row(columns: Vec<Value>) -> Result<Value, ReadError> {
    let mut columns = columns.into_iter();
    let mut next = || columns.next().unwrap_or(Value::Null);
    let mut row = Map::new();
    row.insert("projectId".into(), next());
    row.insert("title".into(), next());
    row.insert(
        "hasCustomTitle".into(),
        from_bit(&next(), "has_custom_title")?,
    );
    row.insert("workspaceRoot".into(), next());
    row.insert(
        "defaultModelSelection".into(),
        from_json_string(next(), "default_model_selection_json", true)?,
    );
    row.insert("defaultThreadEnvMode".into(), next());
    row.insert("autoPull".into(), from_bit(&next(), "auto_pull")?);
    row.insert("faviconPath".into(), next());
    row.insert(
        "projectIcon".into(),
        from_json_string(next(), "project_icon_json", true)?,
    );
    row.insert(
        "scripts".into(),
        from_json_string(next(), "scripts_json", false)?,
    );
    row.insert(
        "trackedFolders".into(),
        from_json_string(next(), "tracked_folders_json", false)?,
    );
    for key in [
        "pinnedAt",
        "archivedAt",
        "createdAt",
        "updatedAt",
        "deletedAt",
    ] {
        row.insert(key.into(), next());
    }
    Schema::named("ProjectRow")
        .ok_or_else(|| invalid("no ProjectRow schema"))?
        .decode(&Value::Object(row))
        .map_err(|issue| invalid(&format!("{issue:?}")))
}

/// `toShell`, with `repositoryIdentity` as `enrichProjectShells` sets it.
fn to_shell(row: &Value, repository_identity: Value) -> Value {
    let mut shell = Map::new();
    shell.insert("id".into(), row["projectId"].clone());
    for key in ["title", "hasCustomTitle", "workspaceRoot"] {
        shell.insert(key.into(), row[key].clone());
    }
    shell.insert("repositoryIdentity".into(), repository_identity);
    for key in [
        "defaultModelSelection",
        "defaultThreadEnvMode",
        "autoPull",
        "faviconPath",
        "projectIcon",
        "scripts",
        "trackedFolders",
        "pinnedAt",
        "archivedAt",
        "createdAt",
        "updatedAt",
    ] {
        shell.insert(key.into(), row[key].clone());
    }
    Value::Object(shell)
}

/// One live project (`ProjectStoreV2.getShell` before enrichment).
pub fn project_row(connection: &Connection, project_id: &str) -> Result<Option<Value>, ReadError> {
    let sql = PROJECT_ROWS.replace(
        "WHERE deleted_at IS NULL",
        "WHERE deleted_at IS NULL AND project_id = ?1",
    );
    let mut statement = connection.prepare(&sql)?;
    let mut rows = statement.query([project_id])?;
    match rows.next()? {
        None => Ok(None),
        Some(row) => {
            let columns = (0..16)
                .map(|index| sql_value(row, index))
                .collect::<Result<Vec<_>, _>>()?;
            decode_row(columns).map(Some)
        }
    }
}

/// The live projects, oldest first, decoded like `listShells` (without enrichment).
pub fn project_rows(connection: &Connection) -> Result<Vec<Value>, ReadError> {
    let mut statement = connection.prepare(PROJECT_ROWS)?;
    let rows = statement.query_map([], |row| {
        (0..16)
            .map(|index| sql_value(row, index))
            .collect::<Result<Vec<_>, _>>()
    })?;
    rows.map(|row| decode_row(row?)).collect()
}

/// A project shell with the repository identity it gets, encoded as `OrchestrationProjectShell`.
pub fn encode_project_shell(row: &Value, repository_identity: Value) -> Result<Value, ReadError> {
    Schema::named("ProjectShell")
        .ok_or_else(|| ReadError::Encode("no ProjectShell schema".into()))?
        .encode(&to_shell(row, repository_identity))
        .map_err(|issue| ReadError::Encode(format!("a project shell does not encode: {issue:?}")))
}

/// `enrichProjectShells`: encoded shells with the identities available now, and the roots whose
/// identity a finished lookup stands behind.
pub fn enrich_project_shells(rows: &[Value]) -> Result<(Vec<Value>, Vec<String>), ReadError> {
    let mut shells = Vec::with_capacity(rows.len());
    let mut resolved = Vec::new();
    for row in rows {
        let root = row["workspaceRoot"].as_str().unwrap_or_default();
        let available = crate::enrichment::get_available(root);
        if available.resolved {
            resolved.push(root.to_owned());
        }
        shells.push(encode_project_shell(row, available.repository_identity)?);
    }
    Ok((shells, resolved))
}
