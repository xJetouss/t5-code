//! The workspace: the title bar with the tabs and window buttons, the sidebar, and the page of
//! the selected tab. Sizes follow the web app (`h-9` title bar, 272 px sidebar, `max-w-3xl`
//! composer, 13 px rows).

use gpui::{
    AnyElement, AppContext as _, ClickEvent, Context, Entity, FontWeight, InteractiveElement,
    IntoElement, ParentElement, Render, StatefulInteractiveElement, Styled, Window,
    WindowControlArea, div, prelude::FluentBuilder, px, svg,
};

use std::time::Duration;

use crate::server::{Chat, Host, Request, Shell, Update};
use crate::text_input::{Submitted, TextInput};
use crate::theme::{P, c};

macro_rules! icon_path {
    ($name:literal) => {
        concat!("icons/", $name, ".svg")
    };
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Tab {
    Threads,
    Workflows,
    Agents,
}

pub struct Workspace {
    tab: Tab,
    composer: Entity<TextInput>,
    search: Entity<TextInput>,
    status: String,
    shell: Shell,
    host: Option<Host>,
    selected: Option<String>,
    chat: Option<Chat>,
    chat_scroll: gpui::ScrollHandle,
    /// The last failed command, shown above the composer until the next send.
    failure: Option<String>,
    /// The project a new thread goes to while no thread is selected.
    draft_project: Option<String>,
    models: Vec<t5_client::ModelChoice>,
    /// The model picked in the composer; None keeps the thread's (or the default).
    picked_model: Option<t5_client::ModelChoice>,
    model_menu: bool,
    /// Runtime mode for new threads.
    access: &'static str,
}

/// Runtime modes in the order the access pill cycles through them, with their labels.
const ACCESS_MODES: [(&str, &str); 4] = [
    ("full-access", "Full access"),
    ("auto-accept-edits", "Accept edits"),
    ("approval-required", "Supervised"),
    ("auto", "Auto"),
];

/// Threads shown under each project before "Show more", as in the web sidebar.
const THREADS_PER_PROJECT: usize = 6;

fn icon(path: &'static str, size: f32, color: u32) -> impl IntoElement {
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
                if batch.is_empty() {
                    continue;
                }
                let alive = this.update(cx, |this, cx| {
                    for update in batch {
                        match update {
                            Update::Status(text) => this.status = text,
                            Update::Connected => this.status = "Loading threads …".into(),
                            Update::Shell(shell) => {
                                this.status.clear();
                                this.shell = shell;
                            }
                            Update::Host(host) => this.host = Some(host),
                            Update::Chat(chat) => {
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
                            Update::Models(models) => this.models = models,
                            Update::Created(id) => this.select_thread(id, cx),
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
        let composer =
            cx.new(|cx| TextInput::new("Ask anything, @ to add files, / for commands", cx));
        cx.subscribe(&composer, |this, _, _: &Submitted, cx| {
            this.send_message(cx)
        })
        .detach();
        Self {
            tab: Tab::Threads,
            composer,
            search: cx.new(|cx| TextInput::new("Search threads", cx)),
            status: "Connecting to the T5 server …".into(),
            shell: Shell::default(),
            host: None,
            selected: None,
            chat: None,
            chat_scroll: gpui::ScrollHandle::new(),
            failure: None,
            draft_project: None,
            models: Vec::new(),
            picked_model: None,
            model_menu: false,
            access: "full-access",
        }
    }

    fn select_thread(&mut self, id: String, cx: &mut Context<Self>) {
        if self.selected.as_deref() != Some(id.as_str()) {
            self.chat = None;
            crate::server::send(Request::OpenChat(id.clone()));
        }
        self.selected = Some(id);
        self.tab = Tab::Threads;
        cx.notify();
    }

    fn send_message(&mut self, cx: &mut Context<Self>) {
        let text = self.composer.read(cx).text().trim().to_owned();
        if text.is_empty() {
            return;
        }
        self.failure = None;
        let picked = self
            .picked_model
            .as_ref()
            .map(t5_client::ModelChoice::selection);
        match self.selected.clone() {
            Some(thread_id) => crate::server::send(Request::Send {
                thread_id,
                text,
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
                    model,
                    runtime_mode: self.access.to_owned(),
                    interaction_mode: "default".into(),
                });
            }
        }
        self.composer.update(cx, |input, cx| input.clear(cx));
        cx.notify();
    }

    /// The project a message without a selected thread starts a thread in.
    fn new_thread_project(&self) -> Option<String> {
        self.draft_project.clone().or_else(|| {
            self.shell
                .projects
                .iter()
                .find(|project| !project.archived)
                .map(|project| project.id.clone())
        })
    }

    fn new_thread(&mut self, project_id: Option<String>, cx: &mut Context<Self>) {
        if self.selected.take().is_some() {
            crate::server::send(Request::CloseChat);
        }
        self.chat = None;
        self.draft_project = project_id.or_else(|| self.new_thread_project());
        self.picked_model = None;
        self.tab = Tab::Threads;
        cx.notify();
    }

    /// The model the composer shows: the picked one, else the thread's, else the default.
    fn current_model_label(&self) -> String {
        let selection = match &self.picked_model {
            Some(choice) => return choice.name.clone(),
            None => match &self.selected {
                Some(id) => self
                    .shell
                    .threads
                    .iter()
                    .find(|thread| &thread.id == id)
                    .and_then(|thread| thread.model.clone()),
                None => self.new_thread_project().and_then(|project| {
                    t5_client::default_model(&self.shell, &project, &self.models)
                }),
            },
        };
        let Some(selection) = selection else {
            return "Model".into();
        };
        let slug = selection["model"].as_str().unwrap_or_default();
        self.models
            .iter()
            .find(|choice| {
                choice.slug == slug && selection["instanceId"] == choice.instance_id.as_str()
            })
            .map(|choice| choice.name.clone())
            .unwrap_or_else(|| slug.to_owned())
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
                    .h(px(28.))
                    .px(px(8.))
                    .text_size(px(13.))
                    .font_weight(FontWeight::MEDIUM)
                    .child(icon(icon_path!("folder"), 14., P.muted_foreground))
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
                            .hover(|el| el.bg(c(P.sidebar_row_hover)))
                            .child(icon(icon_path!("square-pen"), 13., P.muted_foreground))
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                this.new_thread(Some(project_id.clone()), cx);
                            }))
                    }),
            );
            for thread in threads {
                let id = thread.id.clone();
                let selected = self.selected.as_deref() == Some(thread.id.as_str());
                list = list.child(
                    div()
                        .id(gpui::ElementId::Name(
                            format!("thread-{}", thread.id).into(),
                        ))
                        .flex()
                        .items_center()
                        .h(px(28.))
                        .pl(px(28.))
                        .pr(px(8.))
                        .rounded(px(6.))
                        .text_size(px(13.))
                        .text_color(c(if selected {
                            P.foreground
                        } else {
                            P.sidebar_foreground
                        }))
                        .when(selected, |el| el.bg(c(P.sidebar_row_active)))
                        .hover(|el| el.bg(c(P.sidebar_row_hover)))
                        .child(div().truncate().child(if thread.title.is_empty() {
                            "New thread".to_owned()
                        } else {
                            thread.title.clone()
                        }))
                        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                            this.select_thread(id.clone(), cx);
                        })),
                );
            }
        }
        list
    }

    fn tab_button(
        &self,
        tab: Tab,
        path: &'static str,
        id: &'static str,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let active = self.tab == tab;
        div()
            .id(id)
            .flex()
            .items_center()
            .justify_center()
            .size(px(28.))
            .rounded(px(6.))
            .when(active, |el| el.bg(c(P.secondary)))
            .hover(|el| el.bg(c(P.accent)))
            .child(icon(
                path,
                14.,
                if active {
                    P.foreground
                } else {
                    P.muted_foreground
                },
            ))
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.tab = tab;
                cx.notify();
            }))
    }

    fn title_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .flex()
            .items_center()
            .h(px(36.))
            .flex_shrink_0()
            .bg(c(P.sidebar))
            .border_b_1()
            .border_color(c(P.sidebar_border))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .pl(px(12.))
                    .child(
                        div()
                            .text_size(px(13.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .mr(px(6.))
                            .child("T5 Code"),
                    )
                    .child(icon(icon_path!("arrow-left"), 14., P.muted_foreground))
                    .child(div().w(px(6.)))
                    .child(icon(icon_path!("arrow-right"), 14., P.muted_foreground))
                    .child(div().w(px(1.)).h(px(16.)).mx(px(8.)).bg(c(P.border)))
                    .child(self.tab_button(
                        Tab::Threads,
                        icon_path!("messages-square"),
                        "tab-threads",
                        cx,
                    ))
                    .child(self.tab_button(
                        Tab::Workflows,
                        icon_path!("calendar-days"),
                        "tab-workflows",
                        cx,
                    ))
                    .child(self.tab_button(Tab::Agents, icon_path!("bot"), "tab-agents", cx)),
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
        div()
            .flex()
            .flex_col()
            .w(px(272.))
            .h_full()
            .flex_shrink_0()
            .bg(c(P.sidebar))
            .border_r_1()
            .border_color(c(P.sidebar_border))
            .p(px(8.))
            .gap(px(6.))
            .child(gauges(self.host))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .px(px(8.))
                    .rounded(px(6.))
                    .bg(c(P.input))
                    .child(icon(icon_path!("search"), 14., P.muted_foreground))
                    .child(div().flex_1().child(self.search.clone())),
            )
            .child(sidebar_row(
                "new-thread",
                icon_path!("square-pen"),
                "New thread",
            ))
            .child(
                div()
                    .text_size(px(12.))
                    .text_color(c(P.muted_foreground))
                    .px(px(8.))
                    .pt(px(8.))
                    .child("All projects"),
            )
            .when(!self.status.is_empty(), |el| {
                el.child(
                    div()
                        .px(px(8.))
                        .text_size(px(13.))
                        .text_color(c(P.muted_foreground))
                        .child(self.status.clone()),
                )
            })
            .child(
                div()
                    .id("projects")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .child(self.project_list(cx)),
            )
            .child(sidebar_row("settings", icon_path!("settings"), "Settings"))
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
                        .text_size(px(24.))
                        .font_weight(FontWeight::MEDIUM)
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
            (Some(_), Some(chat)) if chat.loaded => {
                let mut column = div()
                    .mx_auto()
                    .w_full()
                    .max_w(px(768.))
                    .flex()
                    .flex_col()
                    .gap(px(16.))
                    .py(px(20.))
                    .px(px(24.));
                if chat.messages.is_empty() {
                    column = column.child(
                        div()
                            .text_size(px(13.))
                            .text_color(c(P.muted_foreground))
                            .child("No messages yet."),
                    );
                }
                for message in &chat.messages {
                    column = column.child(message_view(message));
                }
                div()
                    .id("chat")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .track_scroll(&self.chat_scroll)
                    .child(column)
                    .into_any_element()
            }
            (Some(_), _) => div()
                .flex_1()
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(13.))
                .text_color(c(P.muted_foreground))
                .child("Loading the chat …")
                .into_any_element(),
        };
        let running = thread.is_some_and(|thread| thread.status != "idle");
        div()
            .flex()
            .flex_col()
            .flex_1()
            .h_full()
            .min_h_0()
            .when_some(thread, |el, thread| {
                el.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .h(px(48.))
                        .px(px(20.))
                        .border_b_1()
                        .border_color(c(P.border))
                        .text_size(px(14.))
                        .font_weight(FontWeight::MEDIUM)
                        .child(div().truncate().child(thread.title.clone()))
                        .when(running, |el| {
                            el.child(
                                div()
                                    .text_size(px(12.))
                                    .font_weight(FontWeight::NORMAL)
                                    .text_color(c(P.muted_foreground))
                                    .child("Working …"),
                            )
                        }),
                )
            })
            .child(body)
            .when_some(self.failure.clone(), |el, failure| {
                el.child(
                    div()
                        .mx_auto()
                        .w_full()
                        .max_w(px(768.))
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

    fn composer(&self, running: bool, cx: &mut Context<Self>) -> impl IntoElement {
        let menu = self.model_menu.then(|| {
            let mut list = div()
                .id("model-menu")
                .mx_auto()
                .w_full()
                .max_w(px(768.))
                .max_h(px(280.))
                .overflow_y_scroll()
                .mb(px(6.))
                .p(px(4.))
                .rounded(px(t5_theme::RADIUS_PX))
                .bg(c(P.popover))
                .border_1()
                .border_color(c(P.border))
                .flex()
                .flex_col();
            if self.models.is_empty() {
                list = list.child(
                    div()
                        .px(px(8.))
                        .py(px(6.))
                        .text_size(px(13.))
                        .text_color(c(P.muted_foreground))
                        .child("No providers are ready."),
                );
            }
            let mut provider = String::new();
            for (index, choice) in self.models.iter().enumerate() {
                if choice.provider != provider {
                    provider = choice.provider.clone();
                    list = list.child(
                        div()
                            .px(px(8.))
                            .pt(px(6.))
                            .pb(px(2.))
                            .text_size(px(11.))
                            .text_color(c(P.muted_foreground))
                            .child(provider.clone()),
                    );
                }
                let picked = self.picked_model.as_ref() == Some(choice);
                let choice = choice.clone();
                list = list.child(
                    div()
                        .id(("model", index))
                        .px(px(8.))
                        .py(px(5.))
                        .rounded(px(5.))
                        .text_size(px(13.))
                        .when(picked, |el| el.bg(c(P.accent)))
                        .hover(|el| el.bg(c(P.accent)))
                        .child(choice.name.clone())
                        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                            this.picked_model = Some(choice.clone());
                            this.model_menu = false;
                            cx.notify();
                        })),
                );
            }
            list
        });
        div().w_full().px(px(24.)).pb(px(20.)).children(menu).child(
            div()
                .mx_auto()
                .w_full()
                .max_w(px(768.))
                .flex()
                .flex_col()
                .gap(px(6.))
                .px(px(12.))
                .pt(px(10.))
                .pb(px(8.))
                .rounded(px(t5_theme::RADIUS_PX + 8.))
                .bg(c(P.card))
                .border_1()
                .border_color(c(P.border))
                .child(self.composer.clone())
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(2.))
                        .child(
                            div()
                                .id("model-pill")
                                .child(pill(icon_path!("sparkles"), self.current_model_label()))
                                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                                    this.model_menu = !this.model_menu;
                                    cx.notify();
                                })),
                        )
                        .child(
                            div()
                                .id("access-pill")
                                .child(pill(
                                    icon_path!("shield-off"),
                                    ACCESS_MODES
                                        .iter()
                                        .find(|(mode, _)| *mode == self.access)
                                        .map_or("Full access", |(_, label)| label)
                                        .to_owned(),
                                ))
                                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                                    let index = ACCESS_MODES
                                        .iter()
                                        .position(|(mode, _)| *mode == this.access)
                                        .unwrap_or(0);
                                    this.access = ACCESS_MODES[(index + 1) % ACCESS_MODES.len()].0;
                                    cx.notify();
                                })),
                        )
                        .child(div().flex_1())
                        .child(
                            div()
                                .id("send")
                                .flex()
                                .items_center()
                                .justify_center()
                                .size(px(28.))
                                .rounded_full()
                                .bg(c(P.primary))
                                .child(if running {
                                    icon(icon_path!("square"), 12., P.primary_foreground)
                                } else {
                                    icon(icon_path!("arrow-up"), 15., P.primary_foreground)
                                })
                                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                    if running && this.composer.read(cx).text().trim().is_empty() {
                                        this.stop_run(cx);
                                    } else {
                                        this.send_message(cx);
                                    }
                                })),
                        ),
                ),
        )
    }
}

