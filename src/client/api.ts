// Client 与 Host 之间的 HTTP 接口，以及每个打开的 dsh 页面常驻的长轮询循环（design-spec 4.4、4.5）。
// 改编自 dsh-promptx 的 src/client/api.ts（同一维护者，MIT）：请求方式、长轮询、导航规则、页面状态上报都沿用它，
// 路由、请求体和返回的形状换成 shared/panel.ts 的契约。
//
// - 请求一律用相对路径 `api/dsh-daybook/...`：dsh 自己的 RPC 客户端也是相对页面地址发请求，dsh 用 `--public-url`
//   挂在路径前缀下时同样能用；桌面版 `dsh-app://` 页面会把这些请求转发给 Host。鉴权靠 dsh 的 cookie。
// - Host 往页面推送用长轮询：`GET status?since=<seq>`，状态有变化或 5 秒后返回（STATUS_POLL_TIMEOUT_MS，为什么是 5 秒见那里）。SSE 在桌面版的转发器上能不能保持长连接
//   没有验证过，所以不用（同 dsh-promptx D5）。
// - 配置页和导航共用同一个循环，状态只有一份。
// - Host 的回复是跨进程边界来的数据，先检查形状再用。其中 companion.appState 是小程序推来的，小程序可能比这个插件新，
//   所以次要字段缺了或多了都不当错误，只取认识的部分。

import { DaybookError, toErrorInfo, type ErrorInfo } from '../shared/errors.ts'
import {
  routePath,
  type ActionResult,
  type ClientStateReport,
  type CompanionAction,
  type CompanionState,
  type CompanionView,
  type ConfigFieldError,
  type ConfigUpdateResult,
  type DaybookConfig,
  type NavigateRequest,
  type PanelStatus,
  type RouteName,
  type RuntimeAction,
  type RuntimeSourceSetting,
  type RuntimeState,
  type RuntimeStatus,
  type SessionScopeResponse,
} from '../shared/panel.ts'
import type { AppState } from '../shared/protocol.ts'

/** 路由的相对地址：契约里的路径去掉开头的 `/`，按页面地址解析（兼容 `--public-url` 的路径前缀）。 */
export function routeUrl(name: RouteName): string {
  return routePath(name).replace(/^\/+/, '')
}

/** 导航请求的有效期（design-spec 4.5：请求 60 秒内有效）。 */
export const NAVIGATE_MAX_AGE_MS = 60_000

/** 长轮询出错后的等待：第一次 1 秒，之后每次 5 秒；成功一次后重新计数。 */
export const POLL_BACKOFF_MS: readonly number[] = [1_000, 5_000]

/**
 * 单次长轮询的兜底超时。Host 最多挂 5 秒就回复（STATUS_POLL_TIMEOUT_MS）；40 秒还没有回复，说明连接卡在中间某处
 * （代理、电脑睡眠后唤醒），主动断开重连，不然页面上的状态会一直停在旧值。
 */
export const POLL_GUARD_MS = 40_000

/**
 * 序号没变却很快就回来的轮询，下一次至少隔这么久再发。正常的 Host 只在序号变化或 5 秒超时后回复；
 * 如果 Host 那边不挂起（例如没认出 since 参数、正在退出），不加这道限制页面会不停地发请求，拖慢 dsh。
 */
export const POLL_MIN_IDLE_MS = 1_000

/**
 * 单个 POST（保存配置、动作、页面状态上报、芯片的「查看范围」）的兜底超时。Host 的处理函数都有上限，最慢的是
 * 「启动小程序」（等别的 Host 放开启动锁、再等握手最长 20 秒）和「删除运行时」（等小程序退出 5 秒、等下载锁 10 秒）。
 * 60 秒还没有回复，说明连接卡在中间某处（代理、电脑睡眠后唤醒），和长轮询的 POLL_GUARD_MS 是同一个坑：
 * 不断开的话，等这个请求的按钮一直不可用，「保存中…」不会结束，页面状态上报也从此停下（上报同一时间只发一个）。
 */
export const POST_GUARD_MS = 60_000

/** 配置项的字段，顺序与 DaybookConfig 一致。 */
export const CONFIG_FIELDS = ['materialBudget', 'runtimeSource'] as const satisfies readonly (keyof DaybookConfig)[]

