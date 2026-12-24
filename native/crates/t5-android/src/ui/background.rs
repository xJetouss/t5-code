//! The line at the end of a chat for work that goes on in the background, as on the desktop:
//! "Running · npm run dev  14 min 3 s  Details  Stop". Details lists every task in full.

use std::time::{Duration, Instant};

use t5_client::{BackgroundTask, Chat, Command, ThreadSummary};
use tiny_skia::{Pixmap, Rect};

use super::sheets::{Sheet, SheetRow};
use super::{Action, App, Laid, LaidBlock, now_seconds, parse_iso, worked_for};
use crate::i18n::t;
use crate::text::Weight;

const ROW_DP: f32 = 28.0;
/// An accepted Stop that ended nothing in this time can be pressed again, as on the desktop.
const STOP_RETRY: Duration = Duration::from_secs(10);
/// Longer commands are cut in the details.
const MOST_CHARS: usize = 1500;

pub(super) struct Line {
    icon: &'static str,
    title: String,
    /// The task's name, or the kinds and names of several.
    label: String,
    mono: bool,
    for_user: bool,
    /// Epoch seconds.
    started: Option<i64>,
    stop: Option<Stop>,
}

#[derive(Clone, Copy, PartialEq)]
enum Stop {
    Ready,
    /// A live turn would be stopped first, not this work.
    Blocked,
    Stopping,
}

#[derive(Default)]
pub(super) struct BackgroundLine {
    /// The start a visible line counts from, and the seconds it shows.
    clock: Option<(i64, i64)>,
    /// Thread, its tasks when Stop was pressed, and when that was.
    stopping: Option<(String, Vec<String>, Instant)>,
}

impl BackgroundLine {
    /// Whether a line shows an old time, or a Stop that did not work is to be offered again.
    pub fn due(&mut self) -> bool {
        let expired = self.stopping.as_ref().is_some_and(|(.., at)| at.elapsed() >= STOP_RETRY);
        if expired {
            self.stopping = None;
        }
        expired || self.clock.is_some_and(|(started, shown)| (now_seconds() - started).max(0) != shown)
    }
}

/// "Command", or "3 commands".
fn counted(kind: &str, count: usize) -> String {
    let (one, many) = match kind {
        "command" => ("Command", "{} commands"),
        "monitor" => ("Monitor", "{} monitors"),
        "subagent" => ("Subagent", "{} subagents"),
        _ => ("Background task", "{} background tasks"),
    };
    if count == 1 { t(one).to_owned() } else { t(many).replace("{}", &count.to_string()) }
}

/// The tasks to show: the shell's, or the chat's own while a run is live.
fn tasks<'a>(summary: Option<&'a ThreadSummary>, chat: &'a Chat) -> &'a [BackgroundTask] {
    match summary {
        Some(thread) if !thread.run_live => &thread.background,
        _ => &chat.background,
    }
}

fn started(task: &BackgroundTask, chat: &Chat) -> Option<i64> {
    chat.item_starts.get(&task.item).and_then(|at| parse_iso(at))
}

impl App {
    fn open_summary(&self) -> Option<&ThreadSummary> {
        let id = self.open_thread.as_ref()?;
        self.shell.threads.iter().find(|thread| &thread.id == id)
    }

