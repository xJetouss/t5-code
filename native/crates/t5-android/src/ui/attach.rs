//! Files in the prompt: picked on the phone, uploaded to the computer right away, and shared
//! through the prompt's draft so they show in the desktop's composer too.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::time::Duration;

use serde_json::{Value, json};
use t5_client::{Command, Session};
use tiny_skia::{FilterQuality, Pixmap, PixmapPaint, Rect, Transform};

use super::files::decode_image;
use super::pictures::Picture;
use super::{App, Background, circle, draw_cover, icons, round_rect, stroke_round_rect};
use crate::i18n::t;
use crate::text::Weight;

/// The text of a message that is files only, as the desktop sends it
/// (`ATTACHMENT_ONLY_BOOTSTRAP_PROMPT`).
pub(super) const FILES_ONLY_PROMPT: &str = "[User attached one or more files without additional text. Respond using the conversation context and the attached files.]";

const UPLOAD_KEY: &str = "upload:";
const DELETE_KEY: &str = "upload-delete";
/// The server's limits (`chatAttachment.ts`).
const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_FILES: usize = 100;
const IMAGE_TYPES: [&str; 4] = ["image/gif", "image/jpeg", "image/png", "image/webp"];
/// Height of a file above the prompt, in dp.
const TILE: f32 = 52.0;
const ROWS: usize = 2;

#[derive(Clone, Debug, PartialEq)]
pub(super) enum State {
    Uploading,
    Ready,
    Failed(String),
}

#[derive(Clone, Debug)]
pub(super) struct Attachment {
    pub number: u64,
    /// The server's id, once it gave one.
    pub id: Option<String>,
    name: String,
    mime: String,
    size: u64,
    image: bool,
    state: State,
    /// The copy to upload, in the app's cache.
    path: Option<PathBuf>,
}

impl Attachment {
    /// A file of a draft another device wrote, or this one wrote before.
    pub fn from_draft(value: &Value, number: u64) -> Option<Self> {
        Some(Self {
            number,
            id: Some(value["id"].as_str()?.to_owned()),
            name: value["name"].as_str().unwrap_or_default().to_owned(),
            mime: value["mimeType"].as_str().unwrap_or_default().to_owned(),
            size: value["sizeBytes"].as_u64().unwrap_or(0),
            image: value["type"] == "image",
            state: State::Ready,
            path: None,
        })
    }

    fn to_value(&self) -> Value {
        json!({
            "type": if self.image { "image" } else { "file" },
            "id": self.id,
            "name": self.name,
            "mimeType": self.mime,
            "sizeBytes": self.size,
        })
    }
}

#[derive(Default)]
pub(super) struct Attachments {
    pub items: Vec<Attachment>,
    /// Files still uploading for a prompt that was left, by the prompt's key.
    parked: HashMap<String, Vec<Attachment>>,
    thumbnails: HashMap<u64, Pixmap>,
    next: u64,
}

impl Attachments {
    pub fn number(&mut self) -> u64 {
        self.next += 1;
        self.next
    }

    /// The uploaded files as the server's draft and a message hold them.
    pub fn ready(&self) -> Vec<Value> {
        self.items
            .iter()
            .filter(|item| item.state == State::Ready)
            .map(Attachment::to_value)
            .collect()
    }

    /// The files of the message, or why it can't go out yet.
    pub fn to_send(&self) -> Result<Value, &'static str> {
        if self.items.iter().any(|item| item.state == State::Uploading) {
            return Err(t("A file is still uploading."));
        }
        if self.items.iter().any(|item| item.state != State::Ready) {
            return Err(t("Remove the file that could not be uploaded."));
        }
        Ok(Value::Array(self.ready()))
    }

    fn find(&mut self, number: u64) -> Option<&mut Attachment> {
        self.items
            .iter_mut()
            .chain(self.parked.values_mut().flatten())
            .find(|item| item.number == number)
    }
}

/// A name the server takes: not empty, at most 255 characters.
fn clean_name(name: &str) -> String {
    let name: String = name.trim().chars().take(255).collect();
    let name = name.trim();
    if name.is_empty() { "file".into() } else { name.to_owned() }
}

