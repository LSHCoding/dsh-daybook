// 周视图、月视图的布局（需求 C-01、C-02，design-spec 9.5、7.4）。纯函数，时区显式传入，测试可以覆盖各地区与夏令时。
// 周视图和月视图都经 splitByDay 把块切到各天，两边显示的同一天内容一致（C-02 验收）。

import type { CalendarBlock, DueMarker, LocalDate } from '../../shared/types.ts'
import { addDays, localParts, monthGrid, startOfLocalDay, startOfWeek } from '../../shared/time.ts'
import { crossesLocalMidnight } from '../../shared/time-rules.ts'

/** 周视图每小时的高度（design-spec 9.5）。 */
export const HOUR_PX = 48
export const DAY_MINUTES = 24 * 60
/** 月视图每天最多显示的块数（C-02）。 */
export const MONTH_MAX_ITEMS = 3

/** 一个块落在某一天里的那一段。分钟数按当地墙上时间算（0–1440），和周视图的时间轴对齐。 */
export interface DaySegment {
  key: string
  item: CalendarBlock
  day: LocalDate
  startMin: number
  endMin: number
  /** 块在当前时区跨过了本地午夜（换时区后才会出现，design-spec 7.4），按天分段并加「跨日」标记。 */
  crossDay: boolean
  continuesBefore: boolean
  continuesAfter: boolean
}

export interface PlacedSegment extends DaySegment {
  /** 重叠组里的第几列（从 0 开始）。 */
  col: number
  /** 重叠组的列数：组内并排等分宽度（C-01「重叠并排显示，都能点到」）。 */
  cols: number
}

function wallMinutes(ms: number, tz: string): number {
  const p = localParts(ms, tz)
  return p.hour * 60 + p.minute
}

function compareSegments(a: DaySegment, b: DaySegment): number {
  if (a.startMin !== b.startMin) return a.startMin - b.startMin
  if (a.endMin !== b.endMin) return b.endMin - a.endMin
  return a.item.block.id < b.item.block.id ? -1 : a.item.block.id > b.item.block.id ? 1 : 0
}

/** 某日所在周的七天（周起始按设置，C-05）。 */
export function weekDays(anchor: LocalDate, weekStart: 0 | 1): LocalDate[] {
  const first = startOfWeek(anchor, weekStart)
  return Array.from({ length: 7 }, (_, i) => addDays(first, i))
}

/** 一组连续日期对应的查询区间 [首日 0:00, 末日次日 0:00)。 */
export function rangeOfDays(days: readonly LocalDate[], tz: string): { from: number; to: number } {
  const first = days[0]
  const last = days.at(-1)
  if (first === undefined || last === undefined) return { from: 0, to: 0 }
  return { from: startOfLocalDay(first, tz), to: startOfLocalDay(addDays(last, 1), tz) }
}

/**
 * 把块按天切段。块的起止按当前时区换算；跨过本地午夜的块切成两段（或更多），每段带「跨日」标记。
 * 终点恰好在次日 0:00 的块不算跨日（D32），它在当天的那一段画到 24:00。
 */
export function splitByDay(items: readonly CalendarBlock[], days: readonly LocalDate[], tz: string): Map<LocalDate, DaySegment[]> {
  const out = new Map<LocalDate, DaySegment[]>()
  const bounds = days.map(day => ({ day, start: startOfLocalDay(day, tz), end: startOfLocalDay(addDays(day, 1), tz) }))
  for (const bound of bounds) out.set(bound.day, [])
  for (const item of items) {
    const { startAt, endAt } = item.block
    if (!(endAt > startAt)) continue
    const crossDay = crossesLocalMidnight(startAt, endAt, tz)
    for (const bound of bounds) {
      if (startAt >= bound.end || endAt <= bound.start) continue
      const segStart = Math.max(startAt, bound.start)
      const segEnd = Math.min(endAt, bound.end)
      const startMin = segStart === bound.start ? 0 : wallMinutes(segStart, tz)
      let endMin = segEnd === bound.end ? DAY_MINUTES : wallMinutes(segEnd, tz)
      // 夏令时结束那天墙上时间会倒回去：这时按实际经过的分钟数画，保证段的高度为正。
      if (endMin <= startMin) endMin = Math.min(DAY_MINUTES, startMin + Math.max(1, Math.round((segEnd - segStart) / 60_000)))
      out.get(bound.day)?.push({
        key: `${item.block.id}@${bound.day}`,
        item,
        day: bound.day,
        startMin,
        endMin,
        crossDay,
        continuesBefore: startAt < bound.start,
        continuesAfter: endAt > bound.end,
      })
    }
  }
  for (const list of out.values()) list.sort(compareSegments)
  return out
}

