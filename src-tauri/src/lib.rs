mod audio;
mod autostart;
mod calendar;
pub mod google_auth;
mod media;
mod monitor;
mod news;
mod window_mode;

use monitor::TargetMonitorState;
use tauri::{
    menu::{MenuBuilder, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, WebviewWindow,
};
use window_mode::{DockMode, DockState};

const INITIAL_BAR_WIDTH: f64 = 1680.0;
const BAR_HEIGHT: f64 = 96.0;
const BAR_TOP_Y: f64 = 8.0;
const MAX_BAR_WIDTH: f64 = 1680.0;
const MIN_BAR_WIDTH: f64 = 320.0;
const MIN_HIDDEN_WIDTH: f64 = 64.0;
const MIN_HIDDEN_HEIGHT: f64 = 14.0;
const HIDDEN_TOP_Y: f64 = 0.0;

#[derive(Debug, Clone, Copy, serde::Deserialize)]
struct InteractiveRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[derive(Debug, Clone, Copy)]
struct WindowBoundsRequest {
    width: f64,
    height: f64,
    hidden: bool,
}

impl Default for WindowBoundsRequest {
    fn default() -> Self {
        Self {
            width: INITIAL_BAR_WIDTH,
            height: BAR_HEIGHT,
            hidden: false,
        }
    }
}

struct InteractiveRectsState(std::sync::Mutex<Vec<InteractiveRect>>);
#[derive(Default)]
struct HitTestCooldownState(std::sync::Mutex<Option<std::time::Instant>>);
#[derive(Default)]
struct LastWindowBoundsState(std::sync::Mutex<WindowBoundsRequest>);

const HIT_TEST_COOLDOWN: std::time::Duration = std::time::Duration::from_millis(150);
#[cfg(target_os = "windows")]
const OUTSIDE_POLLS_REQUIRED: u8 = 2;

pub fn arm_hit_test_cooldown(app: &AppHandle) {
    if let Some(state) = app.try_state::<HitTestCooldownState>() {
        if let Ok(mut guard) = state.0.lock() {
            *guard = Some(std::time::Instant::now() + HIT_TEST_COOLDOWN);
        }
    }
}

#[cfg(target_os = "windows")]
fn is_hit_test_cooldown_active(app: &AppHandle) -> bool {
    app.try_state::<HitTestCooldownState>()
        .and_then(|state| {
            state
                .0
                .lock()
                .ok()
                .and_then(|guard| guard.map(|until| std::time::Instant::now() < until))
        })
        .unwrap_or(false)
}

#[tauri::command]
fn set_interactive_rects(
    app: AppHandle,
    state: tauri::State<'_, InteractiveRectsState>,
    rects: Vec<InteractiveRect>,
) {
    let mut popover_closed = false;
    if let Ok(mut guard) = state.0.lock() {
        let prev_max_bottom = guard.iter().map(|r| r.bottom).max().unwrap_or(0);
        let next_max_bottom = rects.iter().map(|r| r.bottom).max().unwrap_or(0);
        if rects.len() < guard.len() || prev_max_bottom > next_max_bottom.saturating_add(24) {
            popover_closed = true;
        }
        *guard = rects;
    }
    if popover_closed {
        arm_hit_test_cooldown(&app);
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct ClampedWindowBounds {
    logical_x: f64,
    logical_y: f64,
    logical_w: f64,
    logical_h: f64,
    phys_x: i32,
    phys_y: i32,
    phys_w: i32,
    phys_h: i32,
}

fn compute_clamped_monitor_bounds(
    mon_x: i32,
    mon_y: i32,
    mon_w: u32,
    mon_h: u32,
    scale: f64,
    desired_width: f64,
    desired_height: f64,
    hidden: bool,
) -> ClampedWindowBounds {
    let safe_scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let logical_mon_width = (mon_w as f64 / safe_scale).max(1.0);
    let logical_mon_height = (mon_h as f64 / safe_scale).max(1.0);
    let logical_mon_x = mon_x as f64 / safe_scale;
    let logical_mon_y = mon_y as f64 / safe_scale;

    let safe_width = if desired_width.is_finite() {
        desired_width
    } else {
        INITIAL_BAR_WIDTH
    };
    let safe_height = if desired_height.is_finite() {
        desired_height
    } else {
        BAR_HEIGHT
    };

    let max_width = logical_mon_width.min(MAX_BAR_WIDTH).max(1.0);
    let min_width = (if hidden {
        MIN_HIDDEN_WIDTH
    } else {
        MIN_BAR_WIDTH
    })
    .min(max_width);
    let logical_w = safe_width.clamp(min_width, max_width);

    let min_height = if hidden {
        MIN_HIDDEN_HEIGHT
    } else {
        BAR_HEIGHT
    };
    let logical_h = safe_height
        .max(min_height)
        .min(logical_mon_height)
        .max(1.0);

    let max_logical_x = (logical_mon_x + logical_mon_width - logical_w).max(logical_mon_x);
    let logical_x = (logical_mon_x + (logical_mon_width - logical_w) / 2.0)
        .clamp(logical_mon_x, max_logical_x);
    let logical_y = logical_mon_y + if hidden { HIDDEN_TOP_Y } else { BAR_TOP_Y };

    let mon_phys_w = i32::try_from(mon_w).unwrap_or(i32::MAX).max(1);
    let mon_phys_h = i32::try_from(mon_h).unwrap_or(i32::MAX).max(1);
    let phys_w = ((logical_w * safe_scale).round() as i32).clamp(1, mon_phys_w);
    let phys_h = ((logical_h * safe_scale).round() as i32).clamp(1, mon_phys_h);
    let max_phys_x = mon_x.saturating_add(mon_phys_w - phys_w);
    let phys_x = ((logical_x * safe_scale).round() as i32).clamp(mon_x, max_phys_x);
    let phys_y = (logical_y * safe_scale).round() as i32;

    ClampedWindowBounds {
        logical_x,
        logical_y,
        logical_w,
        logical_h,
        phys_x,
        phys_y,
        phys_w,
        phys_h,
    }
}

fn center_top_bar_with_bounds(
    window: &WebviewWindow,
    desired_width: f64,
    desired_height: f64,
    hidden: bool,
    target_monitor_id: &str,
) {
    let monitor = monitor::resolve_target_monitor(window, target_monitor_id);

    if let Some(monitor) = monitor {
        let scale = monitor.scale_factor();
        let mon_pos = monitor.position();
        let mon_size = monitor.size();

        let bounds = compute_clamped_monitor_bounds(
            mon_pos.x,
            mon_pos.y,
            mon_size.width,
            mon_size.height,
            scale,
            desired_width,
            desired_height,
            hidden,
        );

        #[cfg(target_os = "windows")]
        {
            use windows::Win32::Foundation::HWND;
            use windows::Win32::UI::WindowsAndMessaging::{
                SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER,
            };

            let phys_x = bounds.phys_x;
            let phys_y = bounds.phys_y;
            let phys_w = bounds.phys_w;
            let phys_h = bounds.phys_h;

            let matches_target = |win: &WebviewWindow| -> bool {
                let same_pos = win
                    .outer_position()
                    .map(|p| p.x == phys_x && p.y == phys_y)
                    .unwrap_or(false);
                let same_size = win
                    .outer_size()
                    .map(|s| s.width as i32 == phys_w && s.height as i32 == phys_h)
                    .unwrap_or(false);
                same_pos && same_size
            };

            if !matches_target(window) {
                if let Ok(raw_hwnd) = window.hwnd() {
                    unsafe {
                        let _ = SetWindowPos(
                            HWND(raw_hwnd.0),
                            None,
                            phys_x,
                            phys_y,
                            phys_w,
                            phys_h,
                            SWP_NOZORDER | SWP_NOACTIVATE,
                        );
                    }
                    // Crossing monitors with different DPI triggers WM_DPICHANGED, which can
                    // rescale the rect inside SetWindowPos; re-apply once on the target monitor.
                    if !matches_target(window) {
                        unsafe {
                            let _ = SetWindowPos(
                                HWND(raw_hwnd.0),
                                None,
                                phys_x,
                                phys_y,
                                phys_w,
                                phys_h,
                                SWP_NOZORDER | SWP_NOACTIVATE,
                            );
                        }
                    }
                }
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = window.set_size(tauri::LogicalSize::new(bounds.logical_w, bounds.logical_h));
            let _ = window.set_position(tauri::LogicalPosition::new(
                bounds.logical_x,
                bounds.logical_y,
            ));
        }
    }
}

pub fn reposition_window_for_monitor(
    app: &AppHandle,
    window: &WebviewWindow,
    monitor_id: &str,
) {
    let bounds = app
        .try_state::<LastWindowBoundsState>()
        .and_then(|state| state.0.lock().ok().map(|guard| *guard))
        .unwrap_or_default();

    center_top_bar_with_bounds(
        window,
        bounds.width,
        bounds.height,
        bounds.hidden,
        monitor_id,
    );
}

#[tauri::command]
fn sync_window_bounds(
    app: AppHandle,
    window: WebviewWindow,
    width: f64,
    height: f64,
    hidden: Option<bool>,
) {
    let is_hidden = hidden.unwrap_or(false);
    if let Some(bounds_state) = app.try_state::<LastWindowBoundsState>() {
        if let Ok(mut guard) = bounds_state.0.lock() {
            *guard = WindowBoundsRequest {
                width,
                height,
                hidden: is_hidden,
            };
        }
    }

    let monitor_id = app
        .try_state::<TargetMonitorState>()
        .and_then(|state| state.0.lock().ok().map(|guard| guard.clone()))
        .unwrap_or_else(|| monitor::PRIMARY_MONITOR_ID.to_string());

    center_top_bar_with_bounds(&window, width, height, is_hidden, &monitor_id);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![]),
        ))
        .manage(DockState::default())
        .manage(TargetMonitorState::default())
        .manage(LastWindowBoundsState::default())
        .manage(InteractiveRectsState(std::sync::Mutex::new(Vec::new())))
        .manage(HitTestCooldownState::default())
        .invoke_handler(tauri::generate_handler![
            window_mode::set_dock_mode,
            window_mode::get_dock_mode,
            window_mode::set_input_focus_active,
            monitor::list_monitors,
            monitor::get_target_monitor,
            monitor::set_target_monitor,
            sync_window_bounds,
            set_interactive_rects,
            media::get_media_state,
            media::media_play_pause,
            media::media_next,
            media::media_prev,
            media::media_seek,
            media::media_toggle_shuffle,
            media::media_cycle_repeat,
            media::get_master_volume,
            media::get_master_volume_state,
            media::set_master_volume,
            media::set_master_mute,
            audio::get_active_media_volume,
            audio::set_active_media_volume,
            audio::set_active_media_mute,
            news::fetch_news_feeds,
            google_auth::google_sign_in,
            google_auth::google_sign_out,
            google_auth::google_auth_status,
            calendar::fetch_google_calendars,
            calendar::fetch_upcoming_events,
            calendar::fetch_ics_events,
            autostart::get_autostart_enabled,
            autostart::set_autostart_enabled
        ])
        .setup(|app| {
            autostart::cleanup_legacy_autostart_entry();
            autostart::repair_autostart_on_startup(app.handle());
            let saved_monitor_id = monitor::load_saved_monitor_id(app.handle());
            if let Some(state) = app.try_state::<TargetMonitorState>() {
                if let Ok(mut guard) = state.0.lock() {
                    *guard = saved_monitor_id.clone();
                }
            }

            if let Some(window) = app.get_webview_window("main") {
                window_mode::configure_borderless_window(&window);
                center_top_bar_with_bounds(
                    &window,
                    INITIAL_BAR_WIDTH,
                    BAR_HEIGHT,
                    false,
                    &saved_monitor_id,
                );
                let _ = window.show();
                window_mode::configure_borderless_window(&window);
            }

            let _ = window_mode::apply_and_sync_dock_mode(app.handle(), DockMode::DesktopPinned);
            media::init(app.handle());

            #[cfg(target_os = "windows")]
            {
                let hit_test_handle = app.handle().clone();
                std::thread::spawn(move || {
                    use std::time::Duration;
                    use windows::Win32::Foundation::POINT;
                    use windows::Win32::UI::Input::KeyboardAndMouse::{
                        GetAsyncKeyState, VK_LBUTTON,
                    };
                    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

                    let mut ignore_cursor: Option<bool> = None;
                    let mut consecutive_outside_polls: u8 = 0;

                    loop {
                        std::thread::sleep(Duration::from_millis(30));

                        let Some(window) = hit_test_handle.get_webview_window("main") else {
                            break;
                        };

                        let mut pt = POINT::default();
                        if unsafe { GetCursorPos(&mut pt) }.is_err() {
                            continue;
                        }

                        let inside = match window.inner_position() {
                            Ok(origin) => {
                                let local_x = pt.x - origin.x;
                                let local_y = pt.y - origin.y;
                                hit_test_handle
                                    .try_state::<InteractiveRectsState>()
                                    .and_then(|state| {
                                        state.0.lock().ok().map(|rects| {
                                            rects.iter().any(|r| {
                                                local_x >= r.left
                                                    && local_x <= r.right
                                                    && local_y >= r.top
                                                    && local_y <= r.bottom
                                            })
                                        })
                                    })
                                    .unwrap_or(false)
                            }
                            Err(_) => false,
                        };

                        let is_dragging_from_widget = ignore_cursor == Some(false)
                            && unsafe { GetAsyncKeyState(VK_LBUTTON.0 as i32) } < 0;

                        let should_ignore = if inside || is_dragging_from_widget {
                            consecutive_outside_polls = 0;
                            false
                        } else {
                            consecutive_outside_polls = consecutive_outside_polls.saturating_add(1);
                            if ignore_cursor == Some(true) {
                                true
                            } else if consecutive_outside_polls >= OUTSIDE_POLLS_REQUIRED
                                && !is_hit_test_cooldown_active(&hit_test_handle)
                            {
                                true
                            } else {
                                false
                            }
                        };

                        if ignore_cursor != Some(should_ignore)
                            && window_mode::set_click_through(&window, should_ignore)
                        {
                            ignore_cursor = Some(should_ignore);
                        }
                    }
                });
            }

            #[cfg(desktop)]
            {
                app.handle()
                    .plugin(tauri_plugin_global_shortcut::Builder::new().build())?;
                window_mode::start_left_ctrl_alt_hotkey(app.handle().clone());
            }

            let toggle_focus_item = MenuItem::with_id(
                app,
                "toggle_overlay_focus",
                "Toggle Overlay Focus",
                true,
                None::<&str>,
            )?;
            let reset_monitor_item = MenuItem::with_id(
                app,
                "reset_primary_monitor",
                "Reset to Primary Monitor",
                true,
                None::<&str>,
            )?;
            let settings_item =
                MenuItem::with_id(app, "settings", "Settings", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

            let menu = MenuBuilder::new(app)
                .item(&toggle_focus_item)
                .item(&reset_monitor_item)
                .item(&settings_item)
                .separator()
                .item(&quit_item)
                .build()?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .tooltip("Capsule")
                .menu(&menu)
                .show_menu_on_left_click(true);

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }

            tray_builder
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "toggle_overlay_focus" => {
                        let _ = window_mode::toggle_overlay_mode(app);
                    }
                    "reset_primary_monitor" => {
                        if let Some(window) = app.get_webview_window("main") {
                            if let Ok(primary_id) = monitor::set_target_monitor(
                                app.clone(),
                                window.clone(),
                                monitor::PRIMARY_MONITOR_ID.to_string(),
                            ) {
                                let _ = app.emit("target-monitor-changed", primary_id);
                            }
                            let _ = window.show();
                        }
                    }
                    "settings" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                        let _ = app.emit("tray-open-settings", ());
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .build(app)?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::compute_clamped_monitor_bounds;

    #[test]
    fn clamps_width_and_x_strictly_within_portrait_monitor() {
        let bounds = compute_clamped_monitor_bounds(
            -1080, 0, 1080, 1920, 1.0, 1680.0, 162.0, false,
        );
        assert_eq!(bounds.phys_w, 1080);
        assert_eq!(bounds.phys_x, -1080);
        assert!(bounds.phys_x + bounds.phys_w <= 0);
        assert_eq!(bounds.phys_h, 162);
    }

    #[test]
    fn clamps_width_and_x_with_hidpi_scaling_on_landscape_monitor() {
        let bounds = compute_clamped_monitor_bounds(
            1920, 0, 3840, 2160, 1.5, 1680.0, 96.0, false,
        );
        // Logical monitor width is 3840 / 1.5 = 2560; window takes MAX_BAR_WIDTH (1680 logical = 2520 phys)
        assert_eq!(bounds.phys_w, 2520);
        assert_eq!(bounds.phys_x, 1920 + (3840 - 2520) / 2);
        assert!(bounds.phys_x >= 1920);
        assert!(bounds.phys_x + bounds.phys_w <= 1920 + 3840);
    }
}
