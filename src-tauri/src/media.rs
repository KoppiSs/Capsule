use std::{
    collections::hash_map::DefaultHasher,
    hash::{Hash, Hasher},
    sync::{mpsc as std_mpsc, Arc, Mutex},
    time::Duration,
};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use smtc_suite::{
    MediaCommand, MediaController, MediaManager, MediaUpdate, NowPlayingInfo, PlaybackStatus,
    SmtcControlCommand,
};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::mpsc;
use volumecontrol::AudioDevice;
use windows::{
    core::{implement, PCWSTR, Result as WinResult},
    Foundation::TypedEventHandler,
    Media::Control::{
        GlobalSystemMediaTransportControlsSession as WinRtMediaSession,
        GlobalSystemMediaTransportControlsSessionManager as WinRtMediaSessionManager,
    },
    Storage::Streams::{Buffer, DataReader, InputStreamOptions},
    Win32::{
        Foundation::PROPERTYKEY,
        Media::Audio::{
            eConsole, eRender,
            Endpoints::{
                IAudioEndpointVolume, IAudioEndpointVolumeCallback,
                IAudioEndpointVolumeCallback_Impl,
            },
            IMMDeviceEnumerator, IMMNotificationClient, IMMNotificationClient_Impl,
            MMDeviceEnumerator, AUDIO_VOLUME_NOTIFICATION_DATA, DEVICE_STATE, EDataFlow, ERole,
        },
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_MULTITHREADED,
        },
    },
};

