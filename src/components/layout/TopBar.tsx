import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { motion } from "framer-motion";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useTauriEvents } from "../../hooks/useTauriEvents";
import {
  BAR_COLLAPSED_HEIGHT,
  BAR_EXPANDED_HEIGHT,
  BAR_MAX_WIDTH,
  HIDDEN_BAR_HEIGHT,
  HIDDEN_BAR_WIDTH,
  type InteractiveRect,
  fetchGoogleCalendars,
  getDockMode,
  getTargetMonitor,
  googleAuthStatus,
  isTauriRuntime,
  setDockMode,
  setInputFocusActive,
  setInteractiveRects,
  setTargetMonitor,
  syncBarWindowBounds,
} from "../../services/tauriBridge";
import { DEFAULT_WEATHER_LOCATION } from "../../services/weatherApi";
import {
  DEFAULT_WIDGET_ORDER,
  sanitizeWidgetOrder,
  type ActivePopover,
  type CalendarSourceMode,
  type DockMode,
  type IcsFeedConfig,
  type TemperatureUnit,
  type VisibleWidgets,
  type VisualStyle,
  type WeatherLocation,
  type WidgetId,
  type WidgetSettings,
  type WindSpeedUnit,
} from "../../types/dashboard";
import { CalendarWidget } from "../widgets/CalendarWidget";
import { ClockWidget } from "../widgets/ClockWidget";
import { MediaWidget } from "../widgets/MediaWidget";
import { NewsWidget } from "../widgets/NewsWidget";
import { TodoWidget } from "../widgets/TodoWidget";
import { WeatherWidget } from "../widgets/WeatherWidget";
import {
  BentoThemeProvider,
  useBentoTheme,
} from "./BentoPill";
import { SettingsPopover } from "./SettingsPopover";

const DEFAULT_SETTINGS: WidgetSettings = {
  dockMode: "desktop-pinned",
  use24HourClock: true,
  showNewsUnreadCount: true,
  temperatureUnit: "celsius",
  windSpeedUnit: "kmh",
  visualStyle: "dark",
  monitorId: "primary",
};

const DEFAULT_VISIBLE_WIDGETS: VisibleWidgets = {
  clock: true,
  calendar: true,
  media: true,
  weather: true,
  todo: true,
  news: true,
};

const INITIAL_WIDGET_ORDER: WidgetId[] = [...DEFAULT_WIDGET_ORDER];

const WINDOW_SIDE_MARGIN = 96;
const DEFAULT_DOCK_HEIGHT = 70;
const VERTICAL_SLIDE_TRANSITION = {
  duration: 0.22,
  ease: [0.22, 1, 0.36, 1],
} as const;

interface TopBarDockProps {
  dockRef: RefObject<HTMLElement | null>;
  isWrapped: boolean;
  activePopover: ActivePopover;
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
  onOpenPopover: (target: Exclude<ActivePopover, null>) => void;
  onTogglePopover: (target: Exclude<ActivePopover, null>) => void;
  onChangeDockMode: (mode: DockMode) => void;
  onChangeMonitorId: (monitorId: string) => void;
  onChangeVisualStyle: (style: VisualStyle) => void;
  onToggleClockFormat: () => void;
  onToggleNewsUnreadCount: () => void;
  onChangeTemperatureUnit: (unit: TemperatureUnit) => void;
  onChangeWindSpeedUnit: (unit: WindSpeedUnit) => void;
  onChangeWeatherLocation: (location: WeatherLocation) => void;
  onDockSizeChange: (width: number, height: number) => void;
}

