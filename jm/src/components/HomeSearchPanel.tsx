import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Heart, Loader2, Search } from "lucide-react";

import { isAccountSession, loadSession, type Session } from "../auth/session";
import { requestErrorText, retryAfterAuthRefresh } from "../auth/errors";
import { getFavoriteOverride, isKnownFavorite, parseFavoriteFlag, recordFavoriteIds, subscribeFavoriteIds } from "../cache/favoriteIds";
import AlbumGridCard from "./AlbumGridCard";
import CoverImage from "./CoverImage";
import EmptyState from "./EmptyState";
import ListViewToggle from "./ListViewToggle";
import HomeCategoryTags from "./HomeCategoryTags";
import { usePersistedViewMode } from "../hooks/usePersistedViewMode";
import { registerBackHandler } from "../platform/shell";
import { createSearchAdapter } from "../sources/searchAdapter";
import { parseShareQuery, type ParsedSearchQuery } from "../utils/searchQueryParser";
import {
  readJsonStorage,
  readStorage,
  removeStorage,
  writeJsonStorage,
  writeStorage,
} from "../utils/storage";

type SortKey = string;

const SORT_KEY = "jm_search_sort";
const HISTORY_KEY = "jm_search_history";
const PREFILL_KEY = "jm_search_prefill";
const VIEW_KEY = "jm_view_search";
const BATCH_KEY = "jm_search_batch_size";
const STATE_KEY = "jm_search_state_v1";
const MAX_SEARCH_HISTORY = 12;

/** How many results one "batch" reveals. The backend page size is fixed, so a
 *  batch is a slice of the accumulated results rather than a request size. */
const BATCH_SIZE_OPTIONS = [10, 20, 30, 40, 50];
const DEFAULT_BATCH_SIZE = 20;

/** Results are cached so returning to the page is instant; keep the payload
 *  bounded since it goes to localStorage. */
const MAX_CACHED_ITEMS = 400;

/** Two consecutive pages that add nothing new mean we have reached the end
 *  (search results shift between requests, so pages can overlap). */
const MAX_EMPTY_STREAK = 2;

const SENTINEL_MARGIN_PX = 400;

type SearchBreakdown = Pick<ParsedSearchQuery, "raw" | "coreTitle" | "authors"> & {
  allowAutoFallback: boolean;
};

type SearchState = {
  favoriteUid?: string | null;
  queryInput: string;
  query: string;
  sort: SortKey;
  items: unknown[];
  visibleCount: number;
  total: number | null;
  nextServerPage: number;
  loadedPages: number;
  emptyStreak: number;
  exhausted: boolean;
  scrollY: number;
  parsedQuery: SearchBreakdown | null;
  autoFallback: boolean;
};

function searchBreakdown(parsed: ParsedSearchQuery, allowAutoFallback = true): SearchBreakdown | null {
  if (!parsed.isComplex) return null;
  const { raw, coreTitle, authors } = parsed;
  return { raw, coreTitle, authors, allowAutoFallback };
}

function isSortKey(value: unknown): value is SortKey {
  return typeof value === "string" && value.length > 0;
}

function loadSort(): SortKey {
  const raw = readStorage(SORT_KEY);
  if (isSortKey(raw)) return raw;
  return "mr";
}

function saveSort(sort: SortKey) {
  writeStorage(SORT_KEY, sort);
}

function loadBatchSize(): number {
  const n = Number(readStorage(BATCH_KEY));
  if (BATCH_SIZE_OPTIONS.includes(n)) return n;
  return DEFAULT_BATCH_SIZE;
}

function saveBatchSize(size: number) {
  writeStorage(BATCH_KEY, String(size));
}

function loadHistory(): string[] {
  const arr = readJsonStorage<unknown>(HISTORY_KEY);
  if (!Array.isArray(arr)) return [];
  const seen = new Set<string>();
  const history: string[] = [];
  for (const item of arr) {
    const query = typeof item === "string" ? item.trim() : "";
    const key = query.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    history.push(query);
    if (history.length === MAX_SEARCH_HISTORY) break;
  }
  return history;
}

function emptyState(sort = loadSort()): SearchState {
  return {
    queryInput: "",
    query: "",
    sort,
    items: [],
    visibleCount: 0,
    total: null,
    nextServerPage: 1,
    loadedPages: 0,
    emptyStreak: 0,
    exhausted: false,
    scrollY: 0,
    parsedQuery: null,
    autoFallback: false,
  };
}

/**
 * Last search session, kept in memory for instant restores and mirrored to
 * localStorage so it also survives a cold start.
 */
