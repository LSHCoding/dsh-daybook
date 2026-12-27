// 写工具（V0.1.4 design-spec 3.2「任务」「时间块」「专注与记录」、4.1，7 个）。
// - 每个工具收 items 数组，一次 1 到 50 条，同一次调用里按顺序处理。每条单独给结果（index、status、对象 ID、problems），
//   一条参数不合格只把这一条标 rejected-invalid，不影响别的；只有 items 本身不合格才整次报参数错误。
// - 写入一律先成为建议：参数换算成草案（本地时间转毫秒、补全字段）交给 ai().tools.proposeFromAgent，来源是这个 Agent
//   当天的对话记录。偏好 writeMode 为 direct 时在同一次调用里对这批新建议调 proposals.confirm（按序号，
//   依赖新任务的时间块和它的任务一起），确认失败的（与已有块重叠、目标已变化、任务有进行中的专注等）保持 pending 并写原因；
//   confirm（默认）时只提交，结果写明尚未生效。
// - 重叠默认留给用户决定。用户在 Agent 那边已经看过重叠并同意时，这一条带 allowOverlap（V0.1.9）：直接生效时换成确认的
//   acceptOverlap；「先确认」时不起作用，用户在待确认页照样看到重叠、自己点。
// - 不提供删除；不改任务说明、记录正文；完成任务不结束计时；补记专注不关联计划块（红线 1、2，落点在 domain/proposals.ts）。
// - 结果只回 ID、状态和问题，不回正文，也不回 sourceCheck（Agent 不引用材料）。
// 参数不合格的说明是一句不带取值的英文（tool-kit.ts 的 invalid），问题说明按界面语言（domain/ai/strings.ts）。

import { DaybookError } from '../../../shared/errors.ts'
import { errorMessage } from '../../../shared/i18n/errors.ts'
import { isIdOf } from '../../../shared/ids.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { isLocalClock, localDateMinutesToEpoch, parseLocalDateTime } from '../../../shared/time.ts'
import type { ConfirmItem, ConfirmOutcome, EntryTarget, Id, ProposalFields, TaskStatus } from '../../../shared/types.ts'
import type { AgentDraft, AgentDraftResult } from '../domain/ai-tools.ts'
import { tAi } from '../domain/ai/strings.ts'
import { isRealLocalDate, MAX_EPOCH } from '../domain/params.ts'
import { PROPOSAL_LIMITS } from '../domain/proposals.ts'
import { MAX_ADDED_SESSION_MS } from '../domain/sessions.ts'
import { externalAgent, invalid, OVERWRITE_ANNOTATIONS, WRITE_ANNOTATIONS, type McpInputSchema, type McpToolAnnotations, type McpTool, type McpToolContext } from './tool-kit.ts'

/** 一次调用最多这么多条（design-spec 3.1）。 */
export const MAX_WRITE_ITEMS = 50

type Item = Record<string, unknown>

/** 一条 MCP 条目换算出的草案（序号在汇总时统一分配）。dependsOn 是同一条目里另一份草案的位置（建任务并排时间）。 */
interface PartDraft {
  data: ProposalFields
  reason: string
  dependsOn: number | null
  /** 用户看过重叠并同意（allowOverlap）；只有带时段的草案会带。 */
  acceptOverlap?: boolean
}

/** 一条条目的结果。created 时带对象 ID，pending 时带建议 ID；改任务、改时间块总带目标的 ID。 */
interface ItemResult {
  index: number
  status: 'created' | 'pending' | 'rejected-invalid'
  proposalId?: Id
  blockProposalId?: Id
  taskId?: Id
  blockId?: Id
  sessionId?: Id
  entryId?: Id
  problems: string[]
}

// ───────────────────────────── 参数 ─────────────────────────────

function isItem(value: unknown): value is Item {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function itemsOf(args: Record<string, unknown>): unknown[] {
  if (Object.keys(args).some(key => key !== 'items')) throw invalid('The only argument is items.')
  const items = args.items
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_WRITE_ITEMS) {
    throw invalid(`items must list 1 to ${MAX_WRITE_ITEMS} objects.`)
  }
  return items
}

/** 多出的键不点名（键名是模型写的内容），只说位置。 */
function onlyKeys(item: Item, allowed: readonly string[], at: string): void {
  if (Object.keys(item).some(key => !allowed.includes(key))) throw invalid(`${at} has a field this tool does not accept; see the inputSchema.`)
}

