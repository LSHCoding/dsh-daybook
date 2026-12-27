// 行动建议（需求 P-03、P-04、X-05、AT-16、AT-20、AT-21、AT-36；design-spec 7.2 proposals、7.3、10.6、10.9）。
//
// - 模型只能生成待确认的建议（红线 3）：这里的写入只有 proposals 表；任务、时间块、记录只在用户确认时由领域服务创建，
//   带 source = 'ai' 和 proposal_id（D38），记录带来源类型和 source_ref（R-04）。Host 没有任何写入接口。
// - 存储状态只有 pending / created / rejected；「来源无效」「无范围来源」「目标已变化」「需要决定」等是每次显示、确认时
//   按当前数据现算的标记（D21）。来源校验的结果在提交时存进 source_check_json：对话记录被删除后，留下的建议照这份结果判定（10.6）。
// - 确认：每条一个事务——不是 pending 就返回已有结果（重复点击、重启后再点都只建一次，AT-21）；按当前数据重新校验（P-04、AT-23）；
//   与已有块重叠要用户选「仍然创建」；时间块依赖同一批里的新任务建议时，同一事务里先确认那条任务建议，任一失败都不留下对象。
// - 工具提交（daybook_propose）：幂等键 <会话>:<callId>:<序号> 加参数哈希，同键同哈希按重放处理，同键不同哈希在键后加
//   #<哈希前 8 位> 另存（模型服务可能跨轮次复用 call_0 这样的 ID，审查 SEC-17）；每个对话最多 50 条待确认（审查 SEC-13）。
// - 复盘下一步、规划的建议用确定的幂等键提交（submitFromOrigin），重复调用返回同一条建议（审查 SEC-07）。
// - 时间已经过去：对话来的建议（dsh 会话、MCP 的 Agent）只作提示，照样能确认，用来补记做过的安排（V0.1.7 需求 5）；
//   规划、复盘来的仍然拦，规划只排未来。
// - 确认是本地写入，dsh 离线也能做（AT-36）；这里不碰 Host。
// - 外部 Agent（MCP，V0.1.4 design-spec 4）：每次写入先成为一条建议，来源是这个 Agent 当天的 unscoped 对话记录
//   （dsh_session_id = mcp:<agent>:<日期>）。多出四种建议：补记专注、改任务、改任务状态、改时间块，只由 Agent 产生，
//   待确认页只能确认或拒绝、不能编辑（edit 只认原来三种）；确认时走 sessions.add、tasks.update/move/archive/unarchive/setStatus、
//   blocks.update，和用户在界面上改是同一段代码。不改任务说明和记录正文，不删除任何东西（红线 1）；
//   完成任务不替用户结束计时，挪时间块不改会话和记录（红线 2）。Agent 记录最多 200 条待确认。
// 日志只记数量和错误码，不记标题、正文。

import { createHash } from 'node:crypto'
import { MAX_CONFIRM_ITEMS, MAX_REJECT_IDS } from '../../../shared/app-api.ts'
import { checkCitations } from '../../../shared/citations.ts'
import { DaybookError, toErrorInfo, type ErrorInfo } from '../../../shared/errors.ts'
import { isIdOf } from '../../../shared/ids.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { agentDisplayName, agentOfSessionId, BUILTIN_AGENT, isAgentSessionId } from '../../../shared/mcp.ts'
import { formatLocalDateTime, isLocalClock, localDateOf } from '../../../shared/time.ts'
import type { ProposeToolResult } from '../../../shared/tools.ts'
import type {
  BlockDraft, BlockProposalFields, BlockUpdateProposalFields, CalendarBlock, ConfirmItem, ConfirmOutcome, EntryProposalFields, EntryTarget,
  FocusSessionProposalFields, Id, LocalDate, Proposal, ProposalFields, ProposalFlag, ProposalKind, ProposalOrigin, ProposalResultBefore,
  ProposalResultItem, ProposalStatus, ProposalView, TaskProposalFields, TaskStatusProposalFields, TaskUpdateChanges,
  TaskUpdateProposalFields, TimeBlock,
} from '../../../shared/types.ts'
import { v, validate, type Check } from '../../../shared/validate.ts'
import { newId } from '../store/ids.ts'
import { loadConversation, citationBasis } from './ai/records.ts'
import { tAi, type AiStringKey } from './ai/strings.ts'
import { archiveStateOfRow, isTaskArchived, type TaskArchiveState } from './archived.ts'
import { onCommit, write, type DomainContext } from './context.ts'
import type { DomainServices } from './index.ts'
import { ensure, EPOCH, idOf, isRealLocalDate, TARGET_CHECK } from './params.ts'
import type { TaskUpdateParams } from './tasks.ts'
import { MAX_ADDED_SESSION_MS } from './sessions.ts'
import { exec, int, intOrNull, looseStr, many, one, oneOf, str, strOrNull, type Row } from './sql.ts'

/** 草案字段的长度上限（审查 SEC-13）：标题 200、说明 4,000、记录正文 20,000、理由 500；时间块备注同说明。 */
export const PROPOSAL_LIMITS = { title: 200, description: 4_000, note: 4_000, body: 20_000, reason: 500 } as const
/** 每个对话记录最多这么多条待确认建议。 */
export const MAX_PENDING_PER_CONVERSATION = 50
/** 外部 Agent 的对话记录（一个 Agent 一天一条）最多这么多条待确认建议（V0.1.4 design-spec 4.3）：一次调用最多 50 条，批量写入比 dsh 会话多。 */
export const MAX_PENDING_PER_AGENT = 200
/** 一条建议最多引用这么多个来源。 */
export const MAX_SOURCE_IDS = 100
/** 「已处理」页列出最近这么多条。 */
const PROCESSED_LIMIT = 200
const KINDS: readonly ProposalKind[] = [
  'create_task', 'create_time_block', 'save_entry', 'add_focus_session', 'update_task', 'set_task_status', 'update_time_block',
]
const ORIGINS: readonly ProposalOrigin[] = ['conversation', 'review', 'plan']
const STATUSES: readonly ProposalStatus[] = ['pending', 'created', 'rejected']

// ───────────────────────────── 存储形状 ─────────────────────────────

/** 提交时的来源校验结果（10.6）：kind 为 no-scope 时来自未附加范围的会话，没有材料可以引用。 */
export interface SourceCheck {
  kind: 'checked' | 'no-scope'
  valid: Id[]
  invalid: Id[]
}

/** 确认后创建或改动的对象。session 是补记的专注；改任务、改时间块的结果指向被改的那个对象，并在 before 里留下被改字段的原值。 */
type ResultItem = ProposalResultItem

interface ProposalRow {
  id: Id
  origin: ProposalOrigin
  originId: Id
  data: ProposalFields
  sourceIds: Id[]
  reason: string
  check: SourceCheck
  dependsOn: Id | null
  status: ProposalStatus
  result: ResultItem[] | null
  key: string | null
  argsHash: string | null
  createdAt: number
  decidedAt: number | null
}

const REAL_DATE: Check = v.test(value => typeof value === 'string' && isRealLocalDate(value))
const CLOCK: Check = v.test(isLocalClock)
const ESTIMATE = v.number({ integer: true, min: 1, max: 1_000_000 })

const TASK_FIELDS = v.object({
  title: v.string(),
  description: v.string(),
  projectId: v.nullable(idOf('project')),
  dueDate: v.nullable(REAL_DATE),
  // 截止时刻只有外部 Agent 的建议会带（V0.1.4）；旧建议、dsh 侧工具的建议没有这个键
  dueTime: v.optional(v.nullable(CLOCK)),
  estimateMinutes: v.nullable(ESTIMATE),
})
const BLOCK_FIELDS = v.object({
  taskId: v.nullable(idOf('task')),
  startAt: EPOCH,
  endAt: EPOCH,
  tz: v.string({ max: 100 }),
  note: v.string(),
  // 日常块（V0.1.7）：只有外部 Agent 的建议会带；任务块和旧建议没有这个键
  routine: v.optional(v.object({ title: v.string(), projectId: v.nullable(idOf('project')) })),
})
const ENTRY_FIELDS = v.object({ body: v.string(), target: v.nullable(TARGET_CHECK) })
const FOCUS_FIELDS = v.object({
  taskId: v.nullable(idOf('task')),
  title: v.string(),
  startAt: EPOCH,
  endAt: EPOCH,
  tz: v.string({ max: 100 }),
  projectId: v.optional(idOf('project')),
})
const TASK_CHANGES = v.object({
  title: v.optional(v.string()),
  dueDate: v.optional(v.nullable(REAL_DATE)),
  dueTime: v.optional(v.nullable(CLOCK)),
  estimateMinutes: v.optional(v.nullable(ESTIMATE)),
  projectId: v.optional(v.nullable(idOf('project'))),
  archived: v.optional(v.boolean()),
})
const TASK_UPDATE_FIELDS = v.object({ taskId: idOf('task'), changes: TASK_CHANGES })
const TASK_STATUS_FIELDS = v.object({ taskId: idOf('task'), status: v.literal('todo', 'doing', 'done') })
const BLOCK_UPDATE_FIELDS = v.object({
  blockId: idOf('block'),
  startAt: v.optional(EPOCH),
  endAt: v.optional(EPOCH),
  note: v.optional(v.string()),
  // 日常块的标题、项目（V0.1.9）；旧建议没有这个键
  routine: v.optional(v.object({ title: v.optional(v.string()), projectId: v.optional(v.nullable(idOf('project'))) })),
})

/** ProposalFields 的形状（编辑、复盘与规划提交都按它查）；长度另按 PROPOSAL_LIMITS 查，超出报 too-long。 */
export const PROPOSAL_DATA_CHECK: Check = v.union('kind', {
  create_task: v.object({ kind: v.literal('create_task'), fields: TASK_FIELDS }),
  create_time_block: v.object({ kind: v.literal('create_time_block'), fields: BLOCK_FIELDS }),
  save_entry: v.object({ kind: v.literal('save_entry'), fields: ENTRY_FIELDS }),
})

/**
 * 外部 Agent 能提交的全部七种（V0.1.4）。新四种不在 PROPOSAL_DATA_CHECK 里：它们在待确认页只能确认或拒绝，
 * edit 和复盘、规划的提交都不接受。
 */
