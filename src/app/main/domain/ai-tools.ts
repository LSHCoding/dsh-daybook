// 给 dsh Agent 的五个 daybook_* 工具在小程序这一侧的处理（需求 X-04、AT-13、AT-38、AT-39；design-spec 10.4、10.6，
// 审查 SEC-08、SEC-13、SEC-17、API G-7）。Host 只转发 { sessionId, sessionChain, callId, args }，范围判定全在这里。
//
// - 范围解析：会话 ID 链上第一个绑定了对话记录的会话（子代理据此找到用户的那段对话）；链为空、记录是 unscoped、
//   停止共享、或状态不是 active 时一律按未附加范围处理。
// - 未附加范围：daybook_scope 只给全部未归档项目和任务的标题与 ID；读材料、搜索、统计都是空的，结果里没有任何正文、说明、记录。
// - 已附加范围：只读可读集合（ai/access.ts）；daybook_materials、daybook_search 每返回一条材料就记进 conversation_returned_ids，
//   之后提交的建议可以引用它（10.6）。请求超出范围（任务不可读、日期不在范围里）返回空并写明「不在本会话范围内」。
// - 参数不合格时抛 daybook/invalid-params，detail 是一句不带任何用户内容、模型能照着改的英文（shared/tools.ts 的约定；
//   Host 把它交给模型，不写日志）。limit、cursor 的取值范围在这里校验和补默认值（D27）。
// - daybook_propose 只生成待确认建议（红线 3），返回固定的「尚未创建任何东西，需要在小程序里确认」。
// 日志只记工具名、数量和错误码。

import { DaybookError } from '../../../shared/errors.ts'
import { isIdOf } from '../../../shared/ids.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { computeStats, escapeJsonForModel, estimateTokens, type MaterialRows } from '../../../shared/materials.ts'
import type { SessionScopeSummary } from '../../../shared/protocol.ts'
import { dayRange, formatLocalDateTime, parseLocalDateTime } from '../../../shared/time.ts'
import {
  DEFAULT_TOOL_PAGE, MAX_PROPOSALS_PER_CALL, MAX_SESSION_CHAIN, MAX_TOOL_PAGE, type MaterialsToolResult, type ProposeToolResult,
  type ScopeCounts, type ScopeToolResult, type SearchToolResult, type StatsToolResult, type ToolCall,
} from '../../../shared/tools.ts'
import type { EntryTarget, Id, MaterialType, ProposalFields } from '../../../shared/types.ts'
import { v, validate } from '../../../shared/validate.ts'
import { asAttached, readableSet, visibleOwnerTitle, withVisibleOwners, type AttachedRecord } from './ai/access.ts'
import { conversationOfSession, citationBasis } from './ai/records.ts'
import { tAi } from './ai/strings.ts'
import { write, type DomainContext } from './context.ts'
import type { ConversationService, HostCaller } from './conversations.ts'
import { materialItems, scopeRange, type MaterialService } from './materials.ts'
import { isRealLocalDate, MAX_EPOCH } from './params.ts'
import { capText, MAX_SOURCE_IDS, PROPOSAL_LIMITS, stableHash, type ProposalService, type ToolProposalDraft } from './proposals.ts'
import { buildSnippet, searchTerms } from './search.ts'
import { joinFields, normalizeText } from './search-index.ts'
import { exec, many, one, str, strOrNull } from './sql.ts'

export interface AiToolDeps {
  ctx: DomainContext
  materials: MaterialService
  conversations: ConversationService
  proposals: ProposalService
  locale: () => Locale
}

/** 一页材料的大小也受材料预算约束（估算 token），至少给一条：工具结果和第一条消息进的是同一个模型上下文。 */
const MATERIAL_TYPE_FILTERS = ['all', 'project', 'task', 'block', 'session', 'entry'] as const
const PROPOSE_KEYS = [
  'type', 'title', 'description', 'projectId', 'dueDate', 'estimateMinutes', 'taskId', 'taskProposalIndex', 'start', 'end', 'body',
  'targetTaskId', 'targetProjectId', 'sourceIds', 'reason',
] as const

