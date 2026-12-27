// 导出文件格式 dsh-daybook-export v1 的类型与校验（需求 S-04、6.4，design-spec 11.1、11.2）。
// 恢复前在工作线程里整体校验：格式与版本、逐表逐行的字段、对象之间的引用完整性。任何一处不合格都整体拒绝，
// 错误只带表名、行号和字段路径，不带文件内容（design-spec 7.1、14）。
// 文本字段只限一个很宽的长度：恢复不能拒绝小程序自己写进去的数据；ID 和引用按严格规则查。

import type { ErrorCode } from './errors.ts'
import { isIdOf } from './ids.ts'
import { checks, v, validate, type Check } from './validate.ts'

export const EXPORT_FORMAT = 'dsh-daybook-export'
export const EXPORT_FORMAT_VERSION = 1
/** 导出时数据库的结构版本。恢复只接受不比它新的文件。 */
export const EXPORT_SCHEMA_VERSION = 11
/** sessionOriginals 从这个结构版本起才有；更早的文件恢复时按空表处理。 */
const SESSION_ORIGINALS_SINCE = 2
/** 常用专注事项与会话的事项名称自版本 4 开始保存。 */
const FOCUS_ITEMS_SINCE = 4
/** 项目文件夹从这个结构版本起才有。 */
const PROJECT_FOLDERS_SINCE = 5
/** 任务的截止时间（dueTime）从这个结构版本起才有；更早的文件恢复时按没有截止时间处理。 */
const TASK_DUE_TIME_SINCE = 6
/** 会话的建议 ID（proposalId，外部 Agent 补记的专注）从这个结构版本起才有；更早的文件恢复时按用户自己记的处理（null）。 */
const SESSION_PROPOSAL_SINCE = 7
/**
 * 时间块类型 busy 改名 routine、日常块带项目（projectId）从这个结构版本起才有；
 * 更早的文件恢复时 busy 按 routine、项目按空处理；这些原来的忙碌块由恢复写入的「待挂」标记交给 domain/projects.ts 的
 * ensureRoutineProject 挂到「生活」（见 domain/dataio.ts 的 restoreMetaOf）。
 */
export const ROUTINE_SINCE = 8
/** 项目笔记（notes）从这个结构版本起才有；更早的文件恢复时按空表处理。 */
const NOTES_SINCE = 9
/** 独立专注直接归到的项目（会话的 projectId）从这个结构版本起才有；更早的文件恢复时按没有项目处理（null）。 */
const SESSION_PROJECT_SINCE = 10
/** 和内置 Agent 的对话（talks、talkObjects）从这个结构版本起才有；更早的文件恢复时按空表处理。 */
const TALKS_SINCE = 11
/** 恢复文件的大小上限（design-spec 11.2）。 */
export const MAX_RESTORE_BYTES = 512 * 1024 * 1024

export type Json = string | number | boolean | null | Json[] | { [k: string]: Json }

