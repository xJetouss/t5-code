//! Zooming a picture shown full screen: two fingers, or a double tap.

use std::time::{Duration, Instant};

use tiny_skia::Rect;

use super::files::{FileContent, FileView};
use super::{App, Screen, Touch};

const MOST_ZOOM: f32 = 8.0;
const DOUBLE_TAP_ZOOM: f32 = 2.5;
const DOUBLE_TAP: Duration = Duration::from_millis(300);
pub(super) const MARGIN_DP: f32 = 12.0;

/// How a picture stands in the file view; how far it is scrolled down is the view's scroll.
pub(super) struct Zoom {
    /// Times the size at which it fits the width.
    pub factor: f32,
    /// How far it is scrolled to the right.
    pub right: f32,
    /// The part of the screen it was last drawn in.
    pub area: Option<Rect>,
}

impl Default for Zoom {
    fn default() -> Self {
        Self { factor: 1.0, right: 0.0, area: None }
    }
}

/// Two fingers on the screen: the point between them and how far they are apart.
#[derive(Clone, Copy)]
pub(super) struct Pinch {
    middle: (f32, f32),
    apart: f32,
}

impl Pinch {
    fn of(a: (f32, f32), b: (f32, f32)) -> Self {
        Self {
            middle: ((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0),
            apart: (a.0 - b.0).hypot(a.1 - b.1).max(1.0),
        }
    }
}

/// Where a picture is drawn, and how far it scrolls each way.
pub(super) struct Placed {
    pub scale: f32,
    pub x: f32,
    pub y: f32,
    pub most_right: f32,
    pub most_down: f32,
}

pub(super) fn place(size: (u32, u32), area: Rect, dp: f32, factor: f32, right: f32, down: f32) -> Placed {
    let margin = MARGIN_DP * dp;
    let scale = ((area.width() - 2.0 * margin) / size.0 as f32).min(2.0 * dp) * factor;
    let (width, height) = (size.0 as f32 * scale, size.1 as f32 * scale);
    let most_right = (width + 2.0 * margin - area.width()).max(0.0);
    let most_down = (height + 2.0 * margin - area.height()).max(0.0);
    let start = |room: f32, length: f32, most: f32, at: f32| {
        if most > 0.0 { margin - at.clamp(0.0, most) } else { (room - length) / 2.0 }
    };
    Placed {
        scale,
        x: area.left() + start(area.width(), width, most_right, right),
        y: area.top() + start(area.height(), height, most_down, down),
        most_right,
        most_down,
    }
}

impl FileView {
    /// Makes the picture `factor` times its fitting size; what was at `from` goes to `to`.
    fn zoom_to(&mut self, factor: f32, from: (f32, f32), to: (f32, f32), dp: f32) {
        let (FileContent::Image(image), Some(area)) = (&self.content, self.zoom.area) else {
            return;
        };
        let size = (image.width(), image.height());
        let factor = factor.clamp(1.0, MOST_ZOOM);
        let old = place(size, area, dp, self.zoom.factor, self.zoom.right, self.scroll.offset);
        let new = place(size, area, dp, factor, 0.0, 0.0);
        let grown = new.scale / old.scale;
        let margin = MARGIN_DP * dp;
        self.zoom.factor = factor;
        self.zoom.right = (area.left() + margin - to.0 + (from.0 - old.x) * grown).clamp(0.0, new.most_right);
        self.scroll.max = new.most_down;
        self.scroll.offset = (area.top() + margin - to.1 + (from.1 - old.y) * grown).clamp(0.0, new.most_down);
        self.scroll.velocity = 0.0;
    }
}

impl App {
    fn zoomable(&mut self) -> Option<&mut FileView> {
        if self.screen != Screen::Chat || self.sheet.is_some() {
            return None;
        }
        self.file.as_mut().filter(|view| matches!(view.content, FileContent::Image(_)))
    }

    /// Whether the picture on the screen is larger than fits, so it moves in every direction.
    pub(super) fn zoomed(&mut self) -> bool {
        self.zoomable().is_some_and(|view| view.zoom.factor > 1.0)
    }

    /// Two fingers touch or move; false when there is nothing to zoom.
    pub fn pinch(&mut self, a: (f32, f32), b: (f32, f32)) -> bool {
        let (dp, before) = (self.dp, self.pinch);
        let Some(view) = self.zoomable() else {
            self.pinch = None;
            return false;
        };
        let now = Pinch::of(a, b);
        if let Some(before) = before {
            view.zoom_to(view.zoom.factor * now.apart / before.apart, before.middle, now.middle, dp);
        }
        self.pinch = Some(now);
        self.touch = None;
        self.last_tap = None;
        self.dirty = true;
        true
    }

