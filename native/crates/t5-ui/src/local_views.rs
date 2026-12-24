//! Settings › Local models and the Chats tab, laid out like the web app's `LocalModelsSettings`
//! and `ChatsPage`: hardware, runtimes, installed models with their VRAM/RAM/SSD plan, the
//! download store, and plain chats without an agent. The data and the chat store are
//! `t5_client::local`; the server answers `localModels.*` and `plainChat.*`.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use gpui::{
    AnyElement, AppContext as _, ClickEvent, Context, Entity, FontWeight, InteractiveElement,
    IntoElement, ParentElement, StatefulInteractiveElement, Styled, div, prelude::FluentBuilder,
    px, relative, svg,
};
use serde_json::{Value, json};
use t5_client::local::{
    self, CatalogEntry, ChatMessage, ChatOption, ChatProgress, DownloadStatus, PlainChat,
    PlainChats, Plan, Snapshot, Speed,
};

use crate::model_logos;
use crate::server::Request;
use crate::text_input::{Submitted, TextInput};
use crate::theme::{P, c};
use crate::views::Workspace;

macro_rules! icon_path {
    ($name:literal) => {
        concat!("icons/", $name, ".svg")
    };
}

const SNAPSHOT: &str = "local-models-snapshot";
const SETTINGS: &str = "local-models-settings";
const CONFIG: &str = "local-models-config";
const DOWNLOAD: &str = "local-models-download";

pub struct LocalState {
    snapshot: Option<Snapshot>,
    /// A download that could not start.
    status: Option<String>,
    store_search: Entity<TextInput>,
    chat_input: Entity<TextInput>,
    chats: PlainChats,
    chats_file: Option<PathBuf>,
    /// The model picked for a new chat.
    target_key: Option<String>,
    provider_instances: Value,
    model_preferences: Value,
    providers: Value,
    model_menu: bool,
    /// The chat being answered and the answer so far.
    answering: Option<(PlainChat, ChatProgress)>,
    /// The model writing the current answer, and its last measured speed.
    answer_model: String,
    answer_speed: Option<f64>,
    chat_error: Option<String>,
    last_refresh: Option<Instant>,
    chat_scroll: gpui::ScrollHandle,
}

impl LocalState {
    pub fn new(cx: &mut Context<Workspace>) -> Self {
        let store_search =
            cx.new(|cx| TextInput::new("Search models, or try code, vision, moe", cx));
        cx.observe(&store_search, |_, _, cx| cx.notify()).detach();
        let chats_file = crate::server::data_home().map(|home| home.join("native-ui-chats.json"));
        let chats = chats_file
            .as_deref()
            .map(PlainChats::load)
            .unwrap_or_default();
        let placeholder = if chats
            .active()
            .map_or(chats.temporary_by_default, |chat| chat.temporary)
        {
            "Message (temporary chat)"
        } else {
            "Message"
        };
        let chat_input = cx.new(|cx| TextInput::new(placeholder, cx).multiline(1, true));
        cx.subscribe(&chat_input, |this, _, _: &Submitted, cx| {
            this.send_plain_chat(cx)
        })
        .detach();
        // A saved snapshot to show before the server answers, for screenshots and tests.
        let snapshot = std::env::var_os("T5_LOCAL_MODELS_FIXTURE")
            .and_then(|file| std::fs::read_to_string(file).ok())
            .and_then(|text| serde_json::from_str(&text).ok())
            .and_then(|value: Value| local::parse_snapshot(&value));
        Self {
            snapshot,
            status: None,
            store_search,
            chat_input,
            chats,
            chats_file,
            target_key: None,
            provider_instances: Value::Null,
            model_preferences: Value::Null,
            providers: Value::Null,
            model_menu: false,
            answering: None,
            answer_model: String::new(),
            answer_speed: None,
            chat_error: None,
            last_refresh: None,
            chat_scroll: gpui::ScrollHandle::new(),
        }
    }

    /// Asks for a fresh snapshot while a page shows it: every 1.5 s during a download, else 10 s.
    pub fn tick(&mut self, showing: bool, chats: bool) {
        if !showing {
            return;
        }
        let every = if self.snapshot.as_ref().is_some_and(Snapshot::downloading) {
            Duration::from_millis(1500)
        } else {
            Duration::from_secs(10)
        };
        if self.last_refresh.is_some_and(|at| at.elapsed() < every) {
            return;
        }
        let first = self.last_refresh.is_none();
        self.last_refresh = Some(Instant::now());
        call(SNAPSHOT, "localModels.snapshot", json!({}));
        if chats || first {
            call(SETTINGS, "server.getSettings", json!({}));
            call(CONFIG, "server.getConfig", json!({}));
        }
    }

