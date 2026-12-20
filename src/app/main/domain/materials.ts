// 范围与材料包的数据库一半（需求 X-01、X-02；design-spec 10.1、10.2）：按范围查库收集材料行，交给 shared/materials.ts 组装。
// - 收集规则逐条照 10.1 的表：任务（项目意图、任务、它的时间块和会话、task_id 是它的记录）；项目（意图、全部任务含已归档、
//   这些任务的时间块和会话、project_id 是它的记录）；日期范围（勾选项目的意图、范围内有块 / 会话 / 记录 / 截止日期的任务、
//   这些任务在范围内的块、与范围有交集的会话、勾选项目在范围内的记录，可加范围内的收件箱记录；显式勾选「含无项目任务」时，
//   不属于任何项目的任务按同样的规则算进来）；项目 + 日期范围同上只取一个项目。
// - 忙碌块从不进材料（它不属于任何项目，标题可能是无关的会议名，D16）：所有块的查询都限定 kind = 'task'。
// - 排除项按范围键记在 scope_memory 里：同一范围后续请求自动带上（与这次的排除取并集），预览里可一键恢复；发送时记下（X-01）。
//   勾了「含无项目任务」的范围还读不勾时的键（shared/materials.ts 的 scopeMemoryKeys），写入只写自己的键。
// - 预算取选定 Host 推来的 materialBudget（AppStatus），没有 Host 时 24,000（D17）。
// - 发送（开对话、生成复盘）时按当前数据重新收集，排除项按 ID 保留（X-01 边界）：build 每次都重新查库。
// 日志只记数量，不记任何标题、正文。

import type { DatabaseSync } from 'node:sqlite'
import { DaybookError } from '../../../shared/errors.ts'
import { idKind } from '../../../shared/ids.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import {
  buildPackage, previewGroups, scopeKey, scopeMemoryKeys, type BlockRow, type BuildOptions, type BuildResult, type EntryRow,
  type MaterialRows, type ProjectRow, type SessionRow, type TaskRow,
} from '../../../shared/materials.ts'
import { MATERIAL_BUDGET } from '../../../shared/panel.ts'
import { dayRange } from '../../../shared/time.ts'
import type {
  Id, LocalDate, MaterialItem, MaterialPreview, MaterialRef, MaterialRequest, MaterialType, NoProjectActivity, Scope, SourceStatus,
  TaskStatus,
} from '../../../shared/types.ts'
import { v, type Check } from '../../../shared/validate.ts'
import { MATERIAL_TYPES, SCOPE_DATE } from './ai/records.ts'
import { tAi } from './ai/strings.ts'
import { write, type DomainContext } from './context.ts'
import { ensure, idOf } from './params.ts'
import { SOURCE_KINDS, TASK_STATUSES } from './rows.ts'
import type { SessionService } from './sessions.ts'
import { exec, int, intOrNull, many, one, oneOf, str, strOrNull, type Param } from './sql.ts'

// ───────────────────────────── 参数 ─────────────────────────────

/** 范围的形状（ID 前缀、真实存在的日历日）。各对象是否存在由 requireScope 再查。 */
export const SCOPE_CHECK: Check = v.union('kind', {
  'task': v.object({ kind: v.literal('task'), taskId: idOf('task') }),
  'project': v.object({ kind: v.literal('project'), projectId: idOf('project') }),
  'range': v.object({
    kind: v.literal('range'), from: SCOPE_DATE, to: SCOPE_DATE, projectIds: v.array(idOf('project'), { max: 1_000 }), includeInbox: v.boolean(),
    includeNoProject: v.optional(v.boolean()),
  }),
  'project-range': v.object({ kind: v.literal('project-range'), projectId: idOf('project'), from: SCOPE_DATE, to: SCOPE_DATE }),
})

/** 能出现在材料里的对象 ID（排除项只能是这几类）。 */
const MATERIAL_ID: Check = v.test(value => typeof value === 'string' && ['project', 'task', 'block', 'session', 'entry'].includes(idKind(value) ?? ''))

/** 一次排除最多这么多个 ID（一个范围里的记录条数在这个量级之内，N-01）。 */
const MAX_EXCLUSIONS = 20_000

export const MATERIAL_REQUEST_CHECK: Check = v.object({
  scope: SCOPE_CHECK,
  exclusions: v.array(MATERIAL_ID, { max: MAX_EXCLUSIONS }),
  excludeTypes: v.array(v.literal(...MATERIAL_TYPES), { max: 20 }),
  truncate: v.boolean(),
})