const AGENT_DATA_CHECK: Check = v.union('kind', {
  create_task: v.object({ kind: v.literal('create_task'), fields: TASK_FIELDS }),
  create_time_block: v.object({ kind: v.literal('create_time_block'), fields: BLOCK_FIELDS }),
  save_entry: v.object({ kind: v.literal('save_entry'), fields: ENTRY_FIELDS }),
  add_focus_session: v.object({ kind: v.literal('add_focus_session'), fields: FOCUS_FIELDS }),
  update_task: v.object({ kind: v.literal('update_task'), fields: TASK_UPDATE_FIELDS }),
  set_task_status: v.object({ kind: v.literal('set_task_status'), fields: TASK_STATUS_FIELDS }),
  update_time_block: v.object({ kind: v.literal('update_time_block'), fields: BLOCK_UPDATE_FIELDS }),
})

const LOOSE_ID = v.string({ min: 1, max: 200 })
const RESULT_CHECK = v.array(v.object({ type: v.literal('task', 'block', 'entry', 'session'), id: v.string() }, { exact: false }))
const CHECK_SHAPE = v.object({ kind: v.literal('checked', 'no-scope'), valid: v.array(v.string()), invalid: v.array(v.string()) }, { exact: false })

function parseJson(text: string | null): unknown {
  if (text === null) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** 恢复导入的数据只按「是 JSON」检查过：认不出的草案当作空草案（显示为「内容不完整」，用户可以拒绝），不报错。 */
function parseFields(kind: ProposalKind, text: string): ProposalFields {
  const raw = parseJson(text)
  switch (kind) {
    case 'create_task': {
      if (validate(TASK_FIELDS, raw) === null) {
        const { title, description, projectId, dueDate, dueTime, estimateMinutes } = raw as TaskProposalFields
        return { kind, fields: { title, description, projectId, dueDate, ...(dueTime === undefined ? {} : { dueTime }), estimateMinutes } }
      }
      return { kind, fields: { title: '', description: '', projectId: null, dueDate: null, estimateMinutes: null } }
    }
    case 'create_time_block': {
      if (validate(BLOCK_FIELDS, raw) === null) return { kind, fields: copyBlock(raw as BlockProposalFields) }
      return { kind, fields: { taskId: null, startAt: 0, endAt: 0, tz: 'UTC', note: '' } }
    }
    case 'save_entry': {
      if (validate(ENTRY_FIELDS, raw) === null) {
        const f = raw as EntryProposalFields
        return { kind, fields: { body: f.body, target: f.target === null ? null : copyTarget(f.target) } }
      }
      return { kind, fields: { body: '', target: null } }
    }
    // 新四种认不出时的空草案：ID 为空串，evaluate 标「内容不完整」
    case 'add_focus_session':
      return { kind, fields: validate(FOCUS_FIELDS, raw) === null ? copyFocus(raw as FocusSessionProposalFields) : { taskId: null, title: '', startAt: 0, endAt: 0, tz: 'UTC' } }
    case 'update_task':
      return { kind, fields: validate(TASK_UPDATE_FIELDS, raw) === null ? copyTaskUpdate(raw as TaskUpdateProposalFields) : { taskId: '', changes: {} } }
    case 'set_task_status': {
      if (validate(TASK_STATUS_FIELDS, raw) === null) {
        const f = raw as TaskStatusProposalFields
        return { kind, fields: { taskId: f.taskId, status: f.status } }
      }
      return { kind, fields: { taskId: '', status: 'todo' } }
    }
    case 'update_time_block':
      return { kind, fields: validate(BLOCK_UPDATE_FIELDS, raw) === null ? copyBlockUpdate(raw as BlockUpdateProposalFields) : { blockId: '' } }
  }
}

/** 日常块不关联任务：带了 routine 时 taskId 一律置空。 */
function copyBlock(f: BlockProposalFields): BlockProposalFields {
  const fields = { taskId: f.taskId, startAt: f.startAt, endAt: f.endAt, tz: f.tz, note: f.note }
  return f.routine === undefined ? fields : { ...fields, taskId: null, routine: { title: f.routine.title, projectId: f.routine.projectId } }
}

/** 关联了任务的专注跟着任务的项目走，不另带项目。 */
function copyFocus(f: FocusSessionProposalFields): FocusSessionProposalFields {
  return {
    taskId: f.taskId, title: f.title, startAt: f.startAt, endAt: f.endAt, tz: f.tz,
    ...(f.taskId !== null || f.projectId === undefined ? {} : { projectId: f.projectId }),
  }
}

/** 只复制认识的键；值为 undefined 的键不留（存进 JSON 和比较哈希时都一样）。 */
function copyTaskUpdate(f: TaskUpdateProposalFields): TaskUpdateProposalFields {
  const changes: TaskUpdateChanges = {}
  const c = f.changes
  if (c.title !== undefined) changes.title = c.title
  if (c.dueDate !== undefined) changes.dueDate = c.dueDate
  if (c.dueTime !== undefined) changes.dueTime = c.dueTime
  if (c.estimateMinutes !== undefined) changes.estimateMinutes = c.estimateMinutes
  if (c.projectId !== undefined) changes.projectId = c.projectId
  if (c.archived !== undefined) changes.archived = c.archived
  return { taskId: f.taskId, changes }
}

function copyBlockUpdate(f: BlockUpdateProposalFields): BlockUpdateProposalFields {
  return {
    blockId: f.blockId,
    ...(f.startAt === undefined ? {} : { startAt: f.startAt }),
    ...(f.endAt === undefined ? {} : { endAt: f.endAt }),
    ...(f.note === undefined ? {} : { note: f.note }),
    ...(f.routine === undefined ? {} : { routine: copyRoutineChanges(f.routine) }),
  }
}

function copyRoutineChanges(f: NonNullable<BlockUpdateProposalFields['routine']>): NonNullable<BlockUpdateProposalFields['routine']> {
  return { ...(f.title === undefined ? {} : { title: f.title }), ...(f.projectId === undefined ? {} : { projectId: f.projectId }) }
}

function copyTarget(target: EntryTarget): EntryTarget {
  return target.kind === 'inbox' ? { kind: 'inbox' } : { kind: target.kind, id: target.id }
}

function parseIds(text: string | null): Id[] {
  const raw = parseJson(text)
  return Array.isArray(raw) ? raw.filter((id): id is Id => typeof id === 'string' && validate(LOOSE_ID, id) === null) : []
}

function parseCheck(text: string): SourceCheck {
  const raw = parseJson(text)
  if (validate(CHECK_SHAPE, raw) !== null) return { kind: 'checked', valid: [], invalid: [] }
  const c = raw as SourceCheck
  return { kind: c.kind, valid: [...c.valid], invalid: [...c.invalid] }
}

/** 存着的创建结果（result_json）；认不出时为 null。规划页列出已确认的条目时也用（plans.ts）。 */
export function parseProposalResult(text: string | null): ProposalRow['result'] {
  const raw = parseJson(text)
  if (raw === undefined || validate(RESULT_CHECK, raw) !== null) return null
  return (raw as Array<ResultItem & { before?: unknown }>).map((item) => {
    const before = cleanBefore(item.before)
    return {
      type: item.type, id: item.id, ...(before === null ? {} : { before }), ...(item.undone === true ? { undone: true as const } : {}),
    }
  })
}

/** result_json 里的原值只认 字符串 / 数字 / 布尔 / null 的平铺对象；别的形状一律丢掉。 */
function cleanBefore(raw: unknown): ProposalResultBefore | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const out: ProposalResultBefore = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') out[key] = value
  }
  return Object.keys(out).length === 0 ? null : out
}

const COLUMNS = `id, kind, origin_kind, origin_id, fields_json, source_ids_json, reason, source_check_json, depends_on, status, result_json,
  idempotency_key, args_hash, created_at, decided_at`

function proposalFromRow(row: Row): ProposalRow {
  const kind = oneOf(str(row, 'kind'), KINDS)
  return {
    id: str(row, 'id'),
    origin: oneOf(str(row, 'origin_kind'), ORIGINS),
    originId: str(row, 'origin_id'),
    data: parseFields(kind, str(row, 'fields_json')),
    sourceIds: parseIds(str(row, 'source_ids_json')),
    reason: str(row, 'reason'),
    check: parseCheck(str(row, 'source_check_json')),
    dependsOn: strOrNull(row, 'depends_on'),
    status: oneOf(str(row, 'status'), STATUSES),
    result: parseProposalResult(strOrNull(row, 'result_json')),
    key: strOrNull(row, 'idempotency_key'),
    argsHash: strOrNull(row, 'args_hash'),
    createdAt: int(row, 'created_at'),
    decidedAt: intOrNull(row, 'decided_at'),
  }
}

function toProposal(p: ProposalRow): Proposal {
  return {
    id: p.id,
    kind: p.data.kind,
    origin: p.origin,
    originId: p.originId,
    data: p.data,
    sourceIds: p.sourceIds,
    reason: p.reason,
    dependsOn: p.dependsOn,
    status: p.status,
    result: p.result,
    createdAt: p.createdAt,
    decidedAt: p.decidedAt,
  }
}

/** 不超过 max 个 UTF-16 单位地截断，不把代理对劈开（领域服务按 .length 校验长度）。 */
export function capText(text: string, max: number): string {
  if (text.length <= max) return text
  let cut = text.slice(0, max)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return cut
}

/** 参数的稳定哈希（键排序后的 JSON 的 SHA-256）：幂等键对应的内容（7.2 args_hash）。 */
export function stableHash(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex')
}

function stableStringify(value: unknown): string {
  // JSON.stringify(undefined) 的结果是 undefined（类型声明没写出来）：先单独处理
  if (value === undefined) return 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).filter(key => record[key] !== undefined).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** 来源校验（10.6）：没有依据（未附加范围）时一律是「无范围来源」，引用的 ID 都不算有效。 */
export function checkSources(cited: readonly Id[], basis: { allowed: ReadonlySet<Id>; excluded: ReadonlySet<Id> } | null): SourceCheck {
  if (basis === null) return { kind: 'no-scope', valid: [], invalid: [...new Set(cited)] }
  const { valid, invalid } = checkCitations(cited, basis.allowed, basis.excluded)
  return { kind: 'checked', valid, invalid }
}

// ───────────────────────────── 错误 ─────────────────────────────

/** 与已有块重叠、没有选「仍然创建」：带上重叠的块，界面列出来让用户决定（AT-22）。 */
class NeedsDecision extends DaybookError {
  readonly overlaps: CalendarBlock[]