impl App {
    /// A file chosen after `Request::PickFiles`, copied into the app's cache at `path`.
    pub fn picked_file(&mut self, path: &str, name: &str, mime: &str) {
        self.dirty = true;
        let path = PathBuf::from(path);
        let size = std::fs::metadata(&path).map_or(0, |meta| meta.len());
        let mime = mime.trim();
        let mime = if mime.is_empty() || mime.len() > 100 { "application/octet-stream" } else { mime };
        // A picture of another kind, or a big one, goes along as a file.
        let image = IMAGE_TYPES.contains(&mime) && size <= MAX_IMAGE_BYTES;
        let refused = if size == 0 {
            Some(t("The file is empty or can't be read."))
        } else if size > MAX_FILE_BYTES {
            Some(t("Files can have up to 50 MB."))
        } else if self.attachments.items.len() >= MAX_FILES {
            Some(t("A message can have up to 100 files."))
        } else {
            None
        };
        if let Some(reason) = refused {
            let _ = std::fs::remove_file(&path);
            self.failure = Some(format!("{}: {reason}", clean_name(name)));
            return;
        }
        let number = self.attachments.number();
        let item = Attachment {
            number,
            id: None,
            name: clean_name(name),
            mime: mime.to_owned(),
            size,
            image,
            state: State::Uploading,
            path: Some(path.clone()),
        };
        self.send(Command::Call {
            key: format!("{UPLOAD_KEY}{number}"),
            tag: "attachments.createUploadUrl".into(),
            payload: json!({
                "type": if image { "image" } else { "file" },
                "name": item.name,
                "mimeType": item.mime,
                "sizeBytes": size,
            }),
        });
        self.attachments.items.push(item);
        if image {
            let sender = self.background.0.clone();
            std::thread::spawn(move || {
                if let Some(small) = std::fs::read(&path).ok().and_then(|bytes| thumbnail(&bytes)) {
                    let _ = sender.send(Background::Thumbnail(number, small));
                }
            });
        }
    }

    /// The file picker could not hand over a file.
    pub fn pick_failed(&mut self) {
        self.failure = Some(t("The file is empty or can't be read.").into());
        self.dirty = true;
    }

    /// Where to upload a file to: sends it off the UI thread. False for other keys.
    pub(super) fn attach_reply(&mut self, key: &str, result: &Result<Value, String>) -> bool {
        if key == DELETE_KEY {
            return true;
        }
        let Some(number) = key.strip_prefix(UPLOAD_KEY).and_then(|text| text.parse().ok()) else {
            return false;
        };
        let session = self.session.clone();
        let sender = self.background.0.clone();
        // Taken off the prompt meanwhile: its unused upload expires on the server.
        let Some(item) = self.attachments.find(number) else {
            return true;
        };
        let answer = result.as_ref().ok().and_then(|value| {
            Some((value["attachmentId"].as_str()?.to_owned(), value["relativeUrl"].as_str()?.to_owned()))
        });
        match (answer, session, item.path.clone()) {
            (Some((id, relative)), Some(session), Some(path)) => {
                item.id = Some(id);
                let (mime, size) = (item.mime.clone(), item.size);
                std::thread::spawn(move || upload(&session, &relative, &path, &mime, size, number, &sender));
            }
            _ => {
                let reason = result.as_ref().err().cloned().unwrap_or_default();
                self.uploaded(number, Err(reason));
            }
        }
        true
    }

    pub(super) fn uploaded(&mut self, number: u64, result: Result<(), String>) {
        let Some(item) = self.attachments.find(number) else {
            return;
        };
        if let Some(path) = item.path.take() {
            let _ = std::fs::remove_file(path);
        }
        let name = item.name.clone();
        match result {
            Ok(()) => item.state = State::Ready,
            Err(reason) => {
                item.id = None;
                item.state = State::Failed(reason);
            }
        }
        let parked = self
            .attachments
            .parked
            .iter()
            .find(|(_, items)| items.iter().any(|item| item.number == number))
            .map(|(key, _)| key.clone());
        let Some(key) = parked else {
            // The prompt on screen: the next tick shares the file.
            if let Some(State::Failed(reason)) =
                self.attachments.find(number).map(|item| item.state.clone())
            {
                self.failure = Some(format!("{name}: {} {reason}", t("Upload failed.")));
            }
            return;
        };
        let items = self.attachments.parked.get_mut(&key).expect("just found");
        let at = items.iter().position(|item| item.number == number).expect("just found");
        let item = items.remove(at);
        if items.is_empty() {
            self.attachments.parked.remove(&key);
        }
        self.attachments.thumbnails.remove(&number);
        if item.state == State::Ready {
            self.add_file_to_draft(&key, item.to_value());
        }
    }

