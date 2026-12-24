//! Split view and thread windows, as in the web app's `SplitThreadPane` and thread popouts: a
//! second thread beside or below, dropped on any edge; a divider that drags (double-click resets
//! it), maximize and X on each half, and "Open in new window" for a thread of its own.

use std::cell::Cell;
use std::rc::Rc;

use gpui::{
    AnyElement, AppContext as _, Bounds, ClickEvent, Context, FontWeight, InteractiveElement,
    IntoElement, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, ParentElement, Pixels,
    Render, ScrollHandle, StatefulInteractiveElement, Styled, TitlebarOptions, WeakEntity, Window,
    WindowBounds, WindowControlArea, WindowOptions, div, prelude::FluentBuilder, px, relative,
    size,
};

use crate::composer::ComposerState;
use crate::server::{Chat, Request};
use crate::text_input::Submitted;
use crate::theme::{P, c};
use crate::timeline::chat_body;
use crate::views::{Workspace, caption, icon};

macro_rules! icon_path {
    ($name:literal) => {
        concat!("icons/", $name, ".svg")
    };
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Pane {
    Left,
    Right,
}

/// The edge of the chat area a dragged thread lands on (`SplitZone`).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Zone {
    Left,
    Right,
    Top,
    Bottom,
}

impl Zone {
    /// The edge nearest the point, as fractions of the area (`splitZoneAt`).
    pub fn nearest(x: f32, y: f32) -> Zone {
        [
            (Zone::Left, x),
            (Zone::Right, 1. - x),
            (Zone::Top, y),
            (Zone::Bottom, 1. - y),
        ]
        .into_iter()
        .fold((Zone::Left, f32::MAX), |best, entry| {
            if entry.1 < best.1 { entry } else { best }
        })
        .0
    }
}

/// The right half of the split view.
pub struct SplitState {
    pub thread_id: Option<String>,
    pub chat: Option<Chat>,
    pub scroll: ScrollHandle,
    pub composer: ComposerState,
    /// The left half's share of the width.
    pub ratio: f32,
    pub dragging: bool,
    /// The half clicked last, marked so it is clear where the keyboard is.
    pub active: Pane,
    /// Threads open in windows of their own.
    pub windows: Vec<WeakEntity<ThreadWindow>>,
    /// The sidebar row under the mouse, which shows the split and window buttons.
    pub hovered_row: Option<String>,
    /// Where a dragged sidebar thread would land, while it is over the chat area.
    pub drop_hover: Option<Zone>,
    /// One above the other (`splitDirection: "column"`) instead of side by side.
    pub column: bool,
    /// Where the split area was drawn last, for dragging the divider.
    pub bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
}

impl SplitState {
    pub fn new(cx: &mut Context<Workspace>) -> Self {
        let composer = ComposerState::new("Ask anything, @ to add files, / for commands", cx);
        cx.subscribe(
            &composer.input,
            |this: &mut Workspace, _, _: &Submitted, cx| this.send_split(cx),
        )
        .detach();
        Self {
            thread_id: None,
            chat: None,
            scroll: ScrollHandle::new(),
            composer,
            ratio: 0.5,
            dragging: false,
            active: Pane::Left,
            windows: Vec::new(),
            hovered_row: None,
            drop_hover: None,
            column: false,
            bounds: Rc::new(Cell::new(None)),
        }
    }

    /// The open thread windows, dropping the closed ones; true when one was dropped.
    pub fn prune_windows(&mut self, cx: &gpui::App) -> bool {
        let before = self.windows.len();
        let open: Vec<gpui::WindowId> = cx.windows().iter().map(|w| w.window_id()).collect();
        // A closed window's view can outlive it for a moment, so the window list decides.
        self.windows.retain(|window| {
            window.upgrade().is_some_and(|window| {
                window
                    .read(cx)
                    .handle
                    .is_some_and(|handle| open.contains(&handle.window_id()))
            })
        });
        self.windows.len() != before
    }

    pub fn window_threads(&self, cx: &gpui::App) -> Vec<String> {
        self.windows
            .iter()
            .filter_map(|window| window.upgrade())
            .map(|window| window.read(cx).thread_id.clone())
            .collect()
    }
}

