// 对话记录表行的读取（design-spec 7.2 conversations、conversation_returned_ids）。材料、对话、工具、行动建议四个服务共用。
// scope_json、snapshot_json、model_json 都是这个切片写的，但导出文件恢复时只按「是 JSON」检查（shared/export-format.ts），
// 所以读回来一律按不可信的形状核对：认不出的快照当作没有快照（工具按未附加范围处理），不报错、不记内容。

import type { DatabaseSync } from 'node:sqlite'
import { isIdOf } from '../../../../shared/ids.ts'
import type {
  ConversationMode, Id, MaterialRef, MaterialSnapshot, MaterialType, ModelInfo, ProgramStats, Scope,
} from '../../../../shared/types.ts'
import { parseLocalDate } from '../../../../shared/time.ts'
import { v, validate, type Check } from '../../../../shared/validate.ts'
import { conversationMode, conversationStatus, parseModelInfo } from '../rows.ts'
import { flag, int, many, one, str, strOrNull, type Row } from '../sql.ts'

export const MATERIAL_TYPES: readonly MaterialType[] = ['project', 'task', 'block', 'session', 'entry']

/** 对话记录的一行，JSON 列已解析。 */
export interface ConversationRecord {
  id: Id
  status: 'starting' | 'active' | 'unknown'
  mode: ConversationMode
  /** unscoped 或认不出时为 null。 */
  scope: Scope | null
  /** 开对话时整类排除的材料（存在 scope_json 里）：之后新增的同类材料也不可读（10.4「排除项永远不可读」）。 */
  excludeTypes: MaterialType[]
  scopeKey: string | null
  /** unscoped 或认不出时为 null。 */
  snapshot: MaterialSnapshot | null
  sharing: boolean
  includeNew: boolean
  projectId: Id | null
  taskId: Id | null
  openingQuestion: string
  dshSessionId: string | null
  hostProfile: string | null
  model: ModelInfo | null
  startedAt: number
  createdAt: number
  updatedAt: number
}

export const CONVERSATION_COLUMNS = `id, status, mode, scope_json, scope_key, snapshot_json, sharing, include_new, project_id, task_id,
  opening_question, dsh_session_id, host_profile, model_json, started_at, created_at, updated_at`

/**
 * 范围里的日历日：真实存在，并且在 1970-01-02 到 9999-12-30 之间。坑：日期范围的终点要「加一天」再换成时间点
 * （shared/time.ts 的 dayRange），9999-12-31 加一天是五位数的年份，解析不了会抛 RangeError；时间点也不该是负数。
 */
export const SCOPE_DATE: Check = v.test(value => typeof value === 'string' && parseLocalDate(value) !== null
  && value >= '1970-01-02' && value <= '9999-12-30')

const LOCAL_DATE = SCOPE_DATE
const id = (kind: 'project' | 'task'): Check => v.test(value => isIdOf(kind, value))

/** 存储里的范围：形状对、ID 前缀对就接受（是否存在由用到的地方再查）。 */
const STORED_SCOPE = v.union('kind', {
  'task': v.object({ kind: v.literal('task'), taskId: id('task') }, { exact: false }),
  'project': v.object({ kind: v.literal('project'), projectId: id('project') }, { exact: false }),
  'range': v.object({
    kind: v.literal('range'), from: LOCAL_DATE, to: LOCAL_DATE, projectIds: v.array(id('project')), includeInbox: v.boolean(),
    includeNoProject: v.optional(v.boolean()),
  }, { exact: false }),
  'project-range': v.object({ kind: v.literal('project-range'), projectId: id('project'), from: LOCAL_DATE, to: LOCAL_DATE }, { exact: false }),
})

const REF = v.object({
  type: v.literal(...MATERIAL_TYPES),
  id: v.string({ min: 1, max: 200 }),
  updatedAt: v.number(),
  time: v.optional(v.string()),
  title: v.optional(v.string()),
}, { exact: false })

const COUNT = v.number({ min: 0 })
const STATS = v.object({
  tasks: v.object({ total: COUNT, todo: COUNT, doing: COUNT, done: COUNT }, { exact: false }),
  blocks: v.object({ count: COUNT, plannedMinutes: COUNT }, { exact: false }),
  sessions: v.object({ count: COUNT, actualMinutes: COUNT }, { exact: false }),
  entries: v.object({ total: COUNT, user: COUNT, aiConversation: COUNT, reviewInsight: COUNT }, { exact: false }),
  range: v.nullable(v.object({ from: LOCAL_DATE, to: LOCAL_DATE }, { exact: false })),
}, { exact: false })

const SNAPSHOT = v.object({
  version: v.literal(1),
  generatedAt: v.number(),
  tz: v.string(),
  scope: STORED_SCOPE,
  scopeLabel: v.string(),
  items: v.array(REF),
  stats: STATS,
  excluded: v.array(REF),
  truncated: v.array(REF),
  budget: v.object({ limit: v.number(), estimated: v.number() }, { exact: false }),
  requestedExclusions: v.optional(v.array(v.string({ min: 1, max: 200 }))),
}, { exact: false })