/// One chat message: the user's on the right in a bubble, the agent's as plain text.
/// Adds alpha 0x26 to an `0xRRGGBBAA` colour, for diff bands.
fn tint(rgba: u32) -> gpui::Hsla {
    c((rgba & 0xffff_ff00) | 0x26)
}

/// A tool row: status mark, what ran, then output, a plan or the diff.
fn tool_view(tool: &t5_client::ToolCall) -> AnyElement {
    use t5_client::{DiffLine, ToolKind};
    let failed = tool.status == "failed" || tool.status == "declined";
    let running = tool.status == "inProgress" || tool.status == "in_progress";
    let mono = |el: gpui::Div| {
        el.font_family("Consolas")
            .text_size(px(12.))
            .line_height(px(18.))
    };
    let mut header = div()
        .flex()
        .items_center()
        .gap(px(6.))
        .text_size(px(13.))
        .text_color(c(P.muted_foreground));
    if tool.kind != ToolKind::Notice {
        header = header.child(
            div()
                .text_color(c(if failed {
                    P.destructive
                } else {
                    P.muted_foreground
                }))
                .child(if failed {
                    "✕"
                } else if running {
                    "◌"
                } else {
                    "✓"
                }),
        );
    }
    if !tool.title.is_empty() {
        header = header.child(
            div()
                .font_weight(FontWeight::MEDIUM)
                .child(tool.title.clone()),
        );
    }
    let detail = div()
        .min_w_0()
        .truncate()
        .text_color(c(if tool.title == "Error" {
            P.destructive
        } else {
            P.foreground
        }))
        .child(tool.detail.lines().next().unwrap_or_default().to_owned());
    header = header.child(if tool.kind == ToolKind::Command {
        mono(detail)
    } else {
        detail
    });
    if tool.kind == ToolKind::FileChange {
        header = header
            .child(
                div()
                    .text_color(c(P.success))
                    .child(format!("+{}", tool.additions)),
            )
            .child(
                div()
                    .text_color(c(P.destructive))
                    .child(format!("−{}", tool.deletions)),
            );
    }
    let mut column = div().flex().flex_col().gap(px(4.)).child(header);
    match tool.kind {
        ToolKind::Command if !tool.output.is_empty() => {
            column = column.child(
                mono(div())
                    .px(px(10.))
                    .py(px(6.))
                    .rounded(px(6.))
                    .bg(c(P.muted))
                    .text_color(c(P.muted_foreground))
                    .child(tool.output.clone()),
            );
        }
        ToolKind::Todo => {
            column = column.child(
                div()
                    .text_size(px(13.))
                    .pl(px(18.))
                    .child(tool.output.clone()),
            );
        }
        ToolKind::FileChange if !tool.diff.is_empty() => {
            let mut lines = mono(div())
                .flex()
                .flex_col()
                .py(px(4.))
                .rounded(px(6.))
                .bg(c(P.muted))
                .overflow_hidden();
            for diff in tool.diff.iter().take(200) {
                let (text, color, band) = match diff {
                    DiffLine::Hunk(text) => (text.clone(), P.info, None),
                    DiffLine::Added(text) => {
                        (format!("+ {text}"), P.foreground, Some(tint(P.success)))
                    }
                    DiffLine::Removed(text) => {
                        (format!("- {text}"), P.foreground, Some(tint(P.destructive)))
                    }
                    DiffLine::Context(text) => (format!("  {text}"), P.muted_foreground, None),
                };
                lines = lines.child(
                    div()
                        .px(px(10.))
                        .text_color(c(color))
                        .when_some(band, |el, band| el.bg(band))
                        .child(text),
                );
            }
            if tool.diff.len() > 200 {
                lines = lines.child(
                    div()
                        .px(px(10.))
                        .text_color(c(P.muted_foreground))
                        .child(format!("… {} more lines", tool.diff.len() - 200)),
                );
            }
            column = column.child(lines);
        }
        _ => {}
    }
    column.into_any_element()
}

