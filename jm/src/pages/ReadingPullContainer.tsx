import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type MutableRefObject,
  type ReactNode,
  type Ref,
} from "react";
import { RefreshCw } from "lucide-react";

const PULL_THRESHOLD = 120;
const PULL_UP_THRESHOLD = 120;
const BOTTOM_TOLERANCE = 24;
const ZOOM_THRESHOLD = 1.02;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_DISTANCE = 24;

type Point = { x: number; y: number };

function clientPoint(event: { clientX: number; clientY: number }): Point {
  return { x: event.clientX, y: event.clientY };
}

function pinchGeometry(touches: TouchList) {
  const first = touches[0];
  const second = touches[1];
  return {
    center: { x: (first.clientX + second.clientX) / 2, y: (first.clientY + second.clientY) / 2 },
    distance: Math.max(1, Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY)),
  };
}

function isImageTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest("[data-reading-image]"));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function useReadingZoom(
  rootRef: MutableRefObject<HTMLDivElement | null>,
  resetRef: MutableRefObject<(() => void) | null>,
  resetKey: string | number,
) {
  const [scale, setScale] = useState(1);
  const scaleRef = useRef(1);
  const toggleZoomRef = useRef<(point: Point) => void>(() => {});
  const suppressClick = useRef(false);
  const pendingTap = useRef<{ point: Point; time: number; timer: number } | null>(null);

  const cancelTap = useCallback(() => {
    if (pendingTap.current) window.clearTimeout(pendingTap.current.timer);
    pendingTap.current = null;
  }, []);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let x = 0;
    let visualScroll: { top: number; scrollY: number; maxScroll: number } | null = null;
    let pinch: ReturnType<typeof pinchGeometry> | null = null;
    let touchPan: Point | null = null;
    let touchStartedOnImage = false;
    let touchHandled = false;
    let mousePan: { id: number; point: Point; dragging: boolean } | null = null;

    const contentLayers = () => Array.from(root.querySelectorAll<HTMLElement>("[data-reading-image-layer]"));
    const getScrollGeometry = (scale: number) => {
      const height = window.innerHeight;
      const contentHeight = document.scrollingElement?.scrollHeight ?? height;
      return {
        maxScroll: Math.max(0, contentHeight - height),
        maxVisualTop: Math.max(0, contentHeight * scale - height),
      };
    };
    const getVisualTop = (geometry: ReturnType<typeof getScrollGeometry>) => {
      if (visualScroll?.scrollY === window.scrollY && visualScroll.maxScroll === geometry.maxScroll) {
        return clamp(visualScroll.top, 0, geometry.maxVisualTop);
      }
      // Map the native scroll range to the zoomed range so both ends of the
      // chapter remain reachable without changing the virtual list height.
      return geometry.maxScroll ? (window.scrollY / geometry.maxScroll) * geometry.maxVisualTop : 0;
    };
    const clampX = (value: number, width: number, scale: number) => {
      const limit = Math.max(0, (width * scale - root.clientWidth) / 2);
      return clamp(value, -limit, limit);
    };

    const draw = (layers: HTMLElement[]) => {
      const scale = scaleRef.current;
      if (scale === 1) {
        layers.forEach((layer) => layer.style.removeProperty("transform"));
        return;
      }
      const width = layers[0]?.offsetWidth ?? 0;
      if (!width) return;
      x = clampX(x, width, scale);
      const scrollY = window.scrollY;
      const visualTop = getVisualTop(getScrollGeometry(scale));
      // Only the inner paint layers move. The outer lists, spacers and
      // chapter markers keep their unscaled layout and scroll coordinates.
      const translations = layers.map((layer) => {
        const top = layer.parentElement?.getBoundingClientRect().top ?? 0;
        return (top + scrollY) * (scale - 1) + scrollY - visualTop;
      });
      layers.forEach((layer, index) => {
        layer.style.transform = `translate3d(${x}px, ${translations[index]}px, 0) scale(${scale})`;
      });
    };

    const zoom = (next: number, from: Point, to = from) => {
      const layers = contentLayers();
      const width = layers[0]?.offsetWidth ?? 0;
      if (!width) return;
      const previous = scaleRef.current;
      const scale = clamp(next, 1, 3);
      const ratio = scale / previous;
      const centerX = root.getBoundingClientRect().left + root.clientWidth / 2;
      const previousTop = getVisualTop(getScrollGeometry(previous));
      const geometry = getScrollGeometry(scale);
      const top = clamp((previousTop + from.y) * ratio - to.y, 0, geometry.maxVisualTop);
      const scrollY = geometry.maxVisualTop ? (top / geometry.maxVisualTop) * geometry.maxScroll : 0;
      x = clampX(to.x - centerX - (from.x - centerX - x) * ratio, width, scale);
      scaleRef.current = scale;
      root.toggleAttribute("data-reading-zoomed", scale > ZOOM_THRESHOLD);
      if (scale !== previous) setScale(scale);
      if (Math.abs(scrollY - window.scrollY) > 0.01) window.scrollTo({ top: scrollY, behavior: "instant" });
      // Retain fractional motion between touch events when scrollY is rounded.
      visualScroll = { top, scrollY: window.scrollY, maxScroll: geometry.maxScroll };
      draw(layers);
    };

    const refreshZoom = () => {
      if (scaleRef.current !== 1) draw(contentLayers());
    };
    const reset = () => {
      cancelTap();
      if (scaleRef.current === 1) return;
      zoom(1, { x: window.innerWidth / 2, y: window.innerHeight / 2 });
    };
    resetRef.current = reset;
    toggleZoomRef.current = (point) => {
      zoom(scaleRef.current > 1 ? 1 : 2, point);
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length === 1) {
        suppressClick.current = false;
        touchHandled = false;
        touchStartedOnImage = isImageTarget(event.target);
        touchPan = clientPoint(event.touches[0]);
      } else if (touchStartedOnImage || isImageTarget(event.target)) {
        touchStartedOnImage = true;
        cancelTap();
        touchHandled = true;
        pinch = event.touches.length === 2 ? pinchGeometry(event.touches) : null;
      }
    };
    const onTouchMove = (event: TouchEvent) => {
      if (!touchStartedOnImage) return;
      if (event.touches.length === 2) {
        const next = pinchGeometry(event.touches);
        if (pinch) zoom(scaleRef.current * (next.distance / pinch.distance), pinch.center, next.center);
        pinch = next;
        if (event.cancelable) event.preventDefault();
        return;
      }
      if (event.touches.length !== 1 || !touchPan) return;
      const point = clientPoint(event.touches[0]);
      if (!touchHandled && Math.hypot(point.x - touchPan.x, point.y - touchPan.y) < 5) return;
      cancelTap();
      if (scaleRef.current <= ZOOM_THRESHOLD) return;
      touchHandled = true;
      zoom(scaleRef.current, touchPan, point);
      touchPan = point;
      if (event.cancelable) event.preventDefault();
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (touchHandled) {
        suppressClick.current = true;
        if (event.cancelable) event.preventDefault();
      }
      pinch = event.touches.length === 2 && touchStartedOnImage ? pinchGeometry(event.touches) : null;
      touchPan = event.touches.length === 1 ? clientPoint(event.touches[0]) : null;
      if (event.touches.length === 0) touchStartedOnImage = false;
    };
    const onTouchCancel = () => {
      pinch = null;
      touchPan = null;
      touchStartedOnImage = false;
      touchHandled = false;
      cancelTap();
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || event.button !== 0) return;
      suppressClick.current = false;
      if (scaleRef.current <= ZOOM_THRESHOLD || !isImageTarget(event.target)) return;
      mousePan = { id: event.pointerId, point: clientPoint(event), dragging: false };
    };
    const onPointerMove = (event: PointerEvent) => {
      if (mousePan?.id !== event.pointerId) return;
      const point = clientPoint(event);
      if (!mousePan.dragging) {
        if (Math.hypot(point.x - mousePan.point.x, point.y - mousePan.point.y) < 5) return;
        mousePan.dragging = true;
        suppressClick.current = true;
        cancelTap();
        root.setPointerCapture(event.pointerId);
      }
      zoom(scaleRef.current, mousePan.point, point);
      mousePan.point = point;
    };
    const onPointerEnd = (event: PointerEvent) => {
      if (mousePan?.id === event.pointerId) mousePan = null;
    };
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey || !(event.target instanceof Element) ||
        event.target.closest(".jm-sheet-bottom, button, a, input")) return;
      event.preventDefault();
      cancelTap();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
      zoom(scaleRef.current * Math.exp(-event.deltaY * unit * 0.002), clientPoint(event));
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (scaleRef.current === 1 || event.defaultPrevented || event.isComposing) return;
      if (event.key !== "0" && event.key !== "Escape") return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.target instanceof HTMLElement && (event.target.isContentEditable ||
        event.target.closest("input, select, textarea"))) return;
      event.preventDefault();
      reset();
    };

    const resize = new ResizeObserver(refreshZoom);
    resize.observe(root);
    const mutations = new MutationObserver(refreshZoom);
    mutations.observe(root, { childList: true, subtree: true });
    window.addEventListener("scroll", refreshZoom, { passive: true });
    window.addEventListener("resize", refreshZoom);
    window.addEventListener("keydown", onKeyDown, true);
    root.addEventListener("touchstart", onTouchStart, { passive: true, capture: true });
    root.addEventListener("touchmove", onTouchMove, { passive: false, capture: true });
    root.addEventListener("touchend", onTouchEnd, { passive: false, capture: true });
    root.addEventListener("touchcancel", onTouchCancel, true);
    root.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerEnd);
    window.addEventListener("pointercancel", onPointerEnd);
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      cancelTap();
      resetRef.current = null;
      resize.disconnect();
      mutations.disconnect();
      window.removeEventListener("scroll", refreshZoom);
      window.removeEventListener("resize", refreshZoom);
      window.removeEventListener("keydown", onKeyDown, true);
      root.removeEventListener("touchstart", onTouchStart, true);
      root.removeEventListener("touchmove", onTouchMove, true);
      root.removeEventListener("touchend", onTouchEnd, true);
      root.removeEventListener("touchcancel", onTouchCancel, true);
      root.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
      root.removeEventListener("wheel", onWheel);
    };
  }, [cancelTap, resetRef, rootRef]);

  useLayoutEffect(() => {
    resetRef.current?.();
  }, [resetKey, resetRef]);

  const handleClick = (event: MouseEvent<HTMLDivElement>, onSingleTap?: () => void) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    if (!isImageTarget(event.target)) {
      cancelTap();
      if (scaleRef.current <= ZOOM_THRESHOLD) onSingleTap?.();
      return;
    }
    const point = clientPoint(event);
    const time = performance.now();
    const previous = pendingTap.current;
    cancelTap();
    if (previous && time - previous.time < DOUBLE_TAP_MS &&
      Math.hypot(point.x - previous.point.x, point.y - previous.point.y) < DOUBLE_TAP_DISTANCE) {
      toggleZoomRef.current(point);
      return;
    }
    const timer = window.setTimeout(() => {
      pendingTap.current = null;
      if (scaleRef.current <= ZOOM_THRESHOLD) onSingleTap?.();
    }, DOUBLE_TAP_MS);
    pendingTap.current = { point, time, timer };
  };

  return { scale, scaleRef, handleClick };
}

