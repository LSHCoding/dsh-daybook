// 工作会话（需求 R-01；design-spec 7.3、9.7）。
// - 同一时间最多一个未结束会话：open_marker 唯一约束 + start 在事务里先查。
// - 时长 = 各运行区间之和（shared/time-rules.ts 的 sessionDurationMs），暂停不计。
// - 结束会话不碰任务；修正只对已结束的会话，保留原值（session_corrections）。
// - 待核对（9.7）：心跳、状态变化、保存记录都「先比对间隔再刷新」——距最后活动时间超过 10 分钟就置为待核对、不刷新；
//   待核对期间不刷新最后活动时间，状态变化请求不改数据、报 daybook/session/reconcile-pending，
//   直到用户在核对对话框里选一个选项。

import { DaybookError } from '../../../shared/errors.ts'
import type { CurrentSession, DataKind, Id, ReconcileInfo, ReconcileOption, WorkSession } from '../../../shared/types.ts'
import type { SessionDetail } from '../../../shared/app-api.ts'
import { v } from '../../../shared/validate.ts'
import { newId } from '../store/ids.ts'
import { onCommit, write, type DomainContext } from './context.ts'
import { entryViews, sessionViews, type SessionView } from './loaders.ts'
import { dropNul, ensure, ensureEmpty, EPOCH, idOf } from './params.ts'
import { SESSION_COLUMNS, sessionCoreFromRow, type SessionCore } from './rows.ts'
import { exec, int, intOrNull, one, strOrNull } from './sql.ts'

/** 心跳间隔之外多久没有活动就不能确认（9.7）：超过它置为待核对。 */
export const RECONCILE_GAP_MS = 10 * 60_000

type Also = (kind: DataKind) => void

const CORE_SELECT = `SELECT ${SESSION_COLUMNS.join(', ')} FROM work_sessions`