const RESTORE_CHECK = v.object({ scope: SCOPE_CHECK })

/** 校验并规整范围：日期范围要 from ≤ to；项目 ID 去重（保持顺序）。 */
export function normalizeScope(scope: Scope): Scope {
  if ((scope.kind === 'range' || scope.kind === 'project-range') && scope.from > scope.to) {
    throw new DaybookError('daybook/invalid-params', 'scope.to')
  }
  if (scope.kind === 'range') return { ...scope, projectIds: [...new Set(scope.projectIds)] }
  return scope
}

/** 范围里的对象都要存在（已归档的也可以，例如回顾一个已归档的项目）。 */
export function requireScope(db: DatabaseSync, scope: Scope): void {
  const exists = (table: 'tasks' | 'projects', id: Id): boolean => one(db, `SELECT 1 AS x FROM ${table} WHERE id = ?`, id) !== undefined
  switch (scope.kind) {
    case 'task':
      if (!exists('tasks', scope.taskId)) throw new DaybookError('daybook/not-found', 'task')
      return
    case 'project':
    case 'project-range':
      if (!exists('projects', scope.projectId)) throw new DaybookError('daybook/not-found', 'project')
      return
    case 'range':
      for (const projectId of scope.projectIds) {
        if (!exists('projects', projectId)) throw new DaybookError('daybook/not-found', 'project')
      }
  }
}

/** 日期范围（复盘、对话的程序统计里的范围边界）；任务、项目范围没有。 */
export function scopeRange(scope: Scope): { from: LocalDate; to: LocalDate } | null {
  return scope.kind === 'range' || scope.kind === 'project-range' ? { from: scope.from, to: scope.to } : null
}

// ───────────────────────────── 范围标签 ─────────────────────────────

/** 日期范围的标签最多列出这么多个项目的名字，多了只给个数，标签不至于太长。 */
const MAX_LABEL_PROJECTS = 3

/** 范围标签点名的对象（任务或项目的 ID）：日期范围里项目多到只写个数时，一个都没点名。 */
export function scopeLabelNames(scope: Scope): Id[] {
  switch (scope.kind) {
    case 'task': return [scope.taskId]
    case 'project':
    case 'project-range':
      return [scope.projectId]
    case 'range': return scope.projectIds.length <= MAX_LABEL_PROJECTS ? scope.projectIds : []
  }
}

/**
 * 一个范围的可读标签（10.1）。不传 hidden 时是完整标签：存进快照、显示在界面上。发给模型的标签（只放在边界标记块内）
 * 传入要隐藏的 ID（被排除的任务、项目，红线 4、D19）：任务和项目的名字换成占位词，日期范围里被隐藏的项目不列名字，只写个数。
 */
export function scopeLabelOf(db: DatabaseSync, scope: Scope, locale: Locale, hidden: ReadonlySet<Id> = new Set()): string {
  const storedName = (id: Id): string => strOrNull(one(db, 'SELECT name FROM projects WHERE id = ?', id) ?? {}, 'name') ?? ''
  const projectName = (id: Id): string => (hidden.has(id) ? tAi(locale, 'scope.hiddenProject') : storedName(id))
  switch (scope.kind) {
    case 'task': {
      const title = hidden.has(scope.taskId)
        ? tAi(locale, 'scope.hiddenTask')
        : strOrNull(one(db, 'SELECT title FROM tasks WHERE id = ?', scope.taskId) ?? {}, 'title') ?? ''
      return tAi(locale, 'scope.task', { task: title })
    }
    case 'project':
      return tAi(locale, 'scope.project', { project: projectName(scope.projectId) })
    case 'project-range':
      return tAi(locale, 'scope.projectRange', { project: projectName(scope.projectId), from: scope.from, to: scope.to })
    case 'range': {
      const separator = tAi(locale, 'scope.separator')
      const names: string[] = []
      if (scope.projectIds.length > MAX_LABEL_PROJECTS) {
        names.push(tAi(locale, 'scope.projectCount', { count: scope.projectIds.length }))
      } else {
        names.push(...scope.projectIds.filter(id => !hidden.has(id)).map(storedName))
        const hiddenCount = scope.projectIds.filter(id => hidden.has(id)).length
        if (hiddenCount > 0) names.push(tAi(locale, hiddenCount === 1 ? 'scope.hiddenProjectsOne' : 'scope.hiddenProjects', { count: hiddenCount }))
      }
      if (scope.includeInbox) names.push(tAi(locale, 'scope.inbox'))
      if (scope.includeNoProject === true) names.push(tAi(locale, 'scope.noProject'))
      const projects = names.length === 0 ? tAi(locale, 'scope.nothing') : names.join(separator)
      return tAi(locale, 'scope.range', { from: scope.from, to: scope.to, projects })
    }
  }
}

