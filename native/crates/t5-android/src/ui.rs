//! The app without the platform: screens (pairing, threads, chat), layout, drawing and input.
//! The Android glue (`android.rs`) feeds it touches and keys and shows its frames; tests draw it
//! on the desktop.

use std::path::PathBuf;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use t5_client::{Chat, Command, Ended, Event, HostLoad, Session, Shell};
use t5_theme::Palette;
use tiny_skia::{Color, FillRule, Paint, PathBuilder, Pixmap, Rect, Transform};

use crate::text::{Fonts, Weight};
use t5_client::markdown::{Block, Span};

/// What the app asks of the platform.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Request {
    ShowKeyboard,
    HideKeyboard,
    /// Read the clipboard and call [`App::paste`].
    Paste,
    /// Ask for the camera if needed, then send frames to [`App::camera_frame`].
    StartCamera,
    StopCamera,
    /// Light or dark status and navigation bar icons, to match the app's background.
    SystemBars { dark: bool },
}

/// Room taken by the status bar above and the navigation bar or keyboard below, in px.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Insets {
    pub top: f32,
    pub bottom: f32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Screen {
    Pair,
    /// The camera, looking for the pairing QR code.
    Scan,
    Threads,
    Chat,
    /// Plain chats without an agent, and the model they use.
    Chats,
    /// Subscription limits per provider.
    Usage,
    Settings,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Focus {
    None,
    PairField,
    Composer,
}

#[derive(Clone, Debug)]
enum Action {
    FocusPairField,
    Paste,
    ScanQr,
    Connect,
    OpenThread(String),
    /// Opens an empty chat whose first message creates a thread in this project.
    NewThread(String),
    Back,
    FocusComposer,
    Send,
    Stop,
    SignOut,
    /// Opens a plain chat; None starts a new one.
    OpenPlainChat(Option<String>),
    PickPlainModel(String),
    DeletePlainChat(String),
    Tab(Screen),
    RefreshUsage,
    PickAppearance(tabs::AppearanceChoice),
}

enum Background {
    Paired(Result<Session, String>),
}

struct Scroll {
    offset: f32,
    max: f32,
    velocity: f32,
    stick_to_bottom: bool,
}

impl Scroll {
    fn new(stick_to_bottom: bool) -> Self {
        Self {
            offset: 0.0,
            max: 0.0,
            velocity: 0.0,
            stick_to_bottom,
        }
    }

    fn clamp(&mut self) {
        self.offset = self.offset.clamp(0.0, self.max.max(0.0));
    }
}

struct Touch {
    start: (f32, f32),
    last: (f32, f32),
    last_time: Instant,
    dragging: bool,
}

pub struct App {
    fonts: Fonts,
    palette: Palette,
    dp: f32,
    data_dir: PathBuf,
    screen: Screen,
    focus: Focus,
    pair_input: String,
    composer: String,
    status: String,
    busy: bool,
    failure: Option<String>,
    session: Option<Session>,
    commands: Option<Sender<Command>>,
    background: (Sender<Background>, Receiver<Background>),
    client_events: Option<Receiver<Event>>,
    shell: Shell,
    host: Option<HostLoad>,
    chat: Option<Chat>,
    open_thread: Option<String>,
    /// The newest camera frame while scanning.
    preview: Option<crate::qr::Frame>,
    /// The project of the empty chat a new thread starts from.
    draft_project: Option<String>,
    models: Vec<t5_client::ModelChoice>,
    threads_scroll: Scroll,
    chat_scroll: Scroll,
    touch: Option<Touch>,
    hits: Vec<(Rect, Action)>,
    requests: Vec<Request>,
    dirty: bool,
    /// Parsed answers by message id, with the text length they were parsed from.
    markdown: std::collections::HashMap<String, (usize, std::rc::Rc<Vec<Block>>)>,
    /// Plain chats (the Chats screen); the chat screen shows one while `plain.open`.
    plain: plain::PlainState,
    tabs: tabs::TabsState,
    usage_scroll: Scroll,
    settings_scroll: Scroll,
    /// What the system bars were last asked to be, so the request goes out on change only.
    bars_dark: Option<bool>,
}

/// One drawn line of an answer.
struct Piece {
    height: f32,
    indent: f32,
    size: f32,
    runs: Vec<Run>,
    /// Code blocks: a shaded band behind the line.
    shaded: bool,
    /// Quotes: a bar on the left.
    quote: bool,
    rule: bool,
    /// Diff lines: a coloured band behind the line.
    band: Option<u32>,
}

struct Run {
    text: String,
    weight: Weight,
    color: u32,
    underline: bool,
    strike: bool,
}

mod plain;
mod tabs;

const FIELD_PLACEHOLDER: &str = "Pairing link (http://…#token=…)";

impl App {
    pub fn new(data_dir: PathBuf, dp: f32, dark: bool) -> Self {
        let mut app = Self {
            fonts: Fonts::load(),
            palette: if dark {
                t5_theme::DARK
            } else {
                t5_theme::LIGHT
            },
            dp,
            data_dir,
            screen: Screen::Pair,
            focus: Focus::None,
            pair_input: String::new(),
            composer: String::new(),
            status: String::new(),
            busy: false,
            failure: None,
            session: None,
            commands: None,
            background: channel(),
            client_events: None,
            shell: Shell::default(),
            host: None,
            chat: None,
            open_thread: None,
            preview: None,
            draft_project: None,
            models: Vec::new(),
            threads_scroll: Scroll::new(false),
            chat_scroll: Scroll::new(true),
            touch: None,
            hits: Vec::new(),
            requests: Vec::new(),
            dirty: true,
            markdown: std::collections::HashMap::new(),
            plain: plain::PlainState::default(),
            tabs: tabs::TabsState::default(),
            usage_scroll: Scroll::new(false),
            settings_scroll: Scroll::new(false),
            bars_dark: None,
        };
        app.tabs.system_dark = dark;
        app.tabs.appearance = tabs::AppearanceChoice::load(&app.data_dir);
        app.apply_appearance();
        app.plain.load(&app.data_dir);
        if let Some(session) = std::fs::read_to_string(app.session_file())
            .ok()
            .and_then(|text| Session::from_text(&text))
        {
            app.connect(session);
        }
        app
    }

    /// The phone switched between light and dark mode.
    pub fn set_dark(&mut self, dark: bool) {
        self.tabs.system_dark = dark;
        self.apply_appearance();
        self.dirty = true;
    }

    fn session_file(&self) -> PathBuf {
        self.data_dir.join("session.txt")
    }

    fn connect(&mut self, session: Session) {
        let (event_sender, events) = channel();
        let (commands, command_receiver) = channel();
        let thread_session = session.clone();
        std::thread::spawn(move || {
            loop {
                match t5_client::run(&thread_session, "mobile", &event_sender, &command_receiver) {
                    Ok(Ended::Closed | Ended::SignedOut) => return,
                    Err(error) => {
                        if event_sender.send(Event::Status(error)).is_err() {
                            return;
                        }
                    }
                }
                std::thread::sleep(Duration::from_secs(3));
            }
        });
        self.session = Some(session);
        self.commands = Some(commands);
        self.client_events = Some(events);
        self.status = "Connecting …".into();
        self.screen = Screen::Threads;
        self.dirty = true;
    }

    fn sign_out(&mut self) {
        if let Some(commands) = self.commands.take() {
            let _ = commands.send(Command::Disconnect);
        }
        self.client_events = None;
        self.session = None;
        let _ = std::fs::remove_file(self.session_file());
        self.shell = Shell::default();
        self.chat = None;
        self.open_thread = None;
        self.tabs.limits.clear();
        self.tabs.limits_loaded = false;
        self.tabs.server = Default::default();
        self.screen = Screen::Pair;
        self.status.clear();
        self.dirty = true;
    }

    fn send(&self, command: Command) {
        if let Some(commands) = &self.commands {
            let _ = commands.send(command);
        }
    }

    /// Takes in what the connection sent and moves scrolling; true when a frame should be drawn.
    pub fn tick(&mut self) -> bool {
        while let Ok(message) = self.background.1.try_recv() {
            match message {
                Background::Paired(Ok(session)) => {
                    let _ = std::fs::write(self.session_file(), session.to_text());
                    self.busy = false;
                    self.pair_input.clear();
                    self.failure = None;
                    self.focus = Focus::None;
                    self.requests.push(Request::HideKeyboard);
                    self.connect(session);
                }
                Background::Paired(Err(error)) => {
                    self.busy = false;
                    self.failure = Some(error);
                }
            }
            self.dirty = true;
        }
        let events: Vec<Event> = self
            .client_events
            .as_ref()
            .map(|events| events.try_iter().collect())
            .unwrap_or_default();
        for event in events {
            self.event(event);
            self.dirty = true;
        }
        for scroll in [
            &mut self.threads_scroll,
            &mut self.chat_scroll,
            &mut self.usage_scroll,
            &mut self.settings_scroll,
        ] {
            if self.touch.is_none() && scroll.velocity.abs() > 0.5 {
                scroll.offset -= scroll.velocity / 60.0;
                scroll.velocity *= 0.95;
                let before = scroll.offset;
                scroll.clamp();
                if scroll.offset != before {
                    scroll.velocity = 0.0;
                }
                if scroll.stick_to_bottom || scroll.offset >= scroll.max - 2.0 {
                    scroll.stick_to_bottom = scroll.offset >= scroll.max - 2.0;
                }
                self.dirty = true;
            }
        }
        std::mem::take(&mut self.dirty)
    }

    /// True while something moves, so the platform keeps drawing frames.
    pub fn animating(&self) -> bool {
        self.touch.is_none()
            && [
                &self.threads_scroll,
                &self.chat_scroll,
                &self.usage_scroll,
                &self.settings_scroll,
            ]
            .iter()
            .any(|scroll| scroll.velocity.abs() > 0.5)
            || self.screen == Screen::Scan
    }

    fn event(&mut self, event: Event) {
        match event {
            Event::Status(text) => self.status = text,
            Event::Connected => self.status = "Loading threads …".into(),
            Event::Shell(shell) => {
                self.status.clear();
                self.shell = shell;
            }
            Event::Chat(chat) => {
                if self.open_thread.as_deref() == Some(chat.thread_id.as_str()) {
                    self.chat = Some(chat);
                }
            }
            Event::Failed(reason) => self.failure = Some(reason),
            Event::SignedOut => {
                self.sign_out();
                self.failure = Some("This phone was signed out. Pair it again.".into());
            }
            Event::Host(host) => self.host = Some(host),
            Event::Models(models) => self.models = models,
            Event::Reply { key, result } => {
                if !self.tabs_reply(&key) {
                    self.plain.reply(&key, &result);
                }
            }
            Event::Theme(theme) => {
                self.tabs.desktop_theme = theme;
                self.apply_appearance();
            }
            Event::Limits(limits) => {
                self.tabs.limits = limits;
                self.tabs.limits_loaded = true;
            }
            Event::Server(server) => self.tabs.server = server,
            Event::PlainChat(progress) => {
                if let Some(error) = self.plain.progress(progress) {
                    self.failure = Some(error);
                }
                self.chat_scroll.stick_to_bottom = true;
            }
            Event::Created(id) => {
                if self.screen == Screen::Chat && self.open_thread.is_none() {
                    self.draft_project = None;
                    self.open_thread = Some(id.clone());
                    self.send(Command::OpenChat(id));
                }
            }
        }
    }

    /// Whether [`App::back`] would handle the back key.
    pub fn can_go_back(&self) -> bool {
        self.focus != Focus::None
            || matches!(
                self.screen,
                Screen::Chat | Screen::Chats | Screen::Usage | Screen::Settings
            )
    }

    pub fn request_paste(&mut self) {
        self.requests.push(Request::Paste);
    }

    /// Sample data for screenshots on the desktop: "pair", "threads" or "chat".
    #[doc(hidden)]
    pub fn demo(&mut self, screen: &str) {
        use t5_client::{ChatMessage, Project, ThreadSummary};
        let now = now_seconds();
        let iso = |ago: i64| {
            let seconds = now - ago;
            let days = seconds.div_euclid(86_400);
            let rest = seconds.rem_euclid(86_400);
            // Civil from days (Howard Hinnant).
            let z = days + 719_468;
            let era = z.div_euclid(146_097);
            let doe = z - era * 146_097;
            let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
            let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
            let mp = (5 * doy + 2) / 153;
            let day = doy - (153 * mp + 2) / 5 + 1;
            let month = if mp < 10 { mp + 3 } else { mp - 9 };
            let year = yoe + era * 400 + i64::from(month <= 2);
            format!(
                "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.000Z",
                rest / 3600,
                rest / 60 % 60,
                rest % 60
            )
        };
        let thread = |id: &str, project: &str, title: &str, ago: i64, status: &str| ThreadSummary {
            id: id.into(),
            project_id: project.into(),
            title: title.into(),
            updated_at: iso(ago),
            archived: false,
            status: status.into(),
            model: None,
            runtime_mode: "full-access".into(),
            interaction_mode: "default".into(),
        };
        self.shell = Shell {
            projects: vec![
                Project {
                    id: "p1".into(),
                    title: "t3code-fork".into(),
                    archived: false,
                    workspace_root: String::new(),
                    default_model: None,
                },
                Project {
                    id: "p2".into(),
                    title: "Blender scenes".into(),
                    archived: false,
                    workspace_root: String::new(),
                    default_model: None,
                },
            ],
            threads: vec![
                thread(
                    "t1",
                    "p1",
                    "Rust version: chat view on Android",
                    40,
                    "running",
                ),
                thread("t2", "p1", "Fix the usage relay for Kiro", 3 * 3600, "idle"),
                thread(
                    "t3",
                    "p2",
                    "Grüße an die Szene – Kamerafahrt mit 4K Render",
                    2 * 86_400,
                    "idle",
                ),
                thread(
                    "t4",
                    "p1",
                    "A very long thread title that does not fit on one line of a phone screen",
                    9 * 86_400,
                    "idle",
                ),
            ],
        };
        self.host = Some(HostLoad {
            gpu: Some(0.12),
            cpu: Some(0.31),
            ram: 0.64,
        });
        self.status.clear();
        match screen {
            "threads" => self.screen = Screen::Threads,
            "usage" => {
                self.demo_tabs(false);
                self.screen = Screen::Usage;
            }
            "settings" => {
                self.demo_tabs(false);
                self.screen = Screen::Settings;
            }
            "themed" => {
                self.demo_tabs(true);
                self.screen = Screen::Threads;
            }
            "chats" => {
                self.plain.demo(false);
                self.screen = Screen::Chats;
            }
            "plain-chat" => {
                self.plain.demo(true);
                self.plain.open = true;
                self.screen = Screen::Chat;
            }
            "chat" => {
                self.screen = Screen::Chat;
                self.open_thread = Some("t1".into());
                self.chat = Some(Chat {
                    thread_id: "t1".into(),
                    title: "Rust version: chat view on Android".into(),
                    loaded: true,
                    context: None,
                    messages: vec![
                        ChatMessage { id: "m1".into(), role: "user".into(), text: "Show the chat on the phone, with the same colours as the desktop.".into(), streaming: false, created_at: iso(120), tool: None },
                        ChatMessage { id: "m2".into(), role: "assistant".into(), text: "Done. The phone draws the chat itself: user messages on the right in a bubble, answers as plain text, and the composer at the bottom stays above the keyboard.\n\nUmlaute wie ä, ö, ü und ß gehen auch.".into(), streaming: false, created_at: iso(100), tool: None },
                        ChatMessage { id: "m3".into(), role: "user".into(), text: "Und Emoji? 😀".into(), streaming: false, created_at: iso(60), tool: None },
                        ChatMessage { id: "t1".into(), role: "tool".into(), text: String::new(), streaming: false, created_at: iso(55), tool: Some(t5_client::ToolCall { kind: t5_client::ToolKind::Command, title: "Ran".into(), detail: "cargo test -p t5-client".into(), status: "completed".into(), output: "test result: ok. 5 passed; 0 failed".into(), ..Default::default() }) },
                        ChatMessage { id: "t2".into(), role: "tool".into(), text: String::new(), streaming: false, created_at: iso(50), tool: Some(t5_client::ToolCall { kind: t5_client::ToolKind::FileChange, title: "Edited".into(), detail: "crates/t5-android/src/ui.rs".into(), status: "completed".into(), additions: 2, deletions: 1, diff: t5_client::diff_lines(Some("@@ -10,3 +10,4 @@\n fn draw() {\n-    old();\n+    new();\n+    more();\n }"), None, None, 400), ..Default::default() }) },
                        ChatMessage { id: "m4".into(), role: "assistant".into(), text: "## Plan\n\n1. Parse the answer as **Markdown**\n2. Draw `code`, lists and quotes\n   - nested items work too\n\n```rust\nfn main() {\n    println!(\"hi\");\n}\n```\n\n> Quotes get a bar.\n\n| Part | State |\n|---|---|\n| Phone | done |".into(), streaming: true, created_at: iso(30), tool: None },
                    ],
                });
                self.composer = "Looks good".into();
                self.focus = Focus::Composer;
            }
            _ => {
                self.screen = Screen::Pair;
                self.failure = Some("The pairing link was already used or has expired. Create a new one on the desktop.".into());
            }
        }
        self.dirty = true;
    }

    pub fn take_requests(&mut self) -> Vec<Request> {
        std::mem::take(&mut self.requests)
    }

    pub fn mark_dirty(&mut self) {
        self.dirty = true;
    }

    // Input.

    pub fn touch_down(&mut self, x: f32, y: f32) {
        self.touch = Some(Touch {
            start: (x, y),
            last: (x, y),
            last_time: Instant::now(),
            dragging: false,
        });
        self.scroll_mut().velocity = 0.0;
    }

    fn scroll_mut(&mut self) -> &mut Scroll {
        match self.screen {
            Screen::Chat => &mut self.chat_scroll,
            Screen::Chats => &mut self.plain.scroll,
            Screen::Usage => &mut self.usage_scroll,
            Screen::Settings => &mut self.settings_scroll,
            _ => &mut self.threads_scroll,
        }
    }

    pub fn touch_move(&mut self, x: f32, y: f32) {
        let slop = 8.0 * self.dp;
        let Some(mut touch) = self.touch.take() else {
            return;
        };
        if !touch.dragging && (y - touch.start.1).abs() > slop {
            touch.dragging = true;
        }
        if touch.dragging {
            let dy = y - touch.last.1;
            let elapsed = touch.last_time.elapsed().as_secs_f32().max(0.001);
            let scroll = self.scroll_mut();
            scroll.offset -= dy;
            scroll.clamp();
            scroll.velocity = 0.8 * (dy / elapsed) + 0.2 * scroll.velocity;
            scroll.stick_to_bottom = scroll.offset >= scroll.max - 2.0;
            self.dirty = true;
        }
        touch.last = (x, y);
        touch.last_time = Instant::now();
        self.touch = Some(touch);
    }

    pub fn touch_up(&mut self, x: f32, y: f32) {
        let Some(touch) = self.touch.take() else {
            return;
        };
        if touch.dragging {
            if touch.last_time.elapsed() > Duration::from_millis(80) {
                self.scroll_mut().velocity = 0.0;
            }
            self.dirty = true;
            return;
        }
        let action = self
            .hits
            .iter()
            .rev()
            .find(|(rect, _)| {
                x >= rect.left() && x < rect.right() && y >= rect.top() && y < rect.bottom()
            })
            .map(|(_, action)| action.clone());
        match action {
            Some(action) => self.act(action),
            None => {
                if self.focus != Focus::None {
                    self.focus = Focus::None;
                    self.requests.push(Request::HideKeyboard);
                }
            }
        }
        self.dirty = true;
    }

    pub fn touch_cancel(&mut self) {
        self.touch = None;
    }

    fn act(&mut self, action: Action) {
        match action {
            Action::FocusPairField => {
                self.focus = Focus::PairField;
                self.requests.push(Request::ShowKeyboard);
            }
            Action::FocusComposer => {
                self.focus = Focus::Composer;
                self.chat_scroll.stick_to_bottom = true;
                self.requests.push(Request::ShowKeyboard);
            }
            Action::Paste => self.requests.push(Request::Paste),
            Action::ScanQr => {
                self.failure = None;
                self.focus = Focus::None;
                self.requests.push(Request::HideKeyboard);
                self.preview = None;
                self.screen = Screen::Scan;
                self.requests.push(Request::StartCamera);
            }
            Action::Connect => self.pair(),
            Action::OpenThread(id) => {
                self.chat = None;
                self.failure = None;
                self.chat_scroll = Scroll::new(true);
                self.open_thread = Some(id.clone());
                self.send(Command::OpenChat(id));
                self.screen = Screen::Chat;
            }
            Action::NewThread(project_id) => {
                self.chat = None;
                self.failure = None;
                self.chat_scroll = Scroll::new(true);
                self.open_thread = None;
                self.draft_project = Some(project_id);
                self.screen = Screen::Chat;
                self.focus = Focus::Composer;
                self.requests.push(Request::ShowKeyboard);
            }
            Action::Back => {
                self.back();
            }
            Action::Send if self.plain.open => self.send_plain_chat(),
            Action::Send => self.send_message(),
            Action::Stop if self.plain.open => self.send(Command::ChatStop),
            Action::Stop => {
                if let Some(thread_id) = self.open_thread.clone() {
                    self.send(Command::Stop { thread_id });
                }
            }
            Action::SignOut => self.sign_out(),
            Action::OpenPlainChat(id) => self.open_plain_chat(id),
            Action::PickPlainModel(key) => self.plain.pick(&key, &self.data_dir),
            Action::DeletePlainChat(id) => self.plain.delete(&id, &self.data_dir),
            Action::Tab(screen) => self.open_tab(screen),
            Action::RefreshUsage => self.refresh_usage(true),
            Action::PickAppearance(choice) => self.pick_appearance(choice),
        }
    }

    fn pair(&mut self) {
        if self.busy {
            return;
        }
        let Some((origin, token)) = t5_client::parse_pairing_link(&self.pair_input) else {
            self.failure = Some(
                "That is not a pairing link. It looks like http://192.168.1.20:3773/pair#token=…"
                    .into(),
            );
            return;
        };
        self.busy = true;
        self.failure = None;
        let sender = self.background.0.clone();
        std::thread::spawn(move || {
            let _ = sender.send(Background::Paired(Session::pair(&origin, &token)));
        });
    }

    fn send_message(&mut self) {
        let text = self.composer.trim().to_owned();
        if text.is_empty() {
            return;
        }
        self.failure = None;
        match (self.open_thread.clone(), self.draft_project.clone()) {
            (Some(thread_id), _) => self.send(Command::Send {
                thread_id,
                text,
                model: None,
            }),
            (None, Some(project_id)) => {
                let Some(model) = t5_client::default_model(&self.shell, &project_id, &self.models)
                else {
                    self.failure = Some("No model is available on the computer.".into());
                    return;
                };
                // Like the newest thread of the project, or full access.
                let runtime_mode = self
                    .shell
                    .threads
                    .iter()
                    .find(|thread| thread.project_id == project_id)
                    .map_or("full-access".to_owned(), |thread| {
                        thread.runtime_mode.clone()
                    });
                self.send(Command::CreateThread {
                    project_id,
                    text,
                    model,
                    runtime_mode,
                    interaction_mode: "default".into(),
                });
            }
            (None, None) => return,
        }
        self.composer.clear();
        self.chat_scroll.stick_to_bottom = true;
    }

    fn stop_scanning(&mut self) {
        self.requests.push(Request::StopCamera);
        self.preview = None;
        self.screen = Screen::Pair;
        self.dirty = true;
    }

    /// A camera frame while scanning, for the preview.
    pub fn camera_frame(&mut self, frame: crate::qr::Frame) {
        if self.screen == Screen::Scan {
            self.preview = Some(frame);
            self.dirty = true;
        }
    }

    /// A QR code was read: pairs when it is a pairing link, else says what it was.
    pub fn scanned(&mut self, text: &str) {
        if self.screen != Screen::Scan {
            return;
        }
        if t5_client::parse_pairing_link(text).is_some() {
            self.stop_scanning();
            self.pair_input = text.trim().to_owned();
            self.pair();
        } else {
            self.failure = Some("That QR code is not a T5 pairing code.".into());
            self.dirty = true;
        }
    }

    /// The camera could not start (no permission, no camera).
    pub fn camera_failed(&mut self, reason: &str) {
        if self.screen == Screen::Scan {
            self.stop_scanning();
            self.failure = Some(reason.to_owned());
        }
    }

    /// The back key; false when the app has nothing to go back to (the system closes it).
    pub fn back(&mut self) -> bool {
        self.dirty = true;
        if self.focus != Focus::None {
            self.focus = Focus::None;
            self.requests.push(Request::HideKeyboard);
            return true;
        }
        if self.screen == Screen::Scan {
            self.stop_scanning();
            return true;
        }
        if self.screen == Screen::Chat && self.plain.open {
            self.plain.open = false;
            self.screen = Screen::Chats;
            return true;
        }
        if matches!(self.screen, Screen::Chats | Screen::Usage | Screen::Settings) {
            self.screen = Screen::Threads;
            return true;
        }
        if self.screen == Screen::Chat {
            self.send(Command::CloseChat);
            self.open_thread = None;
            self.chat = None;
            self.failure = None;
            self.screen = Screen::Threads;
            return true;
        }
        false
    }

    fn field(&mut self) -> Option<&mut String> {
        match self.focus {
            Focus::PairField => Some(&mut self.pair_input),
            Focus::Composer => Some(&mut self.composer),
            Focus::None => None,
        }
    }

    pub fn type_text(&mut self, text: &str) {
        if let Some(field) = self.field() {
            field.push_str(text);
            self.dirty = true;
        }
    }

    pub fn backspace(&mut self) {
        if let Some(field) = self.field() {
            field.pop();
            self.dirty = true;
        }
    }

    pub fn enter(&mut self) {
        match self.focus {
            Focus::PairField => self.pair(),
            Focus::Composer => self.composer.push('\n'),
            Focus::None => {}
        }
        self.dirty = true;
    }

    /// The text of the field that has focus, for the keyboard's text field.
    pub fn focused_text(&self) -> Option<String> {
        match self.focus {
            Focus::PairField => Some(self.pair_input.clone()),
            Focus::Composer => Some(self.composer.clone()),
            Focus::None => None,
        }
    }

    /// The keyboard's text field changed: its whole text replaces the focused field's.
    pub fn set_focused_text(&mut self, text: &str) {
        if let Some(field) = self.field() {
            if field != text {
                *field = text.to_owned();
                self.dirty = true;
            }
        }
    }

    /// The keyboard's action key: sends the message, or pairs.
    pub fn keyboard_action(&mut self) {
        match self.focus {
            Focus::PairField => self.pair(),
            Focus::Composer if self.plain.open => self.send_plain_chat(),
            Focus::Composer => self.send_message(),
            Focus::None => {}
        }
        self.dirty = true;
    }

    /// Clipboard text after [`Request::Paste`]; also used by the field that has focus.
    pub fn paste(&mut self, text: &str) {
        match self.focus {
            Focus::Composer => self.composer.push_str(text),
            _ => {
                self.pair_input = text.trim().to_owned();
                if self.screen == Screen::Pair && t5_client::parse_pairing_link(text).is_some() {
                    self.pair();
                }
            }
        }
        self.dirty = true;
    }

    // Drawing.

    pub fn draw(&mut self, pixmap: &mut Pixmap, insets: Insets) {
        self.hits.clear();
        pixmap.fill(color(self.palette.background));
        let tabs = self.tabs_visible();
        let content = if tabs {
            Insets {
                top: insets.top,
                bottom: insets.bottom + tabs::TAB_BAR_DP * self.dp,
            }
        } else {
            insets
        };
        match self.screen {
            Screen::Pair => self.draw_pair(pixmap, content),
            Screen::Scan => self.draw_scan(pixmap, content),
            Screen::Threads => self.draw_threads(pixmap, content),
            Screen::Chat => self.draw_chat(pixmap, content),
            Screen::Chats => self.draw_plain_chats(pixmap, content),
            Screen::Usage => self.draw_usage(pixmap, content),
            Screen::Settings => self.draw_settings(pixmap, content),
        }
        if tabs {
            self.draw_tab_bar(pixmap, insets);
        }
    }

    fn draw_pair(&mut self, pixmap: &mut Pixmap, insets: Insets) {
        let dp = self.dp;
        let width = pixmap.width() as f32;
        let margin = 24.0 * dp;
        let content = width - 2.0 * margin;
        let p = self.palette;
        let mut y = insets.top + 64.0 * dp;
        self.fonts.draw(
            pixmap,
            "T5 Code",
            margin,
            y + self.fonts.ascent(30.0 * dp),
            30.0 * dp,
            Weight::Medium,
            p.foreground,
        );
        y += 52.0 * dp;
        let intro = "Connect this phone to T5 Code on your computer. On the computer, open Settings, then Connections, and create a pairing link. Copy the link, then paste it here.";
        y = self.paragraph(
            pixmap,
            intro,
            margin,
            y,
            content,
            15.0 * dp,
            p.muted_foreground,
        );
        y += 24.0 * dp;

        let field = Rect::from_xywh(margin, y, content, 48.0 * dp).unwrap();
        let focused = self.focus == Focus::PairField;
        round_rect(pixmap, field, 10.0 * dp, p.card);
        stroke_round_rect(
            pixmap,
            field,
            10.0 * dp,
            if focused { p.ring } else { p.border },
            dp,
        );
        let size = 15.0 * dp;
        let (text, text_color) = if self.pair_input.is_empty() {
            (FIELD_PLACEHOLDER.to_owned(), p.muted_foreground)
        } else {
            (
                self.tail_to_fit(&self.pair_input, size, content - 28.0 * dp),
                p.foreground,
            )
        };
        let baseline = y + 24.0 * dp + self.fonts.ascent(size) / 2.0 - 2.0 * dp;
        let drawn = self.fonts.draw(
            pixmap,
            &text,
            margin + 14.0 * dp,
            baseline,
            size,
            Weight::Regular,
            text_color,
        );
        if focused {
            let caret_x = margin
                + 14.0 * dp
                + if self.pair_input.is_empty() {
                    0.0
                } else {
                    drawn
                };
            fill_rect(
                pixmap,
                caret_x,
                y + 13.0 * dp,
                1.5 * dp,
                22.0 * dp,
                p.foreground,
            );
        }
        self.hits.push((field, Action::FocusPairField));
        y += 64.0 * dp;

        let half = (content - 12.0 * dp) / 2.0;
        self.button(pixmap, margin, y, half, "Paste link", false, Action::Paste);
        let label = if self.busy {
            "Connecting …"
        } else {
            "Connect"
        };
        self.button(
            pixmap,
            margin + half + 12.0 * dp,
            y,
            half,
            label,
            true,
            Action::Connect,
        );
        y += 64.0 * dp;
        self.button(
            pixmap,
            margin,
            y,
            content,
            "Scan QR code",
            false,
            Action::ScanQr,
        );
        y += 64.0 * dp;
        if let Some(failure) = self.failure.clone() {
            self.paragraph(
                pixmap,
                &failure,
                margin,
                y,
                content,
                14.0 * dp,
                p.destructive,
            );
        }
    }

    /// The camera picture, a frame to aim with, and what to scan.
    fn draw_scan(&mut self, pixmap: &mut Pixmap, insets: Insets) {
        let dp = self.dp;
        let p = self.palette;
        let width = pixmap.width() as f32;
        let height = pixmap.height() as f32;
        let top = insets.top + 56.0 * dp;
        let area = height - top - insets.bottom;
        fill_rect(pixmap, 0.0, top, width, area, 0x000000ff);
        if let Some(frame) = &self.preview {
            // The frame scaled to cover the area, centred, nearest pixel.
            let scale = (width / frame.width as f32).max(area / frame.height as f32);
            let (offset_x, offset_y) = (
                (width - frame.width as f32 * scale) / 2.0,
                top + (area - frame.height as f32 * scale) / 2.0,
            );
            let pixmap_width = pixmap.width() as usize;
            let data = pixmap.data_mut();
            for py in top as usize..(top + area) as usize {
                let fy = ((py as f32 - offset_y) / scale) as usize;
                if fy >= frame.height as usize {
                    continue;
                }
                let row = &frame.luma[fy * frame.width as usize..(fy + 1) * frame.width as usize];
                for px in 0..pixmap_width {
                    let fx = ((px as f32 - offset_x) / scale) as usize;
                    if let Some(&grey) = row.get(fx) {
                        let at = (py * pixmap_width + px) * 4;
                        data[at..at + 4].copy_from_slice(&[grey, grey, grey, 255]);
                    }
                }
            }
        }
        // The aiming square.
        let side = width.min(area) * 0.65;
        let (x, y) = ((width - side) / 2.0, top + (area - side) / 2.0);
        let corner = side * 0.18;
        let thick = 4.0 * dp;
        for (cx, cy, dx, dy) in [
            (x, y, 1.0, 1.0),
            (x + side, y, -1.0, 1.0),
            (x, y + side, 1.0, -1.0),
            (x + side, y + side, -1.0, -1.0),
        ] {
            let left = if dx > 0.0 { cx } else { cx - corner };
            let up = if dy > 0.0 { cy } else { cy - thick };
            fill_rect(pixmap, left, up, corner, thick, 0xffffffff);
            let left = if dx > 0.0 { cx } else { cx - thick };
            let up = if dy > 0.0 { cy } else { cy - corner };
            fill_rect(pixmap, left, up, thick, corner, 0xffffffff);
        }
        let hint = self
            .failure
            .clone()
            .unwrap_or_else(|| "Scan the pairing QR code your computer shows.".into());
        let size = 14.0 * dp;
        let text_width = self.fonts.width(&hint, size, Weight::Medium);
        self.fonts.draw(
            pixmap,
            &hint,
            ((width - text_width) / 2.0).max(16.0 * dp),
            y + side + 40.0 * dp,
            size,
            Weight::Medium,
            if self.failure.is_some() {
                p.destructive
            } else {
                0xffffffff
            },
        );
        self.top_bar(pixmap, insets, "Scan QR code", "", true);
    }

    /// The end of `text` that fits `max_width`, so the caret stays visible.
    fn tail_to_fit(&self, text: &str, size: f32, max_width: f32) -> String {
        let chars: Vec<char> = text.chars().collect();
        let mut start = 0;
        while start < chars.len()
            && self.fonts.width(
                &chars[start..].iter().collect::<String>(),
                size,
                Weight::Regular,
            ) > max_width
        {
            start += 1;
        }
        chars[start..].iter().collect()
    }

    #[allow(clippy::too_many_arguments)]
    fn button(
        &mut self,
        pixmap: &mut Pixmap,
        x: f32,
        y: f32,
        width: f32,
        label: &str,
        primary: bool,
        action: Action,
    ) {
        let dp = self.dp;
        let p = self.palette;
        let rect = Rect::from_xywh(x, y, width, 48.0 * dp).unwrap();
        if primary {
            round_rect(pixmap, rect, 10.0 * dp, p.primary);
        } else {
            round_rect(pixmap, rect, 10.0 * dp, p.secondary);
            stroke_round_rect(pixmap, rect, 10.0 * dp, p.border, dp);
        }
        let size = 15.0 * dp;
        let text_width = self.fonts.width(label, size, Weight::Medium);
        self.fonts.draw(
            pixmap,
            label,
            x + (width - text_width) / 2.0,
            y + 24.0 * dp + self.fonts.ascent(size) / 2.0 - 2.0 * dp,
            size,
            Weight::Medium,
            if primary {
                p.primary_foreground
            } else {
                p.secondary_foreground
            },
        );
        self.hits.push((rect, action));
    }

    /// Wrapped text from `y` (its top); returns the y below it.
    #[allow(clippy::too_many_arguments)]
    fn paragraph(
        &mut self,
        pixmap: &mut Pixmap,
        text: &str,
        x: f32,
        y: f32,
        width: f32,
        size: f32,
        color: u32,
    ) -> f32 {
        let line_height = self.fonts.line_height(size) + 2.0 * self.dp;
        let ascent = self.fonts.ascent(size);
        let mut top = y;
        for line in self.fonts.wrap(text, size, Weight::Regular, width) {
            self.fonts
                .draw(pixmap, &line, x, top + ascent, size, Weight::Regular, color);
            top += line_height;
        }
        top
    }

    /// The bar at the top with an optional back button; returns its bottom.
    fn top_bar(
        &mut self,
        pixmap: &mut Pixmap,
        insets: Insets,
        title: &str,
        subtitle: &str,
        back: bool,
    ) -> f32 {
        let dp = self.dp;
        let p = self.palette;
        let width = pixmap.width() as f32;
        let height = 56.0 * dp;
        let top = insets.top;
        fill_rect(pixmap, 0.0, 0.0, width, top + height, p.background);
        fill_rect(pixmap, 0.0, top + height - dp, width, dp, p.border);
        let mut x = 16.0 * dp;
        if back {
            let rect = Rect::from_xywh(0.0, top, 52.0 * dp, height).unwrap();
            // A chevron, drawn: "‹" is too small in DM Sans.
            let mut path = PathBuilder::new();
            let (cx, cy) = (22.0 * dp, top + height / 2.0);
            path.move_to(cx + 5.0 * dp, cy - 8.0 * dp);
            path.line_to(cx - 3.0 * dp, cy);
            path.line_to(cx + 5.0 * dp, cy + 8.0 * dp);
            if let Some(path) = path.finish() {
                let mut paint = Paint::default();
                paint.set_color(color(p.foreground));
                paint.anti_alias = true;
                let stroke = tiny_skia::Stroke {
                    width: 2.2 * dp,
                    line_cap: tiny_skia::LineCap::Round,
                    line_join: tiny_skia::LineJoin::Round,
                    ..Default::default()
                };
                pixmap.stroke_path(&path, &paint, &stroke, Transform::identity(), None);
            }
            self.hits.push((rect, Action::Back));
            x = 48.0 * dp;
        }
        let size = 17.0 * dp;
        let right = 16.0 * dp;
        let subtitle_width = if subtitle.is_empty() {
            0.0
        } else {
            self.fonts.width(subtitle, 12.0 * dp, Weight::Regular) + 12.0 * dp
        };
        let title = self.fonts.ellipsize(
            title,
            size,
            Weight::Medium,
            width - x - right - subtitle_width,
        );
        self.fonts.draw(
            pixmap,
            &title,
            x,
            top + height / 2.0 + self.fonts.ascent(size) / 2.0 - 2.0 * dp,
            size,
            Weight::Medium,
            p.foreground,
        );
        if !subtitle.is_empty() {
            let small = 12.0 * dp;
            self.fonts.draw(
                pixmap,
                subtitle,
                width - right - subtitle_width + 12.0 * dp,
                top + height / 2.0 + self.fonts.ascent(small) / 2.0 - 2.0 * dp,
                small,
                Weight::Regular,
                p.muted_foreground,
            );
        }
        top + height
    }

    fn markdown_blocks(&mut self, id: &str, text: &str) -> std::rc::Rc<Vec<Block>> {
        if let Some((length, blocks)) = self.markdown.get(id)
            && *length == text.len()
        {
            return blocks.clone();
        }
        let blocks = std::rc::Rc::new(t5_client::markdown::parse(text));
        self.markdown
            .insert(id.to_owned(), (text.len(), blocks.clone()));
        blocks
    }

    /// Breaks styled spans into lines of runs no wider than `max_width`.
    fn wrap_spans(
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
            let run_color = if span.link.is_some() {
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
                for word in part.split_inclusive(' ') {
                    let word_width = self.fonts.width(word, run_size, weight);
                    if width + word_width > max_width && width > 0.0 {
                        lines.push(Vec::new());
                        width = 0.0;
                    }
                    let line = lines.last_mut().expect("a line");
                    match line.last_mut() {
                        Some(last)
                            if last.weight == weight
                                && last.color == run_color
                                && last.underline == span.link.is_some()
                                && last.strike == span.strike =>
                        {
                            last.text.push_str(word)
                        }
                        _ => line.push(Run {
                            text: word.to_owned(),
                            weight,
                            color: run_color,
                            underline: span.link.is_some(),
                            strike: span.strike,
                        }),
                    }
                    width += word_width;
                }
            }
        }
        lines
    }

    fn layout_markdown(&self, blocks: &[Block], width: f32) -> Vec<Piece> {
        let dp = self.dp;
        let p = self.palette;
        let body = 15.0 * dp;
        let mut pieces = Vec::new();
        let text_piece = |runs: Vec<Run>, size: f32, indent: f32| Piece {
            height: self.fonts.line_height(size) + 2.0 * dp,
            indent,
            size,
            runs,
            shaded: false,
            quote: false,
            rule: false,
            band: None,
        };
        let gap = |height: f32| Piece {
            height,
            indent: 0.0,
            size: body,
            runs: Vec::new(),
            shaded: false,
            quote: false,
            rule: false,
            band: None,
        };
        for (index, block) in blocks.iter().enumerate() {
            if index > 0 {
                let list_after_list = matches!(block, Block::ListItem { .. })
                    && matches!(blocks[index - 1], Block::ListItem { .. });
                pieces.push(gap(if list_after_list { 2.0 * dp } else { 10.0 * dp }));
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
                        _ => 16.0,
                    } * dp;
                    for runs in self.wrap_spans(spans, size, width, Weight::Bold, p.foreground) {
                        pieces.push(text_piece(runs, size, 0.0));
                    }
                }
                Block::ListItem {
                    marker,
                    depth,
                    spans,
                } => {
                    let indent = (*depth as f32 * 18.0 + 20.0) * dp;
                    let mut lines =
                        self.wrap_spans(spans, body, width - indent, Weight::Regular, p.foreground);
                    if lines.is_empty() {
                        lines.push(Vec::new());
                    }
                    for (line_index, runs) in lines.into_iter().enumerate() {
                        let mut piece = text_piece(runs, body, indent);
                        if line_index == 0 {
                            // The marker hangs left of the text.
                            let marker_width = self.fonts.width(marker, body, Weight::Regular);
                            piece.runs.insert(
                                0,
                                Run {
                                    text: marker.clone(),
                                    weight: Weight::Regular,
                                    color: p.muted_foreground,
                                    underline: false,
                                    strike: false,
                                },
                            );
                            piece.indent = indent - marker_width - 6.0 * dp;
                            // Keep the text where it would be without the marker.
                            piece.runs[0].text.push(' ');
                        }
                        pieces.push(piece);
                    }
                }
                Block::Quote(spans) => {
                    for runs in self.wrap_spans(
                        spans,
                        body,
                        width - 16.0 * dp,
                        Weight::Regular,
                        p.muted_foreground,
                    ) {
                        let mut piece = text_piece(runs, body, 14.0 * dp);
                        piece.quote = true;
                        pieces.push(piece);
                    }
                }
                Block::Code { text, .. } => {
                    let size = 13.0 * dp;
                    pieces.push(Piece {
                        shaded: true,
                        ..gap(8.0 * dp)
                    });
                    for line in text.split('\n') {
                        // Long code lines wrap at the band's edge.
                        for wrapped in self.fonts.wrap(line, size, Weight::Mono, width - 24.0 * dp)
                        {
                            let mut piece = text_piece(
                                vec![Run {
                                    text: wrapped,
                                    weight: Weight::Mono,
                                    color: p.foreground,
                                    underline: false,
                                    strike: false,
                                }],
                                size,
                                12.0 * dp,
                            );
                            piece.shaded = true;
                            pieces.push(piece);
                        }
                    }
                    pieces.push(Piece {
                        shaded: true,
                        ..gap(8.0 * dp)
                    });
                }
                Block::Rule => pieces.push(Piece {
                    rule: true,
                    ..gap(12.0 * dp)
                }),
                Block::Table(rows) => {
                    for (row_index, row) in rows.iter().enumerate() {
                        let mut spans = Vec::new();
                        for (cell_index, cell) in row.iter().enumerate() {
                            if cell_index > 0 {
                                spans.push(Span {
                                    text: "  │  ".into(),
                                    ..Span::default()
                                });
                            }
                            spans.extend(cell.iter().cloned().map(|span| Span {
                                bold: span.bold || row_index == 0,
                                ..span
                            }));
                        }
                        for runs in
                            self.wrap_spans(&spans, 14.0 * dp, width, Weight::Regular, p.foreground)
                        {
                            pieces.push(text_piece(runs, 14.0 * dp, 0.0));
                        }
                    }
                }
            }
        }
        pieces
    }

    /// A tool row: what ran and its state, then output, a plan or a diff.
    fn layout_tool(&self, tool: &t5_client::ToolCall, width: f32) -> Vec<Piece> {
        use t5_client::{DiffLine, ToolKind};
        let dp = self.dp;
        let p = self.palette;
        let size = 14.0 * dp;
        let mono = 12.0 * dp;
        let run = |text: String, weight: Weight, color: u32| Run {
            text,
            weight,
            color,
            underline: false,
            strike: false,
        };
        let line = |runs: Vec<Run>, size: f32| Piece {
            height: self.fonts.line_height(size) + 4.0 * dp,
            indent: 0.0,
            size,
            runs,
            shaded: false,
            quote: false,
            rule: false,
            band: None,
        };
        let failed = tool.status == "failed" || tool.status == "declined";
        let running = tool.status == "inProgress" || tool.status == "in_progress";
        let mut header = Vec::new();
        let mark = if failed {
            ("✕ ", p.destructive)
        } else if running {
            ("◌ ", p.muted_foreground)
        } else {
            ("✓ ", p.muted_foreground)
        };
        if tool.kind != ToolKind::Notice {
            header.push(run(mark.0.into(), Weight::Regular, mark.1));
        }
        if !tool.title.is_empty() {
            header.push(run(
                format!("{} ", tool.title),
                Weight::Medium,
                p.muted_foreground,
            ));
        }
        let detail_color = if tool.kind == ToolKind::Notice && tool.title == "Error" {
            p.destructive
        } else {
            p.foreground
        };
        let used: f32 = header
            .iter()
            .map(|r| self.fonts.width(&r.text, size, r.weight))
            .sum();
        let mut stats = Vec::new();
        if tool.kind == ToolKind::FileChange {
            stats.push(run(
                format!(" +{}", tool.additions),
                Weight::Regular,
                p.success,
            ));
            stats.push(run(
                format!(" −{}", tool.deletions),
                Weight::Regular,
                p.destructive,
            ));
        }
        let stats_width: f32 = stats
            .iter()
            .map(|r| self.fonts.width(&r.text, size, r.weight))
            .sum();
        let detail_weight = if tool.kind == ToolKind::Command {
            Weight::Mono
        } else {
            Weight::Regular
        };
        let mut pieces = Vec::new();
        if tool.kind == ToolKind::Notice {
            // Notices wrap; everything else stays on one line.
            for (index, text) in self
                .fonts
                .wrap(&tool.detail, size, Weight::Regular, width - used)
                .into_iter()
                .enumerate()
            {
                let mut runs = if index == 0 {
                    std::mem::take(&mut header)
                } else {
                    Vec::new()
                };
                runs.push(run(text, Weight::Regular, detail_color));
                pieces.push(line(runs, size));
            }
        } else {
            let detail = self.fonts.ellipsize(
                tool.detail.lines().next().unwrap_or_default(),
                size,
                detail_weight,
                (width - used - stats_width).max(0.0),
            );
            header.push(run(detail, detail_weight, detail_color));
            header.extend(stats);
            pieces.push(line(header, size));
        }
        let block = |text: &str, color: u32, band: Option<u32>, pieces: &mut Vec<Piece>| {
            for wrapped in self.fonts.wrap(text, mono, Weight::Mono, width - 24.0 * dp) {
                let mut piece = line(vec![run(wrapped, Weight::Mono, color)], mono);
                piece.height = self.fonts.line_height(mono) + 2.0 * dp;
                piece.indent = 12.0 * dp;
                piece.shaded = band.is_none();
                piece.band = band;
                pieces.push(piece);
            }
        };
        match tool.kind {
            ToolKind::Command if !tool.output.is_empty() => {
                for text in tool.output.lines() {
                    block(text, p.muted_foreground, None, &mut pieces);
                }
            }
            ToolKind::Todo => {
                for text in tool.output.lines() {
                    pieces.push(line(
                        vec![run(text.to_owned(), Weight::Regular, p.foreground)],
                        size,
                    ));
                }
            }
            ToolKind::FileChange => {
                // The phone shows the first lines of the diff.
                for diff in tool.diff.iter().take(40) {
                    match diff {
                        DiffLine::Hunk(text) => block(text, p.info, Some(p.muted), &mut pieces),
                        DiffLine::Added(text) => block(
                            &format!("+ {text}"),
                            p.foreground,
                            Some((p.success & 0xffffff00) | 0x33),
                            &mut pieces,
                        ),
                        DiffLine::Removed(text) => block(
                            &format!("- {text}"),
                            p.foreground,
                            Some((p.destructive & 0xffffff00) | 0x33),
                            &mut pieces,
                        ),
                        DiffLine::Context(text) => block(
                            &format!("  {text}"),
                            p.muted_foreground,
                            Some(p.muted),
                            &mut pieces,
                        ),
                    }
                }
                if tool.diff.len() > 40 {
                    pieces.push(line(
                        vec![run(
                            format!("… {} more lines", tool.diff.len() - 40),
                            Weight::Regular,
                            p.muted_foreground,
                        )],
                        mono,
                    ));
                }
            }
            _ => {}
        }
        pieces
    }

    fn draw_piece(&mut self, pixmap: &mut Pixmap, piece: &Piece, x: f32, top: f32, width: f32) {
        let dp = self.dp;
        let p = self.palette;
        if piece.shaded {
            fill_rect(pixmap, x, top, width, piece.height, p.muted);
        }
        if let Some(band) = piece.band {
            fill_rect(pixmap, x, top, width, piece.height, band);
        }
        if piece.rule {
            fill_rect(pixmap, x, top + piece.height / 2.0, width, dp, p.border);
        }
        if piece.quote {
            fill_rect(pixmap, x, top, 3.0 * dp, piece.height, p.border);
        }
        let baseline = top + self.fonts.ascent(piece.size) + dp;
        let mut pen = x + piece.indent;
        for run in &piece.runs {
            let size = if run.weight == Weight::Mono && !piece.shaded {
                piece.size * 0.9
            } else {
                piece.size
            };
            let drawn = self.fonts.draw(
                pixmap, &run.text, pen, baseline, size, run.weight, run.color,
            );
            if run.underline {
                fill_rect(pixmap, pen, baseline + 2.0 * dp, drawn, dp, run.color);
            }
            if run.strike {
                fill_rect(
                    pixmap,
                    pen,
                    baseline - piece.size * 0.3,
                    drawn,
                    dp,
                    run.color,
                );
            }
            pen += drawn;
        }
    }

    fn host_text(&self) -> String {
        let Some(host) = self.host else {
            return String::new();
        };
        let percent = |value: f32| format!("{:.0}%", (value * 100.0).clamp(0.0, 100.0));
        let mut parts = Vec::new();
        if let Some(cpu) = host.cpu {
            parts.push(format!("CPU {}", percent(cpu)));
        }
        parts.push(format!("RAM {}", percent(host.ram)));
        if let Some(gpu) = host.gpu {
            parts.push(format!("GPU {}", percent(gpu)));
        }
        parts.join(" · ")
    }

    fn draw_threads(&mut self, pixmap: &mut Pixmap, insets: Insets) {
        let dp = self.dp;
        let p = self.palette;
        let width = pixmap.width() as f32;
        let height = pixmap.height() as f32;
        let bar_height = insets.top + 56.0 * dp;
        let view_top = bar_height;
        let view_bottom = height - insets.bottom;

        // Rows: (height, kind)
        enum Row {
            Status(String),
            Project(String, String),
            Thread(t5_client::ThreadSummary),
        }
        let mut rows = Vec::new();
        if !self.status.is_empty() {
            rows.push(Row::Status(self.status.clone()));
        }
        let mut projects: Vec<(String, String)> = self
            .shell
            .projects
            .iter()
            .filter(|project| !project.archived)
            .map(|project| (project.id.clone(), project.title.clone()))
            .collect();
        let known: std::collections::HashSet<&str> =
            projects.iter().map(|(id, _)| id.as_str()).collect();
        if self
            .shell
            .threads
            .iter()
            .any(|thread| !thread.archived && !known.contains(thread.project_id.as_str()))
        {
            projects.push((String::new(), "Other".into()));
        }
        let known: std::collections::HashSet<String> = self
            .shell
            .projects
            .iter()
            .map(|project| project.id.clone())
            .collect();
        for (project_id, title) in projects {
            let threads: Vec<_> = self
                .shell
                .threads
                .iter()
                .filter(|thread| {
                    !thread.archived
                        && if project_id.is_empty() {
                            !known.contains(&thread.project_id)
                        } else {
                            thread.project_id == project_id
                        }
                })
                .cloned()
                .collect();
            if threads.is_empty() && project_id.is_empty() {
                continue;
            }
            rows.push(Row::Project(project_id, title));
            rows.extend(threads.into_iter().map(Row::Thread));
        }
        if self.shell.threads.is_empty() && self.status.is_empty() {
            rows.push(Row::Status(
                "No projects yet. Add one on your computer.".into(),
            ));
        }

        let row_height = |row: &Row| match row {
            Row::Status(_) => 48.0 * dp,
            Row::Project(..) => 40.0 * dp,
            Row::Thread(_) => 56.0 * dp,
        };
        let total: f32 = rows.iter().map(row_height).sum::<f32>() + 8.0 * dp;
        self.threads_scroll.max = (total - (view_bottom - view_top)).max(0.0);
        self.threads_scroll.clamp();
        let now = now_seconds();
        let mut y = view_top - self.threads_scroll.offset;
        let margin = 16.0 * dp;
        for row in rows {
            let h = row_height(&row);
            if y + h >= view_top && y <= view_bottom {
                match row {
                    Row::Status(text) => {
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
                            y + 28.0 * dp,
                            size,
                            Weight::Regular,
                            p.muted_foreground,
                        );
                    }
                    Row::Project(project_id, title) => {
                        let size = 13.0 * dp;
                        // "New" on the right starts a thread in this project.
                        let new_width = if project_id.is_empty() {
                            0.0
                        } else {
                            let label = "+ New";
                            let label_width = self.fonts.width(label, size, Weight::Medium);
                            let x = width - margin - label_width;
                            self.fonts.draw(
                                pixmap,
                                label,
                                x,
                                y + 28.0 * dp,
                                size,
                                Weight::Medium,
                                p.primary,
                            );
                            let rect = Rect::from_xywh(
                                x - 12.0 * dp,
                                y,
                                label_width + 12.0 * dp + margin,
                                h,
                            )
                            .unwrap();
                            self.hits
                                .push((rect, Action::NewThread(project_id.clone())));
                            label_width + 16.0 * dp
                        };
                        let title = self.fonts.ellipsize(
                            &title,
                            size,
                            Weight::Medium,
                            width - 2.0 * margin - new_width,
                        );
                        self.fonts.draw(
                            pixmap,
                            &title,
                            margin,
                            y + 28.0 * dp,
                            size,
                            Weight::Medium,
                            p.muted_foreground,
                        );
                    }
                    Row::Thread(thread) => {
                        let rect = Rect::from_xywh(
                            8.0 * dp,
                            y + 2.0 * dp,
                            width - 16.0 * dp,
                            h - 4.0 * dp,
                        )
                        .unwrap();
                        let running = thread.status != "idle";
                        let size = 15.0 * dp;
                        let small = 13.0 * dp;
                        let time = relative_time(&thread.updated_at, now);
                        let time_width = self.fonts.width(&time, small, Weight::Regular);
                        let mut x = margin + 8.0 * dp;
                        if running {
                            circle(pixmap, x + 4.0 * dp, y + h / 2.0, 4.0 * dp, p.primary);
                            x += 16.0 * dp;
                        }
                        let title = if thread.title.is_empty() {
                            "New thread"
                        } else {
                            thread.title.as_str()
                        };
                        let title = self.fonts.ellipsize(
                            title,
                            size,
                            Weight::Regular,
                            width - x - margin - time_width - 20.0 * dp,
                        );
                        let baseline = y + h / 2.0 + self.fonts.ascent(size) / 2.0 - 2.0 * dp;
                        self.fonts.draw(
                            pixmap,
                            &title,
                            x,
                            baseline,
                            size,
                            Weight::Regular,
                            p.foreground,
                        );
                        self.fonts.draw(
                            pixmap,
                            &time,
                            width - margin - 8.0 * dp - time_width,
                            baseline,
                            small,
                            Weight::Regular,
                            p.muted_foreground,
                        );
                        self.hits
                            .push((rect, Action::OpenThread(thread.id.clone())));
                    }
                }
            }
            y += h;
        }
        // The bar last, over rows scrolled under it; its hits stay on top (checked last-first).
        let host = self.host_text();
        self.top_bar(pixmap, insets, "Threads", &host, false);
        fill_rect(
            pixmap,
            0.0,
            view_bottom,
            width,
            height - view_bottom,
            p.background,
        );
    }

    fn draw_chat(&mut self, pixmap: &mut Pixmap, insets: Insets) {
        let dp = self.dp;
        let p = self.palette;
        let width = pixmap.width() as f32;
        let height = pixmap.height() as f32;
        let summary = self
            .open_thread
            .as_ref()
            .and_then(|id| self.shell.threads.iter().find(|thread| &thread.id == id))
            .cloned();
        let plain_view = self.plain.open.then(|| self.plain.chat_view());
        let running = if plain_view.is_some() {
            self.plain.answering()
        } else {
            summary
                .as_ref()
                .is_some_and(|thread| thread.status != "idle")
        };
        let title = plain_view
            .as_ref()
            .map(|(chat, _)| chat.title.clone())
            .unwrap_or_else(|| {
                self.chat
                    .as_ref()
                    .map(|chat| chat.title.clone())
                    .filter(|title| !title.is_empty())
                    .or_else(|| summary.as_ref().map(|thread| thread.title.clone()))
                    .unwrap_or_else(|| {
                        if self.open_thread.is_none() {
                            "New thread".into()
                        } else {
                            "Chat".into()
                        }
                    })
            });

        // Composer first, to know how much room the messages have.
        let margin = 12.0 * dp;
        let size = 15.0 * dp;
        let line_height = self.fonts.line_height(size) + 2.0 * dp;
        let button = 40.0 * dp;
        let text_width = width - 2.0 * margin - button - 36.0 * dp;
        let mut lines = if self.composer.is_empty() {
            vec![String::new()]
        } else {
            self.fonts
                .wrap(&self.composer, size, Weight::Regular, text_width)
        };
        let visible_lines = lines.len().min(5);
        lines.drain(..lines.len() - visible_lines);
        let composer_height = (visible_lines as f32 * line_height + 24.0 * dp).max(52.0 * dp);
        let composer_top = height - insets.bottom - composer_height - 10.0 * dp;
        let failure_height = if self.failure.is_some() {
            28.0 * dp
        } else {
            0.0
        };
        let view_top = insets.top + 56.0 * dp;
        let view_bottom = composer_top - 8.0 * dp - failure_height;

        // Messages: the user's as plain text in a bubble, answers as Markdown.
        let content_width = width - 32.0 * dp;
        enum Laid {
            User(Vec<String>),
            Answer(Vec<Piece>),
        }
        let mut blocks: Vec<(Laid, f32)> = Vec::new();
        let shown = match &plain_view {
            Some((chat, _)) => Some(chat.clone()),
            None => self.chat.clone(),
        };
        if let Some(chat) = shown.filter(|chat| chat.loaded) {
            for message in &chat.messages {
                let text = if message.text.is_empty() && message.streaming {
                    "…"
                } else {
                    message.text.as_str()
                };
                if let Some(tool) = &message.tool {
                    let pieces = self.layout_tool(tool, content_width);
                    let height = pieces.iter().map(|piece| piece.height).sum();
                    blocks.push((Laid::Answer(pieces), height));
                } else if message.role == "user" {
                    let lines = self.fonts.wrap(
                        text,
                        size,
                        Weight::Regular,
                        content_width * 0.8 - 24.0 * dp,
                    );
                    let height = lines.len() as f32 * line_height + 20.0 * dp;
                    blocks.push((Laid::User(lines), height));
                } else {
                    let parsed = self.markdown_blocks(&message.id, text);
                    let pieces = self.layout_markdown(&parsed, content_width);
                    let height = pieces.iter().map(|piece| piece.height).sum();
                    blocks.push((Laid::Answer(pieces), height));
                }
            }
        }
        let gap = 16.0 * dp;
        let total: f32 = blocks.iter().map(|(_, h)| h + gap).sum::<f32>() + 16.0 * dp;
        let view_height = view_bottom - view_top;
        self.chat_scroll.max = (total - view_height).max(0.0);
        if self.chat_scroll.stick_to_bottom {
            self.chat_scroll.offset = self.chat_scroll.max;
        }
        self.chat_scroll.clamp();
        let ascent = self.fonts.ascent(size);
        let mut y = view_top + 16.0 * dp - self.chat_scroll.offset + (view_height - total).max(0.0);
        let empty_text = if plain_view.is_some() {
            blocks.is_empty().then_some("Write the first message.")
        } else if self.open_thread.is_none() {
            Some("Write the first message.")
        } else if self.chat.as_ref().is_none_or(|chat| !chat.loaded) {
            Some("Loading the chat …")
        } else if blocks.is_empty() {
            Some("No messages yet.")
        } else {
            None
        };
        if let Some(text) = empty_text {
            let text_width = self.fonts.width(text, 14.0 * dp, Weight::Regular);
            self.fonts.draw(
                pixmap,
                text,
                (width - text_width) / 2.0,
                view_top + view_height / 2.0,
                14.0 * dp,
                Weight::Regular,
                p.muted_foreground,
            );
        }
        for (laid, block_height) in blocks {
            if y + block_height >= view_top && y <= view_bottom {
                match laid {
                    Laid::User(lines) => {
                        let line_width = lines
                            .iter()
                            .map(|line| self.fonts.width(line, size, Weight::Regular))
                            .fold(0.0, f32::max);
                        let bubble_width = line_width + 24.0 * dp;
                        let x = width - 16.0 * dp - bubble_width;
                        let rect = Rect::from_xywh(x, y, bubble_width, block_height).unwrap();
                        round_rect(pixmap, rect, 16.0 * dp, p.secondary);
                        let mut top = y + 10.0 * dp;
                        for line in &lines {
                            self.fonts.draw(
                                pixmap,
                                line,
                                x + 12.0 * dp,
                                top + ascent,
                                size,
                                Weight::Regular,
                                p.secondary_foreground,
                            );
                            top += line_height;
                        }
                    }
                    Laid::Answer(pieces) => {
                        let mut top = y;
                        for piece in &pieces {
                            if top + piece.height >= view_top && top <= view_bottom {
                                self.draw_piece(pixmap, piece, 16.0 * dp, top, content_width);
                            }
                            top += piece.height;
                        }
                    }
                }
            }
            y += block_height + gap;
        }

        // Cover what scrolled under the composer area, then draw it.
        fill_rect(
            pixmap,
            0.0,
            view_bottom,
            width,
            height - view_bottom,
            p.background,
        );
        if let Some(failure) = self.failure.clone() {
            let small = 13.0 * dp;
            let failure = self
                .fonts
                .ellipsize(&failure, small, Weight::Regular, width - 32.0 * dp);
            self.fonts.draw(
                pixmap,
                &failure,
                16.0 * dp,
                view_bottom + 18.0 * dp,
                small,
                Weight::Regular,
                p.destructive,
            );
        }
        let field =
            Rect::from_xywh(margin, composer_top, width - 2.0 * margin, composer_height).unwrap();
        round_rect(pixmap, field, 22.0 * dp, p.card);
        let focused = self.focus == Focus::Composer;
        stroke_round_rect(
            pixmap,
            field,
            22.0 * dp,
            if focused { p.ring } else { p.border },
            dp,
        );
        self.hits.push((field, Action::FocusComposer));
        let mut top = composer_top + 12.0 * dp;
        if self.composer.is_empty() {
            self.fonts.draw(
                pixmap,
                if self.plain.open {
                    "Message"
                } else {
                    "Message T5 Code"
                },
                margin + 18.0 * dp,
                top + ascent,
                size,
                Weight::Regular,
                p.muted_foreground,
            );
            if focused {
                fill_rect(
                    pixmap,
                    margin + 18.0 * dp,
                    top + 2.0 * dp,
                    1.5 * dp,
                    line_height - 4.0 * dp,
                    p.foreground,
                );
            }
        } else {
            let count = lines.len();
            for (index, line) in lines.iter().enumerate() {
                let drawn = self.fonts.draw(
                    pixmap,
                    line,
                    margin + 18.0 * dp,
                    top + ascent,
                    size,
                    Weight::Regular,
                    p.foreground,
                );
                if focused && index + 1 == count {
                    fill_rect(
                        pixmap,
                        margin + 18.0 * dp + drawn + dp,
                        top + 2.0 * dp,
                        1.5 * dp,
                        line_height - 4.0 * dp,
                        p.foreground,
                    );
                }
                top += line_height;
            }
        }
        let stop = running && self.composer.trim().is_empty();
        let button_x = width - margin - button - 6.0 * dp;
        let button_y = composer_top + composer_height - button - 6.0 * dp;
        let can_send = !self.composer.trim().is_empty();
        circle(
            pixmap,
            button_x + button / 2.0,
            button_y + button / 2.0,
            button / 2.0,
            if stop || can_send { p.primary } else { p.muted },
        );
        let (cx, cy) = (button_x + button / 2.0, button_y + button / 2.0);
        let icon = if stop || can_send {
            p.primary_foreground
        } else {
            p.muted_foreground
        };
        if stop {
            let side = 12.0 * dp;
            round_rect(
                pixmap,
                Rect::from_xywh(cx - side / 2.0, cy - side / 2.0, side, side).unwrap(),
                2.0 * dp,
                icon,
            );
        } else {
            let mut path = PathBuilder::new();
            path.move_to(cx, cy + 8.0 * dp);
            path.line_to(cx, cy - 8.0 * dp);
            path.move_to(cx - 6.5 * dp, cy - 1.5 * dp);
            path.line_to(cx, cy - 8.0 * dp);
            path.line_to(cx + 6.5 * dp, cy - 1.5 * dp);
            if let Some(path) = path.finish() {
                let mut paint = Paint::default();
                paint.set_color(color(icon));
                paint.anti_alias = true;
                let stroke = tiny_skia::Stroke {
                    width: 2.2 * dp,
                    line_cap: tiny_skia::LineCap::Round,
                    line_join: tiny_skia::LineJoin::Round,
                    ..Default::default()
                };
                pixmap.stroke_path(&path, &paint, &stroke, Transform::identity(), None);
            }
        }
        let button_rect = Rect::from_xywh(
            button_x - 6.0 * dp,
            button_y - 6.0 * dp,
            button + 12.0 * dp,
            button + 12.0 * dp,
        )
        .unwrap();
        self.hits
            .push((button_rect, if stop { Action::Stop } else { Action::Send }));

        let subtitle = match &plain_view {
            Some((_, subtitle)) => subtitle.clone(),
            None if running => "Working …".to_owned(),
            None => String::new(),
        };
        self.top_bar(pixmap, insets, &title, &subtitle, true);
    }
}

