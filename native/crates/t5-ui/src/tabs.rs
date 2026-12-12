//! Tabs above the page, as the web app's `AppTabsBar`: a tab holds a thread or a page, the
//! shown thread or page fills the active tab, a middle click on a sidebar thread opens it in a
//! new tab, a middle click or X on a tab closes it, and + starts a new thread in a new tab.

use gpui::{
    ClickEvent, Context, FontWeight, InteractiveElement, IntoElement, MouseButton,
    MouseDownEvent, ParentElement, StatefulInteractiveElement, Styled, div,
    prelude::FluentBuilder, px,
};

use crate::theme::{P, c};
use crate::views::{Tab, Workspace, icon};

macro_rules! icon_path {
    ($name:literal) => {
        concat!("icons/", $name, ".svg")
    };
}

#[derive(Clone, PartialEq, Eq)]
pub enum AppTab {
    /// A thread, or a new thread before it has an id.
    Thread(Option<String>),
    Page(Tab),
}

pub struct TabsState {
    pub tabs: Vec<AppTab>,
    pub active: usize,
}

impl Default for TabsState {
    fn default() -> Self {
        Self {
            tabs: vec![AppTab::Thread(None)],
            active: 0,
        }
    }
}

fn page_label(tab: Tab) -> (&'static str, &'static str) {
    match tab {
        Tab::Threads => (icon_path!("messages-square"), "Threads"),
        Tab::Workflows => (icon_path!("calendar-days"), "Workflows"),
        Tab::Agents => (icon_path!("bot"), "Agents"),
        Tab::Chats => (icon_path!("message-circle"), "Chats"),
        Tab::Training => (icon_path!("graduation-cap"), "Training"),
        Tab::LocalModels | Tab::Connections => (icon_path!("settings"), "Settings"),
    }
}

impl Workspace {
    /// What the page shows now, as a tab.
    fn current_tab(&self) -> AppTab {
        match self.tab {
            Tab::Threads => AppTab::Thread(self.selected.clone()),
            other => AppTab::Page(other),
        }
    }

    /// The shown thread or page fills the active tab (`show` in the web store).
    pub(crate) fn sync_tabs(&mut self) {
        let current = self.current_tab();
        let tabs = &mut self.tabs;
        if let Some(index) = tabs.tabs.iter().position(|tab| *tab == current) {
            tabs.active = index;
        } else if let Some(slot) = tabs.tabs.get_mut(tabs.active) {
            *slot = current;
        } else {
            tabs.tabs.push(current);
            tabs.active = tabs.tabs.len() - 1;
        }
    }

    fn show_tab(&mut self, index: usize, cx: &mut Context<Self>) {
        let Some(tab) = self.tabs.tabs.get(index).cloned() else {
            return;
        };
        self.tabs.active = index;
        match tab {
            AppTab::Thread(Some(id)) => self.select_thread(id, cx),
            AppTab::Thread(None) => {
                self.tab = Tab::Threads;
                self.selected = None;
                self.chat = None;
                self.sync_chats(cx);
            }
            AppTab::Page(page) => self.tab = page,
        }
        cx.notify();
    }

    /// Opens a thread in a new tab next to the active one.
    pub(crate) fn open_in_new_tab(&mut self, id: String, cx: &mut Context<Self>) {
        let tab = AppTab::Thread(Some(id.clone()));
        let index = match self.tabs.tabs.iter().position(|known| *known == tab) {
            Some(index) => index,
            None => {
                let at = (self.tabs.active + 1).min(self.tabs.tabs.len());
                self.tabs.tabs.insert(at, tab);
                at
            }
        };
        self.tabs.active = index;
        self.select_thread(id, cx);
    }

    fn close_tab(&mut self, index: usize, cx: &mut Context<Self>) {
        if index >= self.tabs.tabs.len() {
            return;
        }
        self.tabs.tabs.remove(index);
        if self.tabs.tabs.is_empty() {
            self.tabs.tabs.push(AppTab::Thread(None));
        }
        if index < self.tabs.active || self.tabs.active >= self.tabs.tabs.len() {
            self.tabs.active = self.tabs.active.saturating_sub(1);
        }
        if index == self.tabs.active || index <= self.tabs.active {
            let active = self.tabs.active;
            self.show_tab(active, cx);
        }
        cx.notify();
    }

