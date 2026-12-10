use std::{
    collections::{hash_map::DefaultHasher, HashMap},
    hash::{Hash, Hasher},
    sync::{mpsc as std_mpsc, Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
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
    core::{implement, Result as WinResult, PCWSTR},
    Foundation::{TimeSpan, TypedEventHandler},
    Media::{
        Control::{
            GlobalSystemMediaTransportControlsSession as WinRtMediaSession,
            GlobalSystemMediaTransportControlsSessionManager as WinRtMediaSessionManager,
        },
        MediaPlaybackAutoRepeatMode,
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
const MAX_THUMBNAIL_CACHE_ENTRIES: usize = 64;
const THUMBNAIL_RECHECK_DELAY: Duration = Duration::from_millis(350);
const TICKS_PER_SECOND: f64 = 10_000_000.0;
const WINDOWS_TO_UNIX_EPOCH_TICKS: i64 = 116_444_736_000_000_000;
const MAX_LAST_UPDATED_AGE_MS: u64 = 3_600_000;

#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaUpdatePayload {
    pub title: String,
    pub artist: String,
    pub album_title: Option<String>,
    pub source_app_id: Option<String>,
    pub source_app_name: Option<String>,
    pub is_playing: bool,
    pub playback_status: String,
    pub thumbnail: Option<String>,
    pub has_session: bool,
    pub position_secs: f64,
    pub duration_secs: f64,
    pub timeline_updated_at_ms: u64,
    pub can_shuffle: bool,
    pub can_repeat: bool,
    pub shuffle_enabled: Option<bool>,
    pub repeat_mode: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MasterVolumePayload {
    pub level: u8,
    pub muted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CachedCover {
    cover_hash: u64,
    data_uri: String,
}

#[derive(Default)]
struct ThumbnailCache {
    entries: HashMap<(String, String), CachedCover>,
}

impl ThumbnailCache {
    fn key(artist: &str, title: &str) -> (String, String) {
        (artist.trim().to_lowercase(), title.trim().to_lowercase())
    }

    fn get(&self, artist: &str, title: &str) -> Option<CachedCover> {
        if title.trim().is_empty() {
            return None;
        }
        self.entries.get(&Self::key(artist, title)).cloned()
    }

    fn insert(&mut self, artist: &str, title: &str, cover_hash: u64, data_uri: String) {
        if title.trim().is_empty() {
            return;
        }
        let key = Self::key(artist, title);
        if self.entries.len() >= MAX_THUMBNAIL_CACHE_ENTRIES && !self.entries.contains_key(&key) {
            if let Some(evict_key) = self.entries.keys().next().cloned() {
                self.entries.remove(&evict_key);
            }
        }
        self.entries.insert(
            key,
            CachedCover {
                cover_hash,
                data_uri,
            },
        );
    }
}

pub struct MediaState {
    controller: Mutex<Option<MediaController>>,
    snapshot: Arc<Mutex<MediaUpdatePayload>>,
    thumbnail_cache: Arc<Mutex<ThumbnailCache>>,
    watch_signal_tx: Mutex<Option<std_mpsc::Sender<WatchSignal>>>,
}

impl Default for MediaState {
    fn default() -> Self {
        Self {
            controller: Mutex::new(None),
            snapshot: Arc::new(Mutex::new(MediaUpdatePayload::default())),
            thumbnail_cache: Arc::new(Mutex::new(ThumbnailCache::default())),
            watch_signal_tx: Mutex::new(None),
        }
    }
}

impl MediaState {
    fn set_controller(&self, controller: MediaController) {
        if let Ok(mut guard) = self.controller.lock() {
            *guard = Some(controller);
        }
    }

    fn thumbnail_cache(&self) -> Arc<Mutex<ThumbnailCache>> {
        Arc::clone(&self.thumbnail_cache)
    }

    fn set_watch_signal_tx(&self, tx: std_mpsc::Sender<WatchSignal>) {
        if let Ok(mut guard) = self.watch_signal_tx.lock() {
            *guard = Some(tx);
        }
    }

    fn watch_signal_tx(&self) -> Option<std_mpsc::Sender<WatchSignal>> {
        self.watch_signal_tx.lock().ok().and_then(|g| g.clone())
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
    artist: String,
    album_title: Option<String>,
    cover_hash: Option<u64>,
    thumbnail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default)]
struct PlaybackSyncEvent {
    source_app_id: Option<String>,
    source_app_name: Option<String>,
    position_secs: f64,
    duration_secs: f64,
    timeline_updated_at_ms: u64,
    can_shuffle: bool,
    can_repeat: bool,
    shuffle_enabled: Option<bool>,
    repeat_mode: Option<String>,
}

#[derive(Default)]
struct MediaTracker {
    last_track_key: Option<(String, String)>,
    current_album_title: Option<String>,
    current_cover_hash: Option<u64>,
    current_thumbnail: Option<String>,
    latest_winrt_cover: Option<ThumbnailSyncEvent>,
    latest_playback: PlaybackSyncEvent,
    thumbnail_cache: Arc<Mutex<ThumbnailCache>>,
    last_emitted: MediaUpdatePayload,
}

impl MediaTracker {
    fn with_thumbnail_cache(thumbnail_cache: Arc<Mutex<ThumbnailCache>>) -> Self {
        Self {
            thumbnail_cache,
            ..Self::default()
        }
    }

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
        let info_album = info
            .album_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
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
            self.current_album_title = info_album.clone();
            self.current_cover_hash = None;
            self.current_thumbnail = None;

            if has_session {
                if let Some(cached) = self.latest_winrt_cover.as_ref() {
                    if cached.title == title {
                        self.current_cover_hash = cached.cover_hash;
                        self.current_thumbnail = cached.thumbnail.clone();
                        if cached.album_title.is_some() {
                            self.current_album_title = cached.album_title.clone();
                        }
                    }
                }

                if self.current_thumbnail.is_none() {
                    if let Ok(cache) = self.thumbnail_cache.lock() {
                        if let Some(cached) = cache.get(&artist, &title) {
                            self.current_cover_hash = Some(cached.cover_hash);
                            self.current_thumbnail = Some(cached.data_uri);
                        }
                    }
                }
            }
        } else if self.current_album_title.is_none() && info_album.is_some() {
            self.current_album_title = info_album;
        }

        if !has_session {
            self.current_album_title = None;
            self.current_cover_hash = None;
            self.current_thumbnail = None;
            self.latest_winrt_cover = None;
            self.latest_playback = PlaybackSyncEvent::default();
        } else {
            let has_authoritative_winrt_cover = self
                .latest_winrt_cover
                .as_ref()
                .is_some_and(|cached| cached.title == title);

            if !has_authoritative_winrt_cover {
                if let Some(bytes) = info.cover_data.as_deref().filter(|b| !b.is_empty()) {
                    let hash = hash_bytes(bytes);
                    if Some(hash) != self.current_cover_hash || self.current_thumbnail.is_none() {
                        let encoded = encode_cover_data_url(bytes);
                        self.current_cover_hash = Some(hash);
                        self.current_thumbnail = Some(encoded.clone());
                        if let Ok(mut cache) = self.thumbnail_cache.lock() {
                            cache.insert(&artist, &title, hash, encoded);
                        }
                    }
                }
            }
        }

        self.emit_if_changed(MediaUpdatePayload {
            title,
            artist,
            album_title: self.current_album_title.clone(),
            source_app_id: self.latest_playback.source_app_id.clone(),
            source_app_name: self.latest_playback.source_app_name.clone(),
            is_playing,
            playback_status,
            thumbnail: self.current_thumbnail.clone(),
            has_session,
            position_secs: self.latest_playback.position_secs,
            duration_secs: self.latest_playback.duration_secs,
            timeline_updated_at_ms: self.latest_playback.timeline_updated_at_ms,
            can_shuffle: self.latest_playback.can_shuffle,
            can_repeat: self.latest_playback.can_repeat,
            shuffle_enabled: self.latest_playback.shuffle_enabled,
            repeat_mode: self.latest_playback.repeat_mode.clone(),
        })
    }

    fn apply_playback_sync(&mut self, event: PlaybackSyncEvent) -> Option<MediaUpdatePayload> {
        self.latest_playback = event.clone();
        if !self.last_emitted.has_session {
            return None;
        }

        let mut next = self.last_emitted.clone();
        next.source_app_id = event.source_app_id;
        next.source_app_name = event.source_app_name;
        next.position_secs = event.position_secs;
        next.duration_secs = event.duration_secs;
        next.timeline_updated_at_ms = event.timeline_updated_at_ms;
        next.can_shuffle = event.can_shuffle;
        next.can_repeat = event.can_repeat;
        next.shuffle_enabled = event.shuffle_enabled;
        next.repeat_mode = event.repeat_mode;
        self.emit_if_changed(next)
    }

    fn apply_thumbnail_sync(&mut self, event: ThumbnailSyncEvent) -> Option<MediaUpdatePayload> {
        if event.title.is_empty() {
            self.latest_winrt_cover = None;
            return None;
        }

        let matches_active_track = self.last_track_key.as_ref().is_some_and(
            |(active_title, active_artist)| {
                active_title == &event.title
                    && (event.artist.is_empty()
                        || active_artist.is_empty()
                        || active_artist == &event.artist)
            },
        );

        self.latest_winrt_cover = Some(event.clone());

        if !matches_active_track || !self.last_emitted.has_session {
            return None;
        }

        let next_album = event
            .album_title
            .clone()
            .or_else(|| self.current_album_title.clone());
        let cover_unchanged =
            event.cover_hash == self.current_cover_hash && event.thumbnail == self.current_thumbnail;
        let album_unchanged = next_album == self.current_album_title;

        if cover_unchanged && album_unchanged {
            return None;
        }

        self.current_album_title = next_album;
        self.current_cover_hash = event.cover_hash;
        self.current_thumbnail = event.thumbnail;

        let mut next = self.last_emitted.clone();
        next.album_title = self.current_album_title.clone();
        next.thumbnail = self.current_thumbnail.clone();
        self.emit_if_changed(next)
    }

    fn apply_sessions_empty(&mut self) -> Option<MediaUpdatePayload> {
        self.last_track_key = None;
        self.current_album_title = None;
        self.current_cover_hash = None;
        self.current_thumbnail = None;
        self.latest_winrt_cover = None;
        self.latest_playback = PlaybackSyncEvent::default();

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

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn secs_to_winrt_timespan(position_secs: f64) -> TimeSpan {
    let clamped = if position_secs.is_finite() {
        position_secs.max(0.0)
    } else {
        0.0
    };
    TimeSpan {
        Duration: (clamped * TICKS_PER_SECOND).round() as i64,
    }
}

fn winrt_datetime_to_unix_ms(universal_time: i64, fallback_now_ms: u64) -> u64 {
    if universal_time <= WINDOWS_TO_UNIX_EPOCH_TICKS {
        return fallback_now_ms;
    }
    let unix_ms = ((universal_time - WINDOWS_TO_UNIX_EPOCH_TICKS) / 10_000) as u64;
    if unix_ms > fallback_now_ms.saturating_add(5_000)
        || fallback_now_ms.saturating_sub(unix_ms) > MAX_LAST_UPDATED_AGE_MS
    {
        return fallback_now_ms;
    }
    unix_ms.min(fallback_now_ms)
}

fn repeat_mode_to_string(mode: MediaPlaybackAutoRepeatMode) -> String {
    match mode {
        MediaPlaybackAutoRepeatMode::Track => "Track".to_string(),
        MediaPlaybackAutoRepeatMode::List => "List".to_string(),
        _ => "None".to_string(),
    }
}

fn next_repeat_mode(current: MediaPlaybackAutoRepeatMode) -> MediaPlaybackAutoRepeatMode {
    match current {
        MediaPlaybackAutoRepeatMode::None => MediaPlaybackAutoRepeatMode::List,
        MediaPlaybackAutoRepeatMode::List => MediaPlaybackAutoRepeatMode::Track,
        MediaPlaybackAutoRepeatMode::Track => MediaPlaybackAutoRepeatMode::None,
        _ => MediaPlaybackAutoRepeatMode::List,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WatchSignal {
    RebindSession,
    RefreshProps,
    RefreshPlayback,
}

struct WatchedSmtcSession {
    session: WinRtMediaSession,
    media_props_token: i64,
    timeline_token: Option<i64>,
    playback_token: Option<i64>,
}

impl WatchedSmtcSession {
    fn attach(
        session: WinRtMediaSession,
        signal_tx: &std_mpsc::Sender<WatchSignal>,
    ) -> WinResult<Self> {
        let tx_props = signal_tx.clone();
        let media_props_token =
            session.MediaPropertiesChanged(&TypedEventHandler::new(move |_, _| {
                let _ = tx_props.send(WatchSignal::RefreshProps);
                Ok(())
            }))?;

        let tx_timeline = signal_tx.clone();
        let timeline_token = session
            .TimelinePropertiesChanged(&TypedEventHandler::new(move |_, _| {
                let _ = tx_timeline.send(WatchSignal::RefreshPlayback);
                Ok(())
            }))
            .ok();

        let tx_playback = signal_tx.clone();
        let playback_token = session
            .PlaybackInfoChanged(&TypedEventHandler::new(move |_, _| {
                let _ = tx_playback.send(WatchSignal::RefreshPlayback);
                Ok(())
            }))
            .ok();

        Ok(Self {
            session,
            media_props_token,
            timeline_token,
            playback_token,
        })
    }
}

impl Drop for WatchedSmtcSession {
    fn drop(&mut self) {
        let _ = self
            .session
            .RemoveMediaPropertiesChanged(self.media_props_token);
        if let Some(token) = self.timeline_token {
            let _ = self.session.RemoveTimelinePropertiesChanged(token);
        }
        if let Some(token) = self.playback_token {
            let _ = self.session.RemovePlaybackInfoChanged(token);
        }
    }
}

fn title_case_app_name(raw: &str) -> String {
    raw.split(|c: char| matches!(c, '_' | '-' | '.' | ' '))
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Normalizes a Windows SMTC `SourceAppUserModelId` (or executable name) into
/// a lowercase executable/app identifier and a clean human-readable display name.
pub fn normalize_source_app(raw: &str) -> (Option<String>, Option<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, None);
    }

    let lower = trimmed.to_ascii_lowercase();
    let known: [(&str, &str, &str); 17] = [
        ("spotify", "spotify.exe", "Spotify"),
        ("tidal", "tidal.exe", "Tidal"),
        ("applemusic", "applemusic.exe", "Apple Music"),
        ("apple music", "applemusic.exe", "Apple Music"),
        ("itunes", "itunes.exe", "iTunes"),
        ("msedge", "msedge.exe", "Edge"),
        ("chrome", "chrome.exe", "Chrome"),
        ("firefox", "firefox.exe", "Firefox"),
        ("308046b0af4a39cb", "firefox.exe", "Firefox"),
        ("brave", "brave.exe", "Brave"),
        ("opera", "opera.exe", "Opera"),
        ("vivaldi", "vivaldi.exe", "Vivaldi"),
        ("vlc", "vlc.exe", "VLC"),
        ("foobar2000", "foobar2000.exe", "foobar2000"),
        ("musicbee", "musicbee.exe", "MusicBee"),
        ("zunemusic", "microsoft.media.player.exe", "Media Player"),
        ("discord", "discord.exe", "Discord"),
    ];

    for (needle, exe_id, display) in known {
        if lower.contains(needle) {
            return (Some(exe_id.to_string()), Some(display.to_string()));
        }
    }

    let file_segment = trimmed.rsplit(['\\', '/']).next().unwrap_or(trimmed).trim();
    let app_token = if let Some((pkg, suffix)) = file_segment.split_once('!') {
        let candidate = suffix.trim();
        if candidate.is_empty() || candidate.eq_ignore_ascii_case("app") {
            pkg.split('_').next().unwrap_or(pkg).trim()
        } else {
            candidate
        }
    } else {
        file_segment
    };

    if app_token.is_empty() {
        return (None, None);
    }

    let normalized_id = app_token.to_ascii_lowercase();
    let stem = normalized_id
        .strip_suffix(".exe")
        .unwrap_or(&normalized_id);
    let display_name = title_case_app_name(stem);

    (
        Some(normalized_id),
        if display_name.is_empty() {
            None
        } else {
            Some(display_name)
        },
    )
}

fn read_session_playback(session: &WinRtMediaSession) -> PlaybackSyncEvent {
    let now_ms = now_unix_ms();

    let (source_app_id, source_app_name) = session
        .SourceAppUserModelId()
        .ok()
        .map(|h| normalize_source_app(&h.to_string_lossy()))
        .unwrap_or((None, None));

    let (position_secs, duration_secs, timeline_updated_at_ms) =
        if let Ok(timeline) = session.GetTimelineProperties() {
            let start_ticks = timeline.StartTime().map(|t| t.Duration).unwrap_or(0);
            let end_ticks = timeline.EndTime().map(|t| t.Duration).unwrap_or(0);
            let pos_ticks = timeline.Position().map(|t| t.Duration).unwrap_or(0);

            let duration = ((end_ticks - start_ticks).max(0) as f64) / TICKS_PER_SECOND;
            let raw_pos = ((pos_ticks - start_ticks).max(0) as f64) / TICKS_PER_SECOND;
            let position = if duration > 0.0 {
                raw_pos.clamp(0.0, duration)
            } else {
                raw_pos.max(0.0)
            };
            let updated_ms = timeline
                .LastUpdatedTime()
                .map(|dt| winrt_datetime_to_unix_ms(dt.UniversalTime, now_ms))
                .unwrap_or(now_ms);
            (position, duration, updated_ms)
        } else {
            (0.0, 0.0, now_ms)
        };

    let (can_shuffle, can_repeat, shuffle_enabled, repeat_mode) =
        if let Ok(info) = session.GetPlaybackInfo() {
            let (can_shuf, can_rep) = if let Ok(controls) = info.Controls() {
                (
                    controls.IsShuffleEnabled().unwrap_or(false),
                    controls.IsRepeatEnabled().unwrap_or(false),
                )
            } else {
                (false, false)
            };
            let shuffle = info.IsShuffleActive().ok().and_then(|r| r.Value().ok());
            let repeat = info
                .AutoRepeatMode()
                .ok()
                .and_then(|r| r.Value().ok())
                .map(repeat_mode_to_string);
            (can_shuf, can_rep, shuffle, repeat)
        } else {
            (false, false, None, None)
        };

    PlaybackSyncEvent {
        source_app_id,
        source_app_name,
        position_secs,
        duration_secs,
        timeline_updated_at_ms,
        can_shuffle,
        can_repeat,
        shuffle_enabled,
        repeat_mode,
    }
}

fn read_session_thumbnail(
    session: &WinRtMediaSession,
    thumbnail_cache: &Arc<Mutex<ThumbnailCache>>,
    force_recheck: bool,
) -> WinResult<ThumbnailSyncEvent> {
    let props = session.TryGetMediaPropertiesAsync()?.join()?;
    let title = props
        .Title()
        .map(|h| h.to_string_lossy().trim().to_string())
        .unwrap_or_default();
    let artist = props
        .Artist()
        .map(|h| h.to_string_lossy().trim().to_string())
        .unwrap_or_default();
    let album_title = props
        .AlbumTitle()
        .ok()
        .map(|h| h.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty());

    if !force_recheck && !title.is_empty() {
        if let Ok(cache) = thumbnail_cache.lock() {
            if let Some(cached) = cache.get(&artist, &title) {
                return Ok(ThumbnailSyncEvent {
                    title,
                    artist,
                    album_title,
                    cover_hash: Some(cached.cover_hash),
                    thumbnail: Some(cached.data_uri),
                });
            }
        }
    }

    let Ok(thumb_ref) = props.Thumbnail() else {
        return Ok(ThumbnailSyncEvent {
            title,
            artist,
            album_title,
            cover_hash: None,
            thumbnail: None,
        });
    };

    let stream = thumb_ref.OpenReadAsync()?.join()?;
    let size = stream.Size()?;
    if size == 0 || size > MAX_COVER_SIZE_BYTES {
        return Ok(ThumbnailSyncEvent {
            title,
            artist,
            album_title,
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
            artist,
            album_title,
            cover_hash: None,
            thumbnail: None,
        });
    }

    let reader = DataReader::FromBuffer(&bytes_buffer)?;
    let mut bytes = vec![0u8; len];
    reader.ReadBytes(&mut bytes)?;

    let cover_hash = hash_bytes(&bytes);
    let data_uri = encode_cover_data_url(&bytes);
    if !title.is_empty() {
        if let Ok(mut cache) = thumbnail_cache.lock() {
            cache.insert(&artist, &title, cover_hash, data_uri.clone());
        }
    }

    Ok(ThumbnailSyncEvent {
        title,
        artist,
        album_title,
        cover_hash: Some(cover_hash),
        thumbnail: Some(data_uri),
    })
}

/// Watches Windows SMTC `MediaPropertiesChanged`, `TimelinePropertiesChanged`,
/// and `PlaybackInfoChanged` directly so artwork updates, album metadata,
/// playback timeline position/duration, and shuffle/repeat state stay synchronized.
fn start_smtc_session_watcher(
    thumb_tx: mpsc::Sender<ThumbnailSyncEvent>,
    playback_tx: mpsc::Sender<PlaybackSyncEvent>,
    thumbnail_cache: Arc<Mutex<ThumbnailCache>>,
) -> std_mpsc::Sender<WatchSignal> {
    let (signal_tx, signal_rx) = std_mpsc::channel::<WatchSignal>();
    let worker_signal_tx = signal_tx.clone();

    if let Err(err) = std::thread::Builder::new()
        .name("smtc_session_watcher".to_string())
        .spawn(move || {
            let Some(_com) = ComMtaGuard::new() else {
                eprintln!("Warning: failed to initialize COM for SMTC session watcher");
                return;
            };

            let manager = match WinRtMediaSessionManager::RequestAsync().and_then(|op| op.join()) {
                Ok(mgr) => mgr,
                Err(err) => {
                    eprintln!("Warning: failed to open SMTC session manager: {err}");
                    return;
                }
            };

            let tx_current = worker_signal_tx.clone();
            let current_token = manager
                .CurrentSessionChanged(&TypedEventHandler::new(move |_, _| {
                    let _ = tx_current.send(WatchSignal::RebindSession);
                    Ok(())
                }))
                .ok();
            let tx_sessions = worker_signal_tx.clone();
            let sessions_token = manager
                .SessionsChanged(&TypedEventHandler::new(move |_, _| {
                    let _ = tx_sessions.send(WatchSignal::RebindSession);
                    Ok(())
                }))
                .ok();

            let mut watched_session: Option<WatchedSmtcSession> = None;
            let mut last_track_key = (String::new(), String::new());
            let mut pending_recheck = false;

            let _ = worker_signal_tx.send(WatchSignal::RebindSession);

            loop {
                let mut is_delayed_recheck = false;
                let first_signal = if pending_recheck {
                    match signal_rx.recv_timeout(THUMBNAIL_RECHECK_DELAY) {
                        Ok(sig) => Some(sig),
                        Err(std_mpsc::RecvTimeoutError::Timeout) => {
                            pending_recheck = false;
                            is_delayed_recheck = true;
                            Some(WatchSignal::RefreshProps)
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

                let mut need_rebind = sig == WatchSignal::RebindSession;
                let mut need_refresh_props = sig == WatchSignal::RefreshProps;
                let mut need_refresh_playback = sig == WatchSignal::RefreshPlayback;

                while let Ok(next_sig) = signal_rx.try_recv() {
                    match next_sig {
                        WatchSignal::RebindSession => need_rebind = true,
                        WatchSignal::RefreshProps => need_refresh_props = true,
                        WatchSignal::RefreshPlayback => need_refresh_playback = true,
                    }
                }

                if need_rebind {
                    watched_session = None;
                    if let Ok(session) = manager.GetCurrentSession() {
                        watched_session =
                            WatchedSmtcSession::attach(session, &worker_signal_tx).ok();
                    }
                    need_refresh_props = true;
                    need_refresh_playback = true;
                }

                if need_refresh_props {
                    if let Some(watched) = watched_session.as_ref() {
                        if let Ok(event) = read_session_thumbnail(
                            &watched.session,
                            &thumbnail_cache,
                            is_delayed_recheck,
                        ) {
                            let next_key = (event.artist.clone(), event.title.clone());
                            if !event.title.is_empty() && next_key != last_track_key {
                                last_track_key = next_key;
                                pending_recheck = true;
                                need_refresh_playback = true;
                            }
                            let _ = thumb_tx.try_send(event);
                        }
                    } else {
                        last_track_key = (String::new(), String::new());
                        pending_recheck = false;
                    }
                }

                if need_refresh_playback {
                    if let Some(watched) = watched_session.as_ref() {
                        let playback = read_session_playback(&watched.session);
                        let _ = playback_tx.try_send(playback);
                    } else {
                        let _ = playback_tx.try_send(PlaybackSyncEvent::default());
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
        eprintln!("Warning: failed to spawn SMTC session watcher thread: {err}");
    }

    signal_tx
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
    let media_state = MediaState::default();
    let thumbnail_cache = media_state.thumbnail_cache();
    app.manage(media_state);

    let (thumb_tx, mut thumb_rx) = mpsc::channel::<ThumbnailSyncEvent>(32);
    let (playback_tx, mut playback_rx) = mpsc::channel::<PlaybackSyncEvent>(32);
    let watch_signal_tx =
        start_smtc_session_watcher(thumb_tx, playback_tx, Arc::clone(&thumbnail_cache));
    if let Some(media_state) = app.try_state::<MediaState>() {
        media_state.set_watch_signal_tx(watch_signal_tx);
    }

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

        let mut tracker = MediaTracker::with_thumbnail_cache(thumbnail_cache);
        let mut thumb_rx_open = true;
        let mut playback_rx_open = true;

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
                maybe_playback = playback_rx.recv(), if playback_rx_open => {
                    match maybe_playback {
                        Some(playback) => tracker.apply_playback_sync(playback),
                        None => {
                            playback_rx_open = false;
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
pub async fn media_seek(
    state: State<'_, MediaState>,
    position_secs: f64,
) -> Result<(), String> {
    if !position_secs.is_finite() {
        return Err("Invalid seek position".to_string());
    }
    let seek_span = secs_to_winrt_timespan(position_secs);
    let signal_tx = state.watch_signal_tx();

    tokio::task::spawn_blocking(move || {
        let _com = ComMtaGuard::new()
            .ok_or_else(|| "Failed to initialize COM for media seek".to_string())?;
        let manager = WinRtMediaSessionManager::RequestAsync()
            .and_then(|op| op.join())
            .map_err(|e| format!("Failed to access SMTC session manager: {e}"))?;
        let session = manager
            .GetCurrentSession()
            .map_err(|e| format!("No active media session: {e}"))?;
        let start_ticks = session
            .GetTimelineProperties()
            .ok()
            .and_then(|t| t.StartTime().ok())
            .map(|ts| ts.Duration)
            .unwrap_or(0);
        let target_ticks = start_ticks.saturating_add(seek_span.Duration);
        session
            .TryChangePlaybackPositionAsync(target_ticks)
            .and_then(|op| op.join())
            .map_err(|e| format!("Failed to seek playback position: {e}"))?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| format!("Media seek task failed: {e}"))??;

    if let Some(tx) = signal_tx {
        let _ = tx.send(WatchSignal::RefreshPlayback);
    }
    Ok(())
}

#[tauri::command]
pub async fn media_toggle_shuffle(state: State<'_, MediaState>) -> Result<(), String> {
    let signal_tx = state.watch_signal_tx();

    tokio::task::spawn_blocking(move || {
        let _com = ComMtaGuard::new()
            .ok_or_else(|| "Failed to initialize COM for shuffle toggle".to_string())?;
        let manager = WinRtMediaSessionManager::RequestAsync()
            .and_then(|op| op.join())
            .map_err(|e| format!("Failed to access SMTC session manager: {e}"))?;
        let session = manager
            .GetCurrentSession()
            .map_err(|e| format!("No active media session: {e}"))?;
        let playback_info = session
            .GetPlaybackInfo()
            .map_err(|e| format!("Failed to read playback info: {e}"))?;
        let can_shuffle = playback_info
            .Controls()
            .ok()
            .and_then(|c| c.IsShuffleEnabled().ok())
            .unwrap_or(false);
        if !can_shuffle {
            return Err("Shuffle is not supported by the active player".to_string());
        }
        let current = playback_info
            .IsShuffleActive()
            .ok()
            .and_then(|r| r.Value().ok())
            .unwrap_or(false);
        session
            .TryChangeShuffleActiveAsync(!current)
            .and_then(|op| op.join())
            .map_err(|e| format!("Failed to toggle shuffle: {e}"))?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| format!("Shuffle toggle task failed: {e}"))??;

    if let Some(tx) = signal_tx {
        let _ = tx.send(WatchSignal::RefreshPlayback);
    }
    Ok(())
}

#[tauri::command]
pub async fn media_cycle_repeat(state: State<'_, MediaState>) -> Result<(), String> {
    let signal_tx = state.watch_signal_tx();

    tokio::task::spawn_blocking(move || {
        let _com = ComMtaGuard::new()
            .ok_or_else(|| "Failed to initialize COM for repeat cycle".to_string())?;
        let manager = WinRtMediaSessionManager::RequestAsync()
            .and_then(|op| op.join())
            .map_err(|e| format!("Failed to access SMTC session manager: {e}"))?;
        let session = manager
            .GetCurrentSession()
            .map_err(|e| format!("No active media session: {e}"))?;
        let playback_info = session
            .GetPlaybackInfo()
            .map_err(|e| format!("Failed to read playback info: {e}"))?;
        let can_repeat = playback_info
            .Controls()
            .ok()
            .and_then(|c| c.IsRepeatEnabled().ok())
            .unwrap_or(false);
        if !can_repeat {
            return Err("Repeat is not supported by the active player".to_string());
        }
        let current = playback_info
            .AutoRepeatMode()
            .ok()
            .and_then(|r| r.Value().ok())
            .unwrap_or(MediaPlaybackAutoRepeatMode::None);
        let next = next_repeat_mode(current);
        session
            .TryChangeAutoRepeatModeAsync(next)
            .and_then(|op| op.join())
            .map_err(|e| format!("Failed to cycle repeat mode: {e}"))?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| format!("Repeat cycle task failed: {e}"))??;

    if let Some(tx) = signal_tx {
        let _ = tx.send(WatchSignal::RefreshPlayback);
    }
    Ok(())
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
        detect_image_mime, encode_cover_data_url, hash_bytes, next_repeat_mode,
        secs_to_winrt_timespan, winrt_datetime_to_unix_ms, MediaTracker, PlaybackSyncEvent,
        ThumbnailSyncEvent, WINDOWS_TO_UNIX_EPOCH_TICKS,
    };
    use smtc_suite::{NowPlayingInfo, PlaybackStatus};
    use windows::Media::MediaPlaybackAutoRepeatMode;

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

        // Direct WinRT MediaPropertiesChanged #2 delivers Song B's real cover_b and album title
        let updated = tracker
            .apply_thumbnail_sync(ThumbnailSyncEvent {
                title: "Song B".to_string(),
                artist: "Artist B".to_string(),
                album_title: Some("Album B".to_string()),
                cover_hash: Some(hash_bytes(&cover_b)),
                thumbnail: Some(encode_cover_data_url(&cover_b)),
            })
            .expect("late thumbnail sync must emit updated cover");
        assert_eq!(updated.title, "Song B");
        assert_eq!(updated.album_title.as_deref(), Some("Album B"));
        assert_eq!(updated.thumbnail, Some(encode_cover_data_url(&cover_b)));
    }

    #[test]
    fn reuses_cached_thumbnail_by_artist_and_title_across_track_replays() {
        let mut tracker = MediaTracker::default();
        let cover_a = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 77];

        let track_a = NowPlayingInfo {
            title: Some("Time".to_string()),
            artist: Some("Pink Floyd".to_string()),
            album_title: Some("The Dark Side of the Moon".to_string()),
            playback_status: Some(PlaybackStatus::Playing),
            cover_data: Some(cover_a.clone()),
            ..Default::default()
        };
        let first = tracker.apply_track_changed(&track_a).expect("track A emit");
        assert_eq!(
            first.album_title.as_deref(),
            Some("The Dark Side of the Moon")
        );
        assert_eq!(first.thumbnail, Some(encode_cover_data_url(&cover_a)));

        let track_b = NowPlayingInfo {
            title: Some("Money".to_string()),
            artist: Some("Pink Floyd".to_string()),
            playback_status: Some(PlaybackStatus::Playing),
            cover_data: None,
            ..Default::default()
        };
        let second = tracker.apply_track_changed(&track_b).expect("track B emit");
        assert_eq!(second.thumbnail, None);

        // Returning to Track A without cover_data reuses the (artist, title) Rust cache
        let track_a_again = NowPlayingInfo {
            title: Some("Time".to_string()),
            artist: Some("Pink Floyd".to_string()),
            playback_status: Some(PlaybackStatus::Playing),
            cover_data: None,
            ..Default::default()
        };
        let third = tracker
            .apply_track_changed(&track_a_again)
            .expect("track A replay emit");
        assert_eq!(third.thumbnail, Some(encode_cover_data_url(&cover_a)));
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

    #[test]
    fn converts_seconds_to_winrt_timespan_and_cycles_repeat() {
        assert_eq!(secs_to_winrt_timespan(12.5).Duration, 125_000_000);
        assert_eq!(secs_to_winrt_timespan(-5.0).Duration, 0);
        assert_eq!(secs_to_winrt_timespan(f64::NAN).Duration, 0);

        assert_eq!(
            next_repeat_mode(MediaPlaybackAutoRepeatMode::None),
            MediaPlaybackAutoRepeatMode::List
        );
        assert_eq!(
            next_repeat_mode(MediaPlaybackAutoRepeatMode::List),
            MediaPlaybackAutoRepeatMode::Track
        );
        assert_eq!(
            next_repeat_mode(MediaPlaybackAutoRepeatMode::Track),
            MediaPlaybackAutoRepeatMode::None
        );

        let now_ms = 1_750_000_000_000_u64;
        let five_secs_ago_ticks =
            WINDOWS_TO_UNIX_EPOCH_TICKS + ((now_ms - 5_000) as i64) * 10_000;
        assert_eq!(
            winrt_datetime_to_unix_ms(five_secs_ago_ticks, now_ms),
            now_ms - 5_000
        );
        // Zero / invalid WinRT DateTime falls back to current wall clock.
        assert_eq!(winrt_datetime_to_unix_ms(0, now_ms), now_ms);
    }

    #[test]
    fn syncs_timeline_and_playback_info_into_payload() {
        let mut tracker = MediaTracker::default();
        let info = NowPlayingInfo {
            title: Some("Starlight".to_string()),
            artist: Some("Muse".to_string()),
            playback_status: Some(PlaybackStatus::Playing),
            ..Default::default()
        };
        let _ = tracker.apply_track_changed(&info).expect("track emit");

        let synced = tracker
            .apply_playback_sync(PlaybackSyncEvent {
                source_app_id: Some("spotify.exe".to_string()),
                source_app_name: Some("Spotify".to_string()),
                position_secs: 42.5,
                duration_secs: 240.0,
                timeline_updated_at_ms: 1_750_000_000_000,
                can_shuffle: true,
                can_repeat: true,
                shuffle_enabled: Some(true),
                repeat_mode: Some("List".to_string()),
            })
            .expect("playback sync should emit");
        assert_eq!(synced.source_app_id.as_deref(), Some("spotify.exe"));
        assert_eq!(synced.source_app_name.as_deref(), Some("Spotify"));
        assert_eq!(synced.position_secs, 42.5);
        assert_eq!(synced.duration_secs, 240.0);
        assert_eq!(synced.timeline_updated_at_ms, 1_750_000_000_000);
        assert!(synced.can_shuffle);
        assert!(synced.can_repeat);
        assert_eq!(synced.shuffle_enabled, Some(true));
        assert_eq!(synced.repeat_mode.as_deref(), Some("List"));
    }

    #[test]
    fn normalizes_common_smtc_source_app_ids() {
        assert_eq!(
            super::normalize_source_app("SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify"),
            (Some("spotify.exe".to_string()), Some("Spotify".to_string()))
        );
        assert_eq!(
            super::normalize_source_app("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"),
            (Some("chrome.exe".to_string()), Some("Chrome".to_string()))
        );
        assert_eq!(
            super::normalize_source_app("TIDAL.exe"),
            (Some("tidal.exe".to_string()), Some("Tidal".to_string()))
        );
        assert_eq!(
            super::normalize_source_app("308046B0AF4A39CB"),
            (Some("firefox.exe".to_string()), Some("Firefox".to_string()))
        );
    }
}
