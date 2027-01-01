//! Composer prompts shared with the computer through the server's `composerDrafts` store: a
//! prompt started on the desktop shows here, can be finished and sent here, and what is typed
//! here shows on the desktop. Polled, so a change takes about two seconds to cross. What the
//! server has not confirmed yet is kept in a file, so no prompt is lost without a connection.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use t5_client::Command;

use super::attach::Attachment;
use super::{App, Screen};

const LIST_KEY: &str = "drafts:list";
const SET_KEY: &str = "drafts:set";
const POLL: Duration = Duration::from_secs(2);
const PUSH_DELAY: Duration = Duration::from_millis(600);
/// Prompts the server has not confirmed: key to `composerDrafts.set` payload.
const UNSAVED_FILE: &str = "drafts.json";
/// New-thread prompts written here. Not `draft:`, whose keys a desktop clears when it has no such
/// draft of its own.
const PHONE_KEY: &str = "phone:";

fn starts_thread(key: &str) -> bool {
    key.starts_with("draft:") || key.starts_with(PHONE_KEY)
}

/// One prompt as the server holds it.
#[derive(Clone, Debug, Default)]
pub(super) struct RemoteDraft {
    pub key: String,
    pub project_id: String,
    pub thread_id: String,
    pub text: String,
    /// Uploaded files: `{type, id, name, mimeType, sizeBytes}` each.
    pub attachments: Vec<Value>,
    pub cleared: bool,
    pub revision: f64,
    pub updated_at: f64,
    pub model_selection: Option<Value>,
    pub runtime_mode: Option<String>,
    pub interaction_mode: Option<String>,
}

impl RemoteDraft {
    fn parse(value: &Value) -> Option<Self> {
        let text = |key: &str| value[key].as_str().map(str::to_owned);
        Some(Self {
            key: text("key")?,
            project_id: text("projectId").unwrap_or_default(),
            thread_id: text("threadId").unwrap_or_default(),
            text: text("text").unwrap_or_default(),
            attachments: value["attachments"].as_array().cloned().unwrap_or_default(),
            cleared: value["cleared"] == true,
            revision: value["revision"].as_f64().unwrap_or(0.0),
            updated_at: value["updatedAt"].as_f64().unwrap_or(0.0),
            model_selection: value
                .get("modelSelection")
                .filter(|selection| selection.is_object())
                .cloned(),
            runtime_mode: text("runtimeMode"),
            interaction_mode: text("interactionMode"),
        })
    }

    /// Something left to send.
    pub fn is_open(&self) -> bool {
        !self.cleared && (!self.text.trim().is_empty() || !self.attachments.is_empty())
    }
}

pub(super) struct DraftSync {
    /// The server's prompts, with the unconfirmed ones of this phone over them.
    pub remote: HashMap<String, RemoteDraft>,
    unsaved: HashMap<String, Value>,
    /// The projects of new-thread prompts begun here.
    projects: HashMap<String, String>,
    /// The model and modes last sent for `key`, of a new thread.
    synced_setup: Value,
    /// The key the composer writes to: `thread:<id>`, `draft:<id>` or `phone:<id>`.
    pub key: Option<String>,
    /// The text and revision last agreed with the server for `key`.
    synced: (String, f64),
    /// The ids of the files last agreed with the server for `key`.
    synced_files: Vec<String>,
    last_poll: Option<Instant>,
    last_edit: Instant,
    listing: bool,
}

impl Default for DraftSync {
    fn default() -> Self {
        Self {
            remote: HashMap::new(),
            unsaved: HashMap::new(),
            projects: HashMap::new(),
            synced_setup: Value::Null,
            key: None,
            synced: (String::new(), 0.0),
            synced_files: Vec::new(),
            last_poll: None,
            last_edit: Instant::now(),
            listing: false,
        }
    }
}

