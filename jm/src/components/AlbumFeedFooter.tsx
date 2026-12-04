import { useEffect, useRef } from "react";

import Loading from "./Loading";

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
  useEffect(() => { loadMore.current = props.onMore; }, [props.onMore]);

  useEffect(() => {
    const end = endRef.current;
    if (!end || busy || !hasMore || paused || error) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) loadMore.current();
    }, { rootMargin: "320px 0px" });
    observer.observe(end);
    return () => observer.disconnect();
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