    /// Takes an answer to one of this module's calls; false when it was not one.
    pub fn reply(&mut self, key: &str, result: &Result<Value, String>) -> bool {
        match (key, result) {
            (SNAPSHOT, Ok(value)) => self.snapshot = local::parse_snapshot(value),
            (SETTINGS, Ok(value)) => {
                self.provider_instances = value["providerInstances"].clone();
                self.model_preferences = value["providerModelPreferences"].clone();
            }
            (CONFIG, Ok(value)) => self.providers = value["providers"].clone(),
            (DOWNLOAD, Ok(value)) if value["ok"] != true => {
                self.status = Some(
                    value["message"]
                        .as_str()
                        .unwrap_or("The download could not start.")
                        .to_owned(),
                );
            }
            (DOWNLOAD, Err(_)) => self.status = Some("The download could not start.".into()),
            (SNAPSHOT | SETTINGS | CONFIG | DOWNLOAD, _) => {}
            _ => return false,
        }
        if key == DOWNLOAD {
            self.last_refresh = None;
        }
        true
    }

    pub fn progress(&mut self, progress: ChatProgress) {
        let Some((chat, _)) = self.answering.take() else {
            return;
        };
        if progress.tokens_per_second.is_some() {
            self.answer_speed = progress.tokens_per_second;
        }
        if !progress.done {
            self.answering = Some((chat, progress));
            self.chat_scroll.scroll_to_bottom();
            return;
        }
        if let Some(error) = &progress.error {
            self.chat_error = Some(error.clone());
        }
        if !progress.text.is_empty() {
            let mut chat = chat;
            chat.messages.push(ChatMessage {
                role: "assistant".into(),
                content: progress.text,
                model_label: Some(self.answer_model.clone()),
                tokens_per_second: self.answer_speed.filter(|speed| *speed > 0.0),
            });
            chat.updated_at = now_millis();
            self.chats.upsert(chat);
            self.save();
        }
        self.chat_scroll.scroll_to_bottom();
    }

    /// The chat on screen is temporary, or a new one would be.
    fn temporary(&self) -> bool {
        self.chats
            .active()
            .map_or(self.chats.temporary_by_default, |chat| chat.temporary)
    }

    fn sync_placeholder(&self, cx: &mut Context<Workspace>) {
        let placeholder = if self.temporary() {
            "Message (temporary chat)"
        } else {
            "Message"
        };
        self.chat_input
            .update(cx, |input, cx| input.set_placeholder(placeholder, cx));
    }

    fn save(&self) {
        if let Some(file) = &self.chats_file {
            let _ = self.chats.save(file);
        }
    }

    fn options(&self) -> Vec<ChatOption> {
        local::chat_options(
            self.snapshot.as_ref(),
            &self.provider_instances,
            &self.providers,
            &self.model_preferences,
        )
    }

    fn selected_key(&self, options: &[ChatOption]) -> Option<String> {
        self.chats
            .active()
            .and_then(|chat| chat.target_key.clone())
            .or_else(|| self.target_key.clone())
            .or_else(|| options.first().map(|option| option.key.clone()))
    }
}

