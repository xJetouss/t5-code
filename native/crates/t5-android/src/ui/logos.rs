//! Provider logos for the model sheet: the desktop's bundled marks (see `logo_data`), an
//! instance's own logo (an SVG, PNG or JPEG data URL, or a web address fetched once), else none.

use std::collections::{HashMap, HashSet};
use std::io::Read;

use serde_json::Value;
use tiny_skia::{FilterQuality, Pixmap, PixmapPaint, Transform};

use super::{App, Background, logo_data};

/// Harnesses that can serve a custom API: their instances show their own logo, as on the desktop.
const OWN_LOGO_DRIVERS: [&str; 4] = ["opencode", "pi", "openaiCompatible", "acpRegistry"];
const MAX_LOGO_BYTES: u64 = 512 * 1024;

#[derive(Default)]
pub(super) struct Logos {
    /// Drawn logos by source and size in pixels; `None` when the source can't be drawn.
    drawn: HashMap<(String, u32), Option<Pixmap>>,
    /// Fetched web logos, before scaling.
    fetched: HashMap<String, Option<Pixmap>>,
    fetching: HashSet<String>,
}

impl Logos {
    pub fn fetched(&mut self, url: String, pixmap: Option<Pixmap>) {
        self.fetching.remove(&url);
        self.drawn.retain(|(source, _), _| *source != url);
        self.fetched.insert(url, pixmap);
    }
}

/// The host (and port) of an address, which may come without its scheme.
fn host_of(address: &str) -> Option<&str> {
    let rest = address.trim();
    let rest = rest.split_once("://").map_or(rest, |(_, rest)| rest);
    let host = rest.split(['/', '?', '#']).next()?.rsplit('@').next()?;
    (!host.is_empty()).then_some(host)
}

/// The website's icon. Asked of a search engine, as sites serve theirs mostly as ICO files.
fn favicon(host: &str) -> Option<String> {
    let name = host.split(':').next()?;
    // An address in the home network has no icon to find.
    let public = name.contains('.') && !name.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.');
    public.then(|| format!("{FAVICONS}?domain={name}&sz=64"))
}

const FAVICONS: &str = "https://www.google.com/s2/favicons";

/// The same icon address for the site above (`proxy.x.com` → `x.com`). Not on hosts that rent out
/// their subdomains: the icon there would be the landlord's.
fn parent_favicon(url: &str) -> Option<String> {
    const SHARED: [&str; 8] = [
        "onrender.com", "github.io", "vercel.app", "netlify.app", "workers.dev", "pages.dev",
        "herokuapp.com", "fly.dev",
    ];
    let host = url.strip_prefix(FAVICONS)?.strip_prefix("?domain=")?.split('&').next()?;
    let parent = host.split_once('.')?.1;
    (parent.contains('.') && !SHARED.contains(&parent)).then(|| favicon(parent)).flatten()
}

/// The logo of a model API by its base address: a bundled mark, else the main site's icon.
fn api_source(base: &str) -> Option<String> {
    if base.contains(":11435") {
        return Some(logo_data::LOCAL_MODELS.into());
    }
    if base.contains(":31415") {
        return Some(logo_data::FREELLM.into());
    }
    let host = host_of(base)?;
    if let Some(logo) = logo_data::api_logo(host) {
        return Some(logo.into());
    }
    let main = host.strip_prefix("api.").filter(|rest| rest.contains('.')).unwrap_or(host);
    favicon(main)
}

/// Where an instance's logo comes from, as `resolveProviderInstanceLogo` on the desktop decides.
/// A custom API never shows the mark of the harness it runs on (Pi, OpenCode).
pub(super) fn logo_source(instance: &Value, driver: &str, dark: bool) -> Option<String> {
    let base = instance["config"]["customProviderBaseUrl"].as_str().unwrap_or_default().trim();
    if base.contains(":11435") {
        return Some(logo_data::LOCAL_MODELS.into());
    }
    let own = instance["logoUrl"]
        .as_str()
        .map(str::trim)
        .filter(|url| url.starts_with("data:image/") || url.starts_with("https://"))
        .map(str::to_owned);
    let website = || favicon(host_of(instance["websiteUrl"].as_str()?)?);
    // A routing model: the icon chosen for it, else Auto's.
    if base.contains("auto.t5code.invalid") {
        return own.or_else(|| Some(logo_data::AUTO_MODE.into()));
    }
    if !base.is_empty() {
        let bundled = || logo_data::api_logo(host_of(base)?).map(str::to_owned);
        return own.or_else(bundled).or_else(website).or_else(|| api_source(base));
    }
    if OWN_LOGO_DRIVERS.contains(&driver) && own.is_some() {
        return own;
    }
    logo_data::driver_logo(driver, dark).map(str::to_owned).or(own).or_else(website)
}