function text(item: Item, key: string, at: string, options: { required: boolean; max: number; trim?: boolean }): string | undefined {
  const value = item[key]
  if (value === undefined) {
    if (options.required) throw invalid(`${at}.${key} is required.`)
    return undefined
  }
  const sentence = `${at}.${key} must be ${options.required ? 'non-empty ' : ''}text of at most ${options.max} characters.`
  if (typeof value !== 'string') throw invalid(sentence)
  const result = options.trim === true ? value.trim() : value
  if ((options.required && result.trim() === '') || result.length > options.max) throw invalid(sentence)
  return result
}

function idArg(item: Item, key: string, kind: 'task' | 'project' | 'block', at: string, options: { required: boolean; nullable?: boolean }): Id | null | undefined {
  const value = item[key]
  const prefix = { task: 'tsk', project: 'prj', block: 'blk' }[kind]
  const sentence = `${at}.${key} must be a ${kind} ID (${prefix}_ followed by 32 hex digits)${options.nullable === true ? ' or null' : ''}.`
  if (value === undefined) {
    if (options.required) throw invalid(sentence)
    return undefined
  }
  if (value === null && options.nullable === true) return null
  if (!isIdOf(kind, value)) throw invalid(sentence)
  return value
}

const END_OF_DAY_RE = /^(\d{4}-\d{2}-\d{2})T24:00$/

/**
 * 本地时刻 YYYY-MM-DDTHH:mm，按 daybook 所在的时区换算成毫秒。end 为 true 时还接受 YYYY-MM-DDT24:00，表示那一天结束
 * （维护者 2026-12-21 定）：界面里的结束时刻本来就能选 24:00；不接受的话，排到当天最后的块只能写成次日 00:00，Agent 容易误以为跨了午夜。
 */
function timeArg(value: unknown, path: string, tz: string, end = false): number {
  const endOfDay = end && typeof value === 'string' ? END_OF_DAY_RE.exec(value) : null
  const date = endOfDay?.[1]
  const parsed = date !== undefined && isRealLocalDate(date)
    ? localDateMinutesToEpoch(date, 24 * 60, tz)
    : typeof value === 'string' ? parseLocalDateTime(value, tz) : null
  if (parsed === null || parsed < 0 || parsed > MAX_EPOCH) {
    throw invalid(`${path} must be a local time written as YYYY-MM-DDTHH:mm${end ? ' (T24:00 for the end of that day)' : ''}.`)
  }
  return parsed
}

function dateArg(item: Item, key: string, at: string, nullable: boolean): string | null | undefined {
  const value = item[key]
  if (value === undefined) return undefined
  if (value === null && nullable) return null
  if (typeof value !== 'string' || !isRealLocalDate(value)) {
    throw invalid(`${at}.${key} must be a date written as YYYY-MM-DD${nullable ? ' or null' : ''}.`)
  }
  return value
}

function clockArg(item: Item, key: string, at: string, nullable: boolean): string | null | undefined {
  const value = item[key]
  if (value === undefined) return undefined
  if (value === null && nullable) return null
  if (!isLocalClock(value)) throw invalid(`${at}.${key} must be a time of day written as HH:mm (00:00 to 23:59)${nullable ? ' or null' : ''}.`)
  return value
}

function estimateArg(item: Item, at: string, nullable: boolean): number | null | undefined {
  const value = item.estimateMinutes
  if (value === undefined) return undefined
  if (value === null && nullable) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 1_000_000) {
    throw invalid(`${at}.estimateMinutes must be a whole number of minutes from 1 to 1000000${nullable ? ' or null' : ''}.`)
  }
  return value
}

function overlapArg(item: Item, at: string): { acceptOverlap?: boolean } {
  const value = item.allowOverlap
  if (value === undefined) return {}
  if (typeof value !== 'boolean') throw invalid(`${at}.allowOverlap must be true or false.`)
  return { acceptOverlap: value }
}

function reasonArg(item: Item, at: string): string {
  return text(item, 'reason', at, { required: false, max: PROPOSAL_LIMITS.reason }) ?? ''
}

// ───────────────────────────── 每个工具的换算 ─────────────────────────────

