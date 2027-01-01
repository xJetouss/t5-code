//! Draws the app's screens with sample data into PNG files, to look at them on the desktop:
//! `cargo run -p t5-android --example preview -- <folder> [screen]`.

fn main() {
    let folder = std::path::PathBuf::from(std::env::args().nth(1).unwrap_or_else(|| ".".into()));
    std::fs::create_dir_all(&folder).expect("output folder");
    let only = std::env::args().nth(2);
    // A Pixel-sized screen: 1080 × 2400 px at 2.625 px per dp, keyboard below the chat.
    for (screen, dark, bottom) in [
        ("pair", true, 0.0),
        ("threads", true, 0.0),
        ("chat", true, 800.0),
        ("chat", false, 0.0),
        ("chat-markdown", true, 0.0),
        ("chat-markdown", false, 0.0),
        ("chat-model", true, 0.0),
        ("chat-reasoning", true, 0.0),
        ("chat-mode", true, 0.0),
        ("chat-usage", true, 0.0),
        ("chat-context", true, 0.0),
        ("thread-menu", true, 0.0),
        ("projects", true, 0.0),
        ("threads", false, 0.0),
        ("chats", true, 0.0),
        ("plain-chat", true, 0.0),
        ("thinking", true, 0.0),
        ("thinking", false, 0.0),
        ("folder", true, 0.0),
        ("folder", false, 0.0),
        ("file", true, 0.0),
        ("plain-reasoning", true, 0.0),
        ("chat-steps", true, 0.0),
        ("chat-working", true, 0.0),
        ("chat-question", true, 0.0),
        ("chat-question-many", false, 0.0),
        ("chat-background", true, 0.0),
        ("chat-background-many", false, 0.0),
        ("chat-background-sheet", true, 0.0),
        ("usage", true, 0.0),
        ("settings", false, 0.0),
        ("themed", false, 0.0),
    ] {
        if only.as_ref().is_some_and(|only| only != screen) {
            continue;
        }
        let mut app =
            t5_android::ui::App::new(std::env::temp_dir().join("t5-android-preview"), 2.625, dark);
        app.demo(screen);
        // All of the Markdown sample at once.
        let height = if screen == "chat-markdown" { 5400 } else { 2400 };
        let mut pixmap = tiny_skia::Pixmap::new(1080, height).expect("pixmap");
        app.draw(&mut pixmap, t5_android::ui::Insets { top: 63.0, bottom });
        let name = format!("{screen}-{}.png", if dark { "dark" } else { "light" });
        pixmap.save_png(folder.join(&name)).expect("save png");
        println!("{name}");
    }
    let mut app = t5_android::ui::App::new(std::env::temp_dir().join("t5-android-preview"), 2.625, true);
    let mut pixmap = tiny_skia::Pixmap::new(1080, 2400).expect("pixmap");
    app.draw_marks(&mut pixmap);
    pixmap.save_png(folder.join("marks.png")).expect("save png");
}
