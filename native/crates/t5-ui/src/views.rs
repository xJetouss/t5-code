//! The workspace: the title bar with the tabs and window buttons, the sidebar, and the page of
//! the selected tab. Sizes follow the web app (`h-9` title bar, 272 px sidebar, `max-w-3xl`
//! composer, 13 px rows).

use gpui::{
    AnyElement, AppContext as _, ClickEvent, Context, Entity, FontWeight, InteractiveElement,
    IntoElement, ParentElement, Render, StatefulInteractiveElement, Styled, Window,
    WindowControlArea, div, prelude::FluentBuilder, px, svg,
};

use std::time::Duration;

use crate::server::{Chat, Request, Shell, Update};
use crate::text_input::{Submitted, TextInput};
use crate::theme::{P, S, c};

macro_rules! icon_path {
    ($name:literal) => {
        concat!("icons/", $name, ".svg")
    };
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Tab {
    Threads,
    Chats,
    /// Settings › Local models.
    LocalModels,
    /// Settings › Connections, with the Android app QR.
    Connections,
    /// Settings › Labs: tabs.
    Labs,
    /// Subscription limits per provider.
    Usage,
}

pub struct Workspace {
    pub(crate) tab: Tab,
    pub(crate) main: crate::composer::ComposerState,
    search: Entity<TextInput>,
    status: String,
    pub(crate) shell: Shell,
    pub(crate) selected: Option<String>,
    pub(crate) chat: Option<Chat>,
    chat_scroll: gpui::ScrollHandle,
    /// The last failed command, shown above the composer until the next send.
    failure: Option<String>,
    /// The project a new thread goes to while no thread is selected.
    draft_project: Option<String>,
    pub(crate) models: Vec<t5_client::ModelChoice>,
    /// Runtime mode for new threads.
    pub(crate) access: &'static str,
    pub(crate) local: crate::local_views::LocalState,
    pub(crate) split: crate::split::SplitState,
    pub(crate) extras: crate::extra_views::ExtrasState,
    pub(crate) usage: crate::usage_views::UsageState,
    pub(crate) tabs: crate::tabs::TabsState,
}

/// Threads shown under each project before "Show more", as in the web sidebar.
const THREADS_PER_PROJECT: usize = 6;

pub(crate) fn icon(path: &'static str, size: f32, color: u32) -> impl IntoElement {
    svg()
        .path(path)
        .size(px(size))
        .flex_shrink_0()
        .text_color(c(color))
}

impl Workspace {
    pub fn new(_window: &mut Window, cx: &mut Context<Self>) -> Self {
        let updates = crate::server::start();
        // The server thread sends updates; take them in on the UI thread a few times a second.
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(100))
                    .await;
                let batch: Vec<Update> = updates.try_iter().collect();
                let alive = this.update(cx, |this, cx| {
                    let showing = matches!(this.tab, Tab::Chats | Tab::LocalModels);
                    this.local.tick(showing, this.tab == Tab::Chats);
                    this.usage.tick(
                        this.tab == Tab::Usage
                            || (this.tab == Tab::Threads && this.selected.is_some()),
                    );
                    if this.split.prune_windows(cx) {
                        this.sync_chats(cx);
                    }
                    if batch.is_empty() {
                        if crate::model_logos::take_arrived() {
                            cx.notify();
                        }
                        return;
                    }
                    for update in batch {
                        match update {
                            Update::Status(text) => this.status = text,
                            Update::Connected => {
                                this.status = "Loading threads …".into();
                            }
                            Update::Shell(shell) => {
                                this.status.clear();
                                this.shell = shell;
                                this.refresh_windows(cx);
                            }
                            Update::Host(_)
                            | Update::Theme(_)
                            | Update::Limits(_)
                            | Update::Server(_) => {}
                            Update::Chat(chat) => {
                                this.route_chat(&chat, cx);
                                if this.selected.as_deref() == Some(chat.thread_id.as_str()) {
                                    let grew = this.chat.as_ref().is_none_or(|old| {
                                        old.thread_id != chat.thread_id
                                            || old.messages.len() != chat.messages.len()
                                            || old.messages.last().map(|m| m.text.len())
                                                != chat.messages.last().map(|m| m.text.len())
                                    });
                                    this.chat = Some(chat);
                                    if grew {
                                        this.chat_scroll.scroll_to_bottom();
                                    }
                                }
                            }
                            Update::Failed(reason) => this.failure = Some(reason),
                            Update::SignedOut => this.status = "Signing in again …".into(),
                            Update::Models(models) => {
                                this.models = models;
                                this.refresh_windows(cx);
                            }
                            Update::Created(id) => this.select_thread(id, cx),
                            Update::Reply { key, result } => {
                                if !this.usage.reply(&key, &result) {
                                    this.local.reply(&key, &result);
                                }
                            }
                            Update::PlainChat(progress) => this.local.progress(progress),
                        }
                    }
                    cx.notify();
                });
                if alive.is_err() {
                    break;
                }
            }
        })
        .detach();
        let main =
            crate::composer::ComposerState::new("Ask anything, @ to add files, / for commands", cx);
        cx.subscribe(&main.input, |this, _, _: &Submitted, cx| {
            this.send_message(cx)
        })
        .detach();
        let local = crate::local_views::LocalState::new(cx);
        let split = crate::split::SplitState::new(cx);
        Self {
            split,
            local,
            extras: crate::extra_views::ExtrasState::default(),
            usage: crate::usage_views::UsageState::default(),
            tabs: crate::tabs::TabsState::default(),
            tab: Tab::Threads,
            main,
            search: cx.new(|cx| TextInput::new("Search threads", cx)),
            status: "Connecting to the T5 server …".into(),
            shell: Shell::default(),
            selected: None,
            chat: None,
            chat_scroll: gpui::ScrollHandle::new(),
            failure: None,
            draft_project: None,
            models: Vec::new(),
            access: "full-access",
        }
    }

    pub(crate) fn select_thread(&mut self, id: String, cx: &mut Context<Self>) {
        let changed = self.selected.as_deref() != Some(id.as_str());
        if changed {
            self.chat = None;
        }
        // The thread open on the right moves to the left rather than showing twice.
        if self.split.thread_id.as_deref() == Some(id.as_str()) {
            self.chat = self.split.chat.take();
            self.split.thread_id = None;
        }
        self.selected = Some(id);
        if changed {
            self.sync_chats(cx);
        }
        self.tab = Tab::Threads;
        cx.notify();
    }

    fn send_message(&mut self, cx: &mut Context<Self>) {
        let text = self.main.text(cx);
        if text.is_empty() {
            return;
        }
        self.failure = None;
        let picked = self.main.selection();
        match self.selected.clone() {
            Some(thread_id) => crate::server::send(Request::Send {
                thread_id,
                text,
                attachments: serde_json::Value::Null,
                model: picked,
            }),
            None => {
                let Some(project_id) = self.new_thread_project() else {
                    self.failure = Some("Add a project in T5 Code Electron first.".into());
                    cx.notify();
                    return;
                };
                let Some(model) = picked
                    .or_else(|| t5_client::default_model(&self.shell, &project_id, &self.models))
                else {
                    self.failure = Some("No model is available: set up a provider first.".into());
                    cx.notify();
                    return;
                };
                crate::server::send(Request::CreateThread {
                    project_id,
                    text,
                    attachments: serde_json::Value::Null,
                    model,
                    runtime_mode: self.access.to_owned(),
                    interaction_mode: if self.main.plan { "plan" } else { "default" }.into(),
                });
                self.main.plan = false;
            }
        }
        self.main.clear(cx);
        cx.notify();
    }

    /// The project a message without a selected thread starts a thread in.
    pub(crate) fn new_thread_project(&self) -> Option<String> {
        self.draft_project.clone().or_else(|| {
            self.shell
                .projects
                .iter()
                .find(|project| !project.archived)
                .map(|project| project.id.clone())
        })
    }

    pub(crate) fn new_thread(&mut self, project_id: Option<String>, cx: &mut Context<Self>) {
        if self.selected.take().is_some() {
            self.sync_chats(cx);
        }
        self.chat = None;
        self.draft_project = project_id.or_else(|| self.new_thread_project());
        self.main.picked = None;
        self.tab = Tab::Threads;
        cx.notify();
    }

    /// The model the composer shows: the picked one, else the thread's, else the default.
    fn current_model_label(&self) -> String {
        let selection = self.current_selection();
        crate::composer::model_label(self.main.picked.as_ref(), selection.as_ref(), &self.models)
    }

    /// The model the main composer would send with when nothing is picked.
    fn current_selection(&self) -> Option<serde_json::Value> {
        match &self.selected {
            Some(id) => self
                .shell
                .threads
                .iter()
                .find(|thread| &thread.id == id)
                .and_then(|thread| thread.model.clone()),
            None => self
                .new_thread_project()
                .and_then(|project| t5_client::default_model(&self.shell, &project, &self.models)),
        }
    }

    /// The access mode the composer shows: the thread's, or the one for a new thread.
    pub(crate) fn thread_access(&self, thread_id: Option<&str>) -> String {
        thread_id
            .and_then(|id| self.shell.threads.iter().find(|thread| thread.id == id))
            .map_or_else(
                || self.access.to_owned(),
                |thread| thread.runtime_mode.clone(),
            )
    }

    /// Changes a thread's access mode, or the one new threads start with.
    pub(crate) fn set_access(&mut self, thread_id: Option<String>, mode: &'static str) {
        match thread_id {
            Some(thread_id) => {
                if let Some(thread) = self.shell.threads.iter_mut().find(|t| t.id == thread_id) {
                    thread.runtime_mode = mode.to_owned();
                }
                crate::server::send(Request::SetRuntimeMode {
                    thread_id,
                    runtime_mode: mode.to_owned(),
                });
            }
            None => self.access = mode,
        }
    }

    fn stop_run(&mut self, cx: &mut Context<Self>) {
        if let Some(thread_id) = self.selected.clone() {
            crate::server::send(Request::Stop { thread_id });
        }
        cx.notify();
    }

    /// Projects with their latest threads, filtered by the search field.
    fn project_list(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let query = self.search.read(cx).text().to_lowercase();
        let now = now_millis();
        let mut list = div().flex().flex_col().gap(px(2.));
        for project in self
            .shell
            .projects
            .iter()
            .filter(|project| !project.archived)
        {
            let threads: Vec<_> = self
                .shell
                .threads
                .iter()
                .filter(|thread| {
                    thread.project_id == project.id
                        && !thread.archived
                        && (query.is_empty() || thread.title.to_lowercase().contains(&query))
                })
                .take(THREADS_PER_PROJECT)
                .collect();
            if !query.is_empty() && threads.is_empty() {
                continue;
            }
            list = list.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .h(px(32.))
                    .px(px(10.))
                    .rounded(px(6.))
                    .text_size(px(14.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(c(S.muted_foreground))
                    .child(icon(icon_path!("folder"), 16., S.muted_foreground))
                    .child(div().flex_1().truncate().child(project.title.clone()))
                    .child({
                        let project_id = project.id.clone();
                        div()
                            .id(gpui::ElementId::Name(format!("new-{}", project.id).into()))
                            .flex()
                            .items_center()
                            .justify_center()
                            .size(px(22.))
                            .rounded(px(5.))
                            .hover(|el| el.bg(c(S.sidebar_row_hover)))
                            .child(icon(icon_path!("square-pen"), 14., S.muted_foreground))
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                this.new_thread(Some(project_id.clone()), cx);
                            }))
                    }),
            );
            for thread in threads {
                let id = thread.id.clone();
                let selected = self.selected.as_deref() == Some(thread.id.as_str());
                let hovered = self.split.hovered_row.as_deref() == Some(thread.id.as_str());
                let hover_id = thread.id.clone();
                let split_id = thread.id.clone();
                let window_id = thread.id.clone();
                let dragged = crate::split::DraggedThread {
                    id: thread.id.clone(),
                    title: if thread.title.is_empty() {
                        "New thread".to_owned()
                    } else {
                        thread.title.clone()
                    },
                };
                list = list.child(
                    div()
                        .id(gpui::ElementId::Name(
                            format!("thread-{}", thread.id).into(),
                        ))
                        .flex()
                        .items_center()
                        .gap(px(10.))
                        .h(px(36.))
                        .pl(px(36.))
                        .pr(px(10.))
                        .rounded(px(6.))
                        .text_size(px(14.))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(c(S.sidebar_foreground))
                        .when(selected, |el| el.bg(c(S.sidebar_row_active)))
                        .hover(|el| el.bg(c(S.sidebar_row_hover)))
                        .child(div().flex_1().min_w_0().truncate().child(
                            if thread.title.is_empty() {
                                "New thread".to_owned()
                            } else {
                                thread.title.clone()
                            },
                        ))
                        .when(!hovered, |el| {
                            el.child(
                                div()
                                    .flex_shrink_0()
                                    .min_w(px(32.))
                                    .flex()
                                    .justify_end()
                                    .text_size(px(12.))
                                    .font_weight(FontWeight::NORMAL)
                                    .text_color(c(S.secondary_label))
                                    .child(relative_time(&thread.updated_at, now)),
                            )
                        })
                        .when(hovered, |el| {
                            el.child(
                                crate::split::icon_button(
                                    "row-split",
                                    icon_path!("columns-2"),
                                    "Open in split view",
                                )
                                .on_click(cx.listener(
                                    move |this, _: &ClickEvent, _, cx| {
                                        cx.stop_propagation();
                                        this.open_split(split_id.clone(), cx);
                                    },
                                )),
                            )
                            .child(
                                crate::split::icon_button(
                                    "row-window",
                                    icon_path!("external-link"),
                                    "Open in new window",
                                )
                                .on_click(cx.listener(
                                    move |this, _: &ClickEvent, _, cx| {
                                        cx.stop_propagation();
                                        this.open_window(window_id.clone(), cx);
                                    },
                                )),
                            )
                        })
                        .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                            if *hovered {
                                this.split.hovered_row = Some(hover_id.clone());
                            } else if this.split.hovered_row.as_deref() == Some(hover_id.as_str()) {
                                this.split.hovered_row = None;
                            }
                            cx.notify();
                        }))
                        .on_drag(dragged, |dragged, _, _, cx| cx.new(|_| dragged.clone()))
                        .on_mouse_down(gpui::MouseButton::Middle, {
                            let id = id.clone();
                            cx.listener(move |this, _: &gpui::MouseDownEvent, _, cx| {
                                this.open_in_new_tab(id.clone(), cx);
                            })
                        })
                        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                            this.select_thread(id.clone(), cx);
                        })),
                );
            }
        }
        list
    }

    /// The title bar: the T5 mark and history arrows over the sidebar, the segmented
    /// "Threads | Chats" toggle, a drag area and the window buttons.
    fn title_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let segment = |tab: Tab, id: &'static str, path: &'static str, label: &'static str| {
            let active =
                self.tab == tab || (tab == Tab::Threads && !matches!(self.tab, Tab::Chats));
            div()
                .id(id)
                .flex()
                .items_center()
                .gap(px(6.))
                .h(px(24.))
                .px(px(10.))
                .rounded(px(5.))
                .text_size(px(13.))
                .font_weight(FontWeight::MEDIUM)
                .map(|el| {
                    if active {
                        el.bg(c(S.accent)).text_color(c(S.foreground)).shadow_xs()
                    } else {
                        el.text_color(c(S.muted_foreground))
                            .hover(|el| el.text_color(c(S.foreground)))
                    }
                })
                .child(icon(
                    path,
                    14.,
                    if active {
                        S.foreground
                    } else {
                        S.muted_foreground
                    },
                ))
                .child(label)
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.tab = tab;
                    cx.notify();
                }))
        };
        div()
            .flex()
            .items_center()
            .h(px(40.))
            .flex_shrink_0()
            .bg(c(S.sidebar))
            .border_b_1()
            .border_color(c(S.sidebar_border))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .pl(px(14.))
                    .child(
                        div()
                            .text_size(px(14.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .mr(px(8.))
                            .child("T5"),
                    )
                    .child(icon(icon_path!("arrow-left"), 14., S.muted_foreground))
                    .child(div().w(px(8.)))
                    .child(icon(icon_path!("arrow-right"), 14., S.muted_foreground))
                    .child(div().w(px(1.)).h(px(16.)).mx(px(10.)).bg(c(S.border)))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(2.))
                            .p(px(2.))
                            .rounded(px(7.))
                            .bg(c(S.muted))
                            .border_1()
                            .border_color(c(S.border))
                            .child(segment(
                                Tab::Threads,
                                "seg-threads",
                                icon_path!("messages-square"),
                                "Threads",
                            ))
                            .child(segment(
                                Tab::Chats,
                                "seg-chats",
                                icon_path!("message-circle"),
                                "Chats",
                            )),
                    ),
            )
            .child(
                div()
                    .flex_1()
                    .h_full()
                    .window_control_area(WindowControlArea::Drag),
            )
            .child(caption("min", "\u{E921}", WindowControlArea::Min, false))
            .child(caption("max", "\u{E922}", WindowControlArea::Max, false))
            .child(caption("close", "\u{E8BB}", WindowControlArea::Close, true))
    }

    fn sidebar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let current = self.tab;
        let footer_button =
            |id: &'static str, path: &'static str, tab: Tab, cx: &mut Context<Self>| {
                div()
                    .id(id)
                    .flex()
                    .items_center()
                    .justify_center()
                    .size(px(32.))
                    .rounded(px(6.))
                    .hover(|el| el.bg(c(S.sidebar_row_hover)))
                    .when(current == tab, |el| el.bg(c(S.sidebar_row_active)))
                    .child(icon(path, 16., S.muted_foreground))
                    .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                        this.tab = tab;
                        cx.notify();
                    }))
            };
        div()
            .flex()
            .flex_col()
            .w(px(256.))
            .h_full()
            .flex_shrink_0()
            .bg(c(S.sidebar))
            .text_color(c(S.sidebar_foreground))
            .border_r_1()
            .border_color(c(S.sidebar_border))
            .p(px(8.))
            .gap(px(4.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .child(
                        div()
                            .flex()
                            .flex_1()
                            .min_w_0()
                            .items_center()
                            .gap(px(8.))
                            .h(px(32.))
                            .px(px(8.))
                            .rounded(px(6.))
                            .text_size(px(14.))
                            .hover(|el| el.bg(c(S.sidebar_row_hover)))
                            .child(icon(icon_path!("search"), 16., S.muted_foreground))
                            .child(div().flex_1().min_w_0().child(self.search.clone())),
                    )
                    .child(
                        div()
                            .id("new-thread")
                            .flex()
                            .items_center()
                            .justify_center()
                            .size(px(28.))
                            .flex_shrink_0()
                            .rounded(px(6.))
                            .hover(|el| el.bg(c(S.sidebar_row_hover)))
                            .child(icon(icon_path!("square-pen"), 16., S.muted_foreground))
                            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                                this.new_thread(None, cx);
                            })),
                    ),
            )
            .when(!self.status.is_empty(), |el| {
                el.child(
                    div()
                        .px(px(8.))
                        .pt(px(6.))
                        .text_size(px(13.))
                        .text_color(c(S.muted_foreground))
                        .child(self.status.clone()),
                )
            })
            .child(
                div()
                    .id("projects")
                    .flex_1()
                    .min_h_0()
                    .pt(px(6.))
                    .overflow_y_scroll()
                    .child(self.project_list(cx)),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(2.))
                    .pt(px(4.))
                    .child(footer_button(
                        "open-settings",
                        icon_path!("settings"),
                        Tab::LocalModels,
                        cx,
                    ))
                    .child(footer_button(
                        "open-usage",
                        icon_path!("chart-no-axes-column"),
                        Tab::Usage,
                        cx,
                    )),
            )
    }

    fn threads_page(&self, cx: &mut Context<Self>) -> AnyElement {
        let thread = self
            .selected
            .as_ref()
            .and_then(|id| self.shell.threads.iter().find(|thread| &thread.id == id));
        let chat = self
            .chat
            .as_ref()
            .filter(|chat| Some(&chat.thread_id) == self.selected.as_ref());
        let body: AnyElement = match (thread, chat) {
            (None, _) => div()
                .flex_1()
                .flex()
                .items_center()
                .justify_center()
                .flex_col()
                .gap(px(8.))
                .child(
                    div()
                        .text_size(px(28.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child("What should we build?"),
                )
                .when_some(
                    self.new_thread_project()
                        .and_then(|id| self.shell.projects.iter().find(|project| project.id == id)),
                    |el, project| {
                        el.child(
                            div()
                                .text_size(px(13.))
                                .text_color(c(P.muted_foreground))
                                .child(format!("New thread in {}", project.title)),
                        )
                    },
                )
                .into_any_element(),
            (Some(thread), chat) => crate::timeline::chat_body(
                "chat",
                true,
                chat,
                thread.status != "idle",
                &self.chat_scroll,
            ),
        };
        let running = thread.is_some_and(|thread| thread.status != "idle");
        div()
            .flex()
            .flex_col()
            .flex_1()
            .h_full()
            .min_h_0()
            .when_some(thread, |el, thread| {
                // In split view the left half's close button sits at the header's right end.
                let split = self.split.thread_id.is_some();
                el.child(
                    self.thread_header(Some(thread), running)
                        .when(split, |el| el.pr(px(48.))),
                )
            })
            .child(body)
            .when_some(self.failure.clone(), |el, failure| {
                el.child(
                    div()
                        .mx_auto()
                        .w_full()
                        .max_w(px(crate::timeline::CHAT_MAX_WIDTH))
                        .px(px(24.))
                        .pb(px(6.))
                        .text_size(px(12.))
                        .text_color(c(P.destructive))
                        .child(failure),
                )
            })
            .child(self.composer(running, cx))
            .into_any_element()
    }

    /// The chat header both halves of the split share: the `project / thread` breadcrumb and
    /// whether a run is going; callers add their buttons at the end.
    pub(crate) fn thread_header(
        &self,
        thread: Option<&t5_client::ThreadSummary>,
        running: bool,
    ) -> gpui::Div {
        let project = thread
            .and_then(|thread| {
                self.shell
                    .projects
                    .iter()
                    .find(|project| project.id == thread.project_id)
            })
            .map(|project| project.title.trim().to_owned())
            .filter(|title| !title.is_empty());
        let title = thread
            .map(|thread| thread.title.trim())
            .filter(|title| !title.is_empty())
            .unwrap_or("New thread")
            .to_owned();
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .h(px(48.))
            .flex_shrink_0()
            .px(px(20.))
            .border_b_1()
            .border_color(c(P.border))
            .bg(c(P.background))
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_w_0()
                    .items_center()
                    .gap(px(6.))
                    .text_size(px(14.))
                    .when_some(project, |el, project| {
                        el.child(
                            div()
                                .flex_shrink()
                                .min_w_0()
                                .truncate()
                                .text_color(c(P.muted_foreground))
                                .child(project),
                        )
                        .child(
                            div()
                                .text_color(c(P.muted_foreground))
                                .opacity(0.5)
                                .child("/"),
                        )
                    })
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(c(P.foreground))
                            .child(title),
                    ),
            )
            .when(running, |el| {
                el.child(
                    div()
                        .flex_shrink_0()
                        .text_size(px(12.))
                        .text_color(c(P.muted_foreground))
                        .child("Working …"),
                )
            })
    }

    fn composer(&self, running: bool, cx: &mut Context<Self>) -> impl IntoElement {
        let access = self.thread_access(self.selected.as_deref());
        crate::composer::render(
            "main",
            &self.main,
            &self.models,
            self.current_model_label(),
            crate::composer::context_for(
                self.main.picked.as_ref(),
                self.current_selection().as_ref(),
                &self.models,
                self.chat
                    .as_ref()
                    .filter(|chat| Some(&chat.thread_id) == self.selected.as_ref()),
            ),
            access,
            match &self.selected {
                Some(id) => self
                    .shell
                    .threads
                    .iter()
                    .any(|thread| &thread.id == id && thread.interaction_mode == "plan"),
                None => self.main.plan,
            },
            running,
            crate::composer::Actions {
                state: |this: &mut Self| &mut this.main,
                send: |this, cx| this.send_message(cx),
                stop: |this, cx| this.stop_run(cx),
                set_access: |this, mode, _| {
                    let thread = this.selected.clone();
                    this.set_access(thread, mode);
                },
                set_plan: |this, plan, _| match this.selected.clone() {
                    Some(thread_id) => crate::server::send(Request::SetInteractionMode {
                        thread_id,
                        interaction_mode: if plan { "plan" } else { "default" }.into(),
                    }),
                    None => this.main.plan = plan,
                },
            },
            cx,
        )
    }
}

