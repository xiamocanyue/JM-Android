import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";

import type { Session } from "../auth/session";
import { isAuthExpiredError } from "../auth/errors";
import AlbumFeedFooter from "../components/AlbumFeedFooter";
import AlbumFeedSkeleton from "../components/AlbumFeedSkeleton";
import BackToTopButton from "../components/BackToTopButton";
import CoverImage from "../components/CoverImage";
import ListViewToggle from "../components/ListViewToggle";
import PullRefreshContainer from "../components/PullRefreshContainer";
import { useToast } from "../components/Toast";
import VirtualGrid from "../components/VirtualGrid";
import { getImgBase } from "../config/endpoints";
import { parseAlbumPage, useAlbumFeed, type AlbumEntry, type AlbumFeedSnapshot } from "../hooks/useAlbumFeed";
import { usePersistedViewMode } from "../hooks/usePersistedViewMode";
import { getAllReadProgress, type ReadProgress } from "../reading/progress";

type HistoryEntry = AlbumEntry & { localOnly?: boolean };
type NativeProgress = Array<Omit<ReadProgress, "source">>;

let historySnapshot: {
  sessionUid: string;
  cookies: Session["cookies"];
  feed?: AlbumFeedSnapshot;
  nativeProgress?: NativeProgress;
  scrollY: number;
} | undefined;

async function loadNativeProgress(): Promise<NativeProgress> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const items = await invoke<NativeProgress>("api_read_progress_list");
    return Array.isArray(items) ? items : [];
  } catch {
    // The browser copy is enough when the native store is unavailable.
    return [];
  }
}

type HistoryPageProps = {
  session: Session;
  onAuthExpired: () => void;
  onOpenComic: (aid: string) => void;
  onOpenReader: (
    aid: string,
    chapterId: string,
    chapterTitle: string,
    chapters: Array<{ id: string | number; sort?: string | number; name?: string }>,
    startPage?: number,
  ) => void;
};

export default function HistoryPage(props: HistoryPageProps) {
  const sessionUid = `${String(props.session.user.uid)}:${props.session.savedAt}`;
  return <HistoryFeed key={sessionUid} {...props} sessionUid={sessionUid} />;
}