    pub(super) fn thumbnail(&mut self, number: u64, picture: Pixmap) {
        if self.attachments.find(number).is_some() {
            self.attachments.thumbnails.insert(number, picture);
        }
    }

    pub(super) fn detach(&mut self, number: u64) {
        let Some(at) = self.attachments.items.iter().position(|item| item.number == number) else {
            return;
        };
        let item = self.attachments.items.remove(at);
        self.attachments.thumbnails.remove(&number);
        self.failure = None;
        self.composer_edited();
        // While it uploads its thread still needs the copy and removes nothing itself.
        if let (Some(path), None) = (&item.path, &item.id) {
            let _ = std::fs::remove_file(path);
        }
        // The draft lets go of the file before the computer deletes it.
        self.flush_draft();
        if let (Some(id), State::Ready) = (item.id, item.state) {
            self.send(Command::Call {
                key: DELETE_KEY.into(),
                tag: "attachments.delete".into(),
                payload: json!({ "attachmentId": id }),
            });
        }
    }

    /// The prompt is being left: its uploads go on, its other files are in its draft.
    pub(super) fn park_attachments(&mut self) {
        let items = std::mem::take(&mut self.attachments.items);
        let Some(key) = self.drafts.key.clone() else {
            return;
        };
        let uploading: Vec<Attachment> =
            items.into_iter().filter(|item| item.state == State::Uploading).collect();
        if !uploading.is_empty() {
            self.attachments.parked.entry(key).or_default().extend(uploading);
        }
    }

    /// The prompt is back: so are its running uploads.
    pub(super) fn unpark_attachments(&mut self) {
        let parked = self
            .drafts
            .key
            .as_ref()
            .and_then(|key| self.attachments.parked.remove(key));
        self.attachments.items = parked.unwrap_or_default();
    }

    /// Where each shown file goes within `width`: x, row, width.
    fn tiles(&self, width: f32) -> Vec<(f32, usize, f32)> {
        let dp = self.dp;
        let gap = 8.0 * dp;
        let mut tiles = Vec::new();
        let (mut x, mut row) = (0.0, 0);
        for item in &self.attachments.items {
            let wide = if item.image { TILE * dp } else { (156.0 * dp).min(width) };
            if x > 0.0 && x + wide > width {
                x = 0.0;
                row += 1;
            }
            if row >= ROWS {
                break;
            }
            tiles.push((x, row, wide));
            x += wide + gap;
        }
        tiles
    }

    /// The room the prompt's files take above its text.
    pub(super) fn attachments_height(&self, width: f32) -> f32 {
        self.tiles(width)
            .last()
            .map_or(0.0, |(_, row, _)| (*row + 1) as f32 * (TILE + 8.0) * self.dp)
    }

