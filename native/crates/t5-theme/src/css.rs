//! Reads the custom properties of the web app's CSS and resolves them to sRGB colours, so the
//! native app uses exactly the colours the web app shows. Handles what `index.css` uses:
//! `var()`, `oklch()`, `#hex`, `rgb()`, `color-mix(in srgb, ...)`, Tailwind's `--alpha()` and
//! `transparent`, in `:root`, `@theme` and `@variant dark` blocks, and the sidebar's own
//! `[data-app-sidebar]` overrides.

use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rgba {
    pub r: f64,
    pub g: f64,
    pub b: f64,
    pub a: f64,
}

impl Rgba {
    pub const TRANSPARENT: Rgba = Rgba {
        r: 0.0,
        g: 0.0,
        b: 0.0,
        a: 0.0,
    };

    /// `0xRRGGBBAA`, rounded like browsers do when they paint.
    pub fn to_u32(self) -> u32 {
        let byte = |value: f64| (value.clamp(0.0, 1.0) * 255.0).round() as u32;
        (byte(self.r) << 24) | (byte(self.g) << 16) | (byte(self.b) << 8) | byte(self.a)
    }
}

/// Custom properties by name (without `--`), for the light theme and the dark overrides.
#[derive(Debug, Default)]
pub struct Properties {
    pub light: HashMap<String, String>,
    pub dark: HashMap<String, String>,
    /// `[data-app-sidebar]` and its `@variant dark`.
    pub sidebar_light: HashMap<String, String>,
    pub sidebar_dark: HashMap<String, String>,
}

impl Properties {
    /// Adds the declarations of one stylesheet; later ones win, as in the browser.
    pub fn add_stylesheet(&mut self, css: &str) {
        let css = strip_comments(css);
        let mut selectors: Vec<String> = Vec::new();
        let mut pending = String::new();
        let mut depth_paren = 0i32;
        for character in css.chars() {
            match character {
                '(' => {
                    depth_paren += 1;
                    pending.push(character);
                }
                ')' => {
                    depth_paren -= 1;
                    pending.push(character);
                }
                '{' if depth_paren == 0 => {
                    selectors.push(pending.trim().to_owned());
                    pending.clear();
                }
                '}' if depth_paren == 0 => {
                    self.declare(&selectors, &pending);
                    pending.clear();
                    selectors.pop();
                }
                ';' if depth_paren == 0 => {
                    self.declare(&selectors, &pending);
                    pending.clear();
                }
                _ => pending.push(character),
            }
        }
    }

    fn declare(&mut self, selectors: &[String], declaration: &str) {
        let declaration = declaration.trim();
        let Some(rest) = declaration.strip_prefix("--") else {
            return;
        };
        let Some((name, value)) = rest.split_once(':') else {
            return;
        };
        let in_theme = |selector: &String| selector == ":root" || selector.starts_with("@theme");
        let sidebar = "[data-app-sidebar]";
        let target = match selectors {
            [only] if in_theme(only) => &mut self.light,
            [root, variant] if root == ":root" && variant == "@variant dark" => &mut self.dark,
            [only] if only == sidebar => &mut self.sidebar_light,
            [root, variant] if root == sidebar && variant == "@variant dark" => {
                &mut self.sidebar_dark
            }
            _ => return,
        };
        let value = value.split_whitespace().collect::<Vec<_>>().join(" ");
        target.insert(name.trim().to_owned(), value);
    }

    /// The properties as the sidebar sees them: its own declarations win over the root's in both
    /// themes (they sit on a closer element), its dark ones over its light ones.
    pub fn sidebar(&self) -> Properties {
        let mut light = self.light.clone();
        light.extend(self.sidebar_light.clone());
        let mut dark = self.light.clone();
        dark.extend(self.dark.clone());
        dark.extend(self.sidebar_light.clone());
        dark.extend(self.sidebar_dark.clone());
        Properties {
            light,
            dark,
            ..Properties::default()
        }
    }

    /// The colour of `--name` in the light or dark theme.
    pub fn color(&self, name: &str, dark: bool) -> Option<Rgba> {
        self.resolve_color(&self.lookup(name, dark)?, dark, 0)
    }

    /// The raw value of `--name`, as the theme sees it.
    pub fn lookup(&self, name: &str, dark: bool) -> Option<String> {
        if dark && let Some(value) = self.dark.get(name) {
            return Some(value.clone());
        }
        self.light.get(name).cloned()
    }

