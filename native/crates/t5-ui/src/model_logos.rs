//! Model family logos (Qwen, Llama, Gemma…), matched from a model's id or name like the web app's
//! `modelFamilyLogos.ts`. Four come bundled (the preset provider logos); the others are the public
//! LobeHub icons, fetched once from the same CDN the web app uses. A tile shows a plain chip icon
//! while a logo loads or when it cannot load, for example offline.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use gpui::{Image, ImageFormat};

const LOBE: &str = "https://unpkg.com/@lobehub/icons-static-svg@1.80.0/icons";

#[derive(Clone, Copy)]
enum Source {
    Bundled(&'static [u8]),
    Lobe(&'static str),
}

fn after_is_digit(name: &str, at: usize, word: &str) -> bool {
    name[at + word.len()..]
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_digit())
}

/// `phi[-\d]|phi$`.
fn is_phi(name: &str) -> bool {
    name.match_indices("phi").any(|(at, _)| {
        let rest = &name[at + 3..];
        rest.is_empty() || rest.starts_with('-') || after_is_digit(name, at, "phi")
    })
}

/// `hy\d`.
fn is_hy(name: &str) -> bool {
    name.match_indices("hy")
        .any(|(at, _)| after_is_digit(name, at, "hy"))
}

fn family(name: &str) -> Option<Source> {
    let name = name.to_lowercase();
    let any = |words: &[&str]| words.iter().any(|word| name.contains(word));
    Some(if any(&["qwen", "qwq"]) {
        Source::Lobe("qwen-color")
    } else if any(&["llama", "meta"]) {
        Source::Lobe("meta-color")
    } else if any(&["gemma", "gemini"]) {
        Source::Lobe("gemma-color")
    } else if any(&["deepseek"]) {
        Source::Bundled(include_bytes!("../assets/logos/deepseek.png"))
    } else if any(&["mistral", "mixtral", "devstral", "magistral", "codestral"]) {
        Source::Bundled(include_bytes!("../assets/logos/mistral.png"))
    } else if any(&["gpt-oss", "openai"]) {
        Source::Bundled(include_bytes!("../assets/logos/openai.png"))
    } else if is_phi(&name) {
        Source::Lobe("microsoft-color")
    } else if any(&["granite"]) {
        Source::Lobe("ibm")
    } else if any(&["nemotron", "nvidia"]) {
        Source::Lobe("nvidia-color")
    } else if any(&["glm", "chatglm", "zhipu"]) {
        Source::Lobe("zhipu-color")
    } else if any(&["kimi", "moonshot"]) {
        Source::Lobe("kimi-color")
    } else if any(&["minimax"]) {
        Source::Lobe("minimax-color")
    } else if any(&["hunyuan"]) || is_hy(&name) {
        Source::Lobe("hunyuan-color")
    } else if any(&["smollm", "hugging"]) {
        Source::Lobe("huggingface-color")
    } else if any(&["claude"]) {
        Source::Bundled(include_bytes!("../assets/logos/anthropic.png"))
    } else {
        return None;
    })
}

/// `None` while loading, `Some(None)` when it failed.
type Cache = Mutex<HashMap<&'static str, Option<Option<Arc<Image>>>>>;

fn cache() -> &'static Cache {
    static CACHE: OnceLock<Cache> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// Set when a fetched logo arrived, so the page draws again.
static ARRIVED: AtomicBool = AtomicBool::new(false);

pub fn take_arrived() -> bool {
    ARRIVED.swap(false, Ordering::Relaxed)
}

fn fetch(icon: &'static str) -> Option<Arc<Image>> {
    let response = ureq::get(&format!("{LOBE}/{icon}.svg"))
        .timeout(std::time::Duration::from_secs(10))
        .call()
        .ok()?;
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(
        &mut std::io::Read::take(response.into_reader(), 256 * 1024),
        &mut bytes,
    )
    .ok()?;
    let text = String::from_utf8(bytes).ok()?;
    if !text.starts_with("<svg") {
        return None;
    }
    // The icons are sized `1em`; give them pixels so they rasterize sharp.
    let text = text
        .replacen("height=\"1em\"", "height=\"64\"", 1)
        .replacen("width=\"1em\"", "width=\"64\"", 1);
    Some(Arc::new(Image::from_bytes(
        ImageFormat::Svg,
        text.into_bytes(),
    )))
}

/// The family logo for the first of `names` that has one, or `None` (show the chip icon).
pub fn logo(names: &[&str]) -> Option<Arc<Image>> {
    let source = names.iter().find_map(|name| family(name))?;
    match source {
        Source::Bundled(bytes) => {
            static BUNDLED: OnceLock<Mutex<HashMap<usize, Arc<Image>>>> = OnceLock::new();
            let mut bundled = BUNDLED.get_or_init(Default::default).lock().ok()?;
            Some(
                bundled
                    .entry(bytes.as_ptr() as usize)
                    .or_insert_with(|| {
                        Arc::new(Image::from_bytes(ImageFormat::Png, bytes.to_vec()))
                    })
                    .clone(),
            )
        }
        Source::Lobe(icon) => {
            let mut entries = cache().lock().ok()?;
            match entries.get(icon) {
                Some(Some(image)) => image.clone(),
                Some(None) => None,
                None => {
                    entries.insert(icon, None);
                    std::thread::spawn(move || {
                        let image = fetch(icon);
                        if let Ok(mut cache) = cache().lock() {
                            cache.insert(icon, Some(image));
                        }
                        ARRIVED.store(true, Ordering::Relaxed);
                    });
                    None
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn name(model: &str) -> Option<&'static str> {
        family(model).map(|source| match source {
            Source::Lobe(icon) => icon,
            Source::Bundled(_) => "bundled",
        })
    }

    #[test]
    fn families_match_like_the_web_table() {
        assert_eq!(name("Qwen3-8B-Instruct"), Some("qwen-color"));
        assert_eq!(name("meta-llama/Llama-3.1"), Some("meta-color"));
        assert_eq!(name("gemma-3-27b"), Some("gemma-color"));
        assert_eq!(name("phi-4"), Some("microsoft-color"));
        assert_eq!(name("phi4"), Some("microsoft-color"));
        assert_eq!(name("dolphin"), None);
        assert_eq!(name("hy3-a2b"), Some("hunyuan-color"));
        assert_eq!(name("gpt-oss-20b"), Some("bundled"));
        assert_eq!(name("Mixtral 8x7B"), Some("bundled"));
        assert_eq!(name("unknown"), None);
    }
}
