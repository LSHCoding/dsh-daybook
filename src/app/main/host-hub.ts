// 已认证 Host 的登记与发送目标（design-spec 5.5「多个 Host」、第 6 节「发送目标」，审查 SEC-09、SEC-12，D30）。
//
// - 每条认证过的连接一个 Host（同一个 profile 可能有两条，例如桌面版和命令行同时开着）。小程序把所有 Host 列给界面和 app.state。
// - 发送目标（开对话、生成复盘与规划）是用户选定的 profile，记在偏好里；第一次有 Host 连上时默认选它并记下。
//   选定的 profile 不在线、而别的在线时，界面写「将发送到：{profile}（不在线）」并提供切换，**从不自动换用别的 Host**：
//   材料不能静默发往另一个 profile 的模型服务。
// - 连接状态：有认证过的 Host → 已连接；最近一次是认证失败或协议不兼容 → 连接异常（带原因）；
//   Host 发了 host.bye 或连接正常关闭 → dsh 未运行，不算「需要注意」（审查 需求覆盖 7）；握手进行中 → 正在连接。
//   「最近一次」按事件先后算：认证失败之后又有已认证的 Host 离开，最近的是这次离开，失败记录随之清掉。
// - host.state 只采用当前选定的 Host 推来的值（外观、模型、材料预算）。
// - 在途的 coach.start 按对话 ID 记下发起它的连接：conversation.bindSession 只接受同一条连接（审查 SEC-12）。
//   生成任务按 jobId 记下连接：gen.event 只接受发起该任务的连接，取消后到达的一律丢弃，连接断开时以 channel/closed 失败；
//   发起它的连接发来格式不对的 done / error 时以 llm/failed 结束任务，不让它悬着等一个永远不会合格的结束事件。
// - token 用量按契约的 TokenUsage 原样转交（四个计数和可以为 null 的合计，审查 API G-2），不求和、不估算。

import { DaybookError, type ErrorInfo } from '../../shared/errors.ts'
import {
  COACH_START_TIMEOUT_MS, RPC_ERROR,
  type AppState, type AppToHostNotifications, type AppToHostRequests, type ByeReason, type GenEvent, type GenStartParams,
  type HostState, type HostToAppNotifications,
} from '../../shared/protocol.ts'
import { RpcError } from '../../shared/rpc.ts'
import type { ConnectionState, HostView, ModelInfo, TokenUsage } from '../../shared/types.ts'
import { v, validate } from '../../shared/validate.ts'
import { errorCode, type CompanionLogger } from './logger.ts'

/** hub 需要的连接能力；ipc-server.ts 的 HostConnection 实现它。 */
export interface HubConnection {
  readonly id: string
  readonly profile: string
  readonly hostVersion: string
  readonly hostBuild: string
  readonly connectedAt: number
  request<M extends keyof AppToHostRequests>(
    method: M,
    params: AppToHostRequests[M]['params'],
    options?: { timeoutMs?: number },
  ): Promise<AppToHostRequests[M]['result']>
  notify<M extends keyof AppToHostNotifications>(method: M, params: AppToHostNotifications[M]): void
}

/**
 * 连接是怎样结束的：bye（先收到 host.bye）、clean（对方正常关闭）、lost（出错断开，例如 dsh 崩溃）、local（小程序自己关的）。
 * 四种都让这个 Host 离线；只有认证失败、协议不兼容才算连接异常。
 */
export type CloseKind = 'bye' | 'clean' | 'lost' | 'local'

/** 选定的发送目标 profile 的存取（prefs.ts 提供，存在 prefs.json）。 */
export interface PreferredProfileStore {
  get: () => string | null
  set: (profile: string) => void
}

export interface HubStatus {
  connection: ConnectionState
  connectionError: ErrorInfo | null
  hosts: HostView[]
  activeHostId: string | null
  /** 用户选定过、但当前不在线的 profile；选定的 Host 在线时为 null。 */
  preferredProfile: string | null
}

export interface CoachStarted {
  sessionId: string
  model: ModelInfo | null
  hostId: string
  profile: string
}

export interface GenerationAccepted {
  model: ModelInfo | null
  hostId: string
  profile: string
}