/**
 * 同一天里的重叠布局：按时间重叠分组（首尾相接不算重叠，与 time-rules 的 overlaps 一致），
 * 组内按开始时间依次放进第一个空出来的列，组内所有段等分宽度。
 */
export function layoutDay(segments: readonly DaySegment[]): PlacedSegment[] {
  const sorted = [...segments].sort(compareSegments)
  const placed: PlacedSegment[] = []
  let cluster: PlacedSegment[] = []
  let columnEnds: number[] = []
  let clusterEnd = 0
  const close = (): void => {
    for (const seg of cluster) seg.cols = columnEnds.length
    placed.push(...cluster)
    cluster = []
    columnEnds = []
  }
  for (const seg of sorted) {
    if (cluster.length > 0 && seg.startMin >= clusterEnd) close()
    clusterEnd = cluster.length === 0 ? seg.endMin : Math.max(clusterEnd, seg.endMin)
    let col = columnEnds.findIndex(end => end <= seg.startMin)
    if (col === -1) {
      col = columnEnds.length
      columnEnds.push(seg.endMin)
    } else {
      columnEnds[col] = seg.endMin
    }
    cluster.push({ ...seg, col, cols: 1 })
  }
  close()
  return placed
}

/** 截止日期按日分组（C-04）。 */
export function groupDues(dues: readonly DueMarker[]): Map<LocalDate, DueMarker[]> {
  const out = new Map<LocalDate, DueMarker[]>()
  for (const due of dues) {
    const list = out.get(due.dueDate)
    if (list === undefined) out.set(due.dueDate, [due])
    else list.push(due)
  }
  return out
}

export interface MonthCell {
  day: LocalDate
  inMonth: boolean
  /** 按开始时间排的前 3 条。 */
  visible: DaySegment[]
  /** 折叠进「还有 N 项」的条数。 */
  hidden: number
  all: DaySegment[]
  dues: DueMarker[]
}

/** 月视图的 6 × 7 网格：每天最多 3 条（按开始时间），超出的折叠（C-02）。 */
export function monthCells(
  anchor: LocalDate,
  weekStart: 0 | 1,
  items: readonly CalendarBlock[],
  dues: readonly DueMarker[],
  tz: string,
): MonthCell[] {
  const days = monthGrid(anchor, weekStart)
  const segments = splitByDay(items, days, tz)
  const dueMap = groupDues(dues)
  const month = anchor.slice(0, 7)
  return days.map((day) => {
    const all = segments.get(day) ?? []
    return {
      day,
      inMonth: day.startsWith(month),
      visible: all.slice(0, MONTH_MAX_ITEMS),
      hidden: Math.max(0, all.length - MONTH_MAX_ITEMS),
      all,
      dues: dueMap.get(day) ?? [],
    }
  })
}

/** 段内的分钟数（0–1440）写成 HH:mm。月视图每条前面的时刻用它：跨日块在第二天的那段从 00:00 开始，不显示前一天的起点。 */
export function minuteLabel(minutes: number): string {
  const clamped = Math.max(0, Math.min(DAY_MINUTES, Math.round(minutes)))
  return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`
}

/** 点空白时段时取的开始分钟：按 30 分钟向下取整（design-spec 9.5），并且留出至少 30 分钟。 */
export function slotMinute(offsetY: number): number {
  const minute = Math.floor((offsetY / HOUR_PX) * 2) * 30
  return Math.min(DAY_MINUTES - 30, Math.max(0, minute))
}
