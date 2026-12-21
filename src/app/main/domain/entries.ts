// 记录与收件箱（需求 R-02、R-03、R-04、T-04、T-05；design-spec 7.3、7.6、9.6）。
// - 新增只要求正文非空：不要求会话、dsh、归属完整（AT-01、AT-08）。
// - 归属由服务推导：有会话 → 任务取会话的任务；有任务 → 项目取任务的项目（7.3）；独立专注的记录取会话自己的项目。
// - 归属目标失效（不存在、已归档）时报 daybook/entry/target-invalid，绝不改落到收件箱（R-02 边界）。
// - 幂等键 clientRequestId + 请求内容哈希：同键同内容返回已有记录，同键不同内容报 daybook/entry/request-reused（审查 SEC-06）。
// - 删除记录后，用到它的对话和复盘显示「来源已删除」（口径见 countReferences）；这里只返回受影响的数量，不改写它们（T-05、AT-19）。

import { createHash } from 'node:crypto'
import { DaybookError } from '../../../shared/errors.ts'
import { isIdOf } from '../../../shared/ids.ts'
import type { LabeledTarget } from '../../../shared/attribution.ts'
import type { TargetOption } from '../../../shared/app-api.ts'
import type { Entry, EntrySourceKind, EntryTarget, EntryView, Id } from '../../../shared/types.ts'
import { v } from '../../../shared/validate.ts'
import { newId } from '../store/ids.ts'
import { archiveStateOfRow, isTaskArchived } from './archived.ts'
import { write, type DomainContext } from './context.ts'
import { entryViews } from './loaders.ts'
import { dropNul, ensure, ensureEmpty, idOf, LIMITS, TARGET_CHECK } from './params.ts'
import { ENTRY_COLUMNS, entryFromRow } from './rows.ts'
import { normalizeText, removeIndex, upsertIndex } from './search-index.ts'
import type { SessionService } from './sessions.ts'
import { exec, int, intOrNull, many, one, str, strOrNull } from './sql.ts'

/** 由行动建议确认、快速记录小窗调用时的附加选项。 */
export interface EntryCreateOptions {
  /** 幂等键；快速记录小窗每次保存带一个，保存成功后换新的（7.6）。 */
  clientRequestId?: string
  /** 来源类型：用户手写，或用户确认保存的 AI 内容、从复盘保留的认识（R-04）。 */
  sourceKind?: EntrySourceKind
  /** AI 来源时必填：对话记录或复盘的 ID。来源被删除后保留原值。 */
  sourceRef?: Id | null
}

export interface EntryCreateParams {
  body: string
  target: EntryTarget
  clientRequestId?: string
}

const SELECT_ENTRY = `SELECT ${ENTRY_COLUMNS.join(', ')}, request_hash FROM entries`

// 正文的长度不在这里查：超长报 entry/too-long（说明上限），不报 invalid-params（界面只能显示「请求参数不正确（body）」）。
const CREATE_CHECK = v.object({
  body: v.string(),
  target: TARGET_CHECK,
  clientRequestId: v.optional(v.string({ min: 1, max: LIMITS.requestId })),
})
const OPTIONS_CHECK = v.object({
  clientRequestId: v.optional(v.string({ min: 1, max: LIMITS.requestId })),
  sourceKind: v.optional(v.literal('user', 'ai_conversation', 'review_insight')),
  sourceRef: v.optional(v.nullable(v.string())),
})
const UPDATE_CHECK = v.object({ id: idOf('entry'), body: v.string() })
const REASSIGN_CHECK = v.object({ id: idOf('entry'), target: TARGET_CHECK })
const ID_CHECK = v.object({ id: idOf('entry') })

/** 解析后的归属。 */
interface Attribution {
  projectId: Id | null
  taskId: Id | null
  sessionId: Id | null
}

/**
 * 来源类型与来源引用要配套（R-04）：手写的记录没有来源引用；用户确认的 AI 内容引用对话记录（cnv_…），
 * 从复盘保留的认识引用复盘（rev_…）。
 */
