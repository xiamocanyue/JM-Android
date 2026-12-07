/**
 * 热力图的数据整理：把「按天的记录」排成一张按周分行的日历网格。
 *
 * 布局照搬 GitHub 贡献图 / B 站听歌日历的做法：列 = 周，行 = 周一..周日，
 * 这样 53 列就能装下一年。这里默认画最近 `weeks` 周（含本周），
 * 起点对齐到那一周的周一，结尾固定为本周末，保证每行都是完整的 7 格。
 */
import { dayKey, parseDayKey, shiftDay, type DayStat } from "./readStats";

export type HeatCell = {
  key: string;
  date: Date;
  stat: DayStat | null;
  /** 还没到的日期（本周之后的日子）——渲染成空格子 */
  future: boolean;
};

export type HeatWeek = { cells: HeatCell[] };

export type HeatmapModel = {
  weeks: HeatWeek[];
  /** 每个月第一次出现时打标签：columnIndex → "8月" */
  monthLabels: Array<{ column: number; label: string }>;
  /** 有数据的第一天（用于「共 N 天有记录」之类） */
  firstActive: Date | null;
  lastActive: Date | null;
};

const WEEKDAY_LABELS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

export { WEEKDAY_LABELS };

/** JS 的 getDay() 是周日=0，转成「周一=0 .. 周日=6」。 */
function mondayIndex(date: Date): number {
  return (date.getDay() + 6) % 7;
}

/**
 * @param days   `listDays()` 的返回
 * @param today  参考「今天」（测试可注入）
 * @param weeks  画多少列，默认 26（约半年，手机上一屏能横向滚动看完）
 */
export function buildHeatmap(
  days: Array<{ key: string; stat: DayStat }>,
  today: Date = new Date(),
  weeks = 26,
): HeatmapModel {
  const byKey = new Map(days.map((d) => [d.key, d.stat]));

  // 本周一 → 往前推 (weeks-1) 周 → 网格起点；终点是本周日。
  const endOfWeek = shiftDay(today, 6 - mondayIndex(today));
  const start = shiftDay(endOfWeek, -(weeks * 7 - 1));

  const model: HeatmapModel = {
    weeks: [],
    monthLabels: [],
    firstActive: null,
    lastActive: null,
  };

  const todayKey = dayKey(today);
  for (let w = 0; w < weeks; w += 1) {
    const cells: HeatCell[] = [];
    for (let d = 0; d < 7; d += 1) {
      const date = shiftDay(start, w * 7 + d);
      const key = dayKey(date);
      const stat = byKey.get(key) ?? null;
      cells.push({ key, date, stat, future: key > todayKey });
      if (stat && stat.ms > 0) {
        if (!model.firstActive) model.firstActive = date;
        model.lastActive = date;
      }
    }
    model.weeks.push({ cells });
  }

  // 月份标签：列里出现「该月 1 号」时打标签；如果这个月是从网格外面延续进来的
  // （网格起点就是月末），就在第 0 列补一个。间距不足 3 列就跳过一个标签，避免挤字。
  let lastMonth = -1;
  let lastLabelColumn = -3;
  for (let w = 0; w < model.weeks.length; w += 1) {
    const cells = model.weeks[w].cells;
    let month = -1;
    for (const cell of cells) {
      if (cell.date.getDate() === 1) {
        month = cell.date.getMonth();
        break;
      }
    }
    if (month === -1) {
      // 这周不在月初：只有网格第一列（月份从外面延续进来）才用周一的月份。
      if (w === 0) month = cells[0].date.getMonth();
      else continue;
    }
    if (month === lastMonth) continue;
    lastMonth = month;
    if (w - lastLabelColumn < 3) continue;
    lastLabelColumn = w;
    model.monthLabels.push({ column: w, label: `${month + 1}月` });
  }

  return model;
}

export type MonthHeatCell = HeatCell & {
  dayOfMonth: number;
  inMonth: boolean;
  isToday: boolean;
};

