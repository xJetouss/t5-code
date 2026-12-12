//! A QR code encoder for short links: byte mode, error correction level M, versions 1 to 10,
//! the mask with the lowest penalty. Enough for the APK download link in Settings › Connections.

/// Error correction codewords per block and the data codewords of each block, level M.
const BLOCKS_M: [(usize, &[usize]); 10] = [
    (10, &[16]),
    (16, &[28]),
    (26, &[44]),
    (18, &[32, 32]),
    (24, &[43, 43]),
    (16, &[27, 27, 27, 27]),
    (18, &[31, 31, 31, 31]),
    (22, &[38, 38, 39, 39]),
    (22, &[36, 36, 36, 37, 37]),
    (26, &[43, 43, 43, 43, 44]),
];

/// A square of modules, `true` for dark.
pub struct QrCode {
    pub size: usize,
    modules: Vec<bool>,
    function: Vec<bool>,
}

impl QrCode {
    pub fn dark(&self, x: usize, y: usize) -> bool {
        self.modules[y * self.size + x]
    }

    /// The smallest version that holds `data`, or `None` past version 10.
    pub fn encode(data: &[u8]) -> Option<QrCode> {
        let (version, (ec, blocks)) = BLOCKS_M.iter().enumerate().find_map(|(index, entry)| {
            let version = index + 1;
            let count_bits = if version < 10 { 8 } else { 16 };
            let capacity: usize = entry.1.iter().sum();
            (4 + count_bits + data.len() * 8 <= capacity * 8).then_some((version, *entry))
        })?;
        let capacity: usize = blocks.iter().sum();
        let mut bits = Bits::default();
        bits.push(0b0100, 4);
        bits.push(data.len() as u32, if version < 10 { 8 } else { 16 });
        for byte in data {
            bits.push(u32::from(*byte), 8);
        }
        let room = capacity * 8 - bits.0.len();
        bits.push(0, room.min(4));
        while bits.0.len() % 8 != 0 {
            bits.0.push(false);
        }
        let mut codewords: Vec<u8> = bits
            .0
            .chunks(8)
            .map(|byte| byte.iter().fold(0u8, |acc, bit| acc << 1 | u8::from(*bit)))
            .collect();
        for pad in [0xEC, 0x11].iter().cycle() {
            if codewords.len() >= capacity {
                break;
            }
            codewords.push(*pad);
        }
        let interleaved = interleave(&codewords, ec, blocks);
        let size = version * 4 + 17;
        let mut code = QrCode {
            size,
            modules: vec![false; size * size],
            function: vec![false; size * size],
        };
        code.draw_function_patterns(version);
        code.draw_codewords(&interleaved);
        let mut best: Option<(u32, Vec<bool>)> = None;
        for mask in 0..8 {
            let mut candidate = QrCode {
                size,
                modules: code.modules.clone(),
                function: code.function.clone(),
            };
            candidate.apply_mask(mask);
            candidate.draw_format(mask);
            let penalty = candidate.penalty();
            if best.as_ref().is_none_or(|(known, _)| penalty < *known) {
                best = Some((penalty, candidate.modules));
            }
        }
        code.modules = best?.1;
        Some(code)
    }

    fn set(&mut self, x: usize, y: usize, dark: bool) {
        self.modules[y * self.size + x] = dark;
        self.function[y * self.size + x] = true;
    }

    fn draw_function_patterns(&mut self, version: usize) {
        let size = self.size;
        for index in 0..size {
            self.set(6, index, index % 2 == 0);
            self.set(index, 6, index % 2 == 0);
        }
        for (x, y) in [(3, 3), (size - 4, 3), (3, size - 4)] {
            for dy in -4i32..=4 {
                for dx in -4i32..=4 {
                    let (px, py) = (x as i32 + dx, y as i32 + dy);
                    if px < 0 || py < 0 || px >= size as i32 || py >= size as i32 {
                        continue;
                    }
                    let distance = dx.abs().max(dy.abs());
                    self.set(px as usize, py as usize, distance != 2 && distance != 4);
                }
            }
        }
        let positions = alignment_positions(version);
        for &y in &positions {
            for &x in &positions {
                let corner = (x == 6 && y == 6)
                    || (x == 6 && y == size - 7)
                    || (x == size - 7 && y == 6);
                if corner {
                    continue;
                }
                for dy in -2i32..=2 {
                    for dx in -2i32..=2 {
                        let distance = dx.abs().max(dy.abs());
                        self.set(
                            (x as i32 + dx) as usize,
                            (y as i32 + dy) as usize,
                            distance != 1,
                        );
                    }
                }
            }
        }
        // Reserve the format areas; `draw_format` fills them per mask.
        self.draw_format(0);
        if version >= 7 {
            let mut remainder = version as u32;
            for _ in 0..12 {
                remainder = (remainder << 1) ^ ((remainder >> 11) * 0x1F25);
            }
            let bits = (version as u32) << 12 | remainder;
            for index in 0..18 {
                let dark = (bits >> index) & 1 == 1;
                let (a, b) = (size - 11 + index % 3, index / 3);
                self.set(a, b, dark);
                self.set(b, a, dark);
            }
        }
    }