fn call(key: &str, tag: &str, payload: Value) {
    crate::server::send(Request::Call {
        key: key.into(),
        tag: tag.into(),
        payload,
    });
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

fn icon(path: &'static str, size: f32, color: u32) -> impl IntoElement {
    svg()
        .path(path)
        .size(px(size))
        .flex_shrink_0()
        .text_color(c(color))
}

/// `0xRRGGBBAA` with another alpha.
fn alpha(rgba: u32, value: u32) -> gpui::Hsla {
    c((rgba & 0xffff_ff00) | value)
}

#[derive(Clone, Copy)]
enum Badge {
    Outline,
    Success,
    Info,
}

fn badge(label: impl Into<gpui::SharedString>, variant: Badge) -> impl IntoElement {
    let (background, foreground, border) = match variant {
        Badge::Outline => (0, P.foreground, P.border),
        Badge::Success => (0x26, P.success_foreground, 0),
        Badge::Info => (0x26, P.info_foreground, 0),
    };
    let base = match variant {
        Badge::Outline => P.background,
        Badge::Success => P.success,
        Badge::Info => P.info,
    };
    let label: gpui::SharedString = label.into();
    div()
        .flex()
        .items_center()
        .gap(px(4.))
        .flex_shrink_0()
        .h(px(20.))
        .px(px(6.))
        .rounded(px(5.))
        .text_size(px(11.))
        .font_weight(FontWeight::MEDIUM)
        .text_color(c(foreground))
        .when(background != 0, |el| el.bg(alpha(base, background)))
        .when(border != 0, |el| el.border_1().border_color(c(border)))
        .child(label)
}

fn card() -> gpui::Div {
    div()
        .flex()
        .flex_col()
        .gap(px(8.))
        .p(px(12.))
        .rounded(px(t5_theme::RADIUS_PX + 4.))
        .border_1()
        .border_color(c(P.border))
        .bg(c(P.card))
}

fn heading(text: impl Into<gpui::SharedString>) -> impl IntoElement {
    let text: gpui::SharedString = text.into();
    div()
        .text_size(px(14.))
        .font_weight(FontWeight::SEMIBOLD)
        .child(text)
}

fn muted(text: impl Into<gpui::SharedString>, size: f32) -> impl IntoElement {
    let text: gpui::SharedString = text.into();
    div()
        .text_size(px(size))
        .text_color(c(P.muted_foreground))
        .child(text)
}

/// Lays cards out in two columns, as `sm:grid-cols-2`.
fn two_columns(items: Vec<AnyElement>) -> impl IntoElement {
    let mut grid = div().flex().flex_col().gap(px(8.));
    let mut items = items.into_iter();
    while let Some(first) = items.next() {
        let second = items.next();
        grid = grid.child(
            div()
                .flex()
                .gap(px(8.))
                .child(div().flex().flex_col().flex_1().min_w_0().child(first))
                .child(div().flex().flex_col().flex_1().min_w_0().children(second)),
        );
    }
    grid
}

fn speed_label(plan: &Plan) -> impl IntoElement {
    let color = match local::speed(plan) {
        Speed::Fast => P.success,
        Speed::Usable => P.warning_foreground,
        Speed::Slow => P.destructive,
    };
    div()
        .flex_shrink_0()
        .text_size(px(12.))
        .font_weight(FontWeight::MEDIUM)
        .text_color(c(color))
        .child(format!("~{} tokens/s", local::gb(plan.tokens_per_second)))
}

/// A bar split into VRAM (hot), RAM (warm) and SSD (cold), with the parts named below.
fn tier_bar(plan: &Plan) -> impl IntoElement {
    let total = plan.vram_gb + plan.ram_gb + plan.ssd_gb;
    let total = if total == 0.0 { 1.0 } else { total };
    let part = |value: f64, color: gpui::Hsla| {
        div().h_full().w(relative((value / total) as f32)).bg(color)
    };
    let mut names = div()
        .flex()
        .flex_wrap()
        .gap_x(px(12.))
        .text_size(px(11.))
        .text_color(c(P.muted_foreground));
    for (value, label) in [
        (plan.vram_gb, "VRAM (hot)"),
        (plan.ram_gb, "RAM (warm)"),
        (plan.ssd_gb, "SSD (cold)"),
    ] {
        if value > 0.0 {
            names = names.child(format!("{label} {} GB", local::gb(value)));
        }
    }
    div()
        .flex()
        .flex_col()
        .gap(px(4.))
        .child(
            div()
                .flex()
                .h(px(6.))
                .w_full()
                .overflow_hidden()
                .rounded_full()
                .bg(c(P.muted))
                .child(part(plan.vram_gb, alpha(P.destructive, 0xcc)))
                .child(part(plan.ram_gb, c(P.warning)))
                .child(part(plan.ssd_gb, c(P.info))),
        )
        .child(names)
}

fn logo_tile() -> impl IntoElement {
    div()
        .flex()
        .items_center()
        .justify_center()
        .flex_shrink_0()
        .size(px(36.))
        .rounded(px(8.))
        .bg(c(P.muted))
        .child(icon(icon_path!("cpu"), 16., P.muted_foreground))
}

fn outline_button(
    id: impl Into<gpui::ElementId>,
    path: &'static str,
    label: impl Into<gpui::SharedString>,
) -> gpui::Stateful<gpui::Div> {
    let label: gpui::SharedString = label.into();
    div()
        .id(id)
        .flex()
        .items_center()
        .gap(px(6.))
        .flex_shrink_0()
        .h(px(24.))
        .px(px(8.))
        .rounded(px(6.))
        .border_1()
        .border_color(c(P.border))
        .text_size(px(12.))
        .hover(|el| el.bg(c(P.accent)))
        .child(icon(path, 13., P.foreground))
        .child(label)
}

fn page_header(path: &'static str, title: &'static str) -> gpui::Div {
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
        .child(
            div()
                .text_size(px(14.))
                .font_weight(FontWeight::MEDIUM)
                .child(title),
        )
}

impl Workspace {
    pub(crate) fn local_models_page(&self, cx: &mut Context<Self>) -> AnyElement {
        let state = &self.local;
        let snapshot = state.snapshot.as_ref();
        let mut body = div()
            .flex()
            .flex_col()
            .gap(px(16.))
            .w_full()
            .max_w(px(896.))
            .mx_auto()
            .p(px(20.))
            .child(muted(
                "Models that run on this computer. Each model is planned over three tiers: VRAM (hot, fastest), RAM (warm) and SSD (cold). Large and mixture-of-experts models run best with Strata or Magnitude, which move experts between the tiers while they run. Running runtimes are added under Providers, so their models show up in the model picker and in Chats.",
                13.,
            ));
        match snapshot {
            None => body = body.child(muted("Looking for local models…", 13.)),
            Some(snapshot) => {
                let hardware = &snapshot.hardware;
                let cell = |path: &'static str, color: u32, text: String| {
                    div()
                        .flex()
                        .flex_1()
                        .items_center()
                        .gap(px(8.))
                        .text_size(px(13.))
                        .child(icon(path, 16., color))
                        .child(text)
                };
                body = body.child(
                    card()
                        .flex_row()
                        .child(cell(
                            icon_path!("layers"),
                            P.destructive,
                            match hardware.vram_gb {
                                Some(vram) => format!(
                                    "VRAM {} GB · {}",
                                    local::gb(vram),
                                    hardware.gpu_name.as_deref().unwrap_or("GPU")
                                ),
                                None => "No GPU found (CPU only)".into(),
                            },
                        ))
                        .child(cell(
                            icon_path!("memory-stick"),
                            P.warning_foreground,
                            format!(
                                "RAM {} GB ({} GB free)",
                                local::gb(hardware.ram_gb),
                                local::gb(hardware.free_ram_gb)
                            ),
                        ))
                        .child(cell(
                            icon_path!("hard-drive"),
                            P.info,
                            match hardware.free_disk_gb {
                                Some(free) => format!("SSD {} GB free", local::gb(free)),
                                None => "SSD space unknown".into(),
                            },
                        )),
                );
            }
        }
        if let Some(status) = &state.status {
            body = body.child(
                div()
                    .text_size(px(13.))
                    .text_color(c(P.destructive))
                    .child(status.clone()),
            );
        }
        body = body.child(heading("Runtimes"));
        if let Some(snapshot) = snapshot {
            if snapshot.runtimes.is_empty() {
                body = body.child(muted(
                    "No local runtime found. Install Ollama, LM Studio, Strata or Magnitude.",
                    13.,
                ));
            }
            let runtimes = snapshot
                .runtimes
                .iter()
                .map(|runtime| {
                    card()
                        .flex_row()
                        .items_center()
                        .gap(px(12.))
                        .child(logo_tile())
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .flex_1()
                                .min_w_0()
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap(px(8.))
                                        .text_size(px(13.))
                                        .font_weight(FontWeight::MEDIUM)
                                        .child(runtime.name.clone())
                                        .when(runtime.tiered, |el| {
                                            el.child(badge("VRAM · RAM · SSD", Badge::Outline))
                                        }),
                                )
                                .child(
                                    div()
                                        .truncate()
                                        .text_size(px(12.))
                                        .text_color(c(P.muted_foreground))
                                        .child(runtime.base_url.clone()),
                                ),
                        )
                        .child(if runtime.running {
                            badge("Running", Badge::Success)
                        } else {
                            badge("Installed, stopped", Badge::Outline)
                        })
                        .into_any_element()
                })
                .collect();
            body = body.child(two_columns(runtimes));
            let mut gets = div().flex().flex_wrap().gap(px(8.));
            for (name, url) in snapshot.missing_runtimes() {
                gets = gets.child(
                    outline_button(
                        ("get-runtime", name.len()),
                        icon_path!("external-link"),
                        format!("Get {name}"),
                    )
                    .on_click(cx.listener(move |_, _: &ClickEvent, _, cx| cx.open_url(url))),
                );
            }
            body = body.child(gets);
            body = body.child(heading(format!(
                "Installed models ({})",
                snapshot.models.len()
            )));
            for model in &snapshot.models {
                body = body.child(
                    card()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .truncate()
                                        .text_size(px(13.))
                                        .font_weight(FontWeight::MEDIUM)
                                        .child(model.name.clone()),
                                )
                                .when(model.loaded, |el| el.child(badge("Loaded", Badge::Success)))
                                .child(badge(
                                    snapshot.runtime_name(&model.runtime).to_owned(),
                                    Badge::Outline,
                                ))
                                .child(muted(format!("{} GB", local::gb(model.size_gb)), 12.))
                                .child(speed_label(&model.plan)),
                        )
                        .child(tier_bar(&model.plan)),
                );
            }
        } else {
            body = body.child(heading("Installed models (0)"));
        }
        let long_on = state.store_search.read(cx).text() == "long context";
        body = body
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(div().flex_1().child(heading("Download store")))
                    .child(
                        div()
                            .id("long-context")
                            .px(px(8.))
                            .h(px(24.))
                            .flex()
                            .items_center()
                            .rounded(px(6.))
                            .text_size(px(12.))
                            .font_weight(FontWeight::MEDIUM)
                            .map(|el| {
                                if long_on {
                                    el.bg(c(P.primary)).text_color(c(P.primary_foreground))
                                } else {
                                    el.border_1()
                                        .border_color(c(P.border))
                                        .hover(|el| el.bg(c(P.accent)))
                                }
                            })
                            .child("Long context (256k to 1M)")
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                let next = if long_on { "" } else { "long context" };
                                this.local
                                    .store_search
                                    .update(cx, |input, cx| input.set_text(next, cx));
                                cx.notify();
                            })),
                    ),
            )
            .child(
                div()
                    .px(px(8.))
                    .py(px(4.))
                    .rounded(px(6.))
                    .border_1()
                    .border_color(c(P.border))
                    .bg(c(P.input))
                    .child(state.store_search.clone()),
            );
        if let Some(snapshot) = snapshot {
            let search = state.store_search.read(cx).text().to_owned();
            let entries = snapshot
                .catalog_matching(&search)
                .into_iter()
                .enumerate()
                .map(|(index, entry)| self.catalog_card(snapshot, entry, index, cx))
                .collect();
            body = body.child(two_columns(entries));
        }
        body = body.child(muted(
            "Speeds are estimates from how much of the model sits in VRAM, RAM and SSD. Strata (MIT) and Magnitude (Apache-2.0) are separate projects; T5 talks to them through their APIs.",
            11.,
        ));
        div()
            .flex()
            .flex_col()
            .flex_1()
            .h_full()
            .min_w_0()
            .child(page_header(icon_path!("cpu"), "Local models"))
            .child(
                div()
                    .px(px(20.))
                    .pt(px(12.))
                    .child(crate::extra_views::settings_nav(
                        crate::views::Tab::LocalModels,
                        cx,
                    )),
            )
            .child(
                div()
                    .id("local-models")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .child(body),
            )
            .into_any_element()
    }

    fn catalog_card(
        &self,
        snapshot: &Snapshot,
        entry: &CatalogEntry,
        index: usize,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let progress = snapshot.download(&entry.id);
        let done = entry.installed || progress.is_some_and(|p| p.status == DownloadStatus::Done);
        let running = progress.filter(|p| p.status == DownloadStatus::Running);
        let id = entry.id.clone();
        let action: AnyElement = if done {
            div()
                .pt(px(8.))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(4.))
                        .child(badge("Installed", Badge::Success)),
                )
                .into_any_element()
        } else if let Some(running) = running {
            div()
                .pt(px(8.))
                .child(muted(format!("{}%", local::gb(running.percent)), 12.))
                .into_any_element()
        } else {
            div()
                .pt(px(8.))
                .child(
                    outline_button(("get-model", index), icon_path!("download"), "Get").on_click(
                        cx.listener(move |this, _: &ClickEvent, _, cx| {
                            this.local.status = None;
                            call(DOWNLOAD, "localModels.download", json!({ "id": id }));
                            cx.notify();
                        }),
                    ),
                )
                .into_any_element()
        };
        card()
            .child(
                div()
                    .flex()
                    .items_start()
                    .gap(px(12.))
                    .child(logo_tile())
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .flex_1()
                            .min_w_0()
                            .pt(px(4.))
                            .child(
                                div()
                                    .flex()
                                    .flex_wrap()
                                    .items_center()
                                    .gap(px(6.))
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(entry.name.clone())
                                    .when(entry.recommended, |el| {
                                        el.child(badge("★ Top pick", Badge::Info))
                                    }),
                            )
                            .child(muted(entry.description.clone(), 12.))
                            .child(
                                div()
                                    .flex()
                                    .flex_wrap()
                                    .items_center()
                                    .gap(px(8.))
                                    .mt(px(4.))
                                    .text_size(px(12.))
                                    .text_color(c(P.muted_foreground))
                                    .child(entry.parameters.clone())
                                    .child(format!("{} GB", local::gb(entry.size_gb)))
                                    .when_some(entry.context_label(), |el, (label, long)| {
                                        el.child(
                                            div()
                                                .when(long, |el| {
                                                    el.font_weight(FontWeight::MEDIUM)
                                                        .text_color(c(P.primary))
                                                })
                                                .child(label),
                                        )
                                    })
                                    .child(speed_label(&entry.plan)),
                            ),
                    )
                    .child(action),
            )
            .child(tier_bar(&entry.plan))
            .when_some(running, |el, running| {
                el.child(
                    div()
                        .h(px(4.))
                        .w_full()
                        .overflow_hidden()
                        .rounded_full()
                        .bg(c(P.muted))
                        .child(
                            div()
                                .h_full()
                                .w(relative((running.percent / 100.0).clamp(0.0, 1.0) as f32))
                                .bg(c(P.primary)),
                        ),
                )
            })
            .when_some(
                progress.filter(|p| p.status == DownloadStatus::Failed),
                |el, failed| {
                    el.child(
                        div()
                            .text_size(px(12.))
                            .text_color(c(P.destructive))
                            .child(failed.message.clone()),
                    )
                },
            )
            .into_any_element()
    }

    pub(crate) fn send_plain_chat(&mut self, cx: &mut Context<Self>) {
        let text = self.local.chat_input.read(cx).text().trim().to_owned();
        let options = self.local.options();
        let selected_key = self.local.selected_key(&options);
        let Some(selected) = options
            .into_iter()
            .find(|o| Some(&o.key) == selected_key.as_ref())
        else {
            return;
        };
        if text.is_empty() || self.local.answering.is_some() {
            return;
        }
        self.local.chat_error = None;
        let base = self
            .local
            .chats
            .active()
            .cloned()
            .unwrap_or_else(|| PlainChat {
                id: format!("chat-{}", now_millis()),
                title: local::chat_title(&text),
                target_key: Some(selected.key.clone()),
                messages: Vec::new(),
                updated_at: now_millis(),
                temporary: self.local.chats.temporary_by_default,
            });
        let mut chat = base;
        chat.messages.push(ChatMessage {
            role: "user".into(),
            content: text,
            ..Default::default()
        });
        chat.target_key = Some(selected.key.clone());
        chat.updated_at = now_millis();
        self.local.chats.upsert(chat.clone());
        self.local.save();
        self.local
            .chat_input
            .update(cx, |input, cx| input.clear(cx));
        crate::server::send(Request::ChatStart {
            target: selected.target.clone(),
            messages: local::messages_json(&chat.messages),
            options: serde_json::Value::Null,
        });
        self.local.answer_model = selected.label.clone();
        self.local.answer_speed = None;
        self.local.answering = Some((chat, ChatProgress::default()));
        self.local.chat_scroll.scroll_to_bottom();
        cx.notify();
    }

    pub(crate) fn chats_page(&self, cx: &mut Context<Self>) -> AnyElement {
        let state = &self.local;
        let options = state.options();
        let selected_key = state.selected_key(&options);
        let selected = options
            .iter()
            .find(|o| Some(&o.key) == selected_key.as_ref());
        let active = state.chats.active();
        let temporary = state.temporary();

        // History on the right.
        let mut nav = div()
            .id("plain-chats")
            .flex()
            .flex_col()
            .gap(px(4.))
            .w(px(240.))
            .flex_shrink_0()
            .pl(px(16.))
            .border_l_1()
            .border_color(c(P.border))
            .overflow_y_scroll()
            .child(
                div()
                    .mb(px(4.))
                    .text_size(px(12.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(c(P.muted_foreground))
                    .child("History"),
            );
        let history: Vec<&PlainChat> = state.chats.history().collect();
        if history.is_empty() {
            nav = nav.child(muted("No chats yet.", 12.));
        }
        for (index, chat) in history.into_iter().enumerate() {
            let is_active = state.chats.active_id.as_deref() == Some(chat.id.as_str());
            let select = chat.id.clone();
            let remove = chat.id.clone();
            let logo = chat
                .target_key
                .as_ref()
                .and_then(|key| options.iter().find(|option| &option.key == key))
                .and_then(|option| model_logos::logo(&[&option_model_id(option), &option.label]));
            nav = nav.child(
                div()
                    .id(("chat-row", index))
                    .group("chat-row")
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .px(px(8.))
                    .py(px(6.))
                    .rounded(px(6.))
                    .text_size(px(13.))
                    .when(is_active, |el| {
                        el.bg(c(P.accent)).text_color(c(P.foreground))
                    })
                    .when(!is_active, |el| {
                        el.text_color(c(P.muted_foreground))
                            .hover(|el| el.bg(alpha(P.accent, 0x99)))
                    })
                    .child(model_logo(logo, 14.))
                    .child(
                        div()
                            .id(("chat", index))
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .child(chat.title.clone())
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                this.local.chats.select(Some(select.clone()));
                                this.local.chat_error = None;
                                this.local.save();
                                this.local.sync_placeholder(cx);
                                this.local.chat_scroll.scroll_to_bottom();
                                cx.notify();
                            })),
                    )
                    .when(chat.temporary, |el| {
                        el.child(icon(icon_path!("eye-off"), 12., P.muted_foreground))
                    })
                    .child(
                        div()
                            .id(("delete-chat", index))
                            .invisible()
                            .group_hover("chat-row", |el| el.visible())
                            .flex()
                            .items_center()
                            .justify_center()
                            .size(px(20.))
                            .rounded(px(4.))
                            .hover(|el| el.bg(c(P.accent)))
                            .child(icon(icon_path!("trash-2"), 13., P.muted_foreground))
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                this.local.chats.remove(&remove);
                                this.local.save();
                                this.local.sync_placeholder(cx);
                                cx.notify();
                            })),
                    ),
            );
        }

        let picker = div()
            .id("plain-chat-model")
            .flex()
            .items_center()
            .justify_between()
            .gap(px(6.))
            .w(px(320.))
            .h(px(28.))
            .px(px(8.))
            .rounded(px(6.))
            .border_1()
            .border_color(c(P.border))
            .bg(c(P.input))
            .text_size(px(13.))
            .child(match selected {
                Some(option) => div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .min_w_0()
                    .child(model_logo(option_logo(option), 16.))
                    .child(
                        div()
                            .truncate()
                            .child(format!("{} · {}", option.label, option.group)),
                    ),
                None => div().child("Pick a model"),
            })
            .child(icon(icon_path!("chevron-down"), 12., P.muted_foreground))
            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                this.local.model_menu = !this.local.model_menu;
                cx.notify();
            }));
        let live_speed = state.answering.as_ref().and(state.answer_speed);
        let top = div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(8.))
            .child(picker)
            .children(live_speed.map(speed_badge))
            .child(
                div()
                    .id("plain-chat-temporary")
                    .ml_auto()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .text_size(px(12.))
                    .text_color(c(P.muted_foreground))
                    .child(icon(icon_path!("eye-off"), 14., P.muted_foreground))
                    .child("Temporary")
                    .child(switch(temporary))
                    .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                        let state = &mut this.local;
                        match state.chats.active().cloned() {
                            Some(mut chat) => {
                                chat.temporary = !temporary;
                                state.chats.upsert(chat);
                            }
                            None => state.chats.temporary_by_default = !temporary,
                        }
                        state.save();
                        state.sync_placeholder(cx);
                        cx.notify();
                    })),
            );

        let menu = state.model_menu.then(|| {
            let mut list = div()
                .id("plain-chat-models")
                .w(px(320.))
                .max_h(px(280.))
                .overflow_y_scroll()
                .p(px(4.))
                .rounded(px(t5_theme::RADIUS_PX))
                .bg(c(P.popover))
                .border_1()
                .border_color(c(P.border))
                .flex()
                .flex_col();
            for (index, option) in options.iter().enumerate() {
                let key = option.key.clone();
                let picked = selected_key.as_deref() == Some(option.key.as_str());
                list = list.child(
                    div()
                        .id(("plain-model", index))
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .px(px(8.))
                        .py(px(5.))
                        .rounded(px(5.))
                        .text_size(px(13.))
                        .when(picked, |el| el.bg(c(P.accent)))
                        .hover(|el| el.bg(c(P.accent)))
                        .child(model_logo(option_logo(option), 16.))
                        .child(
                            div()
                                .truncate()
                                .child(format!("{} · {}", option.label, option.group)),
                        )
                        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                            this.local.target_key = Some(key.clone());
                            if let Some(mut chat) = this.local.chats.active().cloned() {
                                chat.target_key = Some(key.clone());
                                this.local.chats.upsert(chat);
                                this.local.save();
                            }
                            this.local.model_menu = false;
                            cx.notify();
                        })),
                );
            }
            list
        });

        let bubble = |text: String, user: bool| {
            div()
                .px(px(12.))
                .py(px(8.))
                .rounded(px(t5_theme::RADIUS_PX + 4.))
                .text_size(px(13.))
                .when(user, |el| el.bg(alpha(P.primary, 0x1f)))
                .when(!user, |el| el.bg(c(P.muted)))
                .child(text)
        };
        // Under each answer: the model's logo and name, and its speed.
        let answer_footer = |label: Option<&str>, speed: Option<f64>| {
            div()
                .flex()
                .items_center()
                .gap(px(8.))
                .pl(px(4.))
                .text_size(px(11.))
                .text_color(c(P.muted_foreground))
                .children(label.map(|label| {
                    div()
                        .flex()
                        .items_center()
                        .gap(px(4.))
                        .child(model_logo(model_logos::logo(&[label]), 12.))
                        .child(label.to_owned())
                }))
                .children(speed.filter(|speed| *speed > 0.0).map(speed_badge))
        };
        let mut messages = div().flex().flex_col().gap(px(12.)).py(px(4.));
        let shown: Vec<&ChatMessage> = match (&state.answering, active) {
            (Some((chat, _)), _) => chat.messages.iter().collect(),
            (None, Some(chat)) => chat.messages.iter().collect(),
            (None, None) => Vec::new(),
        };
        for message in shown {
            let user = message.role == "user";
            messages = messages.child(
                div().flex().when(user, |el| el.justify_end()).child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(4.))
                        .max_w(relative(0.85))
                        .when(user, |el| el.items_end())
                        .child(bubble(message.content.clone(), user))
                        .when(message.role == "assistant", |el| {
                            el.child(answer_footer(
                                message.model_label.as_deref(),
                                message.tokens_per_second,
                            ))
                        }),
                ),
            );
        }
        if let Some((_, progress)) = &state.answering {
            let text = if progress.text.is_empty() {
                "Thinking…".to_owned()
            } else {
                progress.text.clone()
            };
            messages = messages.child(
                div().flex().child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(4.))
                        .max_w(relative(0.85))
                        .child(bubble(text, false))
                        .child(answer_footer(Some(&state.answer_model), state.answer_speed)),
                ),
            );
        }
        if let Some(error) = &state.chat_error {
            messages = messages.child(
                div()
                    .text_size(px(13.))
                    .text_color(c(P.destructive))
                    .child(error.clone()),
            );
        }

        let answering = state.answering.is_some();
        let can_send = selected.is_some();
        let send = div()
            .id("plain-chat-send")
            .flex()
            .items_center()
            .justify_center()
            .flex_shrink_0()
            .size(px(36.))
            .rounded(px(8.))
            .when(answering, |el| el.border_1().border_color(c(P.border)))
            .when(!answering, |el| {
                el.bg(c(P.primary)).when(!can_send, |el| el.opacity(0.5))
            })
            .child(if answering {
                icon(icon_path!("square"), 14., P.foreground)
            } else {
                icon(icon_path!("send"), 14., P.primary_foreground)
            })
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                if answering {
                    crate::server::send(Request::ChatStop);
                } else {
                    this.send_plain_chat(cx);
                }
            }));

        let section = div()
            .flex()
            .flex_col()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .gap(px(12.))
            .child(top)
            .children(menu)
            .when(temporary, |el| {
                el.child(muted(
                    "Temporary chat: it is not saved and is deleted when you open another chat.",
                    12.,
                ))
            })
            .when(options.is_empty(), |el| {
                el.child(muted(
                    "No chat model yet. Start a local model (Settings, Local models) or add an API provider.",
                    13.,
                ))
            })
            .child(
                div()
                    .id("plain-chat-messages")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .track_scroll(&state.chat_scroll)
                    .child(messages),
            )
            .child(
                div()
                    .flex()
                    .items_end()
                    .gap(px(8.))
                    .child(
                        div()
                            .id("local-chat-text")
                            .flex_1()
                            .min_h(px(60.))
                            .max_h(px(200.))
                            .overflow_y_scroll()
                            .px(px(10.))
                            .py(px(8.))
                            .rounded(px(8.))
                            .border_1()
                            .border_color(c(P.border))
                            .bg(c(P.input))
                            .child(state.chat_input.clone()),
                    )
                    .child(send),
            );

        div()
            .flex()
            .flex_col()
            .flex_1()
            .h_full()
            .min_w_0()
            .child(
                page_header(icon_path!("message-circle"), "Chats")
                    .child(div().flex_1())
                    .child(
                        outline_button("new-plain-chat", icon_path!("plus"), "New chat").on_click(
                            cx.listener(|this, _: &ClickEvent, _, cx| {
                                this.local.chats.select(None);
                                this.local.chat_error = None;
                                this.local.save();
                                this.local.sync_placeholder(cx);
                                cx.notify();
                            }),
                        ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_h_0()
                    .gap(px(20.))
                    .p(px(20.))
                    .child(section)
                    .child(nav),
            )
            .into_any_element()
    }
}

