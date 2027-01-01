//! The card for what an agent asks the user, at the end of the chat as on the desktop: its
//! choices, or an answer of the user's own written in the message field. While it is open the
//! message field belongs to it; the thread's own prompt comes back afterwards.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use t5_client::questions::{Draft, Question};
use t5_client::{Chat, Command, PendingQuestions};
use tiny_skia::{Pixmap, Rect};

use super::{Action, App, Focus, Laid, LaidBlock, Piece, Request, circle, color, icons, round_rect, stroke_round_rect};
use crate::i18n::t;
use crate::text::Weight;

/// A tapped choice shows as picked for this long before the next question comes.
const ADVANCE_AFTER: Duration = Duration::from_millis(200);
const PADDING_DP: f32 = 14.0;
const MARK_DP: f32 = 30.0;

#[derive(Default)]
pub(super) struct QuestionState {
    /// The request the message field answers.
    request: Option<String>,
    index: usize,
    drafts: HashMap<String, Draft>,
    /// Texts the agent filled in, which are not the user's to keep.
    given: Vec<String>,
    collapsed: bool,
    advance_at: Option<Instant>,
    sending: bool,
    /// Text a picked choice replaced: it goes to the thread's prompt.
    typed: String,
    /// Requests left unanswered: the question they were at and the answers so far.
    left: HashMap<String, (usize, HashMap<String, Draft>)>,
}

pub(super) struct Card {
    rows: Vec<(Row, f32)>,
}

