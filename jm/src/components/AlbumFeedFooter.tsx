import { useEffect, useRef } from "react";

import Loading from "./Loading";

const AUTO_LOAD_COOLDOWN_MS = 250;

export default function AlbumFeedFooter(props: {
  busy: boolean;
  loaded: number;
  hasMore: boolean;
  paused?: boolean;
  error?: string;
  onMore: () => void;
  onRetry: () => void;
}) {
  const { busy, loaded, hasMore, paused, error } = props;
  const endRef = useRef<HTMLDivElement>(null);
  const loadMore = useRef(props.onMore);
  const nextAutoLoadAt = useRef(0);
  useEffect(() => { loadMore.current = props.onMore; }, [props.onMore]);

  useEffect(() => {
    const end = endRef.current;
    if (!end || busy || !hasMore || paused || error) return;
    let timer: number | undefined;
    const requestMore = () => {
      timer = undefined;
      nextAutoLoadAt.current = performance.now() + AUTO_LOAD_COOLDOWN_MS;
      loadMore.current();
    };
    const observer = new IntersectionObserver(([entry]) => {
      window.clearTimeout(timer);
      timer = undefined;
      if (!entry.isIntersecting) return;
      const remaining = nextAutoLoadAt.current - performance.now();
      if (remaining > 0) timer = window.setTimeout(requestMore, Math.ceil(remaining));
      else requestMore();
    }, { rootMargin: "320px 0px" });
    observer.observe(end);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [busy, error, hasMore, loaded, paused]);

  if (busy) return <Loading label="正在加载…" />;
  if (error) {
    return (
      <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-sm text-red-600">
        <span>{error}</span>
        <button
          type="button"
          className="h-8 rounded-pill border border-zinc-300 px-3 text-xs text-zinc-900 hover:bg-zinc-50"
          onClick={props.onRetry}
        >
          重试
        </button>
      </div>
    );
  }
  return hasMore ? <div ref={endRef} className="h-px" aria-hidden="true" /> : null;
}
