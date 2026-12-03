// 任务（需求 T-02、T-03、T-06；design-spec 7.3、8.1）。
// - 完成任务不伪造会话、不自动结束会话：有未结束的会话时不带 openSession 返回 daybook/task/session-open，
//   用户选「结束会话后完成」（end）或「保持会话并完成」（keep）（D40）。会话待核对时 end 报
//   daybook/session/reconcile-pending（先核对，9.7）；keep 不碰会话，照常完成。
// - 截止日期只存日历日，改它不触发时间块变化（C-05）。
// - 有会话或记录的任务不能一键跨项目移动（T-06）。
// - 归档只写 archived_at，不级联（AT-27）。

import { DaybookError } from '../../../shared/errors.ts'
import { sessionElapsed } from '../../../shared/time-rules.ts'
import { localDateOf } from '../../../shared/time.ts'
import type { ChangeSource, Id, LocalDate, Task, TaskDetail, TaskListItem, TaskSchedule, TaskStatus } from '../../../shared/types.ts'
import { v } from '../../../shared/validate.ts'
import { newId } from '../store/ids.ts'
import type { BlockService } from './blocks.ts'
import { write, type DomainContext } from './context.ts'
import { calendarBlocks, entryViews, sessionViews, taskListItems } from './loaders.ts'
import { dropNul, ensure, EPOCH, idOf, isRealLocalDate, LIMITS } from './params.ts'
import { PROJECT_COLUMNS, TASK_COLUMNS, blockChangeFromRow, projectFromRow, taskFromRow } from './rows.ts'
import { joinFields, upsertIndex } from './search-index.ts'
import type { SessionService } from './sessions.ts'
import { exec, intOrNull, many, one } from './sql.ts'
import { taskConversations, taskReviews } from './timeline.ts'

/** 由行动建议创建时带上来源（审查 SEC-14、D38）。 */
export interface TaskCreateOptions {
  source?: ChangeSource
  proposalId?: Id | null
}

export interface TaskCreateParams {
  title: string
  projectId?: Id | null
  description?: string
  dueDate?: LocalDate | null
  estimateMinutes?: number | null
  schedule?: TaskSchedule
}

export interface TaskUpdateParams {
  id: Id
  title?: string
  description?: string
  dueDate?: LocalDate | null
  estimateMinutes?: number | null
}

const SELECT_TASK = `SELECT ${TASK_COLUMNS.join(', ')} FROM tasks`

const LIST_CHECK = v.object({
  projectId: v.optional(v.nullable(idOf('project'))),
  includeDone: v.optional(v.boolean()),
  includeArchived: v.optional(v.boolean()),
})
const ID_CHECK = v.object({ id: idOf('task') })
// 截止日期、预计投入的格式问题用各自的错误码（daybook/task/invalid-due-date、invalid-estimate），这里只查类型
const CREATE_CHECK = v.object({
  title: v.string({ max: LIMITS.title }),
  projectId: v.optional(v.nullable(idOf('project'))),
  description: v.optional(v.string({ max: LIMITS.text })),
  dueDate: v.optional(v.nullable(v.string())),
  estimateMinutes: v.optional(v.nullable(v.number())),
  schedule: v.optional(v.object({ startAt: EPOCH, endAt: EPOCH, acceptOverlap: v.boolean() })),
})
const UPDATE_CHECK = v.object({
  id: idOf('task'),
  title: v.optional(v.string({ max: LIMITS.title })),
  description: v.optional(v.string({ max: LIMITS.text })),
  dueDate: v.optional(v.nullable(v.string())),
  estimateMinutes: v.optional(v.nullable(v.number())),
})
const OPTIONS_CHECK = v.object({ source: v.optional(v.literal('user', 'ai')), proposalId: v.optional(v.nullable(idOf('proposal'))) })
const STATUS_CHECK = v.object({ id: idOf('task'), status: v.literal('todo', 'doing', 'done'), openSession: v.optional(v.literal('end', 'keep')) })
const MOVE_CHECK = v.object({ id: idOf('task'), projectId: v.nullable(idOf('project')) })

function requireTitle(title: string): string {
  const trimmed = dropNul(title).trim()
  if (trimmed === '') throw new DaybookError('daybook/task/title-required')
  return trimmed
}

function checkDueDate(value: string | null): string | null {
  if (value !== null && !isRealLocalDate(value)) throw new DaybookError('daybook/task/invalid-due-date')
  return value
}

function checkEstimate(value: number | null): number | null {
  if (value !== null && (!Number.isInteger(value) || value <= 0 || value > 1_000_000)) throw new DaybookError('daybook/task/invalid-estimate')
  return value
}

