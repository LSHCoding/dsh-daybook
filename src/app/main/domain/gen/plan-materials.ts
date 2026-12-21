// 规划发给模型的材料（需求 P-01、X-01；design-spec 10.8，D16、D41）：查库组装 PlanPayload、发送前的预览和快照。
// 预览和发送用同一份组装：预览里看到的就是要发的（「发送前总有预览」）。
// - 所选任务：标题、项目名、状态、截止、预计、说明前 500 字；某个任务的 ID 出现在排除项里时不发它的说明（任务本身照发，
//   不想发整个任务就在请求里取消勾选）。没有选的任务一个字都不发。
// - 规划日期里的已有时间块：所选任务的块带起止和任务标题；其他所有块（日常块、未选任务的块）只有起止并标 busy（意思是「已有安排」），
//   不带任何标题和 ID（D16：可能是无关的会议名、别的项目的任务名）。这里根本不读它们的标题。
// - 勾选「纳入这些任务的记录」时：所选任务的记录，排除项按 ID 生效，超出预算按最新优先截取（从最旧的记录开始去掉）；
//   任务、已有安排、窗口是基础部分，本身超出预算时只能少选几个任务（daybook/scope/base-over-budget）。
// - 预算按估算 token 算整个载荷（10.2 的 estimateTokens，同样的转义），上限取选定 Host 推来的 materialBudget。
// - 快照只存引用（任务带标题，记录不带正文，D19）：实际发送的任务和记录、被排除和被截取的记录。

import type { DatabaseSync } from 'node:sqlite'
import { DaybookError } from '../../../../shared/errors.ts'
import type { Locale } from '../../../../shared/i18n/index.ts'
import { computeStats, escapeJsonForModel, estimateTokens, itemToRef, type BlockRow, type EntryRow, type TaskRow } from '../../../../shared/materials.ts'
import type { PlanPayload } from '../../../../shared/prompts/plan.ts'
import { addDays, dayRange, formatLocalDateTime, formatLocalTime, localDateOf, parseHhMm, toLocalDateTime } from '../../../../shared/time.ts'
import type {
  Id, LocalDate, MaterialItem, MaterialPreview, MaterialRef, MaterialSnapshot, PlanRequest, Scope,
} from '../../../../shared/types.ts'
import { tAi } from '../ai/strings.ts'
import { materialItems } from '../materials.ts'
import { capText } from '../proposals.ts'
import { SOURCE_KINDS, TASK_STATUSES } from '../rows.ts'
import { int, intOrNull, many, oneOf, str, strOrNull } from '../sql.ts'
import { tGen } from './strings.ts'

/** 任务说明最多发这么多字（10.8）。 */
export const PLAN_DESCRIPTION_CHARS = 500
/** 预览里摘录的长度（只给用户看，不进载荷）。 */
const EXCERPT_CHARS = 80

const IN_LIST = 'IN (SELECT value FROM json_each(?))'

export interface PlanBuildInput {
  db: DatabaseSync
  request: PlanRequest
  tz: string
  now: number
  budget: number
  locale: Locale
}

export interface PlanMaterials {
  horizon: { from: LocalDate; to: LocalDate }
  /** 规划的范围标签（「2026-11-12 起七天的规划」）。 */
  label: string
  /** 按请求组装好的载荷：选了截取且超限时是截取后的。 */
  payload: PlanPayload
  snapshot: MaterialSnapshot
  /** 不截取时超出预算。 */
  overBudget: boolean
  /** 只有任务、已有安排、窗口也超出预算（只能少选几个任务）。 */
  baseOverBudget: boolean
  /** 最新优先截取会去掉的记录（没选截取时也给出）。 */
  truncated: MaterialRef[]
  preview: MaterialPreview
}

/** 规划覆盖的日期（含首尾）：一天，或从开始日起的七天。 */
export function planHorizon(request: Pick<PlanRequest, 'horizon' | 'startDate'>): { from: LocalDate; to: LocalDate } {
  return { from: request.startDate, to: request.horizon === 'next7' ? addDays(request.startDate, 6) : request.startDate }
}

