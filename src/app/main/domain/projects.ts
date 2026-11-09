// 项目（需求 T-01，design-spec 7.3、8.1）。必填只有名称；同名允许但提示；归档只写 archived_at，不级联（AT-27）。

import { DaybookError } from '../../../shared/errors.ts'
import { localDateOf } from '../../../shared/time.ts'
import type { Id, Project, ProjectDetail } from '../../../shared/types.ts'
import { v } from '../../../shared/validate.ts'
import { newId } from '../store/ids.ts'
import { write, type DomainContext } from './context.ts'
import { taskListItems } from './loaders.ts'
import { dropNul, ensure, idOf, LIMITS } from './params.ts'
import { PROJECT_COLUMNS, projectFromRow } from './rows.ts'
import { joinFields, normalizeText, upsertIndex } from './search-index.ts'
import { exec, int, many, one, str } from './sql.ts'
import { projectTimeline } from './timeline.ts'

/** 项目色调色板的大小：新项目按创建顺序轮流取色（C-01「项目色由程序分配」）。 */
export const PROJECT_COLOR_COUNT = 12

const SELECT_PROJECT = `SELECT ${PROJECT_COLUMNS.join(', ')} FROM projects`

const LIST_CHECK = v.object({ includeArchived: v.optional(v.boolean()) })
const ID_CHECK = v.object({ id: idOf('project') })
const CREATE_CHECK = v.object({ name: v.string({ max: LIMITS.title }), intent: v.optional(v.string({ max: LIMITS.text })) })
const UPDATE_CHECK = v.object({
  id: idOf('project'),
  name: v.optional(v.string({ max: LIMITS.title })),
  intent: v.optional(v.string({ max: LIMITS.text })),
})

export function findProject(ctx: DomainContext, id: Id): Project | null {
  const row = one(ctx.db, `${SELECT_PROJECT} WHERE id = ?`, id)
  return row === undefined ? null : projectFromRow(row)
}

function loadProject(ctx: DomainContext, id: Id): Project {
  const project = findProject(ctx, id)
  if (project === null) throw new DaybookError('daybook/not-found', 'project')
  return project
}

/** 名称是否和别的项目重复（去首尾空白、全角半角与大小写不敏感）。 */
function hasDuplicateName(ctx: DomainContext, name: string, exceptId: Id | null): boolean {
  const key = nameKey(name)
  return many(ctx.db, 'SELECT id, name FROM projects').some(row => str(row, 'id') !== exceptId && nameKey(str(row, 'name')) === key)
}

function nameKey(name: string): string {
  return normalizeText(name.trim())
}

function requireName(name: string): string {
  const trimmed = dropNul(name).trim()
  if (trimmed === '') throw new DaybookError('daybook/project/name-required')
  return trimmed
}

export function projectService(ctx: DomainContext) {
  const { db } = ctx

  function list(params: { includeArchived?: boolean }): Project[] {
    ensure(LIST_CHECK, params)
    const where = params.includeArchived === true ? '' : 'WHERE archived_at IS NULL'
    return many(db, `${SELECT_PROJECT} ${where} ORDER BY archived_at IS NOT NULL, created_at, id`).map(projectFromRow)
  }

  function get(params: { id: Id }): ProjectDetail {
    ensure(ID_CHECK, params)
    const project = loadProject(ctx, params.id)
    const today = localDateOf(ctx.now(), ctx.tz())
    return {
      project,
      // 项目页列出全部任务（含已完成、已归档，由界面分组折叠，T-01）
      tasks: taskListItems(db, today, 't.project_id = ?', [project.id]),
      timeline: projectTimeline(db, project.id),
      duplicateName: hasDuplicateName(ctx, project.name, project.id),
    }
  }

  function create(params: { name: string; intent?: string }): { project: Project; duplicateName: boolean } {
    ensure(CREATE_CHECK, params)
    const name = requireName(params.name)
    const intent = dropNul(params.intent ?? '')
    return write(ctx, ['projects'], () => {
      const now = ctx.now()
      const id = newId('project')
      const duplicateName = hasDuplicateName(ctx, name, null)
      // 没有删除项目的入口（只有归档），按已有项目数轮流取色，颜色依创建顺序稳定
      const count = int(one(db, 'SELECT COUNT(*) AS n FROM projects') ?? { n: 0 }, 'n')
      exec(db, 'INSERT INTO projects (id, name, intent, color, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?)',
        id, name, intent, count % PROJECT_COLOR_COUNT, now, now)
      upsertIndex(db, 'project', id, joinFields(name, intent))
      return { project: loadProject(ctx, id), duplicateName }
    })
  }

  function update(params: { id: Id; name?: string; intent?: string }): Project {
    ensure(UPDATE_CHECK, params)
    const name = params.name === undefined ? undefined : requireName(params.name)
    return write(ctx, ['projects'], () => {
      const current = loadProject(ctx, params.id)
      const next = { name: name ?? current.name, intent: params.intent === undefined ? current.intent : dropNul(params.intent) }
      if (next.name === current.name && next.intent === current.intent) return current
      exec(db, 'UPDATE projects SET name = ?, intent = ?, updated_at = ? WHERE id = ?', next.name, next.intent, ctx.now(), current.id)
      upsertIndex(db, 'project', current.id, joinFields(next.name, next.intent))
      return loadProject(ctx, current.id)
    })
  }

  function archive(params: { id: Id }): { project: Project; hiddenTaskCount: number } {
    ensure(ID_CHECK, params)
    // 项目归档影响任务列表的显示和日历块的「已归档」标记
    return write(ctx, ['projects', 'tasks', 'blocks'], () => {
      const current = loadProject(ctx, params.id)
      if (current.archivedAt === null) {
        // 只写项目自己的 archived_at：任务、时间块、会话、记录一概不动（不级联，T-05）
        const now = ctx.now()
        exec(db, 'UPDATE projects SET archived_at = ?, updated_at = ? WHERE id = ?', now, now, current.id)
      }
      // 一起从日常列表隐藏的未完成任务数（T-01「提示数量」），任务状态不变
      const hidden = one(db, "SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND status != 'done' AND archived_at IS NULL", current.id)
      return { project: loadProject(ctx, current.id), hiddenTaskCount: int(hidden ?? { n: 0 }, 'n') }
    })
  }

  function unarchive(params: { id: Id }): Project {
    ensure(ID_CHECK, params)
    return write(ctx, ['projects', 'tasks', 'blocks'], () => {
      const current = loadProject(ctx, params.id)
      if (current.archivedAt === null) return current
      exec(db, 'UPDATE projects SET archived_at = NULL, updated_at = ? WHERE id = ?', ctx.now(), current.id)
      return loadProject(ctx, current.id)
    })
  }

  return { list, get, create, update, archive, unarchive, find: (id: Id) => findProject(ctx, id) }
}

export type ProjectService = ReturnType<typeof projectService>