impl DraftSync {
    /// New-thread drafts not sent yet, newest first.
    pub fn open_new_thread_drafts(&self) -> Vec<RemoteDraft> {
        let mut drafts: Vec<RemoteDraft> = self
            .remote
            .values()
            .filter(|draft| starts_thread(&draft.key) && draft.is_open())
            .cloned()
            .collect();
        drafts.sort_by(|a, b| b.updated_at.total_cmp(&a.updated_at));
        drafts
    }

    /// Lays the prompt of an unconfirmed `payload` over what the server sent.
    fn overlay(&mut self, payload: &Value) {
        let Some(ours) = RemoteDraft::parse(payload) else {
            return;
        };
        let draft = self.remote.entry(ours.key.clone()).or_default();
        let revision = draft.revision;
        let files = if payload["attachments"].is_array() {
            ours.attachments.clone()
        } else {
            std::mem::take(&mut draft.attachments)
        };
        *draft = RemoteDraft { attachments: files, revision, ..ours };
    }

    fn overlay_all(&mut self) {
        for payload in self.unsaved.values().cloned().collect::<Vec<_>>() {
            self.overlay(&payload);
        }
    }

    /// Whether a thread has a prompt waiting in some composer.
    pub fn thread_has_prompt(&self, thread_id: &str) -> bool {
        self.remote
            .get(&format!("thread:{thread_id}"))
            .is_some_and(RemoteDraft::is_open)
    }
}

fn ids(attachments: &[Value]) -> Vec<String> {
    attachments
        .iter()
        .filter_map(|attachment| attachment["id"].as_str().map(str::to_owned))
        .collect()
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64)
}

