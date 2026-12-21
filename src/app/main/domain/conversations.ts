// 对话记录（需求 X-03、X-06、A-07；design-spec 7.2 conversations、10.3）。
//
// 开对话（10.3 第 3–8 步）：按当前数据重新生成材料包（超限且没选截取不能继续）→ 一个事务里新建对话记录（starting）并记下排除项 →
// 组装第一条消息（shared/prompts/coach.ts）→ 请选定的 Host coach.start（requestId 由记录 ID 推出，重试时不变）。
// Host 先请小程序 conversation.bindSession（写入会话 ID、profile、模型，仍是 starting），收到确认才发第一条消息；
// 成功后记录改为 active。失败按阶段收尾（审查 SEC-12、API G-10）：
// - 还没绑定会话就失败：删除记录（范围登记不保留，X-03）；
// - 已经绑定、Host 明确回了失败（第一条消息没发出去）：保留 starting 和会话 ID，重试时带 reuseSessionId 复用那个空白会话；
// - 已经绑定、之后超时或连接断开（结果不明）：改为 unknown，提示「材料可能已经发出，请在 dsh 中查看」。
// 小程序启动时：没有会话 ID、超过 10 分钟的 starting 记录删除；有会话 ID 的 starting 记录改为 unknown。
//
// bindSession 只接受「这个进程正在为它等 coach.start」的对话，状态 starting、还没绑定或绑定的就是同一个会话；
// 「同一条连接」由 socket 服务和 host-hub 先核对（ipc-server.ts、host-hub.ts 的 bindSessionAllowed）。
// 未附加范围的 dsh 会话第一次提交建议时建一条 unscoped 记录（D37），给建议和确认后的记录一个可显示、可删除的来源。
// 日志只记阶段和错误码，不记材料、开场问题和会话里的任何内容。

import { DaybookError } from '../../../shared/errors.ts'
import { idKind } from '../../../shared/ids.ts'
import type { OpenDshResult } from '../../../shared/app-api.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { isAgentSessionId } from '../../../shared/mcp.ts'
import { buildCoachFirstMessage } from '../../../shared/prompts/coach.ts'
import { RPC_ERROR, type AppToHostRequests } from '../../../shared/protocol.ts'
import { RpcError } from '../../../shared/rpc.ts'
import type { ConversationDetail, ConversationMode, ConversationSummary, Id, MaterialRef, MaterialRequest, ModelInfo } from '../../../shared/types.ts'
import { v } from '../../../shared/validate.ts'
import { toSnapshot } from '../../../shared/materials.ts'
import { newId } from '../store/ids.ts'
import { conversationOfSession, loadConversation, MATERIAL_TYPES, returnedIds, scopeJson, type ConversationRecord } from './ai/records.ts'
import { write, type DomainContext } from './context.ts'
import { conversationSummaries, entryViews } from './loaders.ts'
import { MATERIAL_REQUEST_CHECK, sourceStatuses, type MaterialService } from './materials.ts'
import { dropNul, ensure, ensureEmpty, idOf } from './params.ts'
import type { ProposalService } from './proposals.ts'
import { exec, int, one } from './sql.ts'

/** 没绑定会话的 starting 记录超过这么久，启动时视为没开成的残留，删掉（10.3 第 7 步）。 */
export const STALE_START_MS = 10 * 60_000
/** 开场问题的上限（字符）。问题原样发出（用户本人的输入，不转义，10.2）。 */
export const MAX_QUESTION_CHARS = 4_000

/** dsh 的会话 ID（如 session-<uuid>）：只有字母、数字和 . _ : -（同 Host 的 coach/start.ts）。 */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/

export type CoachStartParams = AppToHostRequests['coach.start']['params']

export interface CoachStarted {
  sessionId: string
  model: ModelInfo | null
  hostId: string
  profile: string
}

/** 开对话要用的 Host 能力（host-hub.ts 的 HostHub 提供；单测用替身）。 */
export interface CoachPort {
  /** 发送目标不可用时抛 daybook/host/offline 或 daybook/host/target-offline：先查，免得建出一条马上又删的记录。 */
  ensureTarget(hostId: string | undefined): void
  /** 请选定的 Host（或 hostId 指定的那个）开对话。 */
  startCoach(params: CoachStartParams, options: { hostId?: string }): Promise<CoachStarted>
}