impl Workspace {
    /// Keeps the chats of the main thread, the split half and the thread windows open.
    pub(crate) fn sync_chats(&mut self, cx: &mut Context<Self>) {
        self.split.prune_windows(cx);
        let mut ids: Vec<String> = Vec::new();
        let windows = self.split.window_threads(cx);
        for id in self
            .selected
            .iter()
            .chain(self.split.thread_id.iter())
            .chain(windows.iter())
        {
            if !ids.contains(id) {
                ids.push(id.clone());
            }
        }
        crate::server::send(Request::OpenChats(ids));
    }

    /// Hands a chat update to the half or window that shows it; true for the main thread.
    pub(crate) fn route_chat(&mut self, chat: &Chat, cx: &mut Context<Self>) {
        if self.split.thread_id.as_deref() == Some(chat.thread_id.as_str()) {
            let grew = grew(self.split.chat.as_ref(), chat);
            self.split.chat = Some(chat.clone());
            if grew {
                self.split.scroll.scroll_to_bottom();
            }
        }
        for window in self.split.windows.iter().filter_map(|w| w.upgrade()) {
            window.update(cx, |window, cx| {
                if window.thread_id == chat.thread_id {
                    let grew = grew(window.chat.as_ref(), chat);
                    window.chat = Some(chat.clone());
                    if grew {
                        window.scroll.scroll_to_bottom();
                    }
                    cx.notify();
                }
            });
        }
    }

    /// Gives the thread windows their thread's title and whether it is working.
    pub(crate) fn refresh_windows(&mut self, cx: &mut Context<Self>) {
        for window in self.split.windows.iter().filter_map(|w| w.upgrade()) {
            let thread = window.read(cx).thread_id.clone();
            let found = self.shell.threads.iter().find(|t| t.id == thread);
            let title = found.map(|t| t.title.clone()).unwrap_or_default();
            let running = found.is_some_and(|t| t.status != "idle");
            let model = found.and_then(|t| t.model.clone());
            let runtime_mode = found.map(|t| t.runtime_mode.clone());
            let models = self.models.clone();
            window.update(cx, |window, cx| {
                window.title = title;
                window.running = running;
                window.model = model;
                if let Some(mode) = runtime_mode {
                    window.runtime_mode = mode;
                }
                window.models = models;
                cx.notify();
            });
        }
    }

    pub(crate) fn open_split(&mut self, thread_id: String, cx: &mut Context<Self>) {
        if self.selected.as_deref() == Some(thread_id.as_str()) {
            return;
        }
        if self.split.thread_id.as_deref() != Some(thread_id.as_str()) {
            self.split.chat = None;
        }
        self.split.thread_id = Some(thread_id);
        self.split.active = Pane::Right;
        self.tab = crate::views::Tab::Threads;
        self.sync_chats(cx);
        cx.notify();
    }

    /// Opens a dragged thread on an edge (`splitWithDraggedThread`): right or bottom puts it in the
    /// second half; left or top makes it the main thread and moves the current one aside.
    pub(crate) fn split_with(&mut self, zone: Zone, thread_id: String, cx: &mut Context<Self>) {
        self.split.column = matches!(zone, Zone::Top | Zone::Bottom);
        if matches!(zone, Zone::Right | Zone::Bottom) {
            self.open_split(thread_id, cx);
            return;
        }
        let main = self.selected.clone().filter(|main| *main != thread_id);
        self.select_thread(thread_id, cx);
        if let Some(main) = main {
            self.split.chat = None;
            self.split.thread_id = Some(main);
            self.split.active = Pane::Left;
            self.sync_chats(cx);
        }
        cx.notify();
    }

