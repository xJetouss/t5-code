//! The tab bar at the bottom (Threads, Chats, Usage, Settings) and the Usage and Settings
//! screens, plus how the app picks its colours: like the desktop by default, which shares its
//! theme through the server (`settings.desktopTheme`).

use std::path::Path;

use serde_json::json;
use t5_client::usage::{self, ProviderLimits};
use t5_client::{Command, DesktopTheme, ServerInfo};
use t5_theme::Palette;
use tiny_skia::{PathBuilder, Pixmap, Rect, Transform};

use super::{
    Action, App, Focus, Insets, Screen, circle, color, fill_rect, icons, now_seconds, round_rect,
    scrollbar_tone, stroke_round_rect,
};
use crate::i18n::t;
use crate::text::Weight;

/// Height of the tab bar above the system's navigation bar, in dp.
pub const TAB_BAR_DP: f32 = 60.0;

const APPEARANCE_FILE: &str = "appearance.txt";

/// Also read by `T5Watch`; without the file they are on.
const NOTIFICATIONS_FILE: &str = "notifications.txt";

pub fn load_notifications(data_dir: &Path) -> bool {
    std::fs::read_to_string(data_dir.join(NOTIFICATIONS_FILE)).map_or(true, |saved| saved.trim() != "off")
}

/// Which colours the app uses.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum AppearanceChoice {
    /// The desktop's theme and mode.
    #[default]
    Desktop,
    System,
    Light,
    Dark,
}

impl AppearanceChoice {
    pub const ALL: [AppearanceChoice; 4] = [Self::Desktop, Self::System, Self::Light, Self::Dark];

    fn key(self) -> &'static str {
        match self {
            Self::Desktop => "desktop",
            Self::System => "system",
            Self::Light => "light",
            Self::Dark => "dark",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Desktop => t("Like the computer"),
            Self::System => t("Like this phone"),
            Self::Light => t("Light"),
            Self::Dark => t("Dark"),
        }
    }

    pub fn load(data_dir: &Path) -> Self {
        let saved = std::fs::read_to_string(data_dir.join(APPEARANCE_FILE)).unwrap_or_default();
        Self::ALL
            .into_iter()
            .find(|choice| choice.key() == saved.trim())
            .unwrap_or_default()
    }

    fn save(self, data_dir: &Path) {
        let _ = std::fs::write(data_dir.join(APPEARANCE_FILE), self.key());
    }
}

/// The palette for the choice: the desktop's theme colours over the stock palette of the mode.
pub fn resolve_palette(
    choice: AppearanceChoice,
    desktop: &DesktopTheme,
    system_dark: bool,
) -> (Palette, bool) {
    let dark = match choice {
        AppearanceChoice::Light => false,
        AppearanceChoice::Dark => true,
        AppearanceChoice::System => system_dark,
        AppearanceChoice::Desktop => match desktop.appearance.as_deref() {
            Some("light") => false,
            Some("dark") => true,
            _ => system_dark,
        },
    };
    let base = if dark { t5_theme::DARK } else { t5_theme::LIGHT };
    let roles = if dark { &desktop.dark } else { &desktop.light };
    let palette = match roles {
        Some(roles) if !roles.is_empty() => t5_theme::desktop::palette_from_roles(base, roles),
        _ => base,
    };
    (palette, t5_theme::desktop::is_dark(palette.background))
}

const USAGE_REFRESH: &str = "usage-refresh";

/// What the Usage and Settings tabs show.
#[derive(Default)]
pub struct TabsState {
    pub limits: Vec<ProviderLimits>,
    /// Whether limits came at least once, so t("No limits") is not shown while loading.
    pub limits_loaded: bool,
    pub refreshing: bool,
    pub server: ServerInfo,
    pub desktop_theme: DesktopTheme,
    pub appearance: AppearanceChoice,
    pub system_dark: bool,
    /// Notify about questions while the user is away from the computer.
    pub notifications: bool,
}

impl App {
    pub(super) fn tabs_visible(&self) -> bool {
        match self.screen {
            Screen::Threads | Screen::Usage | Screen::Settings => true,
            Screen::Chats => !self.plain.open,
            _ => false,
        }
    }

