import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ImageOff } from "lucide-react";

import { isCachedAid, useCachedAlbums } from "../cache/cachedAlbums";
import { useFailureRecovery } from "../platform/networkRecovery";

type CoverImageProps = {
  src?: string;
  alt?: string;
  className?: string;
  /** When given, a「已缓存」badge is drawn on top for albums with a local cache. */
  aid?: string | number | null;
};

type CoverListener = (url: string | null) => void;
type CoverRequest = { source: string; listeners: Map<CoverListener, HTMLElement | null> };

const MAX_COVER_REQUESTS = 6;
const MAX_COVER_URLS = 192;
const RETRY_DELAYS = [800, 1800];
const coverCache = new Map<string, string>();
const coverRequests = new Map<string, CoverRequest>();
const coverQueue = new Set<CoverRequest>();
let activeCoverRequests = 0;

function immediateCover(source: string): string | null {
  if (!source) return null;
  return coverCache.get(source) ?? (/^https?:\/\//i.test(source) ? null : source);
}

// Re-evaluate queued covers when a slot frees up. A quick scroll can turn a
// prefetch into the next visible cover before its original turn.
function onScreen(node: HTMLElement | null) {
  if (!node?.isConnected) return false;
  const rect = node.getBoundingClientRect();
  return rect.top < innerHeight && rect.bottom > 0 && rect.left < innerWidth && rect.right > 0;
}

let viewportFrame = 0;
function viewportChanged() {
  if (!coverQueue.size || viewportFrame || activeCoverRequests >= MAX_COVER_REQUESTS) return;
  viewportFrame = requestAnimationFrame(() => {
    viewportFrame = 0;
    drainCoverQueue();
  });
}
window.addEventListener("scroll", viewportChanged, { capture: true, passive: true });
window.addEventListener("resize", viewportChanged);

let scheduled = false;
function scheduleCovers() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    drainCoverQueue();
  });
}

function drainCoverQueue() {
  const queue = [...coverQueue];
  const visible = queue.filter(task=>[...task.listeners.values()].some(onScreen));
  const priority = new Set(visible);
  for (const request of [...visible,...queue.filter(task=>!priority.has(task))]) {
    // Leave two slots for covers entering the viewport.
    if (!priority.has(request) && activeCoverRequests >= MAX_COVER_REQUESTS-2) break;
    if (activeCoverRequests >= MAX_COVER_REQUESTS) break;
    coverQueue.delete(request);
    activeCoverRequests += 1;

    void (async () => {
      let url: string | null = null;
      try {
        const { invoke, convertFileSrc } = await import("@tauri-apps/api/core");
        const path = await invoke<string>("api_cover_cache", { url: request.source });
        url = convertFileSrc(path, "jmcache");
        coverCache.set(request.source, url);
        if (coverCache.size > MAX_COVER_URLS) {
          const oldest = coverCache.keys().next().value;
          if (oldest !== undefined) coverCache.delete(oldest);
        }
      } catch {
        // Each mounted cover decides whether it has retries remaining.
      } finally {
        coverRequests.delete(request.source);
        activeCoverRequests -= 1;
        request.listeners.forEach((_,listener) => listener(url));
        scheduleCovers();
      }
    })();
  }
}

function requestCover(source: string, node: HTMLElement | null, listener: CoverListener) {
  let request = coverRequests.get(source);
  if (!request) {
    request = { source, listeners: new Map() };
    coverRequests.set(source, request);
    coverQueue.add(request);
  }
  const task = request;
  task.listeners.set(listener,node);
  scheduleCovers();

  return () => {
    task.listeners.delete(listener);
    if (task.listeners.size === 0 && coverQueue.delete(task)) {
      coverRequests.delete(source);
    }
  };
}

function Cover(props: { source: string; alt?: string; className?: string }) {
  const { source, alt, className = "" } = props;
  const placeholderRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [nearViewport, setNearViewport] = useState(false);
  const [url, setUrl] = useState(() => immediateCover(source));
  const [loaded, setLoaded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const failed = attempt > RETRY_DELAYS.length;
  const coverBusy = !failed && Boolean(source) && !url && nearViewport;

  useFailureRecovery({
    hasFailure: failed && Boolean(source) && !url,
    busy: coverBusy,
    onRecover: () => {
      setAttempt(0);
      setNearViewport(true);
    },
    // RETRY_DELAYS already bounds each load to three requests.
    enableDelayedRetry: false,
  });

  useLayoutEffect(() => {
    const img = imgRef.current;
    setLoaded(Boolean(img?.complete && img.naturalWidth > 0));
  }, [url]);

  useEffect(() => {
    if (!source || url || failed || nearViewport) return;

    const immediate = immediateCover(source);
    if (immediate) {
      setUrl(immediate);
      return;
    }
    const placeholder = placeholderRef.current;
    if (!placeholder || typeof IntersectionObserver === "undefined") {
      setNearViewport(true);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        setNearViewport(true);
      },
      { rootMargin: "320px 0px" },
    );
    observer.observe(placeholder);
    return () => observer.disconnect();
  }, [failed, nearViewport, source, url]);

  useEffect(() => {
    if (!nearViewport || !source || url || failed) return;

    let unsubscribe: (() => void) | undefined;
    const load = () => {
      const immediate = immediateCover(source);
      if (immediate) {
        setUrl(immediate);
        return;
      }
      unsubscribe = requestCover(source, placeholderRef.current, (result) => {
        if (result) setUrl(result);
        else setAttempt(attempt + 1);
      });
    };

    const delay = RETRY_DELAYS[attempt - 1];
    const timer = delay === undefined ? undefined : window.setTimeout(load, delay);
    if (timer === undefined) load();
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      unsubscribe?.();
    };
  }, [attempt, failed, nearViewport, source, url]);

  if (!url) {
    const loading = !failed && Boolean(source);
    const label = failed ? "封面加载失败" : source ? "封面加载中" : "暂无封面";
    return (
      <div
        ref={placeholderRef}
        className={`${className} flex items-center justify-center bg-zinc-100 text-zinc-400 ${loading ? "animate-pulse" : ""}`}
        role="img"
        onClick={failed ? e=>{ e.stopPropagation(); setAttempt(0); setNearViewport(true); } : undefined}
        title={failed ? "点击重试封面" : undefined}
        aria-label={alt ? `${alt} ${label}` : label}
      >
        {failed || !source ? <ImageOff className="h-5 w-5" aria-hidden="true" /> : null}
      </div>
    );
  }

  return (
    <img
      ref={imgRef}
      src={url}
      alt={alt ?? ""}
      className={`${className} jm-cover-img pointer-events-none select-none bg-zinc-100 transition-opacity duration-150 ${loaded ? "opacity-100" : "opacity-0"}`}
      decoding="async"
      draggable={false}
      onLoad={() => setLoaded(true)}
      onError={() => {
        if (coverCache.get(source) === url) coverCache.delete(source);
        setUrl(null);
        setNearViewport(true);
        setAttempt(attempt + 1);
      }}
    />
  );
}

export default function CoverImage(props: CoverImageProps) {
  const source = props.src?.trim() ?? "";
  const cached = useCachedAlbums();

  return (
    <>
      <Cover key={source} source={source} alt={props.alt} className={props.className} />
      {isCachedAid(cached, props.aid) ? (
        <span
          data-cached-badge={String(props.aid)}
          className="pointer-events-none absolute right-1 top-1 rounded bg-teal-600/90 px-1.5 py-0.5 text-[10px] font-medium leading-none text-white shadow-sm"
        >
          已缓存
        </span>
      ) : null}
    </>
  );
}
