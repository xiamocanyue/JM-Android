import { markRead } from "../follow/Updates";
import { useReaderControls } from "../reading/useReaderControls";
import { readerUid } from "../reading/account";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { AlertTriangle, Info, RefreshCw } from "lucide-react";
import { retryAfterAuthRefresh } from "../auth/errors";
import type { Session } from "../auth/session";
import { getImgBase } from "../config/endpoints";
import Loading from "../components/Loading";
import { useToast } from "../components/Toast";
import { upsertReadProgress } from "../reading/progress";
import type { ReadProgress } from "../reading/progress";
import { formatChapterTitle, toNavigationId } from "../reading/navigation";
import type { ChapterNavItem } from "../reading/navigation";
import { buildBidirectionalOrder, selectPreemptions } from "../reading/schedulerOrder";
import { createReadingAdapter } from "../sources/readingAdapter";
import type { ReadImage, ReadingAdapter } from "../sources/readingAdapter";
import { startReadingClock } from "../stats/readingClock";
import {
  setImmersive,
  setKeepScreenOn,
  setVolumeKeyPaging,
} from "../platform/shell";
import { useFailureRecovery } from "../platform/networkRecovery";
import ReadingPageMenu from "./ReadingPageMenu";
import ReadingPullContainer from "./ReadingPullContainer";
import { getAppliedTheme, subscribeTheme } from "../settings/theme";
import {
  DEFAULT_READ_IMG_SCALE,
  getContinuousReading,
  getNightFilterSettings,
  getReadImageScale,
  getReadImmersive,
  getReadMaxConcurrency,
  getReadVolumeKeys,
  getReadWheelMultiplier,
  MAX_READ_IMG_SCALE,
  MIN_READ_IMG_SCALE,
  setReadWheelMultiplier,
  subscribeSettings,
} from "../settings/userSettings";

type LoadInfoStats = {
  done: number;
  inFlight: number;
  errors: number;
};

type ProcessedMap = Record<number, { url?: string; error?: string; retries?: number }>;

type Ref<T> = { current: T };

type NightFilter = { brightness: number; warmth: number };
type JumpToPage = (page: number) => void;
type RegisterReadCancel = (chapterId: string, cancel: (() => void) | null) => void;

/**
 * Height of a page that has not been measured yet, used to size the virtual
 * list's placeholders. Vertical manga pages run about 1.4–1.6x their width, and
 * the reader column is `min(900px, viewport - page padding)` — a flat 1060px is
 * calibrated for desktop and overshot a phone page by roughly 2x, which made
 * fast scrolling jump whenever a placeholder got its real height.
 */
function estimatePageHeight(): number {
  const viewport = typeof window === "undefined" ? 412 : window.innerWidth;
  const padding = viewport >= 640 ? 48 : 32;
  const column = Math.max(240, Math.min(900, viewport - padding));
  return Math.round(column * 1.5);
}

type ReadingSchedulerProps = {
  aid: string;
  chapterId: string;
  adapter: ReadingAdapter;
  currentPage: number;
  focusPageRef: Ref<number>;
  jumpPumpRef: Ref<(() => void) | null>;
  recoverRampRef: Ref<(() => void) | null>;
  visibleStart: number;
  visibleEnd: number;
  images: ReadImage[];
  segmentNums: number[] | null;
  processedRef: Ref<ProcessedMap>;
  setProcessed: Dispatch<SetStateAction<ProcessedMap>>;
  objectUrlsByIndex: Ref<Map<number, string>>;
  leavingRef: Ref<boolean>;
  maxConcurrencyRef: Ref<number>;
  requestToken: number;
  onInflightChange: (pages: number[], count: number) => void;
  onRegisterReadCancel: RegisterReadCancel;
};

