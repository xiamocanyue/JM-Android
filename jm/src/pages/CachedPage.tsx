/**
 * 已缓存：everything the local reading cache holds, with covers and titles.
 *
 * The cache list itself only stores ids and byte counts, so each row is enriched
 * with the album metadata the 一键缓存 flow saved alongside it. When that metadata
 * is missing (pages that were cached by simply reading them) the title is filled in
 * from the API when that is possible, and the row falls back to its AID offline.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft, Loader2, Play } from "lucide-react";

import type { Session } from "../auth/session";
import AlbumFeedSkeleton from "../components/AlbumFeedSkeleton";
import Button from "../components/Button";
import ConfirmDialog from "../components/ConfirmDialog";
import CoverImage from "../components/CoverImage";
import EmptyState from "../components/EmptyState";
import ListViewToggle from "../components/ListViewToggle";
import { useToast } from "../components/Toast";
import { refreshCachedAlbums } from "../cache/cachedAlbums";
import { getImgBase } from "../config/endpoints";
import { useLongPress } from "../hooks/useLongPress";
import { usePersistedViewMode, type ViewMode } from "../hooks/usePersistedViewMode";
import { registerBackHandler } from "../platform/shell";
import { getReadProgress } from "../reading/progress";
import { readStorage, writeStorage } from "../utils/storage";

type CachedListItem = {
  aid?: string | number;
  files?: number;
  bytes?: number;
  updatedAt?: number;
  newestMs?: number;
};

type OfflineChapterMeta = {
  chapter?: unknown;
  updatedAt?: number;
};

type OfflineMeta = {
  aid?: string;
  album?: {
    name?: unknown;
    author?: unknown;
    series?: Array<{ id?: string | number; sort?: string | number; name?: string }>;
  } | null;
  chapters?: Record<string, OfflineChapterMeta>;
};

type CachedRow = {
  aid: string;
  bytes: number;
  files: number;
  newestMs: number;
  title: string;
  author: string;
  chapters: Array<{ id: string; sort?: string | number; name?: string }>;
  cachedChapters: number;
};

type CachedSort = "newest" | "size" | "title";

const viewKey = "jm_view_cached";
const sortKey = "jm_sort_cached";
const cachedSortOptions = [
  { value: "newest", label: "最近" },
  { value: "size", label: "体积" },
  { value: "title", label: "标题" },
] as const;
/** Titles learned from the API in this session, so revisiting is instant. */
const titleCache = new Map<string, { title: string; author: string }>();

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function toText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.filter((v) => typeof v === "string").join(" / ");
  return "";
}

function chapterLabel(c: { sort?: string | number; name?: string }): string {
  return `第${c.sort ?? "?"}话${c.name ? `：${c.name}` : ""}`;
}

/** Runs `worker` over `items` with a small concurrency cap. */
async function mapLimited<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      out[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return out;
}

