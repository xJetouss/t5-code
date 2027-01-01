//! The chat's controls as the desktop has them: the model, reasoning and access pills under the
//! composer, the usage gauge in the top bar, and the sheets they open (model list, reasoning
//! slider, mode, usage windows). Also the thread list's sheets: project filter, thread actions.

use std::collections::HashSet;
use std::path::Path;

use serde_json::Value;
use t5_client::local::{ChatOption, model_hidden, upstream_model};
use t5_client::usage::{self, ProviderLimits};
use t5_client::{Command, ModelChoice};
use tiny_skia::{Paint, PathBuilder, Pixmap, Rect, Transform};

use super::logo_data::AUTO_MODE;
use super::logos::{logo_source, runtime_source};
use super::{
    Action, App, Scroll, circle, color, fill_rect, icons, now_seconds, round_rect,
    scrollbar_tone, stroke_round_rect,
};
use crate::i18n::t;
use crate::text::Weight;

/// The rail's group of the computer's favourite models, ahead of the providers.
const FAVORITES: &str = "\u{2605}favorites";
/// Whether the instance is a routing model, Auto or another (`isRoutingModelInstanceId` on the web).
fn is_routing(instance_id: &str) -> bool {
    instance_id == "t5_auto" || instance_id.starts_with("t5_auto_")
}

fn is_auto(instance_id: &Value) -> bool {
    instance_id.as_str().is_some_and(is_routing)
}

