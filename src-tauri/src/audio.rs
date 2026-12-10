use serde::Serialize;
use windows::{
    core::{Interface, Result as WinResult, PWSTR},
    Win32::{
        Foundation::{CloseHandle, S_OK},
        Media::Audio::{
            eMultimedia, eRender,
            Endpoints::IAudioEndpointVolume,
            AudioSessionStateActive, AudioSessionStateExpired, IAudioSessionControl2,
            IAudioSessionManager2, IMMDevice, IMMDeviceEnumerator, ISimpleAudioVolume,
            MMDeviceEnumerator,
        },
        System::{
            Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
                COINIT_MULTITHREADED,
            },
            Threading::{
                OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
                PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
    },
};

use crate::media::normalize_source_app;

const SYSTEM_MASTER_NAME: &str = "System Master";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveMediaVolumePayload {
    pub volume: f32,
    pub muted: bool,
    pub target_name: String,
    pub is_app_specific: bool,
}

struct ComMtaGuard {
    owns_init: bool,
}

impl ComMtaGuard {
    fn new() -> Result<Self, String> {
        const RPC_E_CHANGED_MODE: i32 = -2_147_417_850_i32;
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr.is_ok() {
            Ok(Self { owns_init: true })
        } else if hr.0 == RPC_E_CHANGED_MODE {
            Ok(Self { owns_init: false })
        } else {
            Err(format!("Failed to initialize COM: {hr}"))
        }
    }
}

impl Drop for ComMtaGuard {
    fn drop(&mut self) {
        if self.owns_init {
            unsafe { CoUninitialize() };
        }
    }
}

fn default_render_device() -> WinResult<IMMDevice> {
    unsafe {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER)?;
        enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia)
    }
}

fn resolve_process_exe_name(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let query_result = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        );
        let _ = CloseHandle(handle);

        query_result.ok()?;
        if len == 0 {
            return None;
        }

        let full_path = String::from_utf16_lossy(&buf[..len as usize]);
        let exe = full_path.rsplit(['\\', '/']).next()?.trim();
        if exe.is_empty() {
            None
        } else {
            Some(exe.to_string())
        }
    }
}

fn strip_exe_suffix(value: &str) -> &str {
    value.strip_suffix(".exe").unwrap_or(value)
}

fn matches_app_id(exe_name: &str, app_id: &str) -> bool {
    let exe_lower = exe_name.trim().to_ascii_lowercase();
    let id_lower = app_id.trim().to_ascii_lowercase();
    if exe_lower.is_empty() || id_lower.is_empty() {
        return false;
    }
    if exe_lower == id_lower {
        return true;
    }

    let exe_stem = strip_exe_suffix(&exe_lower);
    let id_stem = strip_exe_suffix(&id_lower);
    if exe_stem == id_stem {
        return true;
    }

    // Allow substring matching for UWP / Chromium / Electron process variants.
    if exe_stem.len() >= 3 && id_stem.len() >= 3 {
        exe_stem.contains(id_stem) || id_stem.contains(exe_stem)
    } else {
        false
    }
}

struct MatchedSession {
    volume: ISimpleAudioVolume,
    exe_name: String,
    is_active: bool,
}

fn find_matching_sessions(device: &IMMDevice, app_id: &str) -> Vec<MatchedSession> {
    let trimmed_id = app_id.trim();
    if trimmed_id.is_empty() {
        return Vec::new();
    }

    let manager: IAudioSessionManager2 =
        match unsafe { device.Activate(CLSCTX_INPROC_SERVER, None) } {
            Ok(mgr) => mgr,
            Err(_) => return Vec::new(),
        };

    let enumerator = match unsafe { manager.GetSessionEnumerator() } {
        Ok(en) => en,
        Err(_) => return Vec::new(),
    };

    let count = match unsafe { enumerator.GetCount() } {
        Ok(c) if c > 0 => c,
        _ => return Vec::new(),
    };

    let mut matched = Vec::new();
    for idx in 0..count {
        let Ok(control) = (unsafe { enumerator.GetSession(idx) }) else {
            continue;
        };

        let Ok(state) = (unsafe { control.GetState() }) else {
            continue;
        };
        if state == AudioSessionStateExpired {
            continue;
        }

        let Ok(control2) = control.cast::<IAudioSessionControl2>() else {
            continue;
        };
        if unsafe { control2.IsSystemSoundsSession() } == S_OK {
            continue;
        }

        let Ok(pid) = (unsafe { control2.GetProcessId() }) else {
            continue;
        };
        let Some(exe_name) = resolve_process_exe_name(pid) else {
            continue;
        };

        if !matches_app_id(&exe_name, trimmed_id) {
            continue;
        }

        if let Ok(simple_vol) = control.cast::<ISimpleAudioVolume>() {
            matched.push(MatchedSession {
                volume: simple_vol,
                exe_name,
                is_active: state == AudioSessionStateActive,
            });
        }
    }

    // Prefer active audio sessions first when reading the current level.
    matched.sort_by_key(|s| !s.is_active);
    matched
}

fn resolve_target_display_name(app_id: &str, exe_name: &str) -> String {
    normalize_source_app(app_id)
        .1
        .or_else(|| normalize_source_app(exe_name).1)
        .unwrap_or_else(|| strip_exe_suffix(exe_name).to_string())
}

fn read_master_endpoint(device: &IMMDevice) -> Result<ActiveMediaVolumePayload, String> {
    unsafe {
        let endpoint: IAudioEndpointVolume = device
            .Activate(CLSCTX_INPROC_SERVER, None)
            .map_err(|e| format!("Failed to access master audio endpoint: {e}"))?;
        let volume = endpoint
            .GetMasterVolumeLevelScalar()
            .map_err(|e| format!("Failed to read master volume: {e}"))?
            .clamp(0.0, 1.0);
        let muted = endpoint
            .GetMute()
            .map(|b| b.as_bool())
            .map_err(|e| format!("Failed to read master mute state: {e}"))?;
        Ok(ActiveMediaVolumePayload {
            volume,
            muted,
            target_name: SYSTEM_MASTER_NAME.to_string(),
            is_app_specific: false,
        })
    }
}

