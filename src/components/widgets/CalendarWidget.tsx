import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  MapPin,
  RefreshCw,
} from "lucide-react";
import { useClampedPopoverOffset } from "../../hooks/useClampedPopoverOffset";
import {
  fetchIcsEvents,
  fetchUpcomingEvents,
} from "../../services/tauriBridge";
import type {
  CalendarEvent,
  CalendarSourceMode,
  IcsFeedConfig,
} from "../../types/dashboard";
import { BENTO_SPRING, useBentoTheme } from "../layout/BentoPill";

const CALENDAR_POLL_INTERVAL_MS = 5 * 60 * 1000;
const COUNTDOWN_TICK_MS = 30 * 1000;
const WEEKDAY_LABELS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"] as const;
const DEFAULT_EVENT_COLOR = "#38bdf8";

interface CalendarWidgetProps {
  isOpen: boolean;
  onToggle: () => void;
  onOpenSettings: () => void;
  calendarSource: CalendarSourceMode;
  googleCalendarIds: string[] | null;
  icsFeeds: IcsFeedConfig[];
  isGoogleConnected: boolean;
  use24HourClock: boolean;
}

interface MonthDescriptor {
  year: number;
  month: number; // 0-indexed (0 = January)
}

function getMonthDescriptor(date: Date): MonthDescriptor {
  return { year: date.getFullYear(), month: date.getMonth() };
}

function isSameMonth(a: MonthDescriptor, b: MonthDescriptor): boolean {
  return a.year === b.year && a.month === b.month;
}

function shiftMonth(m: MonthDescriptor, delta: number): MonthDescriptor {
  const next = new Date(m.year, m.month + delta, 1);
  return { year: next.getFullYear(), month: next.getMonth() };
}

function toLocalDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function toUtcIsoNoMs(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function buildMonthGrid(viewedMonth: MonthDescriptor): {
  days: Date[];
  rangeStartIso: string;
  rangeEndIso: string;
} {
  const firstOfMonth = new Date(viewedMonth.year, viewedMonth.month, 1);
  // Monday = 0 .. Sunday = 6
  const mondayOffset = (firstOfMonth.getDay() + 6) % 7;
  const gridStart = new Date(
    viewedMonth.year,
    viewedMonth.month,
    1 - mondayOffset,
  );

  const days: Date[] = [];
  for (let i = 0; i < 42; i++) {
    days.push(
      new Date(
        gridStart.getFullYear(),
        gridStart.getMonth(),
        gridStart.getDate() + i,
      ),
    );
  }

  const rangeEnd = new Date(
    gridStart.getFullYear(),
    gridStart.getMonth(),
    gridStart.getDate() + 42,
  );

  return {
    days,
    rangeStartIso: toUtcIsoNoMs(gridStart),
    rangeEndIso: toUtcIsoNoMs(rangeEnd),
  };
}

function parseLocalDateOnly(dateStr: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) {
    return null;
  }
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function getEventBoundsMs(event: CalendarEvent): { startMs: number; endMs: number } {
  if (event.is_all_day) {
    const startDate = parseLocalDateOnly(event.start_time);
    const endDate = parseLocalDateOnly(event.end_time);
    const startMs = startDate ? startDate.getTime() : Date.parse(event.start_time);
    const endMs = endDate
      ? endDate.getTime()
      : startMs + 24 * 60 * 60 * 1000;
    return { startMs, endMs };
  }
  const startMs = Date.parse(event.start_time);
  const parsedEnd = Date.parse(event.end_time);
  const endMs = Number.isNaN(parsedEnd) ? startMs : parsedEnd;
  return { startMs, endMs };
}

function eventOccursOnLocalDay(event: CalendarEvent, dayDate: Date): boolean {
  const dayStartMs = new Date(
    dayDate.getFullYear(),
    dayDate.getMonth(),
    dayDate.getDate(),
  ).getTime();
  const dayEndMs = new Date(
    dayDate.getFullYear(),
    dayDate.getMonth(),
    dayDate.getDate() + 1,
  ).getTime();

  const { startMs, endMs } = getEventBoundsMs(event);
  if (Number.isNaN(startMs)) {
    return false;
  }

  if (event.is_all_day) {
    return startMs < dayEndMs && endMs > dayStartMs;
  }

  if (startMs >= dayStartMs && startMs < dayEndMs) {
    return true;
  }
  return startMs < dayEndMs && endMs > dayStartMs;
}

function isSameLocalDay(aMs: number, bDate: Date): boolean {
  const a = new Date(aMs);
  return (
    a.getFullYear() === bDate.getFullYear() &&
    a.getMonth() === bDate.getMonth() &&
    a.getDate() === bDate.getDate()
  );
}

function formatClockTime(ms: number, use24HourClock: boolean): string {
  return new Date(ms).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: !use24HourClock,
  });
}

