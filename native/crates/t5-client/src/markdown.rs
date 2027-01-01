//! Chat Markdown as simple blocks both native apps can draw: paragraphs, headings, list items,
//! quotes and GitHub's alerts, code blocks, rules, formulas and tables. Parsed with GitHub's
//! flavour, as the web app does, plus `$…$` formulas and the HTML that answers commonly use.

use std::collections::HashMap;

use markdown::mdast::{AlignKind, Node};

use crate::math;

/// A run of text with one style.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Span {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub code: bool,
    pub strike: bool,
    /// The link target, for underlined link text.
    pub link: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Block {
    Paragraph(Vec<Span>),
    /// Level 1 to 6.
    Heading(u8, Vec<Span>),
    /// `marker` is "•" or "3."; `depth` counts nesting from 0.
    ListItem {
        marker: String,
        depth: usize,
        spans: Vec<Span>,
    },
    /// `alert` for GitHub's `> [!NOTE]` boxes.
    Quote {
        alert: Option<Alert>,
        blocks: Vec<Block>,
    },
    /// What a list item holds below its first line: it stands under the item's text.
    Indented {
        depth: usize,
        block: Box<Block>,
    },
    /// A formula on lines of its own, as Unicode text.
    Math(String),
    Code {
        language: Option<String>,
        text: String,
    },
    /// A picture on its own line: a web address or a path on the computer.
    Image {
        alt: String,
        url: String,
    },
    Rule,
    /// The first row is the header. `align` may be shorter than a row.
    Table {
        align: Vec<Align>,
        rows: Vec<Vec<Vec<Span>>>,
    },
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Align {
    #[default]
    Left,
    Center,
    Right,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Alert {
    Note,
    Tip,
    Important,
    Warning,
    Caution,
}

impl Alert {
    const ALL: [Alert; 5] = [Self::Note, Self::Tip, Self::Important, Self::Warning, Self::Caution];

    pub fn label(self) -> &'static str {
        match self {
            Self::Note => "Note",
            Self::Tip => "Tip",
            Self::Important => "Important",
            Self::Warning => "Warning",
            Self::Caution => "Caution",
        }
    }
}

/// Parses `text`; text that is not valid Markdown comes back as one paragraph.
pub fn parse(text: &str) -> Vec<Block> {
    let text = bracket_math(text);
    let mut options = markdown::ParseOptions::gfm();
    options.constructs.math_flow = true;
    options.constructs.math_text = true;
    let mut parsed = markdown::to_mdast(&text, &options);
    // "$5 and $10" is money: then only `$$…$$` is a formula.
    if parsed.as_ref().is_ok_and(has_money) {
        options.math_text_single_dollar = false;
        parsed = markdown::to_mdast(&text, &options);
    }
    let Ok(root) = parsed else {
        return vec![Block::Paragraph(vec![Span {
            text: text.into_owned(),
            ..Span::default()
        }])];
    };
    let mut reader = Reader::default();
    reader.define(&root);
    let mut blocks = Vec::new();
    reader.flow(&root, 0, &mut blocks);
    blocks
}

fn has_money(node: &Node) -> bool {
    if let Node::InlineMath(math) = node {
        let value = &math.value;
        let formula = value.trim() == value
            && !value.ends_with([':', '/', '-', '"'])
            && (value.contains(['\\', '^', '_', '=', '+', '<', '>', '(', '{', '*'])
                || value.chars().count() <= 3 && value.starts_with(char::is_alphabetic));
        return !formula;
    }
    node.children().is_some_and(|children| children.iter().any(has_money))
}

/// `\(…\)` and lines of `\[…\]`, as many models write formulas, in dollars. Code stays.
fn bracket_math(text: &str) -> std::borrow::Cow<'_, str> {
    if !text.contains("\\(") && !text.contains("\\[") {
        return text.into();
    }
    let mut out = String::with_capacity(text.len() + 16);
    let mut fence: Option<&str> = None;
    // Inside `\[` … `\]` over several lines.
    let mut open = false;
    for line in text.split_inclusive('\n') {
        let trimmed = line.trim();
        let marks = ["```", "~~~"].into_iter().find(|marks| trimmed.starts_with(marks));
        if let Some(marks) = marks.filter(|marks| fence.is_none_or(|open| open == *marks)) {
            fence = if fence.is_some() { None } else { Some(marks) };
        } else if fence.is_none() {
            let indent = &line[..line.len() - line.trim_start().len()];
            let end = if line.ends_with('\n') { "\n" } else { "" };
            if !open && let Some(start) = trimmed.strip_prefix("\\[") {
                let (inner, closed) = match start.strip_suffix("\\]") {
                    Some(inner) => (inner, true),
                    None => (start, false),
                };
                // Without its end (yet) it stays a formula up to the end, as `$$` does.
                if closed || !start.contains("\\]") {
                    let close = if closed { format!("{indent}$$") } else { String::new() };
                    let inner = inner.trim();
                    let body = if inner.is_empty() { String::new() } else { format!("{indent}{inner}\n") };
                    out.push_str(&format!("{indent}$$\n{body}{close}"));
                    if closed {
                        out.push_str(end);
                    }
                    open = !closed;
                    continue;
                }
            }
            if open {
                if let Some(inner) = trimmed.strip_suffix("\\]") {
                    let inner = inner.trim();
                    let body = if inner.is_empty() { String::new() } else { format!("{indent}{inner}\n") };
                    out.push_str(&format!("{body}{indent}$${end}"));
                    open = false;
                    continue;
                }
            } else {
                inline_bracket_math(line, &mut out);
                continue;
            }
        }
        out.push_str(line);
    }
    out.into()
}

