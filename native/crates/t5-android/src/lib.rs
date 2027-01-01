//! T5 Code for Android in Rust. `android.rs` is the NativeActivity glue (only built for
//! Android); `ui.rs` is the app itself and `text.rs` its text, both also built on the desktop
//! for tests and screenshots (`cargo run -p t5-android --example preview`).

#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "android")]
mod watch;
#[cfg(target_os = "android")]
mod camera;
mod highlight;
pub mod i18n;
pub mod qr;
pub mod text;
pub mod ui;
