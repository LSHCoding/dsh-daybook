// 复盘、规划版本里 JSON 列的读写（design-spec 7.2 review_versions、plan_versions）。这些列由本切片写入，
// 但导出文件恢复时只按「是 JSON」检查（shared/export-format.ts），所以读回来一律按不可信的形状核对：
// 认不出的编辑、校验结果、用量当作没有，认不出的输出当作空草稿，不报错、不记内容（同 ai/records.ts 的做法）。

import type {
  Id, MaterialSnapshot, PlanItemEdit, PlanRequest, ProgramStats, ReviewCheck, ReviewEdit, ReviewItemCheck, ReviewOutput, ReviewSection,
  Scope, TokenUsage,
} from '../../../../shared/types.ts'
import { isIdOf } from '../../../../shared/ids.ts'
import { parseHhMm } from '../../../../shared/time.ts'
import { v, validate, type Check } from '../../../../shared/validate.ts'
import { SCOPE_DATE } from '../ai/records.ts'

export const REVIEW_SECTIONS: readonly ReviewSection[] = ['goal', 'facts', 'practices', 'explanations', 'questions', 'nextSteps']

/** 复盘编辑的键：`<section>.<index>`。 */
export const REVIEW_EDIT_KEY = /^(goal|facts|practices|explanations|questions|nextSteps)\.(0|[1-9]\d{0,5})$/
/** 规划编辑的键：`block.<序号>` 或 `newTask.<序号>`。 */
export const PLAN_EDIT_KEY = /^(block|newTask)\.(0|[1-9]\d{0,5})$/