function TopBarDock({
  dockRef,
  isWrapped,
  activePopover,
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
  onOpenPopover,
  onTogglePopover,
  onChangeDockMode,
  onChangeMonitorId,
  onChangeVisualStyle,
  onToggleClockFormat,
  onToggleNewsUnreadCount,
  onChangeTemperatureUnit,
  onChangeWindSpeedUnit,
  onChangeWeatherLocation,
  onDockSizeChange,
}: TopBarDockProps) {
  const { tokens } = useBentoTheme();

  useEffect(() => {
    const el = dockRef.current;
    if (!el) {
      return;
    }

    const updateSize = () => {
      // Use offsetWidth/offsetHeight instead of getBoundingClientRect so Framer Motion
      // hover/tap scale transforms never trigger spurious window resizes.
      const measuredWidth = el.offsetWidth;
      const measuredHeight = el.offsetHeight;
      if (measuredWidth >= 120 && measuredHeight >= 40) {
        onDockSizeChange(measuredWidth, measuredHeight);
      }
    };

    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);

    return () => observer.disconnect();
  }, [dockRef, onDockSizeChange, widgetOrder]);

  return (
    <div className="pointer-events-none flex w-full justify-center bg-transparent">
      <header
        ref={dockRef}
        className={`${tokens.outerDock} ${
          isWrapped ? "!rounded-[32px]" : ""
        } pointer-events-auto relative z-30 flex w-fit max-w-[calc(100vw-24px)] flex-wrap items-center justify-center gap-2.5 select-none`}
      >
        {widgetOrder.map((widgetId) => {
          switch (widgetId) {
            case "clock":
              return visibleWidgets.clock ? (
                <ClockWidget
                  key="clock"
                  isOpen={activePopover === "clock"}
                  onToggle={() => onTogglePopover("clock")}
                  use24HourClock={settings.use24HourClock}
                />
              ) : null;
            case "calendar":
              return visibleWidgets.calendar ? (
                <CalendarWidget
                  key="calendar"
                  isOpen={activePopover === "calendar"}
                  onToggle={() => onTogglePopover("calendar")}
                  onOpenSettings={() => onOpenPopover("settings")}
                  calendarSource={calendarSource}
                  googleCalendarIds={googleCalendarIds}
                  icsFeeds={icsFeeds}
                  isGoogleConnected={isGoogleConnected}
                  use24HourClock={settings.use24HourClock}
                />
              ) : null;
            case "media":
              return visibleWidgets.media ? (
                <MediaWidget
                  key="media"
                  isOpen={activePopover === "media"}
                  onToggle={() => onTogglePopover("media")}
                />
              ) : null;
            case "weather":
              return visibleWidgets.weather ? (
                <WeatherWidget
                  key="weather"
                  isOpen={activePopover === "weather"}
                  onToggle={() => onTogglePopover("weather")}
                  location={weatherLocation}
                  use24HourClock={settings.use24HourClock}
                  temperatureUnit={settings.temperatureUnit}
                  windSpeedUnit={settings.windSpeedUnit}
                />
              ) : null;
            case "todo":
              return visibleWidgets.todo ? (
                <TodoWidget
                  key="todo"
                  isOpen={activePopover === "todo"}
                  onToggle={() => onTogglePopover("todo")}
                />
              ) : null;
            case "news":
              return visibleWidgets.news ? (
                <NewsWidget
                  key="news"
                  isOpen={activePopover === "news"}
                  onToggle={() => onTogglePopover("news")}
                  showUnreadCount={settings.showNewsUnreadCount}
                />
              ) : null;
          }
        })}
        <SettingsPopover
          isOpen={activePopover === "settings"}
          onToggle={() => onTogglePopover("settings")}
          settings={settings}
          visibleWidgets={visibleWidgets}
          widgetOrder={widgetOrder}
          onToggleWidgetVisibility={onToggleWidgetVisibility}
          onReorderWidgets={onReorderWidgets}
          onResetWidgetOrder={onResetWidgetOrder}
          weatherLocation={weatherLocation}
          calendarSource={calendarSource}
          onChangeCalendarSource={onChangeCalendarSource}
          googleCalendarIds={googleCalendarIds}
          onChangeGoogleCalendarIds={onChangeGoogleCalendarIds}
          icsFeeds={icsFeeds}
          onChangeIcsFeeds={onChangeIcsFeeds}
          isGoogleConnected={isGoogleConnected}
          onGoogleAuthChange={onGoogleAuthChange}
          onChangeDockMode={onChangeDockMode}
          onChangeMonitorId={onChangeMonitorId}
          onChangeVisualStyle={onChangeVisualStyle}
          onToggleClockFormat={onToggleClockFormat}
          onToggleNewsUnreadCount={onToggleNewsUnreadCount}
          onChangeTemperatureUnit={onChangeTemperatureUnit}
          onChangeWindSpeedUnit={onChangeWindSpeedUnit}
          onChangeWeatherLocation={onChangeWeatherLocation}
        />
      </header>
    </div>
  );
}

