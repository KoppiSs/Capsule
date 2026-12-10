import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion, Reorder, useDragControls } from "framer-motion";
import {
  Calendar,
  Check,
  Clock,
  CloudSun,
  Disc3,
  GripVertical,
  Link2,
  ListTodo,
  Loader2,
  LogOut,
  MapPin,
  Monitor,
  Moon,
  Newspaper,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useClampedPopoverOffset } from "../../hooks/useClampedPopoverOffset";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import {
  fetchGoogleCalendars,
  getAutostartEnabled,
  googleAuthStatus,
  googleSignIn,
  googleSignOut,
  isTauriRuntime,
  listMonitors,
  setAutostartEnabled as setSystemAutostartEnabled,
} from "../../services/tauriBridge";
import { searchCities } from "../../services/weatherApi";
import {
  DEFAULT_WIDGET_ORDER,
  type CalendarSourceMode,
  type DockMode,
  type GoogleCalendarInfo,
  type IcsFeedConfig,
  type MonitorInfo,
  type TemperatureUnit,
  type VisibleWidgets,
  type VisualStyle,
  type WeatherLocation,
  type WidgetId,
  type WidgetSettings,
  type WindSpeedUnit,
} from "../../types/dashboard";
import { BENTO_SPRING, BentoPill, useBentoTheme } from "./BentoPill";

const DEFAULT_GOOGLE_CLIENT_ID =
  (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined) ?? "";

const CALENDAR_SOURCES: { id: CalendarSourceMode; label: string }[] = [
  { id: "oauth", label: "Google Account (OAuth)" },
  { id: "ics", label: "Calendar URL (.ics)" },
];

const FEED_COLOR_PALETTE = [
  "#38bdf8",
  "#34d399",
  "#a78bfa",
  "#f472b6",
  "#fbbf24",
  "#fb7185",
] as const;

interface SettingsPopoverProps {
  isOpen: boolean;
  onToggle: () => void;
  settings: WidgetSettings;
  visibleWidgets: VisibleWidgets;
  widgetOrder: WidgetId[];
  onToggleWidgetVisibility: (id: WidgetId) => void;
  onReorderWidgets: (nextOrder: WidgetId[]) => void;
  onResetWidgetOrder: () => void;
  weatherLocation: WeatherLocation;
  calendarSource: CalendarSourceMode;
  onChangeCalendarSource: (mode: CalendarSourceMode) => void;
  googleCalendarIds: string[] | null;
  onChangeGoogleCalendarIds: (ids: string[]) => void;
  icsFeeds: IcsFeedConfig[];
  onChangeIcsFeeds: (feeds: IcsFeedConfig[]) => void;
  isGoogleConnected: boolean;
  onGoogleAuthChange: (connected: boolean) => void;
  onChangeDockMode: (mode: DockMode) => void;
  onChangeMonitorId: (monitorId: string) => void;
  onChangeVisualStyle: (style: VisualStyle) => void;
  onToggleClockFormat: () => void;
  onToggleNewsUnreadCount: () => void;
  onChangeTemperatureUnit: (unit: TemperatureUnit) => void;
  onChangeWindSpeedUnit: (unit: WindSpeedUnit) => void;
  onChangeWeatherLocation: (location: WeatherLocation) => void;
}

const WIDGET_META: Record<WidgetId, { label: string; icon: typeof Clock }> = {
  clock: { label: "Clock", icon: Clock },
  calendar: { label: "Calendar", icon: Calendar },
  media: { label: "Media", icon: Disc3 },
  weather: { label: "Weather", icon: CloudSun },
  todo: { label: "To-Do", icon: ListTodo },
  news: { label: "News", icon: Newspaper },
};

interface WidgetReorderRowProps {
  id: WidgetId;
  visible: boolean;
  onToggleVisibility: () => void;
}

function WidgetReorderRow({
  id,
  visible,
  onToggleVisibility,
}: WidgetReorderRowProps) {
  const { tokens } = useBentoTheme();
  const dragControls = useDragControls();
  const [isDragging, setIsDragging] = useState(false);
  const { label, icon: Icon } = WIDGET_META[id];

  return (
    <Reorder.Item
      value={id}
      dragListener={false}
      dragControls={dragControls}
      transition={BENTO_SPRING}
      onDragStart={() => setIsDragging(true)}
      onDragEnd={() => setIsDragging(false)}
      className={`group relative flex items-center justify-between gap-2 rounded-xl px-1.5 py-1.5 transition-colors ${
        isDragging
          ? "z-20 bg-white/15 shadow-lg ring-1 ring-white/25"
          : "hover:bg-white/[0.06]"
      }`}
    >
      <div
        onPointerDown={(e) => dragControls.start(e)}
        className="flex min-w-0 flex-1 cursor-grab touch-none items-center gap-2 select-none active:cursor-grabbing"
      >
        <GripVertical
          aria-hidden="true"
          className={`h-3.5 w-3.5 shrink-0 transition-colors ${
            isDragging
              ? "text-white/80"
              : "text-white/30 group-hover:text-white/60"
          }`}
        />
        <Icon
          aria-hidden="true"
          className={`h-3.5 w-3.5 shrink-0 ${
            visible ? "text-sky-300" : tokens.mutedText
          }`}
        />
        <span
          className={`truncate text-xs font-medium ${
            visible ? tokens.secondaryText : tokens.mutedText
          }`}
        >
          {label}
        </span>
      </div>

      <div
        onPointerDown={(e) => e.stopPropagation()}
        className="flex shrink-0 items-center"
      >
        <ToggleSwitch
          checked={visible}
          ariaLabel={`Toggle ${label} widget`}
          onToggle={onToggleVisibility}
          size="sm"
        />
      </div>
    </Reorder.Item>
  );
}

