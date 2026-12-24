//! The moving mark and changing words shown while an agent or model thinks, the same as the
//! desktop's (`ThinkingIndicator.tsx` and the `t5-think` rules in `index.css`): every shape, time
//! and easing below is the one from there, in the same 16-unit box.

use std::sync::OnceLock;
use std::time::{Duration, Instant};

use resvg::usvg;
use tiny_skia::{FillRule, Path, PathBuilder, Pixmap, Rect, Stroke, Transform};

use super::{App, fill_rect, paint};
use crate::i18n::t;
use crate::text::Weight;

/// `THINKING_ANIMATIONS` without "random", in its order: the random pick counts on it.
pub(super) const MARKS: [&str; 16] = [
    "spark", "orbit", "pulse", "wave", "dots", "bars", "morph", "ripple", "helix", "bounce",
    "flip", "comet", "grid", "breathe", "typing", "brain",
];

const WORDS: [&str; 30] = [
    "Thinking", "Pondering", "Mulling it over", "Connecting the dots", "Reading the room",
    "Untangling", "Sketching", "Brewing", "Weighing options", "Piecing it together",
    "Following the thread", "Tracing the code", "Noodling", "Cooking", "Crunching", "Spelunking",
    "Percolating", "Tinkering", "Assembling", "Distilling", "Mapping it out", "Drafting",
    "Cross-checking", "Lining things up", "Ruminating", "Deliberating", "Exploring", "Zeroing in",
    "Polishing", "Almost there",
];
const WORD_TIME: Duration = Duration::from_millis(2600);
const FRAME: Duration = Duration::from_millis(33);
pub(super) const ROW_DP: f32 = 24.0;

const EASE_IN_OUT: [f32; 4] = [0.42, 0.0, 0.58, 1.0];
const EASE_OUT: [f32; 4] = [0.0, 0.0, 0.58, 1.0];

pub(super) struct Thinking {
    started: Instant,
    word: usize,
    word_since: Instant,
    last_frame: Instant,
    /// Where the row is on the screen, when all of it shows; its animation key.
    row: Option<(Rect, String)>,
    /// The next frame changes nothing but the row.
    only_row: bool,
}

impl Default for Thinking {
    fn default() -> Self {
        let now = Instant::now();
        Self {
            started: now,
            word: 0,
            word_since: now,
            last_frame: now,
            row: None,
            only_row: false,
        }
    }
}

impl Thinking {
    pub fn visible(&self) -> bool {
        self.row.is_some()
    }

    /// A full frame follows: the row is there only if it is drawn again.
    pub fn reset(&mut self) {
        self.row = None;
        self.only_row = false;
    }

    /// Whether the row needs its next picture; `dirty` when the whole screen is drawn anyway.
    pub fn tick(&mut self, dirty: bool) -> bool {
        let due = self.visible() && self.last_frame.elapsed() >= FRAME;
        self.only_row = due && !dirty;
        due
    }
}

/// One animation per chat, picked by its key exactly as the desktop picks it (`markForKey`).
fn mark_for_key(key: &str) -> &'static str {
    let hash = key.encode_utf16().fold(0i32, |hash, unit| {
        hash.wrapping_mul(31).wrapping_add(i32::from(unit))
    });
    MARKS[hash.unsigned_abs() as usize % MARKS.len()]
}

