import { useUnread } from "../follow/Updates";
import { readerUid } from "../reading/account";
import { favoriteRequestStamp } from "../cache/favoriteIds";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { CheckSquare, FolderInput, Loader2, RefreshCw, Share2, Square, Trash2 } from "lucide-react";

import { loadSession, type Session } from "../auth/session";
import { isAuthExpiredError, isSubmitUnknownError, requestErrorText, retryAfterAuthRefresh } from "../auth/errors";
import { recordFavoriteIds, setFavoriteId } from "../cache/favoriteIds";
import AlbumFeedFooter from "../components/AlbumFeedFooter";
import AlbumFeedSkeleton from "../components/AlbumFeedSkeleton";
import BackToTopButton from "../components/BackToTopButton";
import Button from "../components/Button";
import ConfirmDialog from "../components/ConfirmDialog";
import CoverImage from "../components/CoverImage";
import ListViewToggle from "../components/ListViewToggle";
import Modal from "../components/Modal";
import PullRefreshContainer from "../components/PullRefreshContainer";
import ShareTextDialog from "../components/ShareTextDialog";
import { useToast } from "../components/Toast";
import VirtualGrid from "../components/VirtualGrid";
import { getImgBase } from "../config/endpoints";
import { recordFavoriteAlbumMeta, removeFavoriteAlbumMeta } from "../recommend/favoriteRecommend";
import { favoriteFeedRevision, parseAlbumPage, useAlbumFeed, type AlbumEntry, type AlbumFeedSnapshot } from "../hooks/useAlbumFeed";
import { useLongPress } from "../hooks/useLongPress";
import { usePersistedViewMode, type ViewMode } from "../hooks/usePersistedViewMode";
import { registerBackHandler } from "../platform/shell";
import { getAllReadProgress, type ReadProgress } from "../reading/progress";
import type { SharedAlbumItem } from "../share/sharedLists";

type FavoriteSort = "mr" | "mp";
type Folder = { id: string; name: string };
type PendingDelete = { folder: Folder } | { item: AlbumEntry };

type FavoritesProps = {
  session: Session;
  onAuthExpired: () => Promise<boolean>;
  onOpenComic: (aid: string) => void;
  onOpenReader: (
    aid: string,
    chapterId: string,
    chapterTitle: string,
    chapters: Array<{ id: string | number; sort?: string | number; name?: string }>,
    startPage?: number,
  ) => void;
};

const smallButton = "h-9 shrink-0 rounded-pill border border-zinc-300 px-3.5 text-[13px] hover:bg-zinc-50 disabled:opacity-60";
const batchSelectButton = "h-7 whitespace-nowrap rounded-md border border-zinc-200 bg-surface px-1.5 text-xs hover:bg-zinc-50 disabled:opacity-60";
const batchButton = "inline-flex h-9 w-full items-center justify-center gap-1 rounded-pill px-2 text-xs whitespace-nowrap disabled:opacity-60";
const defaultFolder = { id: "0", name: "默认" };
const favoriteSortOptions = [
  { value: "mr", label: "按收藏" },
  { value: "mp", label: "按更新" },
] as const;
const favoriteSnapshots = new Map<string, {
  sessionUid: string;
  revision: number;
  feed: AlbumFeedSnapshot;
  scrollY: number;
}>();
const maxFavoriteSnapshots = 10;

function FolderPill(props: {
  folder: Folder;
  active: boolean;
  disabled: boolean;
  onSelect: () => void;
  onDelete: () => void;
}) {
  const longPress = useLongPress(props.onDelete, { disabled: props.disabled || props.folder.id === "0" });
  return (
    <button
      {...longPress}
      type="button"
      aria-pressed={props.active}
      disabled={props.disabled}
      className={`${smallButton} select-none whitespace-nowrap ${props.disabled ? "" : "transition-transform active:scale-[0.98]"} ${props.active ? "border-zinc-900 bg-zinc-900 font-medium text-white hover:bg-zinc-800" : ""}`}
      onClick={props.onSelect}
    >
      {props.folder.name}
    </button>
  );
}