export interface HostHubOptions {
  app: { version: string; build: string }
  preferred: PreferredProfileStore
  logger: CompanionLogger
}

/** 连接状态的判定（纯函数）。 */
export function classifyConnection(input: { authenticated: number; handshaking: number; lastFailure: ErrorInfo | null }): {
  state: ConnectionState
  error: ErrorInfo | null
} {
  if (input.authenticated > 0) return { state: 'connected', error: null }
  if (input.lastFailure !== null) return { state: 'error', error: input.lastFailure }
  if (input.handshaking > 0) return { state: 'connecting', error: null }
  return { state: 'offline', error: null }
}

// ───────────────────────────── 版本比较（design-spec 5.8） ─────────────────────────────

interface SemVer {
  core: [number, number, number]
  pre: string[]
}

const SEMVER = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function parseSemVer(text: string): SemVer | null {
  const m = SEMVER.exec(text.trim())
  if (m === null) return null
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] === undefined ? [] : m[4].split('.') }
}

function comparePre(a: string[], b: string[]): number {
  // 没有预发布标识的版本更大（1.0.0 > 1.0.0-rc.1）。
  if (a.length === 0 || b.length === 0) return b.length - a.length
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i]
    const y = b[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNum = /^\d+$/.test(x)
    const yNum = /^\d+$/.test(y)
    if (xNum && yNum) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y)
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

/** SemVer 的先后：a 新于 b 为正，旧于为负，相同为 0；认不出写法时为 null。 */
export function compareVersions(a: string, b: string): number | null {
  const x = parseSemVer(a)
  const y = parseSemVer(b)
  if (x === null || y === null) return null
  for (let i = 0; i < 3; i++) {
    const diff = (x.core[i] ?? 0) - (y.core[i] ?? 0)
    if (diff !== 0) return Math.sign(diff)
  }
  return Math.sign(comparePre(x.pre, y.pre))
}

/**
 * Host 与小程序的版本关系（design-spec 5.8）：Host 版本号更大，或版本号相同但构建哈希不同（开发中的新构建）→ host-newer，
 * 小程序据此提示「重启小窗以更新」；Host 更旧 → host-older，配置页提示升级插件。
 */
export function hostOutdated(app: { version: string; build: string }, host: { version: string; build: string }): HostView['outdated'] {
  const cmp = compareVersions(host.version, app.version)
  if (cmp === null) return null
  if (cmp > 0) return 'host-newer'
  if (cmp < 0) return 'host-older'
  return host.build !== '' && app.build !== '' && host.build !== app.build ? 'host-newer' : null
}

// ───────────────────────────── 边界校验 ─────────────────────────────

const NAME = v.string({ max: 200 })
const MODEL_INFO = v.object({ provider: NAME, model: NAME, name: NAME }, { exact: false })

// Host 推来的内容在运行时没有类型保证：逐个字段核对，多出的字段忽略（新版 Host 多推字段时旧版小程序照常工作）。
const HOST_STATE = v.object({
  materialBudget: v.number({ min: 0, integer: true }),
  appearance: v.object({ locale: v.literal('zh', 'en', null), theme: v.literal('light', 'dark', 'system') }, { exact: false }),
  model: v.object({ available: v.boolean(), name: v.nullable(v.string({ max: 200 })) }, { exact: false }),
  pagesOnline: v.number({ min: 0, integer: true }),
}, { exact: false })

const JOB_ID = v.string({ min: 1, max: 200 })
const COUNT = v.number({ min: 0 })
// 合计可以为 null：服务方没报告合计时 dsh 的 usage 里就没有它（design-spec 4.1 第 9 点），不能因此拒收整个 done。
const TOKEN_USAGE = v.object({
  inputTokens: COUNT,
  cacheReadTokens: COUNT,
  cacheWriteTokens: COUNT,
  outputTokens: COUNT,
  totalTokens: v.nullable(COUNT),
}, { exact: false })
const GEN_EVENT = v.union('type', {
  delta: v.object({ jobId: JOB_ID, type: v.literal('delta'), text: v.string() }, { exact: false }),
  done: v.object({ jobId: JOB_ID, type: v.literal('done'), text: v.string(), usage: v.nullable(TOKEN_USAGE), model: v.nullable(MODEL_INFO) }, { exact: false }),
  error: v.object({
    jobId: JOB_ID,
    type: v.literal('error'),
    error: v.object({ code: v.string({ min: 1, max: 200 }), detail: v.optional(v.string({ max: 1000 })) }, { exact: false }),
  }, { exact: false }),
})

