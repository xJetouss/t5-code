//! Times the frames of a long chat scrolled upwards:
//! `cargo run --release -p t5-android --example scroll`.

use std::time::Instant;

fn main() {
    let mut app = t5_android::ui::App::new(std::env::temp_dir().join("t5-android-preview"), 2.625, true);
    app.demo("chat-long");
    let mut pixmap = tiny_skia::Pixmap::new(1080, 2400).expect("pixmap");
    let insets = t5_android::ui::Insets { top: 63.0, bottom: 0.0 };
    let first = Instant::now();
    app.draw(&mut pixmap, insets);
    println!("first frame {:.1} ms", first.elapsed().as_secs_f64() * 1000.0);
    app.touch_down(500.0, 600.0);
    let mut times: Vec<f64> = (1..=60)
        .map(|step| {
            app.touch_move(500.0, 600.0 + step as f32 * 60.0);
            let start = Instant::now();
            app.draw(&mut pixmap, insets);
            start.elapsed().as_secs_f64() * 1000.0
        })
        .collect();
    times.sort_by(f64::total_cmp);
    println!("scrolling: median {:.2} ms, worst {:.2} ms", times[30], times[59]);
}
