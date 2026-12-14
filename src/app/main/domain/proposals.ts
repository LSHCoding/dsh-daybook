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
// - 确认是本地写入，dsh 离线也能做（AT-36）；这里不碰 Host。
// 日志只记数量和错误码，不记标题、正文。

import { createHash } from 'node:crypto'
import { checkCitations } from '../../../shared/citations.ts'
import { DaybookError, toErrorInfo, type ErrorInfo } from '../../../shared/errors.ts'
import { isIdOf } from '../../../shared/ids.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { formatLocalDateTime, localDateOf } from '../../../shared/time.ts'
import type { ProposeToolResult } from '../../../shared/tools.ts'
import type {
  BlockProposalFields, CalendarBlock, ConfirmItem, ConfirmOutcome, EntryProposalFields, EntryTarget, Id, LocalDate, Proposal,
  ProposalFields, ProposalFlag, ProposalKind, ProposalOrigin, ProposalStatus, ProposalView, TaskProposalFields,
} from '../../../shared/types.ts'
import { v, validate, type Check } from '../../../shared/validate.ts'
import { newId } from '../store/ids.ts'
import { loadConversation, citationBasis } from './ai/records.ts'
import { tAi, type AiStringKey } from './ai/strings.ts'
import { onCommit, write, type DomainContext } from './context.ts'
import type { DomainServices } from './index.ts'
import { ensure, EPOCH, idOf, isRealLocalDate, TARGET_CHECK } from './params.ts'
import { exec, int, intOrNull, looseStr, many, one, oneOf, str, strOrNull, type Row } from './sql.ts'

/** 草案字段的长度上限（审查 SEC-13）：标题 200、说明 4,000、记录正文 20,000、理由 500；时间块备注同说明。 */
export const PROPOSAL_LIMITS = { title: 200, description: 4_000, note: 4_000, body: 20_000, reason: 500 } as const
/** 每个对话记录最多这么多条待确认建议。 */
export const MAX_PENDING_PER_CONVERSATION = 50
/** 一条建议最多引用这么多个来源。 */
export const MAX_SOURCE_IDS = 100
/** 「已处理」页列出最近这么多条。 */
const PROCESSED_LIMIT = 200
const KINDS: readonly ProposalKind[] = ['create_task', 'create_time_block', 'save_entry']
const ORIGINS: readonly ProposalOrigin[] = ['conversation', 'review', 'plan']
const STATUSES: readonly ProposalStatus[] = ['pending', 'created', 'rejected']

// ───────────────────────────── 存储形状 ─────────────────────────────

/** 提交时的来源校验结果（10.6）：kind 为 no-scope 时来自未附加范围的会话，没有材料可以引用。 */
export interface SourceCheck {
  kind: 'checked' | 'no-scope'
  valid: Id[]
  invalid: Id[]
}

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
  result: Array<{ type: 'task' | 'block' | 'entry'; id: Id }> | null
  key: string | null
  argsHash: string | null
  createdAt: number
  decidedAt: number | null
}

const REAL_DATE: Check = v.test(value => typeof value === 'string' && isRealLocalDate(value))

const TASK_FIELDS = v.object({
  title: v.string(),
  description: v.string(),
  projectId: v.nullable(idOf('project')),
  dueDate: v.nullable(REAL_DATE),
  estimateMinutes: v.nullable(v.number({ integer: true, min: 1, max: 1_000_000 })),
})
const BLOCK_FIELDS = v.object({
  taskId: v.nullable(idOf('task')),
  startAt: EPOCH,
  endAt: EPOCH,
  tz: v.string({ max: 100 }),
  note: v.string(),
})
const ENTRY_FIELDS = v.object({ body: v.string(), target: v.nullable(TARGET_CHECK) })

/** ProposalFields 的形状（编辑、复盘与规划提交都按它查）；长度另按 PROPOSAL_LIMITS 查，超出报 too-long。 */
export const PROPOSAL_DATA_CHECK: Check = v.union('kind', {
  create_task: v.object({ kind: v.literal('create_task'), fields: TASK_FIELDS }),
  create_time_block: v.object({ kind: v.literal('create_time_block'), fields: BLOCK_FIELDS }),
  save_entry: v.object({ kind: v.literal('save_entry'), fields: ENTRY_FIELDS }),
})

