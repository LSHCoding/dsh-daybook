// 周视图、月视图的布局（需求 C-01、C-02，design-spec 9.5、7.4）。纯函数，时区显式传入，测试可以覆盖各地区与夏令时。
// 周视图和月视图都经 splitByDay 把块切到各天，两边显示的同一天内容一致（C-02 验收）。

import type { CalendarBlock, CalendarFocusInterval, DueMarker, LocalDate } from '../../shared/types.ts'
import { addDays, localParts, monthGrid, startOfLocalDay, startOfWeek } from '../../shared/time.ts'
import { crossesLocalMidnight, overlaps } from '../../shared/time-rules.ts'

/** 周视图每小时的高度（design-spec 9.5）。 */
export const HOUR_PX = 48
export const DAY_MINUTES = 24 * 60
export const EARLY_HOURS_END = 7 * 60
const SELECTION_STEP = 15
/** 月视图每天最多显示的块数（C-02）。 */
export const MONTH_MAX_ITEMS = 3

/** 一个块落在某一天里的那一段。分钟数按当地墙上时间算（0–1440），和周视图的时间轴对齐。 */
interface MinuteRange {
  startMin: number
  endMin: number
}

interface TimelineSegment extends MinuteRange {
  key: string
}

export interface DaySegment extends TimelineSegment {
  item: CalendarBlock
  day: LocalDate
  /** 块在当前时区跨过了本地午夜（换时区后才会出现，design-spec 7.4），按天分段并加「跨日」标记。 */
  crossDay: boolean
  continuesBefore: boolean
  continuesAfter: boolean
}

interface WeekColumns {
  /** 重叠组里的第几列（从 0 开始）。 */
  col: number
  /** 重叠组的列数：组内并排等分宽度（C-01「重叠并排显示，都能点到」）。 */
  cols: number
}

export type PlacedSegment = DaySegment & WeekColumns

export interface FocusSegment extends TimelineSegment {
  interval: CalendarFocusInterval
  endAt: number
}

interface PositionedWeekSlice extends MinuteRange {
  key: string
  left: number
  width: number
  primary: boolean
}

export type WeekSlice = PositionedWeekSlice & ({ kind: 'plan'; segment: DaySegment } | { kind: 'focus'; segment: FocusSegment })

function wallMinutes(ms: number, tz: string, includeSeconds: boolean): number {
  const p = localParts(ms, tz)
  const minute = p.hour * 60 + p.minute
  if (!includeSeconds) return minute
  const milliseconds = ms - Math.floor(ms / 1_000) * 1_000
  return minute + (p.second + milliseconds / 1_000) / 60
}

function compareSegments(a: DaySegment, b: DaySegment): number {
  if (a.startMin !== b.startMin) return a.startMin - b.startMin
  if (a.endMin !== b.endMin) return b.endMin - a.endMin
  return a.item.block.id < b.item.block.id ? -1 : a.item.block.id > b.item.block.id ? 1 : 0
}

