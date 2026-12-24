// 项目（T-01）必填名称，同名允许但提示。归档只写 archived_at（AT-27）。

import { DaybookError } from '../../../shared/errors.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { localDateOf } from '../../../shared/time.ts'
import { PROJECT_COLOR_COUNT, type Id, type Project, type ProjectDetail, type ProjectFolder } from '../../../shared/types.ts'
import { v } from '../../../shared/validate.ts'
import { newId } from '../store/ids.ts'
import { ROUTINE_ASSIGN_PENDING_KEY, ROUTINE_PROJECT_KEY } from '../store/schema.ts'
import { write, type DomainContext } from './context.ts'
import { taskListItems } from './loaders.ts'
import { dropNul, ensure, ensureEmpty, idOf, LIMITS } from './params.ts'
import { PROJECT_COLUMNS, projectFromRow } from './rows.ts'
import { joinFields, normalizeText, upsertIndex } from './search-index.ts'
import { exec, int, many, one, str } from './sql.ts'
import { projectTimeline } from './timeline.ts'

const SELECT_PROJECT = `SELECT ${PROJECT_COLUMNS.join(', ')} FROM projects`

const LIST_CHECK = v.object({ includeArchived: v.optional(v.boolean()) })
const ID_CHECK = v.object({ id: idOf('project') })
const COLOR_CHECK = v.optional(v.number({ integer: true, min: 0, max: PROJECT_COLOR_COUNT - 1 }))
const FOLDER_ID_CHECK = v.optional(v.nullable(idOf('projectFolder')))
const CREATE_CHECK = v.object({
  name: v.string({ max: LIMITS.title }),
  intent: v.optional(v.string({ max: LIMITS.text })),
  color: COLOR_CHECK,
  folderId: FOLDER_ID_CHECK,
})
const UPDATE_CHECK = v.object({
  id: idOf('project'),
  name: v.optional(v.string({ max: LIMITS.title })),
  intent: v.optional(v.string({ max: LIMITS.text })),
  color: COLOR_CHECK,
  folderId: FOLDER_ID_CHECK,
})
const CREATE_FOLDER_CHECK = v.object({ name: v.string({ max: LIMITS.title }) })
const RENAME_FOLDER_CHECK = v.object({ id: idOf('projectFolder'), name: v.string({ max: LIMITS.title }) })
const DELETE_FOLDER_CHECK = v.object({ id: idOf('projectFolder') })

