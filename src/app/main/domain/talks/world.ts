// 对话里要看的日历、任务、项目，和本地时间的换算。只读。

import { addDays, dayRange, formatLocalTime, localDateOf, parseHhMm, localDateMinutesToEpoch } from '../../../../shared/time.ts'
import type { TalkDue, TalkProject } from '../../../../shared/talk.ts'
import type { CalendarBlock, Id, LocalDate, Task, TimeBlock } from '../../../../shared/types.ts'
import type { DomainContext } from '../context.ts'
import type { DomainServices } from '../index.ts'
import { intOrNull, many, one, str } from '../sql.ts'

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE

export interface Span { startAt: number; endAt: number }

export interface WorldBlock extends Span {
  id: Id
  kind: TimeBlock['kind']
  taskId: Id | null
  title: string
  projectId: Id | null
  taskDone: boolean
}

export interface WorldSession extends Span {
  id: Id
  title: string
  projectName: string | null
  projectColor: number | null
}

function toWorldBlock(x: CalendarBlock): WorldBlock {
  return {
    id: x.block.id, kind: x.block.kind, taskId: x.block.taskId, title: x.taskTitle ?? x.block.title, projectId: x.projectId,
    startAt: x.block.startAt, endAt: x.block.endAt, taskDone: x.taskStatus === 'done',
  }
}

export function createWorld(ctx: DomainContext, services: DomainServices) {
  const { db } = ctx
  const now = (): number => ctx.now()
  const tz = (): string => ctx.tz()
  const dateOf = (ms: number): LocalDate => localDateOf(ms, ctx.tz())
  const today = (): LocalDate => dateOf(ctx.now())
  const dayStart = (date: LocalDate): number => dayRange(date, date, ctx.tz()).start

  /** 某天的几点（从零点起的分钟数）。按钟点换算：夏令时切换那天，零点加小时数会差一小时。 */
  const clockAt = (date: LocalDate, minutes: number): number => localDateMinutesToEpoch(date, minutes, ctx.tz())

  /** 一段结束的时刻写成本地日期和 HH:mm；正好零点算前一天的 24:00。 */
  function endOf(ms: number): { date: LocalDate; clock: string } {
    const date = dateOf(ms)
    return dayStart(date) === ms ? { date: addDays(date, -1), clock: '24:00' } : { date, clock: formatLocalTime(ms, ctx.tz()) }
  }

  /** 截止写到某一段的结束：在 24:00 结束时只留日期（截止时间没有 24:00）。 */
  function dueAt(ms: number): TalkDue {
    const { date, clock } = endOf(ms)
    return { date, time: clock === '24:00' ? null : clock }
  }

  /** 截止的那一刻；没有时刻时是那天结束。 */
  const dueLimit = (due: TalkDue): number => (due.time === null
    ? dayStart(addDays(due.date, 1))
    : localDateMinutesToEpoch(due.date, parseHhMm(due.time) ?? 0, ctx.tz()))

  /** 日历上和这一段有交集的块（不含已归档任务的）。 */
  function blocksIn(startAt: number, endAt: number): WorldBlock[] {
    if (endAt <= startAt) return []
    return services.blocks.range({ from: startAt, to: endAt }).blocks.filter(x => !x.archived).map(toWorldBlock)
  }

  function sessionsIn(startAt: number, endAt: number): WorldSession[] {
    if (endAt <= startAt) return []
    return services.sessions.range({ from: startAt, to: endAt }).map(x => ({
      id: x.sessionId, title: x.taskTitle ?? x.focusTitle ?? '', projectName: x.projectName ?? null, projectColor: x.projectColor,
      startAt: x.startAt, endAt: x.endAt ?? ctx.now(),
    }))
  }

  const block = (id: Id | undefined | null): TimeBlock | null => (id === undefined || id === null ? null : services.blocks.find(id))
  const task = (id: Id | undefined | null): Task | null => (id === undefined || id === null ? null : services.tasks.find(id))

  /** 块显示的标题、项目：任务块跟着任务走。 */
  function faceOf(b: TimeBlock): { title: string; projectId: Id | null } {
    if (b.taskId === null) return { title: b.title, projectId: b.projectId }
    const t = task(b.taskId)
    return { title: t?.title ?? b.title, projectId: t?.projectId ?? null }
  }

  /** 已归档的也认：写进去之后项目归档了，那一行照样写着它。 */
  function project(id: Id | null | undefined): TalkProject | null {
    if (id === null || id === undefined) return null
    const row = one(db, 'SELECT name, color FROM projects WHERE id = ?', id)
    return row === undefined ? null : { id, name: str(row, 'name'), color: intOrNull(row, 'color') ?? 0 }
  }

  function projectUsable(id: Id): boolean {
    const row = one(db, 'SELECT archived_at FROM projects WHERE id = ?', id)
    return row !== undefined && intOrNull(row, 'archived_at') === null
  }

  /** 这个任务的块，按开始时间。 */
  function blocksOfTask(taskId: Id): TimeBlock[] {
    return many(db, 'SELECT id FROM time_blocks WHERE task_id = ? ORDER BY start_at, id', taskId)
      .map(row => services.blocks.find(str(row, 'id'))).filter(found => found !== null)
  }

  return {
    db, services, now, tz, today, dateOf, dayStart, clockAt, endOf, dueAt, dueLimit, blocksIn, sessionsIn, block, task, faceOf, project,
    projectUsable, blocksOfTask,
    routineProject: (): Id | null => services.projects.routineDefault().projectId,
  }
}

export type World = ReturnType<typeof createWorld>

/** 两段真正重叠的那一段；首尾相接不算。 */
export function crossing(a: Span, b: Span): Span | null {
  const startAt = Math.max(a.startAt, b.startAt)
  const endAt = Math.min(a.endAt, b.endAt)
  return endAt > startAt ? { startAt, endAt } : null
}