function HistoryFeed(props: HistoryPageProps & { sessionUid: string }) {
  const [viewMode, setViewMode] = usePersistedViewMode("jm_view_history");
  const { showToast } = useToast();
  const { sessionUid } = props;
  const { cookies } = props.session;
  const [position] = useState(() => historySnapshot?.sessionUid === sessionUid && historySnapshot.cookies === cookies
    ? historySnapshot : undefined);
  const fetchPage = useCallback(async (page: number) => {
    const { invoke } = await import("@tauri-apps/api/core");
    return parseAlbumPage(await invoke("api_history", { page: String(page), cookies }), "记录");
  }, [cookies]);
  const { feed, busy, failure, refresh, loadMore, retry } = useAlbumFeed(fetchPage, props.onAuthExpired, position?.feed);
  const { data: nativeProgress, isLoading: loadingLocal, isValidating: refreshingLocal, mutate: refreshLocal } = useSWR(
    ["read-progress-history", sessionUid, cookies],
    loadNativeProgress,
    {
      fallbackData: position?.nativeProgress,
      revalidateOnMount: position?.nativeProgress === undefined,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
    },
  );

  const localProgress = useMemo(() => {
    const byAid = new Map<string, ReadProgress>();
    for (const item of getAllReadProgress()) {
      if (item.source === "jm" && item.aid) byAid.set(item.aid, item);
    }
    for (const item of nativeProgress ?? []) {
      if (!item?.aid) continue;
      const previous = byAid.get(item.aid);
      if (!previous || item.updatedAt > previous.updatedAt) {
        byAid.set(item.aid, { ...item, source: "jm" });
      }
    }
    return new Map([...byAid].sort(([, a], [, b]) => b.updatedAt - a.updatedAt));
  }, [nativeProgress]);

  const historyList = useMemo(() => {
    const cloud = new Map(feed.buffer.map((item) => [item.aid, item]));
    const merged: HistoryEntry[] = [];
    // Keep local reading order stable as new cloud pages supply metadata or additional works.
    for (const [aid, progress] of localProgress) {
      const item = cloud.get(aid);
      merged.push(item ?? {
        aid,
        title: progress.title || `AID ${aid}`,
        author: "",
        coverUrl: progress.coverUrl,
        localOnly: true,
      });
      cloud.delete(aid);
    }
    return [...merged, ...cloud.values()];
  }, [feed.buffer, localProgress]);
  const visible = historyList.slice(0, feed.limit);
  const loading = busy || loadingLocal;
  const latestData = useRef({ feed, nativeProgress });
  const scrollY = useRef(position?.scrollY ?? 0);

  const savePosition = useCallback(() => {
    const { feed, nativeProgress } = latestData.current;
    const loadedFeed = feed.nextPage > 1 ? feed : undefined;
    if (!loadedFeed && nativeProgress === undefined) return;
    historySnapshot = { sessionUid, cookies, feed: loadedFeed, nativeProgress, scrollY: scrollY.current };
  }, [cookies, sessionUid]);

  useLayoutEffect(() => {
    latestData.current = { feed, nativeProgress };
    savePosition();
  }, [feed, nativeProgress, savePosition]);

  useLayoutEffect(() => {
    const top = position?.scrollY ?? 0;
    const trackScroll = () => { scrollY.current = window.scrollY; };
    const restore = () => {
      window.scrollTo({ top, behavior: "instant" });
      trackScroll();
    };
    restore();
    const frame = top > 0 ? window.requestAnimationFrame(restore) : 0;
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
    props.onOpenComic(aid);
  };

  const refreshHistory = async () => {
    window.scrollTo({ top: 0, behavior: "instant" });
    scrollY.current = window.scrollY;
    await Promise.all([refresh(), refreshLocal()]);
  };

  const formatChapterTitle = (c: { id: string | number; sort?: string | number; name?: string }) =>
    `第${c.sort ?? "?"}话${c.name ? `：${c.name}` : ""}`;

  const openReaderFromAid = async (aid: string, progress: ReadProgress | undefined) => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const raw = await invoke<any>("api_album", {
        id: aid,
        cookies: props.session.cookies,
      });
      const series = Array.isArray(raw?.series) ? raw.series : [];
      const chapters =
        series.length > 0
          ? [...series].sort((a, b) => Number(a.sort ?? 0) - Number(b.sort ?? 0))
          : [
              {
                id: raw?.id ?? aid,
                sort: 1,
                name: "",
              },
            ];

      const first = chapters[0];
      const target =
        progress?.chapterId != null
          ? chapters.find((c) => String(c.id) === String(progress.chapterId))
          : null;
      const chosen = target ?? first ?? { id: aid, sort: 1, name: "" };
      const chapterId = String(chosen.id ?? aid);
      const chapterTitle = formatChapterTitle(chosen);
      const startPage = target ? progress?.pageIndex ?? 1 : 1;
      rememberPosition();
      props.onOpenReader(aid, chapterId, chapterTitle, chapters, startPage);
    } catch (e) {
      if (isAuthExpiredError(e)) {
        props.onAuthExpired();
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      showToast({ ok: false, text: `读取漫画信息失败：${msg}` });
    }
  };

  const renderHistoryItem = (item: HistoryEntry) => {
    const { aid, title, author } = item;
    const progress = localProgress.get(aid);
    const cover = item.coverUrl || progress?.coverUrl || `${getImgBase()}/media/albums/${aid}_3x4.jpg`;

    if (viewMode === "card") {
      return (
        <div className="flex h-full min-w-0 flex-col gap-1">
          <button
            type="button"
            className="relative aspect-[3/4] w-full overflow-hidden rounded-xl bg-zinc-100"
            aria-label={`查看《${title}》详情`}
            onClick={() => openComic(aid)}
          >
            <CoverImage
              src={cover}
              alt={title}
              aid={aid}
              className="h-full w-full object-cover"
            />
            {item.localOnly ? (
              <span className="absolute left-2 top-2 rounded-pill bg-amber-100 px-2 py-[3px] text-[10px] font-medium text-amber-800">
                本地
              </span>
            ) : null}
            <span className="absolute bottom-2 right-2 rounded-pill bg-black/55 px-2 py-[3px] font-mono text-[10px] text-white">#{aid}</span>
          </button>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <button
              type="button"
              className="line-clamp-2 h-9 text-left text-[13px] font-medium leading-snug text-zinc-900 hover:underline"
              onClick={() => openComic(aid)}
            >
              {title}
            </button>
            <div className="truncate text-[11px] text-zinc-500">{author || "—"}</div>
            <button
              type="button"
              className="mt-auto h-8 rounded-lg border border-zinc-200 bg-surface text-xs text-zinc-900 hover:bg-zinc-50"
              onClick={() => void openReaderFromAid(aid, progress)}
            >
              {progress?.chapterId ? "继续阅读" : "阅读"}
            </button>
          </div>
        </div>
      );
    }

    return (
      <div
        className="flex min-w-0 items-center gap-3 rounded-md border border-zinc-200 bg-surface px-3 py-2"
      >
        <div className="relative h-16 w-12 flex-none overflow-hidden rounded bg-zinc-100">
          <CoverImage
            src={cover}
            alt={title}
            aid={aid}
            className="h-full w-full object-cover"
          />
        </div>
        <div className="min-w-0 flex-1">
          <button
            type="button"
            className="line-clamp-2 w-full text-left text-sm font-medium text-zinc-900 hover:underline"
            onClick={() => openComic(aid)}
          >
            {title}
          </button>
          {item.localOnly ? (
            <div className="mt-1">
              <span className="inline-flex h-5 items-center rounded border border-amber-200 bg-amber-50 px-1.5 text-xs text-amber-700">
                本地
              </span>
            </div>
          ) : null}
          <div className="truncate text-xs text-zinc-600">
            {author ? `${author} · ` : ""}
            #{aid}
          </div>
        </div>
        <div className="flex flex-none items-center gap-2">
          <button
            type="button"
            className="h-8 whitespace-nowrap rounded-md border border-zinc-200 bg-white px-2 text-sm text-zinc-900 hover:bg-zinc-50"
            onClick={() => void openReaderFromAid(aid, progress)}
          >
            {progress?.chapterId ? "继续阅读" : "阅读"}
          </button>
        </div>
      </div>
    );
  };

  return (
    <PullRefreshContainer onRefresh={refreshHistory} className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200 bg-surface p-3 shadow-sm">
        <div className="font-mono text-[11px] tracking-wide text-zinc-500">
          浏览记录 · 已加载 {visible.length} 条
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="h-9 rounded-pill border border-zinc-300 px-3.5 text-[13px] hover:bg-zinc-50 disabled:opacity-60"
            onClick={() => void refreshHistory()}
            disabled={busy || refreshingLocal}
          >
            刷新
          </button>
          <ListViewToggle value={viewMode} onChange={setViewMode} />
        </div>
      </div>
      {visible.length > 0 ? (
        <VirtualGrid
          items={visible}
          viewMode={viewMode}
          gapClassName={viewMode === "list" ? "gap-2" : "gap-x-4 gap-y-5"}
          getKey={(item) => item.aid}
          renderItem={renderHistoryItem}
        />
      ) : loading ? (
        <AlbumFeedSkeleton viewMode={viewMode} />
      ) : !failure ? (
        <div className="rounded-md border border-dashed border-zinc-200 p-3 text-center text-sm text-zinc-500">
          暂无浏览记录
        </div>
      ) : null}
      <AlbumFeedFooter
        busy={loading}
        loaded={visible.length}
        hasMore={feed.hasMore || historyList.length > feed.limit}
        error={failure?.text}
        onMore={() => void loadMore()}
        onRetry={() => void retry()}
      />
      <BackToTopButton />
    </PullRefreshContainer>
  );
}