/// A plain chat target's logo when it belongs to no provider instance: its runtime's.
pub(super) fn runtime_source(target: &Value) -> Option<String> {
    api_source(target["baseUrl"].as_str().unwrap_or_default())
}

impl App {
    /// Draws the logo from `source` in a square of `size` pixels centred on (`cx`, `cy`); false
    /// while it can't (a web logo still loading, or one that can't be read).
    pub(super) fn draw_logo(&mut self, pixmap: &mut Pixmap, source: &str, cx: f32, cy: f32, size: f32) -> bool {
        let px = size.round().max(1.0) as u32;
        let key = (source.to_owned(), px);
        if !self.logos.drawn.contains_key(&key) {
            let drawn = if source.starts_with("https://") {
                match self.logos.fetched.get(source) {
                    Some(raw) => raw.as_ref().and_then(|raw| fit(raw, px)),
                    None => {
                        self.fetch_logo(source);
                        return false;
                    }
                }
            } else {
                render(source, px)
            };
            self.logos.drawn.insert(key.clone(), drawn);
        }
        let Some(Some(logo)) = self.logos.drawn.get(&key) else {
            return false;
        };
        let x = (cx - logo.width() as f32 / 2.0).round() as i32;
        let y = (cy - logo.height() as f32 / 2.0).round() as i32;
        pixmap.draw_pixmap(x, y, logo.as_ref(), &PixmapPaint::default(), Transform::identity(), None);
        true
    }

    fn fetch_logo(&mut self, url: &str) {
        if !self.logos.fetching.insert(url.to_owned()) {
            return;
        }
        let url = url.to_owned();
        let sender = self.background.0.clone();
        std::thread::spawn(move || {
            // A logo in a format the app can't draw: the site's icon instead.
            let pixmap = fetch(&url).or_else(|| {
                let next = if url.starts_with(FAVICONS) {
                    parent_favicon(&url)
                } else {
                    favicon(host_of(&url)?)
                };
                fetch(&next?)
            });
            let _ = sender.send(Background::Logo(url, pixmap));
        });
    }
}

fn fetch(url: &str) -> Option<Pixmap> {
    let response = ureq::get(url).call().ok()?;
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(MAX_LOGO_BYTES)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.starts_with(b"<svg") || bytes.starts_with(b"<?xml") {
        return render_svg(&bytes, 128);
    }
    super::files::decode_image(&bytes).ok()
}

/// An SVG document or a `data:image/…` URL, drawn into a `px`-pixel square.
pub(super) fn render(source: &str, px: u32) -> Option<Pixmap> {
    if source.starts_with("<svg") {
        return render_svg(source.as_bytes(), px);
    }
    let rest = source.strip_prefix("data:image/")?;
    let (head, data) = rest.split_once(',')?;
    let bytes = if head.ends_with(";base64") {
        base64(data)?
    } else {
        percent_decode(data)
    };
    if head.starts_with("svg") {
        render_svg(&bytes, px)
    } else {
        fit(&super::files::decode_image(&bytes).ok()?, px)
    }
}

pub(super) fn render_svg(bytes: &[u8], px: u32) -> Option<Pixmap> {
    let tree = resvg::usvg::Tree::from_data(bytes, &resvg::usvg::Options::default()).ok()?;
    let size = tree.size();
    let scale = px as f32 / size.width().max(size.height());
    let mut pixmap = Pixmap::new(px, px)?;
    let dx = (px as f32 - size.width() * scale) / 2.0;
    let dy = (px as f32 - size.height() * scale) / 2.0;
    resvg::render(&tree, Transform::from_scale(scale, scale).post_translate(dx, dy), &mut pixmap.as_mut());
    Some(pixmap)
}