function parseCreateTask(item: Item, at: string, ctx: McpToolContext): PartDraft[] {
  onlyKeys(item, ['title', 'projectId', 'description', 'dueDate', 'dueTime', 'estimateMinutes', 'schedule', 'allowOverlap', 'reason'], at)
  const title = text(item, 'title', at, { required: true, max: PROPOSAL_LIMITS.title, trim: true }) ?? ''
  const projectId = idArg(item, 'projectId', 'project', at, { required: false }) ?? null
  const description = text(item, 'description', at, { required: false, max: PROPOSAL_LIMITS.description }) ?? ''
  const dueDate = dateArg(item, 'dueDate', at, false) ?? null
  const dueTime = clockArg(item, 'dueTime', at, false)
  if (dueTime !== undefined && dueDate === null) throw invalid(`${at}.dueTime needs dueDate.`)
  const estimateMinutes = estimateArg(item, at, false) ?? null
  const reason = reasonArg(item, at)
  const task: PartDraft = {
    data: {
      kind: 'create_task',
      fields: {
        title, description, projectId, dueDate, ...(dueTime === undefined || dueTime === null ? {} : { dueTime }), estimateMinutes,
      },
    },
    reason,
    dependsOn: null,
  }
  const schedule = item.schedule
  const overlap = overlapArg(item, at)
  if (schedule === undefined) {
    if (overlap.acceptOverlap !== undefined) throw invalid(`${at}.allowOverlap needs schedule.`)
    return [task]
  }
  if (!isItem(schedule) || Object.keys(schedule).some(key => key !== 'start' && key !== 'end')) {
    throw invalid(`${at}.schedule must be an object with start and end.`)
  }
  const tz = ctx.tz()
  const startAt = timeArg(schedule.start, `${at}.schedule.start`, tz)
  const endAt = timeArg(schedule.end, `${at}.schedule.end`, tz, true)
  if (endAt <= startAt) throw invalid(`${at}.schedule.end must be later than start.`)
  // 依赖这条新任务的时间块：确认时同一事务里先建任务（proposals.ts 的 depends_on）
  return [task, { data: { kind: 'create_time_block', fields: { taskId: null, startAt, endAt, tz, note: '' } }, reason, dependsOn: 0, ...overlap }]
}

function parseUpdateTask(item: Item, at: string): PartDraft[] {
  onlyKeys(item, ['taskId', 'title', 'dueDate', 'dueTime', 'estimateMinutes', 'projectId', 'archived', 'reason'], at)
  const taskId = idArg(item, 'taskId', 'task', at, { required: true }) ?? ''
  const changes: Extract<ProposalFields, { kind: 'update_task' }>['fields']['changes'] = {}
  // 给了标题就不能是空的；不给就不改
  if (item.title !== undefined) changes.title = text(item, 'title', at, { required: true, max: PROPOSAL_LIMITS.title, trim: true }) ?? ''
  const dueDate = dateArg(item, 'dueDate', at, true)
  if (dueDate !== undefined) changes.dueDate = dueDate
  const dueTime = clockArg(item, 'dueTime', at, true)
  if (dueTime !== undefined) changes.dueTime = dueTime
  if (dueTime !== undefined && dueTime !== null && dueDate === null) throw invalid(`${at}.dueTime cannot be set while dueDate is cleared.`)
  const estimate = estimateArg(item, at, true)
  if (estimate !== undefined) changes.estimateMinutes = estimate
  const projectId = idArg(item, 'projectId', 'project', at, { required: false, nullable: true })
  if (projectId !== undefined) changes.projectId = projectId
  if (item.archived !== undefined) {
    if (typeof item.archived !== 'boolean') throw invalid(`${at}.archived must be true or false.`)
    changes.archived = item.archived
  }
  if (Object.keys(changes).length === 0) {
    throw invalid(`${at} needs at least one of title, dueDate, dueTime, estimateMinutes, projectId and archived.`)
  }
  return [{ data: { kind: 'update_task', fields: { taskId, changes } }, reason: reasonArg(item, at), dependsOn: null }]
}

const STATUSES: readonly TaskStatus[] = ['todo', 'doing', 'done']

function parseTaskStatus(item: Item, at: string): PartDraft[] {
  onlyKeys(item, ['taskId', 'status', 'reason'], at)
  const taskId = idArg(item, 'taskId', 'task', at, { required: true }) ?? ''
  const status = item.status
  if (typeof status !== 'string' || !(STATUSES as readonly string[]).includes(status)) throw invalid(`${at}.status must be todo, doing or done.`)
  return [{ data: { kind: 'set_task_status', fields: { taskId, status: status as TaskStatus } }, reason: reasonArg(item, at), dependsOn: null }]
}

