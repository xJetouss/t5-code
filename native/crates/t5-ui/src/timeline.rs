//! A thread's messages as the web app's `MessagesTimeline` shows them: the user's turns in a
//! bubble on the right, answers as Markdown (`ChatMarkdown`), and the agent's work as one-line
//! rows (`TimelineWorkEntryRow`) that open to show output or a diff. A finished turn's work folds
//! behind one "N tool calls" row, like the web app's work groups.

use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex, OnceLock};

use gpui::{
    AnyElement, ElementId, Font, FontStyle, FontWeight, InteractiveElement, InteractiveText,
    IntoElement, ParentElement, ScrollHandle, SharedString, StatefulInteractiveElement,
    StrikethroughStyle, Styled, StyledText, TextRun, div, prelude::FluentBuilder, px, relative,
};
use t5_client::markdown::{Alert, Align, Block, Span};
use t5_client::{Chat, ChatMessage, DiffLine, ToolCall, ToolKind};

use crate::theme::{P, c};
use crate::views::icon;

macro_rules! icon_path {
    ($name:literal) => {
        concat!("icons/", $name, ".svg")
    };
}

/// `--chat-content-max-width`: 46rem.
pub const CHAT_MAX_WIDTH: f32 = 736.;
pub const SANS: &str = "Segoe UI";
/// The web app's mono stack resolves to Consolas on Windows.
pub const MONO: &str = "Consolas";

/// Rows and folds the user opened, by key; shared by every pane and window.
fn expanded() -> &'static Mutex<HashSet<String>> {
    static EXPANDED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    EXPANDED.get_or_init(Default::default)
}

fn is_expanded(key: &str) -> bool {
    expanded().lock().is_ok_and(|set| set.contains(key))
}

fn toggle(key: &str) {
    if let Ok(mut set) = expanded().lock()
        && !set.remove(key)
    {
        set.insert(key.to_owned());
    }
}

/// Parsed Markdown by text, so a long chat is not parsed again on every frame.
fn parsed(text: &str) -> Arc<Vec<Block>> {
    static CACHE: OnceLock<Mutex<HashMap<u64, Arc<Vec<Block>>>>> = OnceLock::new();
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut hasher);
    let key = hasher.finish();
    let cache = CACHE.get_or_init(Default::default);
    if let Some(found) = cache.lock().ok().and_then(|cache| cache.get(&key).cloned()) {
        return found;
    }
    let blocks = Arc::new(t5_client::markdown::parse(text));
    if let Ok(mut cache) = cache.lock() {
        // Streaming answers add an entry per delta; start over rather than grow without end.
        if cache.len() > 4096 {
            cache.clear();
        }
        cache.insert(key, blocks.clone());
    }
    blocks
}

fn alpha(rgba: u32, value: u32) -> gpui::Hsla {
    c((rgba & 0xffff_ff00) | value)
}

/// A thread's messages, or what shows while they load.
pub(crate) fn chat_body(
    id: &'static str,
    exists: bool,
    chat: Option<&Chat>,
    running: bool,
    scroll: &ScrollHandle,
) -> AnyElement {
    let notice = |text: &'static str| {
        div()
            .flex_1()
            .flex()
            .items_center()
            .justify_center()
            .text_size(px(13.))
            .text_color(c(P.muted_foreground))
            .child(text)
            .into_any_element()
    };
    if !exists {
        return notice("This thread is no longer there.");
    }
    let Some(chat) = chat.filter(|chat| chat.loaded) else {
        return notice("Loading the thread …");
    };
    div()
        .id(id)
        .flex_1()
        .min_h_0()
        .overflow_y_scroll()
        .track_scroll(scroll)
        .child(column(id, chat, running))
        .into_any_element()
}

/// One row of the timeline, before it is drawn.
enum Row<'a> {
    Message(&'a ChatMessage),
    Work(Vec<&'a ChatMessage>),
}

/// Messages with each run of tool calls gathered into one group.
fn rows(messages: &[ChatMessage]) -> Vec<Row<'_>> {
    let mut rows: Vec<Row> = Vec::new();
    for message in messages {
        if message.tool.is_some() {
            if let Some(Row::Work(group)) = rows.last_mut() {
                group.push(message);
            } else {
                rows.push(Row::Work(vec![message]));
            }
        } else {
            rows.push(Row::Message(message));
        }
    }
    rows
}

