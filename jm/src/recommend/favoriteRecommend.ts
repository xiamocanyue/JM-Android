import { mutate } from "swr";

import { isAuthExpiredError } from "../auth/errors";
import { isAccountSession, loadSession, type Session } from "../auth/session";
import { applyFavoriteOverrides, isKnownFavorite, parseFavoriteFlag, recordFavoriteIds } from "../cache/favoriteIds";
import { getFollowedAuthors, normalizeAuthorKey, subscribeFollowedAuthors } from "../follow/followedAuthors";
import { getAllReadProgress } from "../reading/progress";
import { createSearchAdapter } from "../sources/searchAdapter";
import { readJsonStorage, readStorage, removeStorage, writeJsonStorage, writeStorage } from "../utils/storage";

const TAGS_KEY = "jm_album_tags_cache_v1";
const TAGS_TTL = 14 * 24 * 60 * 60 * 1000;
const RECOMMEND_PREFIX = "jm_home_recommend_v1";
const RECOMMEND_TTL = 6 * 60 * 60 * 1000;
const PROFILE_PREFIX = "jm_favorite_profile_v1:";
const MUTED_TAGS_KEY = "jm_recommend_muted_tags_v1";
const PRIORITY_TAGS_KEY = "jm_recommend_priority_tags_v1";
const MAX_TRACKED_FAVORITES = 2000;
const MAX_RECOMMENDATIONS = 10;
const MAX_TAG_SAMPLES = 3;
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
type FavoriteMeta = { tags?: string[]; author?: string; updatedAt: number };
type FavoriteProfile = Record<string, FavoriteMeta>;
type FavoriteObservation = { aid: string | number; author?: unknown; tags?: readonly string[] };
type TagPreferences = Record<string, string[]>;
const INVALID_AUTHORS = new Set(["未知", "未知作者", "佚名", "无", "無", "-", "—", "unknown"]);

function normalizedTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tags = new Map<string, string>();
  for (const tag of value) {
    if (typeof tag !== "string") continue;
    const label = tag.normalize("NFKC").trim();
    const key = label.toLowerCase();
    if (key && !tags.has(key)) tags.set(key, label);
  }
  return [...tags.values()];
}

function splitAuthors(value: unknown): string[] {
  const names = new Map<string, string>();
  for (const entry of Array.isArray(value) ? value : [value]) {
    if (typeof entry !== "string") continue;
    for (const name of entry.split(/[、,，;；/／\n]+/)) {
      const key = normalizeAuthorKey(name);
      if (key && !INVALID_AUTHORS.has(key) && !names.has(key)) names.set(key, name.trim());
    }
  }
  return [...names.values()];
}

function readProfile(uid: string): FavoriteProfile {
  const profile = readJsonStorage<FavoriteProfile>(PROFILE_PREFIX + uid);
  return profile && typeof profile === "object" && !Array.isArray(profile) ? profile : {};
}

const preferenceListeners = new Set<() => void>();

function notifyPreferences(): void {
  preferenceListeners.forEach((fn) => fn());
}

export function subscribeRecommendPreferences(fn: () => void): () => void {
  preferenceListeners.add(fn);
  return () => { preferenceListeners.delete(fn); };
}

function parseTagPreferences(raw: unknown): TagPreferences | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const result: TagPreferences = Object.create(null);
  for (const [uid, value] of Object.entries(raw)) {
    const tags = normalizedTags(value);
    if (uid.trim() && tags?.length) result[uid] = tags;
  }
  return result;
}

function readTagPreferences(key: string): TagPreferences {
  return parseTagPreferences(readJsonStorage<unknown>(key)) ?? Object.create(null);
}

export function exportMutedRecommendTagsBackup(): TagPreferences {
  return readTagPreferences(MUTED_TAGS_KEY);
}

export function getMutedRecommendTags(uid: string): string[] {
  return exportMutedRecommendTagsBackup()[uid] ?? [];
}

export function exportPriorityRecommendTagsBackup(): TagPreferences {
  return readTagPreferences(PRIORITY_TAGS_KEY);
}

