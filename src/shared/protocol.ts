// Host ↔ 小程序协议（design-spec 6）：本机 socket 上的 NDJSON + JSON-RPC 2.0。方法表只在这里定义；
// 改协议要同时改两端和协议测试，并提升 PROTOCOL_VERSION（AGENTS.md）。

import type { ErrorInfo } from './errors.ts'
import type {
  MaterialsToolArgs, MaterialsToolResult, ProposeToolArgs, ProposeToolResult, ScopeToolArgs, ScopeToolResult,
  SearchToolArgs, SearchToolResult, StatsToolArgs, StatsToolResult, ToolCall,
} from './tools.ts'
import type { ModelInfo, TokenUsage, UiPage } from './types.ts'

export const PROTOCOL_VERSION = 1

/** JSON-RPC 错误码：标准码之外的业务码。 */
export const RPC_ERROR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  protocolMismatch: -32001,
  timeout: -32002,
  channelClosed: -32003,
  business: -32010,
  unauthenticated: -32011,
} as const

/** 小程序写在 <dsh>/daybook/run/companion.json 的发现文件（design-spec 5.4）。 */
export interface DiscoveryFile {
  version: 1
  pid: number
  appVersion: string
  appBuild: string
  protocol: number
  endpoint: string
  dataDir: string
  startedAt: number
  heartbeatAt: number
}

/** 认证前小程序最多等多久收到合格的 hello（design-spec 6）。 */
export const HELLO_TIMEOUT_MS = 5_000
/** 发现文件的心跳间隔（design-spec 5.4）。 */
export const HEARTBEAT_INTERVAL_MS = 10_000
/** Host 发 ping 的间隔与单次超时（design-spec 5.5）。 */
export const PING_INTERVAL_MS = 10_000
export const PING_TIMEOUT_MS = 5_000

// ───────────────────────────── 参数与结果 ─────────────────────────────

export interface HelloParams {
  token: string
  protocol: number
  hostVersion: string
  hostBuild: string
  profile: string
  pid: number
  /** Host 运行在 dsh 桌面版里（ELECTRON_RUN_AS_NODE=1）。 */
  desktop: boolean
}

export interface HelloResult {
  protocol: number
  appVersion: string
  appBuild: string
  instanceId: string
  /** 小程序给这条连接分配的 ID（界面上切换 Host 用）。 */
  hostId: string
}

export interface HostState {
  materialBudget: number
  appearance: { locale: 'zh' | 'en' | null; theme: 'light' | 'dark' | 'system' }
  model: { available: boolean; name: string | null }
  pagesOnline: number
}

export type QuitReason = 'restart' | 'update' | 'runtime-delete'
export type ByeReason = 'user-quit' | QuitReason

export type GenPurpose = 'daybook-review' | 'daybook-plan'

export interface GenStartParams {
  jobId: string
  purpose: GenPurpose
  system: string
  user: string
}

export type GenEvent =
  | { jobId: string; type: 'delta'; text: string }
  | { jobId: string; type: 'done'; text: string; usage: TokenUsage | null; model: ModelInfo | null }
  | { jobId: string; type: 'error'; error: ErrorInfo }

export interface SessionScopeSummary {
  attached: boolean
  conversationId?: string
  scopeLabel?: string
  entryCount?: number
  mode?: 'materials' | 'scope-only'
}

export interface SmokeReport {
  dbVersion: number
  windows: { main: boolean; capture: boolean }
  rendererReady: { main: boolean; capture: boolean }
  tray: boolean
  /** 显示小窗请求到输入框获得焦点的耗时（毫秒）。 */
  captureShowMs: number | null
}

/** 端到端测试命令（只在 --daybook-mode=e2e 时注册，design-spec 13）。 */
export interface AppE2eCommand {
  action: string
  params?: unknown
}

export interface AppE2eResult {
  ok: boolean
  data?: unknown
  error?: ErrorInfo
}

type Empty = Record<string, never>

// ───────────────────────────── 方法表 ─────────────────────────────

export interface HostToAppRequests {
  'hello': { params: HelloParams; result: HelloResult }
  'ping': { params: Empty; result: Empty }
  'tool.scope': { params: ToolCall<ScopeToolArgs>; result: ScopeToolResult }
  'tool.materials': { params: ToolCall<MaterialsToolArgs>; result: MaterialsToolResult }
  'tool.search': { params: ToolCall<SearchToolArgs>; result: SearchToolResult }
  'tool.stats': { params: ToolCall<StatsToolArgs>; result: StatsToolResult }
  'tool.propose': { params: ToolCall<ProposeToolArgs>; result: ProposeToolResult }
  'scope.summary': { params: { sessionId: string }; result: SessionScopeSummary }
  'conversation.bindSession': { params: { conversationId: string; sessionId: string; hostProfile: string; model: ModelInfo | null }; result: Empty }
  'ui.show': { params: { target: 'main' | 'capture'; page?: UiPage }; result: Empty }
  'app.quit': { params: { reason: QuitReason }; result: Empty }
  'e2e.run': { params: { command: AppE2eCommand }; result: AppE2eResult }
}

export interface HostToAppNotifications {
  'host.state': HostState
  'gen.event': GenEvent
}

export interface AppToHostRequests {
  'coach.start': { params: { conversationId: string; firstMessage: string }; result: { sessionId: string; model: ModelInfo | null } }
  'gen.start': { params: GenStartParams; result: { accepted: true; model: ModelInfo | null } }
  'gen.cancel': { params: { jobId: string }; result: Empty }
  'dsh.open': { params: { target: 'app' | 'plugin-page' | 'session'; sessionId?: string }; result: { open: string | null; navigated: boolean } }
}

export interface AppToHostNotifications {
  'bye': { reason: ByeReason }
  'smoke.report': SmokeReport
}

/** 方法名清单（测试核对两端注册的方法与表一致）。 */
export const HOST_TO_APP_REQUESTS: ReadonlyArray<keyof HostToAppRequests> = [
  'hello', 'ping', 'tool.scope', 'tool.materials', 'tool.search', 'tool.stats', 'tool.propose',
  'scope.summary', 'conversation.bindSession', 'ui.show', 'app.quit', 'e2e.run',
]
export const HOST_TO_APP_NOTIFICATIONS: ReadonlyArray<keyof HostToAppNotifications> = ['host.state', 'gen.event']
export const APP_TO_HOST_REQUESTS: ReadonlyArray<keyof AppToHostRequests> = ['coach.start', 'gen.start', 'gen.cancel', 'dsh.open']
export const APP_TO_HOST_NOTIFICATIONS: ReadonlyArray<keyof AppToHostNotifications> = ['bye', 'smoke.report']

/** 默认请求超时；开对话、生成的启动请求另给更长的时间。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
export const COACH_START_TIMEOUT_MS = 60_000
