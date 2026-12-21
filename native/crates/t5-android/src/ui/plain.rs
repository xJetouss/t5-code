//! The Chats screen on the phone: plain chats without an agent, with any local runtime model or
//! OpenAI-compatible provider of the computer, as in the web app's Chats tab. The chat itself is
//! drawn by the thread chat view; the chats are kept on the phone (`plain-chats.json`).

use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use t5_client::local::{
    self, ChatMessage, ChatOption, ChatProgress, PlainChat, PlainChats, Snapshot,
};
use t5_client::{Chat, Command};
use tiny_skia::{Pixmap, Rect};

use super::{
    Action, App, Focus, Insets, Request, Screen, Scroll, fill_rect, round_rect, stroke_round_rect,
};
use crate::text::Weight;

const SNAPSHOT: &str = "plain-snapshot";
const SETTINGS: &str = "plain-settings";
const CONFIG: &str = "plain-config";

pub struct PlainState {
    chats: PlainChats,
    /// The chat screen shows the active plain chat.
    pub open: bool,
    snapshot: Option<Snapshot>,
    provider_instances: Value,
    providers: Value,
    target_key: Option<String>,
    answering: Option<(PlainChat, ChatProgress)>,
    pub scroll: Scroll,
}

impl Default for PlainState {
    fn default() -> Self {
        Self {
            chats: PlainChats::default(),
            open: false,
            snapshot: None,
            provider_instances: Value::Null,
            providers: Value::Null,
            target_key: None,
            answering: None,
            scroll: Scroll::new(false),
        }
    }
}

fn file(data_dir: &Path) -> PathBuf {
    data_dir.join("plain-chats.json")
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

impl PlainState {
    pub fn load(&mut self, data_dir: &Path) {
        self.chats = PlainChats::load(&file(data_dir));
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
            SETTINGS => self.provider_instances = value["providerInstances"].clone(),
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
            target_key: Some("local:ollama:qwen3:8b".into()),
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

    pub fn answering(&self) -> bool {
        self.answering.is_some()
    }

    fn options(&self) -> Vec<ChatOption> {
        local::chat_options(
            self.snapshot.as_ref(),
            &self.provider_instances,
            &self.providers,
        )
    }

    fn selected(&self, options: &[ChatOption]) -> Option<ChatOption> {
        let key = self
            .chats
            .active()
            .and_then(|chat| chat.target_key.clone())
            .or_else(|| self.target_key.clone());
        key.and_then(|key| options.iter().find(|option| option.key == key))
            .or_else(|| options.first())
            .cloned()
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
                        text: message.content.clone(),
                        streaming: false,
                        created_at: String::new(),
                        tool: None,
                    })
                    .collect()
            })
            .unwrap_or_default();
        if let Some(progress) = progress {
            messages.push(t5_client::ChatMessage {
                id: format!("plain-{id}-{}", messages.len()),
                role: "assistant".into(),
                text: if progress.text.is_empty() {
                    "Thinking…".into()
                } else {
                    progress.text.clone()
                },
                streaming: true,
                created_at: String::new(),
                tool: None,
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
            title: plain.map_or_else(|| "New chat".to_owned(), |chat| chat.title.clone()),
            messages,
            loaded: true,
            context: None,
        };
        (chat, subtitle)
    }
}

impl App {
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

    pub(super) fn open_plain_chat(&mut self, id: Option<String>) {
        self.plain.chats.active_id = id;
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
                "No chat model yet. Start a local runtime or add an API provider on the computer."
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
                temporary: false,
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
            Model(ChatOption, bool),
            NewChat,
            Chat(String, String),
        }
        let options = self.plain.options();
        let selected = self.plain.selected(&options).map(|option| option.key);
        let mut rows = vec![Row::NewChat];
        rows.push(Row::Heading("Chats"));
        if self.plain.chats.chats.is_empty() {
            rows.push(Row::Note("No chats yet.".into()));
        }
        for chat in &self.plain.chats.chats {
            rows.push(Row::Chat(chat.id.clone(), chat.title.clone()));
        }
        rows.push(Row::Heading("Model"));
        if options.is_empty() {
            rows.push(Row::Note(
                "No chat model yet. Start a local runtime (Settings, Local models) or add an API provider."
                    .into(),
            ));
        }
        for option in options {
            let picked = selected.as_deref() == Some(option.key.as_str());
            rows.push(Row::Model(option, picked));
        }
        let row_height = |row: &Row| match row {
            Row::Note(_) => 44.0 * dp,
            Row::Heading(_) => 40.0 * dp,
            Row::Model(..) | Row::Chat(..) => 52.0 * dp,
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
                    Row::Model(option, picked) => {
                        let rect = Rect::from_xywh(
                            8.0 * dp,
                            y + 2.0 * dp,
                            width - 16.0 * dp,
                            h - 4.0 * dp,
                        )
                        .unwrap();
                        if picked {
                            round_rect(pixmap, rect, 10.0 * dp, p.accent);
                        }
                        let size = 15.0 * dp;
                        let small = 13.0 * dp;
                        let group_width = self.fonts.width(&option.group, small, Weight::Regular);
                        let baseline = y + h / 2.0 + self.fonts.ascent(size) / 2.0 - 2.0 * dp;
                        let label = self.fonts.ellipsize(
                            &option.label,
                            size,
                            if picked {
                                Weight::Medium
                            } else {
                                Weight::Regular
                            },
                            width - 2.0 * margin - group_width - 28.0 * dp,
                        );
                        self.fonts.draw(
                            pixmap,
                            &label,
                            margin + 8.0 * dp,
                            baseline,
                            size,
                            if picked {
                                Weight::Medium
                            } else {
                                Weight::Regular
                            },
                            p.foreground,
                        );
                        self.fonts.draw(
                            pixmap,
                            &option.group,
                            width - margin - 8.0 * dp - group_width,
                            baseline,
                            small,
                            Weight::Regular,
                            p.muted_foreground,
                        );
                        self.hits
                            .push((rect, Action::PickPlainModel(option.key.clone())));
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
                        let small = 13.0 * dp;
                        let delete = "Delete";
                        let delete_width = self.fonts.width(delete, small, Weight::Regular);
                        let baseline = y + h / 2.0 + self.fonts.ascent(size) / 2.0 - 2.0 * dp;
                        let title = self.fonts.ellipsize(
                            &title,
                            size,
                            Weight::Regular,
                            width - 2.0 * margin - delete_width - 32.0 * dp,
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
                        let delete_x = width - margin - 8.0 * dp - delete_width;
                        self.fonts.draw(
                            pixmap,
                            delete,
                            delete_x,
                            baseline,
                            small,
                            Weight::Regular,
                            p.destructive,
                        );
                        self.hits
                            .push((rect, Action::OpenPlainChat(Some(id.clone()))));
                        let delete_rect = Rect::from_xywh(
                            delete_x - 12.0 * dp,
                            y,
                            delete_width + 12.0 * dp + margin,
                            h,
                        )
                        .unwrap();
                        self.hits.push((delete_rect, Action::DeletePlainChat(id)));
                    }
                }
            }
            y += h;
        }
        self.top_bar(pixmap, insets, "Chats", "", false);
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