export function getPriorityRecommendTags(uid: string): string[] {
  const muted = new Set(getMutedRecommendTags(uid).map(normalizeAuthorKey));
  return (exportPriorityRecommendTagsBackup()[uid] ?? []).filter((tag) => !muted.has(normalizeAuthorKey(tag)));
}

function saveTagPreferences(
  uids: string[],
  muted?: TagPreferences,
  priority?: TagPreferences,
): boolean {
  const previousMuted = muted && priority ? readStorage(MUTED_TAGS_KEY) : null;
  if (muted && !writeJsonStorage(MUTED_TAGS_KEY, muted)) return false;
  if (priority && !writeJsonStorage(PRIORITY_TAGS_KEY, priority)) {
    if (muted) {
      if (previousMuted === null) removeStorage(MUTED_TAGS_KEY);
      else writeStorage(MUTED_TAGS_KEY, previousMuted);
    }
    return false;
  }
  uids.forEach(invalidateRecommendCache);
  notifyPreferences();
  return true;
}

function removeTags(store: TagPreferences, uid: string, keys: ReadonlySet<string>): boolean {
  const current = store[uid] ?? [];
  const remaining = current.filter((tag) => !keys.has(normalizeAuthorKey(tag)));
  if (remaining.length === current.length) return false;
  if (remaining.length) store[uid] = remaining;
  else delete store[uid];
  return true;
}

function mergeTagPreferences(incoming: TagPreferences, preferPriority: boolean, incomingFirst = false): boolean {
  const muted = exportMutedRecommendTagsBackup();
  const priority = exportPriorityRecommendTagsBackup();
  const target = preferPriority ? priority : muted;
  const opposite = preferPriority ? muted : priority;
  const changedUids: string[] = [];
  let targetChanged = false;
  let oppositeChanged = false;
  for (const [uid, tags] of Object.entries(incoming)) {
    const current = target[uid] ?? [];
    const next = normalizedTags(incomingFirst ? [...tags, ...current] : [...current, ...tags]) ?? [];
    const changed = next.length !== current.length || next.some((tag, index) => tag !== current[index]);
    const removed = removeTags(opposite, uid, new Set(tags.map(normalizeAuthorKey)));
    if (changed) target[uid] = next;
    if (changed || removed) changedUids.push(uid);
    targetChanged ||= changed;
    oppositeChanged ||= removed;
  }
  return !changedUids.length || saveTagPreferences(
    changedUids,
    (preferPriority ? oppositeChanged : targetChanged) ? muted : undefined,
    (preferPriority ? targetChanged : oppositeChanged) ? priority : undefined,
  );
}

export function muteRecommendTag(uid: string, tag: string): boolean {
  const key = normalizeAuthorKey(tag);
  if (!key || getMutedRecommendTags(uid).some((entry) => normalizeAuthorKey(entry) === key)) return false;
  return mergeTagPreferences({ [uid]: [tag] }, false);
}

export function unmuteRecommendTag(uid: string, tag: string): boolean {
  const store = exportMutedRecommendTagsBackup();
  return removeTags(store, uid, new Set([normalizeAuthorKey(tag)])) && saveTagPreferences([uid], store);
}

export function addPriorityRecommendTag(uid: string, tag: string): boolean {
  const key = normalizeAuthorKey(tag);
  if (!key || getPriorityRecommendTags(uid).some((entry) => normalizeAuthorKey(entry) === key)) return false;
  return mergeTagPreferences({ [uid]: [tag] }, true);
}

export function movePriorityRecommendTagFirst(uid: string, tag: string): boolean {
  const store = exportPriorityRecommendTagsBackup();
  const current = store[uid] ?? [];
  const key = normalizeAuthorKey(tag);
  const index = current.findIndex((entry) => normalizeAuthorKey(entry) === key);
  if (index <= 0) return false;
  store[uid] = [current[index], ...current.slice(0, index), ...current.slice(index + 1)];
  return saveTagPreferences([uid], undefined, store);
}