export function parseJsonValue(text: string | null): unknown {
  if (text === null) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// ───────────────────────────── 用量 ─────────────────────────────

const COUNT = v.number({ min: 0 })
const USAGE = v.object({
  inputTokens: COUNT,
  cacheReadTokens: COUNT,
  cacheWriteTokens: COUNT,
  outputTokens: COUNT,
  totalTokens: v.nullable(COUNT),
}, { exact: false })

/** 用量原样保留五个字段（design-spec 10.7「用量」，审查 API G-2）；认不出时为 null（界面不显示，不估算）。 */
export function parseUsage(text: string | null): TokenUsage | null {
  const raw = parseJsonValue(text)
  if (validate(USAGE, raw) !== null) return null
  const u = raw as TokenUsage
  return {
    inputTokens: u.inputTokens,
    cacheReadTokens: u.cacheReadTokens,
    cacheWriteTokens: u.cacheWriteTokens,
    outputTokens: u.outputTokens,
    totalTokens: u.totalTokens,
  }
}

// ───────────────────────────── 复盘 ─────────────────────────────

export function emptyReviewOutput(): ReviewOutput {
  return { goal: { text: '', missing: true }, facts: [], practices: [], explanations: [], questions: [], nextSteps: [], statsQuoted: [] }
}

const EDIT = v.object({ text: v.string(), original: v.string(), editedAt: v.number({ min: 0 }) }, { exact: false })

/** edits_json：键为 `<section>.<index>`，值保留模型原文（V-04「保留模型原文可查看」）。认不出的条目丢掉。 */
export function parseReviewEdits(text: string | null): Record<string, ReviewEdit> {
  const raw = parseJsonValue(text)
  const edits: Record<string, ReviewEdit> = {}
  if (!isRecord(raw)) return edits
  for (const [key, value] of Object.entries(raw)) {
    if (!REVIEW_EDIT_KEY.test(key) || validate(EDIT, value) !== null) continue
    const edit = value as ReviewEdit
    edits[key] = { text: edit.text, original: edit.original, editedAt: edit.editedAt }
  }
  return edits
}

const ITEM_CHECK = v.object({ invalidSources: v.array(v.string()), missingSources: v.boolean() }, { exact: false })
const MISMATCH = v.object({ metric: v.string(), quoted: v.number(), actual: v.nullable(v.number()) }, { exact: false })
const CHECK_SHAPE = v.object({
  items: v.test(value => isRecord(value) && Object.values(value).every(item => validate(ITEM_CHECK, item) === null)),
  statsMismatches: v.array(MISMATCH),
  hasProblems: v.boolean(),
}, { exact: false })

/** check_json：生成时按实际发送的条目和程序统计算出的校验结果；认不出时返回 null（调用方按快照重算）。 */
export function parseReviewCheck(text: string | null): ReviewCheck | null {
  const raw = parseJsonValue(text)
  if (validate(CHECK_SHAPE, raw) !== null) return null
  const c = raw as ReviewCheck
  const items: Record<string, ReviewItemCheck> = {}
  for (const [key, item] of Object.entries(c.items)) {
    items[key] = { invalidSources: [...item.invalidSources], missingSources: item.missingSources }
  }
  return {
    items,
    statsMismatches: c.statsMismatches.map(m => ({ metric: m.metric, quoted: m.quoted, actual: m.actual })),
    hasProblems: c.hasProblems,
  }
}

// ───────────────────────────── 快照 ─────────────────────────────

export function emptyStats(range: { from: string; to: string } | null): ProgramStats {
  return {
    tasks: { total: 0, todo: 0, doing: 0, done: 0 },
    blocks: { count: 0, plannedMinutes: 0 },
    sessions: { count: 0, actualMinutes: 0 },
    entries: { total: 0, user: 0, aiConversation: 0, reviewInsight: 0 },
    range,
  }
}

/** 快照认不出时的替身（只可能来自恢复的数据）：没有任何来源，界面照常显示、可以删除。 */
export function emptySnapshot(scope: Scope, generatedAt: number, tz: string): MaterialSnapshot {
  const range = scope.kind === 'range' || scope.kind === 'project-range' ? { from: scope.from, to: scope.to } : null
  return {
    version: 1, generatedAt, tz, scope, scopeLabel: '', items: [], stats: emptyStats(range), excluded: [], truncated: [],
    budget: { limit: 0, estimated: 0 },
  }
}

// ───────────────────────────── 规划 ─────────────────────────────

const HH_MM: Check = v.test(value => typeof value === 'string' && parseHhMm(value) !== null)
const MATERIAL_ID: Check = v.test(value => typeof value === 'string' && (isIdOf('task', value) || isIdOf('entry', value)
  || isIdOf('block', value) || isIdOf('session', value) || isIdOf('project', value)))

export const PLAN_WINDOW_CHECK = v.object({ date: SCOPE_DATE, start: HH_MM, end: HH_MM })

/** 规划请求的形状（10.8 P-01）。窗口落在规划的日期里、起止的先后由服务另查。 */
export const PLAN_REQUEST_CHECK = v.object({
  horizon: v.literal('day', 'next7'),
  startDate: SCOPE_DATE,
  windows: v.array(PLAN_WINDOW_CHECK, { max: 100 }),
  taskIds: v.array(v.test(value => isIdOf('task', value)), { max: 1_000 }),
  includeEntries: v.boolean(),
  exclusions: v.array(MATERIAL_ID, { max: 20_000 }),
  truncate: v.boolean(),
})

const STORED_REQUEST = v.object({
  horizon: v.literal('day', 'next7'),
  startDate: SCOPE_DATE,
  windows: v.array(v.object({ date: SCOPE_DATE, start: HH_MM, end: HH_MM }, { exact: false })),
  taskIds: v.array(v.string()),
  includeEntries: v.boolean(),
  exclusions: v.array(v.string()),
  truncate: v.boolean(),
  note: v.optional(v.string()),
}, { exact: false })

/** 复制一份规整的请求（只取认识的字段）。 */
export function copyPlanRequest(request: PlanRequest): PlanRequest {
  return {
    horizon: request.horizon,
    startDate: request.startDate,
    windows: request.windows.map(w => ({ date: w.date, start: w.start, end: w.end })),
    taskIds: [...request.taskIds],
    includeEntries: request.includeEntries,
    exclusions: [...request.exclusions],
    truncate: request.truncate,
  }
}

/** request_json（规划的最新请求，或某一版的请求和修改要求）；认不出时返回 null。 */
export function parseStoredPlanRequest(text: string | null): (PlanRequest & { note: string }) | null {
  const raw = parseJsonValue(text)
  if (validate(STORED_REQUEST, raw) !== null) return null
  const r = raw as PlanRequest & { note?: string }
  return { ...copyPlanRequest(r), note: r.note ?? '' }
}

/** 恢复的数据里请求认不出时的替身：没有窗口、没有任务，草案照常显示，校验把每一条标成窗口外。 */
export function fallbackPlanRequest(startDate: string): PlanRequest & { note: string } {
  return { horizon: 'day', startDate, windows: [], taskIds: [], includeEntries: false, exclusions: [], truncate: false, note: '' }
}

const PLAN_EDIT = v.object({
  startAt: v.optional(v.number({ integer: true, min: 0 })),
  endAt: v.optional(v.number({ integer: true, min: 0 })),
  taskId: v.optional(v.nullable(v.test(value => isIdOf('task', value)))),
  newTaskTitle: v.optional(v.string({ max: 200 })),
  newTaskProjectId: v.optional(v.nullable(v.test(value => isIdOf('project', value)))),
}, { exact: false })

/** 规划的 edits_json：键为 `block.<序号>` 或 `newTask.<序号>`；认不出的条目丢掉。 */
export function parsePlanEdits(text: string | null): Record<string, PlanItemEdit> {
  const raw = parseJsonValue(text)
  const edits: Record<string, PlanItemEdit> = {}
  if (!isRecord(raw)) return edits
  for (const [key, value] of Object.entries(raw)) {
    if (!PLAN_EDIT_KEY.test(key) || validate(PLAN_EDIT, value) !== null) continue
    edits[key] = copyPlanEdit(value as PlanItemEdit)
  }
  return edits
}

/** 只取认识的字段（exactOptionalPropertyTypes 下没有的字段不写 undefined）。 */
export function copyPlanEdit(edit: PlanItemEdit): PlanItemEdit {
  const copy: PlanItemEdit = {}
  if (edit.startAt !== undefined) copy.startAt = edit.startAt
  if (edit.endAt !== undefined) copy.endAt = edit.endAt
  if (edit.taskId !== undefined) copy.taskId = edit.taskId
  if (edit.newTaskTitle !== undefined) copy.newTaskTitle = edit.newTaskTitle
  if (edit.newTaskProjectId !== undefined) copy.newTaskProjectId = edit.newTaskProjectId
  return copy
}

/** 计划里引用的对象 ID 去重（保持顺序）。 */
export function uniqueIds(ids: Iterable<Id>): Id[] {
  return [...new Set(ids)]
}