/// A provider in the model sheet's rail.
struct ModelGroup {
    key: String,
    name: String,
    tone: u32,
    logo: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Sheet {
    Model,
    Reasoning,
    Mode,
    Usage,
    /// How full the thread's context window is.
    Context,
    /// What runs in the background of the open thread.
    Background,
    /// Which projects the thread list shows.
    Projects,
    /// The project a new thread starts in.
    NewThreadProject,
    /// Settle, unsettle or open a thread (a long press on its row).
    Thread(String),
}

/// What a thread started on the phone begins with; the pills change it before it is sent.
#[derive(Clone, Debug, Default)]
pub(super) struct NewThread {
    pub model: Option<Value>,
    pub runtime_mode: String,
    pub interaction_mode: String,
}

/// The permission modes in the desktop's order (`runtimeModeConfig`): id, label, description.
pub(super) const ACCESS_MODES: [(&str, &str, &str); 4] = [
    (
        "approval-required",
        "Supervised",
        "Ask before commands and file changes.",
    ),
    (
        "auto-accept-edits",
        "Auto-accept edits",
        "Auto-approve edits, ask before other actions.",
    ),
    (
        "auto",
        "Auto",
        "Supported providers approve routine actions; others still ask.",
    ),
    (
        "full-access",
        "Full access",
        "Allow commands and edits without prompts.",
    ),
];

/// Up to two letters for a provider tile: "Claude" C, "OpenCode" OC, "Local models" LM.
fn initials(name: &str) -> String {
    let words: Vec<&str> = name.split_whitespace().collect();
    if words.len() >= 2 {
        return words
            .iter()
            .take(2)
            .filter_map(|word| word.chars().next())
            .flat_map(char::to_uppercase)
            .collect();
    }
    let capitals: String = name.chars().filter(|c| c.is_uppercase()).take(2).collect();
    if capitals.chars().count() == 2 {
        return capitals;
    }
    name.chars().next().map(|c| c.to_uppercase().collect()).unwrap_or_default()
}

/// The top of a sheet: a rectangle whose upper corners are rounded.
fn round_rect_top(top: f32, width: f32, height: f32, radius: f32) -> Option<tiny_skia::Path> {
    let mut path = PathBuilder::new();
    path.move_to(0.0, top + height);
    path.line_to(0.0, top + radius);
    path.quad_to(0.0, top, radius, top);
    path.line_to(width - radius, top);
    path.quad_to(width, top, width, top + radius);
    path.line_to(width, top + height);
    path.close();
    path.finish()
}

/// Reasoning as the desktop's rising bars: (bars, filled). None for named levels (Max, Auto,
/// Ultra…) and for lists the glyph cannot show, which keep their word.
fn effort_glyph(choices: &[(String, String)], current: &str) -> Option<(usize, usize)> {
    const NAMED: [&str; 8] =
        ["ultracode", "max", "default", "auto", "ultra", "persistent", "ultrathink", "variant:default"];
    let mut levels: Vec<&str> = choices
        .iter()
        .map(|(id, _)| id.as_str())
        .filter(|id| !NAMED.contains(id))
        .collect();
    if levels.len() < 2 || levels.len() > 7 || NAMED.contains(&current) {
        return None;
    }
    if levels.last().is_some_and(|id| matches!(*id, "off" | "none")) {
        levels.reverse();
    }
    let starts_at_off = matches!(levels[0], "off" | "none");
    let count = levels.len() - usize::from(starts_at_off);
    let index = levels.iter().position(|id| *id == current)?;
    Some((count, if starts_at_off { index } else { index + 1 }))
}

/// The desktop's effort glyph: bars rising by whole steps on the text baseline, the unfilled ones
/// faded. `x` is its left edge; returns its width.
fn draw_effort_glyph(pixmap: &mut Pixmap, x: f32, baseline: f32, dp: f32, count: usize, filled: usize, rgba: u32) -> f32 {
    let max_bar = 12.0 * dp;
    let step = (max_bar / 2.0 / (count.max(2) - 1) as f32).max(dp);
    for index in 0..count {
        let bar = max_bar - (count - 1 - index) as f32 * step;
        let tone = if index < filled { rgba } else { (rgba & 0xffff_ff00) | ((rgba & 0xff) * 2 / 5) };
        fill_rect(pixmap, x + index as f32 * 4.0 * dp, baseline - bar, 2.0 * dp, bar, tone);
    }
    4.0 * dp * count as f32 - 2.0 * dp
}

fn capitalized(text: &str) -> String {
    let mut letters = text.chars();
    letters
        .next()
        .map(|first| first.to_uppercase().chain(letters).collect())
        .unwrap_or_default()
}

fn hidden_projects_file(data_dir: &Path) -> std::path::PathBuf {
    data_dir.join("hidden-projects.txt")
}

pub(super) fn load_hidden_projects(data_dir: &Path) -> HashSet<String> {
    std::fs::read_to_string(hidden_projects_file(data_dir))
        .map(|text| {
            text.lines()
                .filter(|line| !line.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn stroke(pixmap: &mut Pixmap, path: &tiny_skia::Path, rgba: u32, width: f32) {
    let mut paint = Paint::default();
    paint.set_color(color(rgba));
    paint.anti_alias = true;
    let stroke = tiny_skia::Stroke {
        width,
        line_cap: tiny_skia::LineCap::Round,
        line_join: tiny_skia::LineJoin::Round,
        ..Default::default()
    };
    pixmap.stroke_path(&path.clone(), &paint, &stroke, Transform::identity(), None);
}

/// An arc around (cx, cy) from `from` to `to` radians (0 = right, clockwise on screen).
#[allow(clippy::too_many_arguments)]
fn arc(pixmap: &mut Pixmap, cx: f32, cy: f32, radius: f32, from: f32, to: f32, rgba: u32, width: f32) {
    let steps = (((to - from).abs() * radius) / 3.0).ceil().max(2.0) as usize;
    let mut path = PathBuilder::new();
    for step in 0..=steps {
        let angle = from + (to - from) * step as f32 / steps as f32;
        let (x, y) = (cx + radius * angle.cos(), cy + radius * angle.sin());
        if step == 0 {
            path.move_to(x, y);
        } else {
            path.line_to(x, y);
        }
    }
    if let Some(path) = path.finish() {
        stroke(pixmap, &path, rgba, width);
    }
}

/// A small "⌄".
fn chevron(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut path = PathBuilder::new();
    path.move_to(cx - 3.5 * dp, cy - 1.5 * dp);
    path.line_to(cx, cy + 2.0 * dp);
    path.line_to(cx + 3.5 * dp, cy - 1.5 * dp);
    if let Some(path) = path.finish() {
        stroke(pixmap, &path, rgba, 1.6 * dp);
    }
}

pub(super) fn check(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut path = PathBuilder::new();
    path.move_to(cx - 6.0 * dp, cy);
    path.line_to(cx - 2.0 * dp, cy + 4.0 * dp);
    path.line_to(cx + 6.0 * dp, cy - 4.5 * dp);
    if let Some(path) = path.finish() {
        stroke(pixmap, &path, rgba, 2.0 * dp);
    }
}

/// A funnel: the project filter.
pub(super) fn filter_icon(pixmap: &mut Pixmap, cx: f32, cy: f32, dp: f32, rgba: u32) {
    let mut path = PathBuilder::new();
    path.move_to(cx - 8.0 * dp, cy - 6.0 * dp);
    path.line_to(cx + 8.0 * dp, cy - 6.0 * dp);
    path.line_to(cx + 2.0 * dp, cy + 1.0 * dp);
    path.line_to(cx + 2.0 * dp, cy + 6.5 * dp);
    path.line_to(cx - 2.0 * dp, cy + 4.5 * dp);
    path.line_to(cx - 2.0 * dp, cy + 1.0 * dp);
    path.close();
    if let Some(path) = path.finish() {
        stroke(pixmap, &path, rgba, 1.6 * dp);
    }
}

impl App {
    pub(super) fn open_sheet(&mut self, sheet: Sheet) {
        self.flush_draft();
        self.sheet_scroll = Scroll::new(false);
        self.reasoning_drag = None;
        if matches!(sheet, Sheet::Usage) {
            self.refresh_usage(false);
        }
        if matches!(sheet, Sheet::Model) {
            self.model_group = self.current_model_group();
            self.rail_scroll = Scroll::new(false);
            self.request_settings();
        }
        self.sheet = Some(sheet);
    }

    /// The model selection the chat's pills show and change: the open thread's, the new
    /// thread's, or none in a plain chat.
    pub(super) fn current_selection(&self) -> Option<Value> {
        if self.plain.open {
            return None;
        }
        match &self.open_thread {
            Some(id) => self
                .shell
                .threads
                .iter()
                .find(|thread| &thread.id == id)
                .and_then(|thread| thread.model.clone()),
            None => self.new_thread.model.clone(),
        }
    }

    pub(super) fn current_modes(&self) -> (String, String) {
        match &self.open_thread {
            Some(id) => self
                .shell
                .threads
                .iter()
                .find(|thread| &thread.id == id)
                .map_or(("full-access".into(), "default".into()), |thread| {
                    (thread.runtime_mode.clone(), thread.interaction_mode.clone())
                }),
            None => (
                self.new_thread.runtime_mode.clone(),
                self.new_thread.interaction_mode.clone(),
            ),
        }
    }

    pub(super) fn model_of(&self, selection: &Value) -> Option<&ModelChoice> {
        let slug = selection["model"].as_str().unwrap_or_default();
        let instance = selection["instanceId"].as_str().unwrap_or_default();
        self.models
            .iter()
            .find(|model| model.slug == slug && (instance.is_empty() || model.instance_id == instance))
    }

    /// Applies a new selection to the open thread (on the computer too) or the new thread.
    fn apply_selection(&mut self, selection: Value) {
        match self.open_thread.clone() {
            Some(thread_id) => {
                if let Some(thread) = self.shell.threads.iter_mut().find(|t| t.id == thread_id) {
                    thread.model = Some(selection.clone());
                }
                self.send(Command::SetModel {
                    thread_id,
                    selection,
                });
            }
            None => self.new_thread.model = Some(selection),
        }
    }

    pub(super) fn pick_model(&mut self, selection: Value) {
        // Keep the reasoning level when the new model has it.
        let level = self
            .current_selection()
            .and_then(|current| t5_client::selection_reasoning(&current));
        let mut next = selection;
        if let (Some(level), Some(reasoning)) = (
            level,
            self.model_of(&next).and_then(|model| model.reasoning.clone()),
        ) && reasoning.choices.iter().any(|(id, _)| *id == level)
        {
            next = t5_client::with_reasoning(&next, &reasoning.id, &level);
        }
        self.apply_selection(next);
        self.sheet = None;
    }

    pub(super) fn pick_reasoning(&mut self, level: String) {
        if self.plain.open {
            self.plain.pick_effort(&level, &self.data_dir);
            return;
        }
        let Some(selection) = self.current_selection() else {
            return;
        };
        let Some(reasoning) = self.model_of(&selection).and_then(|model| model.reasoning.clone())
        else {
            return;
        };
        if t5_client::selection_reasoning(&selection).as_deref() == Some(level.as_str()) {
            return;
        }
        self.apply_selection(t5_client::with_reasoning(&selection, &reasoning.id, &level));
    }

    pub(super) fn set_access(&mut self, mode: String) {
        match self.open_thread.clone() {
            Some(thread_id) => {
                if let Some(thread) = self.shell.threads.iter_mut().find(|t| t.id == thread_id) {
                    thread.runtime_mode = mode.clone();
                }
                self.send(Command::SetRuntimeMode {
                    thread_id,
                    runtime_mode: mode,
                });
            }
            None => self.new_thread.runtime_mode = mode,
        }
    }

    pub(super) fn set_plan(&mut self, plan: bool) {
        let mode = if plan { "plan" } else { "default" }.to_owned();
        match self.open_thread.clone() {
            Some(thread_id) => {
                if let Some(thread) = self.shell.threads.iter_mut().find(|t| t.id == thread_id) {
                    thread.interaction_mode = mode.clone();
                }
                self.send(Command::SetInteractionMode {
                    thread_id,
                    interaction_mode: mode,
                });
            }
            None => self.new_thread.interaction_mode = mode,
        }
    }

    pub(super) fn settle(&mut self, thread_id: String, settled: bool) {
        if let Some(thread) = self.shell.threads.iter_mut().find(|t| t.id == thread_id) {
            thread.settled_override = Some(if settled { "settled" } else { "active" }.into());
        }
        self.send(Command::Settle { thread_id, settled });
        self.sheet = None;
    }

    pub(super) fn toggle_project(&mut self, project_id: String) {
        if !self.hidden_projects.remove(&project_id) {
            self.hidden_projects.insert(project_id);
        }
        self.save_hidden_projects();
    }

    pub(super) fn show_all_projects(&mut self) {
        self.hidden_projects.clear();
        self.save_hidden_projects();
    }

    fn save_hidden_projects(&self) {
        let text: Vec<&str> = self.hidden_projects.iter().map(String::as_str).collect();
        let _ = std::fs::write(hidden_projects_file(&self.data_dir), text.join("\n"));
    }

    /// What the open plain chat asks: its target's provider instance and model.
    fn plain_target(&self) -> Option<Value> {
        self.plain.selected(&self.plain.options()).map(|option| option.target)
    }

    /// The limits of the provider the open thread or chat runs on.
    pub(super) fn thread_limits(&self) -> Option<ProviderLimits> {
        let instance = if self.plain.open {
            self.plain_target()?["providerInstanceId"].clone()
        } else {
            self.current_selection()?["instanceId"].clone()
        };
        let instance = instance.as_str()?;
        self.tabs
            .limits
            .iter()
            .find(|limits| limits.instance_id == instance && limits.windows.iter().any(|w| !w.uncapped))
            .cloned()
    }

    /// The usage gauge at the right of the top bar: a full ring of what is used of the
    /// fullest window, the percentage beside it, `room` px from the edge. Returns its width, 0 when
    /// the provider reports no limits.
    pub(super) fn draw_usage_gauge(&mut self, pixmap: &mut Pixmap, top: f32, bar_height: f32, room: f32) -> f32 {
        let Some(limits) = self.thread_limits() else {
            return 0.0;
        };
        let Some(window) = limits
            .windows
            .iter()
            .filter(|window| !window.uncapped)
            .min_by(|a, b| usage::remaining_percent(a).total_cmp(&usage::remaining_percent(b)))
        else {
            return 0.0;
        };
        let dp = self.dp;
        let p = self.palette;
        let width = pixmap.width() as f32 - room;
        let used = window.used_percent.clamp(0.0, 100.0).round() as f32;
        let tone = if used > 80.0 {
            p.destructive
        } else if used > 50.0 {
            p.warning
        } else {
            limits.color
        };
        let text = format!("{used:.0}%");
        let size = 13.0 * dp;
        let text_width = self.fonts.width(&text, size, Weight::Medium);
        let radius = 9.0 * dp;
        let right = width - 16.0 * dp;
        let cx = right - text_width - 7.0 * dp - radius;
        let cy = top + bar_height / 2.0;
        let full = 2.0 * std::f32::consts::PI;
        let start = -std::f32::consts::FRAC_PI_2;
        arc(pixmap, cx, cy, radius, 0.0, full, p.muted, 3.0 * dp);
        if used > 0.5 {
            arc(pixmap, cx, cy, radius, start, start + full * used / 100.0, tone, 3.0 * dp);
        }
        self.fonts.draw(
            pixmap,
            &text,
            right - text_width,
            cy + self.fonts.ascent(size) / 2.0 - 1.5 * dp,
            size,
            Weight::Medium,
            p.foreground,
        );
        let left = cx - radius - 8.0 * dp;
        if let Some(rect) = Rect::from_xywh(left, top, width - left, bar_height) {
            self.hits.push((rect, Action::OpenSheet(Sheet::Usage)));
        }
        width - left
    }

    /// The context window of the open thread: (used tokens, window size).
    pub(super) fn context_numbers(&self) -> (f64, Option<f64>) {
        let reported = self.chat.as_ref().and_then(|chat| chat.context);
        let window = reported
            .and_then(|context| context.max_tokens)
            .filter(|max| *max > 0.0)
            .or_else(|| {
                self.current_selection()
                    .as_ref()
                    .and_then(|selection| self.model_of(selection))
                    .and_then(|model| model.context_window_tokens)
            });
        (reported.map_or(0.0, |context| context.used_tokens), window)
    }

    /// The controls under the composer, as on the desktop: model, reasoning and permissions
    /// on the left, how full the context is on the right. `y` is their top.
    pub(super) fn draw_composer_pills(&mut self, pixmap: &mut Pixmap, y: f32) -> f32 {
        let dp = self.dp;
        let p = self.palette;
        let width = pixmap.width() as f32;
        let height = 34.0 * dp;
        let size = 13.0 * dp;
        let gap = 6.0 * dp;
        let cy = y + height / 2.0;
        let mut x = 12.0 * dp;
        let mut right = width - 12.0 * dp;

        // The context ring: tap for the numbers. Plain chats go without.
        if !self.plain.open {
            let (used, window) = self.context_numbers();
            let share = window.map(|max| (used / max).clamp(0.0, 1.0) as f32);
            let label = match share {
                Some(share) => format!("{:.0}%", share * 100.0),
                None => t5_client::format_context_tokens(used),
            };
            let small = 12.0 * dp;
            let label_width = self.fonts.width(&label, small, Weight::Medium);
            let ring = 8.0 * dp;
            let ring_x = right - label_width - 6.0 * dp - ring;
            let tone = match share {
                Some(share) if share > 0.9 => p.destructive,
                Some(share) if share > 0.75 => p.warning,
                _ => p.muted_foreground,
            };
            let full = 2.0 * std::f32::consts::PI;
            arc(pixmap, ring_x, cy, ring, 0.0, full, p.muted, 2.5 * dp);
            if let Some(share) = share.filter(|share| *share > 0.005) {
                let start = -std::f32::consts::FRAC_PI_2;
                arc(pixmap, ring_x, cy, ring, start, start + share * full, tone, 2.5 * dp);
            }
            self.fonts.draw(
                pixmap,
                &label,
                right - label_width,
                cy + self.fonts.ascent(small) / 2.0 - 1.5 * dp,
                small,
                Weight::Medium,
                p.muted_foreground,
            );
            let left = ring_x - ring - 8.0 * dp;
            if let Some(hit) = Rect::from_xywh(left, y - 6.0 * dp, width - left, height + 12.0 * dp) {
                self.hits.push((hit, Action::OpenSheet(Sheet::Context)));
            }
            right = left - 4.0 * dp;
        }

        enum Pill {
            /// A model: its provider's colour, its name.
            Model(u32, String, Option<String>),
            /// Reasoning as the desktop's bars, or its word for named levels.
            Effort(Option<(usize, usize)>, String),
            /// Permissions as their icon, with the plan mark when planning first.
            Access(String, bool),
        }
        let mut pills: Vec<(Pill, Action)> = Vec::new();
        if self.plain.open {
            let options = self.plain.options();
            let label = self
                .plain
                .selected(&options)
                .map_or(t("Pick a model").to_owned(), |option| option.label);
            let logo = self.plain.selected(&options).and_then(|option| self.option_logo(&option.target));
            pills.push((Pill::Model(p.primary, label, logo), Action::OpenSheet(Sheet::Model)));
            let efforts = super::plain::PlainState::efforts();
            let effort = self.plain.effort();
            let label = efforts.iter().find(|(id, _)| id == effort).map(|(_, label)| label.clone());
            pills.push((
                Pill::Effort(effort_glyph(&efforts, effort), label.unwrap_or_default()),
                Action::OpenSheet(Sheet::Reasoning),
            ));
        } else {
            let selection = self.current_selection();
            let model = selection.as_ref().and_then(|selection| self.model_of(selection)).cloned();
            let provider_color = model
                .as_ref()
                .map_or(p.primary, |model| self.provider_color(&model.instance_id, &model.provider));
            let model_label = model.as_ref().map_or_else(
                || {
                    selection
                        .as_ref()
                        .and_then(|selection| selection["model"].as_str())
                        .unwrap_or(t("Model"))
                        .to_owned()
                },
                |model| model.name.clone(),
            );
            let logo = model.as_ref().and_then(|model| self.model_logo(model));
            pills.push((Pill::Model(provider_color, model_label, logo), Action::OpenSheet(Sheet::Model)));
            if let Some(reasoning) = model.as_ref().and_then(|model| model.reasoning.clone()) {
                let level = selection
                    .as_ref()
                    .and_then(t5_client::selection_reasoning)
                    .or(reasoning.default.clone());
                let glyph = level.as_deref().and_then(|level| effort_glyph(&reasoning.choices, level));
                let label = level
                    .and_then(|level| {
                        reasoning
                            .choices
                            .iter()
                            .find(|(id, _)| *id == level)
                            .map(|(_, label)| label.clone())
                    })
                    .unwrap_or_else(|| reasoning.label.clone());
                pills.push((Pill::Effort(glyph, capitalized(&label)), Action::OpenSheet(Sheet::Reasoning)));
            }
            let (runtime, interaction) = self.current_modes();
            pills.push((Pill::Access(runtime, interaction == "plan"), Action::OpenSheet(Sheet::Mode)));
        }

        let pad = 10.0 * dp;
        let chevron_room = 14.0 * dp;
        let natural = |app: &App, pill: &Pill| match pill {
            Pill::Model(_, label, logo) => {
                pad + if logo.is_some() { 20.0 } else { 12.0 } * dp
                    + app.fonts.width(label, size, Weight::Medium)
                    + chevron_room
                    + pad
            }
            Pill::Effort(Some((count, _)), _) => pad + 4.0 * dp * *count as f32 + chevron_room + pad,
            Pill::Effort(None, label) => pad + app.fonts.width(label, size, Weight::Medium) + chevron_room + pad,
            Pill::Access(_, plan) => {
                pad + 16.0 * dp + if *plan { 20.0 * dp } else { 0.0 } + chevron_room + pad
            }
        };
        // The model's name gives way first, so everything fits next to the context.
        let others: f32 = pills.iter().skip(1).map(|(pill, _)| natural(self, pill) + gap).sum();
        for (index, (pill, action)) in pills.into_iter().enumerate() {
            let mut pill_width = natural(self, &pill);
            if index == 0 {
                pill_width = pill_width.min((right - x - others).max(72.0 * dp));
            }
            if x + pill_width > right + 1.0 {
                break;
            }
            let Some(rect) = Rect::from_xywh(x, y, pill_width, height) else {
                break;
            };
            round_rect(pixmap, rect, height / 2.0, p.secondary);
            stroke_round_rect(pixmap, rect, height / 2.0, p.border, dp);
            let baseline = cy + self.fonts.ascent(size) / 2.0 - 1.5 * dp;
            let mut pen = x + pad;
            match &pill {
                Pill::Model(dot, label, logo) => {
                    let drawn = logo
                        .as_deref()
                        .is_some_and(|logo| self.draw_logo(pixmap, logo, pen + 7.0 * dp, cy, 15.0 * dp));
                    if drawn {
                        pen += 20.0 * dp;
                    } else {
                        circle(pixmap, pen + 4.0 * dp, cy, 4.0 * dp, *dot);
                        pen += if logo.is_some() { 20.0 } else { 12.0 } * dp;
                    }
                    let room = x + pill_width - pad - chevron_room - pen;
                    let label = self.fonts.ellipsize(label, size, Weight::Medium, room);
                    pen += self.fonts.draw(pixmap, &label, pen, baseline, size, Weight::Medium, p.secondary_foreground);
                }
                // As the desktop: the level in the muted text colour.
                Pill::Effort(Some((count, filled)), _) => {
                    pen += draw_effort_glyph(pixmap, pen, cy + 6.0 * dp, dp, *count, *filled, p.muted_foreground);
                }
                Pill::Effort(None, label) => {
                    pen += self.fonts.draw(pixmap, label, pen, baseline, size, Weight::Medium, p.muted_foreground);
                }
                Pill::Access(mode, plan) => {
                    icons::access(pixmap, mode, pen + 8.0 * dp, cy, dp, p.secondary_foreground);
                    pen += 16.0 * dp;
                    if *plan {
                        icons::list_todo(pixmap, pen + 12.0 * dp, cy, dp, p.primary);
                        pen += 20.0 * dp;
                    }
                }
            }
            chevron(pixmap, pen + 8.0 * dp, cy, dp, p.muted_foreground);
            if let Some(hit) = Rect::from_xywh(x, y - 6.0 * dp, pill_width, height + 12.0 * dp) {
                self.hits.push((hit, action));
            }
            x += pill_width + gap;
        }
        height
    }

    /// The open sheet over the screen, with a scrim that closes it.
    pub(super) fn draw_sheet(&mut self, pixmap: &mut Pixmap, insets_bottom: f32, insets_top: f32) {
        let Some(sheet) = self.sheet.clone() else {
            return;
        };
        let dp = self.dp;
        let p = self.palette;
        let width = pixmap.width() as f32;
        let height = pixmap.height() as f32;
        fill_rect(pixmap, 0.0, 0.0, width, height, 0x0000_0088);
        if let Some(scrim) = Rect::from_xywh(0.0, 0.0, width, height) {
            self.hits.push((scrim, Action::CloseSheet));
        }

        let rows = self.sheet_rows(&sheet);
        let title = match &sheet {
            Sheet::Model => t("Model").to_owned(),
            Sheet::Reasoning => t("Reasoning").to_owned(),
            Sheet::Mode => t("Permissions").to_owned(),
            Sheet::Context => t("Context window").to_owned(),
            Sheet::Background => t("Background work").to_owned(),
            Sheet::Usage => self
                .thread_limits()
                .map_or(t("Usage").to_owned(), |limits| format!("{} usage", limits.name)),
            Sheet::Projects => t("Projects").to_owned(),
            Sheet::NewThreadProject => t("New thread in").to_owned(),
            Sheet::Thread(id) => self
                .shell
                .threads
                .iter()
                .find(|thread| &thread.id == id)
                .map_or(t("Thread").to_owned(), |thread| thread.title.clone()),
        };
        // The model sheet keeps the providers in a rail on the left, as the desktop's picker.
        let rail = if sheet == Sheet::Model {
            76.0 * dp
        } else {
            0.0
        };
        let header = 56.0 * dp;
        let content: f32 = rows.iter().map(|row| row.height(dp)).sum::<f32>() + 12.0 * dp;
        let max = height - insets_top - 48.0 * dp;
        let sheet_height = if rail > 0.0 {
            (height * 0.72).min(max)
        } else {
            (header + content + insets_bottom).min(max)
        };
        let top = height - sheet_height;
        let Some(panel) = Rect::from_xywh(0.0, top, width, sheet_height + 24.0 * dp) else {
            return;
        };
        round_rect(pixmap, panel, 20.0 * dp, p.popover);
        // The sheet swallows taps that hit no row.
        self.hits.push((panel, Action::None));
        let view_top = top + header;
        let view_bottom = height - insets_bottom;
        self.sheet_scroll.max = (content - (view_bottom - view_top)).max(0.0);
        self.sheet_scroll.clamp();
        let mut y = view_top - self.sheet_scroll.offset;
        for row in rows {
            let h = row.height(dp);
            if y + h > view_top - 1.0 && y < view_bottom + 1.0 {
                self.draw_sheet_row(pixmap, row, y, rail, width, view_top, view_bottom);
            }
            y += h;
        }
        icons::scrollbar(
            pixmap,
            width,
            view_top,
            view_bottom,
            self.sheet_scroll.offset,
            self.sheet_scroll.max,
            dp,
            scrollbar_tone(p),
        );
        if rail > 0.0 {
            self.draw_model_rail(pixmap, rail, view_top, view_bottom);
        }
        // The header last, over rows scrolled under it.
        if let Some(path) = round_rect_top(top, width, header, 20.0 * dp) {
            let mut paint = Paint::default();
            paint.set_color(color(p.popover));
            paint.anti_alias = true;
            pixmap.fill_path(&path, &paint, tiny_skia::FillRule::Winding, Transform::identity(), None);
        }
        fill_rect(pixmap, width / 2.0 - 18.0 * dp, top + 8.0 * dp, 36.0 * dp, 4.0 * dp, p.border);
        let size = 16.0 * dp;
        let title = self.fonts.ellipsize(&title, size, Weight::Medium, width - 48.0 * dp);
        let title_width = self.fonts.width(&title, size, Weight::Medium);
        self.fonts.draw(
            pixmap,
            &title,
            (width - title_width) / 2.0,
            top + 38.0 * dp,
            size,
            Weight::Medium,
            p.popover_foreground,
        );
        if self.sheet_scroll.offset > 0.0 || rail > 0.0 {
            fill_rect(pixmap, 0.0, view_top - dp, width, dp, p.border);
        }
    }

    /// The model sheet's providers: one tile each with its logo, the chosen one lit. The rail
    /// scrolls on its own when the providers outgrow it.
    fn draw_model_rail(&mut self, pixmap: &mut Pixmap, rail: f32, view_top: f32, view_bottom: f32) {
        let dp = self.dp;
        let p = self.palette;
        fill_rect(pixmap, 0.0, view_top, rail, view_bottom - view_top, p.popover);
        fill_rect(pixmap, rail - dp, view_top, dp, view_bottom - view_top, p.border);
        self.rail_area = Rect::from_xywh(0.0, view_top, rail, view_bottom - view_top);
        let groups = self.model_groups();
        let chosen = self.shown_model_group();
        let tile = 46.0 * dp;
        let step = 70.0 * dp;
        let content = groups.len() as f32 * step + 20.0 * dp;
        self.rail_scroll.max = (content - (view_bottom - view_top)).max(0.0);
        self.rail_scroll.clamp();
        let mut y = view_top + 10.0 * dp - self.rail_scroll.offset;
        let cx = rail / 2.0;
        for group in groups {
            if y > view_bottom {
                break;
            }
            if y + step < view_top {
                y += step;
                continue;
            }
            let picked = chosen.as_deref() == Some(group.key.as_str());
            if let Some(rect) = Rect::from_xywh(cx - tile / 2.0, y, tile, tile) {
                round_rect(pixmap, rect, 12.0 * dp, if picked { p.accent } else { p.secondary });
                if picked {
                    stroke_round_rect(pixmap, rect, 12.0 * dp, p.primary, 1.5 * dp);
                }
            }
            if picked {
                fill_rect(pixmap, 0.0, y + 10.0 * dp, 3.0 * dp, tile - 20.0 * dp, p.primary);
            }
            let drawn = if group.key == FAVORITES {
                icons::star(pixmap, cx, y + tile / 2.0, dp * 1.3, group.tone);
                true
            } else {
                group
                    .logo
                    .as_deref()
                    .is_some_and(|logo| self.draw_logo(pixmap, logo, cx, y + tile / 2.0, 26.0 * dp))
            };
            if !drawn {
                let initials = initials(&group.name);
                let size = 15.0 * dp;
                let text_width = self.fonts.width(&initials, size, Weight::Bold);
                self.fonts.draw(
                    pixmap,
                    &initials,
                    cx - text_width / 2.0,
                    y + tile / 2.0 + self.fonts.ascent(size) / 2.0 - 1.5 * dp,
                    size,
                    Weight::Bold,
                    group.tone,
                );
            }
            let small = 10.5 * dp;
            let label = self.fonts.ellipsize(&group.name, small, Weight::Regular, rail - 8.0 * dp);
            let label_width = self.fonts.width(&label, small, Weight::Regular);
            self.fonts.draw(
                pixmap,
                &label,
                cx - label_width / 2.0,
                y + tile + 14.0 * dp,
                small,
                if picked { Weight::Medium } else { Weight::Regular },
                if picked { p.popover_foreground } else { p.muted_foreground },
            );
            let top = (y - 4.0 * dp).max(view_top);
            let bottom = (y - 4.0 * dp + step).min(view_bottom);
            if let Some(hit) = Rect::from_xywh(0.0, top, rail, bottom - top) {
                self.hits.push((hit, Action::PickModelGroup(group.key)));
            }
            y += step;
        }
        icons::scrollbar(
            pixmap,
            rail,
            view_top,
            view_bottom,
            self.rail_scroll.offset,
            self.rail_scroll.max,
            dp,
            scrollbar_tone(p),
        );
    }

    /// A provider's colour: its limits' accent, else its family's.
    pub(super) fn provider_color(&self, instance_id: &str, name: &str) -> u32 {
        if let Some(limits) = self.tabs.limits.iter().find(|limits| limits.instance_id == instance_id) {
            return limits.color;
        }
        let lower = format!("{instance_id} {name}").to_lowercase();
        if lower.contains("claude") {
            0xd97757ff
        } else if lower.contains("codex") || lower.contains("openai") || lower.contains("gpt") {
            self.palette.foreground
        } else if lower.contains("opencode") {
            0x5b9bbdff
        } else if lower.contains("gemini") || lower.contains("antigravity") {
            0x8c7bd1ff
        } else if lower.contains("local") {
            0x4d9f8aff
        } else if lower.contains("cursor") {
            0x8b8b8bff
        } else {
            const TONES: [u32; 5] = [0x3b82f6ff, 0x10b981ff, 0xf59e0bff, 0xec4899ff, 0x8b5cf6ff];
            let hash = lower.bytes().fold(0usize, |hash, byte| hash.wrapping_mul(31).wrapping_add(byte as usize));
            TONES[hash % TONES.len()]
        }
    }

    /// The model sheet's groups. Thread chats group by provider instance, after the
    /// favourites; plain chats by API.
    fn model_groups(&self) -> Vec<ModelGroup> {
        let mut groups: Vec<ModelGroup> = Vec::new();
        if self.has_favorites() {
            groups.push(ModelGroup {
                key: FAVORITES.into(),
                name: t("Favorites").into(),
                tone: self.palette.popover_foreground,
                logo: None,
            });
        }
        if self.plain.open {
            for option in self.plain.options() {
                // Auto has no tab of its own: it is always a favourite.
                if is_auto(&option.target["providerInstanceId"]) {
                    continue;
                }
                if !groups.iter().any(|group| group.key == option.group) {
                    groups.push(ModelGroup {
                        tone: self.provider_color(&option.group, &option.group),
                        logo: self.option_logo(&option.target),
                        key: option.group.clone(),
                        name: option.group,
                    });
                }
            }
        } else {
            for model in self.shown_models() {
                if !is_routing(&model.instance_id)
                    && !groups.iter().any(|group| group.key == model.instance_id)
                {
                    groups.push(ModelGroup {
                        key: model.instance_id.clone(),
                        name: model.provider.clone(),
                        tone: self.provider_color(&model.instance_id, &model.provider),
                        logo: self.model_logo(model),
                    });
                }
            }
        }
        groups
    }

    /// The thread models Settings leaves on.
    fn shown_models(&self) -> impl Iterator<Item = &ModelChoice> {
        self.models.iter().filter(|model| {
            model.is_custom
                || !model_hidden(&self.plain.model_preferences, &model.instance_id, &model.slug)
        })
    }

    /// The favourites a thread can use, routing models first.
    fn favorite_models(&self) -> Vec<&ModelChoice> {
        let auto = self.shown_models().filter(|model| is_routing(&model.instance_id));
        let picked = self.plain.favorites.iter().filter_map(|(instance, slug)| {
            self.models.iter().find(|model| {
                &model.instance_id == instance
                    && !is_routing(instance)
                    && upstream_model(&model.slug) == upstream_model(slug)
            })
        });
        auto.chain(picked).collect()
    }

    /// The favourites a plain chat can use, routing models first.
    fn favorite_options(&self) -> Vec<ChatOption> {
        let options = self.plain.options();
        let auto = options.iter().filter(|option| is_auto(&option.target["providerInstanceId"]));
        let picked = self.plain.favorites.iter().filter_map(|(instance, slug)| {
            options.iter().find(|option| {
                !is_routing(instance) && self.plain.is_favorite(option, instance, slug)
            })
        });
        auto.chain(picked).cloned().collect()
    }

    fn has_favorites(&self) -> bool {
        if self.plain.open {
            !self.favorite_options().is_empty()
        } else {
            !self.favorite_models().is_empty()
        }
    }

    fn dark(&self) -> bool {
        t5_theme::desktop::is_dark(self.palette.background)
    }

    /// A thread model's provider logo, as the desktop resolves it.
    fn model_logo(&self, model: &ModelChoice) -> Option<String> {
        let instance = &self.plain.provider_instances[model.instance_id.as_str()];
        if instance.is_null() && is_routing(&model.instance_id) {
            return Some(AUTO_MODE.into());
        }
        // The computer's settings are not here yet: a custom API must not pass as its harness.
        if instance.is_null() && upstream_model(&model.slug) != model.slug {
            return None;
        }
        logo_source(instance, &model.driver, self.dark())
    }

    /// A plain chat target's logo: its provider instance's, else its runtime's.
    fn option_logo(&self, target: &Value) -> Option<String> {
        let dark = self.dark();
        target["providerInstanceId"]
            .as_str()
            .and_then(|id| {
                let instance = &self.plain.provider_instances[id];
                logo_source(instance, instance["driver"].as_str().unwrap_or_default(), dark)
            })
            .or_else(|| runtime_source(target))
    }

    /// The group of the chat's model, so the sheet opens on it.
    /// The provider the model sheet shows: the one tapped in the rail, else the current one.
    fn shown_model_group(&self) -> Option<String> {
        self.model_group.clone().or_else(|| self.current_model_group())
    }

    fn current_model_group(&self) -> Option<String> {
        if self.plain.open {
            let options = self.plain.options();
            let selected = self.plain.selected(&options);
            if selected
                .as_ref()
                .is_some_and(|option| is_auto(&option.target["providerInstanceId"]))
            {
                return Some(FAVORITES.into());
            }
            return selected
                .map(|option| option.group)
                .or_else(|| options.first().map(|option| option.group.clone()));
        }
        self.current_selection()
            .and_then(|selection| selection["instanceId"].as_str().map(str::to_owned))
            .filter(|instance| self.models.iter().any(|model| &model.instance_id == instance))
            .or_else(|| self.shown_models().next().map(|model| model.instance_id.clone()))
            .map(|instance| if is_routing(&instance) { FAVORITES.into() } else { instance })
    }

    fn sheet_rows(&self, sheet: &Sheet) -> Vec<SheetRow> {
        let mut rows = Vec::new();
        match sheet {
            Sheet::Background => self.background_rows(&mut rows),
            Sheet::Model if self.plain.open => {
                let options = self.plain.options();
                let picked = self.plain.selected(&options).map(|option| option.key);
                if options.is_empty() {
                    rows.push(SheetRow::Note(
                        t("No chat model yet. Start a local runtime (Settings, Local models) or add an API provider.").into(),
                    ));
                }
                let group = self.shown_model_group().unwrap_or_default();
                let favorites = group == FAVORITES;
                let shown = if favorites {
                    rows.push(SheetRow::Heading(t("Favorites").into(), None));
                    self.favorite_options()
                } else {
                    rows.push(SheetRow::Heading(group.clone(), None));
                    options.into_iter().filter(|option| option.group == group).collect()
                };
                for option in shown {
                    rows.push(SheetRow::Choice {
                        logo: self.option_logo(&option.target),
                        label: option.label.clone(),
                        detail: if favorites { option.group.clone() } else { String::new() },
                        picked: picked.as_deref() == Some(option.key.as_str()),
                        action: Action::PickPlainModel(option.key),
                    });
                }
            }
            Sheet::Model => {
                let current = self.current_selection();
                if self.models.is_empty() {
                    rows.push(SheetRow::Note(t("No model is available on the computer.").into()));
                }
                let group = self.shown_model_group().unwrap_or_default();
                let favorites = group == FAVORITES;
                let shown: Vec<&ModelChoice> = if favorites {
                    rows.push(SheetRow::Heading(t("Favorites").into(), None));
                    self.favorite_models()
                } else {
                    if let Some(first) = self.models.iter().find(|model| model.instance_id == group) {
                        rows.push(SheetRow::Heading(first.provider.clone(), None));
                    }
                    self.shown_models().filter(|model| model.instance_id == group).collect()
                };
                for model in shown {
                    let picked = current.as_ref().is_some_and(|selection| {
                        selection["model"] == model.slug.as_str()
                            && selection["instanceId"]
                                .as_str()
                                .is_none_or(|instance| instance == model.instance_id)
                    });
                    let mut detail = Vec::new();
                    if favorites {
                        detail.push(model.provider.clone());
                    }
                    if model.is_default {
                        detail.push(t("Default").to_owned());
                    }
                    if let Some(tokens) = model.context_window_tokens {
                        detail.push(format!(
                            "{} context",
                            t5_client::format_context_tokens(tokens).to_uppercase()
                        ));
                    }
                    if let Some(reasoning) = &model.reasoning {
                        detail.push(format!("{} levels", reasoning.choices.len()));
                    }
                    rows.push(SheetRow::Choice {
                        logo: self.model_logo(model),
                        label: model.name.clone(),
                        detail: detail.join(" · "),
                        picked,
                        action: Action::PickModel(model.selection()),
                    });
                }
            }
            Sheet::Reasoning if self.plain.open => {
                let options = self.plain.options();
                rows.push(SheetRow::Slider {
                    model: self.plain.selected(&options).map(|option| option.label).unwrap_or_default(),
                    choices: super::plain::PlainState::efforts(),
                    value: Some(self.plain.effort().to_owned()),
                    default: Some("default".into()),
                });
                rows.push(SheetRow::Note(
                    t("Default leaves it to the model. Models without reasoning ignore the level.").into(),
                ));
            }
            Sheet::Reasoning => {
                if let Some(selection) = self.current_selection()
                    && let Some(model) = self.model_of(&selection)
                    && let Some(reasoning) = model.reasoning.clone()
                {
                    let level = t5_client::selection_reasoning(&selection)
                        .or(reasoning.default.clone());
                    rows.push(SheetRow::Slider {
                        model: model.name.clone(),
                        choices: reasoning.choices.clone(),
                        value: level,
                        default: reasoning.default.clone(),
                    });
                    rows.push(SheetRow::Note(
                        t("More reasoning thinks longer before it answers and uses more of the limit.")
                            .into(),
                    ));
                } else {
                    rows.push(SheetRow::Note(t("This model has no reasoning levels.").into()));
                }
            }
            Sheet::Mode => {
                let (runtime, interaction) = self.current_modes();
                rows.push(SheetRow::Access(runtime));
                rows.push(SheetRow::PlanToggle(interaction == "plan"));
            }
            Sheet::Context => {
                let (used, window) = self.context_numbers();
                let format = t5_client::format_context_tokens;
                match window {
                    Some(window) => {
                        let share = (used / window).clamp(0.0, 1.0);
                        rows.push(SheetRow::Bar {
                            label: t("Used").into(),
                            value: format!("{:.0}%", share * 100.0),
                            share,
                            detail: format!(
                                "{} of {} tokens · {} left",
                                format(used),
                                format(window),
                                format((window - used).max(0.0))
                            ),
                        });
                    }
                    None => rows.push(SheetRow::Note(format!(
                        "{} tokens used. The model does not say how large its window is.",
                        format(used)
                    ))),
                }
                rows.push(SheetRow::Note(
                    if self.plain.open {
                        t("Estimated from the text: the whole chat is sent with every message.")
                    } else {
                        t("Everything the thread has said and read counts. When the window is full, the agent sums up the conversation and goes on.")
                    }
                    .into(),
                ));
            }
            Sheet::Usage => match self.thread_limits() {
                Some(limits) => {
                    for window in limits.windows.iter().filter(|window| !window.uncapped) {
                        rows.push(SheetRow::Window(window.clone(), limits.color));
                    }
                    rows.push(SheetRow::Note(
                        t("How much of each limit is used. The line marks where even use would be by now.")
                            .into(),
                    ));
                }
                None => rows.push(SheetRow::Note(t("This provider reports no limits.").into())),
            },
            Sheet::Projects => {
                rows.push(SheetRow::Choice {
                    logo: None,
                    label: t("Show all projects").into(),
                    detail: String::new(),
                    picked: self.hidden_projects.is_empty(),
                    action: Action::ShowAllProjects,
                });
                rows.push(SheetRow::Heading(t("Shown in the list").into(), None));
                for project in self.shell.projects.iter().filter(|project| !project.archived) {
                    rows.push(SheetRow::Toggle {
                        label: project.title.clone(),
                        on: !self.hidden_projects.contains(&project.id),
                        action: Action::ToggleProject(project.id.clone()),
                    });
                }
            }
            Sheet::NewThreadProject => {
                let mut projects: Vec<_> =
                    self.shell.projects.iter().filter(|project| !project.archived).collect();
                projects.sort_by_key(|project| !project.pinned);
                for project in projects {
                    rows.push(SheetRow::Choice {
                        logo: None,
                        label: project.title.clone(),
                        detail: if project.pinned { t("Pinned").into() } else { String::new() },
                        picked: false,
                        action: Action::NewThread(project.id.clone()),
                    });
                }
            }
            Sheet::Thread(id) => {
                let settled = self
                    .shell
                    .threads
                    .iter()
                    .find(|thread| &thread.id == id)
                    .is_some_and(|thread| thread.is_settled(now_seconds()));
                rows.push(SheetRow::Choice {
                    logo: None,
                    label: t("Open").into(),
                    detail: String::new(),
                    picked: false,
                    action: Action::OpenThread(id.clone()),
                });
                rows.push(if settled {
                    SheetRow::Choice {
                        logo: None,
                        label: t("Move back to active").into(),
                        detail: t("It stays in the list until you settle it.").into(),
                        picked: false,
                        action: Action::Settle(id.clone(), false),
                    }
                } else {
                    SheetRow::Choice {
                        logo: None,
                        label: t("Settle").into(),
                        detail: t("Moves it to Settled, as on the computer.").into(),
                        picked: false,
                        action: Action::Settle(id.clone(), true),
                    }
                });
            }
        }
        rows
    }

    #[allow(clippy::too_many_arguments)]
    fn draw_sheet_row(
        &mut self,
        pixmap: &mut Pixmap,
        row: SheetRow,
        y: f32,
        left: f32,
        right: f32,
        view_top: f32,
        view_bottom: f32,
    ) {
        let dp = self.dp;
        let p = self.palette;
        let margin = left + 20.0 * dp;
        let width = right;
        let inner = right - margin - 20.0 * dp;
        let h = row.height(dp);
        let hit = |top: f32| {
            let top_clamped = top.max(view_top);
            let bottom = (top + h).min(view_bottom);
            Rect::from_xywh(left, top_clamped, right - left, bottom - top_clamped)
        };
        match row {
            SheetRow::Heading(text, tone) => {
                let size = 12.5 * dp;
                let mut x = margin;
                if let Some(tone) = tone {
                    circle(pixmap, x + 4.0 * dp, y + 23.0 * dp, 4.0 * dp, tone);
                    x += 14.0 * dp;
                }
                self.fonts
                    .draw(pixmap, &text, x, y + 27.0 * dp, size, Weight::Medium, p.muted_foreground);
            }
            SheetRow::Note(text) => {
                self.paragraph(pixmap, &text, margin, y + 8.0 * dp, inner, 13.0 * dp, p.muted_foreground);
            }
            SheetRow::Choice {
                logo,
                label,
                detail,
                picked,
                action,
            } => {
                if picked && let Some(rect) = Rect::from_xywh(left + 8.0 * dp, y + 2.0 * dp, right - left - 16.0 * dp, h - 4.0 * dp) {
                    round_rect(pixmap, rect, 12.0 * dp, p.accent);
                }
                let margin = if let Some(logo) = &logo {
                    let size = 24.0 * dp;
                    let drawn = self.draw_logo(pixmap, logo, margin + size / 2.0, y + h / 2.0, size);
                    if !drawn {
                        circle(pixmap, margin + size / 2.0, y + h / 2.0, size / 2.0, p.muted);
                    }
                    margin + size + 12.0 * dp
                } else {
                    margin
                };
                let inner = right - margin - 20.0 * dp;
                let size = 15.0 * dp;
                let text_width = inner - 28.0 * dp;
                let label = self.fonts.ellipsize(&label, size, if picked { Weight::Medium } else { Weight::Regular }, text_width);
                let baseline = if detail.is_empty() { y + h / 2.0 + self.fonts.ascent(size) / 2.0 - 2.0 * dp } else { y + 24.0 * dp };
                self.fonts.draw(
                    pixmap,
                    &label,
                    margin,
                    baseline,
                    size,
                    if picked { Weight::Medium } else { Weight::Regular },
                    if picked { p.accent_foreground } else { p.popover_foreground },
                );
                if !detail.is_empty() {
                    let detail = self.fonts.ellipsize(&detail, 12.5 * dp, Weight::Regular, text_width);
                    self.fonts.draw(pixmap, &detail, margin, y + 43.0 * dp, 12.5 * dp, Weight::Regular, p.muted_foreground);
                }
                if picked {
                    check(pixmap, right - 28.0 * dp, y + h / 2.0, dp, p.primary);
                }
                if let Some(rect) = hit(y) {
                    self.hits.push((rect, action));
                }
            }
            SheetRow::Toggle { label, on, action } => {
                let size = 15.0 * dp;
                let label = self.fonts.ellipsize(&label, size, Weight::Regular, inner - 60.0 * dp);
                self.fonts.draw(pixmap, &label, margin, y + h / 2.0 + self.fonts.ascent(size) / 2.0 - 2.0 * dp, size, Weight::Regular, p.popover_foreground);
                // A switch.
                let switch_width = 40.0 * dp;
                switch(pixmap, width - 20.0 * dp - switch_width, y + h / 2.0, dp, on, p);
                if let Some(rect) = hit(y) {
                    self.hits.push((rect, action));
                }
            }
            SheetRow::Window(window, tone) => {
                let now = now_seconds() * 1000;
                let used = window.used_percent.clamp(0.0, 100.0).round();
                let size = 14.0 * dp;
                self.fonts.draw(pixmap, &window.label, margin, y + 20.0 * dp, size, Weight::Medium, p.popover_foreground);
                let value = format!("{used:.0}% used");
                let value_width = self.fonts.width(&value, size, Weight::Medium);
                self.fonts.draw(pixmap, &value, margin + inner - value_width, y + 20.0 * dp, size, Weight::Medium, p.popover_foreground);
                if let Some(bar) = Rect::from_xywh(margin, y + 30.0 * dp, inner, 10.0 * dp) {
                    round_rect(pixmap, bar, 5.0 * dp, p.muted);
                }
                let filled = inner * (used / 100.0) as f32;
                if filled >= 1.0 && let Some(fill) = Rect::from_xywh(margin, y + 30.0 * dp, filled, 10.0 * dp) {
                    let tone = match usage::pace(&window, now) {
                        Some(usage::Pace::Ahead) if used > 75.0 => p.destructive,
                        Some(usage::Pace::Ahead) => p.warning,
                        _ => tone,
                    };
                    round_rect(pixmap, fill, 5.0 * dp, tone);
                }
                if let Some(pace) = usage::pace_remaining_percent(&window, now) {
                    let mark = margin + inner * ((100.0 - pace) / 100.0) as f32;
                    fill_rect(pixmap, mark - dp, y + 27.0 * dp, 2.0 * dp, 16.0 * dp, p.foreground);
                }
                let detail = [window.amount_text.clone(), usage::resets_in(&window, now)]
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>()
                    .join(" · ");
                if !detail.is_empty() {
                    self.fonts.draw(pixmap, &detail, margin, y + 58.0 * dp, 12.5 * dp, Weight::Regular, p.muted_foreground);
                }
            }
            SheetRow::Slider {
                model,
                choices,
                value,
                default,
            } => self.draw_reasoning_slider(pixmap, y, width, &model, &choices, value, default),
            SheetRow::Access(current) => {
                // Four icon buttons in one track, the chosen one raised; its name and what it
                // allows below, as in the desktop's permissions menu.
                let track_height = 40.0 * dp;
                let Some(track) = Rect::from_xywh(margin, y + 6.0 * dp, inner, track_height) else {
                    return;
                };
                round_rect(pixmap, track, 12.0 * dp, p.muted);
                let cell = inner / ACCESS_MODES.len() as f32;
                for (index, (id, ..)) in ACCESS_MODES.iter().enumerate() {
                    let x = margin + cell * index as f32;
                    let on = *id == current;
                    if on && let Some(knob) = Rect::from_xywh(x + 3.0 * dp, y + 9.0 * dp, cell - 6.0 * dp, track_height - 6.0 * dp) {
                        round_rect(pixmap, knob, 9.0 * dp, p.popover);
                        stroke_round_rect(pixmap, knob, 9.0 * dp, p.border, dp);
                    }
                    icons::access(
                        pixmap,
                        id,
                        x + cell / 2.0,
                        y + 6.0 * dp + track_height / 2.0,
                        dp * 1.1,
                        if on { p.popover_foreground } else { p.muted_foreground },
                    );
                    if let Some(rect) = Rect::from_xywh(x, y, cell, track_height + 12.0 * dp) {
                        self.hits.push((rect, Action::SetAccess((*id).into())));
                    }
                }
                let (label, detail) = ACCESS_MODES
                    .iter()
                    .find(|(id, ..)| *id == current)
                    .map_or((current.as_str(), ""), |(_, label, detail)| (t(label), t(detail)));
                self.fonts.draw(pixmap, label, margin, y + 76.0 * dp, 15.0 * dp, Weight::Bold, p.popover_foreground);
                self.paragraph(pixmap, detail, margin, y + 84.0 * dp, inner, 13.0 * dp, p.muted_foreground);
            }
            SheetRow::PlanToggle(on) => {
                fill_rect(pixmap, margin, y, inner, dp, p.border);
                let cy = y + h / 2.0 + dp;
                icons::list_todo(pixmap, margin + 8.0 * dp, cy, dp, p.popover_foreground);
                let size = 15.0 * dp;
                self.fonts.draw(pixmap, t("Plan first"), margin + 26.0 * dp, cy + self.fonts.ascent(size) / 2.0 - 2.0 * dp, size, Weight::Medium, p.popover_foreground);
                switch(pixmap, margin + inner - 40.0 * dp, cy, dp, on, p);
                if let Some(rect) = hit(y) {
                    self.hits.push((rect, Action::SetPlan(!on)));
                }
            }
            SheetRow::Bar {
                label,
                value,
                share,
                detail,
            } => {
                let size = 14.0 * dp;
                self.fonts.draw(pixmap, &label, margin, y + 20.0 * dp, size, Weight::Medium, p.popover_foreground);
                let value_width = self.fonts.width(&value, size, Weight::Medium);
                self.fonts.draw(pixmap, &value, margin + inner - value_width, y + 20.0 * dp, size, Weight::Medium, p.popover_foreground);
                if let Some(bar) = Rect::from_xywh(margin, y + 30.0 * dp, inner, 10.0 * dp) {
                    round_rect(pixmap, bar, 5.0 * dp, p.muted);
                }
                let filled = inner * share as f32;
                let tone = if share > 0.9 {
                    p.destructive
                } else if share > 0.75 {
                    p.warning
                } else {
                    p.primary
                };
                if filled >= 1.0 && let Some(fill) = Rect::from_xywh(margin, y + 30.0 * dp, filled, 10.0 * dp) {
                    round_rect(pixmap, fill, 5.0 * dp, tone);
                }
                self.fonts.draw(pixmap, &detail, margin, y + 58.0 * dp, 12.5 * dp, Weight::Regular, p.muted_foreground);
            }
        }
    }

    /// Like the desktop's ReasoningSlider: the model and level centred, a reset on the right, a
    /// track with a stop per level that a tap or a drag picks (on release).
    #[allow(clippy::too_many_arguments)]
    fn draw_reasoning_slider(
        &mut self,
        pixmap: &mut Pixmap,
        y: f32,
        width: f32,
        model: &str,
        choices: &[(String, String)],
        value: Option<String>,
        default: Option<String>,
    ) {
        let dp = self.dp;
        let p = self.palette;
        let margin = 28.0 * dp;
        let last = choices.len().saturating_sub(1).max(1) as f32;
        let committed = value
            .as_ref()
            .and_then(|value| choices.iter().position(|(id, _)| id == value))
            .unwrap_or(0) as f32;
        let ratio = self.reasoning_drag.unwrap_or(committed / last);
        let index = (ratio * last).round() as usize;
        let current = choices.get(index).map_or("", |(_, label)| label.as_str());

        // Title as the desktop's: model, level in the primary colour, a chevron; reset at the right.
        let size = 15.0 * dp;
        let model_width = self.fonts.width(model, size, Weight::Bold);
        let level = capitalized(current);
        let level_width = self.fonts.width(&level, size, Weight::Medium);
        let total = model_width + 6.0 * dp + level_width + 16.0 * dp;
        let start = (width - total) / 2.0;
        let baseline = y + 26.0 * dp;
        self.fonts.draw(pixmap, model, start, baseline, size, Weight::Bold, p.popover_foreground);
        let level_x = start + model_width + 6.0 * dp;
        self.fonts.draw(pixmap, &level, level_x, baseline, size, Weight::Medium, p.primary);
        icons::chevron(pixmap, level_x + level_width + 9.0 * dp, baseline - 5.0 * dp, dp * 0.9, p.muted_foreground, false);
        // Reset to the model's default: always there when the model has one, faded when at it.
        if let Some(default) = default {
            let at_default = value.as_ref().is_none_or(|value| *value == default);
            let tone = if at_default {
                (p.muted_foreground & 0xffff_ff00) | ((p.muted_foreground & 0xff) * 2 / 5)
            } else {
                p.muted_foreground
            };
            let cx = width - margin - 4.0 * dp;
            let cy = baseline - 5.0 * dp;
            icons::rotate_ccw(pixmap, cx, cy, dp, tone);
            if !at_default && let Some(rect) = Rect::from_xywh(cx - 22.0 * dp, y, 44.0 * dp, 40.0 * dp) {
                self.hits.push((rect, Action::PickReasoning(default)));
            }
        }

        // The track: a faint pill, the primary fill up to the knob's centre, a white knob.
        let track_top = y + 46.0 * dp;
        let track_height = 26.0 * dp;
        let left = margin;
        let right = width - margin;
        let Some(track) = Rect::from_xywh(left, track_top, right - left, track_height) else {
            return;
        };
        let faint = (p.foreground & 0xffff_ff00) | 0x26;
        round_rect(pixmap, track, track_height / 2.0, faint);
        let inset = track_height / 2.0;
        let knob_x = left + inset + (right - left - 2.0 * inset) * ratio;
        if let Some(fill) = Rect::from_xywh(left, track_top, knob_x - left + inset, track_height) {
            round_rect(pixmap, fill, track_height / 2.0, p.primary);
        }
        let cy = track_top + track_height / 2.0;
        for (stop, _) in choices.iter().enumerate() {
            let x = left + inset + (right - left - 2.0 * inset) * stop as f32 / last;
            let tone = if stop <= index {
                (p.primary_foreground & 0xffff_ff00) | 0xb3
            } else {
                (p.foreground & 0xffff_ff00) | 0x59
            };
            circle(pixmap, x, cy, 2.0 * dp, tone);
        }
        circle(pixmap, knob_x, cy + 1.5 * dp, 14.0 * dp, 0x0000_0030);
        circle(pixmap, knob_x, cy, 13.0 * dp, 0xffff_ffff);
        self.reasoning_track = Some((track, choices.iter().map(|(id, _)| id.clone()).collect()));
        // The levels' names under the stops, the current one in the primary colour.
        let small = 11.5 * dp;
        for (stop, (_, label)) in choices.iter().enumerate() {
            let x = left + inset + (right - left - 2.0 * inset) * stop as f32 / last;
            let label = capitalized(label);
            let label_width = self.fonts.width(&label, small, Weight::Regular);
            let label_x = (x - label_width / 2.0).clamp(12.0 * dp, width - 12.0 * dp - label_width);
            self.fonts.draw(
                pixmap,
                &label,
                label_x,
                track_top + track_height + 20.0 * dp,
                small,
                if stop == index { Weight::Medium } else { Weight::Regular },
                if stop == index { p.primary } else { p.muted_foreground },
            );
        }
    }

    /// A touch went down on the reasoning track: true when it starts a drag there.
    pub(super) fn reasoning_touch(&mut self, x: f32, y: f32) -> bool {
        let Some((track, _)) = &self.reasoning_track else {
            return false;
        };
        if self.sheet != Some(Sheet::Reasoning)
            || y < track.top() - 16.0 * self.dp
            || y > track.bottom() + 16.0 * self.dp
        {
            return false;
        }
        self.reasoning_drag = Some(self.reasoning_ratio(x));
        true
    }

    pub(super) fn reasoning_ratio(&self, x: f32) -> f32 {
        let Some((track, _)) = &self.reasoning_track else {
            return 0.0;
        };
        let knob = track.height() / 2.0;
        ((x - track.left() - knob) / (track.width() - 2.0 * knob)).clamp(0.0, 1.0)
    }

    /// The drag ended: the level nearest the finger is picked.
    pub(super) fn reasoning_release(&mut self) {
        let Some(ratio) = self.reasoning_drag.take() else {
            return;
        };
        let Some((_, ids)) = self.reasoning_track.clone() else {
            return;
        };
        let last = ids.len().saturating_sub(1).max(1) as f32;
        if let Some(level) = ids.get((ratio * last).round() as usize) {
            self.pick_reasoning(level.clone());
        }
    }
}

pub(super) enum SheetRow {
    Heading(String, Option<u32>),
    Note(String),
    Choice {
        /// A provider logo before the label, as the desktop's model list has.
        logo: Option<String>,
        label: String,
        detail: String,
        picked: bool,
        action: Action,
    },
    Toggle {
        label: String,
        on: bool,
        action: Action,
    },
    Window(usage::UsageWindow, u32),
    /// The permission modes as icon buttons, with the current one's name and description.
    Access(String),
    PlanToggle(bool),
    /// A labelled bar: how much of something is used.
    Bar {
        label: String,
        value: String,
        share: f64,
        detail: String,
    },
    Slider {
        model: String,
        choices: Vec<(String, String)>,
        value: Option<String>,
        default: Option<String>,
    },
}

impl SheetRow {
    fn height(&self, dp: f32) -> f32 {
        dp * match self {
            SheetRow::Heading(..) => 36.0,
            SheetRow::Note(text) => 24.0 + 18.0 * (text.len() as f32 / 48.0).ceil(),
            SheetRow::Choice { detail, .. } if !detail.is_empty() => 60.0,
            SheetRow::Choice { .. } | SheetRow::Toggle { .. } => 50.0,
            SheetRow::Window(..) | SheetRow::Bar { .. } => 72.0,
            SheetRow::Access(..) => 130.0,
            SheetRow::PlanToggle(..) => 56.0,
            SheetRow::Slider { .. } => 112.0,
        }
    }
}

/// An on/off switch, its left edge at `x`, centred on `cy`.
fn switch(pixmap: &mut Pixmap, x: f32, cy: f32, dp: f32, on: bool, p: t5_theme::Palette) {
    if let Some(track) = Rect::from_xywh(x, cy - 12.0 * dp, 40.0 * dp, 24.0 * dp) {
        round_rect(pixmap, track, 12.0 * dp, if on { p.primary } else { p.muted });
        let knob_x = if on { track.right() - 12.0 * dp } else { track.left() + 12.0 * dp };
        circle(pixmap, knob_x, cy, 9.0 * dp, if on { p.primary_foreground } else { p.popover });
    }
}
