//! Pictures in a chat: the ones sent with a message and the ones an answer shows by path. Each
//! is fetched once it comes into view; pictures out of view leave when they take too much memory.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use t5_client::{Command, ImageAttachment};
use tiny_skia::{Pixmap, PixmapPaint, Rect, Transform};

use super::files::{self, FileContent, FileView, is_image};
use super::{Action, App, Background, Scroll, draw_cover, round_rect, stroke_round_rect};
use crate::i18n::t;
use crate::text::Weight;

/// The key of a request and, before a fetched picture's id, the mark that it belongs here.
const KEY: &str = "picture:";
/// The same for a picture opened full screen, which is fetched again as large as it is.
const WHOLE_KEY: &str = "whole-picture:";
/// Before the path of a picture an answer shows; without it the id is an attachment's.
const PATH_ID: &str = "path:";
/// About 100 MB of decoded pictures.
const MOST_PIXELS: usize = 25_000_000;
const WIDEST: u32 = 1440;
/// About 32 MB of pictures as shown.
const MOST_FITTED_PIXELS: usize = 8_000_000;

pub(super) enum Picture {
    Loading,
    Ready(Pixmap),
    Failed,
}

#[derive(Default)]
pub(super) struct Pictures {
    items: HashMap<String, Picture>,
    /// Kept after a picture leaves, so the chat does not jump.
    sizes: HashMap<String, (u32, u32)>,
    seen: HashMap<String, Instant>,
    version: u64,
    /// Pictures as the chat shows them, by id and size: scaling one takes far longer than copying
    /// it, and scrolling shows the same ones frame after frame.
    fitted: HashMap<(String, u32, u32), Fitted>,
}

struct Fitted {
    /// Scaled and cropped, its corners cut.
    picture: Pixmap,
    seen: Instant,
}

impl Pictures {
    /// Another number whenever a picture arrived or failed.
    pub fn version(&self) -> u64 {
        self.version
    }

    pub fn insert(&mut self, id: String, picture: Picture) {
        if let Picture::Ready(ready) = &picture {
            self.sizes.insert(id.clone(), (ready.width(), ready.height()));
            self.seen.insert(id.clone(), Instant::now());
        }
        self.fitted.retain(|(fitted, ..), _| *fitted != id);
        self.items.insert(id, picture);
        self.version += 1;
        self.make_room();
    }

    fn make_room(&mut self) {
        let pixels = |picture: &Picture| match picture {
            Picture::Ready(ready) => ready.width() as usize * ready.height() as usize,
            _ => 0,
        };
        let mut total: usize = self.items.values().map(pixels).sum();
        while total > MOST_PIXELS {
            // Never one on screen: it would be fetched again at once.
            let oldest = self
                .items
                .iter()
                .filter(|(_, picture)| matches!(picture, Picture::Ready(_)))
                .filter_map(|(id, picture)| Some((*self.seen.get(id)?, id.clone(), pixels(picture))))
                .filter(|(seen, ..)| seen.elapsed() > Duration::from_secs(3))
                .min();
            let Some((_, id, size)) = oldest else {
                return;
            };
            self.items.remove(&id);
            total -= size;
        }
    }

    /// Whatever did not arrive over the old connection is asked for again.
    pub fn reconnected(&mut self) {
        self.items.retain(|_, picture| matches!(picture, Picture::Ready(_)));
        self.version += 1;
    }
}

/// A picture no wider than needed, to keep chats light.
fn slimmed(picture: Pixmap) -> Pixmap {
    if picture.width() <= WIDEST {
        return picture;
    }
    let scale = WIDEST as f32 / picture.width() as f32;
    let height = ((picture.height() as f32 * scale).round() as u32).max(1);
    let Some(mut small) = Pixmap::new(WIDEST, height) else {
        return picture;
    };
    let paint = PixmapPaint {
        quality: tiny_skia::FilterQuality::Bicubic,
        ..PixmapPaint::default()
    };
    small.draw_pixmap(0, 0, picture.as_ref(), &paint, Transform::from_scale(scale, scale), None);
    small
}

/// Lays `picture` over the pixels at (`x`, `y`), cut to the target.
fn copy_onto(target: &mut Pixmap, picture: &Pixmap, x: i32, y: i32) {
    let (width, height) = (target.width() as i32, target.height() as i32);
    let across = picture.width() as i32;
    let (from, to) = ((-x).max(0), (width - x).min(across));
    if from >= to {
        return;
    }
    for row in (-y).max(0)..(height - y).min(picture.height() as i32) {
        let source = &picture.data()[((row * across + from) * 4) as usize..((row * across + to) * 4) as usize];
        let start = (((y + row) * width + x + from) * 4) as usize;
        let line = &mut target.data_mut()[start..start + source.len()];
        for (under, over) in line.chunks_exact_mut(4).zip(source.chunks_exact(4)) {
            let rest = 255 - u32::from(over[3]);
            if rest == 0 {
                under.copy_from_slice(over);
                continue;
            }
            for (channel, part) in under.iter_mut().zip(over) {
                *channel = (u32::from(*part) + (u32::from(*channel) * rest + 127) / 255).min(255) as u8;
            }
        }
    }
}

