import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronLeft, ChevronRight, Home, List, SlidersHorizontal, X } from "lucide-react";
import { hasAndroidShell, registerBackHandler } from "../platform/shell";
import { formatChapterTitle, toNavigationId } from "../reading/navigation";
import type { ChapterNavItem } from "../reading/navigation";
import { MAX_WHEEL_MULTIPLIER, MIN_WHEEL_MULTIPLIER } from "../settings/userSettings";

type ReadingPageMenuProps = {
  controls: React.ReactNode;
  running: boolean;
  chapterTitle: string;
  chapters: ChapterNavItem[];
  chapterId: string;
  page: number;
  total: number;
  onPageJump: (page: number) => void;
  onOpenChapter: (chapterId: string, chapterTitle: string) => void;
  onGoHome: () => void;
  onBack: () => void;
  backLabel?: string;
  localScale: number | null;
  effectiveScale: number;
  minScalePercent: number;
  maxScalePercent: number;
  defaultScalePercent: number;
  onLocalScaleChange: (value: number) => void;
  onLocalScaleReset: () => void;
  onLocalScaleFollow: () => void;
  wheelMultiplier: number;
  onWheelMultiplierChange: (value: number) => void;
};

const dockButton =
  "flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-zinc-700 hover:bg-zinc-100/70 disabled:opacity-50";
const pageCounter = "shrink-0 px-1 text-[11px] font-medium tabular-nums text-zinc-700";

function PageProgress(props: { page: number; total: number; onJump: (page: number) => void }) {
  const [draft, setDraft] = useState<number | null>(null);
  const pointerId = useRef<number | null>(null);
  const page = draft ?? props.page;
  const clearDraft = () => {
    pointerId.current = null;
    setDraft(null);
  };
  return (
    <>
      <input
        type="range"
        min={1}
        max={props.total}
        value={page}
        aria-label="跳转页码"
        aria-valuetext={`第 ${page} / ${props.total} 页`}
        className="h-6 min-w-0 flex-1 touch-none accent-accent"
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          pointerId.current = event.pointerId;
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onChange={(event) => {
          const target = event.currentTarget.valueAsNumber;
          if (pointerId.current != null) setDraft(target);
          else props.onJump(target);
        }}
        onPointerUp={(event) => {
          if (pointerId.current !== event.pointerId) return;
          const target = event.currentTarget.valueAsNumber;
          clearDraft();
          props.onJump(target);
        }}
        onPointerCancel={clearDraft}
        onLostPointerCapture={clearDraft}
      />
      <span className={pageCounter}>{page}/{props.total}</span>
    </>
  );
}