    /// Recomputes the colours after the desktop's theme, the phone's mode or the choice changed.
    pub(super) fn apply_appearance(&mut self) {
        let (palette, dark) = resolve_palette(
            self.tabs.appearance,
            &self.tabs.desktop_theme,
            self.tabs.system_dark,
        );
        if palette != self.palette {
            self.palette = palette;
            self.dirty = true;
        }
        if self.bars_dark != Some(dark) {
            self.bars_dark = Some(dark);
            self.requests.push(super::Request::SystemBars { dark });
        }
    }

    pub(super) fn open_tab(&mut self, screen: Screen) {
        self.failure = None;
        if self.focus == Focus::AddressField {
            self.focus = Focus::None;
            self.requests.push(super::Request::HideKeyboard);
        }
        match screen {
            Screen::Chats => self.open_chats(),
            Screen::Usage => {
                self.screen = Screen::Usage;
                self.refresh_usage(false);
            }
            other => {
                self.screen = other;
                if other == Screen::Settings {
                    self.check_addresses();
                }
            }
        }
        self.dirty = true;
    }

    pub(super) fn refresh_usage(&mut self, fresh: bool) {
        self.tabs.refreshing = true;
        self.send(Command::Call {
            key: USAGE_REFRESH.into(),
            tag: "server.refreshProviders".into(),
            payload: json!({ "limitsOnly": true, "fresh": fresh }),
        });
    }

    pub(super) fn tabs_reply(&mut self, key: &str) -> bool {
        if key != USAGE_REFRESH {
            return false;
        }
        self.tabs.refreshing = false;
        true
    }

    /// Sample limits, server and a desktop theme for the preview screenshots.
    pub(super) fn demo_tabs(&mut self, themed: bool) {
        let now = now_seconds() * 1000;
        let window = |id: &str, label: &str, used: f64, hours_left: i64, length_mins: f64| usage::UsageWindow {
            id: id.into(),
            label: label.into(),
            used_percent: used,
            resets_at: Some(now + hours_left * 3_600_000),
            window_mins: Some(length_mins),
            amount_text: None,
            uncapped: false,
        };
        self.tabs.limits = vec![
            ProviderLimits {
                instance_id: "claude".into(),
                name: "Claude".into(),
                driver: "claudeAgent".into(),
                color: 0xd97757ff,
                windows: vec![
                    window("five_hour", "5 hour", 62.0, 2, 300.0),
                    window("weekly", t("Weekly"), 18.0, 100, 10_080.0),
                ],
                notice: None,
                external: None,
            },
            ProviderLimits {
                instance_id: "codex".into(),
                name: "Codex".into(),
                driver: "codex".into(),
                color: 0xe4e4e7ff,
                windows: vec![window("five_hour", "5 hour", 91.0, 4, 300.0)],
                notice: Some("Allow usage access to read this provider's limits.".into()),
                external: None,
            },
        ];
        self.demo_addresses();
        self.tabs.limits_loaded = true;
        self.tabs.server = ServerInfo {
            label: "Workstation".into(),
            version: "0.1.1329".into(),
            platform: "windows".into(),
            environment_id: "demo".into(),
            addresses: vec!["https://workstation.tail1a2b.ts.net".into()],
        };
        if themed {
            let roles = |pairs: &[(&str, &str)]| {
                Some(pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect())
            };
            self.tabs.desktop_theme = DesktopTheme {
                theme_id: Some("grove".into()),
                appearance: Some("dark".into()),
                light: None,
                dark: roles(&[
                    ("canvas", "#0f1712"),
                    ("text", "#e3efe6"),
                    ("surface", "#16211a"),
                    ("border", "#25362b"),
                    ("muted", "#1d2b22"),
                    ("mutedForeground", "#8fa898"),
                    ("accentSurface", "#1f3a2a"),
                    ("messageAction", "#4fbf7f"),
                    ("messageActionForeground", "#08130c"),
                ]),
                ..Default::default()
            };
            self.apply_appearance();
        }
    }

    pub(super) fn pick_appearance(&mut self, choice: AppearanceChoice) {
        self.tabs.appearance = choice;
        choice.save(&self.data_dir);
        self.apply_appearance();
    }

    pub(super) fn set_notifications(&mut self, on: bool) {
        self.tabs.notifications = on;
        let _ = std::fs::write(self.data_dir.join(NOTIFICATIONS_FILE), if on { "on" } else { "off" });
        self.requests.push(if on { super::Request::StartWatch } else { super::Request::StopWatch });
        self.dirty = true;
    }