const LOOSE_ID = v.string({ min: 1, max: 200 })
const RESULT_CHECK = v.array(v.object({ type: v.literal('task', 'block', 'entry'), id: v.string() }, { exact: false }))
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
        const { title, description, projectId, dueDate, estimateMinutes } = raw as TaskProposalFields
        return { kind, fields: { title, description, projectId, dueDate, estimateMinutes } }
      }
      return { kind, fields: { title: '', description: '', projectId: null, dueDate: null, estimateMinutes: null } }
    }
    case 'create_time_block': {
      if (validate(BLOCK_FIELDS, raw) === null) {
        const f = raw as BlockProposalFields
        return { kind, fields: { taskId: f.taskId, startAt: f.startAt, endAt: f.endAt, tz: f.tz, note: f.note } }
      }
      return { kind, fields: { taskId: null, startAt: 0, endAt: 0, tz: 'UTC', note: '' } }
    }
    case 'save_entry': {
      if (validate(ENTRY_FIELDS, raw) === null) {
        const f = raw as EntryProposalFields
        return { kind, fields: { body: f.body, target: f.target === null ? null : copyTarget(f.target) } }
      }
      return { kind, fields: { body: '', target: null } }
    }
  }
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
  return (raw as Array<{ type: 'task' | 'block' | 'entry'; id: Id }>).map(item => ({ type: item.type, id: item.id }))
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
  /** 这个会话现在可读的对象（ai/access.ts 的可读集合）；未附加范围时为 null。决定哪些重叠可以告诉模型。 */
  readable: ReadonlySet<Id> | null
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
}

/** 时间块要用的任务：已有任务、依赖的新任务建议（还没确认 / 已确认 / 已拒绝）。 */
type BlockTask =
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
const CONFIRM_CHECK = v.object({ items: v.array(CONFIRM_ITEM, { max: 500 }) })
const REJECT_CHECK = v.object({ ids: v.array(idOf('proposal'), { max: 1_000 }) })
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
      return
    case 'save_entry':
      if (data.fields.body.length > PROPOSAL_LIMITS.body) tooLong('body')
  }
}

function dropNul(text: string): string {
  return text.replaceAll(String.fromCharCode(0), '')
}