// ───────────────────────────── 查库：材料行 ─────────────────────────────

function asStatus(value: string): TaskStatus {
  return oneOf(value, TASK_STATUSES)
}

function projectRows(db: DatabaseSync, where: string, params: readonly Param[]): ProjectRow[] {
  return many(db, `SELECT id, name, intent, archived_at, updated_at FROM projects WHERE ${where} ORDER BY created_at, id`, ...params)
    .map(row => ({
      id: str(row, 'id'),
      name: str(row, 'name'),
      intent: str(row, 'intent'),
      archived: intOrNull(row, 'archived_at') !== null,
      updatedAt: int(row, 'updated_at'),
    }))
}

function taskRows(db: DatabaseSync, where: string, params: readonly Param[]): TaskRow[] {
  return many(db, `SELECT t.id, t.title, t.description, t.status, t.due_date, t.estimate_minutes, t.archived_at, t.source, t.project_id,
      p.name AS p_name, t.updated_at
    FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE ${where} ORDER BY t.created_at, t.id`, ...params)
    .map(row => ({
      id: str(row, 'id'),
      title: str(row, 'title'),
      description: str(row, 'description'),
      status: asStatus(str(row, 'status')),
      dueDate: strOrNull(row, 'due_date'),
      estimateMinutes: intOrNull(row, 'estimate_minutes'),
      // 任务自己的归档状态；项目归档由项目那一条的 archived 表示
      archived: intOrNull(row, 'archived_at') !== null,
      source: oneOf(str(row, 'source'), ['user', 'ai'] as const),
      projectId: strOrNull(row, 'project_id'),
      projectName: strOrNull(row, 'p_name'),
      updatedAt: int(row, 'updated_at'),
    }))
}

function blockRows(db: DatabaseSync, where: string, params: readonly Param[]): BlockRow[] {
  // 日常块（kind = 'routine'）从不进材料（D16）
  return many(db, `SELECT b.id, b.task_id, t.title AS t_title, t.project_id, p.name AS p_name, b.start_at, b.end_at, b.source, b.updated_at
    FROM time_blocks b JOIN tasks t ON t.id = b.task_id LEFT JOIN projects p ON p.id = t.project_id
    WHERE b.kind = 'task' AND ${where} ORDER BY b.start_at, b.id`, ...params)
    .map(row => ({
      id: str(row, 'id'),
      taskId: str(row, 'task_id'),
      taskTitle: str(row, 't_title'),
      projectId: strOrNull(row, 'project_id'),
      projectName: strOrNull(row, 'p_name'),
      startAt: int(row, 'start_at'),
      endAt: int(row, 'end_at'),
      source: oneOf(str(row, 'source'), ['user', 'ai'] as const),
      updatedAt: int(row, 'updated_at'),
    }))
}

/**
 * 一个运行区间算到哪里（这个 ? 绑定 now），和界面同一口径（shared/time-rules.ts 的 intervalElapsed）：
 * 已关闭的就是它记下的长度；未结束的不待核对时算到现在，待核对时空白用户还没决定算不算（9.7、AT-11），算到最后活动时间。
 */
const INTERVAL_END = 'COALESCE(i.end_at, CASE WHEN s.reconcile_pending = 1 THEN s.last_activity_at ELSE ? END)'

/**
 * 待核对的会话的时间跨度算到哪里：最后活动时间，之后的空白用户还没决定算不算（9.7）。
 * 坑：用户在回拨的核对里选了「保留已记录的时长」之后，最后活动时间退回到现在的时钟上，回拨前的区间可能结束得比它晚（C35），
 * 跨度要把它们算进来，不然按日期范围取材料时漏掉这个会话。
 */
const PENDING_END = `MAX(s.last_activity_at,
        COALESCE((SELECT MAX(x.end_at) FROM session_intervals x WHERE x.session_id = s.id), s.last_activity_at))`