impl App {
    /// Prompts an earlier run of the app could not hand over.
    pub(super) fn load_drafts(&mut self) {
        self.drafts.unsaved = std::fs::read(self.data_dir.join(UNSAVED_FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        self.drafts.overlay_all();
    }

    fn store_unsaved(&self) {
        let path = self.data_dir.join(UNSAVED_FILE);
        if self.drafts.unsaved.is_empty() {
            let _ = std::fs::remove_file(path);
        } else if let Ok(text) = serde_json::to_vec(&self.drafts.unsaved) {
            // Whole or not at all: Android may end the app at any moment.
            let part = path.with_extension("part");
            if std::fs::write(&part, text).is_ok() {
                let _ = std::fs::rename(part, path);
            }
        }
    }

    /// A new connection: the old one may have taken prompts and answers with it.
    pub(super) fn drafts_reconnected(&mut self) {
        self.drafts.listing = false;
        self.drafts.last_poll = None;
        for payload in self.drafts.unsaved.values() {
            self.send_draft(payload.clone());
        }
    }

    /// Signed out: the prompts belong to that computer.
    pub(super) fn forget_drafts(&mut self) {
        self.drafts = DraftSync::default();
        self.store_unsaved();
    }

    /// A key for the prompt of a new thread in `project_id`.
    pub(super) fn new_draft_key(&mut self, project_id: &str) -> String {
        let key = format!("{PHONE_KEY}{}", t5_client::uuid());
        self.drafts.projects.insert(key.clone(), project_id.to_owned());
        key
    }

    /// What a new thread's prompt is kept with; null for a thread that exists.
    fn draft_setup(&self, key: &str) -> Value {
        if !starts_thread(key) || self.draft_project.is_none() {
            return Value::Null;
        }
        json!({
            "modelSelection": self.new_thread.model,
            "runtimeMode": self.new_thread.runtime_mode,
            "interactionMode": self.new_thread.interaction_mode,
        })
    }

    /// The composer now writes to `key`: it shows the prompt the server holds for it.
    pub(super) fn bind_composer(&mut self, key: Option<String>) {
        self.flush_draft();
        self.park_attachments();
        self.caret = 0;
        self.follow_caret = true;
        self.drafts.key = key.clone();
        let remote = key.and_then(|key| self.drafts.remote.get(&key).cloned());
        let files = remote
            .as_ref()
            .filter(|draft| !draft.cleared)
            .map(|draft| draft.attachments.clone())
            .unwrap_or_default();
        self.drafts.synced_files = ids(&files);
        self.unpark_attachments();
        self.apply_files(&files);
        match remote {
            Some(draft) if !draft.cleared => {
                self.composer = draft.text.clone();
                self.drafts.synced = (draft.text, draft.revision);
            }
            Some(draft) => {
                self.composer.clear();
                self.drafts.synced = (String::new(), draft.revision);
            }
            None => {
                self.composer.clear();
                self.drafts.synced = (String::new(), 0.0);
            }
        }
        let setup = self.drafts.key.as_ref().map(|key| self.draft_setup(key));
        self.drafts.synced_setup = setup.unwrap_or_default();
    }

    /// The composer's text changed by typing.
    pub(super) fn composer_edited(&mut self) {
        self.drafts.last_edit = Instant::now();
        self.follow_caret = true;
        self.address_edited();
    }

    /// Polls the server and pushes typed text; called every frame tick.
    pub(super) fn tick_drafts(&mut self) {
        if self.commands.is_none() || self.session.is_none() {
            return;
        }
        let watching = matches!(self.screen, Screen::Threads | Screen::Chat) && !self.plain.open;
        let due = self
            .drafts
            .last_poll
            .is_none_or(|at| at.elapsed() >= POLL);
        if watching && due && !self.drafts.listing {
            self.drafts.last_poll = Some(Instant::now());
            self.drafts.listing = true;
            self.send(Command::Call {
                key: LIST_KEY.into(),
                tag: "composerDrafts.list".into(),
                payload: json!({}),
            });
        }
        if self.drafts.key.is_some()
            && self.draft_changed()
            && self.drafts.last_edit.elapsed() >= PUSH_DELAY
        {
            self.flush_draft();
        }
    }

    /// Sends the composer's text now when it differs from what the server holds.
    pub(super) fn flush_draft(&mut self) {
        let Some(key) = self.drafts.key.clone() else {
            return;
        };
        if !self.draft_changed() {
            return;
        }
        let text = self.composer.clone();
        let files = self.attachments.ready();
        let changed = ids(&files) != self.drafts.synced_files;
        self.drafts.synced_setup = self.draft_setup(&key);
        self.drafts.synced.0 = text.clone();
        self.drafts.synced_files = ids(&files);
        self.push_draft(&key, &text, changed.then_some(files), false);
    }

    fn draft_changed(&self) -> bool {
        let files = ids(&self.attachments.ready());
        let filled = !self.composer.trim().is_empty() || !files.is_empty();
        let setup = |key: &String| self.draft_setup(key) != self.drafts.synced_setup;
        self.composer != self.drafts.synced.0
            || files != self.drafts.synced_files
            || filled && self.drafts.key.as_ref().is_some_and(setup)
    }

    /// A file finished uploading after its prompt was left: the prompt gets it all the same.
    pub(super) fn add_file_to_draft(&mut self, key: &str, file: Value) {
        let mut draft = self.drafts.remote.get(key).cloned().unwrap_or_default();
        draft.attachments.push(file);
        let (text, files) = (draft.text, draft.attachments);
        self.push_draft(key, &text, Some(files), false);
    }

    /// Makes the composer's uploaded files those of the server's draft.
    fn apply_files(&mut self, files: &[Value]) {
        let wanted = ids(files);
        self.attachments
            .items
            .retain(|item| item.id.as_ref().is_none_or(|id| wanted.contains(id)));
        for file in files {
            let known = self.attachments.items.iter().any(|item| item.id.as_deref() == file["id"].as_str());
            if !known && let Some(item) = Attachment::from_draft(file, self.attachments.number()) {
                self.attachments.items.push(item);
            }
        }
    }

    /// The composer's prompt was sent: every client drops it.
    pub(super) fn clear_draft(&mut self) {
        if let Some(key) = self.drafts.key.clone() {
            self.drafts.synced.0 = String::new();
            self.drafts.synced_files.clear();
            self.push_draft(&key, "", Some(Vec::new()), starts_thread(&key));
            if starts_thread(&key) {
                // Typed from here on belongs to the thread that is being made.
                self.drafts.key = None;
            }
        }
    }

    /// `files` only when they changed: left out, the server keeps the ones it has.
    fn push_draft(&mut self, key: &str, text: &str, files: Option<Vec<Value>>, cleared: bool) {
        let remote = self.drafts.remote.get(key).cloned().unwrap_or_default();
        let thread_id = key
            .split_once(':')
            .map_or(String::new(), |(_, id)| id.to_owned());
        let mut payload = json!({
            "key": key,
            "projectId": match self.drafts.projects.get(key) {
                Some(project) => project,
                None => &remote.project_id,
            },
            "threadId": if remote.thread_id.is_empty() { thread_id } else { remote.thread_id },
            "text": text,
            "updatedAt": now_millis(),
        });
        let setup = if self.drafts.key.as_deref() == Some(key) {
            self.draft_setup(key)
        } else {
            json!({
                "modelSelection": remote.model_selection,
                "runtimeMode": remote.runtime_mode,
                "interactionMode": remote.interaction_mode,
            })
        };
        for (name, value) in setup.as_object().into_iter().flatten().filter(|(_, value)| !value.is_null()) {
            payload[name.as_str()] = value.clone();
        }
        if let Some(files) = files {
            payload["attachments"] = Value::Array(files);
        }
        if cleared {
            payload["cleared"] = json!(true);
        }
        // Files the server was not told about yet must not get lost with the older payload.
        if payload["attachments"].is_null()
            && let Some(files) = self.drafts.unsaved.get(key).and_then(|before| before.get("attachments"))
        {
            payload["attachments"] = files.clone();
        }
        self.drafts.overlay(&payload);
        self.drafts.unsaved.insert(key.to_owned(), payload.clone());
        self.store_unsaved();
        self.send_draft(payload);
    }

    fn send_draft(&self, payload: Value) {
        self.send(Command::Call {
            key: SET_KEY.into(),
            tag: "composerDrafts.set".into(),
            payload,
        });
    }

    /// Answers of `composerDrafts.*`; false for other keys.
    pub(super) fn drafts_reply(&mut self, key: &str, result: &Result<Value, String>) -> bool {
        match key {
            LIST_KEY => {
                self.drafts.listing = false;
                if let Ok(value) = result {
                    let drafts: Vec<RemoteDraft> = value["drafts"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(RemoteDraft::parse)
                        .collect();
                    self.drafts.remote = drafts
                        .into_iter()
                        .map(|draft| (draft.key.clone(), draft))
                        .collect();
                    self.drafts.overlay_all();
                    self.apply_remote_draft();
                }
                true
            }
            SET_KEY => {
                if let Ok(value) = result
                    && let Some(draft) = RemoteDraft::parse(&value["draft"])
                {
                    if self.drafts.key.as_deref() == Some(draft.key.as_str())
                        && draft.text == self.drafts.synced.0
                        && ids(&draft.attachments) == self.drafts.synced_files
                    {
                        self.drafts.synced.1 = draft.revision;
                    }
                    let confirmed = self.drafts.unsaved.get(&draft.key).is_some_and(|sent| {
                        sent["text"] == draft.text.as_str()
                            && (sent["cleared"] == true) == draft.cleared
                            && sent["attachments"].as_array().is_none_or(|files| ids(files) == ids(&draft.attachments))
                    });
                    if confirmed {
                        self.drafts.unsaved.remove(&draft.key);
                        self.store_unsaved();
                    }
                    self.drafts.remote.insert(draft.key.clone(), draft);
                    self.drafts.overlay_all();
                }
                true
            }
            _ => false,
        }
    }

    /// A newer prompt for the composer's key, typed elsewhere, replaces the composer's text
    /// unless something was typed here since the last sync.
    fn apply_remote_draft(&mut self) {
        let Some(key) = self.drafts.key.clone() else {
            return;
        };
        let Some(remote) = self.drafts.remote.get(&key).cloned() else {
            return;
        };
        if remote.revision <= self.drafts.synced.1 {
            return;
        }
        let typed_here = self.composer != self.drafts.synced.0;
        let files_here = ids(&self.attachments.ready()) != self.drafts.synced_files;
        let files = if remote.cleared { Vec::new() } else { remote.attachments };
        self.drafts.synced_files = ids(&files);
        if !files_here {
            self.apply_files(&files);
            self.dirty = true;
        }
        let text = if remote.cleared { String::new() } else { remote.text };
        self.drafts.synced = (text.clone(), remote.revision);
        if !typed_here && self.composer != text {
            self.composer = text;
            self.dirty = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ui::Action;

    fn app(name: &str) -> App {
        let dir = std::env::temp_dir().join(name);
        std::fs::create_dir_all(&dir).unwrap();
        let _ = std::fs::remove_file(dir.join(UNSAVED_FILE));
        let mut app = App::new(dir, 1.0, true);
        app.demo("chat");
        app.drafts.remote.clear();
        app
    }

    fn leave(app: &mut App) {
        while app.screen == Screen::Chat {
            assert!(app.back());
        }
    }

    /// Writes a prompt for a new thread and leaves it at once.
    fn written(app: &mut App) -> RemoteDraft {
        let project = app.shell.projects[0].id.clone();
        app.act(Action::NewThread(project.clone()));
        app.composer = "Later".into();
        app.new_thread.interaction_mode = "plan".into();
        leave(app);
        let drafts = app.drafts.open_new_thread_drafts();
        assert_eq!(drafts.len(), 1);
        assert_eq!((drafts[0].project_id.as_str(), drafts[0].text.as_str()), (project.as_str(), "Later"));
        drafts[0].clone()
    }

    #[test]
    fn a_new_threads_prompt_outlives_leaving_and_a_restart() {
        let mut app = app("t5-android-draft-new");
        app.act(Action::NewThread(app.shell.projects[0].id.clone()));
        leave(&mut app);
        assert!(app.drafts.open_new_thread_drafts().is_empty(), "nothing written, nothing kept");
        let draft = written(&mut app);

        // The app ends without a connection; the server's list does not know the prompt.
        let mut app = App::new(app.data_dir.clone(), 1.0, true);
        app.drafts_reply(LIST_KEY, &Ok(json!({ "drafts": [] })));
        app.act(Action::OpenDraft(draft.key.clone()));
        assert_eq!(app.composer, "Later");
        assert_eq!(app.new_thread.interaction_mode, "plan");
        assert_eq!(app.draft_project.as_deref(), Some(draft.project_id.as_str()));
        assert!(app.drafts.open_new_thread_drafts().len() == 1);

        // Once the server has it, the phone's own copy goes.
        let payload = app.drafts.unsaved[&draft.key].clone();
        app.drafts_reply(SET_KEY, &Ok(json!({ "draft": payload })));
        assert!(app.drafts.unsaved.is_empty() && !app.data_dir.join(UNSAVED_FILE).exists());
        assert_eq!(app.drafts.open_new_thread_drafts().len(), 1);

        app.clear_draft();
        assert!(app.drafts.open_new_thread_drafts().is_empty());
    }

    #[test]
    fn a_threads_prompt_is_there_again_and_a_late_list_does_not_undo_it() {
        let mut app = app("t5-android-draft-thread");
        let ids: Vec<String> = app.shell.threads.iter().take(2).map(|thread| thread.id.clone()).collect();
        app.act(Action::OpenThread(ids[0].clone()));
        app.composer = "Half a".into();
        // Straight to another thread, as from the list beside the chat.
        app.act(Action::OpenThread(ids[1].clone()));
        assert_eq!(app.composer, "");
        let old = json!({ "key": format!("thread:{}", ids[0]), "text": "", "revision": 3 });
        app.drafts_reply(LIST_KEY, &Ok(json!({ "drafts": [old] })));
        app.act(Action::OpenThread(ids[0].clone()));
        assert_eq!(app.composer, "Half a");
        app.composer = "Half a sentence".into();
        app.set_shown(true);
        app.set_shown(false);
        assert_eq!(app.drafts.unsaved[&format!("thread:{}", ids[0])]["text"], "Half a sentence");
    }
}