const ReadingLoadInfo = memo(function ReadingLoadInfo(props: {
  imagesLength: number;
  imgBase: string;
  scrambleId: number | null;
  scrambleError: string;
  segmentReady: boolean;
  stats: LoadInfoStats | null;
  inflightPages: number[];
  errorCount: number;
  onRetryAllErrors: () => void;
}) {
  const [open, setOpen] = useState(false);
  const maxQueuedShow = 6;
  const inflightDisplay = props.inflightPages.slice(0, maxQueuedShow).map((p) => `p${p}`);
  const inflightTotal = props.stats?.inFlight ?? props.inflightPages.length;
  const inflightMore = Math.max(0, inflightTotal - inflightDisplay.length);
  const loadComplete = Boolean(
    props.stats &&
      props.imagesLength > 0 &&
      props.stats.done >= props.imagesLength &&
      props.stats.inFlight === 0 &&
      props.stats.errors === 0,
  );
  useEffect(() => {
    if (open && loadComplete) {
      setOpen(false);
    }
  }, [open, loadComplete]);
  const infoTone = props.errorCount > 0 ? "text-red-200" : loadComplete ? "text-emerald-200" : "text-white";
  return (
    <div className="fixed right-[calc(var(--safe-area-right,0px)+1rem)] top-[calc(var(--safe-area-top,0px)+2.5rem)] z-40 flex flex-col items-end">
      <button
        type="button"
        className="glass-scrim inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs text-white"
        onClick={() => setOpen((v) => !v)}
      >
        <Info className={`h-3.5 w-3.5 ${infoTone}`} />
        {loadComplete ? "加载完成" : "载入信息"}
        {props.errorCount > 0 ? (
          <span className="ml-2 inline-flex items-center gap-1 rounded-full bg-red-500/90 px-2 py-0.5 text-[10px] font-semibold text-white">
            <AlertTriangle className="h-3 w-3" />
            {props.errorCount}
          </span>
        ) : null}
        <span className="ml-2 opacity-75">{open ? "收起" : "展开"}</span>
      </button>
      {open ? (
        <div className="glass mt-2 max-w-[85vw] rounded-xl p-3 text-xs text-zinc-700">
          <div>共 {props.imagesLength} 张（图片域名：{props.imgBase}）</div>
          {props.scrambleId != null ? <div>scramble_id：{props.scrambleId}</div> : null}
          {props.scrambleError ? <div>scramble获取失败：{props.scrambleError}</div> : null}
          <div>{props.segmentReady ? "已计算分割参数" : "计算分割参数中…"}</div>
          {props.segmentReady && props.stats ? (
            <div>
              已完成 {props.stats.done} · 处理中 {props.stats.inFlight} · 错误{" "}
              {props.stats.errors}
            </div>
          ) : null}
          {props.errorCount > 0 ? (
            <button
              type="button"
              className="mt-2 inline-flex items-center gap-1 rounded-md border border-red-200 bg-red-50 px-2 py-1 text-xs text-red-700 hover:bg-red-100"
              onClick={props.onRetryAllErrors}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重试全部错误
            </button>
          ) : null}
          {props.segmentReady && props.inflightPages.length ? (
            <div>
              处理中：【{inflightDisplay.join(",")}
              {inflightMore > 0 ? `…+${inflightMore}` : ""}】
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

const ReadingScheduler = memo(function ReadingScheduler(props: ReadingSchedulerProps) {
  const inFlightKeys = useRef(new Map<number, string>());
  const readKeyRef = useRef<string | null>(null);
  const taskSeqRef = useRef(0);
  const pumpScheduled = useRef<number | null>(null);
  const pumpFnRef = useRef<((focusJump?: boolean) => void) | null>(null);
  const rampLimitRef = useRef(1);
  const additiveCounterRef = useRef(0);

  const emitInflight = useCallback(() => {
    const pages = Array.from(inFlightKeys.current.keys(), (idx) => idx + 1).sort((a, b) => a - b);
    props.onInflightChange(pages, pages.length);
  }, [props.onInflightChange]);

  const clearPump = useCallback(() => {
    if (pumpScheduled.current != null) {
      window.clearTimeout(pumpScheduled.current);
      pumpScheduled.current = null;
    }
  }, []);

  const cancelTask = useCallback((idx: number) => {
    const taskKey = inFlightKeys.current.get(idx);
    if (taskKey === undefined) return;
    inFlightKeys.current.delete(idx);
    void invoke("api_read_cancel", { readKey: taskKey }).catch(() => {});
  }, []);

  const cancelPending = useCallback(() => {
    clearPump();
    for (const idx of inFlightKeys.current.keys()) cancelTask(idx);
  }, [cancelTask, clearPump]);

  useLayoutEffect(() => {
    props.onRegisterReadCancel(props.chapterId, cancelPending);
    return () => {
      cancelPending();
      props.onRegisterReadCancel(props.chapterId, null);
    };
  }, [cancelPending, props.chapterId, props.onRegisterReadCancel]);

  useLayoutEffect(() => {
    emitInflight();
    return cancelPending;
  }, [cancelPending, emitInflight, props.images]);

  const schedulePump = useCallback(() => {
    if (props.leavingRef.current) return;
    if (pumpScheduled.current != null) return;
    pumpScheduled.current = window.setTimeout(() => {
      pumpScheduled.current = null;
      pumpFnRef.current?.();
    }, 0);
  }, [props.leavingRef]);

  const clampRampLimit = useCallback(() => {
    const configuredMax = Math.max(1, props.maxConcurrencyRef.current);
    rampLimitRef.current = Math.max(1, Math.min(configuredMax, rampLimitRef.current));
    return configuredMax;
  }, [props.maxConcurrencyRef]);

  const increaseRampLimit = useCallback(() => {
    const configuredMax = clampRampLimit();
    const prev = rampLimitRef.current;
    if (prev >= configuredMax) return;
    const threshold = Math.min(configuredMax, 4);
    if (prev < threshold) {
      rampLimitRef.current = Math.min(configuredMax, Math.max(1, prev * 2));
      additiveCounterRef.current = 0;
      return;
    }

    additiveCounterRef.current += 1;
    if (additiveCounterRef.current >= prev) {
      rampLimitRef.current = Math.min(configuredMax, prev + 1);
      additiveCounterRef.current = 0;
    }
  }, [clampRampLimit]);

  const decreaseRampLimit = useCallback(() => {
    const configuredMax = clampRampLimit();
    const prev = rampLimitRef.current;
    rampLimitRef.current = Math.max(1, Math.min(configuredMax, Math.floor(prev / 2)));
    additiveCounterRef.current = 0;
  }, [clampRampLimit]);

  const pump = useCallback((focusJump = false) => {
    if (props.leavingRef.current) return;
    clampRampLimit();
    const maxConcurrency = rampLimitRef.current;
    const total = props.images.length;
    const segmentNums = props.segmentNums;
    if (!total || segmentNums?.length !== total) return;

    const order = buildBidirectionalOrder(total, props.focusPageRef.current - 1);
    const pending = order.filter((idx) => {
      const done = props.processedRef.current[idx];
      return !done?.url && !done?.error && !inFlightKeys.current.has(idx);
    });
    const preemptions = selectPreemptions(inFlightKeys.current, pending, order[0], maxConcurrency, focusJump);
    for (const idx of preemptions) cancelTask(idx);
    const available = Math.max(0, maxConcurrency - inFlightKeys.current.size);
    const startNow = pending.slice(0, available);

    for (const idx of startNow) {
      const readKey = (readKeyRef.current ??= makeReadKey(props.aid, props.chapterId));
      const taskKey = `${readKey}:p${idx}:${++taskSeqRef.current}`;
      inFlightKeys.current.set(idx, taskKey);
      const isCurrent = () =>
        !props.leavingRef.current && inFlightKeys.current.get(idx) === taskKey;
      void (async () => {
        try {
          const fileOrUrl = await props.adapter.resolveImage({
            aid: props.aid,
            chapterId: props.chapterId,
            image: props.images[idx],
            index: idx,
            num: Math.max(1, segmentNums[idx]),
            readKey: taskKey,
          });
          if (!isCurrent()) return;
          const objectUrl = fileOrUrl.startsWith("http")
            ? fileOrUrl
            : convertFileSrc(fileOrUrl, "jmcache");
          const prevUrl = props.objectUrlsByIndex.current.get(idx);
          if (prevUrl?.startsWith("blob:")) URL.revokeObjectURL(prevUrl);
          props.objectUrlsByIndex.current.set(idx, objectUrl);
          const retries = props.processedRef.current[idx]?.retries;
          props.processedRef.current = {
            ...props.processedRef.current,
            [idx]: { url: objectUrl, retries },
          };
          props.setProcessed((prev) => ({ ...prev, [idx]: { url: objectUrl, retries } }));
          increaseRampLimit();
        } catch (e) {
          if (!isCurrent()) return;
          const msg = e instanceof Error ? e.message : String(e);
          if (msg === "cancelled") return;
          const retries = props.processedRef.current[idx]?.retries ?? 0;
          props.processedRef.current = {
            ...props.processedRef.current,
            [idx]: { error: msg, retries },
          };
          props.setProcessed((prev) => ({ ...prev, [idx]: { error: msg, retries } }));
          decreaseRampLimit();
        } finally {
          if (inFlightKeys.current.get(idx) === taskKey) {
            inFlightKeys.current.delete(idx);
            emitInflight();
            schedulePump();
          }
        }
      })();
    }
    if (preemptions.length || startNow.length) emitInflight();
  }, [
    cancelTask,
    clampRampLimit,
    decreaseRampLimit,
    emitInflight,
    increaseRampLimit,
    props.adapter,
    props.aid,
    props.chapterId,
    props.focusPageRef,
    props.images,
    props.leavingRef,
    props.objectUrlsByIndex,
    props.processedRef,
    props.segmentNums,
    props.setProcessed,
    schedulePump,
  ]);

  useLayoutEffect(() => {
    pumpFnRef.current = pump;
    props.jumpPumpRef.current = () => pump(true);
    props.recoverRampRef.current = () => {
      const configuredMax = clampRampLimit();
      const target = Math.min(configuredMax, 2);
      if (rampLimitRef.current < target) {
        rampLimitRef.current = target;
        additiveCounterRef.current = 0;
      }
    };
    return () => {
      pumpFnRef.current = null;
      props.jumpPumpRef.current = null;
      props.recoverRampRef.current = null;
    };
  }, [clampRampLimit, props.jumpPumpRef, props.recoverRampRef, pump]);

  useEffect(() => {
    schedulePump();
  }, [
    schedulePump,
    props.segmentNums,
    props.images,
    props.currentPage,
    props.visibleStart,
    props.visibleEnd,
    props.requestToken,
  ]);

  return null;
});


type ChapterMeta = {
  chapterId: string;
  chapterSort?: string;
  chapterName: string;
};

type ReadingImageListProps = {
  aid: string;
  chapterId: string;
  readTitle?: string;
  readAuthor?: string;
  coverUrl?: string;
  startPage?: number;
  images: ReadImage[];
  segmentNums: number[] | null;
  chapterMeta: ChapterMeta;
  effectiveScale: number;
  nightFilter?: NightFilter;
  standalone: boolean;
  defaultItemHeight: number;
  itemGap: number;
  overscan: number;
  processed: ProcessedMap;
  inflightSet: Set<number>;
  pageIndexRef: Ref<number | null>;
  onRetry: (index: number) => void;
  onPageChange: (page: number, focusJump?: boolean) => void;
  onWindowChange: (start: number, end: number) => void;
  onActivePage: (page: number, total: number) => void;
  onRegisterPageJump: (chapterId: string, jump: JumpToPage | null) => void;
};

const ReadingImageList = memo(function ReadingImageList(props: ReadingImageListProps) {
  const {
    listRef,
    windowRange,
    currentPage,
    handleMeasured,
    heightPrefix,
    totalHeight,
    isViewportActive,
    jumpToPage,
  } = useReadingWindow({
    aid: props.aid,
    readTitle: props.readTitle,
    readAuthor: props.readAuthor,
    coverUrl: props.coverUrl,
    startPage: props.startPage,
    imagesLength: props.images.length,
    effectiveScale: props.effectiveScale,
    standalone: props.standalone,
    defaultItemHeight: props.defaultItemHeight,
    itemGap: props.itemGap,
    overscan: props.overscan,
    chapterMeta: props.chapterMeta,
    pageIndexRef: props.pageIndexRef,
    onPageChange: props.onPageChange,
    resetKey: props.chapterId,
  });

  useEffect(() => {
    props.onWindowChange(windowRange.start, windowRange.end);
  }, [props.onWindowChange, windowRange.end, windowRange.start]);

  useEffect(() => {
    if (isViewportActive) props.onActivePage(currentPage, props.images.length);
  }, [currentPage, isViewportActive, props.images.length, props.onActivePage]);

  useLayoutEffect(() => {
    props.onRegisterPageJump(props.chapterId, jumpToPage);
    return () => props.onRegisterPageJump(props.chapterId, null);
  }, [jumpToPage, props.chapterId, props.onRegisterPageJump]);

  const handleVisible = useCallback((_index: number) => {}, []);

  return (
    <div ref={listRef}>
      <div data-reading-image-layer>
        <div style={{ height: `${heightPrefix[windowRange.start] ?? 0}px` }} />
        {props.images.slice(windowRange.start, windowRange.end).map((img, offset) => {
          const idx = windowRange.start + offset;
          const done = props.processed[idx];
          const isQueued = !done?.url && !done?.error && !props.inflightSet.has(idx);
          const height = heightPrefix[idx + 1] - heightPrefix[idx] - props.itemGap;
          const num = props.segmentNums?.[idx] ?? 0;
          return (
            <div key={`${idx}-${img.url}`} style={{ paddingBottom: `${props.itemGap}px` }}>
              <ProcessedImage
                src={img.url}
                num={num}
                alt={`p${idx + 1}`}
                index={idx}
                height={height}
                onVisible={handleVisible}
                onRetry={props.onRetry}
                onMeasured={handleMeasured}
                processedUrl={props.processed[idx]?.url}
                error={props.processed[idx]?.error}
                retries={props.processed[idx]?.retries}
                isQueued={isQueued}
                nightFilter={props.nightFilter}
              />
            </div>
          );
        })}
        <div
          style={{
            height: `${Math.max(0, totalHeight - (heightPrefix[windowRange.end] ?? 0))}px`,
          }}
        />
      </div>
    </div>
  );
});

function isEditingKeyTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName);
}

function getLocalImageScaleKey(aid: string) {
  return `jm_read_image_scale_local_${aid}`;
}

function loadLocalImageScale(aid: string): number | null {
  if (!aid) return null;
  try {
    const raw = localStorage.getItem(getLocalImageScaleKey(aid));
    if (!raw) return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    return Math.min(MAX_READ_IMG_SCALE, Math.max(MIN_READ_IMG_SCALE, n));
  } catch {
    return null;
  }
}

function saveLocalImageScale(aid: string, v: number | null) {
  if (!aid) return;
  try {
    const key = getLocalImageScaleKey(aid);
    if (v == null) {
      localStorage.removeItem(key);
      return;
    }
    const n = Math.min(MAX_READ_IMG_SCALE, Math.max(MIN_READ_IMG_SCALE, v));
    localStorage.setItem(key, String(n));
  } catch {
    // ignore
  }
}

function makeReadKey(aid: string, chapterId: string) {
  const base = `${aid}-${chapterId}-${Date.now()}`;
  try {
    // webview should support crypto, but keep fallback.
    const rand = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(16).slice(2);
    return `${base}-${rand}`;
  } catch {
    return `${base}-${Math.random().toString(16).slice(2)}`;
  }
}

function ProcessedImage(props: {
  src: string;
  num: number;
  alt: string;
  index: number;
  height: number;
  onVisible: (index: number) => void;
  onRetry: (index: number) => void;
  onMeasured: (index: number, height: number) => void;
  processedUrl?: string;
  error?: string;
  retries?: number;
  isQueued: boolean;
  nightFilter?: NightFilter;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const containerClass = props.error
    ? "relative w-full overflow-hidden rounded-md border border-zinc-200 bg-white"
    : "relative w-full overflow-hidden bg-white";
  const containerStyle = { height: `${props.height}px` };

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) props.onVisible(props.index);
        }
      },
      { root: null, rootMargin: "1200px 0px", threshold: 0.01 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [props.index, props.onVisible]);

  if (props.error) {
    const retryCount = props.retries ?? 0;
    const retryNote = `重试次数：${retryCount}`;
    return (
      <div ref={ref} className={containerClass} style={containerStyle}>
        <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-3 text-sm text-red-600">
          <div>图片加载失败：{props.error}</div>
          <div className="text-xs text-red-500">{retryNote}</div>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-md border border-red-200 bg-white px-2 py-1 text-xs text-red-600 hover:bg-red-50"
            onClick={() => props.onRetry(props.index)}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            重试
          </button>
        </div>
      </div>
    );
  }

  if (!props.processedUrl) {
    return (
      <div
        ref={ref}
        className={containerClass}
        style={containerStyle}
      >
        <div className="flex h-full w-full items-center justify-between p-3 text-sm text-zinc-600">
          <div>图片处理中…</div>
          <div>{props.isQueued ? "队列中" : "等待进入首屏/可视区"}</div>
        </div>
      </div>
    );
  }

  return (
    // `pointer-events-none` on the image: Android pops its own "save image /
    // search image" sheet on a long press, and `draggable` only covers the
    // desktop drag (`-webkit-touch-callout` is ignored there). Taps still reach
    // the reader's zoom handling.
    <div ref={ref} data-reading-image className={`${containerClass} isolate`} style={containerStyle}>
      <img
        src={props.processedUrl}
        loading="lazy"
        decoding="async"
        className="pointer-events-none h-full w-full object-contain"
        alt={props.alt}
        draggable={false}
        style={{ filter: props.nightFilter ? `brightness(${props.nightFilter.brightness})` : undefined }}
        onDragStart={(e) => e.preventDefault()}
        onLoad={(e) => {
          const img = e.currentTarget;
          if (img.naturalWidth && img.naturalHeight) {
            const ratio = img.naturalHeight / img.naturalWidth;
            const width = ref.current?.clientWidth ?? img.clientWidth;
            const next = Math.max(1, Math.round(width * ratio));
            props.onMeasured(props.index, next);
          }
        }}
      />
      {props.nightFilter && props.nightFilter.warmth > 0 ? (
        <div
          aria-hidden="true"
          className="jm-reading-warmth pointer-events-none absolute inset-0"
          style={{ opacity: props.nightFilter.warmth }}
        />
      ) : null}
    </div>
  );
}

function useReadSettingsState(aid: string) {
  const wheelMultiplierRef = useRef<number>(getReadWheelMultiplier());
  const maxConcurrencyRef = useRef<number>(getReadMaxConcurrency());
  const [wheelMultiplier, setWheelMultiplier] = useState(() => getReadWheelMultiplier());
  const [globalScale, setGlobalScale] = useState(() => getReadImageScale());
  const [localScale, setLocalScale] = useState<number | null>(() => loadLocalImageScale(aid));
  const [continuousReading, setContinuousReadingState] = useState(() => getContinuousReading());
  const [nightFilterSettings, setNightFilterSettings] = useState(getNightFilterSettings);
  const [theme, setTheme] = useState(getAppliedTheme);
  const nightFilter = useMemo<NightFilter | undefined>(() => {
    if (theme !== "dark" || !nightFilterSettings.nightFilterEnabled) return undefined;
    return {
      brightness: nightFilterSettings.nightFilterBrightness,
      warmth: nightFilterSettings.nightFilterWarmth,
    };
  }, [nightFilterSettings, theme]);

  const effectiveScale = useMemo(
    () => localScale ?? globalScale ?? DEFAULT_READ_IMG_SCALE,
    [globalScale, localScale],
  );

  const handleLocalScaleChange = useCallback(
    (v: number) => {
      setLocalScale(v);
      saveLocalImageScale(aid, v);
    },
    [aid],
  );

  const handleLocalScaleReset = useCallback(() => {
    setLocalScale(DEFAULT_READ_IMG_SCALE);
    saveLocalImageScale(aid, DEFAULT_READ_IMG_SCALE);
  }, [aid]);

  const handleLocalScaleFollow = useCallback(() => {
    setLocalScale(null);
    saveLocalImageScale(aid, null);
  }, [aid]);

  const handleWheelMultiplierChange = useCallback((v: number) => {
    setWheelMultiplier(v);
    setReadWheelMultiplier(v);
  }, []);

  useEffect(() => {
    wheelMultiplierRef.current = getReadWheelMultiplier();
    maxConcurrencyRef.current = getReadMaxConcurrency();
    return subscribeSettings(() => {
      wheelMultiplierRef.current = getReadWheelMultiplier();
      maxConcurrencyRef.current = getReadMaxConcurrency();
      setGlobalScale(getReadImageScale());
      setWheelMultiplier(getReadWheelMultiplier());
      setContinuousReadingState(getContinuousReading());
      setNightFilterSettings(getNightFilterSettings());
    });
  }, []);

  useEffect(() => subscribeTheme(() => setTheme(getAppliedTheme())), []);

  return {
    wheelMultiplierRef,
    maxConcurrencyRef,
    wheelMultiplier,
    localScale,
    setLocalScale,
    effectiveScale,
    handleLocalScaleChange,
    handleLocalScaleReset,
    handleLocalScaleFollow,
    handleWheelMultiplierChange,
    continuousReading,
    nightFilter,
  };
}

function useInflightTracker() {
  const [inflightPages, setInflightPages] = useState<number[]>([]);
  const [inflightCount, setInflightCount] = useState(0);

  const handleInflightChange = useCallback((pages: number[], count: number) => {
    setInflightCount((prev) => (prev === count ? prev : count));
    setInflightPages((prev) => {
      if (prev.length === pages.length && prev.every((v, i) => v === pages[i])) return prev;
      return pages;
    });
  }, []);

  const inflightSet = useMemo(() => {
    return new Set(inflightPages.map((p) => p - 1));
  }, [inflightPages]);

  return { inflightPages, inflightCount, inflightSet, handleInflightChange };
}

function useLoadInfoStats(
  processed: ProcessedMap,
  inflightCount: number,
  segmentNums: number[] | null,
) {
  const processedStats = useMemo(() => {
    let done = 0;
    let errors = 0;
    for (const v of Object.values(processed)) {
      if (v.url) done += 1;
      if (v.error) errors += 1;
    }
    return { done, errors };
  }, [processed]);

  const loadInfoStats = useMemo<LoadInfoStats | null>(() => {
    if (!segmentNums) return null;
    return { done: processedStats.done, inFlight: inflightCount, errors: processedStats.errors };
  }, [inflightCount, processedStats, segmentNums]);

  return { loadInfoStats, errorCount: processedStats.errors };
}

function useChapterLoad(params: {
  aid: string;
  chapterId: string;
  adapter: ReadingAdapter;
  showToast: (payload: { ok: boolean; text: string }) => void;
  onAuthExpired?: () => Promise<boolean>;
}) {
  const [raw, setRaw] = useState<unknown>(null);
  const [resolvedChapterId, setResolvedChapterId] = useState(params.chapterId);
  const [images, setImages] = useState<ReadImage[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [scrambleId, setScrambleId] = useState<number | null>(null);
  const [scrambleError, setScrambleError] = useState<string>("");
  const [segmentNums, setSegmentNums] = useState<number[] | null>(null);
  const chapterLoadToken = useRef(0);

  // Everything source-specific — which images exist, their order, how each one
  // becomes renderable, and the offline replay — lives behind the adapter.
  const loadChapter = useCallback(async () => {
    const token = ++chapterLoadToken.current;
    setLoading(true);
    setLoadFailed(false);
    setScrambleError("");
    try {
      const request = () => params.adapter.loadSegment({
        aid: params.aid,
        chapterId: params.chapterId,
      });
      const result = params.onAuthExpired
        ? await retryAfterAuthRefresh(request, async () => {
            if (token !== chapterLoadToken.current) return false;
            const refreshed = await params.onAuthExpired?.();
            return Boolean(refreshed) && token === chapterLoadToken.current;
          })
        : await request();
      if (token !== chapterLoadToken.current) return;
      setRaw(result.raw);
      setResolvedChapterId(result.chapterId ?? params.chapterId);
      setImages(result.images);
      setScrambleId(result.scrambleId);
      setSegmentNums(result.segmentNums);
      setLoadFailed(!result.raw || result.images.length === 0);
    } catch (e) {
      if (token !== chapterLoadToken.current) return;
      const msg = e instanceof Error ? e.message : String(e);
      params.showToast({ ok: false, text: `章节加载失败：${msg}` });
      setRaw(null);
      setImages([]);
      setScrambleId(null);
      setSegmentNums(null);
      setLoadFailed(true);
    } finally {
      if (token === chapterLoadToken.current) setLoading(false);
    }
  }, [params.adapter, params.aid, params.chapterId, params.onAuthExpired, params.showToast]);

  useEffect(() => {
    setRaw(null);
    setImages([]);
    setLoadFailed(false);
    setScrambleId(null);
    setScrambleError("");
    setSegmentNums(null);
  }, [params.chapterId]);

  useEffect(() => {
    void loadChapter();
    return () => {
      chapterLoadToken.current += 1;
    };
  }, [loadChapter]);

  useEffect(() => {
    if (!images.length || scrambleId == null) return;
    if (segmentNums?.length === images.length) return;
    let cancelled = false;
    const run = async () => {
      try {
        const nums = await params.adapter.computeSegmentNums({
          aid: params.aid,
          chapterId: resolvedChapterId,
          scrambleId,
          images,
          raw,
        });
        if (cancelled) return;
        setSegmentNums(nums?.length === images.length ? nums : images.map(() => 1));
      } catch (e) {
        if (cancelled) return;
        const msg = e instanceof Error ? e.message : String(e);
        setScrambleError(msg);
        // The scheduler needs a full-length array before it starts, and seed 1
        // is a no-op for the backend, so a failed lookup still lets pages load.
        setSegmentNums(images.map(() => 1));
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [images, params.adapter, params.aid, raw, resolvedChapterId, scrambleId, segmentNums]);

  return { chapter: raw, images, loading, loadFailed, scrambleId, scrambleError, segmentNums, loadChapter };
}

function useReadingWindow(params: {
  aid: string;
  readTitle?: string;
  readAuthor?: string;
  coverUrl?: string;
  startPage?: number;
  imagesLength: number;
  effectiveScale: number;
  standalone: boolean;
  defaultItemHeight: number;
  itemGap: number;
  overscan: number;
  chapterMeta: ChapterMeta;
  pageIndexRef: Ref<number | null>;
  onPageChange: (page: number, focusJump?: boolean) => void;
  resetKey: string;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [windowRange, setWindowRange] = useState<{ start: number; end: number }>(() => ({
    start: 0,
    end: 0,
  }));
  const [currentPage, setCurrentPage] = useState(1);
  const currentPageRef = useRef(currentPage);
  const [isViewportActive, setIsViewportActive] = useState(false);
  const [itemBaseHeights, setItemBaseHeights] = useState<Record<number, number>>({});
  const savePageTimerRef = useRef<number | null>(null);
  /**
   * The progress write that is still waiting out the debounce window. Android
   * freezes timers once the WebView is backgrounded — and a kill runs no
   * cleanup at all — so the pending write is kept as a closure (`visibilitychange`,
   * `pagehide` and unmount flush it) instead of being dropped by `clearTimeout`.
   */
  const pendingPageWriteRef = useRef<(() => void) | null>(null);
  const initialScrollDoneRef = useRef(false);
  const viewportActiveRef = useRef(false);
  const pageJumpRef = useRef<{ page: number; top: number; smooth: boolean } | null>(null);

  const heightPrefix = useMemo<number[]>(() => {
    const prefix = new Array(params.imagesLength + 1);
    prefix[0] = 0;
    // Estimate unmeasured pages using the lowest-index measured page.
    const fallback = Object.values(itemBaseHeights)[0] ?? params.defaultItemHeight;
    for (let i = 0; i < params.imagesLength; i += 1) {
      const base = itemBaseHeights[i] ?? fallback;
      const scaled = Math.max(1, Math.round(base * params.effectiveScale));
      prefix[i + 1] = prefix[i] + scaled + params.itemGap;
    }
    return prefix;
  }, [itemBaseHeights, params.defaultItemHeight, params.effectiveScale, params.imagesLength, params.itemGap]);

  const totalHeight = heightPrefix[params.imagesLength] ?? 0;

  const handleMeasured = useCallback((index: number, height: number) => {
    setItemBaseHeights((prev) => (prev[index] === height ? prev : { ...prev, [index]: height }));
  }, []);

  const getPageTop = useCallback((page: number) => {
    const offset = heightPrefix[page - 1] ?? 0;
    return (listRef.current?.getBoundingClientRect().top ?? 0) + window.scrollY + offset;
  }, [heightPrefix]);
  const getPageScrollTop = useCallback((page: number) => {
    const viewportHeight = window.innerHeight;
    const maxTop = (document.scrollingElement?.scrollHeight ?? 0) - viewportHeight;
    const pageTop = Math.ceil(getPageTop(page));
    // Continuous reading uses the viewport center to pick the active chapter.
    // Keep it inside this chapter when jumping to a short page near its end.
    const lastActiveTop = params.standalone
      ? maxTop
      : Math.ceil(getPageTop(params.imagesLength + 1) - viewportHeight / 2) - 1;
    return Math.max(0, Math.min(maxTop, pageTop, lastActiveTop));
  }, [getPageTop, params.imagesLength, params.standalone]);

  const jumpToPage = useCallback((page: number, initial = false) => {
    if (!params.imagesLength || !listRef.current) return;
    const target = Math.max(1, Math.min(params.imagesLength, Math.trunc(page) || 1));
    const focusJump = Math.abs(target - currentPageRef.current) > 2;
    const behavior = initial || focusJump ? "instant" : "smooth";
    const top = getPageScrollTop(target);
    const smooth = behavior === "smooth" && Math.abs(window.scrollY - top) > 1;
    pageJumpRef.current = { page: target, top, smooth };
    currentPageRef.current = target;
    setCurrentPage(target);
    params.onPageChange(target, focusJump);
    window.scrollTo({ top, behavior });
    // Also recalculate when multiple pages fit at the current scroll position.
    if (Math.abs(window.scrollY - top) < 1) window.dispatchEvent(new Event("scroll"));
  }, [getPageScrollTop, params.imagesLength, params.onPageChange]);

  const previousLayoutRef = useRef({ heightPrefix, itemBaseHeights, resetKey: params.resetKey });
  useLayoutEffect(() => {
    const previous = previousLayoutRef.current;
    previousLayoutRef.current = { heightPrefix, itemBaseHeights, resetKey: params.resetKey };
    if (
      previous.itemBaseHeights === itemBaseHeights ||
      previous.resetKey !== params.resetKey ||
      previous.heightPrefix.length !== heightPrefix.length ||
      (!params.standalone && !viewportActiveRef.current) ||
      window.scrollY <= 0
    ) return;

    const anchorIndex = currentPageRef.current - 1;
    // Subtract the full prefix so changes to the fallback height are included.
    const delta = heightPrefix[anchorIndex] - previous.heightPrefix[anchorIndex];
    if (!delta) return;

    const jump = pageJumpRef.current;
    const maxTop = (document.scrollingElement?.scrollHeight ?? 0) - window.innerHeight;
    const scrollY = window.scrollY;
    // Shrinking the list can clamp scrollY before we can apply the delta.
    const atClampedJump = jump && !jump.smooth && jump.top > maxTop && Math.abs(scrollY - maxTop) <= 1;
    if (jump && (atClampedJump || Math.abs(scrollY - jump.top) <= 1)) {
      const top = getPageScrollTop(jump.page);
      pageJumpRef.current = { ...jump, top, smooth: false };
      window.scrollBy({ top: top - scrollY, left: 0, behavior: "instant" });
    } else if (!jump?.smooth) {
      window.scrollBy({ top: delta, left: 0, behavior: "instant" });
    }
  }, [getPageScrollTop, heightPrefix, itemBaseHeights, params.resetKey, params.standalone]);

  useLayoutEffect(() => {
    const settlePageJump = () => {
      const jump = pageJumpRef.current;
      if (!jump) return;
      // The smooth scroll may have loaded and measured previously virtual pages.
      const top = getPageScrollTop(jump.page);
      if (Math.abs(window.scrollY - top) <= 1) {
        pageJumpRef.current = { ...jump, top, smooth: false };
      } else if (Math.abs(window.scrollY - jump.top) <= 1) {
        pageJumpRef.current = { ...jump, top, smooth: false };
        window.scrollTo({ top, behavior: "instant" });
      } else {
        pageJumpRef.current = null;
      }
      window.dispatchEvent(new Event("scroll"));
    };
    window.addEventListener("scrollend", settlePageJump);
    return () => window.removeEventListener("scrollend", settlePageJump);
  }, [getPageScrollTop]);

  useEffect(() => {
    setItemBaseHeights({});
    setWindowRange({ start: 0, end: 0 });
    currentPageRef.current = 1;
    setCurrentPage(1);
    setIsViewportActive(false);
    viewportActiveRef.current = false;
    initialScrollDoneRef.current = false;
    pageJumpRef.current = null;
  }, [params.resetKey]);

  useEffect(() => {
    let raf = 0;
    const recompute = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const total = params.imagesLength;
        if (!total) {
          setWindowRange({ start: 0, end: 0 });
          return;
        }
        const el = listRef.current;
        if (!el) {
          setWindowRange({ start: 0, end: Math.min(total, params.overscan * 2) });
          return;
        }
        const rect = el.getBoundingClientRect();
        const listTop = rect.top + window.scrollY;
        const y = window.scrollY;
        const viewportH = window.innerHeight;
        const visibleTop = Math.max(0, y - listTop);
        const visibleBottom = Math.max(0, y + viewportH - listTop);
        const listBottom = listTop + totalHeight;
        const viewportCenter = y + viewportH / 2;
        const active = params.standalone || (viewportCenter >= listTop && viewportCenter < listBottom);
        const becameActive = active && !viewportActiveRef.current;
        viewportActiveRef.current = active;
        setIsViewportActive((prev) => (prev === active ? prev : active));

        const findIndex = (offset: number) => {
          let lo = 0;
          let hi = total;
          while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2);
            if (heightPrefix[mid + 1] <= offset) {
              lo = mid + 1;
            } else {
              hi = mid;
            }
          }
          return Math.min(total - 1, Math.max(0, lo));
        };

        const startIdx = findIndex(visibleTop);
        const endIdx = findIndex(visibleBottom);
        let start = Math.max(0, startIdx - params.overscan);
        let end = Math.min(total, endIdx + params.overscan + 1);
        if (end <= start) end = Math.min(total, start + 1);
        setWindowRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));

        const jump = pageJumpRef.current;
        const atJump = jump && Math.abs(y - jump.top) <= 1;
        if (jump && !atJump && !jump.smooth) pageJumpRef.current = null;
        const nextPage = jump && (jump.smooth || (atJump && jump.page >= startIdx + 1 && jump.page <= endIdx + 1))
          ? jump.page
          : startIdx + 1;
        if (active && nextPage !== currentPageRef.current) {
          currentPageRef.current = nextPage;
          setCurrentPage(nextPage);
          params.onPageChange(nextPage);
        }
        if (active && (becameActive || nextPage !== params.pageIndexRef.current)) {
          params.pageIndexRef.current = nextPage;
          if (savePageTimerRef.current) window.clearTimeout(savePageTimerRef.current);
          const entry: ReadProgress = {
            aid: params.aid,
            source: "jm",
            updatedAt: Date.now(),
            title: params.readTitle,
            author: params.readAuthor,
            coverUrl: params.coverUrl || undefined,
            chapterId: params.chapterMeta.chapterId,
            chapterSort: params.chapterMeta.chapterSort,
            chapterName: params.chapterMeta.chapterName,
            pageIndex: nextPage,
          };
          const uid = readerUid();
          pendingPageWriteRef.current = () => {
            if (uid !== readerUid()) return;
            try {
              upsertReadProgress(entry);
              void (async () => {
                try {
                  const { invoke } = await import("@tauri-apps/api/core");
                  await invoke("api_read_progress_upsert", { uid, entry });
                } catch {
                  // ignore
                }
              })();
            } catch {
              // ignore
            }
          };
          savePageTimerRef.current = window.setTimeout(() => {
            savePageTimerRef.current = null;
            const write = pendingPageWriteRef.current;
            pendingPageWriteRef.current = null;
            write?.();
          }, 400);
        }
      });
    };

    recompute();
    window.addEventListener("scroll", recompute, { passive: true });
    window.addEventListener("resize", recompute);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener("scroll", recompute);
      window.removeEventListener("resize", recompute);
    };
  }, [
    heightPrefix,
    params.aid,
    params.chapterMeta.chapterId,
    params.chapterMeta.chapterName,
    params.chapterMeta.chapterSort,
    params.coverUrl,
    params.imagesLength,
    params.onPageChange,
    params.overscan,
    params.pageIndexRef,
    params.readTitle,
    params.readAuthor,
    params.standalone,
    totalHeight,
  ]);

  useEffect(() => {
    if (!params.startPage || params.startPage <= 1) return;
    if (initialScrollDoneRef.current) return;
    if (params.imagesLength === 0) return;
    initialScrollDoneRef.current = true;
    jumpToPage(params.startPage, true);
  }, [jumpToPage, params.imagesLength, params.startPage]);

  useEffect(() => {
    const flush = () => {
      if (savePageTimerRef.current) {
        window.clearTimeout(savePageTimerRef.current);
        savePageTimerRef.current = null;
      }
      const write = pendingPageWriteRef.current;
      pendingPageWriteRef.current = null;
      write?.();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      // Walking away is as final as a kill: write whatever is still pending.
      flush();
    };
  }, []);

  return {
    listRef,
    windowRange,
    currentPage,
    handleMeasured,
    heightPrefix,
    totalHeight,
    isViewportActive,
    jumpToPage,
  };
}

