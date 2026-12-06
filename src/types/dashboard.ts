export type DockMode = "desktop-pinned" | "always-on-top" | "app-bar";

export type VisualStyle = "dark" | "clear-glass";

export type TemperatureUnit = "celsius" | "fahrenheit";

export type WindSpeedUnit = "kmh" | "mph";

export type ActivePopover = "todo" | "settings" | "weather" | "calendar" | null;

export type CalendarSourceMode = "oauth" | "ics";

export type WidgetId = "calendar" | "media" | "weather" | "todo";

export type VisibleWidgets = Record<WidgetId, boolean>;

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

export interface MediaUpdatePayload {
  title: string;
  artist: string;
  isPlaying: boolean;
  playbackStatus: "playing" | "paused" | "stopped";
  thumbnail: string | null;
  hasSession: boolean;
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
  temperatureUnit: TemperatureUnit;
  windSpeedUnit: WindSpeedUnit;
  visualStyle: VisualStyle;
  monitorId: string;
}
