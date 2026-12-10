import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  Clock,
  Flag,
  Pause,
  Play,
  RotateCcw,
  SkipForward,
  SlidersHorizontal,
  Timer,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useClampedPopoverOffset } from "../../hooks/useClampedPopoverOffset";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { playTimerChime, primeTimerAudio } from "../../utils/timerAudio";
import { BENTO_SPRING, useBentoTheme } from "../layout/BentoPill";

type ClockTab = "pomodoro" | "timer" | "stopwatch";
type PomodoroPhase = "focus" | "shortBreak" | "longBreak";

interface PomodoroConfig {
  focusMinutes: number;
  shortBreakMinutes: number;
  longBreakMinutes: number;
  autoStart: boolean;
  muted: boolean;
}

interface StopwatchLap {
  id: number;
  index: number;
  splitMs: number;
  totalMs: number;
}

interface ClockWidgetProps {
  isOpen: boolean;
  onToggle: () => void;
  use24HourClock: boolean;
}

const DEFAULT_POMODORO_CONFIG: PomodoroConfig = {
  focusMinutes: 25,
  shortBreakMinutes: 5,
  longBreakMinutes: 15,
  autoStart: false,
  muted: false,
};

const POMODORO_SESSIONS_PER_CYCLE = 4;
const TIMER_PRESETS_MIN = [5, 10, 15, 30, 45] as const;
const RING_RADIUS = 56;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

const PHASE_META: Record<
  PomodoroPhase,
  {
    label: string;
    shortLabel: string;
    dotClass: string;
    strokeClass: string;
    badgeClass: string;
  }
> = {
  focus: {
    label: "Focus",
    shortLabel: "Focus",
    dotClass: "bg-rose-400",
    strokeClass: "stroke-rose-400",
    badgeClass: "bg-rose-400/15 text-rose-200 border-rose-400/30",
  },
  shortBreak: {
    label: "Short Break",
    shortLabel: "Short",
    dotClass: "bg-emerald-400",
    strokeClass: "stroke-emerald-400",
    badgeClass: "bg-emerald-400/15 text-emerald-200 border-emerald-400/30",
  },
  longBreak: {
    label: "Long Break",
    shortLabel: "Long",
    dotClass: "bg-sky-400",
    strokeClass: "stroke-sky-400",
    badgeClass: "bg-sky-400/15 text-sky-200 border-sky-400/30",
  },
};

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

function normalizeConfig(raw: PomodoroConfig | null | undefined): PomodoroConfig {
  if (!raw || typeof raw !== "object") {
    return DEFAULT_POMODORO_CONFIG;
  }
  return {
    focusMinutes: clampInt(raw.focusMinutes, 1, 120, DEFAULT_POMODORO_CONFIG.focusMinutes),
    shortBreakMinutes: clampInt(
      raw.shortBreakMinutes,
      1,
      60,
      DEFAULT_POMODORO_CONFIG.shortBreakMinutes,
    ),
    longBreakMinutes: clampInt(
      raw.longBreakMinutes,
      1,
      90,
      DEFAULT_POMODORO_CONFIG.longBreakMinutes,
    ),
    autoStart: Boolean(raw.autoStart),
    muted: Boolean(raw.muted),
  };
}

function getPhaseDurationMs(phase: PomodoroPhase, config: PomodoroConfig): number {
  switch (phase) {
    case "focus":
      return config.focusMinutes * 60_000;
    case "shortBreak":
      return config.shortBreakMinutes * 60_000;
    case "longBreak":
      return config.longBreakMinutes * 60_000;
  }
}

function getNextPhaseState(
  phase: PomodoroPhase,
  session: number,
): { nextPhase: PomodoroPhase; nextSession: number } {
  if (phase === "focus") {
    if (session >= POMODORO_SESSIONS_PER_CYCLE) {
      return { nextPhase: "longBreak", nextSession: POMODORO_SESSIONS_PER_CYCLE };
    }
    return { nextPhase: "shortBreak", nextSession: session };
  }
  if (phase === "shortBreak") {
    return {
      nextPhase: "focus",
      nextSession: Math.min(POMODORO_SESSIONS_PER_CYCLE, session + 1),
    };
  }
  return { nextPhase: "focus", nextSession: 1 };
}