/** 会话的时间跨度算到哪里：这个 ? 绑定 now，待核对的截止到 PENDING_END。 */
const SESSION_END = `COALESCE(s.ended_at, CASE WHEN s.reconcile_pending = 1 THEN ${PENDING_END} ELSE ? END)`

/**
 * 会话和时间段 [start, end) 有没有交集（10.1）。按日期范围收集材料、无项目任务的提示、工具按日期过滤都用这一处。
 * 开始到结束这一段有交集就算，中间的暂停也在内。
 * 坑：用户在回拨的核对里选了「保留已记录的时长」之后，新区间落在回拨后的时钟上，可能早于开始时间（C35）。只看开始和结束，
 * 这段工作所在的那天取不到这个会话；把跨度拉到最早的区间，回拨跨过的那些没有工作的日子又都会取到。所以每个有时长的区间再单独判定。
 * 结束时间不早于任何区间的终点（sessions.ts 的 finish），在 start 之前就结束的会话不用查区间，大库上不为旧会话跑子查询。
 */
function sessionInRange(start: number, end: number, now: number): { sql: string; params: Param[] } {
  return {
    sql: `((s.started_at < ? AND ${SESSION_END} > ?)
      OR ((s.ended_at IS NULL OR s.ended_at > ?) AND EXISTS (SELECT 1 FROM session_intervals x WHERE x.session_id = s.id AND x.start_at < ?
        AND COALESCE(x.end_at, CASE WHEN s.reconcile_pending = 1 THEN s.last_activity_at ELSE ? END) > MAX(x.start_at, ?))))`,
    params: [end, now, start, start, end, now, start],
  }
}

/**
 * clip 给出时（日期范围）另算 stat_ms：各运行区间截到 [start, end) 之后的时长，统计用它，不用整段会话的 duration_ms。
 * 跨午夜的专注在相邻两天的范围里各算自己那天的部分，和专注页按天截取的口径一致；材料条目的起止和时长保持整段。
 */
function sessionRows(
  db: DatabaseSync,
  now: number,
  where: string,
  params: readonly Param[],
  clip?: { start: number; end: number },
): SessionRow[] {
  // 时长 = 各运行区间之和（R-01）；MAX(0, …) 挡住时钟回拨后 now 早于未结束区间起点的情况
  const clipped = clip === undefined
    ? ''
    : `, (SELECT COALESCE(SUM(MAX(0, MIN(${INTERVAL_END}, ?) - MAX(i.start_at, ?))), 0) FROM session_intervals i WHERE i.session_id = s.id) AS stat_ms`
  const clipParams: Param[] = clip === undefined ? [] : [now, clip.end, clip.start]
  return many(db, `SELECT s.id, s.task_id, t.title AS t_title, t.project_id, p.name AS p_name, s.started_at, s.ended_at, s.pause_count,
      s.updated_at, s.proposal_id,
      (SELECT COALESCE(SUM(MAX(0, ${INTERVAL_END} - i.start_at)), 0) FROM session_intervals i WHERE i.session_id = s.id) AS duration_ms${clipped}
    FROM work_sessions s JOIN tasks t ON t.id = s.task_id LEFT JOIN projects p ON p.id = t.project_id
    WHERE ${where} ORDER BY s.started_at, s.id`, now, ...clipParams, ...params)
    .map(row => ({
      id: str(row, 'id'),
      taskId: str(row, 'task_id'),
      taskTitle: str(row, 't_title'),
      projectId: strOrNull(row, 'project_id'),
      projectName: strOrNull(row, 'p_name'),
      startedAt: int(row, 'started_at'),
      endedAt: intOrNull(row, 'ended_at'),
      durationMs: int(row, 'duration_ms'),
      pauseCount: int(row, 'pause_count'),
      updatedAt: int(row, 'updated_at'),
      proposalId: strOrNull(row, 'proposal_id'),
      ...(clip === undefined ? {} : { statMs: int(row, 'stat_ms') }),
    }))
}