export type MonthHeatmapModel = {
  weeks: Array<{ cells: MonthHeatCell[] }>;
  monthTotalMs: number;
  monthActiveDays: number;
  monthChapters: number;
  monthComics: number;
  canGoNext: boolean;
};

export function buildMonthHeatmap(
  days: Array<{ key: string; stat: DayStat }>,
  year: number,
  monthIndex: number,
  today: Date = new Date(),
): MonthHeatmapModel {
  const first = new Date(year, monthIndex, 1);
  const last = new Date(year, monthIndex + 1, 0);
  const start = shiftDay(first, -mondayIndex(first));
  const weekCount = Math.ceil((mondayIndex(first) + last.getDate()) / 7);
  const todayKey = dayKey(today);
  const byKey = new Map(days.map(({ key, stat }) => [key, stat]));
  const model: MonthHeatmapModel = {
    weeks: [],
    monthTotalMs: 0,
    monthActiveDays: 0,
    monthChapters: 0,
    monthComics: 0,
    canGoNext: year * 12 + monthIndex < today.getFullYear() * 12 + today.getMonth(),
  };

  for (let week = 0; week < weekCount; week += 1) {
    const cells: MonthHeatCell[] = [];
    for (let weekday = 0; weekday < 7; weekday += 1) {
      const date = shiftDay(start, week * 7 + weekday);
      const key = dayKey(date);
      const stat = byKey.get(key) ?? null;
      const inMonth = date.getMonth() === monthIndex;
      cells.push({ key, date, dayOfMonth: date.getDate(), stat, inMonth, future: key > todayKey, isToday: key === todayKey });
      if (inMonth && stat) {
        model.monthTotalMs += stat.ms;
        model.monthActiveDays += Number(stat.ms > 0);
        model.monthChapters += stat.chapters;
        model.monthComics += stat.comics;
      }
    }
    model.weeks.push({ cells });
  }

  return model;
}

export function formatHoursText(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0.0 小时";
  if (ms < 360_000) return "< 0.1 小时";
  return `${(ms / 3_600_000).toFixed(1)} 小时`;
}

/** 把毫秒说成人话：<1 分钟、`12 分钟`、`1.5 小时`。 */
export function formatDuration(ms: number, { compact = false } = {}): string {
  if (!Number.isFinite(ms) || ms <= 0) return compact ? "0" : "0 分钟";
  const totalMinutes = Math.round(ms / 60_000);
  if (totalMinutes < 1) return compact ? "<1m" : "不到 1 分钟";
  if (totalMinutes < 60) return compact ? `${totalMinutes}m` : `${totalMinutes} 分钟`;
  const hours = ms / 3_600_000;
  const text = hours < 10 ? hours.toFixed(1).replace(/\.0$/, "") : String(Math.round(hours));
  return compact ? `${text}h` : `${text} 小时`;
}

/** 给某天做一句说明（热力图 tooltip / 点击后的详情）。 */
export function describeDay(key: string, stat: DayStat | null): string {
  const date = parseDayKey(key);
  const label = date ? `${date.getMonth() + 1} 月 ${date.getDate()} 日` : key;
  if (!stat || stat.ms <= 0) return `${label} · 没有阅读`;
  const parts = [formatDuration(stat.ms)];
  if (stat.chapters > 0) parts.push(`${stat.chapters} 话`);
  if (stat.comics > 0) parts.push(`${stat.comics} 部`);
  return `${label} · ${parts.join(" · ")}`;
}

/**
 * 「今天 / 昨天 / 3 天前 / 10 月 24 日」。
 *
 * 最近一周用相对说法（更容易有「我一直在读」的感觉），再往前就退回日期 —— 一年
 * 前的「308 天前」没有意义。
 */
export function formatRelativeDay(key: string, today: Date = new Date()): string {
  const date = parseDayKey(key);
  if (!date) return key;
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((startOf(today) - startOf(date)) / 86_400_000);
  if (diff === 0) return "今天";
  if (diff === 1) return "昨天";
  if (diff === 2) return "前天";
  if (diff > 2 && diff <= 7) return `${diff} 天前`;
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}
