// 外部 Agent（MCP）的共用常量与纯函数（V0.1.4 design-spec 2.1、4.3）。主进程、界面共用：不 import node:*、DOM、Electron。

/** URL 路径 `/mcp/<agent>` 最后一段允许的取值，由设置页生成的接入片段写好；它只是标签，不是身份凭证（第 7 节）。 */
export const MCP_AGENTS = ['claude-code', 'codex', 'kimi', 'workbuddy', 'other'] as const

export type McpAgent = typeof MCP_AGENTS[number]

/**
 * 内置 Agent（V0.1.9）：在小程序里对话用的 dsh 会话。它走另一个监听（随机端口、随机口令），路径是 `/mcp/dsh/<talkId>`，
 * 不在 MCP_AGENTS 里：外部接入的路径不认它。用户在「今天」确认写入的，建议的来源记成它。
 */
export const BUILTIN_AGENT = 'dsh'

/** 谁在调 MCP 工具。 */
export type McpCaller = McpAgent | typeof BUILTIN_AGENT

const AGENT_NAMES: Record<McpCaller, { zh: string; en: string }> = {
  'claude-code': { zh: 'Claude Code', en: 'Claude Code' },
  codex: { zh: 'Codex', en: 'Codex' },
  kimi: { zh: 'Kimi Code CLI', en: 'Kimi Code CLI' },
  workbuddy: { zh: 'WorkBuddy', en: 'WorkBuddy' },
  other: { zh: '其他', en: 'Other' },
  // 用户没见过「内置 Agent」这个名字，只知道自己是在「今天」说的
  [BUILTIN_AGENT]: { zh: '今天', en: 'Today' },
}

export function isMcpAgent(value: unknown): value is McpAgent {
  return typeof value === 'string' && (MCP_AGENTS as readonly string[]).includes(value)
}

/** 外部 Agent，或者内置的那个。 */
export function isMcpCaller(value: unknown): value is McpCaller {
  return isMcpAgent(value) || value === BUILTIN_AGENT
}

export function agentDisplayName(agent: McpCaller, locale: 'zh' | 'en'): string {
  return AGENT_NAMES[agent][locale]
}

/** Agent 对话记录的 dsh_session_id 前缀：`mcp:<agent>:<本地日期>`（4.3），不会和 dsh 的会话 ID 冲突。 */
const AGENT_SESSION_PREFIX = 'mcp:'

/** 是不是外部 Agent 的对话记录（不是 dsh 会话）：主进程和界面共用。 */
export function isAgentSessionId(id: string): boolean {
  return id.startsWith(AGENT_SESSION_PREFIX)
}

export function agentSessionId(agent: McpCaller, localDate: string): string {
  return `${AGENT_SESSION_PREFIX}${agent}:${localDate}`
}

/** 从 Agent 对话记录的会话 ID 取回 Agent 标识；不是 Agent 记录或标识不认识时返回 null。 */
export function agentOfSessionId(id: string): McpCaller | null {
  if (!isAgentSessionId(id)) return null
  const agent = id.split(':')[1]
  return isMcpCaller(agent) ? agent : null
}

/** 复盘、规划任务的发送目标：`agent:<agent>`。GenPort 的路由按这个前缀把任务交给外部 Agent 而不是 Host（design-spec 6.1）。 */
const AGENT_HOST_PREFIX = 'agent:'

export function agentHostId(agent: McpAgent): string {
  return `${AGENT_HOST_PREFIX}${agent}`
}

export function isAgentHostId(hostId: string | undefined): hostId is string {
  return hostId !== undefined && hostId.startsWith(AGENT_HOST_PREFIX)
}

/** 从发送目标取回 Agent 标识；不是 Agent 目标或标识不认识时返回 null。 */
export function agentOfHostId(hostId: string | undefined): McpAgent | null {
  if (!isAgentHostId(hostId)) return null
  const agent = hostId.slice(AGENT_HOST_PREFIX.length)
  return isMcpAgent(agent) ? agent : null
}
