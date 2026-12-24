//! A file the agent touched, opened from its row in a chat: text as lines, pictures drawn.
//! Text comes from `projects.readFile`; pictures from a signed `/api/assets` URL, fetched and
//! decoded off the UI thread.

use std::io::Read;
use std::sync::mpsc::Sender;

use serde_json::{Value, json};
use t5_client::{Command, Session};
use tiny_skia::{FilterQuality, IntSize, Pixmap, PixmapPaint, Rect, Transform};

use super::zoom::{Zoom, place};
use super::{App, Background, Scroll, fill_rect, icons, round_rect, scrollbar_tone};
use crate::i18n::t;
use crate::text::Weight;

const READ_KEY: &str = "file:read";
const URL_KEY: &str = "file:url";
const LIST_KEY: &str = "file:list";
const FIND_KEY: &str = "file:find";
const MAX_LINES: usize = 4000;
const MAX_IMAGE_BYTES: u64 = 30 * 1024 * 1024;

pub(super) enum FileContent {
    Loading,
    Text(Vec<String>),
    Image(Pixmap),
    /// A folder's entries: path (as the server gives it) and whether it is a folder.
    Folder(Vec<(String, bool)>),
    Failed(String),
}

pub(super) struct FileView {
    pub path: String,
    pub content: FileContent,
    pub scroll: Scroll,
    pub zoom: Zoom,
    /// Paths opened before this one from a folder, for the back key.
    pub history: Vec<String>,
    /// The path as it was named, once the project was searched for it.
    pub searched: Option<String>,
}

pub(super) fn is_image(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"]
        .iter()
        .any(|extension| lower.ends_with(extension))
}

/// Files the phone can't show still open, as a short note instead of garbage.
fn is_other_binary(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [
        ".bmp", ".ico", ".pdf", ".zip", ".exe", ".dll", ".mp4", ".mp3", ".gguf",
    ]
    .iter()
    .any(|extension| lower.ends_with(extension))
}

fn is_folder_path(path: &str) -> bool {
    path.ends_with('/') || path.ends_with('\\')
}

/// `C:\\x`, `C:/x`, `/x` or `~/x`: outside the thread's folder the server takes it as is.
fn is_absolute(path: &str) -> bool {
    path.starts_with(['/', '~', '\\'])
        || path.as_bytes().get(1..3) == Some(b":\\".as_slice())
        || path.as_bytes().get(1..3) == Some(b":/".as_slice())
}

/// An absolute file path as the folder it is in and its name.
fn split_absolute(path: &str) -> Option<(String, String)> {
    let (folder, name) = path.rsplit_once(['/', '\\'])?;
    let folder = if folder.is_empty() || folder.ends_with(':') {
        format!("{folder}{}", if path.contains('\\') { '\\' } else { '/' })
    } else {
        folder.to_owned()
    };
    (!name.is_empty()).then(|| (folder, name.to_owned()))
}

/// The file or folder a link target or code span names (`src/main.rs`, `C:\\DEV\\app\\`,
/// `main.rs:42`), or `None` when it is no local path.
pub(super) fn path_target(candidate: &str) -> Option<String> {
    let candidate = local_path(candidate);
    looks_like_path(candidate).then(|| candidate.to_owned())
}

/// As [`path_target`] for a Markdown link, which may name any file: with spaces, escaped or
/// without an ending. `None` for web addresses and places on the page.
pub(super) fn link_target(target: &str) -> Option<String> {
    let target = target.trim();
    let decoded = String::from_utf8(super::logos::percent_decode(target)).unwrap_or_else(|_| target.into());
    let path = local_path(&decoded);
    let scheme = path.split_once(':').is_some_and(|(scheme, _)| {
        scheme.len() > 1 && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c))
    });
    (!path.is_empty() && path.len() <= 300 && !scheme && !path.starts_with('#') && !path.contains('\n'))
        .then(|| path.to_owned())
}

