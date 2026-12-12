//! The Training tab (`TrainingPage.tsx`) and Settings › Connections with the Android app QR
//! (`AndroidAppSection.tsx`). Training talks to `training.status/setup/start/stop`.

use std::time::{Duration, Instant};

use gpui::{
    AnyElement, AppContext as _, ClickEvent, Context, Entity, FontWeight, InteractiveElement,
    IntoElement, ParentElement, StatefulInteractiveElement, Styled, div, prelude::FluentBuilder,
    px, relative,
};
use serde_json::{Value, json};

use crate::server::Request;
use crate::text_input::TextInput;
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

const STATUS: &str = "training-status";
const ACTION: &str = "training-action";

struct Method {
    id: &'static str,
    name: &'static str,
    stage: &'static str,
    summary: &'static str,
    details: &'static [&'static str],
    data: &'static str,
    example: &'static str,
    memory: &'static str,
    learning_rate: &'static str,
}

const METHODS: [Method; 8] = [
    Method {
        id: "sft",
        name: "SFT (Supervised Fine-Tuning)",
        stage: "Stage 1: teach behaviour",
        summary: "Trains every weight of the model on example conversations: question in, the answer you want out.",
        details: &[
            "The model learns your style, format and domain from demonstrations. This is how base models become chat assistants.",
            "Full fine-tuning changes all weights: the strongest effect, but it needs the most memory (about 16 bytes per parameter with Adam) and can make the model forget general skills if the data is narrow.",
            "Use it for small models (up to about 1B on 8 GB VRAM). For bigger ones use LoRA or QLoRA.",
            "Good data: a few hundred to a few thousand high-quality examples beat many noisy ones.",
        ],
        data: "JSONL with \"messages\" (chat turns) or \"prompt\" and \"completion\", or \"text\".",
        example: r#"{"messages":[{"role":"user","content":"…"},{"role":"assistant","content":"…"}]}"#,
        memory: "High",
        learning_rate: "0.00002",
    },
    Method {
        id: "lora",
        name: "LoRA (Low-Rank Adaptation)",
        stage: "Stage 1: teach behaviour, cheaply",
        summary: "SFT, but only small adapter matrices are trained; the base weights stay frozen.",
        details: &[
            "Each weight matrix W gets a low-rank update B×A (rank r, often 8 to 64). Only A and B are trained: usually under 1% of the parameters.",
            "Needs far less memory, trains faster, and the adapter is a few megabytes. Several adapters can share one base model.",
            "Quality is close to full fine-tuning for style, format and domain knowledge. Raise the rank for harder tasks.",
            "T5 also saves a merged model, ready to load like any other.",
        ],
        data: "Same as SFT.",
        example: r#"{"prompt":"Summarize: …","completion":"…"}"#,
        memory: "Medium",
        learning_rate: "0.0002",
    },
    Method {
        id: "qlora",
        name: "QLoRA (Quantized LoRA)",
        stage: "Stage 1: bigger models on small GPUs",
        summary: "LoRA on a base model loaded in 4-bit (NF4), so 7B to 14B models fit on an 8 to 12 GB GPU.",
        details: &[
            "The frozen base weights are stored in 4-bit NormalFloat with double quantization; the adapters train in 16-bit.",
            "About 4× less memory than LoRA for the base model, at a small cost in speed and a very small cost in quality.",
            "The best choice on this kind of PC for anything above about 3B parameters.",
            "Needs an NVIDIA GPU (bitsandbytes).",
        ],
        data: "Same as SFT.",
        example: r#"{"text":"…"}"#,
        memory: "Low",
        learning_rate: "0.0002",
    },
    Method {
        id: "dpo",
        name: "DPO (Direct Preference Optimization)",
        stage: "Stage 2: prefer better answers",
        summary: "Learns from pairs: for the same prompt, a chosen answer and a rejected one.",
        details: &[
            "Pushes the probability of the chosen answer up and the rejected one down, relative to the starting model, without a separate reward model or reinforcement learning.",
            "Use it after SFT to fix tone, safety, verbosity or to prefer one style over another.",
            "Beta (0.1 here) controls how far the model may move away from where it started.",
            "Pairs can come from you, from comparing two model outputs, or from user feedback (thumbs up and down).",
        ],
        data: "JSONL with \"prompt\", \"chosen\" and \"rejected\".",
        example: r#"{"prompt":"…","chosen":"good answer","rejected":"worse answer"}"#,
        memory: "Medium (LoRA)",
        learning_rate: "0.000005",
    },
    Method {
        id: "orpo",
        name: "ORPO (Odds Ratio Preference Optimization)",
        stage: "Stage 1 and 2 in one",
        summary: "SFT and preference learning in a single pass, without a reference model.",
        details: &[
            "Adds an odds-ratio penalty to the normal SFT loss, so the model learns the chosen answers and away from the rejected ones at the same time.",
            "Saves a training stage and memory compared with SFT followed by DPO.",
        ],
        data: "Same as DPO: \"prompt\", \"chosen\", \"rejected\".",
        example: r#"{"prompt":"…","chosen":"…","rejected":"…"}"#,
        memory: "Medium (LoRA)",
        learning_rate: "0.000008",
    },
    Method {
        id: "kto",
        name: "KTO (Kahneman-Tversky Optimization)",
        stage: "Stage 2: learn from thumbs up and down",
        summary: "Preference learning from single answers marked good or bad; no pairs needed.",
        details: &[
            "Uses a loss inspired by prospect theory: losses weigh more than gains, like for people.",
            "Ideal when you have feedback on individual answers (a like or dislike button) instead of side-by-side comparisons.",
        ],
        data: "JSONL with \"prompt\", \"completion\" and \"label\" (true or false).",
        example: r#"{"prompt":"…","completion":"…","label":true}"#,
        memory: "Medium (LoRA)",
        learning_rate: "0.000005",
    },
    Method {
        id: "grpo",
        name: "GRPO (Group Relative Policy Optimization)",
        stage: "Stage 3: reinforcement learning on checkable problems",
        summary: "The model answers each prompt several times; answers that score better than the group average are reinforced.",
        details: &[
            "Reinforcement learning with verifiable rewards (RLVR), as used for reasoning models like DeepSeek-R1. No critic model: the group of answers is its own baseline.",
            "T5 rewards an answer that contains the expected solution (1 point) and a clear \"Answer:\" line (0.2 points). Works for maths, code output, classification and anything with a checkable result.",
            "Improves reasoning and problem solving rather than style. Start from a model that already follows instructions (after SFT).",
            "Slow: every step generates 4 answers per prompt. Use a small model and a few hundred problems first.",
        ],
        data: "JSONL with \"prompt\" and \"answer\".",
        example: r#"{"prompt":"What is 17 × 23? End with Answer: …","answer":"391"}"#,
        memory: "Medium to high",
        learning_rate: "0.000001",
    },
    Method {
        id: "cpt",
        name: "Continued pretraining",
        stage: "Stage 0: new knowledge",
        summary: "Keeps training on plain text (books, docs, code) so the model learns a domain or a language.",
        details: &[
            "Next-token prediction on raw text, packed into full-length sequences.",
            "Teaches facts and vocabulary, not behaviour: follow it with SFT so the model can talk about what it learned.",
            "Needs much more data (millions of tokens) than the other methods.",
        ],
        data: "A .txt file, or JSONL with \"text\".",
        example: r#"{"text":"A long passage from your documents…"}"#,
        memory: "High",
        learning_rate: "0.00005",
    },
];

