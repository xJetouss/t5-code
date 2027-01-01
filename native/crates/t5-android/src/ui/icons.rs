//! Line icons drawn like the desktop's (lucide): folder, pencil, the four permission marks, plan,
//! chevrons. Each is centred on (cx, cy) in a 16 dp box and stroked at 1.6 dp.

use tiny_skia::{Paint, Path, PathBuilder, Pixmap, Transform};

use super::color;

fn stroke(pixmap: &mut Pixmap, path: Option<Path>, rgba: u32, width: f32) {
    let Some(path) = path else {
        return;
    };
    let mut paint = Paint::default();
    paint.set_color(color(rgba));
    paint.anti_alias = true;
    let stroke = tiny_skia::Stroke {
        width,
        line_cap: tiny_skia::LineCap::Round,
        line_join: tiny_skia::LineJoin::Round,
        ..Default::default()
    };
    pixmap.stroke_path(&path, &paint, &stroke, Transform::identity(), None);
}

/// A path in a 24-unit lucide box, scaled to `dp` and centred on (cx, cy).
struct Pen {
    path: PathBuilder,
    cx: f32,
    cy: f32,
    unit: f32,
}

impl Pen {
    fn new(cx: f32, cy: f32, dp: f32) -> Self {
        Self {
            path: PathBuilder::new(),
            cx,
            cy,
            unit: dp * 16.0 / 24.0,
        }
    }
    fn at(&self, x: f32, y: f32) -> (f32, f32) {
        (self.cx + (x - 12.0) * self.unit, self.cy + (y - 12.0) * self.unit)
    }
    fn m(&mut self, x: f32, y: f32) -> &mut Self {
        let (x, y) = self.at(x, y);
        self.path.move_to(x, y);
        self
    }
    fn l(&mut self, x: f32, y: f32) -> &mut Self {
        let (x, y) = self.at(x, y);
        self.path.line_to(x, y);
        self
    }
    fn q(&mut self, x1: f32, y1: f32, x: f32, y: f32) -> &mut Self {
        let (x1, y1) = self.at(x1, y1);
        let (x, y) = self.at(x, y);
        self.path.quad_to(x1, y1, x, y);
        self
    }
    fn close(&mut self) -> &mut Self {
        self.path.close();
        self
    }
    fn draw(self, pixmap: &mut Pixmap, rgba: u32, dp: f32) {
        stroke(pixmap, self.path.finish(), rgba, 1.6 * dp);
    }
    fn fill(self, pixmap: &mut Pixmap, rgba: u32) {
        let Some(path) = self.path.finish() else {
            return;
        };
        let mut paint = Paint::default();
        paint.set_color(color(rgba));
        paint.anti_alias = true;
        pixmap.fill_path(&path, &paint, tiny_skia::FillRule::Winding, Transform::identity(), None);
    }
}

/// Lucide's rotate-ccw: back to the default.
pub(super) fn rotate_ccw(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    // The ring from the arrow's tail at the left, round under and over to the top-left.
    let steps = 28;
    let (from, to) = (std::f32::consts::PI, std::f32::consts::PI * 2.0 + std::f32::consts::FRAC_PI_4 * 3.0);
    for step in 0..=steps {
        let angle = from + (to - from) * step as f32 / steps as f32;
        let (x, y) = (12.0 + 9.0 * angle.cos(), 12.0 - 9.0 * angle.sin());
        if step == 0 {
            pen.m(x, y);
        } else {
            pen.l(x, y);
        }
    }
    pen.l(3.0, 8.0);
    pen.m(3.0, 3.0).l(3.0, 8.0).l(8.0, 8.0);
    pen.draw(pixmap, rgba, dp);
}

/// A filled five-pointed star: the favourite models.
pub(super) fn star(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    for index in 0..10 {
        let angle = std::f32::consts::PI * (index as f32 / 5.0) - std::f32::consts::FRAC_PI_2;
        let radius = if index % 2 == 0 { 10.5 } else { 4.6 };
        let (x, y) = (12.0 + radius * angle.cos(), 12.5 + radius * angle.sin());
        if index == 0 {
            pen.m(x, y);
        } else {
            pen.l(x, y);
        }
    }
    pen.close();
    pen.fill(pixmap, rgba);
}