/// The path alone: no `file://`, no quotes, no line reference (`main.rs:42:5`, `main.rs#L42`),
/// and `/C:/x` as Windows writes it.
fn local_path(candidate: &str) -> &str {
    let candidate = candidate
        .trim()
        .trim_start_matches("file://")
        .trim_matches(|c| c == '<' || c == '>' || c == '"' || c == '\'');
    let mut path = match candidate.split_once("#L") {
        Some((head, line)) if line.starts_with(|c: char| c.is_ascii_digit()) => head,
        _ => candidate,
    };
    while let Some((head, tail)) = path.rsplit_once(':')
        && !tail.is_empty()
        && tail.chars().all(|c| c.is_ascii_digit() || c == '-')
        && head.len() > 2
    {
        path = head;
    }
    let bytes = path.as_bytes();
    let drive = bytes.len() > 2 && matches!(bytes[0], b'/' | b'\\') && bytes[1].is_ascii_alphabetic() && bytes[2] == b':';
    if drive { &path[1..] } else { path }
}

/// The entry that ends with the whole of `wanted`, the least deep one first.
fn best_match<'a>(wanted: &str, entries: impl Iterator<Item = &'a str>) -> Option<String> {
    let wanted = wanted.replace('\\', "/").to_lowercase();
    let wanted = wanted.trim_start_matches(['.', '/']);
    entries
        .filter(|entry| format!("/{}", entry.replace('\\', "/").to_lowercase()).ends_with(&format!("/{wanted}")))
        .min_by_key(|entry| entry.len())
        .map(str::to_owned)
}

fn looks_like_path(candidate: &str) -> bool {
    if candidate.len() < 3
        || candidate.len() > 300
        || candidate.contains(char::is_whitespace)
        || candidate.contains("://")
        || candidate.starts_with('#')
        || candidate.starts_with('-')
    {
        return false;
    }
    let has_separator = candidate.contains('/') || candidate.contains('\\');
    let name = candidate
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default();
    let has_extension = name
        .rsplit_once('.')
        .is_some_and(|(stem, extension)| {
            !stem.is_empty()
                && (1..=5).contains(&extension.len())
                && extension.chars().all(|c| c.is_ascii_alphanumeric())
                && !extension.chars().all(|c| c.is_ascii_digit())
        });
    // Code like `a.b()` or `x::y` is no path.
    let code = candidate.contains(['(', ')', '=', ';', '{', '}', ',', '*', '|']) || candidate.contains("::");
    let absolute = candidate.starts_with(['/', '~'])
        || candidate.as_bytes().get(1..3) == Some(b":\\".as_slice())
        || candidate.as_bytes().get(1..3) == Some(b":/".as_slice());
    !code
        && (has_extension
            || (has_separator && is_folder_path(candidate))
            || (absolute && has_separator && !name.is_empty()))
}

impl App {
    /// The folder the open thread works in: its worktree, else its project's folder.
    pub(super) fn thread_folder(&self) -> Option<String> {
        let thread = self
            .shell
            .threads
            .iter()
            .find(|thread| Some(&thread.id) == self.open_thread.as_ref())?;
        if let Some(worktree) = thread.worktree_path.clone() {
            return Some(worktree);
        }
        self.shell
            .projects
            .iter()
            .find(|project| project.id == thread.project_id)
            .map(|project| project.workspace_root.clone())
    }

    /// Opens a path from the chat; `from_folder` keeps the folder it was tapped in for back.
    pub(super) fn open_file(&mut self, path: String, from_folder: bool) {
        self.picture_view = None;
        let history = match self.file.take() {
            Some(mut previous) if from_folder => {
                previous.history.push(previous.path);
                previous.history
            }
            _ => Vec::new(),
        };
        self.file = Some(FileView {
            path: path.clone(),
            content: FileContent::Loading,
            scroll: Scroll::new(false),
            zoom: Zoom::default(),
            history,
            searched: None,
        });
        self.load_file(path);
        self.dirty = true;
    }

