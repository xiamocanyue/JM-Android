import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { NavLink } from "react-router-dom";
import { openPath, openUrl } from "@tauri-apps/plugin-opener";

import { isAccountSession, type Session } from "../auth/session";
import { refreshCachedAlbums } from "../cache/cachedAlbums";
import { exportFollowedAuthorsBackup, importFollowedAuthorsBackup, normalizeAuthorKey } from "../follow/followedAuthors";
import {
  addPriorityRecommendTag,
  exportMutedRecommendTagsBackup,
  exportPriorityRecommendTagsBackup,
  getRecommendTagProfileSummary,
  importMutedRecommendTagsBackup,
  importPriorityRecommendTagsBackup,
  movePriorityRecommendTagFirst,
  muteRecommendTag,
  removePriorityRecommendTag,
  subscribeRecommendPreferences,
  unmuteRecommendTag,
} from "../recommend/favoriteRecommend";
import ConfirmDialog from "../components/ConfirmDialog";
import Modal from "../components/Modal";
import ToggleSwitch from "../components/ToggleSwitch";
import TouchSafeSlider from "../components/TouchSafeSlider";
import {
  DEFAULT_WHEEL_MULTIPLIER,
  DEFAULT_READ_IMG_SCALE,
  DEFAULT_READ_MAX_CONCURRENCY,
  getContinuousReading,
  getNightFilterSettings,
  getReadImmersive,
  getReadMaxConcurrency,
  getReadVolumeKeys,
  getReadWheelMultiplier,
  getReadImageScale,
  MAX_READ_MAX_CONCURRENCY,
  MAX_WHEEL_MULTIPLIER,
  MAX_READ_IMG_SCALE,
  MIN_READ_MAX_CONCURRENCY,
  MIN_WHEEL_MULTIPLIER,
  MIN_READ_IMG_SCALE,
  NIGHT_FILTER_BRIGHTNESS,
  NIGHT_FILTER_WARMTH,
  setReadImmersive,
  setReadMaxConcurrency,
  setReadVolumeKeys,
  setReadWheelMultiplier,
  setReadImageScale,
  setContinuousReading,
  setNightFilterSettings,
  subscribeSettings,
} from "../settings/userSettings";
import { hasAndroidShell, registerBackHandler } from "../platform/shell";
import { exportSharedBooklistsBackup, getSharedBooklists, importSharedBooklistsBackup, subscribeSharedBooklists } from "../share/sharedLists";
import { formatHoursText } from "../stats/heatmap";
import { listDays, summarize } from "../stats/readStats";
import {
  ACCENTS,
  getAccent,
  setAccent,
  subscribeAccent,
  type AccentKey,
} from "../settings/accent";
import {
  getAppliedTheme,
  getThemeMode,
  setThemeMode,
  subscribeTheme,
  type ResolvedTheme,
  type ThemeMode,
} from "../settings/theme";
import { useToast } from "../components/Toast";
import {
  CalendarCheck,
  CalendarDays,
  Check,
  ChevronDown,
  HardDriveDownload,
  Loader2,
  Moon,
  RefreshCw,
  Share2,
  Smartphone,
  Sun,
  Trash2,
} from "lucide-react";

const THEME_OPTIONS: { mode: ThemeMode; label: string; Icon: typeof Sun }[] = [
  { mode: "light", label: "浅色", Icon: Sun },
  { mode: "dark", label: "深色", Icon: Moon },
  { mode: "system", label: "跟随系统", Icon: Smartphone },
];

const DEFAULT_CACHE_MAX_MB = 1024;
const CACHE_LIMIT_OPTIONS = [500, 1024, 2048, 4096, 0];

function formatCacheLimitLabel(maxMb: number): string {
  if (maxMb === 0) return "不限制";
  return maxMb >= 1024 && maxMb % 1024 === 0 ? `${maxMb / 1024} GB` : `${maxMb} MB`;
}

type UpdateAssetInfo = {
  name: string;
  url: string;
  size: number;
};

type UpdateCheckInfo = {
  currentVersion: string;
  currentTag?: string | null;
  latestTag?: string | null;
  releaseUrl?: string | null;
  notes?: string | null;
  hasUpdate: boolean;
  asset?: UpdateAssetInfo | null;
  isDev: boolean;
  compareMode?: string | null;
};

type UpdateDownloadInfo = {
  path: string;
  name: string;
};

type UpdateDownloadProgressEvent = {
  url: string;
  downloadedBytes: number;
  totalBytes?: number | null;
  percent?: number | null;
};

type ApiLatencyCell = {
  text: string;
  ok: boolean;
};

type ReadCacheStats = {
  totalBytes: number;
  totalFiles: number;
  totalComics: number;
  updatedAt: number;
  elapsedMs?: number;
};

type ReadCacheComicStats = {
  aid: string;
  files: number;
  bytes: number;
  updatedAt: number;
  newestMs?: number;
};

const UPDATE_DOWNLOAD_PROGRESS_EVENT = "app-update-download-progress";

function buildChannelFromVersion(version: string) {
  const trimmed = version.trim();
  const plusIdx = trimmed.indexOf("+");
  if (plusIdx < 0) return "dev";
  const tag = trimmed.slice(plusIdx + 1).trim();
  if (!tag) return "dev";
  return tag.startsWith("jm-") ? "release" : "dev";
}

function SettingsToggleRow({ label, description, checked, onChange }: {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div
      className={`flex items-center justify-between gap-3 cursor-pointer ${description ? "rounded-md border border-zinc-200 px-3 py-2" : ""}`}
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("button")) return;
        onChange(!checked);
      }}
    >
      <span className="min-w-0">
        <span className="block text-sm font-medium text-zinc-900">{label}</span>
        {description ? <span className="block text-xs text-zinc-500">{description}</span> : null}
      </span>
      <ToggleSwitch checked={checked} onChange={onChange} ariaLabel={label} />
    </div>
  );
}

const detailsClass = "rounded-lg bg-surface [&[open]>summary>svg]:rotate-180";
const subDetailsClass = detailsClass + " border border-zinc-200";

function SettingsSummary({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-lg p-4 [&::-webkit-details-marker]:hidden">
      <span className="min-w-0">
        <span className="block text-sm font-medium text-zinc-900">{title}</span>
        <span className="mt-0.5 block text-xs text-zinc-500">{subtitle}</span>
      </span>
      <ChevronDown
        className="h-4 w-4 shrink-0 text-zinc-500 transition-transform"
        aria-hidden="true"
      />
    </summary>
  );
}

function SettingsShortcut({ to, title, subtitle, Icon, fromSettings }: {
  to: string;
  title: string;
  subtitle: string;
  Icon: typeof Sun;
  fromSettings?: boolean;
}) {
  return (
    <NavLink to={to} state={fromSettings ? { fromSettings: true } : undefined} className="flex min-w-0 items-center gap-2 rounded-lg bg-surface p-3">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-pill bg-accent/10 text-accent">
        <Icon className="h-4 w-4" aria-hidden="true" />
      </span>
      <span className="min-w-0">
        <span className="block text-[13px] font-medium text-zinc-900">{title}</span>
        <span className="block text-[11px] text-zinc-600">{subtitle}</span>
      </span>
    </NavLink>
  );
}

