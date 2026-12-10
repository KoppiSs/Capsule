import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  AlignLeft,
  Disc3,
  History,
  Loader2,
  LocateFixed,
  Music2,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Trash2,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useClampedPopoverOffset } from "../../hooks/useClampedPopoverOffset";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useTauriEvents } from "../../hooks/useTauriEvents";
import {
  fetchLyrics,
  findActiveCueIndex,
  type LyricsResult,
} from "../../services/lyricsApi";
import {
  getActiveMediaVolume,
  getMediaState,
  isTauriRuntime,
  mediaCycleRepeat,
  mediaNext,
  mediaPlayPause,
  mediaPrev,
  mediaSeek,
  mediaToggleShuffle,
  setActiveMediaMute,
  setActiveMediaVolume,
} from "../../services/tauriBridge";
import type {
  ActiveMediaVolumePayload,
  MasterVolumePayload,
  MediaHistoryItem,
  MediaRepeatMode,
  MediaUpdatePayload,
} from "../../types/dashboard";
import { BENTO_SPRING, BentoPill, useBentoTheme } from "../layout/BentoPill";

interface MediaWidgetProps {
  isOpen: boolean;
  onToggle: () => void;
}

type PopoverTab = "player" | "lyrics" | "history";

const INITIAL_MEDIA: MediaUpdatePayload = {
  title: "",
  artist: "",
  albumTitle: null,
  sourceAppId: null,
  sourceAppName: null,
  isPlaying: false,
  playbackStatus: "stopped",
  thumbnail: null,
  hasSession: false,
  positionSecs: 0,
  durationSecs: 0,
  timelineUpdatedAtMs: 0,
  canShuffle: false,
  canRepeat: false,
  shuffleEnabled: null,
  repeatMode: null,
};

const VOLUME_DEBOUNCE_MS = 50;
const LOCAL_VOLUME_ECHO_GUARD_MS = 220;
const ACTIVE_VOLUME_POLL_MS = 2000;
const TIMELINE_TICK_MS = 120;
const MAX_HISTORY_ITEMS = 15;
const HISTORY_RELATIVE_TICK_MS = 30_000;

function formatTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "0:00";
  }
  const whole = Math.floor(seconds);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function formatHistoryRelativeTime(playedAtMs: number, nowMs: number): string {
  const diffMs = Math.max(0, nowMs - playedAtMs);
  if (diffMs < 60_000) {
    return "Just now";
  }
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) {
    return `${mins}m ago`;
  }
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  if (days < 7) {
    return `${days}d ago`;
  }
  return new Date(playedAtMs).toLocaleDateString([], {
    month: "short",
    day: "numeric",
  });
}

function makeTrackHistoryKey(artist: string, title: string): string {
  return `${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}`;
}

function normalizeStoredHistory(raw: unknown): MediaHistoryItem[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: MediaHistoryItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const candidate = entry as Partial<MediaHistoryItem>;
    const title = typeof candidate.title === "string" ? candidate.title.trim() : "";
    const artist = typeof candidate.artist === "string" ? candidate.artist.trim() : "";
    if (!title) {
      continue;
    }
    const key = makeTrackHistoryKey(artist, title);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const albumTitle =
      typeof candidate.albumTitle === "string" && candidate.albumTitle.trim().length > 0
        ? candidate.albumTitle.trim()
        : null;
    const playedAt =
      typeof candidate.playedAt === "number" && Number.isFinite(candidate.playedAt)
        ? candidate.playedAt
        : Date.now();
    result.push({
      id: typeof candidate.id === "string" && candidate.id ? candidate.id : key,
      title,
      artist,
      albumTitle,
      playedAt,
    });
    if (result.length >= MAX_HISTORY_ITEMS) {
      break;
    }
  }
  return result;
}

function computeInterpolatedPosition(media: MediaUpdatePayload, nowMs: number): number {
  const base = Number.isFinite(media.positionSecs) ? Math.max(0, media.positionSecs) : 0;
  const duration = Number.isFinite(media.durationSecs) ? Math.max(0, media.durationSecs) : 0;

  if (!media.isPlaying || media.timelineUpdatedAtMs <= 0) {
    return duration > 0 ? Math.min(duration, base) : base;
  }

  const elapsedSecs = Math.max(0, (nowMs - media.timelineUpdatedAtMs) / 1000);
  const next = base + elapsedSecs;
  return duration > 0 ? Math.min(duration, next) : next;
}

function nextLocalRepeatMode(mode: MediaRepeatMode | null): MediaRepeatMode {
  if (mode === "List") return "Track";
  if (mode === "Track") return "None";
  return "List";
}

function repeatLabel(mode: MediaRepeatMode | null): string {
  if (mode === "Track") return "Repeat: Track";
  if (mode === "List") return "Repeat: All";
  return "Repeat: Off";
}