    /// Back from a file opened in a folder: the folder again. False when there is none.
    pub(super) fn file_back(&mut self) -> bool {
        let Some(view) = self.file.as_mut() else {
            return false;
        };
        let Some(previous) = view.history.pop() else {
            return false;
        };
        view.path = previous.clone();
        view.searched = None;
        view.content = FileContent::Loading;
        view.scroll = Scroll::new(false);
        view.zoom = Zoom::default();
        self.load_file(previous);
        true
    }

    fn load_file(&mut self, path: String) {
        let failed = |text: &str| Some(FileContent::Failed(text.into()));
        let outcome = match (self.thread_folder(), self.open_thread.clone()) {
            (None, _) | (_, None) => failed("The thread's folder is unknown."),
            _ if is_other_binary(&path) => failed(t("This kind of file can't be shown here.")),
            (Some(cwd), Some(_)) if is_image(&path) => {
                self.send(Command::Call {
                    key: URL_KEY.into(),
                    tag: "assets.createUrl".into(),
                    payload: json!({
                        "resource": { "_tag": "draft-workspace-file", "cwd": cwd, "path": path }
                    }),
                });
                None
            }
            (Some(cwd), Some(_)) if is_folder_path(&path) => {
                self.list_folder(cwd, &path);
                None
            }
            (Some(cwd), Some(_)) => {
                // The server reads only inside `cwd`: an absolute path is read from its folder.
                let (cwd, relative) = if is_absolute(&path) {
                    split_absolute(&path).unwrap_or((cwd, path.clone()))
                } else {
                    (cwd, path.clone())
                };
                self.send(Command::Call {
                    key: READ_KEY.into(),
                    tag: "projects.readFile".into(),
                    payload: json!({ "cwd": cwd, "relativePath": relative }),
                });
                None
            }
        };
        if let (Some(content), Some(view)) = (outcome, self.file.as_mut()) {
            view.content = content;
        }
    }

    fn list_folder(&self, cwd: String, path: &str) {
        let folder = path.trim_end_matches(['/', '\\']);
        let payload = if is_absolute(path) {
            // A folder outside the thread's: listed as a folder of its own.
            json!({ "cwd": if folder.ends_with(':') { path } else { folder } })
        } else if folder.is_empty() || folder == "." {
            json!({ "cwd": cwd })
        } else {
            json!({ "cwd": cwd, "directoryPath": folder })
        };
        self.send(Command::Call {
            key: LIST_KEY.into(),
            tag: "projects.listEntries".into(),
            payload,
        });
    }