const COACH_RESULT = v.object({ sessionId: v.string({ min: 1, max: 200 }), model: v.nullable(MODEL_INFO) }, { exact: false })
const GEN_START_RESULT = v.object({ accepted: v.literal(true), model: v.nullable(MODEL_INFO) }, { exact: false })
const DSH_OPEN_RESULT = v.object({ open: v.nullable(v.string({ max: 8192 })), navigated: v.boolean() }, { exact: false })

type Fields = Record<string, unknown>

function fields(value: unknown): Fields {
  return value as Fields
}

function modelInfo(value: unknown): ModelInfo | null {
  if (value === null) return null
  const f = fields(value)
  return { provider: f.provider as string, model: f.model as string, name: f.name as string }
}

/** 已校验过的 usage 原样复制五个字段（只取认识的字段）。 */
function tokenUsage(value: unknown): TokenUsage | null {
  if (value === null) return null
  const f = fields(value)
  return {
    inputTokens: f.inputTokens as number,
    cacheReadTokens: f.cacheReadTokens as number,
    cacheWriteTokens: f.cacheWriteTokens as number,
    outputTokens: f.outputTokens as number,
    totalTokens: f.totalTokens as number | null,
  }
}

/** 校验并复制 host.state（只取认识的字段）；不合格时返回 null。 */
export function parseHostState(raw: unknown): HostState | null {
  if (validate(HOST_STATE, raw) !== null) return null
  const f = fields(raw)
  const appearance = fields(f.appearance)
  const model = fields(f.model)
  return {
    materialBudget: f.materialBudget as number,
    appearance: { locale: appearance.locale as HostState['appearance']['locale'], theme: appearance.theme as HostState['appearance']['theme'] },
    model: { available: model.available as boolean, name: model.name as string | null },
    pagesOnline: f.pagesOnline as number,
  }
}

/** 校验并复制 gen.event；不合格时返回 null。 */
export function parseGenEvent(raw: unknown): GenEvent | null {
  if (validate(GEN_EVENT, raw) !== null) return null
  const f = fields(raw)
  const jobId = f.jobId as string
  if (f.type === 'delta') return { jobId, type: 'delta', text: f.text as string }
  if (f.type === 'done') return { jobId, type: 'done', text: f.text as string, usage: tokenUsage(f.usage), model: modelInfo(f.model) }
  const error = fields(f.error)
  const info: ErrorInfo = typeof error.detail === 'string' ? { code: error.code as string, detail: error.detail } : { code: error.code as string }
  return { jobId, type: 'error', error: info }
}

// ───────────────────────────── HostHub ─────────────────────────────

interface Entry {
  conn: HubConnection
  state: HostState | null
}

interface JobBinding {
  connId: string
  onEvent: (event: GenEvent) => void
}

export class HostHub {
  readonly #app: { version: string; build: string }
  readonly #preferred: PreferredProfileStore
  readonly #logger: CompanionLogger
  /** 按连接先后排列：同一个 profile 有多条连接时，默认用最早的那条。 */
  readonly #entries = new Map<string, Entry>()
  readonly #handshaking = new Set<string>()
  /** 用户在界面上明确选过的那条连接（同一个 profile 有多条时据此区分）。 */
  #selectedId: string | null = null
  #lastFailure: ErrorInfo | null = null
  /** 在途的 coach.start：对话 ID → 连接 ID。 */
  readonly #coach = new Map<string, string>()
  readonly #jobs = new Map<string, JobBinding>()
  #appState: Omit<AppState, 'hosts'> = { shortcuts: [], busy: false, updateAvailable: false }
  #lastPushedAppState = ''
  #lastStatus = ''
  #lastHostState = 'null'
  readonly #statusListeners = new Set<(status: HubStatus) => void>()
  readonly #hostStateListeners = new Set<(state: HostState | null) => void>()
  readonly #appStateListeners = new Set<(state: AppState) => void>()

