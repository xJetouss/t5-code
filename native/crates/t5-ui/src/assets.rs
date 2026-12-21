//! The Lucide icons the interface uses (ISC licence, `assets/icons/LICENSE`), compiled in.

use std::borrow::Cow;

use gpui::{AssetSource, Result, SharedString};

macro_rules! icons {
    ($($name:literal),* $(,)?) => {
        const ICONS: &[(&str, &[u8])] = &[
            $((concat!("icons/", $name, ".svg"), include_bytes!(concat!("../assets/icons/", $name, ".svg")))),*
        ];
    };
}

icons!(
    "messages-square",
    "calendar-days",
    "bot",
    "monitor",
    "memory-stick",
    "search",
    "sparkles",
    "brain",
    "shield-off",
    "arrow-up",
    "square",
    "arrow-left",
    "arrow-right",
    "folder",
    "folder-open",
    "chevron-down",
    "chevron-right",
    "plus",
    "settings",
    "store",
    "calendar-clock",
    "repeat",
    "loader",
    "circle-question-mark",
    "shield-alert",
    "square-pen",
    "panel-left",
    "message-circle",
    "cpu",
    "layers",
    "hard-drive",
    "download",
    "star",
    "check",
    "trash-2",
    "send",
    "smartphone",
    "qr-code",
    "graduation-cap",
    "flask-conical",
    "accessibility",
    "arrow-right-left",
    "book-open",
    "bug",
    "chart-column",
    "cog",
    "database",
    "file-code",
    "gamepad-2",
    "hammer",
    "heart-pulse",
    "languages",
    "lightbulb",
    "mail",
    "map",
    "megaphone",
    "newspaper",
    "notebook-pen",
    "package",
    "palette",
    "pen-line",
    "pencil",
    "scale",
    "search-code",
    "server",
    "shield-check",
    "shuffle",
    "sunrise",
    "table",
    "tags",
    "target",
    "telescope",
    "terminal",
    "users",
    "wrench",
    "webhook",
    "trending-up",
    "trending-down",
    "refresh-cw",
    "app-window",
    "grip-vertical",
    "plug",
    "circle-play",
    "circle-stop",
    "rows-2",
    "x-circle",
    "external-link",
    "x",
    "columns-2",
    "maximize-2",
    "eye-off",
    "gauge",
    "list-checks",
    "info",
    "circle-alert",
    "chart-no-axes-column",
    "globe",
);

pub struct Icons;

impl AssetSource for Icons {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        Ok(ICONS
            .iter()
            .find(|(name, _)| *name == path)
            .map(|(_, bytes)| Cow::Borrowed(*bytes)))
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        Ok(ICONS
            .iter()
            .filter(|(name, _)| name.starts_with(path))
            .map(|(name, _)| SharedString::from(*name))
            .collect())
    }
}
