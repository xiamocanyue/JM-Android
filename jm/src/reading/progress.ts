import { invoke } from "@tauri-apps/api/core";
import { accountKey, readerUid, selectReader } from "./account";
import { readJsonStorage, writeJsonStorage } from "../utils/storage";

export type ReadProgress = {
  aid: string;
  source: "jm";
  updatedAt: number;
  title?: string;
  author?: string;
  coverUrl?: string;
  chapterId?: string;
  chapterSort?: string;
  chapterName?: string;
  pageIndex?: number;
};

const KEY = "jm_read_progress_v2";

function makeKey(source: ReadProgress["source"], aid: string): string {
  return `${source}:${aid}`;
}

function loadAll(): Record<string, ReadProgress> {
  const parsed = readJsonStorage<unknown>(accountKey(KEY));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return parsed as Record<string, ReadProgress>;
}

function saveAll(all: Record<string, ReadProgress>): boolean {
  return writeJsonStorage(accountKey(KEY), all);
}

export function getReadProgress(source: ReadProgress["source"], aid: string): ReadProgress | null {
  const all = loadAll();
  return all[makeKey(source, aid)] ?? null;
}

export function coalesceReadProgress(
  source: ReadProgress["source"],
  canonicalAid: string,
  aliases: string[],
  metadata: Pick<ReadProgress, "title" | "coverUrl">,
): { progress: ReadProgress | null; removedAids: string[] } {
  const all = loadAll();
  const keys = [
    ...new Set([canonicalAid, ...aliases].map((aid) => makeKey(source, aid.trim())).filter(Boolean)),
  ];
  const existing = keys
    .map((key) => all[key])
    .filter((entry): entry is ReadProgress => Boolean(entry))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
  if (!existing) return { progress: null, removedAids: [] };

  const canonicalKey = makeKey(source, canonicalAid);
  const normalized: ReadProgress = {
    ...existing,
    aid: canonicalAid,
    source,
    title: metadata.title || existing.title,
    coverUrl: metadata.coverUrl || existing.coverUrl,
  };
  const removedAids = keys.filter((key) => key !== canonicalKey && Boolean(all[key]));
  for (const key of removedAids) delete all[key];
  all[canonicalKey] = normalized;
  saveAll(all);
  return { progress: normalized, removedAids: removedAids.map(key => key.slice(source.length + 1)) };
}

export function getAllReadProgress(): ReadProgress[] {
  return Object.values(loadAll()).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

export function upsertReadProgress(entry: ReadProgress): boolean {
  const all = loadAll();
  const key = makeKey(entry.source, entry.aid);
  if (all[key]?.updatedAt > entry.updatedAt) return false;
  all[key] = entry;
  return saveAll(all);
}

export function clearReadProgress(aid: string): boolean {
  const all = loadAll();
  delete all[makeKey("jm", aid)];
  // Purge any row an older build left behind under the removed source, so the
  // detritus does not linger in the user's history forever.
  delete all[`eh:${aid}`];
  return saveAll(all);
}

export function clearReadProgressAliases(aids: string[]): boolean {
  const all = loadAll();
  for (const aid of new Set(aids.map((value) => value.trim()).filter(Boolean))) {
    delete all[makeKey("jm", aid)];
    delete all[`eh:${aid}`];
  }
  return saveAll(all);
}

export function indexProgress(rows: ReadProgress[]) {
  const index: Record<string, ReadProgress> = {};
  for (const row of rows) {
    if (!row?.aid || !Number.isFinite(row.updatedAt)) continue;
    const key = makeKey("jm", row.aid);
    if (!index[key] || row.updatedAt >= index[key].updatedAt) index[key] = { ...row, source: "jm" };
  }
  return index;
}

let syncVersion = 0;
const syncListeners = new Set<() => void>();
export function getProgressSyncVersion() { return syncVersion; }
export function subscribeProgressSync(listener: () => void) {
  syncListeners.add(listener);
  return () => { syncListeners.delete(listener); };
}

export async function initializeProgress(uid: string) {
  selectReader(uid);
  const rows = await invoke<ReadProgress[]>("api_read_progress_list", { uid });
  if (!Array.isArray(rows) || readerUid() !== uid) return;
  const local = Object.entries(loadAll())
    .filter(([key, row]) => key.startsWith("jm:") && row && typeof row === "object")
    .map(([key, row]) => ({ ...row, aid: row.aid || key.slice(3) }));
  const merged = indexProgress([...local, ...rows]);
  if (!saveAll(merged)) throw Error("阅读进度同步失败，请检查本地存储空间");
  syncVersion++;
  for (const notify of syncListeners) notify();
}

export async function replaceProgress(rows: ReadProgress[]) {
  const uid = readerUid();
  const index = indexProgress(rows);
  await invoke("api_read_progress_replace", { uid, entries: Object.values(index) });
  if (readerUid() === uid && !saveAll(index)) throw Error("无法更新本地进度");
}
