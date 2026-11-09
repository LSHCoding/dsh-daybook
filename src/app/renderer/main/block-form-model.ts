// 时间块表单的数据（需求 C-03，design-spec 9.5）：表单里的日期和时刻按当前时区解释，时区只读显示（7.4）。

import { formatLocalTime, isLocalDate, localDateMinutesToEpoch, localDateOf, parseHhMm } from '../../../shared/time.ts'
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
 */
export function toDraft(fields: BlockFormFields, tz: string): BlockDraft | null {
  if (!isLocalDate(fields.date)) return null
  const startMin = parseHhMm(fields.start)
  let endMin = parseHhMm(fields.end)
  if (startMin === null || endMin === null) return null
  if (endMin === 0 && startMin > 0) endMin = DAY_MINUTES
  return {
    kind: fields.kind,
    taskId: fields.kind === 'task' && fields.taskId !== '' ? fields.taskId : null,
    title: fields.kind === 'busy' ? fields.title.trim() : '',
    startAt: localDateMinutesToEpoch(fields.date, startMin, tz),
    endAt: localDateMinutesToEpoch(fields.date, endMin, tz),
    note: fields.note,
  }
}