    /// Handles a reply meant for the file view; false when the key is someone else's.
    pub(super) fn file_reply(&mut self, key: &str, result: &Result<Value, String>) -> bool {
        if key == FIND_KEY {
            self.file_found(result);
            return true;
        }
        if key != READ_KEY && key != URL_KEY && key != LIST_KEY {
            return false;
        }
        let cwd = self.thread_folder();
        let session = self.session.clone();
        let sender = self.background.0.clone();
        let Some(view) = self.file.as_mut() else {
            return true;
        };
        let value = match result {
            Ok(value) => value,
            // Not a file: perhaps a folder named without its slash.
            Err(error)
                if key == READ_KEY
                    && (!view.path.contains('.')
                        || error.contains("path_not_file")
                        || error.contains("not a file")
                        || error.contains("EISDIR")) =>
            {
                if key == READ_KEY && let Some(cwd) = cwd {
                    let path = view.path.clone();
                    self.list_folder(cwd, &path);
                } else {
                    view.content = FileContent::Failed(error.clone());
                }
                return true;
            }
            Err(error) => {
                let error = format!("{}\n\n{error}", t("This file could not be opened."));
                self.find_file(error);
                return true;
            }
        };
        match key {
            READ_KEY => {
                if value["exists"] == false {
                    self.find_file(t("This file is not there (any more).").into());
                    return true;
                }
                let contents = value["contents"].as_str().unwrap_or_default();
                let mut lines: Vec<String> = contents
                    .lines()
                    .take(MAX_LINES)
                    .map(|line| line.replace('\t', "    "))
                    .collect();
                if value["truncated"].as_bool() == Some(true) || contents.lines().count() > MAX_LINES {
                    lines.push("… (the rest of the file is not shown)".into());
                }
                view.content = FileContent::Text(lines);
            }
            LIST_KEY => {
                let absolute = is_absolute(&view.path);
                let folder = view.path.trim_end_matches(['/', '\\']).to_owned();
                let separator = if view.path.contains('\\') { "\\" } else { "/" };
                // An absolute folder was listed as its own root: its entries come relative to it.
                let base = if absolute {
                    String::new()
                } else {
                    folder.replace('\\', "/")
                };
                let mut entries: Vec<(String, bool)> = value["entries"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|entry| {
                        let path = entry["path"].as_str()?.replace('\\', "/");
                        // Only the folder's own entries, also when the server lists deeper ones.
                        let inside = if base.is_empty() || base == "." {
                            path.as_str()
                        } else {
                            path.strip_prefix(&format!("{base}/")).unwrap_or(&path)
                        };
                        if inside.contains('/') {
                            return None;
                        }
                        let path = if absolute {
                            format!("{folder}{separator}{inside}")
                        } else {
                            path
                        };
                        Some((path, entry["kind"] == "directory"))
                    })
                    .collect();
                entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.to_lowercase().cmp(&b.0.to_lowercase())));
                view.content = FileContent::Folder(entries);
            }
            _ => {
                let (Some(relative), Some(session)) = (value["relativeUrl"].as_str(), session)
                else {
                    view.content =
                        FileContent::Failed("The server gave no address for the picture.".into());
                    return true;
                };
                let url = format!("{}{relative}", session.origin);
                let path = view.path.clone();
                std::thread::spawn(move || fetch_image(&session, &url, path, &sender));
            }
        }
        true
    }

    /// The open path is not there as named: looks for it deeper in the project, once. A path
    /// is often named from a folder below the thread's.
    fn find_file(&mut self, error: String) {
        let cwd = self.thread_folder();
        let Some(view) = self.file.as_mut() else {
            return;
        };
        let name = view.path.rsplit(['/', '\\']).next().unwrap_or_default().to_owned();
        view.content = FileContent::Failed(error);
        if let Some(cwd) = cwd
            && view.searched.is_none()
            && !name.is_empty()
            && !is_absolute(&view.path)
        {
            view.searched = Some(view.path.clone());
            self.send(Command::Call {
                key: FIND_KEY.into(),
                tag: "projects.searchEntries".into(),
                payload: json!({ "cwd": cwd, "query": name, "limit": 100, "kind": "file" }),
            });
        }
    }

    fn file_found(&mut self, result: &Result<Value, String>) {
        let Some(view) = self.file.as_mut() else {
            return;
        };
        if view.searched.as_ref() != Some(&view.path) {
            return;
        }
        let entries = result.as_ref().ok().and_then(|value| value["entries"].as_array());
        let found = entries.and_then(|entries| {
            best_match(&view.path, entries.iter().filter_map(|entry| entry["path"].as_str()))
        });
        if let Some(found) = found {
            view.path = found.clone();
            view.content = FileContent::Loading;
            self.load_file(found);
        }
    }

    pub(super) fn file_loaded(&mut self, path: String, result: Result<Pixmap, String>) {
        if self.picture_loaded(&path, &result) {
            return;
        }
        if let Some(view) = self.file.as_mut().filter(|view| view.path == path) {
            view.content = match result {
                Ok(image) => FileContent::Image(image),
                Err(error) => FileContent::Failed(error),
            };
        }
    }

    pub(super) fn draw_file(&mut self, pixmap: &mut Pixmap, insets: super::Insets) {
        let dp = self.dp;
        let p = self.palette;
        let width = pixmap.width() as f32;
        let height = pixmap.height() as f32;
        let view_top = insets.top + 56.0 * dp;
        let view_bottom = height - insets.bottom;
        let view_height = view_bottom - view_top;
        // Coarser while fingers move a zoomed picture, so it keeps up with them.
        let moving = self.pinch.is_some() || self.touch.as_ref().is_some_and(|touch| touch.dragging);
        let Some(view) = self.file.as_mut() else {
            return;
        };
        let area = Rect::from_ltrb(0.0, view_top, width, view_bottom);
        view.zoom.area = area;
        let view = &*view;
        let mut right = 0.0;
        let path = view.path.clone();
        let offset = view.scroll.offset;
        let mut total = 0.0;
        match &view.content {
            FileContent::Loading | FileContent::Failed(_) => {
                let text = match &view.content {
                    FileContent::Failed(error) => error.clone(),
                    _ => t("Loading …").into(),
                };
                let size = 14.0 * dp;
                let color = if matches!(view.content, FileContent::Failed(_)) {
                    p.destructive
                } else {
                    p.muted_foreground
                };
                let lines = self
                    .fonts
                    .wrap(&text, size, Weight::Regular, width - 48.0 * dp);
                let line_height = self.fonts.line_height(size);
                let block = lines.len() as f32 * line_height;
                let mut y = view_top + ((view_height - block) / 2.0).max(16.0 * dp) - offset;
                total = block + 32.0 * dp;
                for line in &lines {
                    let line_width = self.fonts.width(line, size, Weight::Regular);
                    self.fonts.draw(
                        pixmap,
                        line,
                        (width - line_width) / 2.0,
                        y,
                        size,
                        Weight::Regular,
                        color,
                    );
                    y += line_height;
                }
            }
            FileContent::Text(lines) => {
                let size = 12.5 * dp;
                let line_height = self.fonts.line_height(size) + 2.0 * dp;
                let gutter = 44.0 * dp;
                let text_width = width - gutter - 16.0 * dp;
                let ascent = self.fonts.ascent(size);
                let mut y = view_top + 8.0 * dp - offset;
                for (index, line) in lines.iter().enumerate() {
                    let wrapped = if line.is_empty() {
                        vec![String::new()]
                    } else {
                        self.fonts.wrap(line, size, Weight::Regular, text_width)
                    };
                    let block = wrapped.len() as f32 * line_height;
                    if y + block >= view_top && y <= view_bottom {
                        let number = (index + 1).to_string();
                        let number_width = self.fonts.width(&number, size, Weight::Regular);
                        self.fonts.draw(
                            pixmap,
                            &number,
                            gutter - 10.0 * dp - number_width,
                            y + ascent,
                            size,
                            Weight::Regular,
                            p.muted_foreground,
                        );
                        let mut top = y;
                        for part in &wrapped {
                            self.fonts.draw(
                                pixmap,
                                part,
                                gutter,
                                top + ascent,
                                size,
                                Weight::Regular,
                                p.foreground,
                            );
                            top += line_height;
                        }
                    }
                    y += block;
                    total += block;
                }
                total += 16.0 * dp;
            }
            FileContent::Folder(entries) => {
                let entries = entries.clone();
                total = self.draw_folder(pixmap, &entries, view_top - offset, view_top, view_bottom);
            }
            FileContent::Image(image) => {
                let Some(area) = area else {
                    return;
                };
                let size = (image.width(), image.height());
                let zoom = &view.zoom;
                let placed = place(size, area, dp, zoom.factor, zoom.right, offset);
                let (scale, x, y) = (placed.scale, placed.x, placed.y);
                let (shown_width, shown_height) = (size.0 as f32 * scale, size.1 as f32 * scale);
                right = zoom.right.clamp(0.0, placed.most_right);
                total = view_height + placed.most_down;
                if let Some(frame) = Rect::from_xywh(
                    x - dp,
                    y - dp,
                    shown_width + 2.0 * dp,
                    shown_height + 2.0 * dp,
                ) {
                    round_rect(pixmap, frame, 4.0 * dp, p.border);
                }
                let paint = PixmapPaint {
                    quality: if moving && zoom.factor > 1.0 {
                        FilterQuality::Nearest
                    } else {
                        FilterQuality::Bilinear
                    },
                    ..PixmapPaint::default()
                };
                pixmap.draw_pixmap(
                    0,
                    0,
                    image.as_ref(),
                    &paint,
                    Transform::from_scale(scale, scale).post_translate(x, y),
                    None,
                );
            }
        }
        if let Some(view) = self.file.as_mut() {
            view.scroll.max = (total - view_height).max(0.0);
            view.scroll.clamp();
            view.zoom.right = right;
            let (offset, max) = (view.scroll.offset, view.scroll.max);
            icons::scrollbar(pixmap, width, view_top, view_bottom, offset, max, dp, scrollbar_tone(p));
        }
        fill_rect(
            pixmap,
            0.0,
            view_bottom,
            width,
            height - view_bottom,
            p.background,
        );
        self.draw_file_bar(pixmap, insets, &path);
    }

    /// The top bar of a file or folder: its name, below it where it is. A long folder loses its
    /// beginning, as the end says more.
    fn draw_file_bar(&mut self, pixmap: &mut Pixmap, insets: super::Insets, path: &str) {
        let dp = self.dp;
        let p = self.palette;
        self.top_bar(pixmap, insets, "", "", true);
        let whole = path.trim_end_matches(['/', '\\']);
        let (folder, name) = whole.rsplit_once(['/', '\\']).unwrap_or(("", whole));
        let name = if name.is_empty() { path } else { name };
        let left = 48.0 * dp;
        let room = pixmap.width() as f32 - left - 16.0 * dp;
        let size = 16.0 * dp;
        let name = self.fonts.ellipsize(name, size, Weight::Medium, room);
        if folder.is_empty() {
            let baseline = insets.top + 28.0 * dp + self.fonts.ascent(size) / 2.0 - 2.0 * dp;
            self.fonts.draw(pixmap, &name, left, baseline, size, Weight::Medium, p.foreground);
            return;
        }
        self.fonts.draw(pixmap, &name, left, insets.top + 25.0 * dp, size, Weight::Medium, p.foreground);
        let small = 12.0 * dp;
        let mut shown = self.tail_to_fit(folder, small, room);
        if shown.len() < folder.len() {
            // Cut at a folder's edge where there is one.
            let tail = self.tail_to_fit(folder, small, room - self.fonts.width("…", small, Weight::Regular));
            let start = tail.find(['/', '\\']).unwrap_or(0);
            shown = format!("…{}", &tail[start..]);
        }
        self.fonts.draw(pixmap, &shown, left, insets.top + 43.0 * dp, small, Weight::Regular, p.muted_foreground);
    }

    /// Sample data for the preview: a folder with a bit of everything, or a file deep down.
    pub(super) fn demo_file(&mut self, folder: bool) {
        let (path, content) = if folder {
            let base = "C:/Users/jo/Projects/forest/renders";
            for (index, name) in ["camera.png", "fog.jpg", "sunset.png", "trees.png"].iter().enumerate() {
                let mut picture = Pixmap::new(120, 90).expect("demo picture");
                for (at, pixel) in picture.pixels_mut().iter_mut().enumerate() {
                    let (x, y) = ((at % 120) as f32 / 120.0, (at / 120) as f32 / 90.0);
                    let hill = y > 0.6 + 0.15 * (x * 6.0 + index as f32).sin();
                    let sky = [90 + index as u8 * 40, 140, 200 - index as u8 * 40];
                    let tone = if hill { [30, 80 + index as u8 * 10, 50] } else { sky };
                    *pixel = tiny_skia::PremultipliedColorU8::from_rgba(tone[0], tone[1], tone[2], 255)
                        .expect("opaque");
                }
                self.folder_pictures.put(&format!("{base}/{name}"), picture);
            }
            let entries = [
                ("animations", true), ("characters and props", true), ("textures", true),
                ("camera.png", false), ("fog.jpg", false), ("sunset.png", false), ("trees.png", false),
                ("untouched.png", false), ("LICENSE", false), ("notes.md", false), ("render.py", false),
                ("scene.blend", false), ("settings.json", false),
                ("the final cut of the forest flight with a very long name.mp4", false),
            ];
            let entries = entries.iter().map(|(name, folder)| (format!("{base}/{name}"), *folder)).collect();
            (format!("{base}/"), FileContent::Folder(entries))
        } else {
            let text = "//! The header no longer runs into itself.\n\nfn main() {\n    println!(\"hi\");\n}";
            (
                "C:/Users/jo/Projects/forest/native/crates/t5-android/src/ui/sheets/model_picker.rs".into(),
                FileContent::Text(text.lines().map(str::to_owned).collect()),
            )
        };
        self.file = Some(FileView { path, content, scroll: Scroll::new(false), zoom: Zoom::default(), history: Vec::new(), searched: None });
    }
}