    /// The user refused Android's notification permission.
    pub fn notifications_denied(&mut self) {
        self.set_notifications(false);
        self.failure = Some(t("Notifications are off. To use them, allow them in Android's settings.").into());
    }

    /// The bar at the bottom; drawn last, over the screen.
    pub(super) fn draw_tab_bar(&mut self, pixmap: &mut Pixmap, insets: Insets) {
        let dp = self.dp;
        let p = self.palette;
        let width = pixmap.width() as f32;
        let height = pixmap.height() as f32;
        let bar = TAB_BAR_DP * dp;
        let top = height - insets.bottom - bar;
        fill_rect(pixmap, 0.0, top, width, height - top, p.background);
        fill_rect(pixmap, 0.0, top, width, dp, p.border);
        let tabs = [
            (Screen::Threads, t("Threads")),
            (Screen::Chats, t("Chats")),
            (Screen::Usage, t("Usage")),
            (Screen::Settings, t("Settings")),
        ];
        let tab_width = width / tabs.len() as f32;
        for (index, (screen, label)) in tabs.into_iter().enumerate() {
            let x = index as f32 * tab_width;
            let active = self.screen == screen;
            let tint = if active { p.primary } else { p.muted_foreground };
            let center = x + tab_width / 2.0;
            if active {
                let pill = Rect::from_xywh(center - 28.0 * dp, top + 7.0 * dp, 56.0 * dp, 28.0 * dp)
                    .unwrap();
                round_rect(pixmap, pill, 14.0 * dp, p.accent);
            }
            draw_icon(pixmap, screen, center, top + 21.0 * dp, dp, tint);
            let size = 11.5 * dp;
            let weight = if active { Weight::Medium } else { Weight::Regular };
            let label_width = self.fonts.width(label, size, weight);
            self.fonts.draw(
                pixmap,
                label,
                center - label_width / 2.0,
                top + 50.0 * dp,
                size,
                weight,
                if active { p.foreground } else { p.muted_foreground },
            );
            let rect = Rect::from_xywh(x, top, tab_width, bar).unwrap();
            self.hits.push((rect, Action::Tab(screen)));
        }
    }

