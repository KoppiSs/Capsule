import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  Check,
  CheckCheck,
  ChevronDown,
  ExternalLink,
  Loader2,
  Newspaper,
  Plus,
  RefreshCw,
  RotateCcw,
  Rss,
  Trash2,
} from "lucide-react";
import { useClampedPopoverOffset } from "../../hooks/useClampedPopoverOffset";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import {
  fetchNewsFeeds,
  isTauriRuntime,
  openExternalUrl,
} from "../../services/tauriBridge";
import type { NewsFeedConfig, NewsItem } from "../../types/dashboard";
import { BENTO_SPRING, useBentoTheme } from "../layout/BentoPill";

interface NewsWidgetProps {
  isOpen: boolean;
  onToggle: () => void;
  showUnreadCount?: boolean;
}

const DEFAULT_NEWS_FEEDS: NewsFeedConfig[] = [
  {
    id: "bbc-world",
    label: "BBC News (World)",
    url: "https://feeds.bbci.co.uk/news/world/rss.xml",
    enabled: true,
  },
  {
    id: "guardian-world",
    label: "The Guardian (World)",
    url: "https://www.theguardian.com/world/rss",
    enabled: true,
  },
  {
    id: "npr-news",
    label: "NPR News",
    url: "https://feeds.npr.org/1001/rss.xml",
    enabled: true,
  },
];

const NEWS_POLL_INTERVAL_MS = 15 * 60 * 1000;
const MAX_STORED_READ_IDS = 200;

function formatRelativeTime(iso: string | null): string {
  if (!iso) {
    return "";
  }
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) {
    return "";
  }
  const diffMs = Date.now() - ts;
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
  if (days === 1) {
    return "1d ago";
  }
  if (days < 7) {
    return `${days}d ago`;
  }
  return new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" });
}

function formatFeedDomain(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return rawUrl;
  }
}

function normalizeStoredFeeds(raw: unknown): NewsFeedConfig[] {
  if (!Array.isArray(raw)) {
    return DEFAULT_NEWS_FEEDS;
  }

  const seenUrls = new Set<string>();
  const normalized: NewsFeedConfig[] = [];

  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (!trimmed || seenUrls.has(trimmed.toLowerCase())) {
        continue;
      }
      seenUrls.add(trimmed.toLowerCase());
      normalized.push({
        id: `feed-legacy-${i}`,
        label: formatFeedDomain(trimmed),
        url: trimmed,
        enabled: true,
      });
      continue;
    }

    if (entry && typeof entry === "object") {
      const candidate = entry as Partial<NewsFeedConfig>;
      const trimmedUrl =
        typeof candidate.url === "string" ? candidate.url.trim() : "";
      if (!trimmedUrl || seenUrls.has(trimmedUrl.toLowerCase())) {
        continue;
      }
      seenUrls.add(trimmedUrl.toLowerCase());
      const trimmedLabel =
        typeof candidate.label === "string" ? candidate.label.trim() : "";
      normalized.push({
        id:
          typeof candidate.id === "string" && candidate.id.trim().length > 0
            ? candidate.id
            : `feed-${i}`,
        label: trimmedLabel || formatFeedDomain(trimmedUrl),
        url: trimmedUrl,
        enabled: candidate.enabled !== false,
      });
    }
  }

  return normalized;
}

