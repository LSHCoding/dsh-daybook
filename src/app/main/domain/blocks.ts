// 时间块与日历（需求 C-01 至 C-05；design-spec 7.3、7.4、9.5）。
// - 校验只用 shared/time-rules.ts 的 checkBlock：界面表单、这里的保存、行动建议确认是同一份规则。
// - 跨本地午夜按当前时区判定，终点恰好是次日 0:00 不算跨（D32）；与既有块重叠要 acceptOverlap，不静默覆盖。
// - 每次改时间都写 time_block_changes（原时间、新时间、修改时间、来源）；改时间不碰会话和记录（AT-03）。
// - 移除时间块不删任务、会话、记录（会话的 block_id 由外键置空）。

import { DaybookError } from '../../../shared/errors.ts'
import { checkBlock, isOverdue, type TaskFacts } from '../../../shared/time-rules.ts'
import { localDateOf } from '../../../shared/time.ts'
import type {
  BlockCheck, BlockDetail, BlockDraft, BlockIssue, CalendarData, ChangeSource, DueMarker, Id, LocalDate, TimeBlock, TimeBlockChange,
} from '../../../shared/types.ts'
import { v } from '../../../shared/validate.ts'
import { newId } from '../store/ids.ts'
import { archiveStateOfRow, isTaskArchived } from './archived.ts'
import { write, type DomainContext } from './context.ts'
import { calendarBlocks, sessionViews } from './loaders.ts'
import { dropNul, ensure, EPOCH, idOf, LIMITS } from './params.ts'
import { BLOCK_COLUMNS, blockChangeFromRow, blockFromRow, TASK_STATUSES } from './rows.ts'
import { exec, int, intOrNull, many, one, oneOf, placeholders, str, strOrNull } from './sql.ts'

export interface BlockCheckOptions {
  /** 修改既有块时传它自己的 ID，不和自己比较重叠。 */
  ignoreBlockId?: Id
  /** 传了就检查是否在过去（行动建议、规划用；用户手动安排过去的块不拦）。 */
  now?: number
  /** 按哪个时区判定跨午夜；默认当前时区。 */
  tz?: string
}

export interface BlockWriteOptions {
  /** 与既有块重叠时仍然保存（用户在提示里选了「仍然保存」）。 */
  acceptOverlap?: boolean
  /** 由已确认的 AI 建议创建或修改时为 ai，并带上建议 ID（C-03 变更记录、D38）。 */
  source?: ChangeSource
  proposalId?: Id | null
}

export interface BlockUpdateOptions extends BlockWriteOptions {
  /**
   * 只在块现在的起止还是这两个值时才改，否则报 daybook/block/changed。
   * 撤销移动用它：移动之后块又被挪过（Agent 直接生效、另一次拖动），就不能拿移动前的时间盖掉后来的修改（红线 1）。
   */
  expectedTimes?: { startAt: number; endAt: number }
}

/** 移除一块之前留的底：撤回时照原样放回去（V0.1.9，对话里点「删掉」之后撤回）。 */
export interface RemovedBlock {
  block: TimeBlock
  changes: TimeBlockChange[]
  /** 从这块开始过的专注：移除时它们的 block_id 被置空。 */
  sessionIds: Id[]
}

