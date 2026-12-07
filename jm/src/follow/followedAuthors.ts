import { readJsonStorage, writeJsonStorage } from "../utils/storage";

export type FollowedAuthor = { name: string; cover?: string; addedAt: number; pinnedAt?: number };

const storageKey = "jm_followed_authors_v1";
type AuthorStore = Record<string, FollowedAuthor[]>;
const listeners = new Set<(uid?: string, membershipChanged?: boolean) => void>();

export function normalizeAuthorKey(name: string): string {
  return name.normalize("NFKC").trim().toLowerCase();
}

function readStore(): AuthorStore {
  return parseStore(readJsonStorage<unknown>(storageKey)) ?? {};
}

function parseStore(raw: unknown): AuthorStore | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const store: AuthorStore = Object.create(null);
  for (const [uid, entries] of Object.entries(raw)) {
    if (!uid.trim() || !Array.isArray(entries)) continue;
    const authors = new Map<string, FollowedAuthor>();
    for (const entry of entries) {
      if (typeof entry?.name !== "string" || !Number.isFinite(entry.addedAt) || entry.addedAt < 0) continue;
      const key = normalizeAuthorKey(entry.name);
      if (!key) continue;
      const cover = typeof entry.cover === "string" ? entry.cover.trim() || undefined : undefined;
      const pinnedAt = Number.isFinite(entry.pinnedAt) && entry.pinnedAt >= 0
        ? Math.min(entry.pinnedAt, Date.now()) : undefined;
      const previous = authors.get(key);
      authors.set(key, previous
        ? { ...previous, cover: previous.cover ?? cover, pinnedAt: previous.pinnedAt ?? pinnedAt }
        : { name: entry.name, addedAt: entry.addedAt, cover, pinnedAt });
    }
    if (authors.size) store[uid] = [...authors.values()];
  }
  return store;
}

function notify(uid?: string, membershipChanged?: boolean): void {
  listeners.forEach((fn) => fn(uid, membershipChanged));
}

function onStorage(event: StorageEvent): void {
  if (event.key === storageKey || event.key === null) notify();
}

export function subscribeFollowedAuthors(fn: (uid?: string, membershipChanged?: boolean) => void): () => void {
  if (!listeners.size) window.addEventListener("storage", onStorage);
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
    if (!listeners.size) window.removeEventListener("storage", onStorage);
  };
}

function change(uid: string, update: (authors: FollowedAuthor[]) => FollowedAuthor[] | null, membershipChanged = false): boolean {
  const store = readStore();
  const authors = update(Object.prototype.hasOwnProperty.call(store, uid) ? store[uid] : []);
  if (!authors) return false;
  if (!writeJsonStorage(storageKey, { ...store, [uid]: authors })) return false;
  notify(uid, membershipChanged);
  return true;
}

export function getFollowedAuthors(uid: string): FollowedAuthor[] {
  const store = readStore();
  const authors = Object.prototype.hasOwnProperty.call(store, uid) ? store[uid] : [];
  return authors.sort((a, b) => {
    if (a.pinnedAt !== undefined || b.pinnedAt !== undefined) return (b.pinnedAt ?? -1) - (a.pinnedAt ?? -1);
    return b.addedAt - a.addedAt;
  });
}

export function isAuthorFollowed(uid: string, name: string): boolean {
  const key = normalizeAuthorKey(name);
  return getFollowedAuthors(uid).some((author) => normalizeAuthorKey(author.name) === key);
}

export function followAuthor(uid: string, name: string, cover?: string): boolean {
  const key = normalizeAuthorKey(name);
  if (!key) return false;
  return change(uid, (authors) => authors.some((author) => normalizeAuthorKey(author.name) === key)
    ? null : [{ name, cover: cover?.trim() || undefined, addedAt: Date.now() }, ...authors], true);
}

export function unfollowAuthor(uid: string, name: string): boolean {
  const key = normalizeAuthorKey(name);
  return change(uid, (authors) => {
    const remaining = authors.filter((author) => normalizeAuthorKey(author.name) !== key);
    return remaining.length === authors.length ? null : remaining;
  }, true);
}

export function toggleFollowAuthor(uid: string, name: string, cover?: string): boolean {
  return isAuthorFollowed(uid, name) ? unfollowAuthor(uid, name) : followAuthor(uid, name, cover);
}

export function pinFollowedAuthor(uid: string, name: string): boolean {
  const key = normalizeAuthorKey(name);
  return change(uid, (authors) => {
    const index = authors.findIndex((author) => normalizeAuthorKey(author.name) === key);
    if (index === -1) return null;
    const [author] = authors.splice(index, 1);
    return [{ ...author, pinnedAt: Date.now() }, ...authors];
  });
}

export function updateFollowedAuthorCover(uid: string, name: string, cover: string): boolean {
  const key = normalizeAuthorKey(name);
  const next = cover.trim();
  if (!next) return false;
  return change(uid, (authors) => {
    const author = authors.find((entry) => normalizeAuthorKey(entry.name) === key);
    if (!author || author.cover) return null;
    author.cover = next;
    return authors;
  });
}

export function exportFollowedAuthorsBackup(): AuthorStore {
  return readStore();
}

export function importFollowedAuthorsBackup(raw: unknown): boolean {
  const incoming = parseStore(raw);
  if (!incoming) return false;
  const store: AuthorStore = Object.assign(Object.create(null), readStore());
  const changedAccounts: Array<{ uid: string; membershipChanged: boolean }> = [];
  for (const [uid, authors] of Object.entries(incoming)) {
    const local = new Map((store[uid] ?? []).map((author) => [normalizeAuthorKey(author.name), author]));
    let changed = false;
    let membershipChanged = false;
    for (const author of authors) {
      const key = normalizeAuthorKey(author.name);
      const existing = local.get(key);
      if (!existing) {
        local.set(key, author);
        changed = membershipChanged = true;
      } else {
        const cover = existing.cover ?? author.cover;
        const pinnedAt = existing.pinnedAt ?? author.pinnedAt;
        if (cover === existing.cover && pinnedAt === existing.pinnedAt) continue;
        local.set(key, { ...existing, cover, pinnedAt });
        changed = true;
      }
    }
    if (changed) {
      store[uid] = [...local.values()];
      changedAccounts.push({ uid, membershipChanged });
    }
  }
  if (!changedAccounts.length) return true;
  if (!writeJsonStorage(storageKey, store)) return false;
  changedAccounts.forEach(({ uid, membershipChanged }) => notify(uid, membershipChanged));
  return true;
}

export function authorAvatarPalette(name: string): { backgroundColor: string; color: string } {
  let hash = 0;
  for (const char of normalizeAuthorKey(name)) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
  const hue = hash % 360;
  return {
    backgroundColor: `color-mix(in srgb, rgb(var(--jm-zinc-100)), hsl(${hue} 32% 56%) 25%)`,
    color: `color-mix(in srgb, rgb(var(--jm-zinc-900)), hsl(${hue} 28% 48%) 25%)`,
  };
}