let memoryState: SearchState | null = null;

function normalizeState(value: unknown): SearchState | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<SearchState>;
  const items = Array.isArray(raw.items) ? raw.items : [];
  const base = emptyState();
  const shareText = raw.parsedQuery?.raw ?? (raw.parsedQuery === undefined ? raw.query : undefined);
  const parsedQuery = typeof shareText === "string"
    ? searchBreakdown(parseShareQuery(shareText), raw.parsedQuery?.allowAutoFallback !== false)
    : null;
  return {
    favoriteUid: typeof raw.favoriteUid === "string" ? raw.favoriteUid : null,
    queryInput: typeof raw.queryInput === "string" ? raw.queryInput : "",
    query: typeof raw.query === "string" ? raw.query : "",
    sort: isSortKey(raw.sort) ? raw.sort : base.sort,
    items,
    visibleCount: Math.max(0, Math.min(Number(raw.visibleCount) || 0, items.length)),
    total: typeof raw.total === "number" && Number.isFinite(raw.total) ? raw.total : null,
    nextServerPage: Math.max(1, Number(raw.nextServerPage) || 1),
    loadedPages: Math.max(0, Number(raw.loadedPages) || 0),
    emptyStreak: Math.max(0, Number(raw.emptyStreak) || 0),
    exhausted: Boolean(raw.exhausted),
    scrollY: Math.max(0, Number(raw.scrollY) || 0),
    parsedQuery,
    autoFallback: Boolean(raw.autoFallback && parsedQuery && raw.query === parsedQuery.coreTitle),
  };
}

function loadState(): SearchState | null {
  if (memoryState) return memoryState;
  const raw = readJsonStorage<unknown>(STATE_KEY);
  memoryState = normalizeState(raw);
  return memoryState;
}

function saveState(state: SearchState) {
  memoryState = state;
  if (!state.query) {
    removeStorage(STATE_KEY);
    return;
  }
  writeJsonStorage(STATE_KEY, { ...state, items: state.items.slice(0, MAX_CACHED_ITEMS) });
}

export type OpenHomeComic = (aid: string, options?: { fromPath: string; replace: boolean }) => void;

function searchFavoriteFlag(item: unknown): boolean | null {
  return parseFavoriteFlag((item as { is_favorite?: unknown } | null)?.is_favorite);
}

