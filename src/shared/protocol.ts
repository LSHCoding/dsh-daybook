// Host ↔ 小程序协议（design-spec 6）：本机 socket 上的 NDJSON + JSON-RPC 2.0。方法表只在这里定义；
// 改协议要同时改两端和协议测试，并提升 PROTOCOL_VERSION（AGENTS.md）。

import type { ShortcutCommand } from './accelerator.ts'
import type { ErrorInfo } from './errors.ts'
import type {
  MaterialsToolArgs, MaterialsToolResult, ProposeToolArgs, ProposeToolResult, ScopeToolArgs, ScopeToolResult,
  SearchToolArgs, SearchToolResult, StatsToolArgs, StatsToolResult, ToolCall,
} from './tools.ts'
import type { ModelCatalog, ModelInfo, ModelRef, TokenUsage, UiPage } from './types.ts'

export const PROTOCOL_VERSION = 3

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
  /** `--daybook-home` 的目录，即 `<dsh>/daybook`（不是它下面的 data/）。 */
  dataDir: string
  /** 正在运行的安装副本目录 `<dsh>/daybook/app/<版本>-<哈希前 12 位>`：Host 清理旧副本时不删它（design-spec 5.3）。 */
  appDir: string
  /** 正在使用的 Electron 运行时版本目录：RuntimeManager 的 isInUse 据此不删它（design-spec 5.2）。 */
  runtimeDir: string
  startedAt: number
  heartbeatAt: number
  /** 正在做长操作（恢复、全量清除、整库备份）。第二个实例和 Host 判定卡死时，busy 期间不接管（design-spec 5.4、审查 SEC-18）。 */
  busy?: boolean
}

/** 认证（hello + auth）必须在这么久之内完成，否则小程序断开连接（design-spec 6）。 */
export const AUTH_TIMEOUT_MS = 5_000
/** 认证完成前单帧的上限；超过就断开（审查 SEC 加固 2）。 */
export const PRE_AUTH_MAX_FRAME_BYTES = 64 * 1024
/** 认证完成后单帧的上限；超长帧丢弃到下一个换行（design-spec 6）。两端和冒烟测试都用这一个值。 */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024
/** 同时存在的未认证连接上限。 */
export const MAX_UNAUTHENTICATED_CONNECTIONS = 8
/** 发现文件的心跳间隔（design-spec 5.4）。 */
export const HEARTBEAT_INTERVAL_MS = 10_000
/** Host 发 ping 的间隔与单次超时（design-spec 5.5）。 */
export const PING_INTERVAL_MS = 10_000
export const PING_TIMEOUT_MS = 5_000

// ───────────────────────────── 参数与结果 ─────────────────────────────

/**
 * 双向认证（design-spec 6，审查 SEC-01）：口令本身从不在通道上传输。
 * 1. Host → hello（带 hostNonce）；
 * 2. 小程序回 appNonce 和 appProof = HMAC-SHA256(token, "daybook-app\n" + hostNonce + "\n" + appNonce)；
 * 3. Host 用自己读到的口令核对 appProof，不通过就断开，不再发任何消息；
 * 4. Host → auth（hostProof = HMAC-SHA256(token, "daybook-host\n" + appNonce + "\n" + hostNonce)），小程序核对后返回 hostId。
 * 认证完成前小程序只接受 hello、auth 两个方法。nonce 是 32 字节随机数的十六进制。
 * 编码约定（两端必须一致）：HMAC 的密钥是口令文件 run/token 里的十六进制文本本身（按 UTF-8 取字节，不先解码成 32 字节）；
 * 消息用下面的 appProofMessage、hostProofMessage 拼；appProof、hostProof 是小写十六进制。
 */
export interface HelloParams {
  protocol: number
  hostVersion: string
  hostBuild: string
  profile: string
  pid: number
  /** Host 运行在 dsh 桌面版里（ELECTRON_RUN_AS_NODE=1）。 */
  desktop: boolean
  /** Host 进程设置了 DSH_DAYBOOK_E2E=1。小程序还要同时满足以 e2e 模式启动、数据目录不是默认目录，才开放 e2e 方法。 */
  e2e: boolean
  hostNonce: string
}

export interface HelloResult {
  protocol: number
  appVersion: string
  appBuild: string
  instanceId: string
  appNonce: string
  appProof: string
}

export interface AuthParams {
  hostProof: string
}

export interface AuthResult {
  /** 小程序给这条连接分配的 ID（界面上切换 Host 用）。 */
  hostId: string
}

/** HMAC 的消息格式（两端共用，避免拼错）。 */
export function appProofMessage(hostNonce: string, appNonce: string): string {
  return `daybook-app\n${hostNonce}\n${appNonce}`
}

export function hostProofMessage(hostNonce: string, appNonce: string): string {
  return `daybook-host\n${appNonce}\n${hostNonce}`
}