function VisibilityHandleBar({
  buttonRef,
  isHidden,
  hasOpenPopover,
  onToggle,
}: {
  buttonRef: RefObject<HTMLButtonElement | null>;
  isHidden: boolean;
  hasOpenPopover: boolean;
  onToggle: () => void;
}) {
  const { tokens } = useBentoTheme();

  return (
    <div
      className={`pointer-events-none relative flex w-full justify-center ${
        hasOpenPopover || !isHidden ? "z-10" : "z-30"
      }`}
    >
      <button
        ref={buttonRef}
        type="button"
        onClick={onToggle}
        aria-expanded={!isHidden}
        aria-label={isHidden ? "Show widget bar" : "Hide widget bar"}
        title={isHidden ? "Show widget bar" : "Hide widget bar"}
        className={`${tokens.handleBar} group pointer-events-auto mt-0 flex h-[18px] w-24 cursor-pointer items-center justify-center gap-1.5 rounded-t-none rounded-b-full border-t-0 transition-colors active:opacity-80`}
      >
        <span
          aria-hidden="true"
          className="h-[3px] w-8 rounded-full bg-white/40 transition-colors group-hover:bg-white/75"
        />
        {isHidden ? (
          <ChevronDown className="h-3 w-3 text-white/65 transition-colors group-hover:text-white" />
        ) : (
          <ChevronUp className="h-3 w-3 text-white/65 transition-colors group-hover:text-white" />
        )}
      </button>
    </div>
  );
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

function isTextEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (target.isContentEditable) {
    return true;
  }
  if (target instanceof HTMLTextAreaElement) {
    return !target.disabled && !target.readOnly;
  }
  if (target instanceof HTMLInputElement) {
    const nonTextTypes = new Set([
      "button",
      "checkbox",
      "color",
      "file",
      "hidden",
      "image",
      "radio",
      "range",
      "reset",
      "submit",
    ]);
    return !target.disabled && !target.readOnly && !nonTextTypes.has(target.type);
  }
  return false;
}

