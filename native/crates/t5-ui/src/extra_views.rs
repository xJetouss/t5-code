//! Settings › Labs and Settings › Connections with the Android app QR (`AndroidAppSection.tsx`).

use gpui::{
    AnyElement, ClickEvent, Context, FontWeight, InteractiveElement, IntoElement, ParentElement,
    StatefulInteractiveElement, Styled, div, prelude::FluentBuilder, px,
};
use serde_json::Value;

use crate::server::Request;
use crate::theme::{P, c};
use crate::views::{Tab, Workspace, icon};

macro_rules! icon_path {
    ($name:literal) => {
        concat!("icons/", $name, ".svg")
    };
}

/// Every release carries the APK under this name, so the link always gets the newest one.
pub const ANDROID_APK_URL: &str =
    "https://github.com/xJetouss/t5-code/releases/latest/download/T5-Code-android.apk";

/// Settings pages that keep only view state.
#[derive(Default)]
pub struct ExtrasState {
    /// The Android QR in Settings › Connections is open.
    pub(crate) show_qr: bool,
}

pub(crate) fn call(key: &str, tag: &str, payload: Value) {
    crate::server::send(Request::Call {
        key: key.into(),
        tag: tag.into(),
        payload,
    });
}

pub(crate) fn section() -> gpui::Div {
    div()
        .flex()
        .flex_col()
        .gap(px(8.))
        .p(px(12.))
        .rounded(px(12.))
        .border_1()
        .border_color(c(P.border))
}

pub(crate) fn text(size: f32, value: impl Into<gpui::SharedString>) -> gpui::Div {
    div().text_size(px(size)).child(value.into())
}

pub(crate) fn muted(size: f32, value: impl Into<gpui::SharedString>) -> gpui::Div {
    text(size, value).text_color(c(P.muted_foreground))
}

pub(crate) fn button(
    id: &'static str,
    path: &'static str,
    label: impl Into<gpui::SharedString>,
    primary: bool,
) -> gpui::Stateful<gpui::Div> {
    let label = label.into();
    div()
        .id(id)
        .flex()
        .items_center()
        .gap(px(6.))
        .h(px(30.))
        .px(px(10.))
        .rounded(px(8.))
        .text_size(px(13.))
        .font_weight(FontWeight::MEDIUM)
        .map(|el| {
            if primary {
                el.bg(c(P.primary)).text_color(c(P.primary_foreground))
            } else {
                el.border_1()
                    .border_color(c(P.border))
                    .hover(|el| el.bg(c(P.accent)))
            }
        })
        .child(icon(
            path,
            14.,
            if primary {
                P.primary_foreground
            } else {
                P.foreground
            },
        ))
        .child(label)
}

pub(crate) fn full_page(
    path: &'static str,
    title: &'static str,
    id: &'static str,
    body: gpui::Div,
) -> AnyElement {
    div()
        .flex()
        .flex_col()
        .flex_1()
        .h_full()
        .min_w_0()
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(8.))
                .h(px(48.))
                .flex_shrink_0()
                .px(px(20.))
                .border_b_1()
                .border_color(c(P.border))
                .child(icon(path, 16., P.foreground))
                .child(text(14., title).font_weight(FontWeight::MEDIUM)),
        )
        .child(
            div().id(id).flex_1().min_h_0().overflow_y_scroll().child(
                body.flex()
                    .flex_col()
                    .gap(px(16.))
                    .w_full()
                    .max_w(px(1152.))
                    .mx_auto()
                    .p(px(20.)),
            ),
        )
        .into_any_element()
}

impl Workspace {
    /// Settings › Labs: the device switch of the web `LabsSettingsPanel` the native app has.
    pub(crate) fn labs_page(&self, cx: &mut Context<Self>) -> AnyElement {
        let card = section()
            .p(px(16.))
            .gap(px(12.))
            .child(switch_row(
                "labs-tabs",
                "Tabs",
                "Tabs above the main area, like a browser. A tab holds a thread, Chats, Workflows or another page. Middle-click a thread or choose \"Open in new tab\" to add one; drag tabs to reorder them.",
                self.tabs.enabled,
                |this| this.tabs.enabled = !this.tabs.enabled,
                cx,
            ));
        full_page(
            icon_path!("flask-conical"),
            "Labs",
            "labs-page",
            div().child(settings_nav(Tab::Labs, cx)).child(card),
        )
    }

