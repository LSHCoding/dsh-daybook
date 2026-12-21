// 视图数据的查询（任务列表行、日历块、会话、带归属的记录、对话与复盘摘要）。几个服务和时间线共用，
// 放在一处免得服务之间互相引用。每个函数接收 WHERE 子句（代码里固定的字符串）和参数。

import type { DatabaseSync } from 'node:sqlite'
import { daysUntil, isOverdue } from '../../../shared/time-rules.ts'
import type {
  CalendarBlock, ConversationSummary, EntryView, Id, LocalDate, ReviewSummary, SessionInterval, TaskListItem, WorkSession,
} from '../../../shared/types.ts'
import {
  BLOCK_COLUMNS, ENTRY_COLUMNS, SESSION_COLUMNS, TASK_COLUMNS, blockFromRow, cols, conversationMode, conversationStatus, correctionFromRow,
  entryFromRow, parseModelInfo, sessionCoreFromRow, taskFromRow, TASK_STATUSES, type SessionCore,
} from './rows.ts'
import { archiveStateOfRow, isTaskArchived } from './archived.ts'
import { flag, int, intOrNull, looseStr, many, oneOf, str, strOrNull, type Param } from './sql.ts'

// ───────────────────────────── 任务列表行 ─────────────────────────────

const TASK_ITEM_SELECT = `SELECT ${cols('t', TASK_COLUMNS)},
  p.name AS p_name, p.color AS p_color, p.archived_at AS p_archived_at,
  (SELECT COUNT(*) FROM time_blocks b WHERE b.task_id = t.id) AS planned_count,
  (SELECT COUNT(*) FROM work_sessions s WHERE s.task_id = t.id) AS actual_count,
  EXISTS (SELECT 1 FROM work_sessions s WHERE s.task_id = t.id AND s.open_marker = 1) AS has_open
FROM tasks t LEFT JOIN projects p ON p.id = t.project_id`

/** 任务列表的默认顺序：进行中、待办、已完成；同组按截止日期（没有的排后面），再按创建时间。 */
const TASK_ITEM_ORDER = `ORDER BY CASE t.status WHEN 'doing' THEN 0 WHEN 'todo' THEN 1 ELSE 2 END,
  t.due_date IS NULL, t.due_date, t.created_at, t.id`

export function taskListItems(db: DatabaseSync, today: LocalDate, where: string, params: readonly Param[]): TaskListItem[] {
  return many(db, `${TASK_ITEM_SELECT} WHERE ${where} ${TASK_ITEM_ORDER}`, ...params).map((row) => {
    const task = taskFromRow(row)
    return {
      task,
      projectName: strOrNull(row, 'p_name'),
      projectColor: intOrNull(row, 'p_color'),
      projectArchived: intOrNull(row, 'p_archived_at') !== null,
      overdue: isOverdue(task.dueDate, task.status, today),
      daysUntilDue: task.dueDate === null ? null : daysUntil(task.dueDate, today),
      plannedCount: int(row, 'planned_count'),
      actualCount: int(row, 'actual_count'),
      hasOpenSession: flag(row, 'has_open'),
    }
  })
}

// ───────────────────────────── 日历块 ─────────────────────────────

// 项目：任务块取任务的项目，日常块取块自己的 project_id（任务块的 project_id 恒为空，COALESCE 不会取错）。
// 日常块的项目归档了也标 archived（p_archived_at）。
const BLOCK_SELECT = `SELECT ${cols('b', BLOCK_COLUMNS)},
  t.title AS t_title, t.status AS t_status, t.due_date AS t_due_date, t.archived_at AS t_archived_at,
  p.id AS p_id, p.name AS p_name, p.color AS p_color, p.archived_at AS p_archived_at
FROM time_blocks b LEFT JOIN tasks t ON t.id = b.task_id LEFT JOIN projects p ON p.id = COALESCE(t.project_id, b.project_id)`

export function calendarBlocks(db: DatabaseSync, today: LocalDate, where: string, params: readonly Param[]): CalendarBlock[] {
  return many(db, `${BLOCK_SELECT} WHERE ${where} ORDER BY b.start_at, b.end_at, b.id`, ...params).map((row) => {
    const block = blockFromRow(row)
    const status = strOrNull(row, 't_status')
    const taskStatus = status === null ? null : oneOf(status, TASK_STATUSES)
    return {
      block,
      taskTitle: strOrNull(row, 't_title'),
      taskStatus,
      projectId: strOrNull(row, 'p_id'),
      projectName: strOrNull(row, 'p_name'),
      projectColor: intOrNull(row, 'p_color'),
      overdue: taskStatus !== null && isOverdue(strOrNull(row, 't_due_date'), taskStatus, today),
      archived: isTaskArchived(archiveStateOfRow(row, 't_archived_at')),
    }
  })
}