function parseJson(text: string | null): unknown {
  if (text === null) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function copyRef(raw: unknown): MaterialRef {
  const r = raw as Record<string, unknown>
  const ref: MaterialRef = { type: r.type as MaterialType, id: r.id as string, updatedAt: r.updatedAt as number }
  if (typeof r.time === 'string') ref.time = r.time
  if (typeof r.title === 'string') ref.title = r.title
  return ref
}

function copyScope(raw: unknown): Scope {
  const s = raw as Record<string, unknown>
  switch (s.kind) {
    case 'task': return { kind: 'task', taskId: s.taskId as Id }
    case 'project': return { kind: 'project', projectId: s.projectId as Id }
    case 'range': return {
      kind: 'range', from: s.from as string, to: s.to as string, projectIds: [...(s.projectIds as Id[])], includeInbox: s.includeInbox as boolean,
      // 旧数据没有这个字段，按不含；不含时也不写出来，范围键和存储形状都和加这个选项之前一样
      ...(s.includeNoProject === true ? { includeNoProject: true } : {}),
    }
    default: return { kind: 'project-range', projectId: s.projectId as Id, from: s.from as string, to: s.to as string }
  }
}

/** 解析存储里的范围；认不出时返回 null。 */
export function parseStoredScope(raw: unknown): Scope | null {
  return validate(STORED_SCOPE, raw) === null ? copyScope(raw) : null
}

/** 解析快照 JSON；形状认不出时返回 null（只按引用读，不复制多余字段）。 */
export function parseSnapshot(text: string | null): MaterialSnapshot | null {
  const raw = parseJson(text)
  if (validate(SNAPSHOT, raw) !== null) return null
  const s = raw as Record<string, unknown>
  const budget = s.budget as Record<string, number>
  return {
    version: 1,
    generatedAt: s.generatedAt as number,
    tz: s.tz as string,
    scope: copyScope(s.scope),
    scopeLabel: s.scopeLabel as string,
    items: (s.items as unknown[]).map(copyRef),
    stats: s.stats as ProgramStats,
    excluded: (s.excluded as unknown[]).map(copyRef),
    truncated: (s.truncated as unknown[]).map(copyRef),
    budget: { limit: budget.limit ?? 0, estimated: budget.estimated ?? 0 },
    ...(Array.isArray(s.requestedExclusions) ? { requestedExclusions: s.requestedExclusions as string[] } : {}),
  }
}

/** scope_json：范围本身，外加开对话时整类排除的类型（excludeTypes，这一列只有这个切片读）。 */
export function scopeJson(scope: Scope, excludeTypes: readonly MaterialType[]): string {
  return JSON.stringify({ ...scope, excludeTypes: [...excludeTypes] })
}

function parseExcludeTypes(raw: unknown): MaterialType[] {
  if (typeof raw !== 'object' || raw === null) return []
  const list = (raw as Record<string, unknown>).excludeTypes
  if (!Array.isArray(list)) return []
  return MATERIAL_TYPES.filter(type => list.includes(type))
}

export function conversationFromRow(row: Row): ConversationRecord {
  const scopeRaw = parseJson(strOrNull(row, 'scope_json'))
  const mode = conversationMode(str(row, 'mode'))
  return {
    id: str(row, 'id'),
    status: conversationStatus(str(row, 'status')),
    mode,
    scope: mode === 'unscoped' ? null : parseStoredScope(scopeRaw),
    excludeTypes: parseExcludeTypes(scopeRaw),
    scopeKey: strOrNull(row, 'scope_key'),
    snapshot: mode === 'unscoped' ? null : parseSnapshot(strOrNull(row, 'snapshot_json')),
    sharing: flag(row, 'sharing'),
    includeNew: flag(row, 'include_new'),
    projectId: strOrNull(row, 'project_id'),
    taskId: strOrNull(row, 'task_id'),
    openingQuestion: str(row, 'opening_question'),
    dshSessionId: strOrNull(row, 'dsh_session_id'),
    hostProfile: strOrNull(row, 'host_profile'),
    model: parseModelInfo(strOrNull(row, 'model_json')),
    startedAt: int(row, 'started_at'),
    createdAt: int(row, 'created_at'),
    updatedAt: int(row, 'updated_at'),
  }
}

export function loadConversation(db: DatabaseSync, conversationId: Id): ConversationRecord | null {
  const row = one(db, `SELECT ${CONVERSATION_COLUMNS} FROM conversations WHERE id = ?`, conversationId)
  return row === undefined ? null : conversationFromRow(row)
}

export function conversationOfSession(db: DatabaseSync, sessionId: string): ConversationRecord | null {
  const row = one(db, `SELECT ${CONVERSATION_COLUMNS} FROM conversations WHERE dsh_session_id = ?`, sessionId)
  return row === undefined ? null : conversationFromRow(row)
}

/** 本会话经工具实际返回过的材料 ID（引用校验的允许集合的一半，10.6）。 */
export function returnedIds(db: DatabaseSync, conversationId: Id): Set<Id> {
  return new Set(many(db, 'SELECT material_id FROM conversation_returned_ids WHERE conversation_id = ?', conversationId)
    .map(row => str(row, 'material_id')))
}

/**
 * 对话里提交的建议的引用依据（D22）：快照里实际发送的条目 ∪ 工具实际返回过的 ID，再减去排除项。
 * 「只附加范围」的对话第一条消息里没有条目，实际发送的为空，模型只能引用它经工具读到的。
 */
export function citationBasis(db: DatabaseSync, record: ConversationRecord): { allowed: Set<Id>; excluded: Set<Id> } {
  const snapshot = record.snapshot
  const sent = snapshot === null || record.mode !== 'materials' ? [] : snapshot.items.map(ref => ref.id)
  const allowed = new Set<Id>([...sent, ...returnedIds(db, record.id)])
  const excluded = new Set<Id>(snapshot?.excluded.map(ref => ref.id) ?? [])
  return { allowed, excluded }
}