function parseCreateBlock(item: Item, at: string, ctx: McpToolContext): PartDraft[] {
  onlyKeys(item, ['taskId', 'title', 'projectId', 'start', 'end', 'note', 'allowOverlap', 'reason'], at)
  const taskId = idArg(item, 'taskId', 'task', at, { required: false }) ?? null
  if ((taskId === null) === (item.title === undefined)) {
    throw invalid(`${at} needs exactly one of taskId (a block for a task) and title (a routine block).`)
  }
  const projectId = idArg(item, 'projectId', 'project', at, { required: false, nullable: true })
  if (taskId !== null && projectId !== undefined) throw invalid(`${at}.projectId is only for routine blocks; a task block follows its task's project.`)
  // 日常块没给项目时和界面新建日常块一样预选「生活」（projects.routineDefault），给 null 是不挂项目
  const routine = taskId !== null
    ? undefined
    : {
      title: text(item, 'title', at, { required: true, max: PROPOSAL_LIMITS.title, trim: true }) ?? '',
      projectId: projectId === undefined ? ctx.services.projects.routineDefault().projectId : projectId,
    }
  const tz = ctx.tz()
  const startAt = timeArg(item.start, `${at}.start`, tz)
  const endAt = timeArg(item.end, `${at}.end`, tz, true)
  if (endAt <= startAt) throw invalid(`${at}.end must be later than start.`)
  const note = text(item, 'note', at, { required: false, max: PROPOSAL_LIMITS.note }) ?? ''
  return [{
    data: { kind: 'create_time_block', fields: { taskId, startAt, endAt, tz, note, ...(routine === undefined ? {} : { routine }) } },
    reason: reasonArg(item, at),
    dependsOn: null,
    ...overlapArg(item, at),
  }]
}

function parseUpdateBlock(item: Item, at: string, ctx: McpToolContext): PartDraft[] {
  onlyKeys(item, ['blockId', 'start', 'end', 'note', 'title', 'projectId', 'allowOverlap', 'reason'], at)
  const blockId = idArg(item, 'blockId', 'block', at, { required: true }) ?? ''
  const tz = ctx.tz()
  const startAt = item.start === undefined ? undefined : timeArg(item.start, `${at}.start`, tz)
  const endAt = item.end === undefined ? undefined : timeArg(item.end, `${at}.end`, tz, true)
  if (startAt !== undefined && endAt !== undefined && endAt <= startAt) throw invalid(`${at}.end must be later than start.`)
  const note = text(item, 'note', at, { required: false, max: PROPOSAL_LIMITS.note })
  // 标题、项目只有日常块自己有；任务块的跟着任务走，要改去改任务（daybook_update_tasks）
  const title = item.title === undefined ? undefined : text(item, 'title', at, { required: true, max: PROPOSAL_LIMITS.title, trim: true })
  const projectId = idArg(item, 'projectId', 'project', at, { required: false, nullable: true })
  const routine = title === undefined && projectId === undefined
    ? undefined
    : { ...(title === undefined ? {} : { title }), ...(projectId === undefined ? {} : { projectId }) }
  if (routine !== undefined && ctx.services.blocks.find(blockId)?.kind === 'task') {
    throw invalid(`${at}.title and projectId are only for routine blocks; a task block follows its task, so change the task instead.`)
  }
  if (startAt === undefined && endAt === undefined && note === undefined && routine === undefined) {
    throw invalid(`${at} needs at least one of start, end, note, title and projectId.`)
  }
  return [{
    data: {
      kind: 'update_time_block',
      fields: {
        blockId,
        ...(startAt === undefined ? {} : { startAt }),
        ...(endAt === undefined ? {} : { endAt }),
        ...(note === undefined ? {} : { note }),
        ...(routine === undefined ? {} : { routine }),
      },
    },
    reason: reasonArg(item, at),
    dependsOn: null,
    ...overlapArg(item, at),
  }]
}