export function NewsWidget({
  isOpen,
  onToggle,
  showUnreadCount = true,
}: NewsWidgetProps) {
  const { tokens } = useBentoTheme();
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const popoverShiftX = useClampedPopoverOffset({
    isOpen,
    anchorRef,
    popoverRef,
    align: "center",
  });

  const [rawFeeds, setRawFeeds] = useLocalStorage<NewsFeedConfig[]>(
    "desktop-widget:news-feeds",
    DEFAULT_NEWS_FEEDS,
  );
  const [rawReadIds, setRawReadIds] = useLocalStorage<string[]>(
    "desktop-widget:news-read-ids",
    [],
  );

  const feeds = useMemo(() => normalizeStoredFeeds(rawFeeds), [rawFeeds]);
  const enabledFeedUrls = useMemo(
    () => feeds.filter((f) => f.enabled).map((f) => f.url),
    [feeds],
  );
  const readIds = useMemo(
    () =>
      Array.isArray(rawReadIds)
        ? rawReadIds.filter((id): id is string => typeof id === "string")
        : [],
    [rawReadIds],
  );
  const readIdSet = useMemo(() => new Set(readIds), [readIds]);

  const [items, setItems] = useState<NewsItem[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [showManageFeeds, setShowManageFeeds] = useState<boolean>(false);
  const [newFeedLabel, setNewFeedLabel] = useState<string>("");
  const [newFeedUrl, setNewFeedUrl] = useState<string>("");
  const [feedFormError, setFeedFormError] = useState<string | null>(null);
  const fetchSeqRef = useRef<number>(0);

  const loadFeeds = useCallback(async () => {
    const seq = ++fetchSeqRef.current;

    if (enabledFeedUrls.length === 0) {
      setItems([]);
      setError(null);
      setIsLoading(false);
      return;
    }

    if (!isTauriRuntime()) {
      setItems([]);
      setError(null);
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      const fetched = await fetchNewsFeeds(enabledFeedUrls);
      if (fetchSeqRef.current !== seq) {
        return;
      }
      setItems(fetched);
    } catch (err: unknown) {
      if (fetchSeqRef.current !== seq) {
        return;
      }
      setError(
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "Failed to load news feeds.",
      );
    } finally {
      if (fetchSeqRef.current === seq) {
        setIsLoading(false);
      }
    }
  }, [enabledFeedUrls]);

  useEffect(() => {
    void loadFeeds();
    const timer = window.setInterval(() => {
      void loadFeeds();
    }, NEWS_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [loadFeeds]);

  const unreadCount = useMemo(
    () => items.reduce((acc, item) => acc + (readIdSet.has(item.id) ? 0 : 1), 0),
    [items, readIdSet],
  );

  const latestHeadline = items[0]?.title ?? null;

  const markAsRead = (id: string) => {
    if (readIdSet.has(id)) {
      return;
    }
    setRawReadIds((prev) => {
      const list = Array.isArray(prev) ? prev : [];
      return [id, ...list.filter((entry) => entry !== id)].slice(
        0,
        MAX_STORED_READ_IDS,
      );
    });
  };

  const handleMarkAllRead = () => {
    if (items.length === 0) {
      return;
    }
    setRawReadIds((prev) => {
      const list = Array.isArray(prev) ? prev : [];
      const merged = new Set<string>([...items.map((i) => i.id), ...list]);
      return Array.from(merged).slice(0, MAX_STORED_READ_IDS);
    });
  };

  const handleOpenArticle = (item: NewsItem) => {
    markAsRead(item.id);
    if (item.link) {
      void openExternalUrl(item.link).catch(() => {});
    }
  };

  const handleAddFeed = () => {
    const trimmedUrl = newFeedUrl.trim();
    if (!trimmedUrl) {
      setFeedFormError("Enter an RSS or Atom feed URL.");
      return;
    }
    if (!trimmedUrl.startsWith("https://") && !trimmedUrl.startsWith("http://")) {
      setFeedFormError("Feed URL must start with https:// or http://");
      return;
    }
    try {
      new URL(trimmedUrl);
    } catch {
      setFeedFormError("Enter a valid feed URL.");
      return;
    }
    if (feeds.some((f) => f.url.toLowerCase() === trimmedUrl.toLowerCase())) {
      setFeedFormError("This feed is already in your list.");
      return;
    }

    const label = newFeedLabel.trim() || formatFeedDomain(trimmedUrl);
    const nextFeed: NewsFeedConfig = {
      id: `feed-${Date.now()}`,
      label,
      url: trimmedUrl,
      enabled: true,
    };

    setRawFeeds([...feeds, nextFeed]);
    setNewFeedLabel("");
    setNewFeedUrl("");
    setFeedFormError(null);
  };

  const handleToggleFeed = (id: string) => {
    setRawFeeds(
      feeds.map((feed) =>
        feed.id === id ? { ...feed, enabled: !feed.enabled } : feed,
      ),
    );
  };

  const handleRemoveFeed = (id: string) => {
    setRawFeeds(feeds.filter((feed) => feed.id !== id));
  };

  const handleRestoreDefaults = () => {
    setRawFeeds([...DEFAULT_NEWS_FEEDS]);
    setFeedFormError(null);
  };

  const pillHeadline = latestHeadline
    ? latestHeadline
    : isLoading
      ? "Loading news…"
      : enabledFeedUrls.length === 0
        ? "Add RSS feeds"
        : "News";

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
        aria-label="Open RSS news headlines"
        className={`${tokens.nestedCapsule} flex w-[168px] max-w-[168px] cursor-pointer items-center gap-2.5 text-zinc-100 ${
          isOpen ? tokens.nestedCapsuleActive : ""
        }`}
      >
        <Newspaper className="h-4 w-4 shrink-0 text-sky-300" />

        <div className="flex min-w-0 flex-1 -translate-y-[0.5px] flex-col justify-center gap-0.5 text-left leading-tight">
          <div className="flex items-center justify-between gap-1.5">
            <span
              className={`text-[10px] font-medium tracking-wider uppercase ${tokens.mutedText}`}
            >
              NEWS
            </span>
            {showUnreadCount && unreadCount > 0 && (
              <span className="shrink-0 text-[10px] font-semibold tabular-nums text-sky-300">
                {unreadCount > 99 ? "99+" : unreadCount} unread
              </span>
            )}
          </div>

          <span
            title={latestHeadline ?? undefined}
            className={`truncate text-xs font-medium ${
              latestHeadline ? "text-white" : tokens.mutedText
            }`}
          >
            {pillHeadline}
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
            className={`${tokens.popover} pointer-events-auto absolute top-[calc(100%+14px)] z-50 flex h-[410px] w-[380px] max-w-[calc(100vw-24px)] -translate-x-1/2 flex-col gap-3 overflow-hidden p-4 text-zinc-100`}
          >
            {/* Header */}
            <div className="flex shrink-0 items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Newspaper className="h-3.5 w-3.5 text-sky-300" />
                <span className="text-xs font-semibold tracking-wide text-white">
                  Headlines
                </span>
                <span
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-medium tabular-nums ${tokens.subSurface} ${tokens.mutedText}`}
                >
                  {items.length}
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={handleMarkAllRead}
                    title="Mark all as read"
                    aria-label="Mark all articles as read"
                    className={`flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border transition-colors hover:border-white/25 hover:bg-white/10 hover:text-white ${tokens.subSurface} ${tokens.mutedText}`}
                  >
                    <CheckCheck className="h-3 w-3" />
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setShowManageFeeds((prev) => !prev)}
                  aria-expanded={showManageFeeds}
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-[10px] font-medium transition-colors ${
                    showManageFeeds
                      ? "border-sky-400/45 bg-sky-500/20 text-sky-200"
                      : `${tokens.subSurface} ${tokens.secondaryText} hover:border-white/25 hover:bg-white/10 hover:text-white`
                  }`}
                >
                  <Rss className="h-2.5 w-2.5" />
                  <span>Manage Feeds</span>
                  <ChevronDown
                    className={`h-2.5 w-2.5 transition-transform duration-200 ${
                      showManageFeeds ? "rotate-180" : ""
                    }`}
                  />
                </button>

                <button
                  type="button"
                  onClick={() => void loadFeeds()}
                  disabled={isLoading}
                  aria-label="Refresh news feeds"
                  className={`flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border transition-colors hover:border-white/25 hover:bg-white/10 hover:text-white disabled:opacity-50 ${tokens.subSurface} ${tokens.mutedText}`}
                >
                  <RefreshCw
                    className={`h-3 w-3 ${isLoading ? "animate-spin text-white" : ""}`}
                  />
                </button>
              </div>
            </div>

            {/* Collapsible Manage Feeds Drawer */}
            <AnimatePresence initial={false}>
              {showManageFeeds && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: "auto" }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                  className="shrink-0 overflow-hidden"
                >
                  <div
                    className={`flex flex-col gap-2 rounded-2xl border p-2.5 ${tokens.subSurface}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`text-[11px] font-medium ${tokens.secondaryText}`}
                      >
                        RSS / Atom Feeds ({enabledFeedUrls.length}/{feeds.length})
                      </span>
                      <button
                        type="button"
                        onClick={handleRestoreDefaults}
                        className={`inline-flex cursor-pointer items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] transition-colors hover:bg-white/10 hover:text-white ${tokens.mutedText}`}
                      >
                        <RotateCcw className="h-2.5 w-2.5" />
                        <span>Defaults</span>
                      </button>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <input
                        type="text"
                        value={newFeedLabel}
                        onChange={(e) => setNewFeedLabel(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            handleAddFeed();
                          }
                        }}
                        placeholder="Label (optional, e.g. BBC News)"
                        aria-label="Feed display label"
                        className={`w-full rounded-xl border px-2.5 py-1.5 text-[11px] outline-none transition-colors ${tokens.input}`}
                      />
                      <div className="flex items-center gap-1.5">
                        <input
                          type="url"
                          value={newFeedUrl}
                          onChange={(e) => {
                            setNewFeedUrl(e.target.value);
                            if (feedFormError) {
                              setFeedFormError(null);
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              handleAddFeed();
                            }
                          }}
                          placeholder="https://example.com/rss.xml"
                          aria-label="Add RSS or Atom feed URL"
                          className={`min-w-0 flex-1 rounded-xl border px-2.5 py-1.5 text-[11px] outline-none transition-colors ${tokens.input}`}
                        />
                        <button
                          type="button"
                          onClick={handleAddFeed}
                          aria-label="Add feed"
                          className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-sky-500/25 text-sky-200 ring-1 ring-sky-400/40 transition-colors hover:bg-sky-500/35"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {feedFormError && (
                      <p className="text-[10px] text-rose-300">
                        {feedFormError}
                      </p>
                    )}

                    {feeds.length > 0 ? (
                      <div className="bento-scroll flex max-h-[104px] flex-col gap-1 overflow-y-auto pr-0.5">
                        {feeds.map((feed) => (
                          <div
                            key={feed.id}
                            className="flex items-center justify-between gap-2 rounded-xl bg-white/[0.04] px-2 py-1.5"
                          >
                            <button
                              type="button"
                              onClick={() => handleToggleFeed(feed.id)}
                              aria-pressed={feed.enabled}
                              aria-label={`Toggle ${feed.label}`}
                              className={`flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-md border transition-colors ${
                                feed.enabled
                                  ? "border-sky-400/70 bg-sky-500/30 text-sky-200"
                                  : "border-white/20 bg-transparent text-transparent hover:border-white/35"
                              }`}
                            >
                              <Check className="h-2.5 w-2.5" />
                            </button>

                            <div className="min-w-0 flex-1" title={feed.url}>
                              <div
                                className={`truncate text-[11px] font-medium ${
                                  feed.enabled
                                    ? tokens.secondaryText
                                    : tokens.mutedText
                                }`}
                              >
                                {feed.label}
                              </div>
                              <div
                                className={`truncate text-[9px] opacity-70 ${tokens.mutedText}`}
                              >
                                {formatFeedDomain(feed.url)}
                              </div>
                            </div>

                            <button
                              type="button"
                              onClick={() => handleRemoveFeed(feed.id)}
                              aria-label={`Remove feed ${feed.label}`}
                              className={`flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-lg transition-colors hover:bg-rose-500/20 hover:text-rose-300 ${tokens.mutedText}`}
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p
                        className={`py-1 text-center text-[11px] ${tokens.mutedText}`}
                      >
                        No feeds configured. Add an RSS/Atom URL above.
                      </p>
                    )}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {error && (
              <div
                className={`shrink-0 rounded-2xl border px-3 py-2 text-[11px] text-rose-300 ${tokens.subSurface}`}
              >
                {error}
              </div>
            )}

            {/* Scrollable Article List */}
            <div className="bento-scroll flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto pr-0.5">
              {isLoading && items.length === 0 ? (
                <div
                  className={`flex items-center justify-center gap-2 rounded-2xl border px-3 py-10 text-xs ${tokens.subSurface} ${tokens.mutedText}`}
                >
                  <Loader2 className="h-4 w-4 animate-spin text-sky-300" />
                  <span>Fetching headlines…</span>
                </div>
              ) : items.length === 0 ? (
                <div
                  className={`flex flex-col items-center justify-center gap-1 rounded-2xl border px-3 py-10 text-center text-xs ${tokens.subSurface} ${tokens.mutedText}`}
                >
                  <span>
                    {enabledFeedUrls.length === 0
                      ? "Enable or add an RSS/Atom feed to get started."
                      : isTauriRuntime()
                        ? "No headlines available right now."
                        : "RSS fetching runs in the Capsule desktop app."}
                  </span>
                </div>
              ) : (
                items.map((item) => {
                  const isRead = readIdSet.has(item.id);
                  const relativeTime = formatRelativeTime(item.publishedAt);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleOpenArticle(item)}
                      className={`group flex w-full cursor-pointer flex-col gap-1 rounded-2xl border px-3 py-2.5 text-left transition-colors hover:border-white/20 hover:bg-white/[0.07] ${tokens.subSurface}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {!isRead && (
                            <span
                              aria-hidden="true"
                              className="h-1.5 w-1.5 shrink-0 rounded-full bg-sky-400"
                            />
                          )}
                          <span className="truncate rounded-full bg-white/[0.08] px-1.5 py-0.5 text-[10px] font-medium text-sky-200/90">
                            {item.source}
                          </span>
                          {relativeTime && (
                            <span
                              className={`shrink-0 text-[10px] tabular-nums ${tokens.mutedText}`}
                            >
                              {relativeTime}
                            </span>
                          )}
                        </div>
                        <ExternalLink
                          aria-hidden="true"
                          className={`h-3 w-3 shrink-0 opacity-40 transition-opacity group-hover:opacity-100 ${tokens.secondaryText}`}
                        />
                      </div>

                      <h4
                        className={`line-clamp-2 text-xs leading-snug font-semibold transition-colors ${
                          isRead
                            ? "text-zinc-300/80 group-hover:text-white"
                            : "text-white"
                        }`}
                      >
                        {item.title}
                      </h4>

                      {item.summary && (
                        <p
                          className={`line-clamp-2 text-[11px] leading-relaxed ${tokens.mutedText}`}
                        >
                          {item.summary}
                        </p>
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
