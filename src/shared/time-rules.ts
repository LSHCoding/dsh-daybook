// 时间块的程序校验（需求 C-03、P-04；design-spec 7.4、10.8）。纯函数：数据由调用方查好传进来，
// 界面的表单提示、领域服务的保存、行动建议的确认、规划草案的校验都调用这同一份规则。

import type { BlockIssue, BlockKind, Id, LocalDate } from './types.ts'
import { localDateOf, parseHhMm, localDateMinutesToEpoch } from './time.ts'

/** 两个半开区间 [aStart, aEnd) 与 [bStart, bEnd) 是否重叠；首尾相接不算重叠。 */
export function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd
}

/**
 * 是否跨本地午夜：终点不含，恰好在次日 0:00 结束的块不算跨（D32）。
 * 调用方保证 endAt > startAt。
 */
export function crossesLocalMidnight(startAt: number, endAt: number, tz: string): boolean {
  return localDateOf(startAt, tz) !== localDateOf(endAt - 1, tz)
}

export interface ExistingBlock {
  id: Id
  startAt: number
  endAt: number
}

export interface TaskFacts {
  exists: boolean
  archived: boolean
  done: boolean
  dueDate: LocalDate | null
}

export interface BlockCheckInput {
  kind: BlockKind
  taskId: Id | null
  title: string
  startAt: number
  endAt: number
  tz: string
  /** 所属任务的事实；忙碌块为 null。 */
  task: TaskFacts | null
  /** 同一时段的既有块（调用方可以只传与 [startAt, endAt) 有交集的那些）。 */
  existing: readonly ExistingBlock[]
  /** 修改既有块时传它自己的 ID，不和自己比较重叠。 */
  ignoreBlockId?: Id
  /** 当前时间；传了就检查是否在过去（行动建议、规划用；用户手动安排过去的块不拦）。 */
  now?: number
  /** 可用窗口（规划用）：本地日期 + HH:mm 起止。 */
  windows?: ReadonlyArray<{ date: LocalDate; start: string; end: string }>
}

export interface BlockCheckResult {
  errors: BlockIssue[]
  warnings: BlockIssue[]
  overlapIds: Id[]
}

/**
 * 校验一个时间块草稿。errors 阻止保存；warnings 里的 overlap 需要用户决定（保留或改时间，C-03），
 * after-due-date 只提醒（不阻止、不改截止日期）。
 */
export function checkBlock(input: BlockCheckInput): BlockCheckResult {
  const errors: BlockIssue[] = []
  const warnings: BlockIssue[] = []

  if (!Number.isFinite(input.startAt) || !Number.isFinite(input.endAt) || input.endAt <= input.startAt) {
    errors.push({ code: 'invalid-range' })
    return { errors, warnings, overlapIds: [] }
  }
  if (crossesLocalMidnight(input.startAt, input.endAt, input.tz)) errors.push({ code: 'crosses-midnight' })

  if (input.kind === 'task') {
    if (input.taskId === null || input.taskId === '') {
      errors.push({ code: 'task-required' })
    } else if (input.task === null || !input.task.exists) {
      errors.push({ code: 'task-missing' })
    } else if (input.task.archived) {
      errors.push({ code: 'task-archived' })
    }
  } else if (input.title.trim() === '') {
    errors.push({ code: 'title-required' })
  }

  if (input.now !== undefined && input.startAt < input.now) errors.push({ code: 'in-past' })

  if (input.windows !== undefined && !insideAnyWindow(input.startAt, input.endAt, input.tz, input.windows)) {
    errors.push({ code: 'outside-window' })
  }

  const overlapIds: Id[] = []
  for (const block of input.existing) {
    if (block.id === input.ignoreBlockId) continue
    if (overlaps(input.startAt, input.endAt, block.startAt, block.endAt)) overlapIds.push(block.id)
  }
  if (overlapIds.length > 0) warnings.push({ code: 'overlap', detail: overlapIds.join(',') })

  const due = input.task?.dueDate ?? null
  if (input.kind === 'task' && due !== null && localDateOf(input.endAt - 1, input.tz) > due) {
    warnings.push({ code: 'after-due-date', detail: due })
  }

  return { errors, warnings, overlapIds }
}

/** 块是否完整落在某个可用窗口里（P-02「超出窗口」）。窗口里不合法的起止视为不存在。 */
export function insideAnyWindow(
  startAt: number,
  endAt: number,
  tz: string,
  windows: ReadonlyArray<{ date: LocalDate; start: string; end: string }>,
): boolean {
  for (const w of windows) {
    const s = parseHhMm(w.start)
    const e = parseHhMm(w.end)
    if (s === null || e === null || e <= s) continue
    const ws = localDateMinutesToEpoch(w.date, s, tz)
    const we = localDateMinutesToEpoch(w.date, e, tz)
    if (startAt >= ws && endAt <= we) return true
  }
  return false
}

/** 会话的累计时长：各运行区间之和，未结束的区间算到 now（R-01）。 */
export function sessionDurationMs(intervals: ReadonlyArray<{ startAt: number; endAt: number | null }>, now: number): number {
  let total = 0
  for (const iv of intervals) {
    const end = iv.endAt ?? now
    if (end > iv.startAt) total += end - iv.startAt
  }
  return total
}

/** 截止日期距今天的天数（今天为 0，过期为负）。 */
export function daysUntil(dueDate: LocalDate, today: LocalDate): number {
  const a = Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, Number(today.slice(8, 10)))
  const b = Date.UTC(Number(dueDate.slice(0, 4)), Number(dueDate.slice(5, 7)) - 1, Number(dueDate.slice(8, 10)))
  return Math.round((b - a) / 86_400_000)
}

/** 任务是否过期：有截止日期、早于今天、且未完成（C-04）。 */
export function isOverdue(dueDate: LocalDate | null, status: 'todo' | 'doing' | 'done', today: LocalDate): boolean {
  return dueDate !== null && status !== 'done' && dueDate < today
}
