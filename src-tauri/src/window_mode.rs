use std::sync::{
    atomic::{AtomicIsize, Ordering},
    Mutex, OnceLock,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

pub const DOCK_MODE_CHANGED_EVENT: &str = "dock-mode-changed";

static HOOK_APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
static PREVIOUS_FOREGROUND_HWND: AtomicIsize = AtomicIsize::new(0);
#[cfg(target_os = "windows")]
static EX_STYLE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DockMode {
    DesktopPinned,
    AlwaysOnTop,
    AppBar,
}

pub struct DockState(pub Mutex<DockMode>);

impl Default for DockState {
    fn default() -> Self {
        Self(Mutex::new(DockMode::DesktopPinned))
    }
}

fn handle_modifier_edge(
    is_down: bool,
    is_up: bool,
    this_down: &mut bool,
    other_down: bool,
    armed: &mut bool,
    other_key: &mut bool,
) -> bool {
    if is_down {
        if !*this_down && !other_down {
            *other_key = false;
        }
        *this_down = true;
        if other_down && !*other_key {
            *armed = true;
        }
        return false;
    }
    if is_up {
        let triggered = *armed && !*other_key;
        *this_down = false;
        *armed = false;
        if !other_down {
            *other_key = false;
        }
        return triggered;
    }
    false
}

/// Configures the transparent HUD host HWND once before showing:
/// - Disables Windows 11 DWM border, corner rounding, and transition animations
/// - Strips Win32 caption/border/edge styles
/// - Enables `WS_EX_TOOLWINDOW | WS_EX_LAYERED` permanently so click-through can
///   toggle only `WS_EX_TRANSPARENT` without reallocating the DWM surface or
///   letting `tao::Window::set_ignore_cursor_events` restore `WS_CAPTION`.
pub fn configure_borderless_window(window: &WebviewWindow) {
    #[cfg(target_os = "windows")]
    {
        use core::ffi::c_void;
        use windows::core::BOOL;
        use windows::Win32::Foundation::HWND;
        use windows::Win32::Graphics::Dwm::{
            DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE,
            DWMWA_TRANSITIONS_FORCEDISABLED, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND,
            DWM_WINDOW_CORNER_PREFERENCE,
        };
        use windows::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, GWL_STYLE,
            SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE,
            SWP_NOZORDER, WS_BORDER, WS_CAPTION, WS_DLGFRAME, WS_EX_CLIENTEDGE,
            WS_EX_DLGMODALFRAME, WS_EX_LAYERED, WS_EX_STATICEDGE, WS_EX_TOOLWINDOW,
            WS_EX_WINDOWEDGE, WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_SYSMENU, WS_THICKFRAME,
        };

        if let Ok(raw_hwnd) = window.hwnd() {
            let hwnd = HWND(raw_hwnd.0);
            let _guard = EX_STYLE_LOCK.lock();
            unsafe {
                let border_color: u32 = DWMWA_COLOR_NONE;
                let _ = DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_BORDER_COLOR,
                    &border_color as *const u32 as *const c_void,
                    std::mem::size_of::<u32>() as u32,
                );

                let corner_pref: DWM_WINDOW_CORNER_PREFERENCE = DWMWCP_DONOTROUND;
                let _ = DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_WINDOW_CORNER_PREFERENCE,
                    &corner_pref as *const DWM_WINDOW_CORNER_PREFERENCE as *const c_void,
                    std::mem::size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
                );

                let disable_transitions = BOOL(1);
                let _ = DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_TRANSITIONS_FORCEDISABLED,
                    &disable_transitions as *const BOOL as *const c_void,
                    std::mem::size_of::<BOOL>() as u32,
                );

                let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
                let frameless_style = style
                    & !((WS_CAPTION.0
                        | WS_BORDER.0
                        | WS_DLGFRAME.0
                        | WS_SYSMENU.0
                        | WS_THICKFRAME.0
                        | WS_MINIMIZEBOX.0
                        | WS_MAXIMIZEBOX.0) as isize);
                let mut frame_changed = false;
                if frameless_style != style {
                    SetWindowLongPtrW(hwnd, GWL_STYLE, frameless_style);
                    frame_changed = true;
                }

                let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                let clean_ex_style = (ex_style
                    & !((WS_EX_WINDOWEDGE.0
                        | WS_EX_CLIENTEDGE.0
                        | WS_EX_DLGMODALFRAME.0
                        | WS_EX_STATICEDGE.0) as isize))
                    | (WS_EX_TOOLWINDOW.0 as isize)
                    | (WS_EX_LAYERED.0 as isize);
                if clean_ex_style != ex_style {
                    SetWindowLongPtrW(hwnd, GWL_EXSTYLE, clean_ex_style);
                    frame_changed = true;
                }

                if frame_changed {
                    let _ = SetWindowPos(
                        hwnd,
                        None,
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE
                            | SWP_NOSIZE
                            | SWP_NOZORDER
                            | SWP_NOACTIVATE
                            | SWP_NOOWNERZORDER
                            | SWP_FRAMECHANGED,
                    );
                }
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = window;
    }
}