    fn resolve_color(&self, value: &str, dark: bool, depth: u32) -> Option<Rgba> {
        if depth > 32 {
            return None;
        }
        let value = value.trim();
        if value == "transparent" {
            return Some(Rgba::TRANSPARENT);
        }
        if let Some(hex) = value.strip_prefix('#') {
            return parse_hex(hex);
        }
        let (function, inner) = split_function(value)?;
        match function {
            "var" => {
                let arguments = split_top_level(inner, ',');
                let name = arguments.first()?.trim().strip_prefix("--")?;
                // `--contrast-*` is the token itself at the default contrast (no boost); the
                // oklab mix that defines it is not resolved here.
                let found = self.lookup(name, dark).or_else(|| {
                    let plain = name.strip_prefix("contrast-")?;
                    self.lookup(plain, dark).map(|_| format!("var(--{plain})"))
                });
                match found {
                    Some(found) => self.resolve_color(&found, dark, depth + 1),
                    None => arguments
                        .get(1)
                        .and_then(|fallback| self.resolve_color(fallback, dark, depth + 1)),
                }
            }
            "oklch" => parse_oklch(inner),
            "rgb" | "rgba" => parse_rgb(inner),
            "color-mix" => self.color_mix(inner, dark, depth),
            "--alpha" => {
                let (color, percent) = inner.rsplit_once('/')?;
                let mut color = self.resolve_color(color, dark, depth + 1)?;
                color.a *= parse_percent(percent)?;
                Some(color)
            }
            _ => None,
        }
    }

    /// `color-mix(in srgb, A p%, B q%)`, premultiplied like the CSS spec.
    fn color_mix(&self, inner: &str, dark: bool, depth: u32) -> Option<Rgba> {
        let arguments = split_top_level(inner, ',');
        if arguments.first()?.trim() != "in srgb" || arguments.len() != 3 {
            return None;
        }
        let part = |text: &str| -> Option<(Rgba, Option<f64>)> {
            let text = text.trim();
            match text.rsplit_once(' ') {
                Some((color, percent)) if percent.ends_with('%') && !color.ends_with(',') => {
                    Some((
                        self.resolve_color(color, dark, depth + 1)?,
                        parse_percent(percent),
                    ))
                }
                _ => Some((self.resolve_color(text, dark, depth + 1)?, None)),
            }
        };
        let (first, p1) = part(&arguments[1])?;
        let (second, p2) = part(&arguments[2])?;
        let (mut p1, mut p2) = match (p1, p2) {
            (Some(p1), Some(p2)) => (p1, p2),
            (Some(p1), None) => (p1, 1.0 - p1),
            (None, Some(p2)) => (1.0 - p2, p2),
            (None, None) => (0.5, 0.5),
        };
        let sum = p1 + p2;
        if sum <= 0.0 {
            return None;
        }
        let alpha_multiplier = sum.min(1.0);
        p1 /= sum;
        p2 /= sum;
        let alpha = first.a * p1 + second.a * p2;
        if alpha == 0.0 {
            return Some(Rgba::TRANSPARENT);
        }
        let channel = |a: f64, b: f64| (a * first.a * p1 + b * second.a * p2) / alpha;
        Some(Rgba {
            r: channel(first.r, second.r),
            g: channel(first.g, second.g),
            b: channel(first.b, second.b),
            a: alpha * alpha_multiplier,
        })
    }
}

fn strip_comments(css: &str) -> String {
    let mut out = String::with_capacity(css.len());
    let mut rest = css;
    while let Some(start) = rest.find("/*") {
        out.push_str(&rest[..start]);
        match rest[start + 2..].find("*/") {
            Some(end) => rest = &rest[start + 2 + end + 2..],
            None => return out,
        }
    }
    out.push_str(rest);
    out
}

/// `name(inner)` → `("name", "inner")`.
fn split_function(value: &str) -> Option<(&str, &str)> {
    let open = value.find('(')?;
    let inner = value[open + 1..].strip_suffix(')')?;
    Some((value[..open].trim(), inner))
}

fn split_top_level(text: &str, separator: char) -> Vec<String> {
    let mut parts = Vec::new();
    let mut depth = 0;
    let mut current = String::new();
    for character in text.chars() {
        match character {
            '(' => depth += 1,
            ')' => depth -= 1,
            _ => {}
        }
        if character == separator && depth == 0 {
            parts.push(current.trim().to_owned());
            current.clear();
        } else {
            current.push(character);
        }
    }
    parts.push(current.trim().to_owned());
    parts
}

fn parse_percent(text: &str) -> Option<f64> {
    let text = text.trim();
    match text.strip_suffix('%') {
        Some(number) => number.trim().parse::<f64>().ok().map(|value| value / 100.0),
        None => text.parse::<f64>().ok(),
    }
}

fn parse_hex(hex: &str) -> Option<Rgba> {
    let digits: Vec<u32> = hex.chars().map(|c| c.to_digit(16)).collect::<Option<_>>()?;
    let pair = |i: usize| (digits[i] * 16 + digits[i + 1]) as f64 / 255.0;
    let single = |i: usize| (digits[i] * 17) as f64 / 255.0;
    Some(match digits.len() {
        3 => Rgba {
            r: single(0),
            g: single(1),
            b: single(2),
            a: 1.0,
        },
        4 => Rgba {
            r: single(0),
            g: single(1),
            b: single(2),
            a: single(3),
        },
        6 => Rgba {
            r: pair(0),
            g: pair(2),
            b: pair(4),
            a: 1.0,
        },
        8 => Rgba {
            r: pair(0),
            g: pair(2),
            b: pair(4),
            a: pair(6),
        },
        _ => return None,
    })
}

