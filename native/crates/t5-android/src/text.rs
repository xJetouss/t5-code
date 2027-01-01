//! Text: DM Sans (the font of the T5 phone and web apps) with the system fonts as fallback for
//! other scripts and symbols, laid out and drawn into a tiny-skia pixmap. Glyphs are rasterised
//! once per size and blended by hand.

use std::collections::HashMap;

use tiny_skia::{FillRule, Paint, PathBuilder, Pixmap, Transform};
use ttf_parser::{Face, GlyphId, OutlineBuilder};

static REGULAR: &[u8] =
    include_bytes!("../assets/fonts/DMSans_400Regular.ttf");
static MEDIUM: &[u8] =
    include_bytes!("../assets/fonts/DMSans_500Medium.ttf");
static BOLD: &[u8] =
    include_bytes!("../assets/fonts/DMSans_700Bold.ttf");
/// Monospace for code: the system's, or DM Sans when there is none.
const MONOSPACE: &[&str] = &[
    "/system/fonts/DroidSansMono.ttf",
    "/system/fonts/CutiveMono.ttf",
    "C:\\Windows\\Fonts\\consola.ttf",
    "/usr/share/fonts/liberation/LiberationMono-Regular.ttf",
];

#[derive(Clone, Copy, Default, PartialEq, Eq, Hash, Debug)]
pub enum Weight {
    #[default]
    Regular,
    Medium,
    Bold,
    Mono,
}

/// How far italic letters lean, per px of height: DM Sans comes without its own.
const SLANT: f32 = 0.2;

struct Glyph {
    left: i32,
    top: i32,
    width: u32,
    height: u32,
    coverage: Vec<u8>,
}

const PRIMARY: usize = 4;

pub struct Fonts {
    /// Regular, medium, bold and monospace, in [`Weight`] order.
    primary: Vec<Face<'static>>,
    fallbacks: Vec<Face<'static>>,
    /// (face index, glyph, size in 1/64 px, italic) → glyph; face index 0..4 primary, 4.. fallbacks.
    cache: HashMap<(usize, u16, u32, bool), Option<Glyph>>,
}

/// Fonts on Android that cover what DM Sans lacks (umlauts are in DM Sans).
const SYSTEM_FALLBACKS: &[&str] = &[
    "/system/fonts/Roboto-Regular.ttf",
    "/system/fonts/NotoSansSymbols-Regular-Subsetted.ttf",
    "/system/fonts/NotoSansSymbols-Regular-Subsetted2.ttf",
    "/system/fonts/NotoSansCJK-Regular.ttc",
    "/system/fonts/DroidSansFallback.ttf",
    // Windows and Linux, for tests on the desktop.
    "C:\\Windows\\Fonts\\segoeui.ttf",
    "C:\\Windows\\Fonts\\seguisym.ttf",
    "/usr/share/fonts/noto/NotoSans-Regular.ttf",
    "/usr/share/fonts/noto/NotoSansMath-Regular.ttf",
];

impl Fonts {
    pub fn load() -> Self {
        let fallbacks = SYSTEM_FALLBACKS
            .iter()
            .filter_map(|path| std::fs::read(path).ok())
            .filter_map(|bytes| {
                let bytes: &'static [u8] = Box::leak(bytes.into_boxed_slice());
                Face::parse(bytes, 0).ok()
            })
            .collect();
        let mono = MONOSPACE
            .iter()
            .filter_map(|path| std::fs::read(path).ok())
            .find_map(|bytes| {
                let bytes: &'static [u8] = Box::leak(bytes.into_boxed_slice());
                Face::parse(bytes, 0).ok()
            })
            .unwrap_or_else(|| Face::parse(REGULAR, 0).expect("DM Sans regular"));
        Self {
            primary: vec![
                Face::parse(REGULAR, 0).expect("DM Sans regular"),
                Face::parse(MEDIUM, 0).expect("DM Sans medium"),
                Face::parse(BOLD, 0).expect("DM Sans bold"),
                mono,
            ],
            fallbacks,
            cache: HashMap::new(),
        }
    }

