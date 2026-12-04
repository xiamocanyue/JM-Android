import type { ViewMode } from "../hooks/usePersistedViewMode";

export default function AlbumFeedSkeleton({ viewMode }: { viewMode: ViewMode }) {
  if (viewMode === "list") {
    return (
      <div className="flex flex-col gap-2" role="status" aria-label="作品加载中">
        {Array.from({ length: 4 }, (_, index) => (
          <div key={index} className="flex animate-pulse items-center gap-3 rounded-md border border-zinc-200 bg-surface px-3 py-2">
            <div className="h-16 w-12 shrink-0 rounded bg-zinc-200" />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="h-4 w-2/3 rounded bg-zinc-200" />
              <div className="h-3 w-1/2 rounded bg-zinc-200" />
            </div>
            <div className="h-8 w-14 shrink-0 rounded-lg bg-zinc-200" />
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 gap-x-4 gap-y-5 md:grid-cols-3" role="status" aria-label="作品加载中">
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} className="min-w-0 animate-pulse space-y-1">
          <div className="aspect-[3/4] w-full rounded-xl bg-zinc-200" />
          <div className="h-4 w-4/5 rounded bg-zinc-200" />
          <div className="h-4 w-3/5 rounded bg-zinc-200" />
          <div className="h-3.5 w-1/2 rounded bg-zinc-200" />
          <div className="h-8 rounded-lg bg-zinc-200" />
        </div>
      ))}
    </div>
  );
}
