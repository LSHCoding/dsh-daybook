// 项目笔记（V0.1.5）：标题加 Markdown 正文，属于一个项目。
// 归档项目的笔记只读：新建、修改、删除都报 daybook/project/archived，读取不受影响；要改先取消归档。
// 这一版笔记不进全文索引、时间线、AI 材料，也不经 MCP 和 Host 工具暴露；日志里不写标题和正文。

import { DaybookError } from '../../../shared/errors.ts'
import type { Id, Note } from '../../../shared/types.ts'
import { v } from '../../../shared/validate.ts'
import { newId } from '../store/ids.ts'
import { write, type DomainContext } from './context.ts'
import { dropNul, ensure, idOf, LIMITS } from './params.ts'
import { NOTE_COLUMNS, noteFromRow } from './rows.ts'
import { exec, intOrNull, many, one } from './sql.ts'

const SELECT_NOTE = `SELECT ${NOTE_COLUMNS.join(', ')} FROM notes`

const LIST_CHECK = v.object({ projectId: idOf('project') })
const ID_CHECK = v.object({ id: idOf('note') })
const CREATE_CHECK = v.object({
  projectId: idOf('project'),
  title: v.string({ max: LIMITS.title }),
  body: v.optional(v.string({ max: LIMITS.body })),
})
const UPDATE_CHECK = v.object({
  id: idOf('note'),
  title: v.optional(v.string({ max: LIMITS.title })),
  body: v.optional(v.string({ max: LIMITS.body })),
})

function requireTitle(title: string): string {
  const trimmed = dropNul(title).trim()
  if (trimmed === '') throw new DaybookError('daybook/note/title-required')
  return trimmed
}

export function noteService(ctx: DomainContext) {
  const { db } = ctx

  function find(id: Id): Note | null {
    const row = one(db, `${SELECT_NOTE} WHERE id = ?`, id)
    return row === undefined ? null : noteFromRow(row)
  }

  function load(id: Id): Note {
    const note = find(id)
    if (note === null) throw new DaybookError('daybook/not-found', 'note')
    return note
  }

  /** 笔记要放进的项目：存在且未归档。 */
  function requireActiveProject(projectId: Id): void {
    const row = one(db, 'SELECT archived_at FROM projects WHERE id = ?', projectId)
    if (row === undefined) throw new DaybookError('daybook/not-found', 'project')
    if (intOrNull(row, 'archived_at') !== null) throw new DaybookError('daybook/project/archived')
  }

  function list(params: { projectId: Id }): Note[] {
    ensure(LIST_CHECK, params)
    // 同一毫秒更新的按创建顺序的倒序排，id 兜底让顺序稳定
    return many(db, `${SELECT_NOTE} WHERE project_id = ? ORDER BY updated_at DESC, created_at DESC, id DESC`, params.projectId).map(noteFromRow)
  }

  function get(params: { id: Id }): Note {
    ensure(ID_CHECK, params)
    return load(params.id)
  }

  function create(params: { projectId: Id; title: string; body?: string }): Note {
    ensure(CREATE_CHECK, params)
    const title = requireTitle(params.title)
    const body = dropNul(params.body ?? '')
    return write(ctx, ['notes'], () => {
      requireActiveProject(params.projectId)
      const now = ctx.now()
      const id = newId('note')
      exec(db, 'INSERT INTO notes (id, project_id, title, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        id, params.projectId, title, body, now, now)
      return load(id)
    })
  }

  function update(params: { id: Id; title?: string; body?: string }): Note {
    ensure(UPDATE_CHECK, params)
    const title = params.title === undefined ? undefined : requireTitle(params.title)
    return write(ctx, [], (also) => {
      const current = load(params.id)
      requireActiveProject(current.projectId)
      const next = { title: title ?? current.title, body: params.body === undefined ? current.body : dropNul(params.body) }
      // 内容没变时不写、不通知，也不动更新时间（排序按更新时间，空保存不该把笔记顶到最前）
      if (next.title === current.title && next.body === current.body) return current
      exec(db, 'UPDATE notes SET title = ?, body = ?, updated_at = ? WHERE id = ?', next.title, next.body, ctx.now(), current.id)
      also('notes')
      return load(current.id)
    })
  }

  function remove(params: { id: Id }): Record<string, never> {
    ensure(ID_CHECK, params)
    return write(ctx, [], (also) => {
      // 删除不存在的笔记是空操作，不通知界面刷新
      const current = find(params.id)
      if (current === null) return {}
      requireActiveProject(current.projectId)
      exec(db, 'DELETE FROM notes WHERE id = ?', current.id)
      also('notes')
      return {}
    })
  }

  return { list, get, create, update, remove }
}

export type NoteService = ReturnType<typeof noteService>
