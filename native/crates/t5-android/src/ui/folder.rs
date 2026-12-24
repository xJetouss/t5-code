//! A folder in the file view: its folders as cards, its pictures as a grid of thumbnails, its
//! other files as a list with a coloured badge for their kind.

use std::collections::{HashMap, HashSet, VecDeque};

use serde_json::{Value, json};
use t5_client::Command;
use tiny_skia::{Pixmap, Rect};

use super::{Action, App, Background, circle, draw_cover, files, fill_rect, icons, round_rect, stroke_round_rect};
use crate::i18n::t;
use crate::text::Weight;

const KEY: &str = "folder-picture:";
/// Thumbnails kept, about 0.4 MB each.
const KEPT: usize = 80;
const AT_ONCE: usize = 3;
const COLUMNS: usize = 3;
/// The folder icons' colour.
const FOLDER: u32 = 0x4a9d_f8ff;

#[derive(Default)]
pub(super) struct FolderPictures {
    pictures: HashMap<String, Option<Pixmap>>,
    order: VecDeque<String>,
    loading: HashSet<String>,
    /// The tiles' side in pixels, as last drawn.
    side: u32,
}

impl FolderPictures {
    pub fn loaded(&mut self, path: String, picture: Option<Pixmap>) {
        self.loading.remove(&path);
        if self.pictures.insert(path.clone(), picture).is_none() {
            self.order.push_back(path);
        }
        while self.order.len() > KEPT {
            if let Some(oldest) = self.order.pop_front() {
                self.pictures.remove(&oldest);
            }
        }
    }

    /// Answers of the old connection never come: ask again.
    pub fn reconnected(&mut self) {
        self.loading.clear();
    }

    pub fn put(&mut self, path: &str, picture: Pixmap) {
        self.loaded(path.to_owned(), Some(picture));
    }
}

fn name_of(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

/// The badge of a file: up to four letters of its extension and a colour for its kind.
fn badge(name: &str) -> (String, u32) {
    let extension = name
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())
        .unwrap_or_default();
    let tone = match extension.as_str() {
        "ts" | "tsx" | "css" | "scss" | "c" | "cpp" | "h" | "cs" => 0x3b82_f6ff,
        "js" | "jsx" | "mjs" | "cjs" | "json" | "jsonl" => 0xeab3_08ff,
        "rs" | "html" | "java" | "kt" | "swift" | "rb" => 0xf973_16ff,
        "py" | "go" | "sh" | "ps1" | "bat" | "lua" | "gd" => 0x10b9_81ff,
        "md" | "txt" | "log" | "rtf" | "doc" | "docx" => 0x8b8f_99ff,
        "pdf" | "ppt" | "pptx" => 0xef44_44ff,
        "mp4" | "mov" | "webm" | "mkv" | "mp3" | "wav" | "ogg" | "m4a" => 0xec48_99ff,
        "gif" | "webp" | "bmp" | "ico" | "svg" | "psd" | "blend" | "glb" => 0xa855_f7ff,
        "zip" | "7z" | "rar" | "gz" | "exe" | "dll" | "apk" | "gguf" => 0x9270_5cff,
        "csv" | "xls" | "xlsx" | "db" | "sqlite" => 0x22a3_5aff,
        _ => 0x7d85_96ff,
    };
    let label: String = extension.chars().take(4).collect();
    (label.to_uppercase(), tone)
}

fn tint(rgba: u32, alpha: u32) -> u32 {
    (rgba & 0xffff_ff00) | alpha
}

/// The view of the screen the folder scrolls in.
struct Pane {
    top: f32,
    bottom: f32,
    width: f32,
}

