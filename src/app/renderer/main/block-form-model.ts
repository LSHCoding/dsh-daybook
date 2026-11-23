// 时间块表单的数据（需求 C-03，design-spec 9.5）：表单里的日期和时刻按当前时区解释，时区只读显示（7.4）。

import { addDays, formatLocalTime, isLocalDate, localDateMinutesToEpoch, localDateOf, localParts, parseHhMm } from '../../../shared/time.ts'
import type { BlockDraft, BlockKind, CalendarBlock, Id, LocalDate } from '../../../shared/types.ts'
import { DAY_MINUTES } from '../calendar.ts'

export interface BlockFormInitial {
  kind: BlockKind
  taskId: Id | null
  title: string
  date: LocalDate
  /** 分钟数（0–1440）。 */
  startMin: number
  endMin: number
  note: string
}

export interface BlockFormFields {
  kind: BlockKind
  taskId: string
  title: string
  date: string
  start: string
  end: string
  note: string
}

function hhmm(minutes: number): string {
  const clamped = Math.max(0, Math.min(DAY_MINUTES, minutes))
  // 24:00 在 <input type="time"> 里写不出来，按 00:00 显示，保存时换回当天结束（见 toDraft）。
  const m = clamped === DAY_MINUTES ? 0 : clamped
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

export function fieldsFromInitial(initial: BlockFormInitial): BlockFormFields {
  return {
    kind: initial.kind,
    taskId: initial.taskId ?? '',
    title: initial.title,
    date: initial.date,
    start: hhmm(initial.startMin),
    end: hhmm(initial.endMin),
    note: initial.note,
  }
}

/**
 * 新建时间块预填的开始：下一个整点。23 点之后是第二天 00:00：钳到当天 23:00 的话预填的是已经开始的时段，
 * 直接保存就建出一个开始时间早于现在的块。
 * 这个整点落在夏令时的空档里时（纽约的 02:00、哈瓦那的午夜）取切换后实际的时刻：空档里的时刻保存时会被往后推，
 * 可能和结束推到同一刻，表单一打开就是「结束时间必须晚于开始时间」。
 * 夏令时结束那天同一个本地时刻有两个，表单只能写较早的那个，它可能已经过去了（查塔姆、Troll 第二遍的时段）：再往后取一个整点。
 */
export function nextWholeHour(now: number, tz: string): { date: LocalDate; startMin: number } {
  const today = localDateOf(now, tz)
  let at = now
  for (let hour = localParts(now, tz).hour + 1; at <= now && hour <= 24; hour += 1) at = localDateMinutesToEpoch(today, hour * 60, tz)
  return { date: localDateOf(at, tz), startMin: minutesOf(at, tz) }
}

/**
 * 新建时间块预填的结束：开始加上预计投入，最多到当天结束。预填的要能直接保存，有两处写不出「到当天结束」：
 * - 从 00:00 开始时：表单只在开始不是 00:00 时才把结束 00:00 当作当天结束（toDraft），00:00–00:00 是起止相同，这时填到 23:59；
 * - 午夜前切夏令时的日子（格陵兰）没有最后那一小时：结束写在空档里（23:30）会被推到第二天 00:30、报跨午夜，当天的结束按实际的最后一刻算。
 */
export function endWithinDay(date: LocalDate, startMin: number, minutes: number, tz: string): number {
  const dayEnd = minutesOf(localDateMinutesToEpoch(date, DAY_MINUTES, tz) - 60_000, tz) + 1
  const endMin = Math.min(dayEnd, startMin + minutes)
  return endMin === DAY_MINUTES && startMin === 0 ? DAY_MINUTES - 1 : endMin
}

function minutesOf(ms: number, tz: string): number {
  const [h, m] = formatLocalTime(ms, tz).split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

/** 已有的块换成表单初值。换时区后跨了午夜的块终点落在第二天，表单里照样只取时刻，由校验提示拆分（7.4）。 */
export function initialFromBlock(item: CalendarBlock, tz: string): BlockFormInitial {
  const { block } = item
  const date = localDateOf(block.startAt, tz)
  const endsAtNextMidnight = localDateOf(block.endAt, tz) !== date && localDateOf(block.endAt - 1, tz) === date
  return {
    kind: block.kind,
    taskId: block.taskId,
    title: block.title,
    date,
    startMin: minutesOf(block.startAt, tz),
    endMin: endsAtNextMidnight ? DAY_MINUTES : minutesOf(block.endAt, tz),
    note: block.note,
  }
}

/**
 * 表单换成草稿；日期或时刻不完整时返回 null。结束填 00:00 而开始不是 00:00 时表示到当天结束（次日 0:00，D32）。
 * 结束的时刻早于开始（如 23:00 到 01:00）按次日的那个时刻算：表单只有一个日期，这样草稿才是用户填的跨夜安排，
 * blocks.check 才会报「跨过午夜，请拆成两段」（9.5、C-03）；都按当天算的话只会报「结束必须晚于开始」，拆分的提示永远出不来。
 * 结束和开始相同仍是「结束必须晚于开始」。
 */
export function toDraft(fields: BlockFormFields, tz: string): BlockDraft | null {
  if (!isLocalDate(fields.date)) return null
  const startMin = parseHhMm(fields.start)
  let endMin = parseHhMm(fields.end)
  if (startMin === null || endMin === null) return null
  if (endMin === 0 && startMin > 0) endMin = DAY_MINUTES
  // 9999-12-31 的次日超出日期的表示范围（time.ts 的日期只有四位年份，主进程也只收到 9999 年底）：按不完整处理，
  // 不然换算时会在渲染里抛异常，整个窗口白屏。
  if ((endMin < startMin || endMin === DAY_MINUTES) && !isLocalDate(addDays(fields.date, 1))) return null
  const endDate = endMin < startMin ? addDays(fields.date, 1) : fields.date
  return {
    kind: fields.kind,
    taskId: fields.kind === 'task' && fields.taskId !== '' ? fields.taskId : null,
    title: fields.kind === 'busy' ? fields.title.trim() : '',
    startAt: localDateMinutesToEpoch(fields.date, startMin, tz),
    endAt: localDateMinutesToEpoch(endDate, endMin, tz),
    note: fields.note,
  }
}