fn column(pane: &'static str, chat: &Chat, running: bool) -> impl IntoElement {
    let mut column = div()
        .mx_auto()
        .w_full()
        .max_w(px(CHAT_MAX_WIDTH + 40.))
        .flex()
        .flex_col()
        .pt(px(20.))
        .pb(px(24.))
        .px(px(20.));
    if chat.messages.is_empty() {
        column = column.child(
            div()
                .text_size(px(13.))
                .text_color(c(P.muted_foreground))
                .child("No messages yet."),
        );
    }
    let rows = rows(&chat.messages);
    let count = rows.len();
    for (index, row) in rows.into_iter().enumerate() {
        let last = index + 1 == count;
        column = column.child(match row {
            Row::Message(message) if message.role == "user" => {
                div().pb(px(16.)).child(user_message(message))
            }
            Row::Message(message) => div().pb(px(16.)).child(assistant_message(pane, message)),
            Row::Work(group) => div()
                .pb(px(8.))
                .child(work_group(pane, &group, running && last)),
        });
    }
    column
}

/// `UserMessageRow`: a `rounded-2xl` bubble in the message surface, at most 80 % wide.
fn user_message(message: &ChatMessage) -> impl IntoElement {
    div().flex().justify_end().child(
        div()
            .max_w(relative(0.8))
            .px(px(14.))
            .py(px(9.))
            .rounded(px(16.))
            .bg(c(P.message_surface))
            .text_size(px(14.))
            .line_height(px(22.))
            .text_color(c(P.message_foreground))
            .child(
                t5_client::markdown::user_spans(&message.text)
                    .into_iter()
                    .map(|span| span.text)
                    .collect::<String>(),
            ),
    )
}

fn assistant_message(pane: &'static str, message: &ChatMessage) -> AnyElement {
    if message.text.is_empty() && message.streaming {
        return div()
            .text_size(px(14.))
            .text_color(c(P.secondary_label))
            .child("Thinking …")
            .into_any_element();
    }
    markdown_view(&format!("{pane}-{}", message.id), &message.text)
}

/// A run of tool calls: the rows themselves while they run, else folded behind one row.
fn work_group(pane: &'static str, group: &[&ChatMessage], live: bool) -> AnyElement {
    let key = format!("{pane}-work-{}", group[0].id);
    let busy = live
        || group
            .iter()
            .any(|message| message.tool.as_ref().is_some_and(tool_running));
    let mut list = div().flex().flex_col();
    if group.len() < 2 || busy {
        for message in group {
            list = list.child(tool_row(pane, message));
        }
        return list.into_any_element();
    }
    let open = is_expanded(&key);
    let failed = group
        .iter()
        .filter(|message| message.tool.as_ref().is_some_and(|tool| tool_failed(&tool)))
        .count();
    let mut label = format!("{} tool calls", group.len());
    if failed > 0 {
        label.push_str(&format!(" · {failed} failed"));
    }
    list = list.child(
        line(
            ElementId::Name(key.clone().into()),
            icon(icon_path!("list-checks"), 16., P.secondary_label).into_any_element(),
            div().child(label).into_any_element(),
            true,
            open,
        )
        .on_click(move |_, window, _| {
            toggle(&key);
            window.refresh();
        }),
    );
    if open {
        let mut rows = div().flex().flex_col().pl(px(16.));
        for message in group {
            rows = rows.child(tool_row(pane, message));
        }
        list = list.child(rows);
    }
    list.into_any_element()
}

fn tool_running(tool: &ToolCall) -> bool {
    tool.status == "inProgress" || tool.status == "in_progress" || tool.status == "running"
}

fn tool_failed(tool: &&ToolCall) -> bool {
    tool.status == "failed" || tool.status == "declined"
}

