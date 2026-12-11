//! Node's `path.join` and `path.extname` for both path styles, so the lookup returns the same
//! spellings as Node.

/// Which of Node's path modules to imitate.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Style {
    Posix,
    Win32,
}

fn is_separator(style: Style, c: char) -> bool {
    c == '/' || (style == Style::Win32 && c == '\\')
}

/// `normalizeString`: resolves `.` and `..` segments.
fn normalize_segments(path: &str, allow_above_root: bool, style: Style) -> String {
    let separator = if style == Style::Win32 { '\\' } else { '/' };
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split(|c| is_separator(style, c)) {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|last| *last != "..") {
                    parts.pop();
                } else if allow_above_root {
                    parts.push("..");
                }
            }
            other => parts.push(other),
        }
    }
    parts.join(&separator.to_string())
}

fn normalize_posix(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let absolute = path.starts_with('/');
    let trailing = path.ends_with('/');
    let mut out = normalize_segments(path, !absolute, Style::Posix);
    if out.is_empty() {
        if absolute {
            return "/".into();
        }
        return if trailing { "./".into() } else { ".".into() };
    }
    if trailing {
        out.push('/');
    }
    if absolute { format!("/{out}") } else { out }
}

const RESERVED_NAMES: [&str; 28] = [
    "CON",
    "PRN",
    "AUX",
    "NUL",
    "COM1",
    "COM2",
    "COM3",
    "COM4",
    "COM5",
    "COM6",
    "COM7",
    "COM8",
    "COM9",
    "LPT1",
    "LPT2",
    "LPT3",
    "LPT4",
    "LPT5",
    "LPT6",
    "LPT7",
    "LPT8",
    "LPT9",
    "COM\u{b9}",
    "COM\u{b2}",
    "COM\u{b3}",
    "LPT\u{b9}",
    "LPT\u{b2}",
    "LPT\u{b3}",
];

/// `isWindowsReservedName`: the part before `colon` (with Node's `slice(0, -1)` when there is
/// none) names a device.
fn is_reserved_name(path: &[char], colon: Option<usize>) -> bool {
    let end = match colon {
        Some(at) => at,
        None => path.len().saturating_sub(1),
    };
    let device: String = path[..end].iter().collect::<String>().to_uppercase();
    RESERVED_NAMES.contains(&device.as_str())
}

fn win_sep(c: Option<&char>) -> bool {
    matches!(c, Some('/' | '\\'))
}

fn find_colon(path: &[char], from: usize) -> Option<usize> {
    path.iter()
        .skip(from)
        .position(|c| *c == ':')
        .map(|at| at + from)
}

/// `win32.normalize`.
fn normalize_win32(path: &str) -> String {
    let chars: Vec<char> = path.chars().collect();
    let len = chars.len();
    if len == 0 {
        return ".".into();
    }
    if len == 1 {
        return if chars[0] == '/' {
            "\\".into()
        } else {
            path.to_owned()
        };
    }
    let mut root_end = 0;
    let mut device: Option<String> = None;
    let mut absolute = false;
    let text = |from: usize, to: usize| chars[from..to].iter().collect::<String>();
    if win_sep(chars.first()) {
        absolute = true;
        if win_sep(chars.get(1)) {
            let mut j = 2;
            let mut last = j;
            while j < len && !win_sep(chars.get(j)) {
                j += 1;
            }
            if j < len && j != last {
                let first_part = text(last, j);
                last = j;
                while j < len && win_sep(chars.get(j)) {
                    j += 1;
                }
                if j < len && j != last {
                    last = j;
                    while j < len && !win_sep(chars.get(j)) {
                        j += 1;
                    }
                    if j == len || j != last {
                        if first_part == "." || first_part == "?" {
                            device = Some(format!("\\\\{first_part}"));
                            root_end = 4;
                            let colon = find_colon(&chars, 0);
                            let possible: Vec<char> = match colon {
                                Some(at) if at + 1 >= 4 => chars[4..at + 1].to_vec(),
                                None => Vec::new(),
                                Some(_) => Vec::new(),
                            };
                            if !possible.is_empty()
                                && is_reserved_name(&possible, Some(possible.len() - 1))
                            {
                                device =
                                    Some(format!("\\\\?\\{}", possible.iter().collect::<String>()));
                                root_end = 4 + possible.len();
                            }
                        } else if j == len {
                            return format!("\\\\{first_part}\\{}\\", text(last, len));
                        } else {
                            device = Some(format!("\\\\{first_part}\\{}", text(last, j)));
                            root_end = j;
                        }
                    }
                }
            }
        } else {
            root_end = 1;
        }
    } else if let Some(colon) = find_colon(&chars, 0).filter(|at| *at > 0) {
        if chars[0].is_ascii_alphabetic() && colon == 1 {
            device = Some(text(0, 2));
            root_end = 2;
            if len > 2 && win_sep(chars.get(2)) {
                absolute = true;
                root_end = 3;
            }
        } else if is_reserved_name(&chars, Some(colon)) {
            device = Some(text(0, colon + 1));
            root_end = colon + 1;
        }
    }
    let mut tail = if root_end < len {
        normalize_segments(&text(root_end, len), !absolute, Style::Win32)
    } else {
        String::new()
    };
    if tail.is_empty() && !absolute {
        tail = ".".into();
    }
    if !tail.is_empty() && win_sep(chars.last()) {
        tail.push('\\');
    }
    if !absolute && device.is_none() && chars.contains(&':') {
        let tail_chars: Vec<char> = tail.chars().collect();
        if tail_chars.len() >= 2 && tail_chars[0].is_ascii_alphabetic() && tail_chars[1] == ':' {
            return format!(".\\{tail}");
        }
        let mut index = find_colon(&chars, 0);
        while let Some(at) = index {
            if at == len - 1 || win_sep(chars.get(at + 1)) {
                return format!(".\\{tail}");
            }
            index = find_colon(&chars, at + 1);
        }
    }
    if is_reserved_name(&chars, find_colon(&chars, 0)) {
        return format!(".\\{}{tail}", device.unwrap_or_default());
    }
    match device {
        None if absolute => format!("\\{tail}"),
        None => tail,
        Some(device) if absolute => format!("{device}\\{tail}"),
        Some(device) => format!("{device}{tail}"),
    }
}