  constructor(options: HostHubOptions) {
    this.#app = options.app
    this.#preferred = options.preferred
    this.#logger = options.logger
  }

  // ───────────── socket 服务调用的部分 ─────────────

  /** 一条连接的握手开始（hello 通过）或结束（认证完成、失败或断开）。 */
  handshake(phase: 'started' | 'ended', id: string): void {
    const before = this.#handshaking.size
    if (phase === 'started') this.#handshaking.add(id)
    else this.#handshaking.delete(id)
    if (this.#handshaking.size !== before) this.#changed()
  }

  /**
   * 认证完成的连接。还没选过发送目标时选最早连上的那个并记下：通常就是这一条；偏好被全量清除重置过、
   * 而别的 Host 一直连着时，是那个一直被当作选定目标的最早连接，和 activeHost() 报告的一致。
   */
  attach(conn: HubConnection): void {
    this.#entries.set(conn.id, { conn, state: null })
    this.#lastFailure = null
    if (this.#preferred.get() === null) this.#setPreferred(this.#entries.values().next().value?.conn.profile ?? conn.profile)
    this.#logger.info('hub.host-attached', { hostId: conn.id, profile: conn.profile, hostVersion: conn.hostVersion, hosts: this.#entries.size })
    this.#changed(conn)
  }

  detach(conn: HubConnection, how: CloseKind): void {
    const entry = this.#entries.get(conn.id)
    if (entry?.conn !== conn) return
    this.#entries.delete(conn.id)
    // 已认证的 Host 离开（不论 bye、正常关闭还是断线）是比之前的认证失败更晚的事件：没有 Host 时显示「dsh 未运行」，
    // 不能一直停在「连接异常」。别的连接之后再认证失败，authFailed 会重新记下。
    this.#lastFailure = null
    if (this.#selectedId === conn.id) this.#selectedId = null
    for (const [conversationId, connId] of this.#coach) {
      if (connId === conn.id) this.#coach.delete(conversationId)
    }
    // 在途的生成以「dsh 连接断开」失败（审查 API G-1）；之后从别的连接来的同名事件一律丢弃。
    for (const [jobId, job] of this.#jobs) {
      if (job.connId !== conn.id) continue
      this.#jobs.delete(jobId)
      this.#deliver(job, { jobId, type: 'error', error: { code: 'daybook/channel/closed' } })
    }
    this.#logger.info('hub.host-detached', { hostId: conn.id, how, hosts: this.#entries.size })
    this.#changed()
  }

  /** 认证失败（Host 的证明不对）或协议不兼容：连接状态显示「连接异常」，直到有 Host 认证成功。 */
  authFailed(error: ErrorInfo): void {
    this.#lastFailure = error
    this.#logger.warn('hub.auth-failed', { code: error.code })
    this.#changed()
  }

  notification(method: keyof HostToAppNotifications, params: unknown, conn: HubConnection): void {
    switch (method) {
      case 'host.state':
        this.#onHostState(params, conn)
        return
      case 'gen.event':
        this.#onGenEvent(params, conn)
        return
      case 'host.bye':
        // 连接随后关闭，socket 服务按 bye 归类；这里只记一笔。
        this.#logger.info('hub.host-bye', { hostId: conn.id })
        return
    }
  }

  /** conversation.bindSession 只接受同一条连接上在途的 coach.start（审查 SEC-12）。 */
  bindSessionAllowed(conversationId: string, connectionId: string): boolean {
    return this.#coach.get(conversationId) === connectionId
  }

  // ───────────── 小程序其他部分调用的部分 ─────────────

  status(): HubStatus {
    const active = this.#activeEntry()
    const { state, error } = classifyConnection({
      authenticated: this.#entries.size,
      handshaking: this.#handshaking.size,
      lastFailure: this.#lastFailure,
    })
    return {
      connection: state,
      connectionError: error,
      hosts: [...this.#entries.values()].map(entry => this.#view(entry)),
      activeHostId: active?.conn.id ?? null,
      preferredProfile: active === null ? this.#preferred.get() : null,
    }
  }

  activeHost(): HostView | null {
    const active = this.#activeEntry()
    return active === null ? null : this.#view(active)
  }

  /** 选定的 Host 推来的最新 host.state；不在线或还没推过时为 null。 */
  activeHostState(): HostState | null {
    return this.#activeEntry()?.state ?? null
  }

  /** 用户在界面上切换发送目标（app.selectHost）。 */
  selectHost(hostId: string): void {
    const entry = this.#entries.get(hostId)
    if (entry === undefined) throw new DaybookError('daybook/host/target-offline')
    this.#selectedId = hostId
    if (this.#preferred.get() !== entry.conn.profile) this.#setPreferred(entry.conn.profile)
    this.#changed()
  }

  onStatusChange(listener: (status: HubStatus) => void): () => void {
    this.#statusListeners.add(listener)
    return () => {
      this.#statusListeners.delete(listener)
    }
  }

  /** 选定 Host 的 host.state 变化（含变为 null：选定的 Host 离线）。 */
  onHostState(listener: (state: HostState | null) => void): () => void {
    this.#hostStateListeners.add(listener)
    return () => {
      this.#hostStateListeners.delete(listener)
    }
  }

  /**
   * app.state 变化（和推给 Host 的时机相同）。发现文件的 busy 靠它跟上 app.state 的 busy：
   * 入口里接成 `hub.onAppStateChange(state => publisher.setBusy(state.busy))`，第二个实例的卡死判定才看得到长操作。
   */
  onAppStateChange(listener: (state: AppState) => void): () => void {
    this.#appStateListeners.add(listener)
    return () => {
      this.#appStateListeners.delete(listener)
    }
  }

  /** 开对话（design-spec 10.3）。hostId 不传时发给选定的 Host；请求在途期间允许同一条连接的 bindSession。 */
  async startCoach(params: AppToHostRequests['coach.start']['params'], options: { hostId?: string } = {}): Promise<CoachStarted> {
    const entry = this.#target(options.hostId)
    if (this.#coach.has(params.conversationId)) throw new DaybookError('daybook/conversation/start-failed', 'conversation is already starting')
    const connId = entry.conn.id
    this.#coach.set(params.conversationId, connId)
    try {
      const result: unknown = await entry.conn.request('coach.start', params, { timeoutMs: COACH_START_TIMEOUT_MS })
      if (validate(COACH_RESULT, result) !== null) throw new DaybookError('daybook/conversation/unknown-result', 'invalid coach.start result')
      const f = fields(result)
      return { sessionId: f.sessionId as string, model: modelInfo(f.model), hostId: connId, profile: entry.conn.profile }
    } finally {
      if (this.#coach.get(params.conversationId) === connId) this.#coach.delete(params.conversationId)
    }
  }

  /**
   * 开始一次生成（复盘、规划）。先登记 jobId 再发请求：Host 可能在回复之前就开始推 gen.event。
   * 请求失败时撤销登记；超时的请求对方可能已经开始执行，顺手发一次 gen.cancel。
   */
  async startGeneration(
    params: GenStartParams,
    onEvent: (event: GenEvent) => void,
    options: { hostId?: string } = {},
  ): Promise<GenerationAccepted> {
    const entry = this.#target(options.hostId)
    if (this.#jobs.has(params.jobId)) throw new DaybookError('daybook/invalid-params', 'duplicate job id')
    const binding: JobBinding = { connId: entry.conn.id, onEvent }
    this.#jobs.set(params.jobId, binding)
    try {
      const result: unknown = await entry.conn.request('gen.start', params)
      if (validate(GEN_START_RESULT, result) !== null) throw new DaybookError('daybook/llm/failed', 'invalid gen.start result')
      return { model: modelInfo(fields(result).model), hostId: entry.conn.id, profile: entry.conn.profile }
    } catch (error) {
      if (this.#jobs.get(params.jobId) === binding) this.#jobs.delete(params.jobId)
      if (error instanceof RpcError && error.rpcCode === RPC_ERROR.timeout) {
        entry.conn.request('gen.cancel', { jobId: params.jobId }).catch(() => undefined)
      }
      throw error
    }
  }

  /** 取消生成：先撤销登记（之后到达的事件一律丢弃），再尽力通知 Host。 */
  async cancelGeneration(jobId: string): Promise<void> {
    const binding = this.#jobs.get(jobId)
    if (binding === undefined) return
    this.#jobs.delete(jobId)
    const entry = this.#entries.get(binding.connId)
    if (entry === undefined) return
    try {
      await entry.conn.request('gen.cancel', { jobId })
    } catch (error) {
      this.#logger.warn('hub.gen-cancel-failed', { error: errorCode(error) })
    }
  }

  /**
   * 打开 dsh（A-07）。profile 给出时发给这个 profile 的 Host（「在 dsh 里打开这段对话」发给对话记录里的 host_profile，
   * 需求覆盖审查 18）；不给时发给选定的 Host。
   */
  async openDsh(
    params: AppToHostRequests['dsh.open']['params'],
    options: { profile?: string | null } = {},
  ): Promise<AppToHostRequests['dsh.open']['result']> {
    let entry: Entry
    if (options.profile === undefined || options.profile === null) {
      entry = this.#target()
    } else {
      const found = [...this.#entries.values()].find(item => item.conn.profile === options.profile)
      if (found === undefined) throw new DaybookError('daybook/host/target-offline')
      entry = found
    }
    const result: unknown = await entry.conn.request('dsh.open', params)
    if (validate(DSH_OPEN_RESULT, result) !== null) throw new DaybookError('daybook/host/unavailable', 'invalid dsh.open result')
    const f = fields(result)
    return { open: f.open as string | null, navigated: f.navigated as boolean }
  }

  /** 更新 app.state 里由小程序其他部分提供的字段（快捷键、忙碌、有新版本），变化时推给所有 Host。 */
  updateAppState(patch: Partial<Omit<AppState, 'hosts'>>): void {
    this.#appState = { ...this.#appState, ...patch }
    this.#pushAppState(null)
  }

  appState(): AppState {
    const activeId = this.#activeEntry()?.conn.id ?? null
    return {
      ...this.#appState,
      hosts: [...this.#entries.values()].map(({ conn }) => ({
        profile: conn.profile,
        hostVersion: conn.hostVersion,
        active: conn.id === activeId,
      })),
    }
  }

  /** 给所有已认证的 Host 发一条通知（bye、smoke.report 等）。 */
  broadcast<M extends keyof AppToHostNotifications>(method: M, params: AppToHostNotifications[M]): void {
    for (const { conn } of this.#entries.values()) {
      try {
        conn.notify(method, params)
      } catch (error) {
        this.#logger.warn('hub.notify-failed', { method, error: errorCode(error) })
      }
    }
  }

  /** 退出前向所有 Host 发 bye（design-spec 5.7）。 */
  broadcastBye(reason: ByeReason): void {
    this.broadcast('bye', { reason })
  }

  // ───────────── 内部 ─────────────

  #setPreferred(profile: string): void {
    try {
      this.#preferred.set(profile)
    } catch (error) {
      this.#logger.warn('hub.preferred-save-failed', { error: errorCode(error) })
    }
  }

  /** 选定的 Host：偏好里的 profile 在线的那条（用户明确选过的连接优先，否则最早连上的）。从不换用别的 profile。 */
  #activeEntry(): Entry | null {
    const preferred = this.#preferred.get()
    if (preferred === null) return this.#entries.values().next().value ?? null
    if (this.#selectedId !== null) {
      const selected = this.#entries.get(this.#selectedId)
      if (selected?.conn.profile === preferred) return selected
    }
    for (const entry of this.#entries.values()) {
      if (entry.conn.profile === preferred) return entry
    }
    return null
  }

  #target(hostId?: string): Entry {
    if (hostId !== undefined) {
      const entry = this.#entries.get(hostId)
      if (entry === undefined) throw new DaybookError('daybook/host/target-offline')
      return entry
    }
    const active = this.#activeEntry()
    if (active !== null) return active
    throw new DaybookError(this.#entries.size === 0 ? 'daybook/host/offline' : 'daybook/host/target-offline')
  }

  #view(entry: Entry): HostView {
    const { conn, state } = entry
    return {
      id: conn.id,
      profile: conn.profile,
      hostVersion: conn.hostVersion,
      connectedAt: conn.connectedAt,
      outdated: hostOutdated(this.#app, { version: conn.hostVersion, build: conn.hostBuild }),
      modelAvailable: state?.model.available ?? false,
      modelName: state?.model.name ?? null,
      pagesOnline: state?.pagesOnline ?? 0,
    }
  }

  #onHostState(raw: unknown, conn: HubConnection): void {
    const state = parseHostState(raw)
    if (state === null) {
      this.#logger.warn('hub.host-state-invalid', { hostId: conn.id })
      return
    }
    const entry = this.#entries.get(conn.id)
    if (entry?.conn !== conn) return
    entry.state = state
    this.#changed()
  }

  #onGenEvent(raw: unknown, conn: HubConnection): void {
    const event = parseGenEvent(raw)
    if (event === null) {
      this.#logger.warn('hub.gen-event-invalid', { hostId: conn.id })
      this.#failMalformed(raw, conn)
      return
    }
    const binding = this.#jobs.get(event.jobId)
    // 不认识的 jobId：已取消、已结束，或者根本不是这里发起的。
    if (binding === undefined) return
    if (binding.connId !== conn.id) {
      this.#logger.warn('hub.gen-event-foreign', { hostId: conn.id })
      return
    }
    if (event.type !== 'delta') this.#jobs.delete(event.jobId)
    this.#deliver(binding, event)
  }

  /**
   * 格式不对的结束事件（done、error）：任务等不到合格的结束事件就会一直悬着（界面停在「生成中」），
   * 所以发起它的连接发来的坏结束事件按 llm/failed 结束任务。坏的 delta 只丢弃：done 里带着全文。
   * 别的连接、不认识的 jobId 照旧丢弃，不能借坏事件结束别人的任务。
   */
  #failMalformed(raw: unknown, conn: HubConnection): void {
    if (typeof raw !== 'object' || raw === null) return
    const { jobId, type } = raw as Fields
    if (typeof jobId !== 'string' || (type !== 'done' && type !== 'error')) return
    const binding = this.#jobs.get(jobId)
    if (binding === undefined || binding.connId !== conn.id) return
    this.#jobs.delete(jobId)
    this.#deliver(binding, { jobId, type: 'error', error: { code: 'daybook/llm/failed', detail: 'invalid gen.event' } })
  }

  #deliver(binding: JobBinding, event: GenEvent): void {
    try {
      binding.onEvent(event)
    } catch (error) {
      this.#logger.warn('hub.gen-listener-failed', { error: errorCode(error) })
    }
  }

  /** 状态变了：通知界面、把 app.state 推给 Host、检查选定 Host 的 host.state 是否变了。joined 是刚连上、要补发 app.state 的连接。 */
  #changed(joined: HubConnection | null = null): void {
    const status = this.status()
    const statusJson = JSON.stringify(status)
    if (statusJson !== this.#lastStatus) {
      this.#lastStatus = statusJson
      for (const listener of [...this.#statusListeners]) {
        try {
          listener(status)
        } catch (error) {
          this.#logger.warn('hub.listener-failed', { error: errorCode(error) })
        }
      }
    }
    this.#pushAppState(joined)
    const hostState = this.activeHostState()
    const hostStateJson = JSON.stringify(hostState)
    if (hostStateJson !== this.#lastHostState) {
      this.#lastHostState = hostStateJson
      for (const listener of [...this.#hostStateListeners]) {
        try {
          listener(hostState)
        } catch (error) {
          this.#logger.warn('hub.listener-failed', { error: errorCode(error) })
        }
      }
    }
  }

  /** app.state 变了就推给所有 Host 并通知订阅方；没变时只补发给刚连上的那条（「握手后和变化时推送」）。 */
  #pushAppState(joined: HubConnection | null): void {
    const state = this.appState()
    const json = JSON.stringify(state)
    if (json !== this.#lastPushedAppState) {
      this.#lastPushedAppState = json
      this.broadcast('app.state', state)
      for (const listener of [...this.#appStateListeners]) {
        try {
          listener(this.appState())
        } catch (error) {
          this.#logger.warn('hub.listener-failed', { error: errorCode(error) })
        }
      }
      return
    }
    if (joined === null) return
    try {
      joined.notify('app.state', state)
    } catch (error) {
      this.#logger.warn('hub.notify-failed', { method: 'app.state', error: errorCode(error) })
    }
  }
}
