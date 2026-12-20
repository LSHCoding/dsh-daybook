// 时间与时区工具（design-spec 7.4）。所有函数显式接收时区参数，不读进程的默认时区，方便在单测里覆盖各地区与夏令时切换日。
// 只用 Intl 和 Date.UTC：Intl.DateTimeFormat 求某时刻在某时区的本地时间，换算偏移后迭代修正，夏令时切换日也正确。
//
// 约定：
// - 时间点是 UTC 毫秒（number）。
// - LocalDate 是本机日历日 YYYY-MM-DD，与时区无关的纯日历值；日历运算（加天、星期）用 Date.UTC 在 UTC 上做，不受夏令时影响。
// - 「本机时区」由调用方传入（systemTimeZone() 在主进程、渲染进程里取当前系统时区）。

import type { LocalDate, LocalDateTime } from './types.ts'

export interface LocalParts {
  year: number
  /** 1–12 */
  month: number
  day: number
  hour: number
  minute: number
  second: number
  /** 0 = 周日 … 6 = 周六 */
  weekday: number
}

export interface DateParts {
  year: number
  month: number
  day: number
}

const MINUTE = 60_000
const DAY = 86_400_000

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function formatterFor(tz: string): Intl.DateTimeFormat {
  let f = formatterCache.get(tz)
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    })
    formatterCache.set(tz, f)
  }
  return f
}

/** 当前系统时区（IANA 名）。取不到时退回 UTC。 */
export function systemTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof tz === 'string' && tz !== '' ? tz : 'UTC'
  } catch {
    return 'UTC'
  }
}

/** 判断时区名是否被 Intl 支持。 */
export function isValidTimeZone(tz: string): boolean {
  if (typeof tz !== 'string' || tz === '') return false
  try {
    formatterFor(tz)
    return true
  } catch {
    return false
  }
}

/** 某时刻在某时区的本地时间各部分。 */
export function localParts(ms: number, tz: string): LocalParts {
  const parts = formatterFor(tz).formatToParts(new Date(ms))
  const out: LocalParts = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0, weekday: 0 }
  for (const p of parts) {
    switch (p.type) {
      case 'year': out.year = Number(p.value); break
      case 'month': out.month = Number(p.value); break
      case 'day': out.day = Number(p.value); break
      case 'hour': out.hour = Number(p.value) % 24; break
      case 'minute': out.minute = Number(p.value); break
      case 'second': out.second = Number(p.value); break
      case 'weekday': out.weekday = WEEKDAYS[p.value] ?? 0; break
      default: break
    }
  }
  return out
}

/** 某时刻在某时区相对 UTC 的偏移（毫秒，东八区为 +8h）。 */
export function tzOffsetMs(ms: number, tz: string): number {
  const p = localParts(ms, tz)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  // 舍掉毫秒：localParts 只到秒。
  return asUtc - Math.floor(ms / 1000) * 1000
}

/**
 * 某时区的本地时间换成时间点。
 * 夏令时开始时不存在的本地时间（例如纽约 02:30）按切换后的偏移往后推（得到 03:30）；
 * 夏令时结束时重复出现的本地时间取较早的那一个。
 */
export function zonedToEpoch(parts: DateParts & { hour?: number; minute?: number; second?: number }, tz: string): number {
  const hour = parts.hour ?? 0
  const minute = parts.minute ?? 0
  const second = parts.second ?? 0
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, hour, minute, second)
  // 用前后两个偏移候选求解：本地时间 = 时间点 + 偏移。
  const offsetBefore = tzOffsetMs(asUtc - DAY, tz)
  const offsetAfter = tzOffsetMs(asUtc + DAY, tz)
  const candidates = [...new Set([offsetBefore, offsetAfter, tzOffsetMs(asUtc, tz)])]
  const matches: number[] = []
  for (const offset of candidates) {
    const ms = asUtc - offset
    if (tzOffsetMs(ms, tz) === offset) matches.push(ms)
  }
  if (matches.length > 0) return Math.min(...matches)
  // 不存在的本地时间（夏令时开始的空档）：按切换前的偏移换算，落在切换之后。
  return asUtc - offsetBefore
}

// ───────────────────────────── 日历日（与时区无关） ─────────────────────────────

const LOCAL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

/** 解析 YYYY-MM-DD；不是合法日期（如 2026-02-30）时返回 null。 */
export function parseLocalDate(value: string): DateParts | null {
  const m = LOCAL_DATE_RE.exec(value)
  if (m === null) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const d = new Date(Date.UTC(year, month - 1, day))
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null
  return { year, month, day }
}

export function isLocalDate(value: unknown): value is LocalDate {
  return typeof value === 'string' && parseLocalDate(value) !== null
}

/** 24 小时制的 HH:MM（00:00–23:59）。任务的截止时间用它，和时区无关，跟着截止日期走。 */
export function isLocalClock(value: unknown): value is string {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0')
}

