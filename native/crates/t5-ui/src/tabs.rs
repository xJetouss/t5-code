//! Tabs above the page, as the web app's `AppTabsBar`: a tab holds a thread or a page, the
//! shown thread or page fills the active tab, middle click opens (sidebar) or closes (tab), tabs
//! drag to reorder, right click has split view, new window and close; Labs turns them off.

use std::path::PathBuf;

use gpui::{
    AnyElement, AppContext as _, ClickEvent, Context, DragMoveEvent, FontWeight,
    InteractiveElement, IntoElement, MouseButton, MouseDownEvent, ParentElement, Pixels, Point,
    Render, StatefulInteractiveElement, Styled, Window, anchored, deferred, div,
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
    /// Settings › Labs › Tabs (on by default, as on the web).
    pub enabled: bool,
    /// The tab whose context menu is open, and where.
    pub menu: Option<(usize, Point<Pixels>)>,
    /// Where a dragged tab would land: before or after this tab.
    pub drop: Option<(usize, bool)>,
}

impl Default for TabsState {
    fn default() -> Self {
        let enabled = load_labs();
        Self {
            tabs: vec![AppTab::Thread(None)],
            active: 0,
            enabled,
            menu: None,
            drop: None,
        }
    }
}

fn labs_file() -> Option<PathBuf> {
    crate::server::data_home().map(|home| home.join("native-ui-labs.json"))
}

/// The Labs tabs switch, kept per device like the web app's tab store.
fn load_labs() -> bool {
    let value = labs_file()
        .and_then(|file| std::fs::read_to_string(file).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .unwrap_or_default();
    value["tabs"].as_bool().unwrap_or(true)
}

impl TabsState {
    pub fn save_labs(&self) {
        if let Some(file) = labs_file() {
            let body = serde_json::json!({"tabs": self.enabled});
            let _ = std::fs::write(file, body.to_string());
        }
    }

    /// `move`: puts tab `from` before or after tab `to`, keeping the active tab active.
    pub fn move_tab(&mut self, from: usize, to: usize, after: bool) {
        if from == to || from >= self.tabs.len() || to >= self.tabs.len() {
            return;
        }
        let active = self.tabs[self.active.min(self.tabs.len() - 1)].clone();
        let tab = self.tabs.remove(from);
        let target = if from < to { to - 1 } else { to };
        let at = if after { target + 1 } else { target };
        self.tabs.insert(at.min(self.tabs.len()), tab);
        self.active = self
            .tabs
            .iter()
            .position(|known| *known == active)
            .unwrap_or(0);
    }
}

/// A tab being dragged to a new place.
#[derive(Clone)]
pub(crate) struct DraggedTab {
    index: usize,
    title: String,
}

impl Render for DraggedTab {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .max_w(px(192.))
            .px(px(10.))
            .py(px(5.))
            .rounded(px(6.))
            .bg(c(P.popover))
            .border_1()
            .border_color(c(P.border))
            .text_size(px(12.))
            .text_color(c(P.foreground))
            .truncate()
            .child(self.title.clone())
    }
}