interface ToggleSwitchProps {
  checked: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onToggle: () => void;
  size?: "md" | "sm";
}

function ToggleSwitch({
  checked,
  disabled = false,
  ariaLabel,
  onToggle,
  size = "md",
}: ToggleSwitchProps) {
  const trackSize = size === "sm" ? "h-4 w-7" : "h-5 w-9";
  const thumbSize = size === "sm" ? "h-3 w-3" : "h-4 w-4";
  const thumbPos =
    size === "sm"
      ? checked
        ? "left-3.5"
        : "left-0.5"
      : checked
        ? "left-4.5"
        : "left-0.5";

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={onToggle}
      className={`relative ${trackSize} shrink-0 cursor-pointer rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
        checked ? "bg-sky-500/80" : "bg-white/20"
      }`}
    >
      <motion.span
        layout
        transition={BENTO_SPRING}
        className={`absolute top-0.5 ${thumbSize} rounded-full bg-white shadow ${thumbPos}`}
      />
    </button>
  );
}

const DOCK_MODES: { id: DockMode; shortLabel: string }[] = [
  { id: "desktop-pinned", shortLabel: "PINNED" },
  { id: "always-on-top", shortLabel: "ON TOP" },
];

const VISUAL_STYLES: { id: VisualStyle; label: string; icon: typeof Moon }[] = [
  { id: "dark", label: "Dark", icon: Moon },
  { id: "clear-glass", label: "Clear Glass", icon: Sparkles },
];

const TEMPERATURE_UNITS: { id: TemperatureUnit; label: string }[] = [
  { id: "celsius", label: "Celsius" },
  { id: "fahrenheit", label: "Fahrenheit" },
];

const WIND_SPEED_UNITS: { id: WindSpeedUnit; label: string }[] = [
  { id: "kmh", label: "km/h" },
  { id: "mph", label: "mph" },
];