pub fn color(rgba: u32) -> Color {
    let [r, g, b, a] = rgba.to_be_bytes();
    Color::from_rgba8(r, g, b, a)
}

fn paint(rgba: u32) -> Paint<'static> {
    let mut paint = Paint::default();
    paint.set_color(color(rgba));
    paint.anti_alias = true;
    paint
}

fn fill_rect(pixmap: &mut Pixmap, x: f32, y: f32, width: f32, height: f32, rgba: u32) {
    if let Some(rect) = Rect::from_xywh(x, y, width, height) {
        let mut paint = paint(rgba);
        paint.anti_alias = false;
        pixmap.fill_rect(rect, &paint, Transform::identity(), None);
    }
}

fn round_rect_path(rect: Rect, radius: f32) -> Option<tiny_skia::Path> {
    let r = radius.min(rect.width() / 2.0).min(rect.height() / 2.0);
    let (l, t, rt, b) = (rect.left(), rect.top(), rect.right(), rect.bottom());
    let mut path = PathBuilder::new();
    path.move_to(l + r, t);
    path.line_to(rt - r, t);
    path.quad_to(rt, t, rt, t + r);
    path.line_to(rt, b - r);
    path.quad_to(rt, b, rt - r, b);
    path.line_to(l + r, b);
    path.quad_to(l, b, l, b - r);
    path.line_to(l, t + r);
    path.quad_to(l, t, l + r, t);
    path.close();
    path.finish()
}

