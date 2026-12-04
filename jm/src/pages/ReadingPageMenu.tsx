import { useId, useRef, useState } from "react";
import { Home, ArrowLeft, ChevronDown, X } from "lucide-react";
import { formatChapterTitle, toNavigationId } from "../reading/navigation";
import type { ChapterNavItem } from "../reading/navigation";

function ChapterNavBar(props: {
  chapters: ChapterNavItem[];
  chapterId: string;
  onOpenChapter: (chapterId: string, chapterTitle: string) => void;
}) {
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const directoryId = useId();
  if (props.chapters.length <= 1) return null;
  const list = props.chapters;
  const currentId = props.chapterId;
  const curIdx = list.findIndex((c) => toNavigationId(c.id) === currentId);
  const prev = curIdx > 0 ? list[curIdx - 1] : null;
  const next = curIdx >= 0 && curIdx < list.length - 1 ? list[curIdx + 1] : null;
  return (
    <div className="mt-4 w-full">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="h-10 min-w-0 flex-1 truncate rounded-pill border border-zinc-300 px-2 text-[13px] font-medium text-zinc-900 hover:bg-zinc-50 disabled:opacity-50"
          disabled={!prev}
          onClick={() => {
            if (!prev) return;
            props.onOpenChapter(toNavigationId(prev.id), formatChapterTitle(prev));
          }}
        >
          上一话{prev ? ` · ${formatChapterTitle(prev)}` : ""}
        </button>
        <button
          type="button"
          className="inline-flex h-10 flex-none items-center gap-1 rounded-pill border border-zinc-300 px-2 text-[13px] font-medium text-zinc-900 hover:bg-zinc-50"
          aria-expanded={directoryOpen}
          aria-controls={directoryId}
          onClick={() => setDirectoryOpen((open) => !open)}
        >
          目录（共 {list.length} 话）
          <ChevronDown className={`h-3.5 w-3.5 transition-transform ${directoryOpen ? "rotate-180" : ""}`} />
        </button>
        <button
          type="button"
          className="h-10 min-w-0 flex-1 truncate rounded-pill border border-zinc-300 px-2 text-[13px] font-medium text-zinc-900 hover:bg-zinc-50 disabled:opacity-50"
          disabled={!next}
          onClick={() => {
            if (!next) return;
            props.onOpenChapter(toNavigationId(next.id), formatChapterTitle(next));
          }}
        >
          下一话{next ? ` · ${formatChapterTitle(next)}` : ""}
        </button>
      </div>
      <ul id={directoryId} hidden={!directoryOpen} className="mt-2 max-h-[min(30dvh,14rem)] overflow-y-auto rounded-lg border border-zinc-200 bg-white p-1">
        {directoryOpen && list.map((chapter) => {
          const id = toNavigationId(chapter.id);
          const title = formatChapterTitle(chapter);
          const selected = id === currentId;
          return (
            <li key={id}>
              <button
                type="button"
                aria-current={selected ? "true" : undefined}
                className={`w-full rounded-md px-3 py-2 text-left text-sm ${selected ? "bg-accent/10 font-semibold text-accent" : "text-zinc-700 hover:bg-zinc-50"}`}
                onClick={() => {
                  setDirectoryOpen(false);
                  props.onOpenChapter(id, title);
                }}
              >
                {title}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

type ReadingPageMenuProps = {
  visible: boolean;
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
  onClose: () => void;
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
  continuousReading: boolean;
  onContinuousReadingChange: (enabled: boolean) => void;
};

function PageProgress(props: { page: number; total: number; onJump: (page: number) => void }) {
  const [draft, setDraft] = useState<number | null>(null);
  const pointerId = useRef<number | null>(null);
  const page = draft ?? props.page;
  const clearDraft = () => {
    pointerId.current = null;
    setDraft(null);
  };
  return (
    <label className="mt-3 block text-sm font-medium text-zinc-900">
      <span className="tabular-nums">第 {page} / {props.total} 页</span>
      <input
        type="range"
        min={1}
        max={props.total}
        value={page}
        aria-label="跳转页码"
        aria-valuetext={`第 ${page} / ${props.total} 页`}
        className="mt-1 block w-full touch-none accent-accent"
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
    </label>
  );
}

export default function ReadingPageMenu(props: ReadingPageMenuProps) {
  return (
    <div
      inert={!props.visible}
      className={[
        "jm-sheet-bottom fixed left-0 right-0 bottom-0 z-50 transition-all duration-200",
        props.visible
          ? "pointer-events-auto translate-y-0 opacity-100"
          : "pointer-events-none translate-y-2 opacity-0",
      ].join(" ")}
    >
      <div className="mx-auto w-full min-w-0 max-w-[900px]" onClick={(e) => e.stopPropagation()}>
        <div className="glass relative max-h-[calc(100dvh-var(--safe-area-top,0px)-var(--safe-area-bottom,0px)-2rem)] overflow-y-auto rounded-2xl p-4">
          <button
            type="button"
            className="absolute right-3 top-3 rounded-full p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-700 sm:hidden"
            onClick={(ev) => {
              ev.stopPropagation();
              props.onClose();
            }}
          >
            <X className="h-4 w-4" />
          </button>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col">
              <div className="text-base font-semibold text-zinc-900">阅读</div>
              <div className="text-sm text-zinc-600">{props.chapterTitle}</div>
            </div>
            <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
              <button
                type="button"
                className="flex h-9 items-center justify-center rounded-pill border border-zinc-300 px-3.5 text-[13px] font-medium text-zinc-900 hover:bg-zinc-50"
                onClick={(ev) => {
                  ev.stopPropagation();
                  props.onGoHome();
                }}
              >
                <span className="inline-flex items-center gap-1">
                  <Home className="h-4 w-4" />
                  返回主页
                </span>
              </button>
              <button
                type="button"
                className="flex h-9 items-center justify-center rounded-pill border border-zinc-300 px-3.5 text-[13px] font-medium text-zinc-900 hover:bg-zinc-50"
                onClick={(ev) => {
                  ev.stopPropagation();
                  props.onBack();
                }}
              >
                <span className="inline-flex items-center gap-1">
                  <ArrowLeft className="h-4 w-4" />
                  {props.backLabel ?? "返回详情"}
                </span>
              </button>
            </div>
          </div>
          {props.total > 1 ? (
            <PageProgress key={props.chapterId} page={props.page} total={props.total} onJump={props.onPageJump} />
          ) : null}
          <ChapterNavBar
            chapters={props.chapters}
            chapterId={props.chapterId}
            onOpenChapter={props.onOpenChapter}
          />
          <label className="mt-3 flex cursor-pointer items-center justify-between gap-3 rounded-md border border-zinc-200 px-3 py-2">
            <span className="min-w-0">
              <span className="block text-sm font-medium text-zinc-900">连续阅读</span>
              <span className="block text-xs text-zinc-500">相邻章节预加载并保留滚动边界</span>
            </span>
            <input
              type="checkbox"
              checked={props.continuousReading}
              onChange={(event) => props.onContinuousReadingChange(event.currentTarget.checked)}
              className="h-4 w-4 flex-none accent-zinc-900"
            />
          </label>
          <div className="mt-3 hidden sm:block">
            <div className="text-sm text-zinc-700">
              当前漫画大小（局部）：{" "}
              <span className="font-medium text-zinc-900">
                {props.localScale != null ? Math.round(props.localScale * 100) : 100}%
              </span>
              <span className="ml-2 text-xs text-zinc-500">
                实际 {Math.round(props.effectiveScale * 100)}%
              </span>
            </div>
            <input
              type="range"
              min={props.minScalePercent}
              max={props.maxScalePercent}
              step={5}
              value={Math.round((props.localScale ?? 1) * 100)}
              onChange={(e) => {
                const v = Number(e.currentTarget.value) / 100;
                props.onLocalScaleChange(v);
              }}
              className="mt-2 w-full"
            />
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
          </div>

          <div className="mt-4 hidden sm:block">
            <div className="text-sm text-zinc-700">
              滚动倍率（全局）：{" "}
              <span className="font-medium text-zinc-900">
                {props.wheelMultiplier.toFixed(1)}x
              </span>
            </div>
            <input
              type="range"
              min={1}
              max={6}
              step={0.1}
              value={props.wheelMultiplier}
              onChange={(e) => props.onWheelMultiplierChange(Number(e.currentTarget.value))}
              className="mt-2 w-full"
            />
            <div className="mt-2 flex items-center gap-2 text-xs text-zinc-500">
              <div>1.0x</div>
              <div>6.0x</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
