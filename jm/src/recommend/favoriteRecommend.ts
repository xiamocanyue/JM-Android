import { isAuthExpiredError } from "../auth/errors";
import { isAccountSession, type Session } from "../auth/session";
import { applyFavoriteOverrides, isKnownFavorite, parseFavoriteFlag, recordFavoriteIds } from "../cache/favoriteIds";
import { getAllReadProgress } from "../reading/progress";
import { createSearchAdapter } from "../sources/searchAdapter";
import { readJsonStorage, writeJsonStorage } from "../utils/storage";

const TAGS_KEY = "jm_album_tags_cache_v1";
const TAGS_TTL = 14 * 24 * 60 * 60 * 1000;
const RECOMMEND_PREFIX = "jm_home_recommend_v1";
const RECOMMEND_TTL = 6 * 60 * 60 * 1000;
const FAVORITE_IDS_TTL = 10 * 60 * 1000;
const MAX_RECOMMENDATIONS = 10;
const MAX_TAG_SAMPLES = 6;
const TAG_BATCH_DELAY_MS = 150;
const RECALL_SORTS = [
  { sort: "mv", weight: 4 },
  { sort: "tf", weight: 4 },
  { sort: "mr", weight: 3 },
  { sort: "mp", weight: 1 },
];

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
};

type WeightedTag = { tag: string; weight: number };
type FavoriteProfile = {
  favoriteAids: Set<string>;
  savedAt: number;
  tagProfile?: { aidsKey: string; tags: WeightedTag[] };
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
const profilesByUid = new Map<string, FavoriteProfile>();
const pendingByUid = new Map<string, {
  force: boolean;
  forceFavoritesRefresh: boolean;
  controller: AbortController;
  promise: Promise<RecommendationResult>;
}>();

export function clearFavoriteRecommendationProfile(uid: string): void {
  profilesByUid.delete(uid);
  pendingByUid.get(uid)?.controller.abort();
  pendingByUid.delete(uid);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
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
    let authFailure: PromiseRejectedResult | undefined;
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
        lastFailure = result;
        if (isAuthExpiredError(result.reason)) authFailure = result;
      }
    }
    if (!tagsByAid.size && lastFailure) {
      throw (authFailure ?? lastFailure).reason;
    }
  });
  albumQueue = task.catch(() => {});
  return task;
}

function preferredTags(tagsByAid: Map<string, string[]>): WeightedTag[] {
  const counts = new Map<string, WeightedTag>();
  for (const tags of tagsByAid.values()) {
    const seen = new Set<string>();
    for (const tag of tags) {
      const label = tag.normalize("NFKC").trim();
      const key = label.toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const entry = counts.get(key);
      counts.set(key, { tag: entry?.tag ?? label, weight: (entry?.weight ?? 0) + 1 });
    }
  }
  const ranked = [...counts.values()]
    .sort((a, b) => b.weight - a.weight || a.tag.localeCompare(b.tag));
  const specific = ranked.filter(({ tag }) => !STOP_TAGS.has(tag.toLowerCase()));
  return (specific.length ? specific : ranked).slice(0, 10);
}

function weightedIndex(entries: readonly { weight: number }[]): number {
  let draw = Math.random() * entries.reduce((total, entry) => total + entry.weight, 0);
  for (const [index, entry] of entries.entries()) {
    draw -= entry.weight;
    if (draw < 0) return index;
  }
  return entries.length - 1;
}

function readAids(): Set<string> {
  return new Set(getAllReadProgress().map(({ aid }) => aid));
}

function collectRecommendations(
  candidates: unknown[],
  uid: string,
  favoriteAids: ReadonlySet<string>,
  previousAids: ReadonlySet<string>,
): RecommendedAlbum[] {
  for (let index = candidates.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [candidates[index], candidates[swap]] = [candidates[swap], candidates[index]];
  }

  const read = readAids();
  const seen = new Set(favoriteAids);
  const fresh: RecommendedAlbum[] = [];
  for (const item of candidates) {
    const aid = search.itemId(item);
    if (!aid || seen.has(aid) || read.has(aid) || previousAids.has(aid) || isKnownFavorite(uid, [aid]) === true) continue;
    seen.add(aid);
    fresh.push({
      aid,
      title: search.itemTitle(item) || `JM${aid}`,
      author: search.itemAuthor(item),
      cover: search.itemCover(item),
    });
    if (fresh.length === MAX_RECOMMENDATIONS) break;
  }
  return fresh;
}

async function loadFavoriteProfile(
  uid: string,
  cookies: Session["cookies"],
  forceRefresh: boolean,
  signal: AbortSignal,
): Promise<FavoriteProfile> {
  const cached = profilesByUid.get(uid);
  if (!forceRefresh && cached && Date.now() - cached.savedAt < FAVORITE_IDS_TTL &&
    applyFavoriteOverrides(uid, cached.favoriteAids).size > 0) return cached;

  const { invoke } = await import("@tauri-apps/api/core");
  const favorites = await invoke<{ list?: { id?: string | number; aid?: string | number }[] }>(
    "api_favorites", { page: "1", sort: "mr", folderId: "0", cookies },
  );
  const favoriteAids = new Set(
    (Array.isArray(favorites?.list) ? favorites.list : [])
      .map((item) => String(item?.id ?? item?.aid ?? "").trim())
      .filter((aid) => /^\d+$/.test(aid)),
  );
  signal.throwIfAborted();
  recordFavoriteIds(uid, favoriteAids);
  const profile = { favoriteAids, savedAt: Date.now() };
  profilesByUid.set(uid, profile);
  return profile;
}