fn round_rect(pixmap: &mut Pixmap, rect: Rect, radius: f32, rgba: u32) {
    if let Some(path) = round_rect_path(rect, radius) {
        pixmap.fill_path(
            &path,
            &paint(rgba),
            FillRule::Winding,
            Transform::identity(),
            None,
        );
    }
}

fn stroke_round_rect(pixmap: &mut Pixmap, rect: Rect, radius: f32, rgba: u32, width: f32) {
    let inset = width / 2.0;
    let Some(rect) = Rect::from_ltrb(
        rect.left() + inset,
        rect.top() + inset,
        rect.right() - inset,
        rect.bottom() - inset,
    ) else {
        return;
    };
    if let Some(path) = round_rect_path(rect, radius) {
        let stroke = tiny_skia::Stroke {
            width,
            ..Default::default()
        };
        pixmap.stroke_path(&path, &paint(rgba), &stroke, Transform::identity(), None);
    }
}

fn circle(pixmap: &mut Pixmap, x: f32, y: f32, radius: f32, rgba: u32) {
    if let Some(path) = PathBuilder::from_circle(x, y, radius) {
        pixmap.fill_path(
            &path,
            &paint(rgba),
            FillRule::Winding,
            Transform::identity(),
            None,
        );
    }
}

fn now_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_secs() as i64)
}