    pub(super) fn draw_attachments(&mut self, pixmap: &mut Pixmap, left: f32, top: f32, width: f32) {
        let dp = self.dp;
        let p = self.palette;
        let tiles = self.tiles(width);
        let hidden = self.attachments.items.len() - tiles.len();
        let last = tiles.len().saturating_sub(1);
        for (index, (x, row, wide)) in tiles.into_iter().enumerate() {
            let item = self.attachments.items[index].clone();
            let y = top + row as f32 * (TILE + 8.0) * dp;
            let Some(frame) = Rect::from_xywh(left + x, y, wide, TILE * dp) else {
                continue;
            };
            round_rect(pixmap, frame, 10.0 * dp, p.muted);
            if item.image {
                if let Some(small) = self.attachments.thumbnails.get(&item.number) {
                    draw_cover(pixmap, small, frame, 10.0 * dp);
                } else if let Some(id) = item.id.clone().filter(|_| item.state == State::Ready) {
                    let image = t5_client::ImageAttachment {
                        id,
                        name: item.name.clone(),
                        mime_type: item.mime.clone(),
                        file: false,
                    };
                    if let Picture::Ready(picture) = self.picture(&image) {
                        draw_cover(pixmap, picture, frame, 10.0 * dp);
                    }
                }
            } else {
                icons::file(pixmap, frame.left() + 20.0 * dp, y + 26.0 * dp, 0.8 * dp, p.muted_foreground);
                let size = 13.0 * dp;
                let name = self.fonts.ellipsize(&item.name, size, Weight::Medium, wide - 60.0 * dp);
                self.fonts.draw(pixmap, &name, frame.left() + 38.0 * dp, y + 23.0 * dp, size, Weight::Medium, p.foreground);
                self.fonts.draw(
                    pixmap,
                    &size_label(item.size),
                    frame.left() + 38.0 * dp,
                    y + 40.0 * dp,
                    11.0 * dp,
                    Weight::Regular,
                    p.muted_foreground,
                );
            }
            match &item.state {
                State::Ready => stroke_round_rect(pixmap, frame, 10.0 * dp, p.border, dp),
                State::Failed(_) => stroke_round_rect(pixmap, frame, 10.0 * dp, p.destructive, 2.0 * dp),
                State::Uploading => {
                    // Dimmed until the computer has it.
                    round_rect(pixmap, frame, 10.0 * dp, (p.background & 0xffff_ff00) | 0x99);
                    stroke_round_rect(pixmap, frame, 10.0 * dp, p.border, dp);
                    if item.image {
                        self.fonts.draw(pixmap, "…", frame.left() + 20.0 * dp, y + 30.0 * dp, 18.0 * dp, Weight::Medium, p.foreground);
                    }
                }
            }
            if index == last && hidden > 0 {
                let more = format!("+{hidden}");
                self.fonts.draw(pixmap, &more, frame.left() + 6.0 * dp, y + 46.0 * dp, 13.0 * dp, Weight::Medium, p.foreground);
            }
            let (cx, cy) = (frame.right() - 9.0 * dp, y + 9.0 * dp);
            circle(pixmap, cx, cy, 9.0 * dp, p.foreground);
            icons::cross(pixmap, cx, cy, 0.42 * dp, p.background);
            if let Some(rect) = Rect::from_xywh(cx - 20.0 * dp, cy - 16.0 * dp, 34.0 * dp, 34.0 * dp) {
                self.hits.push((rect, super::Action::Detach(item.number)));
            }
        }
    }

    pub(super) fn demo_attachments(&mut self) {
        for (name, kind, state) in [
            ("forest.png", "image", State::Ready),
            ("Rechnung Dezember.pdf", "file", State::Ready),
            ("notes.txt", "file", State::Uploading),
        ] {
            let number = self.attachments.number();
            let value = json!({ "type": kind, "id": "img1", "name": name, "sizeBytes": 1_250_000 });
            let mut item = Attachment::from_draft(&value, number).expect("demo file");
            item.state = state;
            self.attachments.items.push(item);
        }
    }
}

fn size_label(bytes: u64) -> String {
    match bytes {
        0..1024 => format!("{bytes} B"),
        1024..1_048_576 => format!("{} KB", bytes / 1024),
        _ => format!("{:.1} MB", bytes as f32 / 1_048_576.0),
    }
}

/// A picture small enough to keep: about 200 px on its short side.
fn thumbnail(bytes: &[u8]) -> Option<Pixmap> {
    let picture = decode_image(bytes).ok()?;
    let scale = (200.0 / picture.width().min(picture.height()) as f32).min(1.0);
    let side = |length: u32| ((length as f32 * scale) as u32).max(1);
    let mut small = Pixmap::new(side(picture.width()), side(picture.height()))?;
    let paint = PixmapPaint { quality: FilterQuality::Bilinear, ..PixmapPaint::default() };
    small.draw_pixmap(0, 0, picture.as_ref(), &paint, Transform::from_scale(scale, scale), None);
    Some(small)
}