function entryRows(db: DatabaseSync, where: string, params: readonly Param[]): EntryRow[] {
  return many(db, `SELECT e.id, e.body, e.recorded_at, e.task_id, t.title AS t_title, e.project_id, p.name AS p_name, e.source_kind, e.updated_at
    FROM entries e LEFT JOIN tasks t ON t.id = e.task_id LEFT JOIN projects p ON p.id = e.project_id
    WHERE ${where} ORDER BY e.recorded_at, e.id`, ...params)
    .map(row => ({
      id: str(row, 'id'),
      body: str(row, 'body'),
      recordedAt: int(row, 'recorded_at'),
      taskId: strOrNull(row, 'task_id'),
      taskTitle: strOrNull(row, 't_title'),
      projectId: strOrNull(row, 'project_id'),
      projectName: strOrNull(row, 'p_name'),
      sourceKind: oneOf(str(row, 'source_kind'), SOURCE_KINDS),
      updatedAt: int(row, 'updated_at'),
    }))
}

// ID 列表用 JSON 数组传一个参数：不受 SQL 变量个数限制，语句缓存里也只有一条（同 timeline.ts）
const IN_LIST = 'IN (SELECT value FROM json_each(?))'

/** ids 里和 [start, end) 有交集的会话：工具按日期过滤时用，和按范围收集材料同一个判定。 */
export function sessionsInRange(db: DatabaseSync, ids: readonly Id[], start: number, end: number, now: number): Set<Id> {
  const inRange = sessionInRange(start, end, now)
  return new Set(many(db, `SELECT s.id FROM work_sessions s WHERE s.id ${IN_LIST} AND ${inRange.sql}`, JSON.stringify(ids), ...inRange.params)
    .map(row => str(row, 'id')))
}

/**
 * 无项目任务的记录：记录自己和它的任务都不挂项目（t 是记录的任务）。
 * 坑：记录的 project_id 由任务推导，小程序自己写不出对不上的数据，手改导出文件可以（恢复校验只查引用存在）。
 * 只看记录，未勾选项目的任务下的记录会混进来；只看任务，挂在未勾选项目上的记录会带着那个项目的名字发给模型（红线 4）。
 */
const NO_PROJECT_ENTRY = 'e.project_id IS NULL AND e.task_id IS NOT NULL AND t.project_id IS NULL'

/**
 * 按范围收集材料行（10.1 的表），还没排除、没截取。工具的可读集合每次调用也按它重新收集（ai/access.ts）。
 * 只认库里的待核对标记：要发给模型的读取先过 sessions.gateOpenSession（build、ai-tools 的 readableNow）。
 */
export function collectScopeRows(db: DatabaseSync, scope: Scope, tz: string, now: number): MaterialRows {
  switch (scope.kind) {
    case 'task': {
      const tasks = taskRows(db, 't.id = ?', [scope.taskId])
      const projectId = tasks[0]?.projectId ?? null
      return {
        // 自动带上所属项目的意图（X-01）
        projects: projectId === null ? [] : projectRows(db, 'id = ?', [projectId]),
        tasks,
        blocks: blockRows(db, 'b.task_id = ?', [scope.taskId]),
        sessions: sessionRows(db, now, 's.task_id = ?', [scope.taskId]),
        entries: entryRows(db, 'e.task_id = ?', [scope.taskId]),
      }
    }
    case 'project':
      return {
        projects: projectRows(db, 'id = ?', [scope.projectId]),
        tasks: taskRows(db, 't.project_id = ?', [scope.projectId]),
        blocks: blockRows(db, 't.project_id = ?', [scope.projectId]),
        sessions: sessionRows(db, now, 't.project_id = ?', [scope.projectId]),
        // 记录的 project_id 由任务推导，所以这里同时包含任务下的记录和直接挂在项目上的记录
        entries: entryRows(db, 'e.project_id = ?', [scope.projectId]),
      }
    case 'range':
      return rangeRows(db, scope.projectIds, scope.from, scope.to, scope.includeInbox, scope.includeNoProject === true, tz, now)
    case 'project-range':
      return rangeRows(db, [scope.projectId], scope.from, scope.to, false, false, tz, now)
  }
}

