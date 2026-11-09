// 项目与任务的时间线（需求 T-01、T-03、R-05；design-spec 10.1「时间线归属」）。
// - 项目：本项目任务的会话、project_id 是它的记录（含直接挂在项目上的）、归属于它或它的任务的对话、
//   project_ids_json 里有它的复盘（日期范围复盘出现在每个所选项目的时间线上）。
// - 任务：它的会话、task_id 是它的记录、归属于它或快照里有它的对话、
//   任何版本的快照里有这个任务或它的记录的复盘（任务详情的「相关复盘」）。
// M1 阶段对话与复盘的表还是空的，查询先写好，由后续切片写入数据。

import type { DatabaseSync } from 'node:sqlite'
import { DaybookError } from '../../../shared/errors.ts'
import type { ConversationSummary, Id, ReviewSummary, TimelineItem } from '../../../shared/types.ts'
import { v } from '../../../shared/validate.ts'
import type { DomainContext } from './context.ts'
import { conversationSummaries, entryViews, reviewSummaries, sessionViews } from './loaders.ts'
import { ensure, idOf } from './params.ts'
import { one } from './sql.ts'

/** 快照 JSON 里按带引号的 ID 找对象（instr 是精确子串匹配；LIKE 会把 ID 里的 _ 当通配符）。 */
function quoted(id: Id): string {
  return `"${id}"`
}

const KIND_ORDER: Record<TimelineItem['kind'], number> = { entry: 0, session: 1, conversation: 2, review: 3 }

/** 按时间倒序；同一时刻按类型、再按 ID，结果稳定。 */
function sortTimeline(items: TimelineItem[]): TimelineItem[] {
  return items.sort((a, b) => b.at - a.at || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || itemId(a).localeCompare(itemId(b)))
}

function itemId(item: TimelineItem): string {
  switch (item.kind) {
    case 'entry': return item.entry.entry.id
    case 'session': return item.session.id
    case 'conversation': return item.conversation.id
    case 'review': return item.review.id
  }
}

export function projectConversations(db: DatabaseSync, projectId: Id): ConversationSummary[] {
  return conversationSummaries(db, 'c.project_id = ? OR c.task_id IN (SELECT id FROM tasks WHERE project_id = ?)', [projectId, projectId])
}

export function projectReviews(db: DatabaseSync, projectId: Id): ReviewSummary[] {
  return reviewSummaries(db, `EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(r.project_ids_json) THEN r.project_ids_json ELSE '[]' END) j
    WHERE j.value = ?)`, [projectId])
}

/** 引用了这个任务的对话：归属于它，或快照里有它。 */
export function taskConversations(db: DatabaseSync, taskId: Id): ConversationSummary[] {
  return conversationSummaries(db, 'c.task_id = ? OR (c.snapshot_json IS NOT NULL AND instr(c.snapshot_json, ?) > 0)', [taskId, quoted(taskId)])
}

/** 相关复盘：任何版本的快照里有这个任务或它的记录（10.1）。 */
export function taskReviews(db: DatabaseSync, taskId: Id): ReviewSummary[] {
  return reviewSummaries(db, `EXISTS (SELECT 1 FROM review_versions v WHERE v.review_id = r.id AND (
      instr(v.snapshot_json, ?) > 0
      OR EXISTS (SELECT 1 FROM entries e WHERE e.task_id = ? AND instr(v.snapshot_json, '"' || e.id || '"') > 0)))`,
  [quoted(taskId), taskId])
}

export function projectTimeline(db: DatabaseSync, projectId: Id): TimelineItem[] {
  const items: TimelineItem[] = []
  for (const view of sessionViews(db, 't.project_id = ?', [projectId])) {
    items.push({ kind: 'session', at: view.session.startedAt, session: view.session, taskTitle: view.taskTitle })
  }
  for (const entry of entryViews(db, 'e.project_id = ?', [projectId])) {
    items.push({ kind: 'entry', at: entry.entry.recordedAt, entry })
  }
  for (const conversation of projectConversations(db, projectId)) {
    items.push({ kind: 'conversation', at: conversation.startedAt, conversation })
  }
  for (const review of projectReviews(db, projectId)) {
    items.push({ kind: 'review', at: review.generatedAt, review })
  }
  return sortTimeline(items)
}

export function taskTimeline(db: DatabaseSync, taskId: Id): TimelineItem[] {
  const items: TimelineItem[] = []
  for (const view of sessionViews(db, 's.task_id = ?', [taskId])) {
    items.push({ kind: 'session', at: view.session.startedAt, session: view.session, taskTitle: view.taskTitle })
  }
  for (const entry of entryViews(db, 'e.task_id = ?', [taskId])) {
    items.push({ kind: 'entry', at: entry.entry.recordedAt, entry })
  }
  for (const conversation of taskConversations(db, taskId)) {
    items.push({ kind: 'conversation', at: conversation.startedAt, conversation })
  }
  for (const review of taskReviews(db, taskId)) {
    items.push({ kind: 'review', at: review.generatedAt, review })
  }
  return sortTimeline(items)
}

const PROJECT_ID_CHECK = v.object({ id: idOf('project') })
const TASK_ID_CHECK = v.object({ id: idOf('task') })

export function timelineService(ctx: DomainContext) {
  const { db } = ctx

  function project(params: { id: Id }): TimelineItem[] {
    ensure(PROJECT_ID_CHECK, params)
    if (one(db, 'SELECT 1 FROM projects WHERE id = ?', params.id) === undefined) throw new DaybookError('daybook/not-found', 'project')
    return projectTimeline(db, params.id)
  }

  function task(params: { id: Id }): TimelineItem[] {
    ensure(TASK_ID_CHECK, params)
    if (one(db, 'SELECT 1 FROM tasks WHERE id = ?', params.id) === undefined) throw new DaybookError('daybook/not-found', 'task')
    return taskTimeline(db, params.id)
  }

  return { project, task }
}

export type TimelineService = ReturnType<typeof timelineService>