pub struct TrainingState {
    status: Option<Value>,
    message: Option<String>,
    method: usize,
    base_model: Entity<TextInput>,
    dataset: Entity<TextInput>,
    output_name: Entity<TextInput>,
    epochs: Entity<TextInput>,
    learning_rate: Entity<TextInput>,
    batch_size: Entity<TextInput>,
    lora_rank: Entity<TextInput>,
    max_length: Entity<TextInput>,
    last_poll: Option<Instant>,
    /// The Android QR in Settings › Connections is open.
    pub(crate) show_qr: bool,
}

impl TrainingState {
    pub fn new(cx: &mut Context<Workspace>) -> Self {
        let mut field = |placeholder: &'static str, text: &str| {
            let input = cx.new(|cx| TextInput::with_text(placeholder, text, cx));
            cx.observe(&input, |_, _, cx| cx.notify()).detach();
            input
        };
        Self {
            status: None,
            message: None,
            method: 2,
            base_model: field("Qwen/Qwen3-1.7B", "Qwen/Qwen3-1.7B"),
            dataset: field("E:\\data\\my-examples.jsonl", ""),
            output_name: field("my-model", "my-model"),
            epochs: field("2", "2"),
            learning_rate: field("0.0002", METHODS[2].learning_rate),
            batch_size: field("2", "2"),
            lora_rank: field("16", "16"),
            max_length: field("2048", "2048"),
            last_poll: None,
            show_qr: false,
        }
    }

    /// Polls `training.status` every two seconds while the page shows.
    pub fn tick(&mut self, showing: bool) {
        if !showing || self.last_poll.is_some_and(|at| at.elapsed() < Duration::from_secs(2)) {
            return;
        }
        self.last_poll = Some(Instant::now());
        call(STATUS, "training.status", json!({}));
    }

    pub fn reply(&mut self, key: &str, result: &Result<Value, String>) -> bool {
        match (key, result) {
            (STATUS, Ok(value)) => self.status = Some(value.clone()),
            (ACTION, Ok(value)) => {
                self.message = value["message"].as_str().map(str::to_owned);
                self.last_poll = None;
            }
            (ACTION, Err(_)) => self.message = Some("Could not reach the server.".into()),
            (STATUS, Err(_)) => {}
            _ => return false,
        }
        true
    }
}

