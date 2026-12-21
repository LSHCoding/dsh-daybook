// 时间块表单的数据（需求 C-03，design-spec 9.5）：表单里的日期和时刻按当前时区解释，时区只读显示（7.4）。

import { addDays, formatLocalTime, isLocalDate, localDateMinutesToEpoch, localDateOf, localParts, parseHhMm } from '../../../shared/time.ts'
import type { BlockDraft, BlockKind, CalendarBlock, Id, LocalDate } from '../../../shared/types.ts'
import { DAY_MINUTES } from '../calendar.ts'

type BlockTimes = Pick<BlockDraft, 'startAt' | 'endAt'>

/** 跨夜拆成两段时的第二段（日期 + 起止分钟数）。 */
export interface BlockSplitInitial {
  date: LocalDate
  startMin: number
  endMin: number
}

export interface BlockFormInitial {
  kind: BlockKind
  taskId: Id | null
  /** 日常块的项目；不给时草稿不带 projectId（新建按不挂，修改保留原项目，见 domain/blocks.ts 的 update）。 */
  projectId?: Id | null
  title: string
  date: LocalDate
  /** 分钟数（0–1440）。 */
  startMin: number
  endMin: number
  note: string
  originalTimes?: BlockTimes
  /** 已经拆成两段（快速新建里键入跨夜时段后点「拆成两段…」）。 */
  split?: BlockSplitInitial
}

/** 表单里第二段的字段，写法同第一段：日期、「HH:mm」；结束 00:00 表示当天结束。 */
export interface BlockSplitFields {
  date: string
  start: string
  end: string
}

export interface BlockFormFields {
  kind: BlockKind
  taskId: string
  /** 日常块的项目，'' 是不挂项目；undefined 是表单没管项目（草稿不带 projectId）。 */
  projectId?: string
  title: string
  date: string
  start: string
  end: string
  note: string
  /** 拆成两段时的第二段；没拆时为 null。 */
  split?: BlockSplitFields | null
}