fn inline_bracket_math(line: &str, out: &mut String) {
    // Every other part between backticks is code.
    for (index, part) in line.split('`').enumerate() {
        if index > 0 {
            out.push('`');
        }
        let mut rest = part;
        while index % 2 == 0
            && let Some((before, after)) = rest.split_once("\\(")
            && let Some((formula, after)) = after.split_once("\\)")
            && !formula.trim().is_empty()
        {
            out.push_str(&format!("{before}$${}$$", formula.trim()));
            rest = after;
        }
        out.push_str(rest);
    }
}

/// Turns the syntax tree into blocks; knows the targets of `[text][name]` links.
#[derive(Default)]
struct Reader {
    definitions: HashMap<String, String>,
}

impl Reader {
    fn define(&mut self, node: &Node) {
        if let Node::Definition(definition) = node {
            self.definitions
                .entry(definition.identifier.clone())
                .or_insert_with(|| definition.url.clone());
        }
        for child in node.children().into_iter().flatten() {
            self.define(child);
        }
    }

    /// Text with its pictures as blocks of their own, where they stand in it.
    fn paragraph(&self, nodes: &[Node], blocks: &mut Vec<Block>) {
        let mut text = 0;
        let push_text = |nodes: &[Node], blocks: &mut Vec<Block>| {
            let spans = self.spans(nodes);
            if spans.iter().any(|span| !span.text.trim().is_empty()) {
                blocks.push(Block::Paragraph(spans));
            }
        };
        for (index, child) in nodes.iter().enumerate() {
            if let Some(image) = self.image_block(child) {
                push_text(&nodes[text..index], blocks);
                blocks.push(image);
                text = index + 1;
            }
        }
        push_text(&nodes[text..], blocks);
    }

    /// A list item or footnote: its first paragraph beside the marker, the rest below.
    fn item(&self, marker: String, depth: usize, children: &[Node], blocks: &mut Vec<Block>) {
        let mut rest = children;
        let mut pictures = Vec::new();
        let mut spans = Vec::new();
        if let Some(Node::Paragraph(paragraph)) = children.first() {
            let (images, text): (Vec<Node>, Vec<Node>) = paragraph
                .children
                .iter()
                .cloned()
                .partition(|child| self.image_block(child).is_some());
            spans = self.spans(&text);
            pictures = images.iter().filter_map(|image| self.image_block(image)).collect();
            rest = &children[1..];
        }
        blocks.push(Block::ListItem { marker, depth, spans });
        let indented = |block| Block::Indented { depth, block: Box::new(block) };
        blocks.extend(pictures.into_iter().map(indented));
        for child in rest {
            if matches!(child, Node::List(_)) {
                self.flow(child, depth + 1, blocks);
            } else {
                let mut inner = Vec::new();
                self.flow(child, 0, &mut inner);
                blocks.extend(inner.into_iter().map(indented));
            }
        }
    }