function CachedItem(props: {
  row: CachedRow;
  viewMode: ViewMode;
  reading: boolean;
  deleteOpen: boolean;
  onOpenComic: (aid: string) => void;
  onRead: () => void;
  onDelete: () => void;
}) {
  const { row, viewMode, reading, deleteOpen, onOpenComic, onRead, onDelete } = props;
  const longPress = useLongPress(onDelete, { disabled: deleteOpen });
  const readLabel = getReadProgress("jm", row.aid)?.chapterId ? "继续阅读" : "阅读";
  const title = row.title || `本子 ${row.aid}`;
  const size = formatBytes(row.bytes);
  return viewMode === "card" ? (
    <div
      {...longPress}
      className="flex h-full min-w-0 select-none flex-col gap-1 transition-transform active:scale-[0.98]"
    >
      <button
        type="button"
        className="relative aspect-[3/4] w-full overflow-hidden rounded-xl bg-zinc-100"
        aria-label={`查看《${title}》详情`}
        onClick={() => onOpenComic(row.aid)}
      >
        <CoverImage
          src={`${getImgBase()}/media/albums/${row.aid}_3x4.jpg`}
          alt={title}
          className="h-full w-full object-cover"
        />
        <span className="absolute bottom-2 right-2 rounded-pill bg-black/55 px-2 py-[3px] font-mono text-[10px] text-white">#{row.aid}</span>
      </button>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <button
          type="button"
          className="line-clamp-2 h-9 text-left text-[13px] font-medium leading-snug text-zinc-900 hover:underline"
          onClick={() => onOpenComic(row.aid)}
        >
          {title}
        </button>
        <div className="flex min-w-0 items-baseline gap-1 text-[11px] text-zinc-500">
          {row.author ? <span className="truncate" title={row.author}>{row.author}</span> : null}
          <span className="shrink-0">{row.author ? `· ${size}` : size}</span>
        </div>
        <Button
          className="mt-auto h-8 rounded-lg border border-zinc-200 bg-surface text-xs text-zinc-900 hover:bg-zinc-50"
          onClick={onRead}
          loading={reading}
        >
          {readLabel}
        </Button>
      </div>
    </div>
  ) : (
    <div
      {...longPress}
      className="flex min-w-0 select-none items-center gap-3 overflow-hidden rounded-md border border-zinc-200 bg-surface px-3 py-2 transition-transform active:scale-[0.98]"
    >
      <div className="relative h-16 w-12 flex-none overflow-hidden rounded bg-zinc-100">
        <CoverImage
          src={`${getImgBase()}/media/albums/${row.aid}_3x4.jpg`}
          alt={row.title || row.aid}
          className="h-full w-full object-cover"
        />
      </div>
      <div className="min-w-0 flex-1">
        <button
          type="button"
          className="line-clamp-2 w-full text-left text-sm font-medium text-zinc-900 hover:underline"
          onClick={() => onOpenComic(row.aid)}
        >
          {title}
        </button>
        <div className="truncate text-xs text-zinc-600">
          {row.author ? `${row.author} · ` : ""}#{row.aid}
        </div>
        <div className="truncate text-xs text-zinc-500">
          {size} · {row.files} 个文件
          {row.cachedChapters ? ` · 已存 ${row.cachedChapters} 话` : ""}
          {row.newestMs ? ` · ${new Date(row.newestMs).toLocaleDateString()}` : ""}
        </div>
      </div>
      <div className="flex flex-none items-center gap-2">
        <button
          type="button"
          className="inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-md border border-zinc-200 bg-surface px-2 text-sm text-zinc-900 hover:bg-zinc-50 disabled:opacity-60"
          onClick={onRead}
          disabled={reading}
        >
          {reading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Play className="h-3.5 w-3.5" />
          )}
          {readLabel}
        </button>
      </div>
    </div>
  );
}