/// Lucide's eye-off: a chat that is not kept.
pub(super) fn eye_off(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    pen.m(10.7, 5.1).q(17.6, 4.4, 21.9, 12.0).q(21.3, 13.6, 20.5, 14.7);
    pen.m(14.1, 14.2).q(12.0, 15.8, 10.2, 13.9).q(8.4, 11.9, 9.9, 9.9);
    pen.m(17.5, 17.5).q(13.8, 19.9, 9.4, 18.8).q(4.6, 17.5, 2.1, 12.0).q(3.6, 8.6, 6.5, 6.5);
    pen.m(2.0, 2.0).l(22.0, 22.0);
    pen.draw(pixmap, rgba, dp);
}

/// Lucide's paperclip: attach a file.
pub(super) fn paperclip(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    pen.m(13.2, 7.8)
        .l(7.6, 13.4)
        .q(6.2, 14.9, 7.6, 16.3)
        .q(9.0, 17.7, 10.5, 16.3)
        .l(18.8, 7.9)
        .q(21.4, 5.1, 18.8, 2.4)
        .q(16.0, -0.2, 13.2, 2.4)
        .l(4.8, 10.8)
        .q(0.8, 15.0, 4.8, 19.2)
        .q(9.0, 23.2, 13.2, 19.2)
        .l(18.8, 13.6);
    pen.draw(pixmap, rgba, dp);
}

/// Lucide's file: an attachment without a picture.
pub(super) fn file(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    pen.m(14.0, 2.0)
        .l(6.0, 2.0)
        .q(4.0, 2.0, 4.0, 4.0)
        .l(4.0, 20.0)
        .q(4.0, 22.0, 6.0, 22.0)
        .l(18.0, 22.0)
        .q(20.0, 22.0, 20.0, 20.0)
        .l(20.0, 8.0)
        .l(14.0, 2.0)
        .l(14.0, 8.0)
        .l(20.0, 8.0);
    pen.draw(pixmap, rgba, dp);
}

/// Lucide's x: remove.
pub(super) fn cross(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    pen.m(5.0, 5.0).l(19.0, 19.0);
    pen.m(19.0, 5.0).l(5.0, 19.0);
    pen.draw(pixmap, rgba, dp);
}

/// Lucide's trash-2: delete.
pub(super) fn trash(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    pen.m(3.0, 6.0).l(21.0, 6.0);
    pen.m(19.0, 6.0).l(19.0, 20.0).q(19.0, 22.0, 17.0, 22.0).l(7.0, 22.0).q(5.0, 22.0, 5.0, 20.0).l(5.0, 6.0);
    pen.m(8.0, 6.0).l(8.0, 4.0).q(8.0, 2.0, 10.0, 2.0).l(14.0, 2.0).q(16.0, 2.0, 16.0, 4.0).l(16.0, 6.0);
    pen.m(10.0, 11.0).l(10.0, 17.0);
    pen.m(14.0, 11.0).l(14.0, 17.0);
    pen.draw(pixmap, rgba, dp);
}

/// Lucide's folder-open: an unfolded project.
pub(super) fn folder_open(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    pen.m(6.0, 14.0)
        .l(7.5, 11.1)
        .q(8.1, 10.0, 9.4, 10.0)
        .l(20.0, 10.0)
        .q(22.0, 10.0, 21.4, 12.5)
        .l(19.9, 18.5)
        .q(19.5, 20.0, 18.0, 20.0)
        .l(4.0, 20.0)
        .q(2.0, 20.0, 2.0, 18.0)
        .l(2.0, 5.0)
        .q(2.0, 3.0, 4.0, 3.0)
        .l(7.9, 3.0)
        .l(10.0, 6.0)
        .l(18.0, 6.0)
        .q(20.0, 6.0, 20.0, 8.0)
        .l(20.0, 10.0);
    pen.draw(pixmap, rgba, dp);
}

pub(super) fn folder(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    pen.m(4.0, 20.0)
        .l(20.0, 20.0)
        .q(22.0, 20.0, 22.0, 18.0)
        .l(22.0, 8.0)
        .q(22.0, 6.0, 20.0, 6.0)
        .l(12.0, 6.0)
        .l(10.0, 3.5)
        .l(4.0, 3.5)
        .q(2.0, 3.5, 2.0, 5.5)
        .l(2.0, 18.0)
        .q(2.0, 20.0, 4.0, 20.0)
        .close();
    pen.draw(pixmap, rgba, dp);
}

/// A pencil on a line: something written and not sent yet.
pub(super) fn pencil(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    pen.m(12.0, 20.0).l(21.0, 20.0);
    pen.m(16.5, 3.5)
        .l(20.5, 7.5)
        .l(8.0, 20.0)
        .l(4.0, 20.0)
        .l(4.0, 16.0)
        .close();
    pen.draw(pixmap, rgba, dp);
}