export function TopBar() {
  const [dockWidth, setDockWidth] = useState<number>(1184);
  const [dockHeight, setDockHeight] = useState<number>(DEFAULT_DOCK_HEIGHT);
  const [windowHeight, setWindowHeight] = useState<number>(BAR_COLLAPSED_HEIGHT);
  const [isHidden, setIsHidden] = useState<boolean>(false);
  const [compactHiddenBounds, setCompactHiddenBounds] = useState<boolean>(false);
  const [snapToTop, setSnapToTop] = useState<boolean>(false);
  const [activePopover, setActivePopover] = useState<ActivePopover>(null);
  const [isGoogleConnected, setIsGoogleConnected] = useState<boolean>(false);
  const dockRef = useRef<HTMLElement | null>(null);
  const handleButtonRef = useRef<HTMLButtonElement | null>(null);
  const transitionSeqRef = useRef<number>(0);
  const hideTimerRef = useRef<number | null>(null);
  const rectSyncRafRef = useRef<number | null>(null);
  const inputFocusActiveRef = useRef<boolean>(false);
  const prevActivePopoverRef = useRef<ActivePopover>(null);
  const [settings, setSettings] = useLocalStorage<WidgetSettings>(
    "desktop-widget:settings",
    DEFAULT_SETTINGS,
  );
  const [visibleWidgets, setVisibleWidgets] = useLocalStorage<VisibleWidgets>(
    "desktop-widget:visible-widgets",
    DEFAULT_VISIBLE_WIDGETS,
  );
  const [rawWidgetOrder, setRawWidgetOrder] = useLocalStorage<WidgetId[]>(
    "desktop-widget:widget-order",
    INITIAL_WIDGET_ORDER,
  );
  const [weatherLocation, setWeatherLocation] =
    useLocalStorage<WeatherLocation>(
      "desktop-widget:weather-location",
      DEFAULT_WEATHER_LOCATION,
    );
  const [calendarSource, setCalendarSource] =
    useLocalStorage<CalendarSourceMode>(
      "desktop-widget:calendar-source",
      "oauth",
    );
  const [googleCalendarIds, setGoogleCalendarIds] = useLocalStorage<
    string[] | null
  >("desktop-widget:google-calendar-ids", null);
  const [icsFeeds, setIcsFeeds] = useLocalStorage<IcsFeedConfig[]>(
    "desktop-widget:calendar-ics-feeds",
    [],
  );

  const normalizedCalendarSource: CalendarSourceMode =
    calendarSource === "ics" ? "ics" : "oauth";
  const normalizedGoogleCalendarIds = Array.isArray(googleCalendarIds)
    ? googleCalendarIds
    : null;
  const normalizedIcsFeeds = Array.isArray(icsFeeds) ? icsFeeds : [];

  const safeSettings =
    settings && typeof settings === "object" ? settings : DEFAULT_SETTINGS;
  const visualStyle: VisualStyle =
    safeSettings.visualStyle === "clear-glass" ? "clear-glass" : "dark";
  const temperatureUnit: TemperatureUnit =
    safeSettings.temperatureUnit === "fahrenheit" ? "fahrenheit" : "celsius";
  const windSpeedUnit: WindSpeedUnit =
    safeSettings.windSpeedUnit === "mph" ? "mph" : "kmh";
  const monitorId =
    typeof safeSettings.monitorId === "string" &&
    safeSettings.monitorId.trim().length > 0
      ? safeSettings.monitorId
      : "primary";
  const normalizedSettings: WidgetSettings = {
    ...DEFAULT_SETTINGS,
    ...safeSettings,
    showNewsUnreadCount: safeSettings.showNewsUnreadCount !== false,
    temperatureUnit,
    windSpeedUnit,
    visualStyle,
    monitorId,
  };
  const normalizedVisibleWidgets: VisibleWidgets = {
    clock: visibleWidgets?.clock !== false,
    calendar: visibleWidgets?.calendar !== false,
    media: visibleWidgets?.media !== false,
    weather: visibleWidgets?.weather !== false,
    todo: visibleWidgets?.todo !== false,
    news: visibleWidgets?.news !== false,
  };
  const normalizedWidgetOrder = useMemo<WidgetId[]>(
    () => sanitizeWidgetOrder(rawWidgetOrder),
    [rawWidgetOrder],
  );
  const normalizedWeatherLocation: WeatherLocation =
    weatherLocation &&
    typeof weatherLocation.latitude === "number" &&
    typeof weatherLocation.longitude === "number" &&
    typeof weatherLocation.name === "string" &&
    weatherLocation.name.length > 0
      ? weatherLocation
      : DEFAULT_WEATHER_LOCATION;

  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }

    void getDockMode()
      .then((mode) => {
        setSettings((prev) => {
          const base =
            prev && typeof prev === "object" ? prev : DEFAULT_SETTINGS;
          return base.dockMode === mode ? base : { ...base, dockMode: mode };
        });
      })
      .catch(() => {
        // Ignore if backend state is unavailable during early startup.
      });

    void getTargetMonitor()
      .then((savedMonitorId) => {
        setSettings((prev) => {
          const base =
            prev && typeof prev === "object" ? prev : DEFAULT_SETTINGS;
          return base.monitorId === savedMonitorId
            ? base
            : { ...base, monitorId: savedMonitorId };
        });
      })
      .catch(() => {
        // Ignore if backend state is unavailable during early startup.
      });

    void googleAuthStatus()
      .then((connected) => {
        setIsGoogleConnected(connected);
        if (connected && normalizedGoogleCalendarIds === null) {
          void fetchGoogleCalendars()
            .then((list) => {
              if (list.length > 0) {
                const defaults = list
                  .filter((c) => c.selected || c.primary)
                  .map((c) => c.id);
                setGoogleCalendarIds(
                  defaults.length > 0 ? defaults : [list[0].id],
                );
              }
            })
            .catch(() => {});
        }
      })
      .catch(() => {
        // Ignore if backend auth status is unavailable during early startup.
      });
  }, [normalizedGoogleCalendarIds, setGoogleCalendarIds, setSettings]);

  // Migrate legacy single .ics URL into multi-feed storage if present.
  useEffect(() => {
    if (normalizedIcsFeeds.length > 0) {
      return;
    }
    try {
      const raw = window.localStorage.getItem("desktop-widget:calendar-ics-url");
      if (!raw) {
        return;
      }
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === "string" && parsed.trim().length > 0) {
        setIcsFeeds([
          {
            id: "ics-migrated",
            name: "Calendar",
            url: parsed.trim(),
            color: "#38bdf8",
            enabled: true,
          },
        ]);
      }
    } catch {
      // Ignore malformed legacy entry.
    }
  }, [normalizedIcsFeeds.length, setIcsFeeds]);

  const handleBackendDockMode = useCallback(
    (mode: DockMode) => {
      setSettings((prev) =>
        prev.dockMode === mode ? prev : { ...prev, dockMode: mode },
      );
    },
    [setSettings],
  );

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearHideTimer, [clearHideTimer]);

  const revealApp = useCallback(async () => {
    const seq = ++transitionSeqRef.current;
    clearHideTimer();

    if (compactHiddenBounds) {
      // Resize the window to full monitor-clamped width before revealing the dock so nested
      // pills wrap cleanly to the target viewport without animating sideways from hidden bounds.
      await syncBarWindowBounds(
        Math.max(BAR_MAX_WIDTH, dockWidth + WINDOW_SIDE_MARGIN),
        Math.max(BAR_COLLAPSED_HEIGHT, dockHeight + 28),
        false,
      );
      await nextAnimationFrame();
      if (transitionSeqRef.current !== seq) {
        return;
      }
      setSnapToTop(true);
      setCompactHiddenBounds(false);
      await nextAnimationFrame();
      if (transitionSeqRef.current !== seq) {
        return;
      }
    }

    setSnapToTop(false);
    setIsHidden(false);
  }, [clearHideTimer, compactHiddenBounds, dockHeight, dockWidth]);

  const hideApp = useCallback(() => {
    const seq = ++transitionSeqRef.current;
    clearHideTimer();
    setSnapToTop(false);
    setActivePopover(null);
    setIsHidden(true);

    // Delay shrinking the window until the top-to-bottom hide animation completes.
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      if (transitionSeqRef.current !== seq) {
        return;
      }
      setCompactHiddenBounds(true);
    }, 230);
  }, [clearHideTimer]);

  const handleTrayOpenSettings = useCallback(() => {
    void revealApp().then(() => {
      setActivePopover("settings");
    });
  }, [revealApp]);

  const handleBackendTargetMonitor = useCallback(
    (nextMonitorId: string) => {
      setSettings((prev) =>
        prev.monitorId === nextMonitorId
          ? prev
          : { ...prev, monitorId: nextMonitorId },
      );
    },
    [setSettings],
  );

  useTauriEvents({
    onDockModeChange: handleBackendDockMode,
    onTargetMonitorChange: handleBackendTargetMonitor,
    onOpenSettings: handleTrayOpenSettings,
  });

  const collectAndSendInteractiveRects = useCallback(() => {
    if (!isTauriRuntime()) {
      return;
    }

    const rects: InteractiveRect[] = [];
    const dpr = window.devicePixelRatio || 1;

    const pushElementRect = (el: Element | null | undefined) => {
      if (!el) {
        return;
      }
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) {
        return;
      }
      rects.push({
        left: Math.floor(r.left * dpr),
        top: Math.floor(r.top * dpr),
        right: Math.ceil(r.right * dpr),
        bottom: Math.ceil(r.bottom * dpr),
      });
    };

    if (!isHidden && !compactHiddenBounds && dockRef.current) {
      Array.from(dockRef.current.children).forEach((child) => {
        if (child.tagName === "DIV" && child.classList.contains("relative")) {
          Array.from(child.children).forEach((nested) => {
            pushElementRect(nested);
          });
        } else {
          pushElementRect(child);
        }
      });
    }

    pushElementRect(handleButtonRef.current);
    void setInteractiveRects(rects);
  }, [compactHiddenBounds, isHidden]);

  const scheduleRectSync = useCallback(() => {
    if (!isTauriRuntime()) {
      return;
    }
    if (rectSyncRafRef.current !== null) {
      window.cancelAnimationFrame(rectSyncRafRef.current);
    }
    rectSyncRafRef.current = window.requestAnimationFrame(() => {
      rectSyncRafRef.current = null;
      collectAndSendInteractiveRects();
    });
  }, [collectAndSendInteractiveRects]);

  useEffect(() => {
    return () => {
      if (rectSyncRafRef.current !== null) {
        window.cancelAnimationFrame(rectSyncRafRef.current);
      }
    };
  }, []);

  // Enable Win32 keyboard activation while any text field is focused (needed for
  // Ctrl+V pasting and typing in DesktopPinned mode where WS_EX_NOACTIVATE is set).
  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }

    const updateInputFocus = (active: boolean) => {
      if (inputFocusActiveRef.current === active) {
        return;
      }
      inputFocusActiveRef.current = active;
      void setInputFocusActive(active);
    };

    const handleFocusIn = (event: FocusEvent) => {
      if (isTextEditableElement(event.target)) {
        updateInputFocus(true);
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (isTextEditableElement(event.target)) {
        updateInputFocus(true);
      }
    };

    const handleFocusOut = (event: FocusEvent) => {
      if (
        isTextEditableElement(event.target) &&
        !isTextEditableElement(event.relatedTarget)
      ) {
        updateInputFocus(false);
      }
    };

    const handleWindowBlur = () => {
      updateInputFocus(false);
    };

    document.addEventListener("focusin", handleFocusIn);
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("focusout", handleFocusOut);
    window.addEventListener("blur", handleWindowBlur);

    return () => {
      document.removeEventListener("focusin", handleFocusIn);
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("focusout", handleFocusOut);
      window.removeEventListener("blur", handleWindowBlur);
      if (inputFocusActiveRef.current) {
        inputFocusActiveRef.current = false;
        void setInputFocusActive(false);
      }
    };
  }, []);

  useEffect(() => {
    if (activePopover === null && inputFocusActiveRef.current) {
      inputFocusActiveRef.current = false;
      void setInputFocusActive(false);
    }
  }, [activePopover]);

  useEffect(() => {
    const targetCollapsed = Math.max(BAR_COLLAPSED_HEIGHT, dockHeight + 28);
    const targetExpanded = Math.max(BAR_EXPANDED_HEIGHT, dockHeight + 550);
    const wasPopoverOpen = prevActivePopoverRef.current !== null;
    prevActivePopoverRef.current = activePopover;

    if (activePopover !== null && !isHidden) {
      setWindowHeight(targetExpanded);
      return;
    }

    if (!wasPopoverOpen || isHidden) {
      setWindowHeight(targetCollapsed);
      return;
    }

    // Delay window collapse slightly so Framer Motion exit animations are not clipped.
    const timer = window.setTimeout(() => {
      setWindowHeight(targetCollapsed);
    }, 220);

    return () => window.clearTimeout(timer);
  }, [activePopover, dockHeight, isHidden]);

  useEffect(() => {
    if (compactHiddenBounds) {
      void syncBarWindowBounds(HIDDEN_BAR_WIDTH, HIDDEN_BAR_HEIGHT, true).then(
        () => scheduleRectSync(),
      );
      return;
    }
    void syncBarWindowBounds(
      Math.max(BAR_MAX_WIDTH, dockWidth + WINDOW_SIDE_MARGIN),
      windowHeight,
      false,
    ).then(() => scheduleRectSync());
  }, [compactHiddenBounds, dockWidth, scheduleRectSync, windowHeight]);

  useEffect(() => {
    scheduleRectSync();
    const settleTimer = window.setTimeout(() => {
      scheduleRectSync();
    }, 240);

    const popoverObserver = new ResizeObserver(() => {
      scheduleRectSync();
    });
    if (dockRef.current) {
      Array.from(dockRef.current.children).forEach((child) => {
        if (child.tagName === "DIV" && child.classList.contains("relative")) {
          const popoverEl = child.children[1];
          if (popoverEl) {
            popoverObserver.observe(popoverEl);
          }
        }
      });
    }

    window.addEventListener("resize", scheduleRectSync);
    return () => {
      window.clearTimeout(settleTimer);
      popoverObserver.disconnect();
      window.removeEventListener("resize", scheduleRectSync);
    };
  }, [
    activePopover,
    dockHeight,
    dockWidth,
    isHidden,
    normalizedSettings.monitorId,
    normalizedVisibleWidgets,
    normalizedWidgetOrder,
    scheduleRectSync,
  ]);

  const toggleHidden = () => {
    if (isHidden) {
      void revealApp();
    } else {
      hideApp();
    }
  };

  const handleDockSizeChange = useCallback(
    (width: number, height: number) => {
      setDockWidth(width);
      setDockHeight(height);
      scheduleRectSync();
    },
    [scheduleRectSync],
  );

  const togglePopover = (target: Exclude<ActivePopover, null>) => {
    setActivePopover((prev) => (prev === target ? null : target));
  };

  const openPopover = (target: Exclude<ActivePopover, null>) => {
    setActivePopover(target);
  };

  const handleDockModeChange = (dockMode: DockMode) => {
    setSettings((prev) => ({ ...prev, dockMode }));
    void setDockMode(dockMode);
  };

  const handleMonitorIdChange = (nextMonitorId: string) => {
    setSettings((prev) => ({ ...prev, monitorId: nextMonitorId }));
    void setTargetMonitor(nextMonitorId)
      .then(() => {
        scheduleRectSync();
        window.setTimeout(() => scheduleRectSync(), 180);
      })
      .catch(() => {
        // Ignore errors if window state is unavailable.
      });
  };

  const handleVisualStyleChange = (nextStyle: VisualStyle) => {
    setSettings((prev) => ({ ...prev, visualStyle: nextStyle }));
  };

  const handleToggleClockFormat = () => {
    setSettings((prev) => ({
      ...prev,
      use24HourClock: !prev.use24HourClock,
    }));
  };

  const handleToggleNewsUnreadCount = () => {
    setSettings((prev) => ({
      ...prev,
      showNewsUnreadCount: prev.showNewsUnreadCount === false,
    }));
  };

  const handleTemperatureUnitChange = (temperatureUnit: TemperatureUnit) => {
    setSettings((prev) => ({ ...prev, temperatureUnit }));
  };

  const handleWindSpeedUnitChange = (windSpeedUnit: WindSpeedUnit) => {
    setSettings((prev) => ({ ...prev, windSpeedUnit }));
  };

  const handleToggleWidgetVisibility = (id: WidgetId) => {
    setVisibleWidgets((prev) => {
      const current = { ...DEFAULT_VISIBLE_WIDGETS, ...prev };
      return {
        ...current,
        [id]: !current[id],
      };
    });
    if (activePopover === id) {
      setActivePopover(null);
    }
  };

  const handleReorderWidgets = useCallback(
    (nextOrder: WidgetId[]) => {
      setRawWidgetOrder(sanitizeWidgetOrder(nextOrder));
      scheduleRectSync();
    },
    [scheduleRectSync, setRawWidgetOrder],
  );

  const handleResetWidgetOrder = useCallback(() => {
    setRawWidgetOrder([...DEFAULT_WIDGET_ORDER]);
    scheduleRectSync();
  }, [scheduleRectSync, setRawWidgetOrder]);

  return (
    <BentoThemeProvider style={visualStyle}>
      <div
        data-theme={visualStyle}
        className="pointer-events-none relative flex w-full flex-col items-stretch bg-transparent"
      >
        {activePopover !== null && (
          <div
            aria-hidden="true"
            onClick={() => setActivePopover(null)}
            className="pointer-events-auto fixed inset-0 z-20 bg-transparent"
          />
        )}

        <div className="pointer-events-none relative flex w-full flex-col items-center">
          <motion.div
            initial={false}
            animate={{ y: !compactHiddenBounds && isHidden ? -dockHeight : 0 }}
            transition={
              snapToTop || compactHiddenBounds
                ? { duration: 0 }
                : VERTICAL_SLIDE_TRANSITION
            }
            className="pointer-events-none flex w-full flex-col items-center"
          >
            <motion.div
              initial={false}
              animate={{ opacity: isHidden ? 0 : 1 }}
              transition={
                snapToTop || compactHiddenBounds
                  ? { duration: 0 }
                  : VERTICAL_SLIDE_TRANSITION
              }
              aria-hidden={isHidden}
              inert={isHidden}
              className={
                compactHiddenBounds
                  ? "hidden"
                  : isHidden
                    ? "pointer-events-none relative z-20 w-full [&_*]:pointer-events-none"
                    : "pointer-events-none relative z-30 w-full"
              }
            >
              <TopBarDock
                dockRef={dockRef}
                isWrapped={dockHeight > 90}
                activePopover={activePopover}
                settings={normalizedSettings}
                visibleWidgets={normalizedVisibleWidgets}
                widgetOrder={normalizedWidgetOrder}
                onToggleWidgetVisibility={handleToggleWidgetVisibility}
                onReorderWidgets={handleReorderWidgets}
                onResetWidgetOrder={handleResetWidgetOrder}
                weatherLocation={normalizedWeatherLocation}
                calendarSource={normalizedCalendarSource}
                onChangeCalendarSource={setCalendarSource}
                googleCalendarIds={normalizedGoogleCalendarIds}
                onChangeGoogleCalendarIds={setGoogleCalendarIds}
                icsFeeds={normalizedIcsFeeds}
                onChangeIcsFeeds={setIcsFeeds}
                isGoogleConnected={isGoogleConnected}
                onGoogleAuthChange={setIsGoogleConnected}
                onOpenPopover={openPopover}
                onTogglePopover={togglePopover}
                onChangeDockMode={handleDockModeChange}
                onChangeMonitorId={handleMonitorIdChange}
                onChangeVisualStyle={handleVisualStyleChange}
                onToggleClockFormat={handleToggleClockFormat}
                onToggleNewsUnreadCount={handleToggleNewsUnreadCount}
                onChangeTemperatureUnit={handleTemperatureUnitChange}
                onChangeWindSpeedUnit={handleWindSpeedUnitChange}
                onChangeWeatherLocation={setWeatherLocation}
                onDockSizeChange={handleDockSizeChange}
              />
            </motion.div>

            <VisibilityHandleBar
              buttonRef={handleButtonRef}
              isHidden={isHidden}
              hasOpenPopover={activePopover !== null}
              onToggle={toggleHidden}
            />
          </motion.div>
        </div>
      </div>
    </BentoThemeProvider>
  );
}
