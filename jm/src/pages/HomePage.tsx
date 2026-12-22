import { getProgressSyncVersion, subscribeProgressSync } from "../reading/progress";
import { feedSnapshots, loadHomeFeed, saveHomeFeed } from "../cache/homeFeed";
import { validAlbum } from "../sources/albumGuard";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import useSWR from "swr";
import { ChevronRight, RefreshCw } from "lucide-react";

import { isAccountSession, loadSession, type Session } from "../auth/session";
import { isAuthExpiredError, requestErrorText, retryAfterAuthRefresh } from "../auth/errors";
import AlbumFeedFooter from "../components/AlbumFeedFooter";
import AlbumGridCard from "../components/AlbumGridCard";
import BackToTopButton from "../components/BackToTopButton";
import CoverImage from "../components/CoverImage";
import EmptyState from "../components/EmptyState";
import HomeRecommendStrip from "../components/HomeRecommendStrip";
import HomeSearchPanel, { type OpenHomeComic } from "../components/HomeSearchPanel";
import ListViewToggle from "../components/ListViewToggle";
import PullRefreshContainer from "../components/PullRefreshContainer";
import VirtualGrid from "../components/VirtualGrid";
import { getImgBase } from "../config/endpoints";
import { useAlbumFeed, type AlbumEntry, type AlbumFeedPage } from "../hooks/useAlbumFeed";
import { type ViewMode, usePersistedViewMode } from "../hooks/usePersistedViewMode";
import {
  getFavoriteRecommendations, recommendationPreview, visibleRecommendations, getRecommendPreferenceVersion, subscribeRecommendPreferences,
  type RecommendationResult, type RecommendedAlbum,
} from "../recommend/favoriteRecommend";
import { readStorage, writeStorage } from "../utils/storage";
import { useFailureRecovery } from "../platform/networkRecovery";

type RawRecord = Record<string, unknown>;

/** Top-level categories offered as a filter row on 发现. */
const HOME_FILTERS = ["全部", "短篇", "同人", "单行本"] as const;
const CATEGORY_SLUG = { 全部: "0", 短篇: "short", 同人: "doujin", 单行本: "single" } as const;
const FEED_MODES = [
  { label: "最新", sort: "mr" },
  { label: "日榜", sort: "mv_t" },
  { label: "周榜", sort: "mv_w" },
  { label: "月榜", sort: "mv_m" },
] as const;
const EMPTY_RECOMMENDATIONS: RecommendedAlbum[] = [];
const FILTER_CHIP = "h-[30px] rounded-pill border px-3.5 text-xs font-medium transition-colors";
const REFRESH_BUTTON = "h-8 rounded-pill border border-zinc-200 bg-surface px-3 text-xs hover:bg-zinc-50";
const HOME_VIEW_KEY = "jm_view_home_latest";

type HomeFilter = (typeof HOME_FILTERS)[number];
type FeedMode = (typeof FEED_MODES)[number];

const lastModeByUid = new Map<string, FeedMode>();

function isRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => toText(item))
      .filter(Boolean)
      .join(", ");
  }
  if (isRecord(value)) {
    return pickText(value, ["name", "title"]);
  }
  return "";
}

function pickText(item: RawRecord, keys: string[]): string {
  for (const key of keys) {
    const text = toText(item[key]);
    if (text) return text;
  }
  return "";
}

function extractList(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (!isRecord(raw)) return [];

  const keys = ["content", "list", "data", "albums", "items", "results"];
  for (const key of keys) {
    const value = raw[key];
    if (Array.isArray(value)) return value;
  }
  for (const key of keys) {
    const value = raw[key];
    if (isRecord(value)) {
      const nested = extractList(value);
      if (nested.length) return nested;
    }
  }
  return [];
}