/** 日期范围（含首尾两天，按本机日历日，7.4）。 */
function rangeRows(
  db: DatabaseSync,
  projectIds: readonly Id[],
  from: LocalDate,
  to: LocalDate,
  includeInbox: boolean,
  includeNoProject: boolean,
  tz: string,
  now: number,
): MaterialRows {
  const ids = JSON.stringify(projectIds)
  const noProject = includeNoProject ? 1 : 0
  const { start, end } = dayRange(from, to, tz)
  const inRange = sessionInRange(start, end, now)
  // 任务属于勾选的项目，或勾了「含无项目任务」时不属于任何项目（默认不含：未显式选择的不发送，红线 4）
  const inScope = `(t.project_id ${IN_LIST} OR (? = 1 AND t.project_id IS NULL))`
  // 范围里「有东西」的任务：时间块、会话与范围有交集，记录在范围内，或截止日期落在范围里
  const tasks = taskRows(db, `${inScope} AND (
      (t.due_date IS NOT NULL AND t.due_date >= ? AND t.due_date <= ?)
      OR EXISTS (SELECT 1 FROM time_blocks b WHERE b.task_id = t.id AND b.kind = 'task' AND b.start_at < ? AND b.end_at > ?)
      OR EXISTS (SELECT 1 FROM work_sessions s WHERE s.task_id = t.id AND ${inRange.sql})
      OR EXISTS (SELECT 1 FROM entries e WHERE e.task_id = t.id AND e.recorded_at >= ? AND e.recorded_at < ?))`,
  [ids, noProject, from, to, end, start, ...inRange.params, start, end])
  return {
    projects: projectRows(db, `id ${IN_LIST}`, [ids]),
    tasks,
    blocks: blockRows(db, `${inScope} AND b.start_at < ? AND b.end_at > ?`, [ids, noProject, end, start])
      .map(block => ({ ...block, statMs: Math.max(0, Math.min(block.endAt, end) - Math.max(block.startAt, start)) })),
    sessions: sessionRows(db, now, `${inScope} AND ${inRange.sql}`, [ids, noProject, ...inRange.params], { start, end }),
    // 记录：勾选项目的；收件箱的（没有任务也没有项目）；无项目任务的
    entries: entryRows(db, `(e.project_id ${IN_LIST}
        OR (? = 1 AND e.project_id IS NULL AND e.task_id IS NULL)
        OR (? = 1 AND ${NO_PROJECT_ENTRY}))
      AND e.recorded_at >= ? AND e.recorded_at < ?`, [ids, includeInbox ? 1 : 0, noProject, start, end]),
  }
}

/**
 * 这段日期里无项目任务上的时间块、会话、记录各有多少：没勾「含无项目任务」时，预览面板据此提示这些活动没算进来。
 * 判定和 rangeRows 勾选之后多收的行相同。这里只数数量，不读标题和正文，结果也只给本地面板（红线 4）。
 */
function noProjectActivity(db: DatabaseSync, from: LocalDate, to: LocalDate, tz: string, now: number): NoProjectActivity {
  const { start, end } = dayRange(from, to, tz)
  const inRange = sessionInRange(start, end, now)
  const total = (sql: string, ...params: Param[]): number => int(one(db, sql, ...params) ?? { n: 0 }, 'n')
  return {
    blocks: total(`SELECT COUNT(*) AS n FROM time_blocks b JOIN tasks t ON t.id = b.task_id
      WHERE b.kind = 'task' AND t.project_id IS NULL AND b.start_at < ? AND b.end_at > ?`, end, start),
    sessions: total(`SELECT COUNT(*) AS n FROM work_sessions s JOIN tasks t ON t.id = s.task_id
      WHERE t.project_id IS NULL AND ${inRange.sql}`, ...inRange.params),
    entries: total(`SELECT COUNT(*) AS n FROM entries e JOIN tasks t ON t.id = e.task_id
      WHERE ${NO_PROJECT_ENTRY} AND e.recorded_at >= ? AND e.recorded_at < ?`, start, end),
  }
}

/** 材料行里出现的全部对象 ID。 */
export function rowIds(rows: MaterialRows): Id[] {
  return [
    ...rows.projects.map(r => r.id), ...rows.tasks.map(r => r.id), ...rows.blocks.map(r => r.id),
    ...rows.sessions.map(r => r.id), ...rows.entries.map(r => r.id),
  ]
}

/**
 * 材料行 → 材料项（带来源 ID、更新时间、所属任务与项目）。格式化只在 shared/materials.ts 写一份：
 * 这里借用 buildPackage（不排除、不截取、预算不设限），它按项目、任务、时间块、会话、记录的顺序给出条目。
 */
export function materialItems(rows: MaterialRows, scope: Scope, tz: string, now: number): MaterialItem[] {
  return buildPackage({
    scope, scopeLabel: '', rows, exclusions: new Set(), excludeTypes: new Set(), truncate: false, budget: Number.MAX_SAFE_INTEGER, tz, now, range: null,
  }).package.items
}