fn page_label(tab: Tab) -> (&'static str, &'static str) {
    match tab {
        Tab::Threads => (icon_path!("messages-square"), "Threads"),
        Tab::Chats => (icon_path!("message-circle"), "Chats"),
        Tab::Usage => (icon_path!("gauge"), "Usage"),
        Tab::LocalModels | Tab::Connections | Tab::Labs => (icon_path!("settings"), "Settings"),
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

    /// `closeOthers`: keeps this tab and the one in split view.
    fn close_other_tabs(&mut self, index: usize, cx: &mut Context<Self>) {
        let Some(keep) = self.tabs.tabs.get(index).cloned() else {
            return;
        };
        let split = self.split.thread_id.clone();
        self.tabs.tabs.retain(|tab| {
            *tab == keep
                || matches!(tab, AppTab::Thread(Some(id)) if split.as_deref() == Some(id.as_str()))
        });
        let at = self
            .tabs
            .tabs
            .iter()
            .position(|tab| *tab == keep)
            .unwrap_or(0);
        self.show_tab(at, cx);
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

    pub(crate) fn tabs_bar(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        if !self.tabs.enabled {
            return None;
        }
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
            let in_split =
                matches!(tab, AppTab::Thread(Some(id)) if split_id.as_deref() == Some(id.as_str()));
            let group: gpui::SharedString = format!("app-tab-{index}").into();
            let dragged = DraggedTab {
                index,
                title: title.clone(),
            };
            let drop_side = self
                .tabs
                .drop
                .filter(|(at, _)| *at == index)
                .map(|(_, after)| after);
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
                        if active {
                            P.primary
                        } else {
                            P.muted_foreground
                        },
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
                    .when(in_split, |el| {
                        el.child(icon(icon_path!("columns-2"), 12., P.primary))
                    })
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
                    .when_some(drop_side, |el, after| {
                        el.child(
                            div()
                                .absolute()
                                .top(px(4.))
                                .bottom(px(4.))
                                .w(px(2.))
                                .rounded_full()
                                .bg(c(P.primary))
                                .map(|el| {
                                    if after {
                                        el.right(px(-1.))
                                    } else {
                                        el.left(px(-1.))
                                    }
                                }),
                        )
                    })
                    .on_drag(dragged, |dragged, _, _, cx| cx.new(|_| dragged.clone()))
                    .on_drag_move(cx.listener(
                        move |this, event: &DragMoveEvent<DraggedTab>, _, cx| {
                            let bounds = event.bounds;
                            let position = event.event.position;
                            let next = if bounds.contains(&position) {
                                Some((index, position.x > bounds.origin.x + bounds.size.width / 2.))
                            } else if this.tabs.drop.is_some_and(|(at, _)| at == index) {
                                None
                            } else {
                                return;
                            };
                            if this.tabs.drop != next {
                                this.tabs.drop = next;
                                cx.notify();
                            }
                        },
                    ))
                    .on_drop(cx.listener(move |this, dragged: &DraggedTab, _, cx| {
                        let after = this.tabs.drop.take().is_some_and(|(_, after)| after);
                        this.tabs.move_tab(dragged.index, index, after);
                        cx.notify();
                    }))
                    .on_mouse_down(
                        MouseButton::Middle,
                        cx.listener(move |this, _: &MouseDownEvent, _, cx| {
                            this.close_tab(index, cx)
                        }),
                    )
                    .on_mouse_down(
                        MouseButton::Right,
                        cx.listener(move |this, event: &MouseDownEvent, _, cx| {
                            this.tabs.menu = Some((index, event.position));
                            cx.notify();
                        }),
                    )
                    .on_click(
                        cx.listener(move |this, _: &ClickEvent, _, cx| this.show_tab(index, cx)),
                    ),
            );
        }
        Some(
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
            ),
        )
    }

    /// The tab's context menu: split view and new window for threads, then close, close others
    /// and hide tabs, as in `AppTabsBar`.
    pub(crate) fn tab_menu(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (index, position) = self.tabs.menu?;
        let tab = self.tabs.tabs.get(index)?.clone();
        let item = |id: &'static str, path: &'static str, label: &'static str| {
            div()
                .id(id)
                .flex()
                .items_center()
                .gap(px(8.))
                .h(px(28.))
                .px(px(8.))
                .rounded(px(4.))
                .text_size(px(13.))
                .hover(|el| el.bg(c(P.accent)))
                .child(icon(path, 14., P.muted_foreground))
                .child(label)
        };
        let separator = || div().h(px(1.)).my(px(4.)).mx(px(-4.)).bg(c(P.border));
        let mut menu = div()
            .id("app-tab-menu")
            .flex()
            .flex_col()
            .min_w(px(200.))
            .p(px(4.))
            .rounded(px(8.))
            .border_1()
            .border_color(c(P.border))
            .bg(c(P.popover))
            .text_color(c(P.popover_foreground))
            .shadow_lg()
            .on_mouse_down_out(cx.listener(|this, _: &MouseDownEvent, _, cx| {
                this.tabs.menu = None;
                cx.notify();
            }));
        if let AppTab::Thread(Some(id)) = &tab {
            let split = id.clone();
            let window = id.clone();
            menu = menu
                .child(
                    item(
                        "tab-menu-split",
                        icon_path!("columns-2"),
                        "Open in split view",
                    )
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, _, cx| {
                            this.tabs.menu = None;
                            this.split.column = false;
                            this.open_split(split.clone(), cx);
                        },
                    )),
                )
                .child(
                    item(
                        "tab-menu-window",
                        icon_path!("app-window"),
                        "Open in new window",
                    )
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, _, cx| {
                            this.tabs.menu = None;
                            this.open_window(window.clone(), cx);
                        },
                    )),
                )
                .child(separator());
        }
        menu = menu
            .child(
                item("tab-menu-close", icon_path!("x"), "Close tab").on_click(cx.listener(
                    move |this, _: &ClickEvent, _, cx| {
                        this.tabs.menu = None;
                        this.close_tab(index, cx);
                    },
                )),
            )
            .child(
                item(
                    "tab-menu-others",
                    icon_path!("x-circle"),
                    "Close other tabs",
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.tabs.menu = None;
                    this.close_other_tabs(index, cx);
                })),
            )
            .child(separator())
            .child(
                item("tab-menu-hide", icon_path!("eye-off"), "Hide tabs").on_click(cx.listener(
                    |this, _: &ClickEvent, _, cx| {
                        this.tabs.menu = None;
                        this.tabs.enabled = false;
                        this.tabs.save_labs();
                        cx.notify();
                    },
                )),
            );
        Some(
            deferred(anchored().position(position).child(menu))
                .with_priority(1)
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(tabs: &[&str], active: usize) -> TabsState {
        TabsState {
            tabs: tabs
                .iter()
                .map(|id| AppTab::Thread(Some((*id).into())))
                .collect(),
            active,
            enabled: true,
            menu: None,
            drop: None,
        }
    }

    fn ids(state: &TabsState) -> Vec<String> {
        state
            .tabs
            .iter()
            .map(|tab| match tab {
                AppTab::Thread(Some(id)) => id.clone(),
                _ => String::new(),
            })
            .collect()
    }

    #[test]
    fn tabs_move_before_or_after_another() {
        let mut tabs = state(&["a", "b", "c", "d"], 1);
        tabs.move_tab(0, 2, true);
        assert_eq!(ids(&tabs), ["b", "c", "a", "d"]);
        assert_eq!(tabs.active, 0, "b stays active");
        tabs.move_tab(3, 0, false);
        assert_eq!(ids(&tabs), ["d", "b", "c", "a"]);
        tabs.move_tab(1, 3, false);
        assert_eq!(ids(&tabs), ["d", "c", "b", "a"]);
    }
}
