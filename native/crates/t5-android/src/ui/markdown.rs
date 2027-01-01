//! Markdown as drawn lines ([`Piece`]s): text with its styles, lists, quotes, code blocks and
//! tables. A table wider than the screen scrolls sideways under the finger.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::rc::Rc;

use t5_client::markdown::{Alert, Align, Block, Span};
use tiny_skia::{Pixmap, Rect};

use super::{App, Piece, Run, STEP_INDENT, fill_rect, files, link_action, round_rect, sheets, stroke_round_rect, Action};
use crate::highlight::{Tone, highlight};
use crate::i18n::t;
use crate::text::Weight;

/// The room left and right of a cell's text, and above and below it, in dp.
const CELL_X: f32 = 10.0;
const CELL_Y: f32 = 6.0;

/// One row of a table; the rows share their columns.
pub(super) struct TableRow {
    /// Which table it is, for how far it is scrolled sideways.
    key: u64,
    /// Where each column starts, and at last where the table ends.
    edges: Rc<Vec<f32>>,
    /// The lines of each cell with their place in the column.
    cells: Vec<Vec<(f32, Vec<Run>)>>,
    line_height: f32,
    header: bool,
    last: bool,
}

/// A table on the screen that scrolls sideways.
pub(super) struct WideTable {
    pub area: Rect,
    pub key: u64,
    pub max: f32,
}

/// A web address or mail link, which another app opens.
pub(super) fn is_web_link(target: &str) -> bool {
    ["https://", "http://", "mailto:"].iter().any(|scheme| {
        target.get(..scheme.len()).is_some_and(|start| start.eq_ignore_ascii_case(scheme))
    })
}

impl Piece {
    /// Moves the line and all that belongs to it to the right.
    pub(super) fn shift(&mut self, by: f32) {
        self.indent += by;
        self.left += by;
        for (x, _) in &mut self.bars {
            *x += by;
        }
    }

    /// The runs of the line, or of a table row's cells.
    #[cfg(test)]
    pub(super) fn all_runs(&self) -> impl Iterator<Item = &Run> {
        let cells = self.table.iter().flat_map(|row| row.cells.iter().flatten()).flat_map(|(_, runs)| runs);
        self.runs.iter().chain(cells)
    }

    pub(super) fn recolor(&mut self, color: u32) {
        let cells = self.table.iter_mut().flat_map(|row| row.cells.iter_mut().flatten()).flat_map(|(_, runs)| runs);
        for run in self.runs.iter_mut().chain(cells) {
            run.color = color;
        }
    }
}

