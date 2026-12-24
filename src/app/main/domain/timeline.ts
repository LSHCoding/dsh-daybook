// 项目与任务的时间线（需求 T-01、T-03、R-05；design-spec 10.1「时间线归属」）。
// - 项目：本项目任务的会话、直接归到它的独立专注、project_id 是它的记录（含直接挂在项目上的）、归属于它或它的任务的对话、
//   project_ids_json 里有它的复盘（日期范围复盘出现在每个所选项目的时间线上）、挂在它上面的日常块、
//   它的任务（V0.1.7：完成时刻、还没结束的计划块、截止）。
// - 任务：它的会话、task_id 是它的记录、归属于它或快照里有它的对话、
//   任何版本的快照里有这个任务或它的记录的复盘（任务详情的「相关复盘」）。
// M1 阶段对话与复盘的表还是空的，查询先写好，由后续切片写入数据。

import type { DatabaseSync } from 'node:sqlite'
import { DaybookError } from '../../../shared/errors.ts'
import { addDays, localDateMinutesToEpoch, localDateOf, parseHhMm, startOfLocalDay } from '../../../shared/time.ts'
import type { ConversationSummary, Id, LocalDate, ReviewSummary, TimelineItem, TimelineTask } from '../../../shared/types.ts'
import { v } from '../../../shared/validate.ts'
import type { DomainContext } from './context.ts'
import { conversationSummaries, entryViews, reviewSummaries, sessionViews } from './loaders.ts'
import { ensure, idOf } from './params.ts'
import { BLOCK_COLUMNS, blockFromRow, TASK_STATUSES } from './rows.ts'
import { each, int, looseStr, many, one, oneOf, str, strOrNull } from './sql.ts'

/** 快照 JSON 里按带引号的 ID 找对象（instr 是精确子串匹配；LIKE 会把 ID 里的 _ 当通配符）。 */
function quoted(id: Id): string {
  return `"${id}"`
}

const KIND_ORDER: Record<TimelineItem['kind'], number> = { entry: 0, session: 1, conversation: 2, review: 3, routine: 4, task: 5 }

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
    case 'routine': return item.block.id
    case 'task': return item.block?.id ?? item.task.id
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

// 快照里带引号的 ID：引号里正好是一个 ID（格式同 shared/validate.ts 的 ID_PATTERN，单测核对两者一致）。
// 任务页的「相关对话 / 相关复盘」按「快照里提到」算（10.1），被排除的条目也算；
// 删除确认框的引用数更严（entries.ts 的 countReferences：只数材料条目、复盘还要正文引用过），两边口径不同是有意的
const QUOTED_ID = /"([a-z]{3}_[0-9a-f]{32})"/g

/** 快照 JSON 里是否出现 ids 中的某个 ID（键或值都算，和 taskConversations 的 instr 判定一致）。 */
export function snapshotMentions(snapshot: string, ids: ReadonlySet<Id>): boolean {
  for (const match of snapshot.matchAll(QUOTED_ID)) {
    const id = match[1]
    if (id !== undefined && ids.has(id)) return true
  }
  return false
}

/**
 * 相关复盘：任何版本的快照里有这个任务或它的记录（10.1）。
 * 每个快照只扫一遍：取出其中带引号的 ID，和「任务 + 它的全部记录」的集合比对。
 * 不在 SQL 里对每条记录做一次 instr：那样代价是 记录数 × 版本数 × 快照大小，一个任务有几百条记录、复盘攒到上百个版本时
 * 任务详情要算一两秒，而它是在主进程里同步执行的，会让快速记录的保存一起排队（N-01）。
 */
export function taskReviews(db: DatabaseSync, taskId: Id): ReviewSummary[] {
  const wanted = new Set<Id>([taskId])
  for (const row of many(db, 'SELECT id FROM entries WHERE task_id = ?', taskId)) wanted.add(str(row, 'id'))
  const matched = new Set<Id>()
  for (const row of each(db, 'SELECT review_id, snapshot_json FROM review_versions')) {
    const reviewId = str(row, 'review_id')
    if (!matched.has(reviewId) && snapshotMentions(looseStr(row, 'snapshot_json', ''), wanted)) matched.add(reviewId)
  }
  if (matched.size === 0) return []
  // ID 列表用 JSON 数组传一个参数：不受 SQL 变量个数限制，语句缓存里也只有这一条
  return reviewSummaries(db, 'r.id IN (SELECT value FROM json_each(?))', [JSON.stringify([...matched])])
}

