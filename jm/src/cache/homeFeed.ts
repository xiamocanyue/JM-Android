import { BATCH_SIZE, type AlbumFeedSnapshot } from "../hooks/useAlbumFeed";
import { readJsonStorage, removeStorage, writeStorage } from "../utils/storage";
import { validAlbum } from "../sources/albumGuard";

export const feedSnapshots = new Map<string, { feed: AlbumFeedSnapshot; scrollY: number }>();
const prefix = "jm_home_feed_v1:";
const maxAge = 7 * 86400000;
const maxEntries = 8;
type Snapshot = { savedAt: number; feed: AlbumFeedSnapshot };

// Persist a complete first batch, including the server cursor. Never truncate a page
// and then resume after it, since that would permanently skip some titles.
export function loadHomeFeed(key: string): AlbumFeedSnapshot | undefined {
  const stored = readJsonStorage<Snapshot>(prefix + key);
  const feed = stored?.feed;
  if (!stored || !feed || !Number.isFinite(stored.savedAt) ||
      Date.now() - stored.savedAt > maxAge || !Array.isArray(feed.buffer) ||
      !feed.buffer.length || feed.buffer.length > 100 || feed.limit !== BATCH_SIZE ||
      !Number.isSafeInteger(feed.nextPage) || feed.nextPage < 2 ||
      !Number.isSafeInteger(feed.received) || feed.received < feed.buffer.length ||
      typeof feed.hasMore !== "boolean" ||
      !feed.buffer.every(row => row && typeof row.aid === "string" &&
        typeof row.title === "string" && typeof row.author === "string" &&
        (!row.coverUrl || typeof row.coverUrl === "string") &&
        validAlbum(row.aid, row.title, row.author, row.coverUrl))) {
    if (stored) removeStorage(prefix + key);
    return;
  }
  return feed;
}

export function saveHomeFeed(key: string, feed: AlbumFeedSnapshot) {
  if (feed.limit !== BATCH_SIZE || !feed.buffer.length || feed.buffer.length > 100) return;
  try {
    const data = JSON.stringify({savedAt: Date.now(), feed});
    if (data.length > 65536) return;
    const name = prefix + key;
    const keys = Object.keys(localStorage).filter(k => k !== name && k.startsWith(prefix));
    if (keys.length >= maxEntries) {
      const dates = keys.map(k => ({k, at: readJsonStorage<Snapshot>(k)?.savedAt ?? 0}));
      dates.sort((a,b)=>b.at-a.at).slice(maxEntries-1).forEach(row=>removeStorage(row.k));
    }
    writeStorage(name, data);
  } catch { /* A full storage quota must not hide the live results. */ }
}

export function clearHomeFeeds() {
  feedSnapshots.clear();
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) removeStorage(key);
  } catch { /* Storage unavailable. */ }
}
