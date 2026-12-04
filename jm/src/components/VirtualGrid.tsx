import { Fragment, useLayoutEffect, useMemo, useRef, useState, type Key, type ReactNode } from "react";

import type { ViewMode } from "../hooks/usePersistedViewMode";

type VirtualGridProps<T> = {
  items: readonly T[];
  viewMode: ViewMode;
  renderItem: (item: T, index: number) => ReactNode;
  getKey: (item: T, index: number) => Key;
  overscanRows?: number;
  gapClassName?: string;
};

type RowMeasurements = {
  layoutKey: string;
  gap: number;
  heights: ReadonlyMap<number, number>;
};

const EMPTY_HEIGHTS = new Map<number, number>();

function findRow(offsets: number[], position: number) {
  let low = 0;
  let high = offsets.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high + 1) / 2);
    if (offsets[middle] <= position) low = middle;
    else high = middle - 1;
  }
  return Math.min(low, offsets.length - 2);
}

export default function VirtualGrid<T>({
  items,
  viewMode,
  renderItem,
  getKey,
  overscanRows = 3,
  gapClassName = "gap-3",
}: VirtualGridProps<T>) {
  const rootRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState(() => ({
    top: 0,
    height: window.innerHeight,
    width: 0,
    wide: window.innerWidth >= 768,
  }));
  const [measurements, setMeasurements] = useState<RowMeasurements>({
    layoutKey: "",
    gap: 0,
    heights: EMPTY_HEIGHTS,
  });
  const columns = viewMode === "list" ? 1 : viewport.wide ? 3 : 2;
  const rowCount = Math.ceil(items.length / columns);
  const layoutKey = `${columns}:${viewport.width}:${gapClassName}`;
  const heights = measurements.layoutKey === layoutKey ? measurements.heights : EMPTY_HEIGHTS;
  const gap = measurements.layoutKey === layoutKey ? measurements.gap : 0;
  const estimatedHeight = heights.get(0) ?? heights.values().next().value ??
    (viewMode === "card" ? ((viewport.width || window.innerWidth) / columns) * (4 / 3) + 80 : 100);

  const offsets = useMemo(() => {
    const result = [0];
    for (let row = 0; row < rowCount; row += 1) {
      result.push(result[row] + (heights.get(row) ?? estimatedHeight) + gap);
    }
    return result;
  }, [estimatedHeight, gap, heights, rowCount]);

  const overscan = Math.max(0, Math.floor(overscanRows));
  const firstRow = rowCount === 0 ? 0 : Math.max(0, findRow(offsets, viewport.top) - overscan);
  const endRow = rowCount === 0
    ? 0
    : Math.min(rowCount, findRow(offsets, viewport.top + viewport.height) + 1 + overscan);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    let frame = 0;
    const update = () => {
      frame = 0;
      const bounds = root.getBoundingClientRect();
      const next = {
        top: -bounds.top,
        height: window.innerHeight,
        width: bounds.width,
        wide: window.innerWidth >= 768,
      };
      setViewport((previous) =>
        previous.top === next.top && previous.height === next.height &&
        previous.width === next.width && previous.wide === next.wide ? previous : next,
      );
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(update);
    };

    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    observer?.observe(root);
    if (root.parentElement) observer?.observe(root.parentElement);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      observer?.disconnect();
    };
  }, []);

  useLayoutEffect(() => {
    const container = rowsRef.current;
    if (!container) return;

    const rows = Array.from(container.children);
    const measure = () => {
      const rowGap = Number.parseFloat(window.getComputedStyle(container).rowGap) || 0;
      const measured = new Map<number, number>();
      rows.forEach((node, index) => {
        // A skipped row reports its intrinsic placeholder size.
        if (node.checkVisibility?.({ contentVisibilityAuto: true }) === false) return;
        const height = node.getBoundingClientRect().height;
        if (height > 0) measured.set(firstRow + index, height);
      });

      setMeasurements((previous) => {
        const previousHeights = previous.layoutKey === layoutKey ? previous.heights : EMPTY_HEIGHTS;
        const changed = Array.from(measured).some(([row, height]) => previousHeights.get(row) !== height);
        if (!changed && previous.layoutKey === layoutKey && previous.gap === rowGap) return previous;
        return {
          layoutKey,
          gap: rowGap,
          heights: changed ? new Map([...previousHeights, ...measured]) : previousHeights,
        };
      });
    };

    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(container);
    rows.forEach((row) => observer?.observe(row));
    return () => observer?.disconnect();
  }, [endRow, firstRow, items.length, layoutKey]);

  const rows = [];
  for (let row = firstRow; row < endRow; row += 1) {
    const start = row * columns;
    rows.push(
      <div
        key={row}
        className={`grid ${columns === 3 ? "grid-cols-3" : columns === 2 ? "grid-cols-2" : "grid-cols-1"}`}
        style={{
          columnGap: "inherit",
          contentVisibility: "auto",
          containIntrinsicBlockSize: `auto ${heights.get(row) ?? estimatedHeight}px`,
        }}
      >
        {items.slice(start, start + columns).map((item, index) => (
          <Fragment key={getKey(item, start + index)}>{renderItem(item, start + index)}</Fragment>
        ))}
      </div>,
    );
  }

  return (
    <div ref={rootRef}>
      <div aria-hidden="true" style={{ height: offsets[firstRow], overflowAnchor: "none" }} />
      <div ref={rowsRef} className={`grid ${gapClassName}`}>
        {rows}
      </div>
      <div
        aria-hidden="true"
        style={{ height: offsets[rowCount] - offsets[endRow], overflowAnchor: "none" }}
      />
    </div>
  );
}
