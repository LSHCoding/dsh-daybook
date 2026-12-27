// 对话记录在界面上的状态（design-spec 10.3 第 7 步）：正在开、没开成、结果不明、正常。纯函数，总控、时间线、对话记录页共用。
// 记录上的 starting 有两种情况：请求还在路上（Host 正在建会话、发第一条消息），或者已经绑定会话、第一条消息明确没发出去
// （记录保留，等用户重试或放弃）。只有发起方知道请求还在不在路上；契约里开对话返回之前不给记录 ID（已提契约请求），
// 所以按「范围相同、记录开始时间不早于请求发出的时刻」把记录和在途的请求对上。小程序重启后，带会话 ID 的 starting
// 记录由主进程改成 unknown。

import type { Locale } from '../../../../shared/i18n/index.ts'
import { agentDisplayName, agentOfSessionId, BUILTIN_AGENT, isAgentSessionId } from '../../../../shared/mcp.ts'
import type { ConversationSummary, Scope } from '../../../../shared/types.ts'

/** 「和教练聊」的范围：只从任务页、项目页打开（design-spec 10.1）。 */
export type CoachScope = Extract<Scope, { kind: 'task' } | { kind: 'project' }>

/** 这个窗口发出、还没有返回的一次开对话请求。 */
export interface CoachStart {
  seq: number
  scope: CoachScope
  /** 发出请求的时刻：主进程收到请求后才建记录，这次请求建的记录 startedAt 不会早于它（两边读的是同一个系统时钟）。 */
  sentAt: number
  /** 按原记录重试（conversations.start 的 retryOf）：不建新记录，接着用这一条，它的 startedAt 还是第一次的。 */
  retryOf?: string
}

/**
 * 这条记录是不是这次请求建的：范围相同、开始时间不早于请求发出的时刻。早于它的（之前没开成、留下来的那条）不算，
 * 所以另开一段对话时，旧的那条照样显示「没开成」，重试、放弃照常可用。项目范围按项目对上（同一项目里同时开两段的极少见）。
 */
export function startedBy(start: CoachStart, summary: ConversationSummary): boolean {
  if (start.retryOf !== undefined) return summary.id === start.retryOf
  if (summary.startedAt < start.sentAt) return false
  return start.scope.kind === 'task' ? summary.taskId === start.scope.taskId : summary.projectId === start.scope.projectId
}

export type ConversationState = 'starting' | 'failed' | 'unknown' | 'active'

export function conversationState(summary: ConversationSummary, starts: readonly CoachStart[]): ConversationState {
  if (summary.status === 'unknown') return 'unknown'
  if (summary.status === 'starting') return starts.some(start => startedBy(start, summary)) ? 'starting' : 'failed'
  return 'active'
}

/**
 * 外部 Agent（MCP）每天一条的对话记录（V0.1.4 design-spec 4.3）：dsh_session_id 是 `mcp:<agent>:<日期>`，不是 dsh 会话，
 * 没有「在 dsh 里打开」。返回 Agent 的显示名；不是 Agent 的记录时为 null。标识不认识时（以后版本多出的 Agent）用记录上存的名字。
 */
export function agentNameOf(summary: ConversationSummary, locale: Locale): string | null {
  const id = summary.dshSessionId
  if (id === null || !isAgentSessionId(id)) return null
  const agent = agentOfSessionId(id)
  return agent === null ? (summary.hostProfile ?? 'Agent') : agentDisplayName(agent, locale)
}

/** 是不是「今天」里商量出来的那一条（内置 Agent，V0.1.9）：来处的说法和外部 Agent 不同。 */
export function isFromToday(summary: ConversationSummary): boolean {
  return summary.dshSessionId !== null && agentOfSessionId(summary.dshSessionId) === BUILTIN_AGENT
}

/** 标题里的范围名：外部 Agent 的记录没有范围快照（scopeLabel 是空串），写 Agent 名。 */
export function conversationScopeName(summary: ConversationSummary, locale: Locale): string {
  if (summary.scopeLabel !== '') return summary.scopeLabel
  return agentNameOf(summary, locale) ?? ''
}
