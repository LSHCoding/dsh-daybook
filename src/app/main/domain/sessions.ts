// 工作会话（需求 R-01；design-spec 7.3、9.7）。
// - 同一时间最多一个未结束会话：open_marker 唯一约束 + start 在事务里先查。
// - 时长 = 各运行区间之和（shared/time-rules.ts 的 sessionDurationMs），暂停不计。
// - 补记专注（add）：直接写一个已结束的会话和一个已关闭的区间，显示和统计与计时的会话一样；不看别的会话（允许计时中补记），
//   不动任务状态和计划块，重叠不检查（同 correct）。外部 Agent 的补记专注建议确认时也走它，带上建议 ID（proposal_id）。
// - 结束会话不碰任务；修正只对已结束的会话，保留原值（session_corrections），区间总是从第一次修正之前的原始值算（session_originals）。
// - 待核对（9.7）：心跳、状态变化、保存记录都「先比对间隔再刷新」——距最后活动时间超过 10 分钟就置为待核对、不刷新；
//   待核对期间不刷新最后活动时间，状态变化请求不改数据、报 daybook/session/reconcile-pending，
//   直到用户在核对对话框里选一个选项。
// - 系统时钟回拨（C35）：系统分不清一次时钟跳变是真实走过还是时钟被拨了，所以程序不猜。最后活动时间比现在晚超过 60 秒时，
//   和长空白一样置为待核对（原因 clock-back），这一步不改区间、不改最后活动时间，由用户在核对对话框里决定这段时间怎么算。
//   暂停、继续、结束、心跳、保存记录都不改写已关闭的区间，已记录的时长只有用户在核对对话框里选择时才可能变短。

import { DaybookError } from '../../../shared/errors.ts'
import type { CalendarFocusInterval, CurrentSession, DataKind, Id, ReconcileInfo, ReconcileOption, WorkSession } from '../../../shared/types.ts'
import type { SessionDetail } from '../../../shared/app-api.ts'
import { encodeReconcileRecord } from '../../../shared/reconcile-record.ts'
import { CLOCK_BACK_TOLERANCE_MS, clockIsBehind } from '../../../shared/time-rules.ts'
import { v, validate } from '../../../shared/validate.ts'
import { newId } from '../store/ids.ts'
import { archivedError, isTaskArchived, taskArchiveState } from './archived.ts'
import { onCommit, write, type DomainContext } from './context.ts'
import { entryViews, sessionViews, type SessionView } from './loaders.ts'
import { dropNul, ensure, ensureEmpty, EPOCH, idOf, LIMITS } from './params.ts'
import { SESSION_COLUMNS, sessionCoreFromRow, type SessionCore } from './rows.ts'
import { exec, int, intOrNull, many, one, str, strOrNull } from './sql.ts'

/** 心跳间隔之外多久没有活动就不能确认（9.7）：超过它置为待核对。 */
export const RECONCILE_GAP_MS = 10 * 60_000

/**
 * 补记一段专注最长这么久（审查 #28）：补记的是某段真实做过的时间，界面的表单本来就只能选同一天里的起止；
 * 外部 Agent 的补记没有这层限制，曾经存进一段 720 小时的会话、算进实际用时。计时会话可以跨午夜、没有上限，不受这条影响。
 */
export const MAX_ADDED_SESSION_MS = 24 * 60 * 60_000

type Also = (kind: DataKind) => void

const CORE_SELECT = `SELECT ${SESSION_COLUMNS.join(', ')} FROM work_sessions`

const ID_CHECK = v.object({ id: idOf('session') })
const RANGE_CHECK = v.object({ from: EPOCH, to: EPOCH })
const BLOCKS_CHECK = v.object({ blockIds: v.array(idOf('block'), { max: 500 }) })
const START_CHECK = v.object({
  taskId: v.optional(idOf('task')), blockId: v.optional(idOf('block')), focusItemId: v.optional(idOf('focusItem')),
})
const ADD_CHECK = v.object({
  taskId: v.optional(idOf('task')), focusItemId: v.optional(idOf('focusItem')), startAt: EPOCH, endAt: EPOCH,
})
const ADD_OPTIONS_CHECK = v.object({ proposalId: v.optional(idOf('proposal')), title: v.optional(v.string({ max: LIMITS.title })) })
const RENAME_CHECK = v.object({ id: idOf('session'), title: v.string({ max: LIMITS.title }) })
const SET_PROJECT_CHECK = v.object({ id: idOf('session'), projectId: v.nullable(idOf('project')) })
const CORRECT_CHECK = v.object({
  id: idOf('session'),
  startAt: v.optional(EPOCH),
  endAt: v.optional(EPOCH),
  note: v.optional(v.string({ max: 500 })),
})
const RECONCILE_CHECK = v.object({
  id: idOf('session'),
  option: v.literal('end-at-last-activity', 'continue', 'end-at', 'discard-gap'),
  endAt: v.optional(EPOCH),
})
/** session_originals.intervals_json 的形状：都是已关闭的区间。 */
const ORIGINAL_INTERVALS = v.array(v.object({ startAt: v.number({ integer: true }), endAt: v.number({ integer: true }) }))

/** 快速记录自动归属用的会话事实（shared/attribution.ts 的 AttributionInput.session）。 */
export interface AttributionSession {
  id: Id
  status: 'running' | 'paused'
  taskTitle: string
  projectName: string | null
}

