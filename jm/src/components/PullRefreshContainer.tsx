import { useEffect, useRef, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";

const PULL_THRESHOLD = 84;
const DIRECTION_SLOP = 8;

export default function PullRefreshContainer(props: {
  onRefresh: () => Promise<void>;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const { onRefresh, disabled, className, children } = props;
  const rootRef = useRef<HTMLDivElement>(null);
  const refreshRef = useRef(onRefresh);
  const refreshingRef = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [pull, setPull] = useState(0);

  useEffect(() => {
    refreshRef.current = onRefresh;
  }, [onRefresh]);

  useEffect(() => {
    const root = rootRef.current;
    setPull(0);
    if (!root || disabled) return;

    let gesture: { id: number; x: number; y: number; distance: number } | null = null;
    const cancelPull = () => {
      if (!gesture) return;
      gesture = null;
      setPull(0);
    };

    const onTouchStart = (event: TouchEvent) => {
      cancelPull();
      if (refreshingRef.current || window.scrollY > 0 || event.touches.length !== 1) return;
      const touch = event.touches[0];
      gesture = { id: touch.identifier, x: touch.clientX, y: touch.clientY, distance: 0 };
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!gesture) return;
      const touch = event.touches[0];
      if (event.touches.length !== 1 || touch.identifier !== gesture.id || window.scrollY > 0) {
        cancelPull();
        return;
      }

      const dx = Math.abs(touch.clientX - gesture.x);
      const dy = touch.clientY - gesture.y;
      if (Math.max(dx, Math.abs(dy)) < DIRECTION_SLOP && !gesture.distance) return;
      if (dy <= dx || !event.cancelable) {
        cancelPull();
        return;
      }

      event.preventDefault();
      gesture.distance = dy;
      setPull(dy);
    };

    const onTouchEnd = () => {
      const ready = (gesture?.distance ?? 0) >= PULL_THRESHOLD && window.scrollY <= 0;
      cancelPull();
      if (!ready || refreshingRef.current) return;

      refreshingRef.current = true;
      setRefreshing(true);
      void (async () => {
        try {
          await refreshRef.current();
        } catch {
          // The page handles its own refresh errors.
        } finally {
          refreshingRef.current = false;
          setRefreshing(false);
        }
      })();
    };

    root.addEventListener("touchstart", onTouchStart, { passive: true });
    root.addEventListener("touchmove", onTouchMove, { passive: false });
    root.addEventListener("touchend", onTouchEnd);
    root.addEventListener("touchcancel", cancelPull);
    return () => {
      root.removeEventListener("touchstart", onTouchStart);
      root.removeEventListener("touchmove", onTouchMove);
      root.removeEventListener("touchend", onTouchEnd);
      root.removeEventListener("touchcancel", cancelPull);
    };
  }, [disabled]);

  const distance = refreshing ? 48 : Math.min(72, pull * 0.55);

  return (
    <div ref={rootRef} className={className} aria-busy={refreshing}>
      <div className="pointer-events-none fixed inset-x-0 top-[var(--safe-area-top,0px)] z-30 flex justify-center">
        <div
          role="status"
          className="glass inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm text-zinc-700 shadow-sm transition-opacity"
          style={{ opacity: distance > 0 ? 1 : 0, transform: `translateY(${distance}px)` }}
        >
          {distance > 0 ? (
            <>
              <RefreshCw
                className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              {refreshing ? "正在刷新…" : pull >= PULL_THRESHOLD ? "松开刷新" : "下拉刷新"}
            </>
          ) : null}
        </div>
      </div>
      {children}
    </div>
  );
}
