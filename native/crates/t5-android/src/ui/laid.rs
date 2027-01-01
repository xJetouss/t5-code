//! Laid-out messages, kept from frame to frame: breaking a long chat into lines takes far longer
//! than drawing what shows of it, and scrolling changes none of it.

use std::collections::HashMap;
use std::rc::Rc;

use t5_client::ChatMessage;
use t5_theme::Palette;

use super::{App, LaidBlock};
use crate::i18n::Language;

/// All that lines depend on besides their message.
#[derive(PartialEq)]
struct Setting {
    palette: Palette,
    width: f32,
    dp: f32,
    language: Language,
    plain: bool,
    /// Pictures take their room once their size is known.
    pictures: u64,
}

struct Entry {
    message: ChatMessage,
    blocks: Rc<Vec<LaidBlock>>,
    /// The last frame that showed it.
    frame: u64,
}

#[derive(Default)]
pub(super) struct LaidMessages {
    setting: Option<Setting>,
    frame: u64,
    /// How many messages this frame asked for.
    asked: usize,
    by_id: HashMap<String, Entry>,
}

impl LaidMessages {
    /// Drops the messages this frame did not show (folded, or of another chat).
    pub fn finish(&mut self) {
        if self.by_id.len() > self.asked {
            self.by_id.retain(|_, entry| entry.frame == self.frame);
        }
    }
}

impl App {
    /// Before a frame's [`App::laid_message`] calls.
    pub(super) fn start_laying(&mut self, width: f32) {
        let setting = Setting {
            palette: self.palette,
            width,
            dp: self.dp,
            language: Language::current(),
            plain: self.plain.open,
            pictures: self.pictures.version(),
        };
        self.laid.frame += 1;
        self.laid.asked = 0;
        if self.laid.setting.as_ref() != Some(&setting) {
            self.laid.by_id.clear();
            self.laid.setting = Some(setting);
        }
    }

    pub(super) fn laid_message(
        &mut self,
        message: &ChatMessage,
        content_width: f32,
        size: f32,
        line_height: f32,
    ) -> Rc<Vec<LaidBlock>> {
        let frame = self.laid.frame;
        self.laid.asked += 1;
        if let Some(entry) = self.laid.by_id.get_mut(&message.id)
            && entry.message == *message
        {
            entry.frame = frame;
            return entry.blocks.clone();
        }
        let mut blocks = Vec::new();
        self.lay_message(message, content_width, size, line_height, &mut blocks);
        let blocks = Rc::new(blocks);
        let entry = Entry { message: message.clone(), blocks: blocks.clone(), frame };
        self.laid.by_id.insert(message.id.clone(), entry);
        blocks
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ui::Insets;
    use tiny_skia::Pixmap;

    fn blocks(app: &App, id: &str) -> *const Vec<LaidBlock> {
        Rc::as_ptr(&app.laid.by_id[id].blocks)
    }

    #[test]
    fn scrolling_lays_nothing_out_again_and_a_change_only_its_message() {
        let mut app = App::new(std::env::temp_dir().join("t5-android-laid"), 1.0, true);
        app.demo("chat");
        let mut pixmap = Pixmap::new(411, 800).unwrap();
        app.draw(&mut pixmap, Insets::default());
        let (first, answer) = (blocks(&app, "m1"), blocks(&app, "m4"));
        app.chat_scroll.stick_to_bottom = false;
        app.chat_scroll.offset = 0.0;
        app.draw(&mut pixmap, Insets::default());
        assert_eq!((blocks(&app, "m1"), blocks(&app, "m4")), (first, answer));

        // Same length: the change must show all the same.
        let last = app.chat.as_mut().unwrap().messages.last_mut().unwrap();
        last.text = last.text.replace("Phone", "Watch");
        app.draw(&mut pixmap, Insets::default());
        assert_eq!(blocks(&app, "m1"), first);
        let shown = |app: &App| app.laid.by_id["m4"].blocks.iter().any(|(laid, ..)| {
            matches!(laid, super::super::Laid::Answer(pieces) if pieces.iter().flat_map(|piece| piece.all_runs()).any(|run| run.text.contains("Watch")))
        });
        assert!(shown(&app));

        // A message that is gone leaves the cache.
        app.chat.as_mut().unwrap().messages.pop();
        app.draw(&mut pixmap, Insets::default());
        assert!(!app.laid.by_id.contains_key("m4") && blocks(&app, "m1") == first);

        app.set_dark(false);
        app.draw(&mut pixmap, Insets::default());
        assert_eq!(app.laid.setting.as_ref().map(|setting| setting.palette), Some(app.palette));
    }
}