export interface DaybookApi {
  /** 长轮询。`since` 为 null 时不带这个参数，请 Host 立即回复（页面刚打开，还没有序号）。 */
  readonly status: (params: { since: number | null; clientId: string }, signal: AbortSignal) => Promise<PanelStatus>
  /**
   * 一次提交所有改动过的字段（D12）。下面这几个 POST 都不会抛异常：网络错误以 `{ ok: false, error }` 返回，
   * POST_GUARD_MS 内没有回复时以 daybook/channel/timeout 返回。
   */
  readonly saveConfig: (patch: Partial<DaybookConfig>) => Promise<ConfigUpdateResult>
  readonly companion: (action: CompanionAction) => Promise<ActionResult>
  readonly runtime: (action: RuntimeAction) => Promise<ActionResult>
  readonly clientState: (report: ClientStateReport) => Promise<ActionResult>
  /** 会话芯片用的范围摘要。不抛异常：连不上、Host 出错、形状不对、被中止都返回 null，芯片据此什么也不显示。 */
  readonly sessionScope: (sessionId: string, signal?: AbortSignal) => Promise<SessionScopeResponse | null>
}

/** fetch 的子集，测试时替换。 */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

const ACCEPT_JSON = { accept: 'application/json' }
const POST_JSON = { accept: 'application/json', 'content-type': 'application/json' }

/**
 * 创建接口对象。默认用页面的 fetch：这里包一层箭头函数再调用，不把 `window.fetch` 存成别的对象的属性去调，
 * 脱离 window 调用浏览器会抛 Illegal invocation。
 */
export function createApi(fetchImpl?: FetchLike): DaybookApi {
  const send: FetchLike = fetchImpl ?? ((input, init) => fetch(input, init))
  return {
    status: async ({ since, clientId }, signal) => {
      const query = new URLSearchParams()
      if (since !== null) query.set('since', String(since))
      query.set('clientId', clientId)
      const response = await send(`${routeUrl('status')}?${query.toString()}`, { method: 'GET', headers: ACCEPT_JSON, signal })
      if (!response.ok) throw new DaybookError('daybook/internal', `HTTP ${response.status}`)
      let body: unknown
      try {
        body = await response.json()
      } catch {
        throw new DaybookError('daybook/internal', 'malformed status')
      }
      const status = parsePanelStatus(body)
      if (status === null) throw new DaybookError('daybook/internal', 'malformed status')
      return status
    },
    saveConfig: async (patch) => {
      const outcome = await postJson(send, 'config', { patch })
      if (outcome.kind === 'failed') return { ok: false, errors: {}, error: outcome.error }
      return parseConfigUpdateResult(outcome.body) ?? { ok: false, errors: {}, error: responseError(outcome) }
    },
    companion: async action => toActionResult(await postJson(send, 'companion', action)),
    runtime: async action => toActionResult(await postJson(send, 'runtime', action)),
    clientState: async report => toActionResult(await postJson(send, 'client-state', report)),
    sessionScope: async (sessionId, signal) => {
      const query = new URLSearchParams({ sessionId })
      const init: RequestInit = signal === undefined ? { method: 'GET', headers: ACCEPT_JSON } : { method: 'GET', headers: ACCEPT_JSON, signal }
      try {
        const response = await send(`${routeUrl('session-scope')}?${query.toString()}`, init)
        if (!response.ok) return null
        return parseSessionScope(await response.json())
      } catch {
        // 芯片是锦上添花：任何失败（包括切换会话时被中止）都当作没有范围，不打扰用户。
        return null
      }
    },
  }
}

type PostOutcome =
  | { kind: 'response'; status: number; ok: boolean; body: unknown }
  | { kind: 'failed'; error: ErrorInfo }

function timedOut(): PostOutcome {
  return { kind: 'failed', error: { code: 'daybook/channel/timeout' } }
}