function checkSource(sourceKind: EntrySourceKind, sourceRef: Id | null): void {
  const expected = sourceKind === 'ai_conversation' ? 'conversation' : sourceKind === 'review_insight' ? 'review' : null
  const ok = expected === null ? sourceRef === null : isIdOf(expected, sourceRef)
  if (!ok) throw new DaybookError('daybook/invalid-params', 'sourceRef')
}

/** 正文超过上限：新建和编辑共用，快速记录小窗的保存（capture.ts）报同一个错误码。 */
function requireBodyLength(body: string): void {
  if (body.length > LIMITS.body) throw new DaybookError('daybook/entry/too-long')
}

function requireBody(body: string): void {
  // 只有空白也算空（R-02「输入为空时保存：提示内容为空」）；正文本身原样保存，不去首尾空白
  if (body.trim() === '') throw new DaybookError('daybook/entry/empty')
}

function targetKey(target: EntryTarget): string {
  return target.kind === 'inbox' ? 'inbox' : `${target.kind}:${target.id}`
}

/** 幂等键对应的请求内容哈希：正文 + 归属 + 来源（7.2 request_hash）。 */
function requestHash(body: string, target: EntryTarget, sourceKind: EntrySourceKind, sourceRef: Id | null): string {
  return createHash('sha256').update(JSON.stringify([body, targetKey(target), sourceKind, sourceRef])).digest('hex')
}

/**
 * 这份快照的材料条目（items）里有没有某个 ID（占两个绑定位，都传带引号的 ID）。items 是这段对话、这版复盘的材料范围：materials 模式实际发送，
 * scope-only 模式第一条消息不带条目，模型按需经工具读。excluded、truncated 里的从没发给模型，不算引用。
 * 坑：snapshot_json 可能是导出文件恢复来的坏 JSON，json_extract 遇到它会报错，CASE 保证先过 json_valid 才解析（同 loaders.ts），
 * 删除不能被坏快照挡住。外层先用 instr 筛掉根本没提到这个 ID 的快照：确认框和删除都在主进程里同步算，不为每份快照解析一遍 JSON。
 */
const IN_SNAPSHOT_ITEMS = `CASE WHEN instr(snapshot_json, ?) > 0 AND json_valid(snapshot_json)
  THEN instr(json_extract(snapshot_json, '$.items'), ?) > 0 ELSE 0 END`

/** 选择器里的排序：进行中、待办、已完成。 */
const STATUS_RANK: Record<string, number> = { doing: 0, todo: 1, done: 2 }

/** 选择器每类最多列出的条数。 */
const TARGET_LIMIT = { tasks: 50, projects: 20 }