impl App {
    /// A word wider than the line (a long path) in parts that fit; other words as they are.
    fn break_word<'a>(&self, word: &'a str, size: f32, weight: Weight, max_width: f32) -> Vec<&'a str> {
        // The space after a word may hang over the edge.
        if self.fonts.width(word.trim_end(), size, weight) <= max_width {
            return vec![word];
        }
        let mut parts = Vec::new();
        let (mut start, mut width) = (0, 0.0);
        for (at, ch) in word.char_indices() {
            let advance = self.fonts.width(&word[at..at + ch.len_utf8()], size, weight);
            if width + advance > max_width && at > start {
                parts.push(&word[start..at]);
                (start, width) = (at, 0.0);
            }
            width += advance;
        }
        parts.push(&word[start..]);
        parts
    }

    /// Breaks styled spans into lines of runs no wider than `max_width`.
    pub(super) fn wrap_spans(
        &self,
        spans: &[Span],
        size: f32,
        max_width: f32,
        base: Weight,
        color: u32,
    ) -> Vec<Vec<Run>> {
        let p = self.palette;
        let mut lines: Vec<Vec<Run>> = vec![Vec::new()];
        let mut width = 0.0;
        for span in spans {
            let weight = if span.code {
                Weight::Mono
            } else if span.bold {
                Weight::Bold
            } else {
                base
            };
            // Links and code spans that name a local file open it when tapped.
            let link = match &span.link {
                Some(target) if is_web_link(target) => Some(target.clone()),
                _ if self.plain.open => None,
                Some(target) if target.starts_with(t5_client::markdown::ATTACHMENT_LINK) => {
                    Some(format!("{target}|{}", span.text))
                }
                Some(target) => files::link_target(target),
                None if span.code => files::path_target(&span.text),
                None => None,
            };
            let underline = span.link.is_some() || link.is_some();
            let run_color = if underline {
                p.primary
            } else if span.code {
                p.foreground
            } else {
                color
            };
            let run_size = if span.code { size * 0.9 } else { size };
            for (index, part) in span.text.split('\n').enumerate() {
                if index > 0 {
                    lines.push(Vec::new());
                    width = 0.0;
                }
                for word in part
                    .split_inclusive(' ')
                    .flat_map(|word| self.break_word(word, run_size, weight, max_width))
                {
                    let word_width = self.fonts.width(word, run_size, weight);
                    let shown_width = self.fonts.width(word.trim_end(), run_size, weight);
                    if width + shown_width > max_width && width > 0.0 {
                        lines.push(Vec::new());
                        width = 0.0;
                    }
                    let line = lines.last_mut().expect("a line");
                    match line.last_mut() {
                        Some(last)
                            if last.weight == weight
                                && last.color == run_color
                                && last.underline == underline
                                && last.link == link
                                && last.italic == span.italic
                                && last.strike == span.strike =>
                        {
                            last.text.push_str(word)
                        }
                        _ => line.push(Run {
                            text: word.to_owned(),
                            weight,
                            color: run_color,
                            underline,
                            strike: span.strike,
                            italic: span.italic,
                            chip: span.code,
                            link: link.clone(),
                        }),
                    }
                    width += word_width;
                }
            }
        }
        lines
    }

    fn runs_width(&self, runs: &[Run], size: f32) -> f32 {
        runs.iter()
            .map(|run| {
                let size = if run.weight == Weight::Mono { size * 0.9 } else { size };
                self.fonts.width(&run.text, size, run.weight)
            })
            .sum()
    }

    /// `wide_tables`: tables may be wider than `width` and scroll; else they are squeezed in.
    pub(super) fn layout_markdown(&self, blocks: &[Block], width: f32, wide_tables: bool) -> Vec<Piece> {
        let dp = self.dp;
        let p = self.palette;
        let body = 15.0 * dp;
        let mut pieces = Vec::new();
        let text_piece = |runs: Vec<Run>, size: f32, indent: f32| Piece {
            height: self.fonts.line_height(size) + 2.0 * dp,
            indent,
            size,
            runs,
            ..Piece::default()
        };
        let gap = |height: f32| Piece { height, size: body, ..Piece::default() };
        for (index, block) in blocks.iter().enumerate() {
            if index > 0 {
                let list_after_list = matches!(block, Block::ListItem { .. })
                    && matches!(blocks[index - 1], Block::ListItem { .. });
                pieces.push(gap(match block {
                    _ if list_after_list => 2.0,
                    Block::Heading(1..=2, _) => 16.0,
                    _ => 10.0,
                } * dp));
            }
            match block {
                Block::Paragraph(spans) => {
                    for runs in self.wrap_spans(spans, body, width, Weight::Regular, p.foreground) {
                        pieces.push(text_piece(runs, body, 0.0));
                    }
                }
                Block::Heading(level, spans) => {
                    let size = match level {
                        1 => 20.0,
                        2 => 18.0,
                        3 => 16.0,
                        _ => 15.0,
                    } * dp;
                    let color = if *level >= 6 { p.muted_foreground } else { p.foreground };
                    for runs in self.wrap_spans(spans, size, width, Weight::Bold, color) {
                        pieces.push(text_piece(runs, size, 0.0));
                    }
                }
                Block::ListItem { marker, depth, spans } => {
                    // A long number keeps clear of the edge.
                    let marker_width = self.fonts.width(marker, body, Weight::Regular) + 6.0 * dp;
                    let indent = item_indent(*depth, width, dp).max(marker_width);
                    let lines = self.wrap_spans(spans, body, width - indent, Weight::Regular, p.foreground);
                    for (line, runs) in lines.into_iter().enumerate() {
                        let mut piece = text_piece(runs, body, indent);
                        piece.marker = (line == 0).then(|| marker.clone());
                        pieces.push(piece);
                    }
                }
                Block::Indented { depth, block } => {
                    let indent = item_indent(*depth, width, dp);
                    let inner = self.layout_markdown(std::slice::from_ref(&**block), width - indent, false);
                    pieces.extend(inner.into_iter().map(|mut piece| {
                        piece.shift(indent);
                        piece
                    }));
                }
                Block::Quote { alert, blocks } => {
                    let indent = (14.0 * dp).min(width * 0.1);
                    let mut inner = Vec::new();
                    let bar = match alert {
                        Some(alert) => {
                            let (icon, tone) = match alert {
                                Alert::Note => ("info", p.info),
                                Alert::Tip => ("lightbulb", p.success),
                                Alert::Important => ("message-circle", p.primary),
                                Alert::Warning => ("circle-alert", p.warning),
                                Alert::Caution => ("circle-alert", p.destructive),
                            };
                            let label = Run {
                                text: t(alert.label()).into(),
                                weight: Weight::Bold,
                                color: tone,
                                ..Run::default()
                            };
                            inner.push(Piece {
                                icon: Some((icon, tone)),
                                ..text_piece(vec![label], 14.0 * dp, STEP_INDENT * dp)
                            });
                            tone
                        }
                        None => p.border,
                    };
                    let mut text = self.layout_markdown(blocks, width - indent, false);
                    if alert.is_none() {
                        // Plain quotes are greyed; links, code and coloured words keep their tone.
                        for run in text.iter_mut().flat_map(|piece| &mut piece.runs) {
                            if run.color == p.foreground && run.weight != Weight::Mono {
                                run.color = p.muted_foreground;
                            }
                        }
                    }
                    inner.append(&mut text);
                    pieces.extend(inner.into_iter().map(|mut piece| {
                        piece.shift(indent);
                        piece.bars.push((0.0, bar));
                        piece
                    }));
                }
                Block::Code { language, text } => {
                    self.lay_code(language.as_deref().unwrap_or_default(), text, width, &mut pieces)
                }
                Block::Math(text) => {
                    let span = |line: &str| Span { text: line.into(), italic: true, ..Span::default() };
                    for line in text.lines() {
                        let room = width - 16.0 * dp;
                        for runs in self.wrap_spans(&[span(line)], 16.0 * dp, room, Weight::Regular, p.foreground) {
                            let indent = ((width - self.runs_width(&runs, 16.0 * dp)) / 2.0).max(0.0);
                            pieces.push(text_piece(runs, 16.0 * dp, indent));
                        }
                    }
                }
                Block::Image { alt, url } => {
                    if let Some(picture) = self.chat_picture(alt, url) {
                        let (_, shown_height) = self.picture_size(&picture.id, width);
                        pieces.push(Piece { picture: Some(picture), ..gap(shown_height + 6.0 * dp) });
                    }
                    let name = Span { text: alt.clone(), link: Some(url.clone()), ..Span::default() };
                    let size = 13.0 * dp;
                    let room = width - STEP_INDENT * dp;
                    for (index, runs) in self
                        .wrap_spans(&[name], size, room, Weight::Regular, p.foreground)
                        .into_iter()
                        .enumerate()
                    {
                        let mut piece = text_piece(runs, size, STEP_INDENT * dp);
                        piece.icon = (index == 0).then_some(("image", p.muted_foreground));
                        pieces.push(piece);
                    }
                }
                Block::Rule => pieces.push(Piece { rule: true, ..gap(12.0 * dp) }),
                Block::Table { align, rows } => self.lay_table(align, rows, width, wide_tables, &mut pieces),
            }
        }
        pieces
    }

    /// A code block: its language and a copy button, then the lines, wrapped at the band's edge.
    fn lay_code(&self, language: &str, text: &str, width: f32, pieces: &mut Vec<Piece>) {
        let dp = self.dp;
        let p = self.palette;
        let size = 13.0 * dp;
        let label = Run {
            text: if language.is_empty() { "text" } else { language }.into(),
            color: p.muted_foreground,
            ..Run::default()
        };
        pieces.push(Piece {
            height: 32.0 * dp,
            indent: 12.0 * dp,
            size: 12.0 * dp,
            runs: vec![label],
            shaded: true,
            copy: Some(text.into()),
            ..Piece::default()
        });
        let text = text.replace('\t', "    ");
        let tones = highlight(language, &text);
        let mut next = 0;
        let mut start = 0;
        for line in text.split('\n') {
            for (at, wrapped) in self.fonts.wrap_at(line, size, Weight::Mono, width - 24.0 * dp) {
                let (from, to) = (start + at, start + at + wrapped.len());
                let mut runs = Vec::new();
                let mut push = |part: &str, color: u32| {
                    if !part.is_empty() {
                        runs.push(Run { text: part.into(), weight: Weight::Mono, color, ..Run::default() });
                    }
                };
                while tones.get(next).is_some_and(|(range, _)| range.end <= from) {
                    next += 1;
                }
                let mut pen = from;
                for (range, tone) in tones[next..].iter().take_while(|(range, _)| range.start < to) {
                    let (left, right) = (range.start.max(from), range.end.min(to));
                    push(&text[pen..left], p.foreground);
                    push(
                        &text[left..right],
                        match tone {
                            Tone::Comment => p.muted_foreground,
                            Tone::Text | Tone::Added => p.success,
                            Tone::Number => p.warning,
                            Tone::Keyword => p.info,
                            Tone::Removed => p.destructive,
                        },
                    );
                    pen = right;
                }
                push(&text[pen..to], p.foreground);
                pieces.push(Piece {
                    height: self.fonts.line_height(size) + 2.0 * dp,
                    indent: 12.0 * dp,
                    size,
                    runs,
                    shaded: true,
                    ..Piece::default()
                });
            }
            start += line.len() + 1;
        }
        pieces.push(Piece { height: 10.0 * dp, size, shaded: true, ..Piece::default() });
    }

    fn lay_table(
        &self,
        align: &[Align],
        rows: &[Vec<Vec<Span>>],
        width: f32,
        wide: bool,
        pieces: &mut Vec<Piece>,
    ) {
        let dp = self.dp;
        let p = self.palette;
        let size = 14.0 * dp;
        let count = rows.iter().map(Vec::len).max().unwrap_or(0);
        if count == 0 {
            return;
        }
        let padding = 2.0 * CELL_X * dp;
        let weight = |row: usize| if row == 0 { Weight::Bold } else { Weight::Regular };
        // Each column's width without breaks, and the least it takes: its longest word.
        let mut natural = vec![0.0f32; count];
        let mut least = vec![0.0f32; count];
        for (index, row) in rows.iter().enumerate() {
            for (column, cell) in row.iter().enumerate() {
                for runs in self.wrap_spans(cell, size, f32::INFINITY, weight(index), p.foreground) {
                    natural[column] = natural[column].max(self.runs_width(&runs, size));
                    for run in &runs {
                        let size = if run.weight == Weight::Mono { size * 0.9 } else { size };
                        for word in run.text.split(' ') {
                            least[column] = least[column].max(self.fonts.width(word, size, run.weight));
                        }
                    }
                }
            }
        }
        for column in 0..count {
            // A pixel more, so rounding breaks no line.
            natural[column] += padding + 1.0;
            least[column] = (least[column].clamp(28.0 * dp, 130.0 * dp) + padding + 1.0).min(natural[column]);
        }
        let columns = column_widths(&natural, &least, width, wide, 170.0 * dp);
        let mut edges = vec![0.0];
        for column in &columns {
            edges.push(edges[edges.len() - 1] + column);
        }
        let edges = Rc::new(edges);
        let mut hasher = DefaultHasher::new();
        // The header stays the same while the rows of an answer still come in.
        for span in rows[0].iter().flatten() {
            span.text.hash(&mut hasher);
        }
        let key = hasher.finish();
        let line_height = self.fonts.line_height(size) + 2.0 * dp;
        for (index, row) in rows.iter().enumerate() {
            let cells: Vec<Vec<(f32, Vec<Run>)>> = row
                .iter()
                .enumerate()
                .map(|(column, cell)| {
                    let room = (columns[column] - padding).max(1.0);
                    self.wrap_spans(cell, size, room, weight(index), p.foreground)
                        .into_iter()
                        .map(|mut runs| {
                            if let Some(last) = runs.last_mut() {
                                last.text.truncate(last.text.trim_end().len());
                            }
                            let free = (room - self.runs_width(&runs, size)).max(0.0);
                            let left = match align.get(column).copied().unwrap_or_default() {
                                Align::Left => 0.0,
                                Align::Center => free / 2.0,
                                Align::Right => free,
                            };
                            (left, runs)
                        })
                        .collect()
                })
                .collect();
            let lines = cells.iter().map(Vec::len).max().unwrap_or(1).max(1);
            pieces.push(Piece {
                height: lines as f32 * line_height + 2.0 * CELL_Y * dp,
                size,
                table: Some(TableRow {
                    key,
                    edges: edges.clone(),
                    cells,
                    line_height,
                    header: index == 0,
                    last: index + 1 == rows.len(),
                }),
                ..Piece::default()
            });
        }
    }

    pub(super) fn draw_piece(&mut self, pixmap: &mut Pixmap, piece: &Piece, x: f32, top: f32, width: f32) {
        let dp = self.dp;
        let p = self.palette;
        let (left, room) = (x + piece.left, width - piece.left);
        if piece.shaded {
            fill_rect(pixmap, left, top, room, piece.height, p.muted);
        }
        if let Some(band) = piece.band {
            fill_rect(pixmap, left, top, room, piece.height, band);
        }
        if piece.rule {
            fill_rect(pixmap, left, top + piece.height / 2.0, room, dp, p.border);
        }
        for (bar, tone) in &piece.bars {
            fill_rect(pixmap, x + bar, top, 3.0 * dp, piece.height, *tone);
        }
        if let Some(picture) = &piece.picture {
            self.draw_chat_picture(pixmap, picture, left, top, room);
        }
        if let Some(row) = &piece.table {
            self.draw_table_row(pixmap, row, piece, left, top, room);
        }
        if let Some(code) = &piece.copy {
            let cy = top + piece.height / 2.0;
            self.draw_step_icon(pixmap, "copy", left + room - 20.0 * dp, cy, 16.0 * dp, p.muted_foreground);
            if let Some(rect) = Rect::from_xywh(left + room - 48.0 * dp, top, 48.0 * dp, piece.height) {
                self.hits.push((rect, Action::Copy(code.clone())));
            }
        }
        let extra = if piece.copy.is_some() { 7.0 * dp } else { dp };
        let baseline = top + self.fonts.ascent(piece.size) + extra;
        if let Some((icon, tone)) = piece.icon {
            let cy = baseline - self.fonts.ascent(piece.size) * 0.36;
            self.draw_step_icon(pixmap, icon, left + 8.0 * dp, cy, 16.0 * dp, tone);
        }
        if let Some(marker) = &piece.marker {
            self.draw_marker(pixmap, marker, x + piece.indent - 6.0 * dp, baseline, piece.size);
        }
        self.draw_runs(pixmap, &piece.runs, x + piece.indent, baseline, piece.size, piece.shaded, (top, piece.height));
    }

    /// A list item's bullet, number or task box, ending at `right`.
    fn draw_marker(&mut self, pixmap: &mut Pixmap, marker: &str, right: f32, baseline: f32, size: f32) {
        let dp = self.dp;
        let p = self.palette;
        if !matches!(marker, "☑" | "☐") {
            let width = self.fonts.width(marker, size, Weight::Regular);
            self.fonts.draw(pixmap, marker, right - width, baseline, size, Weight::Regular, p.muted_foreground);
            return;
        }
        let side = 14.0 * dp;
        let cy = baseline - self.fonts.ascent(size) * 0.36;
        let Some(rect) = Rect::from_xywh(right - side, cy - side / 2.0, side, side) else {
            return;
        };
        if marker == "☑" {
            round_rect(pixmap, rect, 4.0 * dp, p.primary);
            sheets::check(pixmap, right - side / 2.0, cy, 0.45 * dp, p.primary_foreground);
        } else {
            stroke_round_rect(pixmap, rect, 4.0 * dp, p.muted_foreground, 1.5 * dp);
        }
    }

    /// Text of one line from `pen` on; `line` is the line's top and height, for taps.
    fn draw_runs(
        &mut self,
        pixmap: &mut Pixmap,
        runs: &[Run],
        mut pen: f32,
        baseline: f32,
        full_size: f32,
        shaded: bool,
        line: (f32, f32),
    ) {
        let dp = self.dp;
        for run in runs {
            let size = if run.weight == Weight::Mono && !shaded { full_size * 0.9 } else { full_size };
            if run.chip {
                let width = self.fonts.width(run.text.trim_end(), size, run.weight);
                let top = baseline - self.fonts.ascent(size) * 0.95;
                if let Some(rect) = Rect::from_xywh(pen - 2.0 * dp, top, width + 4.0 * dp, size * 1.25) {
                    round_rect(pixmap, rect, 4.0 * dp, self.palette.muted);
                }
            }
            let drawn = if run.italic {
                self.fonts.draw_italic(pixmap, &run.text, pen, baseline, size, run.weight, run.color)
            } else {
                self.fonts.draw(pixmap, &run.text, pen, baseline, size, run.weight, run.color)
            };
            if run.underline {
                fill_rect(pixmap, pen, baseline + 2.0 * dp, drawn, dp, run.color);
            }
            if let Some(path) = &run.link
                && let Some(rect) = Rect::from_xywh(pen - 4.0 * dp, line.0, drawn + 8.0 * dp, line.1)
            {
                self.hits.push((rect, link_action(path)));
            }
            if run.strike {
                fill_rect(pixmap, pen, baseline - full_size * 0.3, drawn, dp, run.color);
            }
            pen += drawn;
        }
    }

    /// A row with its lines. One that is too wide runs out under the screen's edges.
    fn draw_table_row(&mut self, pixmap: &mut Pixmap, row: &TableRow, piece: &Piece, left: f32, top: f32, room: f32) {
        let dp = self.dp;
        let p = self.palette;
        let total = row.edges[row.edges.len() - 1];
        let max = (total - room).max(0.0);
        let mut x = left;
        if max > 1.0 {
            let offset = self.table_offsets.entry(row.key).or_default();
            *offset = offset.clamp(0.0, max);
            x -= *offset;
            if let Some(area) = Rect::from_xywh(0.0, top, pixmap.width() as f32, piece.height) {
                self.wide_tables.push(WideTable { area, key: row.key, max });
            }
        }
        if row.header {
            fill_rect(pixmap, x, top, total, piece.height, p.muted);
        }
        let line = dp.max(1.0);
        fill_rect(pixmap, x, top, total + line, line, p.border);
        if row.last {
            fill_rect(pixmap, x, top + piece.height, total + line, line, p.border);
        }
        for edge in row.edges.iter() {
            fill_rect(pixmap, x + edge, top, line, piece.height, p.border);
        }
        for (column, cell) in row.cells.iter().enumerate() {
            let cell_left = x + row.edges[column] + CELL_X * dp;
            for (index, (shift, runs)) in cell.iter().enumerate() {
                let line_top = top + CELL_Y * dp + index as f32 * row.line_height;
                let baseline = line_top + self.fonts.ascent(piece.size) + dp;
                self.draw_runs(pixmap, runs, cell_left + shift, baseline, piece.size, false, (line_top, row.line_height));
            }
        }
    }

    /// The table under a finger that scrolls sideways, and how far it can.
    pub(super) fn wide_table_at(&self, x: f32, y: f32) -> Option<(u64, f32)> {
        self.wide_tables
            .iter()
            .find(|table| {
                let area = table.area;
                x >= area.left() && x < area.right() && y >= area.top() && y < area.bottom()
            })
            .map(|table| (table.key, table.max))
    }
}