fn upload(
    session: &Session,
    relative: &str,
    path: &Path,
    mime: &str,
    size: u64,
    number: u64,
    sender: &Sender<Background>,
) {
    let result = std::fs::File::open(path)
        .map_err(|error| error.to_string())
        .and_then(|file| {
            ureq::post(&format!("{}{relative}", session.origin))
                .set("Cookie", &session.cookie)
                .set("Origin", &session.origin)
                .set("Content-Type", mime)
                .set("Content-Length", &size.to_string())
                .timeout(Duration::from_secs(600))
                .send(file)
                .map(|_| ())
                .map_err(|error| match error {
                    ureq::Error::Status(code, _) => format!("HTTP {code}"),
                    other => other.to_string(),
                })
        });
    let _ = std::fs::remove_file(path);
    let _ = sender.send(Background::Uploaded(number, result));
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};

    use super::*;

    fn app(name: &str) -> (App, PathBuf) {
        let dir = std::env::temp_dir().join(name);
        let _ = std::fs::create_dir_all(&dir);
        (App::new(dir.clone(), 2.0, true), dir)
    }

    fn pick(app: &mut App, dir: &Path, name: &str, mime: &str) -> u64 {
        let path = dir.join(name);
        std::fs::write(&path, b"hello").unwrap();
        app.picked_file(path.to_str().unwrap(), name, mime);
        app.attachments.items.last().unwrap().number
    }

    #[test]
    fn a_file_is_uploaded_before_it_can_be_sent() {
        let (mut app, dir) = app("t5-android-attach-send");
        let number = pick(&mut app, &dir, "note.txt", "text/plain");
        assert!(app.attachments.to_send().is_err());
        app.attachments.find(number).unwrap().id = Some("a1".into());
        app.uploaded(number, Ok(()));
        let files = app.attachments.to_send().unwrap();
        assert_eq!(
            files,
            json!([{ "type": "file", "id": "a1", "name": "note.txt", "mimeType": "text/plain", "sizeBytes": 5 }])
        );
        assert!(!dir.join("note.txt").exists(), "the cached copy is gone");
    }

    #[test]
    fn a_failed_upload_blocks_sending_until_removed() {
        let (mut app, dir) = app("t5-android-attach-fail");
        let number = pick(&mut app, &dir, "note.txt", "text/plain");
        assert!(app.attach_reply(&format!("upload:{number}"), &Err("no".into())));
        assert!(app.attachments.to_send().is_err());
        app.detach(number);
        assert_eq!(app.attachments.to_send().unwrap(), json!([]));
    }

    #[test]
    fn an_upload_goes_on_for_a_prompt_that_was_left() {
        let (mut app, dir) = app("t5-android-attach-park");
        app.bind_composer(Some("thread:a".into()));
        let number = pick(&mut app, &dir, "note.txt", "text/plain");
        app.attachments.find(number).unwrap().id = Some("a1".into());
        app.bind_composer(Some("thread:b".into()));
        assert!(app.attachments.items.is_empty());
        app.uploaded(number, Ok(()));
        assert!(app.attachments.items.is_empty());
        app.bind_composer(Some("thread:a".into()));
        assert_eq!(app.attachments.ready()[0]["id"], "a1");
    }

    #[test]
    fn files_of_a_newer_draft_replace_the_composers() {
        let (mut app, _) = app("t5-android-attach-draft");
        app.bind_composer(Some("thread:a".into()));
        let list = |revision: u32, attachments: Value| {
            Ok(json!({ "drafts": [{
                "key": "thread:a", "projectId": "p", "threadId": "a", "text": "",
                "revision": revision, "attachments": attachments,
            }] }))
        };
        let file = json!({ "type": "image", "id": "x", "name": "x.png", "mimeType": "image/png", "sizeBytes": 9 });
        app.drafts_reply("drafts:list", &list(1, json!([file])));
        assert_eq!(app.attachments.ready(), vec![file]);
        app.drafts_reply("drafts:list", &list(2, json!([])));
        assert!(app.attachments.items.is_empty());
    }

    #[test]
    fn the_upload_posts_the_files_bytes() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut buffer = [0; 1024];
            while !request.ends_with(b"hello") {
                let count = stream.read(&mut buffer).unwrap();
                assert!(count > 0, "the request ended early");
                request.extend_from_slice(&buffer[..count]);
            }
            stream.write_all(b"HTTP/1.1 204 No Content\r\n\r\n").unwrap();
            String::from_utf8(request).unwrap()
        });
        let path = std::env::temp_dir().join("t5-android-upload.txt");
        std::fs::write(&path, b"hello").unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        let session = Session { origin, cookie: "a=b".into() };
        upload(&session, "/up/1", &path, "text/plain", 5, 7, &sender);
        assert!(matches!(receiver.recv().unwrap(), Background::Uploaded(7, Ok(()))));
        let request = server.join().unwrap().to_lowercase();
        assert!(request.starts_with("post /up/1 http/1.1"));
        assert!(request.contains("content-length: 5"));
        assert!(!request.contains("chunked"));
    }
}