    /// The lines under the chat's last message; what waits on the user has its own.
    pub(super) fn lay_background(&mut self, summary: Option<&ThreadSummary>, chat: &Chat) -> Option<Vec<LaidBlock>> {
        let tasks = tasks(summary, chat);
        if self.background_line.stopping.as_ref().is_some_and(|(thread, stopped, _)| {
            *thread != chat.thread_id || !tasks.iter().any(|task| stopped.contains(&task.id))
        }) {
            self.background_line.stopping = None;
        }
        let stop = if self.background_line.stopping.is_some() {
            Stop::Stopping
        } else if summary.is_none_or(|thread| thread.run_live) {
            Stop::Blocked
        } else {
            Stop::Ready
        };
        let (for_user, others): (Vec<_>, Vec<_>) = tasks.iter().partition(|task| task.needs_user);
        let mut blocks = Vec::new();
        for (tasks, for_user, stop) in [
            // One Stop ends all of it, so it stands on one line only.
            (&for_user, true, others.is_empty().then_some(stop)),
            (&others, false, Some(stop)),
        ] {
            let Some(first) = tasks.first() else {
                continue;
            };
            let single = tasks.len() == 1 && !first.label.is_empty();
            let names: Vec<&str> =
                tasks.iter().map(|task| task.label.as_str()).filter(|label| !label.is_empty()).collect();
            let label = if single {
                first.label.clone()
            } else {
                let mut groups: Vec<String> = ["subagent", "command", "monitor", "background_task"]
                    .into_iter()
                    .map(|kind| (kind, tasks.iter().filter(|task| task.kind == kind).count()))
                    .filter(|(_, count)| *count > 0)
                    .map(|(kind, count)| counted(kind, count))
                    .collect();
                if !names.is_empty() {
                    groups.push(names.join(", "));
                }
                groups.join(", ")
            };
            let commands = tasks.iter().all(|task| task.kind != "subagent");
            let line = Line {
                icon: match (for_user, commands) {
                    (true, _) => "circle-alert",
                    (_, true) => "terminal",
                    _ => "bot",
                },
                title: t(if for_user {
                    "Waiting on you"
                } else if tasks.iter().any(|task| task.waiting) {
                    "Waiting"
                } else {
                    "Running"
                })
                .to_owned(),
                label,
                mono: single && first.kind == "command",
                for_user,
                started: (tasks.len() == 1).then(|| started(first, chat)).flatten(),
                stop,
            };
            blocks.push((Laid::Background(line), ROW_DP * self.dp, None));
        }
        (!blocks.is_empty()).then_some(blocks)
    }

    pub(super) fn draw_background(&mut self, pixmap: &mut Pixmap, line: &Line, y: f32, width: f32, view: (f32, f32)) {
        let dp = self.dp;
        let p = self.palette;
        let size = 13.0 * dp;
        let gap = 12.0 * dp;
        let cy = y + ROW_DP * dp / 2.0;
        let baseline = cy + self.fonts.ascent(size) * 0.36;
        // From the right: Stop, Details, the time; the text gets what is left.
        let mut parts: Vec<(String, Weight, u32, Option<Action>)> = Vec::new();
        if let Some(started) = line.started {
            let seconds = (now_seconds() - started).max(0);
            self.background_line.clock = Some((started, seconds));
            parts.push((worked_for(seconds), Weight::Regular, p.muted_foreground, None));
        }
        let details = Action::OpenSheet(Sheet::Background);
        parts.push((t("Details").to_owned(), Weight::Medium, p.foreground, Some(details.clone())));
        match line.stop {
            Some(Stop::Ready) => {
                parts.push((t("Stop").to_owned(), Weight::Medium, p.foreground, Some(Action::StopBackground)));
            }
            Some(Stop::Blocked) => parts.push((t("Stop").to_owned(), Weight::Medium, p.muted_foreground, None)),
            Some(Stop::Stopping) => {
                parts.push((t("Stopping …").to_owned(), Weight::Regular, p.muted_foreground, None));
            }
            None => {}
        }
        let left = 16.0 * dp;
        let text_left = left + 22.0 * dp;
        let parts_width: f32 =
            parts.iter().map(|(text, weight, ..)| self.fonts.width(text, size, *weight) + gap).sum();
        let room = (width - left - parts_width - text_left).max(0.0);
        let tone = if line.for_user { p.info } else { p.muted_foreground };
        self.draw_step_icon(pixmap, line.icon, left + 7.0 * dp, cy, 14.0 * dp, tone);
        let title = self.fonts.ellipsize(&format!("{} · ", line.title), size, Weight::Regular, room);
        let mut pen = text_left;
        pen += self.fonts.draw(pixmap, &title, pen, baseline, size, Weight::Regular, p.muted_foreground);
        let (weight, label_size) = if line.mono { (Weight::Mono, size * 0.9) } else { (Weight::Regular, size) };
        let label = self.fonts.ellipsize(&line.label, label_size, weight, (text_left + room - pen).max(0.0));
        pen += self.fonts.draw(pixmap, &label, pen, baseline, label_size, weight, p.muted_foreground);

        // Finger-high areas, cut to the part of the screen the chat shows in.
        let (top, bottom) = ((cy - 22.0 * dp).max(view.0), (cy + 22.0 * dp).min(view.1));
        let mut hit = |x: f32, width: f32, action: Action| {
            if let Some(rect) = Rect::from_xywh(x, top, width, bottom - top) {
                self.hits.push((rect, action));
            }
        };
        hit(left, pen - left, details);
        for (text, weight, tone, action) in parts {
            pen += gap;
            let drawn = self.fonts.draw(pixmap, &text, pen, baseline, size, weight, tone);
            if let Some(action) = action {
                hit(pen - gap / 2.0, drawn + gap, action);
            }
            pen += drawn;
        }
    }