export interface ExportProjectFolder {
  id: string
  name: string
}
export interface ExportProject {
  id: string
  folderId: string | null
  name: string
  intent: string
  color: number
  archivedAt: number | null
  createdAt: number
  updatedAt: number
}
export interface ExportNote {
  id: string
  projectId: string
  title: string
  body: string
  createdAt: number
  updatedAt: number
}
export interface ExportTask {
  id: string
  projectId: string | null
  title: string
  status: 'todo' | 'doing' | 'done'
  description: string
  dueDate: string | null
  dueTime: string | null
  estimateMinutes: number | null
  archivedAt: number | null
  completedAt: number | null
  source: 'user' | 'ai'
  proposalId: string | null
  createdAt: number
  updatedAt: number
}
export interface ExportTimeBlock {
  id: string
  kind: 'task' | 'routine'
  taskId: string | null
  projectId: string | null
  title: string
  startAt: number
  endAt: number
  tz: string
  note: string
  source: 'user' | 'ai'
  proposalId: string | null
  createdAt: number
  updatedAt: number
}
export interface ExportTimeBlockChange {
  id: number
  blockId: string
  oldStart: number
  oldEnd: number
  newStart: number
  newEnd: number
  changedAt: number
  source: 'user' | 'ai'
  proposalId: string | null
}
export interface ExportFocusItem {
  id: string
  title: string
}
export interface ExportWorkSession {
  id: string
  taskId: string | null
  blockId: string | null
  focusTitle: string | null
  status: 'running' | 'paused' | 'ended'
  reconcilePending: boolean
  startedAt: number
  endedAt: number | null
  lastActivityAt: number
  tz: string
  pauseCount: number
  createdAt: number
  updatedAt: number
  proposalId: string | null
  projectId: string | null
}
export interface ExportSessionInterval {
  id: number
  sessionId: string
  startAt: number
  endAt: number | null
}
export interface ExportSessionCorrection {
  id: number
  sessionId: string
  kind: 'start' | 'end' | 'reconcile'
  oldValue: string | null
  newValue: string | null
  correctedAt: number
  note: string
}
/** 会话第一次修正之前的起止和区间（表 session_originals，intervals 是 intervals_json 解析后的值）。 */
export interface ExportSessionOriginal {
  sessionId: string
  startedAt: number
  endedAt: number
  intervals: Array<{ startAt: number; endAt: number }>
}
export interface ExportEntry {
  id: string
  body: string
  recordedAt: number
  tz: string
  projectId: string | null
  taskId: string | null
  sessionId: string | null
  sourceKind: 'user' | 'ai_conversation' | 'review_insight'
  sourceRef: string | null
  clientRequestId: string | null
  requestHash: string | null
  createdAt: number
  updatedAt: number
}
export interface ExportConversation {
  id: string
  status: 'starting' | 'active' | 'unknown'
  mode: 'materials' | 'scope-only' | 'unscoped'
  scope: Json
  scopeKey: string | null
  snapshot: Json
  sharing: boolean
  includeNew: boolean
  projectId: string | null
  taskId: string | null
  openingQuestion: string
  dshSessionId: string | null
  hostProfile: string | null
  model: Json
  startedAt: number
  createdAt: number
  updatedAt: number
}
export interface ExportConversationReturnedId {
  conversationId: string
  materialId: string
  firstReturnedAt: number
}
export interface ExportReview {
  id: string
  scope: Json
  scopeKey: string
  projectIds: string[]
  status: 'draft' | 'saved'
  currentVersionId: string | null
  createdAt: number
  updatedAt: number
}
export interface ExportReviewVersion {
  id: string
  reviewId: string
  versionNo: number
  snapshot: Json
  rawText: string
  parsed: Json
  check: Json
  edits: Json
  model: Json
  usage: Json
  generatedAt: number
}
export interface ExportPlan {
  id: string
  request: Json
  currentVersionId: string | null
  createdAt: number
  updatedAt: number
}
export interface ExportPlanVersion {
  id: string
  planId: string
  versionNo: number
  request: Json
  snapshot: Json
  rawText: string
  parsed: Json
  edits: Json
  model: Json
  usage: Json
  generatedAt: number
}
export interface ExportProposal {
  id: string
  kind: 'create_task' | 'create_time_block' | 'save_entry' | 'add_focus_session' | 'update_task' | 'set_task_status' | 'update_time_block'
  originKind: 'conversation' | 'review' | 'plan'
  originId: string
  fields: Json
  sourceIds: string[]
  reason: string
  sourceCheck: Json
  dependsOn: string | null
  status: 'pending' | 'created' | 'rejected'
  result: Json
  idempotencyKey: string | null
  argsHash: string | null
  createdAt: number
  decidedAt: number | null
}
export interface ExportScopeMemory {
  scopeKey: string
  excluded: string[]
  updatedAt: number
}
/** 和内置 Agent 的一段对话（表 talks，data 是 data_json 解析后的值）。 */
export interface ExportTalk {
  id: string
  date: string
  startedAt: number
  kind: 'say' | 'note'
  state: 'talking' | 'written' | 'dropped' | 'undone'
  live: boolean
  sessionId: string | null
  /** 并进了哪一段。 */
  mergedInto: string | null
  data: Json
  updatedAt: number
}
/** 一个对象是哪一段对话的第几条动过的（表 talk_objects）。对象可能已经删掉了。 */
export interface ExportTalkObject {
  objectId: string
  talkId: string
  n: number
  created: boolean
  date: string | null
}

