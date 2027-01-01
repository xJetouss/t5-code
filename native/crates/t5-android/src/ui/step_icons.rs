//! The icons of a turn's steps, the same lucide marks the desktop's work log shows.

use tiny_skia::Pixmap;

use super::App;

fn body(name: &str) -> &'static str {
    match name {
        "terminal" => "<path d='M12 19h8'/><path d='m4 17 6-6-6-6'/>",
        "brain" => "<path d='M12 18V5'/><path d='M15 13a4.17 4.17 0 0 1-3-4 4.17 4.17 0 0 1-3 4'/><path d='M17.598 6.5A3 3 0 1 0 12 5a3 3 0 1 0-5.598 1.5'/><path d='M17.997 5.125a4 4 0 0 1 2.526 5.77'/><path d='M18 18a4 4 0 0 0 2-7.464'/><path d='M19.967 17.483A4 4 0 1 1 12 18a4 4 0 1 1-7.967-.517'/><path d='M6 18a4 4 0 0 1-2-7.464'/><path d='M6.003 5.125a4 4 0 0 0-2.526 5.77'/>",
        "minimize-2" => "<path d='m14 10 7-7'/><path d='M20 10h-6V4'/><path d='m3 21 7-7'/><path d='M4 14h6v6'/>",
        "square-pen" => "<path d='M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7'/><path d='M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z'/>",
        "search" => "<path d='m21 21-4.34-4.34'/><circle cx='11' cy='11' r='8'/>",
        "globe" => "<circle cx='12' cy='12' r='10'/><path d='M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20'/><path d='M2 12h20'/>",
        "bot" => "<path d='M12 8V4H8'/><rect width='16' height='12' x='4' y='8' rx='2'/><path d='M2 14h2'/><path d='M20 14h2'/><path d='M15 13v2'/><path d='M9 13v2'/>",
        "eye" => "<path d='M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0'/><circle cx='12' cy='12' r='3'/>",
        "wrench" => "<path d='M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z'/>",
        "circle-alert" => "<circle cx='12' cy='12' r='10'/><line x1='12' x2='12' y1='8' y2='12'/><line x1='12' x2='12.01' y1='16' y2='16'/>",
        "list-todo" => "<path d='M13 5h8'/><path d='M13 12h8'/><path d='M13 19h8'/><path d='m3 17 2 2 4-4'/><rect x='3' y='4' width='6' height='6' rx='1'/>",
        "code-xml" => "<path d='m18 16 4-4-4-4'/><path d='m6 8-4 4 4 4'/><path d='m14.5 4-5 16'/>",
        "zap" => "<path d='M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z'/>",
        "message-circle" => "<path d='M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719'/>",
        "smartphone" => "<rect width='14' height='20' x='5' y='2' rx='2' ry='2'/><path d='M12 18h.01'/>",
        "image" => "<rect width='18' height='18' x='3' y='3' rx='2' ry='2'/><circle cx='9' cy='9' r='2'/><path d='m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21'/>",
        "browser" => "<path d='M8.5 19H7.2C4.4 19 3 17.5 3 14.6V7.4C3 4.5 4.5 3 7.4 3h8.2C18.5 3 20 4.5 20 7.4v2.4M11.2 7.2h4.3M7.4 7.2h.01'/><path d='m12.4 11.4 7.5 2.6-3.4 1.6-1.5 3.6z' fill='currentColor'/>",
        "copy" => "<rect width='14' height='14' x='8' y='8' rx='2' ry='2'/><path d='M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'/>",
        "info" => "<circle cx='12' cy='12' r='10'/><path d='M12 16v-4'/><path d='M12 8h.01'/>",
        "lightbulb" => "<path d='M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5'/><path d='M9 18h6'/><path d='M10 22h4'/>",
        _ => "",
    }
}

impl App {
    /// The step icon `name` centred on (`cx`, `cy`).
    pub(super) fn draw_step_icon(&mut self, pixmap: &mut Pixmap, name: &str, cx: f32, cy: f32, size: f32, rgba: u32) {
        let tone = format!("#{:06x}", rgba >> 8);
        let source = format!(
            "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' color='{tone}' fill='none' stroke='{tone}' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'>{}</svg>",
            body(name)
        );
        self.draw_logo(pixmap, &source, cx, cy, size);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_step_icon_draws() {
        for name in ["copy", "info", "lightbulb", "terminal", "brain", "minimize-2", "square-pen", "search", "globe", "bot", "eye", "wrench", "circle-alert", "list-todo", "code-xml", "zap", "message-circle", "smartphone", "image", "browser"] {
            let mut app = App::new(std::env::temp_dir().join("t5-android-icons"), 1.0, true);
            let mut pixmap = Pixmap::new(24, 24).unwrap();
            app.draw_step_icon(&mut pixmap, name, 12.0, 12.0, 24.0, 0xffff_ffff);
            assert!(pixmap.pixels().iter().filter(|pixel| pixel.alpha() > 100).count() > 20, "{name}");
        }
    }
}
