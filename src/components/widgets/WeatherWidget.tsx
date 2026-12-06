import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Droplets, RefreshCw, Wind } from "lucide-react";
import { useClampedPopoverOffset } from "../../hooks/useClampedPopoverOffset";
import {
  convertTemperature,
  convertWindSpeed,
  fetchWeather,
  getWeatherVisual,
} from "../../services/weatherApi";
import type {
  TemperatureUnit,
  WeatherData,
  WeatherLocation,
  WindSpeedUnit,
} from "../../types/dashboard";
import { BENTO_SPRING, useBentoTheme } from "../layout/BentoPill";

const WEATHER_POLL_INTERVAL_MS = 15 * 60 * 1000;

interface WeatherWidgetProps {
  isOpen: boolean;
  onToggle: () => void;
  location: WeatherLocation;
  use24HourClock: boolean;
  temperatureUnit: TemperatureUnit;
  windSpeedUnit: WindSpeedUnit;
}

function formatForecastHour(
  isoTime: string,
  use24HourClock: boolean,
): { short: string; full: string } {
  const match = /T(\d{2}):(\d{2})/.exec(isoTime);
  if (!match) {
    return { short: isoTime, full: isoTime };
  }
  const hour24 = Number(match[1]);
  const minute = match[2];
  if (use24HourClock) {
    const label = `${String(hour24).padStart(2, "0")}:${minute}`;
    return { short: label, full: label };
  }
  const suffix = hour24 >= 12 ? "p" : "a";
  const period = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return {
    short: `${hour12}${suffix}`,
    full: `${hour12}:${minute} ${period}`,
  };
}

function formatForecastDay(isoDate: string): {
  weekday: string;
  shortDate: string;
} {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) {
    return { weekday: isoDate, shortDate: "" };
  }
  const utcDate = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  );
  return {
    weekday: utcDate.toLocaleDateString("en-US", {
      weekday: "short",
      timeZone: "UTC",
    }),
    shortDate: utcDate.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }),
  };
}

