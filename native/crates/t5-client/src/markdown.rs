//! Chat Markdown as simple blocks both native apps can draw: paragraphs, headings, list items,
//! quotes, code blocks, rules and tables (as rows of cells). Parsed with GitHub's flavour, as the
//! web app does.

use markdown::mdast::Node;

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
    Quote(Vec<Span>),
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
    /// The first row is the header.
    Table(Vec<Vec<Vec<Span>>>),
}

/// Parses `text`; text that is not valid Markdown comes back as one paragraph.
pub fn parse(text: &str) -> Vec<Block> {
    let Ok(root) = markdown::to_mdast(text, &markdown::ParseOptions::gfm()) else {
        return vec![Block::Paragraph(vec![Span {
            text: text.to_owned(),
            ..Span::default()
        }])];
    };
    let mut blocks = Vec::new();
    flow(&root, 0, &mut blocks);
    blocks
}

fn flow(node: &Node, depth: usize, blocks: &mut Vec<Block>) {
    match node {
        Node::Root(root) => root
            .children
            .iter()
            .for_each(|child| flow(child, depth, blocks)),
        Node::Paragraph(paragraph) => {
            // Pictures leave the text they stand in and become blocks of their own.
            let mut text = 0;
            let push_text = |nodes: &[Node], blocks: &mut Vec<Block>| {
                let spans = spans(nodes);
                if spans.iter().any(|span| !span.text.trim().is_empty()) {
                    blocks.push(Block::Paragraph(spans));
                }
            };
            for (index, child) in paragraph.children.iter().enumerate() {
                if let Some(image) = image_block(child) {
                    push_text(&paragraph.children[text..index], blocks);
                    blocks.push(image);
                    text = index + 1;
                }
            }
            push_text(&paragraph.children[text..], blocks);
        }
        Node::Heading(heading) => {
            blocks.push(Block::Heading(heading.depth, spans(&heading.children)))
        }
        Node::Code(code) => blocks.push(Block::Code {
            language: code.lang.clone(),
            text: code.value.clone(),
        }),
        Node::ThematicBreak(_) => blocks.push(Block::Rule),
        Node::Blockquote(quote) => {
            let mut inner = Vec::new();
            quote
                .children
                .iter()
                .for_each(|child| flow(child, depth, &mut inner));
            for block in inner {
                blocks.push(match block {
                    Block::Paragraph(spans) | Block::Heading(_, spans) => Block::Quote(spans),
                    other => other,
                });
            }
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
                let mut first = true;
                for child in &item.children {
                    match child {
                        Node::Paragraph(paragraph) if first => {
                            blocks.push(Block::ListItem {
                                marker: marker.clone(),
                                depth,
                                spans: spans(
                                    &paragraph
                                        .children
                                        .iter()
                                        .filter(|child| image_block(child).is_none())
                                        .cloned()
                                        .collect::<Vec<_>>(),
                                ),
                            });
                            blocks.extend(paragraph.children.iter().filter_map(image_block));
                            first = false;
                        }
                        Node::List(_) => flow(child, depth + 1, blocks),
                        other => flow(other, depth + 1, blocks),
                    }
                }
                if first {
                    blocks.push(Block::ListItem {
                        marker,
                        depth,
                        spans: Vec::new(),
                    });
                }
            }
        }
        Node::Table(table) => {
            let rows = table
                .children
                .iter()
                .filter_map(|row| match row {
                    Node::TableRow(row) => Some(
                        row.children
                            .iter()
                            .map(|cell| match cell {
                                Node::TableCell(cell) => spans(&cell.children),
                                _ => Vec::new(),
                            })
                            .collect(),
                    ),
                    _ => None,
                })
                .collect();
            blocks.push(Block::Table(rows));
        }
        Node::Html(html) => blocks.push(Block::Paragraph(vec![Span {
            text: html.value.clone(),
            ..Span::default()
        }])),
        Node::Math(math) => blocks.push(Block::Code {
            language: Some("math".into()),
            text: math.value.clone(),
        }),
        other => {
            if let Some(children) = other.children() {
                children.iter().for_each(|child| flow(child, depth, blocks));
            }
        }
    }
}

/// A picture, also one that is itself a link.
fn image_block(node: &Node) -> Option<Block> {
    match node {
        Node::Image(image) => Some(Block::Image {
            alt: image_label(&image.alt, &image.url),
            url: image.url.clone(),
        }),
        Node::Link(link) if link.children.len() == 1 => image_block(&link.children[0]),
        _ => None,
    }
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

fn spans(nodes: &[Node]) -> Vec<Span> {
    let mut out = Vec::new();
    inline(nodes, &Span::default(), &mut out);
    // Neighbours with the same style become one span.
    let mut merged: Vec<Span> = Vec::new();
    for span in out {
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

fn inline(nodes: &[Node], style: &Span, out: &mut Vec<Span>) {
    let push = |out: &mut Vec<Span>, text: &str, style: &Span| {
        out.push(Span {
            text: text.to_owned(),
            ..style.clone()
        })
    };
    for node in nodes {
        match node {
            Node::Text(text) => push(out, &text.value, style),
            Node::InlineCode(code) => push(
                out,
                &code.value,
                &Span {
                    code: true,
                    ..style.clone()
                },
            ),
            Node::InlineMath(math) => push(
                out,
                &math.value,
                &Span {
                    code: true,
                    ..style.clone()
                },
            ),
            Node::Break(_) => push(out, "\n", style),
            Node::Strong(strong) => inline(
                &strong.children,
                &Span {
                    bold: true,
                    ..style.clone()
                },
                out,
            ),
            Node::Emphasis(emphasis) => inline(
                &emphasis.children,
                &Span {
                    italic: true,
                    ..style.clone()
                },
                out,
            ),
            Node::Delete(delete) => inline(
                &delete.children,
                &Span {
                    strike: true,
                    ..style.clone()
                },
                out,
            ),
            Node::Link(link) => inline(
                &link.children,
                &Span {
                    link: Some(link.url.clone()),
                    ..style.clone()
                },
                out,
            ),
            Node::Image(image) => push(
                out,
                &image_label(&image.alt, &image.url),
                &Span {
                    link: Some(image.url.clone()),
                    ..style.clone()
                },
            ),
            Node::Html(html) => push(out, &html.value, style),
            other => {
                if let Some(children) = other.children() {
                    inline(children, style, out);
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
        assert_eq!(blocks[4], image("b.png", "a/b.png"));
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
        assert!(matches!(blocks[6], Block::Quote(_)));
        assert_eq!(blocks[7], Block::Rule);
        assert!(matches!(&blocks[8], Block::Table(rows) if rows.len() == 2 && rows[0].len() == 2));
    }
}
