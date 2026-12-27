// 周视图、月视图的布局（需求 C-01、C-02，design-spec 9.5、7.4）。纯函数，时区显式传入，测试可以覆盖各地区与夏令时。
// 周视图和月视图都经 splitByDay 把块切到各天，两边显示的同一天内容一致（C-02 验收）。

import type { CalendarBlock, CalendarFocusInterval, DueMarker, LocalDate, UiPage } from '../../shared/types.ts'
import { addDays, diffDays, localParts, monthGrid, startOfLocalDay, startOfWeek, weekdayOf } from '../../shared/time.ts'
import { crossesLocalMidnight } from '../../shared/time-rules.ts'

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

/** 周视图里的一块计划：同类计划重叠时并排（col / cols），块高不到 --db-block-min-text 时只写一行小字标题（tiny）。 */
export interface PlanSlice extends MinuteRange {
  key: string
  segment: DaySegment
  col: number
  cols: number
  tiny: boolean
  /** 这一簇计划和当天所有专注都不在时间上重叠：占满整列，不给实际轨道让位。 */
  full: boolean
}

/** 并排放不下的计划收成最右一列的「+N」：覆盖这一簇里被收起的计划的起止范围；一天里有几簇放不下就有几个。 */
export interface MoreSlice extends MinuteRange {
  /** 'more:' 加簇序号：同一天的几个「+N」靠它区分。 */
  key: string
  col: number
  cols: number
  hidden: DaySegment[]
  /** 这一簇都不和专注重叠时才占满整列。 */
  full: boolean
}

/** 实际轨道上的一段专注；同类重叠时在轨道内等分（lane / lanes）。 */
export interface ActualSlice extends MinuteRange {
  key: string
  segment: FocusSegment
  lane: number
  lanes: number
  /** 这一簇专注和当天所有计划都不在时间上重叠：轨道占满整列。 */
  full: boolean
}

export interface WeekDayLayout {
  plans: PlanSlice[]
  more: MoreSlice[]
  actuals: ActualSlice[]
}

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

/** 3 天视图的三天：从 first 起连续三天，不受周起始设置影响。 */
export function threeDays(first: LocalDate): LocalDate[] {
  return [first, addDays(first, 1), addDays(first, 2)]
}

/** 从某天起的 3 天视图。起点就是今天时不带 date：小程序常驻过夜，带了日期第二天就不再从「今天」开始了。 */
export function threeDayPage(date: LocalDate, today: LocalDate): UiPage {
  return date === today ? { name: 'week', days: 3 } : { name: 'week', date, days: 3 }
}

/** 从周、月视图切进 3 天视图：看的那一周包含今天就从今天开始（页面带着的日期可能是前几天留下的），别的周从那一天开始。 */
export function enterThreeDays(date: LocalDate, today: LocalDate, weekStart: 0 | 1): UiPage {
  return threeDayPage(weekDays(date, weekStart).includes(today) ? today : date, today)
}