export interface HostState {
  materialBudget: number
  /** 能不能在小程序里和 dsh 的 Agent 对话；不能时带原因（协议版本 3）。 */
  agent: { available: boolean; error?: ErrorInfo }
  appearance: { locale: 'zh' | 'en' | null; theme: 'light' | 'dark' | 'system' }
  /** dsh 的默认模型。教练对话用它；内置 Agent、复盘、规划没有另选时也用它。 */
  model: { available: boolean; name: string | null }
  /** dsh 里能选的模型（协议版本 3）；不带就当还没读到。 */
  catalog?: ModelCatalog
  pagesOnline: number
}

/** 用户在小程序里选的模型和推理强度；都不带就是跟着 dsh 的默认、强度自动。 */
export interface ModelRequest {
  model?: ModelRef
  /** 模型不认这一档时按自动处理，不报错：默认模型换了，之前选的档位可能就不在了。 */
  effort?: string
}

export type QuitReason = 'restart' | 'update' | 'runtime-delete'
/** shutdown：系统关机或注销；Host 和 user-quit 一样不自动重启。 */
export type ByeReason = 'user-quit' | 'shutdown' | QuitReason
/** Host 正常离开（插件卸载、dsh 退出）时发出；小程序据此显示「dsh 未运行」而不是「连接异常」（审查 需求覆盖 7）。 */
export type HostByeReason = 'shutdown' | 'plugin-unloaded'

/** 小程序推给 Host 的状态（配置页显示快捷键、连接的 profile、忙碌）。 */
export interface AppState {
  shortcuts: Array<{ command: ShortcutCommand; accelerator: string; registered: boolean; error?: ErrorInfo; warning?: ErrorInfo }>
  hosts: Array<{ profile: string; hostVersion: string; active: boolean }>
  /** 正在做长操作（恢复、全量清除、整库备份）：Host 在此期间延长卡死判定（审查 SEC-18）。 */
  busy: boolean
  /** 是否有更新的安装副本等待「重启小窗」生效。 */
  updateAvailable: boolean
}

export type GenPurpose = 'daybook-review' | 'daybook-plan'

export interface GenStartParams {
  jobId: string
  purpose: GenPurpose
  system: string
  user: string
  pick?: ModelRequest
}

export type GenEvent =
  | { jobId: string; type: 'delta'; text: string }
  | { jobId: string; type: 'done'; text: string; usage: TokenUsage | null; model: ModelInfo | null }
  | { jobId: string; type: 'error'; error: ErrorInfo }

/**
 * 说一句给内置 Agent（V0.1.9 design-spec 1、3，协议版本 3）。一天的对话（chatId）对应一个 dsh 会话，第一句时 sessionId 为空，由 Host 建好后交回；talkId 是页面上的一段。
 * system 是完整的系统提示词（含协作规则全文），每句话都带，Host 只存在内存里；text 是这一轮的状态加用户的话。
 * mcp 是小程序给内置 Agent 单开的本机监听：口令每次启动随机，只在这条已认证的通道上交过去，不落盘、不进日志。
 */
export interface AgentSendParams {
  talkId: string
  /** 当天的对话：里面的几段共用一个 dsh 会话，同时只有一轮。 */
  chatId: string
  /** 第几轮：事件带着它回来，取消或换了一句之后到达的旧事件据此丢掉。 */
  round: number
  requestId: string
  sessionId?: string
  /** 会话标题（dsh 侧栏里看得到）。 */
  title: string
  system: string
  text: string
  clientTimeZone: string
  /**
   * 没有自己选强度时怎么定：off 是能不思考就不思考，low 是低，模型没有这一档时都用它最少的一档；default 用用户在 dsh 里的默认。
   * 只影响这个会话。
   */
  reasoning: 'off' | 'low' | 'default'
  pick?: ModelRequest
  mcp: { url: string; token: string }
}

export type AgentEvent = { talkId: string; round: number } & (
  /** 开始调一个工具；name 是 daybook 的工具名（不带 dsh 加的前缀）。 */
  | { type: 'tool'; name: string }
  /** 到目前为止这一轮的正文全文，不是增量；合并后再推。断流重试时会从头再说，全文变短是正常的。 */
  | { type: 'text'; text: string }
  /** 限流、服务出错、连不上：dsh 自己在重试（前后约 16 秒才报错）。 */
  | { type: 'retry'; error: ErrorInfo }
  | { type: 'done'; text: string; usage: TokenUsage | null; model: ModelInfo | null }
  | { type: 'error'; error: ErrorInfo }
)

export interface SessionScopeSummary {
  attached: boolean
  conversationId?: string
  scopeLabel?: string
  entryCount?: number
  mode?: 'materials' | 'scope-only'
}