impl App {
    /// Draws the entries from `y` on; returns how tall they are.
    pub(super) fn draw_folder(
        &mut self,
        pixmap: &mut Pixmap,
        entries: &[(String, bool)],
        y: f32,
        view_top: f32,
        view_bottom: f32,
    ) -> f32 {
        let dp = self.dp;
        let p = self.palette;
        let pane = Pane { top: view_top, bottom: view_bottom, width: pixmap.width() as f32 };
        if entries.is_empty() {
            let (cx, cy) = (pane.width / 2.0, view_top + (view_bottom - view_top) * 0.4);
            circle(pixmap, cx, cy, 36.0 * dp, p.secondary);
            icons::folder_open(pixmap, cx, cy, 2.0 * dp, p.muted_foreground);
            let text = t("This folder is empty.");
            let size = 15.0 * dp;
            let text_width = self.fonts.width(text, size, Weight::Regular);
            self.fonts.draw(pixmap, text, cx - text_width / 2.0, cy + 66.0 * dp, size, Weight::Regular, p.muted_foreground);
            return 0.0;
        }
        let folders: Vec<&String> = entries.iter().filter(|(_, folder)| *folder).map(|(path, _)| path).collect();
        let (pictures, others): (Vec<&String>, Vec<&String>) = entries
            .iter()
            .filter(|(_, folder)| !*folder)
            .map(|(path, _)| path)
            .partition(|path| files::is_image(path));
        let start = y;
        let mut y = y + 6.0 * dp;
        if !folders.is_empty() {
            y = self.folder_heading(pixmap, t("Folders"), folders.len(), y, &pane);
            y = self.folder_cards(pixmap, &folders, y, &pane);
        }
        if !pictures.is_empty() {
            y = self.folder_heading(pixmap, t("Pictures"), pictures.len(), y, &pane);
            y = self.folder_grid(pixmap, &pictures, y, &pane);
        }
        if !others.is_empty() {
            y = self.folder_heading(pixmap, t("Files"), others.len(), y, &pane);
            y = self.folder_files(pixmap, &others, y, &pane);
        }
        y - start + 12.0 * dp
    }

    fn folder_hit(&mut self, x: f32, y: f32, width: f32, height: f32, pane: &Pane, target: String) {
        let top = y.max(pane.top);
        if let Some(rect) = Rect::from_xywh(x, top, width, (y + height).min(pane.bottom) - top) {
            self.hits.push((rect, Action::OpenEntry(target)));
        }
    }

    fn folder_heading(&mut self, pixmap: &mut Pixmap, title: &str, count: usize, y: f32, pane: &Pane) -> f32 {
        let dp = self.dp;
        let p = self.palette;
        let height = 38.0 * dp;
        if y + height >= pane.top && y <= pane.bottom {
            let size = 13.0 * dp;
            let baseline = y + 25.0 * dp;
            let drawn = self.fonts.draw(pixmap, title, 16.0 * dp, baseline, size, Weight::Medium, p.foreground);
            let x = 16.0 * dp + drawn + 7.0 * dp;
            self.fonts.draw(pixmap, &count.to_string(), x, baseline, size, Weight::Regular, p.muted_foreground);
        }
        y + height
    }

    /// Two folder cards to a row.
    fn folder_cards(&mut self, pixmap: &mut Pixmap, folders: &[&String], mut y: f32, pane: &Pane) -> f32 {
        let dp = self.dp;
        let p = self.palette;
        let (margin, gap, height) = (16.0 * dp, 8.0 * dp, 54.0 * dp);
        let card = (pane.width - 2.0 * margin - gap) / 2.0;
        let size = 14.0 * dp;
        for row in folders.chunks(2) {
            if y + height >= pane.top && y <= pane.bottom {
                for (column, path) in row.iter().enumerate() {
                    let x = margin + column as f32 * (card + gap);
                    let cy = y + height / 2.0;
                    if let Some(rect) = Rect::from_xywh(x, y, card, height) {
                        round_rect(pixmap, rect, 14.0 * dp, p.card);
                        stroke_round_rect(pixmap, rect, 14.0 * dp, p.border, dp);
                    }
                    let tile = 34.0 * dp;
                    if let Some(rect) = Rect::from_xywh(x + 10.0 * dp, cy - tile / 2.0, tile, tile) {
                        round_rect(pixmap, rect, 10.0 * dp, tint(FOLDER, 0x2b));
                    }
                    icons::folder(pixmap, x + 10.0 * dp + tile / 2.0, cy, 1.1 * dp, FOLDER);
                    let left = x + 20.0 * dp + tile;
                    let name = self.fonts.ellipsize(name_of(path), size, Weight::Medium, x + card - 10.0 * dp - left);
                    let baseline = cy + self.fonts.ascent(size) / 2.0 - 2.0 * dp;
                    self.fonts.draw(pixmap, &name, left, baseline, size, Weight::Medium, p.foreground);
                    self.folder_hit(x, y, card, height, pane, format!("{path}/"));
                }
            }
            y += height + gap;
        }
        y
    }