export function formatLocalDate(parts: DateParts): LocalDate {
  return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}`
}

function mustParse(date: LocalDate): DateParts {
  const parts = parseLocalDate(date)
  if (parts === null) throw new RangeError(`invalid local date: ${date}`)
  return parts
}

/** 日历日加减天数。 */
export function addDays(date: LocalDate, days: number): LocalDate {
  const p = mustParse(date)
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + days))
  return formatLocalDate({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() })
}

/** 日历日加减月数（日超出目标月时取该月最后一天）。 */
export function addMonths(date: LocalDate, months: number): LocalDate {
  const p = mustParse(date)
  const first = new Date(Date.UTC(p.year, p.month - 1 + months, 1))
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate()
  return formatLocalDate({ year: first.getUTCFullYear(), month: first.getUTCMonth() + 1, day: Math.min(p.day, lastDay) })
}

/** b - a 的天数。 */
export function diffDays(a: LocalDate, b: LocalDate): number {
  const pa = mustParse(a)
  const pb = mustParse(b)
  return Math.round((Date.UTC(pb.year, pb.month - 1, pb.day) - Date.UTC(pa.year, pa.month - 1, pa.day)) / DAY)
}

/** 星期几：0 = 周日 … 6 = 周六。 */
export function weekdayOf(date: LocalDate): number {
  const p = mustParse(date)
  return new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()
}

/** 某日所在周的第一天。weekStart：1 = 周一，0 = 周日（C-05）。 */
export function startOfWeek(date: LocalDate, weekStart: 0 | 1): LocalDate {
  const back = (weekdayOf(date) - weekStart + 7) % 7
  return addDays(date, -back)
}

/** 某日所在月的第一天。 */
export function startOfMonth(date: LocalDate): LocalDate {
  const p = mustParse(date)
  return formatLocalDate({ year: p.year, month: p.month, day: 1 })
}

/** 月视图的 6 × 7 网格（从包含该月 1 日的那一周开始）。 */
export function monthGrid(date: LocalDate, weekStart: 0 | 1): LocalDate[] {
  const first = startOfWeek(startOfMonth(date), weekStart)
  return Array.from({ length: 42 }, (_, i) => addDays(first, i))
}

export function compareLocalDate(a: LocalDate, b: LocalDate): number {
  return a < b ? -1 : a > b ? 1 : 0
}

// ───────────────────────────── 时间点 ↔ 本地日期 ─────────────────────────────

/** 时间点在某时区的本地日期。 */
export function localDateOf(ms: number, tz: string): LocalDate {
  const p = localParts(ms, tz)
  return formatLocalDate(p)
}

/** 某本地日期在某时区的 0:00。 */
export function startOfLocalDay(date: LocalDate, tz: string): number {
  return zonedToEpoch(mustParse(date), tz)
}

/** 日期范围（含首尾两天）对应的时间区间 [start, end)（C-05）。 */
export function dayRange(from: LocalDate, to: LocalDate, tz: string): { start: number; end: number } {
  return { start: startOfLocalDay(from, tz), end: startOfLocalDay(addDays(to, 1), tz) }
}

/** 时间点在某时区的 HH:mm。 */
export function formatLocalTime(ms: number, tz: string): string {
  const p = localParts(ms, tz)
  return `${pad(p.hour)}:${pad(p.minute)}`
}

/** 时间点在某时区的 YYYY-MM-DD HH:mm（材料包、导出里给人看的形式）。 */
export function formatLocalDateTime(ms: number, tz: string): string {
  return `${localDateOf(ms, tz)} ${formatLocalTime(ms, tz)}`
}

const LOCAL_DATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/
const HH_MM_RE = /^(\d{2}):(\d{2})$/

/** 解析 HH:mm（00:00–23:59，另外允许 24:00 表示当天结束）。返回分钟数。 */
export function parseHhMm(value: string): number | null {
  const m = HH_MM_RE.exec(value)
  if (m === null) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h === 24 && min === 0) return 24 * 60
  if (h > 23 || min > 59) return null
  return h * 60 + min
}

/** 某日某时刻（分钟数，可为 24*60）在某时区的时间点。 */
export function localDateMinutesToEpoch(date: LocalDate, minutes: number, tz: string): number {
  if (minutes >= 24 * 60) return startOfLocalDay(addDays(date, 1), tz)
  const p = mustParse(date)
  return zonedToEpoch({ ...p, hour: Math.floor(minutes / 60), minute: minutes % 60 }, tz)
}

/** 解析规划与建议里的本地时间 YYYY-MM-DDTHH:mm；不合法返回 null。 */
export function parseLocalDateTime(value: LocalDateTime, tz: string): number | null {
  const m = LOCAL_DATE_TIME_RE.exec(value)
  if (m === null) return null
  const date = m[1] ?? ''
  if (parseLocalDate(date) === null) return null
  const minutes = parseHhMm(`${m[2] ?? ''}:${m[3] ?? ''}`)
  if (minutes === null || minutes >= 24 * 60) return null
  return localDateMinutesToEpoch(date, minutes, tz)
}

/** 时间点在某时区的 YYYY-MM-DDTHH:mm。 */
export function toLocalDateTime(ms: number, tz: string): LocalDateTime {
  return `${localDateOf(ms, tz)}T${formatLocalTime(ms, tz)}`
}

/** 毫秒取整到分钟（表单里的时刻都按分钟处理）。 */
export function floorToMinute(ms: number): number {
  return Math.floor(ms / MINUTE) * MINUTE
}

/**
 * 毫秒换成分钟，向下取整。实际专注时长全站用这一个口径（任务页的 splitDuration、材料统计、MCP 的 actualMinutes）：
 * 先累加毫秒再换算一次，不逐条取整再相加，否则同一批会话在不同地方显示的总时长差几分钟。
 */
export function msToMinutes(ms: number): number {
  return Math.max(0, Math.floor(ms / MINUTE))
}

/** 时长的「1 小时 48 分」式拆分（界面自己按语言拼文案）。 */
export function splitDuration(ms: number): { hours: number; minutes: number } {
  const totalMinutes = msToMinutes(ms)
  return { hours: Math.floor(totalMinutes / 60), minutes: totalMinutes % 60 }
}
