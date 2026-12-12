type FavoriteEntry = { favorited: boolean; changedAt?: number };

const storagePrefix = "jm_favorite_ids_v1:";
const maxEntriesPerUid = 2500;
const entriesByUid = new Map<string, Map<string, FavoriteEntry>>();
const listenersByUid = new Map<string, Set<() => void>>();
let lastChange = 0;

export function normalizeFavoriteAid(value: string): string {
  return typeof value === "string" && /^[1-9]\d*$/.test(value) ? value : "";
}

function readEntries(saved: string | null): { entries: Map<string, FavoriteEntry>; dirty: boolean } {
  const entries = new Map<string, FavoriteEntry>();
  let dirty = false;
  if (saved === null) return { entries, dirty };
  try {
    const parsed: unknown = JSON.parse(saved);
    if (!Array.isArray(parsed)) return { entries, dirty };
    for (const pair of parsed) {
      if (!Array.isArray(pair)) continue;
      const [key, entry] = pair;
      const aid = normalizeFavoriteAid(key);
      if (!aid) {
        dirty = true;
        continue;
      }
      if (typeof entry?.favorited !== "boolean") continue;
      const changedAt = Number.isFinite(entry.changedAt) ? entry.changedAt as number : undefined;
      if (changedAt !== undefined) lastChange = Math.max(lastChange, changedAt);
      entries.set(aid, { favorited: entry.favorited, changedAt });
    }
  } catch {
    // Ignore a corrupt cache.
  }
  return { entries, dirty };
}

function trimEntries(entries: Map<string, FavoriteEntry>): void {
  for (const [aid, entry] of entries) {
    if (entries.size <= maxEntriesPerUid) return;
    if (entry.changedAt === undefined) entries.delete(aid);
  }
  if (entries.size <= maxEntriesPerUid) return;
  const oldestFirst = [...entries].sort(([, a], [, b]) => (a.changedAt ?? 0) - (b.changedAt ?? 0));
  for (const [aid] of oldestFirst.slice(0, entries.size - maxEntriesPerUid)) entries.delete(aid);
}

function persist(uid: string, entries: Map<string, FavoriteEntry>): boolean {
  try {
    localStorage.setItem(storagePrefix + uid, JSON.stringify([...entries]));
    return true;
  } catch {
    // The in-memory copy is already up to date.
    return false;
  }
}

function entriesFor(uid: string): Map<string, FavoriteEntry> {
  const existing = entriesByUid.get(uid);
  if (existing) return existing;

  const key = storagePrefix + uid;
  let saved: string | null = null;
  let legacy: string | null = null;
  try {
    saved = localStorage.getItem(key);
  } catch {
    // A readable session cache can still seed the in-memory store.
  }
  if (saved === null) {
    try {
      legacy = sessionStorage.getItem(key);
    } catch {
      // Both browser stores can be unavailable.
    }
  }
  const { entries, dirty } = readEntries(saved ?? legacy);
  const oversized = entries.size > maxEntriesPerUid;
  trimEntries(entries);
  entriesByUid.set(uid, entries);
  if (legacy !== null) {
    try {
      if (persist(uid, entries)) sessionStorage.removeItem(key);
      else if (dirty || oversized) sessionStorage.setItem(key, JSON.stringify([...entries]));
    } catch {
      // The in-memory copy is already clean.
    }
  } else if (dirty || oversized) {
    persist(uid, entries);
  }
  return entries;
}

function notify(uid: string): void {
  listenersByUid.get(uid)?.forEach((listener) => listener());
}

function save(uid: string, entries: Map<string, FavoriteEntry>): void {
  trimEntries(entries);
  persist(uid, entries);
  notify(uid);
}

export function subscribeFavoriteIds(uid: string, listener: () => void): () => void {
  const listeners = listenersByUid.get(uid) ?? new Set();
  listenersByUid.set(uid, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) listenersByUid.delete(uid);
  };
}

export function favoriteRequestStamp(uid: string) {
  entriesFor(uid);
  return lastChange;
}

export function reconcileFavorite(uid: string, aids: Iterable<string>, value: boolean, stamp: number) {
  const entries = entriesFor(uid);
  const ids = [...new Set([...aids].map(normalizeFavoriteAid).filter(Boolean))];
  if (ids.some(id => (entries.get(id)?.changedAt ?? 0) > stamp)) return;
  for (const aid of ids) entries.set(aid, { favorited: value });
  save(uid, entries);
}

export function recordFavoriteIds(uid: string, aids: Iterable<string>, stamp?: number): void {
  const entries = entriesFor(uid);
  let changed = false;
  for (const value of aids) {
    const aid = normalizeFavoriteAid(value);
    if (!aid || (entries.get(aid)?.changedAt ?? -1) > (stamp ?? -1)) continue;
    // Reinsert learned IDs in observation order so trimming removes the oldest.
    entries.delete(aid);
    entries.set(aid, { favorited: true });
    changed = true;
  }
  if (changed) save(uid, entries);
}

export function setFavoriteId(uid: string, aid: string, favorited: boolean, aliases: readonly string[] = []): void {
  const entries = entriesFor(uid);
  const ids = [aid, ...aliases].map(normalizeFavoriteAid).filter(Boolean);
  if (!ids.length) return;
  lastChange = Math.max(Date.now(), lastChange + 1);
  for (const id of ids) entries.set(id, { favorited, changedAt: lastChange });
  save(uid, entries);
}

export function getFavoriteOverride(uid: string, aids: readonly string[]): boolean | null {
  const entries = entriesFor(uid);
  let changedAt = -Infinity;
  let favorited: boolean | null = null;
  for (const aid of aids) {
    const entry = entries.get(normalizeFavoriteAid(aid));
    if (entry?.changedAt !== undefined && entry.changedAt > changedAt) {
      changedAt = entry.changedAt;
      favorited = entry.favorited;
    }
  }
  return favorited;
}

export function isKnownFavorite(uid: string, aids: readonly string[]): boolean | null {
  const entries = entriesFor(uid);
  return getFavoriteOverride(uid, aids) ?? (aids.some((aid) => entries.get(normalizeFavoriteAid(aid))?.favorited) ? true : null);
}

export function applyFavoriteOverrides(uid: string, aids: ReadonlySet<string>): Set<string> {
  const result = new Set(aids);
  for (const [aid, entry] of entriesFor(uid)) {
    if (entry.changedAt === undefined) continue;
    if (entry.favorited) result.add(aid);
    else result.delete(aid);
  }
  return result;
}

export function clearFavoriteIds(uid?: string): void {
  const uids = uid === undefined ? [...entriesByUid.keys()] : [uid];
  for (const getStorage of [() => localStorage, () => sessionStorage]) {
    try {
      const storage = getStorage();
      if (uid !== undefined) {
        storage.removeItem(storagePrefix + uid);
      } else {
        for (const key of Object.keys(storage)) {
          if (key.startsWith(storagePrefix)) storage.removeItem(key);
        }
      }
    } catch {
      // Clear the other storage and the in-memory entries if possible.
    }
  }
  for (const id of uids) entriesByUid.delete(id);
  for (const id of uids) notify(id);
}

export function parseFavoriteFlag(value: unknown): boolean | null {
  if (value === true || value === 1 || value === "1" || value === "true") return true;
  if (value === false || value === 0 || value === "0" || value === "false") return false;
  return null;
}