pub const MEDIA_UPDATE_EVENT: &str = "media-update";
pub const MASTER_VOLUME_CHANGED_EVENT: &str = "master-volume-changed";
const MAX_COVER_SIZE_BYTES: u64 = 20_971_520;
const THUMBNAIL_RECHECK_DELAY: Duration = Duration::from_millis(350);

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaUpdatePayload {
    pub title: String,
    pub artist: String,
    pub is_playing: bool,
    pub playback_status: String,
    pub thumbnail: Option<String>,
    pub has_session: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MasterVolumePayload {
    pub level: u8,
    pub muted: bool,
}

pub struct MediaState {
    controller: Mutex<Option<MediaController>>,
    snapshot: Arc<Mutex<MediaUpdatePayload>>,
}

impl Default for MediaState {
    fn default() -> Self {
        Self {
            controller: Mutex::new(None),
            snapshot: Arc::new(Mutex::new(MediaUpdatePayload::default())),
        }
    }
}

impl MediaState {
    fn set_controller(&self, controller: MediaController) {
        if let Ok(mut guard) = self.controller.lock() {
            *guard = Some(controller);
        }
    }

    fn command_tx(&self) -> Result<mpsc::Sender<MediaCommand>, String> {
        let guard = self
            .controller
            .lock()
            .map_err(|_| "Media controller lock poisoned".to_string())?;
        guard
            .as_ref()
            .map(|c| c.command_tx.clone())
            .ok_or_else(|| "Media controller is not initialized".to_string())
    }

    fn is_playing(&self) -> bool {
        self.snapshot
            .lock()
            .map(|s| s.is_playing)
            .unwrap_or(false)
    }

    fn update_snapshot(&self, payload: &MediaUpdatePayload) {
        if let Ok(mut guard) = self.snapshot.lock() {
            *guard = payload.clone();
        }
    }
}

#[derive(Debug, Clone)]
struct ThumbnailSyncEvent {
    title: String,
    cover_hash: Option<u64>,
    thumbnail: Option<String>,
}

#[derive(Default)]
struct MediaTracker {
    last_track_key: Option<(String, String)>,
    current_cover_hash: Option<u64>,
    current_thumbnail: Option<String>,
    latest_winrt_cover: Option<ThumbnailSyncEvent>,
    last_emitted: MediaUpdatePayload,
}

impl MediaTracker {
    fn emit_if_changed(&mut self, next: MediaUpdatePayload) -> Option<MediaUpdatePayload> {
        if next != self.last_emitted {
            self.last_emitted = next.clone();
            Some(next)
        } else {
            None
        }
    }

    fn apply_track_changed(&mut self, info: &NowPlayingInfo) -> Option<MediaUpdatePayload> {
        let title = info.title.as_deref().unwrap_or_default().trim().to_string();
        let artist = info.artist.as_deref().unwrap_or_default().trim().to_string();
        let status = info.playback_status.unwrap_or(PlaybackStatus::Stopped);
        let is_playing = status == PlaybackStatus::Playing;
        let playback_status = match status {
            PlaybackStatus::Playing => "playing",
            PlaybackStatus::Paused => "paused",
            PlaybackStatus::Stopped => "stopped",
        }
        .to_string();
        let has_session =
            !title.is_empty() || !artist.is_empty() || status != PlaybackStatus::Stopped;

        let track_key = (title.clone(), artist.clone());
        let track_changed = self.last_track_key.as_ref() != Some(&track_key);

        if track_changed {
            self.last_track_key = Some(track_key);
            self.current_cover_hash = None;
            self.current_thumbnail = None;

            if has_session {
                if let Some(cached) = self.latest_winrt_cover.as_ref() {
                    if cached.title == title {
                        self.current_cover_hash = cached.cover_hash;
                        self.current_thumbnail = cached.thumbnail.clone();
                    }
                }
            }
        }

        if !has_session {
            self.current_cover_hash = None;
            self.current_thumbnail = None;
            self.latest_winrt_cover = None;
        } else {
            let has_authoritative_winrt_cover = self
                .latest_winrt_cover
                .as_ref()
                .is_some_and(|cached| cached.title == title);

            if !has_authoritative_winrt_cover {
                if let Some(bytes) = info.cover_data.as_deref().filter(|b| !b.is_empty()) {
                    let hash = hash_bytes(bytes);
                    if Some(hash) != self.current_cover_hash || self.current_thumbnail.is_none() {
                        self.current_cover_hash = Some(hash);
                        self.current_thumbnail = Some(encode_cover_data_url(bytes));
                    }
                }
            }
        }

        self.emit_if_changed(MediaUpdatePayload {
            title,
            artist,
            is_playing,
            playback_status,
            thumbnail: self.current_thumbnail.clone(),
            has_session,
        })
    }

    fn apply_thumbnail_sync(&mut self, event: ThumbnailSyncEvent) -> Option<MediaUpdatePayload> {
        if event.title.is_empty() {
            self.latest_winrt_cover = None;
            return None;
        }

        let matches_active_title = self
            .last_track_key
            .as_ref()
            .is_some_and(|(active_title, _)| active_title == &event.title);

        self.latest_winrt_cover = Some(event.clone());

        if !matches_active_title || !self.last_emitted.has_session {
            return None;
        }

        if event.cover_hash == self.current_cover_hash && event.thumbnail == self.current_thumbnail
        {
            return None;
        }

        self.current_cover_hash = event.cover_hash;
        self.current_thumbnail = event.thumbnail;

        let mut next = self.last_emitted.clone();
        next.thumbnail = self.current_thumbnail.clone();
        self.emit_if_changed(next)
    }

    fn apply_sessions_empty(&mut self) -> Option<MediaUpdatePayload> {
        self.last_track_key = None;
        self.current_cover_hash = None;
        self.current_thumbnail = None;
        self.latest_winrt_cover = None;

        self.emit_if_changed(MediaUpdatePayload {
            playback_status: "stopped".to_string(),
            ..MediaUpdatePayload::default()
        })
    }
}

fn hash_bytes(bytes: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    hasher.finish()
}

fn detect_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        "image/png"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.starts_with(b"GIF8") {
        "image/gif"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if bytes.starts_with(b"BM") {
        "image/bmp"
    } else {
        "image/png"
    }
}

fn encode_cover_data_url(bytes: &[u8]) -> String {
    let mime = detect_image_mime(bytes);
    let encoded = STANDARD.encode(bytes);
    format!("data:{mime};base64,{encoded}")
}

fn scalar_to_percent(scalar: f32) -> u8 {
    (scalar.clamp(0.0, 1.0) * 100.0).round() as u8
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ThumbWatchSignal {
    RebindSession,
    RefreshProps,
}

struct WatchedSmtcSession {
    session: WinRtMediaSession,
    media_props_token: i64,
}

impl WatchedSmtcSession {
    fn attach(
        session: WinRtMediaSession,
        signal_tx: &std_mpsc::Sender<ThumbWatchSignal>,
    ) -> WinResult<Self> {
        let tx = signal_tx.clone();
        let token = session.MediaPropertiesChanged(&TypedEventHandler::new(move |_, _| {
            let _ = tx.send(ThumbWatchSignal::RefreshProps);
            Ok(())
        }))?;
        Ok(Self {
            session,
            media_props_token: token,
        })
    }
}

impl Drop for WatchedSmtcSession {
    fn drop(&mut self) {
        let _ = self
            .session
            .RemoveMediaPropertiesChanged(self.media_props_token);
    }
}

fn read_session_thumbnail(session: &WinRtMediaSession) -> WinResult<ThumbnailSyncEvent> {
    let props = session.TryGetMediaPropertiesAsync()?.join()?;
    let title = props
        .Title()
        .map(|h| h.to_string_lossy().trim().to_string())
        .unwrap_or_default();

    let Ok(thumb_ref) = props.Thumbnail() else {
        return Ok(ThumbnailSyncEvent {
            title,
            cover_hash: None,
            thumbnail: None,
        });
    };

    let stream = thumb_ref.OpenReadAsync()?.join()?;
    let size = stream.Size()?;
    if size == 0 || size > MAX_COVER_SIZE_BYTES {
        return Ok(ThumbnailSyncEvent {
            title,
            cover_hash: None,
            thumbnail: None,
        });
    }

    let buffer = Buffer::Create(size as u32)?;
    let bytes_buffer = stream
        .ReadAsync(&buffer, buffer.Capacity()?, InputStreamOptions::None)?
        .join()?;
    let len = bytes_buffer.Length()? as usize;
    if len == 0 {
        return Ok(ThumbnailSyncEvent {
            title,
            cover_hash: None,
            thumbnail: None,
        });
    }

    let reader = DataReader::FromBuffer(&bytes_buffer)?;
    let mut bytes = vec![0u8; len];
    reader.ReadBytes(&mut bytes)?;

    let cover_hash = Some(hash_bytes(&bytes));
    let thumbnail = Some(encode_cover_data_url(&bytes));
    Ok(ThumbnailSyncEvent {
        title,
        cover_hash,
        thumbnail,
    })
}

/// Watches Windows SMTC `MediaPropertiesChanged` directly so artwork updates
/// that arrive after the initial track-title change (common in browsers, Spotify,
/// and Electron players) always replace stale thumbnails from the previous track.
fn start_smtc_thumbnail_watcher(thumb_tx: mpsc::Sender<ThumbnailSyncEvent>) {
    if let Err(err) = std::thread::Builder::new()
        .name("smtc_thumbnail_watcher".to_string())
        .spawn(move || {
            let Some(_com) = ComMtaGuard::new() else {
                eprintln!("Warning: failed to initialize COM for SMTC thumbnail watcher");
                return;
            };

            let manager = match WinRtMediaSessionManager::RequestAsync()
                .and_then(|op| op.join())
            {
                Ok(mgr) => mgr,
                Err(err) => {
                    eprintln!("Warning: failed to open SMTC session manager for thumbnails: {err}");
                    return;
                }
            };

            let (signal_tx, signal_rx) = std_mpsc::channel::<ThumbWatchSignal>();
            let tx_current = signal_tx.clone();
            let current_token = manager
                .CurrentSessionChanged(&TypedEventHandler::new(move |_, _| {
                    let _ = tx_current.send(ThumbWatchSignal::RebindSession);
                    Ok(())
                }))
                .ok();
            let tx_sessions = signal_tx.clone();
            let sessions_token = manager
                .SessionsChanged(&TypedEventHandler::new(move |_, _| {
                    let _ = tx_sessions.send(ThumbWatchSignal::RebindSession);
                    Ok(())
                }))
                .ok();

            let mut watched_session: Option<WatchedSmtcSession> = None;
            let mut last_title = String::new();
            let mut pending_recheck = false;

            let _ = signal_tx.send(ThumbWatchSignal::RebindSession);

            loop {
                let first_signal = if pending_recheck {
                    match signal_rx.recv_timeout(THUMBNAIL_RECHECK_DELAY) {
                        Ok(sig) => Some(sig),
                        Err(std_mpsc::RecvTimeoutError::Timeout) => {
                            pending_recheck = false;
                            Some(ThumbWatchSignal::RefreshProps)
                        }
                        Err(std_mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                } else {
                    match signal_rx.recv() {
                        Ok(sig) => Some(sig),
                        Err(_) => break,
                    }
                };

                let Some(sig) = first_signal else {
                    continue;
                };

                let mut need_rebind = sig == ThumbWatchSignal::RebindSession;
                let mut need_refresh = sig == ThumbWatchSignal::RefreshProps;

                while let Ok(next_sig) = signal_rx.try_recv() {
                    match next_sig {
                        ThumbWatchSignal::RebindSession => need_rebind = true,
                        ThumbWatchSignal::RefreshProps => need_refresh = true,
                    }
                }

                if need_rebind {
                    watched_session = None;
                    if let Ok(session) = manager.GetCurrentSession() {
                        watched_session = WatchedSmtcSession::attach(session, &signal_tx).ok();
                    }
                    need_refresh = true;
                }

                if need_refresh {
                    if let Some(watched) = watched_session.as_ref() {
                        if let Ok(event) = read_session_thumbnail(&watched.session) {
                            if !event.title.is_empty() && event.title != last_title {
                                last_title = event.title.clone();
                                pending_recheck = true;
                            }
                            let _ = thumb_tx.try_send(event);
                        }
                    } else {
                        last_title.clear();
                        pending_recheck = false;
                    }
                }
            }

            drop(watched_session);
            if let Some(token) = current_token {
                let _ = manager.RemoveCurrentSessionChanged(token);
            }
            if let Some(token) = sessions_token {
                let _ = manager.RemoveSessionsChanged(token);
            }
        })
    {
        eprintln!("Warning: failed to spawn SMTC thumbnail watcher thread: {err}");
    }
}

#[implement(IAudioEndpointVolumeCallback)]
struct EndpointVolumeCallback {
    volume_tx: mpsc::Sender<MasterVolumePayload>,
}

#[allow(non_snake_case)]
impl IAudioEndpointVolumeCallback_Impl for EndpointVolumeCallback_Impl {
    fn OnNotify(&self, pnotify: *mut AUDIO_VOLUME_NOTIFICATION_DATA) -> WinResult<()> {
        if !pnotify.is_null() {
            // SAFETY: WASAPI guarantees `pnotify` points to a valid
            // `AUDIO_VOLUME_NOTIFICATION_DATA` for the duration of `OnNotify`.
            let data = unsafe { &*pnotify };
            let payload = MasterVolumePayload {
                level: scalar_to_percent(data.fMasterVolume),
                muted: data.bMuted.as_bool(),
            };
            let _ = self.volume_tx.try_send(payload);
        }
        Ok(())
    }
}

#[implement(IMMNotificationClient)]
struct DefaultDeviceNotificationClient {
    rebind_tx: std_mpsc::Sender<()>,
}

#[allow(non_snake_case)]
impl IMMNotificationClient_Impl for DefaultDeviceNotificationClient_Impl {
    fn OnDeviceStateChanged(&self, _pwstrdeviceid: &PCWSTR, _dwnewstate: DEVICE_STATE) -> WinResult<()> {
        Ok(())
    }

    fn OnDeviceAdded(&self, _pwstrdeviceid: &PCWSTR) -> WinResult<()> {
        Ok(())
    }

    fn OnDeviceRemoved(&self, _pwstrdeviceid: &PCWSTR) -> WinResult<()> {
        Ok(())
    }

    fn OnDefaultDeviceChanged(
        &self,
        flow: EDataFlow,
        role: ERole,
        _pwstrdefaultdeviceid: &PCWSTR,
    ) -> WinResult<()> {
        if flow == eRender && role == eConsole {
            let _ = self.rebind_tx.send(());
        }
        Ok(())
    }

    fn OnPropertyValueChanged(&self, _pwstrdeviceid: &PCWSTR, _key: &PROPERTYKEY) -> WinResult<()> {
        Ok(())
    }
}

struct ComMtaGuard {
    owns_init: bool,
}

impl ComMtaGuard {
    fn new() -> Option<Self> {
        const RPC_E_CHANGED_MODE: i32 = -2_147_417_850_i32;
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr.is_ok() {
            Some(Self { owns_init: true })
        } else if hr.0 == RPC_E_CHANGED_MODE {
            Some(Self { owns_init: false })
        } else {
            None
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

fn attach_default_endpoint(
    enumerator: &IMMDeviceEnumerator,
    volume_tx: &mpsc::Sender<MasterVolumePayload>,
) -> WinResult<(IAudioEndpointVolume, IAudioEndpointVolumeCallback)> {
    unsafe {
        let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
        let endpoint: IAudioEndpointVolume = device.Activate(CLSCTX_INPROC_SERVER, None)?;
        let callback: IAudioEndpointVolumeCallback = EndpointVolumeCallback {
            volume_tx: volume_tx.clone(),
        }
        .into();
        endpoint.RegisterControlChangeNotify(&callback)?;

        let scalar = endpoint.GetMasterVolumeLevelScalar().unwrap_or(0.0);
        let muted = endpoint.GetMute().map(|b| b.as_bool()).unwrap_or(false);
        let _ = volume_tx.try_send(MasterVolumePayload {
            level: scalar_to_percent(scalar),
            muted,
        });

        Ok((endpoint, callback))
    }
}

fn start_master_volume_monitor(app: &AppHandle) {
    let (volume_tx, mut volume_rx) = mpsc::channel::<MasterVolumePayload>(32);

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut last_emitted: Option<MasterVolumePayload> = None;
        while let Some(payload) = volume_rx.recv().await {
            if last_emitted != Some(payload) {
                last_emitted = Some(payload);
                let _ = app_handle.emit(MASTER_VOLUME_CHANGED_EVENT, payload);
            }
        }
    });

    if let Err(err) = std::thread::Builder::new()
        .name("master_volume_monitor".to_string())
        .spawn(move || {
            let Some(_com) = ComMtaGuard::new() else {
                eprintln!("Warning: failed to initialize COM for master volume monitor");
                return;
            };

            let enumerator: IMMDeviceEnumerator =
                match unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER) } {
                    Ok(e) => e,
                    Err(err) => {
                        eprintln!("Warning: failed to create MMDeviceEnumerator: {err}");
                        return;
                    }
                };

            let (rebind_tx, rebind_rx) = std_mpsc::channel::<()>();
            let client: IMMNotificationClient = DefaultDeviceNotificationClient { rebind_tx }.into();
            if let Err(err) = unsafe { enumerator.RegisterEndpointNotificationCallback(&client) } {
                eprintln!("Warning: failed to register endpoint notification client: {err}");
            }

            let mut active_binding = attach_default_endpoint(&enumerator, &volume_tx).ok();

            while rebind_rx.recv().is_ok() {
                // Drain coalesced default-device change events before rebinding.
                while rebind_rx.try_recv().is_ok() {}

                if let Some((old_endpoint, old_callback)) = active_binding.take() {
                    unsafe {
                        let _ = old_endpoint.UnregisterControlChangeNotify(&old_callback);
                    }
                }
                active_binding = attach_default_endpoint(&enumerator, &volume_tx).ok();
            }

            if let Some((endpoint, callback)) = active_binding.take() {
                unsafe {
                    let _ = endpoint.UnregisterControlChangeNotify(&callback);
                }
            }
            unsafe {
                let _ = enumerator.UnregisterEndpointNotificationCallback(&client);
            }
        })
    {
        eprintln!("Warning: failed to spawn master volume monitor thread: {err}");
    }
}

/// Initializes SMTC media monitoring and WASAPI master volume notifications in
/// background tasks and registers `MediaState` in Tauri managed state.
pub fn init(app: &AppHandle) {
    app.manage(MediaState::default());

    let (thumb_tx, mut thumb_rx) = mpsc::channel::<ThumbnailSyncEvent>(32);
    start_smtc_thumbnail_watcher(thumb_tx);

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let (controller, mut update_rx) = match MediaManager::start() {
            Ok(started) => started,
            Err(err) => {
                eprintln!("Warning: failed to start SMTC media manager: {err}");
                return;
            }
        };

        if let Some(media_state) = app_handle.try_state::<MediaState>() {
            media_state.set_controller(controller);
        }

        let mut tracker = MediaTracker::default();
        let mut thumb_rx_open = true;

        loop {
            let changed_payload = tokio::select! {
                maybe_update = update_rx.recv() => {
                    let Some(update) = maybe_update else { break; };
                    match update {
                        MediaUpdate::TrackChanged(info) => tracker.apply_track_changed(&info),
                        MediaUpdate::SessionsChanged(sessions) if sessions.is_empty() => {
                            tracker.apply_sessions_empty()
                        }
                        _ => None,
                    }
                }
                maybe_thumb = thumb_rx.recv(), if thumb_rx_open => {
                    match maybe_thumb {
                        Some(thumb) => tracker.apply_thumbnail_sync(thumb),
                        None => {
                            thumb_rx_open = false;
                            None
                        }
                    }
                }
            };

            if let Some(payload) = changed_payload {
                if let Some(media_state) = app_handle.try_state::<MediaState>() {
                    media_state.update_snapshot(&payload);
                }
                let _ = app_handle.emit(MEDIA_UPDATE_EVENT, &payload);
            }
        }
    });

    start_master_volume_monitor(app);
}

#[tauri::command]
pub fn get_media_state(state: State<'_, MediaState>) -> MediaUpdatePayload {
    state
        .snapshot
        .lock()
        .map(|s| s.clone())
        .unwrap_or_default()
}

#[tauri::command]
pub async fn media_play_pause(state: State<'_, MediaState>) -> Result<(), String> {
    let tx = state.command_tx()?;
    let cmd = if state.is_playing() {
        SmtcControlCommand::Pause
    } else {
        SmtcControlCommand::Play
    };
    tx.send(MediaCommand::Control(cmd))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn media_next(state: State<'_, MediaState>) -> Result<(), String> {
    let tx = state.command_tx()?;
    tx.send(MediaCommand::Control(SmtcControlCommand::SkipNext))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn media_prev(state: State<'_, MediaState>) -> Result<(), String> {
    let tx = state.command_tx()?;
    tx.send(MediaCommand::Control(SmtcControlCommand::SkipPrevious))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_master_volume() -> Result<u8, String> {
    let device = AudioDevice::from_default().map_err(|e| e.to_string())?;
    device.get_vol().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_master_volume_state() -> Result<MasterVolumePayload, String> {
    let device = AudioDevice::from_default().map_err(|e| e.to_string())?;
    let level = device.get_vol().map_err(|e| e.to_string())?;
    let muted = device.is_mute().map_err(|e| e.to_string())?;
    Ok(MasterVolumePayload { level, muted })
}

#[tauri::command]
pub fn set_master_volume(level: u8) -> Result<(), String> {
    let device = AudioDevice::from_default().map_err(|e| e.to_string())?;
    let clamped = level.min(100);
    if clamped > 0 && device.is_mute().unwrap_or(false) {
        let _ = device.set_mute(false);
    }
    device.set_vol(clamped).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_master_mute(muted: bool) -> Result<(), String> {
    let device = AudioDevice::from_default().map_err(|e| e.to_string())?;
    device.set_mute(muted).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::{
        detect_image_mime, encode_cover_data_url, hash_bytes, MediaTracker, ThumbnailSyncEvent,
    };
    use smtc_suite::{NowPlayingInfo, PlaybackStatus};

    #[test]
    fn preserves_thumbnail_across_playback_status_updates_and_dedups_identical_ticks() {
        let mut tracker = MediaTracker::default();
        let png_bytes = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3];

        let initial = NowPlayingInfo {
            title: Some("Midnight City".to_string()),
            artist: Some("M83".to_string()),
            playback_status: Some(PlaybackStatus::Playing),
            cover_data: Some(png_bytes.clone()),
            cover_data_hash: Some(42),
            ..Default::default()
        };

        let first = tracker
            .apply_track_changed(&initial)
            .expect("initial track should emit");
        assert_eq!(first.title, "Midnight City");
        assert_eq!(first.artist, "M83");
        assert!(first.is_playing);
        assert!(first.has_session);
        assert_eq!(first.thumbnail, Some(encode_cover_data_url(&png_bytes)));

        // Timeline tick with identical metadata and stripped cover_data must not emit
        let tick = NowPlayingInfo {
            title: Some("Midnight City".to_string()),
            artist: Some("M83".to_string()),
            playback_status: Some(PlaybackStatus::Playing),
            position_ms: Some(12_000),
            cover_data: None,
            cover_data_hash: None,
            ..Default::default()
        };
        assert!(tracker.apply_track_changed(&tick).is_none());

        // Pause update with stripped cover_data must emit updated status while preserving thumbnail
        let paused = NowPlayingInfo {
            title: Some("Midnight City".to_string()),
            artist: Some("M83".to_string()),
            playback_status: Some(PlaybackStatus::Paused),
            cover_data: None,
            cover_data_hash: None,
            ..Default::default()
        };
        let second = tracker
            .apply_track_changed(&paused)
            .expect("playback change should emit");
        assert!(!second.is_playing);
        assert_eq!(second.playback_status, "paused");
        assert_eq!(second.thumbnail, first.thumbnail);

        // Changing track without cover art yet must clear previous thumbnail
        let next_track = NowPlayingInfo {
            title: Some("Resonance".to_string()),
            artist: Some("HOME".to_string()),
            playback_status: Some(PlaybackStatus::Playing),
            cover_data: None,
            cover_data_hash: None,
            ..Default::default()
        };
        let third = tracker
            .apply_track_changed(&next_track)
            .expect("track change should emit");
        assert_eq!(third.title, "Resonance");
        assert_eq!(third.thumbnail, None);
    }

    #[test]
    fn replaces_stale_previous_track_cover_when_late_thumbnail_sync_arrives() {
        let mut tracker = MediaTracker::default();
        let cover_a = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 10];
        let cover_b = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 20];

        // Song B starts while smtc-suite initially delivers leftover cover_a
        let song_b = NowPlayingInfo {
            title: Some("Song B".to_string()),
            artist: Some("Artist B".to_string()),
            playback_status: Some(PlaybackStatus::Playing),
            cover_data: Some(cover_a.clone()),
            cover_data_hash: Some(hash_bytes(&cover_a)),
            ..Default::default()
        };
        let first = tracker
            .apply_track_changed(&song_b)
            .expect("song B should emit");
        assert_eq!(first.thumbnail, Some(encode_cover_data_url(&cover_a)));

        // Direct WinRT MediaPropertiesChanged #2 delivers Song B's real cover_b
        let updated = tracker
            .apply_thumbnail_sync(ThumbnailSyncEvent {
                title: "Song B".to_string(),
                cover_hash: Some(hash_bytes(&cover_b)),
                thumbnail: Some(encode_cover_data_url(&cover_b)),
            })
            .expect("late thumbnail sync must emit updated cover");
        assert_eq!(updated.title, "Song B");
        assert_eq!(updated.thumbnail, Some(encode_cover_data_url(&cover_b)));
    }

    #[test]
    fn detects_common_image_mime_types() {
        assert_eq!(
            detect_image_mime(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
            "image/png"
        );
        assert_eq!(detect_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]), "image/jpeg");
        assert_eq!(detect_image_mime(b"RIFF1234WEBP"), "image/webp");
    }
}