    fn flow(&self, node: &Node, depth: usize, blocks: &mut Vec<Block>) {
        match node {
            Node::Paragraph(paragraph) => self.paragraph(&paragraph.children, blocks),
            Node::Heading(heading) => {
                blocks.push(Block::Heading(heading.depth, self.spans(&heading.children)))
            }
            Node::Code(code) => blocks.push(Block::Code {
                language: code.lang.clone(),
                text: code.value.clone(),
            }),
            Node::ThematicBreak(_) => blocks.push(Block::Rule),
            Node::Blockquote(quote) => {
                let mut inner = Vec::new();
                quote.children.iter().for_each(|child| self.flow(child, 0, &mut inner));
                let alert = take_alert(&mut inner);
                blocks.push(Block::Quote { alert, blocks: inner });
            }
            Node::List(list) => {
                let mut number = list.start.unwrap_or(1);
                for item in &list.children {
                    let Node::ListItem(item) = item else { continue };
                    let marker = match (list.ordered, item.checked) {
                        (_, Some(true)) => "☑".to_owned(),
                        (_, Some(false)) => "☐".to_owned(),
                        (true, None) => format!("{number}."),
                        (false, None) => "•".to_owned(),
                    };
                    number += 1;
                    self.item(marker, depth, &item.children, blocks);
                }
            }
            Node::FootnoteDefinition(note) => {
                self.item(footnote_mark(note.label.as_ref().unwrap_or(&note.identifier)), 0, &note.children, blocks)
            }
            Node::Table(table) => {
                let rows = table
                    .children
                    .iter()
                    .filter_map(Node::children)
                    .map(|cells| {
                        cells
                            .iter()
                            .map(|cell| self.spans(cell.children().map_or(&[], Vec::as_slice)))
                            .collect()
                    })
                    .collect();
                let align = table
                    .align
                    .iter()
                    .map(|align| match align {
                        AlignKind::Center => Align::Center,
                        AlignKind::Right => Align::Right,
                        AlignKind::Left | AlignKind::None => Align::Left,
                    })
                    .collect();
                blocks.push(Block::Table { align, rows });
            }
            Node::Html(html) => html_blocks(&html.value, blocks),
            Node::Math(math) => blocks.push(Block::Math(math::to_unicode(&math.value))),
            other => {
                for child in other.children().into_iter().flatten() {
                    self.flow(child, depth, blocks);
                }
            }
        }
    }

    /// A picture, also one that is itself a link.
    fn image_block(&self, node: &Node) -> Option<Block> {
        let image = |alt: &str, url: &str| Block::Image { alt: image_label(alt, url), url: url.to_owned() };
        match node {
            Node::Image(found) => Some(image(&found.alt, &found.url)),
            Node::ImageReference(found) => {
                self.definitions.get(&found.identifier).map(|url| image(&found.alt, url))
            }
            Node::Link(link) if link.children.len() == 1 => self.image_block(&link.children[0]),
            Node::Html(html) => {
                let (name, attributes) = split_tag(html.value.strip_prefix('<')?.strip_suffix('>')?);
                let url = attribute(attributes, "src").filter(|_| name == "img")?;
                Some(image(&attribute(attributes, "alt").unwrap_or_default(), &url))
            }
            _ => None,
        }
    }
}

/// Takes the `[!NOTE]` line off a quote that starts with one.
fn take_alert(blocks: &mut Vec<Block>) -> Option<Alert> {
    let Some(Block::Paragraph(spans)) = blocks.first_mut() else {
        return None;
    };
    let first = spans.first_mut()?;
    let (name, rest) = first.text.strip_prefix("[!")?.split_once(']')?;
    let alert = Alert::ALL.into_iter().find(|alert| alert.label().eq_ignore_ascii_case(name))?;
    first.text = rest.trim_start().to_owned();
    if spans.iter().all(|span| span.text.trim().is_empty()) {
        blocks.remove(0);
    }
    Some(alert)
}

/// A footnote's number as it stands in the text.
fn footnote_mark(label: &str) -> String {
    math::script(label, true).unwrap_or_else(|| format!("[{label}]"))
}

enum HtmlPart<'a> {
    Text(&'a str),
    /// What stands between `<` and `>`.
    Tag(&'a str),
}

/// Text and tags in turn. A `<` that starts no tag is text; comments are left out.
fn html_parts(html: &str) -> Vec<HtmlPart<'_>> {
    let mut parts = Vec::new();
    let mut rest = html;
    let mut text = 0;
    while let Some(at) = rest[text..].find('<').map(|at| at + text) {
        let after = &rest[at + 1..];
        let end = if after.starts_with("!--") {
            after.find("-->").map(|end| end + 3)
        } else if after.starts_with(|c: char| c.is_ascii_alphabetic() || c == '/') {
            after.find('>').map(|end| end + 1)
        } else {
            None
        };
        let Some(end) = end else {
            text = at + 1;
            continue;
        };
        if at > 0 {
            parts.push(HtmlPart::Text(&rest[..at]));
        }
        if !after.starts_with('!') {
            parts.push(HtmlPart::Tag(&after[..end - 1]));
        }
        rest = &after[end..];
        text = 0;
    }
    if !rest.is_empty() {
        parts.push(HtmlPart::Text(rest));
    }
    parts
}

