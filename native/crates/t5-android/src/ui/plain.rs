//! The Chats screen on the phone: plain chats without an agent, with any local runtime model or
//! OpenAI-compatible provider of the computer, as in the web app's Chats tab. The chat itself is
//! drawn by the thread chat view; the chats are kept on the phone (`plain-chats.json`) and shared
//! with the computer through the server's `plainChats` store, except temporary ones.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use t5_client::local::{
    self, ChatMessage, ChatOption, ChatProgress, PlainChat, PlainChats, Snapshot,
};
use t5_client::{Chat, Command};
use tiny_skia::{Pixmap, Rect};

use super::{
    Action, App, Focus, Insets, Request, Screen, Scroll, fill_rect, icons, round_rect,
    scrollbar_tone, stroke_round_rect,
};
use crate::i18n::t;
use crate::text::Weight;

const SNAPSHOT: &str = "plain-snapshot";
const SETTINGS: &str = "plain-settings";
const CONFIG: &str = "plain-config";
const SYNC_LIST: &str = "plain-chats:list";
const SYNC_SET: &str = "plain-chats:set";
/// Which reasoning effort new answers use; the file keeps it between starts.
const EFFORT_FILE: &str = "plain-chat-effort.txt";
const SYNC_POLL: Duration = Duration::from_secs(3);

pub struct PlainState {
    pub(super) chats: PlainChats,
    /// The chat screen shows the active plain chat.
    pub open: bool,
    snapshot: Option<Snapshot>,
    pub(super) provider_instances: Value,
    /// `providerModelPreferences`: the models switched off per provider instance.
    pub(super) model_preferences: Value,
    /// The new chat about to be written is a temporary one.
    temporary: bool,
    /// The computer's favourite models: (provider instance, model slug).
    pub(super) favorites: Vec<(String, String)>,
    providers: Value,
    target_key: Option<String>,
    answering: Option<(PlainChat, ChatProgress)>,
    pub scroll: Scroll,
    /// The `updatedAt` the phone and the server last agreed on, by chat id.
    synced: HashMap<String, i64>,
    last_poll: Option<Instant>,
    listing: bool,
    listed_once: bool,
    /// low, medium or high; empty for the model's own.
    effort: String,
}

impl Default for PlainState {
    fn default() -> Self {
        Self {
            chats: PlainChats::default(),
            open: false,
            snapshot: None,
            provider_instances: Value::Null,
            model_preferences: Value::Null,
            temporary: false,
            favorites: Vec::new(),
            providers: Value::Null,
            target_key: None,
            answering: None,
            scroll: Scroll::new(false),
            synced: HashMap::new(),
            last_poll: None,
            listing: false,
            listed_once: false,
            effort: String::new(),
        }
    }
}

fn file(data_dir: &Path) -> PathBuf {
    data_dir.join("plain-chats.json")
}

/// A message as it is shown: files attached on the computer sit in front of the text as
/// `<file name="…" length="…">` blocks (`chatFiles.ts`, lengths in UTF-16 units) and show as names.
fn shown_text(content: &str) -> String {
    let mut names = String::new();
    let mut rest = content;
    while let Some((name, after)) = file_block(rest) {
        names.push_str(&format!("📎 {name}\n"));
        rest = after;
    }
    names + rest
}

