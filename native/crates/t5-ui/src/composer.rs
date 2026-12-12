//! The composer every chat pane uses (the main thread, the right half of the split view, a
//! thread window): the text field, the model picker, the access mode and send or stop, as in the
//! web app's chat composer.

use gpui::{
    AppContext as _, ClickEvent, Context, Entity, InteractiveElement, IntoElement, ParentElement,
    StatefulInteractiveElement, Styled, div, prelude::FluentBuilder, px,
};
use serde_json::Value;
use t5_client::ModelChoice;

use crate::text_input::TextInput;
use crate::theme::{P, c};
use crate::views::{icon, pill};

macro_rules! icon_path {
    ($name:literal) => {
        concat!("icons/", $name, ".svg")
    };
}

/// Runtime modes in the order the access pill cycles through them, with their labels.
pub const ACCESS_MODES: [(&str, &str); 4] = [
    ("full-access", "Full access"),
    ("auto-accept-edits", "Accept edits"),
    ("approval-required", "Supervised"),
    ("auto", "Auto"),
];

/// The access mode after `mode` in the pill's cycle.
pub fn next_access(mode: &str) -> &'static str {
    let index = ACCESS_MODES
        .iter()
        .position(|(known, _)| *known == mode)
        .unwrap_or(0);
    ACCESS_MODES[(index + 1) % ACCESS_MODES.len()].0
}

fn access_label(mode: &str) -> &'static str {
    ACCESS_MODES
        .iter()
        .find(|(known, _)| *known == mode)
        .map_or("Full access", |(_, label)| label)
}

/// What one pane's composer holds between frames.
pub struct ComposerState {
    pub input: Entity<TextInput>,
    /// The model picked here; None keeps the thread's (or the default).
    pub picked: Option<ModelChoice>,
    pub menu: bool,
}

impl ComposerState {
    pub fn new<T: 'static>(placeholder: &'static str, cx: &mut Context<T>) -> Self {
        Self {
            input: cx.new(|cx| TextInput::new(placeholder, cx)),
            picked: None,
            menu: false,
        }
    }

    /// The text to send, trimmed; empty when there is nothing.
    pub fn text(&self, cx: &gpui::App) -> String {
        self.input.read(cx).text().trim().to_owned()
    }

    pub fn clear<T: 'static>(&self, cx: &mut Context<T>) {
        self.input.update(cx, |input, cx| input.clear(cx));
    }

    /// The picked model as the server takes it.
    pub fn selection(&self) -> Option<Value> {
        self.picked.as_ref().map(ModelChoice::selection)
    }
}

/// The name the model pill shows: the picked model, else the given selection's.
pub fn model_label(
    picked: Option<&ModelChoice>,
    selection: Option<&Value>,
    models: &[ModelChoice],
) -> String {
    if let Some(choice) = picked {
        return choice.name.clone();
    }
    let Some(selection) = selection else {
        return "Model".into();
    };
    let slug = selection["model"].as_str().unwrap_or_default();
    models
        .iter()
        .find(|choice| {
            choice.slug == slug && selection["instanceId"] == choice.instance_id.as_str()
        })
        .map(|choice| choice.name.clone())
        .unwrap_or_else(|| slug.to_owned())
}

/// What the composer acts on, per pane.
pub struct Actions<T> {
    pub state: fn(&mut T) -> &mut ComposerState,
    pub send: fn(&mut T, &mut Context<T>),
    pub stop: fn(&mut T, &mut Context<T>),
    /// Called with the next access mode when the access pill is clicked.
    pub set_access: fn(&mut T, &'static str, &mut Context<T>),
}

/// The composer, `max-w-3xl` and centered like the web app's.
#[allow(clippy::too_many_arguments)]
pub fn render<T: 'static>(
    id: &'static str,
    state: &ComposerState,
    models: &[ModelChoice],
    model: String,
    access: String,
    running: bool,
    actions: Actions<T>,
    cx: &mut Context<T>,
) -> impl IntoElement {
    let name = |part: &str| gpui::ElementId::Name(format!("{id}-{part}").into());
    let Actions {
        state: get,
        send,
        stop,
        set_access,
    } = actions;
    let menu = state.menu.then(|| {
        let mut list = div()
            .id(name("model-menu"))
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
        if models.is_empty() {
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
        for (index, choice) in models.iter().enumerate() {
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
            let picked = state.picked.as_ref() == Some(choice);
            let choice = choice.clone();
            list = list.child(
                div()
                    .id(gpui::ElementId::NamedInteger(
                        format!("{id}-model").into(),
                        index as u64,
                    ))
                    .px(px(8.))
                    .py(px(5.))
                    .rounded(px(5.))
                    .text_size(px(13.))
                    .when(picked, |el| el.bg(c(P.accent)))
                    .hover(|el| el.bg(c(P.accent)))
                    .child(choice.name.clone())
                    .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                        let state = get(this);
                        state.picked = Some(choice.clone());
                        state.menu = false;
                        cx.notify();
                    })),
            );
        }
        list
    });
    let next = next_access(&access);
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
            .child(state.input.clone())
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(2.))
                    .child(
                        div()
                            .id(name("model-pill"))
                            .min_w_0()
                            .child(pill(icon_path!("sparkles"), model))
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                let state = get(this);
                                state.menu = !state.menu;
                                cx.notify();
                            })),
                    )
                    .child(
                        div()
                            .id(name("access-pill"))
                            .child(pill(icon_path!("shield-off"), access_label(&access)))
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                set_access(this, next, cx);
                                cx.notify();
                            })),
                    )
                    .child(div().flex_1())
                    .child(
                        div()
                            .id(name("send"))
                            .flex()
                            .items_center()
                            .justify_center()
                            .size(px(28.))
                            .flex_shrink_0()
                            .rounded_full()
                            .bg(c(P.primary))
                            .child(if running {
                                icon(icon_path!("square"), 12., P.primary_foreground)
                            } else {
                                icon(icon_path!("arrow-up"), 15., P.primary_foreground)
                            })
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                let empty = get(this).input.read(cx).text().trim().is_empty();
                                if running && empty {
                                    stop(this, cx);
                                } else {
                                    send(this, cx);
                                }
                            })),
                    ),
            ),
    )
}