fn message_view(message: &t5_client::ChatMessage) -> AnyElement {
    if let Some(tool) = &message.tool {
        return tool_view(tool);
    }
    let text = if message.text.is_empty() && message.streaming {
        "…".to_owned()
    } else {
        message.text.clone()
    };
    if message.role == "user" {
        div()
            .flex()
            .justify_end()
            .child(
                div()
                    .max_w(px(600.))
                    .px(px(12.))
                    .py(px(8.))
                    .rounded(px(t5_theme::RADIUS_PX + 4.))
                    .bg(c(P.secondary))
                    .text_size(px(14.))
                    .text_color(c(P.foreground))
                    .child(text),
            )
            .into_any_element()
    } else {
        markdown_view(&text)
    }
}

/// Spans as one wrapping text with bold, italic, code, link and strike styles.
fn styled_spans(spans: &[t5_client::markdown::Span]) -> gpui::StyledText {
    let mut text = String::new();
    let mut highlights = Vec::new();
    for span in spans {
        let start = text.len();
        text.push_str(&span.text);
        let mut style = gpui::HighlightStyle::default();
        if span.bold {
            style.font_weight = Some(FontWeight::BOLD);
        }
        if span.italic {
            style.font_style = Some(gpui::FontStyle::Italic);
        }
        if span.code {
            style.background_color = Some(c(P.muted));
        }
        if span.link.is_some() {
            style.color = Some(c(P.primary));
            style.underline = Some(gpui::UnderlineStyle {
                thickness: px(1.),
                ..Default::default()
            });
        }
        if span.strike {
            style.strikethrough = Some(gpui::StrikethroughStyle {
                thickness: px(1.),
                ..Default::default()
            });
        }
        if style != gpui::HighlightStyle::default() {
            highlights.push((start..text.len(), style));
        }
    }
    gpui::StyledText::new(text).with_highlights(highlights)
}

