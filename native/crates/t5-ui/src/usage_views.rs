//! The Usage page's limits, as the web `UsageLimits`: per provider each window's share used, the
//! pace mark, the pace icon and when it resets. Limits are read again every minute while a thread
//! or this page is open (`limitsOnly`, `fresh`), so Claude's 5-hour and weekly windows stay current.

use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use gpui::{
    AnyElement, ClickEvent, Context, FontWeight, InteractiveElement, IntoElement, ParentElement,
    StatefulInteractiveElement, Styled, div, prelude::FluentBuilder, px, relative,
};
use serde_json::{Value, json};
use t5_client::usage::{self, Pace, ProviderLimits, UsageWindow};

use crate::extra_views::{button, call, full_page, muted, section, text};
use crate::theme::{P, c};
use crate::views::{Workspace, icon};

macro_rules! icon_path {
    ($name:literal) => {
        concat!("icons/", $name, ".svg")
    };
}

const REFRESH: &str = "usage-refresh";
const CONFIG: &str = "usage-config";
/// As the chat view's `useLiveRefresh` for usage limits.
const REFRESH_EVERY: Duration = Duration::from_secs(60);

#[derive(Default)]
pub struct UsageState {
    pub limits: Vec<ProviderLimits>,
    loaded: bool,
    refreshing: bool,
    asked_config: bool,
    last_refresh: Option<Instant>,
    error: Option<String>,
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

impl UsageState {
    /// Reads the config once, then refreshes limits every minute while `live`.
    pub fn tick(&mut self, live: bool) {
        if !self.asked_config {
            self.asked_config = true;
            call(CONFIG, "server.getConfig", json!({}));
        }
        let due = self
            .last_refresh
            .is_none_or(|at| at.elapsed() >= REFRESH_EVERY);
        if live && due && !self.refreshing && self.loaded && !self.limits.is_empty() {
            self.refresh();
        }
    }

    /// `limitsOnly` and `fresh`: the providers read their windows again, without model probes.
    pub fn refresh(&mut self) {
        self.refreshing = true;
        self.last_refresh = Some(Instant::now());
        call(
            REFRESH,
            "server.refreshProviders",
            json!({ "limitsOnly": true, "fresh": true, "omitProviders": true }),
        );
    }

    pub fn reply(&mut self, key: &str, result: &Result<Value, String>) -> bool {
        match (key, result) {
            (REFRESH, outcome) => {
                self.refreshing = false;
                self.error = outcome.as_ref().err().cloned();
                call(CONFIG, "server.getConfig", json!({}));
            }
            (CONFIG, Ok(config)) => {
                self.limits = usage::parse_limits(config);
                self.loaded = true;
            }
            (CONFIG, Err(error)) => self.error = Some(error.clone()),
            _ => return false,
        }
        true
    }
}

/// One window's bar: the share used in the provider's color, a gap and tick at the pace mark.
fn window_bar(color: u32, window: &UsageWindow, now: i64) -> impl IntoElement {
    let used = 1. - usage::remaining_percent(window) as f32 / 100.;
    let tick = usage::pace_remaining_percent(window, now)
        .map(|left| (1. - left as f32 / 100.).clamp(0.0, 1.0));
    div()
        .relative()
        .h(px(24.))
        .flex_1()
        .min_w(px(48.))
        .child(
            div()
                .absolute()
                .left_0()
                .right_0()
                .top(px(6.))
                .bottom(px(6.))
                .rounded_full()
                .bg(c(P.muted)),
        )
        .when(used > 0. && !window.uncapped, |el| {
            el.child(
                div()
                    .absolute()
                    .left_0()
                    .top(px(6.))
                    .bottom(px(6.))
                    .w(relative(used))
                    .rounded_full()
                    .bg(c(color)),
            )
        })
        .when_some(tick, |el, tick| {
            el.child(
                div()
                    .absolute()
                    .top(px(4.))
                    .bottom(px(4.))
                    .left(relative(tick))
                    .ml(px(-1.))
                    .w(px(2.))
                    .rounded_full()
                    .bg(c(P.foreground))
                    .border_x_2()
                    .border_color(c(P.background)),
            )
        })
}

fn pace_icon(pace: Pace) -> impl IntoElement {
    let path = match pace {
        Pace::Ahead => icon_path!("trending-up"),
        Pace::On => icon_path!("gauge"),
        Pace::Under => icon_path!("trending-down"),
    };
    icon(path, 14., P.muted_foreground)
}

/// `LimitWindows`: label and "x% used", the bar, pace and reset time.
fn limit_windows(provider: &ProviderLimits, now: i64) -> impl IntoElement {
    let mut rows = div().flex().flex_col().gap(px(4.));
    for window in provider.windows.iter().filter(|window| !window.uncapped) {
        rows = rows.child(
            div()
                .flex()
                .items_center()
                .gap(px(16.))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .w(px(176.))
                        .flex_shrink_0()
                        .text_size(px(12.))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_color(c(P.muted_foreground))
                                .child(window.label.clone()),
                        )
                        .child(
                            div()
                                .flex_shrink_0()
                                .font_weight(FontWeight::MEDIUM)
                                .child(format!("{}% used", 100. - usage::remaining_percent(window))),
                        ),
                )
                .child(window_bar(provider.color, window, now))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .w(px(112.))
                        .flex_shrink_0()
                        .text_size(px(12.))
                        .text_color(c(P.muted_foreground))
                        .children(usage::pace(window, now).map(pace_icon))
                        .child(div().flex_1())
                        .child(usage::resets_in(window, now).unwrap_or_default()),
                ),
        );
    }
    rows
}