const DRAFT_CHECK = v.object({
  kind: v.literal('task', 'routine'),
  taskId: v.nullable(idOf('task')),
  projectId: v.optional(v.nullable(idOf('project'))),
  title: v.string({ max: LIMITS.title }),
  startAt: EPOCH,
  endAt: EPOCH,
  note: v.string({ max: LIMITS.note }),
})
// 修改只带要改的字段：没带的沿用块现在的值。界面表单、拖动、撤销移动、行动建议确认都只传自己改的那几项，
// 免得把别处（例如外部 Agent 直接生效）在这之间写入的标题、时间、备注静默改回旧值（红线 1）。
const PATCH_CHECK = v.object({
  kind: v.optional(v.literal('task', 'routine')),
  taskId: v.optional(v.nullable(idOf('task'))),
  projectId: v.optional(v.nullable(idOf('project'))),
  title: v.optional(v.string({ max: LIMITS.title })),
  startAt: v.optional(EPOCH),
  endAt: v.optional(EPOCH),
  note: v.optional(v.string({ max: LIMITS.note })),
})
const CHECK_OPTIONS = v.object({ ignoreBlockId: v.optional(idOf('block')), now: v.optional(EPOCH), tz: v.optional(v.string({ min: 1 })) })
const WRITE_OPTIONS = v.object({
  acceptOverlap: v.optional(v.boolean()),
  source: v.optional(v.literal('user', 'ai')),
  proposalId: v.optional(v.nullable(idOf('proposal'))),
})
const UPDATE_OPTIONS = v.object({
  acceptOverlap: v.optional(v.boolean()),
  source: v.optional(v.literal('user', 'ai')),
  proposalId: v.optional(v.nullable(idOf('proposal'))),
  expectedTimes: v.optional(v.object({ startAt: EPOCH, endAt: EPOCH })),
})
const RANGE_CHECK = v.object({ from: EPOCH, to: EPOCH })
const ID_CHECK = v.object({ id: idOf('block') })

const SELECT_BLOCK = `SELECT ${BLOCK_COLUMNS.join(', ')} FROM time_blocks`

/**
 * 阻止保存的问题 → 错误码（单独导出给单测：BlockIssueCode 每加一种，这里和测试都要跟着补）。
 * after-due-date、in-past、outside-window、task-done 是提醒或规划草案用的问题，checkBlock 不会把它们放进 errors；
 * 万一出现也只报参数错误，不另造错误码。
 */
export function blockIssueError(issue: BlockIssue): DaybookError {
  switch (issue.code) {
    case 'invalid-range': return new DaybookError('daybook/block/invalid-range')
    case 'crosses-midnight': return new DaybookError('daybook/block/crosses-midnight')
    case 'task-required': return new DaybookError('daybook/block/task-required')
    case 'title-required': return new DaybookError('daybook/block/title-required')
    case 'task-missing': return new DaybookError('daybook/not-found', 'task')
    case 'task-archived': return new DaybookError('daybook/task/archived')
    case 'overlap': return new DaybookError('daybook/block/overlap', issue.detail)
    case 'after-due-date':
    case 'in-past':
    case 'outside-window':
    case 'task-done':
      return new DaybookError('daybook/invalid-params', issue.code)
  }
}

/**
 * 日常块不关联任务：表单从「任务」切到「日常」时可能还带着任务 ID，这里统一去掉，免得违反表的 CHECK。
 * 反过来任务块的项目跟着任务走，自己的 projectId 一律置空（表的 CHECK 也要求）。
 * 标题和备注去掉 U+0000（dropNul 说明了原因）。
 */
function normalizeDraft(draft: BlockDraft): BlockDraft & { projectId: Id | null } {
  const note = dropNul(draft.note)
  return draft.kind === 'routine'
    ? { ...draft, taskId: null, projectId: draft.projectId ?? null, title: dropNul(draft.title).trim(), note }
    : { ...draft, projectId: null, title: '', note }
}

