//! Questions an agent asks the user, as the desktop's card above the composer shows them:
//! `derivePendingThreadRequests` for what is open and `pendingUserInput.ts` for the answer.

use std::collections::HashMap;

use serde_json::{Map, Value, json};

use crate::{ToolCall, ToolKind};

/// One request: all its questions are answered together.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PendingQuestions {
    pub request_id: String,
    pub questions: Vec<Question>,
    /// The agent does not wait for it, so it can be put away without an answer.
    pub dismissible: bool,
    /// False once the agent that asked is gone.
    pub answerable: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Question {
    pub id: String,
    pub header: String,
    pub text: String,
    pub options: Vec<Choice>,
    pub multi_select: bool,
    pub min_selections: Option<usize>,
    pub allow_custom: bool,
    /// Text the answer starts with.
    pub initial: Option<String>,
    pub required: Option<bool>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Choice {
    pub label: String,
    /// Empty when it only repeats the label.
    pub description: String,
    /// What the agent gets for it.
    pub value: String,
    pub preview: Option<String>,
}

/// What the user picked or typed for one question so far.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Draft {
    pub selected: Vec<String>,
    pub custom: String,
}

impl Question {
    fn parse(value: &Value) -> Self {
        let text = |key: &str| value[key].as_str().unwrap_or_default().to_owned();
        Self {
            id: text("id"),
            header: text("header"),
            text: text("question"),
            options: value["options"].as_array().into_iter().flatten().map(Choice::parse).collect(),
            multi_select: value["multiSelect"] == true,
            min_selections: value["minSelections"].as_u64().map(|count| count as usize),
            allow_custom: value["allowCustomAnswer"] != false,
            initial: value["initialAnswer"].as_str().map(str::to_owned),
            required: value["required"].as_bool(),
        }
    }

    /// Whether text stands for the answer; it cannot replace a required number of choices.
    fn custom<'a>(&self, draft: &'a Draft) -> Option<&'a str> {
        let choices_required = self.multi_select && self.required == Some(true) && self.min_selections.is_some();
        let text = if self.initial.is_some() { draft.custom.as_str() } else { draft.custom.trim() };
        (self.allow_custom && !choices_required && !text.is_empty()).then_some(text)
    }

    pub fn is_selected(&self, draft: &Draft, choice: &Choice) -> bool {
        self.custom(draft).is_none() && draft.selected.contains(&choice.value)
    }

    /// The answer to submit, or None while there is none.
    pub fn answer(&self, draft: &Draft) -> Option<Value> {
        if let Some(text) = self.custom(draft) {
            return Some(json!(text));
        }
        if self.required == Some(false) && self.options.is_empty() {
            return Some(json!(""));
        }
        if !self.multi_select {
            return draft.selected.first().map(|value| json!(value));
        }
        if draft.selected.is_empty() {
            // Nothing checked says "none of these", unless a choice is asked for.
            return (self.required != Some(true)).then(|| json!([]));
        }
        (draft.selected.len() >= self.min_selections.unwrap_or(1)).then(|| json!(draft.selected))
    }

    /// Whether the next question may come: answered, or free to skip.
    pub fn can_advance(&self, draft: &Draft) -> bool {
        self.required == Some(false) || self.answer(draft).is_some()
    }

    /// Picks a choice, or takes it back where several may be picked.
    pub fn toggle(&self, draft: &mut Draft, value: &str) {
        draft.custom.clear();
        if !self.multi_select {
            draft.selected = vec![value.to_owned()];
        } else if let Some(at) = draft.selected.iter().position(|selected| selected == value) {
            draft.selected.remove(at);
        } else {
            draft.selected.push(value.to_owned());
        }
    }
}

impl Choice {
    fn parse(value: &Value) -> Self {
        let label = value["label"].as_str().unwrap_or_default();
        Self {
            label: label.to_owned(),
            description: value["description"]
                .as_str()
                .filter(|description| *description != label)
                .unwrap_or_default()
                .to_owned(),
            value: value["value"].as_str().unwrap_or(label.trim()).to_owned(),
            preview: value["preview"].as_str().filter(|text| !text.is_empty()).map(str::to_owned),
        }
    }
}

impl PendingQuestions {
    /// The answers by question id, or None while one is missing. A skipped one has no entry.
    pub fn answers(&self, drafts: &HashMap<String, Draft>) -> Option<Value> {
        let mut answers = Map::new();
        for question in &self.questions {
            let empty = Draft::default();
            match question.answer(drafts.get(&question.id).unwrap_or(&empty)) {
                Some(answer) => {
                    answers.insert(question.id.clone(), answer);
                }
                None if question.required == Some(false) => {}
                None => return None,
            }
        }
        Some(Value::Object(answers))
    }
}

fn list<'a>(value: &'a Value, key: &str) -> impl DoubleEndedIterator<Item = &'a Value> {
    value[key].as_array().into_iter().flatten()
}

/// The oldest open request of a chat's projection: the desktop, too, shows one at a time.
pub(crate) fn of_projection(projection: &Value) -> Option<PendingQuestions> {
    list(projection, "runtimeRequests")
        .filter(|request| request["status"] == "pending" && request["kind"] == "user_input")
        .find_map(|request| {
            let item = list(projection, "turnItems").rev().find(|item| {
                item["type"] == "user_input_request" && item["requestId"] == request["id"]
            })?;
            let capability = &request["responseCapability"]["type"];
            let questions: Vec<Question> = list(item, "questions").map(Question::parse).collect();
            (!questions.is_empty()).then(|| PendingQuestions {
                request_id: request["id"].as_str().unwrap_or_default().to_owned(),
                questions,
                dismissible: item["responseMode"] == "message" || capability == "message",
                answerable: capability != "not_resumable",
            })
        })
}

