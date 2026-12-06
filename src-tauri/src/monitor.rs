use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Monitor, State, WebviewWindow};

pub const PRIMARY_MONITOR_ID: &str = "primary";
const MONITOR_CONFIG_FILE_NAME: &str = "monitor_config.json";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    pub id: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub scale_factor: f64,
    pub is_primary: bool,
    pub is_current: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MonitorConfig {
    monitor_id: String,
}

impl Default for MonitorConfig {
    fn default() -> Self {
        Self {
            monitor_id: PRIMARY_MONITOR_ID.to_string(),
        }
    }
}

pub struct TargetMonitorState(pub Mutex<String>);

impl Default for TargetMonitorState {
    fn default() -> Self {
        Self(Mutex::new(PRIMARY_MONITOR_ID.to_string()))
    }
}

pub fn normalize_monitor_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case(PRIMARY_MONITOR_ID) {
        PRIMARY_MONITOR_ID.to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn monitor_identifier(monitor: &Monitor) -> String {
    if let Some(name) = monitor.name() {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let pos = monitor.position();
    let size = monitor.size();
    format!("monitor:{},{}:{}x{}", pos.x, pos.y, size.width, size.height)
}

pub fn format_monitor_name(raw_name: Option<&String>, index: usize) -> String {
    if let Some(raw) = raw_name {
        let trimmed = raw.trim();
        let stripped = trimmed.strip_prefix(r"\\.\").unwrap_or(trimmed);
        if let Some(num) = stripped
            .strip_prefix("DISPLAY")
            .or_else(|| stripped.strip_prefix("display"))
        {
            if !num.is_empty() {
                return format!("Display {num}");
            }
        }
        if !stripped.is_empty() {
            return stripped.to_string();
        }
    }
    format!("Display {}", index + 1)
}

fn same_monitor(a: &Monitor, b: &Monitor) -> bool {
    a.position() == b.position() && a.size() == b.size() && a.name() == b.name()
}

fn config_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data directory: {e}"))?;
    Ok(dir.join(MONITOR_CONFIG_FILE_NAME))
}

pub fn load_saved_monitor_id(app: &AppHandle) -> String {
    let Ok(path) = config_file_path(app) else {
        return PRIMARY_MONITOR_ID.to_string();
    };
    let Ok(contents) = std::fs::read_to_string(&path) else {
        return PRIMARY_MONITOR_ID.to_string();
    };
    serde_json::from_str::<MonitorConfig>(&contents)
        .map(|cfg| normalize_monitor_id(&cfg.monitor_id))
        .unwrap_or_else(|_| PRIMARY_MONITOR_ID.to_string())
}

pub fn save_monitor_id(app: &AppHandle, monitor_id: &str) -> Result<(), String> {
    let path = config_file_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create app data directory: {e}"))?;
    }
    let json = serde_json::to_string_pretty(&MonitorConfig {
        monitor_id: normalize_monitor_id(monitor_id),
    })
    .map_err(|e| format!("Failed to serialize monitor config: {e}"))?;
    std::fs::write(&path, json).map_err(|e| format!("Failed to write monitor config: {e}"))
}

pub fn resolve_target_monitor(window: &WebviewWindow, target_id: &str) -> Option<Monitor> {
    let normalized = normalize_monitor_id(target_id);
    if normalized != PRIMARY_MONITOR_ID {
        if let Ok(monitors) = window.available_monitors() {
            if let Some(found) = monitors
                .into_iter()
                .find(|m| monitor_identifier(m) == normalized)
            {
                return Some(found);
            }
        }
    }

    window
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| {
            window
                .available_monitors()
                .ok()
                .and_then(|list| list.into_iter().next())
        })
}

#[tauri::command]
pub fn list_monitors(window: WebviewWindow) -> Vec<MonitorInfo> {
    let primary = window.primary_monitor().ok().flatten();
    let current = window.current_monitor().ok().flatten();
    let monitors = window.available_monitors().unwrap_or_default();

    let mut list: Vec<MonitorInfo> = monitors
        .iter()
        .enumerate()
        .map(|(index, m)| {
            let pos = m.position();
            let size = m.size();
            MonitorInfo {
                id: monitor_identifier(m),
                name: format_monitor_name(m.name(), index),
                width: size.width,
                height: size.height,
                x: pos.x,
                y: pos.y,
                scale_factor: m.scale_factor(),
                is_primary: primary.as_ref().is_some_and(|p| same_monitor(m, p)),
                is_current: current.as_ref().is_some_and(|c| same_monitor(m, c)),
            }
        })
        .collect();

    list.sort_by(|a, b| a.x.cmp(&b.x).then_with(|| a.y.cmp(&b.y)));
    list
}

#[tauri::command]
pub fn get_target_monitor(state: State<'_, TargetMonitorState>) -> String {
    state
        .0
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_else(|_| PRIMARY_MONITOR_ID.to_string())
}

#[tauri::command]
pub fn set_target_monitor(
    app: AppHandle,
    window: WebviewWindow,
    monitor_id: String,
) -> Result<String, String> {
    let normalized = normalize_monitor_id(&monitor_id);

    if let Some(state) = app.try_state::<TargetMonitorState>() {
        if let Ok(mut guard) = state.0.lock() {
            *guard = normalized.clone();
        }
    }

    save_monitor_id(&app, &normalized)?;
    crate::reposition_window_for_monitor(&app, &window, &normalized);

    Ok(normalized)
}

#[cfg(test)]
mod tests {
    use super::{format_monitor_name, normalize_monitor_id, PRIMARY_MONITOR_ID};

    #[test]
    fn normalizes_primary_and_blank_ids() {
        assert_eq!(normalize_monitor_id(""), PRIMARY_MONITOR_ID);
        assert_eq!(normalize_monitor_id("   "), PRIMARY_MONITOR_ID);
        assert_eq!(normalize_monitor_id("PRIMARY"), PRIMARY_MONITOR_ID);
        assert_eq!(normalize_monitor_id(r"\\.\DISPLAY2"), r"\\.\DISPLAY2");
    }

    #[test]
    fn formats_windows_display_names_cleanly() {
        assert_eq!(
            format_monitor_name(Some(&r"\\.\DISPLAY1".to_string()), 0),
            "Display 1"
        );
        assert_eq!(
            format_monitor_name(Some(&r"\\.\DISPLAY12".to_string()), 1),
            "Display 12"
        );
        assert_eq!(
            format_monitor_name(Some(&"DP-1".to_string()), 0),
            "DP-1"
        );
        assert_eq!(format_monitor_name(None, 2), "Display 3");
    }
}
