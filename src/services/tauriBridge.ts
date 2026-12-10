import { invoke } from "@tauri-apps/api/core";
import type {
  ActiveMediaVolumePayload,
  CalendarEvent,
  DockMode,
  GoogleCalendarInfo,
  MasterVolumePayload,
  MediaUpdatePayload,
  MonitorInfo,
  NewsItem,
} from "../types/dashboard";

export const BAR_COLLAPSED_HEIGHT = 96;
export const BAR_EXPANDED_HEIGHT = 620;
export const BAR_MAX_WIDTH = 1680;
export const HIDDEN_BAR_WIDTH = 112;
export const HIDDEN_BAR_HEIGHT = 22;

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * Resizes and horizontally centers the transparent window around the visible dock capsule
 * (or the compact top-edge handle when hidden) so invisible regions never intercept mouse clicks.
 */
export async function syncBarWindowBounds(
  width: number,
  height: number,
  hidden = false,
): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    await invoke("sync_window_bounds", { width, height, hidden });
  } catch {
    // Ignore errors when window state is unavailable during shutdown.
  }
}

export interface InteractiveRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Sends the window-relative physical bounding boxes of visible capsules and open popovers
 * to the Rust cursor hit-test loop so empty transparent space stays click-through.
 */
export async function setInteractiveRects(rects: InteractiveRect[]): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    await invoke("set_interactive_rects", { rects });
  } catch {
    // Ignore errors when window state is unavailable during shutdown.
  }
}

/**
 * Lists all connected display monitors detected by Tauri.
 */
export async function listMonitors(): Promise<MonitorInfo[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<MonitorInfo[]>("list_monitors");
}

/**
 * Reads the persisted target monitor ID ("primary" or a specific monitor identifier).
 */
export async function getTargetMonitor(): Promise<string> {
  if (!isTauriRuntime()) {
    return "primary";
  }
  return invoke<string>("get_target_monitor");
}

/**
 * Configures and persists the target monitor for the widget bar and immediately repositions it.
 */
export async function setTargetMonitor(monitorId: string): Promise<string> {
  if (!isTauriRuntime()) {
    return monitorId;
  }
  return invoke<string>("set_target_monitor", { monitorId });
}

/**
 * Invokes the Rust Win32 window mode engine to switch between DesktopPinned, AlwaysOnTop, or AppBar.
 */
export async function setDockMode(mode: DockMode): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("set_dock_mode", { mode });
}

/**
 * Reads the current dock mode from the Rust backend state.
 */
export async function getDockMode(): Promise<DockMode> {
  if (!isTauriRuntime()) {
    return "desktop-pinned";
  }
  return invoke<DockMode>("get_dock_mode");
}

/**
 * Temporarily allows Win32 keyboard activation while a text input is focused in
 * DesktopPinned mode so Ctrl+V pasting and typing work, then restores WS_EX_NOACTIVATE.
 */
export async function setInputFocusActive(active: boolean): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    await invoke("set_input_focus_active", { active });
  } catch {
    // Ignore errors when window state is unavailable.
  }
}

/**
 * Fetches the latest cached Windows SMTC media snapshot from the Rust backend.
 */
export async function getMediaState(): Promise<MediaUpdatePayload | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<MediaUpdatePayload>("get_media_state");
}

/**
 * Toggles play/pause on the active Windows SMTC media session.
 */
export async function mediaPlayPause(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("media_play_pause");
}

/**
 * Skips to the next track on the active Windows SMTC media session.
 */
export async function mediaNext(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("media_next");
}

/**
 * Skips to the previous track on the active Windows SMTC media session.
 */
export async function mediaPrev(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("media_prev");
}

/**
 * Seeks the active Windows SMTC media session to the requested position in seconds.
 */
export async function mediaSeek(positionSecs: number): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("media_seek", { positionSecs });
}

/**
 * Toggles shuffle mode on the active Windows SMTC media session.
 */
export async function mediaToggleShuffle(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("media_toggle_shuffle");
}

/**
 * Cycles auto-repeat mode (Off -> List -> Track -> Off) on the active Windows SMTC media session.
 */
export async function mediaCycleRepeat(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("media_cycle_repeat");
}

/**
 * Fetches and aggregates RSS/Atom feed entries concurrently from the Rust backend.
 */
export async function fetchNewsFeeds(urls: string[]): Promise<NewsItem[]> {
  if (!isTauriRuntime() || urls.length === 0) {
    return [];
  }
  return invoke<NewsItem[]>("fetch_news_feeds", { urls });
}

/**
 * Opens an external http(s) URL using Tauri's opener plugin (or window.open in browser preview).
 */
export async function openExternalUrl(url: string): Promise<void> {
  const trimmed = url.trim();
  if (!trimmed || (!trimmed.startsWith("https://") && !trimmed.startsWith("http://"))) {
    return;
  }
  if (!isTauriRuntime()) {
    window.open(trimmed, "_blank", "noopener,noreferrer");
    return;
  }
  await invoke("plugin:opener|open_url", { url: trimmed });
}