export function entryService(ctx: DomainContext, sessions: SessionService) {
  const { db } = ctx

  function load(id: Id): Entry {
    const row = one(db, `${SELECT_ENTRY} WHERE id = ?`, id)
    if (row === undefined) throw new DaybookError('daybook/not-found', 'entry')
    return entryFromRow(row)
  }

  /**
   * 把归属目标解析成 (项目, 任务, 会话)。目标失效时返回 null：
   * 项目、任务要存在且未归档（任务所在的项目也未归档），会话要存在（9.6）。
   * 会话的任务或项目已归档时会话目标同样失效：记录的归属由会话推导到那个任务，
   * 否则输入期间在主窗口归档了任务，记录会悄悄落进已归档的任务（R-02 边界要求提示重新选择）。
   */
  function resolveTarget(target: EntryTarget): Attribution | null {
    switch (target.kind) {
      case 'inbox':
        return { projectId: null, taskId: null, sessionId: null }
      case 'project': {
        const row = one(db, 'SELECT archived_at FROM projects WHERE id = ?', target.id)
        if (row === undefined || intOrNull(row, 'archived_at') !== null) return null
        return { projectId: target.id, taskId: null, sessionId: null }
      }
      case 'task': {
        const row = one(db, `SELECT t.project_id, t.archived_at, p.archived_at AS p_archived_at
          FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = ?`, target.id)
        if (row === undefined || isTaskArchived(archiveStateOfRow(row))) return null
        return { projectId: strOrNull(row, 'project_id'), taskId: target.id, sessionId: null }
      }
      case 'session': {
        const row = one(db, `SELECT s.task_id, p.id AS project_id, t.archived_at, p.archived_at AS p_archived_at
          FROM work_sessions s LEFT JOIN tasks t ON t.id = s.task_id
          LEFT JOIN projects p ON p.id = COALESCE(t.project_id, s.project_id) WHERE s.id = ?`, target.id)
        if (row === undefined || isTaskArchived(archiveStateOfRow(row))) return null
        return { projectId: strOrNull(row, 'project_id'), taskId: strOrNull(row, 'task_id'), sessionId: target.id }
      }
    }
  }

  /**
   * 用到这条记录的对话记录数和复盘数（删除确认框和删除结果共用，两处的数一致）。口径和删除后页面上看得到「来源已删除」的地方一致：
   * - 对话：快照的材料条目里有，或工具返回给模型过（conversation_returned_ids，同一段对话只算一次）。对话页按这个口径列出来源；
   * - 复盘：某个版本的材料里有它，这个版本的正文也引用了它（parsed_json 里各条的 sources）。复盘页只给正文引用过的来源画芯片，
   *   发送了但模型没引用的记录，删掉之后页面上没有任何标记，不能在确认框里说「相关引用会标为来源已删除」。按份数算，不按版本数。
   * 被排除、被截取的从没发给模型，不算。带引号的 ID 做精确子串匹配（instr）；LIKE 会把 ID 里的 _ 当成通配符。
   */
  function countReferences(id: Id): { conversations: number; reviews: number } {
    const needle = `"${id}"`
    const conversations = int(one(db, `SELECT COUNT(*) AS n FROM conversations c WHERE ${IN_SNAPSHOT_ITEMS}
      OR EXISTS (SELECT 1 FROM conversation_returned_ids r WHERE r.conversation_id = c.id AND r.material_id = ?)`, needle, needle, id)
      ?? { n: 0 }, 'n')
    const reviews = int(one(db, `SELECT COUNT(DISTINCT review_id) AS n FROM review_versions
      WHERE instr(parsed_json, ?) > 0 AND ${IN_SNAPSHOT_ITEMS}`, needle, needle, needle)
      ?? { n: 0 }, 'n')
    return { conversations, reviews }
  }

  function create(params: EntryCreateParams, options: EntryCreateOptions = {}): Entry {
    ensure(CREATE_CHECK, params)
    ensure(OPTIONS_CHECK, options)
    requireBodyLength(params.body)
    const body = dropNul(params.body)
    requireBody(body)
    const sourceKind = options.sourceKind ?? 'user'
    const sourceRef = options.sourceRef ?? null
    checkSource(sourceKind, sourceRef)
    const clientRequestId = options.clientRequestId ?? params.clientRequestId ?? null
    // 哈希按实际保存的正文算：重试时带不带 U+0000 都认作同一次保存
    const hash = clientRequestId === null ? null : requestHash(body, params.target, sourceKind, sourceRef)
    return write(ctx, ['entries'], (also) => {
      if (clientRequestId !== null) {
        // 幂等键先于归属校验：第一次已经保存成功、之后目标被归档，重试仍应拿到原记录
        const existing = one(db, `${SELECT_ENTRY} WHERE client_request_id = ?`, clientRequestId)
        if (existing !== undefined) {
          if (strOrNull(existing, 'request_hash') === hash) return entryFromRow(existing)
          throw new DaybookError('daybook/entry/request-reused')
        }
      }
      const attribution = resolveTarget(params.target)
      if (attribution === null) throw new DaybookError('daybook/entry/target-invalid')
      const now = ctx.now()
      const id = newId('entry')
      exec(db, `INSERT INTO entries (id, body, recorded_at, tz, project_id, task_id, session_id, source_kind, source_ref,
        client_request_id, request_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, body, now, ctx.tz(), attribution.projectId, attribution.taskId, attribution.sessionId, sourceKind, sourceRef,
      clientRequestId, hash, now, now)
      upsertIndex(db, 'entry', id, body)
      // 保存记录也算一次活动，同样先比对间隔：唤醒后的第一条记录不会把休眠时长算进会话（9.7）
      sessions.touchActivity(now, also)
      return load(id)
    })
  }

  function update(params: { id: Id; body: string }): Entry {
    ensure(UPDATE_CHECK, params)
    requireBodyLength(params.body)
    const body = dropNul(params.body)
    requireBody(body)
    // 来源类型不变：用户可以编辑 AI 来源的记录正文，来源标记保留（R-04）
    return write(ctx, ['entries'], () => {
      const current = load(params.id)
      if (current.body === body) return current
      exec(db, 'UPDATE entries SET body = ?, updated_at = ? WHERE id = ?', body, ctx.now(), current.id)
      upsertIndex(db, 'entry', current.id, body)
      return load(current.id)
    })
  }

  /**
   * 改归属（R-03、T-04）：改到另一个任务时解除原会话关联；选该任务下的一个会话（target 为 session）时关联那个会话；
   * 仍是同一个任务时保留原会话。
   */
  function reassign(params: { id: Id; target: EntryTarget }): Entry {
    ensure(REASSIGN_CHECK, params)
    return write(ctx, ['entries'], () => {
      const current = load(params.id)
      const attribution = resolveTarget(params.target)
      if (attribution === null) throw new DaybookError('daybook/entry/target-invalid')
      const sameTask = params.target.kind === 'task' && attribution.taskId === current.taskId
      const sessionId = sameTask ? current.sessionId : attribution.sessionId
      if (attribution.projectId === current.projectId && attribution.taskId === current.taskId && sessionId === current.sessionId) {
        return current
      }
      exec(db, 'UPDATE entries SET project_id = ?, task_id = ?, session_id = ?, updated_at = ? WHERE id = ?',
        attribution.projectId, attribution.taskId, sessionId, ctx.now(), current.id)
      return load(current.id)
    })
  }

  /** 删除确认框用：有多少对话记录、复盘用到了这条记录（删除后它们显示「来源已删除」，不被改写）。只读。 */
  function references(params: { id: Id }): { conversations: number; reviews: number } {
    ensure(ID_CHECK, params)
    return countReferences(load(params.id).id)
  }

  /** 删除一条记录；返回用到它的对话记录数和复盘数（它们不改写，显示「来源已删除」）。 */
  function remove(params: { id: Id }): { referencedBy: { conversations: number; reviews: number } } {
    ensure(ID_CHECK, params)
    return write(ctx, ['entries'], () => {
      const current = load(params.id)
      const referencedBy = countReferences(current.id)
      removeIndex(db, 'entry', current.id)
      exec(db, 'DELETE FROM entries WHERE id = ?', current.id)
      return { referencedBy }
    })
  }

  function get(params: { id: Id }): EntryView {
    ensure(ID_CHECK, params)
    const view = entryViews(db, 'e.id = ?', [params.id])[0]
    if (view === undefined) throw new DaybookError('daybook/not-found', 'entry')
    return view
  }

  /** 收件箱：没有任务也没有项目归属的记录，按时间倒序（T-04）。 */
  function inbox(params?: Record<string, never>): EntryView[] {
    ensureEmpty(params)
    return entryViews(db, 'e.project_id IS NULL AND e.task_id IS NULL', [])
  }

  /** 侧栏只要数量：不读正文、不序列化整个收件箱（N-01），条件和 inbox 一致。 */
  function inboxCount(params?: Record<string, never>): number {
    ensureEmpty(params)
    return int(one(db, 'SELECT COUNT(*) AS n FROM entries e WHERE e.project_id IS NULL AND e.task_id IS NULL') ?? { n: 0 }, 'n')
  }

  function listForTask(taskId: Id): EntryView[] {
    return entryViews(db, 'e.task_id = ?', [taskId])
  }

  function listForProject(projectId: Id): EntryView[] {
    return entryViews(db, 'e.project_id = ?', [projectId])
  }

  function listForSession(sessionId: Id): EntryView[] {
    return entryViews(db, 'e.session_id = ?', [sessionId])
  }

  /**
   * 快速记录小窗的归属选择器（9.6）：未归档的任务和项目（任务所在项目也未归档）+ 收件箱。
   * 查询词按搜索的规范化（全角半角、大小写不敏感）匹配任务名、项目名；收件箱总在最后一项。
   */
  function searchTargets(query: string): TargetOption[] {
    ensure(v.string({ max: LIMITS.query }), query)
    const needle = normalizeText(query.trim())
    const matches = (text: string | null): boolean => needle === '' || (text !== null && normalizeText(text).includes(needle))
    const tasks = many(db, `SELECT t.id, t.title, t.status, t.updated_at, p.name AS p_name, p.id AS p_id, p.color AS p_color
      FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
      WHERE t.archived_at IS NULL AND (p.id IS NULL OR p.archived_at IS NULL)`)
      .map(row => ({
        id: str(row, 'id'),
        title: str(row, 'title'),
        rank: STATUS_RANK[str(row, 'status')] ?? 3,
        updatedAt: int(row, 'updated_at'),
        projectName: strOrNull(row, 'p_name'),
        projectId: strOrNull(row, 'p_id'),
        projectColor: intOrNull(row, 'p_color'),
      }))
      .filter(t => matches(t.title) || matches(t.projectName))
      .sort((a, b) => a.rank - b.rank || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .slice(0, TARGET_LIMIT.tasks)
    const projects = many(db, 'SELECT id, name, color FROM projects WHERE archived_at IS NULL ORDER BY updated_at DESC, id')
      .map(row => ({ id: str(row, 'id'), name: str(row, 'name'), color: intOrNull(row, 'color') }))
      .filter(p => matches(p.name))
      .slice(0, TARGET_LIMIT.projects)
    return [
      ...tasks.map(t => ({ target: { kind: 'task' as const, id: t.id }, title: t.title, projectName: t.projectName, projectId: t.projectId, projectColor: t.projectColor })),
      ...projects.map(p => ({ target: { kind: 'project' as const, id: p.id }, title: p.name, projectName: null, projectId: p.id, projectColor: p.color })),
      { target: { kind: 'inbox' }, title: '', projectName: null, projectId: null, projectColor: null },
    ]
  }

  /**
   * 归属目标的显示信息（「将保存到：…」）；目标已失效时返回 null（小窗提示重新选择）。
   * 收件箱的 title 为空串，由界面取文案。
   */
  function labelFor(target: EntryTarget): LabeledTarget | null {
    ensure(TARGET_CHECK, target)
    if (resolveTarget(target) === null) return null
    switch (target.kind) {
      case 'inbox':
        return { target, title: '', projectName: null }
      case 'project': {
        const row = one(db, 'SELECT name FROM projects WHERE id = ?', target.id)
        return row === undefined ? null : { target, title: str(row, 'name'), projectName: null }
      }
      case 'task': {
        const row = one(db, 'SELECT t.title, p.name AS p_name FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = ?', target.id)
        return row === undefined ? null : { target, title: str(row, 'title'), projectName: strOrNull(row, 'p_name') }
      }
      case 'session': {
        const row = one(db, `SELECT COALESCE(t.title, s.focus_title) AS title, p.name AS p_name
          FROM work_sessions s LEFT JOIN tasks t ON t.id = s.task_id
          LEFT JOIN projects p ON p.id = COALESCE(t.project_id, s.project_id) WHERE s.id = ?`, target.id)
        return row === undefined ? null : { target, title: strOrNull(row, 'title') ?? '', projectName: strOrNull(row, 'p_name') }
      }
    }
  }

  /** 这个幂等键是否已经保存过（主进程据此拒绝保存之后晚到的草稿写入，7.6）。 */
  function requestIdExists(clientRequestId: string): boolean {
    ensure(v.string({ min: 1, max: LIMITS.requestId }), clientRequestId)
    return one(db, 'SELECT 1 FROM entries WHERE client_request_id = ?', clientRequestId) !== undefined
  }

  return {
    create,
    update,
    reassign,
    references,
    remove,
    get,
    inbox,
    inboxCount,
    listForTask,
    listForProject,
    listForSession,
    searchTargets,
    labelFor,
    requestIdExists,
  }
}

export type EntryService = ReturnType<typeof entryService>