/**
 * POST 一个 JSON。不抛异常：连不上返回 failed，回复不是 JSON 时 body 为 null。
 * POST_GUARD_MS 内没有完整的回复就中止请求、按超时失败返回。计时覆盖到读完回复体：fetch 在收到响应头时就结束了，
 * 回复体也可能卡在半路；那时被中止不能当成「没有回复体」，否则一个没完成的请求会按 HTTP 状态码算成功。
 */
async function postJson(send: FetchLike, name: RouteName, payload: unknown): Promise<PostOutcome> {
  const request = new AbortController()
  const guard = setTimeout(() => {
    request.abort()
  }, POST_GUARD_MS)
  try {
    let response: Response
    try {
      response = await send(routeUrl(name), { method: 'POST', headers: POST_JSON, body: JSON.stringify(payload), signal: request.signal })
    } catch (error) {
      return request.signal.aborted ? timedOut() : { kind: 'failed', error: toErrorInfo(error, 'daybook/channel/closed') }
    }
    let body: unknown = null
    try {
      body = await response.json()
    } catch {
      if (request.signal.aborted) return timedOut()
      body = null
    }
    return { kind: 'response', status: response.status, ok: response.ok, body }
  } finally {
    clearTimeout(guard)
  }
}

/** 回复里带了 `error` 就用它，否则归成内部错误；不是 2xx 时把 HTTP 状态码写进 detail。 */
function responseError(outcome: { status: number; ok: boolean; body: unknown }): ErrorInfo {
  const body = outcome.body
  const fromBody = isRecord(body) ? parseErrorInfo(body.error) : undefined
  if (fromBody !== undefined) return fromBody
  return outcome.ok ? { code: 'daybook/internal' } : { code: 'daybook/internal', detail: `HTTP ${outcome.status}` }
}

/** 回复里的 `ok` 说了算；没有 `ok`（不是 JSON、形状不对）时按 HTTP 状态判断。失败一定带上错误。 */
function toActionResult(outcome: PostOutcome): ActionResult {
  if (outcome.kind === 'failed') return { ok: false, error: outcome.error }
  const body = outcome.body
  const ok = isRecord(body) && typeof body.ok === 'boolean' ? body.ok : outcome.ok
  return ok ? { ok: true } : { ok: false, error: responseError(outcome) }
}

// ───────────────────────────── 回复的形状检查 ─────────────────────────────

const RUNTIME_STATES: readonly RuntimeState[] = ['unsupported', 'missing', 'downloading', 'extracting', 'ready', 'failed']
const COMPANION_STATES: readonly CompanionState[] = [
  'waiting-runtime', 'connecting', 'starting', 'connected', 'reconnecting', 'failed', 'stopped-by-user', 'paused',
]
const RUNTIME_SOURCES: readonly RuntimeSourceSetting[] = ['auto', 'mirror', 'official']
const FIELD_ERRORS: readonly ConfigFieldError[] = ['value-invalid']

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

export function parseErrorInfo(value: unknown): ErrorInfo | undefined {
  if (!isRecord(value)) return undefined
  const { code, detail } = value
  if (typeof code !== 'string') return undefined
  return typeof detail === 'string' ? { code, detail } : { code }
}

function parseConfig(value: unknown): DaybookConfig | null {
  if (!isRecord(value)) return null
  const { materialBudget, runtimeSource } = value
  if (!isFiniteNumber(materialBudget) || !oneOf(runtimeSource, RUNTIME_SOURCES)) return null
  return { materialBudget, runtimeSource }
}

function parseRuntime(value: unknown): RuntimeStatus | null {
  if (!isRecord(value)) return null
  const { state, version, dir, paused, source, received, total, inUse } = value
  if (!oneOf(state, RUNTIME_STATES) || typeof version !== 'string') return null
  const runtime: RuntimeStatus = { state, version, dir: stringOr(dir, '') }
  if (typeof paused === 'boolean') runtime.paused = paused
  if (Array.isArray(inUse)) runtime.inUse = (inUse as unknown[]).filter(nonEmptyString)
  if (source === 'mirror' || source === 'official') runtime.source = source
  if (isFiniteNumber(received)) runtime.received = received
  if (isFiniteNumber(total)) runtime.total = total
  const error = parseErrorInfo(value.error)
  if (error !== undefined) runtime.error = error
  return runtime
}

type ShortcutState = AppState['shortcuts'][number]