/// An answer's Markdown: headings, paragraphs, lists, quotes, code blocks, rules and tables.
fn markdown_view(text: &str) -> AnyElement {
    use t5_client::markdown::Block;
    let mut column = div()
        .flex()
        .flex_col()
        .gap(px(8.))
        .text_size(px(14.))
        .line_height(px(22.))
        .text_color(c(P.foreground));
    for block in t5_client::markdown::parse(text) {
        let element: AnyElement = match block {
            Block::Paragraph(spans) => div().child(styled_spans(&spans)).into_any_element(),
            Block::Heading(level, spans) => div()
                .text_size(px(match level {
                    1 => 20.,
                    2 => 17.,
                    _ => 15.,
                }))
                .font_weight(FontWeight::SEMIBOLD)
                .child(styled_spans(&spans))
                .into_any_element(),
            Block::ListItem {
                marker,
                depth,
                spans,
            } => div()
                .flex()
                .gap(px(6.))
                .pl(px(depth as f32 * 18.))
                .child(
                    div()
                        .flex_shrink_0()
                        .text_color(c(P.muted_foreground))
                        .child(marker),
                )
                .child(div().flex_1().child(styled_spans(&spans)))
                .into_any_element(),
            Block::Quote(spans) => div()
                .pl(px(12.))
                .border_l_2()
                .border_color(c(P.border))
                .text_color(c(P.muted_foreground))
                .child(styled_spans(&spans))
                .into_any_element(),
            Block::Code { text, .. } => div()
                .px(px(12.))
                .py(px(10.))
                .rounded(px(t5_theme::RADIUS_PX))
                .bg(c(P.muted))
                .font_family("Consolas")
                .text_size(px(13.))
                .line_height(px(19.))
                .child(text)
                .into_any_element(),
            Block::Rule => div().h(px(1.)).bg(c(P.border)).into_any_element(),
            Block::Table(rows) => {
                let mut table = div()
                    .flex()
                    .flex_col()
                    .border_1()
                    .border_color(c(P.border))
                    .rounded(px(6.));
                for (index, row) in rows.into_iter().enumerate() {
                    let mut line = div()
                        .flex()
                        .when(index > 0, |el| el.border_t_1().border_color(c(P.border)));
                    for cell in row {
                        line = line.child(
                            div()
                                .flex_1()
                                .px(px(10.))
                                .py(px(4.))
                                .when(index == 0, |el| el.font_weight(FontWeight::SEMIBOLD))
                                .child(styled_spans(&cell)),
                        );
                    }
                    table = table.child(line);
                }
                table.into_any_element()
            }
        };
        column = column.child(element);
    }
    column.into_any_element()
}

