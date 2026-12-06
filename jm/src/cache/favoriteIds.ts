type FavoriteEntry = { favorited: boolean; changedAt?: number };

const storagePrefix = "jm_favorite_ids_v1:";
const entriesByUid = new Map<string, Map<string, FavoriteEntry>>();
const listenersByUid = new Map<string, Set<() => void>>();

function entriesFor(uid: string): Map<string, FavoriteEntry> {
  const existing = entriesByUid.get(uid);
  if (existing) return existing;

  let entries = new Map<string, FavoriteEntry>();
  try {
    const saved = sessionStorage.getItem(storagePrefix + uid);
    if (saved) entries = new Map(JSON.parse(saved));
  } catch {
    // Keep the store usable when browser storage is unavailable.
  }
  for (const entry of entries.values()) lastChange = Math.max(lastChange, entry.changedAt ?? 0);
  entriesByUid.set(uid, entries);
  return entries;
}

function notify(uid: string): void {
  listenersByUid.get(uid)?.forEach((listener) => listener());
}

function save(uid: string, entries: Map<string, FavoriteEntry>): void {
  try {
    sessionStorage.setItem(storagePrefix + uid, JSON.stringify([...entries]));
  } catch {
    // The in-memory copy is already up to date.
  }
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

export function recordFavoriteIds(uid: string, aids: Iterable<string>): void {
  const entries = entriesFor(uid);
  let changed = false;
  for (const value of aids) {
    const aid = value.trim();
    if (!aid || entries.has(aid)) continue;
    entries.set(aid, { favorited: true });
    changed = true;
  }
  if (changed) save(uid, entries);
}

let lastChange = 0;

export function setFavoriteId(uid: string, aid: string, favorited: boolean, aliases: readonly string[] = []): void {
  const entries = entriesFor(uid);
  const ids = [aid, ...aliases].map((id) => id.trim()).filter(Boolean);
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
    const entry = entries.get(aid.trim());
    if (entry?.changedAt !== undefined && entry.changedAt > changedAt) {
      changedAt = entry.changedAt;
      favorited = entry.favorited;
    }
  }
  return favorited;
}

export function isKnownFavorite(uid: string, aids: readonly string[]): boolean | null {
  const entries = entriesFor(uid);
  return getFavoriteOverride(uid, aids) ?? (aids.some((aid) => entries.get(aid.trim())?.favorited) ? true : null);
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
  try {
    if (uid !== undefined) {
      sessionStorage.removeItem(storagePrefix + uid);
    } else {
      for (const key of Object.keys(sessionStorage)) {
        if (key.startsWith(storagePrefix)) sessionStorage.removeItem(key);
      }
    }
  } catch {
    // The in-memory entries can still be cleared.
  }
  for (const id of uids) entriesByUid.delete(id);
  for (const id of uids) notify(id);
}

export function parseFavoriteFlag(value: unknown): boolean | null {
  if (value === true || value === 1 || value === "1" || value === "true") return true;
  if (value === false || value === 0 || value === "0" || value === "false") return false;
  return null;
}