export interface SmokeReport {
  dbVersion: number
  /** 主进程里 node:sqlite 的自检：建 trigram 表并跑一次 MATCH（审查 API G-18）。 */
  sqliteSelfCheck: boolean
  windows: { main: boolean; capture: boolean }
  rendererReady: { main: boolean; capture: boolean }
  tray: boolean
  /** 显示小窗请求到输入框获得焦点的耗时（毫秒）。 */
  captureShowMs: number | null
  /**
   * 没量到 captureShowMs 的原因（没量时才有）：ui-no-report 是窗口已经拿到系统焦点、界面却没报告输入框获得焦点（界面或预加载脚本有问题）；
   * os-no-focus 是系统没把焦点给这个窗口（新版 macOS 不让后台应用抢焦点，不是代码问题）。老版本的小程序没有这个字段。
   */
  captureFocusIssue?: 'ui-no-report' | 'os-no-focus' | null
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
  'auth': { params: AuthParams; result: AuthResult }
  'ping': { params: Empty; result: Empty }
  'tool.scope': { params: ToolCall<ScopeToolArgs>; result: ScopeToolResult }
  'tool.materials': { params: ToolCall<MaterialsToolArgs>; result: MaterialsToolResult }
  'tool.search': { params: ToolCall<SearchToolArgs>; result: SearchToolResult }
  'tool.stats': { params: ToolCall<StatsToolArgs>; result: StatsToolResult }
  'tool.propose': { params: ToolCall<ProposeToolArgs>; result: ProposeToolResult }
  // sessionChain 和工具调用同一个意思：[自己, 父, 祖父, …]。会话芯片和工具按同一条链判定「有没有附加范围」，
  // 旁支、子代理会话里两者才对得上（协议版本 2）。
  'scope.summary': { params: { sessionId: string; sessionChain: string[] }; result: SessionScopeSummary }
  'conversation.bindSession': { params: { conversationId: string; sessionId: string; hostProfile: string; model: ModelInfo | null }; result: Empty }
  'ui.show': { params: { target: 'main' | 'capture'; page?: Exclude<UiPage, { name: 'focus' | 'project-tasks' }> }; result: Empty }
  'app.quit': { params: { reason: QuitReason }; result: Empty }
  'e2e.run': { params: { command: AppE2eCommand }; result: AppE2eResult }
}

export interface HostToAppNotifications {
  'host.state': HostState
  'host.bye': { reason: HostByeReason }
  'gen.event': GenEvent
  'agent.event': AgentEvent
}

export interface AppToHostRequests {
  /**
   * 开对话（design-spec 10.3）。reuseSessionId：上次已经建好、绑定过的空白会话，重试时复用（create 带 sessionId）。
   * requestId 由小程序从对话记录 ID 推出，prompt 重发时 dsh 按它去重。clientTimeZone 交给 dsh 的时间上下文。
   */
  'coach.start': {
    params: { conversationId: string; firstMessage: string; requestId: string; reuseSessionId?: string; clientTimeZone: string }
    result: { sessionId: string; model: ModelInfo | null }
  }
  'gen.start': { params: GenStartParams; result: { accepted: true; model: ModelInfo | null } }
  'gen.cancel': { params: { jobId: string }; result: Empty }
  /** 上一轮还在跑就先取消再说这一句。返回时这句话已经交给 dsh，回答经 agent.event 来。 */
  'agent.send': { params: AgentSendParams; result: { sessionId: string } }
  'agent.cancel': { params: { talkId: string }; result: Empty }
  'dsh.open': { params: { target: 'app' | 'plugin-page' | 'session'; sessionId?: string }; result: { open: string | null; navigated: boolean } }
}

export interface AppToHostNotifications {
  'bye': { reason: ByeReason }
  'app.state': AppState
  /** 只在 --daybook-mode=smoke 时发：认证完成、两个窗口的界面都报告就绪之后发一次。 */
  'smoke.report': SmokeReport
}

/** 方法名清单（测试核对两端注册的方法与表一致）。 */
export const HOST_TO_APP_REQUESTS: ReadonlyArray<keyof HostToAppRequests> = [
  'hello', 'auth', 'ping', 'tool.scope', 'tool.materials', 'tool.search', 'tool.stats', 'tool.propose',
  'scope.summary', 'conversation.bindSession', 'ui.show', 'app.quit', 'e2e.run',
]
export const HOST_TO_APP_NOTIFICATIONS: ReadonlyArray<keyof HostToAppNotifications> = ['host.state', 'host.bye', 'gen.event', 'agent.event']
export const APP_TO_HOST_REQUESTS: ReadonlyArray<keyof AppToHostRequests> = ['coach.start', 'gen.start', 'gen.cancel', 'agent.send', 'agent.cancel', 'dsh.open']
export const APP_TO_HOST_NOTIFICATIONS: ReadonlyArray<keyof AppToHostNotifications> = ['bye', 'app.state', 'smoke.report']

/** 默认请求超时；开对话、生成的启动请求另给更长的时间。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
export const COACH_START_TIMEOUT_MS = 60_000
