//! The app without the platform: screens (pairing, threads, chat), layout, drawing and input.
//! The Android glue (`android.rs`) feeds it touches and keys and shows its frames; tests draw it
//! on the desktop.

use std::path::PathBuf;
use std::rc::Rc;

use crate::i18n::t;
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
    /// Let the user choose files, each handed to [`App::picked_file`].
    PickFiles,
    /// Read the clipboard and call [`App::paste`].
    Paste,
    /// Ask for the camera if needed, then send frames to [`App::camera_frame`].
    StartCamera,
    StopCamera,
    /// Light or dark status and navigation bar icons, to match the app's background.
    SystemBars { dark: bool },
    /// Notify about questions while the app is closed; asks for the permission if needed.
    StartWatch,
    StopWatch,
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
    /// Ends the open thread's background work.
    StopBackground,
    SignOut,
    /// Opens a plain chat; None starts a new one.
    OpenPlainChat(Option<String>),
    PickPlainModel(String),
    DeletePlainChat(String),
    Tab(Screen),
    RefreshUsage,
    ToggleNotifications,
    PickAppearance(tabs::AppearanceChoice),
    PickLanguage(crate::i18n::Language),
    /// Shows a file the agent touched, by its path in the thread's folder.
    OpenFile(String),
    /// A message's picture full screen: attachment id, name.
    OpenPicture(String, String),
    /// Folds or unfolds a turn's work, by the id of the turn's first message.
    ToggleWork(String),
    /// Opens an entry of the folder the file view shows.
    OpenEntry(String),
    /// Shows or hides the threads that are done (the Settled section).
    ToggleSettled,
    /// Folds or unfolds a project in the thread list.
    FoldProject(String),
    /// Show one provider's models in the model sheet.
    PickModelGroup(String),
    OpenSheet(sheets::Sheet),
    CloseSheet,
    /// Swallows a tap (on a sheet, off its rows).
    None,
    /// A model selection (`{instanceId, model}`) for the open or new thread.
    PickModel(serde_json::Value),
    PickReasoning(String),
    SetAccess(String),
    SetPlan(bool),
    /// Settles a thread (true) or moves it back to the active ones.
    Settle(String, bool),
    ToggleProject(String),
    ShowAllProjects,
    /// Opens a new-thread prompt that was not sent, by its sync key.
    OpenDraft(String),
    /// Opens the phone's file picker for the prompt.
    Attach,
    /// Takes a file off the prompt, by its number.
    Detach(u64),
    /// Makes the open plain chat temporary, or keeps it.
    ToggleTemporary,
    /// Picks a choice of the open question, by its place.
    PickChoice(usize),
    AdvanceQuestion,
    PreviousQuestion,
    DismissQuestion,
    FoldQuestion,
}

enum Background {
    Paired(Result<Session, String>),
    /// A picture for the file view: its path, then the decoded picture or why not.
    File(String, Result<Pixmap, String>),
    /// A provider logo from the web: its address, then the picture when it could be read.
    Logo(String, Option<Pixmap>),
    /// A picture of the shown folder, by its path, cut to its tile; None when it can't be shown.
    FolderPicture(String, Option<Pixmap>),
    /// A picked file's thumbnail, by the file's number here.
    Thumbnail(u64, Pixmap),
    /// A picked file is on the computer, or why not.
    Uploaded(u64, Result<(), String>),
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
    started: Instant,
    /// The touch moves the reasoning slider, not a scroll.
    slider: bool,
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
    /// Since when the app is off the screen; its connection closes after a while.
    hidden_since: Option<Instant>,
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
    /// Plain chats (the Chats screen); the chat screen shows one while `plain.open`.
    plain: plain::PlainState,
    tabs: tabs::TabsState,
    usage_scroll: Scroll,
    settings_scroll: Scroll,
    /// What the system bars were last asked to be, so the request goes out on change only.
    bars_dark: Option<bool>,
    /// The file shown over the chat, if one was opened.
    file: Option<files::FileView>,
    /// Pictures sent with messages, by attachment id; the one open full screen.
    pictures: pictures::Pictures,
    /// While a turn's work row counts: when the turn began and the seconds the row shows.
    work_clock: Option<(i64, i64)>,
    picture_view: Option<String>,
    /// Turns whose work is unfolded, by their first message's id.
    expanded_work: std::collections::HashSet<String>,
    /// Whether the Settled section of the thread list is open.
    settled_open: bool,
    folded_projects: std::collections::HashSet<String>,
    /// The provider whose models the model sheet lists.
    model_group: Option<String>,
    /// The message field scrolls once the text is longer than five lines.
    composer_scroll: Scroll,
    composer_rect: Option<Rect>,
    /// The caret of the focused field, in bytes from the text's end: 0 while typing at the end.
    caret: usize,
    /// The composer scrolls to the caret until the user scrolls it.
    follow_caret: bool,
    /// The composer's lines as last drawn, to place the caret with a tap.
    composer_lines: ComposerLines,
    attachments: attach::Attachments,
    /// The current touch began in the message field, so it scrolls the field.
    composer_touch: bool,
    logos: logos::Logos,
    sheet: Option<sheets::Sheet>,
    sheet_scroll: Scroll,
    /// The model sheet's provider rail scrolls on its own, as its list of models does.
    rail_scroll: Scroll,
    rail_area: Option<Rect>,
    rail_touch: bool,
    /// While the reasoning slider is dragged: where, from 0 to 1.
    reasoning_drag: Option<f32>,
    /// The reasoning track as last drawn, and its levels.
    reasoning_track: Option<(Rect, Vec<String>)>,
    /// What a thread started here begins with.
    new_thread: sheets::NewThread,
    /// Projects the thread list leaves out.
    hidden_projects: std::collections::HashSet<String>,
    drafts: drafts::DraftSync,
    /// Actions of a long press, by area.
    long_hits: Vec<(Rect, Action)>,
    thinking: thinking::Thinking,
    folder_pictures: folder::FolderPictures,
    laid: laid::LaidMessages,
    background_line: background::BackgroundLine,
    question: questions::QuestionState,
    last_tick: Instant,
    pinch: Option<zoom::Pinch>,
    /// When and where a picture was last tapped, to see a double tap.
    last_tap: Option<(Instant, (f32, f32))>,
}