/// A Windows caption button; the glyphs are Segoe Fluent Icons, as in Windows 11's own.
pub(crate) fn caption(
    id: &'static str,
    glyph: &'static str,
    area: WindowControlArea,
    close: bool,
) -> impl IntoElement {
    div()
        .id(id)
        .flex()
        .items_center()
        .justify_center()
        .w(px(46.))
        .h_full()
        .text_size(px(10.))
        .font_family("Segoe Fluent Icons")
        .text_color(c(P.muted_foreground))
        .hover(move |el| {
            if close {
                el.bg(c(0xe81123ff)).text_color(c(0xffffffff))
            } else {
                el.bg(c(P.accent)).text_color(c(P.foreground))
            }
        })
        .window_control_area(area)
        .child(glyph)
}

pub(crate) fn pill(path: &'static str, label: impl Into<gpui::SharedString>) -> impl IntoElement {
    let label: gpui::SharedString = label.into();
    div()
        .flex()
        .items_center()
        .gap(px(6.))
        .h(px(28.))
        .px(px(8.))
        .rounded(px(6.))
        .text_size(px(13.))
        .text_color(c(P.muted_foreground))
        .hover(|el| el.bg(c(P.accent)).text_color(c(P.foreground)))
        .child(icon(path, 14., P.muted_foreground))
        .child(label)
        .child(icon(icon_path!("chevron-down"), 12., P.muted_foreground))
}

