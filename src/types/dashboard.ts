export type DockMode = "desktop-pinned" | "always-on-top" | "app-bar";

export type VisualStyle = "dark" | "clear-glass";

export type TemperatureUnit = "celsius" | "fahrenheit";

export type WindSpeedUnit = "kmh" | "mph";

export type ActivePopover =
  | "clock"
  | "todo"
  | "settings"
  | "weather"
  | "calendar"
  | "media"
  | "news"
  | null;

export type CalendarSourceMode = "oauth" | "ics";

export type WidgetId =
  | "clock"
  | "calendar"
  | "media"
  | "weather"
  | "todo"
  | "news";

export type VisibleWidgets = Record<WidgetId, boolean>;

export const DEFAULT_WIDGET_ORDER: readonly WidgetId[] = [
  "clock",
  "calendar",
  "media",
  "weather",
  "todo",
  "news",
] as const;

const VALID_WIDGET_IDS = new Set<string>(DEFAULT_WIDGET_ORDER);

/**
 * Sanitizes a persisted widget order array so unknown or duplicate IDs are
 * removed and any newly added canonical widgets are appended in default order.
 */
export function sanitizeWidgetOrder(raw: unknown): WidgetId[] {
  const seen = new Set<WidgetId>();
  const result: WidgetId[] = [];

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (
        typeof entry === "string" &&
        VALID_WIDGET_IDS.has(entry) &&
        !seen.has(entry as WidgetId)
      ) {
        const id = entry as WidgetId;
        seen.add(id);
        result.push(id);
      }
    }
  }

  for (const id of DEFAULT_WIDGET_ORDER) {
    if (!seen.has(id)) {
      result.push(id);
    }
  }

  return result;
}

export interface TodoItem {
  id: string;
  text: string;
  completed: boolean;
  createdAt: number;
}

export interface CalendarEvent {
  id: string;
  summary: string;
  start_time: string;
  end_time: string;
  is_all_day: boolean;
  location: string | null;
  html_link: string | null;
  calendar_name: string | null;
  calendar_color: string | null;
}

export interface GoogleCalendarInfo {
  id: string;
  summary: string;
  background_color: string;
  primary: boolean;
  selected: boolean;
}

export interface IcsFeedConfig {
  id: string;
  name: string;
  url: string;
  color: string;
  enabled: boolean;
}

export type MediaRepeatMode = "None" | "Track" | "List";

export interface MediaUpdatePayload {
  title: string;
  artist: string;
  albumTitle: string | null;
  sourceAppId: string | null;
  sourceAppName: string | null;
  isPlaying: boolean;
  playbackStatus: "playing" | "paused" | "stopped";
  thumbnail: string | null;
  hasSession: boolean;
  positionSecs: number;
  durationSecs: number;
  timelineUpdatedAtMs: number;
  canShuffle: boolean;
  canRepeat: boolean;
  shuffleEnabled: boolean | null;
  repeatMode: MediaRepeatMode | null;
}

export interface ActiveMediaVolumePayload {
  volume: number;
  muted: boolean;
  targetName: string;
  isAppSpecific: boolean;
}

export interface MediaHistoryItem {
  id: string;
  title: string;
  artist: string;
  albumTitle: string | null;
  playedAt: number;
}

export interface NewsFeedConfig {
  id: string;
  label: string;
  url: string;
  enabled: boolean;
}

export interface NewsItem {
  id: string;
  title: string;
  link: string;
  source: string;
  publishedAt: string | null;
  summary: string;
}

export interface MasterVolumePayload {
  level: number;
  muted: boolean;
}

export interface WeatherLocation {
  name: string;
  country: string;
  countryCode?: string;
  admin1?: string;
  latitude: number;
  longitude: number;
  timezone: string;
}

export interface HourlyWeatherPoint {
  time: string;
  temperatureC: number;
  weatherCode: number;
}

export interface DailyWeatherPoint {
  date: string;
  weatherCode: number;
  tempMaxC: number;
  tempMinC: number;
}

export interface WeatherData {
  temperatureC: number;
  relativeHumidity: number;
  windSpeedKmh: number;
  weatherCode: number;
  fetchedAt: number;
  hourly: HourlyWeatherPoint[];
  daily: DailyWeatherPoint[];
}

export interface MonitorInfo {
  id: string;
  name: string;
  width: number;
  height: number;
  x: number;
  y: number;
  scaleFactor: number;
  isPrimary: boolean;
  isCurrent: boolean;
}

export interface WidgetSettings {
  dockMode: DockMode;
  use24HourClock: boolean;
  showNewsUnreadCount: boolean;
  temperatureUnit: TemperatureUnit;
  windSpeedUnit: WindSpeedUnit;
  visualStyle: VisualStyle;
  monitorId: string;
}