    fn face(&self, index: usize) -> &Face<'static> {
        if index < PRIMARY {
            &self.primary[index]
        } else {
            &self.fallbacks[index - PRIMARY]
        }
    }

    /// The face that has `ch`, preferring the weight asked for.
    fn lookup(&self, ch: char, weight: Weight) -> Option<(usize, GlyphId)> {
        let first = weight as usize;
        for index in [first, 0] {
            if let Some(glyph) = self.face(index).glyph_index(ch) {
                return Some((index, glyph));
            }
        }
        (0..self.fallbacks.len())
            .map(|index| index + PRIMARY)
            .find_map(|index| self.face(index).glyph_index(ch).map(|glyph| (index, glyph)))
    }

    fn scale(&self, face: usize, size: f32) -> f32 {
        size / f32::from(self.face(face).units_per_em())
    }

    fn advance(&self, ch: char, size: f32, weight: Weight) -> f32 {
        match self.lookup(ch, weight) {
            Some((face, glyph)) => {
                f32::from(self.face(face).glyph_hor_advance(glyph).unwrap_or(0))
                    * self.scale(face, size)
            }
            None if ch == '\t' => size * 2.0,
            None if ch.is_control() => 0.0,
            None => size * 0.6,
        }
    }

    pub fn width(&self, text: &str, size: f32, weight: Weight) -> f32 {
        text.chars().map(|ch| self.advance(ch, size, weight)).sum()
    }

    /// Ascent above the baseline, in px.
    pub fn ascent(&self, size: f32) -> f32 {
        f32::from(self.primary[0].ascender()) * self.scale(0, size)
    }

    /// The baseline-to-baseline distance for `size`.
    pub fn line_height(&self, size: f32) -> f32 {
        let face = &self.primary[0];
        let height = f32::from(face.ascender() - face.descender() + face.line_gap());
        (height * self.scale(0, size)).ceil()
    }

    /// Breaks `text` into lines no wider than `max_width` (at spaces, else anywhere).
    pub fn wrap(&self, text: &str, size: f32, weight: Weight, max_width: f32) -> Vec<String> {
        self.wrap_at(text, size, weight, max_width)
            .into_iter()
            .map(|(_, line)| line)
            .collect()
    }

    /// [`Fonts::wrap`] with the byte each line starts at in `text`.
    pub fn wrap_at(
        &self,
        text: &str,
        size: f32,
        weight: Weight,
        max_width: f32,
    ) -> Vec<(usize, String)> {
        let mut lines = Vec::new();
        let mut at = 0;
        for paragraph in text.split('\n') {
            let mut start = at;
            let mut line = String::new();
            let mut width = 0.0;
            for word in paragraph.split_inclusive(' ') {
                let word_width = self.width(word, size, weight);
                if width + word_width <= max_width || line.is_empty() && word_width <= max_width {
                    line.push_str(word);
                    width += word_width;
                    at += word.len();
                    continue;
                }
                if !line.is_empty() {
                    lines.push((start, std::mem::take(&mut line).trim_end().to_owned()));
                    start = at;
                    width = 0.0;
                }
                // A word wider than the line breaks between characters.
                for ch in word.chars() {
                    let advance = self.advance(ch, size, weight);
                    if width + advance > max_width && !line.is_empty() {
                        lines.push((start, std::mem::take(&mut line)));
                        start = at;
                        width = 0.0;
                    }
                    line.push(ch);
                    width += advance;
                    at += ch.len_utf8();
                }
            }
            lines.push((start, line.trim_end().to_owned()));
            at += 1;
        }
        lines
    }

    /// Shortens `text` with "…" to fit `max_width`.
    pub fn ellipsize(&self, text: &str, size: f32, weight: Weight, max_width: f32) -> String {
        if self.width(text, size, weight) <= max_width {
            return text.to_owned();
        }
        let ellipsis = self.width("…", size, weight);
        let mut out = String::new();
        let mut width = 0.0;
        for ch in text.chars() {
            let advance = self.advance(ch, size, weight);
            if width + advance + ellipsis > max_width {
                break;
            }
            out.push(ch);
            width += advance;
        }
        out.trim_end().to_owned() + "…"
    }

    fn rasterize(&mut self, face_index: usize, glyph: GlyphId, size: f32, italic: bool) -> Option<&Glyph> {
        let key = (face_index, glyph.0, (size * 64.0) as u32, italic);
        if !self.cache.contains_key(&key) {
            let rendered = render_glyph(self.face(face_index), glyph, self.scale(face_index, size), if italic { SLANT } else { 0.0 });
            self.cache.insert(key, rendered);
        }
        self.cache.get(&key).and_then(Option::as_ref)
    }

    /// Draws one line of text with its baseline at `y`; returns its width.
    pub fn draw(
        &mut self,
        pixmap: &mut Pixmap,
        text: &str,
        x: f32,
        y: f32,
        size: f32,
        weight: Weight,
        color: u32,
    ) -> f32 {
        self.draw_line(pixmap, text, (x, y), size, weight, color, false)
    }

    /// As [`Fonts::draw`], with leaning letters.
    pub fn draw_italic(
        &mut self,
        pixmap: &mut Pixmap,
        text: &str,
        x: f32,
        y: f32,
        size: f32,
        weight: Weight,
        color: u32,
    ) -> f32 {
        self.draw_line(pixmap, text, (x, y), size, weight, color, true)
    }

    fn draw_line(
        &mut self,
        pixmap: &mut Pixmap,
        text: &str,
        (x, y): (f32, f32),
        size: f32,
        weight: Weight,
        color: u32,
        italic: bool,
    ) -> f32 {
        let mut pen = x;
        for ch in text.chars() {
            let Some((face, glyph)) = self.lookup(ch, weight) else {
                pen += self.advance(ch, size, weight);
                continue;
            };
            let advance = f32::from(self.face(face).glyph_hor_advance(glyph).unwrap_or(0))
                * self.scale(face, size);
            let origin_x = pen.round() as i32;
            let origin_y = y.round() as i32;
            if let Some(rendered) = self.rasterize(face, glyph, size, italic) {
                blend(pixmap, rendered, origin_x, origin_y, color);
            }
            pen += advance;
        }
        pen - x
    }
}

