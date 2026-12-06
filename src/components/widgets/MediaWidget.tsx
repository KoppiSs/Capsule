import { useCallback, useEffect, useRef, useState } from "react";
import { motion } from "framer-motion";
import {
  Disc3,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useTauriEvents } from "../../hooks/useTauriEvents";
import {
  getMasterVolumeState,
  getMediaState,
  isTauriRuntime,
  mediaNext,
  mediaPlayPause,
  mediaPrev,
  setMasterMute,
  setMasterVolume,
} from "../../services/tauriBridge";
import type {
  MasterVolumePayload,
  MediaUpdatePayload,
} from "../../types/dashboard";
import { BentoPill, useBentoTheme } from "../layout/BentoPill";

const INITIAL_MEDIA: MediaUpdatePayload = {
  title: "",
  artist: "",
  isPlaying: false,
  playbackStatus: "stopped",
  thumbnail: null,
  hasSession: false,
};

const VOLUME_DEBOUNCE_MS = 50;
const LOCAL_VOLUME_ECHO_GUARD_MS = 160;

export function MediaWidget() {
  const { tokens } = useBentoTheme();
  const [media, setMedia] = useState<MediaUpdatePayload>(INITIAL_MEDIA);
  const [thumbnailError, setThumbnailError] = useState<boolean>(false);
  const [volume, setVolume] = useState<number>(50);
  const [muted, setMuted] = useState<boolean>(false);
  const lastNonZeroVolumeRef = useRef<number>(50);
  const volumeDebounceTimerRef = useRef<number | null>(null);
  const isDraggingVolumeRef = useRef<boolean>(false);
  const lastLocalVolumeWriteAtRef = useRef<number>(0);

  const handleMediaUpdate = useCallback((payload: MediaUpdatePayload) => {
    setThumbnailError(false);
    setMedia(payload);
  }, []);

  const handleMasterVolumeChange = useCallback(
    (payload: MasterVolumePayload) => {
      const clamped = Math.max(0, Math.min(100, payload.level));
      if (clamped > 0) {
        lastNonZeroVolumeRef.current = clamped;
      }

      // Skip echoed notifications while the user is actively scrubbing or right
      // after a local slider/mute write so the thumb never jumps backward.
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
        }
      })
      .catch(() => {
        // Ignore startup errors when media backend is still initializing.
      });

    void getMasterVolumeState()
      .then((masterState) => {
        if (!cancelled && masterState) {
          const clamped = Math.max(0, Math.min(100, masterState.level));
          if (clamped > 0) {
            lastNonZeroVolumeRef.current = clamped;
          }
          setVolume(clamped);
          setMuted(masterState.muted);
        }
      })
      .catch(() => {
        // Ignore if default audio endpoint is unavailable.
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      if (volumeDebounceTimerRef.current !== null) {
        window.clearTimeout(volumeDebounceTimerRef.current);
      }
    };
  }, []);

  const effectiveVolume = muted ? 0 : volume;
  const hasTrackTitle = media.title.trim().length > 0;
  const displayTitle = hasTrackTitle ? media.title : "No media playing";
  const displayArtist = media.artist.trim();
  const showThumbnail = Boolean(media.thumbnail) && !thumbnailError;

  const scheduleMasterVolumeSync = useCallback((nextLevel: number) => {
    if (volumeDebounceTimerRef.current !== null) {
      window.clearTimeout(volumeDebounceTimerRef.current);
    }
    lastLocalVolumeWriteAtRef.current = Date.now();
    volumeDebounceTimerRef.current = window.setTimeout(() => {
      volumeDebounceTimerRef.current = null;
      lastLocalVolumeWriteAtRef.current = Date.now();
      void setMasterVolume(nextLevel).catch(() => {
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
        void setMasterMute(false).catch(() => {});
      }
      if (volume === 0) {
        void setMasterVolume(restored).catch(() => {});
      }
    } else {
      lastNonZeroVolumeRef.current = effectiveVolume;
      setMuted(true);
      void setMasterMute(true).catch(() => {});
    }
  };

  const handleVolumeChange = (nextVolume: number) => {
    const clamped = Math.max(0, Math.min(100, nextVolume));
    if (clamped > 0) {
      lastNonZeroVolumeRef.current = clamped;
    }
    setVolume(clamped);
    setMuted(clamped === 0);
    scheduleMasterVolumeSync(clamped);
  };

  const handlePrev = () => {
    void mediaPrev().catch(() => {});
  };

  const handlePlayPause = () => {
    if (!isTauriRuntime()) {
      setMedia((prev) => ({
        ...prev,
        isPlaying: !prev.isPlaying,
        playbackStatus: prev.isPlaying ? "paused" : "playing",
      }));
      return;
    }
    void mediaPlayPause().catch(() => {});
  };

  const handleNext = () => {
    void mediaNext().catch(() => {});
  };

  return (
    <BentoPill className="min-w-[280px] max-w-[340px] flex-1 gap-3 px-3">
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
            displayArtist ? `${displayTitle} — ${displayArtist}` : displayTitle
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

        <div className="flex items-center gap-1.5">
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

          <button
            type="button"
            onClick={handleToggleMute}
            aria-label={muted ? "Unmute" : "Mute"}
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
            aria-label="Volume"
            onPointerDown={() => {
              isDraggingVolumeRef.current = true;
            }}
            onPointerUp={() => {
              isDraggingVolumeRef.current = false;
              lastLocalVolumeWriteAtRef.current = Date.now();
            }}
            onPointerCancel={() => {
              isDraggingVolumeRef.current = false;
            }}
            onBlur={() => {
              isDraggingVolumeRef.current = false;
            }}
            onChange={(e) => handleVolumeChange(Number(e.target.value))}
            className="bento-slider min-w-[56px] max-w-[110px] flex-1"
          />
        </div>
      </div>
    </BentoPill>
  );
}