export default function ReadingPageMenu(props: ReadingPageMenuProps) {
  const [openPopover, setOpenPopover] = useState<"directory" | "display" | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const popoverTrigger = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => { if (props.running) setOpenPopover(null); }, [props.running]);
  const directoryId = useId();
  const displayId = useId();
  const directoryOpen = openPopover === "directory";
  const displayOpen = openPopover === "display";
  const closePopover = useCallback(() => {
    setOpenPopover(null);
    popoverTrigger.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    if (!openPopover) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !dockRef.current?.contains(event.target)) {
        setOpenPopover(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      closePopover();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    const unregisterBack = registerBackHandler(() => {
      closePopover();
      return true;
    });
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      unregisterBack();
    };
  }, [closePopover, openPopover]);

  const currentIndex = props.chapters.findIndex((chapter) => toNavigationId(chapter.id) === props.chapterId);
  const prev = currentIndex > 0 ? props.chapters[currentIndex - 1] : undefined;
  const next = currentIndex >= 0 ? props.chapters[currentIndex + 1] : undefined;
  const chapterTitle = props.chapterTitle || "阅读中";
  const backLabel = props.backLabel ?? "返回详情";
  const togglePopover = (popover: "directory" | "display", trigger: HTMLButtonElement) => {
    popoverTrigger.current = trigger;
    setOpenPopover((current) => (current === popover ? null : popover));
  };
  const openChapter = (chapter: ChapterNavItem) => {
    if (openPopover) closePopover();
    props.onOpenChapter(toNavigationId(chapter.id), formatChapterTitle(chapter));
  };

  return (
    <div className="jm-sheet-bottom pointer-events-none fixed inset-x-0 z-40 pb-2 pl-[calc(var(--safe-area-left,0px)+0.75rem)] pr-[calc(var(--safe-area-right,0px)+0.75rem)]">
      <div
        ref={dockRef}
        className="pointer-events-auto relative mx-auto w-full max-w-[900px]"
        onClick={(event) => event.stopPropagation()}
      >
        <nav aria-label="阅读导航" className="glass glass-nav flex h-11 items-center gap-1.5 rounded-full px-2 shadow-lg">
          <button type="button" className={dockButton} aria-label={backLabel} title={backLabel} onClick={props.onBack}>
            <ArrowLeft className="h-4 w-4" />
          </button>
          <button type="button" className={dockButton} aria-label="返回主页" title="返回主页" onClick={props.onGoHome}>
            <Home className="h-4 w-4" />
          </button>

          {props.total > 1 ? (
            <PageProgress key={props.chapterId} page={props.page} total={props.total} onJump={props.onPageJump} />
          ) : (
            <>
              <span title={chapterTitle} className="min-w-0 flex-1 truncate text-center text-xs font-medium text-zinc-700">
                {chapterTitle}
              </span>
              {props.total === 1 ? <span className={pageCounter}>1/1</span> : null}
            </>
          )}

          {props.chapters.length > 1 ? (
            <>
              <button
                type="button"
                className={dockButton}
                disabled={!prev}
                aria-label="上一话"
                title="上一话"
                onClick={() => prev && openChapter(prev)}
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                className={dockButton}
                aria-label="目录"
                title="目录"
                aria-expanded={directoryOpen}
                aria-controls={directoryOpen ? directoryId : undefined}
                onClick={(event) => togglePopover("directory", event.currentTarget)}
              >
                <List className="h-4 w-4" />
              </button>
              <button
                type="button"
                className={dockButton}
                disabled={!next}
                aria-label="下一话"
                title="下一话"
                onClick={() => next && openChapter(next)}
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </>
          ) : null}

            <button
              type="button"
              className={dockButton}
              aria-label={hasAndroidShell() ? "阅读选项" : "桌面阅读缩放与滚轮"}
              title="阅读选项"
              aria-expanded={displayOpen}
              aria-controls={displayOpen ? displayId : undefined}
              onClick={(event) => togglePopover("display", event.currentTarget)}
            >
              <SlidersHorizontal className="h-4 w-4" />
            </button>
        </nav>

        {directoryOpen && props.chapters.length > 1 ? (
          <div
            id={directoryId}
            className="glass absolute bottom-full left-0 right-0 mb-2 max-h-[min(42dvh,18rem)] overflow-y-auto overscroll-contain rounded-2xl p-2 shadow-xl"
          >
            <div className="flex items-center gap-2 pl-3">
              <span className="min-w-0 flex-1 truncate text-sm font-semibold text-zinc-900" title={chapterTitle}>
                {chapterTitle}
              </span>
              <span className="shrink-0 text-xs text-zinc-600">共 {props.chapters.length} 话</span>
              <button type="button" className={dockButton} aria-label="关闭目录" onClick={closePopover}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <ul className="mt-1">
              {props.chapters.map((chapter) => {
                const id = toNavigationId(chapter.id);
                const selected = id === props.chapterId;
                return (
                  <li key={id}>
                    <button
                      type="button"
                      aria-current={selected ? "true" : undefined}
                      className={`w-full rounded-md px-3 py-2 text-left text-sm ${selected ? "bg-accent/[0.12] font-semibold text-accent" : "text-zinc-700 hover:bg-zinc-100/70"}`}
                      onClick={() => openChapter(chapter)}
                    >
                      {formatChapterTitle(chapter)}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}

        {displayOpen ? (
          <div
            id={displayId}
            className="glass absolute bottom-full right-0 mb-2 max-h-[70dvh] w-full max-w-xs overflow-y-auto overscroll-contain rounded-2xl p-4 shadow-xl"
          >
            {props.controls}
            <label className="block text-sm text-zinc-700">
              当前漫画大小（局部）：{" "}
              <span className="font-medium text-zinc-900">{Math.round((props.localScale ?? 1) * 100)}%</span>
              <span className="ml-2 text-xs text-zinc-500">实际 {Math.round(props.effectiveScale * 100)}%</span>
              <input
                type="range"
                min={props.minScalePercent}
                max={props.maxScalePercent}
                step={5}
                value={Math.round((props.localScale ?? 1) * 100)}
                aria-label="当前漫画大小"
                onChange={(event) => props.onLocalScaleChange(event.currentTarget.valueAsNumber / 100)}
                className="mt-2 block w-full accent-accent"
              />
            </label>
            <div className="mt-2 flex items-center gap-2">
              <button
                type="button"
                className="h-8 rounded-md border border-zinc-200 bg-white px-2 text-xs hover:bg-zinc-50"
                onClick={props.onLocalScaleReset}
              >
                重置局部（{props.defaultScalePercent}%）
              </button>
              <button
                type="button"
                className="h-8 rounded-md border border-zinc-200 bg-white px-2 text-xs hover:bg-zinc-50"
                onClick={props.onLocalScaleFollow}
              >
                跟随全局
              </button>
            </div>
            <div className="hidden sm:block"><label className="mt-4 block text-sm text-zinc-700">
              滚动倍率（全局）：{" "}
              <span className="font-medium text-zinc-900">{props.wheelMultiplier.toFixed(1)}x</span>
              <input
                type="range"
                min={MIN_WHEEL_MULTIPLIER}
                max={MAX_WHEEL_MULTIPLIER}
                step={0.1}
                value={props.wheelMultiplier}
                aria-label="滚动倍率"
                onChange={(event) => props.onWheelMultiplierChange(event.currentTarget.valueAsNumber)}
                className="mt-2 block w-full accent-accent"
              />
            </label>
            <div className="mt-2 flex items-center justify-between text-xs text-zinc-500">
              <span>{MIN_WHEEL_MULTIPLIER.toFixed(1)}x</span>
              <span>{MAX_WHEEL_MULTIPLIER.toFixed(1)}x</span>
            </div></div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