export function sessionService(ctx: DomainContext) {
  const { db } = ctx
  // 待核对的原因只影响对话框的说明文字，不进库：每次启动都会把未结束的会话标为 startup，内存里的记录因此总是完整的
  const reasons = new Map<Id, ReconcileInfo['reason']>()
  // 用户在一次回拨的核对里选了「保留已记录的时长」的会话（C35、9.7）：之后运行中超过 60 秒的前跳可能是时钟被调了回来，也要待核对。
  // 只放内存，结束、删除时清掉：进程重启后未结束的会话本来就待核对
  const keptClockBack = new Set<Id>()

  function findOpenCore(): SessionCore | null {
    const row = one(db, `${CORE_SELECT} WHERE open_marker = 1`)
    return row === undefined ? null : sessionCoreFromRow(row)
  }

  function loadCore(id: Id): SessionCore {
    const row = one(db, `${CORE_SELECT} WHERE id = ?`, id)
    if (row === undefined) throw new DaybookError('daybook/not-found', 'session')
    return sessionCoreFromRow(row)
  }

  function loadView(id: Id): SessionView {
    const view = sessionViews(db, 's.id = ?', [id])[0]
    if (view === undefined) throw new DaybookError('daybook/not-found', 'session')
    return view
  }

  function reconcileInfo(view: SessionView, now: number): ReconcileInfo {
    return {
      session: view.session,
      taskTitle: view.taskTitle,
      lastActivityAt: view.session.lastActivityAt,
      gapMs: Math.max(0, now - view.session.lastActivityAt),
      reason: reasons.get(view.session.id) ?? 'startup',
    }
  }

  /** 提交后通知外壳打开核对对话框（再读一次，带上提交后的状态）。 */
  function notifyPending(id: Id): void {
    const notify = ctx.reconcileNeeded
    if (notify === undefined) return
    onCommit(ctx, () => {
      const view = sessionViews(db, 's.id = ?', [id])[0]
      if (view !== undefined && view.session.reconcilePending && view.session.status !== 'ended') notify(reconcileInfo(view, ctx.now()))
    })
  }

  function setPending(core: SessionCore, reason: ReconcileInfo['reason'], also: Also): void {
    exec(db, 'UPDATE work_sessions SET reconcile_pending = 1, updated_at = ? WHERE id = ?', ctx.now(), core.id)
    reasons.set(core.id, reason)
    also('sessions')
    ctx.log.info('session: reconcile pending', { reason })
  }

  /**
   * 这次观察到的时间要不要把会话转为待核对，返回原因，不用时返回 null（9.7、C35）。
   * 心跳、状态变化、保存记录、读材料之前（gate、gateOpenSession）和快速记录的自动归属都用这一处，不各写一份条件。
   * - 回拨：最后活动时间比 at 晚超过 60 秒。系统分不清一次跳变是真实走过还是时钟被拨了，不猜，交给用户；不超过 60 秒按校时处理。
   * - 长空白：距最后活动时间超过 10 分钟。
   * - 用户在回拨的核对里选过「保留已记录的时长」的会话，运行中再出现超过 60 秒的前跳：它可能是时钟被调了回来，
   *   照常计入就把回拨量算成了工作时长。暂停中的前跳本来就不计入，不用问。
   */
  function pendingCause(core: Pick<SessionCore, 'id' | 'status' | 'lastActivityAt'>, at: number): ReconcileInfo['reason'] | null {
    if (clockIsBehind(core.lastActivityAt, at)) return 'clock-back'
    const gap = at - core.lastActivityAt
    if (gap > RECONCILE_GAP_MS) return 'long-gap'
    if (gap > CLOCK_BACK_TOLERANCE_MS && core.status === 'running' && keptClockBack.has(core.id)) return 'long-gap'
    return null
  }

  /**
   * 先比对间隔再刷新（9.7）的共同一步。返回 true 表示会话待核对（原本就是，或这次判定要核对、刚置为待核对），
   * 调用方不能再刷新最后活动时间或改动会话。notify 为 true 时，刚置为待核对会通知外壳。
   */
  function gate(core: SessionCore, at: number, also: Also, notify: boolean): boolean {
    if (core.reconcilePending) return true
    const cause = pendingCause(core, at)
    if (cause === null) return false
    setPending(core, cause, also)
    if (notify) notifyPending(core.id)
    return true
  }

  function refreshActivity(core: SessionCore, at: number): void {
    // 只往后推：不超过容差的回拨按校时处理，不把最后活动时间改小
    if (at > core.lastActivityAt) exec(db, 'UPDATE work_sessions SET last_activity_at = ? WHERE id = ?', at, core.id)
  }

  /** 关闭未结束的区间。MAX 防止系统时钟回拨时写出终点早于起点的区间（违反 CHECK）。 */
  function closeOpenInterval(id: Id, at: number): void {
    exec(db, 'UPDATE session_intervals SET end_at = MAX(start_at, ?) WHERE session_id = ? AND end_at IS NULL', at, id)
  }

  /**
   * 把会话标为结束，清除待核对。只写结束字段，不删不截任何区间，未结束的区间由调用方先关好；activityAt 为 null 时不改最后活动时间。
   * 结束时间不早于任何区间的终点和开始时间：系统时钟回拨后传进来的时间可能早于已记录的区间，
   * 这里截断的话，已经记录的时长被悄悄改短，还不留修正记录（C35：工作 30 分钟、暂停、回拨 20 分钟、继续 5 分钟后结束，原来记成 20 分钟）。
   */
  function finish(core: SessionCore, at: number, activityAt: number | null): void {
    const row = one(db, 'SELECT MAX(end_at) AS last_end FROM session_intervals WHERE session_id = ?', core.id)
    const lastEnd = row === undefined ? null : intOrNull(row, 'last_end')
    exec(db, `UPDATE work_sessions SET status = 'ended', open_marker = NULL, ended_at = ?, reconcile_pending = 0,
      last_activity_at = COALESCE(?, last_activity_at), updated_at = ? WHERE id = ?`,
    Math.max(at, core.startedAt, lastEnd ?? at), activityAt, ctx.now(), core.id)
    reasons.delete(core.id)
    // 跟着事务走：完成任务时结束会话的外层事务回滚的话，会话没结束，这个标记还要留着
    onCommit(ctx, () => {
      keptClockBack.delete(core.id)
    })
  }

  /** 现在结束会话（end、endWithinTask）：未结束的区间关到 now，已关闭的区间不动。 */
  function endNow(core: SessionCore, now: number): void {
    closeOpenInterval(core.id, now)
    finish(core, now, Math.max(now, core.lastActivityAt))
  }

  /**
   * 时钟比最后活动时间早、用户选了「按现在的时间继续」：用户确认现在的时钟是对的，晚于 at 的时长不算。
   * 这是用户在对话框里确认过的；除了手填结束时间截最后一段，这是会话里唯一能截短已关闭区间的路径。
   * 运行中的那段整段晚于 at 时被删掉，从 at 开一段；开始时间跟着不晚于 at，否则之后结束得比开始还早。
   */
  function cutToNow(core: SessionCore, at: number): void {
    exec(db, 'DELETE FROM session_intervals WHERE session_id = ? AND start_at > ?', core.id, at)
    exec(db, 'UPDATE session_intervals SET end_at = ? WHERE session_id = ? AND end_at > ?', at, core.id, at)
    const open = one(db, 'SELECT 1 AS found FROM session_intervals WHERE session_id = ? AND end_at IS NULL LIMIT 1', core.id)
    if (core.status === 'running' && open === undefined) {
      exec(db, 'INSERT INTO session_intervals (session_id, start_at, end_at) VALUES (?, ?, NULL)', core.id, at)
    }
    exec(db, 'UPDATE work_sessions SET reconcile_pending = 0, started_at = MIN(started_at, ?), last_activity_at = ?, updated_at = ? WHERE id = ?',
      at, at, at, core.id)
  }

  /** 最后一段：未结束的那段，都关闭时是开始得最晚的（时钟回拨过的会话区间会重叠，不能只看开始时间）。 */
  function lastInterval(core: SessionCore): { id: number; startAt: number } | null {
    const row = one(db, `SELECT id, start_at FROM session_intervals WHERE session_id = ?
      ORDER BY end_at IS NULL DESC, start_at DESC, id DESC LIMIT 1`, core.id)
    return row === undefined ? null : { id: int(row, 'id'), startAt: int(row, 'start_at') }
  }

  // ───────────────────────────── 查询 ─────────────────────────────

  function current(params?: Record<string, never>): CurrentSession | null {
    ensureEmpty(params)
    const view = sessionViews(db, 's.open_marker = 1', [])[0]
    return view === undefined ? null : { session: view.session, taskTitle: view.taskTitle, projectName: view.projectName }
  }

  /** 专注统计读当前会话时也按心跳的规则截住待核对的区间。此处只读，界面仍走原有的会话核对流程。 */
  function openFocusTiming(at: number): { id: Id; intervalEnd: number | null; reconcilePending: boolean } | null {
    const core = findOpenCore()
    if (core === null) return null
    const reconcilePending = core.reconcilePending || pendingCause(core, at) !== null
    return { id: core.id, intervalEnd: core.status === 'running' ? (reconcilePending ? core.lastActivityAt : at) : null, reconcilePending }
  }

  /**
   * 快速记录的自动归属只认运行中的会话；待核对的会话按暂停处理（9.6、9.7）。
   * - 待核对也按时间戳判断（N-09 不依赖休眠事件）：唤醒或回拨后第一次心跳之前（最多 30 秒）库里还没置标记，
   *   但按时间戳已经该核对（pendingCause），同样按暂停处理，免得这时的第一条记录挂到之前的任务上（R-02）。这里只读，不置标记，
   *   标记由下一次心跳或保存记录时的比对来置。
   * - 会话的任务或项目已归档时不作为自动归属：保存时这个目标会被判为失效（entries 的 resolveTarget），不该当默认值显示。
   */
  function attributionSession(): AttributionSession | null {
    const open = current()
    if (open === null || open.session.status === 'ended') return null
    if (open.session.taskId !== null) {
      const owner = taskArchiveState(db, open.session.taskId)
      if (owner === null || isTaskArchived(owner)) return null
    }
    if (open.session.projectId !== undefined && !isProjectActive(open.session.projectId)) return null
    const stale = pendingCause(open.session, ctx.now()) !== null
    return {
      id: open.session.id,
      status: open.session.reconcilePending || stale ? 'paused' : open.session.status,
      taskTitle: open.taskTitle ?? open.session.focusTitle ?? '',
      projectName: open.projectName,
    }
  }

  function detail(params: { id: Id }): SessionDetail {
    ensure(ID_CHECK, params)
    const view = loadView(params.id)
    return {
      session: view.session,
      taskTitle: view.taskTitle,
      projectName: view.projectName,
      entries: entryViews(db, 'e.session_id = ?', [view.session.id]),
    }
  }

  /**
   * 关联到这些时间块（session.blockId）的会话：「今天」日程每行要的「关联的专注」只需要它，
   * 不必为每个块读一整份任务详情（那份还带出全部记录、对话和复盘快照）。一次查询，不随块数增加。
   */
  function forBlocks(params: { blockIds: Id[] }): WorkSession[] {
    ensure(BLOCKS_CHECK, params)
    if (params.blockIds.length === 0) return []
    return sessionViews(db, `s.block_id IN (${params.blockIds.map(() => '?').join(', ')})`, params.blockIds).map(view => view.session)
  }

  function range(params: { from: number; to: number }): CalendarFocusInterval[] {
    ensure(RANGE_CHECK, params)
    if (params.to <= params.from) throw new DaybookError('daybook/invalid-params', 'to')
    const now = ctx.now()
    const rows = many(db, `SELECT i.id AS interval_id, s.id AS session_id, s.task_id, s.focus_title, t.title AS task_title,
        p.name AS project_name, p.color AS project_color, i.start_at, i.end_at, s.reconcile_pending, s.last_activity_at, s.proposal_id
      FROM session_intervals i JOIN work_sessions s ON s.id = i.session_id
      LEFT JOIN tasks t ON t.id = s.task_id LEFT JOIN projects p ON p.id = COALESCE(t.project_id, s.project_id)
      WHERE i.start_at < ? AND ((i.end_at > ? AND i.end_at > i.start_at) OR (i.end_at IS NULL AND s.status = 'running'))
      ORDER BY i.start_at, i.id`, params.to, params.from)
    const intervals: CalendarFocusInterval[] = []
    for (const row of rows) {
      const sessionId = str(row, 'session_id')
      const startAt = int(row, 'start_at')
      let endAt = intOrNull(row, 'end_at')
      if (endAt === null) {
        const lastActivityAt = int(row, 'last_activity_at')
        // 唤醒或回拨后，数据库的待核对标记可能还没由心跳写入。这里也只显示已有的工作时间。
        if (int(row, 'reconcile_pending') !== 0 || pendingCause({ id: sessionId, status: 'running', lastActivityAt }, now) !== null) {
          endAt = lastActivityAt
          if (endAt <= startAt || endAt <= params.from) continue
        } else if (now < params.from || now < startAt) {
          continue
        }
      }
      const focusTitle = strOrNull(row, 'focus_title')
      const proposalId = strOrNull(row, 'proposal_id')
      const projectName = strOrNull(row, 'project_name')
      intervals.push({
        intervalId: int(row, 'interval_id'),
        sessionId,
        taskId: strOrNull(row, 'task_id'),
        taskTitle: strOrNull(row, 'task_title'),
        ...(focusTitle === null ? {} : { focusTitle }),
        ...(projectName === null ? {} : { projectName }),
        projectColor: intOrNull(row, 'project_color'),
        startAt,
        endAt,
        ...(proposalId === null ? {} : { proposalId }),
      })
    }
    return intervals
  }

  function pendingReconcile(params?: Record<string, never>): ReconcileInfo | null {
    ensureEmpty(params)
    const view = sessionViews(db, 's.open_marker = 1 AND s.reconcile_pending = 1', [])[0]
    return view === undefined ? null : reconcileInfo(view, ctx.now())
  }

  /** 某个任务的未结束会话（同一时间最多一个）。 */
  function openSessionOfTask(taskId: Id): SessionCore | null {
    const open = findOpenCore()
    return open !== null && open.taskId === taskId ? open : null
  }

  // ───────────────────────────── 计时 ─────────────────────────────

  /** 常用事项的标题（会话里存一份，事项删了标题还在）；没给事项时为 null。start 和 add 共用。 */
  function focusTitleOf(focusItemId: Id | undefined): string | null {
    if (focusItemId === undefined) return null
    const item = one(db, 'SELECT title FROM focus_items WHERE id = ?', focusItemId)
    if (item === undefined) throw new DaybookError('daybook/not-found', 'focusItem')
    return str(item, 'title')
  }

  /** 会话要挂的任务必须存在，任务和所在项目都没归档。start 和 add 共用。 */
  function ensureTaskOpen(taskId: Id | undefined): void {
    if (taskId === undefined) return
    const state = taskArchiveState(db, taskId)
    if (state === null) throw new DaybookError('daybook/not-found', 'task')
    const archived = archivedError(state)
    if (archived !== null) throw archived
  }

  function start(params: { taskId?: Id; blockId?: Id; focusItemId?: Id }): WorkSession {
    ensure(START_CHECK, params)
    const { taskId, blockId, focusItemId } = params
    if (taskId === undefined && blockId !== undefined) throw new DaybookError('daybook/invalid-params', 'blockId')
    if (taskId !== undefined && focusItemId !== undefined) throw new DaybookError('daybook/invalid-params', 'focusItemId')
    return write(ctx, ['sessions', 'tasks'], () => {
      const focusTitle = focusTitleOf(focusItemId)
      const open = findOpenCore()
      // 不允许悄悄并行累计：先让用户处理当前会话（R-01）
      if (open !== null) throw new DaybookError('daybook/session/already-open', open.id)
      ensureTaskOpen(taskId)
      if (blockId !== undefined) {
        // 从计划块上开始的会话关联该块；块必须属于这个任务
        const block = one(db, 'SELECT task_id FROM time_blocks WHERE id = ?', blockId)
        if (block === undefined) throw new DaybookError('daybook/not-found', 'block')
        if (strOrNull(block, 'task_id') !== taskId) throw new DaybookError('daybook/invalid-params', 'blockId')
      }
      const now = ctx.now()
      const id = newId('session')
      exec(db, `INSERT INTO work_sessions (id, task_id, block_id, focus_title, status, open_marker, reconcile_pending, started_at, ended_at,
        last_activity_at, tz, pause_count, created_at, updated_at) VALUES (?, ?, ?, ?, 'running', 1, 0, ?, NULL, ?, ?, 0, ?, ?)`,
      id, taskId ?? null, blockId ?? null, focusTitle, now, now, ctx.tz(), now, now)
      exec(db, 'INSERT INTO session_intervals (session_id, start_at, end_at) VALUES (?, ?, NULL)', id, now)
      return loadView(id).session
    })
  }

  /**
   * 事后补记一段专注（用户真的做了、但没开计时）：一个已结束的会话加一个已关闭的区间，之后和计时的会话没有区别。
   * - 任务和常用事项二选一，都不给就是独立专注；任务和项目的归档检查、常用事项标题的复制都和 start 一致。
   * - 不查别的会话：计时中也可以补记，补记的时间和那个会话重叠也不拦（同 correct，重叠的统计口径由使用方处理）。
   * - 一段最长 MAX_ADDED_SESSION_MS（24 小时），超过报 daybook/session/invalid-range，和开始不早于结束、结束晚于现在同一个错误码。
   * - 不关联计划块，不改任务状态（红线 2）；最后活动时间等于结束时间，没有待核对的问题。
   * - options 只给主进程内部用（V0.1.4 外部 Agent 的补记专注建议确认时，proposals.ts）：proposalId 写进 proposal_id，
   *   界面据此标出 AI 补记；title 是独立专注的名字（Agent 不经常用事项，直接给名字），和 focusItemId、taskId 都互斥。
   *   渲染进程的方法表只传 params，拿不到这两项。
   */
  function add(
    params: { taskId?: Id; focusItemId?: Id; startAt: number; endAt: number },
    options: { proposalId?: Id; title?: string } = {},
  ): WorkSession {
    ensure(ADD_CHECK, params)
    ensure(ADD_OPTIONS_CHECK, options)
    const { taskId, focusItemId, startAt, endAt } = params
    if (taskId !== undefined && focusItemId !== undefined) throw new DaybookError('daybook/invalid-params', 'focusItemId')
    if (options.title !== undefined && (taskId !== undefined || focusItemId !== undefined)) throw new DaybookError('daybook/invalid-params', 'title')
    return write(ctx, ['sessions', 'tasks'], () => {
      const now = ctx.now()
      if (startAt >= endAt || endAt > now || endAt - startAt > MAX_ADDED_SESSION_MS) throw new DaybookError('daybook/session/invalid-range')
      // 空名字按没有名字存（focus_title 的 CHECK 要求 1–200 字），同 rename
      const focusTitle = options.title === undefined ? focusTitleOf(focusItemId) : dropNul(options.title).trim() || null
      ensureTaskOpen(taskId)
      const id = newId('session')
      exec(db, `INSERT INTO work_sessions (id, task_id, block_id, focus_title, status, open_marker, reconcile_pending, started_at, ended_at,
        last_activity_at, tz, pause_count, created_at, updated_at, proposal_id) VALUES (?, ?, NULL, ?, 'ended', NULL, 0, ?, ?, ?, ?, 0, ?, ?, ?)`,
      id, taskId ?? null, focusTitle, startAt, endAt, endAt, ctx.tz(), now, now, options.proposalId ?? null)
      exec(db, 'INSERT INTO session_intervals (session_id, start_at, end_at) VALUES (?, ?, ?)', id, startAt, endAt)
      return loadView(id).session
    })
  }

  /**
   * [startAt, endAt) 和已有会话的某段区间重叠（未结束的区间算到现在）。只读，给外部 Agent 的补记专注建议用（proposals.ts）：
   * 和已有会话重叠的补记留在待确认，由用户决定（审查 #28）。add 自己不查：用户在界面上补记时重叠也不拦（见 add 的说明）。
   */
  function overlapsExisting(startAt: number, endAt: number): boolean {
    return one(db, 'SELECT 1 AS hit FROM session_intervals WHERE start_at < ? AND COALESCE(end_at, ?) > ? LIMIT 1', endAt, ctx.now(), startAt) !== undefined
  }

  /**
   * pause / resume / end 的共同外壳：会话已结束时报 not-open。
   * 待核对（原本就是，或这次检测到长空白、时钟回拨）时不改会话，报 daybook/session/reconcile-pending，并通知外壳打开核对对话框；
   * 不能原样返回会话当作成功，否则界面会以为已经结束或暂停了（例如结束后弹出「记一条」）。
   * 这次新置的待核对标记必须留下：事务里抛错会把它一起回滚，所以事务里只返回 null，提交之后再抛。
   * 只给最外层调用用：嵌套在别的事务里时，提交后的这个错误会让外层把标记一起回滚。
   */
  function transition(id: Id, apply: (core: SessionCore, now: number) => void): WorkSession {
    const result = write(ctx, [], (also) => {
      const core = loadCore(id)
      if (core.status === 'ended') throw new DaybookError('daybook/session/not-open')
      const now = ctx.now()
      const wasPending = core.reconcilePending
      if (gate(core, now, also, true)) {
        if (wasPending) notifyPending(core.id)
        return null
      }
      apply(core, now)
      also('sessions')
      also('tasks')
      return loadView(core.id).session
    })
    if (result === null) throw new DaybookError('daybook/session/reconcile-pending')
    return result
  }

  function pause(params: { id: Id }): WorkSession {
    ensure(ID_CHECK, params)
    return transition(params.id, (core, now) => {
      if (core.status === 'paused') {
        refreshActivity(core, now)
        return
      }
      closeOpenInterval(core.id, now)
      exec(db, `UPDATE work_sessions SET status = 'paused', pause_count = pause_count + 1, last_activity_at = MAX(last_activity_at, ?),
        updated_at = ? WHERE id = ?`, now, now, core.id)
    })
  }

  function resume(params: { id: Id }): WorkSession {
    ensure(ID_CHECK, params)
    return transition(params.id, (core, now) => {
      if (core.status === 'running') {
        refreshActivity(core, now)
        return
      }
      exec(db, 'INSERT INTO session_intervals (session_id, start_at, end_at) VALUES (?, ?, NULL)', core.id, now)
      exec(db, "UPDATE work_sessions SET status = 'running', last_activity_at = MAX(last_activity_at, ?), updated_at = ? WHERE id = ?",
        now, now, core.id)
    })
  }

  /** 结束只保存实际记录：不碰任务，不要求总结（R-01、AT-04）。 */
  function end(params: { id: Id }): WorkSession {
    ensure(ID_CHECK, params)
    return transition(params.id, (core, now) => {
      endNow(core, now)
    })
  }

  /** 完成任务时选了「结束会话后完成」（T-02、D40）：在调用方的事务里结束它。调用方先确认会话不是待核对。 */
  function endWithinTask(core: SessionCore): void {
    endNow(core, ctx.now())
  }

  /**
   * 单独一个事务做「先比对间隔」：返回 true 表示未结束的会话待核对（刚置为的那一次已提交，并通知了外壳）。
   * 给需要先确认会话可以改动、否则整体拒绝（daybook/session/reconcile-pending）的写入用（例如完成任务时结束会话），
   * 也给读材料之前用（materials.build、工具的可读集合）：醒来后第一次心跳之前读到的时长不能带着休眠。
   * 读材料每次都走这里，所以没有要改的时候不开写事务。
   */
  function gateOpenSession(): boolean {
    const open = findOpenCore()
    if (open === null) return false
    if (open.reconcilePending) return true
    const now = ctx.now()
    if (pendingCause(open, now) === null) return false
    return write(ctx, [], also => gate(open, now, also, true))
  }

  // ───────────────────────────── 心跳与核对 ─────────────────────────────

  /**
   * 心跳（会话运行或暂停期间每 30 秒）。先比对间隔再刷新：不用核对就把最后活动时间刷新为 now；
   * 长空白或时钟回拨就置为待核对、不刷新，并返回核对信息（只在这次转为待核对时返回，之后返回 null）。
   * 返回值就是通知，这条路径不再调用 ctx.reconcileNeeded。
   */
  function heartbeat(now?: number): ReconcileInfo | null {
    const at = now ?? ctx.now()
    return write(ctx, [], (also) => {
      const open = findOpenCore()
      if (open === null || open.reconcilePending) return null
      if (gate(open, at, also, false)) return reconcileInfo(loadView(open.id), at)
      refreshActivity(open, at)
      return null
    })
  }

  /** 保存记录也算一次活动（R-01「最后一次活动时间」），同样先比对间隔：在调用方的事务里执行。 */
  function touchActivity(at: number, also: Also): void {
    const open = findOpenCore()
    if (open === null) return
    if (gate(open, at, also, true)) return
    refreshActivity(open, at)
  }

  /** 启动时发现未结束的会话（崩溃、强制退出、选了「保持会话」）一律置为待核对（9.7）。返回核对信息，不调用 reconcileNeeded。 */
  function markOpenSessionsPendingOnStartup(): ReconcileInfo | null {
    return write(ctx, ['sessions'], () => {
      const open = findOpenCore()
      if (open === null) return null
      exec(db, "UPDATE work_sessions SET reconcile_pending = 1, updated_at = ? WHERE status != 'ended' AND reconcile_pending = 0", ctx.now())
      reasons.set(open.id, 'startup')
      ctx.log.info('session: reconcile pending', { reason: 'startup' })
      return reconcileInfo(loadView(open.id), ctx.now())
    })
  }

  /**
   * 退出时选了「保持会话，下次启动时核对」（5.7）：退出时刻记为最后活动时间（同样先比对间隔，长空白不算进来），并置为待核对。
   * 返回是否有会话被保留。
   */
  function markPendingOnQuit(now?: number): boolean {
    const at = now ?? ctx.now()
    return write(ctx, ['sessions'], (also) => {
      const open = findOpenCore()
      if (open === null) return false
      if (!gate(open, at, also, false)) {
        refreshActivity(open, at)
        setPending(open, 'startup', also)
      }
      reasons.set(open.id, 'startup')
      return true
    })
  }

  function reconcile(params: { id: Id; option: ReconcileOption; endAt?: number }): WorkSession {
    ensure(RECONCILE_CHECK, params)
    return write(ctx, ['sessions', 'tasks'], () => {
      const core = loadCore(params.id)
      if (core.status === 'ended') throw new DaybookError('daybook/session/not-open')
      // 已经核对过（例如对话框里连点两次）：不再改动
      if (!core.reconcilePending) return loadView(core.id).session
      const now = ctx.now()
      const last = core.lastActivityAt
      // 按这一刻的时钟判定回拨，不看 reason：待核对期间时钟可能已经调回来了，重启前的回拨也只能这样认出来（C35）
      const behind = clockIsBehind(last, now)
      let recorded: string = encodeReconcileRecord(params.option)
      switch (params.option) {
        case 'end-at-last-activity':
          // 空白由用户决定，不算到 now：未结束的区间关到最后活动时间，已关闭的区间不动
          closeOpenInterval(core.id, last)
          finish(core, last, null)
          break
        case 'continue':
          if (behind) {
            cutToNow(core, now)
          } else {
            // 空白算入：未结束的区间照常延续，从现在起恢复刷新最后活动时间
            exec(db, 'UPDATE work_sessions SET reconcile_pending = 0, last_activity_at = MAX(last_activity_at, ?), updated_at = ? WHERE id = ?',
              now, now, core.id)
          }
          break
        case 'end-at': {
          // 手动填写的结束时间介于最后一段的开始和现在之间（9.7）。只截断最后一段：
          // 时钟回拨过的会话里，更早的区间可能跨过这个时间，它们已经记下的时长不能跟着被改短
          const endAt = params.endAt
          const tail = lastInterval(core)
          if (endAt === undefined || endAt < (tail?.startAt ?? core.startedAt) || endAt > now) throw new DaybookError('daybook/session/invalid-correction')
          if (tail !== null) exec(db, 'UPDATE session_intervals SET end_at = ? WHERE id = ? AND (end_at IS NULL OR end_at > ?)', endAt, tail.id, endAt)
          finish(core, endAt, null)
          recorded = encodeReconcileRecord('end-at', endAt)
          break
        }
        case 'discard-gap': {
          // 当前区间在最后活动时间截止，从现在开新区间；暂停中的会话没有在走的区间，空白本来就不计。
          // 回拨时这个选项是「保留已记录的时长，从现在接着算」：新区间和最后活动时间都落到现在的时钟上，
          // 留在最后活动时间的话，到时钟追上它之前做的事都记不进来
          const resumeAt = behind ? now : Math.max(now, last)
          if (core.status === 'running') {
            closeOpenInterval(core.id, last)
            exec(db, 'INSERT INTO session_intervals (session_id, start_at, end_at) VALUES (?, ?, NULL)', core.id, resumeAt)
          }
          exec(db, 'UPDATE work_sessions SET reconcile_pending = 0, last_activity_at = ?, updated_at = ? WHERE id = ?', resumeAt, now, core.id)
          if (behind) {
            onCommit(ctx, () => {
              keptClockBack.add(core.id)
            })
          }
          break
        }
      }
      // 每次核对留一条记录：原值是当时的最后活动时间，新值是所选的选项
      exec(db, `INSERT INTO session_corrections (session_id, kind, old_value, new_value, corrected_at, note)
        VALUES (?, 'reconcile', ?, ?, ?, '')`, core.id, String(last), recorded, now)
      reasons.delete(core.id)
      return loadView(core.id).session
    })
  }

  // ───────────────────────────── 修正与删除 ─────────────────────────────

  /**
   * 会话第一次修正之前的起止和区间：已有就读出来，没有就按修正前的值写入（只写这一次，之后不再改）。
   * 修正只会裁剪或延长区间，裁掉的暂停和运行段从当前区间里找不回来；只看当前区间时，把结束改短再改回，
   * 暂停会被算成工作时长，或者末段丢失（审查 S3-data-2）。
   * 结构版本 1 时修正过的会话没有这一行：更早的原值已经没有了，以当前区间作基线。
   */
  function sessionOriginal(id: Id, startedAt: number, endedAt: number, intervals: WorkSession['intervals']): SessionOriginal {
    const row = one(db, 'SELECT started_at, ended_at, intervals_json FROM session_originals WHERE session_id = ?', id)
    if (row !== undefined) {
      return { startedAt: int(row, 'started_at'), endedAt: int(row, 'ended_at'), intervals: parseOriginalIntervals(str(row, 'intervals_json')) }
    }
    // 已结束的会话不该有未关闭的区间；恢复来的数据里万一有，按 adjustIntervals 的规则算到结束时间
    const closed = intervals.map(iv => ({ startAt: iv.startAt, endAt: Math.max(iv.startAt, iv.endAt ?? endedAt) }))
    exec(db, 'INSERT INTO session_originals (session_id, started_at, ended_at, intervals_json) VALUES (?, ?, ?, ?)',
      id, startedAt, endedAt, JSON.stringify(closed))
    return { startedAt, endedAt, intervals: closed }
  }

  /**
   * 事后修正已结束会话的起止（R-01）：保留标记和原值。区间总是从第一次修正之前的原始区间算，裁剪到新的起止之间；
   * 起点提前时首段从新起点开始，终点推后时末段延到新终点；原区间全被裁掉时用整段代替。
   */
  function correct(params: { id: Id; startAt?: number; endAt?: number; note?: string }): WorkSession {
    ensure(CORRECT_CHECK, params)
    return write(ctx, ['sessions', 'tasks'], () => {
      const view = loadView(params.id)
      const session = view.session
      if (session.status !== 'ended' || session.endedAt === null) throw new DaybookError('daybook/session/not-ended')
      const now = ctx.now()
      const newStart = params.startAt ?? session.startedAt
      const newEnd = params.endAt ?? session.endedAt
      // 结束时间没改时不和 now 比：时钟回拨后结束的会话，结束时间可能晚于 now，这时要能只改开始时间
      if (newStart >= newEnd || (newEnd !== session.endedAt && newEnd > now)) throw new DaybookError('daybook/session/invalid-correction')
      if (newStart === session.startedAt && newEnd === session.endedAt) return session
      const original = sessionOriginal(session.id, session.startedAt, session.endedAt, session.intervals)
      const intervals = adjustIntervals(original.intervals, original.startedAt, original.endedAt, newStart, newEnd)
      exec(db, 'DELETE FROM session_intervals WHERE session_id = ?', session.id)
      for (const iv of intervals) exec(db, 'INSERT INTO session_intervals (session_id, start_at, end_at) VALUES (?, ?, ?)', session.id, iv.startAt, iv.endAt)
      exec(db, 'UPDATE work_sessions SET started_at = ?, ended_at = ?, updated_at = ? WHERE id = ?', newStart, newEnd, now, session.id)
      const note = dropNul(params.note ?? '')
      const insert = 'INSERT INTO session_corrections (session_id, kind, old_value, new_value, corrected_at, note) VALUES (?, ?, ?, ?, ?, ?)'
      if (newStart !== session.startedAt) exec(db, insert, session.id, 'start', String(session.startedAt), String(newStart), now, note)
      if (newEnd !== session.endedAt) exec(db, insert, session.id, 'end', String(session.endedAt), String(newEnd), now, note)
      return loadView(session.id).session
    })
  }

  /** 修改独立专注的标题。此操作不刷新最后活动时间，以免改写待核对的区间。 */
  function rename(params: { id: Id; title: string }): WorkSession {
    ensure(RENAME_CHECK, params)
    const title = dropNul(params.title).trim() || null
    return write(ctx, [], (also) => {
      const core = loadCore(params.id)
      if (core.taskId !== null || core.blockId !== null) throw new DaybookError('daybook/invalid-params', 'title')
      if (title !== core.focusTitle) {
        exec(db, 'UPDATE work_sessions SET focus_title = ?, updated_at = ? WHERE id = ?', title, ctx.now(), core.id)
        also('sessions')
      }
      return loadView(core.id).session
    })
  }

  /** 项目存在且未归档。不存在时报 not-found（同任务、日常块挂项目的规则）。 */
  function isProjectActive(projectId: Id): boolean {
    const row = one(db, 'SELECT archived_at FROM projects WHERE id = ?', projectId)
    if (row === undefined) throw new DaybookError('daybook/not-found', 'project')
    return intOrNull(row, 'archived_at') === null
  }

  /**
   * 独立专注归到一个项目，null 为清空；挂了任务的会话跟着任务的项目走，不能单独改。
   * 会话里的记录一起归过去（清空时回到收件箱），和删除任务时移动记录一样不改记录的更新时间。
   * 不刷新最后活动时间，理由同 rename。
   */
  function setProject(params: { id: Id; projectId: Id | null }): WorkSession {
    ensure(SET_PROJECT_CHECK, params)
    const { projectId } = params
    return write(ctx, [], (also) => {
      const core = loadCore(params.id)
      if (core.taskId !== null || core.blockId !== null) throw new DaybookError('daybook/invalid-params', 'projectId')
      if (projectId !== core.projectId) {
        if (projectId !== null && !isProjectActive(projectId)) throw new DaybookError('daybook/project/archived')
        exec(db, 'UPDATE work_sessions SET project_id = ?, updated_at = ? WHERE id = ?', projectId, ctx.now(), core.id)
        also('sessions')
        if (exec(db, 'UPDATE entries SET project_id = ? WHERE session_id = ?', projectId, core.id).changes > 0) also('entries')
      }
      return loadView(core.id).session
    })
  }

  /** 删除会话：区间与修正记录随之删除；会话里的记录保留并改为直接关联任务（T-05），独立专注的留在它的项目或收件箱。 */
  function remove(params: { id: Id }): Record<string, never> {
    ensure(ID_CHECK, params)
    return write(ctx, ['sessions', 'tasks', 'entries'], () => {
      const core = loadCore(params.id)
      // 记录的 task_id、project_id 在写入时就已推导好，这里只解除会话关联（不改记录的正文和更新时间）
      exec(db, 'UPDATE entries SET session_id = NULL WHERE session_id = ?', core.id)
      exec(db, 'DELETE FROM work_sessions WHERE id = ?', core.id)
      reasons.delete(core.id)
      onCommit(ctx, () => {
        keptClockBack.delete(core.id)
      })
      return {}
    })
  }

  /**
   * 删除任务时删掉它的全部会话（任务的 remove 在自己的事务里调用，已确认没有未结束的会话）：
   * 区间、修正、原始起止随外键删除；会话里的记录只解除会话关联，正文和更新时间不改（同 remove）。
   */
  function removeAllOfTask(taskId: Id): number {
    const ids = many(db, 'SELECT id FROM work_sessions WHERE task_id = ?', taskId).map(row => str(row, 'id'))
    if (ids.length === 0) return 0
    exec(db, 'UPDATE entries SET session_id = NULL WHERE session_id IN (SELECT id FROM work_sessions WHERE task_id = ?)', taskId)
    exec(db, 'DELETE FROM work_sessions WHERE task_id = ?', taskId)
    for (const id of ids) reasons.delete(id)
    onCommit(ctx, () => {
      for (const id of ids) keptClockBack.delete(id)
    })
    return ids.length
  }

  return {
    current,
    range,
    forBlocks,
    detail,
    start,
    pause,
    resume,
    end,
    rename,
    setProject,
    correct,
    add,
    overlapsExisting,
    remove,
    pendingReconcile,
    reconcile,
    heartbeat,
    markOpenSessionsPendingOnStartup,
    markPendingOnQuit,
    attributionSession,
    openFocusTiming,
    /** 以下供其他服务在自己的事务里调用 */
    openSessionOfTask,
    removeAllOfTask,
    endWithinTask,
    gateOpenSession,
    touchActivity,
  }
}

