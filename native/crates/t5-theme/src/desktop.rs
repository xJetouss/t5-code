//! The desktop's theme as the server shares it (`settings.desktopTheme`): colours by theme role
//! (`canvas`, `text`, `accentSurface`, …), mapped onto [`Palette`] the way `index.css` maps the
//! `--app-theme-*` variables onto the app's tokens.

use std::collections::HashMap;

use crate::Palette;
use crate::css::Properties;

/// Palette tokens and the theme role each takes, from `html[data-theme-id]` in `index.css`.
/// Tokens a theme cannot set (info, success) keep the stock colour.
const ROLES: &[(&str, &str)] = &[
    ("background", "canvas"),
    ("foreground", "text"),
    ("card", "surface"),
    ("card-foreground", "text"),
    ("popover", "surfaceOverlay"),
    ("popover-foreground", "text"),
    ("primary", "messageAction"),
    ("primary-foreground", "messageActionForeground"),
    ("secondary", "secondary"),
    ("secondary-foreground", "secondaryForeground"),
    ("muted", "muted"),
    ("muted-foreground", "mutedForeground"),
    ("accent", "accentSurface"),
    ("accent-foreground", "accentSurfaceForeground"),
    ("destructive", "error"),
    ("destructive-foreground", "errorForeground"),
    ("border", "border"),
    ("input", "input"),
    ("ring", "focus"),
    ("warning", "warning"),
    ("warning-foreground", "warningForeground"),
    ("sidebar", "sidebar"),
    ("sidebar-foreground", "sidebarForeground"),
    ("sidebar-border", "sidebarBorder"),
    ("sidebar-row-hover", "sidebarRowHover"),
    ("sidebar-row-active", "sidebarRowActive"),
    ("surface-raised", "surfaceRaised"),
    ("message-surface", "messageSurface"),
    ("message-foreground", "messageForeground"),
    ("message-action", "messageAction"),
    ("message-action-foreground", "messageActionForeground"),
    ("secondary-label", "secondaryLabel"),
];

fn slot<'a>(palette: &'a mut Palette, token: &str) -> Option<&'a mut u32> {
    Some(match token {
        "background" => &mut palette.background,
        "foreground" => &mut palette.foreground,
        "card" => &mut palette.card,
        "card-foreground" => &mut palette.card_foreground,
        "popover" => &mut palette.popover,
        "popover-foreground" => &mut palette.popover_foreground,
        "primary" => &mut palette.primary,
        "primary-foreground" => &mut palette.primary_foreground,
        "secondary" => &mut palette.secondary,
        "secondary-foreground" => &mut palette.secondary_foreground,
        "muted" => &mut palette.muted,
        "muted-foreground" => &mut palette.muted_foreground,
        "accent" => &mut palette.accent,
        "accent-foreground" => &mut palette.accent_foreground,
        "destructive" => &mut palette.destructive,
        "destructive-foreground" => &mut palette.destructive_foreground,
        "border" => &mut palette.border,
        "input" => &mut palette.input,
        "ring" => &mut palette.ring,
        "warning" => &mut palette.warning,
        "warning-foreground" => &mut palette.warning_foreground,
        "sidebar" => &mut palette.sidebar,
        "sidebar-foreground" => &mut palette.sidebar_foreground,
        "sidebar-border" => &mut palette.sidebar_border,
        "sidebar-row-hover" => &mut palette.sidebar_row_hover,
        "sidebar-row-active" => &mut palette.sidebar_row_active,
        "surface-raised" => &mut palette.surface_raised,
        "message-surface" => &mut palette.message_surface,
        "message-foreground" => &mut palette.message_foreground,
        "message-action" => &mut palette.message_action,
        "message-action-foreground" => &mut palette.message_action_foreground,
        "secondary-label" => &mut palette.secondary_label,
        _ => return None,
    })
}

/// `base` with every token the theme's roles set; colours that do not parse keep the base.
pub fn palette_from_roles(base: Palette, roles: &HashMap<String, String>) -> Palette {
    let mut properties = Properties::default();
    for (role, value) in roles {
        properties.light.insert(role.clone(), value.clone());
    }
    let mut palette = base;
    for (token, role) in ROLES {
        if let (Some(color), Some(target)) = (properties.color(role, false), slot(&mut palette, token))
        {
            *target = color.to_u32();
        }
    }
    palette
}

/// Whether text on this colour should be light, by its relative luminance.
pub fn is_dark(color: u32) -> bool {
    let channel = |shift: u32| {
        let value = ((color >> shift) & 0xff) as f64 / 255.0;
        if value <= 0.04045 {
            value / 12.92
        } else {
            ((value + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * channel(24) + 0.7152 * channel(16) + 0.0722 * channel(8) < 0.18
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roles_override_the_stock_palette() {
        let roles = HashMap::from([
            ("canvas".to_owned(), "#102030".to_owned()),
            ("text".to_owned(), "oklch(1 0 0)".to_owned()),
            ("messageAction".to_owned(), "rgb(255 0 0)".to_owned()),
            ("border".to_owned(), "not a colour".to_owned()),
        ]);
        let palette = palette_from_roles(crate::DARK, &roles);
        assert_eq!(palette.background, 0x102030ff);
        assert_eq!(palette.foreground, 0xffffffff);
        assert_eq!(palette.card_foreground, 0xffffffff);
        assert_eq!(palette.primary, 0xff0000ff);
        assert_eq!(palette.message_action, 0xff0000ff);
        assert_eq!(palette.border, crate::DARK.border);
        assert_eq!(palette.success, crate::DARK.success);
    }

    #[test]
    fn luminance_tells_dark_from_light() {
        assert!(is_dark(0x000000ff));
        assert!(is_dark(0x102030ff));
        assert!(!is_dark(0xfcfcfcff));
    }
}