export function removePriorityRecommendTag(uid: string, tag: string): boolean {
  const store = exportPriorityRecommendTagsBackup();
  return removeTags(store, uid, new Set([normalizeAuthorKey(tag)])) && saveTagPreferences([uid], undefined, store);
}

export function importMutedRecommendTagsBackup(raw: unknown): boolean {
  const incoming = parseTagPreferences(raw);
  return incoming !== null && mergeTagPreferences(incoming, false);
}

export function importPriorityRecommendTagsBackup(raw: unknown): boolean {
  const incoming = parseTagPreferences(raw);
  return incoming !== null && mergeTagPreferences(incoming, true, true);
}

function mergeFavoriteMeta(uid: string, items: FavoriteObservation[]): void {
  const profile = readProfile(uid);
  const updated = new Set<string>();
  for (const { aid, author, tags } of items) {
    const id = String(aid).trim();
    if (!/^\d+$/.test(id) || isKnownFavorite(uid, [id]) === false) continue;
    const previous = profile[id];
    const nextAuthor = splitAuthors([previous?.author, ...splitAuthors(author)]).join("、") || undefined;
    const nextTags = tags === undefined ? previous?.tags : normalizedTags(tags);
    if (previous && previous.author === nextAuthor &&
      (nextTags === previous.tags || JSON.stringify(nextTags) === JSON.stringify(previous.tags))) continue;
    profile[id] = { author: nextAuthor, tags: nextTags, updatedAt: Date.now() };
    updated.add(id);
  }
  if (!updated.size) return;
  const entries = Object.entries(profile);
  const bounded = entries.length > MAX_TRACKED_FAVORITES
    ? Object.fromEntries(entries.sort(([idA, a], [idB, b]) =>
      b.updatedAt - a.updatedAt || Number(updated.has(idB)) - Number(updated.has(idA)),
    ).slice(0, MAX_TRACKED_FAVORITES))
    : profile;
  if (writeJsonStorage(PROFILE_PREFIX + uid, bounded)) notifyPreferences();
}

export function recordFavoriteAlbumMeta(uid: string, items: FavoriteObservation[]): void {
  mergeFavoriteMeta(uid, items);
}

export function removeFavoriteAlbumMeta(uid: string, aid: string | number): void {
  const profile = readProfile(uid);
  const key = String(aid).trim();
  if (Object.prototype.hasOwnProperty.call(profile, key)) {
    delete profile[key];
    if (writeJsonStorage(PROFILE_PREFIX + uid, profile)) notifyPreferences();
  }
  invalidateRecommendCache(uid);
}

function readTagsCache(): Record<string, TagEntry> {
  const cache = readJsonStorage<Record<string, TagEntry>>(TAGS_KEY);
  return cache && typeof cache === "object" && !Array.isArray(cache) ? cache : {};
}

function isFresh(entry: TagEntry | undefined, now: number): entry is TagEntry {
  return Boolean(entry && now - entry.savedAt < TAGS_TTL && Array.isArray(entry.tags));
}

function writeAlbumTagsCache(key: string, tags: string[]): void {
  const now = Date.now();
  const entries = Object.entries(readTagsCache())
    .filter(([id, entry]) => id !== key && isFresh(entry, now))
    .sort(([, a], [, b]) => b.savedAt - a.savedAt);
  writeJsonStorage(TAGS_KEY, Object.fromEntries([
    [key, { tags, savedAt: now }],
    ...entries.slice(0, 199),
  ]));
}