export default function HomeSearchPanel(props: {
  active: boolean;
  session: Session;
  onAuthExpired: () => Promise<boolean>;
  onOpenComic: OpenHomeComic;
}) {
  const adapter = useMemo(createSearchAdapter, []);
  const { active } = props;
  const accountSession = isAccountSession(props.session);
  const favoriteUid = accountSession ? String(props.session.user.uid).trim() : null;
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const scrollSentinelRef = useRef<HTMLDivElement | null>(null);

  const coerceSort = useCallback((value: string) =>
    adapter.sorts.some((option) => option.key === value) ? value : adapter.defaultSort, [adapter]);

  const [initial] = useState<SearchState>(() => {
    const cached = loadState();
    const urlQuery = parseShareQuery(searchParams.get("q") ?? "");
    const sort = coerceSort(searchParams.get("sort") ?? loadSort());
    return active && urlQuery.raw && cached?.query === urlQuery.raw && cached.sort === sort &&
      cached.favoriteUid === favoriteUid &&
      (!urlQuery.jmId || cached.parsedQuery)
      ? cached
      : emptyState(sort);
  });
  /** A remembered offset is waiting to be re-applied on this mount. */
  const pendingRestore = initial.items.length > 0 && initial.scrollY > 0;

  const [queryInput, setQueryInput] = useState(initial.queryInput);
  const [committedQuery, setCommittedQuery] = useState(initial.query);
  const [searchSort, setSearchSort] = useState<SortKey>(initial.sort);
  const [items, setItems] = useState<unknown[]>(initial.items);
  const [visibleCount, setVisibleCount] = useState(initial.visibleCount);
  const [total, setTotal] = useState<number | null>(initial.total);
  const [nextServerPage, setNextServerPage] = useState(initial.nextServerPage);
  const [loadedPages, setLoadedPages] = useState(initial.loadedPages);
  const [emptyStreak, setEmptyStreak] = useState(initial.emptyStreak);
  const [exhausted, setExhausted] = useState(initial.exhausted);
  const [parsedQuery, setParsedQuery] = useState(initial.parsedQuery);
  const [autoFallback, setAutoFallback] = useState(initial.autoFallback);
  const [batchSize, setBatchSize] = useState(loadBatchSize);
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState("");
  const [viewMode, setViewMode] = usePersistedViewMode(VIEW_KEY, "card");
  const [history, setHistory] = useState(loadHistory);
  const [, setFavoriteRevision] = useState(0);
  const historyRef = useRef(history);

  const composingRef = useRef(false);
  const wasActiveRef = useRef(active);
  const activatingRef = useRef(false);
  const closingRef = useRef(false);
  const queryInputRef = useRef<HTMLInputElement | null>(null);
  const handledLocationRef = useRef<string | null>(null);
  const requestEpochRef = useRef(0);
  const firstRequestRef = useRef(-1);
  const committedQueryRef = useRef(initial.query);
  const searchSortRef = useRef(initial.sort);
  const inFlightRef = useRef(new Set<string>());
  const autoLoadArmedRef = useRef(!pendingRestore);
  const scrollYRef = useRef(initial.scrollY);
  /** Muted until the pending restore is applied, so a stray 0 cannot clobber it. */
  const scrollReadyRef = useRef(!pendingRestore);
  const lastPersistRef = useRef(0);

  useEffect(() => {
    saveSort(searchSort);
  }, [searchSort]);

  useEffect(() => {
    saveBatchSize(batchSize);
  }, [batchSize]);

  useEffect(() => {
    if (!active || favoriteUid === null) return;
    const refresh = () => setFavoriteRevision((revision) => revision + 1);
    const unsubscribe = subscribeFavoriteIds(favoriteUid, refresh);
    refresh();
    return unsubscribe;
  }, [active, favoriteUid]);

  useEffect(() => {
    if (!active || favoriteUid === null) return;
    const aids = items.filter((item) => searchFavoriteFlag(item) === true).map((item) => adapter.itemId(item));
    if (aids.length) recordFavoriteIds(favoriteUid, aids);
  }, [active, adapter, favoriteUid, items]);

  const resolveFavorited = (aid: string, item: unknown): boolean => {
    if (favoriteUid === null || !aid) return false;
    return getFavoriteOverride(favoriteUid, [aid]) ??
      (searchFavoriteFlag(item) === true || isKnownFavorite(favoriteUid, [aid]) === true);
  };

  const list = visibleCount > 0 ? items.slice(0, visibleCount) : [];
  const favoritedCount = accountSession
    ? list.filter((item) => resolveFavorited(adapter.itemId(item), item)).length
    : 0;
  const hasMoreInBuffer = visibleCount < items.length;
  const canLoadMore = Boolean(committedQuery) && (hasMoreInBuffer || !exhausted);
  const showSentinel = active && list.length > 0 && canLoadMore && !errorText;
  const fallbackTitle = parsedQuery?.allowAutoFallback && committedQuery === parsedQuery.raw &&
    committedQuery !== parsedQuery.coreTitle ? parsedQuery.coreTitle : "";

  const loadMore = useCallback(async () => {
    if (!committedQuery) return;
    const target = visibleCount + batchSize;
    if (items.length >= target || exhausted) {
      setVisibleCount(Math.min(target, items.length));
      return;
    }

    const requestEpoch = requestEpochRef.current;
    const requestQuery = committedQuery;
    const requestSort = searchSort;
    const requestKey = `${requestEpoch}:${nextServerPage}`;
    if (inFlightRef.current.has(requestKey)) return;
    const isCurrentRequest = () =>
      requestEpochRef.current === requestEpoch &&
      committedQueryRef.current === requestQuery &&
      searchSortRef.current === requestSort;
    if (!isCurrentRequest()) return;

    inFlightRef.current.add(requestKey);
    setLoading(true);
    setErrorText("");
    const merged = [...items];
    const seen = new Set(items.map((item) => adapter.itemId(item)).filter(Boolean));
    let page = nextServerPage;
    let apiTotal = total;
    let streak = emptyStreak;
    let done = false;
    let retriedAuth = false;
    try {
      while (merged.length < target && !done) {
        const result = await retryAfterAuthRefresh(() => adapter.fetchPage({
          query: requestQuery,
          sort: requestSort,
          page,
          cookies: loadSession()?.cookies ?? props.session.cookies,
        }), async () => {
          if (retriedAuth || !isCurrentRequest()) return false;
          retriedAuth = true;
          return await props.onAuthExpired() && isCurrentRequest();
        });
        if (!isCurrentRequest()) return;

        // Live search results can repeat across server pages.
        const before = merged.length;
        for (const item of result.list) {
          const aid = adapter.itemId(item);
          if (aid && seen.has(aid)) continue;
          if (aid) seen.add(aid);
          merged.push(item);
        }
        apiTotal = result.total ?? apiTotal;
        streak = merged.length === before ? streak + 1 : 0;
        done = (page === 1 && Boolean(fallbackTitle) && merged.length === 0) ||
          (apiTotal != null && merged.length >= apiTotal) || streak >= MAX_EMPTY_STREAK;
        page += 1;
      }
    } catch (err) {
      if (!isCurrentRequest()) return;
      setErrorText(requestErrorText(err));
    } finally {
      inFlightRef.current.delete(requestKey);
      if (isCurrentRequest()) {
        if (page > nextServerPage) {
          setItems(merged);
          setVisibleCount(Math.min(target, merged.length));
          setTotal(apiTotal);
          setNextServerPage(page);
          setLoadedPages(loadedPages + page - nextServerPage);
          setEmptyStreak(streak);
          setExhausted(done);
        }
        setLoading(false);
      }
    }
  }, [
    adapter,
    batchSize,
    committedQuery,
    emptyStreak,
    exhausted,
    fallbackTitle,
    items,
    loadedPages,
    nextServerPage,
    props.onAuthExpired,
    props.session.cookies,
    searchSort,
    total,
    visibleCount,
  ]);
  const loadMoreRef = useRef(loadMore);
  loadMoreRef.current = loadMore;

  const resetResults = useCallback(
    (q: string, sort: SortKey, breakdown: SearchBreakdown | null = null, usedFallback = false) => {
      requestEpochRef.current += 1;
      committedQueryRef.current = q;
      searchSortRef.current = sort;
      setCommittedQuery(q);
      setQueryInput(q);
      setSearchSort(sort);
      setParsedQuery(breakdown);
      setAutoFallback(usedFallback);
      // A new search always starts over from the first page.
      setItems([]);
      setVisibleCount(0);
      setTotal(null);
      setNextServerPage(1);
      setLoadedPages(0);
      setEmptyStreak(0);
      setExhausted(false);
      setErrorText("");
      setLoading(false);
      autoLoadArmedRef.current = true;
      scrollYRef.current = 0;
      scrollReadyRef.current = true;
      window.scrollTo({ top: 0, behavior: "auto" });
    },
    [],
  );

  const stateRef = useRef<SearchState>(initial);
  stateRef.current = {
    favoriteUid,
    queryInput,
    query: committedQuery,
    sort: searchSort,
    items,
    visibleCount,
    total,
    nextServerPage,
    loadedPages,
    emptyStreak,
    exhausted,
    scrollY: scrollYRef.current,
    parsedQuery,
    autoFallback,
  };

  const openResult = useCallback((item: unknown) => {
    const id = adapter.itemId(item);
    if (!id) return;
    scrollYRef.current = window.scrollY;
    saveState({ ...stateRef.current, scrollY: scrollYRef.current });
    props.onOpenComic(id);
  }, [adapter, props.onOpenComic]);

  const updateHistory = useCallback((next: string[]) => {
    historyRef.current = next;
    setHistory(next);
    if (next.length) writeJsonStorage(HISTORY_KEY, next);
    else removeStorage(HISTORY_KEY);
  }, []);

  const recordQuery = useCallback((q: string) => {
    const key = q.toLowerCase();
    updateHistory([q, ...historyRef.current.filter((item) => item.toLowerCase() !== key)].slice(0, MAX_SEARCH_HISTORY));
  }, [updateHistory]);

  const runSearch = useCallback((options?: {
    query?: string;
    sort?: SortKey;
    breakdown?: SearchBreakdown | null;
    autoFallback?: boolean;
  }) => {
    const parsed = parseShareQuery(options?.query ?? queryInput);
    const q = parsed.raw;
    if (!q) return;
    if (!options?.autoFallback) queryInputRef.current?.blur();
    const direct = adapter.numericShortcut && !options?.breakdown ? parsed.jmId : null;
    if (direct) {
      recordQuery(`JM${direct}`);
      scrollYRef.current = window.scrollY;
      if (stateRef.current.query) saveState({ ...stateRef.current, scrollY: scrollYRef.current });
      props.onOpenComic(direct);
      return;
    }
    const sort = options?.sort ?? searchSort;
    resetResults(q, sort, options?.breakdown ?? searchBreakdown(parsed), options?.autoFallback);
    if (!options?.autoFallback) recordQuery(q);
    setSearchParams({ search: "1", q, sort }, { replace: true, state: location.state });
  }, [adapter, location.state, props.onOpenComic, queryInput, recordQuery, resetResults, searchSort, setSearchParams]);

  // Consume prefill once per navigation. URL changes from back/forward and
  // legacy links share this path, while in-panel submissions already reset.
  useEffect(() => {
    if (handledLocationRef.current === location.key) return;
    handledLocationRef.current = location.key;
    const prefill = (readStorage(PREFILL_KEY) ?? "").trim();
    if (prefill) removeStorage(PREFILL_KEY);
    const parsed = parseShareQuery(prefill || searchParams.get("q") || "");
    const q = parsed.raw;
    const sort = coerceSort(searchParams.get("sort") ?? searchSortRef.current);
    if (prefill || q !== committedQueryRef.current) {
      if (adapter.numericShortcut && parsed.jmId && !location.state?.searchReturnBack) {
        recordQuery(`JM${parsed.jmId}`);
        props.onOpenComic(parsed.jmId, { fromPath: "/home/home?search=1", replace: true });
        return;
      }
      resetResults(q, sort, searchBreakdown(parsed));
      if (q) recordQuery(q);
    } else if (sort !== searchSortRef.current) {
      if (q) resetResults(q, sort, stateRef.current.parsedQuery, stateRef.current.autoFallback);
      else {
        searchSortRef.current = sort;
        setSearchSort(sort);
      }
    }
    if (prefill) setSearchParams({ search: "1", q, sort }, { replace: true, state: location.state });
  }, [adapter, coerceSort, location.key, location.state, props.onOpenComic, recordQuery, resetResults, searchParams, setSearchParams]);

  // A failed first page stays available for manual retry instead of looping.
  useEffect(() => {
    const epoch = requestEpochRef.current;
    if (!active || !committedQuery || committedQuery !== committedQueryRef.current ||
        searchSort !== searchSortRef.current || loading || exhausted || loadedPages > 0 ||
        firstRequestRef.current === epoch) return;
    firstRequestRef.current = epoch;
    void loadMore();
  }, [active, committedQuery, exhausted, loadMore, loadedPages, loading, searchSort]);

  useEffect(() => {
    if (!active || !parsedQuery || !fallbackTitle || loading || !exhausted || items.length ||
        committedQuery !== committedQueryRef.current || searchSort !== searchSortRef.current) return;
    runSearch({ query: fallbackTitle, breakdown: parsedQuery, autoFallback: true });
  }, [active, committedQuery, exhausted, fallbackTitle, items.length, loading, parsedQuery, runSearch, searchSort]);

  /**
   * One batch per approach to the bottom. IntersectionObserver and scroll events
   * both feed this latch: either signal can be delayed or missed while results
   * reflow, but the latch prevents one gesture from revealing several batches.
   */
  const tryAutoLoad = useCallback(() => {
    const el = scrollSentinelRef.current;
    if (!el || !scrollReadyRef.current) return;
    const inView =
      el.getBoundingClientRect().top <= window.innerHeight + SENTINEL_MARGIN_PX;
    if (!inView) {
      autoLoadArmedRef.current = true;
      return;
    }
    if (!autoLoadArmedRef.current) return;
    autoLoadArmedRef.current = false;
    void loadMoreRef.current();
  }, []);

  useEffect(() => {
    if (!showSentinel) return;
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        tryAutoLoad();
      });
    };
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [showSentinel, tryAutoLoad]);

  useEffect(() => {
    const el = scrollSentinelRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) tryAutoLoad();
        else if (scrollReadyRef.current) autoLoadArmedRef.current = true;
      },
      { rootMargin: `${SENTINEL_MARGIN_PX}px 0px` },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [showSentinel, tryAutoLoad]);

  // Restore the outgoing scroll offset once the restored results are laid out.
  //
  // `scrollYRef` is seeded with the cached offset and the scroll listener stays
  // muted until the restore has been applied, so nothing can overwrite the
  // remembered position with the 0 the fresh page starts at. The effect is
  // deliberately re-entrant: StrictMode mounts, unmounts and mounts again, and
  // its first cleanup cancels the pending frame.
  useEffect(() => {
    if (!pendingRestore || requestEpochRef.current !== 0) return;
    let cancelled = false;
    let raf2 = 0;
    const apply = () => {
      if (cancelled) return;
      window.scrollTo({ top: initial.scrollY, behavior: "auto" as ScrollBehavior });
      scrollYRef.current = window.scrollY;
      scrollReadyRef.current = true;
    };
    const raf1 = requestAnimationFrame(() => {
      apply();
      raf2 = requestAnimationFrame(apply);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [initial.scrollY, pendingRestore]);

  const persistSearch = useCallback(() => {
    const state = stateRef.current;
    if (state.query && state.query === committedQueryRef.current && state.sort === searchSortRef.current) {
      saveState({ ...state, scrollY: scrollYRef.current });
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    persistSearch();
  }, [active, autoFallback, committedQuery, exhausted, items, loadedPages, nextServerPage, parsedQuery, persistSearch, searchSort, total, visibleCount]);

  useEffect(() => {
    if (!active) return;
    const onScroll = () => {
      if (!scrollReadyRef.current) return;
      scrollYRef.current = window.scrollY;
      const now = Date.now();
      if (now - lastPersistRef.current < 1000) return;
      lastPersistRef.current = now;
      persistSearch();
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [active, persistSearch]);

  useEffect(() => {
    if (!active) return;
    window.addEventListener("pagehide", persistSearch);
    document.addEventListener("visibilitychange", persistSearch);
    return () => {
      window.removeEventListener("pagehide", persistSearch);
      document.removeEventListener("visibilitychange", persistSearch);
    };
  }, [active, persistSearch]);

  useLayoutEffect(() => () => persistSearch(), [persistSearch]);

  const clearResults = useCallback(() => {
    resetResults("", searchSort);
    setSearchParams({ search: "1" }, { replace: true, state: location.state });
    saveState(emptyState(searchSort));
  }, [location.state, resetResults, searchSort, setSearchParams]);

  const activate = () => {
    if (active || activatingRef.current) return;
    activatingRef.current = true;
    setSearchParams({ search: "1" }, { state: { searchFromHome: true } });
  };

  const closePanel = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    queryInputRef.current?.blur();
    if (location.state?.returnTo) {
      if (location.state.searchReturnBack) navigate(-1);
      else navigate(location.state.returnTo, { replace: true });
    } else if (location.state?.searchFromHome) navigate(-1);
    else setSearchParams({}, { replace: true });
  }, [location.state, navigate, setSearchParams]);
  const closePanelRef = useRef(closePanel);
  closePanelRef.current = closePanel;

  useLayoutEffect(() => {
    if (!active && wasActiveRef.current) {
      activatingRef.current = false;
      closingRef.current = false;
      queryInputRef.current?.blur();
      composingRef.current = false;
      resetResults("", searchSort);
      saveState(emptyState(searchSort));
    }
    wasActiveRef.current = active;
  }, [active, resetResults, searchSort]);

  useEffect(() => {
    if (!active) return;
    return registerBackHandler(() => {
      closePanelRef.current();
      return true;
    });
  }, [active]);

  const changeSort = (sort: SortKey) => {
    if (sort === searchSort) return;
    if (committedQuery) runSearch({ sort, query: committedQuery, breakdown: parsedQuery, autoFallback });
    else {
      searchSortRef.current = sort;
      setSearchSort(sort);
      setSearchParams({ search: "1", sort }, { replace: true, state: location.state });
    }
  };

  const quickSearches = parsedQuery ? [
    { label: "搜标题", query: parsedQuery.coreTitle },
    ...parsedQuery.authors.map((query) => ({ label: "搜作者", query })),
    { label: "原词", query: parsedQuery.raw },
  ].filter(({ query }) => query !== committedQuery) : [];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <form
        role="search"
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!composingRef.current) runSearch();
        }}
      >
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
          <input
            ref={queryInputRef}
            // Ask the IME for a "search" action key instead of a plain
            // return. Kept as `type="text"`: `type="search"` would change the
            // field's ARIA role (searchbox) for no extra phone benefit.
            enterKeyHint="search"
            className="h-10 w-full rounded-pill border border-zinc-300 bg-surface pl-10 pr-3.5 text-[13px]"
            placeholder="搜索关键词 / 标签 / JM号"
            aria-label="搜索关键词、标签或 JM号"
            value={queryInput}
            onFocus={activate}
            onClick={activate}
            onChange={(e) => {
              activate();
              setQueryInput(e.currentTarget.value);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              composingRef.current = false;
              setQueryInput(e.currentTarget.value);
            }}
            onBlur={() => {
              // Some Windows IME paths may miss compositionend on blur.
              composingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (composingRef.current || e.nativeEvent.isComposing)) e.preventDefault();
            }}
          />
        </div>
        {active ? (
          <>
            <button
              type="submit"
              className="h-9 shrink-0 rounded-pill border border-zinc-300 px-3 text-[13px] hover:bg-zinc-50 disabled:opacity-60"
              disabled={!queryInput.trim()}
            >
              搜索
            </button>
            <button
              type="button"
              className="h-9 shrink-0 px-1.5 text-[13px] text-zinc-600 hover:text-zinc-900"
              onClick={closePanel}
            >
              取消
            </button>
          </>
        ) : null}
      </form>

      {active ? (
        <>
          <div className="rounded-lg border border-zinc-200 bg-surface p-3">
            <div className="grid grid-cols-4 gap-1.5" role="group" aria-label="排序方式">
              {adapter.sorts.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  aria-pressed={searchSort === option.key}
                  className={`h-[30px] whitespace-nowrap rounded-pill border px-1.5 text-xs font-medium transition-colors ${searchSort === option.key
                    ? "border-zinc-900 bg-zinc-900 text-white"
                    : "border-zinc-300 text-zinc-600 hover:text-zinc-900"}`}
                  onClick={() => changeSort(option.key)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <div className="mt-2 flex items-center justify-between gap-2">
              <label className="flex h-[30px] items-center gap-1 rounded-pill border border-zinc-200 px-2.5 text-xs text-zinc-700">
                <span className="whitespace-nowrap text-xs text-zinc-500">每次加载</span>
                <select
                  className="border-0 bg-transparent text-xs"
                  value={String(batchSize)}
                  aria-label="每次加载结果数"
                  onChange={(e) => setBatchSize(Number(e.currentTarget.value) || DEFAULT_BATCH_SIZE)}
                >
                  {BATCH_SIZE_OPTIONS.map((n) => (
                    <option key={n} value={String(n)}>
                      {n} 条
                    </option>
                  ))}
                </select>
              </label>
              <div className="flex items-center gap-2 whitespace-nowrap text-xs">
                <span role="status" className="text-zinc-600">
                  {loading ? "加载中…" : !canLoadMore && committedQuery && !errorText ? "已全部加载" : ""}
                </span>
                <button
                  type="button"
                  className="h-[30px] rounded-pill border border-zinc-300 px-2.5 hover:bg-zinc-50 disabled:opacity-60"
                  onClick={clearResults}
                  disabled={!committedQuery && !items.length}
                >
                  清空结果
                </button>
              </div>
            </div>

            {errorText ? (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                <span className="min-w-0 flex-1">{errorText}</span>
                <button
                  type="button"
                  className="h-8 rounded-pill border border-red-200 bg-white px-3 text-xs font-medium hover:bg-red-100"
                  onClick={() => void loadMore()}
                  disabled={loading || exhausted}
                >
                  重试
                </button>
              </div>
            ) : null}
          </div>

          {!committedQuery || (exhausted && !list.length) ? (
            <>
              <section aria-label="搜索记录" className="space-y-2 rounded-lg border border-zinc-200 bg-surface p-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-zinc-900">搜索记录</h2>
                  {history.length > 0 ? (
                    <button
                      type="button"
                      className="min-h-8 rounded-pill px-2 text-xs text-zinc-500 hover:bg-zinc-50 hover:text-zinc-900"
                      onClick={() => updateHistory([])}
                    >
                      清空记录
                    </button>
                  ) : null}
                </div>
                {history.length === 0 ? (
                  <p className="text-xs text-zinc-500">暂无搜索记录（最多保存 12 条）</p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {history.map((h) => (
                      <div key={h} className="flex min-h-8 max-w-full items-center rounded-pill border border-zinc-200 px-0.5 text-xs text-zinc-800">
                        <button
                          type="button"
                          className="min-h-8 min-w-0 truncate rounded-pill pl-2.5 pr-1 hover:bg-zinc-50"
                          onClick={() => runSearch({ query: h })}
                          title={h}
                        >
                          {h}
                        </button>
                        <button
                          type="button"
                          className="h-7 w-7 shrink-0 rounded-full text-base text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
                          aria-label={`删除搜索记录 ${h}`}
                          onClick={() => updateHistory(historyRef.current.filter((item) => item !== h))}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
              <HomeCategoryTags session={props.session} onAuthExpired={props.onAuthExpired} onSelect={(query) => runSearch({ query })} />
            </>
          ) : null}

          {parsedQuery && quickSearches.length ? (
            <div className="space-y-1.5 text-xs text-zinc-600">
              {autoFallback ? (
                <p role="status">原词无结果，已自动按核心标题「{parsedQuery.coreTitle}」搜索</p>
              ) : null}
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="快捷改搜">
                <span>快捷改搜</span>
                {quickSearches.map(({ label, query }) => (
                  <button
                    key={`${label}:${query}`}
                    type="button"
                    title={`${label}：${query}`}
                    className="h-7 max-w-full truncate rounded-pill border border-zinc-200 bg-surface px-2.5 hover:bg-zinc-50 hover:text-zinc-900"
                    onClick={() => runSearch({
                      query,
                      breakdown: label === "原词" ? { ...parsedQuery, allowAutoFallback: false } : parsedQuery,
                    })}
                  >
                    {label}：{query}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {committedQuery ? (
            <div className={viewMode === "list" ? "rounded-lg border border-zinc-200 bg-white p-4" : "min-w-0"}>
              <div className="mb-3 flex items-center justify-between gap-2 text-sm font-medium text-zinc-900">
                <div className="text-xs text-zinc-600">
                  {total != null ? `共 ${total} 条 · ` : ""}已加载 {list.length}
                  {accountSession ? ` · 已收藏 ${favoritedCount}` : ""}
                </div>
                <ListViewToggle value={viewMode} onChange={setViewMode} />
              </div>
              {!list.length && !loading ? (
                <EmptyState
                  compact
                  title="暂无结果"
                  description="换个关键词、排序方式，或稍后再试。"
                />
              ) : viewMode === "card" ? (
                <div className="grid grid-cols-2 gap-x-4 gap-y-5 md:grid-cols-3">
                  {list.map((item, idx) => {
                    const aid = adapter.itemId(item);
                    const isFavorited = resolveFavorited(aid, item);
                    return (
                      <AlbumGridCard
                        key={`${aid}-${idx}`}
                        aid={aid}
                        title={adapter.itemTitle(item) || `搜索结果 ${idx + 1}`}
                        author={adapter.itemAuthor(item)}
                        coverUrl={adapter.itemCover(item)}
                        favorited={isFavorited}
                        onOpen={() => openResult(item)}
                      />
                    );
                  })}
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {list.map((item, idx) => {
                    const aid = adapter.itemId(item);
                    const isFavorited = resolveFavorited(aid, item);
                    const title = adapter.itemTitle(item) || `搜索结果 ${idx + 1}`;
                    const author = adapter.itemAuthor(item);
                    const row = item as { category?: { title?: string }; category_sub?: { title?: string } } | null;
                    const categoryMain = row?.category?.title ?? "";
                    const categorySub = row?.category_sub?.title ?? "";
                    const category =
                      categoryMain && categorySub ? `${categoryMain}/${categorySub}` : categoryMain || categorySub;
                    const cover = adapter.itemCover(item);

                    return (
                      <div
                        key={`${aid}-${idx}`}
                        className="flex items-center justify-between gap-3 rounded-md border border-zinc-200 bg-surface px-3 py-2"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <div className="relative h-16 w-12 flex-none overflow-hidden rounded bg-zinc-100">
                            <CoverImage src={cover} alt={title} aid={aid} className="h-full w-full object-cover" />
                          </div>
                          <div className="min-w-0">
                            <button
                              type="button"
                              className="line-clamp-2 text-left text-sm font-medium text-zinc-900 hover:underline"
                              onClick={() => openResult(item)}
                              disabled={!aid}
                            >
                              {title}
                            </button>
                            <div className="mt-1 flex items-center gap-1.5 text-xs text-zinc-600">
                              <span className="min-w-0 truncate">
                                {author ? `${author} · ` : ""}
                                {category ? `${category} · ` : ""}
                                {adapter.idLabel}：{aid || "—"}
                              </span>
                              {isFavorited ? (
                                <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-pill bg-rose-500/10 px-1.5 py-0.5 text-[10px] font-medium text-zinc-700">
                                  <Heart className="h-2.5 w-2.5 fill-rose-500 text-rose-500" aria-hidden="true" />
                                  已收藏
                                </span>
                              ) : null}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="h-8 flex-none rounded-md border border-zinc-200 bg-surface px-2 text-sm text-zinc-900 hover:bg-zinc-50 disabled:opacity-60"
                          onClick={() => openResult(item)}
                          disabled={!aid}
                        >
                          详情
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {list.length ? (
                <>
                  {showSentinel ? <div ref={scrollSentinelRef} className="h-px w-full" aria-hidden="true" /> : null}
                  <div className="flex items-center justify-center gap-2 py-3 text-xs text-zinc-500">
                    {!canLoadMore ? (
                      <span>已经到底了 · 共 {list.length} 条</span>
                    ) : !errorText ? (
                      <button
                        type="button"
                        className="inline-flex items-center gap-2 hover:text-zinc-900 hover:underline disabled:opacity-60"
                        onClick={() => void loadMore()}
                        disabled={loading}
                      >
                        {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                        {loading ? "正在加载更多…" : `点击或继续下滑加载更多（每次 ${batchSize} 条）`}
                      </button>
                    ) : null}
                  </div>
                </>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