export function WeatherWidget({
  isOpen,
  onToggle,
  location,
  use24HourClock,
  temperatureUnit,
  windSpeedUnit,
}: WeatherWidgetProps) {
  const { tokens } = useBentoTheme();
  const gradientId = useId();
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const popoverShiftX = useClampedPopoverOffset({
    isOpen,
    anchorRef,
    popoverRef,
    align: "center",
  });
  const [weather, setWeather] = useState<WeatherData | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const activeAbortRef = useRef<AbortController | null>(null);

  const loadWeather = useCallback(
    async (signal?: AbortSignal) => {
      setIsLoading(true);
      setError(null);
      try {
        const nextWeather = await fetchWeather(
          location.latitude,
          location.longitude,
          location.timezone,
          signal,
        );
        setWeather(nextWeather);
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        setError("Weather unavailable");
      } finally {
        if (!signal?.aborted) {
          setIsLoading(false);
        }
      }
    },
    [location.latitude, location.longitude, location.timezone],
  );

  useEffect(() => {
    const controller = new AbortController();
    activeAbortRef.current = controller;

    void loadWeather(controller.signal);

    const intervalId = window.setInterval(() => {
      activeAbortRef.current?.abort();
      const pollController = new AbortController();
      activeAbortRef.current = pollController;
      void loadWeather(pollController.signal);
    }, WEATHER_POLL_INTERVAL_MS);

    return () => {
      controller.abort();
      activeAbortRef.current?.abort();
      window.clearInterval(intervalId);
    };
  }, [loadWeather]);

  const handleManualRefresh = () => {
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    void loadWeather(controller.signal);
  };

  const visual = getWeatherVisual(weather?.weatherCode ?? 1);
  const ConditionIcon = visual.icon;

  const shortLocation = location.countryCode
    ? `${location.name}, ${location.countryCode}`
    : location.name;

  const humidityPercent = weather
    ? Math.min(100, Math.max(0, Math.round(weather.relativeHumidity)))
    : 0;
  const windKmh = weather ? Math.max(0, Math.round(weather.windSpeedKmh)) : 0;
  const windDisplayValue = weather
    ? Math.max(0, Math.round(convertWindSpeed(weather.windSpeedKmh, windSpeedUnit)))
    : 0;
  const windUnitLabel = windSpeedUnit === "mph" ? "mph" : "km/h";
  const windSummary = weather
    ? `${visual.label} • Wind ${windDisplayValue} ${windUnitLabel} • Humidity ${humidityPercent}%`
    : null;
  const windPercent = weather
    ? Math.min(
        100,
        Math.max(windKmh > 0 ? 8 : 0, Math.round((windKmh / 60) * 100)),
      )
    : 0;

  const unitSymbol = temperatureUnit === "fahrenheit" ? "°F" : "°C";
  const formatTempValue = (tempC: number) =>
    Math.round(convertTemperature(tempC, temperatureUnit)) || 0;

  const hourlyPoints = weather?.hourly ?? [];
  const hourlyTemps = hourlyPoints.map((p) =>
    convertTemperature(p.temperatureC, temperatureUnit),
  );
  const hourlyMin = hourlyTemps.length > 0 ? Math.min(...hourlyTemps) : 0;
  const hourlyMax = hourlyTemps.length > 0 ? Math.max(...hourlyTemps) : 1;
  const hourlyRange = Math.max(1, hourlyMax - hourlyMin);

  const curveCoordinates = hourlyPoints.map((point, index) => {
    const x =
      hourlyPoints.length > 0
        ? ((index + 0.5) / hourlyPoints.length) * 120
        : 60;
    const norm =
      (convertTemperature(point.temperatureC, temperatureUnit) - hourlyMin) /
      hourlyRange;
    const y = 22 - norm * 16;
    return { x, y };
  });

  const linePointsAttr = curveCoordinates
    .map((pt) => `${pt.x.toFixed(2)},${pt.y.toFixed(2)}`)
    .join(" ");
  const areaPathAttr =
    curveCoordinates.length > 0
      ? `M ${curveCoordinates[0].x.toFixed(2)},28 ` +
        curveCoordinates
          .map((pt) => `L ${pt.x.toFixed(2)},${pt.y.toFixed(2)}`)
          .join(" ") +
        ` L ${curveCoordinates[curveCoordinates.length - 1].x.toFixed(2)},28 Z`
      : "";

  const dailyPoints = weather?.daily ?? [];
  const weekMin =
    dailyPoints.length > 0
      ? Math.min(...dailyPoints.map((d) => d.tempMinC))
      : 0;
  const weekMax =
    dailyPoints.length > 0
      ? Math.max(...dailyPoints.map((d) => d.tempMaxC))
      : 1;
  const weekRange = Math.max(1, weekMax - weekMin);

  return (
    <div ref={anchorRef} className={`relative shrink-0 ${isOpen ? "z-50" : "z-30"}`}>
      <motion.button
        type="button"
        whileHover={{ y: -1, scale: 1.01 }}
        whileTap={{ scale: 0.985 }}
        transition={BENTO_SPRING}
        onClick={onToggle}
        aria-expanded={isOpen}
        aria-label={`Weather in ${shortLocation}`}
        className={`${tokens.nestedCapsule} flex cursor-pointer items-center gap-3 text-zinc-100 ${
          isOpen ? tokens.nestedCapsuleActive : ""
        }`}
      >
        <ConditionIcon
          className={`h-5 w-5 shrink-0 ${visual.colorClass} ${
            isLoading && !weather ? "animate-pulse opacity-60" : ""
          }`}
        />

        <div className="flex min-w-[120px] flex-col justify-center">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-sm font-semibold tabular-nums text-white">
              {weather
                ? `${formatTempValue(weather.temperatureC)}${unitSymbol}`
                : `--${unitSymbol}`}
            </span>
            <span
              className={`max-w-[82px] truncate text-[11px] font-medium ${tokens.mutedText}`}
              title={`${location.name}, ${location.country}`}
            >
              {shortLocation}
            </span>
          </div>

          <div
            className="mt-1.5 flex items-center gap-2"
            title={windSummary ?? error ?? "Loading weather..."}
          >
            <div className="flex flex-1 items-center gap-1">
              <Wind className="h-2.5 w-2.5 shrink-0 text-teal-300/80" />
              <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/12">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-teal-400 to-emerald-300 transition-[width] duration-300"
                  style={{ width: `${windPercent}%` }}
                />
              </div>
            </div>

            <div className="flex flex-1 items-center gap-1">
              <Droplets className="h-2.5 w-2.5 shrink-0 text-sky-300/80" />
              <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/12">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-sky-400 to-cyan-300 transition-[width] duration-300"
                  style={{ width: `${humidityPercent}%` }}
                />
              </div>
            </div>
          </div>
        </div>
      </motion.button>

      <AnimatePresence>
        {isOpen && (
          <motion.div
            ref={popoverRef}
            initial={{ opacity: 0, y: -10, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.96 }}
            transition={BENTO_SPRING}
            style={{ left: `calc(50% + ${popoverShiftX}px)` }}
            className="pointer-events-auto absolute top-full z-50 -translate-x-1/2 pt-3.5"
          >
            <div className={`${tokens.popover} w-[460px] max-w-[calc(100vw-24px)] p-4 text-zinc-100`}>
              <div className="mb-3 flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-xs font-semibold tracking-wide text-white">
                      {location.name}
                      {location.country ? `, ${location.country}` : ""}
                    </span>
                  </div>
                  <p className={`mt-0.5 text-[11px] ${tokens.mutedText}`}>
                    {windSummary ?? error ?? "Loading forecast..."}
                  </p>
                </div>

                <button
                  type="button"
                  onClick={handleManualRefresh}
                  disabled={isLoading}
                  aria-label="Refresh weather"
                  className={`flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full border transition-colors hover:border-white/25 hover:bg-white/10 ${tokens.subSurface} ${tokens.mutedText}`}
                >
                  <RefreshCw
                    className={`h-3 w-3 ${isLoading ? "animate-spin text-white" : ""}`}
                  />
                </button>
              </div>

              {error && !weather ? (
                <div
                  className={`rounded-2xl border px-3 py-4 text-center text-xs ${tokens.subSurface} text-rose-300`}
                >
                  {error}. Check your connection or try refreshing.
                </div>
              ) : !weather ? (
                <div
                  className={`rounded-2xl border px-3 py-4 text-center text-xs ${tokens.subSurface} ${tokens.mutedText}`}
                >
                  Fetching hourly and weekly timelines...
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  <div>
                    <div className="mb-1.5 flex items-center justify-between">
                      <span
                        className={`text-[10px] font-semibold tracking-wider uppercase ${tokens.mutedText}`}
                      >
                        Next 12 Hours
                      </span>
                      {error && (
                        <span className="text-[10px] text-amber-300">
                          Update failed
                        </span>
                      )}
                    </div>

                    <div
                      className={`rounded-2xl border px-2 py-2.5 ${tokens.subSurface}`}
                    >
                      <div className="grid grid-cols-12">
                        {hourlyPoints.map((point) => (
                          <div
                            key={`temp-${point.time}`}
                            className="text-center text-[11px] font-semibold tabular-nums text-white"
                          >
                            {formatTempValue(point.temperatureC)}°
                          </div>
                        ))}
                      </div>

                      <div className="relative my-1 h-7 w-full">
                        <svg
                          viewBox="0 0 120 28"
                          preserveAspectRatio="none"
                          aria-hidden="true"
                          className="h-full w-full overflow-visible"
                        >
                          <defs>
                            <linearGradient
                              id={gradientId}
                              x1="0"
                              y1="0"
                              x2="0"
                              y2="1"
                            >
                              <stop
                                offset="0%"
                                stopColor="rgb(56, 189, 248)"
                                stopOpacity="0.28"
                              />
                              <stop
                                offset="100%"
                                stopColor="rgb(56, 189, 248)"
                                stopOpacity="0"
                              />
                            </linearGradient>
                          </defs>
                          {areaPathAttr && (
                            <path d={areaPathAttr} fill={`url(#${gradientId})`} />
                          )}
                          {linePointsAttr && (
                            <polyline
                              fill="none"
                              stroke="rgba(125, 211, 252, 0.8)"
                              strokeWidth="1.2"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              points={linePointsAttr}
                            />
                          )}
                        </svg>

                        {curveCoordinates.map((pt, index) => (
                          <span
                            key={`dot-${hourlyPoints[index].time}`}
                            style={{
                              left: `${(pt.x / 120) * 100}%`,
                              top: `${(pt.y / 28) * 100}%`,
                            }}
                            className={`pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full ${
                              index === 0
                                ? "h-2 w-2 bg-sky-300 shadow-[0_0_8px_rgba(125,211,252,0.9)]"
                                : "h-1.5 w-1.5 bg-sky-300/85"
                            }`}
                          />
                        ))}
                      </div>

                      <div className="grid grid-cols-12">
                        {hourlyPoints.map((point) => {
                          const hourVisual = getWeatherVisual(point.weatherCode);
                          const HourIcon = hourVisual.icon;
                          const { full } = formatForecastHour(
                            point.time,
                            use24HourClock,
                          );
                          return (
                            <div
                              key={`icon-${point.time}`}
                              title={`${full} • ${hourVisual.label} • ${formatTempValue(point.temperatureC)}${unitSymbol}`}
                              className="flex justify-center"
                            >
                              <HourIcon
                                className={`h-3.5 w-3.5 ${hourVisual.colorClass}`}
                              />
                            </div>
                          );
                        })}
                      </div>

                      <div className="relative mt-2 grid grid-cols-12 items-center">
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute right-[4.17%] left-[4.17%] top-1/2 h-px -translate-y-1/2 bg-white/15"
                        />
                        {hourlyPoints.map((point, index) => (
                          <div
                            key={`tick-${point.time}`}
                            className="relative z-10 flex justify-center"
                          >
                            <span
                              className={
                                index === 0
                                  ? "h-1.5 w-1.5 rounded-full bg-sky-400"
                                  : "h-1.5 w-px bg-white/30"
                              }
                            />
                          </div>
                        ))}
                      </div>

                      <div className="mt-1 grid grid-cols-12">
                        {hourlyPoints.map((point, index) => {
                          const { short, full } = formatForecastHour(
                            point.time,
                            use24HourClock,
                          );
                          return (
                            <span
                              key={`time-${point.time}`}
                              title={full}
                              className={`text-center text-[9px] tabular-nums ${
                                index === 0
                                  ? "font-semibold text-sky-200"
                                  : tokens.mutedText
                              }`}
                            >
                              {index === 0 ? "Now" : short}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  {dailyPoints.length > 0 && (
                    <div>
                      <div className="mb-1.5 flex items-center justify-between">
                        <span
                          className={`text-[10px] font-semibold tracking-wider uppercase ${tokens.mutedText}`}
                        >
                          Following Week
                        </span>
                        <span className={`text-[10px] tabular-nums ${tokens.mutedText}`}>
                          {formatTempValue(weekMin)}° – {formatTempValue(weekMax)}°
                        </span>
                      </div>

                      <div
                        className={`rounded-2xl border px-2.5 py-2.5 ${tokens.subSurface}`}
                      >
                        <div className="grid grid-cols-7">
                          {dailyPoints.map((day) => {
                            const { weekday, shortDate } = formatForecastDay(
                              day.date,
                            );
                            return (
                              <div
                                key={`day-head-${day.date}`}
                                title={`${weekday}, ${shortDate}`}
                                className="flex flex-col items-center leading-tight"
                              >
                                <span className="text-[11px] font-semibold text-white">
                                  {weekday}
                                </span>
                                <span
                                  className={`text-[9px] tabular-nums ${tokens.mutedText}`}
                                >
                                  {shortDate}
                                </span>
                              </div>
                            );
                          })}
                        </div>

                        <div className="relative my-2 grid grid-cols-7 items-center">
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute right-[7.14%] left-[7.14%] top-1/2 h-px -translate-y-1/2 bg-white/15"
                          />
                          {dailyPoints.map((day, index) => (
                            <div
                              key={`day-node-${day.date}`}
                              className="relative z-10 flex justify-center"
                            >
                              <span
                                className={`h-1.5 w-1.5 rounded-full ${
                                  index === 0
                                    ? "bg-sky-400 shadow-[0_0_6px_rgba(56,189,248,0.85)]"
                                    : "bg-white/40"
                                }`}
                              />
                            </div>
                          ))}
                        </div>

                        <div className="grid grid-cols-7">
                          {dailyPoints.map((day) => {
                            const dayVisual = getWeatherVisual(day.weatherCode);
                            const DayIcon = dayVisual.icon;
                            const { weekday, shortDate } = formatForecastDay(
                              day.date,
                            );
                            const leftPct =
                              ((day.tempMinC - weekMin) / weekRange) * 100;
                            const widthPct = Math.max(
                              14,
                              ((day.tempMaxC - day.tempMinC) / weekRange) * 100,
                            );
                            const clampedLeft = Math.min(
                              100 - widthPct,
                              Math.max(0, leftPct),
                            );

                            return (
                              <div
                                key={`day-body-${day.date}`}
                                title={`${weekday}, ${shortDate} • ${dayVisual.label} • High ${formatTempValue(day.tempMaxC)}° / Low ${formatTempValue(day.tempMinC)}°`}
                                className="flex flex-col items-center gap-1.5 px-1"
                              >
                                <DayIcon
                                  className={`h-4 w-4 ${dayVisual.colorClass}`}
                                />

                                <div className="flex w-full flex-col items-center gap-1">
                                  <span className="text-[11px] font-semibold tabular-nums text-white">
                                    {formatTempValue(day.tempMaxC)}°
                                  </span>
                                  <div className="relative h-1 w-full max-w-[40px] overflow-hidden rounded-full bg-white/12">
                                    <div
                                      className="absolute top-0 h-full rounded-full bg-gradient-to-r from-sky-400 via-teal-300 to-amber-300"
                                      style={{
                                        left: `${clampedLeft}%`,
                                        width: `${widthPct}%`,
                                      }}
                                    />
                                  </div>
                                  <span
                                    className={`text-[10px] tabular-nums ${tokens.mutedText}`}
                                  >
                                    {formatTempValue(day.tempMinC)}°
                                  </span>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
