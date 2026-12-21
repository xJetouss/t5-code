//! Draws the app's screens with sample data into PNG files, to look at them on the desktop:
//! `cargo run -p t5-android --example preview -- <folder>`.

fn main() {
    let folder = std::path::PathBuf::from(std::env::args().nth(1).unwrap_or_else(|| ".".into()));
    std::fs::create_dir_all(&folder).expect("output folder");
    // A Pixel-sized screen: 1080 × 2400 px at 2.625 px per dp, keyboard below the chat.
    for (screen, dark, bottom) in [
        ("pair", true, 0.0),
        ("threads", true, 0.0),
        ("chat", true, 800.0),
        ("threads", false, 0.0),
        ("chats", true, 0.0),
        ("plain-chat", true, 0.0),
        ("usage", true, 0.0),
        ("settings", false, 0.0),
        ("themed", false, 0.0),
    ] {
        let mut app =
            t5_android::ui::App::new(std::env::temp_dir().join("t5-android-preview"), 2.625, dark);
        app.demo(screen);
        let mut pixmap = tiny_skia::Pixmap::new(1080, 2400).expect("pixmap");
        app.draw(&mut pixmap, t5_android::ui::Insets { top: 63.0, bottom });
        let name = format!("{screen}-{}.png", if dark { "dark" } else { "light" });
        pixmap.save_png(folder.join(&name)).expect("save png");
        println!("{name}");
    }
}