fn call(key: &str, tag: &str, payload: Value) {
    crate::server::send(Request::Call {
        key: key.into(),
        tag: tag.into(),
        payload,
    });
}

fn alpha(color: u32, alpha: u32) -> gpui::Hsla {
    c(color & 0xffff_ff00 | alpha)
}

fn section() -> gpui::Div {
    div()
        .flex()
        .flex_col()
        .gap(px(8.))
        .p(px(12.))
        .rounded(px(12.))
        .border_1()
        .border_color(c(P.border))
}

fn text(size: f32, value: impl Into<gpui::SharedString>) -> gpui::Div {
    div().text_size(px(size)).child(value.into())
}

fn muted(size: f32, value: impl Into<gpui::SharedString>) -> gpui::Div {
    text(size, value).text_color(c(P.muted_foreground))
}

fn badge(label: impl Into<gpui::SharedString>, color: Option<u32>) -> gpui::Div {
    let label = label.into();
    let base = div()
        .px(px(6.))
        .py(px(1.))
        .rounded(px(5.))
        .text_size(px(11.))
        .font_weight(FontWeight::MEDIUM)
        .child(label);
    match color {
        Some(color) => base.bg(alpha(color, 0x29)).text_color(c(color)),
        None => base.border_1().border_color(c(P.border)),
    }
}

fn button(id: &'static str, path: &'static str, label: impl Into<gpui::SharedString>, primary: bool) -> gpui::Stateful<gpui::Div> {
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
                el.border_1().border_color(c(P.border)).hover(|el| el.bg(c(P.accent)))
            }
        })
        .child(icon(
            path,
            14.,
            if primary { P.primary_foreground } else { P.foreground },
        ))
        .child(label)
}

fn field(label: &'static str, input: &Entity<TextInput>) -> gpui::Div {
    div()
        .flex()
        .flex_col()
        .flex_1()
        .gap(px(6.))
        .child(text(13., label).font_weight(FontWeight::MEDIUM))
        .child(
            div()
                .px(px(8.))
                .py(px(2.))
                .rounded(px(8.))
                .border_1()
                .border_color(c(P.border))
                .bg(c(P.input))
                .child(input.clone()),
        )
}