    /// A finger left or joined, so the next [`App::pinch`] starts anew. A single one left at
    /// `rest` goes on moving the picture. False when nothing was being zoomed.
    pub fn pinch_end(&mut self, rest: Option<(f32, f32)>) -> bool {
        if self.pinch.take().is_none() {
            return false;
        }
        if let Some(at) = rest {
            self.touch = Some(Touch {
                table: None,
                sideways: false,
                started: Instant::now(),
                slider: false,
                start: at,
                last: at,
                last_time: Instant::now(),
                dragging: true,
            });
        }
        self.dirty = true;
        true
    }

    /// A tap on the picture: the second in a row zooms in there, or out again.
    pub(super) fn tap_picture(&mut self, at: (f32, f32)) {
        let dp = self.dp;
        let double = self.last_tap.take().is_some_and(|(when, before)| {
            when.elapsed() <= DOUBLE_TAP && (before.0 - at.0).hypot(before.1 - at.1) < 40.0 * dp
        });
        let Some(view) = self.zoomable() else {
            return;
        };
        if double {
            let factor = if view.zoom.factor > 1.0 { 1.0 } else { DOUBLE_TAP_ZOOM };
            view.zoom_to(factor, at, at, dp);
        } else {
            self.last_tap = Some((Instant::now(), at));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ui::{Action, Insets};
    use tiny_skia::Pixmap;

    fn showing(width: u32, height: u32) -> (App, Pixmap) {
        let mut app = App::new(std::env::temp_dir().join("t5-android-zoom"), 1.0, true);
        app.demo("chat");
        app.open_picture("p".into(), "p.png".into());
        app.file.as_mut().unwrap().content = FileContent::Image(Pixmap::new(width, height).unwrap());
        let mut screen = Pixmap::new(400, 800).unwrap();
        app.draw(&mut screen, Insets::default());
        (app, screen)
    }

    /// The picture's point under a place on the screen, from 0 to 1.
    fn under(app: &App, at: (f32, f32)) -> (f32, f32) {
        let view = app.file.as_ref().unwrap();
        let FileContent::Image(image) = &view.content else { panic!("no picture") };
        let size = (image.width(), image.height());
        let placed = place(size, view.zoom.area.unwrap(), 1.0, view.zoom.factor, view.zoom.right, view.scroll.offset);
        (
            (at.0 - placed.x) / placed.scale / size.0 as f32,
            (at.1 - placed.y) / placed.scale / size.1 as f32,
        )
    }

    #[test]
    fn a_pinch_keeps_the_point_between_the_fingers() {
        let (mut app, mut screen) = showing(1000, 1800);
        let before = under(&app, (200.0, 400.0));
        assert!(app.pinch((150.0, 400.0), (250.0, 400.0)));
        assert!(app.pinch((100.0, 420.0), (320.0, 420.0)));
        app.draw(&mut screen, Insets::default());
        let after = under(&app, (210.0, 420.0));
        assert!((before.0 - after.0).abs() < 0.01 && (before.1 - after.1).abs() < 0.01, "{before:?} {after:?}");

        // The finger that stays moves the picture sideways, and its lift is no tap.
        let right = app.file.as_ref().unwrap().zoom.right;
        assert!(app.pinch_end(Some((320.0, 420.0))));
        app.touch_move(300.0, 420.0);
        app.touch_up(300.0, 420.0);
        assert_eq!(app.file.as_ref().unwrap().zoom.right, right + 20.0);
        assert!(app.last_tap.is_none());

        // Closer than fitting is not possible.
        app.pinch((0.0, 400.0), (400.0, 400.0));
        app.pinch((199.0, 400.0), (201.0, 400.0));
        let zoom = &app.file.as_ref().unwrap().zoom;
        assert_eq!((zoom.factor, zoom.right), (1.0, 0.0));
    }

    #[test]
    fn a_double_tap_zooms_in_and_out() {
        let (mut app, _) = showing(1000, 800);
        let mut tap = |x: f32, y: f32| {
            app.touch_down(x, y);
            app.touch_up(x, y);
            app.file.as_ref().unwrap().zoom.factor
        };
        assert_eq!(tap(200.0, 400.0), 1.0);
        assert_eq!(tap(205.0, 400.0), DOUBLE_TAP_ZOOM);
        assert_eq!(tap(200.0, 400.0), DOUBLE_TAP_ZOOM);
        assert_eq!(tap(200.0, 400.0), 1.0);
        assert_eq!(tap(20.0, 700.0), 1.0);
        assert_eq!(tap(380.0, 300.0), 1.0, "two taps apart are no double tap");
    }

    #[test]
    fn two_fingers_do_nothing_in_a_chat() {
        let (mut app, _) = showing(10, 10);
        app.focus = super::super::Focus::None;
        app.act(Action::Back);
        assert!(app.file.is_none());
        assert!(!app.pinch((0.0, 0.0), (9.0, 9.0)));
        assert!(!app.pinch_end(None));
    }
}