function FavoriteItem(props: {
  item: AlbumEntry;
  viewMode: ViewMode;
  batchMode: boolean;
  picked: boolean;
  blocked: boolean;
  progress?: ReadProgress;
  onSelect: () => void;
  onOpen: () => void;
  onRead: () => void;
  onRemove: () => void;
}) {
  const { item, viewMode, batchMode, picked, blocked, progress, onSelect, onOpen, onRead, onRemove } = props;
  const { aid, title, author } = item;
  const longPress = useLongPress(onRemove, { disabled: batchMode || blocked });
  const cover = item.coverUrl || `${getImgBase()}/media/albums/${aid}_3x4.jpg`;
  const selectedRing = picked ? "ring-2 ring-zinc-900/30" : "";
  const pressFeedback = batchMode || blocked ? "" : "transition-transform active:scale-[0.98]";
  const check = picked ? <CheckSquare className="h-4 w-4" /> : <Square className="h-4 w-4" />;
  const unread = useUnread(readerUid(), aid);
  const coverImage = <><CoverImage src={cover} alt={title} aid={aid} className="h-full w-full object-cover" />
    {!batchMode && unread > 0 && <span className="absolute right-1 top-1 rounded-full bg-red-500 px-1.5 text-[10px] text-white">{unread} 未读</span>}</>;

  if (viewMode === "card") {
    return (
      <div
        {...longPress}
        data-favorite-card={aid}
        data-favorite-picked={picked ? "1" : "0"}
        className={`flex h-full min-w-0 select-none flex-col gap-1 rounded-xl ${selectedRing} ${pressFeedback}`}
        onClick={batchMode && !blocked ? onSelect : undefined}
      >
        <button
          type="button"
          className="relative aspect-[3/4] w-full overflow-hidden rounded-xl bg-zinc-100"
          aria-label={batchMode ? `选择 ${title}` : `查看《${title}》详情`}
          aria-pressed={batchMode ? picked : undefined}
          disabled={blocked}
          onClick={batchMode ? undefined : onOpen}
        >
          {coverImage}
          <span className="absolute bottom-2 right-2 rounded-pill bg-black/55 px-2 py-[3px] font-mono text-[10px] text-white">#{aid}</span>
          {batchMode ? (
            <span className="absolute left-1 top-1 rounded bg-white/90 p-0.5 text-zinc-900 shadow-sm">{check}</span>
          ) : null}
        </button>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <button
            type="button"
            className="line-clamp-2 h-9 text-left text-[13px] font-medium leading-snug text-zinc-900 hover:underline"
            disabled={blocked}
            onClick={batchMode ? undefined : onOpen}
          >
            {title}
          </button>
          <div className="truncate text-[11px] text-zinc-500">{author || "—"}</div>
          {!batchMode ? (
            <button
              type="button"
              className="mt-auto h-8 rounded-lg border border-zinc-200 bg-surface text-xs text-zinc-900 hover:bg-zinc-50"
              onClick={onRead}
            >
              {progress?.chapterId ? "继续阅读" : "阅读"}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      {...longPress}
      data-favorite-row={aid}
      data-favorite-picked={picked ? "1" : "0"}
      className={`flex min-w-0 select-none items-center gap-3 overflow-hidden rounded-md border border-zinc-200 bg-surface px-3 py-2 ${selectedRing} ${pressFeedback}`}
      onClick={batchMode && !blocked ? onSelect : undefined}
    >
      {batchMode ? (
        <button
          type="button"
          className="flex-none p-2 text-zinc-700"
          aria-label={`选择 ${title}`}
          aria-pressed={picked}
          disabled={blocked}
        >
          {check}
        </button>
      ) : null}
      <div className="relative h-16 w-12 flex-none overflow-hidden rounded bg-zinc-100">{coverImage}</div>
      <div className="min-w-0 flex-1">
        <button
          type="button"
          className="line-clamp-2 w-full text-left text-sm font-medium text-zinc-900 hover:underline"
          disabled={blocked}
          onClick={batchMode ? undefined : onOpen}
        >
          {title}
        </button>
        <div className="truncate text-xs text-zinc-600">{author ? `${author} · ` : ""}#{aid}</div>
      </div>
      {!batchMode ? (
        <button
          type="button"
          className="h-8 flex-none whitespace-nowrap rounded-md border border-zinc-200 bg-white px-2 text-sm text-zinc-900 hover:bg-zinc-50"
          onClick={onRead}
        >
          {progress?.chapterId ? "继续阅读" : "阅读"}
        </button>
      ) : null}
    </div>
  );
}

export default function FavoritesPage(props: FavoritesProps) {
  const [params, setParams] = useSearchParams();
  const sessionUid = String(props.session.user.uid).trim();
  const folderCache = useRef<{ sessionUid: string; folders: Folder[] } | null>(null);
  const folder = params.get("folder")?.trim() || "0";
  const sort = params.get("sort") === "mp" ? "mp" : "mr";
  const feedKey = `${folder}:${sort}`;

  const updateScope = (nextFolder: string, nextSort: FavoriteSort) => {
    if (nextFolder === folder && nextSort === sort) return;
    const next = new URLSearchParams(params);
    if (nextFolder === "0") next.delete("folder");
    else next.set("folder", nextFolder);
    if (nextSort === "mr") next.delete("sort");
    else next.set("sort", nextSort);
    next.delete("page");
    setParams(next, { replace: true });
  };

  return (
    <FavoriteFolder
      key={`${sessionUid}:${feedKey}`}
      {...props}
      sessionUid={sessionUid}
      feedKey={feedKey}
      folderCache={folderCache}
      favoriteFolderId={folder}
      favoriteSort={sort}
      updateScope={updateScope}
    />
  );
}

function FavoriteFolder(props: FavoritesProps & {
  sessionUid: string;
  feedKey: string;
  folderCache: { current: { sessionUid: string; folders: Folder[] } | null };
  favoriteFolderId: string;
  favoriteSort: FavoriteSort;
  updateScope: (folder: string, sort: FavoriteSort) => void;
}) {
  const { session, sessionUid, favoriteFolderId, favoriteSort, feedKey } = props;
  const cookiesRef = useRef(session.cookies);
  cookiesRef.current = session.cookies;
  const getCookies = useCallback(() => {
    const current = loadSession();
    if (current && String(current.user.uid).trim() !== sessionUid) {
      throw new DOMException("Favorites account changed", "AbortError");
    }
    return current?.cookies ?? cookiesRef.current;
  }, [sessionUid]);
  const [viewMode, setViewMode] = usePersistedViewMode("jm_view_favorites");
  const readProgress = useMemo(() => new Map(
    getAllReadProgress().filter((item) => item.source === "jm").map((item) => [item.aid, item]),
  ), []);
  const [position] = useState(() => {
    const saved = favoriteSnapshots.get(feedKey);
    return saved?.sessionUid === sessionUid && saved.revision === favoriteFeedRevision.current ? saved : undefined;
  });
  const fetchPage = useCallback(async (page: number) => {
    const { invoke } = await import("@tauri-apps/api/core");
    const stamp = favoriteRequestStamp(sessionUid);
    const result = parseAlbumPage(await invoke("api_favorites", {
      page: String(page), sort: favoriteSort, folderId: favoriteFolderId, cookies: getCookies(),
    }), "收藏");
    recordFavoriteIds(sessionUid, result.items.map((item) => item.aid), stamp);
    recordFavoriteAlbumMeta(sessionUid, result.items.map(({ aid, author }) => ({ aid, author })));
    return result;
  }, [favoriteFolderId, favoriteSort, getCookies, sessionUid]);
  const { feed, busy, failure, refresh, loadMore, retry, remove, reloadFolders } =
    useAlbumFeed(fetchPage, props.onAuthExpired, position?.feed);
  const favorites = feed.buffer.slice(0, feed.limit);
  const favoriteFolders = feed.folders ?? (props.folderCache.current?.sessionUid === sessionUid ? props.folderCache.current.folders : []);
  const folders = [defaultFolder, ...favoriteFolders];
  const latestFeed = useRef({ feed, revision: favoriteFeedRevision.current });
  const scrollY = useRef(position?.scrollY ?? 0);

  const savePosition = useCallback(() => {
    const { feed, revision } = latestFeed.current;
    if (revision !== favoriteFeedRevision.current) return;

    // Refreshes which finish with an empty list must also discard the previous snapshot.
    favoriteSnapshots.delete(feedKey);
    if (feed.buffer.length === 0) return;
    favoriteSnapshots.set(feedKey, { sessionUid, revision, feed, scrollY: scrollY.current });
    if (favoriteSnapshots.size > maxFavoriteSnapshots) {
      const oldest = favoriteSnapshots.keys().next().value;
      if (oldest !== undefined) favoriteSnapshots.delete(oldest);
    }
  }, [feedKey, sessionUid]);

  useLayoutEffect(() => {
    if (feed.folders) props.folderCache.current = { sessionUid, folders: feed.folders };
  }, [feed.folders, props.folderCache, sessionUid]);

  useLayoutEffect(() => {
    latestFeed.current = { feed, revision: favoriteFeedRevision.current };
    savePosition();
  }, [feed, savePosition]);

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

  const changeScope = (folder: string, sort: FavoriteSort) => {
    if (folder === favoriteFolderId && sort === favoriteSort) return;
    rememberPosition();
    props.updateScope(folder, sort);
  };

  const [actionError, setActionError] = useState("");
  const [creating, setCreating] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [createError, setCreateError] = useState("");
  const [dialogBusy, setDialogBusy] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [batchMode, setBatchMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number; failed: number } | null>(null);
  const [batchError, setBatchError] = useState("");
  const [movePanelOpen, setMovePanelOpen] = useState(false);
  const [shareAlbums, setShareAlbums] = useState<SharedAlbumItem[] | null>(null);
  const [selectAllBusy, setSelectAllBusy] = useState(false);
  const { showToast } = useToast();

  const batchLocked = batchBusy || selectAllBusy;
  const modalOpen = creating || !!pendingDelete || movePanelOpen || !!shareAlbums;

  const formatChapterTitle = (c: { id: string | number; sort?: string | number; name?: string }) =>
    `第${c.sort ?? "?"}话${c.name ? `：${c.name}` : ""}`;

  const openReaderFromAid = async (aid: string, progress?: ReadProgress) => {
    setActionError("");
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const raw = await retryAfterAuthRefresh(() => invoke<any>("api_album", {
        id: aid,
        cookies: getCookies(),
      }), props.onAuthExpired);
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
      setActionError(requestErrorText(e));
    }
  };


  const closeCreate = useCallback(() => {
    setCreating(false);
    setNewFolderName("");
    setCreateError("");
  }, []);

  const addFolder = async () => {
    const name = newFolderName.trim();
    if (!name || dialogBusy) return;
    setDialogBusy(true);
    setCreateError("");
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await retryAfterAuthRefresh(() => invoke("api_favorite_folder_add", {
        name, cookies: getCookies(),
      }), props.onAuthExpired);
      favoriteFeedRevision.current += 1;
      closeCreate();
      showToast({ ok: true, text: "已新建收藏夹" });
      await reloadFolders();
    } catch (e) {
      const message = requestErrorText(e);
      setCreateError(message);
      if (!isAuthExpiredError(e)) showToast({ ok: false, text: message });
    } finally {
      setDialogBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!pendingDelete || dialogBusy) return;
    setDialogBusy(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      if ("folder" in pendingDelete) {
        const { id } = pendingDelete.folder;
        await retryAfterAuthRefresh(() => invoke("api_favorite_folder_del", {
          folderId: id, cookies: getCookies(),
        }), props.onAuthExpired);
        favoriteFeedRevision.current += 1;
        setPendingDelete(null);
        props.folderCache.current = { sessionUid, folders: favoriteFolders.filter((folder) => folder.id !== id) };
        if (id === favoriteFolderId) props.updateScope("0", favoriteSort);
        else await reloadFolders();
      } else {
        const { aid } = pendingDelete.item;
        await retryAfterAuthRefresh(() => invoke("api_favorite_toggle", {
          aid, cookies: getCookies(),
        }), props.onAuthExpired);
        setFavoriteId(sessionUid, aid, false);
        removeFavoriteAlbumMeta(sessionUid, aid);
        favoriteFeedRevision.current += 1;
        remove(new Set([aid]));
        setPendingDelete(null);
        showToast({ ok: true, text: "已取消收藏" });
      }
    } catch (e) {
      if (isSubmitUnknownError(e)) {
        favoriteFeedRevision.current += 1;
        setPendingDelete(null);
        void refresh();
        showToast({ ok: false, text: "操作结果未知，正在刷新核对收藏状态" });
      } else {
        showToast({ ok: false, text: requestErrorText(e) });
      }
    } finally {
      setDialogBusy(false);
    }
  };

  const exitBatch = useCallback(() => {
    setBatchMode(false);
    setSelected(new Set());
    setBatchProgress(null);
    setBatchError("");
    setMovePanelOpen(false);
  }, []);

  useEffect(() => {
    if (!batchMode || shareAlbums || pendingDelete) return;
    return registerBackHandler(() => {
      if (batchLocked || dialogBusy) return true;
      if (creating) closeCreate();
      else if (movePanelOpen) setMovePanelOpen(false);
      else exitBatch();
      return true;
    });
  }, [batchLocked, batchMode, closeCreate, creating, dialogBusy, exitBatch, movePanelOpen, pendingDelete, shareAlbums]);

  const loadedAids = favorites.map((item) => item.aid);
  const selectedCount = selected.size;
  const allLoadedSelected = loadedAids.length > 0 && loadedAids.every((aid) => selected.has(aid));

  const toggleSelect = (aid: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (!next.delete(aid)) next.add(aid);
    return next;
  });

  const toggleLoaded = () => setSelected((prev) => {
    const next = new Set(prev);
    for (const aid of loadedAids) {
      if (allLoadedSelected) next.delete(aid);
      else next.add(aid);
    }
    return next;
  });

  const invertLoaded = () => setSelected((prev) => {
    const next = new Set(prev);
    for (const aid of loadedAids) {
      if (!next.delete(aid)) next.add(aid);
    }
    return next;
  });

  const selectWholeFolder = async () => {
    setSelectAllBusy(true);
    setBatchError("");
    try {
      const aids = new Set<string>();
      let received = 0;
      let lastPageKey = "";
      let total: number | null = null;
      for (let page = 1; ; page += 1) {
        const data = await retryAfterAuthRefresh(() => fetchPage(page), props.onAuthExpired);
        for (const item of data.items) aids.add(item.aid);
        received += data.count;
        total = data.total ?? total;
        const pageKey = data.items.map((item) => item.aid).join(",");
        if (!data.count || (total === null ? pageKey === lastPageKey : received >= total)) break;
        lastPageKey = pageKey;
      }
      setSelected(aids);
    } catch (e) {
      setBatchError(requestErrorText(e));
    } finally {
      setSelectAllBusy(false);
    }
  };

  const runBatch = async (verb: string, action: (aid: string) => Promise<unknown>, removesItems: boolean) => {
    const aids = [...selected];
    if (!aids.length || batchLocked) return;
    setBatchBusy(true);
    setBatchError("");
    const failed = new Set<string>();
    const succeeded = new Set<string>();
    const failureDetails: string[] = [];
    let needsReconcile = false;
    setBatchProgress({ done: 0, total: aids.length, failed: 0 });
    try {
      for (const [index, aid] of aids.entries()) {
        try {
          await retryAfterAuthRefresh(() => action(aid), props.onAuthExpired);
          succeeded.add(aid);
          favoriteFeedRevision.current += 1;
        } catch (e) {
          if (isAuthExpiredError(e)) {
            if (removesItems && succeeded.size) remove(succeeded);
            setSelected(new Set(aids.filter((id) => !succeeded.has(id))));
            setBatchError(requestErrorText(e));
            return;
          }
          if (isSubmitUnknownError(e)) needsReconcile = true;
          failed.add(aid);
          if (failureDetails.length < 3) {
            failureDetails.push(`${aid}：${requestErrorText(e)}`);
          }
        }
        setBatchProgress({ done: index + 1, total: aids.length, failed: failed.size });
      }
      setSelected(failed);
      if (failed.size < aids.length || needsReconcile) {
        if (removesItems && succeeded.size) remove(new Set(aids.filter((aid) => !failed.has(aid))));
        await refresh();
      }
      showToast({
        ok: failed.size === 0,
        text: `${verb}完成（成功 ${aids.length - failed.size} 个，失败 ${failed.size} 个）`,
      });
      if (failed.size) {
        setBatchError(`失败 ${failed.size} 个：${failureDetails.join("；")}${failed.size > failureDetails.length ? " …" : ""}`);
      }
    } finally {
      setBatchBusy(false);
    }
  };

  const batchMove = async (folderId: string, folderName: string) => {
    const { invoke } = await import("@tauri-apps/api/core");
    setMovePanelOpen(false);
    await runBatch(
      `移动到「${folderName}」`,
      (aid) => invoke("api_favorite_folder_move", { aid, folderId, cookies: getCookies() }),
      favoriteFolderId !== "0",
    );
  };

  const batchUnfavorite = async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    await runBatch("取消收藏", async (aid) => {
      await invoke("api_favorite_toggle", { aid, cookies: getCookies() });
      setFavoriteId(sessionUid, aid, false);
      removeFavoriteAlbumMeta(sessionUid, aid);
    }, true);
  };

  const refreshList = () => {
    setActionError("");
    window.scrollTo({ top: 0, behavior: "instant" });
    scrollY.current = window.scrollY;
    return refresh();
  };

  const deleteFolder = pendingDelete && "folder" in pendingDelete ? pendingDelete.folder : null;
  const batchPadding = batchError ? "pb-48 md:pb-44" : "pb-36 md:pb-32";

  return (
    <PullRefreshContainer
      onRefresh={refreshList}
      disabled={batchMode || modalOpen || dialogBusy}
      className={`flex min-w-0 flex-col gap-3 ${batchMode ? batchPadding : ""}`}
    >
      <div className="font-mono text-[11px] tracking-wide text-zinc-500">
        在线收藏 · 已加载 {favorites.length}{feed.total === null ? " 条" : ` / 共 ${feed.total} 条`}
        {!batchMode ? <span className="ml-2 font-sans tracking-normal">长按卡片或收藏夹可管理</span> : null}
      </div>

      <div className="flex min-w-0 flex-col gap-2 rounded-xl border border-zinc-200 bg-surface p-3 shadow-sm">
        <div className="flex min-w-0 gap-2 overflow-x-auto pb-1" aria-label="收藏夹">
          {folders.map((folder) => (
            <FolderPill
              key={folder.id}
              folder={folder}
              active={folder.id === favoriteFolderId}
              disabled={batchMode || dialogBusy}
              onSelect={() => changeScope(folder.id, favoriteSort)}
              onDelete={() => setPendingDelete({ folder })}
            />
          ))}
          <button type="button" className={smallButton} onClick={() => setCreating(true)} disabled={batchLocked || dialogBusy}>
            + 新建
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="flex gap-1.5" role="group" aria-label="收藏排序">
            {favoriteSortOptions.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                aria-pressed={favoriteSort === value}
                className={`h-8 whitespace-nowrap rounded-pill border px-2.5 text-xs font-medium transition-colors disabled:opacity-60 ${favoriteSort === value
                  ? "border-zinc-900 bg-zinc-900 text-white"
                  : "border-zinc-300 text-zinc-600 hover:text-zinc-900"}`}
                onClick={() => changeScope(favoriteFolderId, value)}
                disabled={batchMode || dialogBusy}
              >
                {label}
              </button>
            ))}
          </div>
          {!batchMode ? (
            <button
              type="button"
              className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-pill border border-zinc-300 px-2.5 text-xs hover:bg-zinc-50 disabled:opacity-60"
              data-batch-toggle
              disabled={dialogBusy}
              onClick={() => setBatchMode(true)}
            >
              <CheckSquare className="h-3.5 w-3.5" aria-hidden="true" />
              批量整理
            </button>
          ) : null}
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              aria-label="刷新收藏"
              title="刷新收藏"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-pill border border-zinc-200 bg-surface text-zinc-500 hover:text-zinc-900 disabled:opacity-60"
              onClick={() => void refreshList()}
              disabled={busy || batchMode || dialogBusy}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} aria-hidden="true" />
            </button>
            <ListViewToggle value={viewMode} onChange={setViewMode} />
          </div>
        </div>

        {batchMode ? (
          <button
            type="button"
            className="self-start rounded-md px-2 py-1 text-xs text-zinc-600 hover:bg-zinc-50 disabled:opacity-60"
            onClick={() => void selectWholeFolder()}
            disabled={batchLocked || dialogBusy}
          >
            全选该收藏夹（所有页）
          </button>
        ) : null}

        {actionError ? <div role="alert" className="text-sm text-red-600">{actionError}</div> : null}
      </div>
      {favorites.length > 0 ? (
        <VirtualGrid
          items={favorites}
          viewMode={viewMode}
          gapClassName={viewMode === "list" ? "gap-2" : "gap-x-4 gap-y-5"}
          getKey={(item) => item.aid}
          renderItem={(item) => (
            <FavoriteItem
              item={item}
              viewMode={viewMode}
              batchMode={batchMode}
              picked={selected.has(item.aid)}
              blocked={batchLocked || dialogBusy}
              progress={readProgress.get(item.aid)}
              onSelect={() => toggleSelect(item.aid)}
              onOpen={() => {
                rememberPosition();
                props.onOpenComic(item.aid);
              }}
              onRead={() => void openReaderFromAid(item.aid, readProgress.get(item.aid))}
              onRemove={() => setPendingDelete({ item })}
            />
          )}
        />
      ) : busy ? (
        <AlbumFeedSkeleton viewMode={viewMode} />
      ) : !failure ? (
        <div className="rounded-md border border-dashed border-zinc-200 p-3 text-center text-sm text-zinc-500">暂无收藏</div>
      ) : null}
      <AlbumFeedFooter
        busy={busy}
        loaded={favorites.length}
        hasMore={feed.hasMore || feed.buffer.length > feed.limit}
        paused={modalOpen || dialogBusy || batchLocked}
        error={failure?.text}
        onMore={() => void loadMore()}
        onRetry={() => void retry()}
      />
      {!batchMode ? <BackToTopButton /> : (
        <div className="pointer-events-none fixed bottom-[calc(var(--safe-area-bottom,0px)+5.25rem)] left-0 right-0 z-30 px-4 md:bottom-4">
          <div className="glass glass-nav pointer-events-auto mx-auto max-w-[900px] rounded-2xl border border-zinc-200 p-3 shadow-lg" data-batch-bar>
            <div className="flex flex-wrap items-center gap-1 text-xs">
              <span className="mr-1 whitespace-nowrap font-medium text-zinc-900">已选 {selectedCount} 个</span>
              <button type="button" className={batchSelectButton} onClick={toggleLoaded} disabled={batchLocked || loadedAids.length === 0}>
                {allLoadedSelected ? "取消已加载" : "全选已加载"}
              </button>
              <button type="button" className={batchSelectButton} onClick={invertLoaded} disabled={batchLocked || loadedAids.length === 0}>
                反选
              </button>
              <button type="button" className={batchSelectButton} onClick={() => setSelected(new Set())} disabled={batchLocked || selectedCount === 0}>
                清空
              </button>
              <button type="button" className={batchSelectButton} onClick={exitBatch} disabled={batchLocked || dialogBusy}>
                退出
              </button>
            </div>

            <div className="mt-2 grid grid-cols-3 gap-2">
              <button
                type="button"
                data-batch-move
                className={batchButton + " bg-zinc-900 font-medium text-white hover:bg-zinc-800"}
                onClick={() => setMovePanelOpen(true)}
                disabled={batchLocked || selectedCount === 0}
              >
                <FolderInput className="h-4 w-4 shrink-0" aria-hidden="true" />
                移入夹
              </button>
              <button
                type="button"
                data-batch-share
                className={batchButton + " border border-zinc-300 hover:bg-zinc-50"}
                onClick={() => setShareAlbums([...selected].map((aid) => ({ aid })))}
                disabled={batchLocked || selectedCount === 0}
              >
                <Share2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                分享
              </button>
              <button
                type="button"
                data-batch-unfavorite
                className={batchButton + " border border-zinc-300 text-red-600 hover:bg-zinc-50"}
                onClick={() => void batchUnfavorite()}
                disabled={batchLocked || selectedCount === 0}
              >
                <Trash2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                取消收藏
              </button>
            </div>
            {selectAllBusy ? (
              <p role="status" className="mt-2 flex items-center gap-1 text-xs text-zinc-600">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> 正在选择所有页…
              </p>
            ) : null}
            {batchBusy && batchProgress ? (
              <p role="status" className="mt-2 text-xs text-zinc-600" data-batch-progress>
                正在处理 {batchProgress.done}/{batchProgress.total}
                {batchProgress.failed ? ` · 失败 ${batchProgress.failed}` : ""}
              </p>
            ) : null}
            {batchError ? (
              <p role="alert" className="mt-2 max-h-12 overflow-auto break-words rounded-md border border-zinc-200 bg-surface p-2 text-xs text-red-600">
                {batchError}
              </p>
            ) : null}
          </div>
        </div>
      )}
      {movePanelOpen && !creating ? (
        <Modal
          label="移入收藏夹"
          className="w-[calc(100%_-_2rem)] max-w-sm rounded-xl border border-zinc-200 bg-surface text-zinc-900 shadow-xl"
          onClose={() => setMovePanelOpen(false)}
        >
          <div className="space-y-3 p-5" data-batch-move-panel>
            <h2 className="text-base font-semibold">移入收藏夹</h2>
            <p className="text-sm text-zinc-600">选择 {selectedCount} 部作品要移入的收藏夹</p>
            <div className="flex max-h-[40dvh] flex-wrap gap-2 overflow-y-auto">
              {favoriteFolders.length === 0 ? (
                <p className="text-sm text-zinc-500">还没有其它收藏夹，先建一个。</p>
              ) : null}
              {favoriteFolders.map((folder) => (
                <button
                  key={folder.id}
                  type="button"
                  className="min-h-9 max-w-full break-words rounded-pill border border-zinc-300 px-3.5 py-1 text-[13px] hover:bg-zinc-50 disabled:opacity-60"
                  data-batch-move-target={folder.id}
                  onClick={() => void batchMove(folder.id, folder.name)}
                  disabled={batchLocked || dialogBusy || folder.id === favoriteFolderId}
                >
                  {folder.name}{folder.id === favoriteFolderId ? "（当前）" : ""}
                </button>
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" className={smallButton} onClick={() => setCreating(true)} disabled={dialogBusy}>+ 新建</button>
              <button type="button" className={smallButton} onClick={() => setMovePanelOpen(false)}>取消</button>
            </div>
          </div>
        </Modal>
      ) : null}
      {shareAlbums ? (
        <ShareTextDialog
          name={folders.find(({ id }) => id === favoriteFolderId)?.name ?? defaultFolder.name}
          albums={shareAlbums}
          onClose={() => setShareAlbums(null)}
        />
      ) : null}
      {creating ? (
        <Modal
          label="新建收藏夹"
          className="w-[calc(100%_-_2rem)] max-w-sm rounded-xl border border-zinc-200 bg-surface text-zinc-900 shadow-xl"
          onClose={() => { if (!dialogBusy) closeCreate(); }}
        >
          <form className="flex flex-col gap-3 p-5" onSubmit={(e) => { e.preventDefault(); void addFolder(); }}>
            <h2 className="text-base font-semibold">新建收藏夹</h2>
            <input
              autoFocus
              aria-label="收藏夹名称"
              placeholder="输入名称"
              className="h-9 rounded-md border border-zinc-300 bg-surface px-3 text-sm"
              value={newFolderName}
              disabled={dialogBusy}
              onChange={(e) => setNewFolderName(e.currentTarget.value)}
            />
            {createError ? <div role="alert" className="text-sm text-red-600">{createError}</div> : null}
            <div className="flex justify-end gap-2">
              <button type="button" className={smallButton} disabled={dialogBusy} onClick={closeCreate}>取消</button>
              <Button type="submit" className={smallButton} loading={dialogBusy} disabled={!newFolderName.trim()}>新建</Button>
            </div>
          </form>
        </Modal>
      ) : null}
      <ConfirmDialog
        open={!!pendingDelete}
        title={deleteFolder ? `确认删除收藏夹「${deleteFolder.name}」？` :
          pendingDelete && "item" in pendingDelete ? `确认取消收藏《${pendingDelete.item.title}》？` : ""}
        confirmLabel={deleteFolder ? "确认删除" : "确认取消收藏"}
        danger
        busy={dialogBusy}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => void confirmDelete()}
      />
    </PullRefreshContainer>
  );
}