/// `rgb(r g b / a)` or `rgb(r, g, b)`.
fn parse_rgb(inner: &str) -> Option<Rgba> {
    let (channels, alpha) = match inner.split_once('/') {
        Some((channels, alpha)) => (channels, parse_percent(alpha)?),
        None => (inner, 1.0),
    };
    let values: Vec<f64> = channels
        .split(|c: char| c == ',' || c.is_whitespace())
        .filter(|part| !part.is_empty())
        .map(|part| part.parse::<f64>().ok().map(|value| value / 255.0))
        .collect::<Option<_>>()?;
    let [r, g, b] = values[..] else { return None };
    Some(Rgba { r, g, b, a: alpha })
}

/// `oklch(L C H / a)` with L as percent or 0..1, and `none` for a missing hue.
fn parse_oklch(inner: &str) -> Option<Rgba> {
    let (channels, alpha) = match inner.split_once('/') {
        Some((channels, alpha)) => (channels, parse_percent(alpha)?),
        None => (inner, 1.0),
    };
    let parts: Vec<&str> = channels.split_whitespace().collect();
    let [l, c, h] = parts[..] else { return None };
    let lightness = parse_percent(l)?;
    let chroma = if c == "none" {
        0.0
    } else {
        c.parse::<f64>().ok()?
    };
    let hue = if h == "none" {
        0.0
    } else {
        h.trim_end_matches("deg").parse::<f64>().ok()?
    };
    let (r, g, b) = oklch_to_srgb(lightness, chroma, hue);
    Some(Rgba { r, g, b, a: alpha })
}

/// OKLCH to gamma-encoded sRGB (Björn Ottosson's OKLab matrices), clipped to the sRGB gamut.
pub fn oklch_to_srgb(lightness: f64, chroma: f64, hue_degrees: f64) -> (f64, f64, f64) {
    let hue = hue_degrees.to_radians();
    let (a, b) = (chroma * hue.cos(), chroma * hue.sin());
    let l_ = lightness + 0.396_337_777_4 * a + 0.215_803_757_3 * b;
    let m_ = lightness - 0.105_561_345_8 * a - 0.063_854_172_8 * b;
    let s_ = lightness - 0.089_484_177_5 * a - 1.291_485_548_0 * b;
    let (l, m, s) = (l_.powi(3), m_.powi(3), s_.powi(3));
    let linear = (
        4.076_741_662_1 * l - 3.307_711_591_3 * m + 0.230_969_929_2 * s,
        -1.268_438_004_6 * l + 2.609_757_401_1 * m - 0.341_319_396_5 * s,
        -0.004_196_086_3 * l - 0.703_418_614_7 * m + 1.707_614_701_0 * s,
    );
    let encode = |value: f64| {
        let value = value.clamp(0.0, 1.0);
        if value <= 0.003_130_8 {
            12.92 * value
        } else {
            1.055 * value.powf(1.0 / 2.4) - 0.055
        }
    };
    (encode(linear.0), encode(linear.1), encode(linear.2))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(color: Rgba) -> String {
        format!("{:08x}", color.to_u32())
    }

    #[test]
    fn converts_oklch_like_browsers() {
        // Tailwind's zinc-900 and blue-500, as Chromium paints them.
        assert_eq!(hex(parse_oklch("21% 0.006 285.885").unwrap()), "18181bff");
        assert_eq!(hex(parse_oklch("62.3% 0.214 259.815").unwrap()), "2b7fffff");
        assert_eq!(hex(parse_oklch("98.5% 0 none").unwrap()), "fafafaff");
    }

    #[test]
    fn resolves_vars_mixes_and_alpha_per_theme() {
        let mut properties = Properties::default();
        properties.add_stylesheet(
            "@theme { --color-white: #fff; --color-black: #000; }
             :root {
               --card: var(--color-white); /* comment; with a semicolon */
               --raised: color-mix(in srgb, var(--card) 20%, transparent);
               --half: color-mix(in srgb, var(--color-white) 50%, var(--color-black));
               @variant dark {
                 --card: --alpha(var(--color-white) / 3%);
               }
             }
             .other { --card: red; }",
        );
        assert_eq!(hex(properties.color("card", false).unwrap()), "ffffffff");
        assert_eq!(hex(properties.color("card", true).unwrap()), "ffffff08");
        assert_eq!(hex(properties.color("raised", false).unwrap()), "ffffff33");
        assert_eq!(hex(properties.color("half", false).unwrap()), "808080ff");
        assert_eq!(
            hex(properties
                .color("missing", false)
                .unwrap_or(Rgba::TRANSPARENT)),
            "00000000"
        );
    }
}