const ROUTINE_PROJECT_NAMES: Readonly<Record<Locale, string>> = { zh: '生活', en: 'Life' }
/** 「生活」用色板的绿色（tokens.css 的 --db-pc-1）。 */
const ROUTINE_PROJECT_COLOR = 1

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
      timeline: projectTimeline(ctx, project.id),
      duplicateName: hasDuplicateName(ctx, project.name, project.id),
      planned: plannedOf(project.id),
    }
  }

  /** 项目任务（含已完成、已归档的）的计划块个数和总时长，一条 SQL，耗时不随全库的时间块增长。 */
  function plannedOf(projectId: Id): { count: number; durationMs: number } {
    const row = one(db, `SELECT COUNT(*) AS n, COALESCE(SUM(b.end_at - b.start_at), 0) AS ms
      FROM time_blocks b JOIN tasks t ON t.id = b.task_id WHERE t.project_id = ?`, projectId)
    const found = row ?? { n: 0, ms: 0 }
    return { count: int(found, 'n'), durationMs: int(found, 'ms') }
  }

  function requireFolder(folderId: Id | null): void {
    if (folderId !== null && one(db, 'SELECT 1 FROM project_folders WHERE id = ?', folderId) === undefined) {
      throw new DaybookError('daybook/not-found', 'projectFolder')
    }
  }

  function listFolders(params?: Record<string, never>): ProjectFolder[] {
    ensureEmpty(params)
    return many(db, 'SELECT id, name FROM project_folders ORDER BY name, id').map(row => ({ id: str(row, 'id'), name: str(row, 'name') }))
  }

  function createFolder(params: { name: string }): ProjectFolder {
    ensure(CREATE_FOLDER_CHECK, params)
    const name = dropNul(params.name).trim()
    if (name === '') throw new DaybookError('daybook/invalid-params', 'name')
    return write(ctx, ['projects'], () => {
      const id = newId('projectFolder')
      exec(db, 'INSERT INTO project_folders (id, name) VALUES (?, ?)', id, name)
      return { id, name }
    })
  }

  function renameFolder(params: { id: Id; name: string }): ProjectFolder {
    ensure(RENAME_FOLDER_CHECK, params)
    const name = dropNul(params.name).trim()
    if (name === '') throw new DaybookError('daybook/invalid-params', 'name')
    return write(ctx, ['projects'], () => {
      const { changes } = exec(db, 'UPDATE project_folders SET name = ? WHERE id = ?', name, params.id)
      if (changes === 0) throw new DaybookError('daybook/not-found', 'projectFolder')
      return { id: params.id, name }
    })
  }

  function deleteFolder(params: { id: Id }): Record<string, never> {
    ensure(DELETE_FOLDER_CHECK, params)
    return write(ctx, [], (also) => {
      // 外键的 ON DELETE SET NULL 只清除项目的文件夹归属，与删除文件夹在同一事务内完成。
      const { changes } = exec(db, 'DELETE FROM project_folders WHERE id = ?', params.id)
      if (changes > 0) also('projects')
      return {}
    })
  }

  function create(params: {
    name: string
    intent?: string
    color?: number
    folderId?: Id | null
  }): { project: Project; duplicateName: boolean } {
    ensure(CREATE_CHECK, params)
    const name = requireName(params.name)
    const intent = dropNul(params.intent ?? '')
    const folderId = params.folderId ?? null
    return write(ctx, ['projects'], () => {
      requireFolder(folderId)
      const now = ctx.now()
      const id = newId('project')
      const duplicateName = hasDuplicateName(ctx, name, null)
      // 默认色按已有项目数轮流分配，显式设置时直接使用所选颜色。
      const color = params.color ?? (int(one(db, 'SELECT COUNT(*) AS n FROM projects') ?? { n: 0 }, 'n') % PROJECT_COLOR_COUNT)
      exec(db, `INSERT INTO projects (id, name, intent, color, folder_id, archived_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`, id, name, intent, color, folderId, now, now)
      upsertIndex(db, 'project', id, joinFields(name, intent))
      return { project: loadProject(ctx, id), duplicateName }
    })
  }

  function update(params: { id: Id; name?: string; intent?: string; color?: number; folderId?: Id | null }): Project {
    ensure(UPDATE_CHECK, params)
    const name = params.name === undefined ? undefined : requireName(params.name)
    return write(ctx, ['projects'], () => {
      const current = loadProject(ctx, params.id)
      const currentFolderId = current.folderId ?? null
      const next = {
        name: name ?? current.name,
        intent: params.intent === undefined ? current.intent : dropNul(params.intent),
        color: params.color ?? current.color,
        folderId: params.folderId === undefined ? currentFolderId : params.folderId,
      }
      const contentChanged = next.name !== current.name || next.intent !== current.intent
      if (!contentChanged && next.color === current.color && next.folderId === currentFolderId) return current
      if (next.folderId !== currentFolderId) requireFolder(next.folderId)
      // 材料快照以 updated_at 判断内容有没有变化；换颜色和移动文件夹只涉及界面。
      exec(db, 'UPDATE projects SET name = ?, intent = ?, color = ?, folder_id = ?, updated_at = ? WHERE id = ?',
        next.name, next.intent, next.color, next.folderId, contentChanged ? ctx.now() : current.updatedAt, current.id)
      if (contentChanged) upsertIndex(db, 'project', current.id, joinFields(next.name, next.intent))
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

  /**
   * 打开数据库、恢复之后的步骤（V0.1.5），可以反复跑：
   * - meta 里没有「生活」项目的键，或键指向的项目已经不在了，先找未归档的同名项目复用，找不到就按当前语言建一个，记下 ID。键在、项目在就不动：
   *   用户改名、归档了这个项目都不重建。迁移里做不了，因为项目名要按小程序的语言取。全量清除换的是新库（meta 为空），会重新建。
   * - 只有带「待挂」标记时（版本 8 迁移、恢复旧备份时原来有忙碌块）才把没挂项目的日常块挂上去，挂完删标记
   *   （维护者决定旧忙碌块全部归到「生活」）。别的时候没挂项目的日常块是用户自己的选择，不改写（红线 1）。
   */
  function ensureRoutineProject(locale: Locale): void {
    const current = one(db, 'SELECT p.id FROM meta m JOIN projects p ON p.id = m.value WHERE m.key = ?', ROUTINE_PROJECT_KEY)
    const pending = one(db, 'SELECT 1 FROM meta WHERE key = ?', ROUTINE_ASSIGN_PENDING_KEY) !== undefined
    if (current !== undefined && !pending) return
    write(ctx, ['projects', 'blocks'], () => {
      let projectId = current === undefined ? null : str(current, 'id')
      if (projectId === null) {
        // 用户在 V0.1.5 之前自己建过同名项目时直接用它（最早建的未归档那一个），不再建第二个「生活」，
        // 旧日常块也就挂到用户自己的项目上；找不到才新建。
        const same = one(db, 'SELECT id FROM projects WHERE name = ? AND archived_at IS NULL ORDER BY created_at, id LIMIT 1', ROUTINE_PROJECT_NAMES[locale])
        projectId = same === undefined
          ? create({ name: ROUTINE_PROJECT_NAMES[locale], color: ROUTINE_PROJECT_COLOR }).project.id
          : str(same, 'id')
        exec(db, 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', ROUTINE_PROJECT_KEY, projectId)
      }
      if (pending) {
        exec(db, "UPDATE time_blocks SET project_id = ? WHERE kind = 'routine' AND project_id IS NULL", projectId)
        exec(db, 'DELETE FROM meta WHERE key = ?', ROUTINE_ASSIGN_PENDING_KEY)
      }
    })
  }

  /** 新建日常块时预选的项目：「生活」项目；它已归档或已不在（比如原位恢复了别的数据）就不预选。 */
  function routineDefault(params?: Record<string, never>): { projectId: Id | null } {
    ensureEmpty(params)
    const row = one(db, `SELECT p.id FROM meta m JOIN projects p ON p.id = m.value
      WHERE m.key = ? AND p.archived_at IS NULL`, ROUTINE_PROJECT_KEY)
    return { projectId: row === undefined ? null : str(row, 'id') }
  }

  return {
    list, get, create, update, archive, unarchive,
    listFolders, createFolder, renameFolder, deleteFolder,
    ensureRoutineProject, routineDefault,
    find: (id: Id) => findProject(ctx, id),
  }
}

export type ProjectService = ReturnType<typeof projectService>