    /// The pictures, three to a row with their names, loaded as they come into view.
    fn folder_grid(&mut self, pixmap: &mut Pixmap, pictures: &[&String], mut y: f32, pane: &Pane) -> f32 {
        let dp = self.dp;
        let p = self.palette;
        let (margin, gap) = (16.0 * dp, 8.0 * dp);
        let side = (pane.width - 2.0 * margin - (COLUMNS - 1) as f32 * gap) / COLUMNS as f32;
        let height = side + 24.0 * dp;
        let small = 11.5 * dp;
        self.folder_pictures.side = side.round() as u32;
        for row in pictures.chunks(COLUMNS) {
            if y + height >= pane.top && y <= pane.bottom {
                for (column, path) in row.iter().enumerate() {
                    let x = margin + column as f32 * (side + gap);
                    let Some(frame) = Rect::from_xywh(x, y, side, side) else {
                        continue;
                    };
                    round_rect(pixmap, frame, 12.0 * dp, p.secondary);
                    match self.folder_pictures.pictures.get(path.as_str()) {
                        Some(Some(picture)) => draw_cover(pixmap, picture, frame, 12.0 * dp),
                        Some(None) => {
                            icons::file(pixmap, x + side / 2.0, y + side / 2.0, 1.5 * dp, p.muted_foreground);
                        }
                        None => {
                            let soft = tint(p.muted_foreground, 0x59);
                            for dot in 0..3 {
                                circle(pixmap, x + side / 2.0 + (dot as f32 - 1.0) * 9.0 * dp, y + side / 2.0, 2.5 * dp, soft);
                            }
                            self.load_folder_picture(path);
                        }
                    }
                    stroke_round_rect(pixmap, frame, 12.0 * dp, p.border, dp);
                    let name = self.fonts.ellipsize(name_of(path), small, Weight::Regular, side - 4.0 * dp);
                    let name_width = self.fonts.width(&name, small, Weight::Regular);
                    let left = x + (side - name_width) / 2.0;
                    self.fonts.draw(pixmap, &name, left, y + side + 15.0 * dp, small, Weight::Regular, p.muted_foreground);
                    self.folder_hit(x, y, side, height, pane, (*path).clone());
                }
            }
            y += height + 4.0 * dp;
        }
        y
    }

    /// The other files in one card, a badge with their extension before each name.
    fn folder_files(&mut self, pixmap: &mut Pixmap, others: &[&String], mut y: f32, pane: &Pane) -> f32 {
        let dp = self.dp;
        let p = self.palette;
        let (margin, row) = (16.0 * dp, 52.0 * dp);
        let width = pane.width - 2.0 * margin;
        // Only the part on the screen is drawn, a little over, so long lists cost nothing.
        let total = others.len() as f32 * row;
        let shown_top = y.max(pane.top - 40.0 * dp);
        let shown_bottom = (y + total).min(pane.bottom + 40.0 * dp);
        if let Some(card) = Rect::from_ltrb(margin, shown_top, margin + width, shown_bottom) {
            round_rect(pixmap, card, 14.0 * dp, p.card);
            stroke_round_rect(pixmap, card, 14.0 * dp, p.border, dp);
        }
        let size = 14.0 * dp;
        for (index, path) in others.iter().enumerate() {
            if y + row >= pane.top && y <= pane.bottom {
                let cy = y + row / 2.0;
                let name = name_of(path);
                let (label, tone) = badge(name);
                let tile = 34.0 * dp;
                let tile_x = margin + 10.0 * dp;
                if let Some(rect) = Rect::from_xywh(tile_x, cy - tile / 2.0, tile, tile) {
                    round_rect(pixmap, rect, 10.0 * dp, tint(tone, 0x2b));
                }
                if label.is_empty() {
                    icons::file(pixmap, tile_x + tile / 2.0, cy, 1.1 * dp, tone);
                } else {
                    let mut letters = if label.len() > 3 { 9.5 } else { 11.0 } * dp;
                    let room = tile - 5.0 * dp;
                    let wide = self.fonts.width(&label, letters, Weight::Bold);
                    if wide > room {
                        letters *= room / wide;
                    }
                    let label_width = self.fonts.width(&label, letters, Weight::Bold);
                    let baseline = cy + self.fonts.ascent(letters) / 2.0 - 1.2 * dp;
                    self.fonts.draw(pixmap, &label, tile_x + (tile - label_width) / 2.0, baseline, letters, Weight::Bold, tone);
                }
                let left = tile_x + tile + 12.0 * dp;
                let shown = self.fonts.ellipsize(name, size, Weight::Regular, margin + width - 26.0 * dp - left);
                let baseline = cy + self.fonts.ascent(size) / 2.0 - 2.0 * dp;
                self.fonts.draw(pixmap, &shown, left, baseline, size, Weight::Regular, p.foreground);
                icons::chevron(pixmap, margin + width - 16.0 * dp, cy, 0.8 * dp, p.muted_foreground, false);
                if index + 1 < others.len() {
                    fill_rect(pixmap, left, y + row - dp, margin + width - left, dp, p.border);
                }
                self.folder_hit(margin, y, width, row, pane, (*path).clone());
            }
            y += row;
        }
        y
    }