// ───────────────────────────── 来源状态 ─────────────────────────────

const TABLE_OF: Record<MaterialType, string> = {
  project: 'projects',
  task: 'tasks',
  block: 'time_blocks',
  session: 'work_sessions',
  entry: 'entries',
}

/**
 * 快照里每条来源现在的状态（AT-19）：对象不在了是「已删除」，更新时间和快照里的不同是「已修改」，否则正常。
 * 快照只存引用和更新时间，显示时按 ID 查当前对象（7.3）。复盘、规划的来源芯片也用它。
 */
export function sourceStatuses(db: DatabaseSync, refs: readonly MaterialRef[]): Array<{ ref: MaterialRef; status: SourceStatus }> {
  const current = new Map<string, number>()
  for (const type of MATERIAL_TYPES) {
    const ids = refs.filter(ref => ref.type === type).map(ref => ref.id)
    if (ids.length === 0) continue
    for (const row of many(db, `SELECT id, updated_at FROM ${TABLE_OF[type]} WHERE id ${IN_LIST}`, JSON.stringify(ids))) {
      current.set(`${type}:${str(row, 'id')}`, int(row, 'updated_at'))
    }
  }
  return refs.map((ref) => {
    const updatedAt = current.get(`${ref.type}:${ref.id}`)
    const status: SourceStatus = updatedAt === undefined ? 'deleted' : updatedAt === ref.updatedAt ? 'ok' : 'modified'
    return { ref, status }
  })
}

// ───────────────────────────── 服务 ─────────────────────────────

export interface MaterialsDeps {
  ctx: DomainContext
  /** 读材料之前比对未结束会话的活动间隔（见 build）。 */
  sessions: Pick<SessionService, 'gateOpenSession'>
  /** 小程序当前的界面语言（范围标签用）。 */
  locale: () => Locale
  /** 选定 Host 推来的材料预算（AppStatus.materialBudget）。 */
  budget: () => number
}

/** 按当前数据组装好的材料（发送时用）。 */
export interface BuiltMaterials {
  scope: Scope
  key: string
  label: string
  /** 生效的排除项：这个范围记住的 ∪ 这次的。 */
  exclusions: Set<Id>
  /**
   * 发送时记下的排除项：这个范围记住的 ∪ 这次排除的里现在确实在范围里的。
   * 坑：面板切换「含收件箱」「含无项目任务」时保留这一轮的排除项（10.1），取消勾选后里面可能有这个范围看不到的 ID。
   * 记进这个范围的键，面板上数不到它，「全部恢复」却会把它一起清掉。
   */
  toRemember: Set<Id>
  excludeTypes: MaterialType[]
  rows: MaterialRows
  result: BuildResult
}

function parseIdList(json: string | null): Id[] {
  if (json === null) return []
  try {
    const value: unknown = JSON.parse(json)
    return Array.isArray(value) ? value.filter((id): id is Id => typeof id === 'string' && id !== '') : []
  } catch {
    return []
  }
}

