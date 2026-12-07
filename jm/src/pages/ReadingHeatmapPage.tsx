import { useCallback, useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";

import ConfirmDialog from "../components/ConfirmDialog";
import { registerBackHandler } from "../platform/shell";
import { buildMonthHeatmap, describeDay, formatDuration, formatHoursText, WEEKDAY_LABELS } from "../stats/heatmap";
import { clearReadStats, intensityOf, intensityThresholds, listDays, summarize } from "../stats/readStats";

const monthButtonClass = "flex h-10 w-10 items-center justify-center rounded-md border border-zinc-200 text-zinc-900 hover:bg-zinc-50 disabled:opacity-40 disabled:hover:bg-transparent";

export default function ReadingHeatmapPage() {
  const navigate = useNavigate();
  const fromSettings = useLocation().state?.fromSettings === true;
  const [month, setMonth] = useState(() => new Date());
  const [days, setDays] = useState(listDays);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const today = new Date();
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const { weeks, monthTotalMs, monthActiveDays, canGoNext } = buildMonthHeatmap(days, year, monthIndex, today);
  const recentHours = formatHoursText(summarize(days, today).thisWeekMs);
  const thresholds = intensityThresholds(days);
  const selected = weeks.flatMap((week) => week.cells).find((cell) => cell.key === selectedKey);

  const goBack = useCallback(() => {
    if (fromSettings) navigate(-1);
    else navigate("/home/settings", { replace: true });
  }, [fromSettings, navigate]);
  useEffect(() => registerBackHandler(() => {
    if (confirmClear) setConfirmClear(false);
    else goBack();
    return true;
  }), [confirmClear, goBack]);

  const shiftMonth = (delta: number) => {
    setMonth(new Date(year, monthIndex + delta, 1));
    setSelectedKey(null);
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <button
          type="button"
          onClick={goBack}
          className="inline-flex min-h-10 items-center gap-1.5 rounded-md px-1 text-sm font-medium text-zinc-700 hover:text-zinc-900"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          返回设置
        </button>
        <h1 className="text-lg font-semibold text-zinc-900">阅读热力图</h1>
      </header>

      <dl className="grid grid-cols-3 divide-x divide-zinc-200 rounded-lg bg-surface py-3 text-center">
        {[
          ["最近 7 天", recentHours],
          ["所选月份", formatDuration(monthTotalMs)],
          ["活跃天数", `${monthActiveDays} 天`],
        ].map(([label, value]) => (
          <div key={label} className="min-w-0 px-1.5">
            <dt className="text-xs text-zinc-600">{label}</dt>
            <dd className="mt-1 text-sm font-semibold tabular-nums text-zinc-900">{value}</dd>
          </div>
        ))}
      </dl>

      <section className="space-y-4 rounded-lg bg-surface p-3 sm:p-4" aria-label="月度阅读日历">
        <div className="flex items-center justify-between gap-2">
          <button type="button" className={monthButtonClass} aria-label="上个月" onClick={() => shiftMonth(-1)}>
            <ChevronLeft className="h-5 w-5" aria-hidden="true" />
          </button>
          <h2 className="text-base font-semibold tabular-nums text-zinc-900" aria-live="polite">
            {year}年{monthIndex + 1}月
          </h2>
          <button
            type="button"
            className={monthButtonClass}
            aria-label="下个月"
            disabled={!canGoNext}
            onClick={() => shiftMonth(1)}
          >
            <ChevronRight className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-1.5">
          <div className="grid grid-cols-7 gap-1.5 text-center text-[11px] font-medium text-zinc-600">
            {WEEKDAY_LABELS.map((label) => <span key={label}>{label}</span>)}
          </div>
          {weeks.map(({ cells }) => (
            <div key={cells[0].key} className="grid grid-cols-7 gap-1.5">
              {cells.map((cell) => {
                if (!cell.inMonth) return <span key={cell.key} aria-hidden="true" />;
                const level = intensityOf(cell.stat?.ms ?? 0, thresholds);
                const label = describeDay(cell.key, cell.stat);
                const isSelected = cell.key === selectedKey;
                return (
                  <button
                    key={cell.key}
                    type="button"
                    aria-label={label}
                    aria-current={cell.isToday ? "date" : undefined}
                    aria-pressed={isSelected}
                    onClick={() => setSelectedKey(cell.key)}
                    className={[
                      "flex h-9 items-center justify-center rounded-md text-xs font-medium tabular-nums sm:h-11",
                      cell.future ? "jm-heat-future text-zinc-600" : `jm-heat-${level} ${level === 4 ? "text-accent-fg" : "text-zinc-900"}`,
                      cell.isToday ? "underline decoration-2 underline-offset-4" : "",
                      isSelected ? "outline outline-2 outline-offset-1 outline-accent" : "",
                    ].join(" ")}
                  >
                    {cell.dayOfMonth}
                  </button>
                );
              })}
            </div>
          ))}
        </div>

        <div role="status" className="min-h-9 rounded-md bg-zinc-50 px-3 py-2 text-sm text-zinc-700">
          {selected ? describeDay(selected.key, selected.stat) : "点选日期查看阅读详情"}
        </div>
        <div className="flex items-center justify-end gap-1.5 text-xs text-zinc-600">
          <span>少</span>
          {[0, 1, 2, 3, 4].map((level) => (
            <span key={level} className={`jm-heat-${level} h-3 w-3 rounded-[3px]`} aria-hidden="true" />
          ))}
          <span>多</span>
        </div>
        <p className="text-xs leading-relaxed text-zinc-600">
          只统计 App 在前台时的阅读时长 · 单次最多补记 90 秒
        </p>
      </section>

      <button
        type="button"
        className="min-h-10 self-end rounded-md px-2 text-xs text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900"
        onClick={() => setConfirmClear(true)}
      >
        清空阅读统计
      </button>
      <ConfirmDialog
        open={confirmClear}
        title="清空阅读统计"
        description="将删除本机所有阅读时长、章节和作品统计。"
        confirmLabel="确认清空"
        danger
        onConfirm={() => {
          clearReadStats();
          setDays(listDays());
          setConfirmClear(false);
        }}
        onCancel={() => setConfirmClear(false)}
      />
    </div>
  );
}