function RecommendPreferences({ uid }: { uid: string | null }) {
  const { showToast } = useToast();
  const [summary, setSummary] = useState(() => uid === null ? null : getRecommendTagProfileSummary(uid));
  const [input, setInput] = useState("");
  const [activeTag, setActiveTag] = useState<string | null>(null);
  useEffect(() => {
    const refresh = () => setSummary(uid === null ? null : getRecommendTagProfileSummary(uid));
    const unsubscribe = subscribeRecommendPreferences(refresh);
    refresh();
    return unsubscribe;
  }, [uid]);
  useEffect(() => {
    if (activeTag === null) return;
    return registerBackHandler(() => {
      setActiveTag(null);
      return true;
    });
  }, [activeTag]);

  const ordinaryTags = summary?.topTags.filter(({ muted, priority }) => !muted && !priority) ?? [];
  const priorityIndex = activeTag === null ? -1 : summary?.priorityTags.indexOf(activeTag) ?? -1;
  const actionClass = "min-h-11 rounded-lg border border-zinc-200 bg-zinc-50 px-3 text-sm hover:border-accent";
  const changePriority = (change: (owner: string, tag: string) => boolean, message: string) => {
    if (uid === null || activeTag === null) return;
    const ok = change(uid, activeTag);
    showToast({ ok, text: ok ? message : "无法保存优先推荐标签" });
    if (ok) setActiveTag(null);
  };

  const mute = (tag: string) => {
    if (uid === null || !summary || !normalizeAuthorKey(tag)) return false;
    if (summary.mutedTags.some((entry) => normalizeAuthorKey(entry) === normalizeAuthorKey(tag))) {
      showToast({ ok: true, text: "该标签已屏蔽" });
      return true;
    }
    const ok = muteRecommendTag(uid, tag);
    showToast({ ok, text: ok ? "已屏蔽推荐标签「" + tag.trim() + "」" : "无法保存屏蔽标签" });
    return ok;
  };

  return (
    <details className={subDetailsClass}>
      <SettingsSummary
        title="推荐偏好"
        subtitle={summary ? `已记录 ${summary.totalTrackedFavorites} 本收藏 · 优先 ${summary.priorityTags.length} · 屏蔽 ${summary.mutedTags.length}` : "登录后生效"}
      />
      <div className="space-y-4 border-t border-zinc-200 p-4">
        <p className="text-xs leading-5 text-zinc-600">
          仅影响首页「为你推荐」，不影响正常搜索与榜单。浏览收藏页和已收藏漫画的详情时，推荐画像会自动积累。
        </p>
        {summary && uid !== null ? (
          <>
            {summary.priorityTags.length ? (
              <div className="space-y-2">
                <h3 className="text-sm font-medium text-zinc-900">优先推荐（靠前更优先）</h3>
                <div className="flex flex-wrap gap-1.5">
                  {summary.priorityTags.map((tag, index) => (
                    <button key={tag} type="button" onClick={() => setActiveTag(tag)} className="min-h-8 rounded-pill border border-accent/30 bg-accent/[0.12] px-2.5 py-1 text-xs font-medium text-accent">
                      {index + 1}. {tag}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            <div className="space-y-2">
              <h3 className="text-sm font-medium text-zinc-900">当前偏好标签（按权重排序）</h3>
              {ordinaryTags.length ? (
                <div className="flex flex-wrap gap-1.5">
                  {ordinaryTags.map(({ tag, weight }) => (
                    <button
                      key={tag}
                      type="button"
                      className="min-h-8 rounded-pill border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-xs text-zinc-700 hover:border-accent hover:text-accent"
                      onClick={() => setActiveTag(tag)}
                    >{tag} ×{weight}</button>
                  ))}
                </div>
              ) : <p className="text-xs text-zinc-500">暂无可显示的偏好标签。</p>}
            </div>
            <div className="space-y-2">
              <h3 className="text-sm font-medium text-zinc-900">已屏蔽的推荐标签</h3>
              {summary.mutedTags.length ? (
                <div className="flex flex-wrap gap-1.5">
                  {summary.mutedTags.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      aria-label={"恢复推荐标签 " + tag}
                      className="min-h-8 rounded-pill border border-zinc-200 bg-zinc-100 px-2.5 py-1 text-xs text-zinc-600 hover:border-accent"
                      onClick={() => {
                        const ok = unmuteRecommendTag(uid, tag);
                        showToast({ ok, text: ok ? "已恢复推荐标签「" + tag + "」" : "无法恢复推荐标签" });
                      }}
                    >{tag}</button>
                  ))}
                </div>
              ) : <p className="text-xs text-zinc-500">暂无屏蔽标签。</p>}
              <form className="flex gap-2" onSubmit={(event) => {
                event.preventDefault();
                if (mute(input)) setInput("");
              }}>
                <input
                  value={input}
                  onChange={(event) => setInput(event.currentTarget.value)}
                  aria-label="手动输入推荐标签"
                  placeholder="输入标签"
                  className="h-9 min-w-0 flex-1 rounded-md border border-zinc-300 bg-surface px-3 text-sm"
                />
                <button type="submit" disabled={!normalizeAuthorKey(input)} className="shrink-0 rounded-pill border border-zinc-300 px-3 text-xs hover:bg-zinc-50 disabled:opacity-50">
                  屏蔽
                </button>
              </form>
            </div>
          </>
        ) : null}
      </div>
      {activeTag !== null ? (
        <Modal label="推荐标签操作" className="w-[calc(100%_-_2rem)] max-w-sm rounded-xl border border-zinc-200 bg-surface p-5 text-zinc-900 shadow-xl" onClose={() => setActiveTag(null)}>
          <h2 className="break-words text-base font-semibold">{activeTag}</h2>
          <div className="mt-4 grid gap-2">
            {priorityIndex < 0 ? (
              <>
                <button type="button" className={actionClass + " text-accent"} onClick={() => changePriority(addPriorityRecommendTag, "已设为优先推荐")}>★ 设为优先推荐</button>
                <button type="button" className={actionClass + " text-red-600"} onClick={() => { if (mute(activeTag)) setActiveTag(null); }}>✕ 屏蔽此推荐标签</button>
              </>
            ) : (
              <>
                {priorityIndex > 0 ? (
                  <button type="button" className={actionClass + " text-accent"} onClick={() => changePriority(movePriorityRecommendTagFirst, "已移到第 1 位")}>↑ 移到第 1 位</button>
                ) : null}
                <button type="button" className={actionClass} onClick={() => changePriority(removePriorityRecommendTag, "已取消优先推荐")}>取消优先</button>
              </>
            )}
            <button type="button" className="min-h-11 rounded-lg text-sm text-zinc-600 hover:bg-zinc-50" onClick={() => setActiveTag(null)}>取消</button>
          </div>
        </Modal>
      ) : null}
    </details>
  );
}

function importBackupPreferences(extraJson: string): boolean {
  try {
    const data: unknown = JSON.parse(extraJson);
    if (!data || typeof data !== "object" || !("version" in data) || data.version !== 1) return false;
    const results: boolean[] = [];
    if ("followedAuthors" in data) results.push(importFollowedAuthorsBackup(data.followedAuthors));
    if ("mutedRecommendTags" in data) results.push(importMutedRecommendTagsBackup(data.mutedRecommendTags));
    if ("priorityRecommendTags" in data) results.push(importPriorityRecommendTagsBackup(data.priorityRecommendTags));
    if ("sharedBooklists" in data) results.push(importSharedBooklistsBackup(data.sharedBooklists));
    return results.length > 0 && results.every(Boolean);
  } catch {
    return false;
  }
}

export default function SettingsPage(props: { session: Session; onLogout: () => void }) {
  const [recentReadingHours] = useState(() => formatHoursText(summarize(listDays()).thisWeekMs));
  const [sharedLists, setSharedLists] = useState(getSharedBooklists);
  const totalSharedCount = sharedLists.reduce((count, { albums, pendingNames }) => count + albums.length + pendingNames.length, 0);
  const { showToast } = useToast();
  const isLoggedIn = isAccountSession(props.session);
  const androidShell = hasAndroidShell();
  const [wheelMultiplier, setWheelMultiplier] = useState(() => getReadWheelMultiplier());
  const [imageScale, setImageScale] = useState(() => getReadImageScale());
  const [readConcurrency, setReadConcurrency] = useState(() => getReadMaxConcurrency());
  const [continuousReading, setContinuousReadingState] = useState(() => getContinuousReading());
  const [readImmersive, setReadImmersiveState] = useState(() => getReadImmersive());
  const [readVolumeKeys, setReadVolumeKeysState] = useState(() => getReadVolumeKeys());
  const [themeMode, setThemeModeState] = useState<ThemeMode>(() => getThemeMode());
  const [activeTheme, setActiveTheme] = useState<ResolvedTheme>(() => getAppliedTheme());
  const [accent, setAccentState] = useState<AccentKey>(() => getAccent());
  const accentLabel = ACCENTS.find((option) => option.key === accent)?.label ?? "";
  const [nightFilter, setNightFilter] = useState(getNightFilterSettings);
  const { nightFilterEnabled, nightFilterBrightness, nightFilterWarmth } = nightFilter;
  const [socksProxy, setSocksProxy] = useState("");
  const [proxyLoading, setProxyLoading] = useState(false);
  const [proxyMsg, setProxyMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [apiBase, setApiBase] = useState("");
  const [apiBaseList, setApiBaseList] = useState<string[]>([]);
  const [apiLatency, setApiLatency] = useState<Record<string, ApiLatencyCell>>({});
  const [apiLatencyLoading, setApiLatencyLoading] = useState(false);
  const [apiDomainRefreshing, setApiDomainRefreshing] = useState(false);
  const [apiBaseSwitching, setApiBaseSwitching] = useState<string | null>(null);
  const [cacheStats, setCacheStats] = useState<ReadCacheStats | null>(null);
  const [cacheMaxMb, setCacheMaxMb] = useState(DEFAULT_CACHE_MAX_MB);
  const [cacheLimitSaving, setCacheLimitSaving] = useState(false);
  const [appVersion, setAppVersion] = useState<string>("");
  const buildChannel = useMemo(() => buildChannelFromVersion(appVersion), [appVersion]);
  const isDevBuild = buildChannel !== "release";
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckInfo | null>(null);
  const [updateError, setUpdateError] = useState("");
  const [updateLoading, setUpdateLoading] = useState(false);
  const [updateDownloading, setUpdateDownloading] = useState(false);
  const [updateDownloadProgress, setUpdateDownloadProgress] = useState<number | null>(null);
  const [cacheError, setCacheError] = useState("");
  const [cacheRefreshing, setCacheRefreshing] = useState(true);
  const [cacheCleaning, setCacheCleaning] = useState(false);
  const [confirmCacheCleanup, setConfirmCacheCleanup] = useState(false);
  const [cacheDetailOpen, setCacheDetailOpen] = useState(false);
  const [cacheItems, setCacheItems] = useState<ReadCacheComicStats[]>([]);
  const [cacheItemDeleting, setCacheItemDeleting] = useState<Record<string, boolean>>({});
  const cacheBusy = cacheRefreshing || cacheCleaning || cacheLimitSaving || Object.values(cacheItemDeleting).some(Boolean);
  const updateDownloadUrlRef = useRef("");

  const formatBytes = (bytes: number) => {
    if (!Number.isFinite(bytes)) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let v = Math.max(0, bytes);
    let idx = 0;
    while (v >= 1024 && idx < units.length - 1) {
      v /= 1024;
      idx += 1;
    }
    return `${v.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
  };

  useEffect(() => {
    const refresh = () => setSharedLists(getSharedBooklists());
    const unsubscribe = subscribeSharedBooklists(refresh);
    refresh();
    return unsubscribe;
  }, []);

  useEffect(() => {
    return subscribeSettings(() => {
      setWheelMultiplier(getReadWheelMultiplier());
      setImageScale(getReadImageScale());
      setReadConcurrency(getReadMaxConcurrency());
      setContinuousReadingState(getContinuousReading());
      setReadImmersiveState(getReadImmersive());
      setReadVolumeKeysState(getReadVolumeKeys());
      setNightFilter(getNightFilterSettings());
    });
  }, []);

  useEffect(() => {
    return subscribeTheme(() => {
      setThemeModeState(getThemeMode());
      setActiveTheme(getAppliedTheme());
    });
  }, []);

  const changeThemeMode = useCallback((mode: ThemeMode) => {
    const resolved = setThemeMode(mode);
    setThemeModeState(mode);
    setActiveTheme(resolved);
  }, []);

  useEffect(() => {
    return subscribeAccent(() => setAccentState(getAccent()));
  }, []);

  const changeAccent = useCallback((key: AccentKey) => {
    setAccent(key);
    setAccentState(key);
  }, []);

  const refreshApiDomainList = useCallback(async () => {
    setApiDomainRefreshing(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const list = await invoke<string[]>("api_api_domain_fetch");
      const current = await invoke<string>("api_api_base_current");
      setApiBase(current);
      setApiBaseList(Array.isArray(list) ? list : []);
      setApiLatency((prev) => {
        const next: Record<string, ApiLatencyCell> = {};
        for (const base of Array.isArray(list) ? list : []) {
          const v = prev[base];
          if (v) next[base] = v;
        }
        return next;
      });
      showToast({ ok: true, text: `已更新域名列表（${Array.isArray(list) ? list.length : 0}）` });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      showToast({ ok: false, text: `更新失败：${msg}` });
    } finally {
      setApiDomainRefreshing(false);
    }
  }, [showToast]);

  const speedTestApiDomainList = useCallback(async () => {
    if (!apiBaseList.length) return;
    setApiLatencyLoading(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const result = await invoke<Array<{ base: string; ms: number; ok: boolean; status?: number | null }>>(
        "api_api_base_latency",
      );
      const next: Record<string, ApiLatencyCell> = {};
      for (const item of result ?? []) {
        if (!item?.base) continue;
        if (item.ok) {
          next[item.base] = { text: `${item.ms}ms`, ok: true };
        } else if (item.status) {
          next[item.base] = { text: `HTTP ${item.status}`, ok: false };
        } else {
          next[item.base] = { text: "失败", ok: false };
        }
      }
      setApiLatency(next);
    } catch {
      setApiLatency({});
    } finally {
      setApiLatencyLoading(false);
    }
  }, [apiBaseList.length]);

  const selectApiBase = useCallback(
    async (base: string) => {
      if (!base || base === apiBase) return;
      setApiBaseSwitching(base);
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const selected = await invoke<string>("api_api_base_select", { base });
        setApiBase(selected);
        showToast({ ok: true, text: `已切换 API 域名：${selected}` });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        showToast({ ok: false, text: `切换失败：${msg}` });
      } finally {
        setApiBaseSwitching(null);
      }
    },
    [apiBase, showToast],
  );

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        setProxyLoading(true);
        const { invoke } = await import("@tauri-apps/api/core");
        const cfg = await invoke<{ socksProxy?: string | null }>("api_config_get");
        if (cancelled) return;
        setSocksProxy(typeof cfg?.socksProxy === "string" ? cfg.socksProxy : "");
      } catch (e) {
        if (cancelled) return;
        const msg = e instanceof Error ? e.message : String(e);
        setProxyMsg({ ok: false, text: `读取代理配置失败：${msg}` });
      } finally {
        if (!cancelled) setProxyLoading(false);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const current = await invoke<string>("api_api_base_current");
        const list = await invoke<string[]>("api_api_base_list");
        if (cancelled) return;
        setApiBase(current);
        setApiBaseList(Array.isArray(list) ? list : []);
      } catch {
        if (!cancelled) {
          setApiBase("");
          setApiBaseList([]);
        }
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        const { getVersion } = await import("@tauri-apps/api/app");
        const v = await getVersion();
        if (!cancelled) setAppVersion(v);
      } catch {
        if (!cancelled) setAppVersion("");
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    const setup = async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        const off = await listen<UpdateDownloadProgressEvent>(
          UPDATE_DOWNLOAD_PROGRESS_EVENT,
          (event) => {
            const payload = event.payload;
            if (!payload) return;
            if (updateDownloadUrlRef.current && payload.url !== updateDownloadUrlRef.current) return;
            if (typeof payload.percent === "number") {
              const pct = Math.max(0, Math.min(100, Math.round(payload.percent)));
              setUpdateDownloadProgress(pct);
              return;
            }
            if (
              typeof payload.totalBytes === "number" &&
              payload.totalBytes > 0 &&
              typeof payload.downloadedBytes === "number"
            ) {
              const pct = Math.max(
                0,
                Math.min(100, Math.round((payload.downloadedBytes / payload.totalBytes) * 100)),
              );
              setUpdateDownloadProgress(pct);
            }
          },
        );
        if (cancelled) {
          off();
          return;
        }
        unlisten = off;
      } catch {
        // ignore event registration failure
      }
    };
    void setup();
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const maxMb = await invoke<number>("api_config_get_read_cache_max_mb")
          .catch(() => DEFAULT_CACHE_MAX_MB);
        if (cancelled) return;
        setCacheMaxMb(maxMb ?? DEFAULT_CACHE_MAX_MB);
        const stats = await invoke<ReadCacheStats>("api_read_cache_stats");
        const items = await invoke<ReadCacheComicStats[]>("api_read_cache_list");
        if (cancelled) return;
        setCacheStats(stats);
        setCacheItems(Array.isArray(items) ? items : []);
        setCacheError("");
      } catch (e) {
        if (cancelled) return;
        const msg = e instanceof Error ? e.message : String(e);
        setCacheError(msg);
      } finally {
        if (!cancelled) setCacheRefreshing(false);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshCacheStats = async () => {
    setCacheRefreshing(true);
    setCacheError("");
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("api_read_cache_refresh");
      const stats = await invoke<ReadCacheStats>("api_read_cache_stats");
      const items = await invoke<ReadCacheComicStats[]>("api_read_cache_list");
      setCacheStats(stats);
      setCacheItems(Array.isArray(items) ? items : []);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setCacheError(msg);
    } finally {
      setCacheRefreshing(false);
    }
  };

  const changeCacheLimit = async (maxMb: number) => {
    if (cacheBusy || cacheMaxMb === maxMb) return;
    setCacheLimitSaving(true);
    setCacheError("");
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const stats = await invoke<ReadCacheStats>("api_config_set_read_cache_max_mb", { maxMb });
      setCacheMaxMb(maxMb);
      setCacheStats(stats);
      void refreshCachedAlbums();
      showToast({ ok: true, text: `已设缓存上限为 ${formatCacheLimitLabel(maxMb)}` });
      await invoke<ReadCacheComicStats[]>("api_read_cache_list").then(
        (items) => setCacheItems(Array.isArray(items) ? items : []),
        (e) => setCacheError(`刷新缓存详情失败：${e instanceof Error ? e.message : String(e)}`),
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setCacheError(msg);
      showToast({ ok: false, text: `缓存设置失败：${msg}` });
    } finally {
      setCacheLimitSaving(false);
    }
  };

  const cleanupCache = async () => {
    if (cacheCleaning) return;
    setCacheCleaning(true);
    setCacheError("");
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const stats = await invoke<ReadCacheStats>("api_read_cache_cleanup");
      setCacheStats(stats);
      void refreshCachedAlbums();
      if (stats.totalComics > 0 || stats.totalFiles > 0) {
        const items = await invoke<ReadCacheComicStats[]>("api_read_cache_list");
        setCacheItems(Array.isArray(items) ? items : []);
        throw new Error("仍有部分阅读缓存未清除");
      }
      setCacheItems([]);
      setConfirmCacheCleanup(false);
      showToast({ ok: true, text: "已清除全部阅读缓存" });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setCacheError(msg);
      showToast({ ok: false, text: `清理失败：${msg}` });
    } finally {
      setCacheCleaning(false);
    }
  };

  const removeCacheItem = async (aid: string) => {
    if (!aid) return;
    setCacheItemDeleting((prev) => ({ ...prev, [aid]: true }));
    setCacheError("");
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const stats = await invoke<{
        totalBytes: number;
        totalFiles: number;
        totalComics: number;
        updatedAt: number;
        elapsedMs?: number;
      }>("api_read_cache_remove", { aid });
      const items = await invoke<ReadCacheComicStats[]>("api_read_cache_list");
      setCacheStats(stats);
      setCacheItems(Array.isArray(items) ? items : []);
      showToast({ ok: true, text: `已删除 AID ${aid} 的阅读缓存` });
      void refreshCachedAlbums();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setCacheError(msg);
      showToast({ ok: false, text: `删除失败：${msg}` });
    } finally {
      setCacheItemDeleting((prev) => ({ ...prev, [aid]: false }));
    }
  };

  const checkUpdate = useCallback(async () => {
    setUpdateLoading(true);
    setUpdateError("");
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const info = await invoke<UpdateCheckInfo>("app_update_check");
      setUpdateInfo(info);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setUpdateError(msg);
    } finally {
      setUpdateLoading(false);
    }
  }, []);

  const downloadUpdate = useCallback(async () => {
    if (!updateInfo?.asset?.url) {
      showToast({ ok: false, text: "暂无可用更新包" });
      return;
    }
    updateDownloadUrlRef.current = updateInfo.asset.url;
    setUpdateDownloadProgress(0);
    setUpdateDownloading(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const res = await invoke<UpdateDownloadInfo>("app_update_download", {
        url: updateInfo.asset.url,
        name: updateInfo.asset.name,
      });
      setUpdateDownloadProgress(100);
      showToast({ ok: true, text: `已下载：${res.path}` });
      await openPath(res.path);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      showToast({ ok: false, text: `更新失败：${msg}` });
      setUpdateDownloadProgress(null);
    } finally {
      setUpdateDownloading(false);
      updateDownloadUrlRef.current = "";
    }
  }, [showToast, updateInfo?.asset?.name, updateInfo?.asset?.url]);

  useEffect(() => {
    if (!appVersion) return;
    if (isDevBuild) return;
    void checkUpdate();
  }, [appVersion, checkUpdate, isDevBuild]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3 rounded-lg bg-white p-3.5">
        <div className="min-w-0">
          <div className="truncate text-sm font-medium text-zinc-900">
            {isLoggedIn ? props.session.user.username : "游客模式"}
          </div>
          {isLoggedIn ? (
            <>
              <div className="truncate text-xs text-zinc-700">
                LV{props.session.user.level} · 金币 {props.session.user.coin}
              </div>
              <div className="truncate text-[10px] text-zinc-500">UID {String(props.session.user.uid)}</div>
            </>
          ) : (
            <div className="truncate text-xs text-zinc-500">登录后可同步在线收藏</div>
          )}
        </div>
        <button
          type="button"
          className={isLoggedIn
            ? "h-8 shrink-0 rounded-pill border border-zinc-300 px-3 text-xs font-medium hover:bg-zinc-50"
            : "h-8 shrink-0 rounded-pill bg-zinc-900 px-3 text-xs font-medium text-white hover:bg-zinc-800"}
          onClick={props.onLogout}
        >
          {isLoggedIn ? "退出登录" : "登录账号"}
        </button>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <SettingsShortcut to="/home/daily" title="每日签到" subtitle="去签到" Icon={CalendarCheck} />
        <SettingsShortcut to="/home/heatmap" title="当月阅读热力图" subtitle={`近 7 天 ${recentReadingHours}`} Icon={CalendarDays} fromSettings />
        <SettingsShortcut to="/home/cached" title="已缓存漫画" subtitle={cacheStats ? `${formatBytes(cacheStats.totalBytes)} · ${cacheStats.totalComics} 本` : "查看本地缓存"} Icon={HardDriveDownload} fromSettings />
        <SettingsShortcut to="/home/shared" title="他人分享" subtitle={`${sharedLists.length} 个书单 · ${totalSharedCount} 条`} Icon={Share2} fromSettings />
      </div>

      <div className="rounded-lg bg-white p-4">
        <div className="mb-3 flex items-baseline justify-between gap-3">
          <div className="text-sm font-medium text-zinc-900">外观模式</div>
          <div className="text-xs text-zinc-500">
            当前：{activeTheme === "dark" ? "深色" : "浅色"}
          </div>
        </div>

        <div className="flex gap-1 rounded-md border border-zinc-200 bg-zinc-50 p-1">
          {THEME_OPTIONS.map(({ mode, label, Icon }) => {
            const active = themeMode === mode;
            return (
              <button
                key={mode}
                type="button"
                aria-pressed={active}
                className={[
                  "flex h-9 flex-1 items-center justify-center gap-1.5 rounded-md text-xs font-medium transition-colors",
                  active ? "bg-zinc-900 text-white" : "text-zinc-600 hover:text-zinc-900",
                ].join(" ")}
                onClick={() => changeThemeMode(mode)}
              >
                <Icon className="h-4 w-4" />
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <details className={detailsClass}>
        <SettingsSummary title="偏好设置" subtitle="外观滤镜 · 阅读 · 推荐" />
        <div className="space-y-2 px-3 pb-3">
          <details className={subDetailsClass}>
            <SettingsSummary
              title="主题色与夜间护眼滤镜"
              subtitle={`主题色：${accentLabel} · 夜间滤镜 ${nightFilterEnabled ? "开" : "关"}`}
            />
            <div className="border-t border-zinc-200 p-4">
              <div className="flex flex-wrap gap-3 py-2">
                {ACCENTS.map((option) => {
                  const selected = option.key === accent;
                  return (
                    <button
                      key={option.key}
                      type="button"
                      aria-label={`主题色 ${option.label}`}
                      aria-pressed={selected}
                      title={option.label}
                      className="flex h-8 w-8 items-center justify-center rounded-full border border-zinc-200 transition-transform active:scale-95"
                      style={{
                        background: option.swatch,
                        boxShadow: selected
                          ? `0 0 0 2px rgb(var(--jm-surface)), 0 0 0 4px ${option.swatch}`
                          : undefined,
                      }}
                      onClick={() => changeAccent(option.key)}
                    >
                      {selected ? <Check className="h-4 w-4 text-white" /> : null}
                    </button>
                  );
                })}
              </div>
              <div className="mt-2 space-y-3 border-t border-zinc-200 pt-3">
                <SettingsToggleRow
                  label="阅读护眼滤镜（夜间模式）"
                  checked={nightFilterEnabled}
                  onChange={(enabled) => setNightFilterSettings({ nightFilterEnabled: enabled })}
                />
                <fieldset disabled={!nightFilterEnabled} className="space-y-2 disabled:opacity-50">
                  <div className="text-xs text-zinc-700">
                    <div className="flex justify-between">
                      <span>图片亮度</span>
                      <span>{Math.round(nightFilterBrightness * 100)}%</span>
                    </div>
                    <TouchSafeSlider
                      {...NIGHT_FILTER_BRIGHTNESS}
                      value={nightFilterBrightness}
                      disabled={!nightFilterEnabled}
                      ariaLabel="夜间图片亮度"
                      ariaValueText={`${Math.round(nightFilterBrightness * 100)}%`}
                      onChange={(value) => setNightFilterSettings({ nightFilterBrightness: value })}
                    />
                  </div>
                  <div className="text-xs text-zinc-700">
                    <div className="flex justify-between">
                      <span>暖色强度</span>
                      <span>{Math.round(nightFilterWarmth * 100)}%</span>
                    </div>
                    <TouchSafeSlider
                      {...NIGHT_FILTER_WARMTH}
                      value={nightFilterWarmth}
                      disabled={!nightFilterEnabled}
                      ariaLabel="夜间暖色强度"
                      ariaValueText={`${Math.round(nightFilterWarmth * 100)}%`}
                      onChange={(value) => setNightFilterSettings({ nightFilterWarmth: value })}
                    />
                  </div>
                </fieldset>
                <div className="text-xs text-zinc-500">
                  夜间效果预览
                  <div
                    aria-hidden="true"
                    className="relative isolate mt-1 overflow-hidden rounded-md border border-zinc-200"
                  >
                    <div
                      className="flex h-9"
                      style={{ filter: nightFilterEnabled ? `brightness(${nightFilterBrightness})` : undefined }}
                    >
                      <div className="flex-1 bg-[#fefcf7]" />
                      <div className="flex-1 bg-[#e7b47d]" />
                      <div className="flex-1 bg-[#a1c8ba]" />
                      <div className="flex-1 bg-[#7999c9]" />
                      <div className="flex-1 bg-[#3c354e]" />
                    </div>
                    {nightFilterEnabled && nightFilterWarmth > 0 ? (
                      <div
                        className="jm-reading-warmth pointer-events-none absolute inset-0"
                        style={{ opacity: nightFilterWarmth }}
                      />
                    ) : null}
                  </div>
                </div>
              </div>
            </div>
          </details>
          <details className={subDetailsClass}>
            <SettingsSummary
              title="阅读设置"
              subtitle={`连续阅读 ${continuousReading ? "开" : "关"}${androidShell ? ` · 沉浸式 ${readImmersive ? "开" : "关"}` : ""} · 并发 ${readConcurrency}`}
            />
            <div className="space-y-3 border-t border-zinc-200 p-4">
              <div className="space-y-3">
                <SettingsToggleRow
                  label="连续阅读"
                  description="预加载相邻章节，可跨章节来回滚动"
                  checked={continuousReading}
                  onChange={(enabled) => {
                    setContinuousReadingState(enabled);
                    setContinuousReading(enabled);
                  }}
                />
                {androidShell ? (
                  <>
                    <SettingsToggleRow
                      label="沉浸式阅读"
                      description="阅读时隐藏状态栏与导航栏；从屏幕边缘上滑可临时唤出"
                      checked={readImmersive}
                      onChange={(enabled) => {
                        setReadImmersiveState(enabled);
                        setReadImmersive(enabled);
                      }}
                    />
                    <SettingsToggleRow
                      label="音量键翻页"
                      description="阅读时用音量键上一页 / 下一页（默认关闭）"
                      checked={readVolumeKeys}
                      onChange={(enabled) => {
                        setReadVolumeKeysState(enabled);
                        setReadVolumeKeys(enabled);
                      }}
                    />
                  </>
                ) : null}
              </div>
              <div className="space-y-3 border-t border-zinc-200 pt-3">
                <div className="text-sm text-zinc-700">
                  图片处理并发数：<span className="font-medium text-zinc-900">{readConcurrency}</span>
                </div>
                <TouchSafeSlider
                  min={MIN_READ_MAX_CONCURRENCY}
                  max={MAX_READ_MAX_CONCURRENCY}
                  step={1}
                  value={readConcurrency}
                  ariaLabel="图片处理并发数"
                  onChange={(value) => {
                    setReadConcurrency(value);
                    setReadMaxConcurrency(value);
                  }}
                />
                <div className="flex items-center justify-between text-xs text-zinc-500">
                  <div>{MIN_READ_MAX_CONCURRENCY}</div>
                  <div>{MAX_READ_MAX_CONCURRENCY}</div>
                </div>
                <div className="text-xs text-zinc-500">
                  调度采用慢启动爬升（先用较低并发快速出首屏的图片，确认稳定后再逐步增加到并发上限）：优先保证可视区内容，再尽量吃满带宽。
                </div>
                <button
                  type="button"
                  className="h-9 rounded-pill border border-zinc-300 px-3.5 text-[13px] hover:bg-zinc-50"
                  onClick={() => {
                    setReadConcurrency(DEFAULT_READ_MAX_CONCURRENCY);
                    setReadMaxConcurrency(DEFAULT_READ_MAX_CONCURRENCY);
                  }}
                >
                  恢复默认（{DEFAULT_READ_MAX_CONCURRENCY}）
                </button>
              </div>
              <div className="hidden space-y-3 border-t border-zinc-200 pt-3 md:block">
                <div className="text-sm text-zinc-700">
                  鼠标滚轮滚动倍率：<span className="font-medium text-zinc-900">{wheelMultiplier.toFixed(1)}x</span>
                </div>
                <TouchSafeSlider
                  min={MIN_WHEEL_MULTIPLIER}
                  max={MAX_WHEEL_MULTIPLIER}
                  step={0.1}
                  value={wheelMultiplier}
                  ariaLabel="鼠标滚轮滚动倍率"
                  ariaValueText={`${wheelMultiplier.toFixed(1)}x`}
                  onChange={(value) => {
                    setWheelMultiplier(value);
                    setReadWheelMultiplier(value);
                  }}
                />
                <div className="flex items-center justify-between text-xs text-zinc-500">
                  <div>{MIN_WHEEL_MULTIPLIER.toFixed(1)}x</div>
                  <div>{MAX_WHEEL_MULTIPLIER.toFixed(1)}x</div>
                </div>
                <div className="text-xs text-zinc-500">
                  仅对“鼠标滚轮”增幅，触控板/平滑滚动不受影响。
                </div>
                <button
                  type="button"
                  className="h-9 rounded-pill border border-zinc-300 px-3.5 text-[13px] hover:bg-zinc-50"
                  onClick={() => {
                    setWheelMultiplier(DEFAULT_WHEEL_MULTIPLIER);
                    setReadWheelMultiplier(DEFAULT_WHEEL_MULTIPLIER);
                  }}
                >
                  恢复默认（{DEFAULT_WHEEL_MULTIPLIER.toFixed(1)}x）
                </button>

                <div className="pt-3 text-sm text-zinc-700">
                  阅读图片大小：<span className="font-medium text-zinc-900">{Math.round(imageScale * 100)}%</span>
                </div>
                <TouchSafeSlider
                  min={Math.round(MIN_READ_IMG_SCALE * 100)}
                  max={Math.round(MAX_READ_IMG_SCALE * 100)}
                  step={5}
                  value={Math.round(imageScale * 100)}
                  ariaLabel="阅读图片大小"
                  ariaValueText={`${Math.round(imageScale * 100)}%`}
                  onChange={(percent) => {
                    const value = percent / 100;
                    setImageScale(value);
                    setReadImageScale(value);
                  }}
                />
                <div className="flex items-center justify-between text-xs text-zinc-500">
                  <div>{Math.round(MIN_READ_IMG_SCALE * 100)}%</div>
                  <div>{Math.round(MAX_READ_IMG_SCALE * 100)}%</div>
                </div>
                <button
                  type="button"
                  className="h-9 rounded-pill border border-zinc-300 px-3.5 text-[13px] hover:bg-zinc-50"
                  onClick={() => {
                    setImageScale(DEFAULT_READ_IMG_SCALE);
                    setReadImageScale(DEFAULT_READ_IMG_SCALE);
                  }}
                >
                  恢复默认（{Math.round(DEFAULT_READ_IMG_SCALE * 100)}%）
                </button>
              </div>
            </div>
          </details>

          <RecommendPreferences key={isLoggedIn ? String(props.session.user.uid) : "guest"} uid={isLoggedIn ? String(props.session.user.uid).trim() : null} />
        </div>
      </details>

      <details className={detailsClass}>
        <SettingsSummary title="存储与网络" subtitle={`缓存 ${cacheStats ? formatBytes(cacheStats.totalBytes) : "—"} · 代理 · 备份`} />
        <div className="space-y-2 px-3 pb-3">
          <details className={subDetailsClass}>
            <SettingsSummary
              title="缓存上限与清理"
              subtitle={`${cacheStats ? formatBytes(cacheStats.totalBytes) : cacheError ? "读取失败" : "加载中…"} · 上限 ${formatCacheLimitLabel(cacheMaxMb)}`}
            />
            <div className="space-y-3 border-t border-zinc-200 p-4">
              {cacheStats ? (
                <div className="space-y-1 text-sm text-zinc-700">
                  <div>阅读缓存：{formatBytes(cacheStats.totalBytes)}</div>
                  <div>文件数：{cacheStats.totalFiles} · 漫画数：{cacheStats.totalComics}</div>
                  <div>计算耗时：{cacheStats.elapsedMs ? `${cacheStats.elapsedMs} ms` : "—"}</div>
                  <div className="text-xs text-zinc-500">
                    更新于：{cacheStats.updatedAt ? new Date(cacheStats.updatedAt).toLocaleString() : "—"}
                  </div>
                </div>
              ) : null}
              <div className="space-y-2 border-t border-zinc-200 pt-3">
                <div className="text-sm font-medium text-zinc-900" id="read-cache-limit">自动缓存容量上限</div>
                <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby="read-cache-limit">
                  {CACHE_LIMIT_OPTIONS.map((maxMb) => (
                    <button
                      key={maxMb}
                      type="button"
                      aria-pressed={maxMb === cacheMaxMb}
                      disabled={cacheBusy}
                      className={`h-8 whitespace-nowrap rounded-pill border px-2.5 text-xs disabled:opacity-60 ${maxMb === cacheMaxMb
                        ? "border-zinc-900 bg-zinc-900 text-white"
                        : "border-zinc-300 text-zinc-700 hover:bg-zinc-50"}`}
                      onClick={() => void changeCacheLimit(maxMb)}
                    >
                      {formatCacheLimitLabel(maxMb)}
                    </button>
                  ))}
                </div>
                <p className="text-xs text-zinc-500">超过上限时将自动优先清理最久未读的缓存目录；清除缓存同时清理封面缓存。</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="h-8 rounded-md border border-zinc-200 bg-white px-2 text-sm hover:bg-zinc-50 disabled:opacity-60"
                  onClick={() => void refreshCacheStats()}
                  disabled={cacheBusy}
                >
                  手动刷新
                </button>
                <button
                  type="button"
                  className="h-8 rounded-md border border-zinc-200 bg-white px-2 text-sm hover:bg-zinc-50 disabled:opacity-60"
                  onClick={() => setCacheDetailOpen((v) => !v)}
                  disabled={cacheBusy}
                >
                  {cacheDetailOpen ? "收起详情" : "缓存详情"}
                </button>
                <button
                  type="button"
                  className="h-8 rounded-md border border-zinc-200 bg-white px-2 text-sm text-red-600 hover:bg-zinc-50 disabled:opacity-60"
                  onClick={() => setConfirmCacheCleanup(true)}
                  disabled={cacheBusy}
                >
                  清除缓存
                </button>
                <ConfirmDialog
                  open={confirmCacheCleanup}
                  title="确认清除全部缓存"
                  description="将清除阅读缓存与封面缓存，阅读进度会保留。确定继续吗？"
                  confirmLabel="确认清除"
                  danger
                  busy={cacheCleaning}
                  onConfirm={() => void cleanupCache()}
                  onCancel={() => setConfirmCacheCleanup(false)}
                />
              </div>
              {cacheRefreshing || cacheCleaning || cacheLimitSaving ? (
                <div role="status" className="text-xs text-zinc-500">
                  {cacheCleaning ? "正在清理…" : cacheLimitSaving ? "正在设置上限…" : "正在读取缓存…"}
                </div>
              ) : null}
              {cacheError ? <div className="text-sm text-red-600">{cacheError}</div> : null}
              {cacheDetailOpen ? (
                <div className="mt-3 overflow-hidden rounded-md border border-zinc-200">
                  {cacheItems.length === 0 ? (
                    <div className="p-3 text-sm text-zinc-500">暂无阅读缓存条目</div>
                  ) : (
                    <div className="max-h-80 overflow-auto divide-y divide-zinc-100">
                      {cacheItems.map((item) => (
                        <div key={item.aid} className="flex items-center gap-3 px-3 py-2 text-sm">
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium text-zinc-900">#{item.aid}</div>
                            <div className="truncate text-xs text-zinc-500">
                              {formatBytes(item.bytes)} · {item.files} 个文件
                              {item.newestMs ? ` · 最近 ${new Date(item.newestMs).toLocaleString()}` : ""}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="inline-flex h-8 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 text-xs text-red-600 hover:bg-zinc-50 disabled:opacity-60"
                            onClick={() => void removeCacheItem(item.aid)}
                            disabled={cacheBusy}
                          >
                            {cacheItemDeleting[item.aid] ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Trash2 className="h-3.5 w-3.5" />
                            )}
                            删除
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          </details>

          <details className={subDetailsClass}>
            <SettingsSummary title="网络与代理" subtitle="SOCKS 代理 · API 域名测速" />
            <div className="divide-y divide-zinc-200 border-t border-zinc-200">
              <section className="p-4">
                <div className="mb-3 text-sm font-medium text-zinc-900">网络代理</div>
                <div className="space-y-3">
                  <div className="text-xs text-zinc-500">
                    SOCKS 代理（示例：<span className="font-mono">socks5://127.0.0.1:1080</span>），留空表示不使用代理。
                  </div>
                  <input
                    className="h-9 w-full rounded-pill border border-zinc-300 px-3.5 text-[13px]"
                    placeholder="socks5://127.0.0.1:1080"
                    value={socksProxy}
                    // A URL, not prose: keep Gboard from capitalising or "correcting" it.
                    inputMode="url"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => setSocksProxy(e.currentTarget.value)}
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      className="h-9 rounded-pill border border-zinc-300 px-3.5 text-[13px] hover:bg-zinc-50 disabled:opacity-60"
                      disabled={proxyLoading}
                      onClick={() => {
                        void (async () => {
                          try {
                            setProxyLoading(true);
                            setProxyMsg(null);
                            const { invoke } = await import("@tauri-apps/api/core");
                            const v = socksProxy.trim();
                            await invoke("api_config_set_socks_proxy", { proxy: v ? v : null });
                            setProxyMsg({ ok: true, text: "已保存（下次请求生效）" });
                            window.setTimeout(() => setProxyMsg(null), 1500);
                          } catch (e) {
                            const msg = e instanceof Error ? e.message : String(e);
                            setProxyMsg({ ok: false, text: `保存失败：${msg}` });
                            window.setTimeout(() => setProxyMsg(null), 2500);
                          } finally {
                            setProxyLoading(false);
                          }
                        })();
                      }}
                    >
                      保存
                    </button>
                    <button
                      type="button"
                      className="h-9 rounded-pill border border-zinc-300 px-3.5 text-[13px] hover:bg-zinc-50 disabled:opacity-60"
                      disabled={proxyLoading}
                      onClick={() => setSocksProxy("")}
                    >
                      清空
                    </button>
                  </div>
                  {proxyMsg ? (
                    <div
                      className={`rounded-md border bg-white p-2 text-sm ${
                        proxyMsg.ok ? "border-emerald-200 text-emerald-700" : "border-red-200 text-red-600"
                      }`}
                    >
                      {proxyMsg.text}
                    </div>
                  ) : null}
                </div>
              </section>

              <section className="p-4">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="text-sm font-medium text-zinc-900">API 域名</div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      className="h-8 rounded-md border border-zinc-200 bg-white px-2 text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-60"
                      disabled={apiDomainRefreshing}
                      onClick={() => void refreshApiDomainList()}
                    >
                      {apiDomainRefreshing ? (
                        <span className="flex items-center gap-1">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          更新中...
                        </span>
                      ) : (
                        <span className="flex items-center gap-1">
                          <RefreshCw className="h-3 w-3" />
                          更新列表
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      className="h-8 rounded-md border border-zinc-200 bg-white px-2 text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-60"
                      disabled={apiLatencyLoading || apiDomainRefreshing || apiBaseList.length === 0}
                      onClick={() => void speedTestApiDomainList()}
                    >
                      {apiLatencyLoading ? (
                        <span className="flex items-center gap-1">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          测速中...
                        </span>
                      ) : (
                        "测速"
                      )}
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-[1fr_90px] items-center gap-x-4 gap-y-2 text-xs">
                  <div className="text-zinc-600">域名</div>
                  <div className="text-center text-zinc-600">上次测速</div>
                  {apiBaseList.length ? (
                    apiBaseList.map((base) => {
                      const active = apiBase && base === apiBase;
                      const latency = apiLatency[base];
                      const switching = apiBaseSwitching === base;
                      return (
                        <div key={base} className="contents">
                          <button
                            type="button"
                            disabled={active || apiDomainRefreshing || apiBaseSwitching != null}
                            onClick={() => void selectApiBase(base)}
                            className={`flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-zinc-50 disabled:opacity-60 ${
                              active ? "text-emerald-600" : "text-zinc-700"
                            }`}
                            title={base}
                          >
                            {active ? (
                              <Check className="h-3 w-3 shrink-0" />
                            ) : (
                              <span className="h-3 w-3 shrink-0 rounded-full border border-zinc-300" />
                            )}
                            <span className="min-w-0 flex-1 truncate">{base}</span>
                            {switching ? <Loader2 className="h-3 w-3 shrink-0 animate-spin" /> : null}
                            {active ? <span className="shrink-0 text-[10px]">当前</span> : null}
                          </button>
                          <div
                            className={`text-center ${
                              latency ? (latency.ok ? "text-zinc-600" : "text-red-600") : "text-zinc-400"
                            }`}
                            title={latency?.text ?? ""}
                          >
                            {latency?.text ?? "—"}
                          </div>
                        </div>
                      );
                    })
                  ) : (
                    <div className="col-span-2 text-center text-xs text-zinc-500">暂无可用域名</div>
                  )}
                </div>

                <div className="mt-2 text-xs text-zinc-500">选择后作为优先域名；请求失败时仍会自动切换。</div>
              </section>
            </div>
          </details>

          <details className={subDetailsClass}>
            <SettingsSummary title="数据备份" subtitle="导入或导出 ZIP" />
            <div className="border-t border-zinc-200 p-4">
              <p className="text-xs leading-5 text-zinc-600">
                ZIP 备份包含阅读进度、关注作者、推荐标签偏好和本地分享书单，兼容旧版备份包。
              </p>
              <div className="mt-3 flex items-center gap-2">
                <button
                  type="button"
                  className="h-9 rounded-pill border border-zinc-300 px-3.5 text-[13px] hover:bg-zinc-50"
                  onClick={() => {
                    void (async () => {
                      try {
                        const { invoke } = await import("@tauri-apps/api/core");
                        const extraJson = JSON.stringify({
                          version: 1,
                          followedAuthors: exportFollowedAuthorsBackup(),
                          mutedRecommendTags: exportMutedRecommendTagsBackup(),
                          priorityRecommendTags: exportPriorityRecommendTagsBackup(),
                          sharedBooklists: exportSharedBooklistsBackup(),
                        });
                        const res = await invoke<{ path: string }>("api_read_progress_export", { path: null, extraJson });
                        showToast({ ok: true, text: `已导出：${res.path}` });
                      } catch (e) {
                        const msg = e instanceof Error ? e.message : String(e);
                        showToast({ ok: false, text: `导出失败：${msg}` });
                      }
                    })();
                  }}
                >
                  导出
                </button>
                <button
                  type="button"
                  className="h-9 rounded-pill border border-zinc-300 px-3.5 text-[13px] hover:bg-zinc-50"
                  onClick={() => {
                    void (async () => {
                      try {
                        const { invoke } = await import("@tauri-apps/api/core");
                        const path = window.prompt("导入路径（zip 包）");
                        if (!path || !path.trim()) {
                          showToast({ ok: false, text: "导入路径不能为空" });
                          return;
                        }
                        const result = await invoke<{ extraJson?: string | null; hasProgressDb?: boolean }>("api_read_progress_import", {
                          path: path.trim(),
                        });
                        const extraJson = result.extraJson;
                        const hasPreferences = typeof extraJson === "string";
                        const preferencesImported = hasPreferences && importBackupPreferences(extraJson);
                        if (preferencesImported) {
                          showToast({
                            ok: true,
                            text: result.hasProgressDb ? "本地偏好与书单已立即生效，阅读进度请重启应用生效" : "本地数据已导入并生效",
                          });
                        } else if (result.hasProgressDb) {
                          showToast({
                            ok: !hasPreferences,
                            text: hasPreferences ? "偏好未能完整导入，阅读进度请重启应用生效" : "阅读进度已导入，请重启应用生效",
                          });
                        } else {
                          showToast({ ok: false, text: hasPreferences ? "偏好未能完整导入" : "备份未包含可导入的数据" });
                        }
                      } catch (e) {
                        const msg = e instanceof Error ? e.message : String(e);
                        showToast({ ok: false, text: `导入失败：${msg}` });
                      }
                    })();
                  }}
                >
                  导入
                </button>
              </div>
            </div>
          </details>
        </div>
      </details>

      <details className={detailsClass}>
        <SettingsSummary title="关于与更新" subtitle={`当前版本 ${appVersion || "—"}`} />
        <div className="border-t border-zinc-200 p-4">
          <div className="text-sm text-zinc-700">
            版本：{appVersion || "—"}{appVersion ? `（${isDevBuild ? "dev" : "release"}）` : ""}
          </div>
          <div className="mt-1 text-xs text-zinc-500">
            构建：{updateInfo?.currentTag || appVersion.split("+")[1] || "—"}
          </div>

          {isDevBuild ? (
            <div className="mt-2 text-xs text-zinc-500">开发模式不检查更新</div>
          ) : (
            <div className="mt-3 rounded-md border border-zinc-200 bg-zinc-50 p-3 text-xs text-zinc-600">
              <div>最新版本：{updateInfo?.latestTag ?? "—"}</div>
              <div>
                状态：
                {updateInfo
                  ? updateInfo.hasUpdate
                    ? "发现新版本"
                    : "已是最新"
                  : "—"}
              </div>
              <div>
                更新包：
                {updateInfo
                  ? updateInfo.asset
                    ? `${updateInfo.asset.name}（${formatBytes(updateInfo.asset.size)}）`
                    : "当前平台暂无自动更新包"
                  : "—"}
              </div>
              {updateLoading ? <div className="mt-1 text-xs text-zinc-500">正在检查...</div> : null}
              {updateDownloading ? (
                <div className="mt-1 text-xs text-zinc-500">
                  正在下载...
                  {typeof updateDownloadProgress === "number" ? ` ${updateDownloadProgress}%` : ""}
                </div>
              ) : null}
              {updateDownloading && typeof updateDownloadProgress === "number" ? (
                <div className="mt-1 h-1.5 w-full overflow-hidden rounded bg-zinc-200">
                  <div
                    className="h-full rounded bg-emerald-500 transition-all"
                    style={{ width: `${Math.max(0, Math.min(100, updateDownloadProgress))}%` }}
                  />
                </div>
              ) : null}
              {updateError ? (
                <div className="mt-1 text-xs text-red-600">检查失败：{updateError}</div>
              ) : null}
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="h-8 rounded-md border border-zinc-200 bg-white px-2 text-xs text-zinc-900 hover:bg-zinc-50 disabled:opacity-60"
                  onClick={() => void checkUpdate()}
                  disabled={updateLoading}
                >
                  检查更新
                </button>
                {updateInfo?.hasUpdate && updateInfo.asset ? (
                  <button
                    type="button"
                    className="h-8 rounded-md border border-zinc-200 bg-white px-2 text-xs text-zinc-900 hover:bg-zinc-50 disabled:opacity-60"
                    onClick={() => void downloadUpdate()}
                    disabled={updateDownloading}
                  >
                    自动更新
                  </button>
                ) : null}
              </div>
            </div>
          )}
          <button
            type="button"
            className="mt-2 h-8 rounded-md border border-zinc-200 bg-white px-2 text-xs text-zinc-900 hover:bg-zinc-50"
            onClick={() =>
              openUrl(updateInfo?.releaseUrl || "https://github.com/xiamocanyue/JM-Android/releases/latest")
            }
          >
            打开发布页
          </button>
        </div>
      </details>
    </div>
  );
}