/** 写库前的规整：去掉 U+0000（node:sqlite 读 TEXT 时会在它那里截断，params.ts 的 dropNul 说明了原因），复制成干净的对象。 */
function cleanData(data: ProposalFields, tz: string): ProposalFields {
  switch (data.kind) {
    case 'create_task': {
      const { title, description, projectId, dueDate, estimateMinutes } = data.fields
      return { kind: 'create_task', fields: { title: dropNul(title), description: dropNul(description), projectId, dueDate, estimateMinutes } }
    }
    case 'create_time_block': {
      const f = data.fields
      // 时区只读（7.4）：编辑、提交都按当前时区解释起止
      return { kind: 'create_time_block', fields: { taskId: f.taskId, startAt: f.startAt, endAt: f.endAt, tz, note: dropNul(f.note) } }
    }
    case 'save_entry': {
      const f = data.fields
      return { kind: 'save_entry', fields: { body: dropNul(f.body), target: f.target === null ? null : copyTarget(f.target) } }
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

  function blockTask(p: ProposalRow, fields: BlockProposalFields): BlockTask {
    if (fields.taskId !== null) return { state: 'task', taskId: fields.taskId }
    if (p.dependsOn === null) return { state: 'missing' }
    const dependency = find(p.dependsOn)
    if (dependency === null || dependency.status === 'rejected') return { state: 'changed' }
    if (dependency.status === 'pending') return { state: 'dependency', dependency }
    const created = dependency.result?.find(item => item.type === 'task')
    return created === undefined ? { state: 'changed' } : { state: 'task', taskId: created.id }
  }

  function evaluateBlock(p: ProposalRow, fields: BlockProposalFields, flags: Set<ProposalFlag>): Evaluation {
    const task = blockTask(p, fields)
    if (task.state === 'changed') flags.add('target-changed')
    if (task.state === 'missing') flags.add('invalid')
    const taskId = task.state === 'task' ? task.taskId : null
    let overlaps: CalendarBlock[] = []
    let afterDueDate: LocalDate | undefined
    try {
      const check = services.blocks.check(
        { kind: 'task', taskId, title: '', startAt: fields.startAt, endAt: fields.endAt, note: '' },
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
      if (data.kind === 'create_time_block') {
        taskId = data.fields.taskId ?? p.result?.find(item => item.type === 'task')?.id ?? null
        // 依赖任务先单独确认时，时间块的结果里只有块本身，任务 ID 还在依赖建议里。
        if (taskId === null) {
          const task = blockTask(p, data.fields)
          if (task.state === 'task') taskId = task.taskId
        }
      }
      return { flags: [...flags], overlaps: [], taskTitle: taskId === null ? null : taskTitleOf(taskId) }
    }
    switch (data.kind) {
      case 'create_task': {
        const f = data.fields
        if (f.title.trim() === '') flags.add('invalid')
        if (f.projectId !== null) {
          const project = one(db, 'SELECT archived_at FROM projects WHERE id = ?', f.projectId)
          if (project === undefined || intOrNull(project, 'archived_at') !== null) flags.add('target-changed')
        }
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
    }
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
        const row = one(db, `SELECT mode, started_at,
          CASE WHEN json_valid(snapshot_json) THEN json_extract(snapshot_json, '$.scopeLabel') END AS scope_label
          FROM conversations WHERE id = ?`, originId)
        if (row === undefined) return { label: '', deleted: true }
        if (str(row, 'mode') === 'unscoped') {
          return { label: tAi(locale, 'origin.unscoped', { time: formatLocalDateTime(int(row, 'started_at'), ctx.tz()) }), deleted: false }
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
    }
  }

  // ───────────── 查询 ─────────────

  /**
   * 待确认页（4.7）：待确认的按时间倒序；规划的建议在规划页确认，不进「全部」（第 19 节冲突 7）。
   * 已处理的（含规划的）按处理时间倒序，列最近 200 条。同一毫秒里的按写入顺序（rowid）排：一次调用提交的几条常在同一毫秒。
   */
  function list(params: { tab: 'pending' | 'processed' }): ProposalView[] {
    ensure(LIST_CHECK, params)
    const rows = params.tab === 'pending'
      ? many(db, `SELECT ${COLUMNS} FROM proposals WHERE status = 'pending' AND origin_kind != 'plan' ORDER BY created_at DESC, rowid DESC`)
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
      const dependsOn = data.kind === 'create_time_block' && data.fields.taskId !== null ? null : p.dependsOn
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
    result: Array<{ type: 'task' | 'block' | 'entry'; id: Id }>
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
    let result: Array<{ type: 'task' | 'block' | 'entry'; id: Id }>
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
  ): Array<{ type: 'task' | 'block' | 'entry'; id: Id }> {
    const data = p.data
    switch (data.kind) {
      case 'create_task': {
        // 无范围来源的任务建议要用户补选项目（可以明确选「无项目」，即 null）
        if (noScope && item.projectId === undefined) throw new DaybookError('daybook/proposal/needs-target')
        const f = data.fields
        if (f.title.trim() === '') throw new DaybookError('daybook/proposal/invalid')
        const projectId = item.projectId === undefined ? f.projectId : item.projectId
        const task = services.tasks.create(
          { title: f.title, projectId, description: f.description, dueDate: f.dueDate, estimateMinutes: f.estimateMinutes },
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
    }
  }

  function createBlock(
    p: ProposalRow,
    fields: BlockProposalFields,
    item: ConfirmItem,
    batch: ReadonlyMap<Id, ConfirmItem>,
    depth: number,
  ): Array<{ type: 'task' | 'block' | 'entry'; id: Id }> {
    const created: Array<{ type: 'task' | 'block' | 'entry'; id: Id }> = []
    const task = blockTask(p, fields)
    let taskId: Id
    switch (task.state) {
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
        let dependencyResult: Array<{ type: 'task' | 'block' | 'entry'; id: Id }>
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
    // 按确认那一刻的日历重新校验（P-04、AT-23）：时间已过去算「目标已变化」，重叠要用户决定
    const draft = { kind: 'task' as const, taskId, title: '', startAt: fields.startAt, endAt: fields.endAt, note: fields.note }
    const check = services.blocks.check(draft, { now: ctx.now() })
    for (const issue of check.errors) {
      switch (issue.code) {
        case 'in-past':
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
  function problemsOf(evaluation: Evaluation, kind: ProposalKind, readable: ReadonlySet<Id> | null): string[] {
    const locale = deps.locale()
    const keys: AiStringKey[] = []
    for (const flag of evaluation.flags) {
      switch (flag) {
        case 'target-changed': keys.push('tool.problem.targetChanged'); break
        case 'in-past': keys.push('tool.problem.inPast'); break
        case 'crosses-midnight': keys.push('tool.problem.crossesMidnight'); break
        case 'needs-decision':
          if (readable !== null && evaluation.overlaps.some(overlap => readable.has(overlap.block.id))) keys.push('tool.problem.overlap')
          break
        case 'no-scope': keys.push('tool.problem.noScope'); break
        case 'invalid':
          if (kind === 'save_entry') keys.push('tool.problem.noTarget')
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
    if (pending + fresh.length > MAX_PENDING_PER_CONVERSATION) throw new DaybookError('daybook/proposal/pending-limit', String(MAX_PENDING_PER_CONVERSATION))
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
      if (arrived !== undefined) onCommit(ctx, () => {
        arrived(fresh.length, 'conversation')
      })
    }
    return { results, created: fresh.length }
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
    submitFromTool,
    submitFromOrigin,
    find: (id: Id): Proposal | null => {
      const found = find(id)
      return found === null ? null : toProposal(found)
    },
  }
}

export type ProposalService = ReturnType<typeof proposalService>