/** 截止落在时间线上的时刻；没写时刻的取当天最后一刻，排在那一天的最上面。 */
function dueAt(date: LocalDate, time: string | null, tz: string): number {
  const minutes = time === null ? null : parseHhMm(time)
  return minutes === null ? startOfLocalDay(addDays(date, 1), tz) - 1 : localDateMinutesToEpoch(date, minutes, tz)
}

/**
 * 项目时间线上的任务。已完成的按完成时刻（归档的也算，和专注一样是发生过的事）；没完成、没归档的给出还没结束的计划块和还没过的截止日。
 * 有计划块的任务也带上截止：页面一直开着时计划块会结束，那时界面要换成截止（renderer/main/project/timeline-split.ts）。
 */
function taskItems({ db, now, tz }: Pick<DomainContext, 'db' | 'now' | 'tz'>, projectId: Id): TimelineItem[] {
  const items: TimelineItem[] = []
  const open = new Map<Id, TimelineTask>()
  const today = localDateOf(now(), tz())
  for (const row of many(db, `SELECT id, title, status, due_date, due_time, completed_at FROM tasks
    WHERE project_id = ? AND (status = 'done' OR archived_at IS NULL)`, projectId)) {
    const task: TimelineTask = {
      id: str(row, 'id'),
      title: str(row, 'title'),
      status: oneOf(str(row, 'status'), TASK_STATUSES),
      dueDate: strOrNull(row, 'due_date'),
      dueTime: strOrNull(row, 'due_time'),
    }
    if (task.status === 'done') {
      if (row['completed_at'] !== null) items.push({ kind: 'task', at: int(row, 'completed_at'), task, block: null })
      continue
    }
    open.set(task.id, task)
    if (task.dueDate !== null && task.dueDate >= today) {
      items.push({ kind: 'task', at: dueAt(task.dueDate, task.dueTime, tz()), task, block: null })
    }
  }
  const blockSql = `SELECT ${BLOCK_COLUMNS.join(', ')} FROM time_blocks
    WHERE end_at > ? AND task_id IN (SELECT id FROM tasks WHERE project_id = ?)`
  for (const row of many(db, blockSql, now(), projectId)) {
    const block = blockFromRow(row)
    const task = block.taskId === null ? undefined : open.get(block.taskId)
    if (task !== undefined) items.push({ kind: 'task', at: block.startAt, task, block })
  }
  return items
}

export function projectTimeline(ctx: Pick<DomainContext, 'db' | 'now' | 'tz'>, projectId: Id): TimelineItem[] {
  const { db } = ctx
  const items = taskItems(ctx, projectId)
  // 直接归到项目的独立专注没有任务。不写成 p.id = ?：那样用不上索引，要扫全部会话
  const ownSessions = 's.project_id = ? OR s.task_id IN (SELECT id FROM tasks WHERE project_id = ?)'
  for (const view of sessionViews(db, ownSessions, [projectId, projectId])) {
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
  // 日常块不挂任务，只能经 project_id 属于项目；不限时间，未来的安排也列（项目页「时间线」里的「日常」）
  const routineSql = `SELECT ${BLOCK_COLUMNS.join(', ')} FROM time_blocks WHERE kind = 'routine' AND project_id = ?`
  for (const row of many(db, routineSql, projectId)) {
    const block = blockFromRow(row)
    items.push({ kind: 'routine', at: block.startAt, block })
  }
  return sortTimeline(items)
}

export function taskTimeline(db: DatabaseSync, taskId: Id): TimelineItem[] {
  const items: TimelineItem[] = []
  for (const view of sessionViews(db, 's.task_id = ?', [taskId])) {
    if (view.taskTitle === null) continue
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
    return projectTimeline(ctx, params.id)
  }

  function task(params: { id: Id }): TimelineItem[] {
    ensure(TASK_ID_CHECK, params)
    if (one(db, 'SELECT 1 FROM tasks WHERE id = ?', params.id) === undefined) throw new DaybookError('daybook/not-found', 'task')
    return taskTimeline(db, params.id)
  }

  return { project, task }
}

export type TimelineService = ReturnType<typeof timelineService>