function getScrollHeight(): number {
  const doc = document.documentElement;
  const body = document.body;
  return Math.max(doc?.scrollHeight ?? 0, body?.scrollHeight ?? 0);
}

function isAtTop(): boolean {
  return window.scrollY <= 0;
}

function isAtBottom(): boolean {
  const scrollHeight = getScrollHeight();
  return window.innerHeight + window.scrollY >= scrollHeight - BOTTOM_TOLERANCE;
}

export default function ReadingPullContainer(props: {
  loading: boolean;
  onRefresh: () => Promise<void>;
  canPullUp: boolean;
  onPullUp: () => void;
  onRootClick?: (e: MouseEvent<HTMLDivElement>) => void;
  resetKey: string | number;
  rootRef?: Ref<HTMLDivElement>;
  zoomResetRef: MutableRefObject<(() => void) | null>;
  className?: string;
  children: ReactNode;
}) {
  const [pullDistance, setPullDistance] = useState(0);
  const [pulling, setPulling] = useState(false);
  const [pullUpDistance, setPullUpDistance] = useState(0);
  const [pullingUp, setPullingUp] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const pullHideTimer = useRef<number | null>(null);
  const pullUpHideTimer = useRef<number | null>(null);
  const dragModeRef = useRef<"down" | "up" | null>(null);
  const touchStartRef = useRef(0);
  const lastDeltaRef = useRef(0);
  const rootElRef = useRef<HTMLDivElement | null>(null);
  const lastPullUpDistanceRef = useRef(0);
  const zoom = useReadingZoom(rootElRef, props.zoomResetRef, props.resetKey);
  const zoomed = zoom.scale > ZOOM_THRESHOLD;

  useEffect(() => {
    if (!pullingUp) {
      lastPullUpDistanceRef.current = 0;
      return;
    }
    const prev = lastPullUpDistanceRef.current;
    const delta = pullUpDistance - prev;
    if (delta > 0) {
      window.scrollBy({ top: delta, left: 0, behavior: "auto" });
    }
    lastPullUpDistanceRef.current = pullUpDistance;
  }, [pullUpDistance, pullingUp]);

  useEffect(() => {
    setPullDistance(0);
    setPulling(false);
    setPullUpDistance(0);
    setPullingUp(false);
    setRefreshing(false);
    if (pullHideTimer.current) {
      window.clearTimeout(pullHideTimer.current);
      pullHideTimer.current = null;
    }
    if (pullUpHideTimer.current) {
      window.clearTimeout(pullUpHideTimer.current);
      pullUpHideTimer.current = null;
    }
  }, [props.resetKey]);

  useEffect(() => {
    const el = rootElRef.current;
    if (!el) return;

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1 || zoom.scaleRef.current > ZOOM_THRESHOLD) {
        onTouchCancel();
        return;
      }
      if (event.target instanceof Element && event.target.closest(".jm-sheet-bottom, button, a, input")) return;
      if (refreshing || props.loading) return;

      const atTop = isAtTop();
      const atBottom = isAtBottom();
      dragModeRef.current = null;
      lastDeltaRef.current = 0;
      touchStartRef.current = event.touches[0]?.clientY ?? 0;

      if (atTop) {
        dragModeRef.current = "down";
        setPulling(true);
        setPullDistance(0);
        return;
      }
      if (atBottom && props.canPullUp) {
        dragModeRef.current = "up";
        setPullingUp(true);
        setPullUpDistance(0);
      }
    };

    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 1 || zoom.scaleRef.current > ZOOM_THRESHOLD) {
        onTouchCancel();
        return;
      }
      const mode = dragModeRef.current;
      if (!mode) return;
      const touch = event.touches[0];
      if (!touch) return;
      const delta = touch.clientY - touchStartRef.current;

      if (mode === "down") {
        if (delta <= 0 || !isAtTop()) {
          dragModeRef.current = null;
          lastDeltaRef.current = 0;
          setPulling(false);
          setPullDistance(0);
          return;
        }
        const next = Math.min(160, delta);
        lastDeltaRef.current = next;
        setPullDistance(next);
        // 8px of slack: cancelling the gesture on the very first pixel left the
        // same finger-stroke unable to scroll back the other way.
        if (next >= 8 && event.cancelable) event.preventDefault();
        return;
      }

      if (mode === "up") {
        if (delta >= 0 || !isAtBottom()) {
          dragModeRef.current = null;
          lastDeltaRef.current = 0;
          setPullingUp(false);
          setPullUpDistance(0);
          return;
        }
        const next = Math.min(160, -delta);
        lastDeltaRef.current = next;
        setPullUpDistance(next);
        if (event.cancelable) event.preventDefault();
      }
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length || zoom.scaleRef.current > ZOOM_THRESHOLD || event.defaultPrevented) {
        onTouchCancel();
        return;
      }
      const mode = dragModeRef.current;
      if (!mode) return;
      dragModeRef.current = null;

      if (mode === "down") {
        setPulling(false);
        const ready = lastDeltaRef.current >= PULL_THRESHOLD;
        if (ready && !refreshing) {
          setRefreshing(true);
          setPullDistance(PULL_THRESHOLD);
          void (async () => {
            try {
              await props.onRefresh();
            } catch {
              // ignore
            } finally {
              setRefreshing(false);
              if (pullHideTimer.current) window.clearTimeout(pullHideTimer.current);
              pullHideTimer.current = window.setTimeout(() => {
                setPullDistance(0);
                pullHideTimer.current = null;
              }, 800);
            }
          })();
        } else {
          setPullDistance(0);
        }
      } else if (mode === "up") {
        setPullingUp(false);
        const ready = lastDeltaRef.current >= PULL_UP_THRESHOLD;
        if (ready && props.canPullUp) {
          setPullUpDistance(PULL_UP_THRESHOLD);
          if (pullUpHideTimer.current) window.clearTimeout(pullUpHideTimer.current);
          pullUpHideTimer.current = window.setTimeout(() => {
            setPullUpDistance(0);
            pullUpHideTimer.current = null;
          }, 400);
          props.onPullUp();
        } else {
          setPullUpDistance(0);
        }
      }
    };

    const onTouchCancel = () => {
      dragModeRef.current = null;
      lastDeltaRef.current = 0;
      setPulling(false);
      setPullDistance(0);
      setPullingUp(false);
      setPullUpDistance(0);
    };

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd);
    el.addEventListener("touchcancel", onTouchCancel);

    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [props.canPullUp, props.loading, props.onPullUp, props.onRefresh, refreshing, zoom.scaleRef]);

  const setRootRef = useCallback(
    (node: HTMLDivElement | null) => {
      rootElRef.current = node;
      if (!props.rootRef) return;
      if (typeof props.rootRef === "function") {
        props.rootRef(node);
        return;
      }
      (props.rootRef as MutableRefObject<HTMLDivElement | null>).current = node;
    },
    [props.rootRef],
  );

  return (
    <div
      ref={setRootRef}
      className={`jm-reading-viewport ${props.className ?? ""}`}
      onClick={(e) => {
        if (pulling || refreshing || pullDistance > 0 || pullingUp || pullUpDistance > 0) return;
        zoom.handleClick(e, () => props.onRootClick?.(e));
      }}
    >
      {/* A mere touch at the top used to flash this bubble; only a real pull
          (`pullDistance > 0`) should show it. */}
      {refreshing || pullDistance > 0 ? (
        <div
          className="pointer-events-none absolute inset-x-0 top-[var(--safe-area-top,0px)] z-30 flex justify-center"
        >
          <div
            className="inline-flex items-center gap-2 rounded-full bg-emerald-700/80 px-6 py-4 text-base text-white shadow-md backdrop-blur-md"
            style={{
              transform: `translateY(${Math.round(Math.min(220, pullDistance * 1.1))}px)`,
              transition: pulling ? "none" : "transform 1.6s cubic-bezier(0.2, 0.8, 0.2, 1)",
            }}
          >
            <RefreshCw className="h-4 w-4 animate-spin" />
            {refreshing
              ? "正在刷新..."
              : pullDistance >= PULL_THRESHOLD
                ? "松开刷新"
                : "下拉刷新"}
          </div>
        </div>
      ) : null}

      {props.children}

      {zoomed ? (
        <button
          type="button"
          className="glass-scrim fixed left-[calc(var(--safe-area-left,0px)+1rem)] top-[calc(var(--safe-area-top,0px)+0.75rem)] z-40 rounded-full px-3 py-1 text-xs tabular-nums text-white"
          onClick={() => props.zoomResetRef.current?.()}
        >
          {zoom.scale.toFixed(1)}x · 重置
        </button>
      ) : null}

      {props.canPullUp && (pullingUp || pullUpDistance > 0) ? (
        <div className="pointer-events-none fixed inset-x-0 bottom-[var(--safe-area-bottom,0px)] z-50 flex justify-center">
          <div
            className="inline-flex items-center gap-2 rounded-full bg-emerald-700/80 px-6 py-4 text-base text-white shadow-md backdrop-blur-md"
            style={{
              transform: `translateY(-${Math.round(Math.min(220, pullUpDistance * 1.1))}px)`,
              transition: pullingUp ? "none" : "transform 1.6s cubic-bezier(0.2, 0.8, 0.2, 1)",
            }}
          >
            {pullUpDistance >= PULL_UP_THRESHOLD ? "松开进入下一话" : "上拉进入下一话"}
          </div>
        </div>
      ) : null}
    </div>
  );
}