/**
 * Reads the current Windows default audio output device master volume (0-100).
 */
export async function getMasterVolume(): Promise<number | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<number>("get_master_volume");
}

/**
 * Reads the current Windows default audio output device volume and mute state.
 */
export async function getMasterVolumeState(): Promise<MasterVolumePayload | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<MasterVolumePayload>("get_master_volume_state");
}

/**
 * Sets the Windows default audio output device master volume (0-100).
 */
export async function setMasterVolume(level: number): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("set_master_volume", {
    level: Math.max(0, Math.min(100, Math.round(level))),
  });
}

/**
 * Mutes or unmutes the Windows default audio output device.
 */
export async function setMasterMute(muted: boolean): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("set_master_mute", { muted });
}

/**
 * Reads the WASAPI audio session volume/mute for the active media app, falling back
 * automatically to the Windows master volume endpoint when no matching session exists.
 */
export async function getActiveMediaVolume(
  sourceAppId?: string | null,
): Promise<ActiveMediaVolumePayload | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<ActiveMediaVolumePayload>("get_active_media_volume", {
    sourceAppId: sourceAppId ?? null,
  });
}

/**
 * Sets the WASAPI volume (0.0 - 1.0) across all matching audio sessions for the active
 * media app, falling back to Windows master volume when no matching session exists.
 */
export async function setActiveMediaVolume(
  sourceAppId: string | null | undefined,
  volume: number,
): Promise<ActiveMediaVolumePayload | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  const clamped = Math.max(0, Math.min(1, volume));
  return invoke<ActiveMediaVolumePayload>("set_active_media_volume", {
    sourceAppId: sourceAppId ?? null,
    volume: clamped,
  });
}

/**
 * Mutes or unmutes all matching WASAPI audio sessions for the active media app,
 * falling back to Windows master mute when no matching session exists.
 */
export async function setActiveMediaMute(
  sourceAppId: string | null | undefined,
  muted: boolean,
): Promise<ActiveMediaVolumePayload | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<ActiveMediaVolumePayload>("set_active_media_mute", {
    sourceAppId: sourceAppId ?? null,
    muted,
  });
}

/**
 * Starts the Google OAuth 2.0 PKCE flow in the system browser and persists tokens locally.
 */
export async function googleSignIn(
  clientId: string,
  clientSecret?: string | null,
): Promise<void> {
  if (!isTauriRuntime()) {
    throw new Error("Google sign-in requires the Tauri desktop runtime.");
  }
  await invoke("google_sign_in", {
    clientId,
    clientSecret: clientSecret && clientSecret.trim().length > 0 ? clientSecret.trim() : null,
  });
}

/**
 * Deletes stored Google OAuth tokens from the app data directory.
 */
export async function googleSignOut(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("google_sign_out");
}

/**
 * Checks whether a Google OAuth token store is currently saved on disk.
 */
export async function googleAuthStatus(): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false;
  }
  return invoke<boolean>("google_auth_status");
}

/**
 * Lists all calendars available on the signed-in user's Google account.
 */
export async function fetchGoogleCalendars(): Promise<GoogleCalendarInfo[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<GoogleCalendarInfo[]>("fetch_google_calendars");
}

/**
 * Fetches events from the selected Google Calendars (defaults to primary / next 24 hours when omitted).
 */
export async function fetchUpcomingEvents(
  calendarIds: string[],
  timeMin?: string,
  timeMax?: string,
): Promise<CalendarEvent[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<CalendarEvent[]>("fetch_upcoming_events", {
    calendarIds,
    timeMin: timeMin ?? null,
    timeMax: timeMax ?? null,
  });
}

export interface IcsFeedPayload {
  name: string;
  url: string;
  color?: string | null;
}

/**
 * Fetches and parses events from multiple HTTPS iCalendar (.ics) feed URLs.
 */
export async function fetchIcsEvents(
  feeds: IcsFeedPayload[],
  rangeStart?: string,
  rangeEnd?: string,
): Promise<CalendarEvent[]> {
  if (!isTauriRuntime() || feeds.length === 0) {
    return [];
  }
  return invoke<CalendarEvent[]>("fetch_ics_events", {
    feeds: feeds.map((f) => ({
      name: f.name,
      url: f.url,
      color: f.color ?? null,
    })),
    rangeStart: rangeStart ?? null,
    rangeEnd: rangeEnd ?? null,
  });
}

/**
 * Checks whether Windows startup-on-boot is registered to a valid release executable.
 */
export async function getAutostartEnabled(): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false;
  }
  return invoke<boolean>("get_autostart_enabled");
}

/**
 * Enables or disables Windows startup-on-boot, refusing to register dev/debug executables.
 */
export async function setAutostartEnabled(enabled: boolean): Promise<boolean> {
  if (!isTauriRuntime()) {
    return enabled;
  }
  return invoke<boolean>("set_autostart_enabled", { enabled });
}