export function materialService(deps: MaterialsDeps) {
  const { ctx } = deps
  const { db } = ctx

  /** 预算：Host 推来的值不合理时退回默认值（预算只会让材料变少，不会多发）。 */
  function budget(): number {
    const value = deps.budget()
    return Number.isInteger(value) && value > 0 ? value : MATERIAL_BUDGET.default
  }

  /** 这个范围记住的排除项：scopeMemoryKeys 给出的每个键上记的取并集。 */
  function remembered(scope: Scope): Set<Id> {
    return new Set(scopeMemoryKeys(scope).flatMap(key => parseIdList(
      strOrNull(one(db, 'SELECT excluded_json FROM scope_memory WHERE scope_key = ?', key) ?? {}, 'excluded_json'),
    )))
  }

  /** 记下这个范围的排除项（发送时调用，在调用方的事务里）。排除项为空时删掉这一行。 */
  function rememberExclusions(key: string, ids: Iterable<Id>): void {
    const list = [...new Set(ids)].sort()
    if (list.length === 0) {
      exec(db, 'DELETE FROM scope_memory WHERE scope_key = ?', key)
      return
    }
    exec(db, `INSERT INTO scope_memory (scope_key, excluded_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (scope_key) DO UPDATE SET excluded_json = excluded.excluded_json, updated_at = excluded.updated_at`,
    key, JSON.stringify(list), ctx.now())
  }

  /** 校验请求、按当前数据收集并组装（预览和发送共用）。 */
  function build(request: MaterialRequest): BuiltMaterials & { options: BuildOptions } {
    ensure(MATERIAL_REQUEST_CHECK, request)
    const scope = normalizeScope(request.scope)
    requireScope(db, scope)
    // 先比对一次活动间隔（9.7「核对以时间戳为准」，N-09）。电脑醒来后第一次心跳之前（最多 30 秒）未结束的会话还没置为待核对，
    // 这时收集会把休眠算成工作时长，写进复盘快照后改不回来，如实写的时长反而被标成不符。这里和心跳一样置标记、弹核对框
    deps.sessions.gateOpenSession()
    const key = scopeKey(scope)
    const stored = remembered(scope)
    const exclusions = new Set<Id>([...stored, ...request.exclusions])
    const excludeTypes = MATERIAL_TYPES.filter(type => request.excludeTypes.includes(type))
    const tz = ctx.tz()
    const now = ctx.now()
    const rows = collectScopeRows(db, scope, tz, now)
    const inScope = new Set(rowIds(rows))
    const toRemember = new Set<Id>([...stored, ...request.exclusions.filter(id => inScope.has(id))])
    const locale = deps.locale()
    const label = scopeLabelOf(db, scope, locale)
    // 发给模型的标签不点名被排除的对象（红线 4、D19）：逐条排除的，加上整类排除时这一类的全部项目、任务。
    // 本地快照和界面上继续用完整标签，用户要认得出这是哪个范围
    const hidden = new Set<Id>(exclusions)
    if (excludeTypes.includes('project')) for (const row of rows.projects) hidden.add(row.id)
    if (excludeTypes.includes('task')) for (const row of rows.tasks) hidden.add(row.id)
    const options: BuildOptions = {
      scope,
      scopeLabel: label,
      modelScopeLabel: scopeLabelOf(db, scope, locale, hidden),
      rows,
      exclusions,
      excludeTypes: new Set(excludeTypes),
      truncate: request.truncate,
      budget: budget(),
      tz,
      now,
      range: scopeRange(scope),
    }
    return { scope, key, label, exclusions, toRemember, excludeTypes, rows, result: buildPackage(options), options }
  }

  /** 预览面板的数据（X-01）：按类型分组的全部候选（带排除标记）、统计、预算、超限与截取、记住的排除项。 */
  function preview(request: MaterialRequest): MaterialPreview {
    const built = build(request)
    const { result, rows, scope } = built
    const present = new Set(rowIds(rows))
    return {
      scopeKey: built.key,
      scopeLabel: built.label,
      groups: previewGroups(built.options),
      excludedTypes: built.excludeTypes,
      stats: result.package.stats,
      budget: result.package.budget,
      overBudget: result.overBudget,
      // 超限时最新优先截取会去掉的条目（没选截取时也给出，界面据此说明「将去掉 N 条」）
      truncated: result.truncated,
      // 排除之后还剩的过程记录为零：复盘、教练只能根据计划和统计讨论（V-01、AT-17 的提前提示）
      noEntries: result.package.stats.entries.total === 0,
      // 只数现在还在范围里的：对象删掉以后，记住的 ID 不再算作「排除了什么」
      rememberedExclusions: [...remembered(scope)].filter(id => present.has(id)).length,
      ...(scope.kind === 'range' && scope.includeNoProject !== true
        ? { noProjectActivity: noProjectActivity(db, scope.from, scope.to, built.options.tz, built.options.now) }
        : {}),
    }
  }

  /**
   * 一键恢复这个范围记住的排除项（X-01）：读的时候看哪些键，这里就清哪些键，否则勾了「含无项目任务」时恢复之后还是排除着。
   * 不勾的范围只清自己的键：勾选时排除的无项目任务条目在它的面板上看不到，不能跟着一起放开。
   */
  function restoreExclusions(params: { scope: Scope }): Record<string, never> {
    ensure(RESTORE_CHECK, params)
    const keys = scopeMemoryKeys(normalizeScope(params.scope))
    write(ctx, [], () => {
      for (const key of keys) exec(db, 'DELETE FROM scope_memory WHERE scope_key = ?', key)
    })
    return {}
  }

  return { preview, restoreExclusions, build, remembered, rememberExclusions, budget }
}

export type MaterialService = ReturnType<typeof materialService>
