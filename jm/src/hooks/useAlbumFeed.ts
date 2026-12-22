import { validAlbum } from "../sources/albumGuard";
import { useCallback, useEffect, useRef, useState } from "react";

import { isAuthExpiredError, refreshSessionForRetry, requestErrorText, retryAfterAuthRefresh } from "../auth/errors";
import { loadSession } from "../auth/session";
import { useFailureRecovery } from "../platform/networkRecovery";

export type AlbumEntry = {
  aid: string;
  title: string;
  author: string;
  coverUrl?: string;
};

type Folder = { id: string; name: string };

function firstText(...values: unknown[]): string {
  return values.find((value): value is string => typeof value === "string" && value.length > 0) ?? "";
}

export function parseAlbumPage(data: {
  list?: Array<{
    id?: string | number;
    aid?: string | number;
    name?: string;
    title?: string;
    album_name?: string;
    author?: string | string[];
    author_name?: string;
    authors?: string[];
    coverUrl?: string;
  }>;
  total?: number | string;
  folder_list?: Array<{ FID?: string | number; name?: string }>;
}, fallbackTitle: string) {
  const list = Array.isArray(data?.list) ? data.list : [];
  const items: AlbumEntry[] = [];
  for (const row of list) {
    const id = row?.id ?? row?.aid;
    if (typeof id !== "string" && typeof id !== "number") continue;
    const aid = String(id).trim();
    if (!validAlbum(aid,row.name ?? row.title,row.author ?? row.authors,row.coverUrl)) continue;
    items.push({
      aid,
      title: firstText(row.name, row.title, row.album_name) || `${fallbackTitle} ${aid}`,
      author: firstText(row.author, row.author_name, [row.author, row.authors].flat().filter((value): value is string => typeof value === "string").join("、")),
      coverUrl: firstText(row.coverUrl) || undefined,
    });
  }
  const total = data?.total == null || data.total === "" ? NaN : Number(data.total);
  const folders: Folder[] | undefined = Array.isArray(data?.folder_list)
    ? data.folder_list.flatMap((folder) => {
        const id = String(folder?.FID ?? "").trim();
        const name = firstText(folder?.name);
        return id && id !== "0" && name ? [{ id, name }] : [];
      })
    : undefined;
  return { items, count: list.length, total: Number.isFinite(total) && total >= 0 ? total : null, folders };
}

export type AlbumFeedPage = {
  items: AlbumEntry[];
  count: number;
  total: number | null;
  folders?: Folder[];
  pageKey?: string;
};

export type AlbumFeedSnapshot = {
  buffer: AlbumEntry[];
  limit: number;
  nextPage: number;
  received: number;
  lastCount: number;
  lastPageKey: string;
  hasMore: boolean;
  total: number | null;
  folders?: Folder[];
};

export const BATCH_SIZE = 20;
// A detail-page mutation must invalidate an older list snapshot before returning to it.
export const favoriteFeedRevision = { current: 0 };

const emptyFeed: AlbumFeedSnapshot = {
  buffer: [],
  limit: BATCH_SIZE,
  nextPage: 1,
  received: 0,
  lastCount: 0,
  lastPageKey: "",
  hasMore: true,
  total: null,
};

