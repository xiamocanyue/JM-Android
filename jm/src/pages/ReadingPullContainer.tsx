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
const FLING_SAMPLE_MS = 100;
const FLING_START_SPEED = 0.2;
const FLING_STOP_SPEED = 0.035;
const FLING_DECAY = Math.log(0.955) / 16.67;

type Point = { x: number; y: number };
type TouchSample = Point & { time: number };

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
    let hadMultipleTouches = false;
    let samples: TouchSample[] = [];
    let flingFrame: number | null = null;
    let paintFrame: number | null = null;
    let panDelta = { x: 0, y: 0 };
    let pendingPinch: ReturnType<typeof pinchGeometry> | null = null;
    let mousePan: { id: number; point: Point; dragging: boolean } | null = null;

    const measure = () => {
      const layers = Array.from(root.querySelectorAll<HTMLElement>("[data-reading-image-layer]"));
      const scrollY = window.scrollY;
      const viewportHeight = window.innerHeight;
      const contentHeight = document.scrollingElement?.scrollHeight ?? viewportHeight;
      const { left } = root.getBoundingClientRect();
      const viewportWidth = root.clientWidth;
      return {
        layers: layers.map((layer) => ({
          layer,
          top: (layer.parentElement?.getBoundingClientRect().top ?? 0) + scrollY,
        })),
        width: layers[0]?.offsetWidth ?? 0,
        viewportWidth,
        centerX: left + viewportWidth / 2,
        viewportHeight,
        contentHeight,
        maxScroll: Math.max(0, contentHeight - viewportHeight),
      };
    };
    let layout: ReturnType<typeof measure> | null = null;
    const getLayout = () => layout ??= measure();
    const visualLimit = (geometry: ReturnType<typeof measure>, scale: number) =>
      Math.max(0, geometry.contentHeight * scale - geometry.viewportHeight);
    const getVisualTop = (geometry: ReturnType<typeof measure>, scale: number) => {
      const maxVisualTop = visualLimit(geometry, scale);
      if (visualScroll?.scrollY === window.scrollY && visualScroll.maxScroll === geometry.maxScroll) {
        return clamp(visualScroll.top, 0, maxVisualTop);
      }
      // Keep the virtual list's native coordinates while mapping the full zoomed range.
      return geometry.maxScroll ? (window.scrollY / geometry.maxScroll) * maxVisualTop : 0;
    };

    const draw = (geometry: ReturnType<typeof measure>, top: number) => {
      const scale = scaleRef.current;
      const scrollY = window.scrollY;
      for (const { layer, top: layerTop } of geometry.layers) {
        if (scale === 1) layer.style.removeProperty("transform");
        else {
          const translateY = layerTop * (scale - 1) + scrollY - top;
          layer.style.transform = 'translate3d(' + x + 'px, ' + translateY + 'px, 0) scale(' + scale + ')';
        }
      }
    };

    const position = (geometry: ReturnType<typeof measure>, scale: number, nextX: number, nextTop: number) => {
      const maxX = Math.max(0, (geometry.width * scale - geometry.viewportWidth) / 2);
      const maxTop = visualLimit(geometry, scale);
      x = clamp(nextX, -maxX, maxX);
      const top = clamp(nextTop, 0, maxTop);
      const scrollY = maxTop ? (top / maxTop) * geometry.maxScroll : 0;
      if (Math.abs(scrollY - window.scrollY) > 0.01) window.scrollTo({ top: scrollY, behavior: "instant" });
      // Keep fractional visual motion even if the native scroll position rounds.
      visualScroll = { top, scrollY: window.scrollY, maxScroll: geometry.maxScroll };
      draw(geometry, top);
      return { hitX: nextX !== x, hitY: nextTop !== top };
    };

    const zoom = (next: number, from: Point, to = from) => {
      const geometry = getLayout();
      const previous = scaleRef.current;
      const scale = clamp(next, 1, 3);
      if (!geometry.width && scale !== 1) return;
      const ratio = scale / previous;
      const top = (getVisualTop(geometry, previous) + from.y) * ratio - to.y;
      const nextX = to.x - geometry.centerX - (from.x - geometry.centerX - x) * ratio;
      scaleRef.current = scale;
      if ((scale > ZOOM_THRESHOLD) !== (previous > ZOOM_THRESHOLD)) {
        root.toggleAttribute("data-reading-zoomed", scale > ZOOM_THRESHOLD);
      }
      // React only renders the one-decimal value shown by the reset button.
      if (Math.round(scale * 10) !== Math.round(previous * 10) ||
        (scale > ZOOM_THRESHOLD) !== (previous > ZOOM_THRESHOLD)) setScale(scale);
      position(geometry, scale, nextX, top);
    };

    const pan = (dx: number, dy: number) => {
      const geometry = getLayout();
      const scale = scaleRef.current;
      return position(geometry, scale, x + dx, getVisualTop(geometry, scale) - dy);
    };
    const paint = () => {
      paintFrame = null;
      const delta = panDelta;
      panDelta = { x: 0, y: 0 };
      const nextPinch = pendingPinch;
      pendingPinch = null;
      if (pinch && nextPinch) {
        zoom(scaleRef.current * (nextPinch.distance / pinch.distance), pinch.center, nextPinch.center);
        pinch = nextPinch;
      } else if (delta.x || delta.y) {
        pan(delta.x, delta.y);
      } else if (scaleRef.current !== 1) {
        const geometry = getLayout();
        const limit = Math.max(0, (geometry.width * scaleRef.current - geometry.viewportWidth) / 2);
        x = clamp(x, -limit, limit);
        draw(geometry, getVisualTop(geometry, scaleRef.current));
      }
    };
    const cancelPaint = () => {
      if (paintFrame !== null) window.cancelAnimationFrame(paintFrame);
      paintFrame = null;
    };
    const queuePaint = () => {
      if (paintFrame === null && flingFrame === null) paintFrame = window.requestAnimationFrame(paint);
    };
    const invalidateLayout = () => {
      layout = null;
      if (scaleRef.current !== 1) queuePaint();
    };
    const onScroll = () => {
      if (scaleRef.current !== 1 && visualScroll?.scrollY !== window.scrollY) queuePaint();
    };

    const cancelFling = () => {
      if (flingFrame !== null) window.cancelAnimationFrame(flingFrame);
      flingFrame = null;
    };
    const startFling = (end: TouchSample) => {
      const last = samples[samples.length - 1];
      if (hadMultipleTouches || !last || end.time - last.time > 80) return;
      const recent = samples.filter(({ time }) => end.time - time <= FLING_SAMPLE_MS);
      const first = recent[0];
      // Release coordinates are stationary when the finger paused before lifting.
      const elapsed = first ? end.time - first.time : 0;
      if (!first || elapsed < 8) return;
      let vx = clamp((end.x - first.x) / elapsed, -3, 3);
      const vertical = Math.abs(end.y - first.y) >= Math.abs(end.x - first.x);
      let vy = clamp((end.y - first.y) / elapsed * (vertical ? 1.25 : 1), -4, 4);
      if (Math.hypot(vx, vy) < FLING_START_SPEED) return;
      let previousTime = performance.now();
      const step = (now: number) => {
        const dt = Math.max(0, now - previousTime);
        previousTime = now;
        const decay = Math.exp(FLING_DECAY * dt);
        const distance = Math.expm1(FLING_DECAY * dt) / FLING_DECAY;
        const { hitX, hitY } = pan(vx * distance, vy * distance);
        vx = hitX || Math.abs(vx * decay) < FLING_STOP_SPEED ? 0 : vx * decay;
        vy = hitY || Math.abs(vy * decay) < FLING_STOP_SPEED ? 0 : vy * decay;
        flingFrame = vx || vy ? window.requestAnimationFrame(step) : null;
      };
      flingFrame = window.requestAnimationFrame(step);
    };

    const reset = () => {
      cancelFling();
      cancelPaint();
      cancelTap();
      samples = [];
      touchPan = null;
      pinch = pendingPinch = null;
      mousePan = null;
      panDelta = { x: 0, y: 0 };
      layout = null;
      if (scaleRef.current !== 1) zoom(1, { x: window.innerWidth / 2, y: window.innerHeight / 2 });
    };
    resetRef.current = reset;
    toggleZoomRef.current = (point) => {
      cancelFling();
      layout = null;
      zoom(scaleRef.current > 1 ? 1 : 2, point);
    };

    const onTouchStart = (event: TouchEvent) => {
      layout = null;
      if (event.touches.length === 1) {
        suppressClick.current = false;
        touchHandled = false;
        hadMultipleTouches = false;
        touchStartedOnImage = isImageTarget(event.target);
        touchPan = clientPoint(event.touches[0]);
        samples = [{ ...touchPan, time: event.timeStamp }];
      } else if (touchStartedOnImage || isImageTarget(event.target)) {
        cancelPaint();
        paint();
        touchStartedOnImage = true;
        hadMultipleTouches = true;
        samples = [];
        cancelTap();
        touchHandled = true;
        pinch = event.touches.length === 2 ? pinchGeometry(event.touches) : null;
      }
    };
    const onTouchMove = (event: TouchEvent) => {
      if (!touchStartedOnImage) return;
      if (event.touches.length === 2) {
        cancelFling();
        const next = pinchGeometry(event.touches);
        if (pinch) {
          pendingPinch = next;
          queuePaint();
        } else pinch = next;
        if (event.cancelable) event.preventDefault();
        return;
      }
      if (event.touches.length !== 1 || !touchPan) return;
      const point = clientPoint(event.touches[0]);
      if (!touchHandled && Math.hypot(point.x - touchPan.x, point.y - touchPan.y) < 5) return;
      cancelTap();
      if (scaleRef.current <= ZOOM_THRESHOLD) return;
      touchHandled = true;
      panDelta.x += point.x - touchPan.x;
      panDelta.y += point.y - touchPan.y;
      touchPan = point;
      if (!hadMultipleTouches) {
        const time = event.timeStamp;
        samples = samples.filter((sample) => time - sample.time <= FLING_SAMPLE_MS);
        samples.push({ ...point, time });
      }
      queuePaint();
      if (event.cancelable) event.preventDefault();
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (touchHandled) {
        suppressClick.current = true;
        if (event.cancelable) event.preventDefault();
        cancelPaint();
        paint();
      }
      pinch = event.touches.length === 2 && touchStartedOnImage ? pinchGeometry(event.touches) : null;
      touchPan = event.touches.length === 1 ? clientPoint(event.touches[0]) : null;
      if (event.touches.length === 0) {
        const released = event.changedTouches[0];
        if (released && touchHandled && scaleRef.current > ZOOM_THRESHOLD) {
          startFling({ ...clientPoint(released), time: event.timeStamp });
        }
        touchStartedOnImage = false;
        samples = [];
      }
    };
    const onTouchCancel = () => {
      cancelFling();
      cancelPaint();
      paint();
      pinch = null;
      touchPan = null;
      samples = [];
      touchStartedOnImage = false;
      touchHandled = false;
      cancelTap();
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || event.button !== 0) return;
      suppressClick.current = false;
      if (scaleRef.current <= ZOOM_THRESHOLD || !isImageTarget(event.target)) return;
      layout = null;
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
      panDelta.x += point.x - mousePan.point.x;
      panDelta.y += point.y - mousePan.point.y;
      queuePaint();
      mousePan.point = point;
    };
    const onPointerEnd = (event: PointerEvent) => {
      if (mousePan?.id === event.pointerId) mousePan = null;
    };
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey || !(event.target instanceof Element) ||
        event.target.closest(".jm-sheet-bottom, button, a, input")) return;
      event.preventDefault();
      cancelFling();
      cancelPaint();
      if (panDelta.x || panDelta.y || pendingPinch) paint();
      layout = null;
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

    const resize = new ResizeObserver(invalidateLayout);
    resize.observe(root);
    const mutations = new MutationObserver(invalidateLayout);
    mutations.observe(root, { childList: true, subtree: true });
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", invalidateLayout);
    window.addEventListener("pointerdown", cancelFling, true);
    window.addEventListener("touchstart", cancelFling, { passive: true, capture: true });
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
      cancelFling();
      cancelPaint();
      cancelTap();
      scaleRef.current = 1;
      root.removeAttribute("data-reading-zoomed");
      root.querySelectorAll<HTMLElement>("[data-reading-image-layer]").forEach((layer) => layer.style.removeProperty("transform"));
      resetRef.current = null;
      resize.disconnect();
      mutations.disconnect();
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", invalidateLayout);
      window.removeEventListener("pointerdown", cancelFling, true);
      window.removeEventListener("touchstart", cancelFling, true);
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
  onSwipe?: (step:number) => void;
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
  const swipe = useRef<{x:number;y:number}|null>(null);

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
      onTouchStart={e=>{
        const target = e.target;
        const t = e.touches[0];
        swipe.current = props.onSwipe && !zoomed && e.touches.length === 1 && target instanceof Element &&
          !!target.closest("[data-reading-image-layer]") ? {x:t.clientX,y:t.clientY} : null;
      }}
      onTouchCancel={()=>{swipe.current=null;}}
      onTouchEnd={e=>{
        const start = swipe.current;
        swipe.current = null;
        const t = e.changedTouches[0];
        if (!start || !t || e.touches.length || zoomed) return;
        const dx = t.clientX-start.x;
        if (Math.abs(dx) > 55 && Math.abs(dx) > 2*Math.abs(t.clientY-start.y)) props.onSwipe?.(dx<0?1:-1);
      }}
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
