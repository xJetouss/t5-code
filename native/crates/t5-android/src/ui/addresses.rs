//! The computer's addresses in Settings: a list in order of preference, the ones the computer
//! says it has, and a field for another. The connection uses the highest that answers.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use t5_client::Session;
use t5_client::addresses::{self, Addresses, OTHER_COMPUTER};
use tiny_skia::{Pixmap, Rect};

use super::{Action, App, Background, Focus, Request, circle, fill_rect, icons, round_rect, stroke_round_rect};
use crate::i18n::t;
use crate::text::Weight;

const FILE: &str = "addresses.txt";
const ROW_DP: f32 = 56.0;
const HINT: &str = "If one can't be reached, the app takes the next. The top one comes first.";

/// What the last look at an address found.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Reach {
    Checking,
    Answers,
    Silent,
    /// Another computer answers there.
    Stranger,
}

#[derive(Default)]
pub(super) struct AddressState {
    /// Shared with the connection's thread, which reads it on every try.
    pub list: Arc<Mutex<Addresses>>,
    pub input: String,
    error: Option<&'static str>,
    pub reach: HashMap<String, Reach>,
}

/// The saved addresses, for the connection and for `T5Watch`.
pub(crate) fn load(data_dir: &Path) -> Addresses {
    std::fs::read_to_string(data_dir.join(FILE))
        .map(|text| Addresses::from_text(&text))
        .unwrap_or_default()
}

