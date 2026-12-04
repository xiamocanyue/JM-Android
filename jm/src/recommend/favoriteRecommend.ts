import { isAuthExpiredError } from "../auth/errors";
import { isAccountSession, type Session } from "../auth/session";
import { getAllReadProgress } from "../reading/progress";
import { createSearchAdapter } from "../sources/searchAdapter";
import { readJsonStorage, writeJsonStorage } from "../utils/storage";

const TAGS_KEY = "jm_album_tags_cache_v1";
const TAGS_TTL = 14 * 24 * 60 * 60 * 1000;
const RECOMMEND_PREFIX = "jm_home_recommend_v1";
const RECOMMEND_TTL = 6 * 60 * 60 * 1000;
const MAX_RECOMMENDATIONS = 10;
const MAX_TAG_SAMPLES = 6;
const TAG_BATCH_DELAY_MS = 150;

const STOP_TAGS = new Set([
  "中文", "汉化", "漢化", "全彩", "无修正", "無修正", "单行本", "單行本", "同人",
  "短篇", "长篇", "長篇", "cg", "图集", "圖集", "更新", "禁漫", "中文汉化", "中文漢化",
  "日文", "生肉", "完结", "完結", "连载", "連載",
  "简体", "簡體", "繁体", "繁體", "黑白", "彩色", "全集",
]);

type TagEntry = { tags: string[]; savedAt: number };

export type RecommendedAlbum = {
  aid: string;
  title: string;
  author: string;
  cover: string;
};

export type RecommendationStatus = "ok" | "guest" | "no_favorites" | "empty";
export type RecommendationResult = { items: RecommendedAlbum[]; status: RecommendationStatus };

type RecommendationCache = {
  items: RecommendedAlbum[];
  savedAt: number;
  batch: number;
};

function readTagsCache(): Record<string, TagEntry> {
  const cache = readJsonStorage<Record<string, TagEntry>>(TAGS_KEY);
  return cache && typeof cache === "object" && !Array.isArray(cache) ? cache : {};
}

function isFresh(entry: TagEntry | undefined, now: number): entry is TagEntry {
  return Boolean(entry && now - entry.savedAt < TAGS_TTL && Array.isArray(entry.tags));
}

export function saveAlbumTagsCache(aid: string | number, tags: readonly string[]): void {
  const key = String(aid).trim();
  if (!key) return;
  const now = Date.now();
  const entries = Object.entries(readTagsCache())
    .filter(([id, entry]) => id !== key && isFresh(entry, now))
    .sort(([, a], [, b]) => b.savedAt - a.savedAt);
  writeJsonStorage(TAGS_KEY, Object.fromEntries([
    [key, { tags: [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))], savedAt: now }],
    ...entries.slice(0, 199),
  ]));
}

export function getAlbumTagsCache(aid: string | number): string[] | null {
  const entry = readTagsCache()[String(aid).trim()];
  return isFresh(entry, Date.now()) ? entry.tags.filter((tag) => typeof tag === "string") : null;
}

const search = createSearchAdapter();
let albumQueue: Promise<void> = Promise.resolve();
const pendingByUid = new Map<string, { force: boolean; promise: Promise<RecommendationResult> }>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function wrapNonAuthError(reason: unknown, fallbackMessage: string): Error {
  if (isAuthExpiredError(reason)) return new Error(fallbackMessage);
  return reason instanceof Error ? reason : new Error(String(reason || fallbackMessage));
}

function fillMissingTags(
  aids: string[],
  tagsByAid: Map<string, string[]>,
  cookies: Session["cookies"],
): Promise<void> {
  // Share the two request slots across refreshes and account changes.
  const task = albumQueue.then(async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    const sample = aids.slice(0, MAX_TAG_SAMPLES);
    let lastFailure: PromiseRejectedResult | undefined;
    for (let index = 0; index < sample.length; index += 2) {
      if (index > 0) await sleep(TAG_BATCH_DELAY_MS);
      const results = await Promise.allSettled(sample.slice(index, index + 2).map(async (aid) => {
        const album = await invoke<{ tags?: unknown }>("api_album", { id: aid, cookies });
        const tags = Array.isArray(album?.tags)
          ? album.tags.filter((tag): tag is string => typeof tag === "string")
          : [];
        tagsByAid.set(aid, tags);
        saveAlbumTagsCache(aid, tags);
      }));
      for (const result of results) {
        if (result.status !== "rejected") continue;
        // api_favorites already succeeded with these cookies; treat single-album 403/failures as skippable.
        lastFailure = result;
      }
    }
    if (!tagsByAid.size && lastFailure) {
      throw wrapNonAuthError(lastFailure.reason, "获取收藏作品标签受限，请稍后重试");
    }
  });
  albumQueue = task.catch(() => {});
  return task;
}

function preferredTags(tagsByAid: Map<string, string[]>): string[] {
  const counts = new Map<string, { tag: string; count: number }>();
  for (const tags of tagsByAid.values()) {
    const seen = new Set<string>();
    for (const tag of tags) {
      const label = tag.normalize("NFKC").trim();
      const key = label.toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const entry = counts.get(key);
      counts.set(key, { tag: entry?.tag ?? label, count: (entry?.count ?? 0) + 1 });
    }
  }
  const ranked = [...counts.values()]
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
    .map(({ tag }) => tag);
  const specific = ranked.filter((tag) => !STOP_TAGS.has(tag.toLowerCase()));
  return (specific.length ? specific : ranked).slice(0, 6);
}