impl App {
    /// The chosen animation, or the chat's own when it is left to chance.
    fn thinking_mark(&self, key: &str) -> &'static str {
        let chosen = self.tabs.desktop_theme.thinking_animation.as_deref();
        MARKS
            .into_iter()
            .find(|mark| Some(*mark) == chosen)
            .unwrap_or_else(|| mark_for_key(key))
    }

    /// Repaints the row alone when nothing else changed; false when the whole screen is due.
    pub(super) fn draw_thinking_only(&mut self, pixmap: &mut Pixmap) -> bool {
        if !std::mem::take(&mut self.thinking.only_row) {
            return false;
        }
        let Some((row, key)) = self.thinking.row.clone() else {
            return false;
        };
        fill_rect(pixmap, row.x(), row.y(), row.width(), row.height(), self.palette.background);
        self.draw_thinking_row(pixmap, row, &key);
        true
    }

    /// The mark and its word. `view` is the part of the screen the messages show in: a row that
    /// is only partly in it stands still.
    pub(super) fn draw_thinking(&mut self, pixmap: &mut Pixmap, y: f32, view: (f32, f32), key: String) {
        let width = pixmap.width() as f32;
        let Some(row) = Rect::from_xywh(0.0, y.round(), width - 8.0 * self.dp, (ROW_DP * self.dp).round()) else {
            return;
        };
        self.draw_thinking_row(pixmap, row, &key);
        if row.top() >= view.0 && row.bottom() <= view.1 && self.sheet.is_none() {
            self.thinking.row = Some((row, key));
        }
    }

    fn draw_thinking_row(&mut self, pixmap: &mut Pixmap, row: Rect, key: &str) {
        let dp = self.dp;
        let p = self.palette;
        self.thinking.last_frame = Instant::now();
        let time = self.thinking.started.elapsed().as_secs_f32();
        let cy = row.y() + row.height() / 2.0;
        draw_mark(pixmap, self.thinking_mark(key), 24.0 * dp, cy, dp, p.foreground, time);

        let words = self.tabs.desktop_theme.thinking_words.unwrap_or(true);
        if words && self.thinking.word_since.elapsed() >= WORD_TIME {
            let skip = self.thinking.started.elapsed().subsec_nanos() as usize % 3;
            self.thinking.word = (self.thinking.word + 1 + skip) % WORDS.len();
            self.thinking.word_since = Instant::now();
        }
        let (text, appear) = if words {
            let age = self.thinking.word_since.elapsed().as_secs_f32();
            (
                format!("{}…", t(WORDS[self.thinking.word])),
                bezier((age / 0.35).min(1.0), EASE_OUT),
            )
        } else {
            (t("Thinking…").to_owned(), 1.0)
        };
        let size = 14.0 * dp;
        let left = 42.0 * dp;
        let baseline = cy + self.fonts.ascent(size) / 2.0 - 1.5 * dp + (1.0 - appear) * 3.0 * dp;
        // The light runs over the text in 30 steps, as on the desktop.
        let total = self.fonts.width(&text, size, Weight::Regular);
        let light = 72.0 * dp;
        let step = ((time / 2.2).fract() * 30.0).floor() / 30.0;
        let light_left = left - light + step * (total + 2.0 * light);
        let mut pen = left;
        let mut buffer = [0u8; 4];
        for ch in text.chars() {
            let glyph: &str = ch.encode_utf8(&mut buffer);
            let advance = self.fonts.width(glyph, size, Weight::Regular);
            let share = shine((pen + advance / 2.0 - light_left) / light);
            let tone = mix(p.muted_foreground, p.foreground, share);
            let tone = mix(p.background, tone, appear);
            self.fonts.draw(pixmap, glyph, pen, baseline, size, Weight::Regular, tone);
            pen += advance;
        }
    }
}

/// How bright the light is at a point of its width (`live-activity-focus`'s mask).
fn shine(at: f32) -> f32 {
    keys(at, &[(0.0, 0.0), (0.15, 0.12), (0.35, 0.55), (0.5, 1.0), (0.65, 0.55), (0.85, 0.12), (1.0, 0.0)], None)
}

fn mix(from: u32, to: u32, share: f32) -> u32 {
    let (from, to) = (from.to_be_bytes(), to.to_be_bytes());
    let mut out = [255u8; 4];
    for channel in 0..3 {
        let (a, b) = (f32::from(from[channel]), f32::from(to[channel]));
        out[channel] = (a + (b - a) * share.clamp(0.0, 1.0)).round() as u8;
    }
    u32::from_be_bytes(out)
}

/// CSS `cubic-bezier(x1, y1, x2, y2)` at `x`.
fn bezier(x: f32, [x1, y1, x2, y2]: [f32; 4]) -> f32 {
    let at = |a: f32, b: f32, s: f32| {
        let r = 1.0 - s;
        3.0 * r * r * s * a + 3.0 * r * s * s * b + s * s * s
    };
    let (mut low, mut high) = (0.0f32, 1.0f32);
    for _ in 0..16 {
        let middle = (low + high) / 2.0;
        if at(x1, x2, middle) < x {
            low = middle;
        } else {
            high = middle;
        }
    }
    at(y1, y2, (low + high) / 2.0)
}

/// A value between CSS keyframes; the easing applies to each stretch between two of them.
fn keys(progress: f32, frames: &[(f32, f32)], easing: Option<[f32; 4]>) -> f32 {
    let last = frames[frames.len() - 1];
    if progress <= frames[0].0 {
        return frames[0].1;
    }
    for pair in frames.windows(2) {
        let ((from, a), (to, b)) = (pair[0], pair[1]);
        if progress < to {
            let share = (progress - from) / (to - from);
            return a + (b - a) * easing.map_or(share, |curve| bezier(share, curve));
        }
    }
    last.1
}

