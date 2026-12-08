import { useEffect, useRef } from "react";

import type { RecommendedAlbum } from "../recommend/favoriteRecommend";
import CoverImage from "./CoverImage";

const REFRESH_BUTTON = "h-8 shrink-0 rounded-pill border border-zinc-200 bg-surface px-3 text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-60";

export default function HomeRecommendStrip({
  visible, items, loading, refreshing, errorText, emptyReason, onRefresh, onReLogin, onOpenComic,
}: {
  visible: boolean;
  items: RecommendedAlbum[];
  loading: boolean;
  refreshing: boolean;
  errorText?: string;
  emptyReason?: "no_favorites" | "empty";
  onRefresh: () => void;
  onReLogin?: () => void;
  onOpenComic: (aid: string) => void;
}) {
  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (stripRef.current) stripRef.current.scrollLeft = 0;
  }, [items[0]?.aid]);

  if (!visible) return null;

  const busy = loading || refreshing;
  return (
    <section className="min-w-0 space-y-2" aria-labelledby="home-recommend-title">
      <div className="flex items-center justify-between gap-2">
        <h2 id="home-recommend-title" className="text-[15px] font-semibold text-zinc-900">为你推荐</h2>
        <button
          type="button"
          className={REFRESH_BUTTON}
          disabled={busy}
          onClick={onRefresh}
        >
          {items.length ? "换一批" : "刷新"}
        </button>
      </div>
      {items.length > 0 ? (
        <>
          {errorText ? (
            <div role="status" className="flex items-center justify-between gap-2 text-xs text-amber-700">
              <span>{errorText}</span>
              {onReLogin ? <button type="button" className={REFRESH_BUTTON} onClick={onReLogin}>去登录</button> : null}
            </div>
          ) : null}
          <div
            ref={stripRef}
            className="flex snap-x gap-3 overflow-x-auto scroll-smooth pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {items.slice(0, 10).map(({ aid, title, author, cover }) => (
              <button
                key={aid}
                type="button"
                title={title}
                className="w-[124px] shrink-0 snap-start text-left"
                onClick={() => onOpenComic(aid)}
              >
                <div className="aspect-[3/4] overflow-hidden rounded-xl bg-zinc-100">
                  <CoverImage src={cover} alt="" aid={aid} className="h-full w-full object-cover" />
                </div>
                <div className="mt-1.5 line-clamp-2 h-9 text-[13px] font-medium leading-[18px] text-zinc-900">
                  {title}
                </div>
                <div className="truncate text-xs leading-4 text-zinc-500">{author || "未知作者"}</div>
              </button>
            ))}
          </div>
        </>
      ) : busy ? (
        <div role="status" aria-label="推荐加载中" className="flex gap-3 overflow-hidden pb-1">
          {Array.from({ length: 3 }, (_, index) => (
            <div key={index} aria-hidden="true" className="w-[124px] shrink-0 animate-pulse">
              <div className="aspect-[3/4] rounded-xl bg-zinc-200" />
              <div className="mt-2 h-3 w-4/5 rounded bg-zinc-200" />
              <div className="mt-2 h-3 w-3/5 rounded bg-zinc-200" />
            </div>
          ))}
        </div>
      ) : errorText ? (
        <div role="alert" className="flex items-center justify-between gap-2 rounded-xl border border-zinc-200 bg-surface px-3 py-2.5 text-xs text-zinc-600">
          <span>{errorText}</span>
          <button type="button" className={REFRESH_BUTTON} onClick={onReLogin ?? onRefresh}>
            {onReLogin ? "去登录" : "重试"}
          </button>
        </div>
      ) : (
        <p className="rounded-xl border border-zinc-200 bg-surface px-3 py-2.5 text-xs text-zinc-500">
          {emptyReason === "no_favorites"
            ? "收藏喜欢的作品后，这里会根据收藏标签为你推荐"
            : "暂未匹配到推荐作品，可点击右上角重试"}
        </p>
      )}
    </section>
  );
}