/// A tag's name in small letters ("/b" for its end) and its attributes.
fn split_tag(tag: &str) -> (String, &str) {
    let tag = tag.trim().trim_end_matches('/');
    let end = tag.find(char::is_whitespace).unwrap_or(tag.len());
    (tag[..end].to_ascii_lowercase(), &tag[end..])
}

fn attribute(attributes: &str, name: &str) -> Option<String> {
    let lower = attributes.to_ascii_lowercase();
    let at = lower
        .match_indices(&format!("{name}="))
        .find(|(at, _)| lower[..*at].ends_with(char::is_whitespace))?
        .0;
    let value = &attributes[at + name.len() + 1..];
    let value = match value.chars().next()? {
        quote @ ('"' | '\'') => value[1..].split(quote).next()?,
        _ => value.split(char::is_whitespace).next()?,
    };
    Some(unescape(value))
}

fn unescape(text: &str) -> String {
    if !text.contains('&') {
        return text.to_owned();
    }
    let mut out = text.to_owned();
    for (name, sign) in
        [("&nbsp;", " "), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'"), ("&amp;", "&")]
    {
        out = out.replace(name, sign);
    }
    out
}

/// The style of text between HTML tags.
#[derive(Clone, Default)]
struct HtmlStyle {
    span: Span,
    /// Raised (true) or lowered text.
    script: Option<bool>,
}

/// The open tags, each with the style outside it.
#[derive(Default)]
struct HtmlTags(Vec<(String, HtmlStyle)>);

impl HtmlTags {
    /// Applies an inline tag to the style; false for one that is none (`<T>` in plain text).
    fn apply(&mut self, tag: &str, style: &mut HtmlStyle) -> bool {
        let (name, attributes) = split_tag(tag);
        if let Some(name) = name.strip_prefix('/') {
            if let Some(at) = self.0.iter().rposition(|(open, _)| open == name) {
                *style = self.0[at].1.clone();
                self.0.truncate(at);
                return true;
            }
            return INLINE_TAGS.contains(&name) || BLOCK_TAGS.contains(&name);
        }
        if !INLINE_TAGS.contains(&name.as_str()) {
            return BLOCK_TAGS.contains(&name.as_str());
        }
        let outside = style.clone();
        match name.as_str() {
            "b" | "strong" | "summary" | "th" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => style.span.bold = true,
            "i" | "em" | "var" | "cite" => style.span.italic = true,
            "s" | "del" | "strike" => style.span.strike = true,
            "code" | "kbd" | "samp" | "tt" => style.span.code = true,
            "sup" => style.script = Some(true),
            "sub" => style.script = Some(false),
            "a" => style.span.link = attribute(attributes, "href").or(style.span.link.take()),
            _ => {}
        }
        self.0.push((name, outside));
        true
    }
}

const INLINE_TAGS: &[&str] = &[
    "a", "b", "strong", "i", "em", "var", "cite", "s", "del", "strike", "code", "kbd", "samp", "tt", "sup", "sub",
    "u", "ins", "mark", "small", "span", "font", "abbr", "q", "summary", "th", "h1", "h2", "h3", "h4", "h5", "h6",
];

/// Tags that style nothing and are not shown.
const BLOCK_TAGS: &[&str] = &[
    "p", "div", "details", "center", "section", "article", "header", "footer", "main", "aside", "nav", "figure",
    "figcaption", "picture", "source", "ul", "ol", "li", "dl", "dt", "dd", "table", "thead", "tbody", "tfoot", "tr",
    "td", "caption", "colgroup", "col", "blockquote", "pre", "br", "hr", "img", "wbr",
];

fn styled(text: &str, style: &HtmlStyle) -> Span {
    let text = match style.script {
        Some(raised) => math::script(text, raised).unwrap_or_else(|| text.to_owned()),
        None => text.to_owned(),
    };
    Span { text, ..style.span.clone() }
}

/// HTML between the Markdown: its text, pictures, tables and lists, without the tags.
fn html_blocks(html: &str, blocks: &mut Vec<Block>) {
    fn finish(spans: &mut Vec<Span>, marker: &mut Option<String>, blocks: &mut Vec<Block>) {
        let mut spans = merged(std::mem::take(spans));
        if let Some(first) = spans.first_mut() {
            first.text = first.text.trim_start().to_owned();
        }
        if let Some(last) = spans.last_mut() {
            last.text = last.text.trim_end().to_owned();
        }
        spans.retain(|span| !span.text.is_empty());
        if spans.is_empty() {
            return;
        }
        blocks.push(match marker.take() {
            Some(marker) => Block::ListItem { marker, depth: 0, spans },
            None => Block::Paragraph(spans),
        });
    }

    let mut tags = HtmlTags::default();
    let mut style = HtmlStyle::default();
    let mut spans = Vec::new();
    let mut marker = None;
    let mut rows: Vec<Vec<Vec<Span>>> = Vec::new();
    // The next item's number, for the innermost list.
    let mut numbers: Vec<Option<u32>> = Vec::new();
    for part in html_parts(html) {
        let tag = match part {
            HtmlPart::Text(text) => {
                // Line breaks in the source are spaces.
                let mut words = text.split_whitespace().collect::<Vec<_>>().join(" ");
                if text.starts_with(char::is_whitespace) {
                    words.insert(0, ' ');
                }
                if text.ends_with(char::is_whitespace) && !words.ends_with(' ') {
                    words.push(' ');
                }
                spans.push(styled(&unescape(&words), &style));
                continue;
            }
            HtmlPart::Tag(tag) => tag,
        };
        let (name, attributes) = split_tag(tag);
        match name.as_str() {
            "br" => spans.push(styled("\n", &style)),
            "tr" => {
                finish(&mut spans, &mut marker, blocks);
                rows.push(Vec::new());
            }
            "td" | "th" => spans.clear(),
            "/td" | "/th" => {
                let mut cell = Vec::new();
                finish(&mut spans, &mut None, &mut cell);
                if let Some(row) = rows.last_mut() {
                    row.push(match cell.pop() {
                        Some(Block::Paragraph(spans)) => spans,
                        _ => Vec::new(),
                    });
                }
            }
            "/table" if rows.iter().any(|row| !row.is_empty()) => blocks.push(Block::Table {
                align: Vec::new(),
                rows: std::mem::take(&mut rows),
            }),
            // Inside a table's cell they would tear it apart.
            _ if !rows.is_empty() => {}
            "hr" => {
                finish(&mut spans, &mut marker, blocks);
                blocks.push(Block::Rule);
            }
            "img" => {
                if let Some(url) = attribute(attributes, "src") {
                    finish(&mut spans, &mut marker, blocks);
                    let alt = image_label(&attribute(attributes, "alt").unwrap_or_default(), &url);
                    blocks.push(Block::Image { alt, url });
                }
            }
            "ul" | "ol" => {
                finish(&mut spans, &mut marker, blocks);
                numbers.push((name == "ol").then_some(1));
            }
            "li" => {
                finish(&mut spans, &mut marker, blocks);
                marker = Some(match numbers.last_mut() {
                    Some(Some(number)) => {
                        *number += 1;
                        format!("{}.", *number - 1)
                    }
                    _ => "•".into(),
                });
            }
            name => {
                let name = name.trim_start_matches('/');
                if BLOCK_TAGS.contains(&name) || matches!(name, "summary" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6") {
                    finish(&mut spans, &mut marker, blocks);
                }
                if tag == "/ul" || tag == "/ol" {
                    numbers.pop();
                }
            }
        }
        if !tags.apply(tag, &mut style) {
            spans.push(styled(&format!("<{tag}>"), &style));
        }
    }
    finish(&mut spans, &mut marker, blocks);
}

fn image_label(alt: &str, url: &str) -> String {
    if alt.trim().is_empty() {
        url.rsplit(['/', '\\']).next().unwrap_or(url).to_owned()
    } else {
        alt.trim().to_owned()
    }
}

/// The address an attached picture's reference gets from [`resolve_context_links`].
pub const ATTACHMENT_LINK: &str = "attachment:";
const CONTEXT_LINK: &str = "context:";
const CONTEXT_HREF: &str = "](t3-context://v1/";

/// A prompt names what is attached as `![label](t3-context://v1/<kind>/<id>)`. The message's
/// context says what the id means: pictures become `attachment:<id>`, the rest `context:<path>`.
pub fn resolve_context_links(text: &str, context: &serde_json::Value) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(CONTEXT_HREF) {
        let href = &rest[at + CONTEXT_HREF.len()..];
        let Some((reference, after)) = href.split_once(')') else {
            break;
        };
        let id = reference.rsplit('/').next().unwrap_or_default();
        let record = context["records"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|record| record["contextId"].as_str() == Some(id));
        out.push_str(&rest[..at]);
        out.push_str("](");
        match record.and_then(|record| record["attachmentId"].as_str()) {
            Some(attachment) if reference.starts_with("image/") => {
                out.push_str(ATTACHMENT_LINK);
                out.push_str(attachment);
            }
            _ => {
                out.push_str(CONTEXT_LINK);
                out.push_str(
                    record
                        .and_then(|record| record["path"].as_str())
                        .filter(|path| !path.contains(')'))
                        .unwrap_or_default(),
                );
            }
        }
        out.push(')');
        rest = after;
    }
    out.push_str(rest);
    out
}