fn fetch_image(session: &Session, url: &str, path: String, sender: &Sender<Background>) {
    let _ = sender.send(Background::File(path, fetch_picture(session, url)));
}

pub(super) fn fetch_picture(session: &Session, url: &str) -> Result<Pixmap, String> {
    let response = ureq::get(url)
        .set("Cookie", &session.cookie)
        .call()
        .map_err(|error| format!("The picture could not be loaded: {error}"))?;
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(MAX_IMAGE_BYTES)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("The picture could not be loaded: {error}"))?;
    decode_image(&bytes)
}

pub(super) fn decode_image(bytes: &[u8]) -> Result<Pixmap, String> {
    if bytes.starts_with(b"\x89PNG") {
        return Pixmap::decode_png(bytes).map_err(|error| format!("Not a readable PNG: {error}"));
    }
    if bytes.starts_with(&[0xff, 0xd8]) {
        let mut decoder = jpeg_decoder::Decoder::new(bytes);
        let pixels = decoder
            .decode()
            .map_err(|error| format!("Not a readable JPEG: {error}"))?;
        let info = decoder.info().ok_or("Not a readable JPEG.")?;
        let rgba: Vec<u8> = match info.pixel_format {
            jpeg_decoder::PixelFormat::RGB24 => pixels
                .as_chunks::<3>()
                .0
                .iter()
                .flat_map(|&[r, g, b]| [r, g, b, 255])
                .collect(),
            jpeg_decoder::PixelFormat::L8 => pixels.iter().flat_map(|&l| [l, l, l, 255]).collect(),
            _ => return Err("This JPEG's colours can't be shown here.".into()),
        };
        let size = IntSize::from_wh(u32::from(info.width), u32::from(info.height))
            .ok_or("The picture is empty.")?;
        return Pixmap::from_vec(rgba, size).ok_or_else(|| "The picture is empty.".into());
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return decode_webp(bytes).ok_or_else(|| "Not a readable WebP.".into());
    }
    if bytes.starts_with(b"GIF8") {
        return decode_gif(bytes).ok_or_else(|| "Not a readable GIF.".into());
    }
    let start = String::from_utf8_lossy(&bytes[..bytes.len().min(1024)]);
    if start.contains("<svg") {
        return super::logos::render_svg(bytes, 1080).ok_or_else(|| "Not a readable SVG.".into());
    }
    Err("This picture format can't be shown here.".into())
}

