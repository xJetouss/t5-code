//! `packages/shared/src/semver.ts`: T5's lenient semantic versions. Numbers behave like
//! JavaScript numbers (`f64`), as in Node.

use std::cmp::Ordering;

use crate::js_space;

struct Parsed {
    major: f64,
    minor: f64,
    patch: f64,
    prerelease: Vec<String>,
}

fn is_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

fn trim(text: &str) -> &str {
    text.trim_matches(js_space)
}

fn normalize(version: &str) -> String {
    let without_build = trim(version).split('+').next().unwrap_or_default();
    let mut parts = without_build.split('-');
    let main = parts.next().unwrap_or_default();
    let prerelease = parts.collect::<Vec<_>>().join("-");
    let mut segments: Vec<&str> = main
        .split('.')
        .map(trim)
        .filter(|segment| !segment.is_empty())
        .collect();
    while !segments.is_empty() && segments.len() < 3 {
        segments.push("0");
    }
    if prerelease.is_empty() {
        segments.join(".")
    } else {
        format!("{}-{prerelease}", segments.join("."))
    }
}

fn parse(value: &str) -> Option<Parsed> {
    let normalized = normalize(value);
    let normalized = normalized.strip_prefix('v').unwrap_or(&normalized);
    let mut parts = normalized.split('-');
    let main = parts.next().unwrap_or_default();
    let prerelease = parts.collect::<Vec<_>>().join("-");
    let segments: Vec<&str> = main.split('.').collect();
    if segments.len() != 3 || !segments.iter().all(|segment| is_digits(segment)) {
        return None;
    }
    let number = |text: &str| text.parse::<f64>().unwrap_or(f64::NAN);
    // `Number.isInteger`: digits too long for a double become Infinity.
    if !segments.iter().all(|segment| number(segment).is_finite()) {
        return None;
    }
    Some(Parsed {
        major: number(segments[0]),
        minor: number(segments[1]),
        patch: number(segments[2]),
        prerelease: prerelease
            .split('.')
            .map(trim)
            .filter(|segment| !segment.is_empty())
            .map(str::to_owned)
            .collect(),
    })
}

/// `parseSemver(value) !== null`.
pub fn is_semver(value: &str) -> bool {
    parse(value).is_some()
}

fn compare_identifier(left: &str, right: &str) -> Ordering {
    match (is_digits(left), is_digits(right)) {
        (true, true) => {
            // BigInt comparison: fewer digits (after leading zeros) is smaller.
            let (left, right) = (left.trim_start_matches('0'), right.trim_start_matches('0'));
            left.len().cmp(&right.len()).then_with(|| left.cmp(right))
        }
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        // JavaScript compares strings by UTF-16 code units.
        (false, false) => left.encode_utf16().cmp(right.encode_utf16()),
    }
}

fn number_order(left: f64, right: f64) -> Ordering {
    left.partial_cmp(&right).unwrap_or(Ordering::Equal)
}

/// `compareSemverVersions`, as an ordering (Node returns its sign).
pub fn compare(left: &str, right: &str) -> Ordering {
    let (Some(a), Some(b)) = (parse(left), parse(right)) else {
        return crate::locale_compare(left, right);
    };
    number_order(a.major, b.major)
        .then(number_order(a.minor, b.minor))
        .then(number_order(a.patch, b.patch))
        .then_with(
            || match (a.prerelease.is_empty(), b.prerelease.is_empty()) {
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => {
                    for index in 0..a.prerelease.len().max(b.prerelease.len()) {
                        match (a.prerelease.get(index), b.prerelease.get(index)) {
                            (None, _) => return Ordering::Less,
                            (_, None) => return Ordering::Greater,
                            (Some(x), Some(y)) => match compare_identifier(x, y) {
                                Ordering::Equal => {}
                                unequal => return unequal,
                            },
                        }
                    }
                    Ordering::Equal
                }
            },
        )
}

/// Splits `1`, `1.2` or `1.2.3` (ASCII digits) into three numbers; the flags say which parts were
/// written.
fn version_triple(text: &str) -> Option<([f64; 3], bool, bool)> {
    let parts: Vec<&str> = text.split('.').collect();
    if parts.is_empty() || parts.len() > 3 || !parts.iter().all(|part| is_digits(part)) {
        return None;
    }
    let number = |index: usize| {
        parts
            .get(index)
            .map_or(0.0, |part| part.parse::<f64>().unwrap_or(f64::NAN))
    };
    Some((
        [number(0), number(1), number(2)],
        parts.len() > 1,
        parts.len() > 2,
    ))
}