/// Supervised: a closed lock.
pub(super) fn lock(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    pen.m(5.0, 11.0)
        .l(19.0, 11.0)
        .l(19.0, 21.0)
        .l(5.0, 21.0)
        .close();
    pen.m(7.5, 11.0)
        .l(7.5, 7.0)
        .q(7.5, 2.5, 12.0, 2.5)
        .q(16.5, 2.5, 16.5, 7.0)
        .l(16.5, 11.0);
    pen.draw(pixmap, rgba, dp);
}

/// Auto-accept edits: a pen over a line.
pub(super) fn pen_line(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    pencil(pixmap, cx, cy, dp, rgba);
}

fn shield(pen: &mut Pen) {
    pen.m(12.0, 22.0)
        .q(20.0, 18.0, 20.0, 13.0)
        .l(20.0, 5.0)
        .l(12.0, 2.0)
        .l(4.0, 5.0)
        .l(4.0, 13.0)
        .q(4.0, 18.0, 12.0, 22.0)
        .close();
}

/// Auto: a shield with a check.
pub(super) fn shield_check(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    shield(&mut pen);
    pen.m(9.0, 12.0).l(11.0, 14.0).l(15.0, 10.0);
    pen.draw(pixmap, rgba, dp);
}

/// Full access: a crossed-out shield.
pub(super) fn shield_off(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    shield(&mut pen);
    pen.m(2.0, 2.0).l(22.0, 22.0);
    pen.draw(pixmap, rgba, dp);
}

/// The icon of a permission mode, as `runtimeModeConfig` on the desktop.
pub(super) fn access(pixmap: &mut Pixmap, mode: &str, cx: f32, cy: f32, dp: f32, rgba: u32) {
    match mode {
        "approval-required" => lock(pixmap, cx, cy, dp, rgba),
        "auto-accept-edits" => pen_line(pixmap, cx, cy, dp, rgba),
        "auto" => shield_check(pixmap, cx, cy, dp, rgba),
        _ => shield_off(pixmap, cx, cy, dp, rgba),
    }
}

/// Plan first: a checklist.
pub(super) fn list_todo(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    pen.m(3.0, 6.0).l(5.0, 8.0).l(8.5, 4.5);
    pen.m(3.0, 16.0).l(8.0, 16.0).l(8.0, 21.0).l(3.0, 21.0).close();
    pen.m(12.0, 6.0).l(21.0, 6.0);
    pen.m(12.0, 12.0).l(21.0, 12.0);
    pen.m(12.0, 18.5).l(21.0, 18.5);
    pen.draw(pixmap, rgba, dp);
}

/// "›" pointing right, or "⌄" when `down`.
pub(super) fn chevron(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32, down: bool) {
    let mut pen = Pen::new(cx, cy, dp);
    if down {
        pen.m(7.0, 9.5).l(12.0, 14.5).l(17.0, 9.5);
    } else {
        pen.m(9.5, 7.0).l(14.5, 12.0).l(9.5, 17.0);
    }
    pen.draw(pixmap, rgba, dp);
}

/// lucide "arrow-up".
pub(super) fn arrow_up(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    pen.m(5.0, 12.0).l(12.0, 5.0).l(19.0, 12.0);
    pen.m(12.0, 19.0).l(12.0, 5.0);
    pen.draw(pixmap, rgba, dp);
}

pub(super) fn plus(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut pen = Pen::new(cx, cy, dp);
    pen.m(5.0, 12.0).l(19.0, 12.0);
    pen.m(12.0, 5.0).l(12.0, 19.0);
    pen.draw(pixmap, rgba, dp);
}

/// The vertical bar of a scrollable view, at its right edge, while there is more to scroll.
#[allow(clippy::too_many_arguments)]
pub(super) fn scrollbar(
    pixmap: &mut Pixmap,
    right: f32,
    top: f32,
    bottom: f32,
    offset: f32,
    max: f32,
    dp: f32,
    rgba: u32,
) {
    let view = bottom - top;
    if max <= 0.5 || view <= 8.0 * dp {
        return;
    }
    let thumb = (view * view / (view + max)).max(28.0 * dp).min(view);
    let y = top + (view - thumb) * (offset / max).clamp(0.0, 1.0);
    if let Some(rect) = tiny_skia::Rect::from_xywh(right - 5.0 * dp, y, 3.0 * dp, thumb) {
        super::round_rect(pixmap, rect, 1.5 * dp, rgba);
    }
}
