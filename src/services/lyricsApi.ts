export interface LyricCue {
  timeSecs: number;
  text: string;
}

export interface LyricsResult {
  status: "synced" | "plain" | "instrumental" | "not-found";
  cues: LyricCue[];
  plainLyrics: string | null;
  sourceTitle?: string;
  sourceArtist?: string;
}

interface LrcLibRecord {
  id?: number;
  trackName?: string;
  artistName?: string;
  duration?: number;
  instrumental?: boolean;
  plainLyrics?: string | null;
  syncedLyrics?: string | null;
}

const LRCLIB_BASE = "https://lrclib.net/api";
const MAX_CACHE_ENTRIES = 100;
const lyricsCache = new Map<string, LyricsResult>();

const LRC_TIMESTAMP_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const LRC_OFFSET_RE = /^\[offset:\s*([+-]?\d+)\s*\]$/i;
const LRC_META_TAG_RE = /^\[[a-z]+:[^\]]*\]$/i;

function makeCacheKey(title: string, artist: string): string {
  return `${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}`;
}

function writeCache(key: string, value: LyricsResult): void {
  if (lyricsCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = lyricsCache.keys().next().value;
    if (oldestKey !== undefined) {
      lyricsCache.delete(oldestKey);
    }
  }
  lyricsCache.set(key, value);
}

/**
 * Strips common video/remaster suffixes (e.g. "(Official Video)", "[Remastered]")
 * so browser-sourced SMTC track titles match LRCLIB reliably.
 */
function cleanTrackTitle(title: string): string {
  return title
    .replace(
      /\s*[\(\[](?:official\s*(?:music\s*)?video|official\s*audio|lyric\s*video|lyrics|audio|hd|4k|remastered(?:\s*\d{4})?|visuali[sz]er|live[^\)\]]*)[\)\]]/gi,
      "",
    )
    .replace(/\s+(?:feat\.|ft\.|featuring)\s+.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parses `.lrc` synced lyrics text into timestamp-sorted cues.
 */
export function parseLrc(lrc: string): LyricCue[] {
  const cues: LyricCue[] = [];
  let offsetSecs = 0;

  const lines = lrc.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }

    const offsetMatch = LRC_OFFSET_RE.exec(line);
    if (offsetMatch) {
      const offsetMs = Number(offsetMatch[1]);
      if (Number.isFinite(offsetMs)) {
        offsetSecs = offsetMs / 1000;
      }
      continue;
    }

    const timestamps: number[] = [];
    LRC_TIMESTAMP_RE.lastIndex = 0;
    let match: RegExpExecArray | null = null;
    while ((match = LRC_TIMESTAMP_RE.exec(line)) !== null) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const fracRaw = match[3] ?? "0";
      const fracSecs =
        fracRaw.length === 1
          ? Number(fracRaw) / 10
          : fracRaw.length === 2
            ? Number(fracRaw) / 100
            : Number(fracRaw.slice(0, 3)) / 1000;
      const total = minutes * 60 + seconds + fracSecs;
      if (Number.isFinite(total)) {
        timestamps.push(total);
      }
    }

    if (timestamps.length === 0) {
      if (LRC_META_TAG_RE.test(line)) {
        continue;
      }
      continue;
    }

    const text = line.replace(LRC_TIMESTAMP_RE, "").trim();
    if (!text) {
      continue;
    }

    for (const ts of timestamps) {
      cues.push({
        timeSecs: Math.max(0, ts - offsetSecs),
        text,
      });
    }
  }

  cues.sort((a, b) => a.timeSecs - b.timeSecs);
  return cues;
}

/**
 * Finds the active lyric cue index for a given playback position in seconds.
 */