impl App {
    /// The picture of an answer's `![alt](url)` when it lies on the computer and can be shown.
    /// Pictures from the web stay links: fetching them would tell their server about the reader.
    pub(super) fn chat_picture(&self, alt: &str, url: &str) -> Option<ImageAttachment> {
        let path = files::link_target(url).filter(|path| is_image(path) && !self.plain.open)?;
        let id = format!("{PATH_ID}{path}");
        (!matches!(self.pictures.items.get(&id), Some(Picture::Failed))).then(|| ImageAttachment {
            id,
            name: alt.to_owned(),
            mime_type: String::new(),
            file: false,
        })
    }

    /// The size an answer's picture is shown at; a guess until it is there.
    pub(super) fn picture_size(&self, id: &str, room: f32) -> (f32, f32) {
        let dp = self.dp;
        let Some(&(width, height)) = self.pictures.sizes.get(id) else {
            return (room.min(240.0 * dp), 140.0 * dp);
        };
        let (width, height) = (width as f32, height as f32);
        let scale = (room / width).min(320.0 * dp / height).min(dp);
        (width * scale, height * scale)
    }

    /// The picture, asking the server for it the first time.
    pub(super) fn picture(&mut self, image: &ImageAttachment) -> &Picture {
        self.pictures.seen.insert(image.id.clone(), Instant::now());
        if !self.pictures.items.contains_key(&image.id) {
            let state = if self.ask_for_picture(KEY, image) {
                Picture::Loading
            } else {
                Picture::Failed
            };
            if matches!(state, Picture::Failed) {
                self.pictures.version += 1;
            }
            self.pictures.items.insert(image.id.clone(), state);
        }
        &self.pictures.items[&image.id]
    }

    /// Asks for the picture's address; false when it lies nowhere the server could look.
    fn ask_for_picture(&self, key: &str, image: &ImageAttachment) -> bool {
        let resource = match image.id.strip_prefix(PATH_ID) {
            Some(path) => self
                .thread_folder()
                .map(|cwd| json!({ "_tag": "draft-workspace-file", "cwd": cwd, "path": path })),
            None => Some(json!({
                "_tag": "attachment",
                "attachmentId": image.id,
                "fileName": image.name,
                "mimeType": image.mime_type,
            })),
        };
        let Some(resource) = resource else {
            return false;
        };
        self.send(Command::Call {
            key: format!("{key}{}", image.id),
            tag: "assets.createUrl".into(),
            payload: json!({ "resource": resource }),
        });
        true
    }

    /// Draws the picture to fill `frame`, which starts on a whole pixel; false until it is there.
    pub(super) fn draw_fitted(&mut self, pixmap: &mut Pixmap, image: &ImageAttachment, frame: Rect, radius: f32) -> bool {
        let Picture::Ready(_) = self.picture(image) else {
            return false;
        };
        let pictures = &mut self.pictures;
        let Some(Picture::Ready(picture)) = pictures.items.get(&image.id) else {
            return false;
        };
        let (width, height) = (frame.width().ceil() as u32, frame.height().ceil() as u32);
        let key = (image.id.clone(), width, height);
        if !pictures.fitted.contains_key(&key) {
            let (Some(mut fitted), Some(all)) =
                (Pixmap::new(width, height), Rect::from_xywh(0.0, 0.0, frame.width(), frame.height()))
            else {
                return false;
            };
            draw_cover(&mut fitted, picture, all, radius);
            let pixels = |fitted: &Fitted| fitted.picture.pixels().len();
            if pictures.fitted.values().map(pixels).sum::<usize>() > MOST_FITTED_PIXELS {
                pictures.fitted.retain(|_, fitted| fitted.seen.elapsed() < Duration::from_secs(1));
            }
            pictures.fitted.insert(key.clone(), Fitted { picture: fitted, seen: Instant::now() });
        }
        if let Some(fitted) = pictures.fitted.get_mut(&key) {
            fitted.seen = Instant::now();
            copy_onto(pixmap, &fitted.picture, frame.x() as i32, frame.y() as i32);
        }
        true
    }

    /// An answer's picture in the chat; a tap opens it full screen.
    pub(super) fn draw_chat_picture(&mut self, pixmap: &mut Pixmap, image: &ImageAttachment, x: f32, y: f32, room: f32) {
        let dp = self.dp;
        let p = self.palette;
        let (width, height) = self.picture_size(&image.id, room);
        let Some(frame) = Rect::from_xywh(x.round(), y.round(), width, height) else {
            return;
        };
        let radius = (10.0 * dp).min(width.min(height) / 4.0);
        if !self.draw_fitted(pixmap, image, frame, radius) {
            round_rect(pixmap, frame, radius, p.secondary);
            let size = 12.5 * dp;
            let label = t("Loading …");
            let label_width = self.fonts.width(label, size, Weight::Regular);
            let (left, baseline) = (x + (width - label_width) / 2.0, y + height / 2.0 + 4.0 * dp);
            self.fonts.draw(pixmap, label, left, baseline, size, Weight::Regular, p.muted_foreground);
        }
        stroke_round_rect(pixmap, frame, radius, p.border, dp);
        let action = match image.id.strip_prefix(PATH_ID) {
            Some(path) => Action::OpenFile(path.to_owned()),
            None => Action::OpenPicture(image.id.clone(), image.name.clone()),
        };
        self.hits.push((frame, action));
    }