    pub(super) fn draw_usage(&mut self, pixmap: &mut Pixmap, insets: Insets) {
        let dp = self.dp;
        let p = self.palette;
        let width = pixmap.width() as f32;
        let height = pixmap.height() as f32;
        let view_top = insets.top + 56.0 * dp;
        let view_bottom = height - insets.bottom;
        let margin = 16.0 * dp;
        let now = now_seconds() * 1000;
        let limits = self.tabs.limits.clone();

        // Each provider is a card: name, then one row per window.
        let card_height = |provider: &ProviderLimits| {
            let rows = provider.windows.iter().filter(|w| !w.uncapped).count() as f32;
            let notice = if provider.notice.is_some() { 36.0 } else { 0.0 };
            (48.0 + rows * 58.0 + notice + 8.0) * dp
        };
        let total: f32 = limits.iter().map(|provider| card_height(provider) + 12.0 * dp).sum::<f32>()
            + 96.0 * dp;
        self.usage_scroll.max = (total - (view_bottom - view_top)).max(0.0);
        self.usage_scroll.clamp();
        let mut y = view_top + 12.0 * dp - self.usage_scroll.offset;

        if limits.is_empty() {
            let text = if !self.tabs.limits_loaded || self.tabs.refreshing {
                t("Reading limits from the computer …")
            } else {
                t("No provider on the computer reports usage limits.")
            };
            self.paragraph(pixmap, text, margin, y + 8.0 * dp, width - 2.0 * margin, 14.0 * dp, p.muted_foreground);
        }
        for provider in &limits {
            let h = card_height(provider);
            if y + h >= view_top && y <= view_bottom {
                let rect = Rect::from_xywh(margin, y, width - 2.0 * margin, h).unwrap();
                round_rect(pixmap, rect, t5_theme::RADIUS_PX * dp, p.card);
                stroke_round_rect(pixmap, rect, t5_theme::RADIUS_PX * dp, p.border, dp);
                let inner = margin + 14.0 * dp;
                let inner_width = width - 2.0 * inner;
                circle(pixmap, inner + 5.0 * dp, y + 24.0 * dp, 5.0 * dp, provider.color);
                let name = self.fonts.ellipsize(&provider.name, 15.0 * dp, Weight::Medium, inner_width - 20.0 * dp);
                self.fonts.draw(pixmap, &name, inner + 18.0 * dp, y + 29.0 * dp, 15.0 * dp, Weight::Medium, p.card_foreground);
                let mut row = y + 48.0 * dp;
                for window in provider.windows.iter().filter(|window| !window.uncapped) {
                    let used = window.used_percent.clamp(0.0, 100.0).round();
                    let small = 13.0 * dp;
                    self.fonts.draw(pixmap, &window.label, inner, row + 14.0 * dp, small, Weight::Medium, p.card_foreground);
                    let value = format!("{used:.0}% used");
                    let value_width = self.fonts.width(&value, small, Weight::Medium);
                    self.fonts.draw(pixmap, &value, inner + inner_width - value_width, row + 14.0 * dp, small, Weight::Medium, p.card_foreground);
                    // The bar: what is used, in the provider's colour, and the pace mark.
                    let bar = Rect::from_xywh(inner, row + 22.0 * dp, inner_width, 8.0 * dp).unwrap();
                    round_rect(pixmap, bar, 4.0 * dp, p.muted);
                    let filled = (inner_width * (used / 100.0) as f32).max(0.0);
                    if filled >= 1.0 {
                        let fill = Rect::from_xywh(inner, row + 22.0 * dp, filled, 8.0 * dp).unwrap();
                        let tone = match usage::pace(window, now) {
                            Some(usage::Pace::Ahead) if used > 75.0 => p.destructive,
                            Some(usage::Pace::Ahead) => p.warning,
                            _ => provider.color,
                        };
                        round_rect(pixmap, fill, 4.0 * dp, tone);
                    }
                    if let Some(pace) = usage::pace_remaining_percent(window, now) {
                        let mark = inner + inner_width * ((100.0 - pace) / 100.0) as f32;
                        fill_rect(pixmap, mark - dp, row + 19.0 * dp, 2.0 * dp, 14.0 * dp, p.foreground);
                    }
                    let detail = [
                        window.amount_text.clone(),
                        usage::resets_in(window, now),
                    ]
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>()
                    .join(" · ");
                    if !detail.is_empty() {
                        let detail = self.fonts.ellipsize(&detail, 12.0 * dp, Weight::Regular, inner_width);
                        self.fonts.draw(pixmap, &detail, inner, row + 46.0 * dp, 12.0 * dp, Weight::Regular, p.muted_foreground);
                    }
                    row += 58.0 * dp;
                }
                if let Some(notice) = &provider.notice {
                    let notice = self.fonts.ellipsize(notice, 12.5 * dp, Weight::Regular, inner_width);
                    self.fonts.draw(pixmap, &notice, inner, row + 18.0 * dp, 12.5 * dp, Weight::Regular, p.muted_foreground);
                }
            }
            y += h + 12.0 * dp;
        }
        let label = if self.tabs.refreshing { t("Refreshing …") } else { t("Refresh limits") };
        if y + 48.0 * dp >= view_top && y <= view_bottom {
            self.button(pixmap, margin, y + 4.0 * dp, width - 2.0 * margin, label, false, Action::RefreshUsage);
        }
        let (offset, max) = (self.usage_scroll.offset, self.usage_scroll.max);
        icons::scrollbar(pixmap, width, view_top, view_bottom, offset, max, dp, scrollbar_tone(p));
        let host = self.host_text();
        self.top_bar(pixmap, insets, t("Usage"), &host, false);
        fill_rect(pixmap, 0.0, view_bottom, width, height - view_bottom, p.background);
    }