export interface ExportData {
  projectFolders: ExportProjectFolder[]
  projects: ExportProject[]
  notes: ExportNote[]
  tasks: ExportTask[]
  timeBlocks: ExportTimeBlock[]
  timeBlockChanges: ExportTimeBlockChange[]
  focusItems: ExportFocusItem[]
  workSessions: ExportWorkSession[]
  sessionIntervals: ExportSessionInterval[]
  sessionCorrections: ExportSessionCorrection[]
  sessionOriginals: ExportSessionOriginal[]
  entries: ExportEntry[]
  conversations: ExportConversation[]
  conversationReturnedIds: ExportConversationReturnedId[]
  reviews: ExportReview[]
  reviewVersions: ExportReviewVersion[]
  plans: ExportPlan[]
  planVersions: ExportPlanVersion[]
  proposals: ExportProposal[]
  scopeMemory: ExportScopeMemory[]
  talks: ExportTalk[]
  talkObjects: ExportTalkObject[]
}

export type ExportTable = keyof ExportData

export interface ExportFile {
  format: typeof EXPORT_FORMAT
  formatVersion: number
  schemaVersion: number
  exportedAt: string
  timeZone: string
  appVersion: string
  /**
   * 默认项目「生活」的 ID（V0.1.5，库里记在 meta）：只在它指向导出的某个项目时写 ID，否则为 null。
   * 更早的文件没有这个字段；恢复时只有它指向恢复进来的项目才写回 meta，否则删掉 meta 里的旧键（见 domain/dataio.ts）。
   */
  routineProjectId?: string | null
  counts: Record<ExportTable, number>
  data: ExportData
}

/** 表的顺序也是恢复时插入的顺序：被引用的表在前。 */
export const EXPORT_TABLES: readonly ExportTable[] = [
  'projectFolders', 'projects', 'notes', 'tasks', 'timeBlocks', 'timeBlockChanges', 'focusItems', 'workSessions', 'sessionIntervals', 'sessionCorrections',
  'sessionOriginals', 'entries', 'conversations', 'conversationReturnedIds', 'reviews', 'reviewVersions', 'plans', 'planVersions',
  'proposals', 'scopeMemory', 'talks', 'talkObjects',
]

export function emptyExportData(): ExportData {
  return {
    projectFolders: [], projects: [], notes: [], tasks: [], timeBlocks: [], timeBlockChanges: [], focusItems: [], workSessions: [],
    sessionIntervals: [], sessionCorrections: [], sessionOriginals: [], entries: [], conversations: [], conversationReturnedIds: [],
    reviews: [], reviewVersions: [], plans: [], planVersions: [], proposals: [], scopeMemory: [], talks: [], talkObjects: [],
  }
}

/** 组装导出文件，counts 按数据算出。routineProjectId 是 meta 里记的默认项目，不在导出的项目里（项目已不在）时写 null。 */
export function makeExportFile(input: {
  data: ExportData
  exportedAt: string
  timeZone: string
  appVersion: string
  routineProjectId?: string | null
}): ExportFile {
  const counts = {} as Record<ExportTable, number>
  for (const table of EXPORT_TABLES) counts[table] = input.data[table].length
  const routineProjectId = input.routineProjectId ?? null
  return {
    format: EXPORT_FORMAT,
    formatVersion: EXPORT_FORMAT_VERSION,
    schemaVersion: EXPORT_SCHEMA_VERSION,
    exportedAt: input.exportedAt,
    timeZone: input.timeZone,
    appVersion: input.appVersion,
    routineProjectId: routineProjectId !== null && input.data.projects.some(project => project.id === routineProjectId)
      ? routineProjectId
      : null,
    counts,
    data: input.data,
  }
}

// ───────────────────────────── 行校验 ─────────────────────────────

const text = v.string({ max: 2_000_000 })
const line = v.string({ max: 10_000 })
const shortName = v.test(value => typeof value === 'string' && value.length <= 200 && value.trim() !== '' && !value.includes('\x00'))
const projectFolderId = v.test(value => isIdOf('projectFolder', value))
const noteId = v.test(value => isIdOf('note', value))
// 日期范围可选 1,000 个项目。带「含无项目任务」的范围键最长 37,045 个字符。
const scopeKey = v.string({ max: 40_000 })
const id = checks.id
const optId = v.nullable(id)
/** 来源 ID 由模型提交，可能不是合法 ID（会记在 sourceCheck 里），这里只限长度。 */
const looseId = v.string({ min: 1, max: 200 })
const epoch = checks.epoch
const optEpoch = v.nullable(epoch)
const count = v.number({ integer: true, min: 0 })
const rowNo = v.number({ integer: true, min: 1 })
const bool = v.boolean()
const json: Check = v.test(value => isJson(value, 0))
const idArr = v.array(id, { max: 100_000 })
const looseIdArr = v.array(looseId, { max: 100_000 })
const source = v.literal('user', 'ai')

