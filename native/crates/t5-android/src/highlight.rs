//! Colours for code blocks: comments, strings, numbers and keywords, by a small scanner that
//! knows only how the common languages write these.

use std::ops::Range;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Comment,
    Text,
    Number,
    Keyword,
    Added,
    Removed,
}

struct Syntax {
    line_comments: &'static [&'static str],
    block_comment: Option<(&'static str, &'static str)>,
    keywords: &'static str,
    any_case: bool,
}

const C_LIKE: &str = "abstract as async await bool boolean break case catch char class const constexpr constructor continue crate declare def default defer delete do double dyn else enum export extends extern false final finally float fn for foreach from fun func function get go if impl implements import in inline instanceof int interface internal is let long loop match mod module move mut namespace new nil null nullptr object of operator out override package private protected pub public readonly ref return sealed self Self set short signed sizeof static str string String struct super switch template this throw throws trait true try type typedef typeof undefined union unsafe unsigned use using val var virtual void volatile when where while yield";
const SCRIPT: &str = "alias and as assert async await begin break case class continue def del do done echo elif else end ensure esac except exit export False false fi finally for from function global if import in is lambda let local match module nil None nonlocal not null or pass raise rescue return self set source then True true try unless until when while with yield";
const SQL: &str = "add all alter and as asc begin between by case check column commit constraint create cross default delete desc distinct drop else end exists false foreign from full group having if in index inner insert into is join key left like limit not null offset on or order outer primary references returning right rollback select set table then true union unique update using values view when where with";
const LUA: &str = "and break do else elseif end false for function goto if in local nil not or repeat return then true until while";

fn syntax(language: &str) -> Option<Syntax> {
    let of = |line_comments, block_comment, keywords| Syntax { line_comments, block_comment, keywords, any_case: false };
    Some(match language {
        "rust" | "rs" | "js" | "javascript" | "jsx" | "mjs" | "ts" | "typescript" | "tsx" | "c" | "h" | "cpp" | "c++"
        | "cc" | "hpp" | "cs" | "csharp" | "c#" | "java" | "kotlin" | "kt" | "swift" | "go" | "golang" | "dart"
        | "scala" | "zig" | "php" | "glsl" | "hlsl" | "wgsl" | "qml" | "groovy" | "gradle" | "proto" => {
            of(&["//"], Some(("/*", "*/")), C_LIKE)
        }
        "json" | "jsonc" | "json5" => of(&["//"], Some(("/*", "*/")), "true false null"),
        "css" | "scss" | "less" => of(&[], Some(("/*", "*/")), "important"),
        "python" | "py" | "sh" | "bash" | "zsh" | "shell" | "fish" | "ruby" | "rb" | "powershell" | "ps1" | "perl"
        | "r" | "elixir" | "nix" | "gdscript" | "gd" | "cmake" | "makefile" | "make" => of(&["#"], None, SCRIPT),
        "yaml" | "yml" | "toml" | "ini" | "conf" | "env" | "properties" => of(&["#"], None, "true false null yes no on off"),
        "dockerfile" | "docker" => {
            of(&["#"], None, "FROM AS RUN CMD COPY ADD ENV ARG WORKDIR EXPOSE ENTRYPOINT USER VOLUME LABEL")
        }
        "sql" | "mysql" | "postgres" | "postgresql" | "sqlite" | "plsql" => {
            Syntax { any_case: true, ..of(&["--"], Some(("/*", "*/")), SQL) }
        }
        "lua" => of(&["--"], Some(("--[[", "]]")), LUA),
        "html" | "xml" | "svg" | "vue" | "svelte" => of(&[], Some(("<!--", "-->")), ""),
        _ => return None,
    })
}