    /// Shown while a sidebar thread is dragged: the chat area, where a drop opens the thread on
    /// the nearest edge (`SplitDropHint`). The half it would take lights up under the pointer.
    pub(crate) fn split_drop_zone(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        cx.has_active_drag().then(|| {
            let hint = self.split.drop_hover.map(|zone| {
                let label = match zone {
                    Zone::Left => "Drop to open on the left",
                    Zone::Right => "Drop to open on the right",
                    Zone::Top => "Drop to open above",
                    Zone::Bottom => "Drop to open below",
                };
                let el = div().absolute().p(px(8.));
                let el = match zone {
                    Zone::Left => el.top_0().bottom_0().left_0().w(relative(0.5)),
                    Zone::Right => el.top_0().bottom_0().right_0().w(relative(0.5)),
                    Zone::Top => el.left_0().right_0().top_0().h(relative(0.5)),
                    Zone::Bottom => el.left_0().right_0().bottom_0().h(relative(0.5)),
                };
                el.child(
                    div()
                        .size_full()
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(12.))
                        .text_size(px(14.))
                        .font_weight(FontWeight::MEDIUM)
                        .border_2()
                        .border_dashed()
                        .border_color(c(P.primary).opacity(0.6))
                        .bg(c(P.primary).opacity(0.1))
                        .text_color(c(P.foreground))
                        .child(label),
                )
            });
            div()
                .id("split-drop")
                .absolute()
                .size_full()
                .children(hint)
                .on_drag_move(cx.listener(
                    |this, event: &gpui::DragMoveEvent<DraggedThread>, _, cx| {
                        let bounds = event.bounds;
                        let position = event.event.position;
                        let zone = bounds.contains(&position).then(|| {
                            let x = f32::from(position.x - bounds.origin.x)
                                / f32::from(bounds.size.width).max(1.);
                            let y = f32::from(position.y - bounds.origin.y)
                                / f32::from(bounds.size.height).max(1.);
                            Zone::nearest(x, y)
                        });
                        if this.split.drop_hover != zone {
                            this.split.drop_hover = zone;
                            cx.notify();
                        }
                    },
                ))
                .on_drop(cx.listener(|this, dragged: &DraggedThread, _, cx| {
                    let zone = this.split.drop_hover.take().unwrap_or(Zone::Right);
                    this.split_with(zone, dragged.id.clone(), cx);
                }))
        })
    }

    pub(crate) fn close_split(&mut self, cx: &mut Context<Self>) {
        self.split.thread_id = None;
        self.split.chat = None;
        self.split.active = Pane::Left;
        self.sync_chats(cx);
        cx.notify();
    }

    /// Closes the left half: the right thread becomes the main one.
    pub(crate) fn close_left(&mut self, cx: &mut Context<Self>) {
        if let Some(id) = self.split.thread_id.take() {
            self.chat = self.split.chat.take();
            self.selected = Some(id);
            self.main.picked = self.split.composer.picked.take();
        }
        self.split.active = Pane::Left;
        self.sync_chats(cx);
        cx.notify();
    }

    /// Opens the right thread as the main one.
    pub(crate) fn maximize_split(&mut self, cx: &mut Context<Self>) {
        self.close_left(cx);
    }

    pub(crate) fn send_split(&mut self, cx: &mut Context<Self>) {
        let text = self.split.composer.text(cx);
        let Some(thread_id) = self.split.thread_id.clone() else {
            return;
        };
        if text.is_empty() {
            return;
        }
        crate::server::send(Request::Send {
            thread_id,
            text,
            attachments: serde_json::Value::Null,
            model: self.split.composer.selection(),
        });
        self.split.composer.clear(cx);
        cx.notify();
    }

    pub(crate) fn stop_split(&mut self, cx: &mut Context<Self>) {
        if let Some(thread_id) = self.split.thread_id.clone() {
            crate::server::send(Request::Stop { thread_id });
        }
        cx.notify();
    }

    /// Opens the thread in a window of its own (or fronts the one it already has).
    pub(crate) fn open_window(&mut self, thread_id: String, cx: &mut Context<Self>) {
        self.split.prune_windows(cx);
        for window in self.split.windows.iter().filter_map(|w| w.upgrade()) {
            if window.read(cx).thread_id == thread_id {
                let handle = window.read(cx).handle;
                if let Some(handle) = handle {
                    let _ = handle.update(cx, |_, window, _| window.activate_window());
                }
                return;
            }
        }
        let bounds = Bounds::centered(None, size(px(760.), px(720.)), cx);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: Some(TitlebarOptions {
                title: Some("T5 Code".into()),
                appears_transparent: true,
                traffic_light_position: Some(gpui::point(px(12.), px(12.))),
            }),
            window_min_size: Some(size(px(420.), px(360.))),
            app_id: Some("t5-code".into()),
            ..Default::default()
        };
        let id = thread_id.clone();
        let opened = cx.open_window(options, move |window, cx| {
            let handle = window.window_handle();
            cx.new(|cx| ThreadWindow::new(id, Some(handle), cx))
        });
        if let Ok(handle) = opened
            && let Ok(entity) = handle.entity(cx)
        {
            if let Some(chat) = self
                .chat
                .clone()
                .filter(|chat| chat.thread_id == thread_id)
                .or_else(|| {
                    self.split
                        .chat
                        .clone()
                        .filter(|chat| chat.thread_id == thread_id)
                })
            {
                entity.update(cx, |window, _| window.chat = Some(chat));
            }
            self.split.windows.push(entity.downgrade());
            self.refresh_windows(cx);
            self.sync_chats(cx);
        }
    }

    /// The threads page, split in two when a second thread is open on the right.
    pub(crate) fn split_page(&self, left: AnyElement, cx: &mut Context<Self>) -> AnyElement {
        let Some(thread_id) = self.split.thread_id.clone() else {
            return left;
        };
        let marker = |pane: Pane| {
            div()
                .absolute()
                .top_0()
                .left_0()
                .right_0()
                .h(px(2.))
                .when(self.split.active == pane, |el| {
                    el.bg(c(P.primary).opacity(0.7))
                })
        };
        let left_pane = div()
            .id("split-left")
            .relative()
            .flex()
            .min_w_0()
            .min_h_0()
            .flex_basis(relative(self.split.ratio))
            .flex_shrink_0()
            .capture_any_mouse_down(cx.listener(|this, _: &MouseDownEvent, _, cx| {
                if this.split.active != Pane::Left {
                    this.split.active = Pane::Left;
                    cx.notify();
                }
            }))
            .child(left)
            .child(marker(Pane::Left))
            .child(
                div()
                    .absolute()
                    .top_0()
                    .right_0()
                    .h(px(48.))
                    .flex()
                    .items_center()
                    .pr(px(8.))
                    .child(
                        icon_button(
                            "maximize-left",
                            icon_path!("maximize-2"),
                            "Show only this thread",
                        )
                        .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.close_split(cx))),
                    )
                    .child(
                        icon_button("close-left", icon_path!("x"), "Close this half").on_click(
                            cx.listener(|this, _: &ClickEvent, _, cx| this.close_left(cx)),
                        ),
                    ),
            );
        let column = self.split.column;
        let handle = div()
            .absolute()
            .map(|el| {
                if column {
                    el.left_0().right_0().top(px(-4.)).h(px(9.))
                } else {
                    el.top_0().bottom_0().left(px(-4.)).w(px(9.))
                }
            })
            .when(self.split.dragging, |el| el.bg(c(P.primary).opacity(0.4)))
            .hover(|el| el.bg(c(P.primary).opacity(0.25)));
        let divider = div()
            .id("split-divider")
            .relative()
            .flex_shrink_0()
            .bg(c(P.border))
            .map(|el| {
                if column {
                    el.h(px(1.)).w_full().cursor_row_resize()
                } else {
                    el.w(px(1.)).h_full().cursor_col_resize()
                }
            })
            .child(handle)
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, event: &MouseDownEvent, _, cx| {
                    if event.click_count >= 2 {
                        this.split.ratio = 0.5;
                    } else {
                        this.split.dragging = true;
                    }
                    cx.notify();
                }),
            );
        let thread = self.shell.threads.iter().find(|t| t.id == thread_id);
        let running = thread.is_some_and(|t| t.status != "idle");
        let buttons = |header: gpui::Div| {
            header
                .pr(px(8.))
                .child(
                    icon_button(
                        "split-maximize",
                        icon_path!("maximize-2"),
                        "Open as the main thread",
                    )
                    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.maximize_split(cx))),
                )
                .child(
                    icon_button("close-right", icon_path!("x"), "Close this half")
                        .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.close_split(cx))),
                )
        };
        let header = self.thread_header(thread, running);
        let right_pane = div()
            .id("split-right")
            .relative()
            .flex()
            .flex_col()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .capture_any_mouse_down(cx.listener(|this, _: &MouseDownEvent, _, cx| {
                if this.split.active != Pane::Right {
                    this.split.active = Pane::Right;
                    cx.notify();
                }
            }))
            .child(buttons(header))
            .child(chat_body(
                "split-chat",
                thread.is_some(),
                self.split.chat.as_ref(),
                running,
                &self.split.scroll,
            ))
            .child(crate::composer::render(
                "split",
                &self.split.composer,
                &self.models,
                crate::composer::model_label(
                    self.split.composer.picked.as_ref(),
                    thread.and_then(|t| t.model.as_ref()),
                    &self.models,
                ),
                crate::composer::context_for(
                    self.split.composer.picked.as_ref(),
                    thread.and_then(|t| t.model.as_ref()),
                    &self.models,
                    self.split.chat.as_ref(),
                ),
                self.thread_access(Some(&thread_id)),
                thread.is_some_and(|t| t.interaction_mode == "plan"),
                running,
                crate::composer::Actions {
                    state: |this: &mut Self| &mut this.split.composer,
                    send: |this, cx| this.send_split(cx),
                    stop: |this, cx| this.stop_split(cx),
                    set_access: |this, mode, _| {
                        let thread = this.split.thread_id.clone();
                        if thread.is_some() {
                            this.set_access(thread, mode);
                        }
                    },
                    set_plan: |this, plan, _| {
                        if let Some(thread_id) = this.split.thread_id.clone() {
                            crate::server::send(Request::SetInteractionMode {
                                thread_id,
                                interaction_mode: if plan { "plan" } else { "default" }.into(),
                            });
                        }
                    },
                },
                cx,
            ))
            .child(marker(Pane::Right));
        div()
            .id("split")
            .relative()
            .flex()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .when(column, |el| el.flex_col())
            .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, _, cx| {
                if !this.split.dragging {
                    return;
                }
                if event.pressed_button != Some(MouseButton::Left) {
                    this.split.dragging = false;
                    cx.notify();
                    return;
                }
                let Some(bounds) = this.split.bounds.get() else {
                    return;
                };
                let (offset, length) = if this.split.column {
                    (event.position.y - bounds.origin.y, bounds.size.height)
                } else {
                    (event.position.x - bounds.origin.x, bounds.size.width)
                };
                if f32::from(length) > 0. {
                    this.split.ratio = (f32::from(offset) / f32::from(length)).clamp(0.25, 0.75);
                    cx.notify();
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|this, _: &MouseUpEvent, _, cx| {
                    if this.split.dragging {
                        this.split.dragging = false;
                        cx.notify();
                    }
                }),
            )
            .child(left_pane)
            .child(divider)
            .child(right_pane)
            .child({
                let cell = self.split.bounds.clone();
                gpui::canvas(move |bounds, _, _| cell.set(Some(bounds)), |_, _, _, _| {})
                    .absolute()
                    .size_full()
            })
            .into_any_element()
    }
}

