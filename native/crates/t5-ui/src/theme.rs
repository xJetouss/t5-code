//! The web app's dark theme (`t5_theme::DARK`) as GPUI colours.

use gpui::{Hsla, Rgba, rgba};

pub use t5_theme::DARK as P;

pub fn c(value: u32) -> Hsla {
    Rgba::from(rgba(value)).into()
}
pub use t5_theme::SIDEBAR_DARK as S;