/// A picture scaled to fit a `px`-pixel square.
fn fit(source: &Pixmap, px: u32) -> Option<Pixmap> {
    let scale = px as f32 / source.width().max(source.height()) as f32;
    let mut pixmap = Pixmap::new(px, px)?;
    let paint = PixmapPaint {
        quality: FilterQuality::Bicubic,
        ..PixmapPaint::default()
    };
    let dx = (px as f32 - source.width() as f32 * scale) / 2.0;
    let dy = (px as f32 - source.height() as f32 * scale) / 2.0;
    pixmap.draw_pixmap(0, 0, source.as_ref(), &paint, Transform::from_scale(scale, scale).post_translate(dx, dy), None);
    Some(pixmap)
}

pub(super) fn base64(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let mut buffer = 0u32;
    let mut bits = 0;
    for byte in text.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' | b'\n' | b'\r' | b' ' => continue,
            _ => return None,
        };
        buffer = (buffer << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
        }
    }
    Some(out)
}

pub(super) fn percent_decode(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && let Some(hex) = text.get(index + 1..index + 3)
            && let Ok(value) = u8::from_str_radix(hex, 16)
        {
            out.push(value);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn decodes_base64() {
        assert_eq!(base64("aGVsbG8=").unwrap(), b"hello");
    }

    #[test]
    fn draws_every_bundled_logo() {
        for driver in ["codex", "claudeAgent", "opencode", "kiro", "cursor", "pi", "antigravity", "muse"] {
            let source = logo_data::driver_logo(driver, true).expect(driver);
            let pixmap = render(source, 48).unwrap_or_else(|| panic!("{driver} draws"));
            assert!(pixmap.pixels().iter().any(|pixel| pixel.alpha() > 0), "{driver} is not empty");
        }
        assert!(render(logo_data::LOCAL_MODELS, 48).is_some());
        assert!(render(logo_data::AUTO_MODE, 48).is_some());
        for host in ["openrouter.ai", "api.groq.com", "api.cohere.ai", "generativelanguage.googleapis.com", "api.x.ai", "proxy.gonkabroker.com", "final-z8sv.onrender.com"] {
            assert!(render(logo_data::api_logo(host).expect(host), 48).is_some(), "{host} draws");
        }
    }

    #[test]
    fn custom_apis_never_show_the_harness_logo() {
        let source = |instance: Value| logo_source(&instance, "pi", true);
        let pi = logo_data::driver_logo("pi", true).map(str::to_owned);
        let api = |base: &str| json!({ "config": { "customProviderBaseUrl": base } });
        assert_eq!(source(json!({ "config": {} })), pi);
        assert_eq!(
            source(api("https://api.groq.com/openai/v1")).as_deref(),
            logo_data::api_logo("api.groq.com")
        );
        assert_eq!(
            source(api("https://api.example.com/v1")).unwrap(),
            format!("{FAVICONS}?domain=example.com&sz=64")
        );
        assert_eq!(
            source(json!({
                "websiteUrl": "platform.inceptionlabs.ai",
                "config": { "customProviderBaseUrl": "https://api.inceptionlabs.ai/v1" },
            }))
            .unwrap(),
            format!("{FAVICONS}?domain=platform.inceptionlabs.ai&sz=64")
        );
        assert_eq!(source(api("http://192.168.1.5:8080/v1")), None);
        assert_eq!(source(api("http://auto.t5code.invalid/v1")).as_deref(), Some(logo_data::AUTO_MODE));
    }

    #[test]
    fn a_missing_icon_is_looked_for_one_level_up() {
        let icon = |host: &str| format!("{FAVICONS}?domain={host}&sz=64");
        assert_eq!(parent_favicon(&icon("proxy.example.com")), Some(icon("example.com")));
        assert_eq!(parent_favicon(&icon("example.com")), None);
        assert_eq!(parent_favicon(&icon("some-app.onrender.com")), None);
    }
}