    pub(crate) fn connections_page(&self, cx: &mut Context<Self>) -> AnyElement {
        let show = self.extras.show_qr;
        let mut actions = div()
            .flex()
            .items_center()
            .gap(px(8.))
            .child(
                button(
                    "android-qr",
                    icon_path!("qr-code"),
                    if show { "Hide QR" } else { "Show QR" },
                    false,
                )
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                    this.extras.show_qr = !this.extras.show_qr;
                    cx.notify();
                })),
            )
            .child(
                button("android-apk", icon_path!("download"), "APK", false)
                    .on_click(cx.listener(|_, _: &ClickEvent, _, cx| cx.open_url(ANDROID_APK_URL))),
            );
        if !show {
            actions = actions.child(div());
        }
        let mut card = section()
            .p(px(16.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(icon(icon_path!("smartphone"), 16., P.foreground))
                    .child(text(14., "Android app").font_weight(FontWeight::SEMIBOLD)),
            )
            .child(muted(
                13.,
                "1. Scan this QR with your phone and install the app. 2. Under Authorized clients, add a client. 3. In the app, tap Add and scan that pairing QR.",
            ))
            .child(actions);
        if show {
            card = card.child(
                div()
                    .flex()
                    .flex_col()
                    .items_start()
                    .gap(px(6.))
                    .child(qr_view(ANDROID_APK_URL, 4.))
                    .child(muted(12., "Scan to download the APK")),
            );
        }
        full_page(
            icon_path!("plug"),
            "Connections",
            "connections-page",
            div().child(settings_nav(Tab::Connections, cx)).child(card),
        )
    }
}

/// The settings pages the native app has, as links above each of them.
pub(crate) fn settings_nav(active: Tab, cx: &mut Context<Workspace>) -> impl IntoElement {
    let link = |tab: Tab, id: &'static str, path: &'static str, label: &'static str| {
        let on = active == tab;
        div()
            .id(id)
            .flex()
            .items_center()
            .gap(px(6.))
            .h(px(28.))
            .px(px(10.))
            .rounded(px(6.))
            .text_size(px(13.))
            .when(on, |el| {
                el.bg(c(P.secondary)).font_weight(FontWeight::MEDIUM)
            })
            .when(!on, |el| el.text_color(c(P.muted_foreground)))
            .hover(|el| el.bg(c(P.accent)))
            .child(icon(
                path,
                14.,
                if on { P.foreground } else { P.muted_foreground },
            ))
            .child(label)
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.tab = tab;
                cx.notify();
            }))
    };
    div()
        .flex()
        .gap(px(4.))
        .child(link(
            Tab::LocalModels,
            "settings-local",
            icon_path!("cpu"),
            "Local models",
        ))
        .child(link(
            Tab::Connections,
            "settings-connections",
            icon_path!("plug"),
            "Connections",
        ))
        .child(link(
            Tab::Labs,
            "settings-labs",
            icon_path!("flask-conical"),
            "Labs",
        ))
}

/// A settings row: title and description on the left, a switch on the right.
fn switch_row(
    id: &'static str,
    title: &'static str,
    description: &'static str,
    on: bool,
    toggle: impl Fn(&mut Workspace) + 'static,
    cx: &mut Context<Workspace>,
) -> impl IntoElement {
    div()
        .id(id)
        .flex()
        .items_center()
        .gap(px(16.))
        .py(px(4.))
        .child(
            div()
                .flex()
                .flex_col()
                .flex_1()
                .gap(px(2.))
                .child(text(13., title).font_weight(FontWeight::MEDIUM))
                .child(muted(12., description)),
        )
        .child(crate::local_views::switch(on))
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            toggle(this);
            this.tabs.save_labs();
            cx.notify();
        }))
}

/// A QR code drawn as rows of dark runs on white, with the four-module quiet zone.
pub(crate) fn qr_view(text: &str, module: f32) -> AnyElement {
    let Some(code) = t5_client::qr_code::QrCode::encode(text.as_bytes()) else {
        return div().into_any_element();
    };
    let quiet = 4;
    let side = (code.size + quiet * 2) as f32 * module;
    let mut grid = div()
        .flex()
        .flex_col()
        .size(px(side))
        .p(px(quiet as f32 * module))
        .rounded(px(8.))
        .bg(gpui::white());
    for y in 0..code.size {
        let mut row = div().flex().h(px(module));
        let mut x = 0;
        while x < code.size {
            let dark = code.dark(x, y);
            let start = x;
            while x < code.size && code.dark(x, y) == dark {
                x += 1;
            }
            let width = (x - start) as f32 * module;
            row = row.child(
                div()
                    .w(px(width))
                    .h_full()
                    .when(dark, |el| el.bg(gpui::black())),
            );
        }
        grid = grid.child(row);
    }
    grid.into_any_element()
}