export function planLabel(request: Pick<PlanRequest, 'horizon' | 'startDate'>, locale: Locale): string {
  return tAi(locale, request.horizon === 'next7' ? 'origin.planWeek' : 'origin.planDay', { date: request.startDate })
}

function selectedTasks(db: DatabaseSync, taskIds: readonly Id[]): TaskRow[] {
  const rows = many(db, `SELECT t.id, t.title, t.description, t.status, t.due_date, t.estimate_minutes, t.archived_at, t.source, t.project_id,
      p.name AS p_name, t.updated_at
    FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id ${IN_LIST}`, JSON.stringify(taskIds))
  const byId = new Map(rows.map(row => [str(row, 'id'), row]))
  // 按请求里的顺序（界面列出的顺序）；有一个不存在就整个请求不成立
  return taskIds.map((id) => {
    const row = byId.get(id)
    if (row === undefined) throw new DaybookError('daybook/not-found', 'task')
    return {
      id,
      title: str(row, 'title'),
      description: str(row, 'description'),
      status: oneOf(str(row, 'status'), TASK_STATUSES),
      dueDate: strOrNull(row, 'due_date'),
      estimateMinutes: intOrNull(row, 'estimate_minutes'),
      archived: intOrNull(row, 'archived_at') !== null,
      source: oneOf(str(row, 'source'), ['user', 'ai'] as const),
      projectId: strOrNull(row, 'project_id'),
      projectName: strOrNull(row, 'p_name'),
      updatedAt: int(row, 'updated_at'),
    }
  })
}

interface HorizonBlock {
  id: Id
  kind: 'task' | 'routine'
  taskId: Id | null
  startAt: number
  endAt: number
  source: 'user' | 'ai'
  updatedAt: number
}

/** 规划日期里的全部已有块（任务块和日常块）。只读起止和归属，不读任何标题（D16）。 */
function horizonBlocks(db: DatabaseSync, start: number, end: number): HorizonBlock[] {
  return many(db, `SELECT id, kind, task_id, start_at, end_at, source, updated_at FROM time_blocks
    WHERE start_at < ? AND end_at > ? ORDER BY start_at, end_at, id`, end, start).map(row => ({
    id: str(row, 'id'),
    kind: oneOf(str(row, 'kind'), ['task', 'routine'] as const),
    taskId: strOrNull(row, 'task_id'),
    startAt: int(row, 'start_at'),
    endAt: int(row, 'end_at'),
    source: oneOf(str(row, 'source'), ['user', 'ai'] as const),
    updatedAt: int(row, 'updated_at'),
  }))
}