export function saveAlbumTagsCache(aid: string | number, tags: readonly string[], uid?: string): void {
  const key = String(aid).trim();
  if (!/^\d+$/.test(key)) return;
  const normalized = normalizedTags(tags) ?? [];
  writeAlbumTagsCache(key, normalized);
  const session = uid === undefined ? loadSession() : null;
  const accountUid = uid ?? (isAccountSession(session) ? String(session.user.uid).trim() : undefined);
  // A shared detail cache can enrich this favorite in several accounts.
  const accounts = new Set<string>();
  if (accountUid && isKnownFavorite(accountUid, [key]) === true) accounts.add(accountUid);
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const storageKey = localStorage.key(index);
      if (!storageKey?.startsWith(PROFILE_PREFIX)) continue;
      const owner = storageKey.slice(PROFILE_PREFIX.length);
      if (Object.prototype.hasOwnProperty.call(readProfile(owner), key)) accounts.add(owner);
    }
  } catch {
    // Storage may be disabled.
  }
  for (const owner of accounts) recordFavoriteAlbumMeta(owner, [{ aid: key, tags: normalized }]);
}

export function getAlbumTagsCache(aid: string | number): string[] | null {
  const entry = readTagsCache()[String(aid).trim()];
  return isFresh(entry, Date.now()) ? normalizedTags(entry.tags) ?? [] : null;
}

const search = createSearchAdapter();
let albumQueue: Promise<void> = Promise.resolve();
const pendingByUid = new Map<string, {
  force: boolean;
  forceFavoritesRefresh: boolean;
  controller: AbortController;
  promise: Promise<RecommendationResult>;
}>();

export function clearFavoriteRecommendationProfile(uid: string): void {
  pendingByUid.get(uid)?.controller.abort();
  pendingByUid.delete(uid);
  void mutate(["home-recommend", uid], undefined, { revalidate: false });
}