function formatRelativeCountdown(
  event: CalendarEvent,
  nowMs: number,
): string {
  const { startMs, endMs } = getEventBoundsMs(event);
  if (Number.isNaN(startMs)) {
    return "";
  }

  const nowDate = new Date(nowMs);
  const startDate = new Date(startMs);
  const todayStartMs = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime();
  const eventDayStartMs = new Date(
    startDate.getFullYear(),
    startDate.getMonth(),
    startDate.getDate(),
  ).getTime();
  const calendarDaysAway = Math.round(
    (eventDayStartMs - todayStartMs) / 86_400_000,
  );

  if (event.is_all_day) {
    if (calendarDaysAway <= 0) {
      return "Today";
    }
    if (calendarDaysAway === 1) {
      return "Tomorrow";
    }
  } else {
    if (startMs <= nowMs && endMs > nowMs) {
      return "Now";
    }
    if (calendarDaysAway <= 1) {
      const diffMins = Math.max(0, Math.ceil((startMs - nowMs) / 60_000));
      if (diffMins < 60) {
        return `in ${diffMins}m`;
      }
      const hours = Math.floor(diffMins / 60);
      const mins = diffMins % 60;
      return mins === 0 ? `in ${hours}h` : `in ${hours}h ${mins}m`;
    }
  }

  if (calendarDaysAway < 7) {
    return `in ${calendarDaysAway} days`;
  }
  if (calendarDaysAway < 30) {
    const weeks = Math.floor(calendarDaysAway / 7);
    return weeks === 1 ? "in 1 week" : `in ${weeks} weeks`;
  }

  let months =
    (startDate.getFullYear() - nowDate.getFullYear()) * 12 +
    (startDate.getMonth() - nowDate.getMonth());
  if (startDate.getDate() < nowDate.getDate()) {
    months -= 1;
  }
  months = Math.max(1, months);
  return months === 1 ? "in 1 month" : `in ${months} months`;
}

function formatEventTimeRange(
  event: CalendarEvent,
  use24HourClock: boolean,
): string {
  if (event.is_all_day) {
    return "All day";
  }
  const { startMs, endMs } = getEventBoundsMs(event);
  if (Number.isNaN(startMs)) {
    return event.start_time;
  }
  const startLabel = formatClockTime(startMs, use24HourClock);
  if (Number.isNaN(endMs) || endMs <= startMs) {
    return startLabel;
  }
  return `${startLabel} – ${formatClockTime(endMs, use24HourClock)}`;
}