function isJson(value: unknown, depth: number): boolean {
  if (depth > 64) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(x => isJson(x, depth + 1))
  if (typeof value === 'object') return Object.values(value as Record<string, unknown>).every(x => isJson(x, depth + 1))
  return false
}

const originalIntervalShape = v.object({ startAt: epoch, endAt: epoch })
/** 原始区间都已关闭，终点不早于起点（和 session_intervals 的 CHECK 同一条件）。 */
const originalInterval: Check = (value, path) => {
  const bad = originalIntervalShape(value, path)
  if (bad !== null) return bad
  const { startAt, endAt } = value as { startAt: number; endAt: number }
  return endAt < startAt ? `${path}.endAt` : null
}

const ROW: Record<ExportTable, Check> = {
  projectFolders: v.object({ id: projectFolderId, name: shortName }),
  projects: v.object({
    id, folderId: v.nullable(projectFolderId), name: line, intent: text, color: count,
    archivedAt: optEpoch, createdAt: epoch, updatedAt: epoch,
  }),
  notes: v.object({ id: noteId, projectId: id, title: shortName, body: text, createdAt: epoch, updatedAt: epoch }),
  tasks: v.object({
    id, projectId: optId, title: line, status: v.literal('todo', 'doing', 'done'), description: text,
    dueDate: v.nullable(checks.localDate), dueTime: v.nullable(checks.localClock), estimateMinutes: v.nullable(rowNo),
    archivedAt: optEpoch, completedAt: optEpoch, source, proposalId: optId, createdAt: epoch, updatedAt: epoch,
  }),
  timeBlocks: v.object({
    id, kind: v.literal('task', 'routine'), taskId: optId, projectId: optId, title: line, startAt: epoch, endAt: epoch, tz: line, note: text,
    source, proposalId: optId, createdAt: epoch, updatedAt: epoch,
  }),
  timeBlockChanges: v.object({
    id: rowNo, blockId: id, oldStart: epoch, oldEnd: epoch, newStart: epoch, newEnd: epoch, changedAt: epoch, source, proposalId: optId,
  }),
  focusItems: v.object({ id: v.test(value => isIdOf('focusItem', value)), title: shortName }),
  workSessions: v.object({
    id, taskId: optId, blockId: optId, focusTitle: v.nullable(shortName), status: v.literal('running', 'paused', 'ended'),
    reconcilePending: bool, startedAt: epoch,
    endedAt: optEpoch, lastActivityAt: epoch, tz: line, pauseCount: count, createdAt: epoch, updatedAt: epoch, proposalId: optId,
    projectId: optId,
  }),
  sessionIntervals: v.object({ id: rowNo, sessionId: id, startAt: epoch, endAt: optEpoch }),
  sessionCorrections: v.object({
    id: rowNo, sessionId: id, kind: v.literal('start', 'end', 'reconcile'), oldValue: v.nullable(line), newValue: v.nullable(line),
    correctedAt: epoch, note: text,
  }),
  // 一个会话的区间数是暂停次数加上核对时开的新区间（选了丢弃空白或保留已记录的时长），100_000 足够
  sessionOriginals: v.object({ sessionId: id, startedAt: epoch, endedAt: epoch, intervals: v.array(originalInterval, { max: 100_000 }) }),
  entries: v.object({
    id, body: text, recordedAt: epoch, tz: line, projectId: optId, taskId: optId, sessionId: optId,
    sourceKind: v.literal('user', 'ai_conversation', 'review_insight'), sourceRef: optId, clientRequestId: v.nullable(line),
    requestHash: v.nullable(line), createdAt: epoch, updatedAt: epoch,
  }),
  conversations: v.object({
    id, status: v.literal('starting', 'active', 'unknown'), mode: v.literal('materials', 'scope-only', 'unscoped'), scope: json,
    scopeKey: v.nullable(scopeKey), snapshot: json, sharing: bool, includeNew: bool, projectId: optId, taskId: optId, openingQuestion: text,
    dshSessionId: v.nullable(line), hostProfile: v.nullable(line), model: json, startedAt: epoch, createdAt: epoch, updatedAt: epoch,
  }),
  conversationReturnedIds: v.object({ conversationId: id, materialId: id, firstReturnedAt: epoch }),
  reviews: v.object({
    id, scope: json, scopeKey, projectIds: idArr, status: v.literal('draft', 'saved'), currentVersionId: optId,
    createdAt: epoch, updatedAt: epoch,
  }),
  reviewVersions: v.object({
    id, reviewId: id, versionNo: rowNo, snapshot: json, rawText: text, parsed: json, check: json, edits: json,
    model: json, usage: json, generatedAt: epoch,
  }),
  plans: v.object({ id, request: json, currentVersionId: optId, createdAt: epoch, updatedAt: epoch }),
  planVersions: v.object({
    id, planId: id, versionNo: rowNo, request: json, snapshot: json, rawText: text, parsed: json, edits: json,
    model: json, usage: json, generatedAt: epoch,
  }),
  proposals: v.object({
    id,
    kind: v.literal('create_task', 'create_time_block', 'save_entry', 'add_focus_session', 'update_task', 'set_task_status', 'update_time_block'),
    originKind: v.literal('conversation', 'review', 'plan'),
    originId: id, fields: json, sourceIds: looseIdArr, reason: text, sourceCheck: json, dependsOn: optId,
    status: v.literal('pending', 'created', 'rejected'), result: json, idempotencyKey: v.nullable(line), argsHash: v.nullable(line),
    createdAt: epoch, decidedAt: optEpoch,
  }),
  scopeMemory: v.object({ scopeKey, excluded: looseIdArr, updatedAt: epoch }),
  talks: v.object({
    id: v.test(value => isIdOf('talk', value)), date: checks.localDate, startedAt: epoch, kind: v.literal('say', 'note'),
    state: v.literal('talking', 'written', 'dropped', 'undone'), live: bool, sessionId: v.nullable(line),
    mergedInto: v.nullable(v.test(value => isIdOf('talk', value))), data: json, updatedAt: epoch,
  }),
  talkObjects: v.object({ objectId: id, talkId: id, n: count, created: bool, date: v.nullable(checks.localDate) }),
}

