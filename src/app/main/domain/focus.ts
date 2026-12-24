import { DaybookError } from '../../../shared/errors.ts'
import { addDays, addMonths, dayRange, localDateOf } from '../../../shared/time.ts'
import type { FocusHistoryCursor, FocusHistoryItem, FocusHistoryPage, FocusItem, FocusMonthDay, FocusOverview, Id, LocalDate } from '../../../shared/types.ts'
import { v } from '../../../shared/validate.ts'
import { newId } from '../store/ids.ts'
import { write, type DomainContext } from './context.ts'
import { dropNul, ensure, ensureEmpty, EPOCH, idOf, isRealLocalDate, LIMITS } from './params.ts'
import { CHANGE_SOURCES, SESSION_STATUSES, SOURCE_KINDS } from './rows.ts'
import type { SessionService } from './sessions.ts'
import { exec, flag, int, intOrNull, many, one, oneOf, str, strOrNull } from './sql.ts'

const CREATE_CHECK = v.object({ title: v.string({ max: LIMITS.title }) })
const REMOVE_CHECK = v.object({ id: idOf('focusItem') })
const HISTORY_CHECK = v.object({ before: v.optional(v.object({ startedAt: EPOCH, id: idOf('session') })) })
const HISTORY_PAGE_SIZE = 30
// 9999 年不收：12 月的下一个月写不成四位年份的日期（同 params.ts 的 MAX_EPOCH）
const MONTH_CHECK = v.object({ month: v.test(value => typeof value === 'string' && value < '9999' && isRealLocalDate(`${value}-01`)) })
/** 月视图里想法只显示一行，正文只取开头这么多字。 */
const MONTH_ENTRY_CHARS = 200
const DAY_MS = 86_400_000

// 已闭合的区间按原样统计。只有当前正在运行的区间才使用会话服务给出的终点。
const INTERVAL_END = 'COALESCE(i.end_at, CASE WHEN i.session_id = ? THEN ? END, i.start_at)'

