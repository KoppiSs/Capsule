use std::path::{Path, PathBuf};
use tauri::AppHandle;

#[cfg(target_os = "windows")]
const RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(target_os = "windows")]
const LEGACY_RUN_VALUE_NAME: &str = "desktop-widget";

#[cfg(target_os = "windows")]
fn autostart_entry_name(app: &AppHandle) -> &str {
    app.config()
        .product_name
        .as_deref()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or(app.package_info().name.as_str())
}

#[cfg(target_os = "windows")]
fn is_debug_binary_path(path: &Path) -> bool {
    let normalized = path.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    normalized.contains(r"\target\debug\")
}

#[cfg(target_os = "windows")]
fn parse_run_command_exe_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(after_quote) = trimmed.strip_prefix('"') {
        if let Some(end_quote) = after_quote.find('"') {
            return PathBuf::from(&after_quote[..end_quote]);
        }
    }

    let candidate = PathBuf::from(trimmed);
    if candidate.is_file() {
        return candidate;
    }

    let first_token = trimmed.split_whitespace().next().unwrap_or(trimmed);
    PathBuf::from(first_token)
}

#[cfg(target_os = "windows")]
fn resolve_release_executable(app: &AppHandle) -> Result<PathBuf, String> {
    let current_exe = std::env::current_exe()
        .map_err(|e| format!("Failed to locate current executable: {e}"))?;

    if !cfg!(debug_assertions) && !tauri::is_dev() && !is_debug_binary_path(&current_exe) {
        return Ok(current_exe);
    }

    let product_name = autostart_entry_name(app);
    let exe_file_name = current_exe
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("capsule.exe");

    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let base = PathBuf::from(local_app_data);
        candidates.push(base.join(product_name).join(format!("{product_name}.exe")));
        candidates.push(
            base.join("Programs")
                .join(product_name)
                .join(format!("{product_name}.exe")),
        );
    }
    if let Ok(program_files) = std::env::var("ProgramFiles") {
        candidates.push(
            PathBuf::from(program_files)
                .join(product_name)
                .join(format!("{product_name}.exe")),
        );
    }

    // In `tauri dev`, current_exe is typically `...\target\debug\<bin>.exe`.
    if let Some(debug_dir) = current_exe.parent() {
        if debug_dir
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("debug"))
        {
            if let Some(target_dir) = debug_dir.parent() {
                let release_dir = target_dir.join("release");
                candidates.push(release_dir.join(format!("{product_name}.exe")));
                candidates.push(release_dir.join(exe_file_name));
            }
        }
    }

    for candidate in candidates {
        if candidate.is_file() && !is_debug_binary_path(&candidate) {
            return Ok(candidate);
        }
    }

    Err(
        "Startup on Boot requires a release build. Run \"npm run tauri build\" first."
            .to_string(),
    )
}

#[cfg(target_os = "windows")]
mod win_reg {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, WIN32_ERROR};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY,
        HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE,
    };

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    struct OpenKey(HKEY);

    impl Drop for OpenKey {
        fn drop(&mut self) {
            unsafe {
                let _ = RegCloseKey(self.0);
            }
        }
    }

    fn open_run_key(access: u32) -> Result<OpenKey, String> {
        let subkey_w = to_wide(super::RUN_SUBKEY);
        let mut hkey = HKEY::default();
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey_w.as_ptr()),
                Some(0),
                windows::Win32::System::Registry::REG_SAM_FLAGS(access),
                &mut hkey,
            )
        };
        if status != WIN32_ERROR(0) {
            return Err(format!("Failed to open Windows Run registry key ({})", status.0));
        }
        Ok(OpenKey(hkey))
    }

    pub fn read_run_value(name: &str) -> Result<Option<String>, String> {
        let key = open_run_key(KEY_QUERY_VALUE.0)?;
        let name_w = to_wide(name);
        let mut value_type = REG_VALUE_TYPE::default();
        let mut byte_len: u32 = 0;

        let probe_status = unsafe {
            RegQueryValueExW(
                key.0,
                PCWSTR(name_w.as_ptr()),
                None,
                Some(&mut value_type),
                None,
                Some(&mut byte_len),
            )
        };

        if probe_status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if probe_status != WIN32_ERROR(0) {
            return Err(format!(
                "Failed to query Windows Run registry value ({})",
                probe_status.0
            ));
        }
        if value_type != REG_SZ && value_type != REG_EXPAND_SZ {
            return Ok(None);
        }

        let word_len = (byte_len as usize).div_ceil(2).max(1);
        let mut buf = vec![0u16; word_len];
        let mut actual_bytes = (buf.len() * 2) as u32;
        let read_status = unsafe {
            RegQueryValueExW(
                key.0,
                PCWSTR(name_w.as_ptr()),
                None,
                Some(&mut value_type),
                Some(buf.as_mut_ptr() as *mut u8),
                Some(&mut actual_bytes),
            )
        };
        if read_status != WIN32_ERROR(0) {
            return Err(format!(
                "Failed to read Windows Run registry value ({})",
                read_status.0
            ));
        }

        let u16_count = (actual_bytes as usize / 2).min(buf.len());
        let nul_pos = buf[..u16_count]
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(u16_count);
        Ok(Some(String::from_utf16_lossy(&buf[..nul_pos])))
    }

    pub fn write_run_value(name: &str, command: &str) -> Result<(), String> {
        let key = open_run_key(KEY_SET_VALUE.0)?;
        let name_w = to_wide(name);
        let value_w = to_wide(command);
        let byte_slice = unsafe {
            std::slice::from_raw_parts(value_w.as_ptr() as *const u8, value_w.len() * 2)
        };
        let status = unsafe {
            RegSetValueExW(
                key.0,
                PCWSTR(name_w.as_ptr()),
                Some(0),
                REG_SZ,
                Some(byte_slice),
            )
        };
        if status != WIN32_ERROR(0) {
            return Err(format!(
                "Failed to write Windows Run registry value ({})",
                status.0
            ));
        }
        Ok(())
    }

    pub fn delete_run_value(name: &str) -> Result<(), String> {
        let key = open_run_key(KEY_SET_VALUE.0)?;
        let name_w = to_wide(name);
        let status = unsafe { RegDeleteValueW(key.0, PCWSTR(name_w.as_ptr())) };
        if status == ERROR_FILE_NOT_FOUND || status == WIN32_ERROR(0) {
            return Ok(());
        }
        Err(format!(
            "Failed to remove Windows Run registry value ({})",
            status.0
        ))
    }
}