/// How far an endless animation is in its current round.
fn round(time: f32, duration: f32, delay: f32) -> f32 {
    ((time - delay) / duration).rem_euclid(1.0)
}

/// The same for one that runs back and forth (`alternate`).
fn back_and_forth(time: f32, duration: f32, delay: f32) -> f32 {
    let at = ((time - delay) / duration).rem_euclid(2.0);
    if at > 1.0 { 2.0 - at } else { at }
}

/// Draws in the mark's own units: (0, 0) is the middle of the 16-unit box.
struct Canvas<'a> {
    pixmap: &'a mut Pixmap,
    place: Transform,
    tone: u32,
}

impl Canvas<'_> {
    fn faded(&self, opacity: f32) -> u32 {
        let alpha = (self.tone & 0xff) as f32 * opacity.clamp(0.0, 1.0);
        (self.tone & 0xffff_ff00) | alpha.round() as u32
    }

    fn fill(&mut self, path: Option<Path>, transform: Transform, opacity: f32) {
        if let Some(path) = path {
            let paint = paint(self.faded(opacity));
            let transform = transform.post_concat(self.place);
            self.pixmap.fill_path(&path, &paint, FillRule::Winding, transform, None);
        }
    }

    fn line(&mut self, path: &Path, width: f32, transform: Transform, opacity: f32) {
        let stroke = Stroke {
            width,
            line_cap: tiny_skia::LineCap::Round,
            line_join: tiny_skia::LineJoin::Round,
            ..Default::default()
        };
        let paint = paint(self.faded(opacity));
        let transform = transform.post_concat(self.place);
        self.pixmap.stroke_path(path, &paint, &stroke, transform, None);
    }

    fn dot(&mut self, diameter: f32, transform: Transform, opacity: f32) {
        self.fill(PathBuilder::from_circle(0.0, 0.0, diameter / 2.0), transform, opacity);
    }

    /// A ring with its border inside `diameter`, as CSS draws one.
    fn ring(&mut self, diameter: f32, border: f32, scale: f32, opacity: f32) {
        if let Some(path) = PathBuilder::from_circle(0.0, 0.0, (diameter - border) / 2.0) {
            self.line(&path, border, Transform::from_scale(scale, scale), opacity);
        }
    }
}

/// A box around (0, 0) with its corner radii from the top left on, clockwise.
fn rounded(width: f32, height: f32, radii: [f32; 4]) -> Option<Path> {
    // A quarter circle as one cubic.
    const K: f32 = 0.552_285;
    let (r, b) = (width / 2.0, height / 2.0);
    let (l, t) = (-r, -b);
    let [tl, tr, br, bl] = radii;
    let k = |radius: f32| radius * (1.0 - K);
    let mut path = PathBuilder::new();
    path.move_to(l + tl, t);
    path.line_to(r - tr, t);
    path.cubic_to(r - k(tr), t, r, t + k(tr), r, t + tr);
    path.line_to(r, b - br);
    path.cubic_to(r, b - k(br), r - k(br), b, r - br, b);
    path.line_to(l + bl, b);
    path.cubic_to(l + k(bl), b, l, b - k(bl), l, b - bl);
    path.line_to(l, t + tl);
    path.cubic_to(l, t + k(tl), l + k(tl), t, l + tl, t);
    path.close();
    path.finish()
}

/// Lucide-like brain halves, whose arcs only the SVG parser reads.
fn brain() -> &'static [Path] {
    static HALVES: OnceLock<Vec<Path>> = OnceLock::new();
    HALVES.get_or_init(|| {
        [
            "M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z",
            "M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z",
        ]
        .iter()
        .filter_map(|data| {
            let svg = format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="{data}"/></svg>"#
            );
            let tree = usvg::Tree::from_str(&svg, &usvg::Options::default()).ok()?;
            first_path(tree.root())
        })
        .collect()
    })
}

fn first_path(group: &usvg::Group) -> Option<Path> {
    group.children().iter().find_map(|node| match node {
        usvg::Node::Path(path) => Some(path.data().clone()),
        usvg::Node::Group(group) => first_path(group),
        _ => None,
    })
}