    /// The server's address for a picture: fetched off the UI thread.
    pub(super) fn picture_reply(&mut self, key: &str, result: &Result<Value, String>) -> bool {
        let whole = key.starts_with(WHOLE_KEY);
        let Some(id) = key.strip_prefix(if whole { WHOLE_KEY } else { KEY }) else {
            return false;
        };
        let relative = result.as_ref().ok().and_then(|value| value["relativeUrl"].as_str());
        match (relative, self.session.clone()) {
            (Some(relative), Some(session)) => {
                let url = format!("{}{relative}", session.origin);
                let path = key.to_owned();
                let sender = self.background.0.clone();
                std::thread::spawn(move || {
                    let picture = files::fetch_picture(&session, &url);
                    let picture = if whole { picture } else { picture.map(slimmed) };
                    let _ = sender.send(Background::File(path, picture));
                });
            }
            // The smaller one stays.
            _ if whole => {}
            _ => self.picture_arrived(id.to_owned(), Err(t("The picture could not be loaded.").into())),
        }
        true
    }

    /// A fetched picture: kept, and shown if it is open full screen.
    pub(super) fn picture_loaded(&mut self, path: &str, result: &Result<Pixmap, String>) -> bool {
        if let Some(id) = path.strip_prefix(WHOLE_KEY) {
            if self.picture_view.as_deref() == Some(id)
                && let (Some(view), Ok(image)) = (self.file.as_mut(), result)
            {
                view.content = FileContent::Image(image.clone());
            }
            return true;
        }
        let Some(id) = path.strip_prefix(KEY) else {
            return false;
        };
        self.picture_arrived(id.to_owned(), result.clone());
        true
    }

    fn picture_arrived(&mut self, id: String, result: Result<Pixmap, String>) {
        if self.picture_view.as_deref() == Some(id.as_str())
            && let Some(view) = self.file.as_mut()
            && !matches!(view.content, FileContent::Image(_))
        {
            view.content = match &result {
                Ok(image) => FileContent::Image(image.clone()),
                Err(error) => FileContent::Failed(error.clone()),
            };
        }
        self.pictures.insert(id, result.map_or(Picture::Failed, Picture::Ready));
    }

    /// A message's picture full screen, to scroll and zoom.
    pub(super) fn open_picture(&mut self, id: String, name: String) {
        // Its name in the text may be tapped before, or long after, the picture was in view.
        let image = ImageAttachment {
            id: id.clone(),
            name: name.clone(),
            mime_type: "image/png".into(),
            file: false,
        };
        let content = match self.picture(&image) {
            Picture::Ready(image) => FileContent::Image(image.clone()),
            Picture::Failed => FileContent::Failed(t("The picture could not be loaded.").into()),
            Picture::Loading => FileContent::Loading,
        };
        let slim = match &content {
            FileContent::Image(shown) => shown.width() >= WIDEST,
            FileContent::Loading => true,
            _ => false,
        };
        if slim {
            self.ask_for_picture(WHOLE_KEY, &image);
        }
        self.picture_view = Some(id);
        self.file = Some(FileView {
            path: name,
            content,
            scroll: Scroll::new(false),
            zoom: Default::default(),
            history: Vec::new(),
            searched: None,
        });
        self.dirty = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pictures_partly_off_the_screen_are_cut() {
        let mut target = Pixmap::new(4, 4).unwrap();
        let mut picture = Pixmap::new(3, 3).unwrap();
        picture.fill(tiny_skia::Color::WHITE);
        for (x, y, covered) in [(-2, -2, 1), (3, 3, 1), (2, 0, 6), (-3, 0, 0), (0, 9, 0), (0, -9, 0)] {
            target.fill(tiny_skia::Color::BLACK);
            copy_onto(&mut target, &picture, x, y);
            let white = target.pixels().iter().filter(|pixel| pixel.red() == 255).count();
            assert_eq!(white, covered, "{x} {y}");
        }
    }

    #[test]
    fn wide_pictures_get_slimmer() {
        let small = slimmed(Pixmap::new(2880, 1000).unwrap());
        assert_eq!((small.width(), small.height()), (1440, 500));
    }

    #[test]
    fn old_pictures_leave_and_keep_their_size() {
        let mut pictures = Pictures::default();
        let Some(long_ago) = Instant::now().checked_sub(Duration::from_secs(60)) else {
            return;
        };
        for id in ["a", "b", "c"] {
            pictures.insert(id.into(), Picture::Ready(Pixmap::new(3000, 3000).unwrap()));
            pictures.seen.insert(id.into(), long_ago);
        }
        pictures.make_room();
        assert_eq!(pictures.items.len(), 2);
        assert_eq!(pictures.sizes.len(), 3);
    }
}