export type SessionService = ReturnType<typeof sessionService>

interface Interval {
  startAt: number
  endAt: number
}

/** 会话第一次修正之前的起止和区间（session_originals）。 */
interface SessionOriginal {
  startedAt: number
  endedAt: number
  intervals: Interval[]
}

/** 这一列只由修正和恢复写入（恢复时校验过形状）。读不出来说明数据坏了：报 internal，不拿错的基线去改区间。 */
function parseOriginalIntervals(json: string): Interval[] {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    throw new DaybookError('daybook/internal', 'json session_originals.intervals_json')
  }
  if (validate(ORIGINAL_INTERVALS, value) !== null) throw new DaybookError('daybook/internal', 'session_originals.intervals_json')
  return value as Interval[]
}

/**
 * 修正起止时的区间调整（纯函数，单独导出给单测）。输入是已结束会话的区间（都已关闭）。
 * - 起点提前：原来一开始就在计时（有区间覆盖原起点），这段跟着提前；
 * - 终点推后：原来结束时还在计时（有区间走到原终点），这段跟着推后；结束时是暂停的，只改结束时间，不把暂停算进时长；
 * - 起点挪后、终点提前时才裁剪，只裁改动的那一端；全部被裁掉时（新起止和原区间不相交）用整段代替。
 * 坑：系统时钟回拨过的会话区间会重叠，还可能早于开始时间（C35）。所以这里按区间覆盖的时刻找要延长的那段，不看它在列表里的位置；
 * 没收紧的那一端也不裁，否则只改结束时间，回拨前后的另一段就被整段丢掉，改回原值也还原不了。
 */
export function adjustIntervals(
  intervals: ReadonlyArray<{ startAt: number; endAt: number | null }>,
  oldStart: number,
  oldEnd: number,
  newStart: number,
  newEnd: number,
): Interval[] {
  const list = intervals.map(iv => ({ startAt: iv.startAt, endAt: iv.endAt ?? oldEnd }))
  if (newStart < oldStart) {
    const head = list.find(iv => iv.startAt <= oldStart && iv.endAt >= oldStart)
    if (head !== undefined) head.startAt = newStart
  }
  if (newEnd > oldEnd) {
    const tail = list.reduce<Interval | undefined>((best, iv) => (best === undefined || iv.endAt >= best.endAt ? iv : best), undefined)
    if (tail !== undefined && tail.endAt >= oldEnd) tail.endAt = newEnd
  }
  const clipped: Interval[] = []
  for (const iv of list) {
    const s = newStart > oldStart ? Math.max(iv.startAt, newStart) : iv.startAt
    const e = newEnd < oldEnd ? Math.min(iv.endAt, newEnd) : iv.endAt
    if (e > s) clipped.push({ startAt: s, endAt: e })
  }
  return clipped.length === 0 ? [{ startAt: newStart, endAt: newEnd }] : clipped
}