/// Draws `mark` at `time` seconds, centred on (`cx`, `cy`).
fn draw_mark(pixmap: &mut Pixmap, mark: &str, cx: f32, cy: f32, dp: f32, tone: u32, time: f32) {
    if mark == "comet" {
        return comet(pixmap, cx, cy, dp, tone, round(time, 0.9, 0.0));
    }
    let mut c = Canvas {
        pixmap,
        place: Transform::from_scale(dp, dp).post_translate(cx, cy),
        tone,
    };
    let still = Transform::identity();
    let at = Transform::from_translate;
    match mark {
        "spark" => {
            let curve = Some([0.65, 0.0, 0.35, 1.0]);
            let p = round(time, 2.4, 0.0);
            let turn = keys(p, &[(0.0, 0.0), (0.4, 135.0), (0.6, 180.0), (1.0, 360.0)], curve);
            let scale = keys(p, &[(0.0, 0.7), (0.4, 1.0), (0.6, 0.85), (1.0, 0.7)], curve);
            for angle in [0.0, 45.0, 90.0, 135.0] {
                let ray = Transform::from_rotate(angle + turn).post_scale(scale, scale);
                c.fill(rounded(1.8, 14.0, [0.9; 4]), ray, 1.0);
            }
        }
        "orbit" => {
            c.dot(5.0, still, 0.6);
            let turn = Transform::from_rotate(round(time, 1.1, 0.0) * 360.0);
            c.dot(4.0, turn.pre_translate(0.0, -6.0), 1.0);
        }
        "pulse" => {
            let p = round(time, 1.4, 0.0);
            let eased = bezier(p, EASE_OUT);
            c.ring(12.0, 1.5, 0.4 + 0.75 * eased, 0.9 * (1.0 - eased));
            let scale = keys(p, &[(0.0, 1.0), (0.5, 1.35), (1.0, 1.0)], Some(EASE_IN_OUT));
            c.dot(6.0, Transform::from_scale(scale, scale), 1.0);
        }
        "wave" | "bars" => {
            for (index, delay) in [0.0, -0.75, -0.5, -0.25].into_iter().enumerate() {
                let (scale, opacity) = if mark == "wave" {
                    let p = round(time, 1.0, delay);
                    (keys(p, &[(0.0, 0.3), (0.5, 1.0), (1.0, 0.3)], Some(EASE_IN_OUT)), 1.0)
                } else {
                    let eased = bezier(back_and_forth(time, 0.9, delay), EASE_IN_OUT);
                    (0.25 + 0.75 * eased, 0.6 + 0.4 * eased)
                };
                let place = Transform::from_scale(1.0, scale).post_translate(index as f32 * 4.0 - 6.0, 0.0);
                c.fill(rounded(2.0, 12.0, [1.0; 4]), place, opacity);
            }
        }
        "dots" => {
            for index in 0..3 {
                let p = round(time, 1.2, index as f32 * 0.15);
                let up = keys(p, &[(0.0, 0.0), (0.3, 1.0), (0.6, 0.0), (1.0, 0.0)], Some(EASE_IN_OUT));
                c.dot(3.5, at((index as f32 - 1.0) * 5.5, -4.0 * up), 0.45 + 0.55 * up);
            }
        }
        "morph" => {
            let p = round(time, 2.2, 0.0);
            let curve = Some(EASE_IN_OUT);
            let one = keys(p, &[(0.0, 2.0), (0.25, 5.0), (0.5, 5.0), (0.75, 2.0), (1.0, 2.0)], curve);
            let other = keys(p, &[(0.0, 2.0), (0.25, 5.0), (0.5, 2.0), (0.75, 5.0), (1.0, 2.0)], curve);
            let turn = keys(p, &[(0.0, 0.0), (0.25, 90.0), (0.5, 180.0), (0.75, 270.0), (1.0, 360.0)], curve);
            let scale = keys(p, &[(0.0, 0.8), (0.25, 1.0), (0.5, 0.85), (0.75, 1.0), (1.0, 0.8)], curve);
            let place = Transform::from_rotate(turn).post_scale(scale, scale);
            c.fill(rounded(10.0, 10.0, [one, other, one, other]), place, 1.0);
        }
        "ripple" => {
            for delay in [0.0, 0.6, 1.2] {
                let eased = bezier(round(time, 1.8, delay), EASE_OUT);
                c.ring(16.0, 1.5, 0.1 + 0.9 * eased, 1.0 - eased);
            }
        }
        "helix" => {
            for (delay, opacity) in [(0.0, 1.0), (-0.6, 0.55)] {
                let p = round(time, 1.2, delay);
                let curve = Some(EASE_IN_OUT);
                let x = keys(p, &[(0.0, -5.0), (0.25, 0.0), (0.5, 5.0), (0.75, 0.0), (1.0, -5.0)], curve);
                let scale = keys(p, &[(0.0, 0.7), (0.25, 1.15), (0.5, 0.7), (0.75, 0.5), (1.0, 0.7)], curve);
                c.dot(5.0, Transform::from_scale(scale, scale).post_translate(x, 0.0), opacity);
            }
        }
        "bounce" => {
            let p = back_and_forth(time, 0.8, 0.0);
            let curve = Some([0.5, 0.0, 0.5, 1.0]);
            let y = keys(p, &[(0.0, 5.0), (0.25, 2.0), (1.0, -5.0)], curve);
            let wide = keys(p, &[(0.0, 1.3), (0.25, 1.0), (1.0, 0.9)], curve);
            let high = keys(p, &[(0.0, 0.7), (0.25, 1.0), (1.0, 1.1)], curve);
            c.dot(6.0, Transform::from_scale(wide, high).post_translate(0.0, y), 1.0);
        }
        "flip" => {
            let p = round(time, 1.6, 0.0);
            let curve = Some(EASE_IN_OUT);
            let over = keys(p, &[(0.0, 0.0), (0.5, -180.0), (1.0, -180.0)], curve).to_radians();
            let round = keys(p, &[(0.0, 0.0), (0.5, 0.0), (1.0, -180.0)], curve).to_radians();
            c.fill(flipped(over, round), still, 1.0);
        }
        "grid" => {
            for index in 0..9 {
                let (column, row) = ((index % 3) as f32, (index / 3) as f32);
                let p = round(time, 1.3, (column + row) * 0.11);
                let small = keys(p, &[(0.0, 0.0), (0.35, 1.0), (0.7, 0.0), (1.0, 0.0)], Some(EASE_IN_OUT));
                let scale = 1.0 - 0.8 * small;
                let place = Transform::from_scale(scale, scale)
                    .post_translate((column - 1.0) * 4.5, (row - 1.0) * 4.5);
                c.fill(rounded(3.0, 3.0, [1.0; 4]), place, 1.0 - 0.7 * small);
            }
        }
        "breathe" => {
            let p = round(time, 2.6, 0.0);
            let full = keys(p, &[(0.0, 0.0), (0.5, 1.0), (1.0, 0.0)], Some(EASE_IN_OUT));
            let scale = 0.65 + 0.45 * full;
            c.dot(9.0, Transform::from_scale(scale, scale), 0.55 + 0.45 * full);
        }
        "typing" => {
            for index in 0..3 {
                if round(time, 1.8, index as f32 * 0.3) >= 0.2 {
                    c.fill(rounded(2.5, 2.5, [1.0; 4]), at(index as f32 * 4.0 - 5.5, 3.75), 1.0);
                }
            }
            if round(time, 0.9, 0.0) < 0.5 {
                c.fill(rounded(1.5, 10.0, [0.0; 4]), at(6.0, 0.0), 1.0);
            }
        }
        _ => {
            // The brain, drawn in a 24-unit box.
            let unit = 16.0 / 24.0;
            let icon = Transform::from_translate(-12.0, -12.0).post_scale(unit, unit);
            for (half, delay) in brain().iter().zip([0.0, 0.8]) {
                let p = round(time, 1.6, delay);
                let lit = keys(p, &[(0.0, 0.4), (0.5, 1.0), (1.0, 0.4)], Some(EASE_IN_OUT));
                c.line(half, 2.0, icon, lit);
            }
            for (y, delay) in [(9.0, 0.0), (14.0, 0.8)] {
                let p = round(time, 1.6, delay);
                let x = -4.0 + 8.0 * bezier(p, EASE_IN_OUT);
                let lit = keys(p, &[(0.0, 0.0), (0.5, 1.0), (1.0, 0.0)], Some(EASE_IN_OUT));
                c.dot(2.4, at(12.0 + x, y).post_concat(icon), lit);
            }
        }
    }
}