/// Straight RGBA as a pixmap, whose colours are multiplied by their alpha.
fn from_rgba(mut rgba: Vec<u8>, width: u32, height: u32) -> Option<Pixmap> {
    for pixel in rgba.as_chunks_mut::<4>().0 {
        let alpha = u16::from(pixel[3]);
        for channel in &mut pixel[..3] {
            *channel = (u16::from(*channel) * alpha / 255) as u8;
        }
    }
    Pixmap::from_vec(rgba, IntSize::from_wh(width, height)?)
}

fn decode_webp(bytes: &[u8]) -> Option<Pixmap> {
    let mut decoder = image_webp::WebPDecoder::new(std::io::Cursor::new(bytes)).ok()?;
    let (width, height) = decoder.dimensions();
    let mut pixels = vec![0; decoder.output_buffer_size()?];
    decoder.read_image(&mut pixels).ok()?;
    if !decoder.has_alpha() {
        pixels = pixels.as_chunks::<3>().0.iter().flat_map(|&[r, g, b]| [r, g, b, 255]).collect();
    }
    from_rgba(pixels, width, height)
}

/// A GIF's first frame.
fn decode_gif(bytes: &[u8]) -> Option<Pixmap> {
    let mut options = gif::DecodeOptions::new();
    options.set_color_output(gif::ColorOutput::RGBA);
    let mut decoder = options.read_info(bytes).ok()?;
    let (width, height) = (u32::from(decoder.width()), u32::from(decoder.height()));
    let frame = decoder.read_next_frame().ok()??;
    let picture = from_rgba(frame.buffer.to_vec(), u32::from(frame.width), u32::from(frame.height))?;
    let mut whole = Pixmap::new(width, height)?;
    let (left, top) = (i32::from(frame.left), i32::from(frame.top));
    whole.draw_pixmap(left, top, picture.as_ref(), &PixmapPaint::default(), Transform::identity(), None);
    Some(whole)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_open_the_file_they_name() {
        let target = |link: &str| link_target(link);
        for link in ["/C:/DEV/app/AGENTS.md", "file:///C:/DEV/app/AGENTS.md", "C:/DEV/app/AGENTS.md:42:5", "/C:/DEV/app/AGENTS.md#L42"] {
            assert_eq!(target(link).as_deref(), Some("C:/DEV/app/AGENTS.md"), "{link}");
        }
        assert_eq!(target("/home/me/a%20b.png").as_deref(), Some("/home/me/a b.png"));
        assert_eq!(target("LICENSE").as_deref(), Some("LICENSE"));
        for link in ["https://t3.codes/a.png", "mailto:a@b.c", "#top", "http:x"] {
            assert_eq!(target(link), None, "{link}");
        }
        assert_eq!(path_target("src/ui.rs:12").as_deref(), Some("src/ui.rs"));
        assert_eq!(path_target("a.b()"), None);
    }

    #[test]
    fn a_path_named_from_a_subfolder_is_found() {
        let entries = ["x/other-ui.rs", "src/apps/deep/src/ui.rs", "src/native/src/ui.rs"];
        assert_eq!(best_match("src/ui.rs", entries.into_iter()).as_deref(), Some("src/native/src/ui.rs"));
        assert_eq!(best_match("ui/ui.rs", entries.into_iter()), None);
    }

    #[test]
    fn a_gif_shows_its_first_frame() {
        let mut bytes = Vec::new();
        let mut encoder = gif::Encoder::new(&mut bytes, 2, 1, &[255, 0, 0, 0, 0, 255]).unwrap();
        encoder.write_frame(&gif::Frame::from_indexed_pixels(2, 1, vec![0, 1], None)).unwrap();
        drop(encoder);
        let picture = decode_image(&bytes).unwrap();
        assert_eq!(picture.data(), [255, 0, 0, 255, 0, 0, 255, 255]);
    }
}