fn tool_icon(tool: &ToolCall) -> &'static str {
    match tool.kind {
        ToolKind::Command => icon_path!("terminal"),
        ToolKind::FileChange => icon_path!("pencil"),
        ToolKind::Search => icon_path!("search"),
        ToolKind::Todo => icon_path!("list-checks"),
        ToolKind::Notice => icon_path!("info"),
        ToolKind::Other => icon_path!("wrench"),
    }
}

/// `WorkLogLine`: a 24 px icon column, the label in the secondary label colour, then what
/// trails it (a chevron that turns when open).
fn line(
    id: ElementId,
    lead: AnyElement,
    label: AnyElement,
    expandable: bool,
    open: bool,
) -> gpui::Stateful<gpui::Div> {
    let group: SharedString = format!("{id}-row").into();
    div()
        .id(id)
        .group(group.clone())
        .flex()
        .items_center()
        .gap(px(6.))
        .min_h(px(24.))
        .py(px(2.))
        .px(px(2.))
        .rounded(px(6.))
        .text_size(px(14.))
        .line_height(px(22.))
        .when(expandable, |el| el.cursor_pointer())
        .child(
            div()
                .flex()
                .items_center()
                .justify_center()
                .size(px(24.))
                .flex_shrink_0()
                .child(lead),
        )
        .child(
            div()
                .flex_1()
                .min_w_0()
                .overflow_hidden()
                .whitespace_nowrap()
                .text_ellipsis()
                .text_color(c(P.secondary_label))
                .child(label),
        )
        .when(expandable, |el| {
            el.child(
                div()
                    .flex_shrink_0()
                    .when(!open, |el| {
                        el.invisible().group_hover(group.clone(), |el| el.visible())
                    })
                    .child(icon(
                        if open {
                            icon_path!("chevron-down")
                        } else {
                            icon_path!("chevron-right")
                        },
                        12.,
                        P.muted_foreground,
                    )),
            )
        })
}

/// One tool call as a row; click opens its output, todo list or diff.
fn tool_row(pane: &'static str, message: &ChatMessage) -> AnyElement {
    let Some(tool) = &message.tool else {
        return div().into_any_element();
    };
    let failed = tool_failed(&tool);
    let key = format!("{pane}-tool-{}", message.id);
    let has_details = match tool.kind {
        ToolKind::Command | ToolKind::Todo => !tool.output.is_empty(),
        ToolKind::FileChange => !tool.diff.is_empty(),
        _ => tool.detail.lines().count() > 1 || !tool.output.is_empty(),
    };
    let open = has_details && is_expanded(&key);
    let first_line = tool.detail.lines().next().unwrap_or_default().to_owned();
    let mut label = div().flex().items_baseline().gap(px(6.)).min_w_0();
    if !tool.title.is_empty() {
        label = label.child(
            div()
                .flex_shrink_0()
                .text_color(c(if failed {
                    P.destructive_foreground
                } else {
                    P.foreground & 0xffff_ffbf
                }))
                .child(tool.title.clone()),
        );
    }
    if !first_line.is_empty() {
        let detail = div()
            .min_w_0()
            .overflow_hidden()
            .text_ellipsis()
            .child(first_line);
        label = label.child(if tool.kind == ToolKind::Command {
            detail.font_family(MONO).text_size(px(13.))
        } else {
            detail
        });
    }
    if tool.kind == ToolKind::FileChange && (tool.additions > 0 || tool.deletions > 0) {
        label = label
            .child(
                div()
                    .flex_shrink_0()
                    .text_color(c(P.success_foreground))
                    .child(format!("+{}", tool.additions)),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .text_color(c(P.destructive_foreground))
                    .child(format!("−{}", tool.deletions)),
            );
    }
    let lead = if tool_running(tool) {
        icon(icon_path!("loader"), 16., P.secondary_label).into_any_element()
    } else if failed {
        icon(icon_path!("circle-alert"), 16., P.destructive_foreground).into_any_element()
    } else {
        icon(tool_icon(tool), 16., P.secondary_label).into_any_element()
    };
    let row_key = key.clone();
    let mut row = div().flex().flex_col().child(
        line(
            ElementId::Name(key.into()),
            lead,
            label.into_any_element(),
            has_details,
            open,
        )
        .when(has_details, |el| {
            el.on_click(move |_, window, _| {
                toggle(&row_key);
                window.refresh();
            })
        }),
    );
    if open {
        row = row.child(div().ml(px(30.)).mt(px(2.)).mb(px(6.)).child(details(tool)));
    }
    row.into_any_element()
}

