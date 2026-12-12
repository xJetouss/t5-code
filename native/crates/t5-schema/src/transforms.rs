//! The transformations in `packages/contracts` that run code, ported by name. `gen-schema.ts`
//! names each one and refuses to export a schema with a transformation that is not listed here.
//! `decode` maps the `from` side's value to the `to` side's wire form; `encode` maps it back.

use serde_json::{Map, Value};

/// JavaScript's `String.prototype.trim` whitespace: Unicode spaces, line terminators and the BOM.
fn js_space(c: char) -> bool {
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

fn ascii_space(c: char) -> bool {
    matches!(c, ' ' | '\u{9}'..='\u{d}')
}

fn trim_with(value: Value, space: fn(char) -> bool) -> Value {
    match value {
        Value::String(text) => Value::String(text.trim_matches(space).to_owned()),
        other => other,
    }
}

/// Milliseconds through Effect's `Duration.millis` and `Duration.toMillis`: a fraction becomes
/// whole nanoseconds (ties away from zero). `None` where Effect throws (a fraction too large).
fn duration_millis(value: Value) -> Option<Value> {
    let Some(millis) = value.as_f64() else {
        return Some(value);
    };
    if millis == 0.0 || millis.fract() == 0.0 {
        return Some(if millis == 0.0 { Value::from(0) } else { value });
    }
    let nanos = (millis * 1_000_000.0).abs().round() * millis.signum();
    if !nanos.is_finite() {
        return None;
    }
    let back = if nanos == 0.0 {
        0.0
    } else {
        nanos / 1_000_000.0
    };
    Some(serde_json::Number::from_f64(back).map_or(Value::Null, Value::Number))
}

/// `from` value to `to` wire value. `None` for a name this crate does not know.
/// `trimUnescapedCliArgEdges`: trimmed at both edges, but a trailing backslash-escaped space
/// stays part of the last argument.
fn cli_args(value: Value) -> Value {
    match value {
        Value::String(text) => {
            let start = text.trim_start_matches(js_space);
            let trimmed = start.trim_end_matches(js_space);
            let kept = if trimmed.len() < start.len() && trimmed.ends_with('\\') {
                let next = start[trimmed.len()..]
                    .chars()
                    .next()
                    .map_or(0, char::len_utf8);
                &start[..trimmed.len() + next]
            } else {
                trimmed
            };
            Value::String(kept.to_owned())
        }
        other => other,
    }
}

pub fn decode(name: &str, value: Value) -> Option<Value> {
    if name == "dateTimeUtc" {
        return value.as_str().and_then(iso_date).map(Value::String);
    }
    if let Some(pair) = name.strip_prefix("literal:") {
        let pair: Value = serde_json::from_str(pair).ok()?;
        return Some(pair[1].clone());
    }
    // `kindUnionWithFallback`: a kind it does not know becomes a known member.
    if let Some(rest) = name.strip_prefix("kindFallback:") {
        let (variant, known) = rest.split_once(':')?;
        if let Some(kind) = value.get("kind").and_then(Value::as_str)
            && known.split(',').any(|known| known == kind)
        {
            return None;
        }
        let mut out = Map::new();
        if variant == "pendingTask" {
            for key in ["taskId", "description", "parentTaskId"] {
                if let Some(field) = value.get(key) {
                    out.insert(key.into(), field.clone());
                }
            }
        }
        out.insert("kind".into(), "background_task".into());
        return Some(Value::Object(out));
    }
    // `ForwardCompatibleUnion`'s catch-all member: a kind the others do not know, kept as a mark
    // that `receivedProjectIcon` turns into no icon.
    if let Some(known) = name.strip_prefix("unknownMember:kind:") {
        let kind = value.get("kind").and_then(Value::as_str)?;
        if known.split(',').any(|known| known == kind) {
            return None;
        }
        return Some(serde_json::json!({ UNKNOWN_MEMBER: kind }));
    }
    // `makeBinaryPathSetting(fallback)`: an empty path means the fallback.
    if let Some(fallback) = name.strip_prefix("orFallback:") {
        return Some(match value {
            Value::String(text) if text.is_empty() => Value::String(fallback.to_owned()),
            other => other,
        });
    }
    Some(match name {
        "cliArgs" => cli_args(value),
        "trim" => trim_with(value, js_space),
        "trimAscii" => trim_with(value, ascii_space),
        "durationMillis" => duration_millis(value)?,
        "keepStrings" => match value {
            Value::Array(items) => {
                Value::Array(items.into_iter().filter(Value::is_string).collect())
            }
            other => other,
        },
        "legacyWritingStyle" => {
            let text = value.as_str().unwrap_or_default();
            let mode = if text.is_empty() {
                "repo_conventions"
            } else {
                "custom"
            };
            serde_json::json!({
                "mode": mode,
                "customInstructions": text,
                "followChangeRequestTemplates": true,
            })
        }
        "modelSelection" => {
            let raw = value.as_object().cloned().unwrap_or_default();
            let mut out = Map::new();
            let instance_id = match raw.get("instanceId") {
                Some(id) => Some(id.clone()),
                None => raw
                    .get("provider")
                    .filter(|provider| provider.is_string())
                    .cloned(),
            };
            if let Some(id) = instance_id {
                out.insert("instanceId".into(), id);
            }
            if let Some(model) = raw.get("model") {
                out.insert("model".into(), model.clone());
            }
            if let Some(options) = raw.get("options").filter(|options| !options.is_null()) {
                out.insert("options".into(), options.clone());
            }
            Value::Object(out)
        }
        "legacyOptionSelections" => {
            let record = value.as_object().cloned().unwrap_or_default();
            let mut entries = Vec::new();
            for (key, raw) in record {
                let id = key.trim_matches(js_space);
                if id.is_empty() {
                    continue;
                }
                match raw {
                    Value::String(text) => {
                        let trimmed = text.trim_matches(js_space);
                        if !trimmed.is_empty() {
                            entries.push(serde_json::json!({ "id": id, "value": trimmed }));
                        }
                    }
                    Value::Bool(flag) => {
                        entries.push(serde_json::json!({ "id": id, "value": flag }))
                    }
                    _ => {}
                }
            }
            Value::Array(entries)
        }
        "contextRecords" => value,
        "legacyMonogram" => from_legacy_monogram(value),
        "receivedProjectIcon" => {
            if value.get(UNKNOWN_MEMBER).is_some() {
                Value::Null
            } else {
                from_legacy_monogram(value)
            }
        }
        "legacySubagentSource" => {
            let mut out = Map::new();
            out.insert("kind".into(), "subagent".into());
            if let Some(child) = value.get("childThreadId") {
                out.insert("childThreadId".into(), child.clone());
            }
            Value::Object(out)
        }
        "environmentVariable" => {
            let mut variable = value.as_object().cloned().unwrap_or_default();
            if let Some(secret) = variable.remove("secret") {
                variable.insert("value".into(), secret);
                variable.insert("sensitive".into(), Value::Bool(true));
            }
            Value::Object(variable)
        }
        _ => return None,
    })
}

/// `to` wire value back to the `from` side's wire form; `None` where Effect forbids encoding.
pub fn encode(name: &str, value: Value) -> Option<Value> {
    if name.starts_with("orFallback:") || name == "dateTimeUtc" || name == "contextRecords" {
        return Some(value);
    }
    // Unknown kinds only decode; the known member they became encodes.
    if name.starts_with("kindFallback:") || name.starts_with("unknownMember:") {
        return None;
    }
    if let Some(pair) = name.strip_prefix("literal:") {
        let pair: Value = serde_json::from_str(pair).ok()?;
        return Some(pair[0].clone());
    }
    Some(match name {
        "legacySubagentSource" => {
            let mut out = Map::new();
            out.insert("kind".into(), "background_task".into());
            out.insert("work".into(), "subagent".into());
            if let Some(child) = value.get("childThreadId") {
                out.insert("childThreadId".into(), child.clone());
            }
            Value::Object(out)
        }
        "cliArgs" => cli_args(value),
        "trim" => trim_with(value, js_space),
        "trimAscii" => trim_with(value, ascii_space),
        "legacyWritingStyle" => value
            .get("customInstructions")
            .cloned()
            .unwrap_or(Value::String(String::new())),
        "modelSelection" => {
            let mut out = Map::new();
            for key in ["instanceId", "model", "options"] {
                if let Some(field) = value.get(key) {
                    out.insert(key.into(), field.clone());
                }
            }
            Value::Object(out)
        }
        "legacyOptionSelections" => {
            let mut out = Map::new();
            for selection in value.as_array().into_iter().flatten() {
                if let (Some(id), Some(field)) = (selection["id"].as_str(), selection.get("value"))
                {
                    out.insert(id.to_owned(), field.clone());
                }
            }
            Value::Object(out)
        }
        "environmentVariable" => {
            let mut variable = value.as_object().cloned().unwrap_or_default();
            if let Some(secret) = variable
                .get("value")
                .filter(|field| !field.is_string())
                .cloned()
            {
                variable.insert("value".into(), Value::String(String::new()));
                variable.insert("secret".into(), secret);
            }
            Value::Object(variable)
        }
        _ => value,
    })
}

/// The decoded form of an unknown union member (`UnknownUnionMember`).
const UNKNOWN_MEMBER: &str = "$unknownUnionMember";

/// `fromLegacyMonogram`: a lucide icon with monogram text is a monogram icon.
fn from_legacy_monogram(icon: Value) -> Value {
    if icon.get("kind").and_then(Value::as_str) != Some("lucide") {
        return icon;
    }
    let text = icon
        .get("monogramText")
        .filter(|text| !text.is_null())
        .or_else(|| icon.get("monogram").filter(|text| !text.is_null()))
        .cloned();
    let mut out = Map::new();
    match text {
        None => {
            out.insert("kind".into(), "lucide".into());
            out.insert(
                "name".into(),
                icon.get("name").cloned().unwrap_or(Value::Null),
            );
        }
        Some(text) => {
            out.insert("kind".into(), "monogram".into());
            out.insert("text".into(), text);
        }
    }
    out.insert(
        "color".into(),
        icon.get("color").cloned().unwrap_or(Value::Null),
    );
    Value::Object(out)
}

/// A check that runs on the decoded value: why it fails, if it does.
pub fn check(name: &str, value: &Value) -> Option<String> {
    if name == "contextRecords" {
        let records = value.as_array()?;
        let mut seen = std::collections::HashSet::new();
        // `new Set(records.map((record) => record.contextId))`: a missing id counts once.
        for record in records {
            let id = record
                .get("contextId")
                .map_or_else(|| "undefined".to_owned(), Value::to_string);
            if !seen.insert(id) {
                return Some("context records need distinct contextIds".into());
            }
        }
    }
    None
}

/// JavaScript's `Date` range: 8.64e15 milliseconds either side of 1970.
const MAX_EPOCH_MILLIS: i64 = 8_640_000_000_000_000;

fn digits(text: &str, count: usize) -> Option<i64> {
    (text.len() == count && text.bytes().all(|b| b.is_ascii_digit()))
        .then(|| text.parse().ok())
        .flatten()
}

/// Days from 1970-01-01 to the given civil date (proleptic Gregorian), month 1..=12.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let month_index = (month + 9) % 12;
    let day_of_year = (153 * month_index + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let days = days + 719_468;
    let era = days.div_euclid(146_097);
    let day_of_era = days - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

/// `Date.prototype.toISOString`.
pub fn iso_string(millis: i64) -> String {
    let days = millis.div_euclid(86_400_000);
    let in_day = millis.rem_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year < 0 {
        format!("-{:06}", -year)
    } else {
        format!("+{year:06}")
    };
    format!(
        "{year}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        in_day / 3_600_000,
        in_day / 60_000 % 60,
        in_day / 1000 % 60,
        in_day % 1000
    )
}

/// Effect's `DateTime.make` on a string, then `formatIso`: the ECMAScript date-time format (and
/// what V8 also takes in it: `t`/`z` in lower case, a space for `T`, `+hhmm`, a day past the
/// month's end rolling over). A string without a zone is UTC. V8's free-form legacy formats are
/// not ported (T5 writes `toISOString` output).
pub fn iso_date(text: &str) -> Option<String> {
    epoch_millis(text).map(iso_string)
}

/// `DateTime.toEpochMillis(DateTime.makeUnsafe(text))`, `None` where Effect throws.
pub fn epoch_millis(text: &str) -> Option<i64> {
    let (year, rest) = match text.as_bytes().first()? {
        b'+' | b'-' => {
            let year = digits(text.get(1..7)?, 6)?;
            if text.starts_with('-') && year == 0 {
                return None;
            }
            (if text.starts_with('-') { -year } else { year }, &text[7..])
        }
        _ => (digits(text.get(..4)?, 4)?, &text[4..]),
    };
    let mut rest = rest;
    let field = |rest: &mut &str, lead: char, low: i64, high: i64| -> Option<Option<i64>> {
        let Some(after) = rest.strip_prefix(lead) else {
            return Some(None);
        };
        let value = digits(after.get(..2)?, 2)?;
        if !(low..=high).contains(&value) {
            return None;
        }
        *rest = &after[2..];
        Some(Some(value))
    };
    let month = field(&mut rest, '-', 1, 12)?;
    let day = match month {
        Some(_) => field(&mut rest, '-', 1, 31)?,
        None => None,
    };
    let mut year = year;
    let mut millis_of_day = 0;
    let mut offset_minutes = 0;
    if !rest.is_empty() {
        // A time needs the full date.
        day?;
        // With a space V8 reads the date in its legacy parser, where years 0-99 are two-digit
        // years: up to 49 in the 2000s, from 50 in the 1900s.
        if rest.starts_with(' ') && (0..100).contains(&year) {
            year += if year < 50 { 2000 } else { 1900 };
        }
        let time = rest.strip_prefix(['T', 't', ' '])?;
        let hour = digits(time.get(..2)?, 2)?;
        let time = time.get(2..)?;
        let time = time.strip_prefix(':')?;
        let minute = digits(time.get(..2)?, 2)?;
        let mut time = &time[2..];
        let mut second = 0;
        let mut millis = 0;
        if let Some(after) = time.strip_prefix(':') {
            second = digits(after.get(..2)?, 2)?;
            time = &after[2..];
            if let Some(after) = time.strip_prefix('.') {
                let count = after.bytes().take_while(u8::is_ascii_digit).count();
                if count == 0 {
                    return None;
                }
                let fraction = &after[..count];
                millis = format!("{fraction:0<3}")[..3].parse().ok()?;
                time = &after[count..];
            }
        }
        if hour > 24 || minute > 59 || second > 59 {
            return None;
        }
        if hour == 24 && (minute, second, millis) != (0, 0, 0) {
            return None;
        }
        millis_of_day = ((hour * 60 + minute) * 60 + second) * 1000 + millis;
        if !time.is_empty() && !matches!(time, "Z" | "z") {
            let sign = match time.as_bytes()[0] {
                b'+' => 1,
                b'-' => -1,
                _ => return None,
            };
            let zone = &time[1..];
            let (hours, minutes) = match zone.len() {
                5 if zone.as_bytes()[2] == b':' => (digits(&zone[..2], 2)?, digits(&zone[3..], 2)?),
                4 => (digits(&zone[..2], 2)?, digits(&zone[2..], 2)?),
                _ => return None,
            };
            if hours > 23 || minutes > 59 {
                return None;
            }
            offset_minutes = sign * (hours * 60 + minutes);
        }
    }
    let days = days_from_civil(year, month.unwrap_or(1), 1) + day.unwrap_or(1) - 1;
    let millis = days * 86_400_000 + millis_of_day - offset_minutes * 60_000;
    (millis.abs() <= MAX_EPOCH_MILLIS).then_some(millis)
}

#[cfg(test)]
mod tests {
    use super::iso_date;

    #[test]
    fn dates_parse_like_effect() {
        for (input, expected) in [
            ("2023-02-30T00:00:00Z", Some("2023-03-02T00:00:00.000Z")),
            ("2024-01-01T24:00:00Z", Some("2024-01-02T00:00:00.000Z")),
            ("2024-01-01T24:00:01Z", None),
            (
                "2024-01-01T10:00:00.123456Z",
                Some("2024-01-01T10:00:00.123Z"),
            ),
            ("2024-01-01t10:00:00z", Some("2024-01-01T10:00:00.000Z")),
            ("2024-01-01T10:00", Some("2024-01-01T10:00:00.000Z")),
            ("2024-01-01T10", None),
            ("2024", Some("2024-01-01T00:00:00.000Z")),
            ("-000000-01-01T00:00:00Z", None),
            (
                "+275760-09-13T00:00:00Z",
                Some("+275760-09-13T00:00:00.000Z"),
            ),
            ("+275760-09-13T00:00:00.001Z", None),
            ("2024-01-01T10:00:00+0530", Some("2024-01-01T04:30:00.000Z")),
            ("2024-01-32T00:00:00Z", None),
            ("0033-03-30 07:08:28.941Z", Some("2033-03-30T07:08:28.941Z")),
            ("0050-03-30 07:08Z", Some("1950-03-30T07:08:00.000Z")),
            (
                "-000033-01-01 10:00:00Z",
                Some("-000033-01-01T10:00:00.000Z"),
            ),
            (" 2024-01-01T00:00:00Z", None),
            (
                "-271821-04-20T00:00:00Z",
                Some("-271821-04-20T00:00:00.000Z"),
            ),
        ] {
            assert_eq!(iso_date(input).as_deref(), expected, "{input}");
        }
    }
}