/// An answered request, as a step of the chat: each question with its answer.
pub(crate) fn answered(item: &Value, projection: &Value) -> Option<ToolCall> {
    if item["type"] != "user_input_request" {
        return None;
    }
    let mut answers = &item["questionAnswer"]["answers"];
    if !answers.is_object() {
        answers = &list(projection, "runtimeRequests")
            .find(|request| request["id"] == item["requestId"] && request["status"] == "resolved")?["answers"];
    }
    let answers = answers.as_object()?;
    let lines: Vec<String> = list(item, "questions")
        .map(Question::parse)
        .filter_map(|question| {
            let label = |value: &Value| {
                let value = value.as_str().unwrap_or_default();
                let choice = question.options.iter().find(|choice| choice.value == value);
                choice.map_or(value, |choice| choice.label.as_str()).to_owned()
            };
            let answer = match answers.get(&question.id)? {
                Value::Array(values) => values.iter().map(label).collect::<Vec<_>>().join(", "),
                value => label(value),
            };
            Some(format!("{} → {}", question.text, if answer.is_empty() { "–" } else { &answer }))
        })
        .collect();
    (!lines.is_empty()).then(|| ToolCall {
        kind: ToolKind::Notice,
        title: "Answered".into(),
        detail: lines.join("\n"),
        icon: "message-circle",
        status: "completed".into(),
        ..ToolCall::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn projection(status: &str, capability: &str) -> Value {
        json!({
            "runtimeRequests": [
                { "id": "a", "kind": "command", "status": "pending", "responseCapability": { "type": "live" } },
                { "id": "q", "kind": "user_input", "status": status, "responseCapability": { "type": capability },
                  "answers": { "day": "b", "more": ["x", "y"] } },
            ],
            "turnItems": [{ "type": "user_input_request", "requestId": "q", "questions": [
                { "id": "day", "header": "Freier Tag", "question": "Womit?", "options": [
                    { "label": "Draußen", "description": "Wandern", "value": "b" },
                    { "label": "Zuhause", "description": "Zuhause" },
                ] },
                { "id": "more", "header": "Mehr", "question": "Was noch?", "multiSelect": true, "options": [
                    { "label": "x", "description": "x" }, { "label": "y", "description": "y" },
                ] },
            ] }],
        })
    }

    #[test]
    fn an_open_request_becomes_answers_by_question() {
        let pending = of_projection(&projection("pending", "live")).unwrap();
        assert!(pending.answerable && !pending.dismissible);
        let [day, more] = &pending.questions[..] else { panic!("two questions") };
        assert_eq!((day.options[0].value.as_str(), day.options[1].value.as_str()), ("b", "Zuhause"));
        assert!(day.options[1].description.is_empty());

        let mut drafts = HashMap::new();
        assert_eq!(pending.answers(&drafts), None);
        let mut draft = Draft::default();
        day.toggle(&mut draft, "Zuhause");
        day.toggle(&mut draft, "b");
        assert!(day.is_selected(&draft, &day.options[0]));
        drafts.insert("day".to_owned(), draft);
        // Nothing checked is an answer where several may be picked.
        assert_eq!(pending.answers(&drafts), Some(json!({ "day": "b", "more": [] })));
        let mut draft = Draft::default();
        for value in ["y", "x", "y"] {
            more.toggle(&mut draft, value);
        }
        drafts.insert("more".to_owned(), draft);
        drafts.insert("day".to_owned(), Draft { custom: " Kochen ".into(), selected: vec!["b".into()] });
        assert_eq!(pending.answers(&drafts), Some(json!({ "day": "Kochen", "more": ["x"] })));
    }

    #[test]
    fn a_required_number_of_choices_needs_choices() {
        let question = Question {
            multi_select: true,
            min_selections: Some(2),
            required: Some(true),
            allow_custom: true,
            ..Question::default()
        };
        let draft = |selected: &[&str], custom: &str| Draft {
            selected: selected.iter().map(|value| (*value).to_owned()).collect(),
            custom: custom.into(),
        };
        assert_eq!(question.answer(&draft(&[], "text")), None);
        assert_eq!(question.answer(&draft(&["a"], "")), None);
        assert_eq!(question.answer(&draft(&["a", "b"], "")), Some(json!(["a", "b"])));
        let optional = Question { required: Some(false), ..Question::default() };
        assert_eq!(optional.answer(&Draft::default()), Some(json!("")));
        assert!(optional.can_advance(&Draft::default()));
    }

    #[test]
    fn what_cannot_be_answered_and_what_was() {
        assert!(!of_projection(&projection("pending", "not_resumable")).unwrap().answerable);
        assert!(of_projection(&projection("pending", "message")).unwrap().dismissible);
        let done = projection("resolved", "live");
        assert!(of_projection(&done).is_none());
        let step = answered(&done["turnItems"][0], &done).unwrap();
        assert_eq!(step.detail, "Womit? → Draußen\nWas noch? → x, y");
        let open = projection("pending", "live");
        assert!(answered(&open["turnItems"][0], &open).is_none());
    }
}
