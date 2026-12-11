//! `t5-core check <base-url> [--wake]` prints the models an API offers, as T5 sees them.
//! The key, if any, comes from the `T5_API_KEY` environment variable, never from the command line.

use t5_core::models::usable_models;
use t5_core::provider_check::{ModelCache, check};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (Some("check"), Some(base_url)) = (args.first().map(String::as_str), args.get(1)) else {
        eprintln!("usage: t5-core check <base-url> [--wake]");
        std::process::exit(2);
    };
    let wake = args.iter().any(|arg| arg == "--wake");
    let api_key = std::env::var("T5_API_KEY").ok();
    let mut cache = ModelCache::open(ModelCache::default_file());
    let result = check(&mut cache, base_url, api_key.as_deref(), wake);
    if let Some(error) = &result.error {
        eprintln!("error: {error}");
    }
    if result.sleeping {
        eprintln!("not running; showing the models it listed last time");
    }
    for model in usable_models(&result.models, true) {
        println!("{}\t{:?}", model.id, model.state);
    }
}
