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
        Node::Paragraph(paragraph) => blocks.push(Block::Paragraph(spans(&paragraph.children))),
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
                                spans: spans(&paragraph.children),
                            });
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
            Node::Image(image) => push(out, &format!("[{}]", image.alt), style),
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