fn file_block(text: &str) -> Option<(&str, &str)> {
    let (name, text) = text
        .strip_prefix("<file name=\"")?
        .split_once("\" length=\"")?;
    let (length, text) = text.split_once("\">\n")?;
    let mut left: usize = length.parse().ok()?;
    let mut chars = text.chars();
    while left > 0 {
        left = left.checked_sub(chars.next()?.len_utf16())?;
    }
    Some((name, chars.as_str().strip_prefix("\n</file>\n")?))
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

impl PlainState {
    pub fn load(&mut self, data_dir: &Path) {
        self.chats = PlainChats::load(&file(data_dir));
        let effort = std::fs::read_to_string(data_dir.join(EFFORT_FILE)).unwrap_or_default();
        self.set_effort(effort.trim());
    }

    /// The levels of the reasoning slider, as in the desktop's chats.
    pub(super) fn efforts() -> Vec<(String, String)> {
        [("default", "Default"), ("low", "Low"), ("medium", "Medium"), ("high", "High")]
            .into_iter()
            .map(|(id, label)| (id.to_owned(), t(label).to_owned()))
            .collect()
    }

    pub(super) fn effort(&self) -> &str {
        if self.effort.is_empty() { "default" } else { &self.effort }
    }

    fn set_effort(&mut self, level: &str) {
        self.effort = if matches!(level, "low" | "medium" | "high") { level.into() } else { String::new() };
    }

    pub(super) fn pick_effort(&mut self, level: &str, data_dir: &Path) {
        self.set_effort(level);
        let _ = std::fs::write(data_dir.join(EFFORT_FILE), &self.effort);
    }

    fn save(&self, data_dir: &Path) {
        let _ = self.chats.save(&file(data_dir));
    }

    pub fn reply(&mut self, key: &str, result: &Result<Value, String>) {
        let Ok(value) = result else {
            return;
        };
        match key {
            SNAPSHOT => self.snapshot = local::parse_snapshot(value),
            SETTINGS => {
                self.provider_instances = value["providerInstances"].clone();
                self.model_preferences = value["providerModelPreferences"].clone();
                self.favorites = value["favorites"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|favorite| {
                        Some((
                            favorite["provider"].as_str()?.to_owned(),
                            favorite["model"].as_str()?.to_owned(),
                        ))
                    })
                    .collect();
            }
            CONFIG => self.providers = value["providers"].clone(),
            _ => {}
        }
    }

    /// The answer so far; returns the error when it ended with one.
    pub fn progress(&mut self, progress: ChatProgress) -> Option<String> {
        let (mut chat, _) = self.answering.take()?;
        if !progress.done {
            self.answering = Some((chat, progress));
            return None;
        }
        if !progress.text.is_empty() {
            chat.messages.push(ChatMessage {
                role: "assistant".into(),
                content: progress.text,
                model_label: None,
                tokens_per_second: progress.tokens_per_second.filter(|speed| *speed > 0.0),
            });
            chat.updated_at = now_millis();
            self.chats.upsert(chat);
        }
        progress.error
    }

    /// Sample data for the preview: two runtimes' models, three chats, one answer in progress.
    pub fn demo(&mut self, answering: bool) {
        self.snapshot = local::parse_snapshot(&json!({
            "hardware": {"ramGb": 32, "freeRamGb": 12},
            "runtimes": [
                {"id": "ollama", "name": "Ollama", "running": true, "baseUrl": "http://127.0.0.1:11434/v1"},
                {"id": "lmstudio", "name": "LM Studio", "running": true, "baseUrl": "http://127.0.0.1:1234/v1"}
            ],
            "models": [
                {"id": "qwen3:8b", "name": "qwen3:8b", "runtime": "ollama", "plan": {}},
                {"id": "gpt-oss:20b", "name": "gpt-oss:20b", "runtime": "ollama", "plan": {}},
                {"id": "gemma-3-12b", "name": "gemma-3-12b", "runtime": "lmstudio", "plan": {}}
            ]
        }));
        let message = |role: &str, content: &str| ChatMessage {
            role: role.into(),
            content: content.into(),
            model_label: None,
            tokens_per_second: None,
        };
        let chat = |id: &str, title: &str, messages: Vec<ChatMessage>| PlainChat {
            id: id.into(),
            title: title.into(),
            target_key: Some("local:ollama/qwen3:8b".into()),
            messages,
            updated_at: 0,
            temporary: false,
        };
        self.chats = PlainChats::default();
        self.chats.upsert(chat(
            "c3",
            "Rezept für Pfannkuchen",
            vec![message("user", "Rezept für Pfannkuchen?")],
        ));
        self.chats.upsert(chat(
            "c2",
            "What is a mixture-of-experts model?",
            vec![message("user", "What is a mixture-of-experts model?")],
        ));
        let first = chat(
            "c1",
            "Explain VRAM, RAM and SSD tiers",
            vec![
                message("user", "Explain VRAM, RAM and SSD tiers in one paragraph."),
                message(
                    "assistant",
                    "**VRAM** is the GPU's own memory and the fastest place for a model. What does not fit goes to **RAM**, which is slower, and the rest to the **SSD**, the slowest tier.",
                ),
                message("user", "And which one decides the speed?"),
            ],
        );
        self.chats.upsert(first.clone());
        if answering {
            self.answering = Some((
                first,
                ChatProgress {
                    text: "The slowest tier a model touches decides it: a model that spills to"
                        .into(),
                    tokens_per_second: Some(41.5),
                    ..Default::default()
                },
            ));
        }
    }

    /// A list asked for on the old connection never arrives.
    pub fn reconnected(&mut self) {
        self.listing = false;
    }

    pub fn answering(&self) -> bool {
        self.answering.is_some()
    }

    pub(super) fn options(&self) -> Vec<ChatOption> {
        local::chat_options(
            self.snapshot.as_ref(),
            &self.provider_instances,
            &self.providers,
            &self.model_preferences,
        )
    }

    pub(super) fn selected(&self, options: &[ChatOption]) -> Option<ChatOption> {
        let key = self
            .chats
            .active()
            .and_then(|chat| chat.target_key.clone())
            .or_else(|| self.target_key.clone());
        key.map(|key| local::migrate_target_key(&key))
            .and_then(|key| options.iter().find(|option| option.key == key))
            .or_else(|| options.first())
            .cloned()
    }

    /// Whether the open chat is, or the new one will be, a temporary chat.
    pub fn temporary(&self) -> bool {
        self.chats.active().map_or(self.temporary, |chat| chat.temporary)
    }

    /// Makes the open chat temporary, or keeps it after all.
    pub fn toggle_temporary(&mut self, data_dir: &Path) {
        let temporary = !self.temporary();
        self.temporary = temporary;
        if let Some((chat, _)) = &mut self.answering {
            chat.temporary = temporary;
        }
        if let Some(mut chat) = self.chats.active().cloned() {
            chat.temporary = temporary;
            chat.updated_at = now_millis();
            self.chats.upsert(chat);
            self.save(data_dir);
        }
    }

    /// Leaves the open chat: a temporary one is gone then. True when its answer has to stop too.
    pub fn leave(&mut self) -> bool {
        self.open = false;
        self.temporary = false;
        self.chats.select(None);
        let stop = self.answering.as_ref().is_some_and(|(chat, _)| chat.temporary);
        if stop {
            self.answering = None;
        }
        stop
    }

    /// Whether `option` is the favourite `slug` of `instance`. Models on this computer carry no
    /// instance: they match by the API the favourite's provider talks to.
    pub(super) fn is_favorite(&self, option: &ChatOption, instance: &str, slug: &str) -> bool {
        let provider = match option.target["providerInstanceId"].as_str() {
            Some(id) => id == instance,
            None => {
                let base = |url: &Value| url.as_str().map(local::base_url_key);
                let config = &self.provider_instances[instance]["config"];
                base(&option.target["baseUrl"]).is_some()
                    && base(&option.target["baseUrl"]) == base(&config["customProviderBaseUrl"])
            }
        };
        provider && option.target["model"].as_str() == Some(local::upstream_model(slug))
    }

    pub fn pick(&mut self, key: &str, data_dir: &Path) {
        self.target_key = Some(key.to_owned());
        if let Some(mut chat) = self.chats.active().cloned() {
            chat.target_key = Some(key.to_owned());
            self.chats.upsert(chat);
            self.save(data_dir);
        }
    }

    pub fn delete(&mut self, id: &str, data_dir: &Path) {
        self.chats.remove(id);
        self.save(data_dir);
    }

    /// The open chat as the chat view draws it, and the model as the subtitle.
    pub fn chat_view(&self) -> (Chat, String) {
        let (plain, progress) = match &self.answering {
            Some((chat, progress)) => (Some(chat), Some(progress)),
            None => (self.chats.active(), None),
        };
        let id = plain.map_or("new", |chat| chat.id.as_str());
        let mut messages: Vec<t5_client::ChatMessage> = plain
            .map(|chat| {
                chat.messages
                    .iter()
                    .enumerate()
                    .map(|(index, message)| t5_client::ChatMessage {
                        id: format!("plain-{id}-{index}"),
                        role: message.role.clone(),
                        text: shown_text(&message.content),
                        streaming: false,
                        created_at: String::new(),
                        tool: None,
                        images: Vec::new(),
                    })
                    .collect()
            })
            .unwrap_or_default();
        // Before the first word the chat view shows the thinking animation instead.
        if let Some(progress) = progress.filter(|progress| !progress.text.is_empty()) {
            messages.push(t5_client::ChatMessage {
                id: format!("plain-{id}-{}", messages.len()),
                role: "assistant".into(),
                text: progress.text.clone(),
                streaming: true,
                created_at: String::new(),
                tool: None,
                images: Vec::new(),
            });
        }
        let options = self.options();
        let mut subtitle = self
            .selected(&options)
            .map(|option| option.label)
            .unwrap_or_default();
        if let Some(speed) = progress.and_then(|progress| progress.tokens_per_second) {
            subtitle = format!("{} tokens/s", local::gb(speed));
        }
        let chat = Chat {
            thread_id: id.to_owned(),
            title: plain.map_or_else(|| t("New chat").to_owned(), |chat| chat.title.clone()),
            messages,
            loaded: true,
            context: None,
            ..Chat::default()
        };
        (chat, subtitle)
    }
}

impl App {
    /// Polls the server's shared chats and pushes the ones changed or deleted here.
    pub(super) fn tick_plain_sync(&mut self) {
        if self.commands.is_none() || self.session.is_none() {
            return;
        }
        let watching = self.screen == Screen::Chats || self.plain.open;
        let due = self.plain.last_poll.is_none_or(|at| at.elapsed() >= SYNC_POLL);
        if watching && due && !self.plain.listing {
            self.plain.last_poll = Some(Instant::now());
            self.plain.listing = true;
            self.send(Command::Call {
                key: SYNC_LIST.into(),
                tag: "plainChats.list".into(),
                payload: json!({}),
            });
        }
        if !self.plain.listed_once {
            return;
        }
        let changed: Vec<Value> = self
            .plain
            .chats
            .chats
            .iter()
            .filter(|chat| !chat.temporary && self.plain.synced.get(&chat.id) != Some(&chat.updated_at))
            .map(PlainChat::to_json)
            .collect();
        for chat in &self.plain.chats.chats {
            if !chat.temporary {
                self.plain.synced.insert(chat.id.clone(), chat.updated_at);
            }
        }
        let gone: Vec<String> = self
            .plain
            .synced
            .keys()
            .filter(|id| {
                !self.plain.chats.chats.iter().any(|chat| &chat.id == *id && !chat.temporary)
            })
            .cloned()
            .collect();
        for id in &gone {
            self.plain.synced.remove(id);
        }
        let deleted = gone.into_iter().map(|id| {
            json!({ "id": id, "title": "", "messages": [], "updatedAt": now_millis(), "deleted": true })
        });
        for payload in changed.into_iter().chain(deleted) {
            self.send(Command::Call {
                key: SYNC_SET.into(),
                tag: "plainChats.set".into(),
                payload,
            });
        }
    }

    /// Answers of `plainChats.*`; false for other keys.
    pub(super) fn plain_sync_reply(&mut self, key: &str, result: &Result<Value, String>) -> bool {
        let remote: Vec<Value> = match (key, result) {
            (SYNC_LIST, Ok(value)) => value["chats"].as_array().cloned().unwrap_or_default(),
            (SYNC_SET, Ok(value)) => vec![value["chat"].clone()],
            (SYNC_LIST | SYNC_SET, Err(_)) => Vec::new(),
            _ => return false,
        };
        if key == SYNC_LIST {
            self.plain.listing = false;
        }
        let mut changed = false;
        for value in remote {
            let Some(id) = value["id"].as_str().map(str::to_owned) else {
                continue;
            };
            let updated_at = value["updatedAt"].as_f64().unwrap_or_default() as i64;
            let mine = self.plain.chats.chats.iter().find(|chat| chat.id == id);
            if value["deleted"] == true {
                self.plain.synced.remove(&id);
                if mine.is_some_and(|chat| !chat.temporary && chat.updated_at <= updated_at) {
                    self.plain.chats.remove(&id);
                    changed = true;
                }
                continue;
            }
            if mine.is_some_and(|chat| chat.updated_at >= updated_at) {
                if mine.is_some_and(|chat| chat.updated_at == updated_at) {
                    self.plain.synced.insert(id, updated_at);
                }
                continue;
            }
            self.plain.synced.insert(id, updated_at);
            self.plain.chats.apply_remote(PlainChat::from_json(&value));
            changed = true;
        }
        if key == SYNC_LIST && result.is_ok() {
            self.plain.listed_once = true;
        }
        if changed {
            self.plain.save(&self.data_dir);
            self.dirty = true;
        }
        true
    }

    /// Asks for the computer's settings: provider logos and favourite models.
    pub(super) fn request_settings(&mut self) {
        self.send(Command::Call {
            key: SETTINGS.into(),
            tag: "server.getSettings".into(),
            payload: json!({}),
        });
    }

    pub(super) fn open_chats(&mut self) {
        for (key, tag) in [
            (SNAPSHOT, "localModels.snapshot"),
            (SETTINGS, "server.getSettings"),
            (CONFIG, "server.getConfig"),
        ] {
            self.send(Command::Call {
                key: key.into(),
                tag: tag.into(),
                payload: json!({}),
            });
        }
        self.failure = None;
        self.screen = Screen::Chats;
    }

    /// Closes the plain chat view; a temporary chat ends with it.
    pub(super) fn leave_plain_chat(&mut self) {
        if self.plain.leave() {
            self.send(Command::ChatStop);
        }
        self.composer.clear();
    }

    pub(super) fn open_plain_chat(&mut self, id: Option<String>) {
        self.plain.chats.select(id);
        self.plain.temporary = false;
        self.plain.open = true;
        self.failure = None;
        self.chat_scroll = Scroll::new(true);
        self.screen = Screen::Chat;
        if self.plain.chats.active_id.is_none() {
            self.focus = Focus::Composer;
            self.requests.push(Request::ShowKeyboard);
        }
    }

    pub(super) fn send_plain_chat(&mut self) {
        let text = self.composer.trim().to_owned();
        if text.is_empty() || self.plain.answering() {
            return;
        }
        let options = self.plain.options();
        let Some(selected) = self.plain.selected(&options) else {
            self.failure = Some(
                t("No chat model yet. Start a local runtime or add an API provider on the computer.")
                    .into(),
            );
            return;
        };
        self.failure = None;
        let mut chat = self
            .plain
            .chats
            .active()
            .cloned()
            .unwrap_or_else(|| PlainChat {
                id: format!("chat-{}", now_millis()),
                title: local::chat_title(&text),
                target_key: None,
                messages: Vec::new(),
                updated_at: now_millis(),
                temporary: self.plain.temporary,
            });
        chat.messages.push(ChatMessage {
            role: "user".into(),
            content: text,
            model_label: None,
            tokens_per_second: None,
        });
        chat.target_key = Some(selected.key.clone());
        chat.updated_at = now_millis();
        self.plain.chats.upsert(chat.clone());
        self.plain.save(&self.data_dir);
        self.send(Command::ChatStart {
            target: selected.target.clone(),
            messages: local::messages_json(&chat.messages),
            options: if self.plain.effort.is_empty() {
                Value::Null
            } else {
                json!({ "reasoningEffort": self.plain.effort })
            },
        });
        self.plain.answering = Some((chat, ChatProgress::default()));
        self.composer.clear();
        self.chat_scroll.stick_to_bottom = true;
    }

    pub(super) fn draw_plain_chats(&mut self, pixmap: &mut Pixmap, insets: Insets) {
        let dp = self.dp;
        let p = self.palette;
        let width = pixmap.width() as f32;
        let height = pixmap.height() as f32;
        let view_top = insets.top + 56.0 * dp;
        let view_bottom = height - insets.bottom;
        let margin = 16.0 * dp;

        enum Row {
            Note(String),
            Heading(&'static str),
            NewChat,
            Chat(String, String),
        }
        let mut rows = vec![Row::NewChat];
        rows.push(Row::Heading(t("Chats")));
        if self.plain.chats.chats.iter().all(|chat| chat.temporary) {
            rows.push(Row::Note(t("No chats yet.").into()));
        }
        for chat in self.plain.chats.chats.iter().filter(|chat| !chat.temporary) {
            rows.push(Row::Chat(chat.id.clone(), chat.title.clone()));
        }
        let row_height = |row: &Row| match row {
            Row::Note(_) => 44.0 * dp,
            Row::Heading(_) => 40.0 * dp,
            Row::Chat(..) => 52.0 * dp,
            Row::NewChat => 64.0 * dp,
        };
        let total: f32 = rows.iter().map(row_height).sum::<f32>() + 8.0 * dp;
        self.plain.scroll.max = (total - (view_bottom - view_top)).max(0.0);
        self.plain.scroll.clamp();
        let mut y = view_top - self.plain.scroll.offset;
        for row in rows {
            let h = row_height(&row);
            if y + h >= view_top && y <= view_bottom {
                match row {
                    Row::Note(text) => {
                        let size = 14.0 * dp;
                        let text = self.fonts.ellipsize(
                            &text,
                            size,
                            Weight::Regular,
                            width - 2.0 * margin,
                        );
                        self.fonts.draw(
                            pixmap,
                            &text,
                            margin,
                            y + 26.0 * dp,
                            size,
                            Weight::Regular,
                            p.muted_foreground,
                        );
                    }
                    Row::Heading(title) => {
                        let size = 13.0 * dp;
                        self.fonts.draw(
                            pixmap,
                            title,
                            margin,
                            y + 28.0 * dp,
                            size,
                            Weight::Medium,
                            p.muted_foreground,
                        );
                    }
                    Row::NewChat => {
                        self.button(
                            pixmap,
                            margin,
                            y + 8.0 * dp,
                            width - 2.0 * margin,
                            "+ New chat",
                            true,
                            Action::OpenPlainChat(None),
                        );
                    }
                    Row::Chat(id, title) => {
                        let rect = Rect::from_xywh(
                            8.0 * dp,
                            y + 2.0 * dp,
                            width - 16.0 * dp,
                            h - 4.0 * dp,
                        )
                        .unwrap();
                        stroke_round_rect(pixmap, rect, 10.0 * dp, p.border, dp);
                        let size = 15.0 * dp;
                        // A trash button at the right end: a tinted square with the icon.
                        let button = 36.0 * dp;
                        let baseline = y + h / 2.0 + self.fonts.ascent(size) / 2.0 - 2.0 * dp;
                        let title = self.fonts.ellipsize(
                            &title,
                            size,
                            Weight::Regular,
                            width - 2.0 * margin - button - 24.0 * dp,
                        );
                        self.fonts.draw(
                            pixmap,
                            &title,
                            margin + 8.0 * dp,
                            baseline,
                            size,
                            Weight::Regular,
                            p.foreground,
                        );
                        let button_x = width - 14.0 * dp - button;
                        if let Some(square) =
                            Rect::from_xywh(button_x, y + (h - button) / 2.0, button, button)
                        {
                            round_rect(pixmap, square, 9.0 * dp, (p.destructive & 0xffff_ff00) | 0x1f);
                        }
                        icons::trash(pixmap, button_x + button / 2.0, y + h / 2.0, dp, p.destructive);
                        self.hits
                            .push((rect, Action::OpenPlainChat(Some(id.clone()))));
                        let delete_rect =
                            Rect::from_xywh(button_x - 8.0 * dp, y, width - button_x + 8.0 * dp, h)
                                .unwrap();
                        self.hits.push((delete_rect, Action::DeletePlainChat(id)));
                    }
                }
            }
            y += h;
        }
        let (offset, max) = (self.plain.scroll.offset, self.plain.scroll.max);
        icons::scrollbar(pixmap, width, view_top, view_bottom, offset, max, dp, scrollbar_tone(p));
        self.top_bar(pixmap, insets, t("Chats"), "", false);
        fill_rect(
            pixmap,
            0.0,
            view_bottom,
            width,
            height - view_bottom,
            p.background,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::shown_text;

    #[test]
    fn attached_files_show_as_names() {
        assert_eq!(
            shown_text("<file name=\"a.md\" length=\"3\">\n😀b\n</file>\nHi"),
            "📎 a.md\nHi"
        );
        assert_eq!(shown_text("<file> is a tag"), "<file> is a tag");
        assert_eq!(
            shown_text("<file name=\"a\" length=\"99\">\nb"),
            "<file name=\"a\" length=\"99\">\nb"
        );
    }
}
