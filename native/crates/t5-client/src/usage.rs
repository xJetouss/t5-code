//! Subscription limits as the web Usage page shows them (`UsageLimits`, `@t3tools/shared/usageLimits`):
//! per provider, each window's share left, a pace mark where even spending would be, and when it
//! resets. The server reads them; `server.refreshProviders {limitsOnly}` asks it to read again.

use serde_json::Value;

use crate::iso_millis;

const MINUTE: f64 = 60_000.0;

#[derive(Clone, Debug, PartialEq)]
pub struct UsageWindow {
    pub id: String,
    /// "5 hour", "Weekly", … as the provider names it.
    pub label: String,
    pub used_percent: f64,
    pub resets_at: Option<i64>,
    pub window_mins: Option<f64>,
    pub amount_text: Option<String>,
    pub uncapped: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ProviderLimits {
    pub instance_id: String,
    pub name: String,
    pub driver: String,
    /// The bar color: the instance's accent, else the driver's.
    pub color: u32,
    pub windows: Vec<UsageWindow>,
    /// Why there are no numbers, when the server says.
    pub notice: Option<String>,
    /// "Manage usage" link, e.g. ChatGPT's usage page.
    pub external: Option<(String, String)>,
}

/// `PROVIDER_PRESENTATION` colors; Codex and Grok use the foreground there.
fn driver_color(driver: &str) -> u32 {
    match driver {
        "claudeAgent" => 0xd97757ff,
        "cursor" => 0x8b8b8bff,
        "opencode" => 0x5b9bbdff,
        "antigravity" => 0x8c7bd1ff,
        "pi" => 0x4d9f8aff,
        "muse" => 0x0866ffff,
        _ => 0xe4e4e7ff,
    }
}

/// `#rrggbb` to RGBA.
fn accent(value: &Value) -> Option<u32> {
    let hex = value.as_str()?.trim().strip_prefix('#')?;
    (hex.len() == 6)
        .then(|| u32::from_str_radix(hex, 16).ok())
        .flatten()
        .map(|rgb| (rgb << 8) | 0xff)
}

/// The providers in a server config (or a `{providers}` reply) that report limits.
pub fn parse_limits(config: &Value) -> Vec<ProviderLimits> {
    config["providers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|provider| provider["enabled"] != false)
        .filter_map(|provider| {
            let limits = provider["usageLimits"].as_object()?;
            let driver = provider["driver"].as_str().unwrap_or_default().to_owned();
            let windows: Vec<UsageWindow> = limits
                .get("windows")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|window| UsageWindow {
                    id: window["id"].as_str().unwrap_or_default().to_owned(),
                    label: window["label"].as_str().unwrap_or_default().to_owned(),
                    used_percent: window["usedPercent"].as_f64().unwrap_or(0.0),
                    resets_at: window["resetsAt"].as_str().and_then(iso_millis),
                    window_mins: window["windowDurationMins"].as_f64(),
                    amount_text: window["amountText"].as_str().map(str::to_owned),
                    uncapped: window["uncapped"] == true,
                })
                .collect();
            let notice = if limits.get("needsUsageAccess").is_some_and(|v| v == true) {
                Some("Allow usage access to read this provider's limits.".to_owned())
            } else {
                limits.get("unavailable").map(|unavailable| {
                    unavailable["message"]
                        .as_str()
                        .unwrap_or("Limits could not be read.")
                        .to_owned()
                })
            };
            let external = limits.get("externalUsage").and_then(|link| {
                Some((link["label"].as_str()?.to_owned(), link["url"].as_str()?.to_owned()))
            });
            // Providers that report nothing used and no limit stay off the page.
            if windows.iter().all(|window| window.uncapped) && notice.is_none() && external.is_none() {
                return None;
            }
            Some(ProviderLimits {
                instance_id: provider["instanceId"].as_str().unwrap_or_default().to_owned(),
                name: provider["displayName"]
                    .as_str()
                    .or(provider["driver"].as_str())
                    .unwrap_or_default()
                    .to_owned(),
                color: accent(&provider["accentColor"]).unwrap_or_else(|| driver_color(&driver)),
                driver,
                windows,
                notice,
                external,
            })
        })
        .collect()
}

/// `remainingPercent`.
pub fn remaining_percent(window: &UsageWindow) -> f64 {
    (100.0 - window.used_percent.clamp(0.0, 100.0)).round()
}

fn elapsed_share(window: &UsageWindow, now: i64) -> Option<f64> {
    let resets_at = window.resets_at? as f64;
    let length = window.window_mins? * MINUTE;
    if length <= 0.0 {
        return None;
    }
    Some(((now as f64 - (resets_at - length)) / length).clamp(0.0, 1.0))
}

/// `paceRemainingPercent`: how much of the window is left, where the pace mark goes.
pub fn pace_remaining_percent(window: &UsageWindow, now: i64) -> Option<f64> {
    elapsed_share(window, now).map(|elapsed| ((1.0 - elapsed) * 100.0).round())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pace {
    Ahead,
    On,
    Under,
}

/// `paceOf`: more than 5 points over or under even spending.
pub fn pace(window: &UsageWindow, now: i64) -> Option<Pace> {
    let gap = window.used_percent - elapsed_share(window, now)? * 100.0;
    Some(if gap > 5.0 {
        Pace::Ahead
    } else if gap < -5.0 {
        Pace::Under
    } else {
        Pace::On
    })
}

/// `formatDuration`: 2d 3h, 4h 10m, 7m.
pub fn format_duration(ms: i64) -> String {
    let remaining = ms.max(0);
    let (day, hour, minute) = (86_400_000, 3_600_000, 60_000);
    let days = remaining / day;
    let hours = remaining % day / hour;
    let minutes = remaining % hour / minute;
    if days > 0 {
        format!("{days}d {hours}h")
    } else if hours > 0 {
        format!("{hours}h {minutes}m")
    } else {
        format!("{minutes}m")
    }
}

/// `formatResetsIn`.
pub fn resets_in(window: &UsageWindow, now: i64) -> Option<String> {
    let left = window.resets_at? - now;
    Some(if left <= 0 {
        "resets now".into()
    } else if left < 60_000 {
        "Resets in under a minute".into()
    } else {
        format!("resets in {}", format_duration(left))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn limits_read_like_the_web_page() {
        let config = json!({"providers": [
            {"instanceId": "claude", "driver": "claudeAgent", "displayName": "Claude", "usageLimits": {
                "checkedAt": "2026-01-01T00:00:00Z",
                "windows": [{"id": "five_hour", "kind": "session", "label": "5 hour", "usedPercent": 40,
                    "resetsAt": "2026-01-01T04:00:00Z", "windowDurationMins": 300}]}},
            {"instanceId": "free", "driver": "opencode", "usageLimits": {"checkedAt": "x",
                "windows": [{"id": "n", "kind": "other", "label": "Requests", "usedPercent": 0, "uncapped": true}]}},
            {"instanceId": "none", "driver": "codex"}
        ]});
        let limits = parse_limits(&config);
        assert_eq!(limits.len(), 1);
        let window = &limits[0].windows[0];
        assert_eq!(window.label, "5 hour");
        assert_eq!(limits[0].color, 0xd97757ff);
        let now = iso_millis("2026-01-01T01:00:00Z").unwrap();
        assert_eq!(remaining_percent(window), 60.0);
        // Two of five hours gone: 40 % used is on pace, 60 % of the window left.
        assert_eq!(pace_remaining_percent(window, now), Some(60.0));
        assert_eq!(pace(window, now), Some(Pace::On));
        assert_eq!(resets_in(window, now).as_deref(), Some("resets in 3h 0m"));
        assert_eq!(format_duration(2 * 86_400_000 + 3 * 3_600_000), "2d 3h");
    }
}