async function getTagProfile(profile: FavoriteProfile, favoriteAids: ReadonlySet<string>, cookies: Session["cookies"]) {
  const aidsKey = [...favoriteAids].join(",");
  if (profile.tagProfile?.aidsKey === aidsKey) return profile.tagProfile.tags;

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
  profile.tagProfile = { aidsKey, tags };
  return tags;
}

async function recall(
  session: Session,
  uid: string,
  previousAids: ReadonlySet<string>,
  forceFavoritesRefresh: boolean,
  signal: AbortSignal,
): Promise<RecommendationResult> {
  const { cookies } = session;
  const profile = await loadFavoriteProfile(uid, cookies, forceFavoritesRefresh, signal);
  const favoriteAids = applyFavoriteOverrides(uid, profile.favoriteAids);
  if (!favoriteAids.size) return { items: [], status: "no_favorites" };

  const tags = [...await getTagProfile(profile, favoriteAids, cookies)];
  signal.throwIfAborted();
  if (!tags.length) return { items: [], status: "empty" };
  const selected = Array.from({ length: Math.min(3, tags.length) }, () =>
    tags.splice(weightedIndex(tags), 1)[0].tag);
  const results = await Promise.allSettled(selected.map(async (query) => {
    const { sort } = RECALL_SORTS[weightedIndex(RECALL_SORTS)];
    const page = 1 + Math.floor(Math.random() * 5);
    const result = await search.fetchPage({ query, sort, page, cookies });
    if (result.list.length || page === 1) return result.list;
    return (await search.fetchPage({ query, sort, page: 1, cookies })).list;
  }));

  const candidates: unknown[][] = [];
  let firstFailure: PromiseRejectedResult | undefined;
  let authFailure: PromiseRejectedResult | undefined;
  const excludedFavorites = applyFavoriteOverrides(uid, profile.favoriteAids);
  for (const result of results) {
    if (result.status === "rejected") {
      firstFailure ??= result;
      if (isAuthExpiredError(result.reason)) authFailure ??= result;
      continue;
    }
    candidates.push(result.value);
    for (const item of result.value) {
      const favorite = (item as { is_favorite?: unknown } | null)?.is_favorite;
      const aid = search.itemId(item);
      if (aid && parseFavoriteFlag(favorite) === true && isKnownFavorite(uid, [aid]) !== false) {
        excludedFavorites.add(aid);
      }
    }
  }
  if (!candidates.length && firstFailure) {
    throw (authFailure ?? firstFailure).reason;
  }

  const items = collectRecommendations(candidates.flat(), uid, excludedFavorites, previousAids);
  return { items, status: items.length > 0 ? "ok" : "empty" };
}

export async function getFavoriteRecommendations(
  session: Session,
  force = false,
  forceFavoritesRefresh = false,
): Promise<RecommendationResult> {
  if (!isAccountSession(session)) return { items: [], status: "guest" };
  const uid = String(session.user.uid).trim();
  const key = `${RECOMMEND_PREFIX}:${uid}`;
  const pending = pendingByUid.get(uid);
  if (pending) {
    if ((!force || pending.force) && (!forceFavoritesRefresh || pending.forceFavoritesRefresh)) return pending.promise;
    await pending.promise.catch(() => {});
    pending.controller.signal.throwIfAborted();
    return getFavoriteRecommendations(session, force, forceFavoritesRefresh);
  }

  const cached = readJsonStorage<RecommendationCache>(key);
  if (!force && !forceFavoritesRefresh && Array.isArray(cached?.items) && cached.items.length > 0 && Date.now() - cached.savedAt < RECOMMEND_TTL) {
    const excluded = readAids();
    const items = cached.items.filter((item) =>
      item?.aid && !excluded.has(item.aid) && isKnownFavorite(uid, [item.aid]) !== true).slice(0, MAX_RECOMMENDATIONS);
    if (items.length) return { items, status: "ok" };
  }

  const previousAids = new Set(force && Array.isArray(cached?.items)
    ? cached.items.map((item) => item?.aid)
    : []);
  const controller = new AbortController();
  const promise = recall(session, uid, previousAids, forceFavoritesRefresh, controller.signal).then((result) => {
    controller.signal.throwIfAborted();
    if (result.items.length) {
      writeJsonStorage(key, { items: result.items, savedAt: Date.now() } satisfies RecommendationCache);
    }
    return result;
  }).finally(() => {
    if (pendingByUid.get(uid)?.controller === controller) pendingByUid.delete(uid);
  });
  pendingByUid.set(uid, { force, forceFavoritesRefresh, controller, promise });
  return promise;
}
