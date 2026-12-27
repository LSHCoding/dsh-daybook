// 任务（需求 T-02、T-03、T-06；design-spec 7.3、8.1）。
// - 完成任务不伪造会话、不自动结束会话：有未结束的会话时不带 openSession 返回 daybook/task/session-open，
//   用户选「结束会话后完成」（end）或「保持会话并完成」（keep）（D40）。会话待核对时 end 报
//   daybook/session/reconcile-pending（先核对，9.7）；keep 不碰会话，照常完成。
// - 截止日期只存日历日，改它不触发时间块变化（C-05）。可以再带一个截止时间（HH:MM），它只依附于截止日期：
//   没有日期就没有时间，日期清空时时间一起清掉；「今天」「已过期」仍按日期算，截止时间不改变它们。
// - 有会话或记录的任务不能一键跨项目移动（T-06）。
// - 归档只写 archived_at，不级联（AT-27）。
// - 删除（V0.1.1，修改了 V0.1.0 T-05「只归档不删除」）：计划块、会话随任务删除，记录保留并移到项目或收件箱，见 remove。

import { DaybookError } from '../../../shared/errors.ts'
import { sessionElapsed } from '../../../shared/time-rules.ts'
import { addDays, dayRange, isLocalClock, localDateOf } from '../../../shared/time.ts'
import type {
  ChangeSource, Id, LocalDate, ProjectTaskListItem, ProjectTaskView, RemovedEntriesTarget, Task, TaskDetail, TaskListItem,
  TaskRemoveInfo, TaskRemoveResult, TaskSchedule, TaskStatus,
} from '../../../shared/types.ts'
import { v } from '../../../shared/validate.ts'
import { newId } from '../store/ids.ts'
import { taskArchiveState } from './archived.ts'
import type { BlockService } from './blocks.ts'
import { write, type DomainContext } from './context.ts'
import { calendarBlocks, entryViews, sessionViews, taskListItems } from './loaders.ts'
import { dropNul, ensure, EPOCH, idOf, isRealLocalDate, LIMITS } from './params.ts'
import { PROJECT_COLUMNS, TASK_COLUMNS, blockChangeFromRow, projectFromRow, taskFromRow } from './rows.ts'
import { joinFields, removeIndex, upsertIndex } from './search-index.ts'
import type { SessionService } from './sessions.ts'
import { each, exec, int, intOrNull, looseStr, many, one, str } from './sql.ts'
import { snapshotMentions, taskConversations, taskReviews } from './timeline.ts'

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
  dueTime?: string | null
  estimateMinutes?: number | null
  schedule?: TaskSchedule
}

export interface TaskUpdateParams {
  id: Id
  title?: string
  description?: string
  dueDate?: LocalDate | null
  dueTime?: string | null
  estimateMinutes?: number | null
}

const SELECT_TASK = `SELECT ${TASK_COLUMNS.join(', ')} FROM tasks`