const TOOL_CALL = v.object({
  sessionId: v.nullable(v.string({ max: 200 })),
  sessionChain: v.array(v.string({ min: 1, max: 200 }), { max: MAX_SESSION_CHAIN }),
  callId: v.string({ min: 1, max: 200 }),
  args: v.any(),
})

interface Call {
  /** 范围解析用的会话链（第一个是调用方的会话）。 */
  chain: string[]
  /** 调用方的会话；没有 Agent 时为 null。 */
  sessionId: string | null
  callId: string
  args: Record<string, unknown>
}

/** 参数不合格：一句模型能照着改的英文，不带任何取值。 */
function invalid(sentence: string): DaybookError {
  return new DaybookError('daybook/invalid-params', sentence)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseCall(params: unknown): Call {
  if (validate(TOOL_CALL, params) !== null) throw invalid('The request from dsh is malformed; try again.')
  const p = params as ToolCall<unknown>
  const args: unknown = p.args
  if (args !== undefined && !isRecord(args)) throw invalid('The arguments must be an object.')
  const chain = [...p.sessionChain]
  return { chain, sessionId: chain[0] ?? p.sessionId, callId: p.callId, args: args ?? {} }
}

function optionalString(args: Record<string, unknown>, key: string, sentence: string): string | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw invalid(sentence)
  return value
}

function pageLimit(args: Record<string, unknown>): number {
  const value = args.limit
  if (value === undefined) return DEFAULT_TOOL_PAGE
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_TOOL_PAGE) {
    throw invalid(`limit must be an integer from 1 to ${MAX_TOOL_PAGE}.`)
  }
  return value
}

/** 日期参数：真实存在的日历日。只认 1970 到 9999 年之间的：时间点是非负的 UTC 毫秒，年份也只有四位（params.ts 的 MAX_EPOCH）。 */
function localDateArg(args: Record<string, unknown>, key: 'from' | 'to'): string | undefined {
  const sentence = `${key} must be a local date written as YYYY-MM-DD, from 1970-01-02 to 9999-12-30.`
  const value = optionalString(args, key, sentence)
  if (value !== undefined && (!isRealLocalDate(value) || value < '1970-01-02' || value > '9999-12-30')) throw invalid(sentence)
  return value
}

/** 一个可读对象在材料列表里的位置信息（过滤和分页用）。 */
interface Listed {
  type: MaterialType
  id: Id
  taskId: Id | null
  /** 有时间的材料（时间块、会话、记录）的起止；项目、任务为 null。 */
  span: { start: number; end: number } | null
}

/** 可读材料按材料包的顺序排成一列：项目、任务、时间块、会话、记录（各自已按时间和 ID 排好）。 */
function listRows(rows: MaterialRows, now: number): Listed[] {
  return [
    ...rows.projects.map(r => ({ type: 'project' as const, id: r.id, taskId: null, span: null })),
    ...rows.tasks.map(r => ({ type: 'task' as const, id: r.id, taskId: r.id, span: null })),
    ...rows.blocks.map(r => ({ type: 'block' as const, id: r.id, taskId: r.taskId, span: { start: r.startAt, end: r.endAt } })),
    ...rows.sessions.map(r => ({ type: 'session' as const, id: r.id, taskId: r.taskId, span: { start: r.startedAt, end: r.endedAt ?? now } })),
    ...rows.entries.map(r => ({ type: 'entry' as const, id: r.id, taskId: r.taskId, span: { start: r.recordedAt, end: r.recordedAt + 1 } })),
  ]
}