// ───────────────────────────── 会话 ─────────────────────────────

export interface SessionView {
  session: WorkSession
  taskTitle: string | null
  projectName: string | null
}

// 项目：挂了任务的会话取任务的项目，独立专注取会话自己的 project_id（前者的 project_id 恒为空）
const SESSION_FROM = `FROM work_sessions s LEFT JOIN tasks t ON t.id = s.task_id
  LEFT JOIN projects p ON p.id = COALESCE(t.project_id, s.project_id)`
const SESSION_SELECT = `SELECT ${cols('s', SESSION_COLUMNS)}, t.title AS t_title, p.name AS p_name ${SESSION_FROM}`

/** 会话（含运行区间和修正记录），默认按开始时间倒序。 */
export function sessionViews(db: DatabaseSync, where: string, params: readonly Param[]): SessionView[] {
  const rows = many(db, `${SESSION_SELECT} WHERE ${where} ORDER BY s.started_at DESC, s.id DESC`, ...params)
  if (rows.length === 0) return []
  const cores = rows.map(row => ({ core: sessionCoreFromRow(row), taskTitle: strOrNull(row, 't_title'), projectName: strOrNull(row, 'p_name') }))
  // 区间和修正记录各一次查询，按会话分组（列表里的会话可能很多，不逐个查）
  const subquery = `SELECT s.id ${SESSION_FROM} WHERE ${where}`
  const intervals = new Map<string, SessionInterval[]>()
  for (const row of many(db, `SELECT session_id, start_at, end_at FROM session_intervals WHERE session_id IN (${subquery})
    ORDER BY start_at, id`, ...params)) {
    const id = str(row, 'session_id')
    const list = intervals.get(id) ?? []
    list.push({ startAt: int(row, 'start_at'), endAt: intOrNull(row, 'end_at') })
    intervals.set(id, list)
  }
  const corrections = new Map<string, WorkSession['corrections']>()
  for (const row of many(db, `SELECT session_id, kind, old_value, new_value, corrected_at, note FROM session_corrections
    WHERE session_id IN (${subquery}) ORDER BY corrected_at, id`, ...params)) {
    const id = str(row, 'session_id')
    const list = corrections.get(id) ?? []
    list.push(correctionFromRow(row))
    corrections.set(id, list)
  }
  return cores.map(({ core, taskTitle, projectName }) => ({
    session: toWorkSession(core, intervals.get(core.id) ?? [], corrections.get(core.id) ?? []),
    taskTitle,
    projectName,
  }))
}

export function toWorkSession(core: SessionCore, intervals: SessionInterval[], corrections: WorkSession['corrections']): WorkSession {
  return {
    id: core.id,
    taskId: core.taskId,
    blockId: core.blockId,
    ...(core.focusTitle === null ? {} : { focusTitle: core.focusTitle }),
    status: core.status,
    startedAt: core.startedAt,
    endedAt: core.endedAt,
    lastActivityAt: core.lastActivityAt,
    tz: core.tz,
    pauseCount: core.pauseCount,
    reconcilePending: core.reconcilePending,
    intervals,
    corrections,
    createdAt: core.createdAt,
    updatedAt: core.updatedAt,
    // 只在 AI 补记的会话上出现（同 focusTitle 的写法），其余会话的形状和以前一样
    ...(core.proposalId === null ? {} : { proposalId: core.proposalId }),
    ...(core.projectId === null ? {} : { projectId: core.projectId }),
  }
}

// ───────────────────────────── 记录 ─────────────────────────────

// AI 来源的记录，其来源（对话记录、复盘）不存在了就标「来源已删除」（R-04、T-05）；source_ref 保留原值不改写
const ENTRY_SELECT = `SELECT ${cols('e', ENTRY_COLUMNS)}, t.title AS t_title, p.name AS p_name,
  CASE e.source_kind
    WHEN 'ai_conversation' THEN NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = e.source_ref)
    WHEN 'review_insight' THEN NOT EXISTS (SELECT 1 FROM reviews r WHERE r.id = e.source_ref)
    ELSE 0 END AS source_deleted
FROM entries e LEFT JOIN tasks t ON t.id = e.task_id LEFT JOIN projects p ON p.id = e.project_id`

