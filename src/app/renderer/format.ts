// 界面上的日期、时刻和归属的显示。时刻一律按当前时区换算（design-spec 7.4），截止日期是日历日、不换算。
// 带文字的部分从文案字典取，数字格式（MM-DD、HH:mm）两种语言相同。

import type { Locale } from '../../shared/i18n/index.ts'
import { formatDuration, formatDurationShort, tCommon, weekdayName } from '../../shared/i18n/common.ts'
import { tUi } from '../../shared/i18n/ui.ts'
import { diffDays, formatLocalTime, localDateOf, parseLocalDate, weekdayOf } from '../../shared/time.ts'
import { PROJECT_COLOR_COUNT, type EntryTarget, type LocalDate } from '../../shared/types.ts'

/** 时长统一写「1 小时 48 分」「1h 48m」；不足一分钟写 0 分（V0.1.2 spec 第 9 节，专注页柱状图原来自己写的 1h20m 不再用）。 */
export { formatDuration }
/** 格子里放不下全写时用的短写「5h 19m」。 */
export { formatDurationShort }

/** YYYY-MM-DD → MM-DD。 */
export function shortDate(date: LocalDate): string {
  return date.slice(5)
}

/** 截止日期的短写：今年的写「MM-DD」，不在今年的带上年份「YYYY-MM-DD」（和 dateTimeLabel、dayLabel 一致）。 */
export function dueDateText(date: LocalDate, today: LocalDate): string {
  return date.slice(0, 4) === today.slice(0, 4) ? shortDate(date) : date
}

/** 某时刻的「MM-DD HH:mm」；不在今年时带上年份。 */
export function dateTimeLabel(ms: number, tz: string, today: LocalDate): string {
  const date = localDateOf(ms, tz)
  const time = formatLocalTime(ms, tz)
  return `${date.slice(0, 4) === today.slice(0, 4) ? shortDate(date) : date} ${time}`
}

/**
 * 时间段的「HH:mm–HH:mm」。终点恰好是次日 0:00 时写成 24:00（D32）；
 * 跨了日期（会话可以跨午夜，换时区后的块也可能）时两端都带日期。
 */
export function timeRange(startAt: number, endAt: number, tz: string): string {
  const startDate = localDateOf(startAt, tz)
  const start = formatLocalTime(startAt, tz)
  const lastDate = localDateOf(Math.max(startAt, endAt - 1), tz)
  if (lastDate === startDate) {
    const end = localDateOf(endAt, tz) === startDate ? formatLocalTime(endAt, tz) : '24:00'
    return `${start}–${end}`
  }
  return `${shortDate(startDate)} ${start}–${shortDate(localDateOf(endAt, tz))} ${formatLocalTime(endAt, tz)}`
}

/** 某一天的「MM-DD 周四」；不在今年时带上年份。 */
export function dayLabel(locale: Locale, date: LocalDate, today: LocalDate): string {
  const prefix = date.slice(0, 4) === today.slice(0, 4) ? shortDate(date) : date
  return `${prefix} ${weekdayName(locale, weekdayOf(date))}`
}

/** 「今天」「明天」「昨天」；更远的日子返回 null。 */
export function relativeDay(locale: Locale, date: LocalDate, today: LocalDate): string | null {
  const days = diffDays(today, date)
  if (days === 0) return tUi(locale, 'day.today')
  if (days === 1) return tUi(locale, 'day.tomorrow')
  if (days === -1) return tUi(locale, 'day.yesterday')
  return null
}

/** 时间段连同日期：「MM-DD HH:mm–HH:mm」。 */
export function datedRange(startAt: number, endAt: number, tz: string, today: LocalDate): string {
  const date = localDateOf(startAt, tz)
  const prefix = date.slice(0, 4) === today.slice(0, 4) ? shortDate(date) : date
  const range = timeRange(startAt, endAt, tz)
  // 跨日期的范围已经带了日期。
  return range.includes(' ') ? range : `${prefix} ${range}`
}

/** 块的结束时刻；恰好是次日 0:00 时写成 24:00（同 timeRange）。 */
export function endTimeText(endAt: number, tz: string): string {
  return localDateOf(endAt - 1, tz) === localDateOf(endAt, tz) ? formatLocalTime(endAt, tz) : '24:00'
}

/** 时间线上的日期：「今天」「明天」「昨天」；更远的未来带星期「12-27 周日」，更早的只写「12-22」。 */
export function timelineDay(locale: Locale, date: LocalDate, today: LocalDate): string {
  return relativeDay(locale, date, today) ?? (date > today ? dayLabel(locale, date, today) : dueDateText(date, today))
}

/** 时间线上的日期加时刻；给了 endAt 写时段：「明天 10:00–11:00」「12-22 08:18」。 */
export function timelineTime(locale: Locale, startAt: number, endAt: number | null, tz: string, today: LocalDate): string {
  const time = endAt === null ? formatLocalTime(startAt, tz) : timeRange(startAt, endAt, tz)
  // 跨日期的范围已经带了日期。
  return time.includes(' ') ? time : `${timelineDay(locale, localDateOf(startAt, tz), today)} ${time}`
}

/** 计时器的「1:05:09」「05:09」。 */
export function clockText(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const mm = String(minutes).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`
}

/** 月份标题：「2026 年 11 月」「November 2026」。 */
export function monthTitle(locale: Locale, anchor: LocalDate): string {
  const parts = parseLocalDate(anchor)
  if (parts === null) return anchor
  const month = locale === 'zh'
    ? String(parts.month)
    : new Intl.DateTimeFormat('en-US', { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(parts.year, parts.month - 1, 1)))
  return tUi(locale, 'calendar.monthTitle', { year: parts.year, month })
}

/** 归属的显示：「项目 / 任务」；收件箱取文案。 */
export function targetText(locale: Locale, target: EntryTarget, title: string, projectName: string | null): string {
  if (target.kind === 'inbox') return tCommon(locale, 'inbox')
  if (target.kind === 'session' && title === '') return tCommon(locale, 'session.standalone')
  const name = title === '' ? tUi(locale, 'common.untitled') : title
  if (projectName === null || projectName === '' || target.kind === 'project') return name
  return tUi(locale, 'target.withProject', { project: projectName, title: name })
}

/** 项目色在调色板里的类名；没有项目时用中性色。 */
export function colorClass(color: number | null): string {
  if (color === null) return 'db-pc-none'
  return `db-pc-${((color % PROJECT_COLOR_COUNT) + PROJECT_COLOR_COUNT) % PROJECT_COLOR_COUNT}`
}