/** 只留下 ids 里的行（保持各组原来的顺序）。 */
function pickRows(rows: MaterialRows, ids: ReadonlySet<Id>): MaterialRows {
  return {
    projects: rows.projects.filter(r => ids.has(r.id)),
    tasks: rows.tasks.filter(r => ids.has(r.id)),
    blocks: rows.blocks.filter(r => ids.has(r.id)),
    sessions: rows.sessions.filter(r => ids.has(r.id)),
    entries: rows.entries.filter(r => ids.has(r.id)),
  }
}

function counts(rows: MaterialRows): ScopeCounts {
  return {
    projects: rows.projects.length,
    tasks: rows.tasks.length,
    blocks: rows.blocks.length,
    sessions: rows.sessions.length,
    entries: rows.entries.length,
    entriesUser: rows.entries.filter(e => e.sourceKind === 'user').length,
    entriesAi: rows.entries.filter(e => e.sourceKind === 'ai_conversation').length,
    entriesInsight: rows.entries.filter(e => e.sourceKind === 'review_insight').length,
  }
}

export function aiToolService(deps: AiToolDeps) {
  const { ctx, materials, conversations, proposals } = deps
  const { db } = ctx

  /** 调用方的会话链解析出的、按已附加范围对待的对话记录；未附加范围时为 null。 */
  function attached(chain: readonly string[]): AttachedRecord | null {
    const record = conversations.resolveChain(chain)
    if (record === null || !conversations.isAttached(record)) return null
    return asAttached(record)
  }

  /** 工具实际返回给模型的材料 ID 记进 conversation_returned_ids（引用校验的允许集合，10.6）。 */
  function recordReturned(conversationId: Id, ids: readonly Id[]): void {
    if (ids.length === 0) return
    const now = ctx.now()
    write(ctx, [], () => {
      for (const id of new Set(ids)) {
        exec(db, `INSERT INTO conversation_returned_ids (conversation_id, material_id, first_returned_at) VALUES (?, ?, ?)
          ON CONFLICT (conversation_id, material_id) DO NOTHING`, conversationId, id, now)
      }
    })
  }

  // ───────────── daybook_scope ─────────────

  function scope(params: ToolCall<unknown>, _caller: HostCaller): ScopeToolResult {
    const call = parseCall(params)
    const locale = deps.locale()
    const record = attached(call.chain)
    if (record === null) {
      // 未附加范围（Q7、U-26、AT-39）：只给标题和 ID，不含说明、意图、记录
      const projects = many(db, 'SELECT id, name FROM projects WHERE archived_at IS NULL ORDER BY created_at, id')
        .map(row => ({ id: str(row, 'id'), title: str(row, 'name') }))
      const tasks = many(db, `SELECT t.id, t.title, t.project_id FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.archived_at IS NULL AND (p.id IS NULL OR p.archived_at IS NULL) ORDER BY t.created_at, t.id`)
        .map((row) => {
          const projectId = strOrNull(row, 'project_id')
          return projectId === null ? { id: str(row, 'id'), title: str(row, 'title') } : { id: str(row, 'id'), title: str(row, 'title'), projectId }
        })
      return { attached: false, note: tAi(locale, 'tool.unattached'), projects, tasks }
    }
    const { rows } = readableSet(db, record, ctx.tz(), ctx.now())
    const result: ScopeToolResult = {
      attached: true,
      conversationId: record.id,
      scopeKind: record.scope.kind,
      scopeLabel: record.snapshot.scopeLabel,
      counts: counts(rows),
      excludedCount: record.snapshot.excluded.length,
      truncatedCount: record.snapshot.truncated.length,
      mode: record.mode === 'scope-only' ? 'scope-only' : 'materials',
      note: tAi(locale, 'tool.scope.attached'),
    }
    const titles = scopeTitles(record, rows)
    if (titles.taskTitle !== null) result.taskTitle = titles.taskTitle
    if (titles.projectTitle !== null) result.projectTitle = titles.projectTitle
    const range = scopeRange(record.scope)
    if (range !== null) result.range = range
    return result
  }

  /**
   * 范围的任务、项目标题：只取可读的当前版本。任务范围的项目只认快照里的那一个（可读集合里至多一条），
   * 任务换了项目、项目意图被排除时都不给，范围标签里开对话时的名字照样在。
   */
  function scopeTitles(record: AttachedRecord, rows: MaterialRows): { taskTitle: string | null; projectTitle: string | null } {
    const scope = record.scope
    switch (scope.kind) {
      case 'task':
        return { taskTitle: rows.tasks.find(task => task.id === scope.taskId)?.title ?? null, projectTitle: rows.projects[0]?.name ?? null }
      case 'project':
      case 'project-range':
        return { taskTitle: null, projectTitle: rows.projects.find(project => project.id === scope.projectId)?.name ?? null }
      case 'range':
        return { taskTitle: null, projectTitle: null }
    }
  }

  // ───────────── daybook_materials ─────────────

  function listMaterials(params: ToolCall<unknown>, _caller: HostCaller): MaterialsToolResult {
    const call = parseCall(params)
    const { args } = call
    const type = args.type ?? 'all'
    if (typeof type !== 'string' || !(MATERIAL_TYPE_FILTERS as readonly string[]).includes(type)) {
      throw invalid('type must be one of all, project, task, block, session, entry.')
    }
    const taskId = optionalString(args, 'taskId', 'taskId must be a task ID (tsk_ followed by 32 hex digits).')
    if (taskId !== undefined && !isIdOf('task', taskId)) throw invalid('taskId must be a task ID (tsk_ followed by 32 hex digits).')
    const from = localDateArg(args, 'from')
    const to = localDateArg(args, 'to')
    if (from !== undefined && to !== undefined && from > to) throw invalid('from must not be later than to.')
    const cursor = optionalString(args, 'cursor', 'cursor must be the nextCursor of a previous page.')
    if (cursor !== undefined && cursor !== '' && !/^\d{1,9}$/.test(cursor)) throw invalid('cursor must be the nextCursor of a previous page.')
    const offset = cursor === undefined || cursor === '' ? 0 : Number(cursor)
    const limit = pageLimit(args)
    const locale = deps.locale()

    const record = attached(call.chain)
    if (record === null) return { attached: false, items: [], nextCursor: '', note: tAi(locale, 'tool.unattached') }
    const tz = ctx.tz()
    const now = ctx.now()
    const outOfScope: MaterialsToolResult = { attached: true, items: [], nextCursor: '', note: tAi(locale, 'tool.outOfScope') }
    // 每一页都按当前数据重新判定可读集合（cursor 只记位置）
    const { rows, ids } = readableSet(db, record, tz, now)
    let listed = listRows(rows, now)
    if (taskId !== undefined) {
      if (!rows.tasks.some(task => task.id === taskId)) return outOfScope
      listed = listed.filter(item => item.taskId === taskId)
    }
    const dated = from !== undefined || to !== undefined
    if (dated) {
      const range = scopeRange(record.scope)
      const lo = from ?? range?.from ?? null
      const hi = to ?? range?.to ?? null
      // 日期范围的对话：要的日期和范围没有交集，就是不在范围内
      if (range !== null && ((hi !== null && hi < range.from) || (lo !== null && lo > range.to))) return outOfScope
      const start = lo === null ? Number.NEGATIVE_INFINITY : dayRange(lo, lo, tz).start
      const end = hi === null ? Number.POSITIVE_INFINITY : dayRange(hi, hi, tz).end
      listed = listed.filter(item => item.span !== null && item.span.start < end && item.span.end > start)
    }
    if (type !== 'all') listed = listed.filter(item => item.type === type)

    const page = listed.slice(offset, offset + limit)
    const built = materialItems(pickRows(rows, new Set(page.map(item => item.id))), record.scope, tz, now)
      .map(item => withVisibleOwners(item, ids))
    // 一页的大小也受材料预算约束（估算 token）：逐条累加，超出预算就停，至少留一条。
    // 逐条估算再相加只会略微高估（每条单独取整），不必每去掉一条就把整页重新序列化一遍
    const budget = materials.budget()
    let used = 0
    let kept = 0
    for (const item of built) {
      used += estimateTokens(escapeJsonForModel(JSON.stringify(item))) + 1
      if (kept > 0 && used > budget) break
      kept += 1
    }
    const items = built.slice(0, kept)
    const end = offset + items.length
    const nextCursor = end < listed.length ? String(end) : ''
    recordReturned(record.id, items.map(item => item.id))
    const notes = [tAi(locale, 'tool.materials.page', { total: listed.length, count: items.length })]
    if (nextCursor !== '') notes.push(tAi(locale, 'tool.materials.more'))
    if (dated) notes.push(tAi(locale, 'tool.materials.dated'))
    return { attached: true, items, nextCursor, note: notes.join(' ') }
  }

  // ───────────── daybook_search ─────────────

  function search(params: ToolCall<unknown>, _caller: HostCaller): SearchToolResult {
    const call = parseCall(params)
    const query = call.args.query
    if (typeof query !== 'string' || query.length > 1_000) throw invalid('query must be text of at most 1000 characters.')
    const limit = pageLimit(call.args)
    const locale = deps.locale()
    const record = attached(call.chain)
    if (record === null) return { attached: false, hits: [], note: tAi(locale, 'tool.unattached') }
    const terms = searchTerms(query)
    if (terms.length === 0) return { attached: true, hits: [], note: tAi(locale, 'tool.search.noTerms') }
    const tz = ctx.tz()
    const { rows, ids } = readableSet(db, record, tz, ctx.now())
    // 只在可读集合里找（10.4）：记录正文、任务标题与说明、项目名称与意图，规范化和全文搜索一致（多个词取交集）。
    // 所属任务、项目的标题只在它们本身可读时给（ai/access.ts 的 withVisibleOwners 同一规则）
    const candidates: Array<{ type: 'entry' | 'task' | 'project'; id: Id; text: string; at: number; taskTitle: string | null; projectTitle: string | null }> = [
      ...rows.entries.map(e => ({
        type: 'entry' as const, id: e.id, text: e.body, at: e.recordedAt,
        taskTitle: visibleOwnerTitle(e.taskId, e.taskTitle, ids), projectTitle: visibleOwnerTitle(e.projectId, e.projectName, ids),
      })),
      ...rows.tasks.map(t => ({
        type: 'task' as const, id: t.id, text: joinFields(t.title, t.description), at: t.updatedAt, taskTitle: t.title,
        projectTitle: visibleOwnerTitle(t.projectId, t.projectName, ids),
      })),
      ...rows.projects.map(p => ({ type: 'project' as const, id: p.id, text: joinFields(p.name, p.intent), at: p.updatedAt, taskTitle: null, projectTitle: p.name })),
    ]
    const order = { entry: 0, task: 1, project: 2 }
    const matched = candidates
      .filter((candidate) => {
        const normalized = normalizeText(candidate.text)
        return terms.every(term => normalized.includes(term))
      })
      .sort((a, b) => b.at - a.at || order[a.type] - order[b.type] || a.id.localeCompare(b.id))
      .slice(0, limit)
    const hits: SearchToolResult['hits'] = matched.map((candidate) => {
      const hit: SearchToolResult['hits'][number] = {
        type: candidate.type, id: candidate.id, snippet: buildSnippet(candidate.text, terms), time: formatLocalDateTime(candidate.at, tz),
      }
      if (candidate.taskTitle !== null) hit.taskTitle = candidate.taskTitle
      if (candidate.projectTitle !== null) hit.projectTitle = candidate.projectTitle
      return hit
    })
    recordReturned(record.id, hits.map(hit => hit.id))
    return { attached: true, hits, note: tAi(locale, 'tool.search.found', { count: hits.length }) }
  }

  // ───────────── daybook_stats ─────────────

  function stats(params: ToolCall<unknown>, _caller: HostCaller): StatsToolResult {
    const call = parseCall(params)
    const locale = deps.locale()
    const record = attached(call.chain)
    if (record === null) return { attached: false, note: tAi(locale, 'tool.unattached') }
    // 程序统计（X-02），按可读集合的当前数据算：模型引用数字时用它，不自己数
    const { rows } = readableSet(db, record, ctx.tz(), ctx.now())
    return { attached: true, stats: computeStats(rows, scopeRange(record.scope)), note: tAi(locale, 'tool.stats.attached') }
  }

  // ───────────── daybook_propose ─────────────

  function propose(params: ToolCall<unknown>, caller: HostCaller): ProposeToolResult {
    const call = parseCall(params)
    const list = call.args.proposals
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_PROPOSALS_PER_CALL) {
      throw invalid(`proposals must list 1 to ${MAX_PROPOSALS_PER_CALL} suggestions.`)
    }
    const items = list.map((item: unknown, index) => {
      if (!isRecord(item)) throw invalid(`proposals[${index}] must be an object.`)
      return item
    })
    const sessionId = call.sessionId
    // 没有 dsh 会话（exec.agent 缺失）：建议没有可以挂的对话记录，也没有幂等键的会话部分
    if (sessionId === null) throw invalid('This call has no dsh session, so suggestions cannot be recorded.')
    const locale = deps.locale()
    const tz = ctx.tz()
    const result = write(ctx, ['proposals'], (also) => {
      let record = conversations.resolveChain(call.chain)
      if (record === null) {
        // 未附加范围的会话第一次提交建议：建一条 unscoped 对话记录（D37）
        record = conversations.createUnscoped(sessionId, caller.profile)
        also('conversations')
      }
      const scoped = conversations.isAttached(record) ? asAttached(record) : null
      const readable = scoped === null ? null : readableSet(db, scoped, tz, ctx.now()).ids
      const targets = scoped === null || readable === null ? null : scopeTargets(scoped, readable)
      const drafts = items.map((item, index) => prepare(item, index, items, scoped, targets, locale))
      return proposals.submitFromTool({
        conversationId: record.id,
        sessionId,
        callId: call.callId,
        drafts,
        basis: scoped === null ? null : citationBasis(db, scoped),
        readable,
      })
    })
    ctx.log.info('tool: propose', { count: items.length, created: result.created })
    return { results: result.results, message: tAi(locale, 'tool.propose.message') }
  }

  /**
   * 建议可以指向的、算在本会话范围里的任务和项目：可读的对象，加上范围本身的任务、项目。
   * 坑：用户在预览里排除了项目意图（或整类排除项目）时，项目不在可读集合里，可第一条消息里任务条目带着它的 ID，
   * 模型照着它提建议是正常的；只看可读集合会把范围自己的项目报成「不在范围内」。
   */
  function scopeTargets(record: AttachedRecord, readable: ReadonlySet<Id>): ReadonlySet<Id> {
    const targets = new Set(readable)
    const scope = record.scope
    switch (scope.kind) {
      case 'task': {
        targets.add(scope.taskId)
        const project = defaultProject(record)
        if (project !== null) targets.add(project)
        break
      }
      case 'project':
      case 'project-range':
        targets.add(scope.projectId)
        break
      case 'range':
        for (const projectId of scope.projectIds) targets.add(projectId)
    }
    return targets
  }

  /** 校验一条建议并补全成草案（结构问题报参数错误；截断、目标不在范围内这类问题随结果返回）。 */
  function prepare(
    item: Record<string, unknown>,
    index: number,
    all: ReadonlyArray<Record<string, unknown>>,
    scoped: AttachedRecord | null,
    targets: ReadonlySet<Id> | null,
    locale: Locale,
  ): ToolProposalDraft {
    const at = `proposals[${index}]`
    const hashed: Record<string, unknown> = {}
    for (const key of PROPOSE_KEYS) {
      if (item[key] !== undefined) hashed[key] = item[key]
    }
    const problems: string[] = []
    const text = (key: string, required: boolean): string => {
      const value = item[key]
      if (value === undefined && !required) return ''
      if (typeof value !== 'string' || (required && value.trim() === '')) throw invalid(`${at}.${key} must be non-empty text.`)
      return value
    }
    const capped = (value: string, field: 'title' | 'description' | 'body' | 'reason'): string => {
      const max = PROPOSAL_LIMITS[field]
      if (value.length <= max) return value
      problems.push(tAi(locale, 'tool.problem.tooLong', { field: tAi(locale, `tool.field.${field}`), max }))
      return capText(value, max)
    }
    const id = (key: string, kind: 'task' | 'project'): Id | null => {
      const value = item[key]
      if (value === undefined) return null
      if (!isIdOf(kind, value)) throw invalid(`${at}.${key} must be a ${kind} ID (${kind === 'task' ? 'tsk' : 'prj'}_ followed by 32 hex digits).`)
      return value
    }
    const outside = (target: Id | null): void => {
      if (target !== null && targets !== null && !targets.has(target)) problems.push(tAi(locale, 'tool.problem.outOfScope'))
    }
    const rawSources: unknown = item.sourceIds
    if (!Array.isArray(rawSources) || rawSources.length > MAX_SOURCE_IDS) throw invalid(`${at}.sourceIds must be a list of at most ${MAX_SOURCE_IDS} IDs.`)
    const sourceIds: Id[] = []
    for (const value of rawSources as unknown[]) {
      if (typeof value !== 'string' || value === '' || value.length > 200) throw invalid(`${at}.sourceIds must be a list of at most ${MAX_SOURCE_IDS} IDs.`)
      sourceIds.push(value)
    }
    if (item.reason !== undefined && typeof item.reason !== 'string') throw invalid(`${at}.reason must be text.`)
    const reason = capped(text('reason', false), 'reason')

    let data: ProposalFields
    let dependsOnIndex: number | null = null
    switch (item.type) {
      case 'create_task': {
        const title = capped(text('title', true).trim(), 'title')
        const description = capped(text('description', false), 'description')
        const rawDue = item.dueDate
        let dueDate: string | null = null
        if (rawDue !== undefined) {
          if (typeof rawDue !== 'string' || !isRealLocalDate(rawDue)) throw invalid(`${at}.dueDate must be a date written as YYYY-MM-DD.`)
          dueDate = rawDue
        }
        const rawEstimate = item.estimateMinutes
        let estimateMinutes: number | null = null
        if (rawEstimate !== undefined) {
          if (typeof rawEstimate !== 'number' || !Number.isInteger(rawEstimate) || rawEstimate < 1 || rawEstimate > 1_000_000) {
            throw invalid(`${at}.estimateMinutes must be a whole number of minutes from 1 to 1000000.`)
          }
          estimateMinutes = rawEstimate
        }
        let projectId = id('projectId', 'project')
        outside(projectId)
        // 没给项目时归到范围所在的项目：用户确认前看得到、可以改
        if (projectId === null && scoped !== null) projectId = defaultProject(scoped)
        data = { kind: 'create_task', fields: { title, description, projectId, dueDate, estimateMinutes } }
        break
      }
      case 'create_time_block': {
        const taskId = id('taskId', 'task')
        const proposalIndex = item.taskProposalIndex
        if ((taskId === null) === (proposalIndex === undefined)) throw invalid(`${at} needs exactly one of taskId and taskProposalIndex.`)
        if (proposalIndex !== undefined) {
          if (typeof proposalIndex !== 'number' || !Number.isInteger(proposalIndex) || all[proposalIndex]?.type !== 'create_task') {
            throw invalid(`${at}.taskProposalIndex must be the 0-based position of a create_task item in this call.`)
          }
          dependsOnIndex = proposalIndex
        }
        outside(taskId)
        const startAt = localTime(item.start, `${at}.start`)
        const endAt = localTime(item.end, `${at}.end`)
        if (endAt <= startAt) throw invalid(`${at}.end must be later than start.`)
        data = { kind: 'create_time_block', fields: { taskId, startAt, endAt, tz: ctx.tz(), note: '' } }
        break
      }
      case 'save_entry': {
        const body = capped(text('body', true), 'body')
        const taskId = id('targetTaskId', 'task')
        const projectId = id('targetProjectId', 'project')
        if (taskId !== null && projectId !== null) throw invalid(`${at} needs at most one of targetTaskId and targetProjectId.`)
        let target: EntryTarget | null = null
        if (taskId !== null) target = { kind: 'task', id: taskId }
        else if (projectId !== null) target = { kind: 'project', id: projectId }
        outside(taskId ?? projectId)
        // 没给归属时存到范围的任务或项目
        if (target === null && scoped !== null) target = defaultTarget(scoped)
        data = { kind: 'save_entry', fields: { body, target } }
        break
      }
      default:
        throw invalid(`${at}.type must be create_task, create_time_block or save_entry.`)
    }
    return { index, hash: stableHash(hashed), data, dependsOnIndex, sourceIds, reason, problems }
  }

  function localTime(value: unknown, path: string): number {
    const parsed = typeof value === 'string' ? parseLocalDateTime(value, ctx.tz()) : null
    if (parsed === null || parsed < 0 || parsed > MAX_EPOCH) throw invalid(`${path} must be a local time written as YYYY-MM-DDTHH:mm.`)
    return parsed
  }

  function defaultProject(record: AttachedRecord): Id | null {
    const scope = record.scope
    switch (scope.kind) {
      case 'task': {
        // 任务所在的项目，只认开对话时的那一个（快照里的项目，意图被排除也算）：任务换了项目之后不替用户猜，确认时由用户选
        const current = strOrNull(one(db, 'SELECT project_id FROM tasks WHERE id = ?', scope.taskId) ?? {}, 'project_id')
        const { items, truncated, excluded } = record.snapshot
        return [...items, ...truncated, ...excluded].some(ref => ref.type === 'project' && ref.id === current) ? current : null
      }
      case 'project':
      case 'project-range':
        return scope.projectId
      case 'range': return null
    }
  }

  function defaultTarget(record: AttachedRecord): EntryTarget | null {
    const scope = record.scope
    switch (scope.kind) {
      case 'task': return { kind: 'task', id: scope.taskId }
      case 'project':
      case 'project-range':
        return { kind: 'project', id: scope.projectId }
      case 'range': return null
    }
  }

  // ───────────── 会话芯片 ─────────────

  /** dsh 会话输入框旁的范围芯片（5.12）：只看这个会话自己绑定的记录。 */
  function scopeSummary(params: { sessionId: string }): SessionScopeSummary {
    if (validate(v.object({ sessionId: v.string({ min: 1, max: 200 }) }), params) !== null) throw invalid('sessionId must be a dsh session ID.')
    const found = conversationOfSession(db, params.sessionId)
    const record = found !== null && conversations.isAttached(found) ? asAttached(found) : null
    if (record === null) return { attached: false }
    const { rows } = readableSet(db, record, ctx.tz(), ctx.now())
    return {
      attached: true,
      conversationId: record.id,
      scopeLabel: record.snapshot.scopeLabel,
      entryCount: rows.entries.length,
      mode: record.mode === 'scope-only' ? 'scope-only' : 'materials',
    }
  }

  return { scope, materials: listMaterials, search, stats, propose, scopeSummary }
}

export type AiToolService = ReturnType<typeof aiToolService>