function parseFocus(item: Item, at: string, ctx: McpToolContext): PartDraft[] {
  onlyKeys(item, ['taskId', 'title', 'projectId', 'start', 'end', 'allowOverlap', 'reason'], at)
  const taskId = idArg(item, 'taskId', 'task', at, { required: false }) ?? null
  const title = text(item, 'title', at, { required: false, max: PROPOSAL_LIMITS.title, trim: true })
  if (taskId !== null && title !== undefined) throw invalid(`${at} needs at most one of taskId and title.`)
  const projectId = idArg(item, 'projectId', 'project', at, { required: false }) ?? undefined
  if (taskId !== null && projectId !== undefined) throw invalid(`${at}.projectId is only for focus without a task; focus on a task follows its task's project.`)
  const tz = ctx.tz()
  const startAt = timeArg(item.start, `${at}.start`, tz)
  const endAt = timeArg(item.end, `${at}.end`, tz, true)
  if (endAt <= startAt) throw invalid(`${at}.end must be later than start.`)
  // 补记的是已经发生的专注：结束不能晚于现在，一段最长 24 小时（sessions.add 的规则，审查 #28）
  if (endAt > ctx.now()) throw invalid(`${at}.end must not be later than now; only past focus time can be logged.`)
  if (endAt - startAt > MAX_ADDED_SESSION_MS) throw invalid(`${at} must not be longer than 24 hours; log longer focus as several items.`)
  return [{
    data: { kind: 'add_focus_session', fields: { taskId, title: title ?? '', startAt, endAt, tz, ...(projectId === undefined ? {} : { projectId }) } },
    reason: reasonArg(item, at),
    dependsOn: null,
    ...overlapArg(item, at),
  }]
}

function parseEntry(item: Item, at: string): PartDraft[] {
  onlyKeys(item, ['body', 'target', 'reason'], at)
  const body = text(item, 'body', at, { required: true, max: PROPOSAL_LIMITS.body }) ?? ''
  let target: EntryTarget = { kind: 'inbox' }
  const raw = item.target
  if (raw !== undefined) {
    const sentence = `${at}.target must be { kind: "inbox" }, or { kind: "project" | "task", id } with a matching ID.`
    if (!isItem(raw) || Object.keys(raw).some(key => key !== 'kind' && key !== 'id')) throw invalid(sentence)
    if (raw.kind === 'inbox' && raw.id === undefined) target = { kind: 'inbox' }
    else if (raw.kind === 'project' && isIdOf('project', raw.id)) target = { kind: 'project', id: raw.id }
    else if (raw.kind === 'task' && isIdOf('task', raw.id)) target = { kind: 'task', id: raw.id }
    else throw invalid(sentence)
  }
  return [{ data: { kind: 'save_entry', fields: { body, target } }, reason: reasonArg(item, at), dependsOn: null }]
}

// ───────────────────────────── 提交与直接生效 ─────────────────────────────

/** 确认失败的原因：错误文案加错误码（同 tools.ts 的 isError 文字）。 */
function confirmProblem(locale: Locale, outcome: Extract<ConfirmOutcome, { ok: false }>): string {
  return `${errorMessage(locale, { code: outcome.error.code })} (${outcome.error.code})`
}

const RESULT_KEYS = { task: 'taskId', block: 'blockId', session: 'sessionId', entry: 'entryId' } as const

/** 改任务、改状态、改时间块：结果总带目标的 ID，不论是否已生效。 */
function targetOf(data: ProposalFields): Partial<Pick<ItemResult, 'taskId' | 'blockId'>> {
  switch (data.kind) {
    case 'update_task':
    case 'set_task_status':
      return { taskId: data.fields.taskId }
    case 'update_time_block':
      return { blockId: data.fields.blockId }
    default:
      return {}
  }
}

/**
 * 一个写工具的完整流程：逐条换算 → 一次提交 → （直接生效时）按序号确认 → 每条一个结果。
 * parse 抛 daybook/invalid-params 时只把这一条标 rejected-invalid；别的错误（数据库不可用、待确认超限）整次失败。
 */