function parseShortcut(value: unknown): ShortcutState | null {
  if (!isRecord(value)) return null
  const { command, accelerator, registered } = value
  if ((command !== 'capture' && command !== 'main' && command !== 'compose') || typeof accelerator !== 'string' || typeof registered !== 'boolean') return null
  const shortcut: ShortcutState = { command, accelerator, registered }
  const error = parseErrorInfo(value.error)
  if (error !== undefined) shortcut.error = error
  const warning = parseErrorInfo(value.warning)
  if (warning !== undefined) shortcut.warning = warning
  return shortcut
}

function parseHost(value: unknown): AppState['hosts'][number] | null {
  if (!isRecord(value)) return null
  const { profile, hostVersion, active } = value
  if (typeof profile !== 'string' || typeof hostVersion !== 'string') return null
  return { profile, hostVersion, active: active === true }
}

function parseList<T>(value: unknown, parseItem: (item: unknown) => T | null): T[] {
  if (!Array.isArray(value)) return []
  const items: T[] = []
  for (const item of value as unknown[]) {
    const parsed = parseItem(item)
    if (parsed !== null) items.push(parsed)
  }
  return items
}

/** 小程序推来的 app.state：不认识的快捷键命令、缺字段的 profile 跳过，其余照常显示。 */
function parseAppState(value: unknown): AppState | null {
  if (!isRecord(value)) return null
  return {
    shortcuts: parseList(value.shortcuts, parseShortcut),
    hosts: parseList(value.hosts, parseHost),
    busy: value.busy === true,
    updateAvailable: value.updateAvailable === true,
  }
}

function parseCompanion(value: unknown): CompanionView | null {
  if (!isRecord(value)) return null
  const { state, appVersion, appBuild, outdated, pid, restartsExhausted } = value
  if (!oneOf(state, COMPANION_STATES)) return null
  const companion: CompanionView = {
    state,
    outdated: outdated === 'host-newer' || outdated === 'host-older' ? outdated : null,
    appState: parseAppState(value.appState),
  }
  const error = parseErrorInfo(value.error)
  if (error !== undefined) companion.error = error
  if (typeof appVersion === 'string') companion.appVersion = appVersion
  if (typeof appBuild === 'string') companion.appBuild = appBuild
  if (isFiniteNumber(pid)) companion.pid = pid
  if (typeof restartsExhausted === 'boolean') companion.restartsExhausted = restartsExhausted
  return companion
}

function parseNavigate(value: unknown): NavigateRequest | null {
  if (!isRecord(value)) return null
  const { seq, ageMs, target } = value
  if (!isFiniteNumber(seq) || !isFiniteNumber(ageMs) || !isRecord(target)) return null
  if (target.kind === 'plugin-page') return { seq, ageMs, target: { kind: 'plugin-page' } }
  if (target.kind === 'session' && nonEmptyString(target.sessionId)) return { seq, ageMs, target: { kind: 'session', sessionId: target.sessionId } }
  return null
}

function parseModel(value: unknown): PanelStatus['model'] {
  if (!isRecord(value)) return { available: false, name: null }
  return { available: value.available === true, name: typeof value.name === 'string' ? value.name : null }
}

/** 检查长轮询拿到的状态。核心字段（序号、配置、运行时、小程序）不对时返回 null；次要字段缺了用空值。 */
export function parsePanelStatus(value: unknown): PanelStatus | null {
  if (!isRecord(value)) return null
  const { seq, launcherPath } = value
  const config = parseConfig(value.config)
  const runtime = parseRuntime(value.runtime)
  const companion = parseCompanion(value.companion)
  if (!isFiniteNumber(seq) || config === null || runtime === null || companion === null) return null
  return {
    seq,
    profile: stringOr(value.profile, ''),
    config,
    runtime,
    companion,
    navigate: parseNavigate(value.navigate),
    platform: stringOr(value.platform, ''),
    dataDir: stringOr(value.dataDir, ''),
    launcherPath: nonEmptyString(launcherPath) ? launcherPath : null,
    permissionWarning: value.permissionWarning === true,
    model: parseModel(value.model),
  }
}