    fn new_tab(&mut self, cx: &mut Context<Self>) {
        self.tabs.tabs.push(AppTab::Thread(None));
        let last = self.tabs.tabs.len() - 1;
        self.show_tab(last, cx);
    }

    fn tab_title(&self, tab: &AppTab) -> (&'static str, String) {
        match tab {
            AppTab::Thread(None) => (icon_path!("message-circle"), "New thread".into()),
            AppTab::Thread(Some(id)) => (
                icon_path!("message-circle"),
                self.shell
                    .threads
                    .iter()
                    .find(|thread| thread.id == *id)
                    .map(|thread| thread.title.trim().to_owned())
                    .filter(|title| !title.is_empty())
                    .unwrap_or_else(|| "New thread".into()),
            ),
            AppTab::Page(page) => {
                let (path, label) = page_label(*page);
                (path, label.into())
            }
        }
    }

    pub(crate) fn tabs_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let split_id = self.split.thread_id.clone();
        let mut bar = div()
            .id("app-tabs")
            .flex()
            .items_end()
            .h(px(40.))
            .flex_shrink_0()
            .px(px(8.))
            .pt(px(8.))
            .overflow_x_scroll()
            .bg(c(P.muted & 0xffff_ff00 | 0x99));
        for (index, tab) in self.tabs.tabs.iter().enumerate() {
            let active = index == self.tabs.active;
            let (path, title) = self.tab_title(tab);
            let in_split = matches!(tab, AppTab::Thread(Some(id)) if split_id.as_deref() == Some(id.as_str()));
            let group: gpui::SharedString = format!("app-tab-{index}").into();
            bar = bar.child(
                div()
                    .id(("app-tab", index))
                    .group(group.clone())
                    .relative()
                    .flex()
                    .flex_shrink()
                    .items_center()
                    .gap(px(8.))
                    .h(px(32.))
                    .w(px(192.))
                    .min_w(px(112.))
                    .pl(px(12.))
                    .pr(px(6.))
                    .rounded_t(px(8.))
                    .text_size(px(12.))
                    .map(|el| {
                        if active {
                            el.bg(c(P.background))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(c(P.foreground))
                        } else {
                            el.text_color(c(P.muted_foreground)).hover(|el| {
                                el.bg(c(P.background & 0xffff_ff00 | 0x80))
                                    .text_color(c(P.foreground))
                            })
                        }
                    })
                    .child(icon(
                        path,
                        14.,
                        if active { P.primary } else { P.muted_foreground },
                    ))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_ellipsis()
                            .child(title),
                    )
                    .when(in_split, |el| el.child(icon(icon_path!("columns-2"), 12., P.primary)))
                    .child(
                        div()
                            .id(("app-tab-close", index))
                            .flex()
                            .items_center()
                            .justify_center()
                            .size(px(20.))
                            .rounded(px(4.))
                            .hover(|el| el.bg(c(P.foreground & 0xffff_ff00 | 0x1a)))
                            .when(!active, |el| {
                                el.invisible().group_hover(group.clone(), |el| el.visible())
                            })
                            .child(icon(icon_path!("x"), 12., P.muted_foreground))
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                cx.stop_propagation();
                                this.close_tab(index, cx);
                            })),
                    )
                    .when(!active, |el| {
                        el.child(
                            div()
                                .absolute()
                                .top(px(8.))
                                .bottom(px(8.))
                                .right_0()
                                .w(px(1.))
                                .bg(c(P.border)),
                        )
                    })
                    .on_mouse_down(
                        MouseButton::Middle,
                        cx.listener(move |this, _: &MouseDownEvent, _, cx| this.close_tab(index, cx)),
                    )
                    .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| this.show_tab(index, cx))),
            );
        }
        bar.child(
            div()
                .id("app-tab-new")
                .flex()
                .items_center()
                .justify_center()
                .ml(px(4.))
                .mb(px(4.))
                .size(px(24.))
                .flex_shrink_0()
                .rounded(px(6.))
                .hover(|el| el.bg(c(P.foreground & 0xffff_ff00 | 0x1a)))
                .child(icon(icon_path!("plus"), 16., P.muted_foreground))
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.new_tab(cx))),
        )
    }
}