/// `path.join`.
pub fn join(style: Style, parts: &[&str]) -> String {
    let joined: Vec<&str> = parts
        .iter()
        .copied()
        .filter(|part| !part.is_empty())
        .collect();
    if joined.is_empty() {
        return ".".into();
    }
    match style {
        Style::Posix => normalize_posix(&joined.join("/")),
        Style::Win32 => {
            // Node keeps a UNC start only when the first part itself begins with one.
            let sep = |c: Option<char>| matches!(c, Some('/' | '\\'));
            let first: Vec<char> = joined[0].chars().collect();
            let mut text = joined.join("\\");
            let mut needs_replace = true;
            let mut slashes = 0;
            if sep(first.first().copied()) {
                slashes += 1;
                if first.len() > 1 && sep(first.get(1).copied()) {
                    slashes += 1;
                    if first.len() > 2 {
                        if sep(first.get(2).copied()) {
                            slashes += 1;
                        } else {
                            needs_replace = false;
                        }
                    }
                }
            }
            if needs_replace {
                let chars: Vec<char> = text.chars().collect();
                while slashes < chars.len() && sep(chars.get(slashes).copied()) {
                    slashes += 1;
                }
                if slashes >= 2 {
                    text = format!("\\{}", chars[slashes..].iter().collect::<String>());
                }
            }
            // Node skips normalizing when a part names a reserved device before a colon.
            let reserved = text
                .split('\\')
                .filter(|part| !part.is_empty())
                .any(|part| {
                    let part: Vec<char> = part.chars().collect();
                    find_colon(&part, 0).is_some_and(|at| is_reserved_name(&part, Some(at)))
                });
            if reserved {
                return text.replace('/', "\\");
            }
            normalize_win32(&text)
        }
    }
}

/// `path.extname`.
pub fn extname(style: Style, path: &str) -> String {
    let chars: Vec<char> = path.chars().collect();
    let start = if style == Style::Win32
        && chars.len() >= 2
        && chars[1] == ':'
        && chars[0].is_ascii_alphabetic()
    {
        2
    } else {
        0
    };
    let (mut start_dot, mut start_part, mut end) = (None::<usize>, start, None::<usize>);
    let mut matched_slash = true;
    // 0: only dots so far before the last dot; 1: more dots; -1: a name character.
    let mut pre_dot_state = 0;
    for i in (start..chars.len()).rev() {
        let c = chars[i];
        if is_separator(style, c) {
            if !matched_slash {
                start_part = i + 1;
                break;
            }
            continue;
        }
        if end.is_none() {
            matched_slash = false;
            end = Some(i + 1);
        }
        if c == '.' {
            if start_dot.is_none() {
                start_dot = Some(i);
            } else if pre_dot_state != 1 {
                pre_dot_state = 1;
            }
        } else if start_dot.is_some() {
            pre_dot_state = -1;
        }
    }
    match (start_dot, end) {
        (Some(dot), Some(end))
            if pre_dot_state != 0
                && !(pre_dot_state == 1 && dot + 1 == end && dot == start_part + 1) =>
        {
            chars[dot..end].iter().collect()
        }
        _ => String::new(),
    }
}

