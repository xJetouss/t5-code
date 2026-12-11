//! QR codes in grey camera frames (rqrr), for pairing by scanning the code the computer shows.

/// A grey camera frame, upright.
pub struct Frame {
    pub width: u32,
    pub height: u32,
    pub luma: Vec<u8>,
}

/// Finds a QR code in a frame; its text.
pub fn decode(frame: &Frame) -> Option<String> {
    let width = frame.width as usize;
    let mut image =
        rqrr::PreparedImage::prepare_from_greyscale(width, frame.height as usize, |x, y| {
            frame.luma[y * width + x]
        });
    image
        .detect_grids()
        .into_iter()
        .find_map(|grid| grid.decode().ok().map(|(_, text)| text))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The code drawn the way a camera sees it: grey, small, turned and with a soft edge.
    #[test]
    fn decodes_a_pairing_code() {
        let rows: Vec<&[u8]> = include_str!("qr-test.txt")
            .lines()
            .map(str::as_bytes)
            .collect();
        let modules = rows.len();
        let (scale, margin) = (7usize, 30usize);
        let size = modules * scale + 2 * margin;
        let mut luma = vec![200u8; size * size];
        for y in 0..size {
            for x in 0..size {
                // Turned a quarter, as a phone's sensor delivers it.
                let (mx, my) = (
                    y.wrapping_sub(margin) / scale,
                    (size - 1 - x).wrapping_sub(margin) / scale,
                );
                if mx < modules && my < modules && rows[my][mx] == b'#' {
                    luma[y * size + x] = 40;
                }
            }
        }
        let frame = Frame {
            width: size as u32,
            height: size as u32,
            luma,
        };
        assert_eq!(
            decode(&frame).as_deref(),
            Some("http://10.0.2.2:3799/pair#token=TESTTOKEN")
        );
    }
}