const ID_CHECK = v.object({ id: idOf('session') })
const START_CHECK = v.object({ taskId: idOf('task'), blockId: v.optional(idOf('block')) })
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
   * 先比对间隔再刷新（9.7）的共同一步。返回 true 表示会话待核对（原本就是，或这次检测到长空白刚置为待核对），
   * 调用方不能再刷新最后活动时间或改动会话。notify 为 true 时，刚置为待核对会通知外壳。
   */
  function gate(core: SessionCore, at: number, also: Also, notify: boolean): boolean {
    if (core.reconcilePending) return true
    if (at - core.lastActivityAt > RECONCILE_GAP_MS) {
      setPending(core, 'long-gap', also)
      if (notify) notifyPending(core.id)
      return true
    }
    return false
  }

  function refreshActivity(core: SessionCore, at: number): void {
    // 只往后推；系统时钟回拨时不把最后活动时间改小
    if (at > core.lastActivityAt) exec(db, 'UPDATE work_sessions SET last_activity_at = ? WHERE id = ?', at, core.id)
  }

  /** 关闭未结束的区间。MAX 防止系统时钟回拨时写出终点早于起点的区间（违反 CHECK）。 */
  function closeOpenInterval(id: Id, at: number): void {
    exec(db, 'UPDATE session_intervals SET end_at = MAX(start_at, ?) WHERE session_id = ? AND end_at IS NULL', at, id)
  }

  /** 在 at 结束会话：区间截断到 at（之后才开始的删除），清除待核对。activityAt 为 null 时不改最后活动时间。 */
  function finish(core: SessionCore, at: number, activityAt: number | null): void {
    exec(db, 'DELETE FROM session_intervals WHERE session_id = ? AND start_at > ?', core.id, at)
    exec(db, 'UPDATE session_intervals SET end_at = ? WHERE session_id = ? AND (end_at IS NULL OR end_at > ?)', at, core.id, at)
    exec(db, `UPDATE work_sessions SET status = 'ended', open_marker = NULL, ended_at = ?, reconcile_pending = 0,
      last_activity_at = COALESCE(?, last_activity_at), updated_at = ? WHERE id = ?`, at, activityAt, ctx.now(), core.id)
    reasons.delete(core.id)
  }

  function lastIntervalStart(core: SessionCore): number {
    const row = one(db, 'SELECT start_at FROM session_intervals WHERE session_id = ? ORDER BY start_at DESC, id DESC LIMIT 1', core.id)
    return row === undefined ? core.startedAt : int(row, 'start_at')
  }

  // ───────────────────────────── 查询 ─────────────────────────────

  function current(params?: Record<string, never>): CurrentSession | null {
    ensureEmpty(params)
    const view = sessionViews(db, 's.open_marker = 1', [])[0]
    return view === undefined ? null : { session: view.session, taskTitle: view.taskTitle, projectName: view.projectName }
  }

  /**
   * 快速记录的自动归属只认运行中的会话；待核对的会话按暂停处理（9.6、9.7）。
   * - 待核对也按时间戳判断（N-09 不依赖休眠事件）：唤醒后第一次心跳之前（最多 30 秒）库里还没置标记，
   *   但距最后活动时间已超过阈值，同样按暂停处理，免得醒来后的第一条记录挂到睡前的任务上（R-02）。这里只读，不置标记，
   *   标记由下一次心跳或保存记录时的比对来置。
   * - 会话的任务或项目已归档时不作为自动归属：保存时这个目标会被判为失效（entries 的 resolveTarget），不该当默认值显示。
   */
  function attributionSession(): AttributionSession | null {
    const open = current()
    if (open === null || open.session.status === 'ended') return null
    const owner = one(db, `SELECT t.archived_at, p.archived_at AS p_archived_at FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
      WHERE t.id = ?`, open.session.taskId)
    if (owner === undefined || intOrNull(owner, 'archived_at') !== null || intOrNull(owner, 'p_archived_at') !== null) return null
    const stale = ctx.now() - open.session.lastActivityAt > RECONCILE_GAP_MS
    return {
      id: open.session.id,
      status: open.session.reconcilePending || stale ? 'paused' : open.session.status,
      taskTitle: open.taskTitle,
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

  function start(params: { taskId: Id; blockId?: Id }): WorkSession {
    ensure(START_CHECK, params)
    return write(ctx, ['sessions', 'tasks'], () => {
      const open = findOpenCore()
      // 不允许悄悄并行累计：先让用户处理当前会话（R-01）
      if (open !== null) throw new DaybookError('daybook/session/already-open', open.id)
      const task = one(db, `SELECT t.archived_at, p.archived_at AS p_archived_at FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.id = ?`, params.taskId)
      if (task === undefined) throw new DaybookError('daybook/not-found', 'task')
      if (intOrNull(task, 'archived_at') !== null) throw new DaybookError('daybook/task/archived')
      if (intOrNull(task, 'p_archived_at') !== null) throw new DaybookError('daybook/project/archived')
      if (params.blockId !== undefined) {
        // 从计划块上开始的会话关联该块；块必须属于这个任务
        const block = one(db, 'SELECT task_id FROM time_blocks WHERE id = ?', params.blockId)
        if (block === undefined) throw new DaybookError('daybook/not-found', 'block')
        if (strOrNull(block, 'task_id') !== params.taskId) throw new DaybookError('daybook/invalid-params', 'blockId')
      }
      const now = ctx.now()
      const id = newId('session')
      exec(db, `INSERT INTO work_sessions (id, task_id, block_id, status, open_marker, reconcile_pending, started_at, ended_at,
        last_activity_at, tz, pause_count, created_at, updated_at) VALUES (?, ?, ?, 'running', 1, 0, ?, NULL, ?, ?, 0, ?, ?)`,
      id, params.taskId, params.blockId ?? null, now, now, ctx.tz(), now, now)
      exec(db, 'INSERT INTO session_intervals (session_id, start_at, end_at) VALUES (?, ?, NULL)', id, now)
      return loadView(id).session
    })
  }

  /**
   * pause / resume / end 的共同外壳：会话已结束时报 not-open。
   * 待核对（原本就是，或这次检测到长空白）时不改会话，报 daybook/session/reconcile-pending，并通知外壳打开核对对话框；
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
      finish(core, Math.max(now, lastIntervalStart(core)), Math.max(now, core.lastActivityAt))
    })
  }

  /** 完成任务时选了「结束会话后完成」（T-02、D40）：在调用方的事务里结束它。调用方先确认会话不是待核对。 */
  function endWithinTask(core: SessionCore): void {
    const now = ctx.now()
    finish(core, Math.max(now, lastIntervalStart(core)), Math.max(now, core.lastActivityAt))
  }

  /**
   * 单独一个事务做「先比对间隔」：返回 true 表示未结束的会话待核对（刚置为的那一次已提交，并通知了外壳）。
   * 给需要先确认会话可以改动、否则整体拒绝（daybook/session/reconcile-pending）的写入用（例如完成任务时结束会话）。
   */
  function gateOpenSession(): boolean {
    return write(ctx, [], (also) => {
      const open = findOpenCore()
      return open !== null && gate(open, ctx.now(), also, true)
    })
  }

  // ───────────────────────────── 心跳与核对 ─────────────────────────────

  /**
   * 心跳（会话运行或暂停期间每 30 秒）。先比对间隔再刷新：不超过 10 分钟就把最后活动时间刷新为 now；
   * 超过就置为待核对、不刷新，并返回核对信息（只在这次转为待核对时返回，之后返回 null）。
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
      let recorded: string = params.option
      switch (params.option) {
        case 'end-at-last-activity':
          finish(core, Math.max(last, lastIntervalStart(core)), null)
          break
        case 'continue':
          // 空白算入：未结束的区间照常延续，从现在起恢复刷新最后活动时间
          exec(db, 'UPDATE work_sessions SET reconcile_pending = 0, last_activity_at = MAX(last_activity_at, ?), updated_at = ? WHERE id = ?',
            now, now, core.id)
          break
        case 'end-at': {
          // 手动填写的结束时间介于最后一个区间的开始和现在之间（9.7）
          const endAt = params.endAt
          if (endAt === undefined || endAt < lastIntervalStart(core) || endAt > now) throw new DaybookError('daybook/session/invalid-correction')
          finish(core, endAt, null)
          recorded = `end-at:${endAt}`
          break
        }
        case 'discard-gap':
          if (core.status === 'running') {
            // 当前区间在最后活动时间截止，从现在开新区间；暂停中的会话没有在走的区间，空白本来就不计
            exec(db, 'UPDATE session_intervals SET end_at = MAX(start_at, ?) WHERE session_id = ? AND end_at IS NULL', last, core.id)
            exec(db, 'INSERT INTO session_intervals (session_id, start_at, end_at) VALUES (?, ?, NULL)', core.id, Math.max(now, last))
          }
          exec(db, 'UPDATE work_sessions SET reconcile_pending = 0, last_activity_at = MAX(last_activity_at, ?), updated_at = ? WHERE id = ?',
            now, now, core.id)
          break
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
   * 事后修正已结束会话的起止（R-01）：保留标记和原值。区间裁剪到新的起止之间；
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
      if (newStart >= newEnd || newEnd > now) throw new DaybookError('daybook/session/invalid-correction')
      if (newStart === session.startedAt && newEnd === session.endedAt) return session
      const intervals = adjustIntervals(session.intervals, session.startedAt, session.endedAt, newStart, newEnd)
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

  /** 删除会话：区间与修正记录随之删除；会话里的记录保留并改为直接关联任务（T-05）。 */
  function remove(params: { id: Id }): Record<string, never> {
    ensure(ID_CHECK, params)
    return write(ctx, ['sessions', 'tasks', 'entries'], () => {
      const core = loadCore(params.id)
      // 记录的 task_id、project_id 在写入时就已推导好，这里只解除会话关联（不改记录的正文和更新时间）
      exec(db, 'UPDATE entries SET session_id = NULL WHERE session_id = ?', core.id)
      exec(db, 'DELETE FROM work_sessions WHERE id = ?', core.id)
      reasons.delete(core.id)
      return {}
    })
  }

  return {
    current,
    detail,
    start,
    pause,
    resume,
    end,
    correct,
    remove,
    pendingReconcile,
    reconcile,
    heartbeat,
    markOpenSessionsPendingOnStartup,
    markPendingOnQuit,
    attributionSession,
    /** 以下供其他服务在自己的事务里调用 */
    openSessionOfTask,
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

/**
 * 修正起止时的区间调整（纯函数，单独导出给单测）。输入是已结束会话的区间（都已关闭）。
 * - 起点提前：原来一开始就在计时（首段从原起点开始），首段跟着提前；
 * - 终点推后：原来结束时还在计时（末段到原终点为止），末段跟着推后；结束时是暂停的，只改结束时间，不把暂停算进时长；
 * - 其余情况把区间裁剪到新的起止之间；全部被裁掉时（新起止和原区间不相交）用整段代替。
 */
export function adjustIntervals(
  intervals: ReadonlyArray<{ startAt: number; endAt: number | null }>,
  oldStart: number,
  oldEnd: number,
  newStart: number,
  newEnd: number,
): Interval[] {
  const list = intervals.map(iv => ({ startAt: iv.startAt, endAt: iv.endAt ?? oldEnd }))
  const first = list[0]
  const last = list[list.length - 1]
  if (first !== undefined && newStart < oldStart && first.startAt <= oldStart) first.startAt = newStart
  if (last !== undefined && newEnd > oldEnd && last.endAt >= oldEnd) last.endAt = newEnd
  const clipped: Interval[] = []
  for (const iv of list) {
    const s = Math.max(iv.startAt, newStart)
    const e = Math.min(iv.endAt, newEnd)
    if (e > s) clipped.push({ startAt: s, endAt: e })
  }
  return clipped.length === 0 ? [{ startAt: newStart, endAt: newEnd }] : clipped
}