/** 「在 dsh 里打开这段对话」要用的 Host 能力。 */
export interface DshPort {
  /** 在线的 Host 的 profile。 */
  onlineProfiles(): string[]
  /** 请这个 profile 的 Host 打开会话（dsh.open { target: 'session' }），并把它给的地址交给系统打开。 */
  openSession(sessionId: string, profile: string): Promise<OpenDshResult>
}

export interface ConversationDeps {
  ctx: DomainContext
  materials: MaterialService
  proposals: ProposalService
  /** 小程序当前的界面语言（第一条消息的固定文字、边界标记的说明）。 */
  locale: () => Locale
  coach: CoachPort
  dsh: DshPort
}

/** 发起 Host 请求的那条连接（socket 服务给的）。 */
export interface HostCaller {
  connectionId: string
  profile: string
}

export type StartParams = MaterialRequest & {
  mode: ConversationMode
  question: string
  hostId?: string
  /**
   * 重试一条已经绑定会话、第一条消息没发出去的记录（10.3 第 7 步，AppApi conversations.start 的 retryOf）：沿用记录 ID 和
   * requestId，带 reuseSessionId 复用那个空白会话。界面在对话记录页「重试」、面板里再试时用它；没绑定会话的记录照旧新开一条。
   */
  retryOf?: Id
}

const MODEL_INFO = v.object({
  provider: v.string({ max: 200 }),
  model: v.string({ max: 200 }),
  name: v.string({ max: 200 }),
}, { exact: false })

// 材料请求的字段由 materials.build 校验，这里只查开对话自己的字段
const START_CHECK = v.object({
  scope: v.any(),
  exclusions: v.any(),
  excludeTypes: v.any(),
  truncate: v.any(),
  mode: v.literal('materials', 'scope-only'),
  question: v.string({ max: MAX_QUESTION_CHARS }),
  hostId: v.optional(v.string({ min: 1, max: 200 })),
  retryOf: v.optional(idOf('conversation')),
})
const BIND_CHECK = v.object({
  conversationId: idOf('conversation'),
  sessionId: v.string({ pattern: SESSION_ID_PATTERN }),
  hostProfile: v.string({ max: 200 }),
  model: v.nullable(MODEL_INFO),
})
const ID_CHECK = v.object({ id: idOf('conversation') })
const REMOVE_CHECK = v.object({ id: idOf('conversation'), rejectPending: v.boolean() })
const SHARING_CHECK = v.object({ id: idOf('conversation'), sharing: v.boolean(), includeNewMaterial: v.optional(v.boolean()) })

/**
 * 开对话的结果是否不明：Host 没有明确回答（超时、连接断开、回答的格式不对）。这时 Host 可能已经把第一条消息发出去了。
 * Host 明确回了业务错误（例如 daybook/coach/prompt-failed）才算「确定没发出去」。
 */
function outcomeUnknown(error: unknown): boolean {
  if (error instanceof RpcError) {
    if (error.rpcCode !== RPC_ERROR.business) return true
    return error.info.code === 'daybook/channel/closed' || error.info.code === 'daybook/channel/timeout'
  }
  if (error instanceof DaybookError) return error.code === 'daybook/conversation/unknown-result' || error.code.startsWith('daybook/channel/')
  return true
}

function errorCodeOf(error: unknown): string {
  if (error instanceof RpcError) return error.info.code
  if (error instanceof DaybookError) return error.code
  return 'daybook/internal'
}