const HEAD = v.object({
  format: v.literal(EXPORT_FORMAT),
  formatVersion: v.literal(EXPORT_FORMAT_VERSION),
  schemaVersion: rowNo,
  exportedAt: line,
  timeZone: line,
  appVersion: line,
  // 结构版本 8 之前的文件没有；有就得是项目 ID 或 null。指向的项目不在文件里不算损坏，恢复时不写回而已
  routineProjectId: v.optional(v.nullable(v.test(value => isIdOf('project', value)))),
  counts: v.any(),
  data: v.any(),
})

export type ExportCheck = { ok: true; file: ExportFile } | { ok: false; code: ErrorCode; detail: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fail(code: ErrorCode, detail: string): ExportCheck {
  return { ok: false, code, detail }
}

function withMissingColumn(rows: unknown, column: string): unknown {
  if (!Array.isArray(rows)) return rows
  return rows.map((row: unknown) => (isRecord(row) && !Object.hasOwn(row, column) ? { ...row, [column]: null } : row))
}

/** 旧备份里的 busy 块改成 routine；别的值原样留给逐行校验去拒绝。 */
function withRoutineKind(rows: unknown): unknown {
  if (!Array.isArray(rows)) return rows
  return rows.map((row: unknown) => (isRecord(row) && row.kind === 'busy' ? { ...row, kind: 'routine' } : row))
}

/**
 * 按结构版本补齐旧备份缺少的表和字段。已提供的内容仍按原值校验；当它们在声明的版本中已经存在时，
 * 缺失会被视为文件被截断或改过。版本 1 的会话下次修正时以已有区间作基线。这里不修改传入对象。
 */
function withOlderSchema(file: Record<string, unknown>): Record<string, unknown> {
  const { schemaVersion, data, counts } = file
  if (typeof schemaVersion !== 'number' || schemaVersion >= TALKS_SINCE || !isRecord(data) || !isRecord(counts)) return file
  let workSessions = data.workSessions
  if (schemaVersion < FOCUS_ITEMS_SINCE) workSessions = withMissingColumn(workSessions, 'focusTitle')
  // 版本 6 及更早的会话都是用户自己记的：补 null
  if (schemaVersion < SESSION_PROPOSAL_SINCE) workSessions = withMissingColumn(workSessions, 'proposalId')
  if (schemaVersion < SESSION_PROJECT_SINCE) workSessions = withMissingColumn(workSessions, 'projectId')
  return {
    ...file,
    data: {
      ...data,
      ...(schemaVersion < SESSION_ORIGINALS_SINCE && !Object.hasOwn(data, 'sessionOriginals') ? { sessionOriginals: [] } : {}),
      ...(schemaVersion < FOCUS_ITEMS_SINCE && !Object.hasOwn(data, 'focusItems') ? { focusItems: [] } : {}),
      ...(schemaVersion < PROJECT_FOLDERS_SINCE && !Object.hasOwn(data, 'projectFolders') ? { projectFolders: [] } : {}),
      workSessions,
      ...(schemaVersion < PROJECT_FOLDERS_SINCE ? { projects: withMissingColumn(data.projects, 'folderId') } : {}),
      // 版本 5 及更早的任务没有截止时间：补 null，原有的截止日期照原值保留
      ...(schemaVersion < TASK_DUE_TIME_SINCE ? { tasks: withMissingColumn(data.tasks, 'dueTime') } : {}),
      // 版本 7 及更早的时间块：busy 改名 routine，项目补 null
      ...(schemaVersion < ROUTINE_SINCE ? { timeBlocks: withRoutineKind(withMissingColumn(data.timeBlocks, 'projectId')) } : {}),
      // 版本 8 及更早没有项目笔记
      ...(schemaVersion < NOTES_SINCE && !Object.hasOwn(data, 'notes') ? { notes: [] } : {}),
      // 版本 10 及更早没有和内置 Agent 的对话
      ...(Object.hasOwn(data, 'talks') ? {} : { talks: [] }),
      ...(Object.hasOwn(data, 'talkObjects') ? {} : { talkObjects: [] }),
    },
    counts: {
      ...counts,
      ...(schemaVersion < SESSION_ORIGINALS_SINCE && !Object.hasOwn(counts, 'sessionOriginals') ? { sessionOriginals: 0 } : {}),
      ...(schemaVersion < FOCUS_ITEMS_SINCE && !Object.hasOwn(counts, 'focusItems') ? { focusItems: 0 } : {}),
      ...(schemaVersion < PROJECT_FOLDERS_SINCE && !Object.hasOwn(counts, 'projectFolders') ? { projectFolders: 0 } : {}),
      ...(schemaVersion < NOTES_SINCE && !Object.hasOwn(counts, 'notes') ? { notes: 0 } : {}),
      ...(Object.hasOwn(counts, 'talks') ? {} : { talks: 0 }),
      ...(Object.hasOwn(counts, 'talkObjects') ? {} : { talkObjects: 0 }),
    },
  }
}

/** 校验一个已经 JSON.parse 过的导出文件对象（design-spec 11.2 第 1 步）。 */
export function checkExportFile(value: unknown): ExportCheck {
  if (!isRecord(value) || value.format !== EXPORT_FORMAT) return fail('daybook/restore/invalid-format', 'format')
  if (value.formatVersion !== EXPORT_FORMAT_VERSION) return fail('daybook/restore/version-mismatch', 'formatVersion')
  if (typeof value.schemaVersion === 'number' && value.schemaVersion > EXPORT_SCHEMA_VERSION) {
    return fail('daybook/restore/version-mismatch', 'schemaVersion')
  }
  const head = validate(HEAD, value)
  if (head !== null) return fail('daybook/restore/invalid-format', head)
  const filled = withOlderSchema(value)
  const data = filled.data
  const counts = filled.counts
  if (!isRecord(data)) return fail('daybook/restore/invalid-format', 'data')
  if (!isRecord(counts)) return fail('daybook/restore/invalid-format', 'counts')
  for (const key of Object.keys(data)) {
    if (!(EXPORT_TABLES as readonly string[]).includes(key)) return fail('daybook/restore/invalid-format', `data.${key}`)
  }
  for (const table of EXPORT_TABLES) {
    const rows = data[table]
    if (!Array.isArray(rows)) return fail('daybook/restore/invalid-format', `data.${table}`)
    // counts 与行数不一致说明文件被截断或改过
    if (counts[table] !== rows.length) return fail('daybook/restore/invalid-format', `counts.${table}`)
    const rowCheck = ROW[table]
    for (let i = 0; i < rows.length; i++) {
      const bad = validate(rowCheck, rows[i])
      if (bad !== null) return fail('daybook/restore/invalid-record', `${table}[${i}].${bad}`)
    }
  }
  const file = filled as unknown as ExportFile
  const integrity = checkIntegrity(file.data)
  if (integrity !== null) return fail('daybook/restore/integrity', integrity)
  return { ok: true, file }
}

/** 收集一列的值并检查唯一；返回集合，或第一个重复所在的位置。 */
function uniqueSet<T>(rows: readonly T[], table: string, field: string, pick: (row: T) => string | number | null): Set<string> | string {
  const set = new Set<string>()
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (row === undefined) continue
    const value = pick(row)
    if (value === null) continue
    const key = String(value)
    if (set.has(key)) return `${table}[${i}].${field} duplicate`
    set.add(key)
  }
  return set
}