enum Row {
    Header { text: String, count: String, dismiss: bool },
    Text(Vec<Piece>),
    Choice { index: usize, picked: bool, many: bool, label: Vec<String>, description: Vec<String> },
    Note(&'static str),
    Buttons { back: bool, next: Option<(&'static str, bool)> },
}

impl App {
    /// Whether the message field holds an answer instead of a prompt.
    pub(super) fn answering(&self) -> bool {
        self.question.request.is_some() && !self.plain.open
    }

    pub(super) fn asked(&self) -> Option<&PendingQuestions> {
        self.chat.as_ref()?.questions.as_ref()
    }

    fn current_question(&self) -> Option<&Question> {
        self.asked()?.questions.get(self.question.index)
    }

    /// The current question's answer so far, with what stands in the message field.
    fn current_draft(&self, question: &Question) -> Draft {
        let mut draft = self.question.drafts.get(&question.id).cloned().unwrap_or_default();
        draft.custom = self.composer.clone();
        draft
    }

    /// What the message field says while it is empty, when it belongs to a question.
    pub(super) fn answer_placeholder(&self) -> Option<&'static str> {
        let question = self.current_question().filter(|_| self.answering())?;
        Some(t(match (question.allow_custom, question.options.is_empty()) {
            (false, _) => "Pick an option above",
            (true, true) => "Write your answer",
            (true, false) => "Or write your own answer",
        }))
    }

    /// After the chat changed: takes the message field for a new question, or gives it back.
    pub(super) fn sync_question(&mut self) {
        let Some(chat) = self.chat.as_ref().filter(|chat| chat.loaded) else {
            return;
        };
        let asked = chat.questions.clone().filter(|asked| asked.answerable);
        let request = asked.as_ref().map(|asked| asked.request_id.clone());
        if request == self.question.request {
            return;
        }
        if self.question.request.is_none() {
            self.bind_composer(None);
        }
        // Typed here, but the question went first (answered on the computer): keep the text.
        let mut typed = std::mem::take(&mut self.question.typed);
        if self.question.request.is_some() && !self.question.sending && !self.question.given.contains(&self.composer) {
            add_line(&mut typed, &self.composer);
        }
        let mut left = std::mem::take(&mut self.question.left);
        self.composer.clear();
        self.caret = 0;
        let Some(asked) = asked else {
            self.question = QuestionState { left, ..Default::default() };
            let key = self.open_thread.as_ref().map(|id| format!("thread:{id}"));
            self.bind_composer(key);
            if !typed.is_empty() {
                add_line(&mut self.composer, &typed);
                self.composer_edited();
            }
            return;
        };
        let (index, drafts) = left.remove(&asked.request_id).unwrap_or_else(|| {
            let initial = asked.questions.iter().filter_map(|question| {
                let custom = question.initial.clone()?;
                Some((question.id.clone(), Draft { custom, ..Default::default() }))
            });
            (0, initial.collect())
        });
        let given = asked.questions.iter().filter_map(|question| question.initial.clone()).collect();
        self.question = QuestionState { request, index, drafts, given, typed, left, ..Default::default() };
        self.load_answer();
    }

    /// The chat closes: what was picked and typed waits for its return.
    pub(super) fn leave_question(&mut self) {
        let Some(request) = self.question.request.clone() else {
            return;
        };
        self.store_answer();
        self.composer.clear();
        let state = std::mem::take(&mut self.question);
        self.question.left = state.left;
        if !state.sending {
            self.question.left.insert(request, (state.index, state.drafts));
        }
    }

    fn store_answer(&mut self) {
        if let Some(question) = self.current_question() {
            let (id, draft) = (question.id.clone(), self.current_draft(question));
            self.question.drafts.insert(id, draft);
        }
    }

    fn load_answer(&mut self) {
        let text = self
            .current_question()
            .and_then(|question| self.question.drafts.get(&question.id))
            .map(|draft| draft.custom.clone())
            .unwrap_or_default();
        self.composer = text;
        self.caret = 0;
        self.follow_caret = true;
        self.dirty = true;
    }

    pub(super) fn tick_question(&mut self) {
        if self.question.advance_at.is_some_and(|at| Instant::now() >= at) {
            self.advance_question();
            self.dirty = true;
        }
    }

    /// The server refused, or the connection broke: the answer can be sent again.
    pub(super) fn answer_failed(&mut self) {
        if std::mem::take(&mut self.question.sending) {
            self.load_answer();
        }
    }

    pub(super) fn pick_choice(&mut self, choice: usize) {
        if self.question.sending || !self.answering() {
            return;
        }
        let Some(question) = self.current_question().cloned() else {
            return;
        };
        let Some(value) = question.options.get(choice).map(|choice| choice.value.clone()) else {
            return;
        };
        let mut draft = self.current_draft(&question);
        if question.initial.as_ref() != Some(&self.composer) {
            add_line(&mut self.question.typed, &self.composer);
        }
        question.toggle(&mut draft, &value);
        self.composer.clear();
        self.caret = 0;
        self.failure = None;
        self.question.drafts.insert(question.id.clone(), draft);
        self.question.advance_at = (!question.multi_select).then(|| Instant::now() + ADVANCE_AFTER);
    }

    /// The send button: only for an answer that is there, so an empty field sends no "none".
    pub(super) fn send_answer(&mut self) {
        let picked = self
            .current_question()
            .and_then(|question| self.question.drafts.get(&question.id))
            .is_some_and(|draft| !draft.selected.is_empty());
        if picked || !self.composer.trim().is_empty() {
            self.advance_question();
        }
    }

    /// The next question, or after the last one all answers to the server.
    pub(super) fn advance_question(&mut self) {
        self.question.advance_at = None;
        if self.question.sending || !self.answering() {
            return;
        }
        let (Some(asked), Some(question)) = (self.asked().cloned(), self.current_question().cloned()) else {
            return;
        };
        if !question.can_advance(&self.current_draft(&question)) {
            self.failure = Some(t("This question still needs an answer.").into());
            return;
        }
        if !question.allow_custom {
            let text = std::mem::take(&mut self.composer);
            add_line(&mut self.question.typed, &text);
        }
        self.failure = None;
        self.store_answer();
        if self.question.index + 1 < asked.questions.len() {
            self.question.index += 1;
            self.load_answer();
            return;
        }
        let (Some(answers), Some(thread_id)) = (asked.answers(&self.question.drafts), self.open_thread.clone()) else {
            return;
        };
        self.question.sending = true;
        self.composer.clear();
        self.caret = 0;
        self.chat_scroll.stick_to_bottom = true;
        if self.focus != Focus::None {
            self.focus = Focus::None;
            self.requests.push(Request::HideKeyboard);
        }
        self.send(Command::AnswerQuestions { thread_id, request_id: asked.request_id, answers });
    }

    pub(super) fn previous_question(&mut self) {
        if self.question.sending || self.question.index == 0 {
            return;
        }
        self.question.advance_at = None;
        self.store_answer();
        self.question.index -= 1;
        self.load_answer();
    }

    pub(super) fn dismiss_question(&mut self) {
        let (Some(asked), Some(thread_id)) = (self.asked(), self.open_thread.clone()) else {
            return;
        };
        if !asked.dismissible || self.question.sending {
            return;
        }
        let request_id = asked.request_id.clone();
        self.send(Command::DismissQuestions { thread_id, request_id });
    }

    pub(super) fn fold_question(&mut self) {
        self.question.collapsed = !self.question.collapsed;
    }

    /// The card under the chat's last message.
    pub(super) fn lay_question(&self, chat: &Chat, width: f32) -> Option<LaidBlock> {
        let asked = chat.questions.as_ref()?;
        let index = self.question.index.min(asked.questions.len() - 1);
        let question = &asked.questions[index];
        let dp = self.dp;
        let inner = width - 2.0 * PADDING_DP * dp;
        let line = |size: f32| self.fonts.line_height(size) + 2.0 * dp;
        let count = asked.questions.len();
        let mut rows = vec![(
            Row::Header {
                text: question.header.clone(),
                count: if count > 1 { format!("{}/{count}", index + 1) } else { String::new() },
                dismiss: asked.dismissible,
            },
            44.0 * dp,
        )];
        if !self.question.collapsed {
            let text = |rows: &mut Vec<(Row, f32)>, text: &str, indent: f32| {
                let mut pieces = self.layout_markdown(&t5_client::markdown::parse(text), inner - indent, false);
                for piece in &mut pieces {
                    piece.shift(indent);
                }
                let height = pieces.iter().map(|piece| piece.height).sum::<f32>() + 8.0 * dp;
                rows.push((Row::Text(pieces), height));
            };
            text(&mut rows, &question.text, 0.0);
            let draft = self.current_draft(question);
            let room = inner - MARK_DP * dp;
            for (index, choice) in question.options.iter().enumerate() {
                let label = self.fonts.wrap(&choice.label, 15.0 * dp, Weight::Medium, room);
                let description = if choice.description.is_empty() {
                    Vec::new()
                } else {
                    self.fonts.wrap(&choice.description, 13.0 * dp, Weight::Regular, room)
                };
                let height = label.len() as f32 * line(15.0 * dp) + description.len() as f32 * line(13.0 * dp) + 16.0 * dp;
                let picked = asked.answerable && question.is_selected(&draft, choice);
                rows.push((Row::Choice { index, picked, many: question.multi_select, label, description }, height));
                if let Some(preview) = &choice.preview {
                    text(&mut rows, preview, MARK_DP * dp);
                }
            }
            if !asked.answerable {
                rows.push((Row::Note("This question can no longer be answered."), 32.0 * dp));
            } else {
                let last = index + 1 == count;
                let next = if self.question.sending {
                    Some(("Sending …", false))
                } else if question.multi_select || question.required == Some(false) || question.answer(&draft).is_some() {
                    let none = question.multi_select && draft.selected.is_empty() && draft.custom.trim().is_empty();
                    let ready = question.can_advance(&draft);
                    Some((
                        match (last, none && ready && question.required != Some(false)) {
                            (_, true) => "None of these",
                            (true, _) => "Answer",
                            (false, _) => "Next",
                        },
                        ready,
                    ))
                } else {
                    None
                };
                let back = index > 0 && !self.question.sending;
                if back || next.is_some() {
                    rows.push((Row::Buttons { back, next }, 52.0 * dp));
                }
            }
            if let Some((_, height)) = rows.last_mut() {
                *height += 8.0 * dp;
            }
        }
        let height = rows.iter().map(|(_, height)| height).sum();
        Some((Laid::Question(Card { rows }), height, None))
    }

    pub(super) fn draw_question(&mut self, pixmap: &mut Pixmap, card: &Card, y: f32, width: f32, view: (f32, f32)) {
        let dp = self.dp;
        let p = self.palette;
        let left = 16.0 * dp;
        let total: f32 = card.rows.iter().map(|(_, height)| height).sum();
        let Some(rect) = Rect::from_xywh(left, y, width - 2.0 * left, total) else {
            return;
        };
        round_rect(pixmap, rect, 14.0 * dp, p.card);
        stroke_round_rect(pixmap, rect, 14.0 * dp, p.border, dp);
        let x = left + PADDING_DP * dp;
        let right = rect.right() - PADDING_DP * dp;
        let open = self.answering() && !self.question.sending;
        let mut top = y;
        for (row, height) in &card.rows {
            let (row_top, height) = (top, *height);
            top += height;
            if row_top + height < view.0 || row_top > view.1 {
                continue;
            }
            // Only what shows between the top bar and the message field takes taps.
            let mut hit = |from: f32, to: f32, action: Action| {
                if let Some(rect) = Rect::from_ltrb(from, row_top.max(view.0), to, (row_top + height).min(view.1)) {
                    self.hits.push((rect, action));
                }
            };
            match row {
                Row::Header { text, count, dismiss } => {
                    let size = 13.0 * dp;
                    let cy = row_top + height / 2.0;
                    hit(rect.left(), rect.right(), Action::FoldQuestion);
                    let mut end = right;
                    if *dismiss {
                        hit(right - 26.0 * dp, rect.right(), Action::DismissQuestion);
                        icons::cross(pixmap, end - 8.0 * dp, cy, 0.7 * dp, p.muted_foreground);
                        end -= 32.0 * dp;
                    }
                    icons::chevron(pixmap, end - 8.0 * dp, cy, 0.8 * dp, p.muted_foreground, !self.question.collapsed);
                    end -= 26.0 * dp;
                    let baseline = cy + self.fonts.ascent(size) * 0.36;
                    if !count.is_empty() {
                        end -= self.fonts.width(count, size, Weight::Regular);
                        self.fonts.draw(pixmap, count, end, baseline, size, Weight::Regular, p.muted_foreground);
                        end -= 10.0 * dp;
                    }
                    let text = self.fonts.ellipsize(text, size, Weight::Medium, end - x);
                    self.fonts.draw(pixmap, &text, x, baseline, size, Weight::Medium, p.muted_foreground);
                }
                Row::Text(pieces) => {
                    let mut line_top = row_top;
                    for piece in pieces {
                        self.draw_piece(pixmap, piece, x, line_top, right - x);
                        line_top += piece.height;
                    }
                }
                Row::Choice { index, picked, many, label, description } => {
                    if open {
                        hit(rect.left(), rect.right(), Action::PickChoice(*index));
                    }
                    let (size, small) = (15.0 * dp, 13.0 * dp);
                    let mut line_top = row_top + 8.0 * dp;
                    let cy = line_top + (self.fonts.line_height(size) + 2.0 * dp) / 2.0;
                    self.draw_choice_mark(pixmap, x + 9.0 * dp, cy, *picked, *many);
                    let text_left = x + MARK_DP * dp;
                    let tone = if open || *picked { p.card_foreground } else { p.muted_foreground };
                    for (lines, size, weight, tone) in [
                        (label, size, Weight::Medium, tone),
                        (description, small, Weight::Regular, p.muted_foreground),
                    ] {
                        for line in lines {
                            let baseline = line_top + self.fonts.ascent(size) + dp;
                            self.fonts.draw(pixmap, line, text_left, baseline, size, weight, tone);
                            line_top += self.fonts.line_height(size) + 2.0 * dp;
                        }
                    }
                }
                Row::Note(text) => {
                    let size = 13.0 * dp;
                    let baseline = row_top + self.fonts.ascent(size) + 6.0 * dp;
                    self.fonts.draw(pixmap, t(text), x, baseline, size, Weight::Regular, p.muted_foreground);
                }
                Row::Buttons { back, next } => {
                    let size = 14.0 * dp;
                    let (button_top, tall) = (row_top + 8.0 * dp, 40.0 * dp);
                    let baseline = button_top + tall / 2.0 + self.fonts.ascent(size) * 0.36;
                    if let Some((label, ready)) = next {
                        let label = t(label);
                        let text_width = self.fonts.width(label, size, Weight::Medium);
                        let button_left = right - text_width - 32.0 * dp;
                        if *ready {
                            hit(button_left - 8.0 * dp, rect.right(), Action::AdvanceQuestion);
                        }
                        let (fill, tone) =
                            if *ready { (p.primary, p.primary_foreground) } else { (p.muted, p.muted_foreground) };
                        if let Some(button) = Rect::from_ltrb(button_left, button_top, right, button_top + tall) {
                            round_rect(pixmap, button, 10.0 * dp, fill);
                        }
                        self.fonts.draw(pixmap, label, button_left + 16.0 * dp, baseline, size, Weight::Medium, tone);
                    }
                    if *back {
                        let label = t("Previous");
                        let text_width = self.fonts.width(label, size, Weight::Medium);
                        if let Some(rect) = Rect::from_ltrb(rect.left(), button_top.max(view.0), x + text_width + 16.0 * dp, (button_top + tall).min(view.1)) {
                            self.hits.push((rect, Action::PreviousQuestion));
                        }
                        self.fonts.draw(pixmap, label, x, baseline, size, Weight::Medium, p.card_foreground);
                    }
                }
            }
        }
    }

    /// A radio circle, or a check box where several may be picked.
    fn draw_choice_mark(&self, pixmap: &mut Pixmap, cx: f32, cy: f32, picked: bool, many: bool) {
        let dp = self.dp;
        let p = self.palette;
        let half = 9.0 * dp;
        if !many {
            circle(pixmap, cx, cy, half, if picked { p.primary } else { p.muted_foreground });
            circle(pixmap, cx, cy, if picked { 3.5 * dp } else { half - 1.5 * dp }, if picked { p.primary_foreground } else { p.card });
            return;
        }
        let Some(rect) = Rect::from_xywh(cx - half, cy - half, 2.0 * half, 2.0 * half) else {
            return;
        };
        if !picked {
            stroke_round_rect(pixmap, rect, 4.0 * dp, p.muted_foreground, 1.5 * dp);
            return;
        }
        round_rect(pixmap, rect, 4.0 * dp, p.primary);
        let mut path = tiny_skia::PathBuilder::new();
        path.move_to(cx - 4.0 * dp, cy + 0.5 * dp);
        path.line_to(cx - dp, cy + 3.5 * dp);
        path.line_to(cx + 4.5 * dp, cy - 3.0 * dp);
        if let Some(path) = path.finish() {
            let mut paint = tiny_skia::Paint::default();
            paint.set_color(color(p.primary_foreground));
            paint.anti_alias = true;
            let stroke = tiny_skia::Stroke { width: 2.0 * dp, ..Default::default() };
            pixmap.stroke_path(&path, &paint, &stroke, tiny_skia::Transform::identity(), None);
        }
    }

    /// Sample questions for the preview images.
    pub(super) fn demo_question(&mut self, many: bool) {
        use t5_client::questions::Choice;
        let choice = |label: &str, description: &str| Choice {
            label: label.into(),
            description: description.into(),
            value: label.into(),
            preview: None,
        };
        let day = Question {
            id: "day".into(),
            header: "Freier Tag".into(),
            text: "Womit würdest du einen freien Tag am liebsten verbringen?".into(),
            options: vec![
                choice("Draußen in der Natur", "Wandern, Radfahren oder einfach im Park sitzen."),
                choice("Zuhause entspannen", "Lesen, Serien schauen und ausschlafen."),
                choice("An einem Projekt basteln", "Programmieren, bauen oder etwas Neues ausprobieren, für das sonst keine Zeit bleibt."),
                choice("Freunde treffen", "Gemeinsam kochen, spielen oder ausgehen."),
            ],
            allow_custom: true,
            ..Default::default()
        };
        let mut questions = vec![day.clone()];
        if many {
            questions.push(Question { id: "more".into(), multi_select: true, ..day });
        }
        if let Some(chat) = self.chat.as_mut() {
            chat.questions = Some(PendingQuestions {
                request_id: "q1".into(),
                questions,
                dismissible: many,
                answerable: true,
            });
        }
        self.sync_question();
        if many {
            self.pick_choice(0);
            self.advance_question();
            self.pick_choice(1);
            self.pick_choice(2);
        }
    }
}

fn add_line(text: &mut String, more: &str) {
    let more = more.trim();
    if more.is_empty() {
        return;
    }
    if !text.is_empty() {
        text.push('\n');
    }
    text.push_str(more);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ui::Insets;
    use serde_json::json;
    use std::sync::mpsc::Receiver;

    fn app(name: &str, screen: &str) -> (App, Receiver<Command>) {
        let mut app = App::new(std::env::temp_dir().join(name), 1.0, true);
        let (sender, commands) = std::sync::mpsc::channel();
        app.demo(screen);
        app.commands = Some(sender);
        (app, commands)
    }

    fn tap(app: &mut App, wanted: impl Fn(&Action) -> bool) {
        app.draw(&mut Pixmap::new(411, 1400).unwrap(), Insets::default());
        let rect = app.hits.iter().find(|(_, action)| wanted(action)).expect("something to tap").0;
        let (x, y) = (rect.x() + rect.width() / 2.0, rect.y() + rect.height() / 2.0);
        app.touch_down(x, y);
        app.touch_up(x, y);
    }

    fn answers(commands: &Receiver<Command>) -> Vec<serde_json::Value> {
        let answers = commands.try_iter().filter_map(|command| match command {
            Command::AnswerQuestions { thread_id, request_id, answers } => {
                assert_eq!((thread_id.as_str(), request_id.as_str()), ("t1", "q1"));
                Some(answers)
            }
            _ => None,
        });
        answers.collect()
    }

    #[test]
    fn a_tapped_choice_answers_a_single_question_once() {
        let (mut app, commands) = app("t5-android-question", "chat-question");
        tap(&mut app, |action| matches!(action, Action::PickChoice(1)));
        app.tick();
        assert!(answers(&commands).is_empty(), "it shows as picked first");
        std::thread::sleep(ADVANCE_AFTER);
        app.tick();
        assert_eq!(answers(&commands), [json!({ "day": "Zuhause entspannen" })]);
        app.pick_choice(0);
        app.advance_question();
        assert!(answers(&commands).is_empty(), "it is being sent");

        // Refused: it can be answered again, now in the user's own words.
        app.event(t5_client::Event::Failed("no".into()));
        app.composer = "Schlafen".into();
        app.send_message();
        assert_eq!(answers(&commands), [json!({ "day": "Schlafen" })]);
    }

    #[test]
    fn several_questions_go_out_together() {
        let (mut app, commands) = app("t5-android-questions", "chat-question-many");
        assert!(answers(&commands).is_empty());
        tap(&mut app, |action| matches!(action, Action::PreviousQuestion));
        app.composer = "Kochen".into();
        app.send_message();
        tap(&mut app, |action| matches!(action, Action::PickChoice(1)));
        tap(&mut app, |action| matches!(action, Action::AdvanceQuestion));
        assert_eq!(answers(&commands), [json!({ "day": "Kochen", "more": ["An einem Projekt basteln"] })]);
    }

    #[test]
    fn the_message_field_goes_back_to_the_prompt() {
        let (mut app, commands) = app("t5-android-question-field", "chat-question");
        app.composer = "half an answer".into();
        app.leave_question();
        assert!(app.composer.is_empty() && !app.answering());
        app.sync_question();
        assert_eq!(app.composer, "half an answer");

        // Answered on the computer meanwhile: the text stays, as the thread's prompt.
        app.chat.as_mut().unwrap().questions = None;
        app.sync_question();
        assert_eq!((app.composer.as_str(), app.drafts.key.as_deref()), ("half an answer", Some("thread:t1")));
        assert!(answers(&commands).is_empty());
    }
}