/// Directly toggles `WS_EX_TRANSPARENT` on the HWND without going through
/// `tao::Window::set_ignore_cursor_events`, which otherwise overwrites `GWL_STYLE`
/// with `WS_CAPTION | WS_SYSMENU | WS_EX_WINDOWEDGE` and triggers `SWP_FRAMECHANGED`.
#[cfg(target_os = "windows")]
pub fn set_click_through(window: &WebviewWindow, ignore: bool) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE, WS_EX_LAYERED, WS_EX_TRANSPARENT,
    };

    let Ok(raw_hwnd) = window.hwnd() else {
        return false;
    };
    let hwnd = HWND(raw_hwnd.0);
    let _guard = EX_STYLE_LOCK.lock();
    unsafe {
        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let layered = WS_EX_LAYERED.0 as isize;
        let transparent = WS_EX_TRANSPARENT.0 as isize;
        let desired = if ignore {
            ex_style | layered | transparent
        } else {
            (ex_style | layered) & !transparent
        };
        if desired != ex_style {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, desired);
        }
    }
    true
}

#[cfg(target_os = "windows")]
fn apply_windows_mode(window: &WebviewWindow, mode: DockMode) -> Result<(), String> {
    use core::ffi::c_void;
    use windows::core::w;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowW, GetClassNameW, GetForegroundWindow, GetShellWindow, GetWindow,
        GetWindowLongPtrW, IsWindow, IsWindowVisible, SetForegroundWindow, SetWindowLongPtrW,
        SetWindowPos, GWL_EXSTYLE, GWL_STYLE, GW_HWNDPREV, HWND_NOTOPMOST, HWND_TOP, HWND_TOPMOST,
        SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE,
        SWP_SHOWWINDOW, WS_BORDER, WS_CAPTION, WS_DLGFRAME, WS_EX_LAYERED, WS_EX_NOACTIVATE,
        WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_SYSMENU, WS_THICKFRAME,
    };

    unsafe fn is_desktop_shell_class(candidate: HWND) -> bool {
        let mut class_buf = [0u16; 64];
        let len = GetClassNameW(candidate, &mut class_buf) as usize;
        let class_name = String::from_utf16_lossy(&class_buf[..len]);
        class_name == "Progman" || class_name == "WorkerW"
    }

    let raw_hwnd = window.hwnd().map_err(|e| e.to_string())?;
    let hwnd = HWND(raw_hwnd.0);

    unsafe {
        let (nc_frame_changed, ex_style) = {
            let _guard = EX_STYLE_LOCK.lock();
            let mut nc_frame_changed = false;
            let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
            let frameless_style = style
                & !((WS_CAPTION.0
                    | WS_BORDER.0
                    | WS_DLGFRAME.0
                    | WS_SYSMENU.0
                    | WS_THICKFRAME.0
                    | WS_MINIMIZEBOX.0
                    | WS_MAXIMIZEBOX.0) as isize);
            if frameless_style != style {
                SetWindowLongPtrW(hwnd, GWL_STYLE, frameless_style);
                nc_frame_changed = true;
            }

            // Toggling WS_EX_NOACTIVATE does not alter the non-client frame, so never
            // set `nc_frame_changed` here (avoids SWP_FRAMECHANGED border redraws).
            let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let persistent_bits = (WS_EX_TOOLWINDOW.0 | WS_EX_LAYERED.0) as isize;
            let desired_ex_style = match mode {
                DockMode::DesktopPinned => {
                    ex_style | persistent_bits | (WS_EX_NOACTIVATE.0 as isize)
                }
                DockMode::AlwaysOnTop | DockMode::AppBar => {
                    (ex_style | persistent_bits) & !(WS_EX_NOACTIVATE.0 as isize)
                }
            };
            if desired_ex_style != ex_style {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, desired_ex_style);
            }
            (nc_frame_changed, ex_style)
        };

        let already_visible = IsWindowVisible(hwnd).as_bool();
        let show_flag = if already_visible {
            Default::default()
        } else {
            SWP_SHOWWINDOW
        };
        let extra_frame_flag = if nc_frame_changed {
            SWP_FRAMECHANGED
        } else {
            Default::default()
        };
        let base_flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER;

        let promote_topmost = |final_flags| -> Result<(), String> {
            // Windows refuses direct HWND_BOTTOM -> HWND_TOPMOST promotion unless the
            // window is first raised into the normal band via HWND_TOP.
            if (ex_style & (WS_EX_TOPMOST.0 as isize)) == 0 {
                SetWindowPos(hwnd, Some(HWND_TOP), 0, 0, 0, 0, base_flags)
                    .map_err(|e| e.to_string())?;
            }
            SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, final_flags)
                .map_err(|e| e.to_string())
        };

        match mode {
            DockMode::DesktopPinned => {
                // If our overlay currently holds foreground focus, hand focus back to the
                // previous window or the taskbar/shell so Windows lets it sink cleanly.
                if GetForegroundWindow() == hwnd {
                    let prev_raw = PREVIOUS_FOREGROUND_HWND.swap(0, Ordering::Relaxed);
                    let prev_hwnd = HWND(prev_raw as *mut c_void);
                    if prev_raw != 0
                        && prev_hwnd != hwnd
                        && IsWindow(Some(prev_hwnd)).as_bool()
                        && IsWindowVisible(prev_hwnd).as_bool()
                    {
                        let _ = SetForegroundWindow(prev_hwnd);
                    } else if let Ok(taskbar) = FindWindowW(w!("Shell_TrayWnd"), None) {
                        if !taskbar.0.is_null() {
                            let _ = SetForegroundWindow(taskbar);
                        }
                    } else {
                        let shell = GetShellWindow();
                        if !shell.0.is_null() {
                            let _ = SetForegroundWindow(shell);
                        }
                    }
                }

                // Clear WS_EX_TOPMOST synchronously first when transitioning from topmost.
                if (ex_style & (WS_EX_TOPMOST.0 as isize)) != 0 {
                    SetWindowPos(hwnd, Some(HWND_NOTOPMOST), 0, 0, 0, 0, base_flags)
                        .map_err(|e| e.to_string())?;
                }

                // Locate the desktop shell window (Progman / GetShellWindow) and walk upward
                // in Z-order via GW_HWNDPREV to find the lowest visible, non-topmost normal
                // application window above the desktop layer.
                let shell_hwnd = {
                    let progman = FindWindowW(w!("Progman"), None).unwrap_or_default();
                    if !progman.0.is_null() {
                        progman
                    } else {
                        GetShellWindow()
                    }
                };

                let mut target_insert_after: Option<HWND> = None;
                if !shell_hwnd.0.is_null() {
                    let mut cur = GetWindow(shell_hwnd, GW_HWNDPREV).unwrap_or_default();
                    while !cur.0.is_null() {
                        if cur != hwnd
                            && IsWindowVisible(cur).as_bool()
                            && !is_desktop_shell_class(cur)
                        {
                            let cur_ex = GetWindowLongPtrW(cur, GWL_EXSTYLE);
                            if (cur_ex & (WS_EX_TOPMOST.0 as isize)) == 0 {
                                target_insert_after = Some(cur);
                                break;
                            }
                        }
                        cur = GetWindow(cur, GW_HWNDPREV).unwrap_or_default();
                    }
                }

                let insert_after = target_insert_after.unwrap_or(HWND_TOP);
                SetWindowPos(
                    hwnd,
                    Some(insert_after),
                    0,
                    0,
                    0,
                    0,
                    base_flags | show_flag | extra_frame_flag,
                )
                .map_err(|e| e.to_string())?;
            }
            DockMode::AlwaysOnTop => {
                let fg = GetForegroundWindow();
                if !fg.0.is_null() && fg != hwnd {
                    PREVIOUS_FOREGROUND_HWND.store(fg.0 as isize, Ordering::Relaxed);
                }

                promote_topmost(base_flags | show_flag | extra_frame_flag)?;
            }
            DockMode::AppBar => {
                // Stubbed for future SHAppBarMessage workspace reservation.
                promote_topmost(base_flags | show_flag | extra_frame_flag)?;
            }
        }
    }

    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn apply_windows_mode(window: &WebviewWindow, mode: DockMode) -> Result<(), String> {
    match mode {
        DockMode::DesktopPinned => {
            let _ = window.set_always_on_top(false);
        }
        DockMode::AlwaysOnTop | DockMode::AppBar => {
            let _ = window.set_always_on_top(true);
            let _ = window.show();
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
pub fn start_left_ctrl_alt_hotkey(app: AppHandle) {
    use std::cell::Cell;
    use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LCONTROL, VK_LMENU};
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetMessageW, KBDLLHOOKSTRUCT, LLKHF_INJECTED, MSG,
        SetWindowsHookExW, TranslateMessage, WH_KEYBOARD_LL, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN,
        WM_SYSKEYUP,
    };

    thread_local! {
        static CHORD_STATE: Cell<(bool, bool, bool, bool)> = const { Cell::new((false, false, false, false)) };
    }

    unsafe extern "system" fn keyboard_hook_proc(
        code: i32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if code >= 0 {
            let kb = &*(lparam.0 as *const KBDLLHOOKSTRUCT);

            // Ignore synthetic/injected keystrokes (e.g. SendInput) so they cannot skew chord state.
            if (kb.flags.0 & LLKHF_INJECTED.0) == 0 {
                let msg = wparam.0 as u32;
                let is_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
                let is_up = msg == WM_KEYUP || msg == WM_SYSKEYUP;
                let vk = kb.vkCode;

                let mut should_toggle = false;

                CHORD_STATE.with(|cell| {
                    let (mut lctrl, mut lalt, mut armed, mut other_key) = cell.get();

                    // Self-heal if a key-up was missed across UAC/lock/focus transitions.
                    if is_down
                        && vk == VK_LCONTROL.0 as u32
                        && lalt
                        && GetAsyncKeyState(VK_LMENU.0 as i32) >= 0
                    {
                        lalt = false;
                        armed = false;
                        other_key = false;
                    } else if is_down
                        && vk == VK_LMENU.0 as u32
                        && lctrl
                        && GetAsyncKeyState(VK_LCONTROL.0 as i32) >= 0
                    {
                        lctrl = false;
                        armed = false;
                        other_key = false;
                    }

                    if vk == VK_LCONTROL.0 as u32 {
                        should_toggle = handle_modifier_edge(
                            is_down,
                            is_up,
                            &mut lctrl,
                            lalt,
                            &mut armed,
                            &mut other_key,
                        );
                    } else if vk == VK_LMENU.0 as u32 {
                        should_toggle = handle_modifier_edge(
                            is_down,
                            is_up,
                            &mut lalt,
                            lctrl,
                            &mut armed,
                            &mut other_key,
                        );
                    } else if is_down && (lctrl || lalt) {
                        // Cancel modifier-only toggle when another key (e.g. Ctrl+Alt+Del or AltGr) is pressed.
                        other_key = true;
                        armed = false;
                    }

                    cell.set((lctrl, lalt, armed, other_key));
                });

                if should_toggle {
                    if let Some(app_handle) = HOOK_APP_HANDLE.get() {
                        let handle = app_handle.clone();
                        let _ = app_handle.run_on_main_thread(move || {
                            let _ = toggle_overlay_mode(&handle);
                        });
                    }
                }
            }
        }

        CallNextHookEx(None, code, wparam, lparam)
    }

    let _ = HOOK_APP_HANDLE.set(app);

    std::thread::spawn(move || unsafe {
        match SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook_proc), None, 0) {
            Ok(_hook) => {
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
            Err(err) => {
                eprintln!("Warning: failed to install Left Ctrl+Alt keyboard hook: {err}");
            }
        }
    });
}