/** 检查保存配置的回复。不是 `{ ok: true }` 或 `{ ok: false, errors }` 时返回 null。只保留认识的字段和错误码。 */
export function parseConfigUpdateResult(value: unknown): ConfigUpdateResult | null {
  if (!isRecord(value)) return null
  if (value.ok === true) return { ok: true }
  if (value.ok !== false) return null
  const errors: Partial<Record<keyof DaybookConfig, ConfigFieldError>> = {}
  const rawErrors = value.errors
  if (isRecord(rawErrors)) {
    for (const field of CONFIG_FIELDS) {
      const code = rawErrors[field]
      if (oneOf(code, FIELD_ERRORS)) errors[field] = code
    }
  }
  const error = parseErrorInfo(value.error)
  return error === undefined ? { ok: false, errors } : { ok: false, errors, error }
}

/**
 * 检查会话芯片的范围摘要。没有附加范围时只看 attached；附加了范围就必须带齐对话记录 ID、范围标签和记录数，
 * 缺了任何一项都按出错处理（芯片不显示），不显示一枚点了也打不开的芯片。
 */
export function parseSessionScope(value: unknown): SessionScopeResponse | null {
  if (!isRecord(value) || typeof value.attached !== 'boolean') return null
  if (!value.attached) return { attached: false }
  const { conversationId, scopeLabel, entryCount, mode } = value
  if (!nonEmptyString(conversationId) || !nonEmptyString(scopeLabel)) return null
  if (!isFiniteNumber(entryCount) || !Number.isInteger(entryCount) || entryCount < 0) return null
  const summary: SessionScopeResponse = { attached: true, conversationId, scopeLabel, entryCount }
  if (mode === 'materials' || mode === 'scope-only') summary.mode = mode
  return summary
}

// ───────────────────────────── 长轮询循环 ─────────────────────────────

export interface StatusSnapshot {
  /** 最近一次拿到的状态；还没拿到过时为 null。 */
  readonly status: PanelStatus | null
  /** 最近一次轮询失败的原因；下一次成功后清掉。 */
  readonly error: ErrorInfo | null
}

/** 配置页读状态用的外部 store（`useSyncExternalStore` 的两个参数）。写成属性而不是方法，组件可以直接传引用。 */
export interface StatusStore {
  readonly getSnapshot: () => StatusSnapshot
  readonly subscribe: (listener: () => void) => () => void
}

export interface StatusLoop extends StatusStore {
  readonly start: () => void
  /** 停止循环：中止在途的请求和等待中的重试，之后不再发请求。 */
  readonly dispose: () => void
}

export interface StatusLoopOptions {
  readonly api: Pick<DaybookApi, 'status'>
  readonly clientId: string
  /** 每拿到一次状态调用一次（导航判断）。抛出的异常不影响轮询。 */
  readonly onStatus?: (status: PanelStatus) => void
  /**
   * 轮询失败之后重新成功时调用一次。页面状态（可见性、语言）只存在 Host 内存里：dsh 重启而页面没刷新时，
   * 新 Host 不认识这个页面，要在连上之后重新上报一次。抛出的异常不影响轮询。
   */
  readonly onRecovered?: () => void
  readonly backoffMs?: readonly number[]
  readonly guardMs?: number
  readonly minIdleMs?: number
}

const INITIAL_SNAPSHOT: StatusSnapshot = { status: null, error: null }