export function useAlbumFeed(
  fetchPage: (page: number) => Promise<AlbumFeedPage>,
  onAuthExpired: () => void | Promise<boolean>,
  initial?: AlbumFeedSnapshot,
  options?: { maxPagesPerFill?: number; revalidate?: boolean; firstScreenSize?: number },
) {
  const maxPagesPerFill = options?.maxPagesPerFill ?? 4;
  const revalidate = options?.revalidate ?? false;
  const firstScreenSize = options?.firstScreenSize;
  const [feed, setFeed] = useState(initial ?? emptyFeed);
  const feedRef = useRef(feed);
  const activeRequest = useRef<object | null>(null);
  const [busy, setBusy] = useState(!initial || revalidate);
  const [failure, setFailure] = useState<{ text: string; reset: boolean } | null>(null);

  function update(next: AlbumFeedSnapshot) {
    feedRef.current = next;
    setFeed(next);
  }

  const fill = useCallback(async (limit: number, reset: boolean) => {
    if (activeRequest.current && !reset) return;
    const request = {};
    activeRequest.current = request;
    setBusy(true);
    setFailure(null);

    let next = { ...(reset ? emptyFeed : feedRef.current), limit };
    const buffer = [...next.buffer];
    const target = firstScreenSize ? buffer.length + firstScreenSize : limit;
    const seen = new Set(buffer.map((item) => item.aid));
    let pagesFetched = 0;
    let retriedAuth = false;
    try {
      while (next.hasMore && buffer.length < limit && pagesFetched < maxPagesPerFill) {
        let page: AlbumFeedPage;
        const previousSession = loadSession();
        try {
          page = await fetchPage(next.nextPage);
        } catch (error) {
          if (!isAuthExpiredError(error) || retriedAuth || activeRequest.current !== request) throw error;
          retriedAuth = true;
          const refreshed = await refreshSessionForRetry(previousSession, onAuthExpired);
          if (activeRequest.current !== request) return;
          if (refreshed !== true) throw error;
          page = await fetchPage(next.nextPage);
        }
        if (activeRequest.current !== request) return;
        pagesFetched += 1;
        const pageKey = page.pageKey ?? page.items.map((item) => item.aid).join(",");
        for (const item of page.items) {
          if (seen.has(item.aid)) continue;
          seen.add(item.aid);
          buffer.push(item);
        }
        const received = next.received + page.count;
        const total = page.total ?? next.total;
        next = {
          buffer: [...buffer],
          limit,
          nextPage: next.nextPage + 1,
          received,
          lastCount: page.count,
          lastPageKey: pageKey,
          hasMore: page.count > 0 && (total === null ? pageKey !== next.lastPageKey : received < total),
          total,
          folders: page.folders ?? next.folders,
        };
        // Preserve the last good page across empty/failed partial scans.
        if (buffer.length || !reset || !firstScreenSize || !feedRef.current.buffer.length) update(next);
        if (buffer.length >= target) break;
      }
      if (firstScreenSize && reset && !buffer.length && feedRef.current.buffer.length) {
        // A sparse filter may still match on a later page. Keep the new cursor.
        if (next.hasMore) { update(next); return; }
        setFailure({text:"暂时没有新结果，正在显示上次的内容", reset:true});
      }
      if (pagesFetched === 0) update(next);
    } catch (error) {
      if (activeRequest.current !== request) return;
      if (!reset && pagesFetched === 0) update(next);
      setFailure({ text: requestErrorText(error), reset: reset && (pagesFetched === 0 || (!!firstScreenSize && !buffer.length)) });
    } finally {
      if (activeRequest.current === request) {
        activeRequest.current = null;
        setBusy(false);
      }
    }
  }, [fetchPage, maxPagesPerFill, onAuthExpired, firstScreenSize]);

  const refresh = useCallback(() => fill(BATCH_SIZE, true), [fill]);

  useEffect(() => {
    if (!initial || revalidate) void refresh();
    return () => { activeRequest.current = null; };
  }, [initial, refresh, revalidate]);

  const loadMore = () => {
    const { buffer, limit } = feedRef.current;
    return fill(firstScreenSize && buffer.length < limit ? limit : limit + BATCH_SIZE, false);
  };
  const retry = useCallback(
    () => (failure?.reset ? refresh() : fill(feedRef.current.limit, false)),
    [failure?.reset, fill, refresh],
  );

  useFailureRecovery({
    hasFailure: failure !== null,
    busy,
    onRecover: () => {
      void retry();
    },
    enableDelayedRetry: true,
  });

  const remove = (aids: ReadonlySet<string>) => {
    // Removing a server row can shift the first unseen item onto the last fetched page.
    // Re-read that boundary page next time, keeping the current items and scroll position.
    activeRequest.current = null;
    const current = feedRef.current;
    const rewind = current.hasMore && current.nextPage > 1 && current.lastCount > 0;
    update({
      ...current,
      buffer: current.buffer.filter((item) => !aids.has(item.aid)),
      nextPage: current.nextPage - Number(rewind),
      received: current.received - (rewind ? current.lastCount : 0),
      lastCount: rewind ? 0 : current.lastCount,
      lastPageKey: rewind ? "" : current.lastPageKey,
      total: current.total === null ? null : Math.max(0, current.total - aids.size),
    });
    setFailure(null);
    setBusy(false);
  };

  const reloadFolders = async () => {
    const { folders } = await retryAfterAuthRefresh(() => fetchPage(1), onAuthExpired);
    if (folders) update({ ...feedRef.current, folders });
  };

  return { feed, busy, failure, refresh, loadMore, retry, remove, reloadFolders };
}
