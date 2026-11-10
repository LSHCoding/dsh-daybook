// 范围与材料包的数据库一半（需求 X-01、X-02；design-spec 10.1、10.2）：按范围查库收集材料行，交给 shared/materials.ts 组装。
// - 收集规则逐条照 10.1 的表：任务（项目意图、任务、它的时间块和会话、task_id 是它的记录）；项目（意图、全部任务含已归档、
//   这些任务的时间块和会话、project_id 是它的记录）；日期范围（勾选项目的意图、范围内有块 / 会话 / 记录 / 截止日期的任务、
//   这些任务在范围内的块、与范围有交集的会话、勾选项目在范围内的记录，可加范围内的收件箱记录）；项目 + 日期范围同上只取一个项目。
// - 忙碌块从不进材料（它不属于任何项目，标题可能是无关的会议名，D16）：所有块的查询都限定 kind = 'task'。
// - 排除项按范围键记在 scope_memory 里：同一范围后续请求自动带上（与这次的排除取并集），预览里可一键恢复；发送时记下（X-01）。
// - 预算取选定 Host 推来的 materialBudget（AppStatus），没有 Host 时 24,000（D17）。
// - 发送（开对话、生成复盘）时按当前数据重新收集，排除项按 ID 保留（X-01 边界）：build 每次都重新查库。
// 日志只记数量，不记任何标题、正文。

import type { DatabaseSync } from 'node:sqlite'
import { DaybookError } from '../../../shared/errors.ts'
import { idKind } from '../../../shared/ids.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import {
  buildPackage, previewGroups, scopeKey, type BlockRow, type BuildOptions, type BuildResult, type EntryRow, type MaterialRows,
  type ProjectRow, type SessionRow, type TaskRow,
} from '../../../shared/materials.ts'
import { MATERIAL_BUDGET } from '../../../shared/panel.ts'
import { dayRange } from '../../../shared/time.ts'
import type {
  Id, LocalDate, MaterialItem, MaterialPreview, MaterialRef, MaterialRequest, MaterialType, Scope, SourceStatus, TaskStatus,
} from '../../../shared/types.ts'
import { v, type Check } from '../../../shared/validate.ts'
import { MATERIAL_TYPES } from './ai/records.ts'
import { tAi } from './ai/strings.ts'
import { write, type DomainContext } from './context.ts'
import { ensure, idOf, isRealLocalDate } from './params.ts'
import { SOURCE_KINDS, TASK_STATUSES } from './rows.ts'
import { exec, int, intOrNull, many, one, oneOf, str, strOrNull, type Param } from './sql.ts'

// ───────────────────────────── 参数 ─────────────────────────────

const REAL_DATE: Check = v.test(value => typeof value === 'string' && isRealLocalDate(value))