/// The turning square seen from 40 units away (`perspective(40px) rotateX() rotateY()`).
fn flipped(around_x: f32, around_y: f32) -> Option<Path> {
    let mut path = PathBuilder::new();
    let mut first = true;
    for (corner_x, corner_y, from) in [(1.0, 1.0, 0), (-1.0, 1.0, 1), (-1.0, -1.0, 2), (1.0, -1.0, 3)] {
        for step in 0..=6 {
            let angle = (from as f32 + step as f32 / 6.0) * std::f32::consts::FRAC_PI_2;
            let x = corner_x * 3.0 + 2.0 * angle.cos();
            let y = corner_y * 3.0 + 2.0 * angle.sin();
            let (x, z) = (x * around_y.cos(), -x * around_y.sin());
            let (y, z) = (
                y * around_x.cos() - z * around_x.sin(),
                y * around_x.sin() + z * around_x.cos(),
            );
            let near = 40.0 / (40.0 - z);
            if std::mem::take(&mut first) {
                path.move_to(x * near, y * near);
            } else {
                path.line_to(x * near, y * near);
            }
        }
    }
    path.close();
    path.finish()
}

/// A ring whose brightness runs around it, from nothing to full at 300° and quickly out again.
fn comet(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, tone: u32, turn: f32) {
    let [red, green, blue, _] = tone.to_be_bytes();
    let (width, height) = (pixmap.width() as i32, pixmap.height() as i32);
    let reach = (7.0 * dp).ceil() as i32;
    let (middle_x, middle_y) = (cx.round() as i32, cy.round() as i32);
    let data = pixmap.data_mut();
    for y in (middle_y - reach).max(0)..(middle_y + reach).min(height) {
        for x in (middle_x - reach).max(0)..(middle_x + reach).min(width) {
            let (dx, dy) = ((x as f32 + 0.5 - cx) / dp, (y as f32 + 0.5 - cy) / dp);
            let radius = dx.hypot(dy);
            let ring = ((radius - 3.5) / 0.5).clamp(0.0, 1.0)
                * ((6.5 - radius) * dp + 0.5).clamp(0.0, 1.0);
            if ring <= 0.0 {
                continue;
            }
            // 0° is up, clockwise, as in a CSS conic gradient.
            let degrees = (dx.atan2(-dy).to_degrees() - turn * 360.0).rem_euclid(360.0);
            let alpha = ring * if degrees < 300.0 { degrees / 300.0 } else { (360.0 - degrees) / 60.0 };
            let index = ((y * width + x) * 4) as usize;
            for (channel, source) in data[index..index + 4].iter_mut().zip([red, green, blue, 255]) {
                *channel = (f32::from(source) * alpha + f32::from(*channel) * (1.0 - alpha)).round() as u8;
            }
        }
    }
}

