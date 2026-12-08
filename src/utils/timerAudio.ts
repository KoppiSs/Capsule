/**
 * Synthesizes gentle Web Audio API chimes for Pomodoro and Countdown Timer
 * completions without requiring external audio assets.
 */

let sharedAudioContext: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") {
    return null;
  }

  const AudioCtx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;

  if (!AudioCtx) {
    return null;
  }

  if (!sharedAudioContext || sharedAudioContext.state === "closed") {
    try {
      sharedAudioContext = new AudioCtx();
    } catch {
      return null;
    }
  }

  return sharedAudioContext;
}

/**
 * Unlocks or resumes the shared AudioContext during a user gesture (e.g. Play click)
 * so scheduled timer completion chimes play reliably in WebView2.
 */
export function primeTimerAudio(): void {
  const ctx = getAudioContext();
  if (ctx && ctx.state === "suspended") {
    void ctx.resume().catch(() => {
      // Ignore autoplay policy rejections.
    });
  }
}

interface ChimeNote {
  frequency: number;
  offsetSec: number;
  durationSec: number;
  gain: number;
}

const CHIME_SEQUENCES: Record<"pomodoro" | "timer", readonly ChimeNote[]> = {
  // Warm ascending triad (C5 -> E5 -> G5)
  pomodoro: [
    { frequency: 523.25, offsetSec: 0, durationSec: 0.75, gain: 0.14 },
    { frequency: 659.25, offsetSec: 0.16, durationSec: 0.85, gain: 0.13 },
    { frequency: 783.99, offsetSec: 0.32, durationSec: 1.15, gain: 0.12 },
  ],
  // Gentle two-tone bell (A5 -> E5)
  timer: [
    { frequency: 880.0, offsetSec: 0, durationSec: 0.7, gain: 0.13 },
    { frequency: 659.25, offsetSec: 0.2, durationSec: 1.05, gain: 0.12 },
  ],
};

function scheduleNote(ctx: AudioContext, baseTime: number, note: ChimeNote): void {
  const startTime = baseTime + note.offsetSec;
  const endTime = startTime + note.durationSec;

  // Fundamental sine oscillator
  const fundamental = ctx.createOscillator();
  fundamental.type = "sine";
  fundamental.frequency.setValueAtTime(note.frequency, startTime);

  // Soft triangle harmonic one octave up for glassy shimmer
  const harmonic = ctx.createOscillator();
  harmonic.type = "triangle";
  harmonic.frequency.setValueAtTime(note.frequency * 2, startTime);

  const fundamentalGain = ctx.createGain();
  fundamentalGain.gain.setValueAtTime(0.0001, startTime);
  fundamentalGain.gain.linearRampToValueAtTime(note.gain, startTime + 0.025);
  fundamentalGain.gain.exponentialRampToValueAtTime(0.0001, endTime);

  const harmonicGain = ctx.createGain();
  harmonicGain.gain.setValueAtTime(0.0001, startTime);
  harmonicGain.gain.linearRampToValueAtTime(note.gain * 0.22, startTime + 0.02);
  harmonicGain.gain.exponentialRampToValueAtTime(0.0001, startTime + note.durationSec * 0.65);

  fundamental.connect(fundamentalGain);
  harmonic.connect(harmonicGain);
  fundamentalGain.connect(ctx.destination);
  harmonicGain.connect(ctx.destination);

  fundamental.start(startTime);
  harmonic.start(startTime);
  fundamental.stop(endTime + 0.04);
  harmonic.stop(endTime + 0.04);
}

/**
 * Plays a soft synthesized harmonic chime when a Pomodoro phase or Countdown Timer finishes.
 */
export function playTimerChime(variant: "pomodoro" | "timer" = "pomodoro"): void {
  const ctx = getAudioContext();
  if (!ctx) {
    return;
  }

  const play = () => {
    const baseTime = ctx.currentTime + 0.015;
    for (const note of CHIME_SEQUENCES[variant]) {
      scheduleNote(ctx, baseTime, note);
    }
  };

  if (ctx.state === "suspended") {
    void ctx
      .resume()
      .then(play)
      .catch(() => {
        // Ignore if audio playback is blocked.
      });
  } else {
    play();
  }
}