    pub(super) fn draw_settings(&mut self, pixmap: &mut Pixmap, insets: Insets) {
        let dp = self.dp;
        let p = self.palette;
        let width = pixmap.width() as f32;
        let height = pixmap.height() as f32;
        let view_top = insets.top + 56.0 * dp;
        let view_bottom = height - insets.bottom;
        let margin = 16.0 * dp;
        let row_height = 52.0 * dp;

        let server = self.tabs.server.clone();
        let origin = self.session.as_ref().map(|session| session.origin.clone()).unwrap_or_default();
        let theme = match (&self.tabs.desktop_theme.theme_id, self.tabs.desktop_theme.light.is_some() || self.tabs.desktop_theme.dark.is_some()) {
            (Some(id), true) => id.clone(),
            _ => t("Stock").into(),
        };
        let mode = match self.tabs.desktop_theme.appearance.as_deref() {
            Some("light") => "light",
            Some("dark") => "dark",
            _ => "system",
        };
        let computer: Vec<(&str, String)> = [
            (t("Name"), server.label.clone()),
            (t("Address"), origin),
            (t("Version"), server.version.clone()),
            (t("System"), server.platform.clone()),
            (t("Theme"), format!("{theme}, {mode}")),
        ]
        .into_iter()
        .filter(|(_, value)| !value.is_empty())
        .collect();

        self.settings_scroll.clamp();
        let mut y = view_top + 8.0 * dp - self.settings_scroll.offset;

        y = self.draw_addresses(pixmap, margin, y);
        y = self.section_heading(pixmap, t("Appearance"), margin, y);
        let card = Rect::from_xywh(margin, y, width - 2.0 * margin, AppearanceChoice::ALL.len() as f32 * row_height).unwrap();
        round_rect(pixmap, card, t5_theme::RADIUS_PX * dp, p.card);
        stroke_round_rect(pixmap, card, t5_theme::RADIUS_PX * dp, p.border, dp);
        for (index, choice) in AppearanceChoice::ALL.into_iter().enumerate() {
            let top = y + index as f32 * row_height;
            if index > 0 {
                fill_rect(pixmap, margin + 14.0 * dp, top, width - 2.0 * margin - 28.0 * dp, dp, p.border);
            }
            let size = 15.0 * dp;
            let baseline = top + row_height / 2.0 + self.fonts.ascent(size) / 2.0 - 2.0 * dp;
            self.fonts.draw(pixmap, choice.label(), margin + 14.0 * dp, baseline, size, Weight::Regular, p.card_foreground);
            // A radio mark on the right.
            let cx = width - margin - 24.0 * dp;
            let cy = top + row_height / 2.0;
            let picked = self.tabs.appearance == choice;
            circle(pixmap, cx, cy, 10.0 * dp, if picked { p.primary } else { p.border });
            circle(pixmap, cx, cy, 8.5 * dp, if picked { p.primary } else { p.card });
            if picked {
                circle(pixmap, cx, cy, 4.0 * dp, p.primary_foreground);
            }
            let rect = Rect::from_xywh(margin, top, width - 2.0 * margin, row_height).unwrap();
            self.hits.push((rect, Action::PickAppearance(choice)));
        }
        y += AppearanceChoice::ALL.len() as f32 * row_height + 16.0 * dp;

        y = self.section_heading(pixmap, t("Notifications"), margin, y);
        let card = Rect::from_xywh(margin, y, width - 2.0 * margin, row_height).unwrap();
        round_rect(pixmap, card, t5_theme::RADIUS_PX * dp, p.card);
        stroke_round_rect(pixmap, card, t5_theme::RADIUS_PX * dp, p.border, dp);
        let size = 15.0 * dp;
        let baseline = y + row_height / 2.0 + self.fonts.ascent(size) / 2.0 - 2.0 * dp;
        let on = self.tabs.notifications;
        let (track_width, track_height) = (40.0 * dp, 22.0 * dp);
        let track_x = width - margin - 14.0 * dp - track_width;
        let label = self.fonts.ellipsize(t("Questions while you are away from the PC"), size, Weight::Regular, track_x - margin - 24.0 * dp);
        self.fonts.draw(pixmap, &label, margin + 14.0 * dp, baseline, size, Weight::Regular, p.card_foreground);
        let track = Rect::from_xywh(track_x, y + (row_height - track_height) / 2.0, track_width, track_height).unwrap();
        round_rect(pixmap, track, track_height / 2.0, if on { p.primary } else { p.border });
        let knob_x = if on { track_x + track_width - track_height / 2.0 } else { track_x + track_height / 2.0 };
        circle(pixmap, knob_x, y + row_height / 2.0, 8.0 * dp, if on { p.primary_foreground } else { p.card });
        self.hits.push((card, Action::ToggleNotifications));
        y += row_height + 16.0 * dp;

        y = self.section_heading(pixmap, t("Language"), margin, y);
        let languages = crate::i18n::Language::ALL;
        let card = Rect::from_xywh(margin, y, width - 2.0 * margin, languages.len() as f32 * row_height).unwrap();
        round_rect(pixmap, card, t5_theme::RADIUS_PX * dp, p.card);
        stroke_round_rect(pixmap, card, t5_theme::RADIUS_PX * dp, p.border, dp);
        for (index, language) in languages.into_iter().enumerate() {
            let top = y + index as f32 * row_height;
            if index > 0 {
                fill_rect(pixmap, margin + 14.0 * dp, top, width - 2.0 * margin - 28.0 * dp, dp, p.border);
            }
            let size = 15.0 * dp;
            let baseline = top + row_height / 2.0 + self.fonts.ascent(size) / 2.0 - 2.0 * dp;
            self.fonts.draw(pixmap, language.label(), margin + 14.0 * dp, baseline, size, Weight::Regular, p.card_foreground);
            let cx = width - margin - 24.0 * dp;
            let cy = top + row_height / 2.0;
            let picked = crate::i18n::Language::current() == language;
            circle(pixmap, cx, cy, 10.0 * dp, if picked { p.primary } else { p.border });
            circle(pixmap, cx, cy, 8.5 * dp, if picked { p.primary } else { p.card });
            if picked {
                circle(pixmap, cx, cy, 4.0 * dp, p.primary_foreground);
            }
            let rect = Rect::from_xywh(margin, top, width - 2.0 * margin, row_height).unwrap();
            self.hits.push((rect, Action::PickLanguage(language)));
        }
        y += languages.len() as f32 * row_height + 16.0 * dp;

        y = self.section_heading(pixmap, t("Computer"), margin, y);
        let card = Rect::from_xywh(margin, y, width - 2.0 * margin, computer.len().max(1) as f32 * 44.0 * dp).unwrap();
        round_rect(pixmap, card, t5_theme::RADIUS_PX * dp, p.card);
        stroke_round_rect(pixmap, card, t5_theme::RADIUS_PX * dp, p.border, dp);
        for (index, (label, value)) in computer.iter().enumerate() {
            let top = y + index as f32 * 44.0 * dp;
            if index > 0 {
                fill_rect(pixmap, margin + 14.0 * dp, top, width - 2.0 * margin - 28.0 * dp, dp, p.border);
            }
            let size = 14.0 * dp;
            let baseline = top + 22.0 * dp + self.fonts.ascent(size) / 2.0 - 2.0 * dp;
            self.fonts.draw(pixmap, label, margin + 14.0 * dp, baseline, size, Weight::Regular, p.muted_foreground);
            let value = self.fonts.ellipsize(value, size, Weight::Regular, width * 0.6);
            let value_width = self.fonts.width(&value, size, Weight::Regular);
            self.fonts.draw(pixmap, &value, width - margin - 14.0 * dp - value_width, baseline, size, Weight::Regular, p.card_foreground);
        }
        y += computer.len().max(1) as f32 * 44.0 * dp + 24.0 * dp;

        let size = 15.0 * dp;
        let rect = Rect::from_xywh(margin, y, width - 2.0 * margin, 48.0 * dp).unwrap();
        round_rect(pixmap, rect, t5_theme::RADIUS_PX * dp, p.card);
        stroke_round_rect(pixmap, rect, t5_theme::RADIUS_PX * dp, p.border, dp);
        let label = t("Sign out of this computer");
        let label_width = self.fonts.width(label, size, Weight::Medium);
        self.fonts.draw(pixmap, label, (width - label_width) / 2.0, y + 24.0 * dp + self.fonts.ascent(size) / 2.0 - 2.0 * dp, size, Weight::Medium, p.destructive);
        self.hits.push((rect, Action::SignOut));
        let (offset, max) = (self.settings_scroll.offset, self.settings_scroll.max);
        icons::scrollbar(pixmap, width, view_top, view_bottom, offset, max, dp, scrollbar_tone(p));
        y += 64.0 * dp;
        let version = concat!("T5 Code for Android ", env!("CARGO_PKG_VERSION"));
        let small = 12.0 * dp;
        let version_width = self.fonts.width(version, small, Weight::Regular);
        self.fonts.draw(pixmap, version, (width - version_width) / 2.0, y + 12.0 * dp, small, Weight::Regular, p.muted_foreground);

        // The height is known once all is drawn; a shorter page may need another frame.
        let end = y + 28.0 * dp + self.settings_scroll.offset;
        self.settings_scroll.max = (end - view_bottom).max(0.0);
        if self.settings_scroll.offset > self.settings_scroll.max {
            self.settings_scroll.clamp();
            self.dirty = true;
        }

        self.top_bar(pixmap, insets, t("Settings"), "", false);
        fill_rect(pixmap, 0.0, view_bottom, width, height - view_bottom, p.background);
    }