type ReadingSegmentActivity = {
  chapterId: string;
  chapterTitle: string;
  page: number;
  total: number;
};

const ReadingChapterSegment = memo(function ReadingChapterSegment(props: {
  aid: string;
  adapter: ReadingAdapter;
  chapterItem: ChapterNavItem;
  startPage?: number;
  readTitle: string;
  readAuthor?: string;
  coverUrl: string;
  effectiveScale: number;
  nightFilter?: NightFilter;
  active: boolean;
  showBoundary: boolean;
  leavingRef: Ref<boolean>;
  maxConcurrencyRef: Ref<number>;
  showToast: (payload: { ok: boolean; text: string }) => void;
  onAuthExpired?: () => Promise<boolean>;
  onActivity: (activity: ReadingSegmentActivity) => void;
  onRegisterReload: (chapterId: string, reload: (() => Promise<void>) | null) => void;
  onRegisterReadCancel: RegisterReadCancel;
  onRegisterPageJump: (chapterId: string, jump: JumpToPage | null) => void;
  sectionRef: (chapterId: string, node: HTMLElement | null) => void;
}) {
  const chapterId = toNavigationId(props.chapterItem.id);
  const chapterTitle = formatChapterTitle(props.chapterItem);
  const pageIndexRef = useRef<number | null>(null);
  const [processed, setProcessed] = useState<ProcessedMap>({});
  const processedRef = useRef(processed);
  const objectUrlsByIndex = useRef<Map<number, string>>(new Map());
  const segmentConcurrencyRef = useRef(1);
  const { inflightPages, inflightCount, inflightSet, handleInflightChange } =
    useInflightTracker();
  const [pumpToken, setPumpToken] = useState(0);
  const [visibleWindow, setVisibleWindow] = useState({ start: 0, end: 0 });
  const [currentPage, setCurrentPage] = useState(props.startPage ?? 1);
  const focusPageRef = useRef(currentPage);
  const jumpPumpRef = useRef<(() => void) | null>(null);
  const recoverRampRef = useRef<(() => void) | null>(null);

  segmentConcurrencyRef.current = props.active
    ? Math.max(1, props.maxConcurrencyRef.current)
    : 1;

  const chapterMeta = useMemo<ChapterMeta>(
    () => ({
      chapterId,
      chapterSort: props.chapterItem.sort != null ? String(props.chapterItem.sort) : undefined,
      chapterName: props.chapterItem.name ?? chapterTitle,
    }),
    [chapterId, chapterTitle, props.chapterItem.name, props.chapterItem.sort],
  );
  const { chapter, images, loading, loadFailed, scrambleId, scrambleError, segmentNums, loadChapter } =
    useChapterLoad({
      aid: props.aid,
      chapterId,
      adapter: props.adapter,
      showToast: props.showToast,
      onAuthExpired: props.onAuthExpired,
    });
  const { loadInfoStats, errorCount } = useLoadInfoStats(processed, inflightCount, segmentNums);

  useEffect(() => {
    if (props.active) setPumpToken((value) => value + 1);
  }, [props.active]);

  useEffect(() => {
    processedRef.current = processed;
  }, [processed]);

  useEffect(() => {
    props.onRegisterReload(chapterId, loadChapter);
    return () => props.onRegisterReload(chapterId, null);
  }, [chapterId, loadChapter, props.onRegisterReload]);

  useEffect(() => {
    return () => {
      for (const url of objectUrlsByIndex.current.values()) {
        if (url.startsWith("blob:")) URL.revokeObjectURL(url);
      }
      objectUrlsByIndex.current.clear();
    };
  }, []);

  const handlePageChange = useCallback((page: number, focusJump?: boolean) => {
    focusPageRef.current = page;
    setCurrentPage(page);
    if (focusJump) jumpPumpRef.current?.();
  }, []);

  const handleWindowChange = useCallback((start: number, end: number) => {
    setVisibleWindow((prev) =>
      prev.start === start && prev.end === end ? prev : { start, end },
    );
  }, []);

  const onRetry = useCallback((index: number) => {
    setProcessed((prev) => {
      const current = prev[index] ?? {};
      return {
        ...prev,
        [index]: { ...current, error: undefined, retries: (current.retries ?? 0) + 1 },
      };
    });
    setPumpToken((value) => value + 1);
  }, []);

  const handleRetryAllErrors = useCallback(() => {
    if (errorCount === 0) return;
    setProcessed((prev) => {
      let changed = false;
      const next: ProcessedMap = { ...prev };
      for (const [key, value] of Object.entries(prev)) {
        if (!value?.error) continue;
        next[Number(key)] = {
          ...value,
          error: undefined,
          retries: (value.retries ?? 0) + 1,
        };
        changed = true;
      }
      return changed ? next : prev;
    });
    setPumpToken((value) => value + 1);
  }, [errorCount]);

  useFailureRecovery({
    hasFailure: loadFailed || errorCount > 0,
    busy: loading || (errorCount === 0 && inflightCount > 0),
    onRecover: (kind) => {
      if (props.leavingRef.current) return;
      if (loadFailed) {
        void loadChapter();
        return;
      }
      if (errorCount > 0) {
        if (kind === "network") {
          recoverRampRef.current?.();
        }
        handleRetryAllErrors();
      }
    },
    enableDelayedRetry: props.active,
  });

  const handleActivePage = useCallback(
    (page: number, total: number) => {
      props.onActivity({ chapterId, chapterTitle, page, total });
    },
    [chapterId, chapterTitle, props.onActivity],
  );

  return (
    <section
      ref={(node) => props.sectionRef(chapterId, node)}
      data-reading-chapter={chapterId}
      data-reading-active={props.active ? "true" : "false"}
      className="relative scroll-mt-4"
    >
      {props.showBoundary ? (
        <div className="pointer-events-none sticky top-[calc(var(--safe-area-top,0px)+0.5rem)] z-20 mb-2 flex justify-center">
          <div className="rounded-pill bg-black/60 px-3 py-1 text-[11px] text-white shadow backdrop-blur">
            {chapterTitle}
          </div>
        </div>
      ) : null}

      <ReadingScheduler
        aid={props.aid}
        chapterId={chapterId}
        adapter={props.adapter}
        currentPage={currentPage}
        focusPageRef={focusPageRef}
        jumpPumpRef={jumpPumpRef}
        recoverRampRef={recoverRampRef}
        visibleStart={visibleWindow.start}
        visibleEnd={visibleWindow.end}
        images={images}
        segmentNums={segmentNums}
        processedRef={processedRef}
        setProcessed={setProcessed}
        objectUrlsByIndex={objectUrlsByIndex}
        leavingRef={props.leavingRef}
        maxConcurrencyRef={segmentConcurrencyRef}
        requestToken={pumpToken}
        onInflightChange={handleInflightChange}
        onRegisterReadCancel={props.onRegisterReadCancel}
      />

      {loading ? (
        <div className="rounded-lg bg-white p-3 text-sm text-zinc-600">
          <Loading />
        </div>
      ) : null}

      {!loading && (!chapter || images.length === 0) ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-zinc-200 bg-surface p-3 text-sm text-zinc-700">
          <span>{chapter ? "没有图片数据（chapter.images 为空），可能是当前节点异常或登录态波动" : "章节加载失败"}</span>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-md border border-zinc-200 px-2 py-1 hover:bg-zinc-100"
            onClick={() => void loadChapter()}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            重新加载
          </button>
        </div>
      ) : null}

      {props.active && !loading && chapter && images.length ? (
        <ReadingLoadInfo
          imagesLength={images.length}
          imgBase={getImgBase()}
          scrambleId={scrambleId}
          scrambleError={scrambleError}
          segmentReady={Boolean(segmentNums)}
          stats={loadInfoStats}
          inflightPages={inflightPages}
          errorCount={errorCount}
          onRetryAllErrors={handleRetryAllErrors}
        />
      ) : null}

      <ReadingImageList
        aid={props.aid}
        chapterId={chapterId}
        readTitle={props.readTitle}
        readAuthor={props.readAuthor}
        coverUrl={props.coverUrl}
        startPage={props.startPage}
        images={images}
        segmentNums={segmentNums}
        chapterMeta={chapterMeta}
        effectiveScale={props.effectiveScale}
        nightFilter={props.nightFilter}
        standalone={!props.showBoundary}
        defaultItemHeight={estimatePageHeight()}
        itemGap={0}
        overscan={12}
        processed={processed}
        inflightSet={inflightSet}
        pageIndexRef={pageIndexRef}
        onRetry={onRetry}
        onPageChange={handlePageChange}
        onWindowChange={handleWindowChange}
        onActivePage={handleActivePage}
        onRegisterPageJump={props.onRegisterPageJump}
      />
    </section>
  );
});