/// The coloured parts of `code`, in order; none for a language not known.
pub fn highlight(language: &str, code: &str) -> Vec<(Range<usize>, Tone)> {
    let language = language.to_ascii_lowercase();
    if matches!(language.as_str(), "diff" | "patch") {
        return diff(code);
    }
    let Some(syntax) = syntax(&language) else {
        return Vec::new();
    };
    let markup = matches!(language.as_str(), "html" | "xml" | "svg" | "vue" | "svelte");
    let mut parts = Vec::new();
    let mut at = 0;
    while let Some(ch) = code[at..].chars().next() {
        let rest = &code[at..];
        let line = rest.find('\n').unwrap_or(rest.len());
        let before = code[..at].chars().next_back();
        let (length, tone) = if let Some((start, end)) =
            syntax.block_comment.filter(|(start, _)| rest.starts_with(start))
        {
            let length = rest[start.len()..].find(end).map_or(rest.len(), |n| start.len() + n + end.len());
            (length, Some(Tone::Comment))
        } else if syntax.line_comments.iter().any(|mark| rest.starts_with(mark))
            // `$#` and `a#b` in a shell are no comments.
            && (ch != '#' || before.is_none_or(char::is_whitespace))
        {
            (line, Some(Tone::Comment))
        } else if matches!(ch, '"' | '\'' | '`') {
            match string(rest, ch, line) {
                Some(length) => (length, Some(Tone::Text)),
                None => (1, None),
            }
        } else if ch.is_alphanumeric() || ch == '_' {
            let length = rest
                .find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '.' && ch.is_ascii_digit()))
                .unwrap_or(rest.len());
            let word = &rest[..length];
            let keyword = if markup {
                before == Some('<') || code[..at].ends_with("</")
            } else {
                syntax
                    .keywords
                    .split(' ')
                    .any(|keyword| keyword == word || syntax.any_case && keyword.eq_ignore_ascii_case(word))
            };
            let tone = if ch.is_ascii_digit() {
                Some(Tone::Number)
            } else {
                keyword.then_some(Tone::Keyword)
            };
            (length, tone)
        } else {
            (ch.len_utf8(), None)
        };
        if let Some(tone) = tone {
            parts.push((at..at + length, tone));
        }
        at += length;
    }
    parts
}

/// The length of a string that starts `rest`; `None` when the quote begins none, as in the Rust
/// lifetime `'a` or an apostrophe.
fn string(rest: &str, quote: char, line: usize) -> Option<usize> {
    if let Some(inner) = rest.strip_prefix("\"\"\"") {
        return Some(inner.find("\"\"\"").map_or(rest.len(), |end| end + 6));
    }
    let limit = if quote == '`' { rest.len() } else { line };
    let mut escaped = false;
    for (at, ch) in rest[..limit].char_indices().skip(1) {
        if escaped {
            escaped = false;
        } else if ch == '\\' {
            escaped = true;
        } else if ch == quote {
            return Some(at + 1);
        } else if quote == '\'' && at == 1 && rest[1..].starts_with(|c: char| c.is_alphabetic()) {
            // `'a, T: 'b`: a lifetime ends in what no short string goes on with.
            let name = rest[1..].find(|c: char| !(c.is_alphanumeric() || c == '_')).unwrap_or(0);
            if rest[1 + name..].starts_with([',', '>', ':', ')', '\n']) || rest[1 + name..].starts_with(" mut") {
                return None;
            }
        }
    }
    None
}

fn diff(code: &str) -> Vec<(Range<usize>, Tone)> {
    let mut at = 0;
    let mut parts = Vec::new();
    for line in code.split_inclusive('\n') {
        let tone = match line.as_bytes()[0] {
            b'+' => Some(Tone::Added),
            b'-' => Some(Tone::Removed),
            b'@' => Some(Tone::Keyword),
            _ => None,
        };
        if let Some(tone) = tone {
            parts.push((at..at + line.trim_end().len(), tone));
        }
        at += line.len();
    }
    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    fn toned(language: &str, code: &str) -> Vec<(String, Tone)> {
        highlight(language, code).into_iter().map(|(range, tone)| (code[range].to_owned(), tone)).collect()
    }

    #[test]
    fn code_is_toned() {
        let of = |parts: &[(&str, Tone)]| -> Vec<(String, Tone)> {
            parts.iter().map(|(text, tone)| ((*text).to_owned(), *tone)).collect()
        };
        assert_eq!(
            toned("rust", "fn f<'a>(x: &'a T) { \"ü\\\"\" } // é"),
            of(&[("fn", Tone::Keyword), ("\"ü\\\"\"", Tone::Text), ("// é", Tone::Comment)])
        );
        assert_eq!(
            toned("sh", "echo $# 'a' # x"),
            of(&[("echo", Tone::Keyword), ("'a'", Tone::Text), ("# x", Tone::Comment)])
        );
        assert_eq!(toned("SQL", "SELECT 1.5"), of(&[("SELECT", Tone::Keyword), ("1.5", Tone::Number)]));
        assert_eq!(toned("html", "<b>is</b>"), of(&[("b", Tone::Keyword), ("b", Tone::Keyword)]));
        assert_eq!(toned("diff", "+a\n b\n-c"), of(&[("+a", Tone::Added), ("-c", Tone::Removed)]));
        assert!(toned("text", "fn 1").is_empty() && toned("js", "/* open").len() == 1);
    }
}