/// Every mark at a few moments, for the preview images.
pub(super) fn draw_sheet_of_marks(pixmap: &mut Pixmap, dp: f32, tone: u32) {
    for (row, mark) in MARKS.iter().enumerate() {
        for column in 0..8 {
            let time = 3.0 + column as f32 * 0.17;
            let (cx, cy) = ((column as f32 * 48.0 + 34.0) * dp, (row as f32 * 50.0 + 80.0) * dp);
            draw_mark(pixmap, mark, cx, cy, dp * 1.6, tone, time);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_the_same_mark_as_the_desktop() {
        // `markForKey` in ThinkingIndicator.tsx, run in Node for these keys.
        for (key, mark) in [("", "spark"), ("env-1:thread-1", "ripple"), ("local:abc", "breathe")] {
            assert_eq!(mark_for_key(key), mark, "{key}");
        }
    }

    #[test]
    fn every_mark_draws_and_moves() {
        for mark in MARKS {
            let frame = |time: f32| {
                let mut pixmap = Pixmap::new(48, 48).unwrap();
                pixmap.fill(tiny_skia::Color::BLACK);
                draw_mark(&mut pixmap, mark, 24.0, 24.0, 2.6, 0xffff_ffff, time);
                pixmap.data().to_vec()
            };
            let (one, two) = (frame(1.0), frame(1.37));
            assert!(one.iter().chain(&two).any(|byte| *byte > 0 && *byte < 255), "{mark} draws");
            assert_ne!(one, two, "{mark} moves");
        }
    }

    #[test]
    fn easing_matches_css() {
        assert!((bezier(0.5, EASE_IN_OUT) - 0.5).abs() < 0.001);
        assert!((bezier(0.25, EASE_IN_OUT) - 0.129).abs() < 0.002);
        assert_eq!(keys(0.3, &[(0.0, 1.0), (0.6, 3.0)], None), 2.0);
    }
}