/// Where an item's text starts; deep lists on a narrow screen keep room for it.
fn item_indent(depth: usize, width: f32, dp: f32) -> f32 {
    ((depth as f32 * 18.0 + 20.0) * dp).min(width * 0.5)
}

/// Columns as wide as their text when that fits, else narrowed down to their longest words. What
/// is still too wide scrolls (then with room for about `comfortable`), or is squeezed.
fn column_widths(natural: &[f32], least: &[f32], width: f32, wide: bool, comfortable: f32) -> Vec<f32> {
    let (all, needed) = (natural.iter().sum::<f32>(), least.iter().sum::<f32>());
    if all <= width {
        return natural.to_vec();
    }
    if needed <= width {
        let share = (width - needed) / (all - needed);
        return natural.iter().zip(least).map(|(natural, least)| least + (natural - least) * share).collect();
    }
    if wide {
        return natural.iter().zip(least).map(|(natural, least)| natural.min(least.max(comfortable))).collect();
    }
    least.iter().map(|least| least * width / needed).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ui::{Insets, Request};
    use t5_client::ChatMessage;

    fn showing(name: &str, text: &str) -> (App, Pixmap) {
        let mut app = App::new(std::env::temp_dir().join(name), 1.0, true);
        app.demo("chat");
        app.chat.as_mut().unwrap().messages = vec![ChatMessage {
            id: "a".into(),
            role: "assistant".into(),
            text: text.into(),
            streaming: false,
            created_at: String::new(),
            tool: None,
            images: Vec::new(),
        }];
        let mut pixmap = Pixmap::new(411, 900).unwrap();
        app.draw(&mut pixmap, Insets::default());
        (app, pixmap)
    }

    #[test]
    fn columns_fit_shrink_scroll_or_squeeze() {
        assert_eq!(column_widths(&[50.0, 60.0], &[20.0, 20.0], 200.0, true, 100.0), [50.0, 60.0]);
        assert_eq!(column_widths(&[50.0, 250.0], &[50.0, 50.0], 200.0, true, 100.0), [50.0, 150.0]);
        assert_eq!(column_widths(&[90.0, 300.0], &[90.0, 90.0], 100.0, true, 120.0), [90.0, 120.0]);
        assert_eq!(column_widths(&[90.0, 300.0], &[90.0, 90.0], 100.0, false, 120.0), [50.0, 50.0]);
    }

    #[test]
    fn a_wide_table_follows_the_finger_sideways_only() {
        let row = |cell: &str| format!("|{}\n", format!(" {cell} |").repeat(8));
        let (mut app, mut pixmap) =
            showing("t5-android-wide", &format!("{}{}{}", row("Heading"), row("---"), row("averylongword")));
        let (area, key) = (app.wide_tables[0].area, app.wide_tables[0].key);
        let y = area.top() + 5.0;
        app.touch_down(300.0, y);
        app.touch_move(200.0, y + 5.0);
        app.touch_move(150.0, y + 60.0);
        app.touch_up(150.0, y + 60.0);
        assert_eq!(app.table_offsets[&key], 150.0);
        assert_eq!(app.chat_scroll.velocity, 0.0);
        app.touch_down(300.0, y);
        app.touch_move(-9000.0, y);
        app.touch_up(-9000.0, y);
        app.draw(&mut pixmap, Insets::default());
        assert_eq!(app.table_offsets[&key], app.wide_tables[0].max);
        // Up and down still scrolls the chat.
        app.touch_down(300.0, y);
        app.touch_move(300.0, y + 40.0);
        assert!(app.touch.as_ref().is_some_and(|touch| touch.dragging && !touch.sideways));
    }

    #[test]
    fn code_is_copied_and_web_links_open() {
        let (mut app, _) = showing("t5-android-copy", "[site](https://example.com/a)\n\n```rust\nfn a() {\n\tb();\n}\n```");
        app.take_requests();
        let tap = |app: &mut App, wanted: fn(&Action) -> bool| {
            let rect = app.hits.iter().find(|(_, action)| wanted(action)).unwrap().0;
            let (x, y) = ((rect.left() + rect.right()) / 2.0, (rect.top() + rect.bottom()) / 2.0);
            app.touch_down(x, y);
            app.touch_up(x, y);
        };
        tap(&mut app, |action| matches!(action, Action::Copy(_)));
        tap(&mut app, |action| matches!(action, Action::OpenLink(_)));
        assert_eq!(
            app.take_requests(),
            [Request::Copy("fn a() {\n\tb();\n}".into()), Request::OpenLink("https://example.com/a".into())]
        );
    }

    #[test]
    fn odd_markdown_draws() {
        let deep = (0..40).map(|depth| format!("{}- x\n", "  ".repeat(depth))).collect::<String>();
        let quotes = format!("{} deep\n", ">".repeat(60));
        for text in ["|a|\n|-|\n", "||\n|-|\n||", "```\n```", "$$\n$$", "- [ ]\n- [x] y", "> ", "<table></table>", "1234567890. n", &deep, &quotes] {
            showing("t5-android-odd", text);
        }
    }
}
