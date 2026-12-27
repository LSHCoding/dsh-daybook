// MCP 工具的类型与共用小工具（V0.1.4 design-spec 3.1）。tools.ts 汇总三个 tools-*.ts，三个文件又要用这里的类型和常量：
// 放在 tools.ts 里会形成循环引用（常量在模块顶层求值时拿到未初始化的绑定），所以单独放一个文件，tools.ts 重新导出类型。
// 只放类型、固定的 annotations、参数校验和列表截断；各工具的字段投影写在各自的文件里。

import type { Locale } from '../../../shared/i18n/index.ts'
import { DaybookError } from '../../../shared/errors.ts'
import { BUILTIN_AGENT, type McpAgent, type McpCaller } from '../../../shared/mcp.ts'
import type { McpPrefs } from '../../../shared/types.ts'
import { validate, type Check } from '../../../shared/validate.ts'
import type { AiDomain } from '../domain/ai/index.ts'
import type { BlockService } from '../domain/blocks.ts'
import type { EntryService } from '../domain/entries.ts'
import type { GenerationJobs } from '../domain/gen-jobs.ts'
import type { GenDomain } from '../domain/gen/index.ts'
import type { ProjectService } from '../domain/projects.ts'
import type { SearchService } from '../domain/search.ts'
import type { SessionService } from '../domain/sessions.ts'
import type { TalkPreviewResult } from '../domain/talks/ports.ts'
import type { TaskService } from '../domain/tasks.ts'
import type { AgentGenPort } from './agent-gen.ts'

/** 基础 = 「标题与日程」档就能用；full = 只在「全部内容」档可用。 */
export type McpTier = 'basic' | 'full'

export interface McpToolAnnotations {
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

/** 读工具（design-spec 3.1）。 */
export const READ_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
}

/** 写工具和复盘、规划工具：不删除任何东西，所以 destructiveHint 为 false；每次调用都会产生新的建议，所以不是幂等的。 */
export const WRITE_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
}

/**
 * 会就地改写用户已有数据的写工具（改任务、改状态、挪时间块）：MCP 规范里 destructiveHint 为 false 表示只做追加更新，
 * 这三个在「直接生效」下会覆盖标题、截止、状态、时间。客户端按注解决定要不要先问用户，所以静态声明 true。
 * 不随写入方式动态变：客户端会缓存 tools/list，切换之后还得发 list_changed。创建类工具保持 WRITE_ANNOTATIONS。
 */
export const OVERWRITE_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false,
}

export interface McpInputSchema {
  type: 'object'
  properties: Record<string, unknown>
  required?: string[]
  additionalProperties: false
}

/** 工具能用的领域服务：只含读方法。写入一律经 ai().tools 的建议路径，tasks.remove、data.clear 这类方法在编译期就拿不到。 */
export interface McpServices {
  projects: Pick<ProjectService, 'list' | 'routineDefault'>
  tasks: Pick<TaskService, 'list' | 'forProjectView' | 'detail'>
  blocks: Pick<BlockService, 'range' | 'find'>
  sessions: Pick<SessionService, 'range' | 'current'>
  entries: Pick<EntryService, 'inbox' | 'listForProject' | 'listForTask'>
  search: Pick<SearchService, 'query'>
}

/** 一次工具调用的环境，由 mcp-wiring.ts 在每次调用时现建（数据库不可用时建不出来，调用返回 daybook/db/unavailable）。 */
export interface McpToolContext {
  /** 调用方：外部 Agent 的标识（URL 路径最后一段），或者内置 Agent。 */
  agent: McpCaller
  /** 显示名（按界面语言）。 */
  agentName: string
  locale: Locale
  /** 调用时的 MCP 偏好（可见范围、写入方式）。 */
  prefs: McpPrefs
  now: () => number
  tz: () => string
  services: McpServices
  /** 建议、对话记录的领域服务（I3 的 proposeFromAgent 在 ai().tools 上）。 */
  ai: () => AiDomain
  /** 复盘、规划的领域服务和生成任务表（I4）。 */
  gen: () => GenDomain
  jobs: GenerationJobs
  agentGen: AgentGenPort
  /** daybook_preview：内置 Agent 的进那段对话的预览，外部 Agent 的只核对、不留状态。 */
  preview: (args: Record<string, unknown>) => TalkPreviewResult
}

/** 写入、复盘规划只给外部 Agent：这些工具本来就不列给内置 Agent，这里再挡一道（红线 3：它只能交预览）。 */
export function externalAgent(ctx: Pick<McpToolContext, 'agent'>): McpAgent {
  if (ctx.agent === BUILTIN_AGENT) throw new DaybookError('daybook/internal')
  return ctx.agent
}

export interface McpTool {
  /** `daybook_` 前缀加下划线。 */
  name: string
  /** 控制在 600 字符内。 */
  description: string
  inputSchema: McpInputSchema
  annotations: McpToolAnnotations
  _meta?: Record<string, unknown>
  tier: McpTier
  /**
   * 包装 <daybook_result> 时用的说明（按语言）；不给用材料的通用说明。复盘、规划的 start 结果里同时有用户数据（materials）
   * 和 daybook 要 Agent 照着做的输出格式（instructions、next），通用说明会让严格的模型把后者也当数据忽略。
   */
  resultNote?: Record<Locale, string>
  /**
   * 返回的值由 tools.ts 序列化成 JSON、包进 <daybook_result>；业务失败直接抛 DaybookError（tools.ts 转成 isError）。
   * 参数不合格抛 daybook/invalid-params，detail 是一句不带用户内容、模型能照着改的英文。
   */
  call: (args: Record<string, unknown>, ctx: McpToolContext) => unknown
}

export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: true
}

/** 列表最多返回的条数（design-spec 3.1）；多了带 truncated: true 和提示。 */
export const MCP_LIST_LIMIT = 200

export function capList<T>(items: readonly T[], limit: number = MCP_LIST_LIMIT): { items: T[]; truncated: boolean } {
  return { items: items.slice(0, limit), truncated: items.length > limit }
}

/**
 * 校验工具参数。出错时抛 daybook/invalid-params，detail 只有出错的参数路径（不带取值）。
 * args 不是对象时按空参数处理由 protocol.ts 保证（tools/call 的 arguments 缺省为 {}）。
 */
export function parseArgs(check: Check, args: Record<string, unknown>): void {
  const bad = validate(check, args)
  if (bad !== null) throw new DaybookError('daybook/invalid-params', `Invalid argument "${bad}": see the tool's inputSchema for the expected type and range.`)
}

/** 参数不合格：一句模型能照着改的英文，不带任何取值（和 ai-tools.ts 的 invalid() 同一个约定）。 */
export function invalid(sentence: string): DaybookError {
  return new DaybookError('daybook/invalid-params', sentence)
}