impl AddressState {
    pub fn lock(&self) -> MutexGuard<'_, Addresses> {
        self.list.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl App {
    fn addresses_file(&self) -> PathBuf {
        self.data_dir.join(FILE)
    }

    fn save_addresses(&self) {
        let text = self.addresses.lock().to_text();
        let _ = std::fs::write(self.addresses_file(), text);
    }

    /// The addresses for a session read at the start; older versions saved only the one.
    pub(super) fn load_addresses(&mut self, session: &Session) {
        let mut saved = load(&self.data_dir);
        if saved.list.is_empty() {
            saved.list.push(session.origin.clone());
        }
        *self.addresses.lock() = saved;
    }

    /// Paired at `origin` with the computer `id`: the same one keeps its other addresses.
    pub(super) fn paired_addresses(&mut self, origin: &str, id: Option<String>) {
        let mut saved = load(&self.data_dir);
        if id.is_none() || saved.environment_id != id {
            saved = Addresses { environment_id: id, list: Vec::new() };
        }
        if !saved.list.iter().any(|known| known == origin) {
            saved.list.insert(0, origin.to_owned());
        }
        *self.addresses.lock() = saved;
        self.save_addresses();
    }

    pub(super) fn forget_addresses(&mut self) {
        *self.addresses.lock() = Addresses::default();
        self.addresses.reach.clear();
        let _ = std::fs::remove_file(self.addresses_file());
    }

    /// The signed-in connection said which computer it is.
    pub(super) fn know_computer(&mut self, id: &str) {
        if id.is_empty() || self.addresses.lock().environment_id.as_deref() == Some(id) {
            return;
        }
        self.addresses.lock().environment_id = Some(id.to_owned());
        self.save_addresses();
    }

    /// The connection goes over `session.origin` now.
    pub(super) fn reached(&mut self, session: Session) {
        // Not from the connection of a computer that was signed out meanwhile.
        if self.session.as_ref().is_none_or(|current| current.cookie != session.cookie) {
            return;
        }
        if self.session.as_ref() != Some(&session) {
            let _ = std::fs::write(self.session_file(), session.to_text());
        }
        self.session = Some(session);
    }

    /// Looks which addresses answer.
    pub(super) fn check_addresses(&mut self) {
        let list = self.addresses.lock().list.clone();
        for origin in list {
            self.check_address(origin);
        }
    }

    fn check_address(&mut self, origin: String) {
        let Some(session) = self.session.clone() else {
            return;
        };
        self.addresses.reach.insert(origin.clone(), Reach::Checking);
        let expected = self.addresses.lock().environment_id.clone();
        let sender = self.background.0.clone();
        std::thread::spawn(move || {
            let reach = match addresses::check(&session, &origin, expected.as_deref()) {
                Ok(()) => Reach::Answers,
                Err(reason) if reason == OTHER_COMPUTER => Reach::Stranger,
                Err(_) => Reach::Silent,
            };
            let _ = sender.send(Background::Address(origin, reach));
        });
    }

    /// Adds what the field holds.
    pub(super) fn add_typed_address(&mut self) {
        let like = self.session.as_ref().map(|session| session.origin.clone());
        match addresses::parse_address(&self.addresses.input, like.as_deref()) {
            Some(origin) => {
                self.addresses.input.clear();
                self.caret = 0;
                self.focus = Focus::None;
                self.requests.push(Request::HideKeyboard);
                self.add_address(origin);
            }
            None => self.addresses.error = Some("That is not an address. Examples: 192.168.1.20, 100.64.1.2:3773"),
        }
    }

    pub(super) fn add_address(&mut self, origin: String) {
        self.addresses.error = None;
        {
            let mut addresses = self.addresses.lock();
            if addresses.list.contains(&origin) {
                return;
            }
            addresses.list.push(origin.clone());
        }
        self.save_addresses();
        self.check_address(origin);
        self.reconnect_if_lost();
    }

    pub(super) fn remove_address(&mut self, origin: &str) {
        {
            let mut addresses = self.addresses.lock();
            if addresses.list.len() < 2 {
                return;
            }
            addresses.list.retain(|known| known != origin);
        }
        self.save_addresses();
        self.addresses.reach.remove(origin);
        if self.session.as_ref().is_some_and(|session| session.origin == origin) {
            self.reconnect();
        }
    }

    /// Moves an address one place up.
    pub(super) fn raise_address(&mut self, origin: &str) {
        {
            let mut addresses = self.addresses.lock();
            match addresses.list.iter().position(|known| known == origin) {
                Some(at) if at > 0 => addresses.list.swap(at, at - 1),
                _ => return,
            }
        }
        self.save_addresses();
    }

    /// Tries again at once instead of at the next turn, when there is no connection.
    fn reconnect_if_lost(&mut self) {
        if !self.online {
            self.reconnect();
        }
    }

    fn reconnect(&mut self) {
        if let Some(session) = self.session.clone() {
            self.unlink();
            self.link(session);
            self.status = t("Connecting …").into();
        }
    }

    /// Sample addresses for the preview screenshots.
    pub(super) fn demo_addresses(&mut self) {
        let (home, tailscale) = ("http://192.168.1.20:3773", "http://100.64.1.2:3773");
        self.session = Some(Session { origin: tailscale.into(), cookie: "a=b".into() });
        self.online = true;
        self.addresses.lock().list = vec![home.into(), tailscale.into()];
        self.addresses.reach = HashMap::from([(home.into(), Reach::Silent), (tailscale.into(), Reach::Answers)]);
    }

    pub(super) fn address_edited(&mut self) {
        self.addresses.error = None;
    }

    /// The section from `y`; returns the y below it.
    pub(super) fn draw_addresses(&mut self, pixmap: &mut Pixmap, margin: f32, y: f32) -> f32 {
        let dp = self.dp;
        let p = self.palette;
        let width = pixmap.width() as f32;
        let content = width - 2.0 * margin;
        let row = ROW_DP * dp;
        let list = self.addresses.lock().list.clone();
        let current = self.session.as_ref().filter(|_| self.online).map(|session| session.origin.clone());
        let offered: Vec<String> =
            self.tabs.server.addresses.iter().filter(|origin| !list.contains(origin)).cloned().collect();

        let mut y = self.section_heading(pixmap, t("Addresses of the computer"), margin, y);
        y = self.paragraph(pixmap, t(HINT), margin + 4.0 * dp, y - 4.0 * dp, content - 8.0 * dp, 13.0 * dp, p.muted_foreground);
        y += 8.0 * dp;

        let rows = list.len() + offered.len();
        if rows > 0 {
            let card = Rect::from_xywh(margin, y, content, rows as f32 * row).unwrap();
            round_rect(pixmap, card, t5_theme::RADIUS_PX * dp, p.card);
            stroke_round_rect(pixmap, card, t5_theme::RADIUS_PX * dp, p.border, dp);
        }
        let button = 44.0 * dp;
        for (index, origin) in list.iter().chain(&offered).enumerate() {
            let top = y + index as f32 * row;
            let cy = top + row / 2.0;
            let saved = index < list.len();
            if index > 0 {
                fill_rect(pixmap, margin + 14.0 * dp, top, content - 28.0 * dp, dp, p.border);
            }
            let connected = current.as_ref() == Some(origin);
            let (state, tone) = match self.addresses.reach.get(origin) {
                _ if !saved => ("Found on the computer", p.muted_foreground),
                _ if connected => ("Connected", p.success),
                Some(Reach::Checking) => ("Checking …", p.muted_foreground),
                Some(Reach::Answers) => ("Reachable", p.success),
                Some(Reach::Silent) => ("Not reachable now", p.muted_foreground),
                Some(Reach::Stranger) => ("Another computer", p.destructive),
                None => ("", p.muted_foreground),
            };
            let mut detail = t(state).to_owned();
            if addresses::is_tailscale(origin) {
                detail = if detail.is_empty() { "Tailscale".into() } else { format!("Tailscale · {detail}") };
            }
            if saved {
                circle(pixmap, margin + 20.0 * dp, cy, 4.0 * dp, if state.is_empty() { p.border } else { tone });
            }
            let left = margin + 36.0 * dp;
            let mut right = width - margin - 4.0 * dp;
            let mut icon = |app: &mut Self, pixmap: &mut Pixmap, action: Action, draw: &dyn Fn(&mut Pixmap, f32)| {
                right -= button;
                draw(pixmap, right + button / 2.0);
                app.hits.push((Rect::from_xywh(right, top, button, row).unwrap(), action));
            };
            if !saved {
                icon(self, pixmap, Action::AddAddress(origin.clone()), &|pixmap, x| {
                    icons::plus(pixmap, x, cy, dp, p.foreground);
                });
            } else if list.len() > 1 {
                icon(self, pixmap, Action::RemoveAddress(origin.clone()), &|pixmap, x| {
                    icons::cross(pixmap, x, cy, dp, p.muted_foreground);
                });
                if index > 0 {
                    icon(self, pixmap, Action::RaiseAddress(origin.clone()), &|pixmap, x| {
                        icons::arrow_up(pixmap, x, cy, dp, p.foreground);
                    });
                }
            }
            let shown = origin.strip_prefix("http://").unwrap_or(origin);
            let shown = self.fonts.ellipsize(shown, 15.0 * dp, Weight::Regular, right - left);
            let lift = if detail.is_empty() { 5.0 * dp } else { -4.0 * dp };
            self.fonts.draw(pixmap, &shown, left, cy + lift, 15.0 * dp, Weight::Regular, p.card_foreground);
            let detail = self.fonts.ellipsize(&detail, 12.0 * dp, Weight::Regular, right - left);
            self.fonts.draw(pixmap, &detail, left, cy + 14.0 * dp, 12.0 * dp, Weight::Regular, p.muted_foreground);
        }
        y += rows as f32 * row + 12.0 * dp;

        let add = 116.0 * dp;
        let field = Rect::from_xywh(margin, y, content - add - 8.0 * dp, 48.0 * dp).unwrap();
        let input = self.addresses.input.clone();
        self.text_field(pixmap, field, &input, t("IP or name"), Focus::AddressField, Action::FocusAddressField);
        self.button(pixmap, width - margin - add, y, add, t("Add"), false, Action::AddTypedAddress);
        y += 48.0 * dp;
        if let Some(error) = self.addresses.error {
            y = self.paragraph(pixmap, t(error), margin + 4.0 * dp, y + 8.0 * dp, content - 8.0 * dp, 13.0 * dp, p.destructive);
        }
        y + 16.0 * dp
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ui::{Insets, Screen};
    use t5_client::Command;

    const HOME: &str = "http://127.0.0.1:9";
    const TAILSCALE: &str = "http://100.64.1.2:9";

    fn paired(name: &str) -> App {
        let dir = std::env::temp_dir().join(name);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut app = App::new(dir, 1.0, true);
        app.session = Some(Session { origin: HOME.into(), cookie: "a=b".into() });
        app.paired_addresses(HOME, Some("mine".into()));
        app.screen = Screen::Settings;
        app.online = true;
        app
    }

    #[test]
    fn typed_addresses_are_kept_sorted_and_removed() {
        let mut app = paired("t5-android-addresses");
        app.act(Action::FocusAddressField);
        app.set_focused_text("nonsense!");
        app.keyboard_action();
        assert!(app.addresses.error.is_some());
        app.set_focused_text("100.64.1.2");
        assert!(app.addresses.error.is_none(), "typing on clears the error");
        app.keyboard_action();
        assert_eq!((app.focus, app.addresses.input.as_str()), (Focus::None, ""));
        assert_eq!(load(&app.data_dir).list, [HOME, TAILSCALE]);
        app.act(Action::RaiseAddress(TAILSCALE.into()));
        assert_eq!(load(&app.data_dir).list, [TAILSCALE, HOME]);
        app.act(Action::RemoveAddress(HOME.into()));
        app.act(Action::RemoveAddress(TAILSCALE.into()));
        assert_eq!(load(&app.data_dir).list, [TAILSCALE], "the last one stays");
    }

    #[test]
    fn pairing_the_same_computer_again_keeps_its_addresses() {
        let mut app = paired("t5-android-addresses-pair");
        app.add_address(TAILSCALE.into());
        app.paired_addresses(TAILSCALE, Some("mine".into()));
        assert_eq!(load(&app.data_dir).list, [HOME, TAILSCALE]);
        app.paired_addresses("http://10.0.0.7:9", Some("another".into()));
        assert_eq!(load(&app.data_dir).list, ["http://10.0.0.7:9"]);
        app.act(Action::SignOut);
        assert_eq!(load(&app.data_dir), Addresses::default());
    }

    #[test]
    fn the_address_in_use_is_kept_but_not_one_of_an_old_connection() {
        let mut app = paired("t5-android-addresses-reached");
        app.reached(Session { origin: TAILSCALE.into(), cookie: "old=1".into() });
        assert_eq!(app.session.as_ref().unwrap().origin, HOME);
        app.reached(Session { origin: TAILSCALE.into(), cookie: "a=b".into() });
        assert_eq!(app.session.as_ref().unwrap().origin, TAILSCALE);
        let saved = std::fs::read_to_string(app.session_file()).unwrap();
        assert_eq!(Session::from_text(&saved), app.session);
    }

    #[test]
    fn removing_the_address_in_use_connects_again() {
        let mut app = paired("t5-android-addresses-remove");
        app.add_address(TAILSCALE.into());
        let (sender, commands) = std::sync::mpsc::channel();
        app.commands = Some(sender);
        app.act(Action::RemoveAddress(HOME.into()));
        assert!(matches!(commands.try_iter().last(), Some(Command::Disconnect)));
        assert!(app.commands.is_some());
    }

    #[test]
    fn a_tap_adds_an_address_the_computer_names() {
        let mut app = paired("t5-android-addresses-tap");
        app.tabs.server.addresses = vec![HOME.into(), TAILSCALE.into()];
        let mut pixmap = Pixmap::new(400, 900).unwrap();
        app.draw(&mut pixmap, Insets { top: 0.0, bottom: 0.0 });
        let add = app.hits.iter().find(|(_, action)| matches!(action, Action::AddAddress(_))).unwrap().0;
        app.touch_down(add.left() + 5.0, add.top() + 5.0);
        app.touch_up(add.left() + 5.0, add.top() + 5.0);
        assert_eq!(load(&app.data_dir).list, [HOME, TAILSCALE]);
    }
}