fn is_build_identifier(text: &str) -> bool {
    !text.is_empty()
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// The version part of `satisfiesSemverRange`'s pattern.
fn range_version(text: &str) -> Option<[f64; 3]> {
    let (rest, build) = match text.split_once('+') {
        Some((rest, build)) => (rest, Some(build)),
        None => (text, None),
    };
    if let Some(build) = build
        && !build.split('.').all(is_build_identifier)
    {
        return None;
    }
    let (core, prerelease) = match rest.split_once('-') {
        Some((core, prerelease)) => (core, Some(prerelease)),
        None => (rest, None),
    };
    if let Some(prerelease) = prerelease
        && (prerelease.is_empty()
            || !prerelease
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-'))
    {
        return None;
    }
    version_triple(core).map(|(triple, _, _)| triple)
}

const OPERATORS: [&str; 6] = ["^", ">=", ">", "<=", "<", "="];

/// `.replace(/(\^|>=|>|<=|<|=)\s+(?=v?\d)/g, "$1")`: an operator joins the version after it.
fn join_operators(group: &str) -> String {
    let chars: Vec<char> = group.chars().collect();
    let mut out = String::new();
    let mut index = 0;
    while index < chars.len() {
        let operator = OPERATORS.iter().find(|operator| {
            let operator: Vec<char> = operator.chars().collect();
            chars[index..].starts_with(&operator)
        });
        if let Some(operator) = operator {
            out.push_str(operator);
            let mut after = index + operator.chars().count();
            let spaces_start = after;
            while after < chars.len() && js_space(chars[after]) {
                after += 1;
            }
            let next = chars.get(after).copied();
            let next_after_v = if next == Some('v') {
                chars.get(after + 1).copied()
            } else {
                next
            };
            if after > spaces_start && next_after_v.is_some_and(|c| c.is_ascii_digit()) {
                index = after;
            } else {
                index = spaces_start;
            }
            continue;
        }
        out.push(chars[index]);
        index += 1;
    }
    out
}

fn comparator_holds(version: [f64; 3], comparator: &str) -> bool {
    let comparator = trim(comparator);
    let operator = OPERATORS
        .iter()
        .find(|operator| comparator.starts_with(**operator))
        .copied();
    let rest = trim(&comparator[operator.map_or(0, str::len)..]);
    let rest = rest.strip_prefix('v').unwrap_or(rest);
    let Some((target, has_minor, has_patch)) = version_triple(rest) else {
        return false;
    };
    let compared = number_order(version[0], target[0])
        .then(number_order(version[1], target[1]))
        .then(number_order(version[2], target[2]));
    match operator.unwrap_or("=") {
        "^" => {
            if compared == Ordering::Less {
                false
            } else if target[0] > 0.0 || !has_minor {
                version[0] == target[0]
            } else if target[1] > 0.0 || !has_patch {
                version[0] == 0.0 && version[1] == target[1]
            } else {
                version[0] == 0.0 && version[1] == 0.0 && version[2] == target[2]
            }
        }
        ">=" => compared != Ordering::Less,
        ">" => compared == Ordering::Greater,
        "<=" => compared != Ordering::Greater,
        "<" => compared == Ordering::Less,
        _ => compared == Ordering::Equal,
    }
}

/// `satisfiesSemverRange`.
pub fn satisfies(raw_version: &str, range: &str) -> bool {
    let normalized = trim(raw_version);
    let normalized = normalized.strip_prefix('v').unwrap_or(normalized);
    let Some(version) = range_version(normalized) else {
        return false;
    };
    range.split("||").any(|group| {
        let joined = join_operators(trim(group));
        let comparators: Vec<&str> = joined
            .split(js_space)
            .filter(|part| !part.is_empty())
            .collect();
        !comparators.is_empty()
            && comparators
                .iter()
                .all(|comparator| comparator_holds(version, comparator))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_and_order() {
        assert!(satisfies("1.2.3", "^1.0.0"));
        assert!(!satisfies("2.0.0", "^1.0.0"));
        assert!(satisfies("v0.2.5", ">= 0.2.0 < 0.3.0"));
        assert!(satisfies("1.2.3-beta.1+build.5", "=1.2.3"));
        assert!(!satisfies("x", ">=0"));
        assert_eq!(compare("1.2.3", "1.2.3-rc.1"), Ordering::Greater);
        assert_eq!(compare("1.2", "1.2.0"), Ordering::Equal);
        assert!(is_semver("v2.1.110"));
        assert!(!is_semver("2.1.x"));
    }
}