/** 带归属显示信息的记录，按记录时间倒序。 */
export function entryViews(db: DatabaseSync, where: string, params: readonly Param[]): EntryView[] {
  return many(db, `${ENTRY_SELECT} WHERE ${where} ORDER BY e.recorded_at DESC, e.id DESC`, ...params).map(row => ({
    entry: entryFromRow(row),
    taskTitle: strOrNull(row, 't_title'),
    projectName: strOrNull(row, 'p_name'),
    sourceDeleted: flag(row, 'source_deleted'),
  }))
}

// ───────────────────────────── 对话记录与复盘摘要 ─────────────────────────────

// 范围标签只存在快照里；json_extract 遇到坏 JSON 会报错，所以先用 CASE + json_valid 挡住（CASE 保证短路求值）
const CONVERSATION_SELECT = `SELECT c.id, c.status, c.mode, c.sharing, c.include_new, c.project_id, c.task_id, c.dsh_session_id,
  c.host_profile, c.model_json, c.started_at,
  CASE WHEN json_valid(c.snapshot_json) THEN json_extract(c.snapshot_json, '$.scopeLabel') END AS scope_label
FROM conversations c`

export function conversationSummaries(db: DatabaseSync, where: string, params: readonly Param[]): ConversationSummary[] {
  return many(db, `${CONVERSATION_SELECT} WHERE ${where} ORDER BY c.started_at DESC, c.id DESC`, ...params).map(row => ({
    id: str(row, 'id'),
    status: conversationStatus(str(row, 'status')),
    mode: conversationMode(str(row, 'mode')),
    sharing: flag(row, 'sharing'),
    includeNewMaterial: flag(row, 'include_new'),
    scopeLabel: looseStr(row, 'scope_label', ''),
    projectId: strOrNull(row, 'project_id'),
    taskId: strOrNull(row, 'task_id'),
    dshSessionId: strOrNull(row, 'dsh_session_id'),
    hostProfile: strOrNull(row, 'host_profile'),
    model: parseModelInfo(strOrNull(row, 'model_json')),
    startedAt: int(row, 'started_at'),
  }))
}

const REVIEW_SELECT = `SELECT r.id, r.status, r.created_at, r.updated_at, r.project_ids_json,
  CASE WHEN json_valid(r.scope_json) THEN
    CASE WHEN json_extract(r.scope_json, '$.kind') IN ('project', 'project-range') THEN json_extract(r.scope_json, '$.projectId') END
  END AS project_id,
  (SELECT COUNT(*) FROM review_versions v WHERE v.review_id = r.id) AS version_count,
  cv.generated_at AS generated_at,
  CASE WHEN json_valid(cv.snapshot_json) THEN json_extract(cv.snapshot_json, '$.scopeLabel') END AS scope_label
FROM reviews r LEFT JOIN review_versions cv ON cv.id = r.current_version_id`

/** 复盘覆盖的项目（project_ids_json）：项目页时间线、复盘列表的项目筛选都按它算，坏 JSON 当作没有。 */
function parseProjectIds(text: string): Id[] {
  try {
    const value: unknown = JSON.parse(text)
    return Array.isArray(value) ? value.filter((id): id is Id => typeof id === 'string') : []
  } catch {
    return []
  }
}

export function reviewSummaries(db: DatabaseSync, where: string, params: readonly Param[]): ReviewSummary[] {
  return many(db, `${REVIEW_SELECT} WHERE ${where} ORDER BY COALESCE(cv.generated_at, r.created_at) DESC, r.id DESC`, ...params)
    .map((row) => {
      const projectId = row['project_id']
      return {
        id: str(row, 'id'),
        scopeLabel: looseStr(row, 'scope_label', ''),
        projectId: typeof projectId === 'string' ? projectId : null,
        projectIds: parseProjectIds(looseStr(row, 'project_ids_json', '[]')),
        status: oneOf(str(row, 'status'), ['draft', 'saved'] as const),
        versionCount: int(row, 'version_count'),
        generatedAt: intOrNull(row, 'generated_at') ?? int(row, 'created_at'),
        updatedAt: int(row, 'updated_at'),
      }
    })
}