/// The model id a chat option talks to (`target.model`).
fn option_model_id(option: &ChatOption) -> String {
    option.target["model"]
        .as_str()
        .unwrap_or_default()
        .to_owned()
}

fn option_logo(option: &ChatOption) -> Option<std::sync::Arc<gpui::Image>> {
    model_logos::logo(&[&option_model_id(option), &option.label])
}

/// A family logo, or the chip icon when none is known or it cannot load (`ModelLogo`).
fn model_logo(logo: Option<std::sync::Arc<gpui::Image>>, size: f32) -> AnyElement {
    match logo {
        Some(image) => gpui::img(image)
            .size(px(size))
            .flex_shrink_0()
            .into_any_element(),
        None => icon(icon_path!("cpu"), size, P.muted_foreground).into_any_element(),
    }
}

/// `SpeedBadge`: a gauge and the decode speed with one decimal.
fn speed_badge(speed: f64) -> impl IntoElement {
    div()
        .flex()
        .items_center()
        .gap(px(4.))
        .text_size(px(11.))
        .text_color(c(P.muted_foreground))
        .child(icon(icon_path!("gauge"), 12., P.muted_foreground))
        .child(format!("{speed:.1} tokens/s"))
}

/// The web `Switch`, small: a pill with a knob, primary when on.
pub(crate) fn switch(on: bool) -> impl IntoElement {
    div()
        .flex()
        .items_center()
        .w(px(30.))
        .h(px(18.))
        .p(px(2.))
        .rounded(px(9.))
        .when(on, |el| el.bg(c(P.primary)).justify_end())
        .when(!on, |el| {
            el.bg(c(P.input)).border_1().border_color(c(P.border))
        })
        .child(div().size(px(14.)).rounded(px(7.)).bg(c(if on {
            P.primary_foreground
        } else {
            P.background
        })))
}