export default function CachedPage(props: {
  session: Session;
  onOpenComic: (aid: string) => void;
  onOpenReader: (
    aid: string,
    chapterId: string,
    chapterTitle: string,
    chapters: Array<{ id: string | number; sort?: string | number; name?: string }>,
    startPage?: number,
  ) => void;
}) {
  const navigate = useNavigate();
  const fromSettings = useLocation().state?.fromSettings === true;
  const goBack = useCallback(() => {
    if (fromSettings) navigate(-1);
    else navigate("/home/settings", { replace: true });
  }, [fromSettings, navigate]);
  const [viewMode, setViewMode] = usePersistedViewMode(viewKey);
  const [sortMode, setSortMode] = useState<CachedSort>(() => {
    const v = readStorage(sortKey);
    return v === "size" || v === "title" ? v : "newest";
  });
  const [rows, setRows] = useState<CachedRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [deleting, setDeleting] = useState<Record<string, boolean>>({});
  const [pendingDelete, setPendingDelete] = useState<CachedRow | null>(null);
  const [openReaderLoading, setOpenReaderLoading] = useState<Record<string, boolean>>({});
  const mounted = useRef(true);
  const loadIdRef = useRef(0);
  const { showToast } = useToast();

  useEffect(() => {
    writeStorage(sortKey, sortMode);
  }, [sortMode]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const loadId = ++loadIdRef.current;
    setLoading(true);
    setError("");
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const list = await invoke<CachedListItem[]>("api_read_cache_list");
      const items = (Array.isArray(list) ? list : []).filter(
        (item) => item?.aid != null && String(item.aid).trim(),
      );

      const built = await mapLimited(items, 6, async (item): Promise<CachedRow> => {
        const aid = String(item.aid).trim();
        let meta: OfflineMeta | null = null;
        try {
          meta = await invoke<OfflineMeta | null>("api_read_offline_cache_get", { aid });
        } catch {
          meta = null;
        }
        const series = Array.isArray(meta?.album?.series) ? meta!.album!.series : [];
        const chapters = series
          .map((c) => ({
            id: c?.id != null ? String(c.id) : "",
            sort: c?.sort,
            name: typeof c?.name === "string" ? c.name : undefined,
          }))
          .filter((c) => c.id);

        const offlineTitle = toText(meta?.album?.name).trim();
        const offlineAuthor = toText(meta?.album?.author).trim();
        let title = offlineTitle;
        let author = offlineAuthor;
        if (!title || !author) {
          const learned = titleCache.get(aid);
          if (learned) {
            title = title || learned.title;
            author = author || learned.author;
          }
        }
        return {
          aid,
          bytes: Number(item.bytes ?? 0) || 0,
          files: Number(item.files ?? 0) || 0,
          newestMs: Number(item.newestMs ?? item.updatedAt ?? 0) || 0,
          title,
          author,
          chapters: chapters.length
            ? chapters
            : [{ id: aid, sort: 1, name: "" }],
          cachedChapters: meta?.chapters ? Object.keys(meta.chapters).length : 0,
        };
      });

      if (!mounted.current || loadId !== loadIdRef.current) return;
      setRows(built);

      // Best effort: fill in titles the cache does not know about. Failures are
      // expected offline and simply leave the AID as the label.
      const missing = built.filter((row) => !row.title || !row.author);
      if (missing.length) {
        const learned = await mapLimited(missing, 4, async (row) => {
          try {
            const album = await invoke<{ name?: unknown; author?: unknown }>("api_album", {
              id: row.aid,
              cookies: props.session.cookies,
            });
            const title = toText(album?.name).trim();
            const author = toText(album?.author).trim();
            if (!title && !author) return null;
            const entry = { title, author };
            titleCache.set(row.aid, entry);
            return { aid: row.aid, ...entry };
          } catch {
            return null;
          }
        });
        if (!mounted.current || loadId !== loadIdRef.current) return;
        const found = learned.filter((v): v is { aid: string; title: string; author: string } => !!v);
        if (found.length) {
          const byAid = new Map(found.map((v) => [v.aid, v]));
          setRows((prev) =>
            prev.map((row) => {
              const hit = byAid.get(row.aid);
              return hit
                ? {
                    ...row,
                    title: hit.title || row.title,
                    author: hit.author || row.author,
                  }
                : row;
            }),
          );
        }
      }
    } catch (e) {
      if (!mounted.current || loadId !== loadIdRef.current) return;
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
    } finally {
      if (mounted.current && loadId === loadIdRef.current) setLoading(false);
    }
  }, [props.session.cookies]);

  useEffect(() => {
    void load();
  }, [load]);

  const visible = useMemo(() => {
    const keyword = filter.trim().toLowerCase();
    const filtered = keyword
      ? rows.filter(
          (row) =>
            row.title.toLowerCase().includes(keyword) ||
            row.author.toLowerCase().includes(keyword) ||
            row.aid.toLowerCase().includes(keyword),
        )
      : rows;
    const sorted = [...filtered];
    if (sortMode === "size") sorted.sort((a, b) => b.bytes - a.bytes);
    else if (sortMode === "title") sorted.sort((a, b) => (a.title || a.aid).localeCompare(b.title || b.aid));
    else sorted.sort((a, b) => b.newestMs - a.newestMs);
    return sorted;
  }, [filter, rows, sortMode]);

  const totalBytes = useMemo(() => rows.reduce((sum, row) => sum + row.bytes, 0), [rows]);

  const openReader = async (row: CachedRow) => {
    setOpenReaderLoading((prev) => ({ ...prev, [row.aid]: true }));
    try {
      const progress = getReadProgress("jm", row.aid);
      const chapters = row.chapters.length ? row.chapters : [{ id: row.aid, sort: 1, name: "" }];
      const target =
        progress?.chapterId != null
          ? chapters.find((c) => String(c.id) === String(progress.chapterId))
          : null;
      const chosen = target ?? chapters[0];
      props.onOpenReader(
        row.aid,
        String(chosen.id),
        chapterLabel(chosen),
        chapters,
        target ? progress?.pageIndex ?? 1 : 1,
      );
    } finally {
      setOpenReaderLoading((prev) => ({ ...prev, [row.aid]: false }));
    }
  };

  const confirmDelete = async () => {
    const row = pendingDelete;
    if (!row || deleting[row.aid]) return;
    setDeleting((prev) => ({ ...prev, [row.aid]: true }));
    let deleted = false;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("api_read_cache_remove", { aid: row.aid });
      setRows((prev) => prev.filter((r) => r.aid !== row.aid));
      void refreshCachedAlbums();
      showToast({ ok: true, text: `已删除缓存：${row.title || row.aid}` });
      deleted = true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      showToast({ ok: false, text: `删除缓存失败：${msg}` });
    } finally {
      setDeleting((prev) => ({ ...prev, [row.aid]: false }));
      if (deleted) setPendingDelete(null);
    }
  };

  const pendingDeleteBusy = pendingDelete ? !!deleting[pendingDelete.aid] : false;
  useEffect(() => registerBackHandler(() => {
    if (!pendingDelete) goBack();
    else if (!pendingDeleteBusy) setPendingDelete(null);
    return true;
  }), [goBack, pendingDelete, pendingDeleteBusy]);

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <button type="button" onClick={goBack} className="inline-flex min-h-10 items-center gap-1.5 self-start rounded-md px-1 text-sm font-medium text-zinc-700 hover:text-zinc-900">
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        返回设置
      </button>
      <div className="flex min-w-0 flex-col gap-2 rounded-xl border border-zinc-200 bg-surface p-3 shadow-sm">
        <div className="font-mono text-[11px] tracking-wide text-zinc-500">
          已缓存 · {rows.length} 个本子 · 共 {formatBytes(totalBytes)}
          {visible.length !== rows.length ? ` · 筛选出 ${visible.length} 个` : ""}
          {loading && rows.length > 0 ? " · 正在刷新…" : ""}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            className="h-9 min-w-[160px] flex-1 rounded-pill border border-zinc-300 px-3.5 text-[13px]"
            aria-label="按标题、作者或 AID 筛选"
            placeholder="按标题、作者或 AID 筛选"
            value={filter}
            onChange={(e) => setFilter(e.currentTarget.value)}
          />
          <div className="flex gap-1.5" role="group" aria-label="缓存排序">
            {cachedSortOptions.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                aria-pressed={sortMode === value}
                className={`h-[30px] rounded-pill border px-3 text-xs font-medium transition-colors ${sortMode === value
                  ? "border-zinc-900 bg-zinc-900 text-white"
                  : "border-zinc-300 text-zinc-600 hover:text-zinc-900"}`}
                onClick={() => setSortMode(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="h-9 rounded-pill border border-zinc-300 px-3.5 text-[13px] hover:bg-zinc-50 disabled:opacity-60"
            onClick={() => void load()}
            disabled={loading}
          >
            刷新
          </button>
          <ListViewToggle value={viewMode} onChange={setViewMode} />
        </div>

        {error && rows.length > 0 ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
          >
            <span className="min-w-0 flex-1">{error}</span>
            <button
              type="button"
              className="h-8 rounded-pill border border-red-200 bg-white px-3 text-xs font-medium hover:bg-red-100 disabled:opacity-60"
              onClick={() => void load()}
              disabled={loading}
            >
              重试
            </button>
          </div>
        ) : null}
      </div>
      {loading && rows.length === 0 ? (
        <AlbumFeedSkeleton viewMode={viewMode} />
      ) : error && rows.length === 0 ? (
        <EmptyState
          title="无法读取缓存"
          description={error}
          action={
            <button
              type="button"
              className="h-8 rounded-pill border border-zinc-300 bg-surface px-3 text-xs font-medium hover:bg-zinc-50"
              onClick={() => void load()}
            >
              重试
            </button>
          }
        />
      ) : visible.length === 0 ? (
        <EmptyState
          title={rows.length === 0 ? "还没有缓存的本子" : "没有符合筛选条件的本子"}
          description={
            rows.length === 0
              ? "在漫画详情页点「一键缓存」，或在阅读时让它自动缓存即可。"
              : "换一个标题、作者或 AID 再试试。"
          }
          action={rows.length > 0 ? (
            <button
              type="button"
              className="h-8 rounded-pill border border-zinc-300 bg-surface px-3 text-xs font-medium hover:bg-zinc-50"
              onClick={() => setFilter("")}
            >
              清除筛选
            </button>
          ) : undefined}
        />
      ) : (
        <div className={viewMode === "card" ? "grid grid-cols-2 gap-x-4 gap-y-5 md:grid-cols-3" : "flex min-w-0 flex-col gap-2"}>
          {visible.map((row) => (
            <CachedItem
              key={row.aid}
              row={row}
              viewMode={viewMode}
              reading={!!openReaderLoading[row.aid]}
              deleteOpen={!!pendingDelete}
              onOpenComic={props.onOpenComic}
              onRead={() => void openReader(row)}
              onDelete={() => setPendingDelete(row)}
            />
          ))}
        </div>
      )}
      <ConfirmDialog
        open={!!pendingDelete}
        title="确认删除缓存"
        description={
          pendingDelete
            ? `将删除「${pendingDelete.title || pendingDelete.aid}」的本地缓存。阅读进度不会被清除。`
            : undefined
        }
        confirmLabel="确认删除"
        danger
        busy={pendingDeleteBusy}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}
