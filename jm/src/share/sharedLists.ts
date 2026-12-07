import { readJsonStorage, writeJsonStorage } from "../utils/storage";

export type SharedAlbumItem = { aid: string; title?: string };
export type SharedBooklist = {
  id: string;
  name: string;
  albums: SharedAlbumItem[];
  pendingNames: string[];
  createdAt: number;
  updatedAt: number;
};

type BooklistContent = Pick<SharedBooklist, "name" | "albums" | "pendingNames">;

const storageKey = "jm_shared_lists_v1";
const listeners = new Set<() => void>();
const header = /^#?JM分享\|/;
const idToken = "(?:JM\\s*|#\\s*)?([0-9]+)";
const idSeparator = "[\\s,，、;；/／]+";
const allIds = new RegExp(`^${idToken}(?:${idSeparator}${idToken})*(?:${idSeparator})?$`, "i");
const leadingId = new RegExp(`^${idToken}(?=$|[\\s:：\\-–—])`, "i");
const lineNumber = /^(?:[-*•]\s+|[（(]\d{1,3}[）)]\s*|\d{1,3}(?:[、)）]\s*|[.．]\s*(?!\d)))/;

function cleanLine(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
}

function defaultName(): string {
  const today = new Date();
  return `分享书单 ${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
}

function rememberAlbum(albums: Map<string, SharedAlbumItem>, aid: string, title?: string): void {
  const previous = albums.get(aid);
  if (!previous || (!previous.title && title)) {
    albums.set(aid, title ? { aid, title } : { aid });
  }
}

export function formatShareText(name: string, items: readonly SharedAlbumItem[]): string {
  const shareName = cleanLine(name);
  const ids = items.map(({ aid }) => aid.trim()).filter((aid) => /^\d+$/.test(aid));
  return (shareName ? [`#JM分享|${shareName}`, ...ids] : ids).join("\n");
}

export function parseShareText(raw: string, customName?: string): BooklistContent {
  const lines = raw.split(/[\r\n\u2028\u2029]+/).map((line) => line.trim()).filter(Boolean);
  const headerName = header.test(lines[0] ?? "") ? lines.shift()!.replace(header, "").trim() : "";
  const albums = new Map<string, SharedAlbumItem>();
  const pendingNames = new Set<string>();
  for (const line of lines) {
    if (allIds.test(line)) {
      for (const [, aid] of line.matchAll(new RegExp(idToken, "gi"))) rememberAlbum(albums, aid);
      continue;
    }
    const match = leadingId.exec(line);
    if (match) {
      const title = line.slice(match[0].length).replace(/^[\s:：\-–—]+/, "");
      rememberAlbum(albums, match[1], title);
      continue;
    }
    const name = line.replace(lineNumber, "").trim();
    if (name) pendingNames.add(name);
  }
  return {
    name: cleanLine(customName ?? "") || headerName || defaultName(),
    albums: [...albums.values()],
    pendingNames: [...pendingNames],
  };
}

function normalizeContent(raw: Partial<BooklistContent>): BooklistContent {
  const albums = new Map<string, SharedAlbumItem>();
  for (const item of Array.isArray(raw.albums) ? raw.albums : []) {
    if (typeof item?.aid !== "string" || !/^\d+$/.test(item.aid.trim())) continue;
    rememberAlbum(albums, item.aid.trim(), typeof item.title === "string" ? cleanLine(item.title) : undefined);
  }
  const names = Array.isArray(raw.pendingNames) ? raw.pendingNames : [];
  return {
    name: (typeof raw.name === "string" && cleanLine(raw.name)) || defaultName(),
    albums: [...albums.values()],
    pendingNames: [...new Set(names.filter((name): name is string => typeof name === "string").map(cleanLine).filter(Boolean))],
  };
}