/// A user's message as written, only its resolved references as their labels. Pictures link to
/// `attachment:<id>`, files to their path.
pub fn user_spans(text: &str) -> Vec<Span> {
    let mut out: Vec<Span> = Vec::new();
    let plain = |out: &mut Vec<Span>, text: &str| {
        if !text.is_empty() {
            out.push(Span {
                text: text.to_owned(),
                ..Span::default()
            });
        }
    };
    let mut rest = text;
    loop {
        let found = [ATTACHMENT_LINK, CONTEXT_LINK]
            .iter()
            .filter_map(|prefix| rest.find(&format!("]({prefix}")))
            .min();
        let Some(at) = found else { break };
        let (Some(open), Some(length)) = (rest[..at].rfind('['), rest[at..].find(')')) else {
            break;
        };
        let target = &rest[at + 2..at + length];
        let start = open - usize::from(rest[..open].ends_with('!'));
        plain(&mut out, &rest[..start]);
        let link = match target.strip_prefix(CONTEXT_LINK) {
            Some(path) => Some(path).filter(|path| !path.is_empty()),
            None => Some(target),
        };
        out.push(Span {
            text: rest[open + 1..at].to_owned(),
            bold: link.is_none(),
            link: link.map(str::to_owned),
            ..Span::default()
        });
        rest = &rest[at + length + 1..];
    }
    plain(&mut out, rest);
    out
}

