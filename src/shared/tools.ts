// 给 dsh Agent 的 daybook_* 工具：参数与结果的形状（design-spec 10.4）。
// Host 的工具体只把 { sessionId, sessionChain, callId, args } 转给小程序，范围判定、查询、建议写入全在小程序里做。
// 小程序对 tool.* 请求抛 DaybookError('daybook/invalid-params') 时，detail 写成一句模型看得懂、不带任何用户内容的话
// （例如「limit 必须在 1 到 100 之间」）：Host 会把 detail 的第一行原样交给模型，但不写进日志。

import type { Id, LocalDate, LocalDateTime, MaterialItem, MaterialType, ProgramStats } from './types.ts'

export const TOOL_NAMES = ['daybook_scope', 'daybook_materials', 'daybook_search', 'daybook_stats', 'daybook_propose'] as const
export type ToolName = typeof TOOL_NAMES[number]

/**
 * Host 转给小程序的一次工具调用。sessionId 取自 dsh 的 exec.agent.id，模型无法伪造；没有 Agent 时为 null。
 * sessionChain：sessionId 之后依次是沿会话头 parentSession 往上的祖先会话（最多 5 层），
 * 子代理会话据此找到用户的那段对话（design-spec 10.4）。没有 Agent 时为空数组。
 */
export interface ToolCall<A> {
  sessionId: string | null
  sessionChain: string[]
  callId: string
  args: A
}

/** 沿 parentSession 往上找祖先会话的最大层数。 */
export const MAX_SESSION_CHAIN = 6

// ───────────── daybook_scope ─────────────

export type ScopeToolArgs = Record<string, never>

export interface ScopeCounts {
  projects: number
  tasks: number
  blocks: number
  sessions: number
  entries: number
  entriesUser: number
  entriesAi: number
  entriesInsight: number
}

export type ScopeToolResult =
  | {
    attached: true
    conversationId: Id
    scopeKind: 'task' | 'project' | 'range' | 'project-range'
    scopeLabel: string
    projectTitle?: string
    taskTitle?: string
    range?: { from: LocalDate; to: LocalDate }
    counts: ScopeCounts
    excludedCount: number
    truncatedCount: number
    mode: 'materials' | 'scope-only'
    note: string
  }
  | {
    attached: false
    note: string
    /** 全部未归档项目与任务的标题和 ID（Q7、U-26），不含正文、说明、记录；会话绑定过的对话排除的对象不在其中（D19）。 */
    projects: Array<{ id: Id; title: string }>
    tasks: Array<{ id: Id; title: string; projectId?: Id }>
  }

// ───────────── daybook_materials ─────────────

export interface MaterialsToolArgs {
  type?: 'all' | MaterialType
  taskId?: Id
  from?: LocalDate
  to?: LocalDate
  cursor?: string
  limit?: number
}

export interface MaterialsToolResult {
  attached: boolean
  items: MaterialItem[]
  /** 空串表示没有更多。 */
  nextCursor: string
  note: string
}

// ───────────── daybook_search ─────────────

export interface SearchToolArgs {
  query: string
  limit?: number
}

export interface SearchToolResult {
  attached: boolean
  hits: Array<{ type: 'entry' | 'task' | 'project'; id: Id; snippet: string; time: string; taskTitle?: string; projectTitle?: string }>
  note: string
}

// ───────────── daybook_stats ─────────────

export type StatsToolArgs = Record<string, never>

export interface StatsToolResult {
  attached: boolean
  stats?: ProgramStats
  note: string
}

// ───────────── daybook_propose ─────────────

/** 一条建议的输入。字段按类型取用，用不到的省略（schema 只用单一类型，D27）。 */
export interface ProposeInput {
  type: 'create_task' | 'create_time_block' | 'save_entry'
  title?: string
  description?: string
  projectId?: Id
  dueDate?: LocalDate
  estimateMinutes?: number
  /** 时间块：已有任务。 */
  taskId?: Id
  /** 时间块：同一次调用里第几条（从 0 开始）是它要用的新任务建议。 */
  taskProposalIndex?: number
  start?: LocalDateTime
  end?: LocalDateTime
  /** 保存记录：正文与归属。 */
  body?: string
  targetTaskId?: Id
  targetProjectId?: Id
  sourceIds: Id[]
  reason: string
}

export interface ProposeToolArgs {
  proposals: ProposeInput[]
}

export interface ProposeToolResult {
  results: Array<{
    index: number
    id: Id
    status: 'pending'
    sourceCheck: 'valid' | 'invalid' | 'no-scope'
    invalidSourceIds: Id[]
    problems: string[]
  }>
  message: string
}

/** 一次 daybook_propose 最多提交的建议条数。 */
export const MAX_PROPOSALS_PER_CALL = 10
/** daybook_materials、daybook_search 的分页上限。 */
export const MAX_TOOL_PAGE = 100
export const DEFAULT_TOOL_PAGE = 50