fn code_block(value: impl Into<gpui::SharedString>, max_height: f32, id: &'static str) -> gpui::Stateful<gpui::Div> {
    div()
        .id(id)
        .max_h(px(max_height))
        .overflow_y_scroll()
        .p(px(8.))
        .rounded(px(8.))
        .bg(alpha(P.muted, 0x80))
        .text_size(px(10.))
        .font_family("Cascadia Mono")
        .child(value.into())
}

pub(crate) fn full_page(path: &'static str, title: &'static str, id: &'static str, body: gpui::Div) -> AnyElement {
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

fn number(input: &Entity<TextInput>, fallback: f64, cx: &Context<Workspace>) -> f64 {
    input
        .read(cx)
        .text()
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|value| *value != 0.0 && value.is_finite())
        .unwrap_or(fallback)
}

impl Workspace {
    pub(crate) fn training_page(&self, cx: &mut Context<Self>) -> AnyElement {
        let state = &self.training;
        let status = state.status.as_ref();
        let ready = status.is_some_and(|status| status["ready"] == true);
        let setting_up = status.is_some_and(|status| status["settingUp"] == true);
        let root = status
            .and_then(|status| status["root"].as_str())
            .unwrap_or("T5\\training")
            .to_owned();
        let mut body = div().child(
            muted(
                14.,
                format!(
                    "Fine-tune an open model on your own data, on this PC. Pick a method, point to a dataset file, and start. Results are saved under {root}; LoRA methods also save a merged model you can load in LM Studio, Ollama (after conversion) or vLLM."
                ),
            )
            .max_w(px(768.)),
        );

        let mut environment = div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(8.))
            .text_size(px(14.))
            .child(if ready {
                badge("Training environment ready", Some(P.success))
            } else {
                badge("Not set up", None)
            });
        if let Some(gpu) = status.and_then(|status| status["gpu"].as_str()) {
            let vram = status
                .and_then(|status| status["vramGb"].as_f64())
                .map_or("?".to_owned(), |vram| format!("{vram}"));
            environment = environment.child(muted(14., format!("{gpu}, {vram} GB VRAM")));
        }
        environment = environment.child(div().flex_1());
        if !ready {
            environment = environment.child(
                button(
                    "training-setup",
                    icon_path!("download"),
                    if setting_up { "Setting up…" } else { "Set up (downloads about 4 GB)" },
                    true,
                )
                .when(setting_up, |el| el.opacity(0.5))
                .when(!setting_up, |el| {
                    el.on_click(cx.listener(|_, _: &ClickEvent, _, cx| {
                        call(ACTION, "training.setup", json!({}));
                        cx.notify();
                    }))
                }),
            );
        }
        let mut setup = section().child(environment);
        if !ready {
            setup = setup.child(muted(
                12.,
                "Set up downloads Python (through uv if it is installed), PyTorch with CUDA, transformers, TRL, PEFT, datasets and bitsandbytes into the training folder. Nothing is installed system-wide.",
            ));
        }
        if let Some(log) = status
            .and_then(|status| status["setupLog"].as_str())
            .filter(|log| !log.is_empty())
        {
            setup = setup.child(code_block(log.to_owned(), 160., "training-setup-log"));
        }
        body = body.child(setup);