export function findActiveCueIndex(
  cues: LyricCue[],
  positionSecs: number,
): number {
  if (cues.length === 0) {
    return -1;
  }

  const target = positionSecs + 0.08;
  let low = 0;
  let high = cues.length - 1;
  let result = -1;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (cues[mid].timeSecs <= target) {
      result = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return result;
}

function recordToLyricsResult(record: LrcLibRecord | null | undefined): LyricsResult | null {
  if (!record) {
    return null;
  }

  const synced = record.syncedLyrics?.trim();
  const plain = record.plainLyrics?.trim() || null;

  if (synced) {
    const cues = parseLrc(synced);
    if (cues.length > 0) {
      return {
        status: "synced",
        cues,
        plainLyrics: plain,
        sourceTitle: record.trackName,
        sourceArtist: record.artistName,
      };
    }
  }

  if (plain) {
    return {
      status: "plain",
      cues: [],
      plainLyrics: plain,
      sourceTitle: record.trackName,
      sourceArtist: record.artistName,
    };
  }

  if (record.instrumental) {
    return {
      status: "instrumental",
      cues: [],
      plainLyrics: null,
      sourceTitle: record.trackName,
      sourceArtist: record.artistName,
    };
  }

  return null;
}

function pickBestSearchMatch(
  records: LrcLibRecord[],
  durationSecs?: number,
): LrcLibRecord | null {
  if (records.length === 0) {
    return null;
  }

  let best: LrcLibRecord | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const rec of records) {
    let score = 0;
    if (rec.syncedLyrics && rec.syncedLyrics.trim().length > 0) {
      score += 100;
    } else if (rec.plainLyrics && rec.plainLyrics.trim().length > 0) {
      score += 50;
    } else if (rec.instrumental) {
      score += 10;
    } else {
      continue;
    }

    if (
      durationSecs &&
      durationSecs > 0 &&
      typeof rec.duration === "number" &&
      rec.duration > 0
    ) {
      const diff = Math.abs(rec.duration - durationSecs);
      score -= Math.min(diff, 60);
    }

    if (score > bestScore) {
      bestScore = score;
      best = rec;
    }
  }

  return best;
}

async function queryLrcLibGet(
  trackName: string,
  artistName: string,
  durationSecs: number | undefined,
  signal?: AbortSignal,
): Promise<LyricsResult | null> {
  if (!trackName || !artistName) {
    return null;
  }

  const params = new URLSearchParams({
    track_name: trackName,
    artist_name: artistName,
  });
  if (durationSecs && durationSecs > 0) {
    params.set("duration", String(Math.round(durationSecs)));
  }

  const res = await fetch(`${LRCLIB_BASE}/get?${params.toString()}`, {
    signal,
    headers: { Accept: "application/json" },
  });

  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    throw new Error(`LRCLIB /api/get failed (${res.status})`);
  }

  const data = (await res.json()) as LrcLibRecord;
  return recordToLyricsResult(data);
}

async function queryLrcLibSearch(
  trackName: string,
  artistName: string,
  durationSecs: number | undefined,
  signal?: AbortSignal,
): Promise<LyricsResult | null> {
  const params = new URLSearchParams();
  if (artistName) {
    params.set("track_name", trackName);
    params.set("artist_name", artistName);
  } else {
    params.set("q", trackName);
  }

  const res = await fetch(`${LRCLIB_BASE}/search?${params.toString()}`, {
    signal,
    headers: { Accept: "application/json" },
  });

  if (!res.ok) {
    throw new Error(`LRCLIB /api/search failed (${res.status})`);
  }

  const list = (await res.json()) as LrcLibRecord[];
  if (!Array.isArray(list) || list.length === 0) {
    return null;
  }

  const best = pickBestSearchMatch(list, durationSecs);
  return recordToLyricsResult(best);
}

/**
 * Fetches synced or plain lyrics for a track from LRCLIB (`/api/get` with
 * fallback to `/api/search`) and caches results per track in memory.
 */
export async function fetchLyrics(
  title: string,
  artist: string,
  durationSecs?: number,
  signal?: AbortSignal,
): Promise<LyricsResult> {
  const trimmedTitle = title.trim();
  const trimmedArtist = artist.trim();

  if (!trimmedTitle) {
    return { status: "not-found", cues: [], plainLyrics: null };
  }

  const cacheKey = makeCacheKey(trimmedTitle, trimmedArtist);
  const cached = lyricsCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const cleanedTitle = cleanTrackTitle(trimmedTitle);

  let result = await queryLrcLibGet(
    trimmedTitle,
    trimmedArtist,
    durationSecs,
    signal,
  );

  if (!result && cleanedTitle && cleanedTitle !== trimmedTitle) {
    result = await queryLrcLibGet(
      cleanedTitle,
      trimmedArtist,
      durationSecs,
      signal,
    );
  }

  if (!result) {
    result = await queryLrcLibSearch(
      cleanedTitle || trimmedTitle,
      trimmedArtist,
      durationSecs,
      signal,
    );
  }

  if (!result && trimmedArtist) {
    // Broad fallback query for combined titles (e.g. YouTube "Artist - Title").
    result = await queryLrcLibSearch(
      `${trimmedArtist} ${cleanedTitle || trimmedTitle}`,
      "",
      durationSecs,
      signal,
    );
  }

  const finalResult: LyricsResult = result ?? {
    status: "not-found",
    cues: [],
    plainLyrics: null,
  };

  writeCache(cacheKey, finalResult);
  return finalResult;
}