    fn draw_format(&mut self, mask: u32) {
        // Level M is 0b00.
        let data = mask;
        let mut remainder = data;
        for _ in 0..10 {
            remainder = (remainder << 1) ^ ((remainder >> 9) * 0x537);
        }
        let bits = (data << 10 | remainder) ^ 0x5412;
        let bit = |index: u32| (bits >> index) & 1 == 1;
        let size = self.size;
        for index in 0..=5 {
            self.set(8, index, bit(index as u32));
        }
        self.set(8, 7, bit(6));
        self.set(8, 8, bit(7));
        self.set(7, 8, bit(8));
        for index in 9..15 {
            self.set(14 - index, 8, bit(index as u32));
        }
        for index in 0..8 {
            self.set(size - 1 - index, 8, bit(index as u32));
        }
        for index in 8..15 {
            self.set(8, size - 15 + index, bit(index as u32));
        }
        self.set(8, size - 8, true);
    }

    fn draw_codewords(&mut self, data: &[u8]) {
        let size = self.size as i32;
        let mut index = 0usize;
        let mut right = size - 1;
        while right >= 1 {
            if right == 6 {
                right = 5;
            }
            for vertical in 0..size {
                for column in 0..2 {
                    let x = (right - column) as usize;
                    let upward = (right + 1) & 2 == 0;
                    let y = if upward { size - 1 - vertical } else { vertical } as usize;
                    if self.function[y * self.size + x] {
                        continue;
                    }
                    if index < data.len() * 8 {
                        self.modules[y * self.size + x] = (data[index >> 3] >> (7 - (index & 7))) & 1 == 1;
                        index += 1;
                    }
                }
            }
            right -= 2;
        }
    }

    fn apply_mask(&mut self, mask: u32) {
        for y in 0..self.size {
            for x in 0..self.size {
                if self.function[y * self.size + x] {
                    continue;
                }
                let flip = match mask {
                    0 => (x + y) % 2 == 0,
                    1 => y % 2 == 0,
                    2 => x % 3 == 0,
                    3 => (x + y) % 3 == 0,
                    4 => (x / 3 + y / 2) % 2 == 0,
                    5 => x * y % 2 + x * y % 3 == 0,
                    6 => (x * y % 2 + x * y % 3) % 2 == 0,
                    _ => ((x + y) % 2 + x * y % 3) % 2 == 0,
                };
                if flip {
                    self.modules[y * self.size + x] ^= true;
                }
            }
        }
    }

    fn penalty(&self) -> u32 {
        let size = self.size;
        let mut penalty = 0;
        let line = |get: &dyn Fn(usize) -> bool| {
            let mut score = 0;
            let mut run = 1;
            for index in 1..size {
                if get(index) == get(index - 1) {
                    run += 1;
                } else {
                    if run >= 5 {
                        score += run - 2;
                    }
                    run = 1;
                }
            }
            if run >= 5 {
                score += run - 2;
            }
            let finder = [true, false, true, true, true, false, true];
            for start in 0..size.saturating_sub(10) {
                let matches = |offset: usize| (0..7).all(|at| get(start + offset + at) == finder[at]);
                let light = |from: usize| (from..from + 4).all(|at| !get(at));
                if (matches(0) && light(start + 7)) || (light(start) && matches(4)) {
                    score += 40;
                }
            }
            score as u32
        };
        for y in 0..size {
            penalty += line(&|x| self.dark(x, y));
        }
        for x in 0..size {
            penalty += line(&|y| self.dark(x, y));
        }
        for y in 0..size - 1 {
            for x in 0..size - 1 {
                let color = self.dark(x, y);
                if color == self.dark(x + 1, y)
                    && color == self.dark(x, y + 1)
                    && color == self.dark(x + 1, y + 1)
                {
                    penalty += 3;
                }
            }
        }
        let dark = self.modules.iter().filter(|dark| **dark).count();
        let total = size * size;
        let deviation = (dark * 20).abs_diff(total * 10) / total;
        penalty + deviation as u32 * 10
    }
}