export function taskService(ctx: DomainContext, sessions: SessionService, blocks: BlockService) {
  const { db } = ctx

  function today(): LocalDate {
    return localDateOf(ctx.now(), ctx.tz())
  }

  function find(id: Id): Task | null {
    const row = one(db, `${SELECT_TASK} WHERE id = ?`, id)
    return row === undefined ? null : taskFromRow(row)
  }

  function load(id: Id): Task {
    const task = find(id)
    if (task === null) throw new DaybookError('daybook/not-found', 'task')
    return task
  }

  /** 任务要挂到的项目：存在且未归档。 */
  function requireActiveProject(projectId: Id): void {
    const row = one(db, 'SELECT archived_at FROM projects WHERE id = ?', projectId)
    if (row === undefined) throw new DaybookError('daybook/not-found', 'project')
    if (intOrNull(row, 'archived_at') !== null) throw new DaybookError('daybook/project/archived')
  }

  function list(params: { projectId?: Id | null; includeDone?: boolean; includeArchived?: boolean }): TaskListItem[] {
    ensure(LIST_CHECK, params)
    const where: string[] = []
    const args: string[] = []
    if (params.projectId === null) {
      where.push('t.project_id IS NULL')
    } else if (params.projectId !== undefined) {
      where.push('t.project_id = ?')
      args.push(params.projectId)
    }
    if (params.includeDone !== true) where.push("t.status != 'done'")
    // 已归档的任务、以及所属项目已归档的任务都从日常列表隐藏（T-01）
    if (params.includeArchived !== true) where.push('t.archived_at IS NULL AND (p.id IS NULL OR p.archived_at IS NULL)')
    return taskListItems(db, today(), where.length === 0 ? '1 = 1' : where.join(' AND '), args)
  }

  function item(id: Id): TaskListItem {
    const found = taskListItems(db, today(), 't.id = ?', [id])[0]
    if (found === undefined) throw new DaybookError('daybook/not-found', 'task')
    return found
  }

  function detail(params: { id: Id }): TaskDetail {
    ensure(ID_CHECK, params)
    const listItem = item(params.id)
    const task = listItem.task
    const projectRow = task.projectId === null ? undefined : one(db, `SELECT ${PROJECT_COLUMNS.join(', ')} FROM projects WHERE id = ?`, task.projectId)
    const sessionList = sessionViews(db, 's.task_id = ?', [task.id]).map(view => view.session)
    const entries = entryViews(db, 'e.task_id = ?', [task.id])
    const now = ctx.now()
    return {
      item: listItem,
      project: projectRow === undefined ? null : projectFromRow(projectRow),
      blocks: calendarBlocks(db, today(), 'b.task_id = ?', [task.id]),
      blockChanges: many(db, `SELECT c.id, c.block_id, c.old_start, c.old_end, c.new_start, c.new_end, c.changed_at, c.source, c.proposal_id
        FROM time_block_changes c JOIN time_blocks b ON b.id = c.block_id WHERE b.task_id = ? ORDER BY c.changed_at, c.id`, task.id)
        .map(blockChangeFromRow),
      sessions: sessionList,
      // 待核对的会话截止到最后活动时间，和界面同一口径（9.7）
      actualMs: sessionList.reduce((sum, s) => sum + sessionElapsed(s, now), 0),
      entries,
      conversations: taskConversations(db, task.id),
      reviews: taskReviews(db, task.id),
      canMove: sessionList.length === 0 && entries.length === 0,
    }
  }

  function create(params: TaskCreateParams, options: TaskCreateOptions = {}): Task {
    ensure(CREATE_CHECK, params)
    ensure(OPTIONS_CHECK, options)
    const title = requireTitle(params.title)
    const description = dropNul(params.description ?? '')
    const dueDate = checkDueDate(params.dueDate ?? null)
    const estimate = checkEstimate(params.estimateMinutes ?? null)
    const { schedule } = params
    // 创建计划块会在提交后通知 blocks、tasks。由外层事务统一提交，避免块保存失败时留下任务或搜索索引。
    return write(ctx, schedule === undefined ? ['tasks'] : [], () => {
      const projectId = params.projectId ?? null
      if (projectId !== null) requireActiveProject(projectId)
      const now = ctx.now()
      const id = newId('task')
      exec(db, `INSERT INTO tasks (id, project_id, title, status, description, due_date, estimate_minutes, archived_at, completed_at,
        source, proposal_id, created_at, updated_at) VALUES (?, ?, ?, 'todo', ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
      id, projectId, title, description, dueDate, estimate, options.source ?? 'user', options.proposalId ?? null, now, now)
      upsertIndex(db, 'task', id, joinFields(title, description))
      if (schedule !== undefined) {
        const { startAt, endAt, acceptOverlap } = schedule
        blocks.create({ kind: 'task', taskId: id, title: '', startAt, endAt, note: '' }, { ...options, acceptOverlap })
      }
      return load(id)
    })
  }

  function update(params: TaskUpdateParams): Task {
    ensure(UPDATE_CHECK, params)
    const title = params.title === undefined ? undefined : requireTitle(params.title)
    const dueDate = params.dueDate === undefined ? undefined : checkDueDate(params.dueDate)
    const estimate = params.estimateMinutes === undefined ? undefined : checkEstimate(params.estimateMinutes)
    // 截止日期影响日历上的截止标记与「已过期」标记，但不动任何时间块（C-05）
    return write(ctx, ['tasks', 'blocks'], () => {
      const current = load(params.id)
      const next = {
        title: title ?? current.title,
        description: params.description === undefined ? current.description : dropNul(params.description),
        dueDate: dueDate === undefined ? current.dueDate : dueDate,
        estimate: estimate === undefined ? current.estimateMinutes : estimate,
      }
      if (next.title === current.title && next.description === current.description && next.dueDate === current.dueDate
        && next.estimate === current.estimateMinutes) return current
      exec(db, 'UPDATE tasks SET title = ?, description = ?, due_date = ?, estimate_minutes = ?, updated_at = ? WHERE id = ?',
        next.title, next.description, next.dueDate, next.estimate, ctx.now(), current.id)
      if (next.title !== current.title || next.description !== current.description) {
        upsertIndex(db, 'task', current.id, joinFields(next.title, next.description))
      }
      return load(current.id)
    })
  }

  function setStatus(params: { id: Id; status: TaskStatus; openSession?: 'end' | 'keep' }): Task {
    ensure(STATUS_CHECK, params)
    if (params.status === 'done' && params.openSession === 'end' && sessions.openSessionOfTask(params.id) !== null) {
      // 先单独比对会话的空白并提交：长空白要用户核对，不能替用户决定怎么算，所以整体拒绝（9.7）。
      // 用会话自己的错误码：界面据此提供「去核对」；再报 task/session-open 会让「结束还是保持」的选择框反复弹出
      if (sessions.gateOpenSession()) throw new DaybookError('daybook/session/reconcile-pending')
    }
    return write(ctx, ['tasks', 'blocks'], (also) => {
      const current = load(params.id)
      if (current.status === params.status) return current
      if (params.status === 'done') {
        const open = sessions.openSessionOfTask(current.id)
        if (open !== null) {
          if (params.openSession === undefined) throw new DaybookError('daybook/task/session-open')
          if (params.openSession === 'end') {
            if (open.reconcilePending) throw new DaybookError('daybook/session/reconcile-pending')
            sessions.endWithinTask(open)
            also('sessions')
          }
        }
      }
      const now = ctx.now()
      // 已完成可以重新打开（T-02）：重新打开时清掉完成时间
      exec(db, 'UPDATE tasks SET status = ?, completed_at = ?, updated_at = ? WHERE id = ?',
        params.status, params.status === 'done' ? now : null, now, current.id)
      return load(current.id)
    })
  }

  function archive(params: { id: Id }): Task {
    ensure(ID_CHECK, params)
    return write(ctx, ['tasks', 'blocks'], () => {
      const current = load(params.id)
      if (current.archivedAt !== null) return current
      // 只写任务自己的 archived_at：时间块仍显示（带「已归档」标记）、会话与记录都保留（C-03、T-05）
      const now = ctx.now()
      exec(db, 'UPDATE tasks SET archived_at = ?, updated_at = ? WHERE id = ?', now, now, current.id)
      return load(current.id)
    })
  }

  function unarchive(params: { id: Id }): Task {
    ensure(ID_CHECK, params)
    return write(ctx, ['tasks', 'blocks'], () => {
      const current = load(params.id)
      if (current.archivedAt === null) return current
      exec(db, 'UPDATE tasks SET archived_at = NULL, updated_at = ? WHERE id = ?', ctx.now(), current.id)
      return load(current.id)
    })
  }

  function move(params: { id: Id; projectId: Id | null }): Task {
    ensure(MOVE_CHECK, params)
    return write(ctx, ['tasks', 'blocks'], () => {
      const current = load(params.id)
      if (current.projectId === params.projectId) return current
      // 有执行历史的任务改项目会改变历史复盘的归属，不允许一键移动（T-06）
      const history = one(db, `SELECT EXISTS (SELECT 1 FROM work_sessions WHERE task_id = ?)
        OR EXISTS (SELECT 1 FROM entries WHERE task_id = ?) AS has_history`, current.id, current.id)
      if (history !== undefined && intOrNull(history, 'has_history') === 1) throw new DaybookError('daybook/task/move-has-history')
      if (params.projectId !== null) requireActiveProject(params.projectId)
      exec(db, 'UPDATE tasks SET project_id = ?, updated_at = ? WHERE id = ?', params.projectId, ctx.now(), current.id)
      return load(current.id)
    })
  }

  return { list, detail, create, update, setStatus, archive, unarchive, move, find }
}

export type TaskService = ReturnType<typeof taskService>