  constructor(overlaps: CalendarBlock[]) {
    super('daybook/proposal/needs-decision')
    this.overlaps = overlaps
  }
}

/** 领域服务在确认时报的错误换成建议的说法（预先的校验已经挡住大部分，这里是兜底）。 */
function confirmError(error: unknown): unknown {
  if (!(error instanceof DaybookError) || error instanceof NeedsDecision) return error
  switch (error.code) {
    case 'daybook/task/archived':
    case 'daybook/project/archived':
    case 'daybook/entry/target-invalid':
    case 'daybook/not-found':
      return new DaybookError('daybook/proposal/target-changed')
    case 'daybook/block/invalid-range':
    case 'daybook/block/task-required':
    case 'daybook/block/title-required':
    case 'daybook/task/title-required':
    case 'daybook/task/invalid-due-date':
    case 'daybook/task/invalid-due-time':
    case 'daybook/task/invalid-estimate':
    case 'daybook/entry/empty':
    case 'daybook/invalid-params':
      return new DaybookError('daybook/proposal/invalid')
    default:
      return error
  }
}

// ───────────────────────────── 服务 ─────────────────────────────

export interface ProposalDeps {
  ctx: DomainContext
  services: DomainServices
  locale: () => Locale
  /** 从 dsh 会话来的新建议（菜单栏数量 +1、主窗口一条非打断的提示）；在提交之后调用。 */
  onArrived?: (count: number, origin: ProposalOrigin) => void
  /** 待确认的数量可能变了（AppStatus.pendingProposals）；在提交之后调用。 */
  onChanged?: () => void
}

/** 工具提交的一条建议（ai-tools.ts 校验、补全后交给这里）。 */
export interface ToolProposalDraft {
  index: number
  /** 这一条参数的稳定哈希（stableHash）。 */
  hash: string
  data: ProposalFields
  /** 时间块：同一次调用里它依赖的新任务建议的序号。 */
  dependsOnIndex: number | null
  sourceIds: Id[]
  reason: string
  /** 提交前就知道的问题（截断、目标不在范围内等），给模型看的话。 */
  problems: string[]
}

export interface ToolSubmission {
  conversationId: Id
  sessionId: string
  callId: string
  drafts: ToolProposalDraft[]
  /** 引用依据；null 表示未附加范围（无范围来源）。 */
  basis: { allowed: ReadonlySet<Id>; excluded: ReadonlySet<Id> } | null
  /**
   * 这个会话现在可读的对象（ai/access.ts 的可读集合）；未附加范围时为 null。决定哪些重叠可以告诉模型。
   * 'all'：外部 Agent（MCP），日程结构本来就经读工具可见（V0.1.4 design-spec 5.1），重叠照实说。
   */
  readable: ReadonlySet<Id> | null | 'all'
  /** 这条对话记录最多多少条待确认；不给时是 MAX_PENDING_PER_CONVERSATION。 */
  pendingLimit?: number
  /** 提交后不触发「有新建议」的提示：调用方马上要确认这一批，之后用 announce 只对仍待确认的条数补发一次。 */
  silent?: boolean
}

/** 复盘下一步、规划草案提交的建议（10.7、10.8）。 */
export interface OriginProposalInput {
  origin: 'review' | 'plan'
  originId: Id
  /** 确定的幂等键：review:<版本 ID>:<序号>:<task|entry>、plan:<版本 ID>:<block|newTask>:<序号>（7.2）。重复提交返回同一条建议。 */
  key: string
  data: ProposalFields
  reason?: string
  /** 时间块依赖同一版规划里的新任务建议：那条建议的幂等键。 */
  dependsOnKey?: string
}

interface Evaluation {
  flags: ProposalFlag[]
  overlaps: CalendarBlock[]
  taskTitle: string | null
  afterDueDate?: LocalDate
  /** update_time_block：块原来的起止（卡片显示「原起止 → 新起止」）；块已不存在时为 null。 */
  blockBefore?: { startAt: number; endAt: number } | null
  /** update_time_block 指向日常块时，块的标题（日常块没有任务名可显示）。 */
  routineTitle?: string
}

/** 外部 Agent 的草案在 DB 之外就能看出的问题（形状、长度）。不合格抛 daybook/invalid-params，detail 是给模型的一句英文。 */
function checkAgentShape(data: ProposalFields, reason: string): void {
  if (validate(AGENT_DATA_CHECK, data) !== null) throw new DaybookError('daybook/invalid-params', 'The item does not have the expected fields.')
  try {
    checkLengths(data, reason)
  } catch (error) {
    if (error instanceof DaybookError && error.code === 'daybook/proposal/too-long') {
      throw new DaybookError('daybook/invalid-params', `The ${error.detail ?? 'text'} is too long.`)
    }
    throw error
  }
}

/** 时间块要用的任务：已有任务、依赖的新任务建议（还没确认 / 已确认 / 已拒绝）；日常块不用任务。 */
type BlockTask =
  | { state: 'routine' }
  | { state: 'task'; taskId: Id }
  | { state: 'dependency'; dependency: ProposalRow }
  | { state: 'changed' }
  | { state: 'missing' }

const LIST_CHECK = v.object({ tab: v.literal('pending', 'processed') })
const EDIT_CHECK = v.object({ id: idOf('proposal'), data: PROPOSAL_DATA_CHECK, sourceIds: v.optional(v.array(LOOSE_ID, { max: MAX_SOURCE_IDS })) })
const CONFIRM_ITEM = v.object({
  id: idOf('proposal'),
  onlyWithBlock: v.optional(v.boolean()),
  acceptOverlap: v.optional(v.boolean()),
  removeInvalidSources: v.optional(v.boolean()),
  target: v.optional(TARGET_CHECK),
  projectId: v.optional(v.nullable(idOf('project'))),
})
const CONFIRM_CHECK = v.object({ items: v.array(CONFIRM_ITEM, { max: MAX_CONFIRM_ITEMS }) })
const REJECT_CHECK = v.object({ ids: v.array(idOf('proposal'), { max: MAX_REJECT_IDS }) })
const REJECT_CONVERSATION_CHECK = v.object({ conversationId: idOf('conversation') })
const ORIGIN_CHECK = v.object({
  origin: v.literal('review', 'plan'),
  originId: v.string(),
  key: v.string({ min: 1, max: 500 }),
  data: PROPOSAL_DATA_CHECK,
  reason: v.optional(v.string()),
  dependsOnKey: v.optional(v.string({ min: 1, max: 500 })),
})

/** 字段长度超过上限时报 too-long（detail 是字段名）。 */
function checkLengths(data: ProposalFields, reason: string): void {
  const tooLong = (field: string): never => {
    throw new DaybookError('daybook/proposal/too-long', field)
  }
  if (reason.length > PROPOSAL_LIMITS.reason) tooLong('reason')
  switch (data.kind) {
    case 'create_task':
      if (data.fields.title.length > PROPOSAL_LIMITS.title) tooLong('title')
      if (data.fields.description.length > PROPOSAL_LIMITS.description) tooLong('description')
      return
    case 'create_time_block':
      if (data.fields.note.length > PROPOSAL_LIMITS.note) tooLong('note')
      if ((data.fields.routine?.title.length ?? 0) > PROPOSAL_LIMITS.title) tooLong('title')
      return
    case 'save_entry':
      if (data.fields.body.length > PROPOSAL_LIMITS.body) tooLong('body')
      return
    case 'add_focus_session':
      if (data.fields.title.length > PROPOSAL_LIMITS.title) tooLong('title')
      return
    case 'update_task':
      if ((data.fields.changes.title?.length ?? 0) > PROPOSAL_LIMITS.title) tooLong('title')
      return
    case 'update_time_block':
      if ((data.fields.note?.length ?? 0) > PROPOSAL_LIMITS.note) tooLong('note')
      if ((data.fields.routine?.title?.length ?? 0) > PROPOSAL_LIMITS.title) tooLong('title')
      return
    case 'set_task_status':
      return
  }
}

function dropNul(text: string): string {
  return text.replaceAll(String.fromCharCode(0), '')
}

/** 写库前的规整：去掉 U+0000（node:sqlite 读 TEXT 时会在它那里截断，params.ts 的 dropNul 说明了原因），复制成干净的对象。 */
function cleanData(data: ProposalFields, tz: string): ProposalFields {
  switch (data.kind) {
    case 'create_task': {
      const { title, description, projectId, dueDate, dueTime, estimateMinutes } = data.fields
      return {
        kind: 'create_task',
        fields: {
          title: dropNul(title),
          description: dropNul(description),
          projectId,
          dueDate,
          ...(dueTime === undefined ? {} : { dueTime }),
          estimateMinutes,
        },
      }
    }
    case 'create_time_block': {
      const fields = copyBlock(data.fields)
      if (fields.routine !== undefined) fields.routine.title = dropNul(fields.routine.title)
      // 时区只读（7.4）：编辑、提交都按当前时区解释起止
      return { kind: 'create_time_block', fields: { ...fields, tz, note: dropNul(fields.note) } }
    }
    case 'save_entry': {
      const f = data.fields
      return { kind: 'save_entry', fields: { body: dropNul(f.body), target: f.target === null ? null : copyTarget(f.target) } }
    }
    case 'add_focus_session':
      return { kind: 'add_focus_session', fields: { ...copyFocus(data.fields), title: dropNul(data.fields.title), tz } }
    case 'update_task': {
      const fields = copyTaskUpdate(data.fields)
      if (fields.changes.title !== undefined) fields.changes.title = dropNul(fields.changes.title)
      return { kind: 'update_task', fields }
    }
    case 'set_task_status':
      return { kind: 'set_task_status', fields: { taskId: data.fields.taskId, status: data.fields.status } }
    case 'update_time_block': {
      const fields = copyBlockUpdate(data.fields)
      if (fields.note !== undefined) fields.note = dropNul(fields.note)
      if (fields.routine?.title !== undefined) fields.routine.title = dropNul(fields.routine.title)
      return { kind: 'update_time_block', fields }
    }
  }
}