#[cfg(not(target_os = "windows"))]
pub fn start_left_ctrl_alt_hotkey(_app: AppHandle) {}

/// Applies the requested dock mode to the main window, stores it in managed state,
/// and broadcasts a state-sync event to the frontend.
pub fn apply_and_sync_dock_mode(app: &AppHandle, mode: DockMode) -> Result<DockMode, String> {
    if let Some(state) = app.try_state::<DockState>() {
        if let Ok(mut guard) = state.0.lock() {
            *guard = mode;
        }
    }

    if let Some(window) = app.get_webview_window("main") {
        crate::arm_hit_test_cooldown(app);
        apply_windows_mode(&window, mode)?;
    }

    app.emit(DOCK_MODE_CHANGED_EVENT, mode)
        .map_err(|e| e.to_string())?;

    Ok(mode)
}

/// Toggles between DesktopPinned and AlwaysOnTop and broadcasts the updated mode.
pub fn toggle_overlay_mode(app: &AppHandle) -> Result<DockMode, String> {
    let current = app
        .try_state::<DockState>()
        .and_then(|state| state.0.lock().ok().map(|guard| *guard))
        .unwrap_or(DockMode::DesktopPinned);

    let next = match current {
        DockMode::DesktopPinned => DockMode::AlwaysOnTop,
        DockMode::AlwaysOnTop | DockMode::AppBar => DockMode::DesktopPinned,
    };

    apply_and_sync_dock_mode(app, next)
}