function taskNotes(db: DatabaseSync, taskIds: readonly Id[]): EntryRow[] {
  return many(db, `SELECT e.id, e.body, e.recorded_at, e.task_id, t.title AS t_title, e.project_id, p.name AS p_name, e.source_kind, e.updated_at
    FROM entries e LEFT JOIN tasks t ON t.id = e.task_id LEFT JOIN projects p ON p.id = e.project_id
    WHERE e.task_id ${IN_LIST} ORDER BY e.recorded_at, e.id`, JSON.stringify(taskIds)).map(row => ({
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

function estimate(payload: PlanPayload): number {
  return estimateTokens(escapeJsonForModel(JSON.stringify(payload)))
}

/**
 * 最新优先截取（10.2）：从最旧的记录开始去掉，直到载荷不超过预算。返回去掉的条数；全部去掉也超时返回 null。
 * 载荷大小随去掉的条数单调变小（只有「未覆盖 N 条」的位数会多一两个字符），按条数二分，序列化 log(N) 次而不是 N 次；
 * 最后逐条核对，补上位数带来的那一点误差。
 */
function truncationCount(notes: readonly MaterialItem[], make: (dropped: number) => PlanPayload, budget: number): number | null {
  const fits = (dropped: number): boolean => estimate(make(dropped)) <= budget
  if (fits(0)) return 0
  if (!fits(notes.length)) return null
  let lo = 0
  let hi = notes.length
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)
    if (fits(mid)) hi = mid
    else lo = mid
  }
  return hi
}

/** 分钟数写成 HH:mm（1440 写成 24:00，和窗口的写法一致）。 */
function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

/**
 * 发给模型的窗口：今天的窗口起点截到现在之后（向上取整到 15 分钟），整段已经过去的去掉。
 * 载荷里只有今天的日期、没有当前时刻，模型不知道几点，会把块排进已经过去的时间，这些块在校验里是 in-past、默认不勾选，整批作废。
 * 只改发送的窗口，不动请求里存的窗口（用户填的，版本里照原样显示）。
 */
function sendableWindows(windows: PlanRequest['windows'], now: number, tz: string): PlanPayload['windows'] {
  const today = localDateOf(now, tz)
  const nowMinutes = parseHhMm(formatLocalTime(now, tz)) ?? 0
  const earliest = Math.ceil(nowMinutes / 15) * 15
  return windows.flatMap((window) => {
    if (window.date !== today) return [{ date: window.date, start: window.start, end: window.end }]
    const start = Math.max(parseHhMm(window.start) ?? 0, earliest)
    const end = parseHhMm(window.end) ?? 0
    return start < end ? [{ date: window.date, start: hhmm(start), end: window.end }] : []
  })
}

/** 组装规划的载荷、快照和预览（request 已经校验过）。 */
export function buildPlanMaterials(input: PlanBuildInput): PlanMaterials {
  const { db, request, tz, now, budget, locale } = input
  const horizon = planHorizon(request)
  const label = planLabel(request, locale)
  const tasks = selectedTasks(db, request.taskIds)
  const selected = new Map(tasks.map(task => [task.id, task]))
  const exclusions = new Set(request.exclusions)
  const range = dayRange(horizon.from, horizon.to, tz)
  const blocks = horizonBlocks(db, range.start, range.end)

  const payloadTasks: PlanPayload['tasks'] = tasks.map((task) => {
    const item: PlanPayload['tasks'][number] = {
      id: task.id,
      title: task.title,
      project: task.projectName,
      status: task.status,
      dueDate: task.dueDate,
      estimateMinutes: task.estimateMinutes,
    }
    if (task.description !== '' && !exclusions.has(task.id)) item.description = capText(task.description, PLAN_DESCRIPTION_CHARS)
    return item
  })
  const existingBlocks: PlanPayload['existingBlocks'] = blocks.map((block) => {
    const start = toLocalDateTime(block.startAt, tz)
    const end = toLocalDateTime(block.endAt, tz)
    const task = block.kind === 'task' && block.taskId !== null ? selected.get(block.taskId) : undefined
    return task === undefined ? { start, end, busy: true } : { start, end, taskId: task.id, taskTitle: task.title }
  })
  const windows = sendableWindows(request.windows, now, tz)
    .sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start) || a.end.localeCompare(b.end))

  // 记录：按记录时间从旧到新；排除项按 ID 生效
  const noteRows = request.includeEntries ? taskNotes(db, request.taskIds) : []
  const keptRows = noteRows.filter(row => !exclusions.has(row.id))
  const excludedRows = noteRows.filter(row => exclusions.has(row.id))
  const scope: Scope = {
    kind: 'range',
    from: horizon.from,
    to: horizon.to,
    projectIds: [...new Set(tasks.map(task => task.projectId).filter((id): id is Id => id !== null))],
    includeInbox: false,
  }
  const toItems = (rows: EntryRow[]): MaterialItem[] => materialItems(
    { projects: [], tasks: [], blocks: [], sessions: [], entries: rows },
    scope,
    tz,
    now,
  )
  const notes = toItems(keptRows)
  const excluded = toItems(excludedRows).map(itemToRef)

  const make = (dropped: number): PlanPayload => ({
    today: localDateOf(now, tz),
    timeZone: tz,
    horizon,
    windows,
    tasks: payloadTasks,
    existingBlocks,
    notes: notes.slice(dropped),
    excludedCount: excluded.length,
    truncatedCount: dropped,
  })
  const fullEstimate = estimate(make(0))
  const overBudget = fullEstimate > budget
  const baseTooBig = estimate({ ...make(0), notes: [] }) > budget
  const dropCount = overBudget && !baseTooBig ? truncationCount(notes, make, budget) : 0
  // 去掉全部记录还超（只差「未覆盖 N 条」那几个字符）也按基础部分超限处理：截取救不了它
  const baseOverBudget = baseTooBig || dropCount === null
  const truncatedItems = dropCount === null ? notes : notes.slice(0, dropCount)
  const truncated = truncatedItems.map(itemToRef)
  const applied = request.truncate && overBudget && dropCount !== null ? dropCount : 0
  const payload = make(applied)
  const sentTruncated = applied > 0 ? truncated : []

  // 程序统计按「排除之后、截取之前」（D18）：所选任务、它们在规划日期里的块、没被排除的记录
  const selectedBlocks: BlockRow[] = blocks.flatMap((block) => {
    const task = block.kind === 'task' && block.taskId !== null ? selected.get(block.taskId) : undefined
    return task === undefined
      ? []
      : [{
        id: block.id, taskId: task.id, taskTitle: task.title, projectId: task.projectId, projectName: task.projectName,
        startAt: block.startAt, endAt: block.endAt, source: block.source, updatedAt: block.updatedAt,
      }]
  })
  const stats = computeStats({ projects: [], tasks, blocks: selectedBlocks, sessions: [], entries: keptRows }, horizon)
  const estimated = applied > 0 ? estimate(payload) : fullEstimate
  const snapshot: MaterialSnapshot = {
    version: 1,
    generatedAt: now,
    tz,
    scope,
    scopeLabel: label,
    items: [
      ...tasks.map(task => ({ type: 'task' as const, id: task.id, updatedAt: task.updatedAt, title: task.title })),
      ...payload.notes.map(itemToRef),
    ],
    stats,
    excluded,
    truncated: sentTruncated,
    budget: { limit: budget, estimated },
  }

  const groups: MaterialPreview['groups'] = [
    { type: 'project', items: [] },
    {
      type: 'task',
      // 规划预览里任务的「排除」只是不发它的说明（任务本身随勾选发送）
      exclusion: 'description',
      items: tasks.map(task => ({
        ref: { type: 'task', id: task.id, updatedAt: task.updatedAt, title: task.title },
        label: task.title,
        excerpt: task.description.slice(0, EXCERPT_CHARS),
        excluded: task.description !== '' && exclusions.has(task.id),
      })),
    },
    {
      type: 'block',
      // 已有安排总会发送（规划要避开它们），预览里不能排除；请求里带了块的 ID 也不理会
      exclusion: 'none',
      items: blocks.map((block) => {
        const task = block.kind === 'task' && block.taskId !== null ? selected.get(block.taskId) : undefined
        const time = `${formatLocalDateTime(block.startAt, tz)}–${formatLocalTime(block.endAt, tz)}`
        return {
          ref: { type: 'block', id: block.id, updatedAt: block.updatedAt, time: formatLocalDateTime(block.startAt, tz) },
          label: task === undefined ? time : `${time} ${task.title}`,
          excerpt: task === undefined ? tGen(locale, 'plan.busy') : '',
          excluded: false,
        }
      }),
    },
    { type: 'session', items: [] },
    {
      type: 'entry',
      items: noteRows.map(row => ({
        ref: { type: 'entry', id: row.id, updatedAt: row.updatedAt, time: formatLocalDateTime(row.recordedAt, tz) },
        label: formatLocalDateTime(row.recordedAt, tz),
        excerpt: row.body.slice(0, EXCERPT_CHARS),
        excluded: exclusions.has(row.id),
        sourceKind: row.sourceKind,
      })),
    },
  ]
  const preview: MaterialPreview = {
    scopeKey: `plan:${horizon.from}~${horizon.to}`,
    scopeLabel: label,
    groups,
    excludedTypes: [],
    stats,
    budget: { limit: budget, estimated },
    overBudget,
    truncated,
    noEntries: keptRows.length === 0,
    // 规划的排除项不按范围记住（它不是 10.1 的范围）：每次从预览里重新选
    rememberedExclusions: 0,
  }
  return { horizon, label, payload, snapshot, overBudget, baseOverBudget, truncated, preview }
}
