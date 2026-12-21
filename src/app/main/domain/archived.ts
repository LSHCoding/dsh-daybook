// 「已归档即只读」的判断只写在这里（审查架构建议第 4 条）。
// 任务自己归档了，或者它所在的项目归档了，任务都按已归档处理：从日常列表隐藏，界面上只读，不能再挂新的会话、时间块、记录，
// 外部 Agent 也不能改它。以前各服务各查一遍 t.archived_at 和 p.archived_at，改任务、改状态这条路径漏了项目归档（审查 #27）。
// 各服务、建议评估、MCP 投影都调这里，不要再自己拼这两列的判断。
// 两者的区别只在「怎么解除」：任务自己归档的可以单独取消归档；项目归档的要先在 daybook 里取消项目归档，取消任务归档没有可见效果。

import type { DatabaseSync } from 'node:sqlite'
import { DaybookError } from '../../../shared/errors.ts'
import type { Id } from '../../../shared/types.ts'
import { intOrNull, one, type Row } from './sql.ts'

export interface TaskArchiveState {
  /** 任务自己的 archived_at 不为空。 */
  taskArchived: boolean
  /** 任务所在的项目已归档（没有项目时为 false）。 */
  projectArchived: boolean
}

/** 任务是否按已归档（只读）处理。 */
export function isTaskArchived(state: TaskArchiveState): boolean {
  return state.taskArchived || state.projectArchived
}

/** 从一行里取归档状态：行里要有任务的 archived_at 和 LEFT JOIN 出来的 p_archived_at（列名可以改）。 */
export function archiveStateOfRow(row: Row, taskColumn = 'archived_at', projectColumn = 'p_archived_at'): TaskArchiveState {
  return { taskArchived: intOrNull(row, taskColumn) !== null, projectArchived: intOrNull(row, projectColumn) !== null }
}

/** 按 ID 查任务的归档状态；任务不存在时为 null。 */
export function taskArchiveState(db: DatabaseSync, taskId: Id): TaskArchiveState | null {
  const row = one(db, `SELECT t.archived_at, p.archived_at AS p_archived_at FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
    WHERE t.id = ?`, taskId)
  return row === undefined ? null : archiveStateOfRow(row)
}

/** 已归档时对应的错误：任务自己归档报 daybook/task/archived，否则项目归档报 daybook/project/archived；可写时为 null。 */
export function archivedError(state: TaskArchiveState): DaybookError | null {
  if (state.taskArchived) return new DaybookError('daybook/task/archived')
  if (state.projectArchived) return new DaybookError('daybook/project/archived')
  return null
}