/** 范围的形状（ID 前缀、真实存在的日历日）。各对象是否存在由 requireScope 再查。 */
export const SCOPE_CHECK: Check = v.union('kind', {
  'task': v.object({ kind: v.literal('task'), taskId: idOf('task') }),
  'project': v.object({ kind: v.literal('project'), projectId: idOf('project') }),
  'range': v.object({
    kind: v.literal('range'), from: REAL_DATE, to: REAL_DATE, projectIds: v.array(idOf('project'), { max: 1_000 }), includeInbox: v.boolean(),
  }),
  'project-range': v.object({ kind: v.literal('project-range'), projectId: idOf('project'), from: REAL_DATE, to: REAL_DATE }),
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

/** 一个范围的可读标签（10.1）：存进快照，也放在发给模型的载荷里（只在边界标记块内）。 */
export function scopeLabelOf(db: DatabaseSync, scope: Scope, locale: Locale): string {
  const projectName = (id: Id): string => strOrNull(one(db, 'SELECT name FROM projects WHERE id = ?', id) ?? {}, 'name') ?? ''
  switch (scope.kind) {
    case 'task': {
      const title = strOrNull(one(db, 'SELECT title FROM tasks WHERE id = ?', scope.taskId) ?? {}, 'title') ?? ''
      return tAi(locale, 'scope.task', { task: title })
    }
    case 'project':
      return tAi(locale, 'scope.project', { project: projectName(scope.projectId) })
    case 'project-range':
      return tAi(locale, 'scope.projectRange', { project: projectName(scope.projectId), from: scope.from, to: scope.to })
    case 'range': {
      const separator = tAi(locale, 'scope.separator')
      // 项目不多时列出名字，多了只给个数，标签不至于太长
      const names = scope.projectIds.length <= 3 ? scope.projectIds.map(projectName) : [tAi(locale, 'scope.projectCount', { count: scope.projectIds.length })]
      if (scope.includeInbox) names.push(tAi(locale, 'scope.inbox'))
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
  // 忙碌块（kind = 'busy'）从不进材料（D16）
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

function sessionRows(db: DatabaseSync, now: number, where: string, params: readonly Param[]): SessionRow[] {
  // 时长 = 各运行区间之和，未结束的区间算到现在（R-01）；MAX(0, …) 挡住时钟回拨写出的倒序区间
  return many(db, `SELECT s.id, s.task_id, t.title AS t_title, t.project_id, p.name AS p_name, s.started_at, s.ended_at, s.pause_count,
      s.updated_at,
      (SELECT COALESCE(SUM(MAX(0, COALESCE(i.end_at, ?) - i.start_at)), 0) FROM session_intervals i WHERE i.session_id = s.id) AS duration_ms
    FROM work_sessions s JOIN tasks t ON t.id = s.task_id LEFT JOIN projects p ON p.id = t.project_id
    WHERE ${where} ORDER BY s.started_at, s.id`, now, ...params)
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

function emptyRows(): MaterialRows {
  return { projects: [], tasks: [], blocks: [], sessions: [], entries: [] }
}

/** 按范围收集材料行（10.1 的表），还没排除、没截取。 */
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
      return rangeRows(db, scope.projectIds, scope.from, scope.to, scope.includeInbox, tz, now)
    case 'project-range':
      return rangeRows(db, [scope.projectId], scope.from, scope.to, false, tz, now)
  }
}

/** 日期范围（含首尾两天，按本机日历日，7.4）。 */
function rangeRows(
  db: DatabaseSync,
  projectIds: readonly Id[],
  from: LocalDate,
  to: LocalDate,
  includeInbox: boolean,
  tz: string,
  now: number,
): MaterialRows {
  const ids = JSON.stringify(projectIds)
  const { start, end } = dayRange(from, to, tz)
  // 范围里「有东西」的任务：时间块、会话与范围有交集，记录在范围内，或截止日期落在范围里
  const tasks = taskRows(db, `t.project_id ${IN_LIST} AND (
      (t.due_date IS NOT NULL AND t.due_date >= ? AND t.due_date <= ?)
      OR EXISTS (SELECT 1 FROM time_blocks b WHERE b.task_id = t.id AND b.kind = 'task' AND b.start_at < ? AND b.end_at > ?)
      OR EXISTS (SELECT 1 FROM work_sessions s WHERE s.task_id = t.id AND s.started_at < ? AND COALESCE(s.ended_at, ?) > ?)
      OR EXISTS (SELECT 1 FROM entries e WHERE e.task_id = t.id AND e.recorded_at >= ? AND e.recorded_at < ?))`,
  [ids, from, to, end, start, end, now, start, start, end])
  return {
    projects: projectRows(db, `id ${IN_LIST}`, [ids]),
    tasks,
    blocks: blockRows(db, `t.project_id ${IN_LIST} AND b.start_at < ? AND b.end_at > ?`, [ids, end, start]),
    sessions: sessionRows(db, now, `t.project_id ${IN_LIST} AND s.started_at < ? AND COALESCE(s.ended_at, ?) > ?`, [ids, end, now, start]),
    entries: entryRows(db, `(e.project_id ${IN_LIST} OR (? = 1 AND e.project_id IS NULL AND e.task_id IS NULL))
      AND e.recorded_at >= ? AND e.recorded_at < ?`, [ids, includeInbox ? 1 : 0, start, end]),
  }
}

/** 按 ID 读一组对象的当前版本（工具的可读集合：快照里的对象及其当前版本，10.4）。不存在的 ID 直接跳过。 */
export function rowsByIds(db: DatabaseSync, ids: Iterable<Id>, now: number): MaterialRows {
  const byType = new Map<string, Id[]>()
  for (const id of ids) {
    const kind = idKind(id)
    if (kind === null) continue
    const list = byType.get(kind) ?? []
    list.push(id)
    byType.set(kind, list)
  }
  const json = (kind: string): string | null => {
    const list = byType.get(kind)
    return list === undefined || list.length === 0 ? null : JSON.stringify(list)
  }
  const rows = emptyRows()
  const projects = json('project')
  if (projects !== null) rows.projects = projectRows(db, `id ${IN_LIST}`, [projects])
  const tasks = json('task')
  if (tasks !== null) rows.tasks = taskRows(db, `t.id ${IN_LIST}`, [tasks])
  const blocks = json('block')
  if (blocks !== null) rows.blocks = blockRows(db, `b.id ${IN_LIST}`, [blocks])
  const sessions = json('session')
  if (sessions !== null) rows.sessions = sessionRows(db, now, `s.id ${IN_LIST}`, [sessions])
  const entries = json('entry')
  if (entries !== null) rows.entries = entryRows(db, `e.id ${IN_LIST}`, [entries])
  return rows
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

  /** 这个范围记住的排除项。 */
  function remembered(key: string): Set<Id> {
    return new Set(parseIdList(strOrNull(one(db, 'SELECT excluded_json FROM scope_memory WHERE scope_key = ?', key) ?? {}, 'excluded_json')))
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
    const key = scopeKey(scope)
    const exclusions = new Set<Id>([...remembered(key), ...request.exclusions])
    const excludeTypes = MATERIAL_TYPES.filter(type => request.excludeTypes.includes(type))
    const tz = ctx.tz()
    const now = ctx.now()
    const rows = collectScopeRows(db, scope, tz, now)
    const label = scopeLabelOf(db, scope, deps.locale())
    const options: BuildOptions = {
      scope,
      scopeLabel: label,
      rows,
      exclusions,
      excludeTypes: new Set(excludeTypes),
      truncate: request.truncate,
      budget: budget(),
      tz,
      now,
      range: scopeRange(scope),
    }
    return { scope, key, label, exclusions, excludeTypes, rows, result: buildPackage(options), options }
  }

  /** 预览面板的数据（X-01）：按类型分组的全部候选（带排除标记）、统计、预算、超限与截取、记住的排除项。 */
  function preview(request: MaterialRequest): MaterialPreview {
    const built = build(request)
    const { result, rows } = built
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
      rememberedExclusions: [...remembered(built.key)].filter(id => present.has(id)).length,
    }
  }

  /** 一键恢复这个范围记住的排除项（X-01）。 */
  function restoreExclusions(params: { scope: Scope }): Record<string, never> {
    ensure(RESTORE_CHECK, params)
    const key = scopeKey(normalizeScope(params.scope))
    write(ctx, [], () => {
      exec(db, 'DELETE FROM scope_memory WHERE scope_key = ?', key)
    })
    return {}
  }

  return { preview, restoreExclusions, build, remembered, rememberExclusions, budget }
}

export type MaterialService = ReturnType<typeof materialService>