/// Removes any legacy `desktop-widget` startup entry from HKCU Run if present.
pub fn cleanup_legacy_autostart_entry() {
    #[cfg(target_os = "windows")]
    {
        if let Ok(Some(_)) = win_reg::read_run_value(LEGACY_RUN_VALUE_NAME) {
            let _ = win_reg::delete_run_value(LEGACY_RUN_VALUE_NAME);
        }
    }
}

/// Repairs or removes stale debug-binary Windows startup entries on launch.
pub fn repair_autostart_on_startup(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    {
        let value_name = autostart_entry_name(app);
        let Ok(Some(raw)) = win_reg::read_run_value(value_name) else {
            return;
        };
        let registered_exe = parse_run_command_exe_path(&raw);
        if is_debug_binary_path(&registered_exe) || !registered_exe.is_file() {
            match resolve_release_executable(app) {
                Ok(release_exe) => {
                    let quoted = format!("\"{}\"", release_exe.display());
                    let _ = win_reg::write_run_value(value_name, &quoted);
                }
                Err(_) => {
                    let _ = win_reg::delete_run_value(value_name);
                }
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
    }
}

#[tauri::command]
pub fn get_autostart_enabled(app: AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        let value_name = autostart_entry_name(&app);
        let Some(raw) = win_reg::read_run_value(value_name)? else {
            return Ok(false);
        };
        let registered_exe = parse_run_command_exe_path(&raw);
        Ok(registered_exe.is_file() && !is_debug_binary_path(&registered_exe))
    }
    #[cfg(not(target_os = "windows"))]
    {
        use tauri_plugin_autostart::ManagerExt;
        app.autolaunch().is_enabled().map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub fn set_autostart_enabled(app: AppHandle, enabled: bool) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        let value_name = autostart_entry_name(&app);
        if enabled {
            let release_exe = resolve_release_executable(&app)?;
            let quoted = format!("\"{}\"", release_exe.display());
            win_reg::write_run_value(value_name, &quoted)?;
            Ok(true)
        } else {
            win_reg::delete_run_value(value_name)?;
            Ok(false)
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        use tauri_plugin_autostart::ManagerExt;
        if enabled {
            app.autolaunch().enable().map_err(|e| e.to_string())?;
        } else {
            app.autolaunch().disable().map_err(|e| e.to_string())?;
        }
        app.autolaunch().is_enabled().map_err(|e| e.to_string())
    }
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::{is_debug_binary_path, parse_run_command_exe_path};
    use std::path::Path;

    #[test]
    fn detects_debug_target_paths() {
        assert!(is_debug_binary_path(Path::new(
            r"C:\Users\Example\Projects\Capsule\src-tauri\target\debug\capsule.exe"
        )));
        assert!(!is_debug_binary_path(Path::new(
            r"C:\Users\Example\Projects\Capsule\src-tauri\target\release\capsule.exe"
        )));
        assert!(!is_debug_binary_path(Path::new(
            r"C:\Users\Example\AppData\Local\Capsule\Capsule.exe"
        )));
    }

    #[test]
    fn parses_quoted_registry_command() {
        let parsed = parse_run_command_exe_path(
            r#""C:\Users\Example\Projects\Capsule\src-tauri\target\release\capsule.exe" --minimized"#,
        );
        assert_eq!(
            parsed,
            Path::new(
                r"C:\Users\Example\Projects\Capsule\src-tauri\target\release\capsule.exe"
            )
        );
    }
}