    pub(super) fn section_heading(&mut self, pixmap: &mut Pixmap, title: &str, x: f32, y: f32) -> f32 {
        let size = 13.0 * self.dp;
        self.fonts.draw(pixmap, title, x + 4.0 * self.dp, y + 24.0 * self.dp, size, Weight::Medium, self.palette.muted_foreground);
        y + 36.0 * self.dp
    }
}

/// Small line icons for the tabs, drawn so they follow the theme.
fn draw_icon(pixmap: &mut Pixmap, screen: Screen, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut path = PathBuilder::new();
    let s = dp;
    match screen {
        // </> : threads are coding work, the same icon as on the desktop.
        Screen::Threads => {
            path.move_to(cx - 4.0 * s, cy - 6.0 * s);
            path.line_to(cx - 10.0 * s, cy);
            path.line_to(cx - 4.0 * s, cy + 6.0 * s);
            path.move_to(cx + 4.0 * s, cy - 6.0 * s);
            path.line_to(cx + 10.0 * s, cy);
            path.line_to(cx + 4.0 * s, cy + 6.0 * s);
            path.move_to(cx + 2.0 * s, cy - 8.0 * s);
            path.line_to(cx - 2.0 * s, cy + 8.0 * s);
        }
        // A speech bubble.
        Screen::Chats => {
            path.move_to(cx - 9.0 * s, cy - 7.0 * s);
            path.line_to(cx + 9.0 * s, cy - 7.0 * s);
            path.line_to(cx + 9.0 * s, cy + 4.0 * s);
            path.line_to(cx - 2.0 * s, cy + 4.0 * s);
            path.line_to(cx - 6.0 * s, cy + 8.0 * s);
            path.line_to(cx - 6.0 * s, cy + 4.0 * s);
            path.line_to(cx - 9.0 * s, cy + 4.0 * s);
            path.close();
        }
        // Three bars of a chart.
        Screen::Usage => {
            for (x, top) in [(-7.0, 1.0), (0.0, -7.0), (7.0, -3.0)] {
                path.move_to(cx + x * s, cy + 8.0 * s);
                path.line_to(cx + x * s, cy + top * s);
            }
        }
        // A gear: a ring with spokes.
        _ => {
            let ring = PathBuilder::from_circle(cx, cy, 4.0 * s);
            if let Some(ring) = ring {
                stroke(pixmap, &ring, rgba, 2.0 * s);
            }
            for index in 0..8 {
                let angle = index as f32 * std::f32::consts::FRAC_PI_4;
                let (sin, cos) = angle.sin_cos();
                path.move_to(cx + cos * 6.5 * s, cy + sin * 6.5 * s);
                path.line_to(cx + cos * 9.0 * s, cy + sin * 9.0 * s);
            }
        }
    }
    if let Some(path) = path.finish() {
        stroke(pixmap, &path, rgba, 2.0 * s);
    }
}