export default function ReadingPage(props: {
  session: Session;
  aid: string;
  chapterId: string;
  chapterTitle: string;
  chapters: ChapterNavItem[];
  startPage?: number;
  backLabel?: string;
  /** Pre-built adapter; when omitted the JM one is created. */
  adapter?: ReadingAdapter;
  onAuthExpired?: () => Promise<boolean>;
  onBack: () => void;
  onGoHome: () => void;
  onOpenChapter: (chapterId: string, chapterTitle: string) => void;
}) {
  const {
    wheelMultiplierRef,
    maxConcurrencyRef,
    wheelMultiplier,
    localScale,
    setLocalScale,
    effectiveScale,
    handleLocalScaleChange,
    handleLocalScaleReset,
    handleLocalScaleFollow,
    handleWheelMultiplierChange,
    continuousReading,
    nightFilter,
  } = useReadSettingsState(props.aid);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const resetZoomRef = useRef<(() => void) | null>(null);
  const leavingRef = useRef(false);
  const sectionRefs = useRef(new Map<string, HTMLElement>());
  const reloadRefs = useRef(new Map<string, () => Promise<void>>());
  const pageJumpRefs = useRef(new Map<string, JumpToPage>());
  const cancelReadsRef = useRef(new Map<string, () => void>());
  const pendingAnchorRef = useRef<{ chapterId: string; top: number } | null>(null);
  const pendingScrollChapterRef = useRef<string | null>(null);
  const [volumeKeys, setVolumeKeys] = useState(() => getReadVolumeKeys());
  const [immersive, setImmersiveState] = useState(() => getReadImmersive());
  const [albumMeta, setAlbumMeta] = useState<{ title: string; author: string } | null>(null);
  const { showToast } = useToast();

  // One adapter drives every segment in this reader, so nothing else about the
  // scrolling or preloading machinery depends on it.
  const cookiesRef = useRef(props.session.cookies);
  cookiesRef.current = props.session.cookies;
  const adapter = useMemo(
    () => props.adapter ?? createReadingAdapter({ getCookies: () => cookiesRef.current }),
    [props.adapter],
  );

  const sortedChapters = useMemo(() => {
    const seen = new Set<string>();
    const list = (Array.isArray(props.chapters) ? props.chapters : [])
      .filter((chapter) => {
        const id = toNavigationId(chapter.id);
        if (!id || seen.has(id)) return false;
        seen.add(id);
        return true;
      })
      .sort((a, b) => Number(a.sort ?? 0) - Number(b.sort ?? 0));
    if (!seen.has(props.chapterId)) {
      list.push({ id: props.chapterId, sort: list.length + 1, name: props.chapterTitle });
    }
    return list;
  }, [props.chapterId, props.chapterTitle, props.chapters]);

  const chapterSignature = useMemo(
    () => sortedChapters.map((chapter) => toNavigationId(chapter.id)).join("\u0000"),
    [sortedChapters],
  );
  const routeChapterIndex = useMemo(
    () =>
      Math.max(
        0,
        sortedChapters.findIndex((chapter) => toNavigationId(chapter.id) === props.chapterId),
      ),
    [props.chapterId, sortedChapters],
  );
  const initialSegmentIndices = useMemo(() => {
    if (!continuousReading || routeChapterIndex >= sortedChapters.length - 1) {
      return [routeChapterIndex];
    }
    return [routeChapterIndex, routeChapterIndex + 1];
  }, [continuousReading, routeChapterIndex, sortedChapters.length]);
  const [segmentIndices, setSegmentIndices] = useState<number[]>(initialSegmentIndices);
  const segmentIndicesRef = useRef(segmentIndices);
  const [activeActivity, setActiveActivity] = useState<ReadingSegmentActivity>({
    chapterId: props.chapterId,
    chapterTitle: props.chapterTitle,
    page: 1,
    total: 0,
  });

  const chapterWindow = useCallback(
    (centerIndex: number) => {
      const start = Math.max(0, centerIndex - 1);
      const end = Math.min(sortedChapters.length - 1, centerIndex + 1);
      const next: number[] = [];
      for (let index = start; index <= end; index += 1) next.push(index);
      return next;
    },
    [sortedChapters.length],
  );

  const commitSegmentIndices = useCallback((next: number[], anchorChapterId?: string) => {
    const prev = segmentIndicesRef.current;
    if (prev.length === next.length && prev.every((value, index) => value === next[index])) return;
    if (anchorChapterId) {
      const node = sectionRefs.current.get(anchorChapterId);
      if (node) {
        pendingAnchorRef.current = {
          chapterId: anchorChapterId,
          top: node.getBoundingClientRect().top,
        };
      }
    }
    segmentIndicesRef.current = next;
    setSegmentIndices(next);
  }, []);

  useLayoutEffect(() => {
    const scrollChapter = pendingScrollChapterRef.current;
    if (scrollChapter) {
      const node = sectionRefs.current.get(scrollChapter);
      if (node) {
        pendingScrollChapterRef.current = null;
        pendingAnchorRef.current = null;
        node.scrollIntoView({ behavior: "smooth", block: "start" });
      }
      return;
    }

    const anchor = pendingAnchorRef.current;
    if (!anchor) return;
    pendingAnchorRef.current = null;
    const node = sectionRefs.current.get(anchor.chapterId);
    if (!node) return;
    const delta = node.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) >= 1) window.scrollBy({ top: delta, left: 0, behavior: "instant" });
    // A prepended chapter starts as a loading placeholder. Track its later
    // height changes in document coordinates, independent of the user's scroll.
    let offset = node.getBoundingClientRect().top + window.scrollY;
    const adjustOffset = () => {
      const next = node.getBoundingClientRect().top + window.scrollY;
      const shift = next - offset;
      offset = next;
      if (Math.abs(shift) >= 1) window.scrollBy({ top: shift, behavior: "instant" });
    };
    // React can replace the placeholder before the next animation frame.
    // Correct the scroll position before the viewport check selects a chapter.
    const mutations = new MutationObserver(adjustOffset);
    const observer = new ResizeObserver(adjustOffset);
    for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (!sibling.hasAttribute("data-reading-chapter")) continue;
      observer.observe(sibling);
      mutations.observe(sibling, {
        subtree: true, childList: true, attributeFilter: ["style", "class"],
      });
    }
    return () => {
      observer.disconnect();
      mutations.disconnect();
    };
  }, [segmentIndices]);

  const routeKey = props.aid + "\u0000" + props.chapterId + "\u0000" + chapterSignature;
  const previousRouteKeyRef = useRef(routeKey);
  useLayoutEffect(() => {
    if (previousRouteKeyRef.current === routeKey) return;
    previousRouteKeyRef.current = routeKey;
    leavingRef.current = false;
    const next =
      continuousReading && routeChapterIndex < sortedChapters.length - 1
        ? [routeChapterIndex, routeChapterIndex + 1]
        : [routeChapterIndex];
    pendingAnchorRef.current = null;
    pendingScrollChapterRef.current = null;
    segmentIndicesRef.current = next;
    setSegmentIndices(next);
    setActiveActivity({
      chapterId: props.chapterId,
      chapterTitle: props.chapterTitle,
      page: 1,
      total: 0,
    });
    window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
  }, [
    continuousReading,
    props.chapterId,
    props.chapterTitle,
    routeChapterIndex,
    routeKey,
    sortedChapters.length,
  ]);

  const previousContinuousReadingRef = useRef(continuousReading);
  useEffect(() => {
    if (previousContinuousReadingRef.current === continuousReading) return;
    previousContinuousReadingRef.current = continuousReading;
    const activeIndex = sortedChapters.findIndex(
      (chapter) => toNavigationId(chapter.id) === activeActivity.chapterId,
    );
    if (activeIndex < 0) return;
    commitSegmentIndices(
      continuousReading ? chapterWindow(activeIndex) : [activeIndex],
      activeActivity.chapterId,
    );
  }, [
    activeActivity.chapterId,
    chapterWindow,
    commitSegmentIndices,
    continuousReading,
    sortedChapters,
  ]);

  useEffect(() => {
    setLocalScale(loadLocalImageScale(props.aid));
  }, [props.aid, setLocalScale]);

  const handleSectionRef = useCallback((chapterId: string, node: HTMLElement | null) => {
    if (node) sectionRefs.current.set(chapterId, node);
    else sectionRefs.current.delete(chapterId);
  }, []);

  const handleRegisterReload = useCallback(
    (chapterId: string, reload: (() => Promise<void>) | null) => {
      if (reload) reloadRefs.current.set(chapterId, reload);
      else reloadRefs.current.delete(chapterId);
    },
    [],
  );

  const handleRegisterReadCancel = useCallback<RegisterReadCancel>((chapterId, cancel) => {
    if (cancel) cancelReadsRef.current.set(chapterId, cancel);
    else cancelReadsRef.current.delete(chapterId);
  }, []);

  const handleRegisterPageJump = useCallback((chapterId: string, jump: JumpToPage | null) => {
    if (jump) pageJumpRefs.current.set(chapterId, jump);
    else pageJumpRefs.current.delete(chapterId);
  }, []);

  const cancelRegisteredReads = useCallback(() => {
    for (const cancel of cancelReadsRef.current.values()) cancel();
  }, []);

  const handleSegmentActivity = useCallback(
    (activity: ReadingSegmentActivity) => {
      setActiveActivity((prev) =>
        prev.chapterId === activity.chapterId &&
        prev.chapterTitle === activity.chapterTitle &&
        prev.page === activity.page &&
        prev.total === activity.total
          ? prev
          : activity,
      );
      if (!continuousReading) return;
      const activeIndex = sortedChapters.findIndex(
        (chapter) => toNavigationId(chapter.id) === activity.chapterId,
      );
      if (activeIndex >= 0) {
        commitSegmentIndices(chapterWindow(activeIndex), activity.chapterId);
      }
    },
    [chapterWindow, commitSegmentIndices, continuousReading, sortedChapters],
  );

  // Single-chapter navigation must not use the previous segment's late activity.
  const activeChapterIndex = useMemo(
    () => !continuousReading ? routeChapterIndex : sortedChapters.findIndex(
        (chapter) => toNavigationId(chapter.id) === activeActivity.chapterId,
      ),
    [continuousReading, routeChapterIndex, activeActivity.chapterId, sortedChapters],
  );
  // A second key event may arrive after history.replace but before React
  // commits the new route. Base it on the requested chapter immediately.
  const navigationIndex = useRef(activeChapterIndex);
  useLayoutEffect(() => {
    navigationIndex.current = activeChapterIndex;
  }, [activeChapterIndex, routeKey, continuousReading]);

  const previousChapter =
    activeChapterIndex > 0 ? sortedChapters[activeChapterIndex - 1] : null;
  const nextChapter =
    activeChapterIndex >= 0 && activeChapterIndex < sortedChapters.length - 1
      ? sortedChapters[activeChapterIndex + 1]
      : null;

  const handleOpenChapter = useCallback(
    (chapterId: string, chapterTitle: string, feedbackText?: string) => {
      resetZoomRef.current?.();
      const targetIndex = sortedChapters.findIndex(
        (chapter) => toNavigationId(chapter.id) === chapterId,
      );
      if (targetIndex < 0 || !continuousReading) {
        showToast({
          ok: true,
          text: feedbackText ?? "正在切换到 " + chapterTitle,
          durationMs: 1200,
        });
        if (targetIndex >= 0) navigationIndex.current = targetIndex;
        props.onOpenChapter(chapterId, chapterTitle);
        return;
      }

      showToast({
        ok: true,
        text: feedbackText ?? "正在滚动到 " + chapterTitle,
        durationMs: 1200,
      });
      const node = sectionRefs.current.get(chapterId);
      if (node) {
        node.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
      pendingScrollChapterRef.current = chapterId;
      commitSegmentIndices(chapterWindow(targetIndex));
    },
    [
      chapterWindow,
      commitSegmentIndices,
      continuousReading,
      props.onOpenChapter,
      showToast,
      sortedChapters,
    ],
  );

  const rootAid = props.aid;
  useEffect(() => {
    if (!rootAid || !activeActivity.chapterId) return;
    const clock = startReadingClock(rootAid, activeActivity.chapterId);
    markRead(readerUid(),rootAid,activeActivity.chapterId);
    return () => clock.stop();
  }, [rootAid, activeActivity.chapterId]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!rootAid) {
        if (!cancelled) setAlbumMeta(null);
        return;
      }
      try {
        const meta = await adapter.loadAlbumMeta({ aid: rootAid });
        if (cancelled) return;
        setAlbumMeta(meta);
      } catch {
        if (!cancelled) setAlbumMeta(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [adapter, rootAid]);

  const localFavTitle = useMemo(
    () => albumMeta?.title || "AID " + rootAid,
    [albumMeta?.title, rootAid],
  );
  const coverUrl = useMemo(() => adapter.coverUrl(rootAid), [adapter, rootAid]);

  const handleGoHome = useCallback(() => {
    leavingRef.current = true;
    cancelRegisteredReads();
    props.onGoHome();
  }, [cancelRegisteredReads, props.onGoHome]);

  const handleBack = useCallback(() => {
    leavingRef.current = true;
    cancelRegisteredReads();
    props.onBack();
  }, [cancelRegisteredReads, props.onBack]);

  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if (leavingRef.current || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.target instanceof Element && event.target.closest(".jm-sheet-bottom")) return;
      let deltaPx = event.deltaY;
      if (event.deltaMode === 1) deltaPx *= 16;
      else if (event.deltaMode === 2) deltaPx *= window.innerHeight;
      if (event.deltaMode !== 1 && Math.abs(deltaPx) < 60) return;
      event.preventDefault();
      window.scrollBy({
        top: deltaPx * wheelMultiplierRef.current,
        left: 0,
        behavior: "auto",
      });
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [wheelMultiplierRef]);

  /**
   * Immersive reader: hide the system bars and keep the panel lit while a
   * chapter is open. Hiding them also collapses the insets the edge-to-edge
   * plugin reports, so the safe-area padding above disappears with them. The
   * bars come back on the way out, and an edge swipe reveals them transiently.
   */
  useEffect(() => {
    setKeepScreenOn(true);
    return () => setKeepScreenOn(false);
  }, []);

  useEffect(() => {
    if (!immersive) return;
    setImmersive(true);
    return () => setImmersive(false);
  }, [immersive]);

  /** Volume rocker as a page turn — opt-in, see 设置 · 阅读. */
  useEffect(
    () =>
      subscribeSettings(() => {
        setVolumeKeys(getReadVolumeKeys());
        setImmersiveState(getReadImmersive());
      }),
    [],
  );

  useEffect(() => {
    if (!volumeKeys) {
      setVolumeKeyPaging(null);
      return;
    }
    setVolumeKeyPaging((delta) => {
      if (leavingRef.current) return;
      const step = Math.max(240, Math.round(window.innerHeight * 0.86));
      window.scrollBy({ top: delta * step, left: 0, behavior: "smooth" });
    });
    return () => setVolumeKeyPaging(null);
  }, [volumeKeys]);

  useLayoutEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || isEditingKeyTarget(event.target)) return;
      if (
        (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
        !event.repeat &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        window.matchMedia("(min-width: 768px)").matches
      ) {
        event.preventDefault();
        const index = navigationIndex.current;
        if (index < 0) return;
        const target = sortedChapters[index + (event.key === "ArrowLeft" ? -1 : 1)];
        if (target) {
          const title = formatChapterTitle(target);
          handleOpenChapter(
            toNavigationId(target.id),
            title,
            "正在切换到" + (event.key === "ArrowLeft" ? "上一话 " : "下一话 ") + title,
          );
        }
        return;
      }
      if (
        event.key === "Backspace" &&
        !event.repeat &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey
      ) {
        event.preventDefault();
        handleBack();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleBack, handleOpenChapter, sortedChapters]);

  const handleRefresh = useCallback(async () => {
    const reload = reloadRefs.current.get(activeActivity.chapterId);
    if (reload) await reload();
  }, [activeActivity.chapterId]);

  const controls = useReaderControls({
    id: activeActivity.chapterId, page: activeActivity.page, total: activeActivity.total,
    continuous: continuousReading, hasNext: Boolean(nextChapter),
    chapter(direction) {
      const chapter = direction > 0 ? nextChapter : previousChapter;
      if (chapter) handleOpenChapter(toNavigationId(chapter.id), formatChapterTitle(chapter));
    },
    jump(page) { pageJumpRefs.current.get(activeActivity.chapterId)?.(page); },
  });
  return (
    <ReadingPullContainer
      onRootClick={controls.tap}
      onSwipe={controls.swipe}
      rootRef={rootRef}
      zoomResetRef={resetZoomRef}
      className="safe-area-top relative min-h-screen select-none overflow-clip bg-zinc-100 px-4 pt-4 pb-[calc(var(--safe-area-bottom,0px)+5.5rem)] text-zinc-900 [overflow-anchor:none] sm:px-6 sm:pt-6"
      loading={false}
      onRefresh={handleRefresh}
      canPullUp={Boolean(nextChapter)}
      onPullUp={() => {
        if (nextChapter) {
          handleOpenChapter(toNavigationId(nextChapter.id), formatChapterTitle(nextChapter));
        }
      }}
      resetKey={props.aid + "-" + props.chapterId + "-" + (continuousReading ? "continuous" : "single")}
    >
      <div className="mx-auto flex w-full min-w-0 max-w-[900px] flex-col gap-4">
        {controls.overlay}
        <ReadingPageMenu
          controls={controls.panel}
          running={controls.running}
          chapterTitle={activeActivity.chapterTitle}
          chapters={sortedChapters}
          chapterId={activeActivity.chapterId}
          page={activeActivity.page}
          total={activeActivity.total}
          onPageJump={(page) => {
            resetZoomRef.current?.();
            pageJumpRefs.current.get(activeActivity.chapterId)?.(page);
          }}
          onOpenChapter={handleOpenChapter}
          onGoHome={handleGoHome}
          onBack={handleBack}
          backLabel={props.backLabel}
          localScale={localScale}
          effectiveScale={effectiveScale}
          minScalePercent={Math.round(MIN_READ_IMG_SCALE * 100)}
          maxScalePercent={Math.round(MAX_READ_IMG_SCALE * 100)}
          defaultScalePercent={Math.round(DEFAULT_READ_IMG_SCALE * 100)}
          onLocalScaleChange={handleLocalScaleChange}
          onLocalScaleReset={handleLocalScaleReset}
          onLocalScaleFollow={handleLocalScaleFollow}
          wheelMultiplier={wheelMultiplier}
          onWheelMultiplierChange={handleWheelMultiplierChange}
        />

        {segmentIndices.map((chapterIndex) => {
          const chapterItem = sortedChapters[chapterIndex];
          if (!chapterItem) return null;
          const chapterId = toNavigationId(chapterItem.id);
          return (
            <ReadingChapterSegment
              key={`${props.aid}:${chapterId}`}
              aid={props.aid}
              adapter={adapter}
              chapterItem={chapterItem}
              startPage={chapterId === props.chapterId ? props.startPage : undefined}
              readTitle={localFavTitle}
              readAuthor={albumMeta?.author}
              coverUrl={coverUrl}
              effectiveScale={effectiveScale}
              nightFilter={nightFilter}
              active={chapterId === activeActivity.chapterId}
              showBoundary={continuousReading}
              leavingRef={leavingRef}
              maxConcurrencyRef={maxConcurrencyRef}
              showToast={showToast}
              onAuthExpired={props.onAuthExpired}
              onActivity={handleSegmentActivity}
              onRegisterReload={handleRegisterReload}
              onRegisterReadCancel={handleRegisterReadCancel}
              onRegisterPageJump={handleRegisterPageJump}
              sectionRef={handleSectionRef}
            />
          );
        })}
      </div>
    </ReadingPullContainer>
  );
}