/// Milliseconds since the Unix epoch.
fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

/// The sidebar's compact age, as `compactSidebarTimeLabel`: "now", "5m", "3h", "2d".
pub(crate) fn relative_time(iso: &str, now: i64) -> String {
    let Some(then) = t5_client::iso_millis(iso) else {
        return String::new();
    };
    let seconds = (now - then).max(0) / 1000;
    match seconds {
        0..60 => "now".into(),
        60..3600 => format!("{}m", seconds / 60),
        3600..86400 => format!("{}h", seconds / 3600),
        _ => format!("{}d", seconds / 86400),
    }
}

impl Render for Workspace {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.sync_tabs();
        let body = match self.tab {
            Tab::Threads => {
                let left = self.threads_page(cx);
                self.split_page(left, cx)
            }
            Tab::Chats => self.chats_page(cx),
            Tab::LocalModels => self.local_models_page(cx),
            Tab::Connections => self.connections_page(cx),
            Tab::Labs => self.labs_page(cx),
            Tab::Usage => self.usage_page(cx),
        };
        div()
            .flex()
            .flex_col()
            .size_full()
            .bg(c(P.background))
            .text_color(c(P.foreground))
            .font_family(crate::timeline::SANS)
            .child(self.title_bar(cx))
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_h_0()
                    .child(self.sidebar(cx))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .flex_1()
                            .min_w_0()
                            .min_h_0()
                            .children(self.tabs_bar(cx))
                            .child(
                                div()
                                    .relative()
                                    .flex()
                                    .flex_1()
                                    .min_w_0()
                                    .min_h_0()
                                    .child(body)
                                    .children(self.split_drop_zone(cx)),
                            ),
                    ),
            )
            .children(self.tab_menu(cx))
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn sidebar_ages_are_compact() {
        let now = t5_client::iso_millis("2026-12-17T12:00:00.000Z").unwrap();
        let at = |iso| super::relative_time(iso, now);
        assert_eq!(at("2026-12-17T11:59:30.000Z"), "now");
        assert_eq!(at("2026-12-17T11:55:00.000Z"), "5m");
        assert_eq!(at("2026-12-17T09:00:00.000Z"), "3h");
        assert_eq!(at("2026-12-15T12:00:00.000Z"), "2d");
        assert_eq!(at("not a date"), "");
    }
}