fn stroke(pixmap: &mut Pixmap, path: &tiny_skia::Path, rgba: u32, width: f32) {
    let mut paint = tiny_skia::Paint::default();
    paint.set_color(color(rgba));
    paint.anti_alias = true;
    let stroke = tiny_skia::Stroke {
        width,
        line_cap: tiny_skia::LineCap::Round,
        line_join: tiny_skia::LineJoin::Round,
        ..Default::default()
    };
    pixmap.stroke_path(path, &paint, &stroke, Transform::identity(), None);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn follows_the_desktop_unless_told_otherwise() {
        let desktop = DesktopTheme {
            theme_id: Some("grove".into()),
            appearance: Some("dark".into()),
            light: None,
            dark: Some(HashMap::from([("canvas".to_owned(), "#123456".to_owned())])),
            ..Default::default()
        };
        let (palette, dark) = resolve_palette(AppearanceChoice::Desktop, &desktop, false);
        assert_eq!(palette.background, 0x123456ff);
        assert!(dark);
        // Light has no colours from the desktop: the stock light palette.
        let (palette, dark) = resolve_palette(AppearanceChoice::Light, &desktop, true);
        assert_eq!(palette, t5_theme::LIGHT);
        assert!(!dark);
        let (palette, _) = resolve_palette(AppearanceChoice::System, &DesktopTheme::default(), true);
        assert_eq!(palette, t5_theme::DARK);
    }
}