struct Outline {
    builder: PathBuilder,
    scale: f32,
    slant: f32,
    dx: f32,
    dy: f32,
}

impl Outline {
    fn point(&self, x: f32, y: f32) -> (f32, f32) {
        ((x + y * self.slant) * self.scale - self.dx, -y * self.scale - self.dy)
    }
}

impl OutlineBuilder for Outline {
    fn move_to(&mut self, x: f32, y: f32) {
        let (x, y) = self.point(x, y);
        self.builder.move_to(x, y);
    }
    fn line_to(&mut self, x: f32, y: f32) {
        let (x, y) = self.point(x, y);
        self.builder.line_to(x, y);
    }
    fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
        let (x1, y1) = self.point(x1, y1);
        let (x, y) = self.point(x, y);
        self.builder.quad_to(x1, y1, x, y);
    }
    fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
        let (x1, y1) = self.point(x1, y1);
        let (x2, y2) = self.point(x2, y2);
        let (x, y) = self.point(x, y);
        self.builder.cubic_to(x1, y1, x2, y2, x, y);
    }
    fn close(&mut self) {
        self.builder.close();
    }
}

fn render_glyph(face: &Face, glyph: GlyphId, scale: f32, slant: f32) -> Option<Glyph> {
    let bounds = face.glyph_bounding_box(glyph)?;
    let left = ((f32::from(bounds.x_min) + f32::from(bounds.y_min.min(0)) * slant) * scale).floor() as i32 - 1;
    let right = ((f32::from(bounds.x_max) + f32::from(bounds.y_max.max(0)) * slant) * scale).ceil() as i32 + 1;
    let top = (-f32::from(bounds.y_max) * scale).floor() as i32 - 1;
    let bottom = (-f32::from(bounds.y_min) * scale).ceil() as i32 + 1;
    let (width, height) = ((right - left).max(1) as u32, (bottom - top).max(1) as u32);
    let mut outline = Outline {
        builder: PathBuilder::new(),
        scale,
        slant,
        dx: left as f32,
        dy: top as f32,
    };
    face.outline_glyph(glyph, &mut outline)?;
    let path = outline.builder.finish()?;
    let mut canvas = Pixmap::new(width, height)?;
    let mut paint = Paint::default();
    paint.set_color_rgba8(255, 255, 255, 255);
    paint.anti_alias = true;
    canvas.fill_path(
        &path,
        &paint,
        FillRule::Winding,
        Transform::identity(),
        None,
    );
    let coverage = canvas
        .data()
        .chunks_exact(4)
        .map(|pixel| pixel[3])
        .collect();
    Some(Glyph {
        left,
        top,
        width,
        height,
        coverage,
    })
}

/// Blends a glyph's coverage in `color` (0xRRGGBBAA) onto premultiplied RGBA pixels.
fn blend(pixmap: &mut Pixmap, glyph: &Glyph, x: i32, y: i32, color: u32) {
    let (target_width, target_height) = (pixmap.width() as i32, pixmap.height() as i32);
    let [red, green, blue, alpha] = color.to_be_bytes().map(u32::from);
    let data = pixmap.data_mut();
    let left = x + glyph.left;
    let (from, to) = ((-left).max(0), (target_width - left).min(glyph.width as i32));
    if from >= to {
        return;
    }
    for row in 0..glyph.height as i32 {
        let ty = y + glyph.top + row;
        if ty < 0 || ty >= target_height {
            continue;
        }
        let line = (row * glyph.width as i32) as usize;
        let coverage = &glyph.coverage[line + from as usize..line + to as usize];
        let start = ((ty * target_width + left + from) * 4) as usize;
        let pixels = data[start..start + coverage.len() * 4].chunks_exact_mut(4);
        for (pixel, coverage) in pixels.zip(coverage) {
            // Most of a glyph's box is empty, most of the rest full.
            if *coverage == 0 {
                continue;
            }
            let a = u32::from(*coverage) * alpha / 255;
            if a == 255 {
                pixel.copy_from_slice(&[red as u8, green as u8, blue as u8, 255]);
                continue;
            }
            for (channel, source) in pixel.iter_mut().zip([red, green, blue, 255]) {
                *channel = ((source * a + u32::from(*channel) * (255 - a)) / 255) as u8;
            }
        }
    }
}