export function blockService(ctx: DomainContext) {
  const { db } = ctx

  function today(): LocalDate {
    return localDateOf(ctx.now(), ctx.tz())
  }

  function find(id: Id): TimeBlock | null {
    const row = one(db, `${SELECT_BLOCK} WHERE id = ?`, id)
    return row === undefined ? null : blockFromRow(row)
  }

  /** 校验用的任务事实；所属项目已归档也按已归档处理（任务一起从日常列表隐藏，T-01）。 */
  function taskFacts(taskId: Id): TaskFacts {
    const row = one(db, `SELECT t.status, t.due_date, t.archived_at, p.archived_at AS p_archived_at
      FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = ?`, taskId)
    if (row === undefined) return { exists: false, archived: false, done: false, dueDate: null }
    return {
      exists: true,
      archived: isTaskArchived(archiveStateOfRow(row)),
      done: str(row, 'status') === 'done',
      dueDate: strOrNull(row, 'due_date'),
    }
  }

  /** 日常块要挂的项目：存在且未归档（同任务挂项目的规则）。 */
  function requireActiveProject(projectId: Id): void {
    const row = one(db, 'SELECT archived_at FROM projects WHERE id = ?', projectId)
    if (row === undefined) throw new DaybookError('daybook/not-found', 'project')
    if (intOrNull(row, 'archived_at') !== null) throw new DaybookError('daybook/project/archived')
  }

  /** 时间块校验（不写库）。errors 阻止保存；warnings 里的 overlap 需要用户决定，after-due-date 只提醒。 */
  function check(draft: BlockDraft, options: BlockCheckOptions = {}): BlockCheck {
    ensure(DRAFT_CHECK, draft)
    ensure(CHECK_OPTIONS, options)
    const normalized = normalizeDraft(draft)
    const validRange = normalized.endAt > normalized.startAt
    // 只取与草稿时段有交集的块（首尾相接不算重叠）
    const existing = validRange
      ? many(db, 'SELECT id, start_at, end_at FROM time_blocks WHERE start_at < ? AND end_at > ?', normalized.endAt, normalized.startAt)
        .map(row => ({ id: str(row, 'id'), startAt: int(row, 'start_at'), endAt: int(row, 'end_at') }))
      : []
    const result = checkBlock({
      kind: normalized.kind,
      taskId: normalized.taskId,
      title: normalized.title,
      startAt: normalized.startAt,
      endAt: normalized.endAt,
      tz: options.tz ?? ctx.tz(),
      task: normalized.kind === 'task' && normalized.taskId !== null ? taskFacts(normalized.taskId) : null,
      existing,
      ...(options.ignoreBlockId === undefined ? {} : { ignoreBlockId: options.ignoreBlockId }),
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    const overlaps = result.overlapIds.length === 0
      ? []
      : calendarBlocks(db, today(), `b.id IN (${placeholders(result.overlapIds.length)})`, result.overlapIds)
    return { errors: result.errors, warnings: result.warnings, overlaps }
  }

  /** 校验通过才写；重叠时没有 acceptOverlap 就报 daybook/block/overlap，detail 是重叠块的 ID（逗号分隔）。 */
  function assertWritable(result: BlockCheck, acceptOverlap: boolean): void {
    const blocking = result.errors[0]
    if (blocking !== undefined) throw blockIssueError(blocking)
    const overlap = result.warnings.find(w => w.code === 'overlap')
    if (overlap !== undefined && !acceptOverlap) throw blockIssueError(overlap)
  }

  function create(draft: BlockDraft, options: BlockWriteOptions = {}): TimeBlock {
    ensure(DRAFT_CHECK, draft)
    ensure(WRITE_OPTIONS, options)
    return write(ctx, ['blocks', 'tasks'], () => {
      // 在同一个事务里重新校验：界面提交前查过，但这之间日历可能变了
      assertWritable(check(draft), options.acceptOverlap === true)
      const block = normalizeDraft(draft)
      if (block.projectId !== null) requireActiveProject(block.projectId)
      const now = ctx.now()
      const id = newId('block')
      exec(db, `INSERT INTO time_blocks (id, kind, task_id, project_id, title, start_at, end_at, tz, note, source, proposal_id, created_at,
        updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, block.kind, block.taskId, block.projectId, block.title, block.startAt, block.endAt, ctx.tz(), block.note, options.source ?? 'user',
      options.proposalId ?? null, now, now)
      return loadBlock(id)
    })
  }

  /** 修改既有块：changes 只带要改的字段，其余沿用块现在的值（见 PATCH_CHECK）。 */
  function update(id: Id, changes: Partial<BlockDraft>, options: BlockUpdateOptions = {}): TimeBlock {
    ensure(ID_CHECK, { id })
    ensure(PATCH_CHECK, changes)
    ensure(UPDATE_OPTIONS, options)
    return write(ctx, ['blocks', 'tasks'], () => {
      const current = loadBlock(id)
      const expected = options.expectedTimes
      if (expected !== undefined && (expected.startAt !== current.startAt || expected.endAt !== current.endAt)) {
        throw new DaybookError('daybook/block/changed')
      }
      // 没带的字段用块现在的值补齐。projectId 也一样：拖动改时间、外部 Agent 挪块不带它，日常块原来的项目保留；显式传 null 才是取消项目
      const draft: BlockDraft = {
        kind: changes.kind ?? current.kind,
        taskId: changes.taskId === undefined ? current.taskId : changes.taskId,
        projectId: changes.projectId === undefined ? current.projectId : changes.projectId,
        title: changes.title ?? current.title,
        startAt: changes.startAt ?? current.startAt,
        endAt: changes.endAt ?? current.endAt,
        note: changes.note ?? current.note,
      }
      assertWritable(check(draft, { ignoreBlockId: id }), options.acceptOverlap === true)
      const block = normalizeDraft(draft)
      // 从这个块开始过专注时不能改任务或类型：会话的任务不变，块却挂到别的任务下，两边的关联和删除时的外键置空都会错位（C-05：实际做过的不因重新排程改变）
      if ((block.kind !== current.kind || block.taskId !== current.taskId)
        && one(db, 'SELECT 1 FROM work_sessions WHERE block_id = ? LIMIT 1', id) !== undefined) {
        throw new DaybookError('daybook/block/has-sessions')
      }
      // 只在换项目时检查：挂着的项目后来归档了，照样可以改时间、改标题
      if (block.projectId !== null && block.projectId !== current.projectId) requireActiveProject(block.projectId)
      if (block.kind === current.kind && block.taskId === current.taskId && block.projectId === current.projectId
        && block.title === current.title
        && block.startAt === current.startAt && block.endAt === current.endAt && block.note === current.note) return current
      const now = ctx.now()
      if (block.startAt !== current.startAt || block.endAt !== current.endAt) {
        // C-03 最小变更记录：原时间、新时间、修改时间、来源（用户 / 已确认的 AI 建议及建议 ID）
        exec(db, `INSERT INTO time_block_changes (block_id, old_start, old_end, new_start, new_end, changed_at, source, proposal_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id, current.startAt, current.endAt, block.startAt, block.endAt, now, options.source ?? 'user', options.proposalId ?? null)
      }
      // tz 保留创建时的时区（7.2「旁边存创建时的 IANA 时区名」）；只改块自己的字段，会话和记录的时间不动
      exec(db, `UPDATE time_blocks SET kind = ?, task_id = ?, project_id = ?, title = ?, start_at = ?, end_at = ?, note = ?, updated_at = ?
        WHERE id = ?`, block.kind, block.taskId, block.projectId, block.title, block.startAt, block.endAt, block.note, now, id)
      return loadBlock(id)
    })
  }

  function remove(params: { id: Id }): Record<string, never> {
    ensure(ID_CHECK, params)
    return write(ctx, ['blocks', 'tasks', 'sessions'], () => {
      // 变更记录随块删除（ON DELETE CASCADE）；从这个块开始的会话保留，block_id 置空（ON DELETE SET NULL）
      const removed = exec(db, 'DELETE FROM time_blocks WHERE id = ?', params.id)
      if (removed.changes === 0) throw new DaybookError('daybook/not-found', 'block')
      return {}
    })
  }

  /** 移除一块，返回放得回去的底。 */
  function take(id: Id): RemovedBlock {
    return write(ctx, [], () => {
      const removed: RemovedBlock = {
        block: loadBlock(id),
        changes: changesOf(id),
        sessionIds: many(db, 'SELECT id FROM work_sessions WHERE block_id = ?', id).map(row => str(row, 'id')),
      }
      remove({ id })
      return removed
    })
  }

  /** 把 take 移除的块原样放回去：ID、创建时间、来源、改期记录都不变，别处按 ID 引用它的地方照旧对得上。任务或项目已经不在时报 not-found。 */
  function restore({ block, changes, sessionIds }: RemovedBlock): TimeBlock {
    return write(ctx, ['blocks', 'tasks', 'sessions'], () => {
      if (block.taskId !== null && !taskFacts(block.taskId).exists) throw new DaybookError('daybook/not-found', 'task')
      exec(db, `INSERT INTO time_blocks (id, kind, task_id, project_id, title, start_at, end_at, tz, note, source, proposal_id, created_at,
        updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      block.id, block.kind, block.taskId, block.projectId, block.title, block.startAt, block.endAt, block.tz, block.note, block.source,
      block.proposalId, block.createdAt, ctx.now())
      for (const c of changes) {
        exec(db, `INSERT INTO time_block_changes (block_id, old_start, old_end, new_start, new_end, changed_at, source, proposal_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, block.id, c.oldStart, c.oldEnd, c.newStart, c.newEnd, c.changedAt, c.source, c.proposalId)
      }
      for (const id of sessionIds) exec(db, 'UPDATE work_sessions SET block_id = ? WHERE id = ? AND task_id = ? AND block_id IS NULL', block.id, id, block.taskId)
      return loadBlock(block.id)
    })
  }

  function changesOf(id: Id): TimeBlockChange[] {
    return many(db, `SELECT id, block_id, old_start, old_end, new_start, new_end, changed_at, source, proposal_id
      FROM time_block_changes WHERE block_id = ? ORDER BY changed_at, id`, id).map(blockChangeFromRow)
  }

  function loadBlock(id: Id): TimeBlock {
    const block = find(id)
    if (block === null) throw new DaybookError('daybook/not-found', 'block')
    return block
  }

  function get(params: { id: Id }): BlockDetail {
    ensure(ID_CHECK, params)
    const block = calendarBlocks(db, today(), 'b.id = ?', [params.id])[0]
    if (block === undefined) throw new DaybookError('daybook/not-found', 'block')
    const changes = changesOf(params.id)
    // 按 block_id 直接查：不经任务，块改挂任务之前留下的错位数据也能如实列出
    const linked = sessionViews(db, 's.block_id = ?', [params.id]).map(view => view.session)
    return { block, changes, sessions: linked }
  }

  /**
   * 日历一段时间的数据（周视图、月视图，N-01 切周 ≤ 200 ms）：与 [from, to) 有交集的块（含已归档任务的块，带标记），
   * 以及截止日期落在这段本地日期里的任务（不含已归档的）。
   */
  function range(params: { from: number; to: number }): CalendarData {
    ensure(RANGE_CHECK, params)
    if (params.to <= params.from) throw new DaybookError('daybook/invalid-params', 'to')
    const tz = ctx.tz()
    const day = today()
    const blocks = calendarBlocks(db, day, 'b.start_at < ? AND b.end_at > ?', [params.to, params.from])
    const fromDate = localDateOf(params.from, tz)
    const toDate = localDateOf(params.to - 1, tz)
    const dueTasks: DueMarker[] = many(db, `SELECT t.id, t.title, t.due_date, t.due_time, t.status, p.color AS p_color
      FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
      WHERE t.due_date IS NOT NULL AND t.due_date >= ? AND t.due_date <= ? AND t.archived_at IS NULL AND (p.id IS NULL OR p.archived_at IS NULL)
      ORDER BY t.due_date, t.created_at, t.id`, fromDate, toDate).map((row) => {
      const status = oneOf(str(row, 'status'), TASK_STATUSES)
      const dueDate = str(row, 'due_date')
      const dueTime = strOrNull(row, 'due_time')
      return {
        taskId: str(row, 'id'),
        title: str(row, 'title'),
        dueDate,
        ...(dueTime === null ? {} : { dueTime }),
        status,
        projectColor: intOrNull(row, 'p_color'),
        overdue: isOverdue(dueDate, status, day),
      }
    })
    return { blocks, dueTasks }
  }

  return { range, get, check, create, update, remove, take, restore, find, taskFacts }
}

export type BlockService = ReturnType<typeof blockService>
