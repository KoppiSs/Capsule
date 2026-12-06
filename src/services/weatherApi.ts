import {
  Cloud,
  CloudDrizzle,
  CloudFog,
  CloudLightning,
  CloudRain,
  CloudSnow,
  CloudSun,
  Sun,
  type LucideIcon,
} from "lucide-react";
import type {
  DailyWeatherPoint,
  HourlyWeatherPoint,
  TemperatureUnit,
  WeatherData,
  WeatherLocation,
  WindSpeedUnit,
} from "../types/dashboard";

export const DEFAULT_WEATHER_LOCATION: WeatherLocation = {
  name: "Espoo",
  country: "Finland",
  countryCode: "FI",
  latitude: 60.2052,
  longitude: 24.6522,
  timezone: "Europe/Helsinki",
};

export interface WeatherVisual {
  label: string;
  icon: LucideIcon;
  colorClass: string;
}

interface OpenMeteoGeocodingResult {
  name: string;
  country?: string;
  country_code?: string;
  admin1?: string;
  latitude: number;
  longitude: number;
  timezone?: string;
}

interface OpenMeteoGeocodingResponse {
  results?: OpenMeteoGeocodingResult[];
}

interface OpenMeteoForecastResponse {
  current?: {
    temperature_2m: number;
    relative_humidity_2m: number;
    weather_code: number;
    wind_speed_10m: number;
  };
  hourly?: {
    time: string[];
    temperature_2m: number[];
    weather_code: number[];
  };
  daily?: {
    time: string[];
    weather_code: number[];
    temperature_2m_max: number[];
    temperature_2m_min: number[];
  };
}

/**
 * Searches cities via Open-Meteo's Geocoding API (no API key required).
 */
export async function searchCities(
  query: string,
  signal?: AbortSignal,
): Promise<WeatherLocation[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) {
    return [];
  }

  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(trimmed)}&count=5`;
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`City search failed (${response.status})`);
  }

  const data = (await response.json()) as OpenMeteoGeocodingResponse;
  if (!Array.isArray(data.results)) {
    return [];
  }

  return data.results.map((item) => ({
    name: item.name,
    country: item.country ?? item.country_code ?? "",
    countryCode: item.country_code,
    admin1: item.admin1,
    latitude: item.latitude,
    longitude: item.longitude,
    timezone: item.timezone ?? "auto",
  }));
}

/**
 * Fetches current weather, the next 12 hourly points, and the following 7-day forecast from Open-Meteo.
 */
export async function fetchWeather(
  lat: number,
  lon: number,
  timezone: string,
  signal?: AbortSignal,
): Promise<WeatherData> {
  const tz = timezone.trim() || "auto";
  const url =
    `https://api.open-meteo.com/v1/forecast` +
    `?latitude=${encodeURIComponent(String(lat))}` +
    `&longitude=${encodeURIComponent(String(lon))}` +
    `&timezone=${encodeURIComponent(tz)}` +
    `&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m` +
    `&hourly=temperature_2m,weather_code` +
    `&forecast_hours=12` +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min` +
    `&forecast_days=8`;

  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`Weather fetch failed (${response.status})`);
  }

  const data = (await response.json()) as OpenMeteoForecastResponse;
  if (!data.current) {
    throw new Error("Weather response missing current conditions");
  }

  const times = data.hourly?.time ?? [];
  const temps = data.hourly?.temperature_2m ?? [];
  const codes = data.hourly?.weather_code ?? [];

  const hourlyCount = Math.min(12, times.length, temps.length, codes.length);
  const hourly: HourlyWeatherPoint[] = [];
  for (let i = 0; i < hourlyCount; i += 1) {
    hourly.push({
      time: times[i],
      temperatureC: temps[i],
      weatherCode: codes[i],
    });
  }

  const dailyTimes = data.daily?.time ?? [];
  const dailyCodes = data.daily?.weather_code ?? [];
  const dailyMax = data.daily?.temperature_2m_max ?? [];
  const dailyMin = data.daily?.temperature_2m_min ?? [];

  const dailyTotal = Math.min(
    dailyTimes.length,
    dailyCodes.length,
    dailyMax.length,
    dailyMin.length,
  );
  const dailyStart = dailyTotal > 1 ? 1 : 0;
  const dailyEnd = Math.min(dailyTotal, dailyStart + 7);
  const daily: DailyWeatherPoint[] = [];
  for (let i = dailyStart; i < dailyEnd; i += 1) {
    daily.push({
      date: dailyTimes[i],
      weatherCode: dailyCodes[i],
      tempMaxC: dailyMax[i],
      tempMinC: dailyMin[i],
    });
  }

  return {
    temperatureC: data.current.temperature_2m,
    relativeHumidity: data.current.relative_humidity_2m,
    windSpeedKmh: data.current.wind_speed_10m,
    weatherCode: data.current.weather_code,
    fetchedAt: Date.now(),
    hourly,
    daily,
  };
}

export function convertTemperature(
  tempC: number,
  unit: TemperatureUnit,
): number {
  return unit === "fahrenheit" ? (tempC * 9) / 5 + 32 : tempC;
}

/**
 * Converts wind speed from km/h to the requested display unit.
 */
export function convertWindSpeed(
  speedKmh: number,
  unit: WindSpeedUnit,
): number {
  return unit === "mph" ? speedKmh / 1.609344 : speedKmh;
}

/**
 * Maps WMO weather interpretation codes to a clean Lucide icon, accent color, and short label.
 */
export function getWeatherVisual(code: number): WeatherVisual {
  if (code === 0) {
    return { label: "Clear", icon: Sun, colorClass: "text-amber-300" };
  }
  if (code === 1 || code === 2) {
    return { label: "Partly Cloudy", icon: CloudSun, colorClass: "text-amber-200" };
  }
  if (code === 3) {
    return { label: "Cloudy", icon: Cloud, colorClass: "text-zinc-300" };
  }
  if (code === 45 || code === 48) {
    return { label: "Fog", icon: CloudFog, colorClass: "text-slate-300" };
  }
  if ([51, 53, 55, 56, 57].includes(code)) {
    return { label: "Drizzle", icon: CloudDrizzle, colorClass: "text-sky-300" };
  }
  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(code)) {
    return { label: "Rain", icon: CloudRain, colorClass: "text-sky-400" };
  }
  if ([71, 73, 75, 77, 85, 86].includes(code)) {
    return { label: "Snow", icon: CloudSnow, colorClass: "text-cyan-200" };
  }
  if ([95, 96, 99].includes(code)) {
    return { label: "Storm", icon: CloudLightning, colorClass: "text-violet-300" };
  }
  return { label: "Cloudy", icon: Cloud, colorClass: "text-zinc-300" };
}