    fn load_folder_picture(&mut self, path: &str) {
        if self.folder_pictures.loading.len() >= AT_ONCE || self.folder_pictures.loading.contains(path) {
            return;
        }
        let Some(cwd) = self.thread_folder() else {
            return;
        };
        self.folder_pictures.loading.insert(path.to_owned());
        self.send(Command::Call {
            key: format!("{KEY}{path}"),
            tag: "assets.createUrl".into(),
            payload: json!({ "resource": { "_tag": "draft-workspace-file", "cwd": cwd, "path": path } }),
        });
    }

    /// The server's address of a thumbnail's picture: fetched and cut off the UI thread.
    pub(super) fn folder_picture_reply(&mut self, key: &str, result: &Result<Value, String>) -> bool {
        let Some(path) = key.strip_prefix(KEY).map(str::to_owned) else {
            return false;
        };
        let relative = result.as_ref().ok().and_then(|value| value["relativeUrl"].as_str());
        let (Some(relative), Some(session)) = (relative, self.session.clone()) else {
            self.folder_pictures.loaded(path, None);
            return true;
        };
        let url = format!("{}{relative}", session.origin);
        let sender = self.background.0.clone();
        let side = self.folder_pictures.side.max(1);
        std::thread::spawn(move || {
            let picture = files::fetch_picture(&session, &url).ok().and_then(|picture| tile(&picture, side));
            let _ = sender.send(Background::FolderPicture(path, picture));
        });
        true
    }
}

/// The middle of `picture` as a square of `side` pixels. Large pictures are halved first, so
/// fine detail does not flicker into noise.
fn tile(picture: &Pixmap, side: u32) -> Option<Pixmap> {
    let mut small: Option<Pixmap> = None;
    loop {
        let source = small.as_ref().unwrap_or(picture);
        let (width, height) = (source.width() / 2, source.height() / 2);
        if width.min(height) < side {
            break;
        }
        let mut half = Pixmap::new(width, height)?;
        let (from, to, stride) = (source.data(), half.data_mut(), source.width() as usize * 4);
        for y in 0..height as usize {
            for x in 0..width as usize {
                let at = y * 2 * stride + x * 8;
                for channel in 0..4 {
                    let sum = u32::from(from[at + channel])
                        + u32::from(from[at + 4 + channel])
                        + u32::from(from[at + stride + channel])
                        + u32::from(from[at + stride + 4 + channel]);
                    to[(y * width as usize + x) * 4 + channel] = (sum / 4) as u8;
                }
            }
        }
        small = Some(half);
    }
    let mut out = Pixmap::new(side, side)?;
    let frame = Rect::from_xywh(0.0, 0.0, side as f32, side as f32)?;
    draw_cover(&mut out, small.as_ref().unwrap_or(picture), frame, 0.0);
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thumbnails_are_square_and_keep_the_colour() {
        let mut picture = Pixmap::new(900, 400).unwrap();
        picture.fill(tiny_skia::Color::from_rgba8(200, 40, 40, 255));
        let small = tile(&picture, 100).unwrap();
        assert_eq!((small.width(), small.height()), (100, 100));
        let middle = small.pixel(50, 50).unwrap();
        assert_eq!((middle.red(), middle.green(), middle.alpha()), (200, 40, 255));
        // Smaller than the tile: scaled up, not lost.
        assert!(tile(&Pixmap::new(10, 10).unwrap(), 100).is_some());
    }

    #[test]
    fn only_so_many_thumbnails_stay() {
        let mut pictures = FolderPictures::default();
        for index in 0..KEPT + 5 {
            pictures.loaded(format!("{index}.png"), None);
        }
        assert_eq!(pictures.pictures.len(), KEPT);
        assert!(!pictures.pictures.contains_key("0.png"));
    }

    #[test]
    fn badges_name_the_kind() {
        assert_eq!(badge("main.rs").0, "RS");
        assert_eq!(badge("package.jsonl").0, "JSON");
        assert_eq!(badge("LICENSE").0, "");
    }
}