fn mono(el: gpui::Div) -> gpui::Div {
    el.font_family(MONO).text_size(px(12.)).line_height(px(18.))
}

/// What an open row shows: a command's output, the todo list, the diff, or the full detail.
fn details(tool: &ToolCall) -> AnyElement {
    let panel = || {
        mono(div())
            .px(px(12.))
            .py(px(8.))
            .rounded(px(8.))
            .bg(alpha(P.input, 0x09))
            .border_1()
            .border_color(c(P.border))
            .text_color(c(P.muted_foreground))
    };
    match tool.kind {
        ToolKind::Command => panel()
            .max_h(px(384.))
            .overflow_hidden()
            .child(tool.output.clone())
            .into_any_element(),
        ToolKind::Todo => div()
            .text_size(px(14.))
            .text_color(c(P.foreground & 0xffff_ffcc))
            .child(tool.output.clone())
            .into_any_element(),
        ToolKind::FileChange => {
            let mut lines = mono(div())
                .flex()
                .flex_col()
                .py(px(6.))
                .rounded(px(8.))
                .border_1()
                .border_color(c(P.border))
                .bg(alpha(P.input, 0x09))
                .overflow_hidden();
            for diff in tool.diff.iter().take(400) {
                let (text, color, band) = match diff {
                    DiffLine::Hunk(text) => (text.clone(), P.info_foreground, None),
                    DiffLine::Added(text) => (
                        format!("+ {text}"),
                        P.foreground,
                        Some(alpha(P.success, 0x26)),
                    ),
                    DiffLine::Removed(text) => (
                        format!("- {text}"),
                        P.foreground,
                        Some(alpha(P.destructive, 0x26)),
                    ),
                    DiffLine::Context(text) => (format!("  {text}"), P.muted_foreground, None),
                };
                lines = lines.child(
                    div()
                        .px(px(12.))
                        .text_color(c(color))
                        .when_some(band, |el, band| el.bg(band))
                        .child(text),
                );
            }
            if tool.diff.len() > 400 {
                lines = lines.child(
                    div()
                        .px(px(12.))
                        .text_color(c(P.muted_foreground))
                        .child(format!("… {} more lines", tool.diff.len() - 400)),
                );
            }
            lines.into_any_element()
        }
        _ => {
            let text = if tool.output.is_empty() {
                tool.detail.clone()
            } else {
                format!("{}\n\n{}", tool.detail, tool.output)
            };
            panel().child(text).into_any_element()
        }
    }
}

/// Spans as one wrapping text: bold, italic, inline code in the mono font on a tint, links in
/// the info colour (clickable), struck text.
fn spans_text(id: String, spans: &[Span], color: u32, weight: FontWeight) -> AnyElement {
    let mut text = String::new();
    let mut runs = Vec::new();
    let mut links: Vec<(std::ops::Range<usize>, String)> = Vec::new();
    for span in spans {
        if span.text.is_empty() {
            continue;
        }
        let start = text.len();
        text.push_str(&span.text);
        let font = Font {
            family: if span.code { MONO } else { SANS }.into(),
            weight: if span.bold { FontWeight::BOLD } else { weight },
            style: if span.italic {
                FontStyle::Italic
            } else {
                FontStyle::Normal
            },
            ..gpui::font(SANS)
        };
        runs.push(TextRun {
            len: span.text.len(),
            font,
            color: c(if span.link.is_some() {
                P.info_foreground
            } else {
                color
            }),
            background_color: span.code.then(|| alpha(P.foreground, 0x1a)),
            underline: None,
            strikethrough: span.strike.then_some(StrikethroughStyle {
                thickness: px(1.),
                ..Default::default()
            }),
        });
        if let Some(link) = &span.link {
            links.push((start..text.len(), link.clone()));
        }
    }
    if text.is_empty() {
        return div().into_any_element();
    }
    let styled = StyledText::new(text).with_runs(runs);
    if links.is_empty() {
        return styled.into_any_element();
    }
    let ranges: Vec<_> = links.iter().map(|(range, _)| range.clone()).collect();
    let targets: Vec<String> = links.into_iter().map(|(_, target)| target).collect();
    InteractiveText::new(ElementId::Name(id.into()), styled)
        .on_click(ranges, move |index, _, cx| {
            if let Some(target) = targets.get(index)
                && (target.starts_with("http://")
                    || target.starts_with("https://")
                    || target.starts_with("mailto:"))
            {
                cx.open_url(target);
            }
        })
        .into_any_element()
}