/// Where the composer's visible lines are: each with its first byte in the text.
#[derive(Default)]
struct ComposerLines {
    lines: Vec<(usize, String)>,
    left: f32,
    top: f32,
    line_height: f32,
    size: f32,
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
    /// A step's icon left of the line: lucide name and colour.
    icon: Option<(&'static str, u32)>,
    /// A picture in place of text.
    picture: Option<t5_client::ImageAttachment>,
}

struct Run {
    text: String,
    weight: Weight,
    color: u32,
    underline: bool,
    strike: bool,
    /// A file or folder the run names (or an attached picture, as `attachment:<id>|<name>`):
    /// tapping it opens the preview.
    link: Option<String>,
}

/// One laid-out block of a chat.
/// Message pictures: thumbnails of this many dp, this many to a row.
const PICTURE_SIZE: f32 = 104.0;
const PICTURES_PER_ROW: usize = 3;
/// How far the text of a step stands right of its icon, in dp.
const STEP_INDENT: f32 = 24.0;

enum Laid {
    /// The lines and the width of the widest.
    User(Vec<Piece>, f32),
    /// The pictures sent with a user message, as thumbnails above its text.
    Pictures(Vec<t5_client::ImageAttachment>),
    Answer(Vec<Piece>),
    /// The moving mark while the agent thinks, by the chat's key.
    Thinking(String),
    /// Work that goes on in the background, on a line of its own.
    Background(background::Line),
    /// What the agent asks the user.
    Question(questions::Card),
}

/// A block of the chat, its height, and what a tap on it does.
type LaidBlock = (Laid, f32, Option<Action>);

/// A plain picture for the sample screens.
fn pixmap_of(width: u32, height: u32, rgba: u32) -> Pixmap {
    let mut picture = Pixmap::new(width, height).expect("a size");
    picture.fill(color(rgba));
    picture
}

fn link_action(link: &str) -> Action {
    let attached = link
        .strip_prefix(t5_client::markdown::ATTACHMENT_LINK)
        .and_then(|attached| attached.split_once('|'));
    match attached {
        Some((id, name)) => Action::OpenPicture(id.into(), name.into()),
        None => Action::OpenFile(link.into()),
    }
}

/// How long a turn worked, as the desktop says it: "36 s", "4 min 5 s", "1 h 2 min".
fn worked_for(seconds: i64) -> String {
    match seconds {
        s if s < 60 => format!("{s} s"),
        s if s < 3600 => format!("{} min {} s", s / 60, s % 60),
        s => format!("{} h {} min", s / 3600, s / 60 % 60),
    }
}

mod attach;
mod background;
mod drafts;
mod files;
mod folder;
mod icons;
mod laid;
mod logo_data;
mod logos;
mod pictures;
mod plain;
mod questions;
mod sheets;
mod tabs;
mod step_icons;
mod thinking;
mod zoom;

/// How long a hidden app keeps its connection.
const HIDDEN_DISCONNECT: Duration = Duration::from_secs(30);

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
            hidden_since: None,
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
            plain: plain::PlainState::default(),
            tabs: tabs::TabsState::default(),
            usage_scroll: Scroll::new(false),
            settings_scroll: Scroll::new(false),
            bars_dark: None,
            file: None,
            pictures: Default::default(),
            work_clock: None,
            picture_view: None,
            expanded_work: std::collections::HashSet::new(),
            settled_open: false,
            folded_projects: std::collections::HashSet::new(),
            model_group: None,
            composer_scroll: Scroll::new(true),
            composer_rect: None,
            caret: 0,
            follow_caret: true,
            composer_lines: ComposerLines::default(),
            attachments: attach::Attachments::default(),
            composer_touch: false,
            logos: logos::Logos::default(),
            sheet: None,
            sheet_scroll: Scroll::new(false),
            rail_scroll: Scroll::new(false),
            rail_area: None,
            rail_touch: false,
            reasoning_drag: None,
            reasoning_track: None,
            new_thread: sheets::NewThread::default(),
            hidden_projects: std::collections::HashSet::new(),
            drafts: drafts::DraftSync::default(),
            long_hits: Vec::new(),
            thinking: thinking::Thinking::default(),
            folder_pictures: folder::FolderPictures::default(),
            laid: laid::LaidMessages::default(),
            background_line: background::BackgroundLine::default(),
            question: questions::QuestionState::default(),
            last_tick: Instant::now(),
            pinch: None,
            last_tap: None,
        };
        app.hidden_projects = sheets::load_hidden_projects(&app.data_dir);
        app.tabs.system_dark = dark;
        app.tabs.appearance = tabs::AppearanceChoice::load(&app.data_dir);
        app.tabs.notifications = tabs::load_notifications(&app.data_dir);
        crate::i18n::Language::load(&app.data_dir);
        app.apply_appearance();
        app.plain.load(&app.data_dir);
        app.load_drafts();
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
        self.link(session);
        if self.tabs.notifications {
            self.requests.push(Request::StartWatch);
        }
        self.status = t("Connecting …").into();
        self.screen = Screen::Threads;
        self.dirty = true;
    }

    /// Whether the app is on the screen. The notification service keeps the process alive, so
    /// a hidden app must close its connection itself.
    pub fn set_shown(&mut self, shown: bool) {
        if !shown {
            if self.hidden_since.is_none() {
                // Android may end a hidden app without a word.
                self.flush_draft();
            }
            let since = *self.hidden_since.get_or_insert_with(Instant::now);
            if since.elapsed() >= HIDDEN_DISCONNECT && !self.plain.answering() {
                self.unlink();
            }
            return;
        }
        if self.hidden_since.take().is_some()
            && self.commands.is_none()
            && let Some(session) = self.session.clone()
        {
            self.link(session);
        }
    }

    /// The chat the user has in front of them.
    pub fn visible_thread(&self) -> Option<&str> {
        (self.screen == Screen::Chat && self.hidden_since.is_none())
            .then_some(self.open_thread.as_deref())
            .flatten()
    }

    /// A notification was tapped.
    pub fn open_thread(&mut self, thread_id: String) {
        if self.session.is_some() && self.open_thread.as_ref() != Some(&thread_id) {
            self.act(Action::OpenThread(thread_id));
        } else if self.session.is_some() {
            self.file = None;
            self.sheet = None;
            self.screen = Screen::Chat;
        }
        self.dirty = true;
    }

    fn unlink(&mut self) {
        if let Some(commands) = self.commands.take() {
            let _ = commands.send(Command::Disconnect);
        }
        self.client_events = None;
    }

    fn link(&mut self, session: Session) {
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
    }

    fn sign_out(&mut self) {
        self.leave_question();
        self.unlink();
        self.requests.push(Request::StopWatch);
        self.session = None;
        let _ = std::fs::remove_file(self.session_file());
        self.forget_drafts();
        self.composer.clear();
        self.shell = Shell::default();
        self.chat = None;
        self.file = None;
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
                Background::File(path, result) => self.file_loaded(path, result),
                Background::Logo(url, pixmap) => self.logos.fetched(url, pixmap),
                Background::FolderPicture(path, picture) => self.folder_pictures.loaded(path, picture),
                Background::Thumbnail(number, pixmap) => self.thumbnail(number, pixmap),
                Background::Uploaded(number, result) => self.uploaded(number, result),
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
        if self
            .work_clock
            .is_some_and(|(started, shown)| (now_seconds() - started).max(0) != shown)
        {
            self.dirty = true;
        }
        if self.background_line.due() {
            self.dirty = true;
        }
        self.tick_question();
        self.tick_drafts();
        self.tick_plain_sync();
        // Flings go by time, so they move as far at any frame rate.
        let elapsed = self.last_tick.elapsed().as_secs_f32().min(0.05);
        self.last_tick = Instant::now();
        let mut scrolls = vec![
            &mut self.threads_scroll,
            &mut self.chat_scroll,
            &mut self.usage_scroll,
            &mut self.settings_scroll,
            &mut self.sheet_scroll,
            &mut self.rail_scroll,
            &mut self.plain.scroll,
            &mut self.composer_scroll,
        ];
        if let Some(view) = self.file.as_mut() {
            scrolls.push(&mut view.scroll);
        }
        for scroll in scrolls {
            if self.touch.is_none() && scroll.velocity.abs() > 0.5 {
                scroll.offset -= scroll.velocity * elapsed;
                scroll.velocity *= 0.95f32.powf(elapsed * 60.0);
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
        let row = self.thinking.tick(self.dirty);
        std::mem::take(&mut self.dirty) || row
    }

    /// True while something moves, so the platform keeps drawing frames.
    pub fn animating(&self) -> bool {
        self.flinging() || self.screen == Screen::Scan || self.thinking.visible()
    }

    /// True while a list runs on after the finger left it: frames as fast as the screen takes them.
    pub fn flinging(&self) -> bool {
        self.touch.is_none()
            && [
                &self.threads_scroll,
                &self.chat_scroll,
                &self.usage_scroll,
                &self.settings_scroll,
                &self.sheet_scroll,
                &self.rail_scroll,
                &self.plain.scroll,
                &self.composer_scroll,
            ]
            .iter()
            .any(|scroll| scroll.velocity.abs() > 0.5)
            || self
                .file
                .as_ref()
                .is_some_and(|view| self.touch.is_none() && view.scroll.velocity.abs() > 0.5)
    }

    fn event(&mut self, event: Event) {
        match event {
            Event::Status(text) => {
                self.status = text;
                self.answer_failed();
            }
            Event::Connected => {
                self.status = t("Loading threads …").into();
                // Provider logos and favourites, before a sheet asks for them.
                self.request_settings();
                self.folder_pictures.reconnected();
                self.pictures.reconnected();
                self.drafts_reconnected();
                self.plain.reconnected();
                // The new connection does not know which chat is open.
                if let Some(id) = self.open_thread.clone() {
                    self.send(Command::OpenChats(vec![id]));
                }
            }
            Event::Shell(shell) => {
                self.status.clear();
                self.shell = shell;
            }
            Event::Chat(chat) => {
                // Opened again after a reconnect: the old messages stay until the new ones are in.
                let reopening = !chat.loaded
                    && self.chat.as_ref().is_some_and(|old| old.loaded && old.thread_id == chat.thread_id);
                if !reopening && self.open_thread.as_deref() == Some(chat.thread_id.as_str()) {
                    self.chat = Some(chat);
                    self.sync_question();
                }
            }
            Event::Failed(reason) => {
                self.failure = Some(reason);
                self.answer_failed();
            }
            Event::SignedOut => {
                self.sign_out();
                self.failure = Some(t("This phone was signed out. Pair it again.").into());
            }
            Event::Host(host) => self.host = Some(host),
            Event::Models(models) => self.models = models,
            Event::Reply { key, result } => {
                if !self.drafts_reply(&key, &result)
                    && !self.plain_sync_reply(&key, &result)
                    && !self.tabs_reply(&key)
                    && !self.file_reply(&key, &result)
                    && !self.picture_reply(&key, &result)
                    && !self.folder_picture_reply(&key, &result)
                    && !self.attach_reply(&key, &result)
                {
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
                    // What was typed since the send stays, now as the thread's prompt.
                    let typed = std::mem::take(&mut self.composer);
                    let files = std::mem::take(&mut self.attachments.items);
                    self.drafts.key = None;
                    self.bind_composer(Some(format!("thread:{id}")));
                    self.attachments.items.extend(files);
                    if !typed.is_empty() {
                        self.composer = typed;
                        self.composer_edited();
                    }
                    self.send(Command::OpenChat(id));
                }
            }
        }
    }

    /// Whether [`App::back`] would handle the back key.
    pub fn can_go_back(&self) -> bool {
        self.sheet.is_some()
            || self.focus != Focus::None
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
            worktree_path: None,
            working: status != "idle",
            listed: true,
            last_activity: iso(ago),
            ..Default::default()
        };
        self.shell = Shell {
            projects: vec![
                Project {
                    id: "p1".into(),
                    title: "t3code-fork".into(),
                    archived: false,
                    pinned: false,
                    workspace_root: String::new(),
                    default_model: None,
                },
                Project {
                    id: "p2".into(),
                    title: "Blender scenes".into(),
                    archived: false,
                    pinned: true,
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
                ThreadSummary {
                    needs_you: true,
                    ..thread("t5", "p1", "Approve the migration plan", 20 * 60, "idle")
                },
                ThreadSummary {
                    unseen_done: true,
                    ..thread("t6", "p2", "Render the forest background", 50 * 60, "idle")
                },
            ],
        };
        for thread in &mut self.shell.threads {
            thread.model = Some(serde_json::json!({
                "instanceId": "claude",
                "model": "claude-opus-5-5",
                "options": [{ "id": "effort", "value": "high" }],
            }));
        }
        let reasoning = t5_client::Reasoning {
            id: "effort".into(),
            label: "Effort".into(),
            choices: ["low", "medium", "high", "xhigh", "max"]
                .iter()
                .map(|id| ((*id).to_owned(), (*id).to_owned()))
                .collect(),
            default: Some("high".into()),
        };
        let model = |instance: &str, provider: &str, slug: &str, name: &str, reasoning: Option<t5_client::Reasoning>| {
            t5_client::ModelChoice {
                instance_id: instance.into(),
                provider: provider.into(),
                driver: match instance {
                    "claude" => "claudeAgent".into(),
                    other => other.into(),
                },
                slug: slug.into(),
                name: name.into(),
                is_default: slug == "claude-opus-5-5",
                is_custom: false,
                context_window_tokens: Some(1_000_000.0),
                reasoning,
            }
        };
        self.models = vec![
            model("claude", "Claude", "claude-opus-5-5", "Opus 5.5", Some(reasoning.clone())),
            model("claude", "Claude", "claude-sonnet-5-5", "Sonnet 5.5", Some(reasoning.clone())),
            model("claude", "Claude", "claude-haiku-5-5", "Haiku 5.5", None),
            model("codex", "Codex", "gpt-5.5", "GPT-5.5", Some(reasoning)),
            model("opencode", "OpenCode", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", None),
            model("cursor", "Cursor", "composer-2", "Composer 2", None),
            model("openrouter", "OpenRouter", "kimi-k3", "Kimi K3", None),
            model("ollama", "Ollama", "qwen4:14b", "Qwen 4 14B", None),
        ];
        for (id, tone) in [("img1", [40u8, 120, 70]), ("img2", [90, 110, 150])] {
            let mut picture = Pixmap::new(160, 120).expect("demo picture");
            for (index, pixel) in picture.pixels_mut().iter_mut().enumerate() {
                let shade = (index / 160) as u8;
                *pixel = tiny_skia::PremultipliedColorU8::from_rgba(
                    tone[0].saturating_add(shade / 2),
                    tone[1].saturating_add(shade / 3),
                    tone[2],
                    255,
                )
                .expect("opaque");
            }
            self.pictures.insert(id.into(), pictures::Picture::Ready(picture));
        }
        self.plain.favorites = vec![
            ("claude".into(), "claude-opus-5-5".into()),
            ("codex".into(), "gpt-5.5".into()),
        ];
        self.drafts.remote.insert(
            "draft:d1".into(),
            drafts::RemoteDraft {
                key: "draft:d1".into(),
                project_id: "p2".into(),
                thread_id: "t9".into(),
                text: "Add fog between the tree rows and make the light warmer".into(),
                revision: 3.0,
                updated_at: 1.0,
                ..Default::default()
            },
        );
        self.host = Some(HostLoad {
            gpu: Some(0.12),
            cpu: Some(0.31),
            ram: 0.64,
        });
        self.status.clear();
        match screen {
            "threads" => self.screen = Screen::Threads,
            "thread-menu" => {
                self.screen = Screen::Threads;
                self.sheet = Some(sheets::Sheet::Thread("t2".into()));
            }
            "projects" => {
                self.screen = Screen::Threads;
                self.hidden_projects.insert("p2".into());
                self.sheet = Some(sheets::Sheet::Projects);
            }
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
            "plain-chat" | "plain-reasoning" => {
                self.demo_tabs(false);
                self.sheet = match screen {
                    "plain-reasoning" => Some(sheets::Sheet::Reasoning),
                    _ => None,
                };
                self.plain.demo(true);
                self.plain.open = true;
                self.plain.toggle_temporary(&std::env::temp_dir());
                self.screen = Screen::Chat;
            }
            "folder" | "file" => {
                self.screen = Screen::Chat;
                self.demo_file(screen == "folder");
            }
            "thinking" => {
                self.demo_tabs(false);
                self.screen = Screen::Chat;
                self.open_thread = Some("t1".into());
                let message = |id: &str, role: &str, text: &str| ChatMessage {
                    id: id.into(),
                    role: role.into(),
                    text: text.into(),
                    streaming: false,
                    created_at: iso(30),
                    tool: None,
                    images: Vec::new(),
                };
                self.chat = Some(Chat {
                    thread_id: "t1".into(),
                    title: "Rust version: chat view on Android".into(),
                    loaded: true,
                    context: None,
                    messages: vec![
                        message("m1", "user", "Why is the header too long?"),
                        message("r1", "reasoning", "The path is drawn beside the title without a limit, so a long one runs over the **back arrow**. It needs its own line."),
                    ],
                    ..Chat::default()
                });
            }
            // 150 turns of the chat above, all unfolded, for timing.
            "chat-long" => {
                self.demo("chat");
                self.composer.clear();
                self.attachments.items.clear();
                self.focus = Focus::None;
                if let Some(chat) = self.chat.as_mut() {
                    let turn = std::mem::take(&mut chat.messages);
                    for round in 0..150 {
                        for message in &turn {
                            let mut message = message.clone();
                            message.id = format!("{round}-{}", message.id);
                            message.streaming = false;
                            self.expanded_work.insert(message.id.clone());
                            chat.messages.push(message);
                        }
                    }
                }
            }
            "chat-background" | "chat-background-many" | "chat-background-sheet" => {
                self.demo("chat-steps");
                let task = |id: &str, kind: &str, label: &str, needs_user: bool| t5_client::BackgroundTask {
                    id: id.into(), kind: kind.into(), label: label.into(), waiting: needs_user, needs_user, item: id.into(),
                };
                let mut tasks = vec![task("b1", "command", "cmd /c \"wsl -d AiCore-FLiTo -u root -- bash -c \"\"cat > /opt/aicore-install.sh && bash /opt/aicore-install.sh\"\"\"", false)];
                if screen == "chat-background-many" {
                    tasks.push(task("b2", "monitor", "tail -f build.log", false));
                    tasks.push(task("b3", "command", "npm run dev", false));
                    tasks.push(task("b4", "command", "gh auth login", true));
                }
                if screen == "chat-background-sheet" {
                    self.sheet = Some(sheets::Sheet::Background);
                }
                for thread in self.shell.threads.iter_mut().filter(|thread| thread.id == "t1") {
                    thread.background = tasks.clone();
                }
                if let Some(chat) = self.chat.as_mut() {
                    chat.item_starts.insert("b1".into(), iso(843));
                }
            }
            "chat-question" | "chat-question-many" => {
                self.demo("chat-working");
                self.demo_question(screen == "chat-question-many");
            }
            "chat-steps" | "chat-working" => {
                self.demo("chat");
                let working = screen == "chat-working";
                self.composer.clear();
                self.attachments.items.clear();
                self.focus = Focus::None;
                let picture = pixmap_of(900, 420, 0x4a9d_f8ff);
                self.pictures.insert("path:C:/tmp/shot.png".into(), pictures::Picture::Ready(picture));
                for thread in &mut self.shell.threads {
                    thread.working = working && thread.id == "t1";
                }
                let step = |id: &str, icon: &'static str, title: &str, detail: &str, status: &str| ChatMessage {
                    id: id.into(), role: "tool".into(), text: String::new(), streaming: false, created_at: iso(50), images: Vec::new(),
                    tool: Some(t5_client::ToolCall { icon, title: title.into(), detail: detail.into(), status: status.into(), ..Default::default() }),
                };
                let say = |id: &str, role: &str, text: &str| ChatMessage { id: id.into(), role: role.into(), text: text.into(), streaming: false, created_at: iso(90), tool: None, images: Vec::new() };
                if !working {
                    self.expanded_work.insert("r1".into());
                }
                if let Some(chat) = self.chat.as_mut() {
                    chat.messages = vec![
                        ChatMessage { images: vec![t5_client::ImageAttachment { id: "img1".into(), name: "forest.png".into(), mime_type: "image/png".into(), file: false }], ..say("u1", "user", "Das aktive Modell hat kein Icon ![Screenshot_20261222-094057.png](attachment:img1) fixe das bitte, danke.") },
                        say("r1", "reasoning", "The picked row paints its background over the logo, so the logo has to come after it."),
                        ChatMessage { tool: Some(t5_client::ToolCall { kind: t5_client::ToolKind::Command, icon: "terminal", title: "Ran".into(), detail: "cargo test -p t5-android".into(), output: "test result: ok. 26 passed".into(), status: "completed".into(), ..Default::default() }), ..step("s1", "terminal", "", "", "") },
                        step("s2", "eye", "Read sheets.rs", "", "completed"),
                        step("s3", "search", "Searched files", "draw_logo", "completed"),
                        step("s4", "globe", "Searched the web", "lucide minimize-2", "failed"),
                        step("s5", "minimize-2", "Context compacted", "(268k → 18k tokens)", "completed"),
                        step("s6", "bot", "Subagent", "Review", "running"),
                        say("a1", "assistant", "Fertig, so sieht es aus:\n\n![Modellauswahl](/C:/tmp/shot.png)\n\nDie Änderung steht in [sheets.rs](/C:/DEV/t5code/src/sheets.rs:12)."),
                    ];
                }
            }
            "chat" | "chat-model" | "chat-reasoning" | "chat-mode" | "chat-usage" | "chat-context" => {
                self.demo_tabs(false);
                self.sheet = match screen {
                    "chat-model" => Some(sheets::Sheet::Model),
                    "chat-reasoning" => Some(sheets::Sheet::Reasoning),
                    "chat-mode" => Some(sheets::Sheet::Mode),
                    "chat-usage" => Some(sheets::Sheet::Usage),
                    "chat-context" => Some(sheets::Sheet::Context),
                    _ => None,
                };
                self.screen = Screen::Chat;
                self.open_thread = Some("t1".into());
                self.chat = Some(Chat {
                    thread_id: "t1".into(),
                    title: "Rust version: chat view on Android".into(),
                    loaded: true,
                    context: Some(t5_client::ContextUsage { used_tokens: 84_000.0, max_tokens: Some(200_000.0) }),
                    messages: vec![
                        ChatMessage { id: "m1".into(), role: "user".into(), text: "Show the chat on the phone, with the same colours as the desktop.".into(), streaming: false, created_at: iso(120), tool: None, images: Vec::new() },
                        ChatMessage { id: "m2".into(), role: "assistant".into(), text: "Done. The phone draws the chat itself: user messages on the right in a bubble, answers as plain text, and the composer at the bottom stays above the keyboard.\n\nUmlaute wie ä, ö, ü und ß gehen auch.".into(), streaming: false, created_at: iso(100), tool: None, images: Vec::new() },
                        ChatMessage { id: "m3".into(), role: "user".into(), text: "Und Emoji? 😀".into(), streaming: false, created_at: iso(60), tool: None, images: vec![t5_client::ImageAttachment { id: "img1".into(), name: "forest.png".into(), mime_type: "image/png".into(), file: false }, t5_client::ImageAttachment { id: "img2".into(), name: "fog.png".into(), mime_type: "image/png".into(), file: false }] },
                        ChatMessage { id: "t1".into(), role: "tool".into(), text: String::new(), streaming: false, created_at: iso(55), tool: Some(t5_client::ToolCall { kind: t5_client::ToolKind::Command, title: "Ran".into(), detail: "cargo test -p t5-client".into(), status: "completed".into(), output: "test result: ok. 5 passed; 0 failed".into(), ..Default::default() }), images: Vec::new() },
                        ChatMessage { id: "t2".into(), role: "tool".into(), text: String::new(), streaming: false, created_at: iso(50), tool: Some(t5_client::ToolCall { kind: t5_client::ToolKind::FileChange, title: "Edited".into(), detail: "crates/t5-android/src/ui.rs".into(), status: "completed".into(), additions: 2, deletions: 1, diff: t5_client::diff_lines(Some("@@ -10,3 +10,4 @@\n fn draw() {\n-    old();\n+    new();\n+    more();\n }"), None, None, 400), ..Default::default() }), images: Vec::new() },
                        ChatMessage { id: "m4".into(), role: "assistant".into(), text: "## Plan\n\n1. Parse the answer as **Markdown**\n2. Draw `code`, lists and quotes in `crates/t5-android/src/ui.rs`\n   - nested items work too\n\n```rust\nfn main() {\n    println!(\"hi\");\n}\n```\n\n> Quotes get a bar.\n\n| Part | State |\n|---|---|\n| Phone | done |".into(), streaming: true, created_at: iso(30), tool: None, images: Vec::new() },
                    ],
                    ..Chat::default()
                });
                self.composer = "Looks good".into();
                self.demo_attachments();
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

    /// All thinking marks at a few moments, for the preview images.
    pub fn draw_marks(&mut self, pixmap: &mut Pixmap) {
        pixmap.fill(color(self.palette.background));
        thinking::draw_sheet_of_marks(pixmap, self.dp, self.palette.foreground);
    }

    pub fn mark_dirty(&mut self) {
        self.dirty = true;
    }

    // Input.

    pub fn touch_down(&mut self, x: f32, y: f32) {
        let slider = self.reasoning_touch(x, y);
        self.rail_touch = self.sheet == Some(sheets::Sheet::Model)
            && self.rail_area.is_some_and(|rect| {
                x >= rect.left() && x < rect.right() && y >= rect.top() && y < rect.bottom()
            });
        self.composer_touch = self.sheet.is_none()
            && self.screen == Screen::Chat
            && self.file.is_none()
            && self.composer_rect.is_some_and(|rect| {
                x >= rect.left() && x < rect.right() && y >= rect.top() && y < rect.bottom()
            });
        self.touch = Some(Touch {
            started: Instant::now(),
            slider,
            start: (x, y),
            last: (x, y),
            last_time: Instant::now(),
            dragging: false,
        });
        self.scroll_mut().velocity = 0.0;
    }

    fn scroll_mut(&mut self) -> &mut Scroll {
        if self.rail_touch && self.sheet.is_some() {
            return &mut self.rail_scroll;
        }
        if self.sheet.is_some() {
            return &mut self.sheet_scroll;
        }
        if self.composer_touch {
            return &mut self.composer_scroll;
        }
        if self.screen == Screen::Chat
            && let Some(view) = self.file.as_mut()
        {
            return &mut view.scroll;
        }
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
        if touch.slider {
            self.reasoning_drag = Some(self.reasoning_ratio(x));
            self.dirty = true;
            self.touch = Some(touch);
            return;
        }
        let zoomed = self.zoomed();
        if !touch.dragging
            && ((y - touch.start.1).abs() > slop || zoomed && (x - touch.start.0).abs() > slop)
        {
            touch.dragging = true;
        }
        if touch.dragging {
            if self.composer_touch {
                self.follow_caret = false;
            }
            let dy = y - touch.last.1;
            let elapsed = touch.last_time.elapsed().as_secs_f32().max(0.001);
            let scroll = self.scroll_mut();
            scroll.offset -= dy;
            scroll.clamp();
            scroll.velocity = 0.8 * (dy / elapsed) + 0.2 * scroll.velocity;
            scroll.stick_to_bottom = scroll.offset >= scroll.max - 2.0;
            if zoomed && let Some(view) = self.file.as_mut() {
                // Kept in bounds where it is drawn; running on down alone would look odd.
                view.zoom.right -= x - touch.last.0;
                view.scroll.velocity = 0.0;
            }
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
        if touch.slider {
            self.reasoning_drag = Some(self.reasoning_ratio(x));
            self.reasoning_release();
            self.dirty = true;
            return;
        }
        let inside = |rect: &Rect| {
            x >= rect.left() && x < rect.right() && y >= rect.top() && y < rect.bottom()
        };
        if !touch.dragging
            && self.sheet.is_none()
            && touch.started.elapsed() >= Duration::from_millis(450)
            && let Some(action) = self
                .long_hits
                .iter()
                .rev()
                .find(|(rect, _)| inside(rect))
                .map(|(_, action)| action.clone())
        {
            self.act(action);
            self.dirty = true;
            return;
        }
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
            Some(action) => {
                let composer = matches!(action, Action::FocusComposer);
                self.act(action);
                if composer {
                    self.caret_to(x, y);
                }
            }
            None => {
                self.tap_picture((x, y));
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
        self.pinch = None;
    }

    fn act(&mut self, action: Action) {
        match action {
            Action::FocusPairField => {
                self.focus = Focus::PairField;
                self.caret = 0;
                self.requests.push(Request::ShowKeyboard);
            }
            Action::FocusComposer => {
                self.focus = Focus::Composer;
                self.chat_scroll.stick_to_bottom = true;
                self.requests.push(Request::ShowKeyboard);
            }
            Action::Attach => self.requests.push(Request::PickFiles),
            Action::Detach(number) => self.detach(number),
            Action::PickChoice(choice) => self.pick_choice(choice),
            Action::AdvanceQuestion => self.advance_question(),
            Action::PreviousQuestion => self.previous_question(),
            Action::DismissQuestion => self.dismiss_question(),
            Action::FoldQuestion => self.fold_question(),
            Action::ToggleTemporary => self.plain.toggle_temporary(&self.data_dir),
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
                self.leave_question();
                self.bind_composer(None);
                self.sheet = None;
                self.chat = None;
                self.file = None;
                self.failure = None;
                self.plain.open = false;
                self.chat_scroll = Scroll::new(true);
                self.open_thread = Some(id.clone());
                self.draft_project = None;
                self.bind_composer(Some(format!("thread:{id}")));
                self.send(Command::OpenChat(id));
                self.screen = Screen::Chat;
            }
            Action::NewThread(project_id) => {
                self.sheet = None;
                let key = self.new_draft_key(&project_id);
                self.start_new_thread(project_id, None);
                self.bind_composer(Some(key));
                self.focus = Focus::Composer;
                self.requests.push(Request::ShowKeyboard);
            }
            Action::OpenDraft(key) => {
                let Some(draft) = self.drafts.remote.get(&key).cloned() else {
                    return;
                };
                self.start_new_thread(draft.project_id.clone(), Some(&draft));
                self.bind_composer(Some(key));
            }
            Action::OpenSheet(sheet) => self.open_sheet(sheet),
            Action::CloseSheet => {
                self.sheet = None;
                self.reasoning_drag = None;
            }
            Action::None => {}
            Action::PickModel(selection) => self.pick_model(selection),
            Action::PickReasoning(level) => self.pick_reasoning(level),
            Action::SetAccess(mode) => self.set_access(mode),
            Action::SetPlan(plan) => self.set_plan(plan),
            Action::Settle(id, settled) => self.settle(id, settled),
            Action::ToggleProject(id) => self.toggle_project(id),
            Action::ShowAllProjects => self.show_all_projects(),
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
            Action::StopBackground => self.stop_background(),
            Action::SignOut => self.sign_out(),
            Action::OpenPlainChat(id) => self.open_plain_chat(id),
            Action::PickPlainModel(key) => {
                self.plain.pick(&key, &self.data_dir);
                self.sheet = None;
            }
            Action::DeletePlainChat(id) => self.plain.delete(&id, &self.data_dir),
            Action::Tab(screen) => self.open_tab(screen),
            Action::RefreshUsage => self.refresh_usage(true),
            Action::ToggleNotifications => self.set_notifications(!self.tabs.notifications),
            Action::PickAppearance(choice) => self.pick_appearance(choice),
            Action::PickLanguage(language) => language.set(&self.data_dir),
            Action::OpenFile(path) => {
                self.focus = Focus::None;
                self.requests.push(Request::HideKeyboard);
                self.open_file(path, false);
            }
            Action::OpenEntry(path) => self.open_file(path, true),
            Action::OpenPicture(id, name) => {
                self.focus = Focus::None;
                self.requests.push(Request::HideKeyboard);
                self.open_picture(id, name);
            }
            Action::ToggleSettled => self.settled_open = !self.settled_open,
            Action::PickModelGroup(key) => {
                self.model_group = Some(key);
                self.sheet_scroll = Scroll::new(false);
            }
            Action::FoldProject(id) => {
                if !self.folded_projects.remove(&id) {
                    self.folded_projects.insert(id);
                }
            }
            Action::ToggleWork(id) => {
                if !self.expanded_work.remove(&id) {
                    self.expanded_work.insert(id);
                }
                self.chat_scroll.stick_to_bottom = false;
            }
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
        if self.answering() {
            self.send_answer();
            return;
        }
        let mut text = self.composer.trim().to_owned();
        if text.is_empty() && self.attachments.items.is_empty() {
            return;
        }
        let attachments = match self.attachments.to_send() {
            Ok(attachments) => attachments,
            Err(reason) => {
                self.failure = Some(reason.into());
                return;
            }
        };
        if text.is_empty() {
            text = attach::FILES_ONLY_PROMPT.into();
        }
        self.failure = None;
        match (self.open_thread.clone(), self.draft_project.clone()) {
            (Some(thread_id), _) => self.send(Command::Send {
                thread_id,
                text,
                attachments,
                model: None,
            }),
            (None, Some(project_id)) => {
                let Some(model) = self.new_thread.model.clone().or_else(|| {
                    t5_client::default_model(&self.shell, &project_id, &self.models)
                }) else {
                    self.failure = Some(t("No model is available on the computer.").into());
                    return;
                };
                self.send(Command::CreateThread {
                    project_id,
                    text,
                    attachments,
                    model,
                    runtime_mode: self.new_thread.runtime_mode.clone(),
                    interaction_mode: self.new_thread.interaction_mode.clone(),
                });
            }
            (None, None) => return,
        }
        self.attachments.items.clear();
        self.clear_draft();
        self.composer.clear();
        self.caret = 0;
        self.chat_scroll.stick_to_bottom = true;
    }

    /// An empty chat whose first message starts a thread in `project_id`, set up as `draft`
    /// (a prompt left unsent) has it, else like the project's newest thread.
    fn start_new_thread(&mut self, project_id: String, draft: Option<&drafts::RemoteDraft>) {
        self.leave_question();
        // While the project and model are still those of the prompt being left.
        self.bind_composer(None);
        self.sheet = None;
        self.chat = None;
        self.file = None;
        self.failure = None;
        self.plain.open = false;
        self.chat_scroll = Scroll::new(true);
        self.open_thread = None;
        let newest = self
            .shell
            .threads
            .iter()
            .find(|thread| thread.project_id == project_id);
        self.new_thread = sheets::NewThread {
            model: draft
                .and_then(|draft| draft.model_selection.clone())
                .or_else(|| t5_client::default_model(&self.shell, &project_id, &self.models)),
            runtime_mode: draft
                .and_then(|draft| draft.runtime_mode.clone())
                .or_else(|| newest.map(|thread| thread.runtime_mode.clone()))
                .unwrap_or_else(|| "full-access".into()),
            interaction_mode: draft
                .and_then(|draft| draft.interaction_mode.clone())
                .unwrap_or_else(|| "default".into()),
        };
        self.draft_project = Some(project_id);
        self.screen = Screen::Chat;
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
        if self.sheet.is_some() {
            self.sheet = None;
            self.reasoning_drag = None;
            return true;
        }
        if self.focus != Focus::None {
            self.focus = Focus::None;
            self.requests.push(Request::HideKeyboard);
            return true;
        }
        if self.screen == Screen::Scan {
            self.stop_scanning();
            return true;
        }
        if self.screen == Screen::Chat && self.file.is_some() {
            if !self.file_back() {
                self.file = None;
            }
            return true;
        }
        if self.screen == Screen::Chat && self.plain.open {
            self.leave_plain_chat();
            self.screen = Screen::Chats;
            return true;
        }
        if matches!(self.screen, Screen::Chats | Screen::Usage | Screen::Settings) {
            self.screen = Screen::Threads;
            return true;
        }
        if self.screen == Screen::Chat {
            self.leave_question();
            self.bind_composer(None);
            self.send(Command::CloseChat);
            self.open_thread = None;
            self.draft_project = None;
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

    /// Where the caret is in the focused field, in bytes from its start.
    fn caret_start(&self) -> usize {
        let text = match self.focus {
            Focus::PairField => &self.pair_input,
            _ => &self.composer,
        };
        let mut at = text.len().saturating_sub(self.caret);
        while !text.is_char_boundary(at) {
            at -= 1;
        }
        at
    }

    /// Puts the caret at a byte of the focused field.
    fn set_caret(&mut self, at: usize) {
        let length = self.field().map_or(0, |field| field.len());
        self.caret = length.saturating_sub(at);
        self.follow_caret = true;
        self.dirty = true;
    }

    /// Puts the caret where the composer was tapped.
    fn caret_to(&mut self, x: f32, y: f32) {
        let shown = &self.composer_lines;
        if shown.lines.is_empty() || self.composer.is_empty() {
            return;
        }
        let row = ((y - shown.top) / shown.line_height).max(0.0) as usize;
        let (start, line) = &shown.lines[row.min(shown.lines.len() - 1)];
        let mut at = start + line.len();
        let mut pen = shown.left;
        for (index, ch) in line.char_indices() {
            let advance = self.fonts.width(ch.encode_utf8(&mut [0; 4]), shown.size, Weight::Regular);
            if x < pen + advance / 2.0 {
                at = start + index;
                break;
            }
            pen += advance;
        }
        self.set_caret(at);
    }

    /// The arrow keys, which some keyboards send for sliding on the space bar.
    pub fn move_caret(&mut self, right: bool) {
        let at = self.caret_start();
        let Some(field) = self.field() else {
            return;
        };
        let next = if right {
            field[at..].chars().next().map_or(at, |ch| at + ch.len_utf8())
        } else {
            field[..at].chars().next_back().map_or(at, |ch| at - ch.len_utf8())
        };
        self.set_caret(next);
    }

    pub fn type_text(&mut self, text: &str) {
        let at = self.caret_start();
        if let Some(field) = self.field() {
            field.insert_str(at, text);
            self.dirty = true;
        }
        self.composer_edited();
    }

    pub fn backspace(&mut self) {
        let at = self.caret_start();
        if let Some(field) = self.field()
            && let Some(before) = field[..at].chars().next_back()
        {
            field.remove(at - before.len_utf8());
            self.dirty = true;
        }
        self.composer_edited();
    }

    pub fn enter(&mut self) {
        match self.focus {
            Focus::PairField => self.pair(),
            Focus::Composer => self.type_text("\n"),
            Focus::None => {}
        }
        self.dirty = true;
    }

    /// The text of the field that has focus and its caret in UTF-16 units, for the keyboard's
    /// text field.
    pub fn focused_text(&self) -> Option<(String, i32)> {
        let text = match self.focus {
            Focus::PairField => &self.pair_input,
            Focus::Composer => &self.composer,
            Focus::None => return None,
        };
        let caret = text[..self.caret_start()].encode_utf16().count() as i32;
        Some((text.clone(), caret))
    }

    /// The keyboard's text field changed: its whole text replaces the focused field's.
    pub fn set_focused_text(&mut self, text: &str) {
        if let Some(field) = self.field()
            && field != text
        {
            *field = text.to_owned();
            self.dirty = true;
            self.composer_edited();
        }
    }

    /// The caret moved in the keyboard's text field: its place in UTF-16 units.
    pub fn set_focused_caret(&mut self, caret: i32) {
        let Some(field) = self.field() else {
            return;
        };
        let mut left = caret.max(0) as usize;
        let mut at = 0;
        for ch in field.chars() {
            if left < ch.len_utf16() {
                break;
            }
            left -= ch.len_utf16();
            at += ch.len_utf8();
        }
        if at != self.caret_start() {
            self.set_caret(at);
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
            Focus::Composer => self.type_text(text),
            _ => {
                self.pair_input = text.trim().to_owned();
                self.caret = 0;
                if self.screen == Screen::Pair && t5_client::parse_pairing_link(text).is_some() {
                    self.pair();
                }
            }
        }
        self.dirty = true;
    }

    // Drawing.

    pub fn draw(&mut self, pixmap: &mut Pixmap, insets: Insets) {
        if self.draw_thinking_only(pixmap) {
            return;
        }
        self.thinking.reset();
        self.work_clock = None;
        self.reset_background_clock();
        self.hits.clear();
        self.long_hits.clear();
        self.reasoning_track = None;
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
            Screen::Chat if self.file.is_some() => self.draw_file(pixmap, content),
            Screen::Chat => self.draw_chat(pixmap, content),
            Screen::Chats => self.draw_plain_chats(pixmap, content),
            Screen::Usage => self.draw_usage(pixmap, content),
            Screen::Settings => self.draw_settings(pixmap, content),
        }
        if tabs {
            self.draw_tab_bar(pixmap, insets);
        }
        // A sheet over everything, its hits last so they win.
        self.draw_sheet(pixmap, insets.bottom, insets.top);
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
        // The part around the caret: what fits before it, then what still fits after it.
        let room = content - 28.0 * dp;
        let mut caret_offset = 0.0;
        let (text, text_color) = if self.pair_input.is_empty() {
            (FIELD_PLACEHOLDER.to_owned(), p.muted_foreground)
        } else {
            let at = if focused { self.caret_start() } else { self.pair_input.len() };
            let mut text = self.tail_to_fit(&self.pair_input[..at], size, room);
            caret_offset = self.fonts.width(&text, size, Weight::Regular);
            let mut used = caret_offset;
            for ch in self.pair_input[at..].chars() {
                used += self.fonts.width(ch.encode_utf8(&mut [0; 4]), size, Weight::Regular);
                if used > room {
                    break;
                }
                text.push(ch);
            }
            (text, p.foreground)
        };
        let baseline = y + 24.0 * dp + self.fonts.ascent(size) / 2.0 - 2.0 * dp;
        self.fonts.draw(
            pixmap,
            &text,
            margin + 14.0 * dp,
            baseline,
            size,
            Weight::Regular,
            text_color,
        );
        if focused {
            let caret_x = margin + 14.0 * dp + caret_offset;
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
        self.button(pixmap, margin, y, half, t("Paste link"), false, Action::Paste);
        let label = if self.busy {
            t("Connecting …")
        } else {
            t("Connect")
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
            t("Scan QR code"),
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
            .unwrap_or_else(|| t("Scan the pairing QR code your computer shows.").into());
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
        self.top_bar(pixmap, insets, t("Scan QR code"), "", true);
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
        self.top_bar_with_room(pixmap, insets, title, subtitle, back, 0.0)
    }

    /// [`App::top_bar`] leaving `room` px free on the right for a control drawn there.
    fn top_bar_with_room(
        &mut self,
        pixmap: &mut Pixmap,
        insets: Insets,
        title: &str,
        subtitle: &str,
        back: bool,
        room: f32,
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
        let right = 16.0 * dp + room;
        // The title keeps the larger part: a long subtitle is cut, not drawn over it.
        let subtitle = self.fonts.ellipsize(subtitle, 12.0 * dp, Weight::Regular, (width - x - right) * 0.4);
        let subtitle_width = if subtitle.is_empty() {
            0.0
        } else {
            self.fonts.width(&subtitle, 12.0 * dp, Weight::Regular) + 12.0 * dp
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
                &subtitle,
                width - right - subtitle_width + 12.0 * dp,
                top + height / 2.0 + self.fonts.ascent(small) / 2.0 - 2.0 * dp,
                small,
                Weight::Regular,
                p.muted_foreground,
            );
        }
        top + height
    }

    /// A word wider than the line (a long path) in parts that fit; other words as they are.
    fn break_word<'a>(&self, word: &'a str, size: f32, weight: Weight, max_width: f32) -> Vec<&'a str> {
        if self.fonts.width(word, size, weight) <= max_width {
            return vec![word];
        }
        let mut parts = Vec::new();
        let (mut start, mut width) = (0, 0.0);
        for (at, ch) in word.char_indices() {
            let advance = self.fonts.width(&word[at..at + ch.len_utf8()], size, weight);
            if width + advance > max_width && at > start {
                parts.push(&word[start..at]);
                (start, width) = (at, 0.0);
            }
            width += advance;
        }
        parts.push(&word[start..]);
        parts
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
            // Links and code spans that name a local file open it when tapped.
            let link = if self.plain.open {
                None
            } else if let Some(target) = &span.link {
                if target.starts_with(t5_client::markdown::ATTACHMENT_LINK) {
                    Some(format!("{target}|{}", span.text))
                } else {
                    files::link_target(target)
                }
            } else if span.code {
                files::path_target(&span.text)
            } else {
                None
            };
            let underline = span.link.is_some() || link.is_some();
            let run_color = if underline {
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
                for word in part
                    .split_inclusive(' ')
                    .flat_map(|word| self.break_word(word, run_size, weight, max_width))
                {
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
                                && last.underline == underline
                                && last.link == link
                                && last.strike == span.strike =>
                        {
                            last.text.push_str(word)
                        }
                        _ => line.push(Run {
                            text: word.to_owned(),
                            weight,
                            color: run_color,
                            underline,
                            strike: span.strike,
                            link: link.clone(),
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
            icon: None,
            picture: None,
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
            icon: None,
            picture: None,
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
                                    link: None,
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
                                    link: None,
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
                Block::Image { alt, url } => {
                    if let Some(picture) = self.chat_picture(alt, url) {
                        let (_, shown_height) = self.picture_size(&picture.id, width);
                        pieces.push(Piece {
                            picture: Some(picture),
                            ..gap(shown_height + 6.0 * dp)
                        });
                    }
                    let name = Span {
                        text: alt.clone(),
                        link: Some(url.clone()),
                        ..Span::default()
                    };
                    let size = 13.0 * dp;
                    let room = width - STEP_INDENT * dp;
                    for (index, runs) in self
                        .wrap_spans(&[name], size, room, Weight::Regular, p.foreground)
                        .into_iter()
                        .enumerate()
                    {
                        let mut piece = text_piece(runs, size, STEP_INDENT * dp);
                        piece.icon = (index == 0).then_some(("image", p.muted_foreground));
                        pieces.push(piece);
                    }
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

    /// A message as a block; an edited file's row opens the file when tapped.
    fn lay_message(
        &mut self,
        message: &t5_client::ChatMessage,
        content_width: f32,
        size: f32,
        line_height: f32,
        blocks: &mut Vec<LaidBlock>,
    ) {
        let dp = self.dp;
        let p = self.palette;
        let text = if message.text.is_empty() && message.streaming {
            "…"
        } else {
            message.text.as_str()
        };
        if let Some(tool) = &message.tool {
            let pieces = self.layout_tool(tool, content_width);
            let height = pieces.iter().map(|piece| piece.height).sum();
            let action = matches!(
                tool.kind,
                t5_client::ToolKind::FileChange | t5_client::ToolKind::Search
            )
            .then(|| files::path_target(&tool.detail))
            .flatten()
            .or_else(|| tool.path.as_deref().and_then(files::link_target))
            .filter(|_| !self.plain.open)
            .map(Action::OpenFile);
            blocks.push((Laid::Answer(pieces), height, action));
        } else if message.role == "user" {
            let (files, images): (Vec<_>, Vec<_>) =
                message.images.iter().cloned().partition(|attachment| attachment.file);
            // Files show by name above the text.
            let mut shown: Vec<&str> = files.iter().map(|file| file.name.as_str()).collect();
            if !text.trim().is_empty() && text != attach::FILES_ONLY_PROMPT {
                shown.push(text);
            }
            let text = shown.join("\n");
            if !images.is_empty() {
                let rows = images.len().div_ceil(PICTURES_PER_ROW) as f32;
                let height = rows * (PICTURE_SIZE + 6.0) * dp - 6.0 * dp;
                blocks.push((Laid::Pictures(images), height, None));
                if text.is_empty() {
                    return;
                }
            }
            let spans = t5_client::markdown::user_spans(&text);
            let room = content_width * 0.8 - 24.0 * dp;
            let lines: Vec<Piece> = self
                .wrap_spans(&spans, size, room, Weight::Regular, p.secondary_foreground)
                .into_iter()
                .map(|runs| Piece {
                    height: line_height,
                    indent: 0.0,
                    size,
                    runs,
                    shaded: false,
                    quote: false,
                    rule: false,
                    band: None,
                    icon: None,
                    picture: None,
                })
                .collect();
            let height = lines.len() as f32 * line_height + 20.0 * dp;
            let widest = lines
                .iter()
                .map(|line| line.runs.iter().map(|run| self.fonts.width(&run.text, size, run.weight)).sum::<f32>())
                .fold(0.0, f32::max);
            blocks.push((Laid::User(lines, widest), height, None));
        } else if message.role == "reasoning" {
            // The model's thinking: greyed, so it reads apart from answers.
            let parsed = t5_client::markdown::parse(text);
            let mut pieces = self.layout_markdown(&parsed, content_width - STEP_INDENT * dp);
            if let Some(first) = pieces.first_mut() {
                first.icon = Some(("brain", p.muted_foreground));
            }
            for piece in &mut pieces {
                piece.shaded = false;
                piece.indent += STEP_INDENT * dp;
                for run in &mut piece.runs {
                    run.color = p.muted_foreground;
                }
            }
            let height = pieces.iter().map(|piece| piece.height).sum();
            blocks.push((Laid::Answer(pieces), height, None));
        } else {
            let parsed = t5_client::markdown::parse(text);
            let pieces = self.layout_markdown(&parsed, content_width);
            let height = pieces.iter().map(|piece| piece.height).sum();
            blocks.push((Laid::Answer(pieces), height, None));
        }
    }


    /// The folded work of a turn: "Worked for 36 s ›", tapped to unfold.
    fn lay_work_row(
        &self,
        seconds: i64,
        running: bool,
        expanded: bool,
        key: String,
    ) -> (Laid, f32, Option<Action>) {
        let dp = self.dp;
        let p = self.palette;
        let size = 14.0 * dp;
        let run = |text: String| Run {
            text,
            weight: Weight::Regular,
            color: p.muted_foreground,
            underline: false,
            strike: false,
            link: None,
        };
        let piece = Piece {
            height: self.fonts.line_height(size) + 12.0 * dp,
            indent: 0.0,
            size,
            runs: vec![
                run(t(if running { "Working for {}" } else { "Worked for {}" })
                    .replace("{}", &worked_for(seconds))),
                run(if expanded {
                    "  ⌄".into()
                } else {
                    "  ›".into()
                }),
            ],
            shaded: false,
            quote: false,
            rule: false,
            band: None,
            icon: None,
            picture: None,
        };
        let height = piece.height;
        (
            Laid::Answer(vec![piece]),
            height,
            Some(Action::ToggleWork(key)),
        )
    }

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
            link: None,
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
            icon: None,
            picture: None,
        };
        // The step's own icon, as on the desktop: red when it failed, bright while it runs.
        let tone = if tool.failed() {
            p.destructive
        } else if tool.running() {
            p.foreground
        } else {
            p.muted_foreground
        };
        let indent = STEP_INDENT * dp;
        let width = width - indent;
        let mut header = Vec::new();
        if !tool.title.is_empty() {
            header.push(run(
                format!("{} ", crate::i18n::translated(&tool.title)),
                Weight::Medium,
                if tool.running() { p.foreground } else { p.muted_foreground },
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
        for piece in &mut pieces {
            piece.indent = indent;
        }
        if let Some(first) = pieces.first_mut() {
            first.icon = Some((if tool.icon.is_empty() { "wrench" } else { tool.icon }, tone));
        }
        let block = |text: &str, color: u32, band: Option<u32>, pieces: &mut Vec<Piece>| {
            for wrapped in self.fonts.wrap(text, mono, Weight::Mono, width - 24.0 * dp) {
                let mut piece = line(vec![run(wrapped, Weight::Mono, color)], mono);
                piece.height = self.fonts.line_height(mono) + 2.0 * dp;
                piece.indent = indent;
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
                    let mut step = line(
                        vec![run(text.to_owned(), Weight::Regular, p.foreground)],
                        size,
                    );
                    step.indent = indent;
                    pieces.push(step);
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
        if let Some(picture) = &piece.picture {
            self.draw_chat_picture(pixmap, picture, x, top, width);
        }
        let baseline = top + self.fonts.ascent(piece.size) + dp;
        if let Some((icon, tone)) = piece.icon {
            let cy = baseline - self.fonts.ascent(piece.size) * 0.36;
            self.draw_step_icon(pixmap, icon, x + 8.0 * dp, cy, 16.0 * dp, tone);
        }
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
            if let Some(path) = &run.link
                && let Some(rect) = Rect::from_xywh(pen - 4.0 * dp, top, drawn + 8.0 * dp, piece.height)
            {
                self.hits.push((rect, link_action(path)));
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

        enum Row {
            Status(String),
            /// Project id ("" for threads of no known project), title, whether it is folded.
            Project(String, String, bool),
            Thread(t5_client::ThreadSummary),
            /// A new thread's prompt, written on the computer and not sent yet: (draft, project).
            Draft(drafts::RemoteDraft, String),
            Divider,
            /// "Settled (12)": the threads that are done, folded.
            Settled(usize),
        }
        // As the desktop sidebar: unsent prompts on top, then each project with its threads.
        // Subagents and side chats stay out; threads that are done (settled by hand, or idle,
        // seen and quiet for three hours) go to Settled at the end.
        let now = now_seconds();
        let open = self.open_thread.clone();
        let is_settled = |thread: &t5_client::ThreadSummary| {
            Some(&thread.id) != open.as_ref() && thread.is_settled(now)
        };
        let shown = |thread: &&t5_client::ThreadSummary| !thread.archived && thread.listed;
        let mut settled: Vec<t5_client::ThreadSummary> = Vec::new();
        let mut rows = Vec::new();
        if !self.status.is_empty() {
            rows.push(Row::Status(self.status.clone()));
        }
        // Pinned projects first, as on the desktop.
        let mut listed: Vec<&t5_client::Project> = self
            .shell
            .projects
            .iter()
            .filter(|project| !project.archived && !self.hidden_projects.contains(&project.id))
            .collect();
        listed.sort_by_key(|project| !project.pinned);
        let mut projects: Vec<(String, String, bool)> = listed
            .into_iter()
            .map(|project| (project.id.clone(), project.title.clone(), project.pinned))
            .collect();
        let known: std::collections::HashSet<String> = self
            .shell
            .projects
            .iter()
            .map(|project| project.id.clone())
            .collect();
        if self
            .shell
            .threads
            .iter()
            .filter(shown)
            .any(|thread| !known.contains(&thread.project_id))
        {
            projects.push((String::new(), t("No project").into(), false));
        }
        let drafts: Vec<_> = self
            .drafts
            .open_new_thread_drafts()
            .into_iter()
            .filter(|draft| !self.hidden_projects.contains(&draft.project_id))
            .collect();
        for draft in &drafts {
            let project = projects
                .iter()
                .find(|(id, ..)| *id == draft.project_id)
                .map_or_else(String::new, |(_, title, _)| title.clone());
            rows.push(Row::Draft(draft.clone(), project));
        }
        if !drafts.is_empty() {
            rows.push(Row::Divider);
        }
        for (project_id, title, pinned) in projects {
            let threads: Vec<_> = self
                .shell
                .threads
                .iter()
                .filter(shown)
                .filter(|thread| {
                    if project_id.is_empty() {
                        !known.contains(&thread.project_id)
                    } else {
                        thread.project_id == project_id
                    }
                })
                .cloned()
                .collect();
            let (quiet, active): (Vec<_>, Vec<_>) =
                threads.into_iter().partition(|thread| is_settled(thread));
            settled.extend(quiet);
            // A project shows while a thread in it is active, a pinned one always.
            if active.is_empty() && !pinned {
                continue;
            }
            let folded = self.folded_projects.contains(&project_id);
            rows.push(Row::Project(project_id, title, folded));
            if folded {
                continue;
            }
            // Waiting on the user first, then working, then the rest by time.
            let mut active = active;
            active.sort_by(|left, right| {
                (!left.needs_you, !left.working)
                    .cmp(&(!right.needs_you, !right.working))
                    .then_with(|| right.last_activity.cmp(&left.last_activity))
            });
            rows.extend(active.into_iter().map(Row::Thread));
        }
        if !settled.is_empty() {
            rows.push(Row::Settled(settled.len()));
            if self.settled_open {
                settled.sort_by(|left, right| right.last_activity.cmp(&left.last_activity));
                rows.extend(settled.into_iter().map(Row::Thread));
            }
        }
        if self.shell.threads.is_empty() && self.status.is_empty() {
            rows.push(Row::Status(
                t("No projects yet. Add one on your computer.").into(),
            ));
        } else if !self.hidden_projects.is_empty() {
            rows.push(Row::Status(format!(
                "{} hidden by the filter",
                match self.hidden_projects.len() {
                    1 => "1 project".to_owned(),
                    n => format!("{n} projects"),
                }
            )));
        }

        let row_height = |row: &Row| match row {
            Row::Status(_) => 48.0 * dp,
            Row::Project(..) => 44.0 * dp,
            Row::Settled(_) => 48.0 * dp,
            Row::Divider => 17.0 * dp,
            Row::Thread(_) => 44.0 * dp,
            Row::Draft(..) => 70.0 * dp,
        };
        let total: f32 = rows.iter().map(row_height).sum::<f32>() + 12.0 * dp;
        self.threads_scroll.max = (total - (view_bottom - view_top)).max(0.0);
        self.threads_scroll.clamp();
        let mut y = view_top + 4.0 * dp - self.threads_scroll.offset;
        let margin = 16.0 * dp;
        let tint = (p.primary & 0xffff_ff00) | 0x2e;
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
                    Row::Divider => {
                        fill_rect(pixmap, margin, y + 8.0 * dp, width - 2.0 * margin, dp, p.border);
                    }
                    Row::Settled(count) => {
                        let size = 14.0 * dp;
                        let cy = y + h / 2.0;
                        icons::chevron(pixmap, margin + 8.0 * dp, cy, dp, p.muted_foreground, self.settled_open);
                        self.fonts.draw(
                            pixmap,
                            &format!("Settled ({count})"),
                            margin + 26.0 * dp,
                            cy + self.fonts.ascent(size) / 2.0 - 2.0 * dp,
                            size,
                            Weight::Medium,
                            p.muted_foreground,
                        );
                        if let Some(rect) = Rect::from_xywh(0.0, y, width, h) {
                            self.hits.push((rect, Action::ToggleSettled));
                        }
                    }
                    Row::Project(project_id, title, folded) => {
                        let size = 14.5 * dp;
                        let cy = y + h / 2.0;
                        if folded {
                            icons::folder(pixmap, margin + 8.0 * dp, cy, dp, p.muted_foreground);
                        } else {
                            icons::folder_open(pixmap, margin + 8.0 * dp, cy, dp, p.muted_foreground);
                        }
                        // "+" starts a thread in this project; the chevron folds it.
                        let mut right = width - margin;
                        icons::chevron(pixmap, right - 8.0 * dp, cy, dp, p.muted_foreground, !folded);
                        right -= 34.0 * dp;
                        if !project_id.is_empty() {
                            let cx = right - 10.0 * dp;
                            circle(pixmap, cx, cy, 14.0 * dp, tint);
                            icons::plus(pixmap, cx, cy, dp, p.primary);
                            if let Some(rect) =
                                Rect::from_xywh(cx - 22.0 * dp, y, 44.0 * dp, h)
                            {
                                self.hits.push((rect, Action::NewThread(project_id.clone())));
                            }
                            right -= 40.0 * dp;
                        }
                        let x = margin + 26.0 * dp;
                        let title = self.fonts.ellipsize(&title, size, Weight::Medium, right - x);
                        self.fonts.draw(
                            pixmap,
                            &title,
                            x,
                            cy + self.fonts.ascent(size) / 2.0 - 2.0 * dp,
                            size,
                            Weight::Medium,
                            p.foreground,
                        );
                        if let Some(rect) = Rect::from_xywh(0.0, y, right, h) {
                            // Hits are checked last-first: the "+" stays on top.
                            self.hits.insert(0, (rect, Action::FoldProject(project_id)));
                        }
                    }
                    Row::Draft(draft, project) => {
                        let rect = Rect::from_xywh(8.0 * dp, y + 3.0 * dp, width - 16.0 * dp, h - 6.0 * dp)
                            .unwrap();
                        round_rect(pixmap, rect, 12.0 * dp, p.secondary);
                        let x = margin + 4.0 * dp;
                        let small = 12.5 * dp;
                        let line1 = y + 26.0 * dp;
                        icons::pencil(pixmap, x + 6.0 * dp, line1 - 4.5 * dp, dp * 0.85, p.warning);
                        icons::folder(pixmap, x + 24.0 * dp, line1 - 4.5 * dp, dp * 0.85, p.muted_foreground);
                        let project = self.fonts.ellipsize(&project, small, Weight::Regular, width - x - 60.0 * dp);
                        self.fonts.draw(pixmap, &project, x + 36.0 * dp, line1, small, Weight::Regular, p.muted_foreground);
                        let first_line = draft.text.lines().find(|line| !line.trim().is_empty()).unwrap_or("");
                        let preview = self.fonts.ellipsize(
                            first_line.trim(),
                            15.0 * dp,
                            Weight::Medium,
                            width - x - margin - 8.0 * dp,
                        );
                        self.fonts.draw(pixmap, &preview, x, y + 50.0 * dp, 15.0 * dp, Weight::Medium, p.foreground);
                        self.hits.push((rect, Action::OpenDraft(draft.key.clone())));
                    }
                    Row::Thread(thread) => {
                        let rect = Rect::from_xywh(
                            8.0 * dp,
                            y + 2.0 * dp,
                            width - 16.0 * dp,
                            h - 4.0 * dp,
                        )
                        .unwrap();
                        if Some(&thread.id) == self.open_thread.as_ref() {
                            round_rect(pixmap, rect, 10.0 * dp, p.accent);
                        }
                        let size = 15.0 * dp;
                        let small = 12.5 * dp;
                        let x = margin + 26.0 * dp;
                        let cy = y + h / 2.0;
                        let baseline = cy + self.fonts.ascent(size) / 2.0 - 2.0 * dp;
                        // Right: what the thread is doing, else how long ago it was busy.
                        let (status, tone) = if thread.needs_you {
                            (t("Needs you").to_owned(), p.warning)
                        } else if thread.working {
                            (t("Working").to_owned(), p.primary)
                        } else if thread.failed {
                            (t("Failed").to_owned(), p.destructive)
                        } else if thread.unseen_done {
                            (t("Done").to_owned(), p.success)
                        } else if self.drafts.thread_has_prompt(&thread.id) {
                            (t("Draft").to_owned(), p.muted_foreground)
                        } else {
                            (relative_time(&thread.last_activity, now), p.muted_foreground)
                        };
                        let marked = tone != p.muted_foreground;
                        let status_weight = if marked { Weight::Medium } else { Weight::Regular };
                        let status_width = self.fonts.width(&status, small, status_weight);
                        let title = if thread.title.is_empty() {
                            t("New thread")
                        } else {
                            thread.title.as_str()
                        };
                        let strong = thread.unseen_done || thread.needs_you;
                        let weight = if strong { Weight::Medium } else { Weight::Regular };
                        let title = self.fonts.ellipsize(
                            title,
                            size,
                            weight,
                            width - x - margin - status_width - 18.0 * dp,
                        );
                        self.fonts.draw(pixmap, &title, x, baseline, size, weight, p.foreground);
                        self.fonts.draw(
                            pixmap,
                            &status,
                            width - margin - 6.0 * dp - status_width,
                            baseline,
                            small,
                            status_weight,
                            tone,
                        );
                        self.hits
                            .push((rect, Action::OpenThread(thread.id.clone())));
                        self.long_hits.push((
                            rect,
                            Action::OpenSheet(sheets::Sheet::Thread(thread.id.clone())),
                        ));
                    }
                }
            }
            y += h;
        }
        icons::scrollbar(
            pixmap,
            width,
            view_top,
            view_bottom,
            self.threads_scroll.offset,
            self.threads_scroll.max,
            dp,
            scrollbar_tone(p),
        );
        // The bar last, over rows scrolled under it; its hits stay on top (checked last-first).
        self.top_bar(pixmap, insets, t("Threads"), "", false);
        let icon_x = width - 28.0 * dp;
        let icon_y = insets.top + 28.0 * dp;
        let filtering = !self.hidden_projects.is_empty();
        if filtering {
            circle(pixmap, icon_x, icon_y, 17.0 * dp, tint);
        }
        sheets::filter_icon(
            pixmap,
            icon_x,
            icon_y,
            dp,
            if filtering { p.primary } else { p.foreground },
        );
        if let Some(rect) = Rect::from_xywh(icon_x - 24.0 * dp, insets.top, 48.0 * dp, 56.0 * dp) {
            self.hits
                .push((rect, Action::OpenSheet(sheets::Sheet::Projects)));
        }
        // "+" left of the filter: pick a project, then write the new thread's first message.
        let plus_x = icon_x - 44.0 * dp;
        circle(pixmap, plus_x, icon_y, 17.0 * dp, tint);
        icons::plus(pixmap, plus_x, icon_y, dp, p.primary);
        if let Some(rect) = Rect::from_xywh(plus_x - 22.0 * dp, insets.top, 44.0 * dp, 56.0 * dp) {
            self.hits
                .push((rect, Action::OpenSheet(sheets::Sheet::NewThreadProject)));
        }
        let host = self.host_text();
        if !host.is_empty() {
            let small = 12.0 * dp;
            let title_room = 16.0 * dp + self.fonts.width(t("Threads"), 20.0 * dp, Weight::Medium) + 16.0 * dp;
            let host = self.fonts.ellipsize(&host, small, Weight::Regular, (plus_x - 28.0 * dp - title_room).max(0.0));
            let host_width = self.fonts.width(&host, small, Weight::Regular);
            self.fonts.draw(
                pixmap,
                &host,
                plus_x - 28.0 * dp - host_width,
                icon_y + self.fonts.ascent(small) / 2.0 - 2.0 * dp,
                small,
                Weight::Regular,
                p.muted_foreground,
            );
        }
        fill_rect(
            pixmap,
            0.0,
            view_bottom,
            width,
            height - view_bottom,
            p.background,
        );
    }

    /// A user message's pictures, right-aligned as its bubble; a tap opens one full screen.
    fn draw_pictures(
        &mut self,
        pixmap: &mut Pixmap,
        images: &[t5_client::ImageAttachment],
        y: f32,
        width: f32,
        view_top: f32,
        view_bottom: f32,
    ) {
        let dp = self.dp;
        let p = self.palette;
        let side = PICTURE_SIZE * dp;
        let gap = 6.0 * dp;
        for (row, chunk) in images.chunks(PICTURES_PER_ROW).enumerate() {
            let top = y + row as f32 * (side + gap);
            let mut x = width - 16.0 * dp - chunk.len() as f32 * (side + gap) + gap;
            for image in chunk {
                let Some(frame) = Rect::from_xywh(x.round(), top.round(), side, side) else {
                    continue;
                };
                round_rect(pixmap, frame, 12.0 * dp, p.secondary);
                if !self.draw_fitted(pixmap, image, frame, 12.0 * dp) {
                    let failed = matches!(self.picture(image), pictures::Picture::Failed);
                    let label = if failed { t("Picture") } else { "…" };
                    let size = 12.5 * dp;
                    let label_width = self.fonts.width(label, size, Weight::Regular);
                    self.fonts.draw(
                        pixmap,
                        label,
                        x + (side - label_width) / 2.0,
                        top + side / 2.0 + 4.0 * dp,
                        size,
                        Weight::Regular,
                        p.muted_foreground,
                    );
                }
                stroke_round_rect(pixmap, frame, 12.0 * dp, p.border, dp);
                let hit_top = top.max(view_top);
                let hit_bottom = (top + side).min(view_bottom);
                if let Some(hit) = Rect::from_xywh(x, hit_top, side, hit_bottom - hit_top) {
                    self.hits
                        .push((hit, Action::OpenPicture(image.id.clone(), image.name.clone())));
                }
                x += side + gap;
            }
        }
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
            summary.as_ref().is_some_and(|thread| thread.working)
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
                            t("New thread").into()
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
        // Threads take files: the paperclip sits left of the text.
        let no_files = self.plain.open || self.answering();
        let text_left = margin + if no_files { 18.0 * dp } else { 44.0 * dp };
        let text_width = width - margin - button - 18.0 * dp - text_left;
        let mut lines = self
            .fonts
            .wrap_at(&self.composer, size, Weight::Regular, text_width);
        let caret = if self.focus == Focus::Composer { self.caret_start() } else { self.composer.len() };
        let caret_line = lines.iter().rposition(|(start, _)| *start <= caret).unwrap_or(0);
        let visible_lines = lines.len().min(5);
        // Longer text scrolls inside the field, a whole line at a time.
        self.composer_scroll.max = (lines.len() - visible_lines) as f32 * line_height;
        if self.follow_caret {
            let highest = caret_line as f32 * line_height;
            let lowest = (caret_line + 1).saturating_sub(visible_lines) as f32 * line_height;
            self.composer_scroll.offset = self.composer_scroll.offset.clamp(lowest, highest);
        }
        self.composer_scroll.clamp();
        let first = ((self.composer_scroll.offset / line_height).round() as usize)
            .min(lines.len() - visible_lines);
        lines.drain(..first);
        lines.truncate(visible_lines);
        let files_height = if self.plain.open {
            0.0
        } else {
            self.attachments_height(width - 2.0 * margin - 24.0 * dp)
        };
        let composer_height =
            (visible_lines as f32 * line_height + 24.0 * dp).max(52.0 * dp) + files_height;
        // The pills (model, reasoning, access) sit under the composer, as on the desktop.
        let pills_height = 34.0 * dp;
        let pills_top = height - insets.bottom - pills_height - 10.0 * dp;
        let composer_top = pills_top - 8.0 * dp - composer_height;
        let failure_height = if self.failure.is_some() {
            28.0 * dp
        } else {
            0.0
        };
        let view_top = insets.top + 56.0 * dp;
        let view_bottom = composer_top - 8.0 * dp - failure_height;

        // Messages: the user's as plain text in a bubble, answers as Markdown.
        let content_width = width - 32.0 * dp;
        let mut blocks: Vec<Rc<Vec<LaidBlock>>> = Vec::new();
        self.start_laying(content_width);
        let question = self
            .chat
            .as_ref()
            .filter(|chat| chat.loaded && plain_view.is_none())
            .and_then(|chat| self.lay_question(chat, content_width));
        // Taken out while it is laid out: a long chat is too much to copy each frame.
        let open_chat = self.chat.take();
        let shown = plain_view.as_ref().map(|(chat, _)| chat).or(open_chat.as_ref());
        if let Some(chat) = shown.filter(|chat| chat.loaded) {
            let messages = &chat.messages;
            let mut index = 0;
            while index < messages.len() {
                if messages[index].role == "user" {
                    blocks.push(self.laid_message(&messages[index], content_width, size, line_height));
                    index += 1;
                    continue;
                }
                // A turn: the replies up to the next message of the user's.
                let end = messages[index..]
                    .iter()
                    .position(|message| message.role == "user")
                    .map_or(messages.len(), |n| index + n);
                let turn = &messages[index..end];
                let turn_running = running && end == messages.len();
                let has_work = turn
                    .iter()
                    .any(|message| message.tool.is_some() || message.role == "reasoning");
                if has_work {
                    // Like the desktop: the work folds into one row, the answer stays.
                    let answer = turn
                        .iter()
                        .rposition(|message| message.tool.is_none() && message.role == "assistant");
                    let key = turn[0].id.clone();
                    let expanded = self.expanded_work.contains(&key);
                    let started = index
                        .checked_sub(1)
                        .map_or(&turn[0].created_at, |before| &messages[before].created_at);
                    let from = parse_iso(started);
                    let to = if turn_running {
                        Some(now_seconds())
                    } else {
                        parse_iso(&turn[turn.len() - 1].created_at)
                    };
                    let seconds = match (from, to) {
                        (Some(from), Some(to)) => (to - from).max(0),
                        _ => 0,
                    };
                    if let Some(from) = from.filter(|_| turn_running) {
                        self.work_clock = Some((from, seconds));
                    }
                    blocks.push(Rc::new(vec![self.lay_work_row(seconds, turn_running, expanded, key)]));
                    for (position, message) in turn.iter().enumerate() {
                        // What needs the user stays in sight while the rest is folded.
                        let urgent = turn_running
                            && message.tool.as_ref().is_some_and(|tool| {
                                matches!(tool.icon, "message-circle" | "circle-alert")
                                    && tool.status != "completed"
                            });
                        if expanded || urgent || Some(position) == answer {
                            blocks.push(self.laid_message(message, content_width, size, line_height));
                        }
                    }
                } else {
                    for message in turn {
                        blocks.push(self.laid_message(message, content_width, size, line_height));
                    }
                }
                index = end;
            }
            // Until the answer's text comes, the row that shows something is happening.
            let writing = messages.last().is_some_and(|message| {
                message.role == "assistant" && message.streaming && !message.text.is_empty()
            });
            let asked = plain_view.is_none() && chat.questions.is_some();
            if running && !writing && !asked {
                let key = if plain_view.is_some() {
                    chat.thread_id.clone()
                } else {
                    format!("{}:{}", self.tabs.server.environment_id, chat.thread_id)
                };
                blocks.push(Rc::new(vec![(Laid::Thinking(key), thinking::ROW_DP * dp, None)]));
            }
            if plain_view.is_none() {
                blocks.extend(self.lay_background(summary.as_ref(), chat).map(Rc::new));
                blocks.extend(question.map(|card| Rc::new(vec![card])));
            }
        }
        self.chat = open_chat;
        self.laid.finish();
        let gap = 16.0 * dp;
        let total: f32 = blocks.iter().flat_map(|blocks| blocks.iter()).map(|(_, h, _)| h + gap).sum::<f32>() + 16.0 * dp;
        let view_height = view_bottom - view_top;
        self.chat_scroll.max = (total - view_height).max(0.0);
        if self.chat_scroll.stick_to_bottom {
            self.chat_scroll.offset = self.chat_scroll.max;
        }
        self.chat_scroll.clamp();
        let ascent = self.fonts.ascent(size);
        let mut y = view_top + 16.0 * dp - self.chat_scroll.offset + (view_height - total).max(0.0);
        let empty_text = if plain_view.is_some() {
            blocks.is_empty().then_some(t("Write the first message."))
        } else if self.open_thread.is_none() {
            Some(t("Write the first message."))
        } else if self.chat.as_ref().is_none_or(|chat| !chat.loaded) {
            Some(t("Loading the chat …"))
        } else if blocks.is_empty() {
            Some(t("No messages yet."))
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
        for (laid, block_height, action) in blocks.iter().flat_map(|blocks| blocks.iter()) {
            let block_height = *block_height;
            if y + block_height >= view_top && y <= view_bottom {
                if let Some(action) = action {
                    let top = y.max(view_top);
                    let bottom = (y + block_height).min(view_bottom);
                    if let Some(rect) = Rect::from_xywh(0.0, top, width, bottom - top) {
                        self.hits.push((rect, action.clone()));
                    }
                }
                match laid {
                    Laid::User(lines, line_width) => {
                        let line_width = *line_width;
                        let bubble_width = line_width + 24.0 * dp;
                        let x = width - 16.0 * dp - bubble_width;
                        let rect = Rect::from_xywh(x, y, bubble_width, block_height).unwrap();
                        round_rect(pixmap, rect, 16.0 * dp, p.secondary);
                        let mut top = y + 10.0 * dp;
                        for line in lines {
                            if top + line_height >= view_top && top <= view_bottom {
                                self.draw_piece(pixmap, line, x + 12.0 * dp, top, line_width);
                            }
                            top += line_height;
                        }
                    }
                    Laid::Pictures(images) => {
                        self.draw_pictures(pixmap, images, y, width, view_top, view_bottom);
                    }
                    Laid::Thinking(key) => {
                        self.draw_thinking(pixmap, y, (view_top, view_bottom), key.clone());
                    }
                    Laid::Question(card) => {
                        self.draw_question(pixmap, card, y, width, (view_top, view_bottom));
                    }
                    Laid::Background(line) => {
                        self.draw_background(pixmap, line, y, width, (view_top, view_bottom));
                    }
                    Laid::Answer(pieces) => {
                        let mut top = y;
                        for piece in pieces {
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

        icons::scrollbar(
            pixmap,
            width,
            view_top,
            view_bottom,
            self.chat_scroll.offset,
            self.chat_scroll.max,
            dp,
            scrollbar_tone(p),
        );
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
        self.composer_rect = Some(field);
        icons::scrollbar(
            pixmap,
            field.right() - 4.0 * dp,
            field.top() + files_height + 10.0 * dp,
            field.bottom() - button - 10.0 * dp,
            self.composer_scroll.offset,
            self.composer_scroll.max,
            dp,
            scrollbar_tone(p),
        );
        let mut top = composer_top + files_height + 12.0 * dp;
        if self.composer.is_empty() {
            self.fonts.draw(
                pixmap,
                if self.plain.open {
                    t("Message")
                } else {
                    self.answer_placeholder().unwrap_or("Message T5 Code")
                },
                text_left,
                top + ascent,
                size,
                Weight::Regular,
                p.muted_foreground,
            );
        }
        self.composer_lines = ComposerLines {
            lines: lines.clone(),
            left: text_left,
            top,
            line_height,
            size,
        };
        for (index, (start, line)) in lines.iter().enumerate() {
            self.fonts.draw(
                pixmap,
                line,
                text_left,
                top + ascent,
                size,
                Weight::Regular,
                p.foreground,
            );
            if focused && first + index == caret_line {
                // Spaces before the caret count, though a line's end does not draw them.
                let before = self.fonts.width(&self.composer[*start..caret], size, Weight::Regular);
                fill_rect(
                    pixmap,
                    text_left + before.min(text_width),
                    top + 2.0 * dp,
                    1.5 * dp,
                    line_height - 4.0 * dp,
                    p.foreground,
                );
            }
            top += line_height;
        }
        if !no_files {
            self.draw_attachments(pixmap, field.left() + 12.0 * dp, field.top() + 10.0 * dp, field.width() - 24.0 * dp);
            let (cx, cy) = (margin + 24.0 * dp, field.bottom() - 26.0 * dp);
            icons::paperclip(pixmap, cx, cy, 0.8 * dp, p.muted_foreground);
            let rect =
                Rect::from_xywh(cx - 24.0 * dp, cy - 26.0 * dp, 44.0 * dp, 52.0 * dp).unwrap();
            self.hits.push((rect, Action::Attach));
        }
        let empty = self.composer.trim().is_empty()
            && (self.plain.open || self.attachments.items.is_empty());
        let stop = running && empty;
        let button_x = width - margin - button - 6.0 * dp;
        let button_y = composer_top + composer_height - button - 6.0 * dp;
        let can_send = !empty;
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
        self.draw_composer_pills(pixmap, pills_top);

        let subtitle = match &plain_view {
            Some((_, subtitle)) => subtitle.clone(),
            None if self.answering() => t("Waiting on you").to_owned(),
            None if running => t("Working …").to_owned(),
            None => String::new(),
        };
        let eye_room = if plain_view.is_some() { 44.0 * dp } else { 0.0 };
        let gauge_room = if self.thread_limits().is_some() {
            72.0 * dp
        } else {
            0.0
        };
        self.top_bar_with_room(pixmap, insets, &title, &subtitle, true, gauge_room + eye_room);
        if eye_room > 0.0 {
            // Temporary: the crossed-out eye alone, filled while it is on.
            let on = self.plain.temporary();
            let (cx, cy) = (width - 30.0 * dp, insets.top + 28.0 * dp);
            if on {
                circle(pixmap, cx, cy, 18.0 * dp, p.primary);
            }
            let tone = if on { p.primary_foreground } else { p.muted_foreground };
            icons::eye_off(pixmap, cx, cy, 0.85 * dp, tone);
            let rect =
                Rect::from_xywh(cx - 26.0 * dp, insets.top, 56.0 * dp, 56.0 * dp).unwrap();
            self.hits.push((rect, Action::ToggleTemporary));
        }
        if gauge_room > 0.0 {
            self.draw_usage_gauge(pixmap, insets.top, 56.0 * dp, eye_room);
        }
    }
}

/// The scroll bar: the muted text colour, half see-through.
fn scrollbar_tone(p: Palette) -> u32 {
    (p.muted_foreground & 0xffff_ff00) | 0x88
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
        if fill_whole_pixels(pixmap, rect, rgba) {
            return;
        }
        let mut paint = paint(rgba);
        paint.anti_alias = false;
        pixmap.fill_rect(rect, &paint, Transform::identity(), None);
    }
}

/// Fills the pixels a rectangle covers, many times faster than the general path. False for one
/// thinner than a pixel, which tiny-skia still shows.
fn fill_whole_pixels(pixmap: &mut Pixmap, rect: Rect, rgba: u32) -> bool {
    let (width, height) = (pixmap.width() as usize, pixmap.height() as usize);
    let edge = |at: f32, end: usize| (at.round().max(0.0) as usize).min(end);
    let (left, right) = (edge(rect.left(), width), edge(rect.right(), width));
    let (top, bottom) = (edge(rect.top(), height), edge(rect.bottom(), height));
    if rect.left().round() >= rect.right().round() || rect.top().round() >= rect.bottom().round() {
        return false;
    }
    let source = color(rgba).premultiply().to_color_u8();
    let rest = 255 - u32::from(source.alpha());
    let parts = [source.red(), source.green(), source.blue(), source.alpha()];
    for row in top..bottom {
        let line = row * width;
        if rest == 0 {
            pixmap.pixels_mut()[line + left..line + right].fill(source);
            continue;
        }
        for pixel in pixmap.data_mut()[(line + left) * 4..(line + right) * 4].chunks_exact_mut(4) {
            for (channel, part) in pixel.iter_mut().zip(parts) {
                *channel = (u32::from(part) + (u32::from(*channel) * rest + 127) / 255).min(255) as u8;
            }
        }
    }
    true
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

/// Draws `picture` to fill `frame`, cropped to its middle, with rounded corners.
fn draw_cover(pixmap: &mut Pixmap, picture: &Pixmap, frame: Rect, radius: f32) {
    let scale = (frame.width() / picture.width() as f32).max(frame.height() / picture.height() as f32);
    let x = frame.x() + (frame.width() - picture.width() as f32 * scale) / 2.0;
    let y = frame.y() + (frame.height() - picture.height() as f32 * scale) / 2.0;
    let Some(path) = round_rect_path(frame, radius) else {
        return;
    };
    let paint = Paint {
        anti_alias: true,
        shader: tiny_skia::Pattern::new(
            picture.as_ref(),
            tiny_skia::SpreadMode::Pad,
            tiny_skia::FilterQuality::Bilinear,
            1.0,
            Transform::from_scale(scale, scale).post_translate(x, y),
        ),
        ..Paint::default()
    };
    pixmap.fill_path(&path, &paint, tiny_skia::FillRule::Winding, Transform::identity(), None);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn typing(text: &str) -> App {
        let mut app = App::new(std::env::temp_dir().join("t5-android-caret-test"), 2.0, true);
        app.screen = Screen::Chat;
        app.focus = Focus::Composer;
        app.type_text(text);
        app
    }

    fn linked(name: &str) -> (App, Receiver<Command>) {
        let dir = std::env::temp_dir().join(name);
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::remove_file(dir.join("notifications.txt"));
        let mut app = App::new(dir, 1.0, true);
        app.demo("chat-question");
        // Nothing listens there, so a new connection only fails.
        app.session = Some(Session { origin: "http://127.0.0.1:9".into(), cookie: "a=b".into() });
        let (sender, commands) = channel();
        app.commands = Some(sender);
        (app, commands)
    }

    #[test]
    fn a_hidden_app_disconnects_and_connects_again_when_shown() {
        let (mut app, commands) = linked("t5-android-hidden");
        assert_eq!(app.visible_thread(), Some("t1"));
        app.set_shown(false);
        assert_eq!(app.visible_thread(), None);
        assert!(app.commands.is_some(), "a short look elsewhere keeps the connection");
        app.hidden_since = Instant::now().checked_sub(HIDDEN_DISCONNECT);
        app.set_shown(false);
        assert!(app.commands.is_none());
        assert!(matches!(commands.try_iter().last(), Some(Command::Disconnect)));
        app.set_shown(true);
        assert!(app.commands.is_some());
        assert_eq!((app.screen, app.visible_thread()), (Screen::Chat, Some("t1")));
    }

    #[test]
    fn a_reconnect_opens_the_chat_again_and_keeps_its_messages() {
        let (mut app, commands) = linked("t5-android-reconnect");
        app.chat.as_mut().unwrap().loaded = true;
        let messages = app.chat.as_ref().unwrap().messages.len();
        app.event(Event::Connected);
        assert!(commands.try_iter().any(|command| matches!(command, Command::OpenChats(ids) if ids == ["t1"])));
        app.event(Event::Chat(Chat { thread_id: "t1".into(), ..Chat::default() }));
        assert_eq!(app.chat.as_ref().unwrap().messages.len(), messages);
        assert!(app.asked().is_some());
    }

    #[test]
    fn a_tapped_notification_opens_its_chat() {
        let (mut app, commands) = linked("t5-android-tapped");
        app.open_thread("t9".into());
        assert_eq!(app.visible_thread(), Some("t9"));
        assert!(commands.try_iter().any(|command| matches!(command, Command::OpenChat(id) if id == "t9")));
    }

    #[test]
    fn the_notification_switch_is_kept_and_a_refusal_turns_it_off() {
        let (mut app, _commands) = linked("t5-android-notifications");
        assert!(tabs::load_notifications(&app.data_dir));
        app.requests.clear();
        app.notifications_denied();
        assert!(!tabs::load_notifications(&app.data_dir));
        assert_eq!(app.take_requests(), [Request::StopWatch]);
        app.act(Action::ToggleNotifications);
        assert!(tabs::load_notifications(&app.data_dir));
        assert_eq!(app.take_requests(), [Request::StartWatch]);
    }

    #[test]
    fn the_caret_moves_and_edits_happen_there() {
        let mut app = typing("Grüße 😀!");
        assert_eq!(app.focused_text(), Some(("Grüße 😀!".into(), 9)));
        app.set_focused_caret(3);
        app.type_text("x");
        assert_eq!(app.composer, "Grüxße 😀!");
        assert_eq!(app.focused_text().unwrap().1, 4);
        app.backspace();
        app.move_caret(false);
        app.backspace();
        assert_eq!(app.composer, "Güße 😀!");
        // Inside the emoji's two units: before it.
        app.set_focused_caret(6);
        assert_eq!(app.focused_text().unwrap().1, 5);
        app.move_caret(true);
        assert_eq!(app.focused_text().unwrap().1, 7);
        app.set_focused_caret(99);
        assert_eq!(app.caret, 0);
    }

    #[test]
    fn a_tap_places_the_caret_and_its_line_stays_visible() {
        let text = "one two three four five six seven\n".repeat(12);
        let mut app = typing(&text);
        let mut pixmap = Pixmap::new(720, 1600).unwrap();
        app.draw(&mut pixmap, Insets::default());
        assert!(app.composer_scroll.offset > 0.0);
        app.set_focused_caret(0);
        app.draw(&mut pixmap, Insets::default());
        assert_eq!(app.composer_lines.lines[0].0, 0);
        let (left, top, height) =
            (app.composer_lines.left, app.composer_lines.top, app.composer_lines.line_height);
        app.touch_down(left, top + height * 1.5);
        app.touch_up(left, top + height * 1.5);
        assert_eq!(app.caret_start(), app.composer_lines.lines[1].0);
    }

    #[test]
    fn a_temporary_chat_is_gone_after_leaving_it() {
        let dir = std::env::temp_dir().join("t5-android-temporary-test");
        let mut app = App::new(dir, 2.0, true);
        app.plain.demo(true);
        app.plain.open = true;
        app.screen = Screen::Chat;
        let before = app.plain.chats.chats.len();
        app.plain.toggle_temporary(&std::env::temp_dir().join("t5-android-temporary-test"));
        assert!(app.plain.temporary());
        assert!(app.back());
        assert_eq!(app.screen, Screen::Chats);
        assert_eq!(app.plain.chats.chats.len(), before - 1);
        assert!(!app.plain.temporary());
    }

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