    /// The details sheet: each task's kind and time, then its whole command or description.
    pub(super) fn background_rows(&self, rows: &mut Vec<SheetRow>) {
        let Some(chat) = &self.chat else {
            return;
        };
        let tasks = tasks(self.open_summary(), chat);
        if tasks.is_empty() {
            rows.push(SheetRow::Note(t("Nothing runs in the background any more.").into()));
        }
        for task in tasks {
            let mut heading = counted(&task.kind, 1);
            if task.needs_user {
                heading = format!("{heading} · {}", t("Waiting on you"));
            }
            if let Some(started) = started(task, chat) {
                heading = format!("{heading} · {}", worked_for((now_seconds() - started).max(0)));
            }
            rows.push(SheetRow::Heading(heading, None));
            if !task.label.is_empty() {
                rows.push(SheetRow::Note(task.label.chars().take(MOST_CHARS).collect()));
            }
        }
    }

    pub(super) fn stop_background(&mut self) {
        let (Some(thread), Some(chat)) = (self.open_summary(), &self.chat) else {
            return;
        };
        // A turn that began since the line was drawn would be stopped in its place.
        if thread.run_live || self.background_line.stopping.is_some() {
            return;
        }
        let thread_id = thread.id.clone();
        let ids = tasks(Some(thread), chat).iter().map(|task| task.id.clone()).collect();
        self.background_line.stopping = Some((thread_id.clone(), ids, Instant::now()));
        self.send(Command::Stop { thread_id });
    }

    pub(super) fn reset_background_clock(&mut self) {
        self.background_line.clock = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ui::Insets;

    #[test]
    fn stop_asks_the_server_once_and_waits_while_a_turn_runs() {
        let mut app = App::new(std::env::temp_dir().join("t5-android-background"), 1.0, true);
        app.demo("chat-background");
        let (sender, commands) = std::sync::mpsc::channel();
        app.commands = Some(sender);
        let mut pixmap = Pixmap::new(411, 900).unwrap();
        let mut stop_at = |app: &mut App| {
            app.draw(&mut pixmap, Insets::default());
            app.hits.iter().find(|(_, action)| matches!(action, Action::StopBackground)).map(|(rect, _)| *rect)
        };
        let rect = stop_at(&mut app).expect("a Stop to tap");
        let (x, y) = (rect.x() + rect.width() / 2.0, rect.y() + rect.height() / 2.0);
        app.touch_down(x, y);
        app.touch_up(x, y);
        let stops = commands.try_iter().filter(|command| matches!(command, Command::Stop { thread_id } if thread_id == "t1"));
        assert_eq!(stops.count(), 1);
        assert!(stop_at(&mut app).is_none(), "stopping");

        // The work ended: the line goes, and new work can be stopped again.
        let tasks = std::mem::take(&mut app.shell.threads[0].background);
        assert_eq!(app.shell.threads[0].id, "t1");
        assert!(stop_at(&mut app).is_none());
        app.shell.threads[0].background = tasks.clone();
        assert!(stop_at(&mut app).is_some());

        app.shell.threads[0].run_live = true;
        app.chat.as_mut().unwrap().background = tasks;
        assert!(stop_at(&mut app).is_none(), "the turn's own Stop comes first");
    }
}
