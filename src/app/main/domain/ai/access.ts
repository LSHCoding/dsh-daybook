// 工具的可读集合（design-spec 10.4「可读集合」，审查 SEC-08，D15）。范围判定只在数据持有者这一侧做。
// - 默认只有快照里的对象（实际发送的和被截取的）及其当前版本：用户在预览里见过、同意发送的那些；
// - 对话开始后新增的材料只有在用户打开「允许读取对话开始后新增的材料」时才可读；
// - 排除项永远不可读：开对话时排除的对象、整类排除的类型，排除任务时连带它的时间块、会话、记录（审查 SEC-03）。
// 每次工具调用都按当前数据重新判定（分页的 cursor 只记位置，不记范围）。

import type { DatabaseSync } from 'node:sqlite'
import type { MaterialRows } from '../../../../shared/materials.ts'
import type { Id, MaterialSnapshot, MaterialType, Scope } from '../../../../shared/types.ts'
import { collectScopeRows, rowsByIds } from '../materials.ts'
import type { ConversationRecord } from './records.ts'

/** 已附加范围的对话记录：范围和快照都在。 */
export interface AttachedRecord extends ConversationRecord {
  scope: Scope
  snapshot: MaterialSnapshot
}

export function asAttached(record: ConversationRecord): AttachedRecord | null {
  const { scope, snapshot } = record
  return scope === null || snapshot === null ? null : { ...record, scope, snapshot }
}

/** 按当前数据算出可读的对象，返回它们的当前版本（按项目、任务、时间块、会话、记录分组，各自按时间和 ID 排好）。 */
export function readableRows(db: DatabaseSync, record: AttachedRecord, tz: string, now: number): MaterialRows {
  const { snapshot } = record
  const excluded = new Set(snapshot.excluded.map(ref => ref.id))
  const ids = new Set<Id>()
  for (const ref of [...snapshot.items, ...snapshot.truncated]) {
    if (!excluded.has(ref.id)) ids.add(ref.id)
  }
  if (record.includeNew) {
    const known = new Set([...snapshot.items, ...snapshot.truncated, ...snapshot.excluded].map(ref => ref.id))
    const types = new Set<MaterialType>(record.excludeTypes)
    const consider = (type: MaterialType, id: Id, taskId: Id | null): void => {
      if (known.has(id) || types.has(type) || excluded.has(id)) return
      // 排除任务连带它的时间块、会话、记录：之后新增在这个任务下的也一样（shared/materials.ts 的 isExcluded 同一规则）
      if (taskId !== null && type !== 'task' && type !== 'project' && excluded.has(taskId)) return
      ids.add(id)
    }
    const current = collectScopeRows(db, record.scope, tz, now)
    for (const row of current.projects) consider('project', row.id, null)
    for (const row of current.tasks) consider('task', row.id, row.id)
    for (const row of current.blocks) consider('block', row.id, row.taskId)
    for (const row of current.sessions) consider('session', row.id, row.taskId)
    for (const row of current.entries) consider('entry', row.id, row.taskId)
  }
  return rowsByIds(db, ids, now)
}