function runWrite(args: Record<string, unknown>, ctx: McpToolContext, parse: (item: Item, at: string) => PartDraft[]): unknown {
  const items = itemsOf(args)
  const locale = ctx.locale
  const parts: Array<{ drafts: AgentDraft[]; acceptOverlap: boolean } | { problem: string }> = []
  let next = 0
  items.forEach((item, position) => {
    const at = `items[${position}]`
    try {
      if (!isItem(item)) throw invalid(`${at} must be an object.`)
      const drafts = parse(item, at)
      const base = next
      next += drafts.length
      parts.push({
        acceptOverlap: drafts.some(draft => draft.acceptOverlap === true),
        drafts: drafts.map((draft, offset) => ({
          index: base + offset,
          data: draft.data,
          dependsOnIndex: draft.dependsOn === null ? null : base + draft.dependsOn,
          reason: draft.reason,
        })),
      })
    } catch (error) {
      if (!(error instanceof DaybookError) || error.code !== 'daybook/invalid-params') throw error
      parts.push({ problem: error.detail ?? `${at} is not valid.` })
    }
  })

  const drafts = parts.flatMap(part => ('drafts' in part ? part.drafts : []))
  const submitted = new Map<number, AgentDraftResult>()
  if (drafts.length > 0) {
    for (const result of ctx.ai().tools.proposeFromAgent({ agent: externalAgent(ctx), drafts, silent: ctx.prefs.writeMode === 'direct' }).results) submitted.set(result.index, result)
  }

  // 直接生效（4.1 第 2 步）：提交已经落库，这里逐条确认；依赖新任务的时间块和它的任务一起（任务只带上选择，在块的事务里先建）
  const outcomes = new Map<Id, ConfirmOutcome>()
  if (ctx.prefs.writeMode === 'direct') {
    const confirmItems: ConfirmItem[] = []
    for (const part of parts) {
      if (!('drafts' in part)) continue
      const pending = part.drafts.map(draft => submitted.get(draft.index)).filter((r): r is Extract<AgentDraftResult, { status: 'pending' }> => r?.status === 'pending')
      const withBlock = part.drafts.length > 1 && pending.length === part.drafts.length
      for (const [offset, result] of pending.entries()) {
        if (withBlock && offset === 0) confirmItems.push({ id: result.id, onlyWithBlock: true })
        else confirmItems.push(part.acceptOverlap ? { id: result.id, acceptOverlap: true } : { id: result.id })
      }
    }
    if (confirmItems.length > 0) {
      const confirmed = ctx.ai().proposals.confirm({ items: confirmItems })
      for (const outcome of confirmed) outcomes.set(outcome.id, outcome)
      // 提交时没有提示（见 silent）：生效的不用提示，没生效、还在待确认页的才告诉用户。
      // 块没建成时，随块的新任务建议也留在待确认页并单独成卡，所以条数和「先确认」模式（按提交的条数）同一口径
      ctx.ai().proposals.announce(confirmed.filter(outcome => !outcome.ok).length)
    }
  }

  const results = parts.map((part, index): ItemResult => {
    if (!('drafts' in part)) return { index, status: 'rejected-invalid', problems: [part.problem] }
    const [main, ...rest] = part.drafts.map(draft => submitted.get(draft.index))
    const target = targetOf(part.drafts[0]?.data ?? { kind: 'save_entry', fields: { body: '', target: null } })
    if (main === undefined || main.status === 'rejected-invalid') {
      return { index, status: 'rejected-invalid', ...target, problems: main?.problems ?? [] }
    }
    const problems = new Set<string>([...main.problems, ...rest.flatMap(result => result?.problems ?? [])])
    const result: ItemResult = { index, status: 'pending', proposalId: main.id, ...target, problems: [] }
    const block = rest[0]
    if (block?.status === 'pending') result.blockProposalId = block.id
    // 有依赖块时以块的确认结果为准：任务和块在同一个事务里建，要么都建了，要么都留在待确认
    const decisive = block?.status === 'pending' ? outcomes.get(block.id) : outcomes.get(main.id)
    if (decisive !== undefined) {
      if (decisive.ok) {
        result.status = 'created'
        // 已生效后建议本身的问题（例如提交时算出的重叠）已经不成立，只留确认的结果
        problems.clear()
        for (const created of decisive.result) result[RESULT_KEYS[created.type]] = created.id
      } else {
        problems.add(confirmProblem(locale, decisive))
      }
    }
    result.problems = [...problems]
    return result
  })

  const message = ctx.prefs.writeMode === 'direct' ? tAi(locale, 'tool.agent.direct') : tAi(locale, 'tool.propose.message')
  return { writeMode: ctx.prefs.writeMode, timeZone: ctx.tz(), results, message }
}

// ───────────────────────────── 工具定义 ─────────────────────────────

