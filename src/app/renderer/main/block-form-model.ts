// 时间块表单的数据（需求 C-03，design-spec 9.5）：表单里的日期和时刻按当前时区解释，时区只读显示（7.4）。

import { addDays, formatLocalTime, isLocalDate, localDateMinutesToEpoch, localDateOf, parseHhMm } from '../../../shared/time.ts'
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