#[tauri::command]
pub fn get_active_media_volume(
    source_app_id: Option<String>,
) -> Result<ActiveMediaVolumePayload, String> {
    let _com = ComMtaGuard::new()?;
    let device = default_render_device()
        .map_err(|e| format!("Failed to resolve default audio device: {e}"))?;

    if let Some(app_id) = source_app_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let matched = find_matching_sessions(&device, app_id);
        if let Some(primary) = matched.first() {
            let volume = unsafe { primary.volume.GetMasterVolume() }
                .map_err(|e| format!("Failed to read app volume: {e}"))?
                .clamp(0.0, 1.0);
            let muted = unsafe { primary.volume.GetMute() }
                .map(|b| b.as_bool())
                .map_err(|e| format!("Failed to read app mute state: {e}"))?;
            return Ok(ActiveMediaVolumePayload {
                volume,
                muted,
                target_name: resolve_target_display_name(app_id, &primary.exe_name),
                is_app_specific: true,
            });
        }
    }

    read_master_endpoint(&device)
}

#[tauri::command]
pub fn set_active_media_volume(
    source_app_id: Option<String>,
    volume: f32,
) -> Result<ActiveMediaVolumePayload, String> {
    if !volume.is_finite() {
        return Err("Invalid volume level".to_string());
    }
    let clamped = volume.clamp(0.0, 1.0);

    let _com = ComMtaGuard::new()?;
    let device = default_render_device()
        .map_err(|e| format!("Failed to resolve default audio device: {e}"))?;

    if let Some(app_id) = source_app_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let matched = find_matching_sessions(&device, app_id);
        if let Some(primary) = matched.first() {
            for session in &matched {
                unsafe {
                    if clamped > 0.0
                        && session
                            .volume
                            .GetMute()
                            .map(|b| b.as_bool())
                            .unwrap_or(false)
                    {
                        let _ = session.volume.SetMute(false, std::ptr::null());
                    }
                    let _ = session.volume.SetMasterVolume(clamped, std::ptr::null());
                }
            }
            let muted = unsafe { primary.volume.GetMute() }
                .map(|b| b.as_bool())
                .unwrap_or(false);
            return Ok(ActiveMediaVolumePayload {
                volume: clamped,
                muted,
                target_name: resolve_target_display_name(app_id, &primary.exe_name),
                is_app_specific: true,
            });
        }
    }

    unsafe {
        let endpoint: IAudioEndpointVolume = device
            .Activate(CLSCTX_INPROC_SERVER, None)
            .map_err(|e| format!("Failed to access master audio endpoint: {e}"))?;
        if clamped > 0.0 && endpoint.GetMute().map(|b| b.as_bool()).unwrap_or(false) {
            let _ = endpoint.SetMute(false, std::ptr::null());
        }
        endpoint
            .SetMasterVolumeLevelScalar(clamped, std::ptr::null())
            .map_err(|e| format!("Failed to set master volume: {e}"))?;
        let muted = endpoint.GetMute().map(|b| b.as_bool()).unwrap_or(false);
        Ok(ActiveMediaVolumePayload {
            volume: clamped,
            muted,
            target_name: SYSTEM_MASTER_NAME.to_string(),
            is_app_specific: false,
        })
    }
}

#[tauri::command]
pub fn set_active_media_mute(
    source_app_id: Option<String>,
    muted: bool,
) -> Result<ActiveMediaVolumePayload, String> {
    let _com = ComMtaGuard::new()?;
    let device = default_render_device()
        .map_err(|e| format!("Failed to resolve default audio device: {e}"))?;

    if let Some(app_id) = source_app_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let matched = find_matching_sessions(&device, app_id);
        if let Some(primary) = matched.first() {
            for session in &matched {
                unsafe {
                    let _ = session.volume.SetMute(muted, std::ptr::null());
                }
            }
            let volume = unsafe { primary.volume.GetMasterVolume() }
                .unwrap_or(0.0)
                .clamp(0.0, 1.0);
            return Ok(ActiveMediaVolumePayload {
                volume,
                muted,
                target_name: resolve_target_display_name(app_id, &primary.exe_name),
                is_app_specific: true,
            });
        }
    }

    unsafe {
        let endpoint: IAudioEndpointVolume = device
            .Activate(CLSCTX_INPROC_SERVER, None)
            .map_err(|e| format!("Failed to access master audio endpoint: {e}"))?;
        endpoint
            .SetMute(muted, std::ptr::null())
            .map_err(|e| format!("Failed to set master mute: {e}"))?;
        let volume = endpoint
            .GetMasterVolumeLevelScalar()
            .unwrap_or(0.0)
            .clamp(0.0, 1.0);
        Ok(ActiveMediaVolumePayload {
            volume,
            muted,
            target_name: SYSTEM_MASTER_NAME.to_string(),
            is_app_specific: false,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::matches_app_id;

    #[test]
    fn matches_exact_case_insensitive_and_variant_executables() {
        assert!(matches_app_id("Spotify.exe", "spotify.exe"));
        assert!(matches_app_id("TIDAL.exe", "tidal.exe"));
        assert!(matches_app_id("chrome.exe", "chrome.exe"));
        assert!(matches_app_id("TIDALPlayer.exe", "tidal.exe"));
        assert!(!matches_app_id("discord.exe", "spotify.exe"));
        assert!(!matches_app_id("", "spotify.exe"));
    }
}