fn page(title: &'static str, path: &'static str, text: &'static str) -> AnyElement {
    div()
        .flex()
        .flex_col()
        .flex_1()
        .h_full()
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(8.))
                .h(px(48.))
                .px(px(20.))
                .border_b_1()
                .border_color(c(P.border))
                .child(icon(path, 16., P.foreground))
                .child(
                    div()
                        .text_size(px(14.))
                        .font_weight(FontWeight::MEDIUM)
                        .child(title),
                ),
        )
        .child(
            div()
                .p(px(20.))
                .text_size(px(13.))
                .text_color(c(P.muted_foreground))
                .child(text),
        )
        .into_any_element()
}

/// A Windows caption button; the glyphs are Segoe Fluent Icons, as in Windows 11's own.
fn caption(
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

fn sidebar_row(id: &'static str, path: &'static str, label: &'static str) -> impl IntoElement {
    div()
        .id(id)
        .flex()
        .items_center()
        .gap(px(8.))
        .h(px(30.))
        .px(px(8.))
        .rounded(px(6.))
        .text_size(px(13.))
        .hover(|el| el.bg(c(P.sidebar_row_hover)))
        .child(icon(path, 14., P.foreground))
        .child(label)
}

fn pill(path: &'static str, label: impl Into<gpui::SharedString>) -> impl IntoElement {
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

/// The GPU (or CPU) and RAM load above the sidebar, as in the web app's `HostUsageGauges`.
fn gauges(host: Option<Host>) -> impl IntoElement {
    let gauge = |path: &'static str, label: &'static str, value: f32| {
        let tone = if value >= 0.9 {
            P.destructive
        } else if value >= 0.75 {
            P.warning
        } else {
            P.foreground
        };
        div()
            .flex()
            .items_center()
            .gap(px(4.))
            .child(icon(path, 14., P.muted_foreground))
            .child(
                // A bar in place of the web app's ring.
                div()
                    .w(px(28.))
                    .h(px(4.))
                    .rounded_full()
                    .bg(c(P.muted))
                    .child(
                        div()
                            .h_full()
                            .rounded_full()
                            .w(px(28. * value.clamp(0., 1.)))
                            .bg(c(tone)),
                    ),
            )
            .child(format!("{label} {} %", (value * 100.).round() as i32))
    };
    let mut row = div()
        .flex()
        .items_center()
        .gap(px(12.))
        .px(px(8.))
        .h(px(24.))
        .text_size(px(12.))
        .font_weight(FontWeight::MEDIUM)
        .text_color(c(P.muted_foreground));
    if let Some(host) = host {
        if let Some(gpu) = host.gpu {
            row = row.child(gauge(icon_path!("monitor"), "GPU", gpu));
        } else if let Some(cpu) = host.cpu {
            row = row.child(gauge(icon_path!("monitor"), "CPU", cpu));
        }
        row = row.child(gauge(icon_path!("memory-stick"), "RAM", host.ram));
    }
    row
}

impl Render for Workspace {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let body = match self.tab {
            Tab::Threads => self.threads_page(cx),
            Tab::Workflows => page(
                "Workflows this week",
                icon_path!("calendar-days"),
                "Scheduled tasks by day, with the agent that runs each.",
            ),
            Tab::Agents => page(
                "Agents",
                icon_path!("bot"),
                "Your agents, the agent store, and agents at work.",
            ),
        };
        div()
            .flex()
            .flex_col()
            .size_full()
            .bg(c(P.background))
            .text_color(c(P.foreground))
            .font_family("Segoe UI")
            .child(self.title_bar(cx))
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_h_0()
                    .child(self.sidebar(cx))
                    .child(body),
            )
    }
}