export function proposalService(deps: ProposalDeps) {
  const { ctx, services } = deps
  const { db } = ctx

  function find(id: Id): ProposalRow | null {
    const row = one(db, `SELECT ${COLUMNS} FROM proposals WHERE id = ?`, id)
    return row === undefined ? null : proposalFromRow(row)
  }

  function load(id: Id): ProposalRow {
    const found = find(id)
    if (found === null) throw new DaybookError('daybook/not-found', 'proposal')
    return found
  }

  function byKey(key: string): ProposalRow | null {
    const row = one(db, `SELECT ${COLUMNS} FROM proposals WHERE idempotency_key = ?`, key)
    return row === undefined ? null : proposalFromRow(row)
  }

  function changed(): void {
    const notify = deps.onChanged
    if (notify !== undefined) onCommit(ctx, notify)
  }

  // ───────────── 现算的标记（D21） ─────────────

  function taskTitleOf(taskId: Id): string | null {
    return strOrNull(one(db, 'SELECT title FROM tasks WHERE id = ?', taskId) ?? {}, 'title')
  }

  /** 能不能往这个项目里放东西：存在且未归档。 */
  function projectUsable(projectId: Id): boolean {
    const project = one(db, 'SELECT archived_at FROM projects WHERE id = ?', projectId)
    return project !== undefined && intOrNull(project, 'archived_at') === null
  }

  function blockTask(p: ProposalRow, fields: BlockProposalFields): BlockTask {
    if (fields.routine !== undefined) return { state: 'routine' }
    if (fields.taskId !== null) return { state: 'task', taskId: fields.taskId }
    if (p.dependsOn === null) return { state: 'missing' }
    const dependency = find(p.dependsOn)
    if (dependency === null || dependency.status === 'rejected') return { state: 'changed' }
    if (dependency.status === 'pending') return { state: 'dependency', dependency }
    const created = dependency.result?.find(item => item.type === 'task')
    return created === undefined ? { state: 'changed' } : { state: 'task', taskId: created.id }
  }

  /** 建议换成时间块草稿：日常块带自己的标题和项目，任务块带任务（taskId 由调用方按 blockTask 的结果给）。 */
  function blockDraft(fields: BlockProposalFields, taskId: Id | null): BlockDraft {
    const { startAt, endAt, note, routine } = fields
    return routine === undefined
      ? { kind: 'task', taskId, title: '', startAt, endAt, note }
      : { kind: 'routine', taskId: null, projectId: routine.projectId, title: routine.title, startAt, endAt, note }
  }

  function evaluateBlock(p: ProposalRow, fields: BlockProposalFields, flags: Set<ProposalFlag>): Evaluation {
    const { routine } = fields
    const task = blockTask(p, fields)
    if (task.state === 'changed') flags.add('target-changed')
    if (task.state === 'missing') flags.add('invalid')
    if (routine !== undefined && routine.projectId !== null && !projectUsable(routine.projectId)) flags.add('target-changed')
    const taskId = task.state === 'task' ? task.taskId : null
    let overlaps: CalendarBlock[] = []
    let afterDueDate: LocalDate | undefined
    try {
      const check = services.blocks.check(
        { ...blockDraft(fields, taskId), note: '' },
        { now: ctx.now(), tz: ctx.tz() },
      )
      for (const issue of check.errors) {
        switch (issue.code) {
          case 'crosses-midnight': flags.add('crosses-midnight'); break
          case 'in-past': flags.add('in-past'); break
          case 'task-missing':
          case 'task-archived':
            flags.add('target-changed')
            break
          // 依赖的新任务建议还没确认：任务会在确认时先建出来，这里不算缺任务
          case 'task-required': break
          default: flags.add('invalid')
        }
      }
      // 截止日只在本地确认界面显示。工具的问题列表只取 flags，不携带这项范围外也可能可见的任务属性。
      afterDueDate = check.warnings.find(issue => issue.code === 'after-due-date')?.detail
      if (task.state === 'dependency' && task.dependency.data.kind === 'create_task' && fields.endAt > fields.startAt) {
        const dueDate = task.dependency.data.fields.dueDate
        if (dueDate !== null && localDateOf(fields.endAt - 1, ctx.tz()) > dueDate) afterDueDate = dueDate
      }
      if (check.warnings.some(issue => issue.code === 'overlap')) {
        flags.add('needs-decision')
        overlaps = check.overlaps
      }
    } catch {
      // 草案里的时间点不合法（只可能来自恢复的数据）：标成内容不完整
      flags.add('invalid')
    }
    return {
      flags: [...flags], overlaps, taskTitle: taskId === null ? null : taskTitleOf(taskId),
      ...(afterDueDate === undefined ? {} : { afterDueDate }),
    }
  }

  function evaluate(p: ProposalRow): Evaluation {
    const flags = new Set<ProposalFlag>()
    if (p.check.kind === 'no-scope') flags.add('no-scope')
    if (p.check.invalid.length > 0) flags.add('invalid-sources')
    const data = p.data
    if (p.status !== 'pending') {
      // 已处理的只给来源方面的标记和显示用的任务名
      let taskId: Id | null = null
      switch (data.kind) {
        case 'create_time_block':
          taskId = data.fields.taskId ?? p.result?.find(item => item.type === 'task')?.id ?? null
          // 依赖任务先单独确认时，时间块的结果里只有块本身，任务 ID 还在依赖建议里。
          if (taskId === null) {
            const task = blockTask(p, data.fields)
            if (task.state === 'task') taskId = task.taskId
          }
          break
        case 'add_focus_session':
        case 'update_task':
        case 'set_task_status':
          taskId = data.fields.taskId === '' ? null : data.fields.taskId
          break
        case 'update_time_block': {
          const block = services.blocks.find(data.fields.blockId)
          const blockTaskId = block === null ? null : block.taskId
          const taskTitle = blockTaskId === null ? null : taskTitleOf(blockTaskId)
          return { flags: [...flags], overlaps: [], taskTitle, blockBefore: processedBlockBefore(p, block), ...routineTitleOf(block) }
        }
        default:
          break
      }
      const taskTitle = taskId === null ? null : taskTitleOf(taskId)
      // 撤回时一起新建的任务也删了：名字从那条新建任务的建议里取，不写「任务不存在」
      const undone = p.result?.some(item => item.undone === true) === true
      const made = taskTitle === null && undone && p.dependsOn !== null ? find(p.dependsOn)?.data : undefined
      return { flags: [...flags], overlaps: [], taskTitle: made?.kind === 'create_task' ? made.fields.title : taskTitle }
    }
    switch (data.kind) {
      case 'create_task': {
        const f = data.fields
        if (f.title.trim() === '') flags.add('invalid')
        // 截止时刻必须配截止日期（tasks.create 的规则）
        if (f.dueTime !== undefined && f.dueTime !== null && f.dueDate === null) flags.add('invalid')
        if (f.projectId !== null && !projectUsable(f.projectId)) flags.add('target-changed')
        return { flags: [...flags], overlaps: [], taskTitle: null }
      }
      case 'create_time_block':
        return evaluateBlock(p, data.fields, flags)
      case 'save_entry': {
        const f = data.fields
        if (f.body.trim() === '') flags.add('invalid')
        let taskTitle: string | null = null
        if (f.target === null) {
          // 无范围来源的记录本来就要用户补选归属（界面给出选择），不另算「不完整」
          if (p.check.kind !== 'no-scope') flags.add('invalid')
        } else {
          const label = services.entries.labelFor(f.target)
          if (label === null) flags.add('target-changed')
          else if (f.target.kind === 'task' || f.target.kind === 'session') taskTitle = label.title
        }
        return { flags: [...flags], overlaps: [], taskTitle }
      }
      case 'add_focus_session':
        return evaluateFocus(data.fields, flags)
      case 'update_task':
        return evaluateTaskUpdate(data.fields, flags)
      case 'set_task_status':
        return evaluateTaskStatus(data.fields, flags)
      case 'update_time_block':
        return evaluateBlockUpdate(data.fields, flags)
    }
  }

  // ───────────── 外部 Agent 的四种新建议（V0.1.4 design-spec 4.2） ─────────────

  /** 任务的现状（新四种建议的校验用）：不存在时为 null。归档状态含所属项目的归档（archived.ts）。 */
  function taskState(taskId: Id): ({ title: string; dueDate: LocalDate | null } & TaskArchiveState) | null {
    if (!isIdOf('task', taskId)) return null
    const row = one(db, `SELECT t.title, t.due_date, t.archived_at, p.archived_at AS p_archived_at
      FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = ?`, taskId)
    if (row === undefined) return null
    return {
      title: str(row, 'title'),
      dueDate: strOrNull(row, 'due_date'),
      ...archiveStateOfRow(row),
    }
  }

  /**
   * 补记专注：任务不存在或已归档、独立专注要归的项目不存在或已归档是「目标已变化」；起止颠倒、结束晚于现在、超过 24 小时是「内容不完整」（sessions.add 的规则）；
   * 和已有会话重叠是「需要决定」，用户选「仍然创建」才补记（审查 #28，维护者 2026-12-21 定）。重叠的是会话不是时间块，overlaps 为空。
   */
  function evaluateFocus(f: FocusSessionProposalFields, flags: Set<ProposalFlag>): Evaluation {
    let taskTitle: string | null = null
    if (f.taskId !== null) {
      const task = taskState(f.taskId)
      if (task === null || isTaskArchived(task)) flags.add('target-changed')
      taskTitle = task?.title ?? null
    } else if (f.projectId !== undefined && !projectUsable(f.projectId)) {
      flags.add('target-changed')
    }
    if (!validFocusRange(f)) flags.add('invalid')
    else if (services.sessions.overlapsExisting(f.startAt, f.endAt)) flags.add('needs-decision')
    return { flags: [...flags], overlaps: [], taskTitle }
  }

  function validFocusRange(f: FocusSessionProposalFields): boolean {
    return f.startAt < f.endAt && f.endAt <= ctx.now() && f.endAt - f.startAt <= MAX_ADDED_SESSION_MS
  }

  /** 已归档的任务只允许单独取消归档（design-spec 4.2「只有 archived: false 时允许」）：changes 里只有 archived: false。 */
  function onlyUnarchive(c: TaskUpdateChanges): boolean {
    return c.archived === false && Object.keys(c).length === 1
  }

  /**
   * 改任务、改状态能不能落到这个任务上（「已归档即只读」，archived.ts）：不存在的不能；所在项目归档的一律不能，
   * 取消任务归档也不放行（项目仍归档，任务照样只读，改了没有可见效果，审查 #27）；任务自己归档的只放行单独的取消归档。
   */
  function taskLocked(task: TaskArchiveState | null, changes: TaskUpdateChanges | null): boolean {
    if (task === null || task.projectArchived) return true
    return task.taskArchived && (changes === null || !onlyUnarchive(changes))
  }

  /**
   * 改任务：任务不存在、所在项目已归档是「目标已变化」；任务自己归档时只有单独的 archived: false（取消归档）才放行。
   * 换到的项目不存在或已归档是「目标已变化」。有会话或记录的任务不能换项目，这一条不在这里拦：确认时 tasks.move 报
   * daybook/task/move-has-history，建议留在待确认（和用户在界面上换项目同一条规则）。
   */
  function evaluateTaskUpdate(f: TaskUpdateProposalFields, flags: Set<ProposalFlag>): Evaluation {
    const c = f.changes
    if (!isIdOf('task', f.taskId) || Object.keys(c).length === 0) flags.add('invalid')
    const task = taskState(f.taskId)
    if (taskLocked(task, c)) flags.add('target-changed')
    if (c.title !== undefined && c.title.trim() === '') flags.add('invalid')
    if (c.projectId !== undefined && c.projectId !== null && !projectUsable(c.projectId)) flags.add('target-changed')
    // 截止时刻必须配截止日期：最终的日期是这次给的，没给就是任务现在的
    if (c.dueTime !== undefined && c.dueTime !== null) {
      const dueDate = c.dueDate !== undefined ? c.dueDate : task?.dueDate ?? null
      if (dueDate === null) flags.add('invalid')
    }
    return { flags: [...flags], overlaps: [], taskTitle: task?.title ?? null }
  }

  /** 改状态：任务不存在或已归档（含所在项目归档）是「目标已变化」；改成完成而任务有进行中的专注是「内容不完整」，不替用户结束计时（红线 2）。 */
  function evaluateTaskStatus(f: TaskStatusProposalFields, flags: Set<ProposalFlag>): Evaluation {
    if (!isIdOf('task', f.taskId)) flags.add('invalid')
    const task = taskState(f.taskId)
    if (taskLocked(task, null)) flags.add('target-changed')
    // 暂时性的：专注结束后这个标记自己消失，所以不和「内容不完整」混用（界面说法不同，用户不会误拒）
    if (f.status === 'done' && task !== null && services.sessions.openSessionOfTask(f.taskId) !== null) flags.add('session-open')
    return { flags: [...flags], overlaps: [], taskTitle: task?.title ?? null }
  }

  function routineTitleOf(block: TimeBlock | null): { routineTitle?: string } {
    return block?.kind === 'routine' ? { routineTitle: block.title } : {}
  }

  /**
   * 改日常块标题、项目的那部分还能不能落到这个块上：块已经被用户改成任务块、要换到的项目不存在或已归档，都算目标已变化
   * （挂着的项目后来归档了，照样能改标题，和 blocks.update 同一条规则）。
   */
  function routineChangeLost(block: TimeBlock, f: BlockUpdateProposalFields): boolean {
    if (f.routine === undefined) return false
    const { projectId } = f.routine
    return block.kind !== 'routine'
      || (projectId !== undefined && projectId !== null && projectId !== block.projectId && !projectUsable(projectId))
  }

  /** 改时间块（任务块、日常块）：按现有块补全草稿，和时间块建议同一套校验（跨午夜、任务已归档、重叠要用户决定）。不查「已过去」：用户自己挪块也不拦。 */
  function evaluateBlockUpdate(f: BlockUpdateProposalFields, flags: Set<ProposalFlag>): Evaluation {
    const nothing = f.startAt === undefined && f.endAt === undefined && f.note === undefined && Object.keys(f.routine ?? {}).length === 0
    if (!isIdOf('block', f.blockId) || nothing || f.routine?.title?.trim() === '') flags.add('invalid')
    const block = isIdOf('block', f.blockId) ? services.blocks.find(f.blockId) : null
    if (block === null) {
      flags.add('target-changed')
      return { flags: [...flags], overlaps: [], taskTitle: null, blockBefore: null }
    }
    if (routineChangeLost(block, f)) flags.add('target-changed')
    let overlaps: CalendarBlock[] = []
    try {
      const check = services.blocks.check(updatedDraft(block, f), { ignoreBlockId: block.id, tz: ctx.tz() })
      for (const issue of check.errors) {
        switch (issue.code) {
          case 'crosses-midnight': flags.add('crosses-midnight'); break
          case 'task-missing':
          case 'task-archived':
            flags.add('target-changed')
            break
          default: flags.add('invalid')
        }
      }
      if (blockTimeChanged(block, f) && check.warnings.some(issue => issue.code === 'overlap')) {
        flags.add('needs-decision')
        overlaps = check.overlaps
      }
    } catch {
      flags.add('invalid')
    }
    const blockBefore = { startAt: block.startAt, endAt: block.endAt }
    const taskTitle = block.taskId === null ? null : taskTitleOf(block.taskId)
    return { flags: [...flags], overlaps, taskTitle, blockBefore, ...routineTitleOf(block) }
  }

  /** 已处理的改时间块建议的原起止：确认时写的变更记录里有原值；只改了备注、或已拒绝的，就是块现在的起止。 */
  function processedBlockBefore(p: ProposalRow, block: TimeBlock | null): { startAt: number; endAt: number } | null {
    if (p.status === 'created') {
      const change = one(db, 'SELECT old_start, old_end FROM time_block_changes WHERE proposal_id = ? ORDER BY id LIMIT 1', p.id)
      if (change !== undefined) return { startAt: int(change, 'old_start'), endAt: int(change, 'old_end') }
    }
    return block === null ? null : { startAt: block.startAt, endAt: block.endAt }
  }

  // ───────────── 来源的显示名 ─────────────

  function originInfo(p: ProposalRow, cache: Map<string, { label: string; deleted: boolean }>): { label: string; deleted: boolean } {
    const cacheKey = `${p.origin}:${p.originId}`
    const cached = cache.get(cacheKey)
    if (cached !== undefined) return cached
    const info = loadOriginInfo(p.origin, p.originId)
    cache.set(cacheKey, info)
    return info
  }

  function loadOriginInfo(origin: ProposalOrigin, originId: Id): { label: string; deleted: boolean } {
    const locale = deps.locale()
    switch (origin) {
      case 'conversation': {
        const row = one(db, `SELECT mode, started_at, dsh_session_id, host_profile,
          CASE WHEN json_valid(snapshot_json) THEN json_extract(snapshot_json, '$.scopeLabel') END AS scope_label
          FROM conversations WHERE id = ?`, originId)
        if (row === undefined) return { label: '', deleted: true }
        if (str(row, 'mode') === 'unscoped') {
          const at = int(row, 'started_at')
          const time = formatLocalDateTime(at, ctx.tz())
          const sessionId = strOrNull(row, 'dsh_session_id')
          if (sessionId !== null && isAgentSessionId(sessionId)) {
            // 外部 Agent 的记录（4.3）：显示名按现在的界面语言取；认不出的 Agent 用建记录时存的显示名
            const agent = agentOfSessionId(sessionId)
            // 每天一条，开始的时刻只是当天第一次写入的，后面写的那些对不上：只写日期
            if (agent === BUILTIN_AGENT) return { label: tAi(locale, 'origin.today', { date: localDateOf(at, ctx.tz()) }), deleted: false }
            const name = agent === null ? looseStr(row, 'host_profile', '') : agentDisplayName(agent, locale)
            return { label: tAi(locale, 'origin.agent', { agent: name, time }), deleted: false }
          }
          return { label: tAi(locale, 'origin.unscoped', { time }), deleted: false }
        }
        return { label: looseStr(row, 'scope_label', ''), deleted: false }
      }
      case 'review': {
        const row = one(db, `SELECT CASE WHEN json_valid(cv.snapshot_json) THEN json_extract(cv.snapshot_json, '$.scopeLabel') END AS scope_label
          FROM reviews r LEFT JOIN review_versions cv ON cv.id = r.current_version_id WHERE r.id = ?`, originId)
        return row === undefined ? { label: '', deleted: true } : { label: looseStr(row, 'scope_label', ''), deleted: false }
      }
      case 'plan': {
        const row = one(db, 'SELECT request_json FROM plans WHERE id = ?', originId)
        if (row === undefined) return { label: '', deleted: true }
        const request = parseJson(str(row, 'request_json'))
        const fields = typeof request === 'object' && request !== null ? request as Record<string, unknown> : {}
        const date = typeof fields.startDate === 'string' ? fields.startDate : ''
        return { label: tAi(locale, fields.horizon === 'next7' ? 'origin.planWeek' : 'origin.planDay', { date }), deleted: false }
      }
    }
  }

  function toView(p: ProposalRow, cache = new Map<string, { label: string; deleted: boolean }>()): ProposalView {
    const evaluation = evaluate(p)
    const origin = originInfo(p, cache)
    return {
      proposal: toProposal(p),
      flags: evaluation.flags,
      invalidSourceIds: p.status === 'pending' ? [...p.check.invalid] : [],
      overlaps: evaluation.overlaps,
      originLabel: origin.label,
      originDeleted: origin.deleted,
      taskTitle: evaluation.taskTitle,
      ...(evaluation.afterDueDate === undefined ? {} : { afterDueDate: evaluation.afterDueDate }),
      ...(evaluation.blockBefore === undefined ? {} : { blockBefore: evaluation.blockBefore }),
      ...(evaluation.routineTitle === undefined ? {} : { routineTitle: evaluation.routineTitle }),
    }
  }

  // ───────────── 查询 ─────────────

  /**
   * 待确认页（4.7）：待确认的按时间倒序；规划的建议在规划页确认，不进「全部」（第 19 节冲突 7）。
   * 已处理的（含规划的）按处理时间倒序，列最近 200 条。同一毫秒里的按写入顺序（rowid）排：一次调用提交的几条常在同一毫秒。
   * 待确认页里不同调用之间最新在前，同一次调用内按提交顺序（rowid 升序），新任务排在依赖它的时间块前面，批量确认也按这个顺序建。
   */
  function list(params: { tab: 'pending' | 'processed' }): ProposalView[] {
    ensure(LIST_CHECK, params)
    const rows = params.tab === 'pending'
      ? many(db, `SELECT ${COLUMNS} FROM proposals WHERE status = 'pending' AND origin_kind != 'plan' ORDER BY created_at DESC, rowid ASC`)
      : many(db, `SELECT ${COLUMNS} FROM proposals WHERE status != 'pending' ORDER BY decided_at DESC, rowid DESC LIMIT ?`, PROCESSED_LIMIT)
    const cache = new Map<string, { label: string; deleted: boolean }>()
    return rows.map(row => toView(proposalFromRow(row), cache))
  }

  /** 某个对话、复盘或规划产生的全部建议（对话记录页、复盘页、规划页），按提交顺序。 */
  function listForOrigin(origin: ProposalOrigin, originId: Id): ProposalView[] {
    const cache = new Map<string, { label: string; deleted: boolean }>()
    return many(db, `SELECT ${COLUMNS} FROM proposals WHERE origin_kind = ? AND origin_id = ? ORDER BY created_at, rowid`, origin, originId)
      .map(row => toView(proposalFromRow(row), cache))
  }

  /** 待确认的数量（菜单栏、AppStatus）：和待确认页的「全部」一致，不含规划的建议。 */
  function pendingCount(): number {
    return int(one(db, "SELECT COUNT(*) AS n FROM proposals WHERE status = 'pending' AND origin_kind != 'plan'") ?? { n: 0 }, 'n')
  }

  function count(params?: Record<string, never>): { pending: number } {
    if (params !== undefined) ensure(v.object({}), params)
    return { pending: pendingCount() }
  }

  function view(id: Id): ProposalView {
    return toView(load(id))
  }

  // ───────────── 编辑、拒绝 ─────────────

  /** 编辑待确认建议的草案字段（P-03），改完按当前数据重新校验（返回的视图带现算的标记）。 */
  function edit(params: { id: Id; data: ProposalFields; sourceIds?: Id[] }): ProposalView {
    ensure(EDIT_CHECK, params)
    return write(ctx, ['proposals'], () => {
      const p = load(params.id)
      if (p.status !== 'pending') throw new DaybookError('daybook/proposal/not-pending')
      if (params.data.kind !== p.data.kind) throw new DaybookError('daybook/invalid-params', 'data.kind')
      const data = cleanData(params.data, ctx.tz())
      checkLengths(data, p.reason)
      // 时间块改选了已有任务：不再依赖同一批里的新任务建议（那条被拒绝后，改选是唯一的出路，10.9）
      const dependsOn = data.kind === 'create_time_block' && (data.fields.taskId !== null || data.fields.routine !== undefined) ? null : p.dependsOn
      let sourceIds = p.sourceIds
      let check = p.check
      if (params.sourceIds !== undefined) {
        sourceIds = [...new Set(params.sourceIds)]
        check = recheck(p, sourceIds)
      }
      exec(db, 'UPDATE proposals SET fields_json = ?, depends_on = ?, source_ids_json = ?, source_check_json = ? WHERE id = ?',
        JSON.stringify(data.fields), dependsOn, JSON.stringify(sourceIds), JSON.stringify(check), p.id)
      return view(p.id)
    })
  }

  /**
   * 改了来源之后重新校验：对话还在时按它现在的依据（实际发送的 ∪ 工具返回过的 − 排除项）；
   * 对话已删除时只认提交时判为有效的那些（10.6「来源对象被删除后仍按它判定」）。复盘、规划的建议不带材料 ID，没有依据。
   */
  function recheck(p: ProposalRow, sourceIds: Id[]): SourceCheck {
    if (p.check.kind === 'no-scope') return checkSources(sourceIds, null)
    if (p.origin === 'conversation') {
      const record = loadConversation(db, p.originId)
      if (record !== null) return checkSources(sourceIds, citationBasis(db, record))
    }
    return checkSources(sourceIds, { allowed: new Set(p.check.valid), excluded: new Set() })
  }

  /** 拒绝：状态改为已拒绝，不写任何对象（P-03）。已经处理过的跳过。 */
  function reject(params: { ids: Id[] }): Record<string, never> {
    ensure(REJECT_CHECK, params)
    if (params.ids.length === 0) return {}
    write(ctx, ['proposals'], () => {
      const result = exec(db, `UPDATE proposals SET status = 'rejected', decided_at = ?
        WHERE status = 'pending' AND id IN (SELECT value FROM json_each(?))`, ctx.now(), JSON.stringify(params.ids))
      if (result.changes > 0) changed()
    })
    return {}
  }

  /** 拒绝某个来源（对话、复盘）产生的全部待确认建议，返回条数。在调用方的事务里用（删除对话、复盘时）。 */
  function rejectPendingOf(origin: ProposalOrigin, originId: Id): number {
    const result = exec(db, `UPDATE proposals SET status = 'rejected', decided_at = ?
      WHERE status = 'pending' AND origin_kind = ? AND origin_id = ?`, ctx.now(), origin, originId)
    if (result.changes > 0) changed()
    return result.changes
  }

  /** 「拒绝此对话的全部建议」（含未附加范围的 dsh 会话，审查 SEC-13）。对话记录已删除也可以。 */
  function rejectByConversation(params: { conversationId: Id }): { rejected: number } {
    ensure(REJECT_CONVERSATION_CHECK, params)
    return write(ctx, ['proposals'], () => ({ rejected: rejectPendingOf('conversation', params.conversationId) }))
  }

  // ───────────── 确认 ─────────────

  /**
   * 批量确认（P-03、4.7 第 5 步）：逐条执行，每条一个事务；成功的标记，失败的留着并写原因，不显示全部完成。
   * 同一批里有时间块依赖的新任务建议时，它的选择（补选的项目等）也用在那条任务建议上。
   */
  function confirm(params: { items: ConfirmItem[] }): ConfirmOutcome[] {
    ensure(CONFIRM_CHECK, params)
    const batch = new Map(params.items.map(item => [item.id, item]))
    const alreadyCreated = new Set(params.items.filter(item => item.onlyWithBlock === true && find(item.id)?.status === 'created').map(item => item.id))
    // 只带上选择，不单独确认。createBlock 仍会在自己的事务里用 batch 中的归属和来源选择确认它。
    const outcomes = params.items.map(item => (item.onlyWithBlock === true ? null : confirmOne(item, batch)))
    return params.items.map((item, index): ConfirmOutcome => {
      const outcome = outcomes[index]
      if (outcome !== null && outcome !== undefined) return outcome
      const dependency = find(item.id)
      return dependency?.status === 'created'
        ? { id: item.id, ok: true, result: dependency.result ?? [], alreadyDone: alreadyCreated.has(item.id) }
        : { id: item.id, ok: false, error: { code: 'daybook/proposal/dependent-block-failed' } }
    })
  }

  function confirmOne(item: ConfirmItem, batch: ReadonlyMap<Id, ConfirmItem>): ConfirmOutcome {
    try {
      const outcome = write(ctx, ['proposals'], () => confirmWithin(item, batch, 0))
      return { id: item.id, ok: true, result: outcome.result, alreadyDone: outcome.alreadyDone }
    } catch (error) {
      const info: ErrorInfo = toErrorInfo(error)
      ctx.log.info('proposal: confirm refused', { code: info.code })
      if (error instanceof NeedsDecision) return { id: item.id, ok: false, error: info, overlaps: error.overlaps }
      return { id: item.id, ok: false, error: info }
    }
  }

  /** 一条建议的确认（在调用方的事务里）。depth 防止依赖成环（只可能来自恢复的数据）。 */
  function confirmWithin(item: ConfirmItem, batch: ReadonlyMap<Id, ConfirmItem>, depth: number): {
    result: ResultItem[]
    alreadyDone: boolean
  } {
    const p = load(item.id)
    // 幂等（AT-21）：已经创建过就返回原来的结果；已拒绝的不能再确认
    if (p.status === 'created') return { result: p.result ?? [], alreadyDone: true }
    if (p.status === 'rejected') throw new DaybookError('daybook/proposal/not-pending')
    let check = p.check
    if (item.removeInvalidSources === true && check.invalid.length > 0) {
      // 「去掉无效来源」后确认（AT-16）：存下去掉之后的来源，确认失败时随事务一起回滚
      const invalid = new Set(check.invalid)
      check = { ...check, invalid: [] }
      exec(db, 'UPDATE proposals SET source_ids_json = ?, source_check_json = ? WHERE id = ?',
        JSON.stringify(p.sourceIds.filter(id => !invalid.has(id))), JSON.stringify(check), p.id)
    }
    if (check.invalid.length > 0) throw new DaybookError('daybook/proposal/invalid-sources')
    const noScope = check.kind === 'no-scope'
    const now = ctx.now()
    let result: ResultItem[]
    try {
      result = createObject(p, item, batch, depth, noScope)
    } catch (error) {
      throw confirmError(error)
    }
    exec(db, "UPDATE proposals SET status = 'created', result_json = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
      JSON.stringify(result), now, p.id)
    changed()
    return { result, alreadyDone: false }
  }

  function createObject(
    p: ProposalRow,
    item: ConfirmItem,
    batch: ReadonlyMap<Id, ConfirmItem>,
    depth: number,
    noScope: boolean,
  ): ResultItem[] {
    const data = p.data
    switch (data.kind) {
      case 'create_task': {
        // 无范围来源的任务建议要用户补选项目（可以明确选「无项目」，即 null）
        if (noScope && item.projectId === undefined) throw new DaybookError('daybook/proposal/needs-target')
        const f = data.fields
        if (f.title.trim() === '') throw new DaybookError('daybook/proposal/invalid')
        const projectId = item.projectId === undefined ? f.projectId : item.projectId
        const task = services.tasks.create(
          {
            title: f.title,
            projectId,
            description: f.description,
            dueDate: f.dueDate,
            dueTime: f.dueTime ?? null,
            estimateMinutes: f.estimateMinutes,
          },
          { source: 'ai', proposalId: p.id },
        )
        return [{ type: 'task', id: task.id }]
      }
      case 'create_time_block':
        return createBlock(p, data.fields, item, batch, depth)
      case 'save_entry': {
        if (p.origin === 'plan') throw new DaybookError('daybook/proposal/invalid')
        if (noScope && item.target === undefined) throw new DaybookError('daybook/proposal/needs-target')
        const target = item.target ?? data.fields.target
        if (target === null) throw new DaybookError('daybook/proposal/needs-target')
        if (data.fields.body.trim() === '') throw new DaybookError('daybook/proposal/invalid')
        // 来源类型：用户确认的 AI 内容（来自对话）或从复盘保留的认识（R-04）；source_ref 指向对话记录或复盘，来源删除后保留原值
        const entry = services.entries.create(
          { body: data.fields.body, target },
          { sourceKind: p.origin === 'review' ? 'review_insight' : 'ai_conversation', sourceRef: p.originId },
        )
        return [{ type: 'entry', id: entry.id }]
      }
      case 'add_focus_session': {
        // 补记：不关联计划块、不改任务状态（sessions.add，红线 2）；proposal_id 标出这是 AI 补记的
        const f = data.fields
        // 和已有会话重叠时要用户选「仍然创建」（直接生效时不替用户接受，留在待确认）；sessions.add 本身不查重叠
        if (validFocusRange(f) && item.acceptOverlap !== true && services.sessions.overlapsExisting(f.startAt, f.endAt)) {
          throw new NeedsDecision([])
        }
        const session = f.taskId === null
          ? services.sessions.add({ startAt: f.startAt, endAt: f.endAt }, { proposalId: p.id, title: f.title })
          : services.sessions.add({ taskId: f.taskId, startAt: f.startAt, endAt: f.endAt }, { proposalId: p.id })
        // 独立专注归项目：和界面上补记后选项目是同一个方法；同一事务里，项目已归档或不存在时补记的这段一起回滚
        if (f.taskId === null && f.projectId !== undefined) services.sessions.setProject({ id: session.id, projectId: f.projectId })
        return [{ type: 'session', id: session.id }]
      }
      case 'update_task':
        return [updateTask(data.fields)]
      case 'set_task_status': {
        const task = taskState(data.fields.taskId)
        if (taskLocked(task, null)) throw new DaybookError('daybook/proposal/target-changed')
        // 不传 openSession：任务有进行中的专注时 tasks.setStatus 报 daybook/task/session-open，不替用户结束计时（红线 2）
        const previous = services.tasks.find(data.fields.taskId)
        services.tasks.setStatus({ id: data.fields.taskId, status: data.fields.status })
        if (previous === null) return [{ type: 'task', id: data.fields.taskId }]
        // 重新打开已完成的任务时 tasks.setStatus 会清掉完成时间：原来的完成时间一起存下（红线 1，审查 #31）
        const before: ProposalResultBefore = { status: previous.status }
        if (previous.status === 'done' && data.fields.status !== 'done') before.completedAt = previous.completedAt
        return [{ type: 'task', id: data.fields.taskId, before }]
      }
      case 'update_time_block':
        return [updateBlock(p, data.fields, item)]
    }
  }

  /**
   * 改任务（在调用方的事务里）：按给出的字段依次调 tasks.update（标题、截止、预计）、tasks.move（项目）、
   * tasks.archive / unarchive，任何一步失败整条回滚。说明不在可改的字段里（红线 1）。
   */
  function updateTask(f: TaskUpdateProposalFields): ResultItem {
    const task = taskState(f.taskId)
    const c = f.changes
    if (taskLocked(task, c)) throw new DaybookError('daybook/proposal/target-changed')
    // 红线 1：任务本身不带 AI 改动的标记，被改字段的原值随建议结果一起存下来（已处理的卡片显示「原 → 新」）
    const current = services.tasks.find(f.taskId)
    const before: ProposalResultBefore = {}
    if (current !== null) {
      if (c.title !== undefined) before.title = current.title
      if (c.dueDate !== undefined) before.dueDate = current.dueDate
      // 清掉截止日期时 tasks.update 连带清掉截止时刻：这次没给时刻也把原时刻存下（审查 #31）
      if (c.dueTime !== undefined || (c.dueDate === null && current.dueTime !== null)) before.dueTime = current.dueTime
      if (c.estimateMinutes !== undefined) before.estimateMinutes = current.estimateMinutes
      if (c.projectId !== undefined) before.projectId = current.projectId
      if (c.archived !== undefined) before.archived = current.archivedAt !== null
    }
    const update: TaskUpdateParams = { id: f.taskId }
    if (c.title !== undefined) update.title = c.title
    if (c.dueDate !== undefined) update.dueDate = c.dueDate
    if (c.dueTime !== undefined) update.dueTime = c.dueTime
    if (c.estimateMinutes !== undefined) update.estimateMinutes = c.estimateMinutes
    if (Object.keys(update).length > 1) services.tasks.update(update)
    if (c.projectId !== undefined) services.tasks.move({ id: f.taskId, projectId: c.projectId })
    if (c.archived === true) services.tasks.archive({ id: f.taskId })
    if (c.archived === false) services.tasks.unarchive({ id: f.taskId })
    return { type: 'task', id: f.taskId, before }
  }

  /**
   * 起止有没有变。只改备注（或给的起止和现值相同）不会产生新的重叠：用户当初选了「仍然创建」的块，
   * 之后改备注不该再要一次重叠决定（blocks.update 的重叠检查不区分时间有没有变，所以要另外判断）。
   */
  function blockTimeChanged(block: Pick<TimeBlock, 'startAt' | 'endAt'>, f: BlockUpdateProposalFields): boolean {
    return (f.startAt !== undefined && f.startAt !== block.startAt) || (f.endAt !== undefined && f.endAt !== block.endAt)
  }

  /** 按现有块补全的草稿：没给的字段沿用现有块（日常块的标题、项目也在内）。 */
  function updatedDraft(block: TimeBlock, f: BlockUpdateProposalFields): BlockDraft {
    const { kind, taskId } = block
    const projectId = f.routine?.projectId === undefined ? block.projectId : f.routine.projectId
    return {
      kind, taskId, projectId, title: f.routine?.title ?? block.title,
      startAt: f.startAt ?? block.startAt, endAt: f.endAt ?? block.endAt, note: f.note ?? block.note,
    }
  }

  /**
   * 改时间块（在调用方的事务里）：按确认那一刻的日历重新校验，重叠要用户选「仍然修改」（同时间块建议）；
   * blocks.update 带 { source: 'ai', proposalId }，起止的变化写进 time_block_changes，会话和记录的时间不动。
   */
  function updateBlock(p: ProposalRow, f: BlockUpdateProposalFields, item: ConfirmItem): ResultItem {
    const block = isIdOf('block', f.blockId) ? services.blocks.find(f.blockId) : null
    if (block === null || routineChangeLost(block, f)) throw new DaybookError('daybook/proposal/target-changed')
    const draft = updatedDraft(block, f)
    const check = services.blocks.check(draft, { ignoreBlockId: block.id })
    for (const issue of check.errors) {
      switch (issue.code) {
        case 'task-missing':
        case 'task-archived':
          throw new DaybookError('daybook/proposal/target-changed')
        case 'crosses-midnight':
          throw new DaybookError('daybook/block/crosses-midnight')
        default:
          throw new DaybookError('daybook/proposal/invalid')
      }
    }
    const timeChanged = blockTimeChanged(block, f)
    if (timeChanged && check.warnings.some(issue => issue.code === 'overlap') && item.acceptOverlap !== true) throw new NeedsDecision(check.overlaps)
    // 只写建议里给了的字段，和界面上改块是同一个只改部分字段的 blocks.update（没给的字段不拿确认前读到的值回写）
    const changes: Partial<BlockDraft> = {}
    if (f.startAt !== undefined) changes.startAt = f.startAt
    if (f.endAt !== undefined) changes.endAt = f.endAt
    if (f.note !== undefined) changes.note = f.note
    if (f.routine?.title !== undefined) changes.title = f.routine.title
    if (f.routine?.projectId !== undefined) changes.projectId = f.routine.projectId
    // 起止没变时不会产生新的重叠，不用用户决定，blocks.update 那边的重叠检查也要放行
    services.blocks.update(block.id, changes, { acceptOverlap: item.acceptOverlap === true || !timeChanged, source: 'ai', proposalId: p.id })
    // 起止的原值在 time_block_changes 里；备注和日常块的标题、项目只在块上，改之前把原值存进结果（红线 1：原始记录不静默丢失）
    const before: ProposalResultBefore = {}
    if (f.note !== undefined) before.note = block.note
    if (f.routine?.title !== undefined) before.title = block.title
    if (f.routine?.projectId !== undefined) before.projectId = block.projectId
    return Object.keys(before).length === 0 ? { type: 'block', id: block.id } : { type: 'block', id: block.id, before }
  }

  function createBlock(
    p: ProposalRow,
    fields: BlockProposalFields,
    item: ConfirmItem,
    batch: ReadonlyMap<Id, ConfirmItem>,
    depth: number,
  ): ResultItem[] {
    const created: ResultItem[] = []
    const task = blockTask(p, fields)
    let taskId: Id | null = null
    switch (task.state) {
      case 'routine':
        break
      case 'task':
        taskId = task.taskId
        break
      case 'missing':
        throw new DaybookError('daybook/proposal/invalid')
      case 'changed':
        // 依赖的新任务建议已被拒绝：必须改选一个已有任务（10.9）
        throw new DaybookError('daybook/proposal/target-changed')
      case 'dependency': {
        if (depth > 0) throw new DaybookError('daybook/proposal/invalid')
        // 同一事务里先确认依赖的任务建议（P-03「先创建任务再创建块」）：之后任何一步失败，整个事务回滚，任务也不留下
        let dependencyResult: ResultItem[]
        try {
          dependencyResult = confirmWithin(batch.get(task.dependency.id) ?? { id: task.dependency.id }, batch, depth + 1).result
        } catch {
          throw new DaybookError('daybook/proposal/dependency-failed')
        }
        const createdTask = dependencyResult.find(entry => entry.type === 'task')
        if (createdTask === undefined) throw new DaybookError('daybook/proposal/dependency-failed')
        taskId = createdTask.id
        created.push(createdTask)
      }
    }
    // 按确认那一刻的日历重新校验（P-04、AT-23）：重叠要用户决定。对话来的建议不查「已过去」（V0.1.7 需求 5），
    // 规划、复盘来的仍然拦，用单独的错误码：它和「目标已变化」的文案不同，要改的是时间，任务不用换
    const draft = blockDraft(fields, taskId)
    const check = services.blocks.check(draft, p.origin === 'conversation' ? {} : { now: ctx.now() })
    for (const issue of check.errors) {
      switch (issue.code) {
        case 'in-past':
          throw new DaybookError('daybook/proposal/in-past')
        case 'task-missing':
        case 'task-archived':
          throw new DaybookError('daybook/proposal/target-changed')
        case 'crosses-midnight':
          throw new DaybookError('daybook/block/crosses-midnight')
        default:
          throw new DaybookError('daybook/proposal/invalid')
      }
    }
    if (check.warnings.some(issue => issue.code === 'overlap') && item.acceptOverlap !== true) throw new NeedsDecision(check.overlaps)
    const block = services.blocks.create(draft, { acceptOverlap: item.acceptOverlap === true, source: 'ai', proposalId: p.id })
    created.push({ type: 'block', id: block.id })
    return created
  }

  // ───────────── 提交 ─────────────

  /** 新建一条待确认建议（在调用方的事务里）。 */
  function insert(row: {
    data: ProposalFields
    origin: ProposalOrigin
    originId: Id
    sourceIds: readonly Id[]
    reason: string
    check: SourceCheck
    dependsOn: Id | null
    key: string
    argsHash: string | null
  }, id: Id = newId('proposal')): Id {
    exec(db, `INSERT INTO proposals (id, kind, origin_kind, origin_id, fields_json, source_ids_json, reason, source_check_json, depends_on,
      status, result_json, idempotency_key, args_hash, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?, NULL)`,
    id, row.data.kind, row.origin, row.originId, JSON.stringify(row.data.fields), JSON.stringify([...row.sourceIds]), row.reason,
    JSON.stringify(row.check), row.dependsOn, row.key, row.argsHash, ctx.now())
    return id
  }

  /**
   * 工具的幂等键（7.2）：同键同哈希是重放；同键不同哈希在键后加 #<哈希前 8 位> 另存为新建议
   * （8 位前缀撞上了另一份参数时再用完整哈希）。
   */
  function resolveToolKey(base: string, hash: string): { key: string; replay: ProposalRow | null } {
    for (const key of [base, `${base}#${hash.slice(0, 8)}`, `${base}#${hash}`]) {
      const existing = byKey(key)
      if (existing === null) return { key, replay: null }
      if (existing.argsHash === hash) return { key, replay: existing }
    }
    // 三个键都被不同的参数占了：只可能是 SHA-256 碰撞，按重放处理最后一个，不另存
    return { key: `${base}#${hash}`, replay: byKey(`${base}#${hash}`) }
  }

  /**
   * 现算的标记换成给模型看的问题。重叠只在重叠的块里有这个会话可读的块时才说：重叠检查看的是整个日历（忙碌块、
   * 别的项目的块），照实回答等于让模型一次一次试探出用户哪些时间有安排（D16、X-04）；用户确认时在待确认页照常看到全部重叠。
   */
  function problemsOf(evaluation: Evaluation, kind: ProposalKind, readable: ReadonlySet<Id> | null | 'all'): string[] {
    const locale = deps.locale()
    const keys: AiStringKey[] = []
    for (const flag of evaluation.flags) {
      switch (flag) {
        case 'target-changed': keys.push(kind === 'update_time_block' ? 'tool.problem.blockChanged' : 'tool.problem.targetChanged'); break
        case 'in-past': keys.push('tool.problem.inPast'); break
        case 'crosses-midnight': keys.push('tool.problem.crossesMidnight'); break
        case 'needs-decision':
          // 补记专注的重叠是和已有会话（只有外部 Agent 会提交补记，readable 为 'all'）
          if (kind === 'add_focus_session') {
            if (readable === 'all') keys.push('tool.problem.focusOverlap')
            break
          }
          if (readable === 'all' || (readable !== null && evaluation.overlaps.some(overlap => readable.has(overlap.block.id)))) {
            keys.push('tool.problem.overlap')
          }
          break
        case 'no-scope': keys.push('tool.problem.noScope'); break
        case 'session-open': keys.push('tool.problem.sessionOpen'); break
        case 'invalid':
          switch (kind) {
            case 'save_entry': keys.push('tool.problem.noTarget'); break
            case 'add_focus_session': keys.push('tool.problem.focusRange'); break
            case 'update_task':
            case 'update_time_block':
              keys.push('tool.problem.invalid')
              break
            default: break
          }
          break
        case 'invalid-sources': break
      }
    }
    return keys.map(key => tAi(locale, key))
  }

  /**
   * daybook_propose 的写入（在调用方的事务里，ai-tools.ts 先校验参数并补全草案）。超出每个对话 50 条待确认时整次不写，
   * 报 daybook/proposal/pending-limit。返回每条的结果和这次新建的条数（重放的不算）。
   */
  function submitFromTool(submission: ToolSubmission): { results: ProposeToolResult['results']; created: number } {
    const locale = deps.locale()
    const plans = submission.drafts.map((draft) => {
      const resolved = resolveToolKey(`${submission.sessionId}:${submission.callId}:${draft.index}`, draft.hash)
      return { draft, ...resolved }
    })
    const fresh = plans.filter(plan => plan.replay === null)
    const pending = int(one(db, "SELECT COUNT(*) AS n FROM proposals WHERE status = 'pending' AND origin_kind = 'conversation' AND origin_id = ?",
      submission.conversationId) ?? { n: 0 }, 'n')
    const limit = submission.pendingLimit ?? MAX_PENDING_PER_CONVERSATION
    if (pending + fresh.length > limit) throw new DaybookError('daybook/proposal/pending-limit', String(limit))
    // 先分配 ID：时间块要引用同一批里的新任务建议（序号可能在它后面）
    const ids = new Map<number, Id>()
    for (const plan of plans) ids.set(plan.draft.index, plan.replay?.id ?? newId('proposal'))
    const checks = new Map<number, SourceCheck>()
    // 按序号写入（列表里同一毫秒的按写入顺序排）；depends_on 有外键，等这一批都写进去之后再补上
    for (const plan of fresh) {
      const { draft } = plan
      const check = checkSources(draft.sourceIds, submission.basis)
      checks.set(draft.index, check)
      insert({
        data: cleanData(draft.data, ctx.tz()),
        origin: 'conversation',
        originId: submission.conversationId,
        sourceIds: [...new Set(draft.sourceIds)],
        reason: dropNul(draft.reason),
        check,
        dependsOn: null,
        key: plan.key,
        argsHash: draft.hash,
      }, ids.get(draft.index))
    }
    for (const plan of fresh) {
      const index = plan.draft.dependsOnIndex
      if (index !== null) exec(db, 'UPDATE proposals SET depends_on = ? WHERE id = ?', ids.get(index) ?? null, ids.get(plan.draft.index) ?? null)
    }
    const results = plans.map((plan) => {
      const id = ids.get(plan.draft.index) ?? ''
      const stored = plan.replay ?? load(id)
      const check = checks.get(plan.draft.index) ?? stored.check
      const problems = plan.replay === null
        ? [...plan.draft.problems, ...problemsOf(evaluate(stored), stored.data.kind, submission.readable)]
        : [tAi(locale, 'tool.problem.replayed'), ...(stored.status === 'pending' ? [] : [tAi(locale, 'tool.problem.handled')])]
      return {
        index: plan.draft.index,
        id,
        status: 'pending' as const,
        sourceCheck: check.kind === 'no-scope' ? 'no-scope' as const : check.invalid.length > 0 ? 'invalid' as const : 'valid' as const,
        invalidSourceIds: [...check.invalid],
        problems: [...new Set(problems)],
      }
    })
    if (fresh.length > 0) {
      changed()
      const arrived = deps.onArrived
      if (arrived !== undefined && submission.silent !== true) onCommit(ctx, () => {
        arrived(fresh.length, 'conversation')
      })
    }
    return { results, created: fresh.length }
  }

  /**
   * 外部 Agent 的一条草案能不能提交（V0.1.4 design-spec 3.2、4.2）：形状和长度。
   * 不合格抛 daybook/invalid-params，detail 是一句不带用户内容的英文；调用方（ai-tools.ts 的 proposeFromAgent）把这一条标为
   * rejected-invalid，不影响同一次调用里的其他条。目标不存在、已归档这类会变化的状态不在这里拒绝：照常存成建议，现算「目标已变化」。
   */
  function checkAgentDraft(data: ProposalFields, reason: string): void {
    checkAgentShape(data, reason)
  }

  /**
   * 复盘下一步、规划草案提交建议（10.7 V-05、10.8）：确定的幂等键，重复提交返回同一条（不论内容，审查 SEC-07）。
   * 来源就是复盘、规划本身，不另带材料 ID。这里不发「新建议」提示：是用户自己点出来的。
   */
  function submitFromOrigin(input: OriginProposalInput): { view: ProposalView; created: boolean } {
    ensure(ORIGIN_CHECK, input)
    if (!isIdOf(input.origin, input.originId)) throw new DaybookError('daybook/invalid-params', 'originId')
    const data = cleanData(input.data, ctx.tz())
    const reason = dropNul(input.reason ?? '')
    checkLengths(data, reason)
    return write(ctx, ['proposals'], () => {
      const existing = byKey(input.key)
      if (existing !== null) return { view: toView(existing), created: false }
      let dependsOn: Id | null = null
      if (input.dependsOnKey !== undefined) {
        const dependency = byKey(input.dependsOnKey)
        if (dependency === null) throw new DaybookError('daybook/invalid-params', 'dependsOnKey')
        dependsOn = dependency.id
      }
      const id = insert({
        data,
        origin: input.origin,
        originId: input.originId,
        sourceIds: [],
        reason,
        check: { kind: 'checked', valid: [], invalid: [] },
        dependsOn,
        key: input.key,
        argsHash: stableHash(data),
      })
      changed()
      return { view: view(id), created: true }
    })
  }

  /** 写进去的后来在「今天」里撤回了：建议仍算已处理，结果上记一笔，界面据此不写「已创建」、不给点开。在调用方的事务里。 */
  function markUndone(id: Id): void {
    const result = find(id)?.result ?? null
    if (result === null) return
    exec(db, 'UPDATE proposals SET result_json = ? WHERE id = ?', JSON.stringify(result.map(item => ({ ...item, undone: true }))), id)
    changed()
  }

  return {
    list,
    listForOrigin,
    count,
    pendingCount,
    view,
    edit,
    confirm,
    reject,
    rejectByConversation,
    rejectPendingOf,
    markUndone,
    submitFromTool,
    /** 对已经提交的建议补发「有新建议」的提示（外部 Agent 直接生效后，只对没生效、仍待确认的条数）。 */
    announce: (count: number): void => {
      if (count > 0) deps.onArrived?.(count, 'conversation')
    },
    submitFromOrigin,
    checkAgentDraft,
    find: (id: Id): Proposal | null => {
      const found = find(id)
      return found === null ? null : toProposal(found)
    },
  }
}

export type ProposalService = ReturnType<typeof proposalService>