fn grew(old: Option<&Chat>, new: &Chat) -> bool {
    old.is_none_or(|old| {
        old.thread_id != new.thread_id
            || old.messages.len() != new.messages.len()
            || old.messages.last().map(|m| m.text.len())
                != new.messages.last().map(|m| m.text.len())
    })
}

/// A 24 px icon button, as the web app's `size-6` ghost buttons.
pub(crate) fn icon_button(
    id: &'static str,
    path: &'static str,
    _label: &'static str,
) -> gpui::Stateful<gpui::Div> {
    div()
        .id(id)
        .flex()
        .items_center()
        .justify_center()
        .size(px(24.))
        .flex_shrink_0()
        .rounded(px(6.))
        .hover(|el| el.bg(c(P.accent)))
        .child(icon(path, 14., P.muted_foreground))
}

/// A thread in a window of its own.
pub struct ThreadWindow {
    pub thread_id: String,
    pub title: String,
    pub running: bool,
    pub chat: Option<Chat>,
    pub scroll: ScrollHandle,
    /// The thread's model and access mode, and the models to pick from, from the main window.
    pub model: Option<serde_json::Value>,
    pub runtime_mode: String,
    pub models: Vec<t5_client::ModelChoice>,
    composer: ComposerState,
    pub handle: Option<gpui::AnyWindowHandle>,
}