export function CalendarWidget({
  isOpen,
  onToggle,
  onOpenSettings,
  calendarSource,
  googleCalendarIds,
  icsFeeds,
  isGoogleConnected,
  use24HourClock,
}: CalendarWidgetProps) {
  const { tokens } = useBentoTheme();
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const popoverShiftX = useClampedPopoverOffset({
    isOpen,
    anchorRef,
    popoverRef,
    align: "center",
    biasX: 16,
  });
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [viewedMonth, setViewedMonth] = useState<MonthDescriptor>(() =>
    getMonthDescriptor(new Date()),
  );
  const [selectedDate, setSelectedDate] = useState<Date>(() => new Date());

  const [upcomingEvents, setUpcomingEvents] = useState<CalendarEvent[]>([]);
  const [monthEvents, setMonthEvents] = useState<CalendarEvent[]>([]);
  const [isLoadingUpcoming, setIsLoadingUpcoming] = useState<boolean>(false);
  const [isLoadingMonth, setIsLoadingMonth] = useState<boolean>(false);
  const [upcomingError, setUpcomingError] = useState<string | null>(null);
  const [monthError, setMonthError] = useState<string | null>(null);

  const enabledIcsFeeds = useMemo(
    () =>
      icsFeeds
        .filter((f) => f.enabled && f.url.trim().length > 0)
        .map((f) => ({
          name: f.name,
          url: f.url.trim(),
          color: f.color,
        })),
    [icsFeeds],
  );

  const effectiveGoogleIds = useMemo(
    () => (googleCalendarIds === null ? ["primary"] : googleCalendarIds),
    [googleCalendarIds],
  );

  const isConfigured =
    calendarSource === "oauth" ? isGoogleConnected : enabledIcsFeeds.length > 0;

  const { days: gridDays, rangeStartIso, rangeEndIso } = useMemo(
    () => buildMonthGrid(viewedMonth),
    [viewedMonth],
  );

  const currentMonth = useMemo(
    () => getMonthDescriptor(new Date(nowMs)),
    [nowMs],
  );
  const viewingCurrentMonth = isSameMonth(viewedMonth, currentMonth);

  const fetchRange = useCallback(
    async (startIso?: string, endIso?: string): Promise<CalendarEvent[]> => {
      if (calendarSource === "oauth") {
        if (effectiveGoogleIds.length === 0) {
          return [];
        }
        return fetchUpcomingEvents(effectiveGoogleIds, startIso, endIso);
      }
      if (enabledIcsFeeds.length === 0) {
        return [];
      }
      return fetchIcsEvents(enabledIcsFeeds, startIso, endIso);
    },
    [calendarSource, effectiveGoogleIds, enabledIcsFeeds],
  );

  const loadCurrentMonthAndUpcoming = useCallback(async () => {
    if (!isConfigured) {
      setUpcomingEvents([]);
      setMonthEvents([]);
      setUpcomingError(null);
      setMonthError(null);
      setIsLoadingUpcoming(false);
      setIsLoadingMonth(false);
      return;
    }

    const nowGrid = buildMonthGrid(getMonthDescriptor(new Date()));
    setIsLoadingUpcoming(true);
    setUpcomingError(null);
    if (viewingCurrentMonth) {
      setIsLoadingMonth(true);
      setMonthError(null);
    }

    try {
      const fetched = await fetchRange(
        nowGrid.rangeStartIso,
        nowGrid.rangeEndIso,
      );
      setUpcomingEvents(fetched);
      if (viewingCurrentMonth) {
        setMonthEvents(fetched);
      }
      setNowMs(Date.now());
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "Failed to load calendar events";
      setUpcomingError(msg);
      if (viewingCurrentMonth) {
        setMonthError(msg);
      }
    } finally {
      setIsLoadingUpcoming(false);
      if (viewingCurrentMonth) {
        setIsLoadingMonth(false);
      }
    }
  }, [fetchRange, isConfigured, viewingCurrentMonth]);

  const loadViewedMonth = useCallback(async () => {
    if (!isConfigured) {
      setMonthEvents([]);
      setMonthError(null);
      setIsLoadingMonth(false);
      return;
    }

    setIsLoadingMonth(true);
    setMonthError(null);
    try {
      const fetched = await fetchRange(rangeStartIso, rangeEndIso);
      setMonthEvents(fetched);
      if (viewingCurrentMonth) {
        setUpcomingEvents(fetched);
      }
      setNowMs(Date.now());
    } catch (err: unknown) {
      setMonthError(
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "Failed to load calendar events",
      );
    } finally {
      setIsLoadingMonth(false);
    }
  }, [fetchRange, isConfigured, rangeEndIso, rangeStartIso, viewingCurrentMonth]);

  // Poll current month & upcoming events every 5 minutes and on auth/feed changes.
  useEffect(() => {
    if (!isConfigured) {
      setUpcomingEvents([]);
      setMonthEvents([]);
      setUpcomingError(null);
      setMonthError(null);
      setIsLoadingUpcoming(false);
      setIsLoadingMonth(false);
      return;
    }

    void loadCurrentMonthAndUpcoming();
    const pollId = window.setInterval(() => {
      void loadCurrentMonthAndUpcoming();
    }, CALENDAR_POLL_INTERVAL_MS);

    return () => window.clearInterval(pollId);
  }, [isConfigured, loadCurrentMonthAndUpcoming]);

  // Fetch events whenever the user navigates to a different month in the popover.
  useEffect(() => {
    if (!isConfigured || !isOpen || viewingCurrentMonth) {
      return;
    }
    void loadViewedMonth();
  }, [isConfigured, isOpen, loadViewedMonth, viewingCurrentMonth]);

  // Keep countdown labels fresh every 30s.
  useEffect(() => {
    if (!isConfigured) {
      return;
    }
    const tickId = window.setInterval(() => {
      setNowMs(Date.now());
    }, COUNTDOWN_TICK_MS);

    return () => window.clearInterval(tickId);
  }, [isConfigured]);

  // Reset viewed month and selected day to today whenever the popover opens.
  useEffect(() => {
    if (isOpen) {
      const today = new Date();
      setViewedMonth(getMonthDescriptor(today));
      setSelectedDate(today);
    }
  }, [isOpen]);

  const { todayUpcomingEvents, remainingEvents } = useMemo(() => {
    const todayDate = new Date(nowMs);
    const active = upcomingEvents.filter((event) => {
      const { endMs } = getEventBoundsMs(event);
      return Number.isNaN(endMs) || endMs > nowMs;
    });

    const today = active.filter((event) => {
      const { startMs, endMs } = getEventBoundsMs(event);
      if (event.is_all_day) {
        return startMs <= todayDate.getTime() + 86_400_000 - 1 && endMs > nowMs;
      }
      return isSameLocalDay(startMs, todayDate) || (startMs <= nowMs && endMs > nowMs);
    });

    return { todayUpcomingEvents: today, remainingEvents: active };
  }, [upcomingEvents, nowMs]);

  const eventsByDayKey = useMemo(() => {
    const map = new Map<string, CalendarEvent[]>();
    for (const day of gridDays) {
      const matching = monthEvents.filter((evt) =>
        eventOccursOnLocalDay(evt, day),
      );
      if (matching.length > 0) {
        map.set(toLocalDayKey(day), matching);
      }
    }
    return map;
  }, [gridDays, monthEvents]);

  const selectedDayEvents = useMemo(() => {
    return eventsByDayKey.get(toLocalDayKey(selectedDate)) ?? [];
  }, [eventsByDayKey, selectedDate]);

  const nextEvent = todayUpcomingEvents[0] ?? remainingEvents[0] ?? null;

  if (!isConfigured) {
    return (
      <div className="relative z-30 shrink-0">
        <motion.button
          type="button"
          layout
          whileHover={{ y: -1, scale: 1.01 }}
          whileTap={{ scale: 0.985 }}
          transition={BENTO_SPRING}
          onClick={onOpenSettings}
          aria-label="Connect Google Calendar in Settings"
          className={`${tokens.nestedCapsule} flex cursor-pointer items-center gap-2.5 text-zinc-100`}
        >
          <Calendar className={`h-4 w-4 shrink-0 ${tokens.mutedText}`} />
          <div className="flex flex-col items-start justify-center leading-tight">
            <span
              className={`text-[10px] font-medium tracking-wider uppercase ${tokens.mutedText}`}
            >
              Calendar
            </span>
            <span className={`text-xs font-medium ${tokens.secondaryText}`}>
              Connect Calendar
            </span>
          </div>
        </motion.button>
      </div>
    );
  }

  const nextCountdown = nextEvent ? formatRelativeCountdown(nextEvent, nowMs) : "";
  const nextStartLabel = nextEvent
    ? nextEvent.is_all_day
      ? "All day"
      : formatClockTime(getEventBoundsMs(nextEvent).startMs, use24HourClock)
    : "";

  const nowDate = new Date(nowMs);
  const monthTitle = new Date(
    viewedMonth.year,
    viewedMonth.month,
    1,
  ).toLocaleDateString("en-US", { month: "long", year: "numeric" });
  const selectedIsToday = isSameLocalDay(selectedDate.getTime(), nowDate);
  const selectedDayTitle = selectedDate.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });

  const handleSelectDay = (day: Date) => {
    setSelectedDate(day);
    const targetMonth = getMonthDescriptor(day);
    if (!isSameMonth(targetMonth, viewedMonth)) {
      setViewedMonth(targetMonth);
    }
  };

  const handleJumpToToday = () => {
    const today = new Date();
    setViewedMonth(getMonthDescriptor(today));
    setSelectedDate(today);
  };

  return (
    <div ref={anchorRef} className={`relative shrink-0 ${isOpen ? "z-50" : "z-30"}`}>
      <motion.button
        type="button"
        whileHover={{ y: -1, scale: 1.01 }}
        whileTap={{ scale: 0.985 }}
        transition={BENTO_SPRING}
        onClick={onToggle}
        aria-expanded={isOpen}
        aria-label="Toggle calendar"
        className={`${tokens.nestedCapsule} flex w-[186px] cursor-pointer items-center text-zinc-100 ${
          isOpen ? tokens.nestedCapsuleActive : ""
        }`}
      >
        <div className="flex w-full -translate-y-[0.5px] flex-col justify-center gap-0.5 leading-tight">
          <div className="flex w-full items-center justify-between gap-2">
            <span
              className={`text-[10px] font-medium tracking-wider uppercase ${tokens.mutedText}`}
            >
              {nextCountdown === "Now" ? "NOW" : "NEXT EVENT"}
            </span>
            {nextCountdown && nextCountdown !== "Now" && (
              <span className="text-[10px] font-medium text-sky-300 tabular-nums">
                {nextCountdown}
              </span>
            )}
          </div>

          <div className="flex w-full items-center gap-1.5">
            {nextEvent ? (
              <>
                <span
                  aria-hidden="true"
                  className="h-3 w-1 shrink-0 rounded-full"
                  style={{
                    backgroundColor:
                      nextEvent.calendar_color ?? DEFAULT_EVENT_COLOR,
                  }}
                />
                <span className="truncate text-xs font-medium text-white">
                  {nextStartLabel}{" "}
                  <span className={tokens.mutedText}>·</span>{" "}
                  {nextEvent.summary}
                </span>
              </>
            ) : isLoadingUpcoming ? (
              <span className={`truncate text-xs ${tokens.mutedText}`}>
                Syncing calendar...
              </span>
            ) : upcomingError ? (
              <span className="truncate text-xs text-rose-300">
                Calendar sync error
              </span>
            ) : (
              <span className={`truncate text-xs ${tokens.secondaryText}`}>
                No more events today
              </span>
            )}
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
            <div className={`${tokens.popover} w-[520px] max-w-[calc(100vw-24px)] p-4 text-zinc-100`}>
              <div className="grid grid-cols-1 gap-3.5 min-[500px]:grid-cols-[252px_1fr]">
              {/* Left: Monthly Calendar Grid */}
              <div className="flex flex-col">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <Calendar className="h-3.5 w-3.5 shrink-0 text-sky-300" />
                    <span className="truncate text-xs font-semibold tracking-wide text-white">
                      {monthTitle}
                    </span>
                  </div>

                  <div className="flex items-center gap-1">
                    {(!viewingCurrentMonth || !selectedIsToday) && (
                      <button
                        type="button"
                        onClick={handleJumpToToday}
                        className={`cursor-pointer rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors hover:border-white/25 hover:bg-white/10 ${tokens.subSurface} ${tokens.secondaryText}`}
                      >
                        Today
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setViewedMonth((m) => shiftMonth(m, -1))}
                      aria-label="Previous month"
                      className={`flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border transition-colors hover:border-white/25 hover:bg-white/10 ${tokens.subSurface} ${tokens.mutedText} hover:text-white`}
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewedMonth((m) => shiftMonth(m, 1))}
                      aria-label="Next month"
                      className={`flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border transition-colors hover:border-white/25 hover:bg-white/10 ${tokens.subSurface} ${tokens.mutedText} hover:text-white`}
                    >
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                <div className="mb-1.5 grid grid-cols-7 gap-1">
                  {WEEKDAY_LABELS.map((label) => (
                    <span
                      key={label}
                      className={`text-center text-[10px] font-semibold tracking-wider uppercase ${tokens.mutedText}`}
                    >
                      {label}
                    </span>
                  ))}
                </div>

                <div className="grid grid-cols-7 gap-1">
                  {gridDays.map((day) => {
                    const key = toLocalDayKey(day);
                    const inMonth =
                      day.getMonth() === viewedMonth.month &&
                      day.getFullYear() === viewedMonth.year;
                    const isToday = isSameLocalDay(day.getTime(), nowDate);
                    const isSelected = isSameLocalDay(
                      day.getTime(),
                      selectedDate,
                    );
                    const dayEvts = eventsByDayKey.get(key) ?? [];
                    const dotCount = Math.min(3, dayEvts.length);

                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => handleSelectDay(day)}
                        aria-label={day.toLocaleDateString("en-US", {
                          weekday: "long",
                          month: "long",
                          day: "numeric",
                          year: "numeric",
                        })}
                        aria-pressed={isSelected}
                        className={`relative flex h-9 cursor-pointer flex-col items-center justify-center rounded-xl transition-colors ${
                          isSelected
                            ? "bg-sky-500/25 font-semibold text-white ring-1 ring-sky-400/60"
                            : isToday
                              ? "bg-white/10 font-semibold text-sky-300 ring-1 ring-white/25 hover:bg-white/15"
                              : inMonth
                                ? "text-zinc-200 hover:bg-white/10"
                                : "text-zinc-500/75 hover:bg-white/[0.06]"
                        }`}
                      >
                        <span className="text-[11px] leading-none tabular-nums">
                          {day.getDate()}
                        </span>

                        <div className="mt-1 flex h-1 items-center gap-0.5">
                          {dotCount > 0 &&
                            dayEvts.slice(0, 3).map((evt, idx) => (
                              <span
                                key={`${key}-dot-${idx}`}
                                className="h-1 w-1 rounded-full"
                                style={{
                                  backgroundColor:
                                    evt.calendar_color ?? DEFAULT_EVENT_COLOR,
                                  opacity: inMonth ? 1 : 0.5,
                                }}
                              />
                            ))}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Right: Selected Day Events */}
              <div className="flex min-w-0 flex-col border-l border-white/10 pl-3.5">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-xs font-semibold tracking-wide text-white">
                      {selectedDayTitle}
                    </span>
                    {selectedIsToday && (
                      <span className="shrink-0 rounded-full bg-sky-400/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-300">
                        Today
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-medium tabular-nums ${tokens.subSurface} ${tokens.mutedText}`}
                    >
                      {selectedDayEvents.length}{" "}
                      {selectedDayEvents.length === 1 ? "event" : "events"}
                    </span>
                    <button
                      type="button"
                      onClick={() => void loadViewedMonth()}
                      disabled={isLoadingMonth}
                      aria-label="Refresh calendar events"
                      className={`flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border transition-colors hover:border-white/25 hover:bg-white/10 ${tokens.subSurface} ${tokens.mutedText}`}
                    >
                      <RefreshCw
                        className={`h-3 w-3 ${isLoadingMonth ? "animate-spin text-white" : ""}`}
                      />
                    </button>
                  </div>
                </div>

                {monthError && (
                  <div
                    className={`mb-2 rounded-2xl border px-3 py-2 text-[11px] text-rose-300 ${tokens.subSurface}`}
                  >
                    {monthError}
                  </div>
                )}

                <div className="bento-scroll flex max-h-[252px] flex-1 flex-col gap-1.5 overflow-y-auto pr-0.5">
                  {isLoadingMonth && selectedDayEvents.length === 0 ? (
                    <div
                      className={`flex flex-1 items-center justify-center rounded-2xl border px-3 py-8 text-center text-xs ${tokens.subSurface} ${tokens.mutedText}`}
                    >
                      Loading events...
                    </div>
                  ) : selectedDayEvents.length === 0 ? (
                    <div
                      className={`flex flex-1 items-center justify-center rounded-2xl border px-3 py-8 text-center text-xs ${tokens.subSurface} ${tokens.mutedText}`}
                    >
                      No events scheduled for this day.
                    </div>
                  ) : (
                    selectedDayEvents.map((event, evtIdx) => {
                      const timeRange = formatEventTimeRange(
                        event,
                        use24HourClock,
                      );
                      const { endMs } = getEventBoundsMs(event);
                      const isUpcomingToday =
                        selectedIsToday &&
                        (Number.isNaN(endMs) || endMs > nowMs);
                      const countdown = isUpcomingToday
                        ? formatRelativeCountdown(event, nowMs)
                        : "";
                      const eventColor =
                        event.calendar_color ?? DEFAULT_EVENT_COLOR;

                      return (
                        <div
                          key={`${toLocalDayKey(selectedDate)}-${event.calendar_name ?? "cal"}-${event.id}-${evtIdx}`}
                          className={`group flex items-start justify-between gap-2 rounded-2xl border px-3 py-2.5 transition-colors hover:bg-white/[0.06] ${tokens.subSurface}`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span
                                className="h-3 w-1 shrink-0 rounded-full"
                                style={{ backgroundColor: eventColor }}
                              />
                              <span className="truncate text-xs font-medium text-white">
                                {event.summary}
                              </span>
                            </div>

                            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-2.5">
                              <span
                                className={`text-[11px] tabular-nums ${tokens.secondaryText}`}
                              >
                                {timeRange}
                              </span>
                              {countdown && (
                                <span className="rounded-full bg-sky-400/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-300">
                                  {countdown}
                                </span>
                              )}
                              {event.calendar_name && (
                                <span
                                  className={`inline-flex max-w-[110px] items-center gap-1 truncate rounded-full bg-white/[0.07] px-1.5 py-0.5 text-[10px] ${tokens.mutedText}`}
                                  title={event.calendar_name}
                                >
                                  <span
                                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                                    style={{ backgroundColor: eventColor }}
                                  />
                                  <span className="truncate">
                                    {event.calendar_name}
                                  </span>
                                </span>
                              )}
                            </div>

                            {event.location && (
                              <div
                                className={`mt-1 flex items-center gap-1 pl-2.5 text-[11px] ${tokens.mutedText}`}
                              >
                                <MapPin className="h-3 w-3 shrink-0 text-sky-300/80" />
                                <span className="truncate">
                                  {event.location}
                                </span>
                              </div>
                            )}
                          </div>

                          {event.html_link && (
                            <a
                              href={event.html_link}
                              target="_blank"
                              rel="noreferrer"
                              aria-label={`Open ${event.summary} in Google Calendar`}
                              className={`mt-0.5 shrink-0 rounded-lg p-1 transition-colors hover:bg-white/10 hover:text-white ${tokens.mutedText}`}
                            >
                              <ExternalLink className="h-3.5 w-3.5" />
                            </a>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