export function invalidateRecommendCache(uid: string): void {
  removeStorage(RECOMMEND_PREFIX + ":" + uid);
  clearFavoriteRecommendationProfile(uid);
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    const preferencesChanged = event.key === MUTED_TAGS_KEY || event.key === PRIORITY_TAGS_KEY;
    if (event.key === null || preferencesChanged || event.key === TAGS_KEY ||
      event.key.startsWith(PROFILE_PREFIX)) notifyPreferences();
    if (preferencesChanged || event.key === null) {
      const readPreferenceEvent = (value: string | null) => {
        try { return parseTagPreferences(value === null ? {} : JSON.parse(value)); }
        catch { return null; }
      };
      const before = readPreferenceEvent(event.oldValue);
      const after = readPreferenceEvent(event.newValue);
      const accounts = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
      if (event.key === null) pendingByUid.forEach((_, uid) => accounts.add(uid));
      for (const uid of accounts) {
        if (event.key === null || JSON.stringify(before?.[uid]) !== JSON.stringify(after?.[uid])) {
          clearFavoriteRecommendationProfile(uid);
        }
      }
    }
    if (event.key?.startsWith(RECOMMEND_PREFIX + ":") && event.newValue === null) {
      clearFavoriteRecommendationProfile(event.key.slice(RECOMMEND_PREFIX.length + 1));
    }
  });
  subscribeFollowedAuthors((uid, membershipChanged) => {
    if (uid && membershipChanged) invalidateRecommendCache(uid);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function fillMissingTags(uid: string, aids: string[], cookies: Session["cookies"], signal: AbortSignal): Promise<void> {
  const task = albumQueue.then(async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    for (let index = 0; index < aids.length; index += 2) {
      if (index > 0) await sleep(TAG_BATCH_DELAY_MS);
      signal.throwIfAborted();
      await Promise.allSettled(aids.slice(index, index + 2).map(async (aid) => {
        const album = await invoke<{ tags?: unknown }>("api_album", { id: aid, cookies });
        signal.throwIfAborted();
        const tags = normalizedTags(album?.tags) ?? [];
        writeAlbumTagsCache(aid, tags);
        if (Object.prototype.hasOwnProperty.call(readProfile(uid), aid)) mergeFavoriteMeta(uid, [{ aid, tags }]);
      }));
    }
  });
  albumQueue = task.catch(() => {});
  return task;
}

function favoriteTagData(uid: string, favoriteAids: ReadonlySet<string>, persist = false): Map<string, string[]> {
  const profile = readProfile(uid);
  const cache = readTagsCache();
  const now = Date.now();
  const tagsByAid = new Map<string, string[]>();
  const cachedObservations: FavoriteObservation[] = [];
  for (const aid of favoriteAids) {
    const entry = cache[aid];
    const cached = isFresh(entry, now) ? normalizedTags(entry.tags) : undefined;
    const stored = normalizedTags(profile[aid]?.tags);
    const tags = stored ?? cached;
    if (tags) tagsByAid.set(aid, tags);
    if (persist && !stored && cached) cachedObservations.push({ aid, tags: cached });
  }
  if (cachedObservations.length) mergeFavoriteMeta(uid, cachedObservations);
  return tagsByAid;
}

function rankTags(tagsByAid: ReadonlyMap<string, string[]>): WeightedTag[] {
  const counts = new Map<string, WeightedTag>();
  for (const tags of tagsByAid.values()) {
    for (const tag of tags) {
      const key = normalizeAuthorKey(tag);
      if (STOP_TAGS.has(key)) continue;
      const entry = counts.get(key);
      counts.set(key, { tag: entry?.tag ?? tag, weight: (entry?.weight ?? 0) + 1 });
    }
  }
  return [...counts.values()].sort((a, b) => b.weight - a.weight || a.tag.localeCompare(b.tag));
}

function preferredTags(tagsByAid: ReadonlyMap<string, string[]>, muted: ReadonlySet<string>, priorityTags: string[]): WeightedTag[] {
  const priority = new Set(priorityTags.map(normalizeAuthorKey));
  const ordinary = rankTags(tagsByAid).filter(({ tag }) => {
    const key = normalizeAuthorKey(tag);
    return !muted.has(key) && !priority.has(key);
  }).slice(0, 10);
  const baseWeight = Math.max(1, ordinary[0]?.weight ?? 0) * 8;
  return [
    ...priorityTags.map((tag, index) => ({
      tag,
      weight: baseWeight * (1 + (priorityTags.length - index) / priorityTags.length),
    })),
    ...ordinary,
  ];
}

export function getRecommendTagProfileSummary(uid: string): {
  topTags: Array<WeightedTag & { muted: boolean; priority: boolean }>;
  priorityTags: string[];
  mutedTags: string[];
  totalTrackedFavorites: number;
  taggedFavorites: number;
} {
  const aids = new Set(Object.keys(readProfile(uid)));
  const tagsByAid = favoriteTagData(uid, aids);
  const mutedTags = getMutedRecommendTags(uid);
  const muted = new Set(mutedTags.map(normalizeAuthorKey));
  const priorityTags = getPriorityRecommendTags(uid);
  const priority = new Set(priorityTags.map(normalizeAuthorKey));
  const ranked = rankTags(tagsByAid);
  const counts = new Map(ranked.map(({ tag, weight }) => [normalizeAuthorKey(tag), weight]));
  return {
    topTags: [
      ...priorityTags.map((tag) => ({ tag, weight: counts.get(normalizeAuthorKey(tag)) ?? 0, muted: false, priority: true })),
      ...ranked.filter(({ tag }) => !priority.has(normalizeAuthorKey(tag))).slice(0, 30)
        .map((entry) => ({ ...entry, muted: muted.has(normalizeAuthorKey(entry.tag)), priority: false })),
    ],
    priorityTags,
    mutedTags,
    totalTrackedFavorites: aids.size,
    taggedFavorites: [...tagsByAid.values()].filter((tags) => tags.length).length,
  };
}

function favoriteAuthors(uid: string, favoriteAids: ReadonlySet<string>): Array<{ name: string; weight: number }> {
  const followed = new Set(getFollowedAuthors(uid).map(({ name }) => normalizeAuthorKey(name)));
  const profile = readProfile(uid);
  const counts = new Map<string, { name: string; weight: number }>();
  for (const aid of favoriteAids) {
    for (const name of splitAuthors(profile[aid]?.author)) {
      const key = normalizeAuthorKey(name);
      if (followed.has(key)) continue;
      const previous = counts.get(key);
      counts.set(key, { name: previous?.name ?? name, weight: (previous?.weight ?? 0) + 1 });
    }
  }
  return [...counts.values()];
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

async function recall(
  session: Session,
  uid: string,
  previousAids: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<RecommendationResult> {
  const { cookies } = session;
  const { invoke } = await import("@tauri-apps/api/core");
  const latest = await invoke<{ list?: Array<{ id?: string | number; aid?: string | number; author?: unknown; author_name?: unknown }> }>(
    "api_favorites", { page: "1", sort: "mr", folderId: "0", cookies },
  );
  signal.throwIfAborted();
  const observations = (Array.isArray(latest?.list) ? latest.list : []).flatMap((item) => {
    const aid = String(item?.id ?? item?.aid ?? "").trim();
    return /^\d+$/.test(aid) ? [{ aid, author: item.author ?? item.author_name }] : [];
  });
  recordFavoriteIds(uid, observations.map(({ aid }) => aid));
  mergeFavoriteMeta(uid, observations);
  const favoriteAids = applyFavoriteOverrides(uid, new Set(Object.keys(readProfile(uid))));
  for (const { aid } of observations) {
    if (isKnownFavorite(uid, [aid]) !== false) favoriteAids.add(aid);
  }
  const priorityTags = getPriorityRecommendTags(uid);
  if (!favoriteAids.size && !priorityTags.length) return { items: [], status: "no_favorites" };

  let tagsByAid = favoriteTagData(uid, favoriteAids, true);
  const missing = [...favoriteAids].filter((aid) => !tagsByAid.has(aid));
  // Sample without replacement so a repeatedly failing album cannot block later favorites.
  const sample = Array.from({ length: Math.min(MAX_TAG_SAMPLES, missing.length) }, () =>
    missing.splice(Math.floor(Math.random() * missing.length), 1)[0]);
  if (sample.length) {
    await fillMissingTags(uid, sample, cookies, signal);
    signal.throwIfAborted();
    tagsByAid = favoriteTagData(uid, favoriteAids, true);
  }

  const muted = new Set(getMutedRecommendTags(uid).map(normalizeAuthorKey));
  const tags = preferredTags(tagsByAid, muted, priorityTags);
  const authors = favoriteAuthors(uid, favoriteAids);
  const tagPool = [...tags];
  const queries: string[] = [];
  for (let lane = 0; tags.length && lane < (authors.length ? 2 : 3); lane += 1) {
    if (!tagPool.length) tagPool.push(...tags);
    queries.push(tagPool.splice(weightedIndex(tagPool), 1)[0].tag);
  }
  if (authors.length) queries.push(authors[weightedIndex(authors)].name);
  const results = await Promise.allSettled(queries.map(async (query) => {
    const { sort } = RECALL_SORTS[weightedIndex(RECALL_SORTS)];
    const page = 1 + Math.floor(Math.random() * 5);
    const result = await search.fetchPage({ query, sort, page, cookies });
    signal.throwIfAborted();
    if (result.list.length || page === 1) return result.list;
    return (await search.fetchPage({ query, sort, page: 1, cookies })).list;
  }));

  const candidates: unknown[][] = [];
  let firstFailure: PromiseRejectedResult | undefined;
  let authFailure: PromiseRejectedResult | undefined;
  const excludedFavorites = applyFavoriteOverrides(uid, favoriteAids);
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

  const cache = muted.size ? readTagsCache() : {};
  const eligible = candidates.flat().filter((item) => {
    if (!muted.size) return true;
    const cached = cache[search.itemId(item)];
    const tags = normalizedTags((item as { tags?: unknown } | null)?.tags) ??
      (isFresh(cached, Date.now()) ? normalizedTags(cached.tags) : undefined);
    return !tags?.some((tag) => muted.has(normalizeAuthorKey(tag)));
  });
  const items = collectRecommendations(eligible, uid, excludedFavorites, previousAids);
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
  const promise = recall(session, uid, previousAids, controller.signal).then((result) => {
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