function normalizeCover(src: string, aid: string): string {
  const base = getImgBase().replace(/\/$/, "");
  if (src) {
    if (/^https?:\/\//i.test(src)) return src;
    if (src.startsWith("//")) return `https:${src}`;
    if (src.startsWith("/")) return `${base}${src}`;
    if (src.startsWith("media/")) return `${base}/${src}`;
    return src;
  }
  return aid ? `${base}/media/albums/${aid}_3x4.jpg` : "";
}

function normalizeFeedItem(item: RawRecord, idx: number): AlbumEntry {
  const aid = pickText(item, ["id", "aid", "album_id", "albumId", "comic_id", "comicId"]);
  const title =
    pickText(item, ["name", "title", "album_name", "albumName", "album_title", "albumTitle", "comic_name"]) ||
    (aid ? `JM${aid}` : `作品 ${idx + 1}`);
  const author = pickText(item, ["author", "authors", "author_name", "authorName"]);
  const coverUrl = normalizeCover(
    pickText(item, ["cover", "cover_url", "coverUrl", "image", "image_url", "imageUrl", "thumb", "thumbnail"]),
    aid,
  );
  return { aid, title, author, coverUrl };
}

function HomeFeedSkeleton(props: { viewMode: ViewMode }) {
  if (props.viewMode === "list") {
    return (
      <div className="flex flex-col gap-2" role="status" aria-label="作品加载中">
        {Array.from({ length: 4 }, (_, idx) => (
          <div
            key={idx}
            className="flex h-[82px] animate-pulse items-center gap-3 rounded-md border border-zinc-200 px-3 py-2"
          >
            <div className="h-16 w-12 flex-none rounded bg-zinc-200" />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="h-4 w-2/3 rounded bg-zinc-200" />
              <div className="h-3 w-1/2 rounded bg-zinc-100" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 gap-x-4 gap-y-5 md:grid-cols-3" role="status" aria-label="作品加载中">
      {Array.from({ length: 6 }, (_, idx) => (
        <div key={idx} className="animate-pulse">
          <div className="aspect-[3/4] rounded-xl bg-zinc-200" />
          <div className="space-y-2 py-2">
            <div className="h-4 w-4/5 rounded bg-zinc-200" />
            <div className="h-3 w-3/5 rounded bg-zinc-100" />
            <div className="h-3 w-2/5 rounded bg-zinc-100" />
          </div>
        </div>
      ))}
    </div>
  );
}

function HomeFeed({ feedKey, session, onAuthExpired, onOpenComic, mode, homeFilter, onModeChange, onFilterChange, recommendations, refreshRecommendations }: {
  feedKey: string;
  session: Session;
  onAuthExpired: () => Promise<boolean>;
  onOpenComic: OpenHomeComic;
  mode: FeedMode;
  homeFilter: HomeFilter;
  onModeChange: (mode: FeedMode) => void;
  onFilterChange: (filter: HomeFilter) => void;
  recommendations: (openComic: (aid: string) => void) => ReactNode;
  refreshRecommendations: (forceFavoritesRefresh: boolean) => Promise<unknown>;
}) {
  const { cookies } = session;
  const cookiesRef = useRef(cookies);
  cookiesRef.current = cookies;
  const [position] = useState(() => feedSnapshots.get(feedKey));
  const [initial] = useState(() => position?.feed ?? loadHomeFeed(feedKey));
  const [viewMode, setViewMode] = usePersistedViewMode(HOME_VIEW_KEY, "card");
  const latest = mode.sort === "mr";
  const category = latest ? CATEGORY_SLUG[homeFilter] : "0";
  const owner = String(session.user.uid ?? "guest").trim() || "guest";
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const fetchPage = useCallback(async (page: number): Promise<AlbumFeedPage> => {
    const { invoke } = await import("@tauri-apps/api/core");
    // Official filters use slugs. The display label 单行本 is returned as 單本.
    const request = () => invoke<unknown>("api_category_search", {
      category, sort: mode.sort, page: String(page), cookies: loadSession()?.cookies ?? cookiesRef.current,
    });
    const raw = await request().catch(async (error: unknown) => {
      if (category === "0" || !/HTTP(?:_STATUS=| )5\d\d\b/i.test(requestErrorText(error))) throw error;
      await new Promise(resolve => setTimeout(resolve, 600));
      if (!mounted.current || String(loadSession()?.user.uid ?? "guest").trim() !== owner) throw error;
      return request();
    });
    const list = extractList(raw);
    const cards = list.filter(isRecord).map((row, index) => {
      const card = normalizeFeedItem(row,index);
      return validAlbum(card.aid,card.title,card.author,row.cover ?? row.cover_url ?? row.image) ? card : null;
    }).filter((row):row is NonNullable<typeof row> => row!==null);
    if ((!cards.length && list.length) || (!Array.isArray(raw) && (!isRecord(raw) ||
        !["content","list","data","albums","items","results"].some(key => Array.isArray(raw[key]) || isRecord(raw[key]))))) {
      throw Error("作品列表数据异常，请刷新重试");
    }
    const rawTotal = isRecord(raw) ? raw.total : undefined;
    const total = typeof rawTotal === "number" || (typeof rawTotal === "string" && rawTotal.trim())
      ? Number(rawTotal)
      : NaN;
    return {
      items: cards,
      count: list.length,
      total: Number.isFinite(total) && total >= 0 ? total : null,
      pageKey: cards.map(({ aid }) => aid).join(","),
    };
  }, [category, owner, mode.sort]);

  const { feed, busy, failure, refresh: refreshFeed, loadMore, retry } = useAlbumFeed(
    fetchPage, onAuthExpired, initial, {
      maxPagesPerFill: 2, firstScreenSize: 6, revalidate: !position,
    },
  );
  useEffect(() => {
    if (!busy && !failure && feed !== initial) saveHomeFeed(feedKey,feed);
  },[feedKey,feed,busy,failure,initial]);
  const cards = feed.buffer.slice(0, feed.limit);
  // A small server page can leave the footer in view after every batch.
  const needsManualContinuation = category !== "0" && !busy && !failure && feed.hasMore && cards.length < 6;
  const latestFeed = useRef(feed);
  const scrollY = useRef(position?.scrollY ?? 0);
  const savePosition = useCallback(() => {
    if (loadSession() && latestFeed.current.nextPage > 1 && (position || latestFeed.current !== initial)) {
      feedSnapshots.set(feedKey, { feed: latestFeed.current, scrollY: scrollY.current });
    }
  }, [feedKey,initial,position]);

  useLayoutEffect(() => {
    latestFeed.current = feed;
    savePosition();
  }, [feed, savePosition]);

  useLayoutEffect(() => {
    const top = position?.scrollY ?? 0;
    const restore = () => {
      window.scrollTo({ top, behavior: "instant" });
      scrollY.current = window.scrollY;
    };
    restore();
    // The virtual grid may refine its estimated height on the first frame.
    const frame = top > 0 ? window.requestAnimationFrame(restore) : 0;
    const trackScroll = () => { scrollY.current = window.scrollY; };
    window.addEventListener("scroll", trackScroll, { passive: true });
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("scroll", trackScroll);
      savePosition();
    };
  }, [position, savePosition]);

  const rememberPosition = () => {
    scrollY.current = window.scrollY;
    savePosition();
  };

  const openComic = (aid: string) => {
    rememberPosition();
    onOpenComic(aid);
  };

  const refreshHome = async () => {
    window.scrollTo({ top: 0, behavior: "instant" });
    scrollY.current = window.scrollY;
    const pendingFeed = refreshFeed();
    void refreshRecommendations(true);
    await pendingFeed;
  };

  const renderItem = (item: AlbumEntry) => {
    const { aid, title, author, coverUrl } = item;
    if (viewMode === "card") {
      return <AlbumGridCard {...item} onOpen={() => openComic(aid)} />;
    }
    return (
      <div className="flex items-center gap-3 rounded-lg border border-zinc-200 bg-white p-2.5 shadow-sm">
        <div className="relative h-[76px] w-[57px] flex-none overflow-hidden rounded-xl bg-zinc-100">
          <CoverImage src={coverUrl} alt={title} aid={aid} className="h-full w-full object-cover" />
        </div>
        <div className="min-w-0 flex-1">
          <button
            type="button"
            className="line-clamp-2 w-full text-left text-[13px] font-medium text-zinc-900 hover:underline"
            onClick={() => openComic(aid)}
          >
            {title}
          </button>
          <div className="mt-1 truncate text-[11px] text-zinc-500">作者：{author || "未知"}</div>
          <div className="truncate font-mono text-[10px] tracking-wide text-zinc-400">AID：{aid}</div>
        </div>
        <button
          type="button"
          className="flex h-9 w-9 flex-none items-center justify-center rounded-pill border border-zinc-300 text-zinc-500 hover:bg-zinc-50"
          onClick={() => openComic(aid)}
          aria-label="详情"
        >
          <ChevronRight className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    );
  };

  return (
    <PullRefreshContainer onRefresh={refreshHome} className="flex min-w-0 flex-col gap-5">
      {recommendations(openComic)}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="首页榜单">
            {FEED_MODES.map((option) => (
              <button
                key={option.sort}
                type="button"
                aria-pressed={mode === option}
                className={`${FILTER_CHIP} ${mode === option
                  ? "border-zinc-900 bg-zinc-900 text-white"
                  : "border-zinc-300 text-zinc-600 hover:text-zinc-900"}`}
                onClick={() => {
                  if (mode === option) return;
                  rememberPosition();
                  onModeChange(option);
                }}
              >
                {option.label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-label="刷新首页"
              title="刷新首页"
              className="flex h-9 w-9 items-center justify-center rounded-pill border border-zinc-200 bg-surface text-zinc-500 hover:text-zinc-900 disabled:opacity-60"
              disabled={busy}
              onClick={() => void refreshHome()}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} aria-hidden="true" />
            </button>
            <ListViewToggle value={viewMode} onChange={setViewMode} />
          </div>
        </div>
        {latest ? (
          <div className="flex flex-wrap gap-2" role="group" aria-label="最新分类">
            {HOME_FILTERS.map((name) => (
              <button
                key={name}
                type="button"
                onClick={() => {
                  if (homeFilter === name) return;
                  rememberPosition();
                  onFilterChange(name);
                }}
                aria-pressed={homeFilter === name}
                className={`${FILTER_CHIP} ${homeFilter === name
                  ? "border-zinc-300 bg-surface text-zinc-900"
                  : "border-transparent text-zinc-500 hover:text-zinc-900"}`}
              >
                {name}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {cards.length ? (
        <VirtualGrid
          items={cards}
          viewMode={viewMode}
          gapClassName={viewMode === "card" ? "gap-x-4 gap-y-5" : "gap-3"}
          getKey={(item) => item.aid}
          renderItem={renderItem}
        />
      ) : busy ? (
        <HomeFeedSkeleton viewMode={viewMode} />
      ) : !feed.hasMore && !failure ? (
        category !== "0" ? (
          <EmptyState
            title={`没有“${homeFilter}”分类的作品`}
            action={<button type="button" onClick={() => onFilterChange("全部")} className={REFRESH_BUTTON}>清除筛选</button>}
          />
        ) : <EmptyState title={latest ? "暂无更新" : "榜单暂无作品"} />
      ) : null}

      <AlbumFeedFooter
        busy={busy}
        loaded={cards.length}
        hasMore={feed.hasMore || feed.buffer.length > feed.limit}
        paused={needsManualContinuation}
        error={failure?.text}
        onMore={() => void loadMore()}
        onRetry={() => void retry()}
      />
      {needsManualContinuation ? (
        <button type="button" className={`self-center ${REFRESH_BUTTON}`} onClick={() => void loadMore()}>加载更多</button>
      ) : null}
      <BackToTopButton />
    </PullRefreshContainer>
  );
}

export default function HomePage({ session, onAuthExpired, onRequireLogin, onOpenComic }: {
  session: Session;
  onAuthExpired: () => Promise<boolean>;
  onRequireLogin?: () => void;
  onOpenComic: OpenHomeComic;
}) {
  const [searchParams] = useSearchParams();
  const searchActive = searchParams.get("search") === "1" || searchParams.has("q");
  const uid = String(session.user.uid ?? "guest").trim() || "guest";
  const [homeFilter, setHomeFilter] = useState<HomeFilter>(() => {
    const stored = readStorage("jm_home_filter");
    if (stored === "日漫") return "短篇";
    return HOME_FILTERS.find((filter) => filter === stored) ?? "全部";
  });
  const [mode, setMode] = useState(() => lastModeByUid.get(uid) ?? FEED_MODES[0]);
  const feedKey = JSON.stringify([uid,mode.sort,mode.sort === "mr" ? CATEGORY_SLUG[homeFilter] : "0"]);

  useEffect(() => {
    writeStorage("jm_home_filter", homeFilter);
  }, [homeFilter]);

  const accountSession = isAccountSession(session);
  const recommendPrefVersion = useSyncExternalStore(
    subscribeRecommendPreferences, () => getRecommendPreferenceVersion(uid),
  );
  const recommendationScope = !searchActive && accountSession ? `${uid}:${recommendPrefVersion}` : null;
  const preview = useMemo(() => recommendationScope ? recommendationPreview(uid) : undefined,
    [uid, recommendationScope]);
  const activeRecommendationScope = useRef(recommendationScope);
  useLayoutEffect(() => { activeRecommendationScope.current = recommendationScope; }, [recommendationScope]);
  const recommendationRefresh = useRef<{ scope: string; forceFavoritesRefresh: boolean } | null>(null);
  const lastRecommendationRefresh = useRef<{ scope: string; completedAt: number } | null>(null);
  const { data, error, isLoading, isValidating, mutate: mutateRecommendations } = useSWR<RecommendationResult>(
    recommendationScope !== null ? ["home-recommend", uid, recommendPrefVersion] : null,
    () => {
      const refresh = recommendationRefresh.current?.scope === recommendationScope ? recommendationRefresh.current : null;
      const isCurrent = () => activeRecommendationScope.current === recommendationScope &&
        getRecommendPreferenceVersion(uid) === recommendPrefVersion;
      return retryAfterAuthRefresh(() => {
        if (!isCurrent() || (refresh && recommendationRefresh.current !== refresh)) {
          throw new DOMException("Recommendation request superseded", "AbortError");
        }
        const current = loadSession();
        if (isAccountSession(current) && String(current.user.uid).trim() !== uid) {
          throw new DOMException("Recommendation account changed", "AbortError");
        }
        return getFavoriteRecommendations(current ?? session, Boolean(refresh), refresh?.forceFavoritesRefresh, {
          onUpdate: (updatedResult) => {
            if (isCurrent()) void mutateRecommendations(updatedResult, { revalidate: false });
          },
        });
      }, onAuthExpired);
    },
    {
      fallbackData: preview,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      shouldRetryOnError: false,
    },
  );

  useFailureRecovery({
    hasFailure: Boolean(error) && recommendationScope !== null && !isAuthExpiredError(error),
    busy: isValidating,
    onRecover: () => {
      void mutateRecommendations();
    },
    enableDelayedRetry: true,
  });

  const syncVersion = useSyncExternalStore(subscribeProgressSync, getProgressSyncVersion);
  const recommendedItems = useMemo(() => data?.items.length && recommendationScope
    ? visibleRecommendations(uid, data.items) : EMPTY_RECOMMENDATIONS,
    [data, recommendationScope, uid, syncVersion]);

  const refreshRecommendations = async (forceFavoritesRefresh: boolean) => {
    const pending = recommendationRefresh.current;
    const last = lastRecommendationRefresh.current;
    if (recommendationScope === null ||
      (pending?.scope === recommendationScope && (!forceFavoritesRefresh || pending.forceFavoritesRefresh)) ||
      (!forceFavoritesRefresh && last?.scope === recommendationScope && Date.now() - last.completedAt < 2000)) return;
    const request = { scope: recommendationScope, forceFavoritesRefresh };
    recommendationRefresh.current = request;
    try {
      // Revalidation uses SWR's error state and retains any existing data on failure.
      await mutateRecommendations();
    } finally {
      if (recommendationRefresh.current === request) {
        recommendationRefresh.current = null;
        lastRecommendationRefresh.current = { scope: request.scope, completedAt: Date.now() };
      }
    }
  };

  const refreshing = isValidating && recommendationRefresh.current?.scope === recommendationScope;
  const errorText = error ? requestErrorText(error).trim().split(/\r?\n/, 1)[0].slice(0, 120) || "推荐加载失败" : undefined;

  return (
    <div className="flex min-w-0 flex-col gap-5 pb-2 pt-1">
      <HomeSearchPanel
        active={searchActive}
        session={session}
        onAuthExpired={onAuthExpired}
        onOpenComic={onOpenComic}
      />
      {!searchActive ? (
        <HomeFeed
          key={feedKey}
          feedKey={feedKey}
          session={session}
          onAuthExpired={onAuthExpired}
          onOpenComic={onOpenComic}
          mode={mode}
          homeFilter={homeFilter}
          onModeChange={(next) => {
            lastModeByUid.set(uid, next);
            setMode(next);
          }}
          onFilterChange={setHomeFilter}
          recommendations={(openComic) => (
            <HomeRecommendStrip
              visible={accountSession}
              items={recommendedItems}
              loading={isLoading}
              refreshing={refreshing}
              errorText={errorText}
              emptyReason={data?.status === "no_favorites" ? "no_favorites" : "empty"}
              onRefresh={() => void refreshRecommendations(false)}
              onReLogin={isAuthExpiredError(error) ? onRequireLogin : undefined}
              onOpenComic={openComic}
            />
          )}
          refreshRecommendations={refreshRecommendations}
        />
      ) : null}
    </div>
  );
}