#[tauri::command]
pub fn set_dock_mode(app: AppHandle, mode: DockMode) -> Result<(), String> {
    apply_and_sync_dock_mode(&app, mode).map(|_| ())
}

#[tauri::command]
pub fn get_dock_mode(state: State<'_, DockState>) -> DockMode {
    state
        .0
        .lock()
        .map(|guard| *guard)
        .unwrap_or(DockMode::DesktopPinned)
}

/// Temporarily enables Win32 window activation while a text input is focused in
/// `DesktopPinned` mode so keyboard shortcuts (`Ctrl+V`, `Ctrl+C`, typing) route
/// to WebView2, then restores `WS_EX_NOACTIVATE` and desktop Z-order on blur.
#[tauri::command]
pub fn set_input_focus_active(
    app: AppHandle,
    window: WebviewWindow,
    active: bool,
) -> Result<(), String> {
    let current_mode = app
        .try_state::<DockState>()
        .and_then(|state| state.0.lock().ok().map(|guard| *guard))
        .unwrap_or(DockMode::DesktopPinned);

    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE,
            WS_EX_NOACTIVATE,
        };

        if current_mode == DockMode::DesktopPinned {
            let raw_hwnd = window.hwnd().map_err(|e| e.to_string())?;
            let hwnd = HWND(raw_hwnd.0);

            if active {
                unsafe {
                    let fg = GetForegroundWindow();
                    if !fg.0.is_null() && fg != hwnd {
                        PREVIOUS_FOREGROUND_HWND.store(fg.0 as isize, Ordering::Relaxed);
                    }
                    let _guard = EX_STYLE_LOCK.lock();
                    let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                    let desired = ex_style & !(WS_EX_NOACTIVATE.0 as isize);
                    if desired != ex_style {
                        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, desired);
                    }
                }
                let _ = window.set_focus();
            } else {
                apply_windows_mode(&window, DockMode::DesktopPinned)?;
            }
        } else if active {
            let _ = window.set_focus();
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (current_mode, active, window);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::handle_modifier_edge;

    #[test]
    fn toggles_both_directions_on_clean_chord_release() {
        let (mut lctrl, mut lalt, mut armed, mut other) = (false, false, false, false);

        assert!(!handle_modifier_edge(true, false, &mut lctrl, lalt, &mut armed, &mut other));
        assert!(!handle_modifier_edge(true, false, &mut lalt, lctrl, &mut armed, &mut other));
        assert!(handle_modifier_edge(false, true, &mut lalt, lctrl, &mut armed, &mut other));
        assert!(!handle_modifier_edge(false, true, &mut lctrl, lalt, &mut armed, &mut other));

        // Second press in reverse order (LAlt then LCtrl)
        assert!(!handle_modifier_edge(true, false, &mut lalt, lctrl, &mut armed, &mut other));
        assert!(!handle_modifier_edge(true, false, &mut lctrl, lalt, &mut armed, &mut other));
        assert!(handle_modifier_edge(false, true, &mut lctrl, lalt, &mut armed, &mut other));
        assert!(!handle_modifier_edge(false, true, &mut lalt, lctrl, &mut armed, &mut other));
    }

    #[test]
    fn cancels_toggle_when_other_key_is_pressed() {
        let (mut lctrl, mut lalt, mut armed, mut other) = (false, false, false, false);

        assert!(!handle_modifier_edge(true, false, &mut lctrl, lalt, &mut armed, &mut other));
        assert!(!handle_modifier_edge(true, false, &mut lalt, lctrl, &mut armed, &mut other));
        other = true;
        armed = false;
        assert!(!handle_modifier_edge(false, true, &mut lalt, lctrl, &mut armed, &mut other));
        assert!(!handle_modifier_edge(false, true, &mut lctrl, lalt, &mut armed, &mut other));
    }
}