const LIST_CHECK = v.object({
  projectId: v.optional(v.nullable(idOf('project'))),
  includeDone: v.optional(v.boolean()),
  includeArchived: v.optional(v.boolean()),
})
const PROJECT_VIEW_CHECK = v.object({ view: v.literal('today', 'next7', 'inbox') })
const VISIBLE_TASKS = 't.archived_at IS NULL AND (p.id IS NULL OR p.archived_at IS NULL)'
const ID_CHECK = v.object({ id: idOf('task') })
// 截止日期、截止时间、预计投入的格式问题用各自的错误码（daybook/task/invalid-due-date、invalid-due-time、invalid-estimate），这里只查类型
// 说明是大的 Markdown 编辑框（V0.1.5），上限和笔记正文、记录正文一样用 LIMITS.body：原来的 LIMITS.text（2 万字）超出时整段更新被拒，
// 自动保存重试永远失败，关栏后写的内容就找不回来了（审查 #3）。
const CREATE_CHECK = v.object({
  title: v.string({ max: LIMITS.title }),
  projectId: v.optional(v.nullable(idOf('project'))),
  description: v.optional(v.string({ max: LIMITS.body })),
  dueDate: v.optional(v.nullable(v.string())),
  dueTime: v.optional(v.nullable(v.string())),
  estimateMinutes: v.optional(v.nullable(v.number())),
  schedule: v.optional(v.object({ startAt: EPOCH, endAt: EPOCH, acceptOverlap: v.boolean() })),
})
const UPDATE_CHECK = v.object({
  id: idOf('task'),
  title: v.optional(v.string({ max: LIMITS.title })),
  description: v.optional(v.string({ max: LIMITS.body })),
  dueDate: v.optional(v.nullable(v.string())),
  dueTime: v.optional(v.nullable(v.string())),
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

function checkClock(value: string | null): string | null {
  if (value !== null && !isLocalClock(value)) throw new DaybookError('daybook/task/invalid-due-time')
  return value
}

/** 截止时间：HH:MM（00:00–23:59），并且必须有截止日期（dueDate 是合并后的最终日期）。 */
function checkDueTime(value: string | null, dueDate: string | null): string | null {
  if (checkClock(value) !== null && dueDate === null) throw new DaybookError('daybook/task/invalid-due-time')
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

  /**
   * 所在项目已归档的任务只读（「已归档即只读」，archived.ts）：改字段、改状态、归档或取消归档、换项目都报 daybook/project/archived，
   * 和界面（任务行、任务页对它只读）一致。以前只有界面拦着，外部 Agent 的建议确认后照样改掉了（审查 #27）。
   * 任务自己归档的不在这里拦：取消归档要能走通，其余由调用方（界面只读、建议评估）判断。
   */
  function requireProjectNotArchived(taskId: Id): void {
    if (taskArchiveState(db, taskId)?.projectArchived === true) throw new DaybookError('daybook/project/archived')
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
    if (params.includeArchived !== true) where.push(VISIBLE_TASKS)
    return taskListItems(db, today(), where.length === 0 ? '1 = 1' : where.join(' AND '), args)
  }

  function forProjectView(params: { view: ProjectTaskView }): ProjectTaskListItem[] {
    ensure(PROJECT_VIEW_CHECK, params)
    if (params.view === 'inbox') return list({ projectId: null, includeDone: true }).map(item => ({ item, date: null }))

    const tz = ctx.tz()
    const localToday = localDateOf(ctx.now(), tz)
    const from = params.view === 'today' ? localToday : addDays(localToday, 1)
    const to = params.view === 'today' ? localToday : addDays(localToday, 7)
    const { start, end } = dayRange(from, to, tz)
    const scheduled = new Map(many(db, `SELECT task_id, MIN(start_at) AS start_at FROM time_blocks
      WHERE kind = 'task' AND end_at > ? AND start_at < ? GROUP BY task_id`, start, end)
      .map(row => [str(row, 'task_id'), localDateOf(Math.max(start, int(row, 'start_at')), tz)]))
    const items = taskListItems(db, localToday,
      `${VISIBLE_TASKS} AND (t.due_date BETWEEN ? AND ? OR t.id IN (SELECT value FROM json_each(?)))`,
      [from, to, JSON.stringify([...scheduled.keys()])])

    return items.map((item) => {
      const due = item.task.dueDate
      const plan = scheduled.get(item.task.id) ?? null
      const date = due !== null && due >= from && due <= to && (plan === null || due < plan) ? due : plan
      return { item, date }
    }).sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''))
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
    const dueTime = checkDueTime(params.dueTime ?? null, dueDate)
    const estimate = checkEstimate(params.estimateMinutes ?? null)
    const { schedule } = params
    // 创建计划块会在提交后通知 blocks、tasks。由外层事务统一提交，避免块保存失败时留下任务或搜索索引。
    return write(ctx, schedule === undefined ? ['tasks'] : [], () => {
      const projectId = params.projectId ?? null
      if (projectId !== null) requireActiveProject(projectId)
      const now = ctx.now()
      const id = newId('task')
      exec(db, `INSERT INTO tasks (id, project_id, title, status, description, due_date, due_time, estimate_minutes, archived_at, completed_at,
        source, proposal_id, created_at, updated_at) VALUES (?, ?, ?, 'todo', ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
      id, projectId, title, description, dueDate, dueTime, estimate, options.source ?? 'user', options.proposalId ?? null, now, now)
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
    const explicitTime = params.dueTime === undefined ? undefined : checkClock(params.dueTime)
    // 截止日期影响日历上的截止标记与「已过期」标记，但不动任何时间块（C-05）
    return write(ctx, ['tasks', 'blocks'], () => {
      const current = load(params.id)
      requireProjectNotArchived(current.id)
      const nextDate = dueDate === undefined ? current.dueDate : dueDate
      // 只改日期不传时间时保留原时间；日期清空时时间一起清掉；显式传了时间但最终没有日期是错误
      const nextTime = explicitTime !== undefined ? checkDueTime(explicitTime, nextDate) : nextDate === null ? null : current.dueTime
      const next = {
        title: title ?? current.title,
        description: params.description === undefined ? current.description : dropNul(params.description),
        dueDate: nextDate,
        dueTime: nextTime,
        estimate: estimate === undefined ? current.estimateMinutes : estimate,
      }
      if (next.title === current.title && next.description === current.description && next.dueDate === current.dueDate
        && next.dueTime === current.dueTime && next.estimate === current.estimateMinutes) return current
      exec(db, 'UPDATE tasks SET title = ?, description = ?, due_date = ?, due_time = ?, estimate_minutes = ?, updated_at = ? WHERE id = ?',
        next.title, next.description, next.dueDate, next.dueTime, next.estimate, ctx.now(), current.id)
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
      requireProjectNotArchived(current.id)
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

  /**
   * 把状态和完成时间一起放回原来的值（V0.1.9，对话的撤回）：重开一个早就完成的任务再撤回，用 setStatus 会把完成时间写成现在，
   * 复盘和「那天勾完成的」就跑到今天来了。只给领域内的撤回用，界面和 Agent 都没有这个方法。
   */
  function restoreStatus(id: Id, before: { status: TaskStatus; completedAt: number | null }): Task {
    return write(ctx, ['tasks', 'blocks'], () => {
      const current = load(id)
      requireProjectNotArchived(current.id)
      if (before.status === 'done' && sessions.openSessionOfTask(current.id) !== null) throw new DaybookError('daybook/task/session-open')
      exec(db, 'UPDATE tasks SET status = ?, completed_at = ?, updated_at = ? WHERE id = ?',
        before.status, before.status === 'done' ? before.completedAt ?? ctx.now() : null, ctx.now(), current.id)
      return load(current.id)
    })
  }

  function archive(params: { id: Id }): Task {
    ensure(ID_CHECK, params)
    return write(ctx, ['tasks', 'blocks'], () => {
      const current = load(params.id)
      requireProjectNotArchived(current.id)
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
      requireProjectNotArchived(current.id)
      if (current.archivedAt === null) return current
      exec(db, 'UPDATE tasks SET archived_at = NULL, updated_at = ? WHERE id = ?', ctx.now(), current.id)
      return load(current.id)
    })
  }

  function move(params: { id: Id; projectId: Id | null }): Task {
    ensure(MOVE_CHECK, params)
    return write(ctx, ['tasks', 'blocks'], () => {
      const current = load(params.id)
      requireProjectNotArchived(current.id)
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

  /** 记录在任务删除后的去处：任务所在的项目，没有项目时是收件箱。 */
  function entriesTarget(task: Task): RemovedEntriesTarget {
    const project = task.projectId === null ? undefined : one(db, 'SELECT id, name FROM projects WHERE id = ?', task.projectId)
    return project === undefined ? { kind: 'inbox' } : { kind: 'project', id: str(project, 'id'), name: str(project, 'name') }
  }

  /**
   * 用到这个任务的对话记录、复盘、规划各有几份：对话按 task_id 或快照里提到，复盘、规划按任何版本的快照里提到。
   * 「提到」除了任务本身，还算它的会话和计划块：它们会一起删掉，快照里指向它们的引用同样显示「来源已删除」。
   * 记录不算：记录保留，只是换了归属。判定和任务页的「相关对话 / 相关复盘」一样用 snapshotMentions，每个快照只扫一遍。
   */
  function references(taskId: Id): Pick<TaskRemoveInfo, 'conversations' | 'reviews' | 'plans'> {
    const wanted = new Set<Id>([taskId])
    for (const row of many(db, 'SELECT id FROM work_sessions WHERE task_id = ? UNION ALL SELECT id FROM time_blocks WHERE task_id = ?', taskId, taskId)) {
      wanted.add(str(row, 'id'))
    }
    let conversations = 0
    for (const row of each(db, 'SELECT task_id, snapshot_json FROM conversations')) {
      if (looseStr(row, 'task_id', '') === taskId || snapshotMentions(looseStr(row, 'snapshot_json', ''), wanted)) conversations += 1
    }
    const reviews = new Set<Id>()
    for (const row of each(db, 'SELECT review_id, snapshot_json FROM review_versions')) {
      const reviewId = str(row, 'review_id')
      if (!reviews.has(reviewId) && snapshotMentions(looseStr(row, 'snapshot_json', ''), wanted)) reviews.add(reviewId)
    }
    const plans = new Set<Id>()
    for (const row of each(db, 'SELECT plan_id, snapshot_json FROM plan_versions')) {
      const planId = str(row, 'plan_id')
      if (!plans.has(planId) && snapshotMentions(looseStr(row, 'snapshot_json', ''), wanted)) plans.add(planId)
    }
    return { conversations, reviews: reviews.size, plans: plans.size }
  }

  /** 删除前给确认框看的影响（只读）：一起删除的、保留的、会标「来源已删除」的，以及有没有未结束的会话。 */
  function removeInfo(params: { id: Id }): TaskRemoveInfo {
    ensure(ID_CHECK, params)
    const task = load(params.id)
    const sessionList = sessionViews(db, 's.task_id = ?', [task.id]).map(view => view.session)
    const now = ctx.now()
    const open = sessions.openSessionOfTask(task.id)
    const count = (sql: string): number => int(one(db, sql, task.id) ?? { n: 0 }, 'n')
    return {
      blocks: count('SELECT COUNT(*) AS n FROM time_blocks WHERE task_id = ?'),
      sessions: sessionList.length,
      focusMs: sessionList.reduce((sum, session) => sum + sessionElapsed(session, now), 0),
      entries: count('SELECT COUNT(*) AS n FROM entries WHERE task_id = ?'),
      ownConversations: count('SELECT COUNT(*) AS n FROM conversations WHERE task_id = ?'),
      entriesTo: entriesTarget(task),
      ...references(task.id),
      openSession: open === null ? null : open.reconcilePending ? 'reconcile' : open.status === 'paused' ? 'paused' : 'running',
    }
  }

  /**
   * 删除任务，一个事务里完成，任何一步失败整体回滚：
   * - 有未结束的会话（进行中、暂停、待核对）时报 daybook/task/session-open，什么都不删，用户先结束会话。
   * - 计划块随任务删除，块的变更记录随外键级联；工作会话随任务删除，区间、修正、原始起止随外键级联。
   * - 任务下的记录保留（红线 1：不静默丢失用户的记录），改归任务所在的项目，没有项目时进收件箱。
   *   正文、记录时间、来源、更新时间都不改：和删除会话时一样只换归属，复盘里引用这些记录的地方不会因此显示「已修改」。
   * - 对话的 task_id 没有外键，保留原值；对话、复盘、规划的快照只存 ID，界面按 ID 查不到就显示「来源已删除」（7.3、AT-19），不改写它们。
   *   任务范围的对话建的时候不写 project_id，项目时间线靠「任务还在这个项目里」找到它；任务删掉后就找不到了（审查 #39）。
   *   所以这里把任务所在的项目补进这些对话的 project_id（只补空的，task_id 和快照不动），对话留在项目时间线上。
   *   任务没有项目时对话的 project_id 仍为空，收件箱页列出这类对话（conversations.orphaned）。
   * - 指向这个任务的待确认建议不删：确认时按当时的数据校验，任务不在了标「目标已变化」并报「已删除、已归档或已变化」，不写入。
   * - 只有用户在小程序界面里能删：Host 和小程序之间的协议、Agent 工具都没有这个方法。
   */
  function remove(params: { id: Id }): TaskRemoveResult {
    ensure(ID_CHECK, params)
    return write(ctx, ['tasks', 'blocks', 'sessions', 'entries', 'projects', 'conversations', 'reviews', 'plans', 'proposals'], () => {
      const task = load(params.id)
      // 已归档项目里的任务只读：和笔记删除、任务的其余写入一致，先取消项目归档才能删。
      requireProjectNotArchived(task.id)
      if (sessions.openSessionOfTask(task.id) !== null) throw new DaybookError('daybook/task/session-open')
      const entriesTo = entriesTarget(task)
      exec(db, 'DELETE FROM time_blocks WHERE task_id = ?', task.id)
      sessions.removeAllOfTask(task.id)
      const moved = exec(db, 'UPDATE entries SET task_id = NULL, project_id = ? WHERE task_id = ?', task.projectId, task.id)
      if (task.projectId !== null) exec(db, 'UPDATE conversations SET project_id = ? WHERE task_id = ? AND project_id IS NULL', task.projectId, task.id)
      removeIndex(db, 'task', task.id)
      exec(db, 'DELETE FROM tasks WHERE id = ?', task.id)
      return { movedEntries: moved.changes, entriesTo }
    })
  }

  return { list, forProjectView, detail, create, update, setStatus, restoreStatus, archive, unarchive, move, removeInfo, remove, find }
}

export type TaskService = ReturnType<typeof taskService>
