// 时间块的程序校验（需求 C-03、P-04；design-spec 7.4、10.8）。纯函数：数据由调用方查好传进来，
// 界面的表单提示、领域服务的保存、行动建议的确认、规划草案的校验都调用这同一份规则。

import type { BlockIssue, BlockKind, Id, LocalDate, SessionInterval, WorkSession } from './types.ts'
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

/** 算会话累计时长要用到的字段。 */
type SessionClock = Pick<WorkSession, 'intervals' | 'reconcilePending' | 'lastActivityAt'>

/**
 * 一个运行区间此刻的时长（R-01、9.7）。已关闭的区间就是它记下的长度。未结束的区间不待核对时算到 now；
 * 待核对时空白用户还没决定算不算（AT-11），算到最后活动时间，和选「以最后活动时间结束」的结果一致。
 * 坑：最后活动时间只代表当前这段运行走到哪里。用户在回拨的核对里选了「保留已记录的时长」之后，它退回到现在的时钟上
 * （app/main/domain/sessions.ts 的 reconcile），已关闭的区间可能结束得比它晚，不能按它截短，否则留下来的时长在界面上变少（C35）。
 * 材料那边是 SQL 写的同一口径（app/main/domain/materials.ts 的 INTERVAL_END）。
 */
export function intervalElapsed(session: SessionClock, interval: SessionInterval, now: number): number {
  const end = interval.endAt ?? (session.reconcilePending ? session.lastActivityAt : now)
  return Math.max(0, end - interval.startAt)
}

/** 会话此刻的累计时长：各区间按 intervalElapsed 的口径相加。界面显示、任务详情的累计和发给模型的材料都是这个数。 */
export function sessionElapsed(session: SessionClock, now: number): number {
  let total = 0
  for (const interval of session.intervals) total += intervalElapsed(session, interval, now)
  return total
}

/**
 * 会话的时间段写到哪里：结束了就是结束时间；没结束的算到 now，待核对的算到最后活动时间（还没确认的空白不算，9.7）。
 * 坑：系统时钟回拨后 now 会退回去，用户选「保留已记录的时长」之后最后活动时间也退回到现在的时钟上（C35），
 * 已关闭的区间可能结束得比它们晚。终点要盖住这些区间，也不早于开始时间，否则时间段比已经记下的时长还短，甚至写成「10:00–09:00」。
 * 材料那边是 SQL 写的同一口径（materials.ts 的 SESSION_END）。
 */
export function sessionRangeEnd(session: SessionClock & Pick<WorkSession, 'startedAt' | 'endedAt'>, now: number): number {
  if (session.endedAt !== null) return session.endedAt
  const reach = session.reconcilePending ? session.lastActivityAt : now
  return session.intervals.reduce((end, interval) => Math.max(end, interval.endAt ?? end), Math.max(reach, session.startedAt))
}

/** 最后活动时间比现在晚超过这个量才算系统时钟被往回调了；不超过它按校时处理，不打扰用户（C35、design-spec 9.7）。 */
export const CLOCK_BACK_TOLERANCE_MS = 60_000

/** 系统时钟是否比最后活动时间早（超过容差）。主进程判定待核对和核对选项的含义、核对对话框选文案，都看这一处。 */
export function clockIsBehind(lastActivityAt: number, now: number): boolean {
  return lastActivityAt - now > CLOCK_BACK_TOLERANCE_MS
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