export function createStatusLoop(options: StatusLoopOptions): StatusLoop {
  const backoff = options.backoffMs ?? POLL_BACKOFF_MS
  const guardMs = options.guardMs ?? POLL_GUARD_MS
  const minIdleMs = options.minIdleMs ?? POLL_MIN_IDLE_MS
  const stop = new AbortController()
  const listeners = new Set<() => void>()
  let snapshot = INITIAL_SNAPSHOT
  let started = false

  const publish = (next: StatusSnapshot): void => {
    snapshot = next
    for (const listener of [...listeners]) listener()
  }

  // 一次长轮询。请求的中止有两个来源：dispose（stop）和兜底超时；只有后者算超时错误。
  const poll = async (since: number | null): Promise<PanelStatus> => {
    const request = new AbortController()
    const guard = setTimeout(() => {
      request.abort()
    }, guardMs)
    // dispose 时当场清掉兜底计时器，不等请求的拒绝传回来，卸载后立刻不剩计时器。
    const onStop = (): void => {
      clearTimeout(guard)
      request.abort()
    }
    stop.signal.addEventListener('abort', onStop)
    try {
      return await options.api.status({ since, clientId: options.clientId }, request.signal)
    } catch (error) {
      if (request.signal.aborted && !stop.signal.aborted) throw new DaybookError('daybook/channel/timeout')
      throw error
    } finally {
      clearTimeout(guard)
      stop.signal.removeEventListener('abort', onStop)
    }
  }

  // 可被 dispose 打断的等待，打断后不留下计时器。
  const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => {
    if (stop.signal.aborted) {
      resolve()
      return
    }
    const finish = (): void => {
      clearTimeout(timer)
      stop.signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    stop.signal.addEventListener('abort', finish)
  })

  // 用函数读停止标志：await 之后它可能已经变了，直接写 stop.signal.aborted 会被类型收窄当成一直是 false。
  const stopped = (): boolean => stop.signal.aborted

  const run = async (): Promise<void> => {
    // 第一次不带序号：Host 立即回复当前状态，新打开的页面不用先等一轮超时。
    let since: number | null = null
    let failures = 0
    while (!stopped()) {
      const startedAt = Date.now()
      let status: PanelStatus
      try {
        status = await poll(since)
      } catch (error) {
        if (stopped()) return
        publish({ status: snapshot.status, error: toErrorInfo(error, 'daybook/channel/closed') })
        const delay = backoff[Math.min(failures, backoff.length - 1)] ?? POLL_GUARD_MS
        failures += 1
        await sleep(delay)
        continue
      }
      if (stopped()) return
      const recovered = failures > 0
      failures = 0
      if (recovered) {
        try {
          options.onRecovered?.()
        } catch {
          // 上报失败不能打断状态轮询。
        }
      }
      const unchanged = since !== null && status.seq === since
      since = status.seq
      publish({ status, error: null })
      try {
        options.onStatus?.(status)
      } catch {
        // 导航出错（例如插件页的服务正在重新加载）不能打断状态轮询；下一次状态到达时还会再判断。
      }
      if (unchanged && Date.now() - startedAt < minIdleMs) await sleep(minIdleMs)
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    start: () => {
      if (started || stop.signal.aborted) return
      started = true
      run().catch((error: unknown) => {
        publish({ status: snapshot.status, error: toErrorInfo(error) })
      })
    },
    dispose: () => {
      stop.abort()
      listeners.clear()
    },
  }
}

// ───────────────────────────── 导航 ─────────────────────────────

export type NavigateTarget = NavigateRequest['target']

export interface NavigationHandler {
  /** 每拿到一次状态调用一次。 */
  readonly handle: (status: PanelStatus) => void
  /** 插件页的导航服务或工作区服务刚出现时调用：上次因为服务不在而没切成、仍在有效期内的请求，现在切。 */
  readonly retry: () => void
}

/**
 * 小程序的「打开插件配置页」「在 dsh 里打开这段对话」由 Host 记成一次 navigate 请求（序号 + 发出至今的毫秒数 + 目标），
 * 只发给目标页面。规则（design-spec 4.5，沿用 dsh-promptx 4.4、4.8）：序号比本页处理过的大、且请求不到 60 秒时
 * 切过去，并记下这个序号；第一次轮询同样适用，所以由系统浏览器新打开的页面也会切过去，同一个请求只切一次。
 *
 * Host 只给出请求的「年龄」而不是绝对时间，因为远程浏览器的时钟可能和运行 dsh 的电脑不一致。
 * 状态序号变小（Host 重启时时钟被往回拨过）时把处理过的序号清掉，否则新 Host 的请求会被当成处理过的旧请求。
 *
 * open 返回 false 表示这次没能切（插件页的导航服务、工作区服务暂时不在）：不记下这个请求，记成待切，等服务出现时
 * （retry）或下一次拿到状态时再试，仍以 60 秒为限。新打开的页面最需要这一条：dsh 的插件管理页要等 Host 确认访问权限之后
 * 才提供导航服务，第一次轮询的结果常常先到。open 抛异常时照样记下，不对同一个请求反复重试。
 *
 * 待切请求的过期时间按本页收到它时的本地时钟推算（收到时的 ageMs 加上之后经过的时间），不和 Host 的时钟比较。
 */
export function createNavigationHandler(
  open: (target: NavigateTarget) => boolean,
  options: { maxAgeMs?: number; now?: () => number } = {},
): NavigationHandler {
  const maxAgeMs = options.maxAgeMs ?? NAVIGATE_MAX_AGE_MS
  const now = options.now ?? (() => Date.now())
  let handledSeq = Number.NEGATIVE_INFINITY
  let lastStatusSeq: number | null = null
  let pending: { seq: number; target: NavigateTarget; expiresAt: number } | null = null

  const attempt = (seq: number, target: NavigateTarget, expiresAt: number): void => {
    let opened: boolean
    try {
      opened = open(target)
    } catch (error) {
      handledSeq = seq
      pending = null
      throw error
    }
    if (opened) {
      handledSeq = seq
      pending = null
    } else {
      pending = { seq, target, expiresAt }
    }
  }

  return {
    handle: (status) => {
      if (lastStatusSeq !== null && status.seq < lastStatusSeq) handledSeq = Number.NEGATIVE_INFINITY
      lastStatusSeq = status.seq
      const navigate = status.navigate
      // 最新状态里没有这个页面该切的请求（已处理、过期，或 Host 改成只切别的页面）：之前待切的也作废。
      if (navigate === null || navigate.seq <= handledSeq || navigate.ageMs >= maxAgeMs) {
        pending = null
        return
      }
      attempt(navigate.seq, navigate.target, now() + maxAgeMs - navigate.ageMs)
    },
    retry: () => {
      if (pending === null) return
      if (now() >= pending.expiresAt) {
        pending = null
        return
      }
      attempt(pending.seq, pending.target, pending.expiresAt)
    },
  }
}

// ───────────────────────────── 页面状态上报 ─────────────────────────────

export interface ClientStateReporter {
  /** 上报一次当前状态（启动时、界面语言切换时、页面可见性变化时调用）。 */
  readonly report: () => void
  readonly dispose: () => void
}

/**
 * 页面状态上报（design-spec 12：dsh 没有语言偏好时 Host 用页面上报的生效语言；Host 也靠可见性决定导航发给哪个页面）。
 * 同一时间只有一个请求在途，在途期间的新变化合并成一次，回来后再按最新状态发：两个请求并发时 Host 可能后收到旧的那个，
 * 用旧值覆盖新值。上报失败不重试，下一次变化时会再报。在途的请求最多挂 POST_GUARD_MS（createApi 的兜底超时），
 * 不会因为一个卡住的连接让之后的上报全部停下。
 */
export function createClientStateReporter(options: {
  readonly api: Pick<DaybookApi, 'clientState'>
  /** 发送时才读取，保证发出去的是最新状态。 */
  readonly read: () => ClientStateReport
}): ClientStateReporter {
  let sending = false
  let queued = false
  let disposed = false

  const settle = (): void => {
    sending = false
    if (queued && !disposed) {
      queued = false
      send()
    }
  }

  const send = (): void => {
    if (disposed) return
    if (sending) {
      queued = true
      return
    }
    sending = true
    let pending: Promise<unknown>
    try {
      pending = options.api.clientState(options.read())
    } catch {
      // 读不到状态（例如 locale 服务正在重新加载）或请求同步抛错：这次不发，标志复位，下一次变化时再报。
      sending = false
      return
    }
    pending.then(settle, settle)
  }

  return {
    report: send,
    dispose: () => {
      disposed = true
      queued = false
    },
  }
}

/** 每个页面一个随机 id（16 字节，32 位十六进制）。不用 crypto.randomUUID：浏览器在非安全来源（局域网 HTTP 页面）上不提供它。 */
export function createClientId(fill: (bytes: Uint8Array<ArrayBuffer>) => void = (bytes) => {
  crypto.getRandomValues(bytes)
}): string {
  const bytes = new Uint8Array(16)
  fill(bytes)
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}