/** 分钟数（0–1440）换成时刻输入框的值；1440 写成 00:00，保存时按当天结束算（见 toDraft）。 */
export function hhmm(minutes: number): string {
  const clamped = Math.max(0, Math.min(DAY_MINUTES, minutes))
  // 24:00 在 <input type="time"> 里写不出来，按 00:00 显示，保存时换回当天结束（见 toDraft）。
  const m = clamped === DAY_MINUTES ? 0 : clamped
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

export function fieldsFromInitial(initial: BlockFormInitial): BlockFormFields {
  return {
    kind: initial.kind,
    taskId: initial.taskId ?? '',
    ...(initial.projectId === undefined ? {} : { projectId: initial.projectId ?? '' }),
    title: initial.title,
    date: initial.date,
    start: hhmm(initial.startMin),
    end: hhmm(initial.endMin),
    note: initial.note,
    split: initial.split === undefined
      ? null
      : { date: initial.split.date, start: hhmm(initial.split.startMin), end: hhmm(initial.split.endMin) },
  }
}

/**
 * 起止分钟数：结束填 00:00 是当天结束（1440）；任一个解析不了时返回 null。
 * crosses：结束的时刻早于开始（不是 00:00），也就是跨夜；表单只有一个日期，这时草稿的结束算在次日（见 toDraft）。
 */
export function minuteSpan(start: string, end: string): { startMin: number; endMin: number; crosses: boolean } | null {
  const startMin = parseHhMm(start)
  const parsedEnd = parseHhMm(end)
  if (startMin === null || parsedEnd === null) return null
  const endMin = parsedEnd === 0 ? DAY_MINUTES : parsedEnd
  return { startMin, endMin, crosses: endMin < startMin }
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
 * 新建时间块预填的结束：开始加上预计投入，最多到当天结束。
 * 午夜前切夏令时的日子（格陵兰）没有最后那一小时：结束写在空档里（23:30）会被推到第二天 00:30、报跨午夜，当天的结束按实际的最后一刻算。
 */
export function endWithinDay(date: LocalDate, startMin: number, minutes: number, tz: string): number {
  const dayEnd = minutesOf(localDateMinutesToEpoch(date, DAY_MINUTES, tz) - 60_000, tz) + 1
  return Math.min(dayEnd, startMin + minutes)
}

function minutesOf(ms: number, tz: string): number {
  const [h, m] = formatLocalTime(ms, tz).split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

function endsAtNextMidnight(date: LocalDate, endAt: number, tz: string): boolean {
  return localDateOf(endAt, tz) !== date && localDateOf(endAt - 1, tz) === date
}

/** 已有时间的表单显示值。到次日本地日界的结束显示为 00:00（D32）。 */
export function blockTimeFields({ startAt, endAt }: BlockTimes, tz: string): Pick<BlockFormFields, 'date' | 'start' | 'end'> {
  const date = localDateOf(startAt, tz)
  return { date, start: formatLocalTime(startAt, tz), end: endsAtNextMidnight(date, endAt, tz) ? '00:00' : formatLocalTime(endAt, tz) }
}

/** 已有的块换成表单初值。换时区后跨了午夜的块终点落在第二天，表单里照样只取时刻，由校验提示拆分（7.4）。 */
export function initialFromBlock(item: CalendarBlock, tz: string): BlockFormInitial {
  const { block } = item
  const date = localDateOf(block.startAt, tz)
  return {
    kind: block.kind,
    taskId: block.taskId,
    projectId: block.projectId,
    title: block.title,
    date,
    startMin: minutesOf(block.startAt, tz),
    endMin: endsAtNextMidnight(date, block.endAt, tz) ? DAY_MINUTES : minutesOf(block.endAt, tz),
    note: block.note,
    originalTimes: { startAt: block.startAt, endAt: block.endAt },
  }
}

/**
 * 表单换成草稿；日期或时刻不完整时返回 null。结束填 00:00 表示到当天结束（次日 0:00，D32）。
 * 结束的时刻早于开始（如 23:00 到 01:00）按次日的那个时刻算：表单只有一个日期，这样草稿才是用户填的跨夜安排，
 * blocks.check 才会报「跨过午夜，请拆成两段」（9.5、C-03）；都按当天算的话只会报「结束必须晚于开始」，拆分的提示永远出不来。
 * 除整天的 00:00–00:00 外，结束和开始相同仍是「结束必须晚于开始」。
 */
export function toDraft(fields: BlockFormFields, tz: string, original?: BlockTimes): BlockDraft | null {
  if (!isLocalDate(fields.date)) return null
  const startMin = parseHhMm(fields.start)
  let endMin = parseHhMm(fields.end)
  if (startMin === null || endMin === null) return null
  if (endMin === 0) endMin = DAY_MINUTES
  // 9999-12-31 的次日超出日期的表示范围（time.ts 的日期只有四位年份，主进程也只收到 9999 年底）：按不完整处理，
  // 不然换算时会在渲染里抛异常，整个窗口白屏。
  if ((endMin < startMin || endMin === DAY_MINUTES) && !isLocalDate(addDays(fields.date, 1))) return null
  const endDate = endMin < startMin ? addDays(fields.date, 1) : fields.date
  let startAt = localDateMinutesToEpoch(fields.date, startMin, tz)
  let endAt = localDateMinutesToEpoch(endDate, endMin, tz)
  if (original !== undefined) {
    const displayed = blockTimeFields(original, tz)
    if (fields.date === displayed.date) {
      // 重复小时的两个时间点显示成同一个时刻，重算会换到第一次。未编辑的时刻保留原值和秒数。
      const sameStart = fields.start === displayed.start
      if (sameStart) startAt = original.startAt
      // 改了开始后，「结束早于开始」仍按次日处理，保留原有的跨午夜校验。
      if (fields.end === displayed.end && (sameStart || localDateOf(endAt, tz) === localDateOf(original.endAt, tz))) endAt = original.endAt
    }
  }
  return {
    kind: fields.kind,
    taskId: fields.kind === 'task' && fields.taskId !== '' ? fields.taskId : null,
    ...(fields.kind === 'routine' && fields.projectId !== undefined ? { projectId: fields.projectId === '' ? null : fields.projectId } : {}),
    title: fields.kind === 'routine' ? fields.title.trim() : '',
    startAt,
    endAt,
    note: fields.note,
  }
}

/**
 * 周视图里单击、拖选、拖动给出的是墙上的分钟数，换成草稿时用这个。和 toDraft 的区别在夏令时的空档：
 * 纽约 03-14 没有 02:00–02:59，开始 02:30 被往后推到 03:30，而结束 03:30（02:00–03:00 的 03:00 也一样）本来就是切换后的时刻，
 * 两头换算到同一刻，toDraft 得到 startAt === endAt，保存时报「结束必须晚于开始」，界面上显示的却是一小时。
 * 这时把结束改成「实际开始 + 选区的墙上时长」，选区多长就建多长；调整后的起止由调用方用 adjustedBlockTimes 显示
 * （design-spec 7.4：沿用向后换算，提交前显示实际起止）。
 */
export function selectionDraft(fields: BlockFormFields, tz: string): BlockDraft | null {
  const draft = toDraft(fields, tz)
  if (draft === null) return draft
  // 开始没落在空档时按墙上时刻换算就是对的；落在空档的开始会被推到切换后，显示出来的时刻和填的对不上
  if (formatLocalTime(draft.startAt, tz) === fields.start) return draft
  const span = minuteSpan(fields.start, fields.end)
  // 选区本身就是空的或跨夜的，交给校验去报错，不在这里改
  if (span === null || span.endMin <= span.startMin) return draft
  // 不论结束落在哪里都按「实际开始 + 墙上时长」重算：2 小时的块拖进 02:00 仍是 2 小时，不能被缩成 1 小时
  return { ...draft, endAt: draft.startAt + (span.endMin - span.startMin) * 60_000 }
}

/** 拆成两段时的第二段草稿；没拆开、字段不完整、或第二段自己又跨夜时返回 null。 */
export function toSplitDraft(fields: BlockFormFields, tz: string): BlockDraft | null {
  const split = fields.split ?? null
  if (split === null) return null
  const span = minuteSpan(split.start, split.end)
  if (span === null || span.crosses) return null
  return toDraft({ ...fields, date: split.date, start: split.start, end: split.end, split: null }, tz)
}

/** 夏令时跳过了输入的时刻时，把实际换算后的起止显示给用户。 */
export function adjustedBlockTimes(fields: Pick<BlockFormFields, 'start' | 'end'>, draft: BlockTimes | null, tz: string): { start: string; end: string } | null {
  if (draft === null) return null
  const start = formatLocalTime(draft.startAt, tz)
  const end = formatLocalTime(draft.endAt, tz)
  return start === fields.start && end === (fields.end === '24:00' ? '00:00' : fields.end) ? null : { start, end }
}