export function MediaWidget({ isOpen, onToggle }: MediaWidgetProps) {
  const { tokens } = useBentoTheme();
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const popoverShiftX = useClampedPopoverOffset({
    isOpen,
    anchorRef,
    popoverRef,
    align: "center",
  });

  const [media, setMedia] = useState<MediaUpdatePayload>(INITIAL_MEDIA);
  const [thumbnailError, setThumbnailError] = useState<boolean>(false);
  const [volume, setVolume] = useState<number>(50);
  const [muted, setMuted] = useState<boolean>(false);
  const [volumeTargetName, setVolumeTargetName] = useState<string>("System Volume");
  const [isHoveringVolume, setIsHoveringVolume] = useState<boolean>(false);
  const [isDraggingVolume, setIsDraggingVolume] = useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<PopoverTab>("player");
  const [interpolatedPos, setInterpolatedPos] = useState<number>(0);
  const [isScrubbing, setIsScrubbing] = useState<boolean>(false);
  const [scrubPos, setScrubPos] = useState<number>(0);

  const [rawHistory, setRawHistory] = useLocalStorage<MediaHistoryItem[]>(
    "desktop-widget:media-history",
    [],
  );
  const history = useMemo(() => normalizeStoredHistory(rawHistory), [rawHistory]);
  const [historyNowMs, setHistoryNowMs] = useState<number>(() => Date.now());

  const [lyrics, setLyrics] = useState<LyricsResult | null>(null);
  const [isLoadingLyrics, setIsLoadingLyrics] = useState<boolean>(false);
  const [lyricsError, setLyricsError] = useState<string | null>(null);
  const [isLyricsAutoTrackPaused, setIsLyricsAutoTrackPaused] = useState<boolean>(false);

  const lastNonZeroVolumeRef = useRef<number>(50);
  const volumeDebounceTimerRef = useRef<number | null>(null);
  const isDraggingVolumeRef = useRef<boolean>(false);
  const lastLocalVolumeWriteAtRef = useRef<number>(0);
  const isAppSpecificVolumeRef = useRef<boolean>(false);
  const sourceAppIdRef = useRef<string | null>(null);
  const lastLoggedTrackKeyRef = useRef<string | null>(null);

  sourceAppIdRef.current = media.sourceAppId;

  const lyricsScrollRef = useRef<HTMLDivElement | null>(null);
  const activeCueElRef = useRef<HTMLButtonElement | null>(null);
  const hasInitialLyricsSnapRef = useRef<boolean>(false);

  const applyActiveVolumePayload = useCallback((payload: ActiveMediaVolumePayload) => {
    const pct = Math.max(0, Math.min(100, Math.round(payload.volume * 100)));
    if (pct > 0) {
      lastNonZeroVolumeRef.current = pct;
    }
    isAppSpecificVolumeRef.current = payload.isAppSpecific;
    setVolumeTargetName(
      payload.isAppSpecific && payload.targetName.trim().length > 0
        ? payload.targetName
        : "System Volume",
    );

    if (
      isDraggingVolumeRef.current ||
      Date.now() - lastLocalVolumeWriteAtRef.current < LOCAL_VOLUME_ECHO_GUARD_MS
    ) {
      return;
    }

    setVolume(pct);
    setMuted(payload.muted);
  }, []);

  const handleMediaUpdate = useCallback((payload: MediaUpdatePayload) => {
    setThumbnailError(false);
    setMedia(payload);
    setInterpolatedPos(computeInterpolatedPosition(payload, Date.now()));
  }, []);

  const handleMasterVolumeChange = useCallback(
    (payload: MasterVolumePayload) => {
      // Only mirror OS master-volume push events when we are in System Volume fallback mode.
      if (isAppSpecificVolumeRef.current) {
        return;
      }

      const clamped = Math.max(0, Math.min(100, payload.level));
      if (clamped > 0) {
        lastNonZeroVolumeRef.current = clamped;
      }

      if (
        isDraggingVolumeRef.current ||
        Date.now() - lastLocalVolumeWriteAtRef.current <
          LOCAL_VOLUME_ECHO_GUARD_MS
      ) {
        return;
      }

      setVolume(clamped);
      setMuted(payload.muted);
    },
    [],
  );

  useTauriEvents({
    onMediaUpdate: handleMediaUpdate,
    onMasterVolumeChange: handleMasterVolumeChange,
  });

  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }

    let cancelled = false;

    void getMediaState()
      .then((snapshot) => {
        if (!cancelled && snapshot) {
          setThumbnailError(false);
          setMedia(snapshot);
          setInterpolatedPos(computeInterpolatedPosition(snapshot, Date.now()));
        }
      })
      .catch(() => {
        // Ignore startup errors when media backend is still initializing.
      });

    return () => {
      cancelled = true;
    };
  }, []);

  // Sync and periodically poll the active media app's WASAPI volume (falling back
  // to Windows master volume when no matching app audio session exists).
  const activeSourceAppId = media.hasSession ? media.sourceAppId : null;
  useEffect(() => {
    if (!isTauriRuntime()) {
      setVolumeTargetName(
        media.hasSession && media.sourceAppName
          ? media.sourceAppName
          : "System Volume",
      );
      return;
    }

    let cancelled = false;

    const refreshVolume = () => {
      void getActiveMediaVolume(activeSourceAppId)
        .then((payload) => {
          if (!cancelled && payload) {
            applyActiveVolumePayload(payload);
          }
        })
        .catch(() => {
          // Ignore transient audio endpoint errors.
        });
    };

    refreshVolume();
    const timer = window.setInterval(refreshVolume, ACTIVE_VOLUME_POLL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeSourceAppId, applyActiveVolumePayload, media.hasSession, media.sourceAppName]);

  useEffect(() => {
    return () => {
      if (volumeDebounceTimerRef.current !== null) {
        window.clearTimeout(volumeDebounceTimerRef.current);
      }
    };
  }, []);

  // Smoothly interpolate playback position locally while playing so browser
  // media (which only emits sparse SMTC timeline events) stays fluid.
  useEffect(() => {
    setInterpolatedPos(computeInterpolatedPosition(media, Date.now()));

    if (!media.isPlaying || !media.hasSession) {
      return;
    }

    const timer = window.setInterval(() => {
      setInterpolatedPos(computeInterpolatedPosition(media, Date.now()));
    }, TIMELINE_TICK_MS);

    return () => window.clearInterval(timer);
  }, [media]);

  // Keep relative timestamps fresh while viewing the History tab.
  useEffect(() => {
    if (!isOpen || activeTab !== "history") {
      return;
    }
    setHistoryNowMs(Date.now());
    const timer = window.setInterval(() => {
      setHistoryNowMs(Date.now());
    }, HISTORY_RELATIVE_TICK_MS);
    return () => window.clearInterval(timer);
  }, [activeTab, isOpen]);

  const trackTitle = media.title.trim();
  const trackArtist = media.artist.trim();
  const trackAlbum = media.albumTitle?.trim() || null;
  const activeTrackKey =
    media.hasSession && trackTitle
      ? makeTrackHistoryKey(trackArtist, trackTitle)
      : null;

  // Automatically log track changes into a deduplicated rolling history list
  // (up to 15 items, persisted without base64 artwork).
  useEffect(() => {
    if (!media.hasSession || !trackTitle || !activeTrackKey) {
      return;
    }

    const isNewTrack = lastLoggedTrackKeyRef.current !== activeTrackKey;
    if (isNewTrack) {
      lastLoggedTrackKeyRef.current = activeTrackKey;
      const now = Date.now();
      setHistoryNowMs(now);
      setRawHistory((prev) => {
        const list = normalizeStoredHistory(prev);
        const existing = list.find(
          (item) => makeTrackHistoryKey(item.artist, item.title) === activeTrackKey,
        );
        const nextEntry: MediaHistoryItem = {
          id: activeTrackKey,
          title: trackTitle,
          artist: trackArtist,
          albumTitle: trackAlbum ?? existing?.albumTitle ?? null,
          playedAt: now,
        };
        const remaining = list.filter(
          (item) => makeTrackHistoryKey(item.artist, item.title) !== activeTrackKey,
        );
        return [nextEntry, ...remaining].slice(0, MAX_HISTORY_ITEMS);
      });
    } else if (trackAlbum) {
      // Enrich the top history entry if albumTitle arrives slightly after track title.
      setRawHistory((prev) => {
        const list = normalizeStoredHistory(prev);
        if (
          list.length === 0 ||
          makeTrackHistoryKey(list[0].artist, list[0].title) !== activeTrackKey ||
          list[0].albumTitle === trackAlbum
        ) {
          return prev;
        }
        return [{ ...list[0], albumTitle: trackAlbum }, ...list.slice(1)];
      });
    }
  }, [activeTrackKey, media.hasSession, setRawHistory, trackAlbum, trackArtist, trackTitle]);

  // Fetch and cache LRCLIB lyrics on track change.
  const trackDurationRef = useRef<number>(media.durationSecs);
  trackDurationRef.current = media.durationSecs;

  useEffect(() => {
    setIsLyricsAutoTrackPaused(false);
    hasInitialLyricsSnapRef.current = false;
    if (!media.hasSession || !trackTitle) {
      setLyrics(null);
      setIsLoadingLyrics(false);
      setLyricsError(null);
      return;
    }

    const controller = new AbortController();
    setIsLoadingLyrics(true);
    setLyricsError(null);

    void fetchLyrics(
      trackTitle,
      trackArtist,
      trackDurationRef.current > 0 ? trackDurationRef.current : undefined,
      controller.signal,
    )
      .then((result) => {
        if (!controller.signal.aborted) {
          setLyrics(result);
          setIsLoadingLyrics(false);
        }
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        if (!controller.signal.aborted) {
          setLyrics(null);
          setLyricsError("Could not load lyrics");
          setIsLoadingLyrics(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [media.hasSession, trackTitle, trackArtist]);

  const effectivePosition = isScrubbing ? scrubPos : interpolatedPos;
  const durationSecs = Math.max(0, media.durationSecs);
  const canSeek = media.hasSession && durationSecs > 0;
  const progressPercent =
    durationSecs > 0
      ? Math.max(0, Math.min(100, (effectivePosition / durationSecs) * 100))
      : 0;

  const activeCueIndex = useMemo(() => {
    if (!lyrics || lyrics.status !== "synced") {
      return -1;
    }
    return findActiveCueIndex(lyrics.cues, effectivePosition);
  }, [lyrics, effectivePosition]);

  const scrollToActiveCue = useCallback((behavior: ScrollBehavior = "smooth") => {
    const container = lyricsScrollRef.current;
    const activeEl = activeCueElRef.current;
    if (!container || !activeEl) {
      return;
    }

    const targetTop = Math.max(
      0,
      activeEl.offsetTop - container.clientHeight / 2 + activeEl.clientHeight / 2,
    );

    container.scrollTo({
      top: targetTop,
      behavior,
    });
  }, []);

  // Reset tracking state whenever the Lyrics tab is closed so reopening snaps
  // cleanly to the live line and continues tracking automatically.
  useEffect(() => {
    if (!isOpen || activeTab !== "lyrics") {
      setIsLyricsAutoTrackPaused(false);
      hasInitialLyricsSnapRef.current = false;
    }
  }, [activeTab, isOpen]);

  // Keep the active lyric line centered while tracking is active.
  // On initial open, snap immediately on the next frame once layout is measured
  // so long jumps into a track never race with smooth scrolling.
  useEffect(() => {
    if (
      !isOpen ||
      activeTab !== "lyrics" ||
      isLyricsAutoTrackPaused ||
      activeCueIndex < 0
    ) {
      return;
    }

    if (!hasInitialLyricsSnapRef.current) {
      const rafId = window.requestAnimationFrame(() => {
        scrollToActiveCue("auto");
        hasInitialLyricsSnapRef.current = true;
      });
      return () => window.cancelAnimationFrame(rafId);
    }

    scrollToActiveCue("smooth");
  }, [
    activeCueIndex,
    activeTab,
    isLyricsAutoTrackPaused,
    isOpen,
    lyrics,
    scrollToActiveCue,
  ]);

  const handlePauseLyricsTracking = () => {
    if (lyrics?.status === "synced" && activeCueIndex >= 0) {
      setIsLyricsAutoTrackPaused(true);
    }
  };

  const handleResumeLyricsTracking = () => {
    setIsLyricsAutoTrackPaused(false);
    hasInitialLyricsSnapRef.current = true;
    scrollToActiveCue("smooth");
  };

  const effectiveVolume = muted ? 0 : volume;
  const hasTrackTitle = trackTitle.length > 0;
  const displayTitle = hasTrackTitle ? media.title : "No media playing";
  const displayArtist = trackArtist;
  const showThumbnail = Boolean(media.thumbnail) && !thumbnailError;

  const scheduleActiveVolumeSync = useCallback((nextLevel: number) => {
    if (volumeDebounceTimerRef.current !== null) {
      window.clearTimeout(volumeDebounceTimerRef.current);
    }
    lastLocalVolumeWriteAtRef.current = Date.now();
    volumeDebounceTimerRef.current = window.setTimeout(() => {
      volumeDebounceTimerRef.current = null;
      lastLocalVolumeWriteAtRef.current = Date.now();
      void setActiveMediaVolume(sourceAppIdRef.current, nextLevel / 100)
        .then((payload) => {
          if (payload) {
            isAppSpecificVolumeRef.current = payload.isAppSpecific;
            setVolumeTargetName(
              payload.isAppSpecific && payload.targetName.trim().length > 0
                ? payload.targetName
                : "System Volume",
            );
          }
        })
        .catch(() => {
          // Ignore transient audio endpoint failures while scrubbing.
        });
    }, VOLUME_DEBOUNCE_MS);
  }, []);

  const handleToggleMute = () => {
    if (volumeDebounceTimerRef.current !== null) {
      window.clearTimeout(volumeDebounceTimerRef.current);
      volumeDebounceTimerRef.current = null;
    }
    lastLocalVolumeWriteAtRef.current = Date.now();
    const appId = sourceAppIdRef.current;

    if (effectiveVolume === 0) {
      const restored =
        volume > 0
          ? volume
          : lastNonZeroVolumeRef.current > 0
            ? lastNonZeroVolumeRef.current
            : 50;
      setVolume(restored);
      setMuted(false);
      if (muted) {
        void setActiveMediaMute(appId, false).catch(() => {});
      }
      if (volume === 0) {
        void setActiveMediaVolume(appId, restored / 100).catch(() => {});
      }
    } else {
      lastNonZeroVolumeRef.current = effectiveVolume;
      setMuted(true);
      void setActiveMediaMute(appId, true).catch(() => {});
    }
  };

  const handleVolumeChange = (nextVolume: number) => {
    const clamped = Math.max(0, Math.min(100, nextVolume));
    if (clamped > 0) {
      lastNonZeroVolumeRef.current = clamped;
    }
    setVolume(clamped);
    setMuted(clamped === 0);
    scheduleActiveVolumeSync(clamped);
  };

  const volumeTooltip =
    muted || effectiveVolume === 0
      ? `${volumeTargetName} • Muted`
      : `${volumeTargetName} • ${effectiveVolume}%`;

  const handlePrev = () => {
    void mediaPrev().catch(() => {});
  };

  const handlePlayPause = () => {
    if (!isTauriRuntime()) {
      setMedia((prev) => ({
        ...prev,
        isPlaying: !prev.isPlaying,
        playbackStatus: prev.isPlaying ? "paused" : "playing",
        timelineUpdatedAtMs: Date.now(),
      }));
      return;
    }
    void mediaPlayPause().catch(() => {});
  };

  const handleNext = () => {
    void mediaNext().catch(() => {});
  };

  const commitSeek = useCallback(
    (targetSecs: number) => {
      const clamped =
        durationSecs > 0
          ? Math.max(0, Math.min(durationSecs, targetSecs))
          : Math.max(0, targetSecs);

      setInterpolatedPos(clamped);
      setMedia((prev) => ({
        ...prev,
        positionSecs: clamped,
        timelineUpdatedAtMs: Date.now(),
      }));

      if (isTauriRuntime()) {
        void mediaSeek(clamped).catch(() => {});
      }
    },
    [durationSecs],
  );

  const handleToggleShuffle = () => {
    if (!media.hasSession || !media.canShuffle) {
      return;
    }
    if (!isTauriRuntime()) {
      setMedia((prev) => ({
        ...prev,
        shuffleEnabled: !(prev.shuffleEnabled ?? false),
      }));
      return;
    }
    void mediaToggleShuffle().catch(() => {});
  };

  const handleCycleRepeat = () => {
    if (!media.hasSession || !media.canRepeat) {
      return;
    }
    if (!isTauriRuntime()) {
      setMedia((prev) => ({
        ...prev,
        repeatMode: nextLocalRepeatMode(prev.repeatMode),
      }));
      return;
    }
    void mediaCycleRepeat().catch(() => {});
  };

  const handleClearHistory = () => {
    setRawHistory([]);
  };

  const renderSeekBar = (compact = false) => (
    <div className={compact ? "space-y-1" : "space-y-1.5"}>
      <div className="group/seek relative flex h-4 items-center">
        <div className="pointer-events-none relative h-1.5 w-full overflow-hidden rounded-full bg-white/15">
          <div
            className="h-full rounded-full bg-gradient-to-r from-sky-400 to-indigo-400"
            style={{ width: `${progressPercent}%` }}
          />
        </div>
        <span
          aria-hidden="true"
          style={{ left: `${progressPercent}%` }}
          className={`pointer-events-none absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow transition-transform duration-150 ${
            canSeek
              ? isScrubbing
                ? "scale-125"
                : "group-hover/seek:scale-125"
              : "opacity-40"
          }`}
        />
        <input
          type="range"
          min={0}
          max={durationSecs > 0 ? durationSecs : 1}
          step={0.1}
          value={durationSecs > 0 ? effectivePosition : 0}
          disabled={!canSeek}
          aria-label="Seek playback position"
          onPointerDown={() => {
            if (!canSeek) return;
            setIsScrubbing(true);
            setScrubPos(interpolatedPos);
          }}
          onChange={(e) => {
            const val = Number(e.target.value);
            if (isScrubbing) {
              setScrubPos(val);
            } else {
              commitSeek(val);
            }
          }}
          onPointerUp={(e) => {
            if (!isScrubbing) return;
            const val = Number((e.target as HTMLInputElement).value);
            setIsScrubbing(false);
            commitSeek(val);
          }}
          onPointerCancel={() => {
            setIsScrubbing(false);
          }}
          onBlur={() => {
            if (isScrubbing) {
              setIsScrubbing(false);
              commitSeek(scrubPos);
            }
          }}
          className="absolute inset-0 h-4 w-full cursor-pointer opacity-0 disabled:cursor-default"
        />
      </div>
      <div
        className={`flex items-center justify-between text-[10px] font-medium tabular-nums ${tokens.mutedText}`}
      >
        <span>{formatTimestamp(effectivePosition)}</span>
        <span>{durationSecs > 0 ? formatTimestamp(durationSecs) : "--:--"}</span>
      </div>
    </div>
  );

  return (
    <div
      ref={anchorRef}
      className={`relative w-[300px] min-w-[300px] max-w-[300px] shrink-0 ${isOpen ? "z-50" : "z-30"}`}
    >
      <div
        role="button"
        tabIndex={0}
        aria-expanded={isOpen}
        aria-label="Toggle expanded media player and lyrics"
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggle();
          }
        }}
        className="w-full cursor-pointer outline-none"
      >
        <BentoPill
          className={`w-full gap-3 px-3 ${isOpen ? tokens.nestedCapsuleActive : ""}`}
        >
          <motion.div
            animate={media.isPlaying ? { rotate: 360 } : { rotate: 0 }}
            transition={
              media.isPlaying
                ? { repeat: Infinity, duration: 9, ease: "linear" }
                : { duration: 0.3 }
            }
            className={`flex h-[42px] w-[42px] shrink-0 items-center justify-center overflow-hidden rounded-full ring-1 ring-white/20 shadow-md ${
              showThumbnail
                ? "bg-zinc-900"
                : media.hasSession
                  ? "bg-gradient-to-br from-sky-400 to-indigo-500"
                  : "bg-gradient-to-br from-zinc-700 to-zinc-800"
            }`}
          >
            {showThumbnail ? (
              <img
                src={media.thumbnail ?? undefined}
                alt={hasTrackTitle ? `${displayTitle} cover art` : "Album art"}
                onError={() => setThumbnailError(true)}
                className="h-full w-full object-cover"
              />
            ) : (
              <Disc3 className="h-5 w-5 text-white/90" />
            )}
          </motion.div>

          <div className="flex min-w-0 flex-1 flex-col justify-center gap-1">
            <div
              title={
                displayArtist
                  ? `${displayTitle} — ${displayArtist}`
                  : displayTitle
              }
              className="truncate text-xs font-semibold text-white"
            >
              <span className={hasTrackTitle ? "text-white" : "text-white/70"}>
                {displayTitle}
              </span>
              {displayArtist ? (
                <span className={`font-medium ${tokens.mutedText}`}>
                  {" "}
                  — {displayArtist}
                </span>
              ) : null}
            </div>

            <div
              className="flex items-center gap-1.5"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                onClick={handlePrev}
                aria-label="Previous track"
                className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
              >
                <SkipBack className="h-3 w-3" />
              </button>

              <button
                type="button"
                onClick={handlePlayPause}
                aria-label={media.isPlaying ? "Pause" : "Play"}
                className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full bg-white/15 p-0 leading-none text-white transition-colors hover:bg-white/25"
              >
                {media.isPlaying ? (
                  <Pause className="block h-3 w-3 fill-current" />
                ) : (
                  <Play className="block h-3 w-3 fill-current" />
                )}
              </button>

              <button
                type="button"
                onClick={handleNext}
                aria-label="Next track"
                className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
              >
                <SkipForward className="h-3 w-3" />
              </button>

              <span className={`mx-0.5 h-3 w-px shrink-0 ${tokens.divider}`} />

              <div
                className="relative flex min-w-0 flex-1 items-center gap-1.5"
                onMouseEnter={() => setIsHoveringVolume(true)}
                onMouseLeave={() => setIsHoveringVolume(false)}
              >
                <button
                  type="button"
                  onClick={handleToggleMute}
                  aria-label={
                    muted
                      ? `Unmute ${volumeTargetName}`
                      : `Mute ${volumeTargetName}`
                  }
                  className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
                >
                  {effectiveVolume === 0 ? (
                    <VolumeX className="h-3 w-3 text-zinc-400" />
                  ) : (
                    <Volume2 className="h-3 w-3" />
                  )}
                </button>

                <input
                  type="range"
                  min={0}
                  max={100}
                  value={effectiveVolume}
                  aria-label={`${volumeTargetName} volume`}
                  onPointerDown={() => {
                    isDraggingVolumeRef.current = true;
                    setIsDraggingVolume(true);
                  }}
                  onPointerUp={() => {
                    isDraggingVolumeRef.current = false;
                    setIsDraggingVolume(false);
                    lastLocalVolumeWriteAtRef.current = Date.now();
                  }}
                  onPointerCancel={() => {
                    isDraggingVolumeRef.current = false;
                    setIsDraggingVolume(false);
                  }}
                  onBlur={() => {
                    isDraggingVolumeRef.current = false;
                    setIsDraggingVolume(false);
                  }}
                  onChange={(e) => handleVolumeChange(Number(e.target.value))}
                  className="bento-slider min-w-[56px] max-w-[110px] flex-1"
                />

                <AnimatePresence>
                  {(isHoveringVolume || isDraggingVolume) && !isOpen && (
                    <motion.div
                      initial={{ opacity: 0, y: -3, scale: 0.96 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: -2, scale: 0.96 }}
                      transition={{ duration: 0.14 }}
                      className="pointer-events-none absolute top-[calc(100%+10px)] left-1/2 z-50 -translate-x-1/2 whitespace-nowrap rounded-full border border-white/15 bg-zinc-950/90 px-2.5 py-0.5 text-[10px] font-medium tabular-nums text-zinc-100 shadow-lg backdrop-blur-xl"
                    >
                      {volumeTooltip}
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </div>
          </div>
        </BentoPill>
      </div>

      <AnimatePresence>
        {isOpen && (
          <motion.div
            ref={popoverRef}
            initial={{ opacity: 0, y: -10, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.96 }}
            transition={BENTO_SPRING}
            style={{ left: `calc(50% + ${popoverShiftX}px)` }}
            className={`${tokens.popover} pointer-events-auto absolute top-[calc(100%+14px)] z-50 flex w-[372px] max-w-[calc(100vw-24px)] -translate-x-1/2 flex-col gap-3 p-4 text-zinc-100`}
          >
            {/* Header & Tab Switcher */}
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    media.isPlaying
                      ? "bg-emerald-400"
                      : media.hasSession
                        ? "bg-amber-400/80"
                        : "bg-zinc-500"
                  }`}
                />
                <span className="truncate text-xs font-semibold tracking-wide text-white">
                  {media.isPlaying
                    ? "Now Playing"
                    : media.hasSession
                      ? "Paused"
                      : "Media"}
                </span>
              </div>

              <div
                role="tablist"
                aria-label="Media view mode"
                className={`flex shrink-0 items-center rounded-full border p-0.5 ${tokens.subSurface}`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "player"}
                  onClick={() => setActiveTab("player")}
                  className={`relative flex cursor-pointer items-center gap-1 rounded-full px-2 py-1 text-[10px] font-semibold transition-colors ${
                    activeTab === "player"
                      ? "text-white"
                      : `${tokens.mutedText} hover:text-white`
                  }`}
                >
                  {activeTab === "player" && (
                    <motion.span
                      layoutId="media-popover-tab-pill"
                      transition={BENTO_SPRING}
                      className="absolute inset-0 rounded-full bg-white/20 shadow-[inset_0_1px_0_rgba(255,255,255,0.24)]"
                    />
                  )}
                  <Music2 className="relative z-10 h-3 w-3" />
                  <span className="relative z-10">Player</span>
                </button>

                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "lyrics"}
                  onClick={() => setActiveTab("lyrics")}
                  className={`relative flex cursor-pointer items-center gap-1 rounded-full px-2 py-1 text-[10px] font-semibold transition-colors ${
                    activeTab === "lyrics"
                      ? "text-white"
                      : `${tokens.mutedText} hover:text-white`
                  }`}
                >
                  {activeTab === "lyrics" && (
                    <motion.span
                      layoutId="media-popover-tab-pill"
                      transition={BENTO_SPRING}
                      className="absolute inset-0 rounded-full bg-white/20 shadow-[inset_0_1px_0_rgba(255,255,255,0.24)]"
                    />
                  )}
                  <AlignLeft className="relative z-10 h-3 w-3" />
                  <span className="relative z-10">Lyrics</span>
                </button>

                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "history"}
                  onClick={() => setActiveTab("history")}
                  className={`relative flex cursor-pointer items-center gap-1 rounded-full px-2 py-1 text-[10px] font-semibold transition-colors ${
                    activeTab === "history"
                      ? "text-white"
                      : `${tokens.mutedText} hover:text-white`
                  }`}
                >
                  {activeTab === "history" && (
                    <motion.span
                      layoutId="media-popover-tab-pill"
                      transition={BENTO_SPRING}
                      className="absolute inset-0 rounded-full bg-white/20 shadow-[inset_0_1px_0_rgba(255,255,255,0.24)]"
                    />
                  )}
                  <History className="relative z-10 h-3 w-3" />
                  <span className="relative z-10">History</span>
                </button>
              </div>
            </div>

            {activeTab === "player" ? (
              <>
                {/* Album Cover & Track Metadata Card */}
                <div
                  className={`flex items-center gap-3.5 rounded-2xl border p-3 ${tokens.subSurface}`}
                >
                  <div
                    className={`flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden rounded-2xl ring-1 ring-white/15 shadow-lg ${
                      showThumbnail
                        ? "bg-zinc-900"
                        : media.hasSession
                          ? "bg-gradient-to-br from-sky-400/80 to-indigo-500/85"
                          : "bg-gradient-to-br from-zinc-800 to-zinc-900"
                    }`}
                  >
                    {showThumbnail ? (
                      <img
                        src={media.thumbnail ?? undefined}
                        alt={
                          hasTrackTitle ? `${displayTitle} artwork` : "Album art"
                        }
                        onError={() => setThumbnailError(true)}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <Music2 className="h-8 w-8 text-white/85" />
                    )}
                  </div>

                  <div className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
                    <h3
                      title={displayTitle}
                      className={`line-clamp-2 text-sm leading-snug font-semibold ${
                        hasTrackTitle ? "text-white" : "text-white/60"
                      }`}
                    >
                      {displayTitle}
                    </h3>
                    <p
                      title={displayArtist || undefined}
                      className={`truncate text-xs font-medium ${tokens.secondaryText}`}
                    >
                      {displayArtist ||
                        (media.hasSession
                          ? "Unknown artist"
                          : "Open Spotify, YouTube, or any media player")}
                    </p>
                    {trackAlbum && (
                      <div
                        title={trackAlbum}
                        className={`mt-0.5 flex min-w-0 items-center gap-1 text-[11px] leading-none ${tokens.mutedText}`}
                      >
                        <Disc3 className="h-3 w-3 shrink-0 -translate-y-[0.5px] opacity-70" />
                        <span className="truncate py-[1px] leading-tight">
                          {trackAlbum}
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                {/* Seekable Timeline */}
                {renderSeekBar(false)}

                {/* Expanded Transport Controls */}
                <div className="flex items-center justify-between px-2 pt-0.5">
                  <button
                    type="button"
                    onClick={handleToggleShuffle}
                    disabled={!media.hasSession || !media.canShuffle}
                    aria-label={
                      !media.canShuffle
                        ? "Shuffle (not supported by active player)"
                        : "Toggle shuffle"
                    }
                    aria-pressed={media.canShuffle && media.shuffleEnabled === true}
                    title={
                      !media.hasSession
                        ? "Shuffle"
                        : !media.canShuffle
                          ? "Not supported by active player"
                          : media.shuffleEnabled === true
                            ? "Shuffle: On"
                            : "Shuffle: Off"
                    }
                    className={`flex h-8 w-8 items-center justify-center rounded-full border transition-colors ${
                      !media.hasSession || !media.canShuffle
                        ? `${tokens.subSurface} ${tokens.mutedText} cursor-not-allowed opacity-35`
                        : media.shuffleEnabled === true
                          ? "cursor-pointer border-sky-400/45 bg-sky-500/20 text-sky-300 hover:border-sky-400/65 hover:bg-sky-500/30"
                          : `${tokens.subSurface} ${tokens.mutedText} cursor-pointer hover:border-white/25 hover:bg-white/10 hover:text-white`
                    }`}
                  >
                    <Shuffle className="h-3.5 w-3.5" />
                  </button>

                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      onClick={handlePrev}
                      disabled={!media.hasSession}
                      aria-label="Previous track"
                      className={`flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border transition-colors hover:border-white/25 hover:bg-white/10 hover:text-white disabled:cursor-default disabled:opacity-40 ${tokens.subSurface} ${tokens.secondaryText}`}
                    >
                      <SkipBack className="h-4 w-4" />
                    </button>

                    <motion.button
                      type="button"
                      whileTap={{ scale: 0.94 }}
                      transition={BENTO_SPRING}
                      onClick={handlePlayPause}
                      aria-label={media.isPlaying ? "Pause" : "Play"}
                      className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-full bg-white text-zinc-950 shadow-lg transition-transform hover:scale-105"
                    >
                      {media.isPlaying ? (
                        <Pause className="h-4 w-4 fill-current" />
                      ) : (
                        <Play className="ml-0.5 h-4 w-4 fill-current" />
                      )}
                    </motion.button>

                    <button
                      type="button"
                      onClick={handleNext}
                      disabled={!media.hasSession}
                      aria-label="Next track"
                      className={`flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border transition-colors hover:border-white/25 hover:bg-white/10 hover:text-white disabled:cursor-default disabled:opacity-40 ${tokens.subSurface} ${tokens.secondaryText}`}
                    >
                      <SkipForward className="h-4 w-4" />
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={handleCycleRepeat}
                    disabled={!media.hasSession || !media.canRepeat}
                    aria-label={
                      !media.canRepeat
                        ? "Repeat (not supported by active player)"
                        : repeatLabel(media.repeatMode)
                    }
                    title={
                      !media.hasSession
                        ? "Repeat"
                        : !media.canRepeat
                          ? "Not supported by active player"
                          : repeatLabel(media.repeatMode)
                    }
                    className={`flex h-8 w-8 items-center justify-center rounded-full border transition-colors ${
                      !media.hasSession || !media.canRepeat
                        ? `${tokens.subSurface} ${tokens.mutedText} cursor-not-allowed opacity-35`
                        : media.repeatMode === "List" || media.repeatMode === "Track"
                          ? "cursor-pointer border-sky-400/45 bg-sky-500/20 text-sky-300 hover:border-sky-400/65 hover:bg-sky-500/30"
                          : `${tokens.subSurface} ${tokens.mutedText} cursor-pointer hover:border-white/25 hover:bg-white/10 hover:text-white`
                    }`}
                  >
                    {media.repeatMode === "Track" ? (
                      <Repeat1 className="h-3.5 w-3.5" />
                    ) : (
                      <Repeat className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              </>
            ) : activeTab === "lyrics" ? (
              <>
                {/* Mini Track Strip + Timeline inside Lyrics View */}
                <div
                  className={`flex flex-col gap-2 rounded-2xl border p-2.5 ${tokens.subSurface}`}
                >
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-zinc-900 ring-1 ring-white/15">
                      {showThumbnail ? (
                        <img
                          src={media.thumbnail ?? undefined}
                          alt={displayTitle}
                          onError={() => setThumbnailError(true)}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <Music2 className="h-4 w-4 text-white/75" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-semibold text-white">
                        {displayTitle}
                      </div>
                      {(displayArtist || trackAlbum) && (
                        <div className={`truncate text-[10px] ${tokens.mutedText}`}>
                          {[displayArtist, trackAlbum].filter(Boolean).join(" · ")}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={handlePlayPause}
                      aria-label={media.isPlaying ? "Pause" : "Play"}
                      className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-white/15 text-white transition-colors hover:bg-white/25"
                    >
                      {media.isPlaying ? (
                        <Pause className="h-3 w-3 fill-current" />
                      ) : (
                        <Play className="ml-0.5 h-3 w-3 fill-current" />
                      )}
                    </button>
                  </div>
                  {renderSeekBar(true)}
                </div>

                {/* Live Synced Lyrics Viewport */}
                <div
                  className={`relative h-[236px] overflow-hidden rounded-2xl border py-2.5 pr-1 ${tokens.subSurface}`}
                >
                  <div
                    ref={lyricsScrollRef}
                    onWheel={handlePauseLyricsTracking}
                    onTouchMove={handlePauseLyricsTracking}
                    onPointerDown={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      // Detect clicking/dragging the vertical scrollbar track.
                      if (e.clientX >= rect.left + e.currentTarget.clientWidth) {
                        handlePauseLyricsTracking();
                      }
                    }}
                    onKeyDown={(e) => {
                      if (
                        e.key === "ArrowUp" ||
                        e.key === "ArrowDown" ||
                        e.key === "PageUp" ||
                        e.key === "PageDown" ||
                        e.key === "Home" ||
                        e.key === "End"
                      ) {
                        handlePauseLyricsTracking();
                      }
                    }}
                    className="bento-scroll relative flex h-full flex-col overflow-y-auto pl-3 pr-2"
                  >
                    {!media.hasSession || !hasTrackTitle ? (
                      <div
                        className={`flex flex-1 flex-col items-center justify-center gap-1.5 text-center text-xs ${tokens.mutedText}`}
                      >
                        <Music2 className="h-5 w-5 opacity-60" />
                        <span>Play a track to see live lyrics</span>
                      </div>
                    ) : isLoadingLyrics ? (
                      <div
                        className={`flex flex-1 items-center justify-center gap-2 text-xs ${tokens.mutedText}`}
                      >
                        <Loader2 className="h-4 w-4 animate-spin text-sky-300" />
                        <span>Searching LRCLIB lyrics…</span>
                      </div>
                    ) : lyricsError ? (
                      <div className="flex flex-1 items-center justify-center text-center text-xs text-rose-300/90">
                        {lyricsError}
                      </div>
                    ) : lyrics?.status === "synced" ? (
                      <div className="flex flex-col gap-1.5 py-6">
                        {lyrics.cues.map((cue, idx) => {
                          const isActive = idx === activeCueIndex;
                          const isPast = activeCueIndex >= 0 && idx < activeCueIndex;
                          return (
                            <button
                              key={`${cue.timeSecs}-${idx}`}
                              ref={isActive ? activeCueElRef : null}
                              type="button"
                              onClick={() => {
                                if (canSeek) {
                                  setIsLyricsAutoTrackPaused(false);
                                  commitSeek(cue.timeSecs);
                                }
                              }}
                              className={`w-full rounded-xl px-2 py-1 text-left transition-all duration-200 ${
                                canSeek ? "cursor-pointer hover:bg-white/[0.06]" : "cursor-default"
                              } ${
                                isActive
                                  ? "bg-white/[0.08] text-[13px] font-semibold text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]"
                                  : isPast
                                    ? "text-xs text-zinc-500"
                                    : "text-xs text-zinc-300/75"
                              }`}
                            >
                              {cue.text}
                            </button>
                          );
                        })}
                      </div>
                    ) : lyrics?.status === "plain" && lyrics.plainLyrics ? (
                      <div className="space-y-2 py-1">
                        <span className="inline-block rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-medium text-zinc-300">
                          Plain lyrics
                        </span>
                        <p className="whitespace-pre-line text-xs leading-relaxed text-zinc-200/90">
                          {lyrics.plainLyrics}
                        </p>
                      </div>
                    ) : lyrics?.status === "instrumental" ? (
                      <div
                        className={`flex flex-1 flex-col items-center justify-center gap-1.5 text-center text-xs ${tokens.mutedText}`}
                      >
                        <Music2 className="h-5 w-5 text-sky-300/80" />
                        <span>Instrumental track</span>
                      </div>
                    ) : (
                      <div
                        className={`flex flex-1 flex-col items-center justify-center gap-1 text-center text-xs ${tokens.mutedText}`}
                      >
                        <span>No lyrics found</span>
                        <span className="text-[10px] opacity-70">
                          Powered by LRCLIB
                        </span>
                      </div>
                    )}
                  </div>

                  <AnimatePresence>
                    {isLyricsAutoTrackPaused &&
                      lyrics?.status === "synced" &&
                      activeCueIndex >= 0 && (
                        <motion.button
                          type="button"
                          initial={{ opacity: 0, y: 8, scale: 0.94 }}
                          animate={{ opacity: 1, y: 0, scale: 1 }}
                          exit={{ opacity: 0, y: 6, scale: 0.94 }}
                          transition={BENTO_SPRING}
                          onClick={handleResumeLyricsTracking}
                          aria-label="Return to current lyric line and resume tracking"
                          className="absolute bottom-2.5 left-1/2 z-10 inline-flex -translate-x-1/2 cursor-pointer items-center gap-1.5 rounded-full border border-sky-400/45 bg-zinc-950/90 px-3 py-1 text-[10px] font-semibold text-sky-200 shadow-lg backdrop-blur-md transition-colors hover:border-sky-300/70 hover:bg-zinc-900 hover:text-white"
                        >
                          <LocateFixed className="h-3 w-3 shrink-0" />
                          <span>Sync to current</span>
                        </motion.button>
                      )}
                  </AnimatePresence>
                </div>
              </>
            ) : (
              /* Recently Played History Tab */
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between px-0.5">
                  <div className="flex items-center gap-1.5">
                    <span className={`text-[11px] font-medium ${tokens.secondaryText}`}>
                      Recently Played
                    </span>
                    <span
                      className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium tabular-nums ${tokens.subSurface} ${tokens.mutedText}`}
                    >
                      {history.length}
                    </span>
                  </div>

                  {history.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearHistory}
                      aria-label="Clear recently played history"
                      className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors hover:border-rose-400/40 hover:bg-rose-500/15 hover:text-rose-200 ${tokens.subSurface} ${tokens.mutedText}`}
                    >
                      <Trash2 className="h-2.5 w-2.5" />
                      <span>Clear</span>
                    </button>
                  )}
                </div>

                <div
                  className={`h-[248px] overflow-hidden rounded-2xl border py-2.5 pr-1 ${tokens.subSurface}`}
                >
                  <div className="bento-scroll flex h-full flex-col gap-1.5 overflow-y-auto pl-2 pr-1.5">
                    {history.length === 0 ? (
                      <div
                        className={`flex flex-1 flex-col items-center justify-center gap-1.5 text-center text-xs ${tokens.mutedText}`}
                      >
                        <History className="h-5 w-5 opacity-60" />
                        <span>No recently played tracks yet</span>
                      </div>
                    ) : (
                      history.map((item) => {
                        const itemKey = makeTrackHistoryKey(item.artist, item.title);
                        const isCurrent =
                          activeTrackKey !== null && itemKey === activeTrackKey;
                        return (
                          <div
                            key={`${item.id}-${item.playedAt}`}
                            className={`flex items-center gap-2.5 rounded-xl px-2.5 py-2 transition-colors ${
                              isCurrent
                                ? "bg-white/[0.08] ring-1 ring-inset ring-white/15"
                                : "bg-white/[0.03] hover:bg-white/[0.06]"
                            }`}
                          >
                            <div
                              className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
                                isCurrent
                                  ? "bg-sky-500/25 text-sky-300"
                                  : "bg-white/[0.07] text-zinc-400"
                              }`}
                            >
                              <Music2 className="h-3.5 w-3.5" />
                            </div>

                            <div className="min-w-0 flex-1">
                              <div
                                title={item.title}
                                className="truncate text-xs font-medium text-white"
                              >
                                {item.title}
                              </div>
                              <div
                                title={
                                  item.albumTitle
                                    ? `${item.artist || "Unknown artist"} · ${item.albumTitle}`
                                    : item.artist || undefined
                                }
                                className={`truncate text-[10px] ${tokens.mutedText}`}
                              >
                                <span>{item.artist || "Unknown artist"}</span>
                                {item.albumTitle && (
                                  <span className="opacity-80">
                                    {" "}
                                    · {item.albumTitle}
                                  </span>
                                )}
                              </div>
                            </div>

                            <span
                              className={`shrink-0 text-[10px] tabular-nums ${
                                isCurrent ? "font-medium text-sky-300" : tokens.mutedText
                              }`}
                            >
                              {isCurrent && media.isPlaying
                                ? "Playing"
                                : formatHistoryRelativeTime(item.playedAt, historyNowMs)}
                            </span>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