#[derive(Default)]
struct Bits(Vec<bool>);

impl Bits {
    fn push(&mut self, value: u32, count: usize) {
        for index in (0..count).rev() {
            self.0.push((value >> index) & 1 == 1);
        }
    }
}

fn alignment_positions(version: usize) -> Vec<usize> {
    match version {
        1 => vec![],
        2..=6 => vec![6, version * 4 + 10],
        7 => vec![6, 22, 38],
        8 => vec![6, 24, 42],
        9 => vec![6, 26, 46],
        _ => vec![6, 28, 50],
    }
}

/// Splits the data into its blocks, adds Reed-Solomon codewords and interleaves both.
fn interleave(data: &[u8], ec: usize, blocks: &[usize]) -> Vec<u8> {
    let generator = rs_generator(ec);
    let mut split = Vec::new();
    let mut at = 0;
    for &length in blocks {
        let block = &data[at..at + length];
        at += length;
        split.push((block.to_vec(), rs_remainder(block, &generator)));
    }
    let longest = blocks.iter().copied().max().unwrap_or(0);
    let mut out = Vec::new();
    for index in 0..longest {
        for (block, _) in &split {
            if let Some(byte) = block.get(index) {
                out.push(*byte);
            }
        }
    }
    for index in 0..ec {
        for (_, check) in &split {
            out.push(check[index]);
        }
    }
    out
}

fn gf_multiply(mut left: u8, mut right: u8) -> u8 {
    let mut product = 0u8;
    while right != 0 {
        if right & 1 == 1 {
            product ^= left;
        }
        let carry = left & 0x80 != 0;
        left <<= 1;
        if carry {
            left ^= 0x1D;
        }
        right >>= 1;
    }
    product
}

fn rs_generator(degree: usize) -> Vec<u8> {
    let mut coefficients = vec![0u8; degree];
    coefficients[degree - 1] = 1;
    let mut root = 1u8;
    for _ in 0..degree {
        for index in 0..degree {
            coefficients[index] = gf_multiply(coefficients[index], root);
            if index + 1 < degree {
                coefficients[index] ^= coefficients[index + 1];
            }
        }
        root = gf_multiply(root, 2);
    }
    coefficients
}

fn rs_remainder(data: &[u8], generator: &[u8]) -> Vec<u8> {
    let mut remainder = vec![0u8; generator.len()];
    for &byte in data {
        let factor = byte ^ remainder.remove(0);
        remainder.push(0);
        for (slot, coefficient) in remainder.iter_mut().zip(generator) {
            *slot ^= gf_multiply(*coefficient, factor);
        }
    }
    remainder
}

#[cfg(test)]
mod tests {
    use super::QrCode;

    fn decode(text: &str) -> String {
        let code = QrCode::encode(text.as_bytes()).expect("fits");
        let scale = 4;
        let width = (code.size + 8) * scale;
        let mut image = rqrr::PreparedImage::prepare_from_greyscale(width, width, |x, y| {
            let (mx, my) = (x / scale, y / scale);
            let dark = (4..code.size + 4).contains(&mx)
                && (4..code.size + 4).contains(&my)
                && code.dark(mx - 4, my - 4);
            if dark { 0 } else { 255 }
        });
        let grids = image.detect_grids();
        assert_eq!(grids.len(), 1, "one code for {text:?}");
        grids[0].decode().expect("decodes").1
    }

    #[test]
    fn round_trips_through_a_decoder() {
        for text in [
            "a",
            "https://github.com/xJetouss/t5-code/releases/latest/download/T5-Code-android.apk",
            &"x".repeat(150),
            &"long link ".repeat(20),
        ] {
            assert_eq!(decode(text), text);
        }
    }
}