impl Workspace {
    /// The Usage page, limits view.
    pub(crate) fn usage_page(&self, cx: &mut Context<Self>) -> AnyElement {
        let state = &self.usage;
        let now = now_millis();
        let header = div()
            .flex()
            .items_center()
            .gap(px(8.))
            .child(
                div()
                    .flex_1()
                    .child(text(14., "Limits").font_weight(FontWeight::SEMIBOLD)),
            )
            .child(
                button(
                    "usage-refresh",
                    icon_path!("refresh-cw"),
                    if state.refreshing {
                        "Refreshing …"
                    } else {
                        "Refresh limits"
                    },
                    false,
                )
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                    if !this.usage.refreshing {
                        this.usage.refresh();
                    }
                    cx.notify();
                })),
            );
        let mut body = div().child(header);
        if !state.loaded {
            body = body.child(muted(13., "Loading limits …"));
        } else if state.limits.is_empty() {
            body = body.child(muted(13., "No provider reports subscription limits."));
        }
        for (index, provider) in state.limits.iter().enumerate() {
            let mut card = section().p(px(16.)).gap(px(10.)).child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(div().size(px(8.)).rounded_full().bg(c(provider.color)))
                    .child(text(14., provider.name.clone()).font_weight(FontWeight::MEDIUM)),
            );
            if provider.windows.iter().any(|window| !window.uncapped) {
                card = card.child(limit_windows(provider, now));
            }
            if let Some(notice) = &provider.notice {
                card = card.child(muted(12., notice.clone()));
            }
            if let Some((label, url)) = provider.external.clone() {
                card = card.child(
                    div()
                        .id(("usage-external", index))
                        .flex()
                        .items_center()
                        .gap(px(6.))
                        .text_size(px(12.))
                        .text_color(c(P.muted_foreground))
                        .hover(|el| el.text_color(c(P.foreground)))
                        .child(format!("Manage usage: {label}"))
                        .child(icon(icon_path!("external-link"), 12., P.muted_foreground))
                        .on_click(cx.listener(move |_, _: &ClickEvent, _, cx| cx.open_url(&url))),
                );
            }
            body = body.child(card);
        }
        if let Some(error) = &state.error {
            body = body.child(muted(12., format!("Could not refresh: {error}")));
        }
        full_page(icon_path!("gauge"), "Usage", "usage-page", body)
    }
}