/// Neighbours with the same style become one span.
fn merged(spans: Vec<Span>) -> Vec<Span> {
    let mut merged: Vec<Span> = Vec::new();
    for span in spans {
        match merged.last_mut() {
            Some(last)
                if last.bold == span.bold
                    && last.italic == span.italic
                    && last.code == span.code
                    && last.strike == span.strike
                    && last.link == span.link =>
            {
                last.text.push_str(&span.text)
            }
            _ => merged.push(span),
        }
    }
    merged
}

impl Reader {
    fn spans(&self, nodes: &[Node]) -> Vec<Span> {
        let mut out = Vec::new();
        self.inline(nodes, &HtmlStyle::default(), &mut out);
        merged(out)
    }

    fn inline(&self, nodes: &[Node], style: &HtmlStyle, out: &mut Vec<Span>) {
        // Tags style what follows them, up to their end.
        let mut style = style.clone();
        let mut tags = HtmlTags::default();
        for node in nodes {
            let mut inner = style.clone();
            match node {
                Node::Text(text) => out.push(styled(&text.value, &style)),
                Node::InlineCode(code) => {
                    inner.span.code = true;
                    out.push(styled(&code.value, &inner));
                }
                Node::InlineMath(math) => {
                    inner.span.italic = true;
                    out.push(styled(&math::to_unicode(&math.value).replace('\n', "; "), &inner));
                }
                Node::Break(_) => out.push(styled("\n", &style)),
                Node::Strong(strong) => {
                    inner.span.bold = true;
                    self.inline(&strong.children, &inner, out);
                }
                Node::Emphasis(emphasis) => {
                    inner.span.italic = true;
                    self.inline(&emphasis.children, &inner, out);
                }
                Node::Delete(delete) => {
                    inner.span.strike = true;
                    self.inline(&delete.children, &inner, out);
                }
                Node::Link(link) => {
                    inner.span.link = Some(link.url.clone());
                    self.inline(&link.children, &inner, out);
                }
                Node::LinkReference(link) => {
                    inner.span.link = self.definitions.get(&link.identifier).cloned();
                    self.inline(&link.children, &inner, out);
                }
                Node::Image(image) => {
                    inner.span.link = Some(image.url.clone());
                    out.push(styled(&image_label(&image.alt, &image.url), &inner));
                }
                Node::ImageReference(image) => {
                    inner.span.link = self.definitions.get(&image.identifier).cloned();
                    out.push(styled(&image.alt, &inner));
                }
                Node::FootnoteReference(note) => {
                    let label = note.label.as_ref().unwrap_or(&note.identifier);
                    out.push(styled(&footnote_mark(label), &style));
                }
                Node::Html(html) => {
                    for part in html_parts(&html.value) {
                        match part {
                            HtmlPart::Tag(tag) if split_tag(tag).0 == "br" => out.push(styled("\n", &style)),
                            HtmlPart::Tag(tag) if tags.apply(tag, &mut style) => {}
                            HtmlPart::Tag(tag) => out.push(styled(&format!("<{tag}>"), &style)),
                            HtmlPart::Text(text) => out.push(styled(&unescape(text), &style)),
                        }
                    }
                }
                other => {
                    if let Some(children) = other.children() {
                        self.inline(children, &style, out);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pictures_are_blocks_of_their_own() {
        let blocks = parse("Before ![Shot](C:/tmp/shot.png) after\n\n- item ![](a/b.png)");
        let image = |alt: &str, url: &str| Block::Image {
            alt: alt.into(),
            url: url.into(),
        };
        assert!(matches!(&blocks[0], Block::Paragraph(spans) if spans[0].text == "Before "));
        assert_eq!(blocks[1], image("Shot", "C:/tmp/shot.png"));
        assert!(matches!(&blocks[2], Block::Paragraph(spans) if spans[0].text == " after"));
        assert!(matches!(&blocks[3], Block::ListItem { .. }));
        assert_eq!(
            blocks[4],
            Block::Indented { depth: 0, block: Box::new(image("b.png", "a/b.png")) }
        );
    }

    #[test]
    fn a_prompt_shows_what_is_attached_by_name() {
        let context = serde_json::json!({ "records": [
            { "contextId": "image_1", "kind": "image", "attachmentId": "att-1" },
            { "contextId": "file_1", "kind": "file", "path": "src/main.rs" },
        ] });
        let text = resolve_context_links(
            "Fix [x] ![a.png](t3-context://v1/image/image_1) in [main.rs](t3-context://v1/file/file_1) and [t](t3-context://v1/thread/gone)!",
            &context,
        );
        let spans = user_spans(&text);
        let shown: Vec<(&str, Option<&str>)> =
            spans.iter().map(|span| (span.text.as_str(), span.link.as_deref())).collect();
        assert_eq!(
            shown,
            [
                ("Fix [x] ", None),
                ("a.png", Some("attachment:att-1")),
                (" in ", None),
                ("main.rs", Some("src/main.rs")),
                (" and ", None),
                ("t", None),
                ("!", None),
            ]
        );
    }

    #[test]
    fn blocks_and_spans() {
        let blocks = parse(
            "# Title\n\nSome **bold** and `code`.\n\n- one\n- two\n  1. inner\n\n```rust\nfn main() {}\n```\n\n> quoted\n\n---\n\n| a | b |\n|---|---|\n| 1 | 2 |\n",
        );
        assert_eq!(
            blocks[0],
            Block::Heading(
                1,
                vec![Span {
                    text: "Title".into(),
                    ..Span::default()
                }]
            )
        );
        let Block::Paragraph(spans) = &blocks[1] else {
            panic!("{:?}", blocks[1])
        };
        assert_eq!(spans.len(), 5);
        assert!(spans[1].bold && spans[3].code);
        assert!(matches!(&blocks[2], Block::ListItem { marker, depth: 0, .. } if marker == "•"));
        assert!(matches!(&blocks[4], Block::ListItem { marker, depth: 1, .. } if marker == "1."));
        assert!(
            matches!(&blocks[5], Block::Code { language: Some(language), text } if language == "rust" && text == "fn main() {}")
        );
        assert!(matches!(blocks[6], Block::Quote { alert: None, .. }));
        assert_eq!(blocks[7], Block::Rule);
        assert!(matches!(&blocks[8], Block::Table { rows, .. } if rows.len() == 2 && rows[0].len() == 2));
    }

    /// The blocks' text, one line each, with markers and structure in short.
    fn outline(text: &str) -> Vec<String> {
        fn plain(spans: &[Span]) -> String {
            spans.iter().map(|span| span.text.as_str()).collect()
        }
        fn one(block: &Block) -> String {
            match block {
                Block::Paragraph(spans) => plain(spans),
                Block::Heading(level, spans) => format!("h{level} {}", plain(spans)),
                Block::ListItem { marker, depth, spans } => format!("{depth}{marker} {}", plain(spans)),
                Block::Quote { alert, blocks } => format!(
                    "{}> {}",
                    alert.map_or("", Alert::label),
                    blocks.iter().map(one).collect::<Vec<_>>().join(" / ")
                ),
                Block::Indented { depth, block } => format!("{depth}| {}", one(block)),
                Block::Math(text) => format!("math {text}"),
                Block::Code { text, .. } => format!("code {text}"),
                Block::Image { alt, url } => format!("image {alt} {url}"),
                Block::Rule => "---".into(),
                Block::Table { rows, .. } => rows
                    .iter()
                    .map(|row| row.iter().map(|cell| plain(cell)).collect::<Vec<_>>().join("|"))
                    .collect::<Vec<_>>()
                    .join(" / "),
            }
        }
        parse(text).iter().map(one).collect()
    }

    #[test]
    fn quotes_and_items_hold_blocks() {
        assert_eq!(
            outline("> [!WARNING]\n> Look **out**\n> - a\n>\n> > deep\n\n- one\n\n  more\n\n  ```\n  x\n  ```\n  - two"),
            ["Warning> Look out / 0• a / > deep", "0• one", "0| more", "0| code x", "1• two"]
        );
        assert_eq!(outline("> [!other] stays"), ["> [!other] stays"]);
    }

    #[test]
    fn tables_keep_their_alignment() {
        let blocks = parse("| a | b | c |\n|:--|:-:|--:|\n| 1 | 2 | 3 |");
        let Block::Table { align, .. } = &blocks[0] else { panic!("{blocks:?}") };
        assert_eq!(align, &[Align::Left, Align::Center, Align::Right]);
    }

    #[test]
    fn references_and_footnotes_resolve() {
        let blocks = parse("See [docs][d] and[^1].\n\n[d]: https://example.com\n[^1]: The note.");
        let Block::Paragraph(spans) = &blocks[0] else { panic!("{blocks:?}") };
        assert_eq!(spans[1].link.as_deref(), Some("https://example.com"));
        assert_eq!(outline("See[^1].\n\n[^1]: The note."), ["See¹.", "0¹ The note."]);
    }

    #[test]
    fn html_shows_as_what_it_means() {
        assert_eq!(
            outline("<details>\n<summary>More</summary>\n\nInner<br>text H<sub>2</sub>O and Vec<T>\n\n</details>\n\n<!-- gone -->"),
            ["More", "Inner\ntext H₂O and Vec<T>"]
        );
        assert_eq!(
            outline("<table>\n<tr><th>A</th><th>B</th></tr>\n<tr><td>1 &lt; 2</td><td></td></tr>\n</table>"),
            ["A|B / 1 < 2|"]
        );
        assert_eq!(outline("<ol>\n<li>x</li>\n<li>y</li>\n</ol>"), ["01. x", "02. y"]);
        assert_eq!(outline("<p align=\"center\"><img alt=\"Logo\" src=\"a.png\"></p>"), ["image Logo a.png"]);
        let blocks = parse("a <b>bold <a href=\"https://x.y\">link</a></b> end < 3");
        let Block::Paragraph(spans) = &blocks[0] else { panic!("{blocks:?}") };
        assert!(spans[1].bold && spans[2].link.as_deref() == Some("https://x.y") && !spans[3].bold);
    }

    #[test]
    fn formulas_but_not_money() {
        assert_eq!(outline("So $x^2$ and \\(a_1\\).\n\n$$\nE = mc^2\n$$\n\n\\[ a \\]"), ["So x² and a₁.", "math E = mc²", "math a"]);
        assert_eq!(outline("From $5 for **one** to $10, `\\(x\\)`"), ["From $5 for one to $10, \\(x\\)"]);
        assert_eq!(outline("```\n\\[ a \\]\n```\n\\[\nb\n\\]"), ["code \\[ a \\]", "math b"]);
    }
}
