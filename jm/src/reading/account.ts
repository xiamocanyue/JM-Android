import { readStorage, removeStorage, writeStorage } from "../utils/storage";

let current = "guest";
export function readerUid() { return current; }
export function accountKey(key: string, uid = current) { return key + ":" + uid; }

// Legacy installs had only one bookshelf. Give it to the first session after upgrade.
export function selectReader(uid: string) {
  current = uid;
  const owner = "jm_legacy_reader";
  if (!readStorage(owner)) writeStorage(owner, uid);
  if (readStorage(owner) !== uid) return;
  for (const key of ["jm_read_progress_v2", "jm_search_history", "jm_search_state_v1", "jm_read_stats_v1", "jm_read_stats_seen_v1"]) {
    const raw = readStorage(key);
    if (raw !== null && readStorage(accountKey(key)) === null && writeStorage(accountKey(key), raw)) removeStorage(key);
  }
}
