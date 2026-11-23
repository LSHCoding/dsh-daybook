// 工具的可读集合（design-spec 10.4「可读集合」，审查 SEC-08，D15）。范围判定只在数据持有者这一侧做。
// - 默认只有快照里的对象（实际发送的和被截取的）及其当前版本：用户在预览里见过、同意发送的那些；
// - 对话开始后新增的材料只有在用户打开「允许读取对话开始后新增的材料」时才可读；
// - 排除项永远不可读：开对话时排除的对象、整类排除的类型，排除任务时连带它的时间块、会话、记录（审查 SEC-03）；
// - 每次工具调用都按当前数据重新收集范围，只留下现在仍在范围里的（分页的 cursor 只记位置，不记范围）。
//   坑：只按快照里的 ID 读当前版本时，对象改了归属（记录改挂到别的项目的任务、时间块换了任务）以后，
//   它的正文和新归属的任务、项目名称会跟着被读出去（AT-13）。移出范围的对象不再可读；
// - 项目只认快照里的：任务范围的任务换到别的项目之后，新项目不算这次对话的范围（它的名称和意图用户没在预览里见过），
//   旧项目也不再是这个任务的项目，两边都不可读；
// - 材料上的所属任务、项目（ID 和标题）只在它们本身可读时才随结果返回（withVisibleOwners），范围外的名字不跟着出去。

import type { DatabaseSync } from 'node:sqlite'
import type { MaterialRows } from '../../../../shared/materials.ts'
import type { Id, MaterialItem, MaterialSnapshot, MaterialType, Scope } from '../../../../shared/types.ts'
import { collectScopeRows, rowIds } from '../materials.ts'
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

/** 按当前数据算出的可读对象。 */
export interface Readable {
  /** 可读对象的当前版本（按项目、任务、时间块、会话、记录分组，各自按时间和 ID 排好）。 */
  rows: MaterialRows
  ids: ReadonlySet<Id>
}

/** 按当前数据重新收集范围，留下可读的对象（规则见文件头）。 */
export function readableSet(db: DatabaseSync, record: AttachedRecord, tz: string, now: number): Readable {
  const { snapshot } = record
  const excluded = new Set(snapshot.excluded.map(ref => ref.id))
  const sent = new Set([...snapshot.items, ...snapshot.truncated].map(ref => ref.id))
  const types = new Set<MaterialType>(record.excludeTypes)
  const readable = (type: MaterialType, id: Id, taskId: Id | null): boolean => {
    if (excluded.has(id) || types.has(type)) return false
    // 排除任务连带它的时间块、会话、记录，按对象现在挂在哪个任务下判断（shared/materials.ts 的 isExcluded 同一规则）：
    // 改挂到被排除的任务下的记录也不可读。整类排除任务时快照里只有当时的任务，对话开始后新建的任务也算在内
    if (taskId !== null && type !== 'task' && type !== 'project' && (excluded.has(taskId) || types.has('task'))) return false
    if (sent.has(id)) return true
    // 新增的材料要用户打开开关；项目从不算新增（见文件头）
    return record.includeNew && type !== 'project'
  }
  const current = collectScopeRows(db, record.scope, tz, now)
  const rows: MaterialRows = {
    projects: current.projects.filter(row => readable('project', row.id, null)),
    tasks: current.tasks.filter(row => readable('task', row.id, row.id)),
    blocks: current.blocks.filter(row => readable('block', row.id, row.taskId)),
    sessions: current.sessions.filter(row => readable('session', row.id, row.taskId)),
    entries: current.entries.filter(row => readable('entry', row.id, row.taskId)),
  }
  return { rows, ids: new Set(rowIds(rows)) }
}

/**
 * 材料项上的所属任务、项目只在它们本身可读时保留：被排除的、对话开始后新建而开关没开的、项目换了的，
 * 它们的 ID 和标题都不随结果返回（被排除对象的 ID 和标题不发，审查 SEC-03）。项目、任务自己那一条照常带着。
 */
export function withVisibleOwners(item: MaterialItem, ids: ReadonlySet<Id>): MaterialItem {
  const { taskId, taskTitle, projectId, projectTitle, ...rest } = item
  const visible: MaterialItem = rest
  if (taskId !== undefined && ids.has(taskId)) {
    visible.taskId = taskId
    if (taskTitle !== undefined) visible.taskTitle = taskTitle
  }
  if (projectId !== undefined && ids.has(projectId)) {
    visible.projectId = projectId
    if (projectTitle !== undefined) visible.projectTitle = projectTitle
  }
  return visible
}

/** 一个所属对象的标题：它可读时才给。 */
export function visibleOwnerTitle(ownerId: Id | null, title: string | null, ids: ReadonlySet<Id>): string | null {
  return ownerId !== null && ids.has(ownerId) ? title : null
}