const LOCAL_TIME = { type: 'string', description: 'Local time in daybook\'s time zone, written as YYYY-MM-DDTHH:mm.' }
const LOCAL_END_TIME = { type: 'string', description: 'Local time in daybook\'s time zone, written as YYYY-MM-DDTHH:mm; YYYY-MM-DDT24:00 means the end of that day.' }
const ALLOW_OVERLAP = { type: 'boolean', description: 'Set true only when the user has seen that this time overlaps something and agreed to keep both. Default false.' }
const REASON = { type: 'string', description: 'Optional short reason shown to the user (at most 500 characters).' }
const NOTE_ON_CONFIRM = 'Depending on daybook\'s write setting, changes may only take effect after the user confirms them in the daybook app; '
  + 'check each result\'s status.'

function itemsSchema(properties: Record<string, unknown>, required: string[]): McpInputSchema {
  return {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_WRITE_ITEMS,
        items: { type: 'object', properties, required, additionalProperties: false },
      },
    },
    required: ['items'],
    additionalProperties: false,
  }
}

function writeTool(
  name: string,
  description: string,
  inputSchema: McpInputSchema,
  parse: (item: Item, at: string, ctx: McpToolContext) => PartDraft[],
  annotations: McpToolAnnotations = WRITE_ANNOTATIONS,
): McpTool {
  return {
    name,
    description,
    inputSchema,
    annotations,
    tier: 'basic',
    call: (args, ctx) => runWrite(args, ctx, (item, at) => parse(item, at, ctx)),
  }
}

const createTasks = writeTool(
  'daybook_create_tasks',
  'Create tasks in daybook (1 to 50 items). Each item may set a project, description, due date and time, estimate, and a schedule '
  + '(start and end of a planned time block for the new task; past times are allowed). ' + NOTE_ON_CONFIRM,
  itemsSchema({
    title: { type: 'string', description: 'Task title, at most 200 characters.' },
    projectId: { type: 'string', description: 'Project ID from daybook_list_projects. Leave out for no project.' },
    description: { type: 'string', description: 'At most 4000 characters.' },
    dueDate: { type: 'string', description: 'Due date, YYYY-MM-DD.' },
    dueTime: { type: 'string', description: 'Due time of day, HH:mm; needs dueDate.' },
    estimateMinutes: { type: 'integer', minimum: 1, maximum: 1_000_000 },
    schedule: {
      type: 'object',
      description: 'Plan a time block for the new task on one local day.',
      properties: { start: LOCAL_TIME, end: LOCAL_END_TIME },
      required: ['start', 'end'],
      additionalProperties: false,
    },
    allowOverlap: { ...ALLOW_OVERLAP, description: `Only with schedule. ${ALLOW_OVERLAP.description}` },
    reason: REASON,
  }, ['title']),
  parseCreateTask,
)

const updateTasks = writeTool(
  'daybook_update_tasks',
  'Change existing tasks (1 to 50 items): title, due date and time, estimate, project, or archive state. Give at least one field per item; '
  + 'null clears dueDate, dueTime or estimateMinutes, or moves the task out of its project. Descriptions cannot be changed, '
  + 'and tasks with focus sessions or notes cannot move to another project. An archived task only accepts archived false on its own. '
  + 'Tasks in an archived project are read-only until it is unarchived. '
  + NOTE_ON_CONFIRM,
  itemsSchema({
    taskId: { type: 'string' },
    title: { type: 'string', description: 'At most 200 characters.' },
    dueDate: { type: ['string', 'null'], description: 'YYYY-MM-DD, or null to clear.' },
    dueTime: { type: ['string', 'null'], description: 'HH:mm, or null to clear.' },
    estimateMinutes: { type: ['integer', 'null'], minimum: 1, maximum: 1_000_000 },
    projectId: { type: ['string', 'null'] },
    archived: { type: 'boolean' },
    reason: REASON,
  }, ['taskId']),
  (item, at) => parseUpdateTask(item, at),
  OVERWRITE_ANNOTATIONS,
)

const setTaskStatus = writeTool(
  'daybook_set_task_status',
  'Set the status of tasks (1 to 50 items): todo, doing or done. Marking a task done never ends a running focus session; '
  + 'a task with focus in progress is reported back and the user ends that focus session in daybook first. '
  + 'Archived tasks and tasks in an archived project are read-only; their status cannot be changed. ' + NOTE_ON_CONFIRM,
  itemsSchema({
    taskId: { type: 'string' },
    status: { type: 'string', enum: ['todo', 'doing', 'done'] },
    reason: REASON,
  }, ['taskId', 'status']),
  (item, at) => parseTaskStatus(item, at),
  OVERWRITE_ANNOTATIONS,
)