function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatStopwatch(ms: number): string {
  const safeMs = Math.max(0, ms);
  const totalCentis = Math.floor(safeMs / 10);
  const centis = totalCentis % 100;
  const totalSeconds = Math.floor(totalCentis / 100);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  const cc = String(centis).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}.${cc}` : `${mm}:${ss}.${cc}`;
}

function formatStopwatchCompact(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function ClockWidget({
  isOpen,
  onToggle,
  use24HourClock,
}: ClockWidgetProps) {
  const { tokens } = useBentoTheme();
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const popoverShiftX = useClampedPopoverOffset({
    isOpen,
    anchorRef,
    popoverRef,
    align: "center",
  });

  // Live wall clock
  const [now, setNow] = useState<Date>(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, []);

  // Persisted Pomodoro & chime preferences
  const [rawConfig, setRawConfig] = useLocalStorage<PomodoroConfig>(
    "desktop-widget:clock-timer-config",
    DEFAULT_POMODORO_CONFIG,
  );
  const config = useMemo(() => normalizeConfig(rawConfig), [rawConfig]);
  const configRef = useRef<PomodoroConfig>(config);
  configRef.current = config;

  // Popover UI state
  const [activeTab, setActiveTab] = useState<ClockTab>("pomodoro");
  const [showPomoSettings, setShowPomoSettings] = useState<boolean>(false);

  // Pomodoro state (drift-free via Date.now() deadline)
  const [pomoPhase, setPomoPhase] = useState<PomodoroPhase>("focus");
  const [pomoSession, setPomoSession] = useState<number>(1);
  const [pomoRunning, setPomoRunning] = useState<boolean>(false);
  const [pomoRemainingMs, setPomoRemainingMs] = useState<number>(() =>
    getPhaseDurationMs("focus", normalizeConfig(rawConfig)),
  );
  const pomoEndAtRef = useRef<number | null>(null);
  const pomoPhaseRef = useRef<PomodoroPhase>(pomoPhase);
  pomoPhaseRef.current = pomoPhase;
  const pomoSessionRef = useRef<number>(pomoSession);
  pomoSessionRef.current = pomoSession;

  // Countdown Timer state (drift-free via Date.now() deadline)
  const [timerInputMin, setTimerInputMin] = useState<string>("10");
  const [timerInputSec, setTimerInputSec] = useState<string>("00");
  const [timerDurationMs, setTimerDurationMs] = useState<number>(10 * 60_000);
  const [timerRemainingMs, setTimerRemainingMs] = useState<number>(10 * 60_000);
  const [timerRunning, setTimerRunning] = useState<boolean>(false);
  const [timerCompleted, setTimerCompleted] = useState<boolean>(false);
  const timerEndAtRef = useRef<number | null>(null);

  // Stopwatch state (drift-free via performance.now() anchor)
  const [swRunning, setSwRunning] = useState<boolean>(false);
  const [swElapsedMs, setSwElapsedMs] = useState<number>(0);
  const [swLaps, setSwLaps] = useState<StopwatchLap[]>([]);
  const swAccumulatedRef = useRef<number>(0);
  const swStartedAtRef = useRef<number | null>(null);

  // Drift-free Pomodoro tick
  useEffect(() => {
    if (!pomoRunning) {
      return;
    }

    const tick = () => {
      const endAt = pomoEndAtRef.current;
      if (endAt === null) {
        return;
      }
      const remaining = endAt - Date.now();
      if (remaining <= 0) {
        const currentConfig = configRef.current;
        if (!currentConfig.muted) {
          playTimerChime("pomodoro");
        }
        const { nextPhase, nextSession } = getNextPhaseState(
          pomoPhaseRef.current,
          pomoSessionRef.current,
        );
        const nextDurationMs = getPhaseDurationMs(nextPhase, currentConfig);

        setPomoPhase(nextPhase);
        setPomoSession(nextSession);
        setPomoRemainingMs(nextDurationMs);

        if (currentConfig.autoStart) {
          pomoEndAtRef.current = Date.now() + nextDurationMs;
        } else {
          pomoEndAtRef.current = null;
          setPomoRunning(false);
        }
      } else {
        setPomoRemainingMs(remaining);
      }
    };

    tick();
    const id = window.setInterval(tick, 150);
    return () => window.clearInterval(id);
  }, [pomoRunning]);

  // Drift-free Countdown Timer tick
  useEffect(() => {
    if (!timerRunning) {
      return;
    }

    const tick = () => {
      const endAt = timerEndAtRef.current;
      if (endAt === null) {
        return;
      }
      const remaining = endAt - Date.now();
      if (remaining <= 0) {
        timerEndAtRef.current = null;
        setTimerRemainingMs(0);
        setTimerRunning(false);
        setTimerCompleted(true);
        if (!configRef.current.muted) {
          playTimerChime("timer");
        }
      } else {
        setTimerRemainingMs(remaining);
      }
    };

    tick();
    const id = window.setInterval(tick, 150);
    return () => window.clearInterval(id);
  }, [timerRunning]);

  // Drift-free Stopwatch tick (rAF when visible on stopwatch tab, low-power interval otherwise)
  useEffect(() => {
    if (!swRunning) {
      return;
    }

    const computeElapsed = () => {
      const startedAt = swStartedAtRef.current;
      if (startedAt === null) {
        return swAccumulatedRef.current;
      }
      return swAccumulatedRef.current + Math.max(0, performance.now() - startedAt);
    };

    if (isOpen && activeTab === "stopwatch") {
      let rafId = 0;
      const frame = () => {
        setSwElapsedMs(computeElapsed());
        rafId = window.requestAnimationFrame(frame);
      };
      rafId = window.requestAnimationFrame(frame);
      return () => window.cancelAnimationFrame(rafId);
    }

    setSwElapsedMs(computeElapsed());
    const id = window.setInterval(() => {
      setSwElapsedMs(computeElapsed());
    }, 250);
    return () => window.clearInterval(id);
  }, [activeTab, isOpen, swRunning]);

  // Pomodoro handlers
  const currentPhaseDurationMs = getPhaseDurationMs(pomoPhase, config);
  const pomoIsActiveOrPaused =
    pomoRunning ||
    (pomoRemainingMs > 0 && pomoRemainingMs < currentPhaseDurationMs);

  const handleTogglePomodoro = () => {
    if (pomoRunning) {
      const endAt = pomoEndAtRef.current;
      const remaining = endAt !== null ? Math.max(0, endAt - Date.now()) : pomoRemainingMs;
      pomoEndAtRef.current = null;
      setPomoRemainingMs(remaining);
      setPomoRunning(false);
      return;
    }

    primeTimerAudio();
    const startMs =
      pomoRemainingMs > 0 ? pomoRemainingMs : getPhaseDurationMs(pomoPhase, config);
    setPomoRemainingMs(startMs);
    pomoEndAtRef.current = Date.now() + startMs;
    setPomoRunning(true);
  };

  const handleResetPomodoro = () => {
    pomoEndAtRef.current = null;
    setPomoRunning(false);
    setPomoRemainingMs(getPhaseDurationMs(pomoPhase, config));
  };

  const handleSelectPomodoroPhase = (phase: PomodoroPhase) => {
    pomoEndAtRef.current = null;
    setPomoRunning(false);
    setPomoPhase(phase);
    setPomoRemainingMs(getPhaseDurationMs(phase, config));
  };

  const handleSkipPomodoroPhase = () => {
    const { nextPhase, nextSession } = getNextPhaseState(pomoPhase, pomoSession);
    const nextDurationMs = getPhaseDurationMs(nextPhase, config);
    setPomoPhase(nextPhase);
    setPomoSession(nextSession);
    setPomoRemainingMs(nextDurationMs);
    if (pomoRunning && config.autoStart) {
      pomoEndAtRef.current = Date.now() + nextDurationMs;
    } else {
      pomoEndAtRef.current = null;
      setPomoRunning(false);
    }
  };

  const handleUpdatePomoDuration = (
    field: "focusMinutes" | "shortBreakMinutes" | "longBreakMinutes",
    rawVal: string,
  ) => {
    const parsed = Number.parseInt(rawVal, 10);
    if (Number.isNaN(parsed)) {
      return;
    }
    const max = field === "focusMinutes" ? 120 : field === "longBreakMinutes" ? 90 : 60;
    const clamped = clampInt(parsed, 1, max, config[field]);
    const nextConfig: PomodoroConfig = { ...config, [field]: clamped };
    setRawConfig(nextConfig);

    const matchesCurrentPhase =
      (field === "focusMinutes" && pomoPhase === "focus") ||
      (field === "shortBreakMinutes" && pomoPhase === "shortBreak") ||
      (field === "longBreakMinutes" && pomoPhase === "longBreak");

    if (matchesCurrentPhase && !pomoRunning) {
      setPomoRemainingMs(clamped * 60_000);
    }
  };

  const handleToggleAutoStart = () => {
    setRawConfig({ ...config, autoStart: !config.autoStart });
  };

  const handleToggleMuted = () => {
    setRawConfig({ ...config, muted: !config.muted });
  };

  // Timer handlers
  const timerIsActiveOrPaused =
    timerRunning ||
    (timerRemainingMs > 0 && timerRemainingMs < timerDurationMs);

  const applyTimerInputs = (minStr: string, secStr: string) => {
    const mins = clampInt(Number.parseInt(minStr || "0", 10), 0, 999, 0);
    const secs = clampInt(Number.parseInt(secStr || "0", 10), 0, 59, 0);
    const totalMs = (mins * 60 + secs) * 1000;
    timerEndAtRef.current = null;
    setTimerRunning(false);
    setTimerCompleted(false);
    setTimerDurationMs(totalMs);
    setTimerRemainingMs(totalMs);
  };

  const handleSelectTimerPreset = (minutes: number) => {
    const minStr = String(minutes);
    setTimerInputMin(minStr);
    setTimerInputSec("00");
    applyTimerInputs(minStr, "00");
  };

  const handleTimerMinChange = (value: string) => {
    const digitsOnly = value.replace(/\D/g, "").slice(0, 3);
    setTimerInputMin(digitsOnly);
    applyTimerInputs(digitsOnly, timerInputSec);
  };

  const handleTimerSecChange = (value: string) => {
    const digitsOnly = value.replace(/\D/g, "").slice(0, 2);
    const clampedNum =
      digitsOnly.length > 0 ? Math.min(59, Number.parseInt(digitsOnly, 10)) : 0;
    const display = digitsOnly.length === 0 ? "" : String(clampedNum);
    setTimerInputSec(display);
    applyTimerInputs(timerInputMin, display);
  };

  const handleToggleTimer = () => {
    if (timerRunning) {
      const endAt = timerEndAtRef.current;
      const remaining =
        endAt !== null ? Math.max(0, endAt - Date.now()) : timerRemainingMs;
      timerEndAtRef.current = null;
      setTimerRemainingMs(remaining);
      setTimerRunning(false);
      return;
    }

    const startMs = timerRemainingMs > 0 ? timerRemainingMs : timerDurationMs;
    if (startMs <= 0) {
      return;
    }
    primeTimerAudio();
    setTimerCompleted(false);
    setTimerRemainingMs(startMs);
    timerEndAtRef.current = Date.now() + startMs;
    setTimerRunning(true);
  };

  const handleResetTimer = () => {
    timerEndAtRef.current = null;
    setTimerRunning(false);
    setTimerCompleted(false);
    setTimerRemainingMs(timerDurationMs);
  };

  // Stopwatch handlers
  const swIsActiveOrPaused = swRunning || swElapsedMs > 0;

  const handleToggleStopwatch = () => {
    if (swRunning) {
      if (swStartedAtRef.current !== null) {
        swAccumulatedRef.current += Math.max(
          0,
          performance.now() - swStartedAtRef.current,
        );
        swStartedAtRef.current = null;
      }
      setSwElapsedMs(swAccumulatedRef.current);
      setSwRunning(false);
      return;
    }

    swStartedAtRef.current = performance.now();
    setSwRunning(true);
  };

  const handleLapStopwatch = () => {
    const totalMs =
      swRunning && swStartedAtRef.current !== null
        ? swAccumulatedRef.current +
          Math.max(0, performance.now() - swStartedAtRef.current)
        : swAccumulatedRef.current;

    if (totalMs <= 0) {
      return;
    }

    setSwLaps((prev) => {
      const prevTotal = prev.length > 0 ? prev[0].totalMs : 0;
      const splitMs = Math.max(0, totalMs - prevTotal);
      return [
        {
          id: Date.now() + prev.length,
          index: prev.length + 1,
          splitMs,
          totalMs,
        },
        ...prev,
      ];
    });
  };

  const handleResetStopwatch = () => {
    swStartedAtRef.current = null;
    swAccumulatedRef.current = 0;
    setSwRunning(false);
    setSwElapsedMs(0);
    setSwLaps([]);
  };

  // Determine compact dock status pill (prioritize running mode, then active tab, then paused)
  const dockStatus = useMemo<{
    label: string;
    dotClass: string;
    running: boolean;
    mode: ClockTab;
  } | null>(() => {
    const candidates: Array<{
      mode: ClockTab;
      running: boolean;
      visible: boolean;
      label: string;
      dotClass: string;
    }> = [
      {
        mode: "pomodoro",
        running: pomoRunning,
        visible: pomoIsActiveOrPaused,
        label: formatCountdown(pomoRemainingMs),
        dotClass: PHASE_META[pomoPhase].dotClass,
      },
      {
        mode: "timer",
        running: timerRunning,
        visible: timerIsActiveOrPaused,
        label: formatCountdown(timerRemainingMs),
        dotClass: "bg-amber-400",
      },
      {
        mode: "stopwatch",
        running: swRunning,
        visible: swIsActiveOrPaused,
        label: formatStopwatchCompact(swElapsedMs),
        dotClass: "bg-cyan-400",
      },
    ];

    const runningActive = candidates.find(
      (c) => c.running && c.mode === activeTab,
    );
    if (runningActive) {
      return runningActive;
    }
    const anyRunning = candidates.find((c) => c.running);
    if (anyRunning) {
      return anyRunning;
    }
    const pausedActive = candidates.find(
      (c) => c.visible && c.mode === activeTab,
    );
    if (pausedActive) {
      return pausedActive;
    }
    return candidates.find((c) => c.visible) ?? null;
  }, [
    activeTab,
    pomoIsActiveOrPaused,
    pomoPhase,
    pomoRemainingMs,
    pomoRunning,
    swElapsedMs,
    swIsActiveOrPaused,
    swRunning,
    timerIsActiveOrPaused,
    timerRemainingMs,
    timerRunning,
  ]);

  // Lap extremes for subtle highlight
  const { fastestLapId, slowestLapId } = useMemo(() => {
    if (swLaps.length < 2) {
      return { fastestLapId: null, slowestLapId: null };
    }
    let fastest = swLaps[0];
    let slowest = swLaps[0];
    for (const lap of swLaps) {
      if (lap.splitMs < fastest.splitMs) fastest = lap;
      if (lap.splitMs > slowest.splitMs) slowest = lap;
    }
    return { fastestLapId: fastest.id, slowestLapId: slowest.id };
  }, [swLaps]);

  // Wall clock formatting
  const timeString = now.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: !use24HourClock,
  });
  const weekdayString = now.toLocaleDateString("en-US", { weekday: "long" });
  const monthDayString = now.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });

  // Progress calculations
  const pomoProgress =
    currentPhaseDurationMs > 0
      ? Math.min(1, Math.max(0, 1 - pomoRemainingMs / currentPhaseDurationMs))
      : 0;
  const pomoStrokeOffset = RING_CIRCUMFERENCE * (1 - pomoProgress);

  const timerProgress =
    timerDurationMs > 0
      ? Math.min(1, Math.max(0, 1 - timerRemainingMs / timerDurationMs))
      : 0;

  return (
    <div
      ref={anchorRef}
      className={`relative shrink-0 ${isOpen ? "z-50" : "z-30"}`}
    >
      <motion.button
        type="button"
        whileHover={{ y: -1, scale: 1.01 }}
        whileTap={{ scale: 0.985 }}
        transition={BENTO_SPRING}
        onClick={onToggle}
        aria-expanded={isOpen}
        aria-label="Toggle Pomodoro, timer, and stopwatch"
        className={`${tokens.nestedCapsule} flex cursor-pointer items-center gap-3 text-zinc-100 ${
          isOpen ? tokens.nestedCapsuleActive : ""
        }`}
      >
        <div
          className={`flex flex-col items-end justify-center ${
            dockStatus ? "gap-1" : ""
          }`}
        >
          <span
            className={`leading-none font-semibold tracking-tight tabular-nums text-white transition-all duration-200 ${
              dockStatus ? "text-xl" : "-translate-y-[1.5px] text-2xl"
            }`}
          >
            {timeString}
          </span>

          {dockStatus && (
            <span className="flex items-center gap-1.5 leading-none">
              <span className="relative flex h-1.5 w-1.5 shrink-0 items-center justify-center">
                {dockStatus.running && (
                  <span
                    className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-60 ${dockStatus.dotClass}`}
                  />
                )}
                <span
                  className={`relative inline-flex h-1.5 w-1.5 rounded-full ${dockStatus.dotClass} ${
                    dockStatus.running ? "" : "opacity-55"
                  }`}
                />
              </span>
              <span
                className={`text-[11px] leading-none font-semibold tabular-nums ${
                  dockStatus.running ? "text-white" : tokens.secondaryText
                }`}
              >
                {dockStatus.label}
              </span>
            </span>
          )}
        </div>

        <div className="flex -translate-y-[0.5px] flex-col items-start gap-0.5 leading-none">
          <span className={`text-[11px] font-medium ${tokens.secondaryText}`}>
            {weekdayString},
          </span>
          <span className={`text-[11px] font-medium ${tokens.mutedText}`}>
            {monthDayString}
          </span>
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
            className={`${tokens.popover} pointer-events-auto absolute top-[calc(100%+14px)] z-50 w-[336px] max-w-[calc(100vw-24px)] -translate-x-1/2 p-4 text-zinc-100`}
          >
            {/* Header */}
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {activeTab === "pomodoro" ? (
                  <Clock className="h-3.5 w-3.5 text-rose-300" />
                ) : activeTab === "timer" ? (
                  <Timer className="h-3.5 w-3.5 text-amber-300" />
                ) : (
                  <Flag className="h-3.5 w-3.5 text-cyan-300" />
                )}
                <span className="text-xs font-semibold tracking-wide text-white">
                  {activeTab === "pomodoro"
                    ? "Pomodoro"
                    : activeTab === "timer"
                      ? "Countdown Timer"
                      : "Stopwatch"}
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                {activeTab === "pomodoro" && (
                  <button
                    type="button"
                    onClick={() => setShowPomoSettings((prev) => !prev)}
                    aria-label="Customize Pomodoro durations"
                    aria-pressed={showPomoSettings}
                    title="Customize durations"
                    className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border transition-colors ${
                      showPomoSettings
                        ? "border-white/30 bg-white/15 text-white"
                        : `${tokens.subSurface} ${tokens.mutedText} hover:border-white/25 hover:bg-white/10 hover:text-white`
                    }`}
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5" />
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleToggleMuted}
                  aria-label={config.muted ? "Unmute completion chime" : "Mute completion chime"}
                  aria-pressed={config.muted}
                  title={config.muted ? "Chime muted" : "Chime enabled"}
                  className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border transition-colors ${
                    config.muted
                      ? "border-rose-400/35 bg-rose-400/15 text-rose-200"
                      : `${tokens.subSurface} ${tokens.mutedText} hover:border-white/25 hover:bg-white/10 hover:text-white`
                  }`}
                >
                  {config.muted ? (
                    <VolumeX className="h-3.5 w-3.5" />
                  ) : (
                    <Volume2 className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>

            {/* Segmented Mode Tabs */}
            <div
              role="tablist"
              aria-label="Time management modes"
              className={`mb-3.5 grid grid-cols-3 gap-1 rounded-2xl border p-1 ${tokens.subSurface}`}
            >
              {(
                [
                  { id: "pomodoro", label: "Pomodoro", active: pomoRunning },
                  { id: "timer", label: "Timer", active: timerRunning },
                  { id: "stopwatch", label: "Stopwatch", active: swRunning },
                ] as const
              ).map((tab) => {
                const selected = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setActiveTab(tab.id)}
                    className={`flex cursor-pointer items-center justify-center gap-1.5 rounded-xl px-2 py-1.5 text-[11px] font-medium transition-colors ${
                      selected
                        ? "bg-white/15 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.14)]"
                        : `${tokens.mutedText} hover:bg-white/[0.06] hover:text-white`
                    }`}
                  >
                    <span>{tab.label}</span>
                    {tab.active && (
                      <span
                        aria-hidden="true"
                        className={`h-1.5 w-1.5 rounded-full ${
                          tab.id === "pomodoro"
                            ? PHASE_META[pomoPhase].dotClass
                            : tab.id === "timer"
                              ? "bg-amber-400"
                              : "bg-cyan-400"
                        }`}
                      />
                    )}
                  </button>
                );
              })}
            </div>

            {/* POMODORO TAB */}
            {activeTab === "pomodoro" && (
              <div className="flex flex-col items-center">
                {/* Phase selector pills */}
                <div className="mb-3 flex w-full items-center justify-center gap-1.5">
                  {(["focus", "shortBreak", "longBreak"] as const).map(
                    (phase) => {
                      const isCurrent = pomoPhase === phase;
                      return (
                        <button
                          key={phase}
                          type="button"
                          onClick={() => handleSelectPomodoroPhase(phase)}
                          className={`cursor-pointer rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                            isCurrent
                              ? PHASE_META[phase].badgeClass
                              : `${tokens.subSurface} ${tokens.mutedText} hover:border-white/20 hover:text-white`
                          }`}
                        >
                          {PHASE_META[phase].label}
                        </button>
                      );
                    },
                  )}
                </div>

                {/* Circular SVG Progress Ring */}
                <div className="relative mb-3 flex h-[144px] w-[144px] items-center justify-center">
                  <svg
                    viewBox="0 0 132 132"
                    className="h-full w-full -rotate-90"
                    aria-hidden="true"
                  >
                    <circle
                      cx="66"
                      cy="66"
                      r={RING_RADIUS}
                      fill="none"
                      strokeWidth="6"
                      className="stroke-white/[0.09]"
                    />
                    <circle
                      cx="66"
                      cy="66"
                      r={RING_RADIUS}
                      fill="none"
                      strokeWidth="6"
                      strokeLinecap="round"
                      strokeDasharray={RING_CIRCUMFERENCE}
                      strokeDashoffset={pomoStrokeOffset}
                      className={`${PHASE_META[pomoPhase].strokeClass} transition-[stroke-dashoffset] duration-200 ease-out`}
                    />
                  </svg>

                  <div className="absolute inset-0 flex flex-col items-center justify-center">
                    <span className="text-[28px] leading-none font-semibold tracking-tight tabular-nums text-white">
                      {formatCountdown(pomoRemainingMs)}
                    </span>
                    <span
                      className={`mt-1.5 text-[10px] font-medium tracking-wider uppercase ${tokens.mutedText}`}
                    >
                      Session {pomoSession} / {POMODORO_SESSIONS_PER_CYCLE}
                    </span>
                  </div>
                </div>

                {/* Transport Controls */}
                <div className="mb-3 flex items-center justify-center gap-2.5">
                  <button
                    type="button"
                    onClick={handleResetPomodoro}
                    aria-label="Reset Pomodoro"
                    title="Reset"
                    className={`flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border transition-colors hover:border-white/25 hover:bg-white/10 hover:text-white ${tokens.subSurface} ${tokens.mutedText}`}
                  >
                    <RotateCcw className="h-4 w-4" />
                  </button>

                  <button
                    type="button"
                    onClick={handleTogglePomodoro}
                    aria-label={pomoRunning ? "Pause Pomodoro" : "Start Pomodoro"}
                    className="flex h-10 min-w-[108px] cursor-pointer items-center justify-center gap-1.5 rounded-full bg-white px-5 text-xs font-semibold text-zinc-950 transition-transform hover:bg-zinc-100 active:scale-[0.98]"
                  >
                    {pomoRunning ? (
                      <>
                        <Pause className="h-3.5 w-3.5 fill-current" />
                        Pause
                      </>
                    ) : (
                      <>
                        <Play className="h-3.5 w-3.5 fill-current" />
                        {pomoIsActiveOrPaused ? "Resume" : "Start"}
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={handleSkipPomodoroPhase}
                    aria-label="Skip to next phase"
                    title="Skip phase"
                    className={`flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border transition-colors hover:border-white/25 hover:bg-white/10 hover:text-white ${tokens.subSurface} ${tokens.mutedText}`}
                  >
                    <SkipForward className="h-4 w-4" />
                  </button>
                </div>

                {/* Auto-start toggle */}
                <button
                  type="button"
                  onClick={handleToggleAutoStart}
                  role="switch"
                  aria-checked={config.autoStart}
                  className={`flex w-full cursor-pointer items-center justify-between rounded-2xl border px-3 py-2 text-left transition-colors hover:border-white/20 ${tokens.subSurface}`}
                >
                  <span className={`text-[11px] font-medium ${tokens.secondaryText}`}>
                    Auto-start breaks &amp; focus
                  </span>
                  <span
                    className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
                      config.autoStart ? "bg-rose-400/90" : "bg-white/15"
                    }`}
                  >
                    <span
                      className={`inline-block h-3 w-3 rounded-full bg-white transition-transform ${
                        config.autoStart ? "translate-x-3.5" : "translate-x-0.5"
                      }`}
                    />
                  </span>
                </button>

                {/* Collapsible duration customization */}
                {showPomoSettings && (
                  <div
                    className={`mt-2.5 grid w-full grid-cols-3 gap-2 rounded-2xl border p-2.5 ${tokens.subSurface}`}
                  >
                    {(
                      [
                        {
                          key: "focusMinutes",
                          label: "Focus",
                          max: 120,
                        },
                        {
                          key: "shortBreakMinutes",
                          label: "Short",
                          max: 60,
                        },
                        {
                          key: "longBreakMinutes",
                          label: "Long",
                          max: 90,
                        },
                      ] as const
                    ).map((item) => (
                      <label
                        key={item.key}
                        className="flex flex-col items-center gap-1"
                      >
                        <span
                          className={`text-[10px] font-medium tracking-wide uppercase ${tokens.mutedText}`}
                        >
                          {item.label} (m)
                        </span>
                        <input
                          type="number"
                          min={1}
                          max={item.max}
                          value={config[item.key]}
                          onChange={(e) =>
                            handleUpdatePomoDuration(item.key, e.target.value)
                          }
                          className={`h-7 w-full rounded-lg border px-2 text-center text-xs font-medium tabular-nums focus:outline-none ${tokens.input}`}
                        />
                      </label>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* TIMER TAB */}
            {activeTab === "timer" && (
              <div className="flex flex-col items-center">
                {/* Quick Preset Chips */}
                <div className="mb-3.5 flex w-full flex-wrap items-center justify-center gap-1.5">
                  {TIMER_PRESETS_MIN.map((preset) => {
                    const isSelected =
                      !timerRunning &&
                      timerDurationMs === preset * 60_000 &&
                      timerRemainingMs === preset * 60_000;
                    return (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => handleSelectTimerPreset(preset)}
                        className={`cursor-pointer rounded-full border px-2.5 py-1 text-[11px] font-medium tabular-nums transition-colors ${
                          isSelected
                            ? "border-amber-400/40 bg-amber-400/15 text-amber-200"
                            : `${tokens.subSurface} ${tokens.secondaryText} hover:border-white/20 hover:bg-white/10 hover:text-white`
                        }`}
                      >
                        {preset}m
                      </button>
                    );
                  })}
                </div>

                {/* Active Countdown or Editable Minute/Second Inputs */}
                <div
                  className={`mb-3.5 flex w-full flex-col items-center rounded-2xl border px-4 py-4 ${tokens.subSurface}`}
                >
                  {timerRunning || timerIsActiveOrPaused ? (
                    <>
                      <span className="text-4xl leading-none font-semibold tracking-tight tabular-nums text-white">
                        {formatCountdown(timerRemainingMs)}
                      </span>
                      <div className="mt-3.5 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                        <div
                          className="h-full rounded-full bg-amber-400 transition-[width] duration-200 ease-out"
                          style={{ width: `${Math.round(timerProgress * 100)}%` }}
                        />
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="flex items-center gap-2">
                        <label className="flex flex-col items-center gap-1">
                          <input
                            type="text"
                            inputMode="numeric"
                            aria-label="Timer minutes"
                            value={timerInputMin}
                            onChange={(e) => handleTimerMinChange(e.target.value)}
                            onBlur={() =>
                              setTimerInputMin((prev) =>
                                prev.length === 0 ? "0" : prev,
                              )
                            }
                            className={`h-12 w-18 rounded-xl border text-center text-2xl font-semibold tabular-nums focus:outline-none ${tokens.input}`}
                          />
                          <span
                            className={`text-[10px] font-medium tracking-wider uppercase ${tokens.mutedText}`}
                          >
                            Min
                          </span>
                        </label>

                        <span className="-translate-y-2.5 text-2xl font-semibold text-white/50">
                          :
                        </span>

                        <label className="flex flex-col items-center gap-1">
                          <input
                            type="text"
                            inputMode="numeric"
                            aria-label="Timer seconds"
                            value={timerInputSec}
                            onChange={(e) => handleTimerSecChange(e.target.value)}
                            onBlur={() =>
                              setTimerInputSec((prev) =>
                                prev.padStart(2, "0").slice(-2),
                              )
                            }
                            className={`h-12 w-18 rounded-xl border text-center text-2xl font-semibold tabular-nums focus:outline-none ${tokens.input}`}
                          />
                          <span
                            className={`text-[10px] font-medium tracking-wider uppercase ${tokens.mutedText}`}
                          >
                            Sec
                          </span>
                        </label>
                      </div>

                      {timerCompleted && (
                        <span className="mt-2.5 rounded-full border border-amber-400/35 bg-amber-400/15 px-2.5 py-0.5 text-[11px] font-medium text-amber-200">
                          Time&apos;s up
                        </span>
                      )}
                    </>
                  )}
                </div>

                {/* Controls */}
                <div className="flex items-center justify-center gap-2.5">
                  <button
                    type="button"
                    onClick={handleResetTimer}
                    aria-label="Reset timer"
                    title="Reset"
                    className={`flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border transition-colors hover:border-white/25 hover:bg-white/10 hover:text-white ${tokens.subSurface} ${tokens.mutedText}`}
                  >
                    <RotateCcw className="h-4 w-4" />
                  </button>

                  <button
                    type="button"
                    onClick={handleToggleTimer}
                    disabled={timerDurationMs <= 0}
                    aria-label={timerRunning ? "Pause timer" : "Start timer"}
                    className="flex h-10 min-w-[116px] cursor-pointer items-center justify-center gap-1.5 rounded-full bg-white px-5 text-xs font-semibold text-zinc-950 transition-transform hover:bg-zinc-100 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {timerRunning ? (
                      <>
                        <Pause className="h-3.5 w-3.5 fill-current" />
                        Pause
                      </>
                    ) : (
                      <>
                        <Play className="h-3.5 w-3.5 fill-current" />
                        {timerIsActiveOrPaused ? "Resume" : "Start"}
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}

            {/* STOPWATCH TAB */}
            {activeTab === "stopwatch" && (
              <div className="flex flex-col items-center">
                <div
                  className={`mb-3.5 flex w-full items-center justify-center rounded-2xl border px-4 py-5 ${tokens.subSurface}`}
                >
                  <span className="text-[34px] leading-none font-semibold tracking-tight tabular-nums text-white">
                    {formatStopwatch(swElapsedMs)}
                  </span>
                </div>

                {/* Controls */}
                <div className="mb-3 flex items-center justify-center gap-2.5">
                  <button
                    type="button"
                    onClick={handleResetStopwatch}
                    disabled={!swIsActiveOrPaused && swLaps.length === 0}
                    aria-label="Reset stopwatch"
                    title="Reset"
                    className={`flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border transition-colors hover:border-white/25 hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-40 ${tokens.subSurface} ${tokens.mutedText}`}
                  >
                    <RotateCcw className="h-4 w-4" />
                  </button>

                  <button
                    type="button"
                    onClick={handleToggleStopwatch}
                    aria-label={swRunning ? "Pause stopwatch" : "Start stopwatch"}
                    className="flex h-10 min-w-[108px] cursor-pointer items-center justify-center gap-1.5 rounded-full bg-white px-5 text-xs font-semibold text-zinc-950 transition-transform hover:bg-zinc-100 active:scale-[0.98]"
                  >
                    {swRunning ? (
                      <>
                        <Pause className="h-3.5 w-3.5 fill-current" />
                        Pause
                      </>
                    ) : (
                      <>
                        <Play className="h-3.5 w-3.5 fill-current" />
                        {swElapsedMs > 0 ? "Resume" : "Start"}
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={handleLapStopwatch}
                    disabled={!swRunning && swElapsedMs <= 0}
                    aria-label="Record lap"
                    title="Lap"
                    className={`flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border transition-colors hover:border-white/25 hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-40 ${tokens.subSurface} ${tokens.mutedText}`}
                  >
                    <Flag className="h-3.5 w-3.5" />
                  </button>
                </div>

                {/* Scrollable Lap Splits */}
                {swLaps.length > 0 && (
                  <div
                    className={`bento-scroll flex max-h-36 w-full flex-col gap-1 overflow-y-auto rounded-2xl border p-2 ${tokens.subSurface}`}
                  >
                    {swLaps.map((lap) => {
                      const isFastest = lap.id === fastestLapId;
                      const isSlowest = lap.id === slowestLapId;
                      return (
                        <div
                          key={lap.id}
                          className="flex items-center justify-between rounded-xl px-2.5 py-1.5 text-[11px] tabular-nums hover:bg-white/[0.05]"
                        >
                          <span
                            className={`font-medium ${
                              isFastest
                                ? "text-emerald-300"
                                : isSlowest
                                  ? "text-rose-300"
                                  : tokens.mutedText
                            }`}
                          >
                            Lap {lap.index}
                          </span>
                          <span className={tokens.secondaryText}>
                            +{formatStopwatch(lap.splitMs)}
                          </span>
                          <span className="font-semibold text-white">
                            {formatStopwatch(lap.totalMs)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