impl ThreadWindow {
    fn new(
        thread_id: String,
        handle: Option<gpui::AnyWindowHandle>,
        cx: &mut Context<Self>,
    ) -> Self {
        let composer = ComposerState::new("Ask anything, @ to add files, / for commands", cx);
        cx.subscribe(&composer.input, |this: &mut Self, _, _: &Submitted, cx| {
            this.send(cx)
        })
        .detach();
        Self {
            thread_id,
            title: String::new(),
            running: false,
            chat: None,
            scroll: ScrollHandle::new(),
            model: None,
            runtime_mode: "full-access".into(),
            models: Vec::new(),
            composer,
            handle,
        }
    }

    fn send(&mut self, cx: &mut Context<Self>) {
        let text = self.composer.text(cx);
        if text.is_empty() {
            return;
        }
        crate::server::send(Request::Send {
            thread_id: self.thread_id.clone(),
            text,
            attachments: serde_json::Value::Null,
            model: self.composer.selection(),
        });
        self.composer.clear(cx);
    }

    fn set_access(&mut self, mode: &'static str, _cx: &mut Context<Self>) {
        self.runtime_mode = mode.to_owned();
        crate::server::send(Request::SetRuntimeMode {
            thread_id: self.thread_id.clone(),
            runtime_mode: mode.to_owned(),
        });
    }