/// An answer's Markdown, sized like `.chat-markdown`: 14 px text at `leading-relaxed`, 0.65 rem
/// between blocks, headings at 20 / 18 / 16 / 14 px, code blocks with a language line.
pub(crate) fn markdown_view(id: &str, text: &str) -> AnyElement {
    blocks_view(id, &parsed(text), P.foreground & 0xffff_ffe6)
}

fn blocks_view(id: &str, blocks: &[Block], body: u32) -> AnyElement {
    let mut column = div()
        .flex()
        .flex_col()
        .min_w_0()
        .text_size(px(14.))
        .line_height(px(23.))
        .text_color(c(body));
    for (index, block) in blocks.iter().enumerate() {
        let first = index == 0;
        let gap = |el: gpui::Div, top: f32| if first { el } else { el.mt(px(top)) };
        let key = format!("{id}-{index}");
        let element: AnyElement = match block {
            Block::Paragraph(spans) => gap(div(), 10.)
                .child(spans_text(key, spans, body, FontWeight::NORMAL))
                .into_any_element(),
            Block::Heading(level, spans) => gap(div(), 20.)
                .mb(px(-2.))
                .text_size(px(match level {
                    1 => 20.,
                    2 => 18.,
                    3 => 16.,
                    _ => 14.,
                }))
                .line_height(relative(1.3))
                .child(spans_text(
                    key,
                    spans,
                    if *level >= 6 {
                        P.muted_foreground
                    } else {
                        P.foreground
                    },
                    FontWeight::SEMIBOLD,
                ))
                .into_any_element(),
            Block::ListItem {
                marker,
                depth,
                spans,
            } => {
                let follows_item = index > 0 && matches!(blocks[index - 1], Block::ListItem { .. });
                gap(div(), if follows_item { 4. } else { 10. })
                    .flex()
                    .pl(px(*depth as f32 * 20.))
                    .child(
                        div()
                            .w(px(20.))
                            .flex_shrink_0()
                            .text_color(c(P.muted_foreground))
                            .child(marker.clone()),
                    )
                    .child(div().flex_1().min_w_0().child(spans_text(
                        key,
                        spans,
                        body,
                        FontWeight::NORMAL,
                    )))
                    .into_any_element()
            }
            Block::Quote { alert, blocks } => {
                let tone = alert.map(|alert| match alert {
                    Alert::Note => P.info,
                    Alert::Tip => P.success,
                    Alert::Important => P.primary,
                    Alert::Warning => P.warning,
                    Alert::Caution => P.destructive,
                });
                gap(div(), 10.)
                    .pl(px(12.))
                    .border_l_2()
                    .border_color(c(tone.unwrap_or(P.border)))
                    .when_some(alert.zip(tone), |el, (alert, tone)| {
                        el.child(
                            div()
                                .text_color(c(tone))
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(alert.label()),
                        )
                    })
                    .child(blocks_view(
                        &key,
                        blocks,
                        if alert.is_some() { body } else { P.muted_foreground },
                    ))
                    .into_any_element()
            }
            Block::Indented { depth, block } => gap(div(), 10.)
                .pl(px(*depth as f32 * 20. + 20.))
                .child(blocks_view(&key, std::slice::from_ref(&**block), body))
                .into_any_element(),
            Block::Math(text) => gap(div(), 10.)
                .flex()
                .flex_col()
                .items_center()
                .italic()
                .children(text.lines().map(|line| div().child(line.to_owned())))
                .into_any_element(),
            Block::Code { language, text } => gap(div(), 10.)
                .flex()
                .flex_col()
                .rounded(px(8.))
                .bg(alpha(P.input, 0x09))
                .border_1()
                .border_color(c(P.border & 0xffff_ffb3))
                .overflow_hidden()
                .child(
                    div()
                        .pt(px(6.))
                        .px(px(12.))
                        .font_family(MONO)
                        .text_size(px(11.))
                        .line_height(px(16.))
                        .text_color(alpha(P.foreground, 0xb8))
                        .child(language.clone().unwrap_or_else(|| "text".into())),
                )
                .child(
                    div()
                        .id(ElementId::Name(format!("{key}-code").into()))
                        .px(px(14.))
                        .pt(px(4.))
                        .pb(px(12.))
                        .font_family(MONO)
                        .text_size(px(13.))
                        .line_height(px(19.))
                        .text_color(c(P.foreground))
                        .overflow_x_scroll()
                        .child(div().whitespace_nowrap().children(
                            text.trim_end_matches('\n').split('\n').map(|line| {
                                div().child(if line.is_empty() {
                                    " ".to_owned()
                                } else {
                                    line.replace('\t', "    ")
                                })
                            }),
                        )),
                )
                .into_any_element(),
            Block::Image { alt, url } => {
                let span = Span {
                    text: alt.clone(),
                    link: Some(url.clone()),
                    ..Span::default()
                };
                gap(div(), 10.)
                    .child(spans_text(key, &[span], body, FontWeight::NORMAL))
                    .into_any_element()
            }
            Block::Rule => gap(div(), 16.)
                .mb(px(6.))
                .h(px(1.))
                .bg(c(P.border))
                .into_any_element(),
            Block::Table { align, rows } => {
                let mut table = gap(div(), 10.)
                    .flex()
                    .flex_col()
                    .border_1()
                    .border_color(c(P.border))
                    .rounded(px(8.))
                    .overflow_hidden();
                for (row_index, row) in rows.iter().enumerate() {
                    let mut line = div()
                        .flex()
                        .when(row_index == 0, |el| el.bg(c(P.muted)))
                        .when(row_index > 0, |el| {
                            el.border_t_1().border_color(c(P.border))
                        });
                    for (cell_index, cell) in row.iter().enumerate() {
                        line = line.child(div().flex_1().min_w_0().px(px(10.)).py(px(5.)).map(|el| {
                            match align.get(cell_index) {
                                Some(Align::Center) => el.text_center(),
                                Some(Align::Right) => el.text_right(),
                                _ => el,
                            }
                        }).child(
                            spans_text(
                                format!("{key}-{row_index}-{cell_index}"),
                                cell,
                                body,
                                if row_index == 0 {
                                    FontWeight::SEMIBOLD
                                } else {
                                    FontWeight::NORMAL
                                },
                            ),
                        ));
                    }
                    table = table.child(line);
                }
                table.into_any_element()
            }
        };
        column = column.child(element);
    }
    column.into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: &str, tool: bool) -> ChatMessage {
        ChatMessage {
            id: id.into(),
            role: if tool { "tool" } else { "assistant" }.into(),
            text: String::new(),
            streaming: false,
            created_at: String::new(),
            tool: tool.then(ToolCall::default),
            images: Vec::new(),
        }
    }

    #[test]
    fn tool_calls_in_a_row_form_one_group() {
        let messages = [
            message("a", false),
            message("b", true),
            message("c", true),
            message("d", false),
            message("e", true),
        ];
        let shapes: Vec<usize> = rows(&messages)
            .iter()
            .map(|row| match row {
                Row::Message(_) => 0,
                Row::Work(group) => group.len(),
            })
            .collect();
        assert_eq!(shapes, [0, 2, 0, 1]);
    }

    #[test]
    fn rows_open_and_close() {
        assert!(!is_expanded("test-row"));
        toggle("test-row");
        assert!(is_expanded("test-row"));
        toggle("test-row");
        assert!(!is_expanded("test-row"));
    }
}