const createTimeBlocks = writeTool(
  'daybook_create_time_blocks',
  'Create time blocks (1 to 50 items), each within one local day; past times are allowed. Give taskId for a task, or title for a routine '
  + 'block (daily life, meetings). Time blocks are the plan; focus sessions are what actually happened, and the two are kept apart. '
  + 'Overlaps are left for the user to decide unless allowOverlap is true. Archived tasks, archived projects and their tasks cannot get new blocks. ' + NOTE_ON_CONFIRM,
  itemsSchema({
    taskId: { type: 'string', description: 'An existing task. Give either taskId or title.' },
    title: { type: 'string', description: 'Creates a routine block with this title, at most 200 characters.' },
    projectId: {
      type: ['string', 'null'],
      description: 'Routine blocks only: the project it belongs to. Leave out for the default routine project; null for no project.',
    },
    start: LOCAL_TIME,
    end: LOCAL_END_TIME,
    note: { type: 'string', description: 'At most 4000 characters.' },
    allowOverlap: ALLOW_OVERLAP,
    reason: REASON,
  }, ['start', 'end']),
  parseCreateBlock,
)

const updateTimeBlocks = writeTool(
  'daybook_update_time_blocks',
  'Move or resize planned time blocks (task or routine), change their note, or change the title or project of a routine block '
  + '(1 to 50 items; give at least one field to change). A task block follows its task: change that with daybook_update_tasks. '
  + 'Moving a block never changes focus sessions or notes; daybook keeps a change record. '
  + 'Overlaps are left for the user to decide unless allowOverlap is true. ' + NOTE_ON_CONFIRM,
  itemsSchema({
    blockId: { type: 'string' },
    start: LOCAL_TIME,
    end: LOCAL_END_TIME,
    note: { type: 'string', description: 'At most 4000 characters.' },
    title: { type: 'string', description: 'Routine blocks only: the new title, at most 200 characters.' },
    projectId: { type: ['string', 'null'], description: 'Routine blocks only: the project it belongs to; null for no project.' },
    allowOverlap: ALLOW_OVERLAP,
    reason: REASON,
  }, ['blockId']),
  parseUpdateBlock,
  OVERWRITE_ANNOTATIONS,
)

const addFocusSessions = writeTool(
  'daybook_add_focus_sessions',
  'Log focus time that already happened (1 to 50 items). Give taskId, or title for focus without a task, or neither. The end cannot be '
  + 'later than now; at most 24 hours per item. Overlaps with logged focus are left for the user to decide unless allowOverlap is true. '
  + 'Archived tasks, archived projects and their tasks cannot get focus. Focus sessions record what actually happened, separate from '
  + 'planned time blocks; logging one does not change the task status. ' + NOTE_ON_CONFIRM,
  itemsSchema({
    taskId: { type: 'string' },
    title: { type: 'string', description: 'Name for focus without a task, at most 200 characters.' },
    projectId: { type: 'string', description: 'Only without taskId: the project this focus belongs to. Leave out for no project.' },
    start: LOCAL_TIME,
    end: LOCAL_END_TIME,
    allowOverlap: ALLOW_OVERLAP,
    reason: REASON,
  }, ['start', 'end']),
  parseFocus,
)

const createEntries = writeTool(
  'daybook_create_entries',
  'Save notes in daybook (1 to 50 items). target is the inbox (the default), a project or a task. Existing notes cannot be edited. '
  + NOTE_ON_CONFIRM,
  itemsSchema({
    body: { type: 'string', description: 'Note text, at most 20000 characters.' },
    target: {
      type: 'object',
      properties: { kind: { type: 'string', enum: ['inbox', 'project', 'task'] }, id: { type: 'string' } },
      required: ['kind'],
      additionalProperties: false,
    },
    reason: REASON,
  }, ['body']),
  (item, at) => parseEntry(item, at),
)

export const WRITE_TOOLS: readonly McpTool[] = [
  createTasks, updateTasks, setTaskStatus, createTimeBlocks, updateTimeBlocks, addFocusSessions, createEntries,
]