    fn stop(&mut self, _cx: &mut Context<Self>) {
        crate::server::send(Request::Stop {
            thread_id: self.thread_id.clone(),
        });
    }
}

impl Render for ThreadWindow {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let title = if self.title.trim().is_empty() {
            "New thread".to_owned()
        } else {
            self.title.clone()
        };
        window.set_window_title(&format!("{title} – T5 Code"));
        div()
            .flex()
            .flex_col()
            .size_full()
            .bg(c(P.background))
            .text_color(c(P.foreground))
            .font_family("Segoe UI")
            .child(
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
                            .flex_1()
                            .min_w_0()
                            .h_full()
                            .items_center()
                            .gap(px(8.))
                            .pl(px(12.))
                            .window_control_area(WindowControlArea::Drag)
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(title),
                            )
                            .when(self.running, |el| {
                                el.child(
                                    div()
                                        .text_size(px(12.))
                                        .text_color(c(P.muted_foreground))
                                        .child("Working …"),
                                )
                            }),
                    )
                    .child(caption("min", "\u{E921}", WindowControlArea::Min, false))
                    .child(caption("max", "\u{E922}", WindowControlArea::Max, false))
                    .child(caption("close", "\u{E8BB}", WindowControlArea::Close, true)),
            )
            .child(chat_body(
                "window-chat",
                true,
                self.chat.as_ref(),
                self.running,
                &self.scroll,
            ))
            .child(crate::composer::render(
                "window",
                &self.composer,
                &self.models,
                crate::composer::model_label(
                    self.composer.picked.as_ref(),
                    self.model.as_ref(),
                    &self.models,
                ),
                crate::composer::context_for(
                    self.composer.picked.as_ref(),
                    self.model.as_ref(),
                    &self.models,
                    self.chat.as_ref(),
                ),
                self.runtime_mode.clone(),
                false,
                self.running,
                crate::composer::Actions {
                    state: |this: &mut Self| &mut this.composer,
                    send: Self::send,
                    stop: Self::stop,
                    set_access: Self::set_access,
                    set_plan: |this, plan, _| {
                        crate::server::send(Request::SetInteractionMode {
                            thread_id: this.thread_id.clone(),
                            interaction_mode: if plan { "plan" } else { "default" }.into(),
                        });
                    },
                },
                cx,
            ))
    }
}

/// A sidebar thread being dragged; it follows the pointer as a small pill.
#[derive(Clone)]
pub(crate) struct DraggedThread {
    pub id: String,
    pub title: String,
}

impl Render for DraggedThread {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .max_w(px(240.))
            .px(px(10.))
            .py(px(5.))
            .rounded(px(6.))
            .bg(c(P.popover))
            .border_1()
            .border_color(c(P.border))
            .text_size(px(13.))
            .text_color(c(P.foreground))
            .truncate()
            .child(self.title.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::Zone;

    #[test]
    fn drops_land_on_the_nearest_edge() {
        assert_eq!(Zone::nearest(0.1, 0.5), Zone::Left);
        assert_eq!(Zone::nearest(0.9, 0.5), Zone::Right);
        assert_eq!(Zone::nearest(0.5, 0.05), Zone::Top);
        assert_eq!(Zone::nearest(0.4, 0.97), Zone::Bottom);
    }
}