export function focusService(ctx: DomainContext, sessions: SessionService) {
  const { db } = ctx

  function listItems(params?: Record<string, never>): FocusItem[] {
    ensureEmpty(params)
    return many(db, 'SELECT id, title FROM focus_items ORDER BY title, id').map(row => ({ id: str(row, 'id'), title: str(row, 'title') }))
  }

  function createItem(params: { title: string }): FocusItem {
    ensure(CREATE_CHECK, params)
    const title = dropNul(params.title).trim()
    if (title === '') throw new DaybookError('daybook/invalid-params', 'title')
    return write(ctx, ['focusItems'], () => {
      const id = newId('focusItem')
      exec(db, 'INSERT INTO focus_items (id, title) VALUES (?, ?)', id, title)
      return { id, title }
    })
  }

  function removeItem(params: { id: Id }): Record<string, never> {
    ensure(REMOVE_CHECK, params)
    return write(ctx, ['focusItems'], () => {
      const { changes } = exec(db, 'DELETE FROM focus_items WHERE id = ?', params.id)
      if (changes === 0) throw new DaybookError('daybook/not-found', 'focusItem')
      return {}
    })
  }

  function overview(params?: Record<string, never>): FocusOverview {
    ensureEmpty(params)
    const now = ctx.now()
    const tz = ctx.tz()
    const today = localDateOf(now, tz)
    const { start, end } = dayRange(today, today, tz)
    const timing = sessions.openFocusTiming(now)
    // 按会话汇总区间，暂停后继续计时也只算一次。跨午夜的时长按当天区间截取。
    const row = one(db, `WITH intervals AS (
      SELECT i.session_id, i.start_at, ${INTERVAL_END} AS end_at FROM session_intervals i
    ), durations AS (
      SELECT TOTAL(MAX(0, end_at - start_at)) AS duration_ms,
        TOTAL(MAX(0, MIN(end_at, ?) - MAX(start_at, ?))) AS today_ms
      FROM intervals GROUP BY session_id
    )
    SELECT COUNT(*) FILTER (WHERE today_ms > 0) AS today_count, TOTAL(today_ms) AS today_ms,
      COUNT(*) FILTER (WHERE duration_ms > 0) AS total_count, TOTAL(duration_ms) AS total_ms
    FROM durations`, timing?.id ?? null, timing?.intervalEnd ?? null, end, start)
    if (row === undefined) throw new DaybookError('daybook/internal', 'focus overview')
    return {
      today: { count: int(row, 'today_count'), durationMs: int(row, 'today_ms') },
      total: { count: int(row, 'total_count'), durationMs: int(row, 'total_ms') },
    }
  }

  /** 每个会话按自然日截取时长，口径和 overview 的「今天」一样：和那天有交集、时长只算落在那天里的区间部分。 */
  function daySplits(ids: readonly Id[], timing: ReturnType<SessionService['openFocusTiming']>): Map<Id, Array<{ date: LocalDate; durationMs: number }>> {
    const result = new Map<Id, Array<{ date: LocalDate; durationMs: number }>>()
    if (ids.length === 0) return result
    const tz = ctx.tz()
    const rows = many(db, `SELECT i.session_id, i.start_at, ${INTERVAL_END} AS end_at FROM session_intervals i
      WHERE i.session_id IN (${ids.map(() => '?').join(', ')})`, timing?.id ?? null, timing?.intervalEnd ?? null, ...ids)
    const perDay = new Map<Id, Map<LocalDate, number>>()
    for (const row of rows) {
      const start = int(row, 'start_at')
      const end = int(row, 'end_at')
      if (end <= start) continue
      const id = str(row, 'session_id')
      const days = perDay.get(id) ?? new Map<LocalDate, number>()
      perDay.set(id, days)
      // 区间终点不含：恰好在 0:00 结束的区间不算进第二天
      const lastDay = localDateOf(end - 1, tz)
      for (let date = localDateOf(start, tz); date <= lastDay; date = addDays(date, 1)) {
        const range = dayRange(date, date, tz)
        const part = Math.min(end, range.end) - Math.max(start, range.start)
        if (part > 0) days.set(date, (days.get(date) ?? 0) + part)
      }
    }
    for (const [id, days] of perDay) {
      result.set(id, [...days].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, durationMs]) => ({ date, durationMs })))
    }
    return result
  }

  function history(params: { before?: FocusHistoryCursor }): FocusHistoryPage {
    ensure(HISTORY_CHECK, params)
    const { before } = params
    const timing = sessions.openFocusTiming(ctx.now())
    const where = before === undefined ? '' : 'WHERE (s.started_at, s.id) < (?, ?)'
    const cursorParams = before === undefined ? [] : [before.startedAt, before.id]
    const rows = many(db, `SELECT s.id, s.task_id, t.title AS task_title, p.name AS project_name, p.color AS project_color,
        s.block_id, s.focus_title, s.status, s.started_at, s.ended_at, s.reconcile_pending, s.proposal_id,
        (SELECT TOTAL(MAX(0, ${INTERVAL_END} - i.start_at)) FROM session_intervals i WHERE i.session_id = s.id) AS duration_ms
      FROM work_sessions s
      LEFT JOIN tasks t ON t.id = s.task_id
      LEFT JOIN projects p ON p.id = COALESCE(t.project_id, s.project_id)
      ${where} ORDER BY s.started_at DESC, s.id DESC LIMIT ?`,
    timing?.id ?? null, timing?.intervalEnd ?? null, ...cursorParams, HISTORY_PAGE_SIZE + 1)
    const pageRows = rows.slice(0, HISTORY_PAGE_SIZE)
    const tz = ctx.tz()
    const splits = daySplits(pageRows.map(row => str(row, 'id')), timing)
    const items = pageRows.map((row): FocusHistoryItem => {
      const id = str(row, 'id')
      // 时长全在开始那天的不带 days，不占返回体积。只在后一天有时长的要带（0:00 前开始就停下、过了 0:00 才接着计时），
      // 不然整段会算到开始那天，和 overview、month 对不上
      const parts = splits.get(id)
      const days = parts?.length === 1 && parts[0]?.date === localDateOf(int(row, 'started_at'), tz) ? undefined : parts
      const proposalId = strOrNull(row, 'proposal_id')
      return {
        id,
        startedAt: int(row, 'started_at'),
        endedAt: intOrNull(row, 'ended_at'),
        status: oneOf(str(row, 'status'), SESSION_STATUSES),
        taskId: strOrNull(row, 'task_id'),
        taskTitle: strOrNull(row, 'task_title'),
        projectName: strOrNull(row, 'project_name'),
        projectColor: intOrNull(row, 'project_color'),
        blockId: strOrNull(row, 'block_id'),
        focusTitle: strOrNull(row, 'focus_title'),
        durationMs: int(row, 'duration_ms'),
        reconcilePending: timing?.id === id ? timing.reconcilePending : flag(row, 'reconcile_pending'),
        ...(proposalId === null ? {} : { proposalId }),
        ...(days === undefined ? {} : { days }),
      }
    })
    const last = rows.length > HISTORY_PAGE_SIZE ? items.at(-1) : undefined
    return { items, next: last === undefined ? null : { id: last.id, startedAt: last.startedAt } }
  }

  /**
   * 月视图：这个月里有内容的每一天，只读。专注的口径和 overview、daySplits 一样：时长只算落在那天里的区间，没有时长的不算。
   * - 会话按 work_sessions 的 started_at 索引取，再按会话取区间（session_intervals 只有 session_id 的索引）。
   *   时钟回拨过的会话，区间可能早于开始、晚于结束（sessions.ts 的 adjustIntervals），所以会话的起止前后各放宽一天，算不算仍看区间。
   * - 先算好每天的起止再逐条比大小：按 Intl 换算一次本地日期要几微秒，一个月的数据多时比查询还慢。
   */
  function month(params: { month: string }): FocusMonthDay[] {
    ensure(MONTH_CHECK, params)
    const tz = ctx.tz()
    const first = `${params.month}-01`
    const next = addMonths(first, 1)
    const days: Array<{ start: number; end: number; day: FocusMonthDay }> = []
    for (let date = first; date < next; date = addDays(date, 1)) {
      days.push({ ...dayRange(date, date, tz), day: { date, focusMs: 0, sessions: [], tasks: [], entries: [] } })
    }
    const { start: from, end: to } = dayRange(first, addDays(next, -1), tz)
    const dayAt = (at: number): FocusMonthDay | undefined => days.find(({ start, end }) => at >= start && at < end)?.day

    const timing = sessions.openFocusTiming(ctx.now())
    const intervals = many(db, `SELECT s.id, s.task_id, t.title AS task_title, s.focus_title, s.proposal_id, i.start_at, ${INTERVAL_END} AS end_at
      FROM work_sessions s JOIN session_intervals i ON i.session_id = s.id LEFT JOIN tasks t ON t.id = s.task_id
      WHERE s.started_at < ? AND (s.ended_at IS NULL OR s.ended_at > ?) ORDER BY i.start_at, i.id`,
    timing?.id ?? null, timing?.intervalEnd ?? null, to + DAY_MS, from - DAY_MS)
    for (const row of intervals) {
      const id = str(row, 'id')
      for (const { start, end, day } of days) {
        const startAt = Math.max(int(row, 'start_at'), start)
        const durationMs = Math.min(int(row, 'end_at'), end) - startAt
        if (durationMs <= 0) continue
        day.focusMs += durationMs
        const same = day.sessions.find(item => item.id === id)
        if (same !== undefined) {
          same.durationMs += durationMs
          continue
        }
        const proposalId = strOrNull(row, 'proposal_id')
        day.sessions.push({
          id,
          taskId: strOrNull(row, 'task_id'),
          taskTitle: strOrNull(row, 'task_title'),
          focusTitle: strOrNull(row, 'focus_title'),
          startAt,
          durationMs,
          ...(proposalId === null ? {} : { proposalId }),
        })
      }
    }
    for (const row of many(db, `SELECT id, title, completed_at, source FROM tasks
      WHERE status = 'done' AND completed_at >= ? AND completed_at < ? ORDER BY completed_at, id`, from, to)) {
      const completedAt = int(row, 'completed_at')
      dayAt(completedAt)?.tasks.push({ id: str(row, 'id'), title: str(row, 'title'), completedAt, source: oneOf(str(row, 'source'), CHANGE_SOURCES) })
    }
    for (const row of many(db, `SELECT id, substr(body, 1, ${MONTH_ENTRY_CHARS}) AS text, recorded_at, source_kind FROM entries
      WHERE recorded_at >= ? AND recorded_at < ? ORDER BY recorded_at, id`, from, to)) {
      const recordedAt = int(row, 'recorded_at')
      dayAt(recordedAt)?.entries.push({
        id: str(row, 'id'), text: str(row, 'text').replace(/\s+/g, ' ').trim(), recordedAt, sourceKind: oneOf(str(row, 'source_kind'), SOURCE_KINDS),
      })
    }
    return days.map(({ day }) => day).filter(day => day.sessions.length + day.tasks.length + day.entries.length > 0)
  }

  return { listItems, createItem, removeItem, overview, history, month }
}