/// Seconds since 1970 for `YYYY-MM-DDTHH:MM:SS…Z`.
fn parse_iso(text: &str) -> Option<i64> {
    let number = |range: std::ops::Range<usize>| text.get(range)?.parse::<i64>().ok();
    let (year, month, day) = (number(0..4)?, number(5..7)?, number(8..10)?);
    let (hour, minute, second) = (number(11..13)?, number(14..16)?, number(17..19)?);
    // Days from civil (Howard Hinnant).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hour * 3600 + minute * 60 + second)
}

/// "now", "5m", "3h", "2d", "4w" as in the web sidebar.
fn relative_time(iso: &str, now: i64) -> String {
    let Some(then) = parse_iso(iso) else {
        return String::new();
    };
    let seconds = (now - then).max(0);
    match seconds {
        0..60 => "now".into(),
        60..3600 => format!("{}m", seconds / 60),
        3600..86_400 => format!("{}h", seconds / 3600),
        86_400..604_800 => format!("{}d", seconds / 86_400),
        _ => format!("{}w", seconds / 604_800),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times() {
        assert_eq!(parse_iso("1970-01-02T00:00:01.000Z"), Some(86_401));
        assert_eq!(parse_iso("2000-03-01T00:00:00Z"), Some(951_868_800));
        let now = parse_iso("2026-12-10T12:00:00Z").unwrap();
        assert_eq!(relative_time("2026-12-10T11:58:00.000Z", now), "2m");
        assert_eq!(relative_time("2026-12-08T12:00:00.000Z", now), "2d");
        assert_eq!(relative_time("garbage", now), "");
    }
}