        // Method cards, four to a row as `xl:grid-cols-4`.
        let mut rows = div().flex().flex_col().gap(px(8.));
        for chunk in METHODS.chunks(4).enumerate() {
            let (row_index, methods) = chunk;
            let mut row = div().flex().gap(px(8.));
            for (offset, method) in methods.iter().enumerate() {
                let index = row_index * 4 + offset;
                let active = index == state.method;
                row = row.child(
                    div()
                        .id(("training-method", index))
                        .flex()
                        .flex_col()
                        .flex_1()
                        .gap(px(4.))
                        .p(px(12.))
                        .rounded(px(12.))
                        .border_1()
                        .border_color(c(if active { P.primary } else { P.border }))
                        .when(active, |el| el.bg(alpha(P.primary, 0x14)))
                        .hover(|el| el.bg(c(P.accent)))
                        .child(text(14., method.name).font_weight(FontWeight::MEDIUM))
                        .child(
                            text(11., method.stage)
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(c(P.primary)),
                        )
                        .child(muted(12., method.summary))
                        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                            this.training.method = index;
                            let rate = METHODS[index].learning_rate;
                            this.training
                                .learning_rate
                                .update(cx, |input, cx| input.set_text(rate, cx));
                            cx.notify();
                        })),
                );
            }
            rows = rows.child(row);
        }
        body = body.child(
            div()
                .flex()
                .flex_col()
                .gap(px(8.))
                .child(text(14., "Method").font_weight(FontWeight::SEMIBOLD))
                .child(rows),
        );

        let info = &METHODS[state.method];
        let mut details = div().flex().flex_col().gap(px(4.)).pl(px(4.));
        for line in info.details {
            details = details.child(
                div()
                    .flex()
                    .gap(px(8.))
                    .text_size(px(14.))
                    .child("•")
                    .child(div().flex_1().child(*line)),
            );
        }
        body = body.child(
            section()
                .p(px(16.))
                .bg(alpha(P.muted, 0x4d))
                .child(text(16., info.name).font_weight(FontWeight::SEMIBOLD))
                .child(details)
                .child(
                    div()
                        .flex()
                        .gap(px(8.))
                        .text_size(px(12.))
                        .child(
                            div()
                                .flex_1()
                                .flex()
                                .child(div().font_weight(FontWeight::MEDIUM).child("Data: "))
                                .child(div().flex_1().child(info.data)),
                        )
                        .child(
                            div()
                                .flex_1()
                                .flex()
                                .child(div().font_weight(FontWeight::MEDIUM).child("Memory: "))
                                .child(info.memory),
                        ),
                )
                .child(
                    div()
                        .p(px(8.))
                        .rounded(px(8.))
                        .bg(c(P.background))
                        .text_size(px(10.))
                        .font_family("Cascadia Mono")
                        .child(info.example),
                ),
        );

        let dataset_filled = !state.dataset.read(cx).text().trim().is_empty();
        let can_start = ready && dataset_filled;
        let mut start_row = div().flex().items_center().gap(px(8.)).child(
            button("training-start", icon_path!("circle-play"), "Start training", true)
                .when(!can_start, |el| el.opacity(0.5))
                .when(can_start, |el| {
                    el.on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                        let state = &this.training;
                        let text = |input: &Entity<TextInput>| input.read(cx).text().trim().to_owned();
                        let payload = json!({
                            "method": METHODS[state.method].id,
                            "baseModel": text(&state.base_model),
                            "datasetPath": text(&state.dataset),
                            "outputName": text(&state.output_name),
                            "epochs": number(&state.epochs, 1.0, cx),
                            "learningRate": number(&state.learning_rate, 2e-4, cx),
                            "loraRank": number(&state.lora_rank, 16.0, cx),
                            "maxSeqLength": number(&state.max_length, 2048.0, cx),
                            "batchSize": number(&state.batch_size, 1.0, cx),
                        });
                        call(ACTION, "training.start", payload);
                        cx.notify();
                    }))
                }),
        );
        if let Some(message) = &state.message {
            start_row = start_row.child(muted(14., message.clone()));
        }
        body = body.child(
            section()
                .p(px(16.))
                .gap(px(12.))
                .child(text(14., "Your data and settings").font_weight(FontWeight::SEMIBOLD))
                .child(
                    div()
                        .flex()
                        .gap(px(12.))
                        .child(field("Base model (Hugging Face id or folder)", &state.base_model))
                        .child(field("Dataset file (.jsonl, .json, .csv, .txt)", &state.dataset)),
                )
                .child(
                    div()
                        .flex()
                        .gap(px(12.))
                        .child(field("Name of the result", &state.output_name))
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .flex_1()
                                .gap(px(8.))
                                .child(
                                    div()
                                        .flex()
                                        .gap(px(8.))
                                        .child(field("Epochs", &state.epochs))
                                        .child(field("Learning rate", &state.learning_rate))
                                        .child(field("Batch size", &state.batch_size)),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .gap(px(8.))
                                        .child(field("LoRA rank", &state.lora_rank))
                                        .child(field("Max length", &state.max_length))
                                        .child(div().flex_1()),
                                ),
                        ),
                )
                .child(start_row),
        );

        let jobs = status
            .and_then(|status| status["jobs"].as_array())
            .cloned()
            .unwrap_or_default();
        let mut runs = div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .child(text(14., "Runs").font_weight(FontWeight::SEMIBOLD));
        if jobs.is_empty() {
            runs = runs.child(muted(14., "No training runs yet."));
        }
        for (index, job) in jobs.into_iter().enumerate() {
            let get = |key: &str| job[key].as_str().unwrap_or_default().to_owned();
            let job_status = get("status");
            let (label, color) = match job_status.as_str() {
                "done" => ("Done", Some(P.success)),
                "failed" => ("Failed", Some(P.destructive)),
                "running" => ("Running", Some(P.info)),
                _ => ("Stopped", None),
            };
            let mut head = div()
                .flex()
                .flex_wrap()
                .items_center()
                .gap(px(8.))
                .child(text(14., get("outputName")).font_weight(FontWeight::MEDIUM))
                .child(badge(get("method").to_uppercase(), None))
                .child(muted(12., get("baseModel")))
                .child(badge(label, color));
            if let Some(loss) = job["loss"].as_f64() {
                head = head.child(text(12., format!("loss {loss:.3}")));
            }
            head = head.child(div().flex_1());
            if job_status == "running" {
                let id = get("id");
                head = head.child(
                    button("training-stop", icon_path!("circle-stop"), "Stop", false)
                        .id(("training-stop", index))
                        .h(px(24.))
                        .on_click(cx.listener(move |_, _: &ClickEvent, _, cx| {
                            call(ACTION, "training.stop", json!({ "id": id }));
                            cx.notify();
                        })),
                );
            }
            let progress = job["progress"].as_f64().unwrap_or(0.0).clamp(0.0, 1.0);
            let mut card = section()
                .child(head)
                .child(
                    div()
                        .h(px(6.))
                        .w_full()
                        .rounded(px(3.))
                        .bg(c(P.muted))
                        .child(
                            div()
                                .h_full()
                                .w(relative(progress as f32))
                                .rounded(px(3.))
                                .bg(c(P.primary)),
                        ),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(4.))
                        .child(icon(icon_path!("folder-open"), 12., P.muted_foreground))
                        .child(muted(11., get("outputDir"))),
                );
            let log = get("log");
            if !log.is_empty() {
                card = card.child(
                    div()
                        .id(("training-log", index))
                        .max_h(px(128.))
                        .overflow_y_scroll()
                        .p(px(8.))
                        .rounded(px(8.))
                        .bg(alpha(P.muted, 0x80))
                        .text_size(px(10.))
                        .font_family("Cascadia Mono")
                        .child(log),
                );
            }
            runs = runs.child(card);
        }
        body = body.child(runs);
        full_page(icon_path!("graduation-cap"), "Training", "training-page", body)
    }

    pub(crate) fn connections_page(&self, cx: &mut Context<Self>) -> AnyElement {
        let show = self.training.show_qr;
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
                    this.training.show_qr = !this.training.show_qr;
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
            .when(on, |el| el.bg(c(P.secondary)).font_weight(FontWeight::MEDIUM))
            .when(!on, |el| el.text_color(c(P.muted_foreground)))
            .hover(|el| el.bg(c(P.accent)))
            .child(icon(path, 14., if on { P.foreground } else { P.muted_foreground }))
            .child(label)
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.tab = tab;
                cx.notify();
            }))
    };
    div()
        .flex()
        .gap(px(4.))
        .child(link(Tab::LocalModels, "settings-local", icon_path!("cpu"), "Local models"))
        .child(link(Tab::Connections, "settings-connections", icon_path!("plug"), "Connections"))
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