/** ISO 周（周一开始，含当年第一个周四的那周是第 1 周）：页头「2026 · 第 50 周」。年份是那一周的周四所在的年。 */
export function isoWeek(date: LocalDate): { year: number; week: number } {
  const thursday = addDays(date, 3 - ((weekdayOf(date) + 6) % 7))
  const year = Number(thursday.slice(0, 4))
  return { year, week: 1 + Math.floor(diffDays(`${year}-01-01`, thursday) / 7) }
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
  // 一天的第一刻不一定是 00:00：午夜切夏令时的时区（哈瓦那、圣地亚哥）当天从 01:00 开始，所以也按墙上时间算。
  const startMin = wallMinutes(segStart, tz, includeSeconds)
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

/** 计划块的最窄宽度、实际轨道占日列的比例（和 tokens.css 的 --db-block-min-width、--db-trace-width 一致）。 */
const BLOCK_MIN_WIDTH_PX = 36
const TRACE_WIDTH_RATIO = 0.4
/** 块高低于它只写一行小字标题（--db-block-min-text）。 */
export const BLOCK_MIN_TEXT_PX = 16

/**
 * 同一簇重叠的计划最多并排几列，按日列的实际宽度算（不按窗口宽度：待办栏打开后日列比窄窗口还窄）：取不超过 3 的最大 n，
 * 使每块宽「可用宽 / n − 2」不小于 36，至少 2 列。未来的日子可用宽是列宽 − 4；今天和过去的日子右边让出实际轨道，可用宽是列宽 × 60% − 9。
 */
export function maxBlockColumns(columnWidth: number, future: boolean): 2 | 3 {
  const available = future ? columnWidth - 4 : columnWidth * (1 - TRACE_WIDTH_RATIO) - 9
  return available / 3 - 2 >= BLOCK_MIN_WIDTH_PX ? 3 : 2
}

/**
 * 周视图一天的布局：计划块并排（超过 maxCols 的收成最右一列的「+N」），实际专注单独排进右侧的实际轨道，两边互不切片。
 * 计划簇和专注簇只在时间上有重叠时才并排；簇里没有任何一段和对面重叠，就带 full，占满整列。
 * visibleStart 之前的部分裁掉（凌晨折叠时）。maxColsOf 可以是固定的列数，也可以按「这一簇是不是 full」取列数。
 */
export function layoutWeekDay(
  plan: readonly DaySegment[], focus: readonly FocusSegment[], visibleStart: number, maxColsOf: number | ((full: boolean) => number) = 3,
): WeekDayLayout {
  const clip = <T extends TimelineSegment>(segments: readonly T[]): T[] => segments
    .filter(segment => segment.endMin > visibleStart)
    .map(segment => ({ ...segment, startMin: Math.max(segment.startMin, visibleStart) }))
  const clippedPlan = clip(plan)
  const clippedFocus = clip(focus)
  // 严格重叠，首尾相接不算（和 time-rules 的 overlaps 一致）。一簇里任何一段和对面有重叠，整簇都留在并排的 60% / 40% 里。
  const overlapsAny = (group: readonly MinuteRange[], others: readonly MinuteRange[]): boolean => group
    .some(a => others.some(b => a.startMin < b.endMin && b.startMin < a.endMin))
  const plans: PlanSlice[] = []
  const more: MoreSlice[] = []
  // 每一簇各自收起各自的块：整天合成一个「+N」的话，中间不相干的块会被盖住，列表里也混着别的簇。
  layoutColumnGroups(clippedPlan, compareSegments).forEach((group, index) => {
    const full = !overlapsAny(group, clippedFocus)
    // 并排上限按簇算：full 的簇占满整列，可用宽和未来的日子一样，不该吃今天、过去的列里 60% 宽的上限（调用方给函数时）。
    const maxCols = typeof maxColsOf === 'number' ? maxColsOf : maxColsOf(full)
    const hidden: DaySegment[] = []
    for (const segment of group) {
      if (segment.cols > maxCols && segment.col >= maxCols - 1) {
        hidden.push(segment)
        continue
      }
      plans.push({
        key: segment.key,
        segment,
        startMin: segment.startMin,
        endMin: segment.endMin,
        col: segment.col,
        cols: Math.min(segment.cols, maxCols),
        tiny: (segment.endMin - segment.startMin) / 60 * HOUR_PX < BLOCK_MIN_TEXT_PX,
        full,
      })
    }
    if (hidden.length === 0) return
    hidden.sort(compareSegments)
    more.push({
      key: `more:${index}`,
      startMin: Math.min(...hidden.map(segment => segment.startMin)),
      endMin: Math.max(...hidden.map(segment => segment.endMin)),
      col: maxCols - 1,
      cols: maxCols,
      hidden,
      full,
    })
  })
  const actuals = layoutColumnGroups(clippedFocus, compareFocus).flatMap((group) => {
    const full = !overlapsAny(group, clippedPlan)
    return group.map((segment): ActualSlice => ({
      key: segment.key, segment, startMin: segment.startMin, endMin: segment.endMin, lane: segment.col, lanes: segment.cols, full,
    }))
  })
  return { plans, more, actuals }
}

/**
 * 打开周视图时的滚动位置（V0.1.2 spec 5.1）：当前周让「现在」那条线落在可见区上部三分之一处（nowMinute 有值）；
 * 不是当前周时滚到这一周最早的计划块或实际轨道往上 10px（留出那一格的时刻标签），两样都没有时停在 08:00。夹在 0 和最大滚动量之间。
 */
export function weekScrollTop(input: {
  visibleStart: number
  viewHeight: number
  maxTop: number
  /** 当前周里「现在」的分钟数；不是当前周时为 null。 */
  nowMinute: number | null
  /** 这一周最早的计划块或实际轨道的开始分钟数；没有为 null。 */
  earliestMinute: number | null
}): number {
  const y = (minute: number): number => (minute - input.visibleStart) / 60 * HOUR_PX
  const top = input.nowMinute === null
    ? y(input.earliestMinute ?? 8 * 60) - 10
    : y(input.nowMinute) - input.viewHeight / 3
  return Math.round(Math.max(0, Math.min(input.maxTop, top)))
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

/** 月视图的 6 × 7 网格：每天最多 maxItems 条（按开始时间，默认 3），超出的折叠（C-02）；一格实际放几行由页面按格子高度量。 */
export function monthCells(
  anchor: LocalDate,
  weekStart: 0 | 1,
  items: readonly CalendarBlock[],
  dues: readonly DueMarker[],
  tz: string,
  maxItems: number = MONTH_MAX_ITEMS,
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
      visible: all.slice(0, maxItems),
      hidden: Math.max(0, all.length - maxItems),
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