function parseBooklists(raw: unknown): SharedBooklist[] | null {
  if (!Array.isArray(raw)) return null;
  const lists = new Map<string, SharedBooklist>();
  for (const entry of raw) {
    if (typeof entry?.id !== "string" || !entry.id.trim() ||
        !Number.isFinite(entry.createdAt) || !Number.isFinite(entry.updatedAt) ||
        !Array.isArray(entry.albums) || !Array.isArray(entry.pendingNames)) continue;
    const id = entry.id.trim();
    const previous = lists.get(id);
    if (!previous || previous.updatedAt < entry.updatedAt) {
      lists.set(id, { ...normalizeContent(entry), id, createdAt: entry.createdAt, updatedAt: entry.updatedAt });
    }
  }
  return [...lists.values()];
}

export function getSharedBooklists(): SharedBooklist[] {
  return parseBooklists(readJsonStorage<unknown>(storageKey)) ?? [];
}

function notify(): void {
  listeners.forEach((fn) => fn());
}

function onStorage(event: StorageEvent): void {
  if (event.key === storageKey || event.key === null) notify();
}

export function subscribeSharedBooklists(fn: () => void): () => void {
  if (!listeners.size) window.addEventListener("storage", onStorage);
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
    if (!listeners.size) window.removeEventListener("storage", onStorage);
  };
}

function save(lists: SharedBooklist[]): boolean {
  if (!writeJsonStorage(storageKey, lists)) return false;
  notify();
  return true;
}

export function addSharedBooklist(content: BooklistContent): SharedBooklist | null {
  const normalized = normalizeContent(content);
  if (!normalized.albums.length && !normalized.pendingNames.length) return null;
  const now = Date.now();
  const id = globalThis.crypto?.randomUUID?.() ?? `${now}-${Math.random().toString(36).slice(2)}`;
  const list = { ...normalized, id, createdAt: now, updatedAt: now };
  return save([...getSharedBooklists(), list]) ? list : null;
}

function editBooklist(id: string, update: (list: SharedBooklist) => Partial<BooklistContent> | null): boolean {
  const lists = getSharedBooklists();
  const index = lists.findIndex((list) => list.id === id);
  if (index === -1) return false;
  const list = lists[index];
  const change = update(list);
  if (!change) return false;
  lists[index] = { ...list, ...change, updatedAt: Math.max(Date.now(), list.updatedAt + 1) };
  return save(lists);
}

export function renameSharedBooklist(id: string, name: string): boolean {
  const next = cleanLine(name);
  return Boolean(next) && editBooklist(id, () => ({ name: next }));
}

export function deleteSharedBooklist(id: string): boolean {
  const lists = getSharedBooklists();
  const remaining = lists.filter((list) => list.id !== id);
  return remaining.length !== lists.length && save(remaining);
}

export function removeSharedAlbum(listId: string, aid: string): boolean {
  return editBooklist(listId, ({ albums }) => {
    const remaining = albums.filter((album) => album.aid !== aid);
    return remaining.length !== albums.length ? { albums: remaining } : null;
  });
}

export function removeSharedPendingName(listId: string, name: string): boolean {
  return editBooklist(listId, ({ pendingNames }) => {
    const remaining = pendingNames.filter((entry) => entry !== name);
    return remaining.length !== pendingNames.length ? { pendingNames: remaining } : null;
  });
}

export function updateSharedAlbumTitle(aid: string, title: string): boolean {
  const next = cleanLine(title);
  if (!next) return false;
  let changed = false;
  const lists = getSharedBooklists().map((list) => {
    if (!list.albums.some((album) => album.aid === aid && !album.title)) return list;
    changed = true;
    return {
      ...list,
      updatedAt: Math.max(Date.now(), list.updatedAt + 1),
      albums: list.albums.map((album) => album.aid === aid && !album.title ? { ...album, title: next } : album),
    };
  });
  return changed && save(lists);
}

export function exportSharedBooklistsBackup(): SharedBooklist[] {
  return getSharedBooklists();
}

export function importSharedBooklistsBackup(raw: unknown): boolean {
  const incoming = parseBooklists(raw);
  if (!incoming) return false;
  const local = new Map(getSharedBooklists().map((list) => [list.id, list]));
  let changed = false;
  for (const list of incoming) {
    const existing = local.get(list.id);
    if (!existing || existing.updatedAt < list.updatedAt) {
      local.set(list.id, list);
      changed = true;
    }
  }
  return !changed || save([...local.values()]);
}
