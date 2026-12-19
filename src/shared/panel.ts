// Client（dsh 页面）↔ Host 的 /api/dsh-daybook/* 路由：路径、请求体和返回（design-spec 4.4、4.5）。
// 配置页和会话芯片只通过这些路由和 Host 说话；Host 再经通道请小程序做事。
// 请求体的校验函数也放在这里：Host 收到的页面请求按不可信输入对待，校验只返回出错字段的路径。

import type { ErrorInfo } from './errors.ts'
import type { AppState, SessionScopeSummary } from './protocol.ts'
import { checks, v, validate } from './validate.ts'

export const API_PREFIX = '/api/dsh-daybook'

export const ROUTE_NAMES = ['status', 'config', 'companion', 'runtime', 'client-state', 'session-scope', 'e2e'] as const
export type RouteName = typeof ROUTE_NAMES[number]

export function routePath(name: RouteName): string {
  return `${API_PREFIX}/${name}`
}

/**
 * 长轮询 `GET status?since=<seq>` 最长挂起的时间；超时返回当前状态。
 *
 * 必须明显短于 dsh 桌面版安装更新时的 10 秒期限（原来是 25 秒，开着插件时桌面版每次更新都失败）：桌面版点「安装并重启」后，
 * Host 先给 API 请求上锁，再等所有已经进来的请求结束才答复（dsh-desktop-host 的 updateTasks('lock')，
 * 0.3.0-rc.3 的 lib/index.js 里 `await Promise.all(pendingRequests)`），这个控制请求在桌面版主进程那边只等 10 秒
 * （DesktopHost.updateTasks，超时报 "desktop update: task inspection timed out"，更新不安装）。每个打开的 dsh 页面
 * 都挂着一个这样的长轮询，挂得比 10 秒久，更新就一定超时。插件看不到这把锁，只能把挂起时间压短。
 */
export const STATUS_POLL_TIMEOUT_MS = 5_000

// ───────────────────────────── 配置 ─────────────────────────────

export type RuntimeSourceSetting = 'auto' | 'mirror' | 'official'

/** 插件 Config（design-spec 4.3）。其余设置在小程序里。 */
export interface DaybookConfig {
  /** 材料预算（估算 token）。 */
  materialBudget: number
  runtimeSource: RuntimeSourceSetting
}

export const MATERIAL_BUDGET = { min: 2_000, max: 400_000, default: 24_000 } as const

export const DEFAULT_CONFIG: DaybookConfig = { materialBudget: MATERIAL_BUDGET.default, runtimeSource: 'auto' }

export type ConfigFieldError = 'value-invalid'

export type ConfigUpdateResult =
  | { ok: true }
  | { ok: false; errors: Partial<Record<keyof DaybookConfig, ConfigFieldError>>; error?: ErrorInfo }

export interface ConfigPatchCheck {
  /** 合法字段组成的 patch。 */
  patch: Partial<DaybookConfig>
  /** 不合法的已知字段。 */
  errors: Partial<Record<keyof DaybookConfig, ConfigFieldError>>
  /** 不认识的字段名（Host 整体拒绝这次保存）。patch 本身不是对象时为 ['(root)']。 */
  unknownKeys: string[]
}

/** 校验配置页提交的 patch：只认识的字段、各自合法。 */
export function checkConfigPatch(patch: unknown): ConfigPatchCheck {
  const errors: Partial<Record<keyof DaybookConfig, ConfigFieldError>> = {}
  const result: Partial<DaybookConfig> = {}
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return { patch: result, errors, unknownKeys: ['(root)'] }
  const p = patch as Record<string, unknown>
  const unknownKeys = Object.keys(p).filter(key => key !== 'materialBudget' && key !== 'runtimeSource')
  if ('materialBudget' in p) {
    const value = p.materialBudget
    if (typeof value === 'number' && Number.isInteger(value) && value >= MATERIAL_BUDGET.min && value <= MATERIAL_BUDGET.max) {
      result.materialBudget = value
    } else {
      errors.materialBudget = 'value-invalid'
    }
  }
  if ('runtimeSource' in p) {
    const value = p.runtimeSource
    if (value === 'auto' || value === 'mirror' || value === 'official') result.runtimeSource = value
    else errors.runtimeSource = 'value-invalid'
  }
  return { patch: result, errors, unknownKeys }
}

// ───────────────────────────── 运行时与小程序 ─────────────────────────────

export type RuntimeState = 'unsupported' | 'missing' | 'downloading' | 'extracting' | 'ready' | 'failed'

/** 运行时状态（配置页显示）。state 为 downloading 但没有 received 时，表示在等另一个 dsh 进程完成下载。 */
export interface RuntimeStatus {
  state: RuntimeState
  version: string
  /** 运行时目录（显示用）。 */
  dir: string
  /** 删除运行时后暂停自动下载，直到用户点「下载」或下次插件启动。 */
  paused?: boolean
  /** 删除时因为小程序正在使用而留下的版本目录名。 */
  inUse?: string[]
  /** 当前或最后一次使用的下载源。 */
  source?: 'mirror' | 'official'
  received?: number
  total?: number
  error?: ErrorInfo
}