/** 引用完整性与唯一约束：返回第一个问题的位置，没有问题返回 null。 */
export function checkIntegrity(d: ExportData): string | null {
  const sets: Record<string, Set<string>> = {}
  const unique: Array<[string, Set<string> | string]> = [
    ['projectFolders', uniqueSet(d.projectFolders, 'projectFolders', 'id', r => r.id)],
    ['projects', uniqueSet(d.projects, 'projects', 'id', r => r.id)],
    ['notes', uniqueSet(d.notes, 'notes', 'id', r => r.id)],
    ['tasks', uniqueSet(d.tasks, 'tasks', 'id', r => r.id)],
    ['timeBlocks', uniqueSet(d.timeBlocks, 'timeBlocks', 'id', r => r.id)],
    ['timeBlockChanges', uniqueSet(d.timeBlockChanges, 'timeBlockChanges', 'id', r => r.id)],
    ['focusItems', uniqueSet(d.focusItems, 'focusItems', 'id', r => r.id)],
    ['workSessions', uniqueSet(d.workSessions, 'workSessions', 'id', r => r.id)],
    ['sessionIntervals', uniqueSet(d.sessionIntervals, 'sessionIntervals', 'id', r => r.id)],
    ['sessionCorrections', uniqueSet(d.sessionCorrections, 'sessionCorrections', 'id', r => r.id)],
    ['sessionOriginals', uniqueSet(d.sessionOriginals, 'sessionOriginals', 'sessionId', r => r.sessionId)],
    ['entries', uniqueSet(d.entries, 'entries', 'id', r => r.id)],
    ['entryRequests', uniqueSet(d.entries, 'entries', 'clientRequestId', r => r.clientRequestId)],
    ['conversations', uniqueSet(d.conversations, 'conversations', 'id', r => r.id)],
    ['dshSessions', uniqueSet(d.conversations, 'conversations', 'dshSessionId', r => r.dshSessionId)],
    ['returned', uniqueSet(d.conversationReturnedIds, 'conversationReturnedIds', 'materialId', r => `${r.conversationId}\n${r.materialId}`)],
    ['reviews', uniqueSet(d.reviews, 'reviews', 'id', r => r.id)],
    ['reviewVersions', uniqueSet(d.reviewVersions, 'reviewVersions', 'id', r => r.id)],
    ['reviewVersionNos', uniqueSet(d.reviewVersions, 'reviewVersions', 'versionNo', r => `${r.reviewId}\n${r.versionNo}`)],
    ['plans', uniqueSet(d.plans, 'plans', 'id', r => r.id)],
    ['planVersions', uniqueSet(d.planVersions, 'planVersions', 'id', r => r.id)],
    ['planVersionNos', uniqueSet(d.planVersions, 'planVersions', 'versionNo', r => `${r.planId}\n${r.versionNo}`)],
    ['proposals', uniqueSet(d.proposals, 'proposals', 'id', r => r.id)],
    ['proposalKeys', uniqueSet(d.proposals, 'proposals', 'idempotencyKey', r => r.idempotencyKey)],
    ['scopeMemory', uniqueSet(d.scopeMemory, 'scopeMemory', 'scopeKey', r => r.scopeKey)],
    ['talks', uniqueSet(d.talks, 'talks', 'id', r => r.id)],
    ['talkObjects', uniqueSet(d.talkObjects, 'talkObjects', 'objectId', r => `${r.objectId}\n${r.talkId}\n${r.n}`)],
  ]
  for (const [name, result] of unique) {
    if (typeof result === 'string') return result
    sets[name] = result
  }
  const has = (name: string, key: string | null): boolean => key === null || sets[name]?.has(key) === true

  for (const [i, p] of d.projects.entries()) if (!has('projectFolders', p.folderId)) return `projects[${i}].folderId`
  for (const [i, n] of d.notes.entries()) if (!has('projects', n.projectId)) return `notes[${i}].projectId`
  for (const [i, t] of d.tasks.entries()) {
    if (!has('projects', t.projectId)) return `tasks[${i}].projectId`
    // 截止时间必须配截止日期（和数据库的 CHECK 一致），否则恢复时插入会失败
    if (t.dueTime !== null && t.dueDate === null) return `tasks[${i}].dueTime`
  }
  for (const [i, b] of d.timeBlocks.entries()) {
    if (b.endAt <= b.startAt) return `timeBlocks[${i}].endAt`
    if (b.kind === 'task' ? (b.taskId === null || !has('tasks', b.taskId)) : b.taskId !== null) return `timeBlocks[${i}].taskId`
    // 和数据库的 CHECK 一致：任务块的项目跟着任务走，自己不存项目
    if (b.kind === 'task' ? b.projectId !== null : !has('projects', b.projectId)) return `timeBlocks[${i}].projectId`
  }
  for (const [i, c] of d.timeBlockChanges.entries()) if (!has('timeBlocks', c.blockId)) return `timeBlockChanges[${i}].blockId`
  let open = 0
  for (const [i, s] of d.workSessions.entries()) {
    if (!has('tasks', s.taskId)) return `workSessions[${i}].taskId`
    if (!has('timeBlocks', s.blockId) || (s.taskId === null && s.blockId !== null)) return `workSessions[${i}].blockId`
    if (s.focusTitle !== null && s.taskId !== null) return `workSessions[${i}].focusTitle`
    // 和数据库的 CHECK 一致：挂了任务的会话自己不存项目
    if (!has('projects', s.projectId) || (s.taskId !== null && s.projectId !== null)) return `workSessions[${i}].projectId`
    if ((s.status === 'ended') !== (s.endedAt !== null)) return `workSessions[${i}].endedAt`
    if (s.status !== 'ended') open++
    if (open > 1) return `workSessions[${i}].status more than one open session`
  }
  for (const [i, x] of d.sessionIntervals.entries()) {
    if (!has('workSessions', x.sessionId)) return `sessionIntervals[${i}].sessionId`
    if (x.endAt !== null && x.endAt < x.startAt) return `sessionIntervals[${i}].endAt`
  }
  for (const [i, x] of d.sessionCorrections.entries()) if (!has('workSessions', x.sessionId)) return `sessionCorrections[${i}].sessionId`
  // 原始起止只在修正已结束的会话时写入：指向不存在或没结束的会话，都不是小程序写出来的
  const endedSessions = new Set(d.workSessions.filter(s => s.status === 'ended').map(s => s.id))
  for (const [i, x] of d.sessionOriginals.entries()) if (!endedSessions.has(x.sessionId)) return `sessionOriginals[${i}].sessionId`
  for (const [i, e] of d.entries.entries()) {
    if (!has('projects', e.projectId)) return `entries[${i}].projectId`
    if (!has('tasks', e.taskId)) return `entries[${i}].taskId`
    if (!has('workSessions', e.sessionId)) return `entries[${i}].sessionId`
  }
  for (const [i, x] of d.conversationReturnedIds.entries()) {
    if (!has('conversations', x.conversationId)) return `conversationReturnedIds[${i}].conversationId`
  }
  for (const [i, x] of d.reviewVersions.entries()) if (!has('reviews', x.reviewId)) return `reviewVersions[${i}].reviewId`
  for (const [i, x] of d.planVersions.entries()) if (!has('plans', x.planId)) return `planVersions[${i}].planId`
  // 当前版本必须是本复盘、本规划自己的版本
  const reviewOf = new Map(d.reviewVersions.map(x => [x.id, x.reviewId]))
  for (const [i, r] of d.reviews.entries()) {
    if (r.currentVersionId !== null && reviewOf.get(r.currentVersionId) !== r.id) return `reviews[${i}].currentVersionId`
  }
  const planOf = new Map(d.planVersions.map(x => [x.id, x.planId]))
  for (const [i, p] of d.plans.entries()) {
    if (p.currentVersionId !== null && planOf.get(p.currentVersionId) !== p.id) return `plans[${i}].currentVersionId`
  }
  for (const [i, p] of d.proposals.entries()) {
    if (!has('proposals', p.dependsOn) || p.dependsOn === p.id) return `proposals[${i}].dependsOn`
  }
  // objectId 指向的对象可能已经删掉了，只查是哪一段
  for (const [i, x] of d.talkObjects.entries()) if (!has('talks', x.talkId)) return `talkObjects[${i}].talkId`
  return null
}