export function conversationService(deps: ConversationDeps) {
  const { ctx, materials, proposals } = deps
  const { db } = ctx
  /** 正在等 coach.start 回复的对话（bindSession 只接受它们；绑定后、回复前的工具调用也按已附加处理）。 */
  const inFlight = new Set<Id>()

  function load(id: Id): ConversationRecord {
    const record = loadConversation(db, id)
    if (record === null) throw new DaybookError('daybook/not-found', 'conversation')
    return record
  }

  function summary(id: Id): ConversationSummary {
    const found = conversationSummaries(db, 'c.id = ?', [id])[0]
    if (found === undefined) throw new DaybookError('daybook/not-found', 'conversation')
    return found
  }

  // ───────────── 开对话 ─────────────

  async function start(params: StartParams): Promise<{ conversationId: Id; sessionId: string }> {
    ensure(START_CHECK, params)
    const { scope: requestedScope, exclusions, excludeTypes, truncate } = params
    const request: MaterialRequest = { scope: requestedScope, exclusions, excludeTypes, truncate }
    ensure(MATERIAL_REQUEST_CHECK, request)
    // 「和教练聊」只在任务页、项目页（10.1），每条对话记录都有任务或项目归属
    if (request.scope.kind !== 'task' && request.scope.kind !== 'project') throw new DaybookError('daybook/scope/invalid')
    deps.coach.ensureTarget(params.hostId)
    // 发送时按当前数据重新收集，排除项按 ID 保留（X-01 边界），超限状态以这次的结果为准
    const built = materials.build(request)
    if (built.result.baseOverBudget) throw new DaybookError('daybook/scope/base-over-budget')
    if (built.result.overBudget && !request.truncate) throw new DaybookError('daybook/scope/over-budget')
    const mode = params.mode
    const question = dropNul(params.question)
    const snapshot = toSnapshot(built.result.package)
    const scope = built.scope
    const now = ctx.now()
    const { id, reuseSessionId } = write(ctx, ['conversations'], (): { id: Id; reuseSessionId: string | null } => {
      materials.rememberExclusions(built.key, built.toRemember)
      const columns = [
        mode, scopeJson(scope, built.excludeTypes), built.key, JSON.stringify(snapshot),
        scope.kind === 'project' ? scope.projectId : null, scope.kind === 'task' ? scope.taskId : null, question,
      ] as const
      if (params.retryOf !== undefined) {
        const record = load(params.retryOf)
        if (record.status !== 'starting' || record.dshSessionId === null || record.mode === 'unscoped' || inFlight.has(record.id)) {
          throw new DaybookError('daybook/invalid-params', 'retryOf')
        }
        if (record.scopeKey !== built.key) throw new DaybookError('daybook/invalid-params', 'scope')
        exec(db, `UPDATE conversations SET mode = ?, scope_json = ?, scope_key = ?, snapshot_json = ?, project_id = ?, task_id = ?,
          opening_question = ?, updated_at = ? WHERE id = ?`, ...columns, now, record.id)
        return { id: record.id, reuseSessionId: record.dshSessionId }
      }
      const created = newId('conversation')
      exec(db, `INSERT INTO conversations (id, status, mode, scope_json, scope_key, snapshot_json, sharing, include_new, project_id, task_id,
        opening_question, dsh_session_id, host_profile, model_json, started_at, created_at, updated_at)
        VALUES (?, 'starting', ?, ?, ?, ?, 1, 0, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`, created, ...columns, now, now, now)
      return { id: created, reuseSessionId: null }
    })
    const firstMessage = buildCoachFirstMessage({ mode, question, locale: deps.locale(), payload: built.result.payload })
    const startParams: CoachStartParams = {
      conversationId: id,
      firstMessage,
      requestId: `daybook-${id}`,
      clientTimeZone: ctx.tz(),
      ...(reuseSessionId === null ? {} : { reuseSessionId }),
    }
    inFlight.add(id)
    let started: CoachStarted
    try {
      started = await deps.coach.startCoach(startParams, params.hostId === undefined ? {} : { hostId: params.hostId })
    } catch (error) {
      inFlight.delete(id)
      throw settleFailure(id, error)
    }
    inFlight.delete(id)
    return settleSuccess(id, started)
  }

  /** 开对话失败后按阶段收尾（10.3 第 7 步），返回要交给界面的错误。 */
  function settleFailure(id: Id, error: unknown): unknown {
    try {
      return write(ctx, ['conversations'], () => {
        const record = loadConversation(db, id)
        if (record === null) return error
        const now = ctx.now()
        if (record.dshSessionId === null) {
          // 还没绑定会话：Host 没发出任何东西，记录不保留
          exec(db, 'DELETE FROM conversations WHERE id = ?', id)
          ctx.log.info('conversation: start failed before binding', { code: errorCodeOf(error) })
          return error
        }
        if (outcomeUnknown(error)) {
          exec(db, "UPDATE conversations SET status = 'unknown', updated_at = ? WHERE id = ?", now, id)
          ctx.log.info('conversation: start result unknown', { code: errorCodeOf(error) })
          return new DaybookError('daybook/conversation/unknown-result')
        }
        // 绑定之后 Host 明确失败（第一条消息没发出去）：保留 starting 和会话 ID，等用户重试或放弃
        exec(db, 'UPDATE conversations SET updated_at = ? WHERE id = ?', now, id)
        ctx.log.info('conversation: first message failed', { code: errorCodeOf(error) })
        return error
      })
    } catch (dbError) {
      ctx.log.warn('conversation: settle failed', { code: errorCodeOf(dbError) })
      return error
    }
  }

  function settleSuccess(id: Id, started: CoachStarted): { conversationId: Id; sessionId: string } {
    const outcome = write(ctx, ['conversations'], (): 'started' | 'mismatch' | 'gone' => {
      const record = loadConversation(db, id)
      // 等回复期间用户删掉了这条记录：会话照常在 dsh 里，这里不再记（之后那个会话里的工具按未附加范围处理）
      if (record === null) return 'gone'
      const now = ctx.now()
      const owner = conversationOfSession(db, started.sessionId)
      const boundElsewhere = owner !== null && owner.id !== id
      if (record.dshSessionId !== started.sessionId && (record.dshSessionId !== null || boundElsewhere)) {
        // Host 报告的会话和绑定的不是同一个：不能把它当作附加了这个范围的对话。
        // 在事务里只改状态、不抛异常：抛出会把这次更新一起回滚
        exec(db, "UPDATE conversations SET status = 'unknown', updated_at = ? WHERE id = ?", now, id)
        ctx.log.warn('conversation: session mismatch')
        return 'mismatch'
      }
      const model = started.model === null ? null : JSON.stringify(started.model)
      exec(db, `UPDATE conversations SET status = 'active', dsh_session_id = ?, host_profile = COALESCE(host_profile, ?),
        model_json = COALESCE(?, model_json), updated_at = ? WHERE id = ?`, started.sessionId, started.profile, model, now, id)
      ctx.log.info('conversation: started')
      return 'started'
    })
    if (outcome === 'mismatch') throw new DaybookError('daybook/conversation/unknown-result')
    return { conversationId: id, sessionId: started.sessionId }
  }

  /**
   * Host 建好会话后、发第一条消息之前请小程序绑定（10.3 第 6 步）。连接的核对已经在 socket 服务里做过；
   * 这里核对对话正在开（这个进程在等它的 coach.start）、状态 starting、还没绑定或绑定的就是这个会话（审查 SEC-12）。
   */
  function bindSession(
    params: { conversationId: Id; sessionId: string; hostProfile: string; model: ModelInfo | null },
    _caller: HostCaller,
  ): Record<string, never> {
    ensure(BIND_CHECK, params)
    if (!inFlight.has(params.conversationId)) throw new DaybookError('daybook/invalid-params', 'conversation is not starting')
    return write(ctx, ['conversations'], () => {
      const record = load(params.conversationId)
      if (record.status !== 'starting') throw new DaybookError('daybook/invalid-params', 'conversation is not starting')
      if (record.dshSessionId !== null && record.dshSessionId !== params.sessionId) {
        throw new DaybookError('daybook/invalid-params', 'conversation is bound to another session')
      }
      const owner = conversationOfSession(db, params.sessionId)
      if (owner !== null && owner.id !== record.id) throw new DaybookError('daybook/invalid-params', 'session is bound to another conversation')
      const info = params.model
      const model = info === null ? null : JSON.stringify({ provider: info.provider, model: info.model, name: info.name })
      exec(db, 'UPDATE conversations SET dsh_session_id = ?, host_profile = ?, model_json = ?, updated_at = ? WHERE id = ?',
        params.sessionId, params.hostProfile, model, ctx.now(), record.id)
      ctx.log.info('conversation: session bound')
      return {}
    })
  }

  /** 启动时的收尾（10.3 第 7 步最后一条）：这时不可能有在途的开对话请求。 */
  function cleanupOnStartup(): { removed: number; unknown: number } {
    const cutoff = ctx.now() - STALE_START_MS
    const stale = int(one(db, `SELECT COUNT(*) AS n FROM conversations WHERE status = 'starting'
      AND (dsh_session_id IS NOT NULL OR started_at < ?)`, cutoff) ?? { n: 0 }, 'n')
    if (stale === 0) return { removed: 0, unknown: 0 }
    return write(ctx, ['conversations'], () => {
      const removed = exec(db, "DELETE FROM conversations WHERE status = 'starting' AND dsh_session_id IS NULL AND started_at < ?", cutoff)
      const unknown = exec(db, "UPDATE conversations SET status = 'unknown', updated_at = ? WHERE status = 'starting' AND dsh_session_id IS NOT NULL",
        ctx.now())
      ctx.log.info('conversation: startup cleanup', { removed: removed.changes, unknown: unknown.changes })
      return { removed: removed.changes, unknown: unknown.changes }
    })
  }

  // ───────────── 查看与管理 ─────────────

  /** 全部对话记录，新的在前（任务页、项目页的时间线另有按归属的查询，见 timeline.ts）。 */
  function list(): ConversationSummary[] {
    return conversationSummaries(db, '1 = 1', [])
  }

  /**
   * 来源任务已删除、又不属于任何项目的对话（审查 #39）：任务没有项目时删掉它，对话就不在任何项目时间线上，
   * 任务页也没了，收件箱页列出它们，用户能打开、另行删除。有项目的任务删除时，tasks.remove 把项目补进对话的 project_id。
   */
  function orphaned(params?: Record<string, never>): ConversationSummary[] {
    ensureEmpty(params)
    return conversationSummaries(db, 'c.project_id IS NULL AND c.task_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = c.task_id)', [])
  }

  /**
   * 对话页列出的来源（AT-19）：快照里发送的条目的现状，加上工具返回过、现在已经删除的对象。工具读到的不在快照里，
   * 不列出来的话，模型读过的记录删掉之后这段对话上看不出来，而删除确认框是按「读过」算引用的（entries.ts 的 countReferences）。
   * 还在的不多列：它们不是开对话时的材料。类型按 ID 前缀认，导出文件恢复来的 ID 可能认不出，跳过。updatedAt 只是占位，已删除的来源用不到。
   */
  function sourcesOf(record: ConversationRecord): ConversationDetail['sources'] {
    const items = record.snapshot?.items ?? []
    const sent = new Set(items.map(ref => ref.id))
    const returned: MaterialRef[] = []
    for (const id of [...returnedIds(db, record.id)].sort()) {
      const kind = idKind(id)
      const type = MATERIAL_TYPES.find(candidate => candidate === kind)
      if (type !== undefined && !sent.has(id)) returned.push({ type, id, updatedAt: 0 })
    }
    return [...sourceStatuses(db, items), ...sourceStatuses(db, returned).filter(source => source.status === 'deleted')]
  }

  /** 对话记录页（X-06）：快照里每条来源现在的状态（AT-19）、工具读过但已删除的来源、产生的建议、保存的记录。对话正文由 dsh 保存，这里没有。 */
  function get(params: { id: Id }): ConversationDetail {
    ensure(ID_CHECK, params)
    const record = load(params.id)
    return {
      summary: summary(record.id),
      openingQuestion: record.openingQuestion,
      snapshot: record.snapshot,
      sources: sourcesOf(record),
      proposals: proposals.listForOrigin('conversation', record.id),
      savedEntries: entryViews(db, "e.source_kind = 'ai_conversation' AND e.source_ref = ?", [record.id]),
    }
  }

  /**
   * 删除对话记录（X-06）：只删小程序这边的记录和快照（工具返回过的 ID 随之删除），dsh 的会话不动；
   * 它产生的建议留着并照提交时的来源校验判定，可以同时拒绝待确认的（需求覆盖审查 14）。之后那个会话里的工具按未附加范围处理。
   */
  function remove(params: { id: Id; rejectPending: boolean }): Record<string, never> {
    ensure(REMOVE_CHECK, params)
    return write(ctx, ['conversations', 'entries'], (also) => {
      const record = load(params.id)
      if (params.rejectPending && proposals.rejectPendingOf('conversation', record.id) > 0) also('proposals')
      exec(db, 'DELETE FROM conversations WHERE id = ?', record.id)
      return {}
    })
  }

  /** 停止 / 恢复共享范围，以及是否允许读取对话开始后新增的材料（审查 SEC-08）。 */
  function setSharing(params: { id: Id; sharing: boolean; includeNewMaterial?: boolean }): ConversationSummary {
    ensure(SHARING_CHECK, params)
    return write(ctx, ['conversations'], () => {
      const record = load(params.id)
      const includeNew = params.includeNewMaterial ?? record.includeNew
      exec(db, 'UPDATE conversations SET sharing = ?, include_new = ?, updated_at = ? WHERE id = ?',
        params.sharing ? 1 : 0, includeNew ? 1 : 0, ctx.now(), record.id)
      return summary(record.id)
    })
  }

  /**
   * 「在 dsh 里打开这段对话」（A-07、需求覆盖审查 18）：发给对话记录里的 profile 对应的 Host；它不在线时不发给别的 profile，
   * 返回「属于 profile X」的说明键，界面写出 profile、会话 ID 和开始时间供用户自己找。
   */
  async function openInDsh(params: { id: Id }): Promise<OpenDshResult> {
    ensure(ID_CHECK, params)
    const record = load(params.id)
    if (record.dshSessionId === null) return { opened: false, navigated: false }
    // 外部 Agent（MCP）的对话记录不是 dsh 会话（V0.1.4 design-spec 4.3）：mcp:<agent>:<日期> 交给 dsh 只会打开一个不存在的会话
    if (isAgentSessionId(record.dshSessionId)) throw new DaybookError('daybook/invalid-params', 'id')
    const online = deps.dsh.onlineProfiles()
    if (online.length === 0) return { opened: false, navigated: false, message: 'daybook/host/offline' }
    if (record.hostProfile === null || !online.includes(record.hostProfile)) {
      return { opened: false, navigated: false, message: 'daybook/host/target-offline' }
    }
    return await deps.dsh.openSession(record.dshSessionId, record.hostProfile)
  }

  // ───────────── 给工具用的 ─────────────

  /**
   * 会话 ID 链上第一个绑定了对话记录的会话（10.4「范围解析」）。链为空、都没有绑定时返回 null。
   */
  function resolveChain(chain: readonly string[]): ConversationRecord | null {
    for (const sessionId of chain) {
      const record = conversationOfSession(db, sessionId)
      if (record !== null) return record
    }
    return null
  }

  /**
   * 对话记录是否按「已附加范围」对待：有范围和快照、共享中、状态 active。绑定之后、Host 回复之前（第一条消息可能已经发出，
   * Agent 第一步就会调用 daybook_scope）这个进程还在等它的 coach.start 时也算，这正是先绑定再发消息的目的（10.3 第 6 步）。
   * unscoped、停止共享、unknown、没开成的 starting 一律按未附加范围处理。
   */
  function isAttached(record: ConversationRecord): boolean {
    if (record.mode === 'unscoped' || record.scope === null || record.snapshot === null || !record.sharing) return false
    return record.status === 'active' || (record.status === 'starting' && record.dshSessionId !== null && inFlight.has(record.id))
  }

  /** 未附加范围的会话第一次提交建议时建的记录（D37）。在调用方的事务里。 */
  function createUnscoped(sessionId: string, profile: string): ConversationRecord {
    const id = newId('conversation')
    const now = ctx.now()
    exec(db, `INSERT INTO conversations (id, status, mode, scope_json, scope_key, snapshot_json, sharing, include_new, project_id, task_id,
      opening_question, dsh_session_id, host_profile, model_json, started_at, created_at, updated_at)
      VALUES (?, 'active', 'unscoped', NULL, NULL, NULL, 1, 0, NULL, NULL, '', ?, ?, NULL, ?, ?, ?)`, id, sessionId, profile, now, now, now)
    ctx.log.info('conversation: unscoped record created')
    return load(id)
  }

  return {
    start,
    bindSession,
    cleanupOnStartup,
    list,
    orphaned,
    get,
    remove,
    setSharing,
    openInDsh,
    resolveChain,
    isAttached,
    createUnscoped,
  }
}

export type ConversationService = ReturnType<typeof conversationService>
