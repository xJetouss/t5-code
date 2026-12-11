//! Writes `src/generated.rs` from the web app's CSS.

fn main() {
    let Some(sources) = t5_theme::sources() else {
        eprintln!("apps/web/src/index.css or Tailwind's theme.css not found (run pnpm install)");
        std::process::exit(1);
    };
    let texts: Vec<String> = sources
        .iter()
        .map(|path| std::fs::read_to_string(path).expect("readable stylesheet"))
        .collect();
    let refs: Vec<&str> = texts.iter().map(String::as_str).collect();
    let source = match t5_theme::generate(&refs) {
        Ok(source) => source,
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    };
    let target = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/generated.rs");
    std::fs::write(&target, source).expect("writable generated.rs");
    println!("wrote {}", target.display());
}