function readAids(): Set<string> {
  return new Set(getAllReadProgress().map(({ aid }) => aid));
}

function collectRecommendations(candidates: unknown[][], excluded: Set<string>): RecommendedAlbum[] {
  const offsets = candidates.map(() => 0);
  const items: RecommendedAlbum[] = [];
  while (items.length < MAX_RECOMMENDATIONS) {
    const previousCount = items.length;
    for (const [index, list] of candidates.entries()) {
      while (offsets[index] < list.length) {
        const item = list[offsets[index]++];
        const aid = search.itemId(item);
        if (!aid || excluded.has(aid)) continue;
        excluded.add(aid);
        items.push({
          aid,
          title: search.itemTitle(item) || `JM${aid}`,
          author: search.itemAuthor(item),
          cover: search.itemCover(item),
        });
        break;
      }
      if (items.length === MAX_RECOMMENDATIONS) break;
    }
    if (previousCount === items.length) break;
  }
  return items;
}

async function recall(session: Session, batch: number): Promise<RecommendationResult> {
  const { cookies } = session;
  const { invoke } = await import("@tauri-apps/api/core");
  const favorites = await invoke<{ list?: { id?: string | number; aid?: string | number }[] }>(
    "api_favorites", { page: "1", sort: "mr", folderId: "0", cookies },
  );
  const favoriteAids = new Set(
    (Array.isArray(favorites?.list) ? favorites.list : [])
      .map((item) => String(item?.id ?? item?.aid ?? "").trim())
      .filter((aid) => /^\d+$/.test(aid)),
  );
  if (!favoriteAids.size) return { items: [], status: "no_favorites" };

  const tagsByAid = new Map<string, string[]>();
  for (const aid of favoriteAids) {
    const tags = getAlbumTagsCache(aid);
    if (tags) tagsByAid.set(aid, tags);
  }
  // A nearly complete sample can use the local profile as-is.
  const missing = [...favoriteAids].filter((aid) => !tagsByAid.has(aid));
  if (missing.length > 1 || (missing.length === 1 && tagsByAid.size < 3)) {
    await fillMissingTags(missing, tagsByAid, cookies);
  }

  const tags = preferredTags(tagsByAid);
  if (!tags.length) return { items: [], status: "empty" };
  const groupCount = Math.ceil(tags.length / 3);
  const start = (batch % groupCount) * 3;
  const selected = Array.from({ length: Math.min(3, tags.length) },
    (_, index) => tags[(start + index) % tags.length]);
  const page = 1 + Math.floor(batch / groupCount);
  const results = await Promise.allSettled(selected.map(async (query) => {
    const result = await search.fetchPage({ query, sort: search.defaultSort, page, cookies });
    if (result.list.length || page === 1) return result.list;
    return (await search.fetchPage({ query, sort: search.defaultSort, page: 1, cookies })).list;
  }));

  const candidates: unknown[][] = [];
  let firstFailure: PromiseRejectedResult | undefined;
  for (const result of results) {
    if (result.status === "rejected") {
      // api_favorites already verified the session; do not misclassify search 403/WAF as auth expiry.
      firstFailure ??= result;
      continue;
    }
    candidates.push(result.value.filter((item) => {
      const favorite = (item as { is_favorite?: unknown } | null)?.is_favorite;
      return favorite !== true && favorite !== 1 && favorite !== "1";
    }));
  }
  if (!candidates.length && firstFailure) {
    throw wrapNonAuthError(firstFailure.reason, "推荐搜索暂时受限，请稍后重试");
  }

  let items = collectRecommendations(candidates, new Set([...favoriteAids, ...readAids()]));
  if (!items.length) items = collectRecommendations(candidates, favoriteAids);
  return { items, status: items.length > 0 ? "ok" : "empty" };
}

export async function getFavoriteRecommendations(session: Session, force = false): Promise<RecommendationResult> {
  if (!isAccountSession(session)) return { items: [], status: "guest" };
  const uid = String(session.user.uid).trim();
  const key = `${RECOMMEND_PREFIX}:${uid}`;
  const pending = pendingByUid.get(uid);
  if (pending) {
    if (!force || pending.force) return pending.promise;
    await pending.promise;
    return getFavoriteRecommendations(session, true);
  }

  const cached = readJsonStorage<RecommendationCache>(key);
  if (!force && Array.isArray(cached?.items) && cached.items.length > 0 && Date.now() - cached.savedAt < RECOMMEND_TTL) {
    const excluded = readAids();
    const items = cached.items.filter((item) => item?.aid && !excluded.has(item.aid)).slice(0, MAX_RECOMMENDATIONS);
    if (items.length) return { items, status: "ok" };
  }

  const batch = force ? (cached?.batch ?? 0) + 1 : 0;
  const promise = recall(session, batch).then((result) => {
    if (result.items.length) {
      writeJsonStorage(key, { items: result.items, batch, savedAt: Date.now() } satisfies RecommendationCache);
    }
    return result;
  }).finally(() => {
    pendingByUid.delete(uid);
  });
  pendingByUid.set(uid, { force, promise });
  return promise;
}