function compareFocus(a: FocusSegment, b: FocusSegment): number {
  return a.startMin - b.startMin || b.endMin - a.endMin || a.interval.intervalId - b.interval.intervalId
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

function dayBounds(days: readonly LocalDate[], tz: string) {
  return days.map(day => ({ day, start: startOfLocalDay(day, tz), end: startOfLocalDay(addDays(day, 1), tz) }))
}

function dayMinutes(
  startAt: number, endAt: number, bound: { start: number; end: number }, tz: string, includeSeconds = false,
): MinuteRange | null {
  if (startAt >= bound.end || endAt <= bound.start) return null
  const segStart = Math.max(startAt, bound.start)
  const segEnd = Math.min(endAt, bound.end)
  const startMin = segStart === bound.start ? 0 : wallMinutes(segStart, tz, includeSeconds)
  let endMin = segEnd === bound.end ? DAY_MINUTES : wallMinutes(segEnd, tz, includeSeconds)
  // 夏令时结束那天墙上时间会倒回去：这时按实际经过的分钟数画，保证段的高度为正。
  if (endMin <= startMin) endMin = Math.min(DAY_MINUTES, startMin + Math.max(1, Math.round((segEnd - segStart) / 60_000)))
  return { startMin, endMin }
}

/**
 * 把块按天切段。块的起止按当前时区换算；跨过本地午夜的块切成两段（或更多），每段带「跨日」标记。
 * 终点恰好在次日 0:00 的块不算跨日（D32），它在当天的那一段画到 24:00。
 */
export function splitByDay(items: readonly CalendarBlock[], days: readonly LocalDate[], tz: string): Map<LocalDate, DaySegment[]> {
  const out = new Map<LocalDate, DaySegment[]>()
  const bounds = dayBounds(days, tz)
  for (const bound of bounds) out.set(bound.day, [])
  for (const item of items) {
    const { startAt, endAt } = item.block
    if (!(endAt > startAt)) continue
    const crossDay = crossesLocalMidnight(startAt, endAt, tz)
    for (const bound of bounds) {
      const minutes = dayMinutes(startAt, endAt, bound, tz)
      if (minutes === null) continue
      out.get(bound.day)?.push({
        key: `${item.block.id}@${bound.day}`,
        item,
        day: bound.day,
        ...minutes,
        crossDay,
        continuesBefore: startAt < bound.start,
        continuesAfter: endAt > bound.end,
      })
    }
  }
  for (const list of out.values()) list.sort(compareSegments)
  return out
}

/** 一段连续的实际专注只画实际经过的时间。正在计时的区间增长到当前时刻，暂停后的空档由区间边界保留。 */
export function splitFocusByDay(
  intervals: readonly CalendarFocusInterval[], days: readonly LocalDate[], tz: string, now: number,
): Map<LocalDate, FocusSegment[]> {
  const out = new Map<LocalDate, FocusSegment[]>(days.map(day => [day, []]))
  const bounds = dayBounds(days, tz)
  for (const interval of intervals) {
    const { startAt } = interval
    const endAt = interval.endAt ?? now
    if (endAt <= startAt) continue
    for (const bound of bounds) {
      const minutes = dayMinutes(startAt, endAt, bound, tz, true)
      if (minutes === null) continue
      out.get(bound.day)?.push({ key: `focus:${interval.intervalId}@${bound.day}`, interval, endAt, ...minutes })
    }
  }
  return out
}

/**
 * 同一天里的重叠布局：按时间重叠分组（首尾相接不算重叠，与 time-rules 的 overlaps 一致），
 * 组内按开始时间依次放进第一个空出来的列，组内所有段等分宽度。
 */
function layoutColumnGroups<T extends MinuteRange>(segments: readonly T[], compare: (a: T, b: T) => number): Array<Array<T & WeekColumns>> {
  const sorted = [...segments].sort(compare)
  const groups: Array<Array<T & WeekColumns>> = []
  let cluster: Array<T & WeekColumns> = []
  let columnEnds: number[] = []
  let clusterEnd = 0
  const close = (): void => {
    if (cluster.length === 0) return
    for (const seg of cluster) seg.cols = columnEnds.length
    groups.push(cluster)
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
  return groups
}

export function layoutDay(segments: readonly DaySegment[]): PlacedSegment[] {
  return layoutColumnGroups(segments, compareSegments).flat()
}

/** 合并同类区间，供另一侧判断重叠。 */
function coverage(segments: readonly MinuteRange[]): MinuteRange[] {
  const merged: MinuteRange[] = []
  for (const segment of [...segments].sort((a, b) => a.startMin - b.startMin)) {
    const last = merged.at(-1)
    if (last !== undefined && segment.startMin <= last.endMin) last.endMin = Math.max(last.endMin, segment.endMin)
    else merged.push({ startMin: segment.startMin, endMin: segment.endMin })
  }
  return merged
}

function placePlanLane(segments: readonly DaySegment[], besideFocus: ReadonlySet<string>): WeekSlice[] {
  return layoutColumnGroups(segments, compareSegments).flatMap((group): WeekSlice[] => {
    // 同组计划共用宽度。只缩窄与专注直接相交的块，会让原本在右列的计划左移并压住同组计划。
    const laneWidth = group.some(segment => besideFocus.has(segment.key)) ? 50 : 100
    return group.map((segment) => {
      const width = laneWidth / segment.cols
      return {
        kind: 'plan',
        key: `${segment.key}:0`,
        startMin: segment.startMin,
        endMin: segment.endMin,
        left: segment.col * width,
        width,
        primary: true,
        segment,
      }
    })
  })
}

function sliceFocusLane(segments: readonly (FocusSegment & WeekColumns)[], opposite: readonly MinuteRange[]): WeekSlice[] {
  return segments.flatMap((segment) => {
    const parts: PositionedWeekSlice[] = []
    let cursor = segment.startMin
    const add = (endMin: number, split: boolean): void => {
      if (cursor >= endMin) return
      const laneWidth = (split ? 50 : 100) / segment.cols
      parts.push({
        key: `${segment.key}:${parts.length}`,
        startMin: cursor,
        endMin,
        left: (split ? 50 : 0) + segment.col * laneWidth,
        width: laneWidth,
        primary: false,
      })
      cursor = endMin
    }
    for (const other of opposite) {
      if (other.endMin <= cursor) continue
      if (other.startMin >= segment.endMin) break
      add(other.startMin, false)
      add(Math.min(other.endMin, segment.endMin), true)
    }
    add(segment.endMin, false)
    const area = (part: (typeof parts)[number]): number => (part.endMin - part.startMin) * part.width
    const primary = parts.reduce<PositionedWeekSlice | undefined>(
      (best, part) => best === undefined || area(part) > area(best) ? part : best,
      undefined,
    )
    if (primary !== undefined) primary.primary = true
    return parts.map(part => ({ kind: 'focus', ...part, segment }))
  })
}

/** 有专注重叠的计划组全程在左半列，专注在与计划重叠的时段占右半列。 */
export function layoutWeekDay(plan: readonly DaySegment[], focus: readonly FocusSegment[], visibleStart: number): WeekSlice[] {
  const clip = <T extends TimelineSegment>(segments: readonly T[]): T[] => segments
    .filter(segment => segment.endMin > visibleStart)
    .map(segment => ({ ...segment, startMin: Math.max(segment.startMin, visibleStart) }))
  const plans = clip(plan)
  const actuals = clip(focus)
  const focusCoverage = coverage(focus)
  // 用当天完整区间判断相交，展开或折叠凌晨时，跨过折叠边界的计划仍保留占位。
  const besideFocus = new Set(plan
    .filter(segment => focusCoverage.some(other => overlaps(segment.startMin, segment.endMin, other.startMin, other.endMin)))
    .map(segment => segment.key))
  return [
    ...placePlanLane(plans, besideFocus),
    ...sliceFocusLane(layoutColumnGroups(actuals, compareFocus).flat(), coverage(plans)),
  ]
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

/** 拖选覆盖起点和终点之间触及的 15 分钟格，选区不会越过可见时段或次日。 */
export function slotSelection(originY: number, currentY: number, visibleStart: number): MinuteRange {
  const toSteps = (y: number): number => y * 60 / HOUR_PX / SELECTION_STEP
  const start = visibleStart + Math.floor(toSteps(Math.min(originY, currentY))) * SELECTION_STEP
  const end = visibleStart + Math.ceil(toSteps(Math.max(originY, currentY))) * SELECTION_STEP
  const startMin = Math.min(DAY_MINUTES - SELECTION_STEP, Math.max(visibleStart, start))
  return { startMin, endMin: Math.min(DAY_MINUTES, Math.max(startMin + SELECTION_STEP, end)) }
}
