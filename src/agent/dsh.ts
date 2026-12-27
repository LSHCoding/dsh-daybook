// 内置 Agent（V0.1.9 design-spec 3）用到的 dsh 接口，按 dsh 0.3.0-rc.1 的类型声明只写用到的部分。
// 这些服务都是可选的，调用时现取（ctx.get）；返回值里要紧的字段由使用处再核对一遍，不当成可信的。

import type { Context } from '@deepseek-ai/cordis'
import type { GenModelSelection } from '../llm/types.ts'

/** cordis.patch.yml 里登记的预设的 ID。认「是不是 daybook 的会话」只看它。 */
export const PRESET_ID = 'daybook'
/** 给模型的工具名是 mcp__<serverName>__<原名>（dsh-mcp-client）。 */
export const MCP_SERVER_NAME = 'daybook'
export const TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`

/** dsh-session lib/types/session.d.ts 的 Session。 */
export interface SessionLike {
  readonly header?: { readonly cwd?: string }
  readEvents(): Promise<readonly unknown[]>
}

/** dsh-agent lib/types/runtime-types.d.ts 的 Agent。 */
export interface AgentLike {
  readonly id: string
  readonly ctx: Context
  readonly session: SessionLike
  readonly model: { select(selection: GenModelSelection): void }
  /** 中止正在跑的一轮，并清掉还在排队的话；空闲时什么也不做。 */
  cancel(cause: { kind: 'user' }): void
}

/** dsh-agent lib/types/index.d.ts 的 AgentRegistry（服务名 agents）。 */
export interface AgentsLike {
  get(sessionId: string): AgentLike | undefined
  list(): readonly AgentLike[]
}

/** dsh-agent-preset-registry lib/types/index.d.ts 的 AgentPresetRegistry（服务名 agentPresets）。 */
export interface AgentPresetsLike {
  composedPreset(ctx: Context): string | undefined
  presetForSession(session: SessionLike): string | null
  list(): Promise<ReadonlyArray<{ readonly id: string; readonly broken?: string }>>
}

/** dsh-api-session-controller lib/types/index.d.ts 的 SessionController（服务名 sessionController）。 */
export interface ChatControllerLike {
  create(request: { workspaceId: string; agentPreset: string }): Promise<unknown>
  rename(request: { sessionId: string; title: string }): Promise<unknown>
  /** 会话在内存里就返回它的 Agent，否则先恢复；不会抛出，找不到时是 { error }（code 为 session/not-found）。 */
  resolveAgent(sessionId: string): Promise<{ agent: AgentLike } | { error: unknown }>
  prompt(
    request: { requestId: string; sessionId: string; mode: 'queue'; content: ReadonlyArray<{ type: 'text'; text: string }>; clientTimeZone: string },
    signal: AbortSignal,
  ): Promise<unknown>
  follow(
    request: { address: { kind: 'session'; sessionId: string }; assistantStream: true; maxMessages: number },
    signal: AbortSignal,
  ): AsyncIterable<unknown>
}

/** dsh-workspace lib/types/index.d.ts 的 WorkspaceRegistry（服务名 workspaceRegistry）。 */
export interface WorkspacesLike {
  /** 按文件夹认：重复建返回同一个。 */
  create(path: string, title: string): Promise<{ readonly id: string }>
  /** 没归档的不会写盘。 */
  unarchiveSession(sessionId: string): Promise<void>
}

/** dsh-tools lib/types/index.d.ts 的 ToolsService（服务名 tools）。 */
export interface AgentToolsLike {
  getAll(agent: AgentLike): ReadonlyArray<{ readonly name: string }>
  restrict(filter: { allow: string[] }): () => void
}

/** dsh-system-prompt lib/types/index.d.ts 的 SystemPrompt（服务名 systemPrompt）。 */
export interface SystemPromptLike {
  suppressRuntimeContext(): () => void
  section(section: { name: string; order: number; complete: boolean; interpolate: boolean; text: () => string }): () => void
}

/** dsh-session lib/types/index.d.ts 的 SessionStore（服务名 sessions）。 */
export interface SessionsLike {
  get(sessionId: string): SessionLike | undefined
}

/** dsh-session-log-deepseek lib/types/index.d.ts 的 SessionLogDeepSeekService（服务名 sessionLogDeepSeek）。 */
export interface SessionLogLike {
  registerExclusion(exclude: (request: { sessionId: string }) => boolean): () => Promise<void>
}

export interface DshServices {
  sessionController: ChatControllerLike
  workspaceRegistry: WorkspacesLike
  agents: AgentsLike
  agentPresets: AgentPresetsLike
  sessions: SessionsLike
  sessionLogDeepSeek: SessionLogLike
  systemPrompt: SystemPromptLike
  tools: AgentToolsLike
  /** cordis-plugin-loader lib/types/config/tree.d.ts：等插件树加载完。 */
  loader: { await?: () => Promise<void> }
}

/** 按名字取可选服务。cordis 的 ctx.get 对没有类型声明的服务返回 any，这里统一收窄成上面用到的部分。 */
export function serviceOf<K extends keyof DshServices>(ctx: Context, name: K): DshServices[K] | undefined {
  return (ctx.get as (name: string) => unknown)(name) as DshServices[K] | undefined
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 能进日志、能当 detail 的简短标识。 */
const SAFE_TAG = /^[\w./:-]{1,80}$/

/**
 * 异常的简短标识：dsh RemoteError 的 code、Node 的 errno，没有就沿着 cause 往里找，最后是异常类名。
 * 不取 message：dsh 和 MCP 的错误信息里可能带请求内容、地址。
 */
export function errorTag(error: unknown): string {
  let current: unknown = error
  for (let depth = 0; depth < 5 && isRecord(current); depth++) {
    if (typeof current.code === 'string' && SAFE_TAG.test(current.code)) return current.code
    current = current.cause
  }
  return error instanceof Error && SAFE_TAG.test(error.name) ? error.name : 'unknown'
}