/** Host 端的小程序连接状态（design-spec 5.5）。 */
export type CompanionState =
  | 'waiting-runtime'
  | 'connecting'
  | 'starting'
  | 'connected'
  | 'reconnecting'
  | 'failed'
  | 'stopped-by-user'
  | 'paused'

export interface CompanionView {
  state: CompanionState
  error?: ErrorInfo
  /** 已连接时小程序的版本与构建哈希。 */
  appVersion?: string
  appBuild?: string
  /** 和本 Host 比：host-newer 重启小窗以更新；host-older 升级这个 profile 的插件（5.8）。协议不兼容时按发现文件判断。 */
  outdated: 'host-newer' | 'host-older' | null
  /** 小程序最近一次推来的 app.state（快捷键、连接的 profile、忙碌、有新副本）。 */
  appState: AppState | null
  /** 小程序进程号（已连接时），手工验收时用来结束进程。 */
  pid?: number
  /** 60 秒内第 3 次意外退出后不再自动重启（5.5）。 */
  restartsExhausted?: boolean
}

/** 给某个页面的导航请求（4.5）：ageMs 由 Host 计算，不传绝对时间（远程浏览器的时钟可能不同）。 */
export interface NavigateRequest {
  seq: number
  ageMs: number
  target: { kind: 'plugin-page' } | { kind: 'session'; sessionId: string }
}

/** 配置页长轮询拿到的完整状态。 */
export interface PanelStatus {
  seq: number
  /** 当前 dsh profile 名。 */
  profile: string
  config: DaybookConfig
  runtime: RuntimeStatus
  companion: CompanionView
  /** 只发给目标页面；其他页面拿到 null。 */
  navigate: NavigateRequest | null
  /** `process.platform`，配置页按它显示快捷键写法。 */
  platform: string
  /** `<dsh>/daybook`（显示用）。 */
  dataDir: string
  /** 不依赖 dsh 的启动入口（5.6）；还没生成时为 null。 */
  launcherPath: string | null
  /** Windows 上数据目录的权限没能收紧（5.1）。 */
  permissionWarning: boolean
  /** dsh 的默认模型是否可用及显示名（配置页说明「将发送到」用）。 */
  model: { available: boolean; name: string | null }
}

// ───────────────────────────── 请求体 ─────────────────────────────

export type CompanionAction =
  | { action: 'start' }
  | { action: 'restart' }
  | { action: 'open-main' }
  /** 会话芯片「查看范围」：请小程序打开这条对话记录（4.5）。 */
  | { action: 'open-conversation'; conversationId: string }

export type RuntimeAction = { action: 'download' } | { action: 'delete' }

export type ActionResult = { ok: true } | { ok: false; error: ErrorInfo }

export interface ClientStateReport {
  /** 页面自己生成的标识，同一个页面不变（刷新后换新的）。 */
  clientId: string
  /** 页面当前生效的界面语言，例如 zh-CN、en。 */
  locale: string
  /** document.visibilityState === 'visible'。 */
  visible: boolean
}

export type SessionScopeResponse = SessionScopeSummary

const CLIENT_ID = v.string({ min: 1, max: 100, pattern: /^[A-Za-z0-9_-]+$/ })

const COMPANION_ACTION = v.union('action', {
  'start': v.object({ action: v.literal('start') }),
  'restart': v.object({ action: v.literal('restart') }),
  'open-main': v.object({ action: v.literal('open-main') }),
  'open-conversation': v.object({ action: v.literal('open-conversation'), conversationId: checks.id }),
})

const RUNTIME_ACTION = v.object({ action: v.literal('download', 'delete') })

const CLIENT_STATE = v.object({ clientId: CLIENT_ID, locale: v.string({ max: 35 }), visible: v.boolean() })

/** 校验结果：通过时带上收窄后的值，否则带出错字段的路径。 */
export type Checked<T> = { ok: true; value: T } | { ok: false; path: string }

function checked<T>(check: Parameters<typeof validate>[0], value: unknown): Checked<T> {
  const bad = validate(check, value)
  return bad === null ? { ok: true, value: value as T } : { ok: false, path: bad }
}

export function checkCompanionAction(value: unknown): Checked<CompanionAction> {
  return checked<CompanionAction>(COMPANION_ACTION, value)
}

export function checkRuntimeAction(value: unknown): Checked<RuntimeAction> {
  return checked<RuntimeAction>(RUNTIME_ACTION, value)
}

export function checkClientState(value: unknown): Checked<ClientStateReport> {
  return checked<ClientStateReport>(CLIENT_STATE, value)
}

/** `GET status?since=<seq>&clientId=<id>` 与 `GET session-scope?sessionId=<id>` 的查询参数。 */
export function parseStatusQuery(params: URLSearchParams): { since: number; clientId: string | null } {
  const raw = params.get('since')
  const since = raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : 0
  const clientId = params.get('clientId')
  return { since, clientId: clientId !== null && validate(CLIENT_ID, clientId) === null ? clientId : null }
}

/** dsh 会话 ID 只限长度和字符集；是否存在由小程序判定。 */
export function parseSessionScopeQuery(params: URLSearchParams): string | null {
  const id = params.get('sessionId')
  if (id === null || id.length === 0 || id.length > 200 || !/^[A-Za-z0-9_.:-]+$/.test(id)) return null
  return id
}