/// `path.basename` (no suffix).
pub fn basename(style: Style, path: &str) -> String {
    let chars: Vec<char> = path.chars().collect();
    let start0 = if style == Style::Win32
        && chars.len() >= 2
        && chars[0].is_ascii_alphabetic()
        && chars[1] == ':'
    {
        2
    } else {
        0
    };
    let (mut start, mut end) = (start0, None::<usize>);
    let mut matched_slash = true;
    for i in (start0..chars.len()).rev() {
        if is_separator(style, chars[i]) {
            if !matched_slash {
                start = i + 1;
                break;
            }
        } else if end.is_none() {
            matched_slash = false;
            end = Some(i + 1);
        }
    }
    end.map_or_else(String::new, |end| chars[start..end].iter().collect())
}

/// `path.basename` for Windows.
pub fn win32_basename(path: &str) -> String {
    basename(Style::Win32, path)
}

/// `path.dirname`.
pub fn dirname(style: Style, path: &str) -> String {
    let chars: Vec<char> = path.chars().collect();
    let len = chars.len();
    if len == 0 {
        return ".".into();
    }
    let sep = |i: usize| chars.get(i).is_some_and(|c| is_separator(style, *c));
    let slice = |end: usize| chars[..end].iter().collect::<String>();
    if style == Style::Posix {
        let has_root = chars[0] == '/';
        let mut end = None;
        let mut matched_slash = true;
        for i in (1..len).rev() {
            if chars[i] == '/' {
                if !matched_slash {
                    end = Some(i);
                    break;
                }
            } else {
                matched_slash = false;
            }
        }
        return match end {
            None if has_root => "/".into(),
            None => ".".into(),
            Some(1) if has_root => "//".into(),
            Some(end) => slice(end),
        };
    }
    if len == 1 {
        return if sep(0) { path.to_owned() } else { ".".into() };
    }
    let mut root_end: Option<usize> = None;
    let mut offset = 0;
    if sep(0) {
        root_end = Some(1);
        offset = 1;
        if sep(1) {
            let mut j = 2;
            let mut last = j;
            while j < len && !sep(j) {
                j += 1;
            }
            if j < len && j != last {
                last = j;
                while j < len && sep(j) {
                    j += 1;
                }
                if j < len && j != last {
                    last = j;
                    while j < len && !sep(j) {
                        j += 1;
                    }
                    if j == len {
                        return path.to_owned();
                    }
                    if j != last {
                        root_end = Some(j + 1);
                        offset = j + 1;
                    }
                }
            }
        }
    } else if chars[0].is_ascii_alphabetic() && chars[1] == ':' {
        let end = if len > 2 && sep(2) { 3 } else { 2 };
        root_end = Some(end);
        offset = end;
    }
    let mut end = None;
    let mut matched_slash = true;
    for i in (offset..len).rev() {
        if sep(i) {
            if !matched_slash {
                end = Some(i);
                break;
            }
        } else {
            matched_slash = false;
        }
    }
    match end.or(root_end) {
        Some(end) => slice(end),
        None => ".".into(),
    }
}

/// Whether `path.isAbsolute` holds.
fn is_absolute(style: Style, path: &str) -> bool {
    let chars: Vec<char> = path.chars().collect();
    match style {
        Style::Posix => path.starts_with('/'),
        Style::Win32 => {
            chars.first().is_some_and(|c| *c == '/' || *c == '\\')
                || (chars.len() >= 3
                    && chars[1] == ':'
                    && chars[0].is_ascii_alphabetic()
                    && matches!(chars[2], '/' | '\\'))
        }
    }
}

/// `path.resolve` of one path against this process's working folder.
pub fn resolve(style: Style, path: &str) -> String {
    let joined = if is_absolute(style, path) {
        join(style, &[path])
    } else {
        let cwd = std::env::current_dir()
            .map(|cwd| cwd.to_string_lossy().into_owned())
            .unwrap_or_default();
        join(style, &[&cwd, path])
    };
    // Node's resolve drops a trailing separator except at the root.
    if joined.len() > 1
        && joined.ends_with(|c| is_separator(style, c))
        && dirname(style, &joined) != joined
    {
        joined[..joined.len() - 1].to_owned()
    } else {
        joined
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_like_node() {
        assert_eq!(join(Style::Win32, &["C:/a/", "b.cmd"]), "C:\\a\\b.cmd");
        assert_eq!(join(Style::Win32, &[".", "b.cmd"]), "b.cmd");
        assert_eq!(join(Style::Win32, &["a\\..\\..", "b"]), "..\\b");
        assert_eq!(join(Style::Win32, &["C:", "b"]), "C:\\b");
        assert_eq!(join(Style::Posix, &["/usr//bin/", "./x"]), "/usr/bin/x");
        assert_eq!(join(Style::Posix, &[".", "x"]), "x");
        assert_eq!(extname(Style::Win32, "code.CMD"), ".CMD");
        assert_eq!(extname(Style::Win32, ".bashrc"), "");
        assert_eq!(extname(Style::Win32, "a."), ".");
    }
}