export function SettingsPopover({
  isOpen,
  onToggle,
  settings,
  visibleWidgets,
  widgetOrder,
  onToggleWidgetVisibility,
  onReorderWidgets,
  onResetWidgetOrder,
  weatherLocation,
  calendarSource,
  onChangeCalendarSource,
  googleCalendarIds,
  onChangeGoogleCalendarIds,
  icsFeeds,
  onChangeIcsFeeds,
  isGoogleConnected,
  onGoogleAuthChange,
  onChangeDockMode,
  onChangeMonitorId,
  onChangeVisualStyle,
  onToggleClockFormat,
  onToggleNewsUnreadCount,
  onChangeTemperatureUnit,
  onChangeWindSpeedUnit,
  onChangeWeatherLocation,
}: SettingsPopoverProps) {
  const { visualStyle, tokens } = useBentoTheme();
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const popoverShiftX = useClampedPopoverOffset({
    isOpen,
    anchorRef,
    popoverRef,
    align: "right",
  });
  const isAlwaysOnTop = settings.dockMode === "always-on-top";
  const [cityQuery, setCityQuery] = useState("");
  const [cityResults, setCityResults] = useState<WeatherLocation[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState(false);
  const [googleClientId, setGoogleClientId] = useLocalStorage<string>(
    "desktop-widget:google-client-id",
    DEFAULT_GOOGLE_CLIENT_ID,
  );
  const [googleClientSecret, setGoogleClientSecret] = useLocalStorage<string>(
    "desktop-widget:google-client-secret",
    "",
  );
  const [isAuthenticating, setIsAuthenticating] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [googleCalendars, setGoogleCalendars] = useState<GoogleCalendarInfo[]>([]);
  const [isLoadingCalendars, setIsLoadingCalendars] = useState(false);
  const [calendarListError, setCalendarListError] = useState<string | null>(null);

  const [newFeedName, setNewFeedName] = useState("");
  const [newFeedUrl, setNewFeedUrl] = useState("");
  const [newFeedColor, setNewFeedColor] = useState<string>(FEED_COLOR_PALETTE[0]);
  const [icsError, setIcsError] = useState<string | null>(null);
  const [autostartEnabled, setAutostartEnabled] = useState(false);
  const [isUpdatingAutostart, setIsUpdatingAutostart] = useState(false);
  const [autostartError, setAutostartError] = useState<string | null>(null);
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  const [isLoadingMonitors, setIsLoadingMonitors] = useState(false);
  const [monitorsError, setMonitorsError] = useState<string | null>(null);

  const loadMonitors = useCallback(async () => {
    if (!isTauriRuntime()) {
      return;
    }
    setIsLoadingMonitors(true);
    setMonitorsError(null);
    try {
      const list = await listMonitors();
      setMonitors(list);
    } catch {
      setMonitorsError("Unable to detect connected monitors.");
    } finally {
      setIsLoadingMonitors(false);
    }
  }, []);

  const loadGoogleCalendarList = async () => {
    if (!isTauriRuntime()) {
      return;
    }
    setIsLoadingCalendars(true);
    setCalendarListError(null);
    try {
      const list = await fetchGoogleCalendars();
      setGoogleCalendars(list);
      if (googleCalendarIds === null && list.length > 0) {
        const defaults = list
          .filter((cal) => cal.selected || cal.primary)
          .map((cal) => cal.id);
        onChangeGoogleCalendarIds(
          defaults.length > 0 ? defaults : [list[0].id],
        );
      }
    } catch (err: unknown) {
      setCalendarListError(
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "Failed to load Google calendars.",
      );
    } finally {
      setIsLoadingCalendars(false);
    }
  };

  useEffect(() => {
    if (!isOpen) {
      setCityQuery("");
      setCityResults([]);
      setIsSearching(false);
      setSearchError(null);
      setHasSearched(false);
      setAuthError(null);
      setIcsError(null);
      setCalendarListError(null);
      return;
    }

    if (isTauriRuntime()) {
      void googleAuthStatus()
        .then((connected) => {
          onGoogleAuthChange(connected);
          if (connected && calendarSource === "oauth") {
            void loadGoogleCalendarList();
          }
        })
        .catch(() => {
          // Keep existing connection status if backend query fails.
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, calendarSource]);

  useEffect(() => {
    if (!isOpen) {
      setAutostartError(null);
      setMonitorsError(null);
      return;
    }
    if (!isTauriRuntime()) {
      return;
    }

    void loadMonitors();

    let cancelled = false;
    setIsUpdatingAutostart(true);
    setAutostartError(null);

    void getAutostartEnabled()
      .then((enabled) => {
        if (!cancelled) {
          setAutostartEnabled(enabled);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setAutostartError("Unable to read Windows startup status.");
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsUpdatingAutostart(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  useEffect(() => {
    const trimmed = cityQuery.trim();
    if (trimmed.length < 2) {
      setCityResults([]);
      setIsSearching(false);
      setSearchError(null);
      setHasSearched(false);
      return;
    }

    const controller = new AbortController();
    setIsSearching(true);
    setSearchError(null);

    const timer = window.setTimeout(() => {
      void searchCities(trimmed, controller.signal)
        .then((results) => {
          setCityResults(results);
          setHasSearched(true);
          setIsSearching(false);
        })
        .catch((err: unknown) => {
          if (err instanceof DOMException && err.name === "AbortError") {
            return;
          }
          setCityResults([]);
          setSearchError("Unable to search cities");
          setHasSearched(true);
          setIsSearching(false);
        });
    }, 280);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [cityQuery]);

  const handleSelectCity = (city: WeatherLocation) => {
    onChangeWeatherLocation(city);
    setCityQuery("");
    setCityResults([]);
    setSearchError(null);
    setHasSearched(false);
  };

  const handleToggleAutostart = async () => {
    if (isUpdatingAutostart) {
      return;
    }
    if (!isTauriRuntime()) {
      setAutostartEnabled((prev) => !prev);
      return;
    }

    const nextEnabled = !autostartEnabled;
    setIsUpdatingAutostart(true);
    setAutostartError(null);
    try {
      const verified = await setSystemAutostartEnabled(nextEnabled);
      setAutostartEnabled(verified);
    } catch (err: unknown) {
      setAutostartError(
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "Failed to update Windows startup setting.",
      );
    } finally {
      setIsUpdatingAutostart(false);
    }
  };

  const effectiveClientId = googleClientId.trim() || DEFAULT_GOOGLE_CLIENT_ID;

  const handleGoogleSignIn = async () => {
    if (!effectiveClientId) {
      setAuthError("Enter your Google OAuth Client ID first.");
      return;
    }
    setIsAuthenticating(true);
    setAuthError(null);
    try {
      await googleSignIn(effectiveClientId, googleClientSecret);
      const connected = await googleAuthStatus();
      onGoogleAuthChange(connected);
      if (connected) {
        await loadGoogleCalendarList();
      }
    } catch (err: unknown) {
      setAuthError(
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "Google sign-in failed.",
      );
    } finally {
      setIsAuthenticating(false);
    }
  };

  const handleGoogleSignOut = async () => {
    setIsAuthenticating(true);
    setAuthError(null);
    try {
      await googleSignOut();
      const connected = await googleAuthStatus();
      onGoogleAuthChange(connected);
      setGoogleCalendars([]);
    } catch (err: unknown) {
      setAuthError(
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "Failed to disconnect Google Calendar.",
      );
    } finally {
      setIsAuthenticating(false);
    }
  };

  const handleToggleGoogleCalendar = (calendarId: string) => {
    const current =
      googleCalendarIds ??
      googleCalendars
        .filter((c) => c.selected || c.primary)
        .map((c) => c.id);
    const exists = current.includes(calendarId);
    const next = exists
      ? current.filter((id) => id !== calendarId)
      : [...current, calendarId];
    onChangeGoogleCalendarIds(next);
  };

  const handleAddIcsFeed = () => {
    const trimmedUrl = newFeedUrl.trim();
    if (!trimmedUrl) {
      setIcsError("Enter an https:// or webcal:// .ics feed URL.");
      return;
    }
    if (!trimmedUrl.startsWith("https://") && !trimmedUrl.startsWith("webcal://")) {
      setIcsError("Calendar .ics URL must start with https:// or webcal://");
      return;
    }

    const name = newFeedName.trim() || `Calendar ${icsFeeds.length + 1}`;
    const nextFeed: IcsFeedConfig = {
      id: `ics-${Date.now()}`,
      name,
      url: trimmedUrl,
      color: newFeedColor,
      enabled: true,
    };
    const nextFeeds = [...icsFeeds, nextFeed];
    onChangeIcsFeeds(nextFeeds);
    setNewFeedName("");
    setNewFeedUrl("");
    setNewFeedColor(
      FEED_COLOR_PALETTE[nextFeeds.length % FEED_COLOR_PALETTE.length],
    );
    setIcsError(null);
  };

  const handleToggleIcsFeed = (id: string) => {
    onChangeIcsFeeds(
      icsFeeds.map((feed) =>
        feed.id === id ? { ...feed, enabled: !feed.enabled } : feed,
      ),
    );
  };

  const handleChangeIcsFeedColor = (id: string, color: string) => {
    onChangeIcsFeeds(
      icsFeeds.map((feed) => (feed.id === id ? { ...feed, color } : feed)),
    );
  };

  const handleRemoveIcsFeed = (id: string) => {
    onChangeIcsFeeds(icsFeeds.filter((feed) => feed.id !== id));
  };

  const enabledGoogleSet = new Set(
    googleCalendarIds ??
      googleCalendars
        .filter((c) => c.selected || c.primary)
        .map((c) => c.id),
  );
  const enabledIcsCount = icsFeeds.filter(
    (f) => f.enabled && f.url.trim().length > 0,
  ).length;

  const activeLocationLabel = weatherLocation.countryCode
    ? `${weatherLocation.name}, ${weatherLocation.countryCode}`
    : weatherLocation.country
      ? `${weatherLocation.name}, ${weatherLocation.country}`
      : weatherLocation.name;

  const selectedMonitorId = settings.monitorId || "primary";
  const matchedMonitor = monitors.find((m) => m.id === selectedMonitorId);
  const isSelectedDisconnected =
    selectedMonitorId !== "primary" &&
    monitors.length > 0 &&
    !isLoadingMonitors &&
    !matchedMonitor;
  const activeMonitorLabel =
    selectedMonitorId === "primary"
      ? "Primary (Auto)"
      : matchedMonitor
        ? matchedMonitor.name
        : "Disconnected";

  return (
    <div ref={anchorRef} className={`relative shrink-0 ${isOpen ? "z-50" : "z-30"}`}>
      <BentoPill
        className={`gap-2 px-2.5 ${isOpen ? tokens.nestedCapsuleActive : ""}`}
      >
        <div
          role="group"
          aria-label="Window dock mode"
          className={`flex items-center rounded-full border p-0.5 ${tokens.subSurface}`}
        >
          {DOCK_MODES.map(({ id, shortLabel }) => {
            const active = settings.dockMode === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => onChangeDockMode(id)}
                className={`relative cursor-pointer rounded-full px-2.5 py-1 text-[10px] font-semibold tracking-wider uppercase transition-colors ${
                  active ? "text-white" : `${tokens.mutedText} hover:text-white`
                }`}
              >
                {active && (
                  <motion.span
                    layoutId="inline-dock-mode-pill"
                    transition={BENTO_SPRING}
                    className={`absolute inset-0 rounded-full shadow-[inset_0_1px_0_rgba(255,255,255,0.24)] ${
                      id === "always-on-top"
                        ? "bg-sky-500/35 ring-1 ring-sky-400/45"
                        : "bg-white/20"
                    }`}
                  />
                )}
                <span className="relative z-10">{shortLabel}</span>
              </button>
            );
          })}
        </div>

        <motion.button
          type="button"
          whileTap={{ scale: 0.94 }}
          transition={BENTO_SPRING}
          onClick={onToggle}
          aria-expanded={isOpen}
          aria-label="Open widget settings"
          className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border text-zinc-200 transition-colors hover:border-white/30 hover:bg-white/15 ${
            isOpen ? "border-white/35 bg-white/20 text-white" : tokens.subSurface
          }`}
        >
          <Settings
            className={`h-3.5 w-3.5 transition-transform duration-300 ${
              isOpen ? "rotate-45 text-white" : tokens.secondaryText
            }`}
          />
        </motion.button>
      </BentoPill>

      <AnimatePresence>
        {isOpen && (
          <motion.div
            ref={popoverRef}
            initial={{ opacity: 0, y: -10, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.96 }}
            transition={BENTO_SPRING}
            style={{ right: `${-popoverShiftX}px` }}
            className={`${tokens.popover} pointer-events-auto absolute top-[calc(100%+14px)] z-50 flex max-h-[420px] w-80 max-w-[calc(100vw-24px)] flex-col overflow-hidden p-4 text-zinc-100`}
          >
            <div className="mb-3 flex shrink-0 items-center justify-between">
              <span className="text-xs font-semibold tracking-wide text-white">
                Capsule Settings
              </span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  isAlwaysOnTop
                    ? "bg-sky-400/20 text-sky-200"
                    : "bg-white/15 text-white/90"
                }`}
              >
                {isAlwaysOnTop ? "Always on Top" : "Desktop Pinned"}
              </span>
            </div>

            <div className="bento-scroll min-h-0 flex-1 overflow-y-auto pr-1">

            <p
              className={`mb-3 rounded-2xl border px-3 py-2 text-[11px] leading-relaxed ${tokens.subSurface} ${tokens.mutedText}`}
            >
              {isAlwaysOnTop
                ? "Floating above active windows (Left Ctrl+Alt to toggle)."
                : "Pinned to desktop behind normal windows (Left Ctrl+Alt to toggle)."}
            </p>

            <div className="mb-3 border-t border-white/15 pt-3">
              <span
                className={`mb-1.5 block text-[11px] font-medium ${tokens.mutedText}`}
              >
                Appearance
              </span>
              <div
                role="group"
                aria-label="Widget appearance style"
                className={`grid grid-cols-2 gap-1 rounded-2xl border p-1 ${tokens.subSurface}`}
              >
                {VISUAL_STYLES.map(({ id, label, icon: Icon }) => {
                  const active = visualStyle === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => onChangeVisualStyle(id)}
                      className={`relative flex cursor-pointer items-center justify-center gap-1.5 rounded-xl px-2 py-1.5 text-[11px] font-medium transition-colors ${
                        active
                          ? "text-white"
                          : `${tokens.mutedText} hover:text-white`
                      }`}
                    >
                      {active && (
                        <motion.span
                          layoutId="visual-style-active-pill"
                          transition={BENTO_SPRING}
                          className="absolute inset-0 rounded-xl bg-white/20 shadow-[inset_0_1px_0_rgba(255,255,255,0.25)]"
                        />
                      )}
                      <Icon className="relative z-10 h-3 w-3" />
                      <span className="relative z-10">{label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="mb-3 flex items-center justify-between border-t border-white/15 pt-3">
              <span className={`text-xs font-medium ${tokens.secondaryText}`}>
                24-Hour Clock
              </span>
              <ToggleSwitch
                checked={settings.use24HourClock}
                ariaLabel="24-Hour Clock"
                onToggle={onToggleClockFormat}
              />
            </div>

            <div className="mb-3 border-t border-white/15 pt-3">
              <div className="flex items-center justify-between">
                <span className={`text-xs font-medium ${tokens.secondaryText}`}>
                  Startup on Boot
                </span>
                <ToggleSwitch
                  checked={autostartEnabled}
                  disabled={isUpdatingAutostart}
                  ariaLabel="Startup on Boot"
                  onToggle={() => void handleToggleAutostart()}
                />
              </div>
              {autostartError && (
                <p className="mt-1.5 text-[11px] leading-snug text-rose-300">
                  {autostartError}
                </p>
              )}
            </div>

            <div className="mb-3 flex items-center justify-between border-t border-white/15 pt-3">
              <span className={`text-xs font-medium ${tokens.secondaryText}`}>
                News Unread Count
              </span>
              <ToggleSwitch
                checked={settings.showNewsUnreadCount}
                ariaLabel="Show unread news count badge"
                onToggle={onToggleNewsUnreadCount}
              />
            </div>

            <div className="mb-3 border-t border-white/15 pt-3">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className={`text-[11px] font-medium ${tokens.mutedText}`}>
                  Display Monitor
                </span>
                <div className="flex items-center gap-1.5">
                  <span className="inline-flex max-w-[130px] items-center gap-1 truncate rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-medium text-zinc-100">
                    <Monitor className="h-2.5 w-2.5 shrink-0 text-sky-300" />
                    <span className="truncate">{activeMonitorLabel}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void loadMonitors()}
                    disabled={isLoadingMonitors}
                    aria-label="Refresh connected monitors"
                    className={`flex h-5 w-5 cursor-pointer items-center justify-center rounded-full border transition-colors hover:border-white/25 hover:bg-white/10 ${tokens.subSurface} ${tokens.mutedText}`}
                  >
                    <RefreshCw
                      className={`h-2.5 w-2.5 ${isLoadingMonitors ? "animate-spin text-white" : ""}`}
                    />
                  </button>
                </div>
              </div>

              <div
                role="radiogroup"
                aria-label="Display monitor"
                className={`flex flex-col gap-1 rounded-2xl border p-1 ${tokens.subSurface}`}
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={selectedMonitorId === "primary"}
                  onClick={() => onChangeMonitorId("primary")}
                  className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition-colors hover:bg-white/10 ${
                    selectedMonitorId === "primary"
                      ? "bg-white/15 text-white"
                      : "text-zinc-200"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[11px] font-medium">
                      Primary (Auto)
                    </div>
                    <div className={`truncate text-[9px] ${tokens.mutedText}`}>
                      Follows OS primary display
                    </div>
                  </div>
                  {selectedMonitorId === "primary" && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-sky-300" />
                  )}
                </button>

                {isSelectedDisconnected && (
                  <div className="flex items-center justify-between gap-2 rounded-xl bg-amber-500/10 px-2.5 py-1.5 text-left text-amber-200">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[11px] font-medium">
                        Saved Monitor (Disconnected)
                      </div>
                      <div className="truncate text-[9px] text-amber-200/75">
                        Showing on primary until reconnected
                      </div>
                    </div>
                    <Check className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                  </div>
                )}

                {monitors.map((mon) => {
                  const isSelected = selectedMonitorId === mon.id;
                  const scalePercent = Math.round(mon.scaleFactor * 100);
                  const metaParts = [`${mon.width}×${mon.height}`];
                  if (scalePercent !== 100) {
                    metaParts.push(`${scalePercent}%`);
                  }
                  if (monitors.length > 1) {
                    metaParts.push(`(${mon.x}, ${mon.y})`);
                  }
                  const meta = metaParts.join(" · ");

                  return (
                    <button
                      key={mon.id}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      onClick={() => onChangeMonitorId(mon.id)}
                      className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition-colors hover:bg-white/10 ${
                        isSelected ? "bg-white/15 text-white" : "text-zinc-200"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[11px] font-medium">
                            {mon.name}
                          </span>
                          {mon.isPrimary && (
                            <span className="shrink-0 rounded-full bg-white/10 px-1.5 py-0.5 text-[9px] text-zinc-300">
                              Primary
                            </span>
                          )}
                        </div>
                        <div className={`truncate text-[9px] ${tokens.mutedText}`}>
                          {meta}
                        </div>
                      </div>
                      {isSelected && (
                        <Check className="h-3.5 w-3.5 shrink-0 text-sky-300" />
                      )}
                    </button>
                  );
                })}
              </div>

              {monitorsError && (
                <p className="mt-1.5 text-[11px] leading-snug text-rose-300">
                  {monitorsError}
                </p>
              )}
            </div>

            <div className="mb-3 border-t border-white/15 pt-3">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className={`text-[11px] font-medium ${tokens.mutedText}`}>
                  Widgets &amp; Order
                </span>
                <button
                  type="button"
                  onClick={onResetWidgetOrder}
                  disabled={
                    widgetOrder.length === DEFAULT_WIDGET_ORDER.length &&
                    widgetOrder.every((id, idx) => id === DEFAULT_WIDGET_ORDER[idx])
                  }
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors disabled:cursor-default disabled:opacity-40 ${tokens.subSurface} ${tokens.mutedText} hover:border-white/25 hover:bg-white/10 hover:text-white disabled:hover:border-white/15 disabled:hover:bg-transparent disabled:hover:text-inherit`}
                >
                  <RotateCcw className="h-2.5 w-2.5" />
                  <span>Reset Order</span>
                </button>
              </div>
              <Reorder.Group
                axis="y"
                values={widgetOrder}
                onReorder={onReorderWidgets}
                className={`flex flex-col gap-0.5 rounded-2xl border p-1.5 ${tokens.subSurface}`}
              >
                {widgetOrder.map((id) => (
                  <WidgetReorderRow
                    key={id}
                    id={id}
                    visible={visibleWidgets[id]}
                    onToggleVisibility={() => onToggleWidgetVisibility(id)}
                  />
                ))}
              </Reorder.Group>
            </div>

            <div className="mb-3 flex items-center justify-between border-t border-white/15 pt-3">
              <span className={`text-xs font-medium ${tokens.secondaryText}`}>
                Temperature
              </span>
              <div
                role="group"
                aria-label="Temperature unit"
                className={`grid grid-cols-2 gap-0.5 rounded-full border p-0.5 ${tokens.subSurface}`}
              >
                {TEMPERATURE_UNITS.map(({ id, label }) => {
                  const active = settings.temperatureUnit === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onChangeTemperatureUnit(id)}
                      className={`relative cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                        active
                          ? "text-white"
                          : `${tokens.mutedText} hover:text-white`
                      }`}
                    >
                      {active && (
                        <motion.span
                          layoutId="temperature-unit-active-pill"
                          transition={BENTO_SPRING}
                          className="absolute inset-0 rounded-full bg-white/20 shadow-[inset_0_1px_0_rgba(255,255,255,0.25)]"
                        />
                      )}
                      <span className="relative z-10">{label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="mb-3 flex items-center justify-between border-t border-white/15 pt-3">
              <span className={`text-xs font-medium ${tokens.secondaryText}`}>
                Wind Speed
              </span>
              <div
                role="group"
                aria-label="Wind speed unit"
                className={`grid grid-cols-2 gap-0.5 rounded-full border p-0.5 ${tokens.subSurface}`}
              >
                {WIND_SPEED_UNITS.map(({ id, label }) => {
                  const active = settings.windSpeedUnit === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onChangeWindSpeedUnit(id)}
                      className={`relative cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                        active
                          ? "text-white"
                          : `${tokens.mutedText} hover:text-white`
                      }`}
                    >
                      {active && (
                        <motion.span
                          layoutId="wind-speed-unit-active-pill"
                          transition={BENTO_SPRING}
                          className="absolute inset-0 rounded-full bg-white/20 shadow-[inset_0_1px_0_rgba(255,255,255,0.25)]"
                        />
                      )}
                      <span className="relative z-10">{label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="border-t border-white/15 pt-3">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className={`text-[11px] font-medium ${tokens.mutedText}`}>
                  Weather Location
                </span>
                <span className="inline-flex max-w-[140px] items-center gap-1 truncate rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-medium text-zinc-100">
                  <MapPin className="h-2.5 w-2.5 shrink-0 text-sky-300" />
                  <span className="truncate">{activeLocationLabel}</span>
                </span>
              </div>

              <div className="relative">
                <Search
                  className={`pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 ${tokens.mutedText}`}
                />
                <input
                  type="text"
                  value={cityQuery}
                  onChange={(e) => setCityQuery(e.target.value)}
                  placeholder="Search city..."
                  aria-label="Search weather city"
                  className={`h-8 w-full rounded-xl border pr-7 pl-8 text-xs focus:outline-none ${tokens.input}`}
                />
                {isSearching ? (
                  <Loader2
                    className={`absolute top-1/2 right-2.5 h-3.5 w-3.5 -translate-y-1/2 animate-spin ${tokens.mutedText}`}
                  />
                ) : (
                  cityQuery.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setCityQuery("")}
                      aria-label="Clear city search"
                      className={`absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded-full p-0.5 hover:text-white ${tokens.mutedText}`}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )
                )}
              </div>

              {(cityResults.length > 0 || searchError || (hasSearched && !isSearching)) && (
                <div
                  className={`mt-1.5 overflow-hidden rounded-2xl border p-1.5 ${tokens.subSurface}`}
                >
                  <div className="bento-scroll max-h-28 overflow-y-auto pr-0.5">
                  {searchError ? (
                    <p className="px-2 py-1.5 text-[11px] text-rose-300">
                      {searchError}
                    </p>
                  ) : cityResults.length === 0 ? (
                    <p className={`px-2 py-1.5 text-[11px] ${tokens.mutedText}`}>
                      No cities found.
                    </p>
                  ) : (
                    cityResults.map((city) => {
                      const subtitle = [city.admin1, city.country]
                        .filter(Boolean)
                        .join(", ");
                      const isSelected =
                        Math.abs(city.latitude - weatherLocation.latitude) < 0.01 &&
                        Math.abs(city.longitude - weatherLocation.longitude) < 0.01;
                      return (
                        <button
                          key={`${city.name}-${city.latitude}-${city.longitude}`}
                          type="button"
                          onClick={() => handleSelectCity(city)}
                          className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[11px] transition-colors hover:bg-white/10 ${
                            isSelected ? "bg-white/10 text-white" : "text-zinc-200"
                          }`}
                        >
                          <span className="truncate font-medium">
                            {city.name}
                          </span>
                          {subtitle && (
                            <span
                              className={`shrink-0 truncate text-[10px] ${tokens.mutedText}`}
                            >
                              {subtitle}
                            </span>
                          )}
                        </button>
                      );
                    })
                  )}
                  </div>
                </div>
              )}
            </div>

            <div className="mt-3 border-t border-white/15 pt-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className={`text-[11px] font-medium ${tokens.mutedText}`}>
                  Calendar Source
                </span>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    (calendarSource === "oauth" ? isGoogleConnected : enabledIcsCount > 0)
                      ? "bg-emerald-400/20 text-emerald-200"
                      : "bg-white/10 text-zinc-300"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      (calendarSource === "oauth" ? isGoogleConnected : enabledIcsCount > 0)
                        ? "bg-emerald-400"
                        : "bg-zinc-400"
                    }`}
                  />
                  {calendarSource === "oauth"
                    ? isGoogleConnected
                      ? `${enabledGoogleSet.size || 1} active`
                      : "Signed out"
                    : enabledIcsCount > 0
                      ? `${enabledIcsCount} ${enabledIcsCount === 1 ? "feed" : "feeds"}`
                      : "No feeds"}
                </span>
              </div>

              <div
                role="group"
                aria-label="Calendar connection mode"
                className={`mb-2.5 grid grid-cols-2 gap-1 rounded-2xl border p-1 ${tokens.subSurface}`}
              >
                {CALENDAR_SOURCES.map(({ id, label }) => {
                  const active = calendarSource === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => onChangeCalendarSource(id)}
                      className={`relative flex cursor-pointer items-center justify-center rounded-xl px-1.5 py-1.5 text-center text-[10px] leading-tight font-medium transition-colors ${
                        active
                          ? "text-white"
                          : `${tokens.mutedText} hover:text-white`
                      }`}
                    >
                      {active && (
                        <motion.span
                          layoutId="calendar-source-active-pill"
                          transition={BENTO_SPRING}
                          className="absolute inset-0 rounded-xl bg-white/20 shadow-[inset_0_1px_0_rgba(255,255,255,0.25)]"
                        />
                      )}
                      <span className="relative z-10">{label}</span>
                    </button>
                  );
                })}
              </div>

              {calendarSource === "oauth" ? (
                <>
                  {!isGoogleConnected ? (
                    <div className="flex flex-col gap-2">
                      <input
                        type="text"
                        value={googleClientId}
                        onChange={(e) => setGoogleClientId(e.target.value)}
                        placeholder={
                          DEFAULT_GOOGLE_CLIENT_ID
                            ? "Using default Client ID (override...)"
                            : "Google OAuth Client ID"
                        }
                        aria-label="Google OAuth Client ID"
                        className={`h-8 w-full rounded-xl border px-2.5 text-xs focus:outline-none ${tokens.input}`}
                      />
                      <input
                        type="password"
                        value={googleClientSecret}
                        onChange={(e) => setGoogleClientSecret(e.target.value)}
                        placeholder="Client Secret (optional)"
                        aria-label="Google OAuth Client Secret"
                        className={`h-8 w-full rounded-xl border px-2.5 text-xs focus:outline-none ${tokens.input}`}
                      />
                      <button
                        type="button"
                        onClick={() => void handleGoogleSignIn()}
                        disabled={isAuthenticating || !effectiveClientId}
                        className={`flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl border text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                          tokens.subSurface
                        } text-white hover:border-white/30 hover:bg-white/12`}
                      >
                        {isAuthenticating ? (
                          <>
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-300" />
                            <span>Waiting for browser...</span>
                          </>
                        ) : (
                          <>
                            <Calendar className="h-3.5 w-3.5 text-sky-300" />
                            <span>Sign in with Google</span>
                          </>
                        )}
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      <div className="flex items-center justify-between">
                        <span
                          className={`text-[10px] font-semibold tracking-wider uppercase ${tokens.mutedText}`}
                        >
                          Calendars
                        </span>
                        <button
                          type="button"
                          onClick={() => void loadGoogleCalendarList()}
                          disabled={isLoadingCalendars}
                          aria-label="Refresh Google calendar list"
                          className={`flex h-5 w-5 cursor-pointer items-center justify-center rounded-full border transition-colors hover:border-white/25 hover:bg-white/10 ${tokens.subSurface} ${tokens.mutedText}`}
                        >
                          <RefreshCw
                            className={`h-2.5 w-2.5 ${isLoadingCalendars ? "animate-spin text-white" : ""}`}
                          />
                        </button>
                      </div>

                      {calendarListError ? (
                        <p className="text-[11px] leading-snug text-rose-300">
                          {calendarListError}
                        </p>
                      ) : isLoadingCalendars && googleCalendars.length === 0 ? (
                        <div
                          className={`rounded-2xl border px-3 py-3 text-center text-[11px] ${tokens.subSurface} ${tokens.mutedText}`}
                        >
                          Loading calendars...
                        </div>
                      ) : googleCalendars.length > 0 ? (
                        <div
                          className={`overflow-hidden rounded-2xl border p-1.5 ${tokens.subSurface}`}
                        >
                          <div className="bento-scroll flex max-h-32 flex-col gap-1 overflow-y-auto pr-0.5">
                          {googleCalendars.map((cal) => {
                            const checked = enabledGoogleSet.has(cal.id);
                            return (
                              <button
                                key={cal.id}
                                type="button"
                                onClick={() => handleToggleGoogleCalendar(cal.id)}
                                className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-white/10"
                              >
                                <span
                                  className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border transition-colors ${
                                    checked
                                      ? "border-sky-400 bg-sky-500 text-white"
                                      : "border-white/30 bg-transparent"
                                  }`}
                                >
                                  {checked && <Check className="h-2.5 w-2.5" />}
                                </span>
                                <span
                                  className="h-2 w-2 shrink-0 rounded-full"
                                  style={{ backgroundColor: cal.background_color }}
                                />
                                <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-zinc-100">
                                  {cal.summary}
                                </span>
                                {cal.primary && (
                                  <span className="shrink-0 rounded-full bg-white/10 px-1.5 py-0.5 text-[9px] text-zinc-300">
                                    Primary
                                  </span>
                                )}
                              </button>
                            );
                          })}
                          </div>
                        </div>
                      ) : null}

                      <button
                        type="button"
                        onClick={() => void handleGoogleSignOut()}
                        disabled={isAuthenticating}
                        className={`flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl border text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${tokens.subSurface} text-zinc-200 hover:border-rose-400/40 hover:bg-rose-500/15 hover:text-rose-200`}
                      >
                        {isAuthenticating ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <LogOut className="h-3.5 w-3.5" />
                        )}
                        <span>Disconnect</span>
                      </button>
                    </div>
                  )}

                  {authError && (
                    <p className="mt-1.5 text-[11px] leading-snug text-rose-300">
                      {authError}
                    </p>
                  )}
                </>
              ) : (
                <div className="flex flex-col gap-2">
                  {icsFeeds.length > 0 && (
                    <div
                      className={`overflow-hidden rounded-2xl border p-1.5 ${tokens.subSurface}`}
                    >
                      <div className="bento-scroll flex max-h-32 flex-col gap-1 overflow-y-auto pr-0.5">
                      {icsFeeds.map((feed) => (
                        <div
                          key={feed.id}
                          className="group flex items-center gap-2 rounded-xl px-1.5 py-1.5 transition-colors hover:bg-white/[0.06]"
                        >
                          <button
                            type="button"
                            onClick={() => handleToggleIcsFeed(feed.id)}
                            aria-label={`Toggle ${feed.name}`}
                            className={`flex h-3.5 w-3.5 shrink-0 cursor-pointer items-center justify-center rounded border transition-colors ${
                              feed.enabled
                                ? "border-sky-400 bg-sky-500 text-white"
                                : "border-white/30 bg-transparent"
                            }`}
                          >
                            {feed.enabled && <Check className="h-2.5 w-2.5" />}
                          </button>

                          <label
                            title="Choose feed color"
                            className="relative h-3 w-3 shrink-0 cursor-pointer overflow-hidden rounded-full ring-1 ring-white/25"
                            style={{ backgroundColor: feed.color }}
                          >
                            <input
                              type="color"
                              value={feed.color}
                              onChange={(e) =>
                                handleChangeIcsFeedColor(feed.id, e.target.value)
                              }
                              aria-label={`Color for ${feed.name}`}
                              className="absolute inset-0 cursor-pointer opacity-0"
                            />
                          </label>

                          <div className="min-w-0 flex-1 leading-tight">
                            <div
                              className={`truncate text-[11px] font-medium ${
                                feed.enabled ? "text-white" : tokens.mutedText
                              }`}
                            >
                              {feed.name}
                            </div>
                            <div
                              className={`truncate text-[9px] ${tokens.mutedText}`}
                              title={feed.url}
                            >
                              {feed.url}
                            </div>
                          </div>

                          <button
                            type="button"
                            onClick={() => handleRemoveIcsFeed(feed.id)}
                            aria-label={`Remove ${feed.name}`}
                            className={`shrink-0 cursor-pointer rounded-md p-1 opacity-60 transition-opacity hover:text-rose-300 group-hover:opacity-100 ${tokens.mutedText}`}
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      ))}
                      </div>
                    </div>
                  )}

                  <div className="flex items-center gap-1.5">
                    <label
                      title="Pick new feed color"
                      className="relative h-7 w-7 shrink-0 cursor-pointer overflow-hidden rounded-xl border border-white/15"
                      style={{ backgroundColor: newFeedColor }}
                    >
                      <input
                        type="color"
                        value={newFeedColor}
                        onChange={(e) => setNewFeedColor(e.target.value)}
                        aria-label="New feed color"
                        className="absolute inset-0 cursor-pointer opacity-0"
                      />
                    </label>
                    <input
                      type="text"
                      value={newFeedName}
                      onChange={(e) => setNewFeedName(e.target.value)}
                      placeholder="Feed name (e.g. Work)"
                      aria-label="New .ics feed name"
                      className={`h-8 min-w-0 flex-1 rounded-xl border px-2.5 text-xs focus:outline-none ${tokens.input}`}
                    />
                  </div>

                  <div className="flex items-center gap-1.5">
                    <div className="relative min-w-0 flex-1">
                      <Link2
                        className={`pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 ${tokens.mutedText}`}
                      />
                      <input
                        type="url"
                        value={newFeedUrl}
                        onChange={(e) => {
                          setNewFeedUrl(e.target.value);
                          if (icsError) {
                            setIcsError(null);
                          }
                        }}
                        placeholder="https://calendar.google.com/calendar/ical/..."
                        aria-label="New .ics feed URL"
                        className={`h-8 w-full rounded-xl border pr-2 pl-8 text-xs focus:outline-none ${tokens.input}`}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={handleAddIcsFeed}
                      aria-label="Add .ics feed"
                      className="flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-xl bg-sky-500/80 px-2.5 text-xs font-medium text-white transition-colors hover:bg-sky-500"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>Add</span>
                    </button>
                  </div>

                  {icsError && (
                    <p className="text-[11px] leading-snug text-rose-300">
                      {icsError}
                    </p>
                  )}

                  <p className={`text-[10px] leading-relaxed ${tokens.mutedText}`}>
                    In Google Calendar, open{" "}
                    <span className={tokens.secondaryText}>
                      Settings → Integrate calendar
                    </span>{" "}
                    and copy your{" "}
                    <span className={tokens.secondaryText}>
                      Secret address in iCal format
                    </span>
                    .
                  </p>
                </div>
              )}
            </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
