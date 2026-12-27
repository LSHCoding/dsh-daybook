// Host 一侧的 socket 客户端：连接小程序的端点，完成双向 HMAC 认证，之后实现 src/link.ts 的 AppConnection
// （design-spec 5.4、5.5、6、13；审查 SEC-01、SEC-18）。
//
// - 传输：node:net 连 Unix 域套接字 / Windows 命名管道；帧是 shared/ndjson.ts 的 NDJSON，请求配对用 shared/rpc.ts 的 RpcPeer。
//   socket 一创建就挂 error 监听：对方断开时的 ECONNRESET、连不上时的 ENOENT 都不能变成未捕获的异常（会让整个 dsh 退出）。
// - 认证（第 6 节）：hello 带新的 32 字节 hostNonce → 小程序回 appNonce 和 appProof → 用自己读到的口令核对 appProof
//   （timingSafeEqual），对不上就立即断开，**在此之前不发任何别的消息**：认证完成前收到的请求和通知一律先放着，不回复、不分发，
//   认证通过才按顺序交给 RpcPeer；认证失败就连同连接一起丢掉。这一步挡住「别的进程抢注端点、冒充小程序骗取带口令的地址或代发会话」。
//   然后发 auth（hostProof），拿到 hostId。HMAC 的密钥是口令文件里的十六进制文本本身（按 UTF-8 取字节），证明是小写十六进制。
// - 认证前单帧不超过 64 KiB（自己数这一行的字节，不等换行），收到坏帧就断开；认证后单帧上限 16 MiB，坏帧只计数。
// - 握手（连上 + hello + auth）15 秒内没完成就断开，交给调用方按 5.4 判断是否卡死。
// - 认证后：把调用方给的 AppRequestHandlers 注册为 coach.start、gen.*、agent.*、dsh.open 的处理函数（拿到的是这条连接），
//   小程序的通知（bye、app.state、smoke.report）交给调用方分发；每 10 秒 ping 一次、5 秒超时，连续 3 次不回按「失去连接」处理
//   （小程序报告忙时只记录，审查 SEC-18）；每条连接一个 AbortSignal，断开时中止。
// 口令、nonce、证明一律不写日志（第 14 节）。
//
// 写缓冲上限、管道和 socket 一创建就挂 error 监听、只有第一个「失去连接」的信号生效、同一时间只有一个 ping 在途这几处做法
// 改编自 dsh-promptx 的 src/companion/supervisor.ts（同一维护者，MIT），它又参照 Azetus/dsh-quorfloat（MIT，
// Copyright (c) 2026 Azetus）的 src/host/supervisor.ts 和 src/bridge/channel.ts。

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'

import { background, silentLogger, type HostLogger } from '../background.ts'
import type { AppConnection, AppRequestHandlers } from '../link.ts'
import { DaybookError, toErrorInfo, type ErrorInfo } from '../shared/errors.ts'
import { encodeFrame, FrameDecoder, type FrameRejection } from '../shared/ndjson.ts'
import {
  APP_TO_HOST_NOTIFICATIONS,
  appProofMessage,
  DEFAULT_REQUEST_TIMEOUT_MS,
  hostProofMessage,
  MAX_FRAME_BYTES,
  PING_INTERVAL_MS,
  PING_TIMEOUT_MS,
  PRE_AUTH_MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  RPC_ERROR,
  type AppState,
  type AppToHostNotifications,
  type AppToHostRequests,
  type ByeReason,
  type HelloParams,
  type HelloResult,
  type HostToAppNotifications,
  type HostToAppRequests,
} from '../shared/protocol.ts'
import { RpcError, RpcPeer } from '../shared/rpc.ts'
import { v, validate } from '../shared/validate.ts'
import { errnoCode, errorDetail } from './process-utils.ts'
import { compareHostToApp, type VersionRelation } from '../shared/version.ts'

export type HostPeer = RpcPeer<HostToAppRequests, HostToAppNotifications, AppToHostRequests, AppToHostNotifications>

/**
 * 写给小程序、它还没读走的数据超过这么多，就按通道失效处理：它卡住了，再写只会让 Host 的内存一直涨。
 * 取单帧上限的两倍：一个合法的大帧（例如装着全文的 gen.event done）还没送完时，紧跟着的下一帧不能因此断开连接。
 */
export const MAX_PENDING_WRITE_BYTES = 2 * MAX_FRAME_BYTES
/** 认证完成前最多暂存这么多条对方发来的请求和通知；正常的小程序认证前一条也不会发。 */
const MAX_QUEUED_FRAMES = 32
/** 本地关闭时等已写出的帧（例如 host.bye）送完的时间，之后强制断开。 */
const CLOSE_GRACE_MS = 1_000
/** 坏帧只计数，前 20 个记日志。 */
const REJECTED_FRAME_LOG_LIMIT = 20
const HEX_64 = /^[0-9a-f]{64}$/
const NONCE_BYTES = 32
const BYE_REASONS: readonly ByeReason[] = ['user-quit', 'shutdown', 'restart', 'update', 'runtime-delete']
/**
 * 认证完成前对方给的错误信息（例如 -32001 的 detail）还不知道是谁写的：只保留这些字符、这么长的部分，其余不进日志和配置页。
 * 真实的小程序写的是「app protocol 1, app version 0.1.0」这样的说明。
 */
const SAFE_DETAIL = /^[A-Za-z0-9 .,:;_()+/-]{1,120}$/
/** RpcPeer 报告的问题里带对方给的方法名：只留方法名里会出现的字符，免得换行之类的东西进日志。 */
const UNSAFE_PROBLEM_CHARS = /[^A-Za-z0-9 _.:/@+-]/g

export interface ClientTimings {
  /** 连上、hello、auth 合计的上限（design-spec 5.4「握手 15 秒没有回复」）。 */
  handshakeMs: number
  requestTimeoutMs: number
  pingIntervalMs: number
  pingTimeoutMs: number
  /** 连续这么多次 ping 不回按失去连接处理。 */
  pingMissLimit: number
}

export const CLIENT_TIMINGS: Readonly<ClientTimings> = {
  handshakeMs: 15_000,
  requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
  pingIntervalMs: PING_INTERVAL_MS,
  pingTimeoutMs: PING_TIMEOUT_MS,
  pingMissLimit: 3,
}

/**
 * 连接失败的种类，调用方据此决定下一步（design-spec 5.5）：
 * - unreachable：连不上端点（没在监听、被拒绝）；timeout：握手 15 秒没完成；closed：握手途中对方断开或发来坏帧——
 *   这三种都可能是小程序卡死或已退出，按 5.4 判断；
 * - auth：appProof 对不上、或小程序回 -32011（证明不对）——重读一次口令再试，仍失败就显示「小程序身份校验失败」，不进入卡死接管；
 * - protocol：协议版本不兼容（-32001）或 hello 的回复格式不对——重启解决不了，停在失败。
 */
export type ConnectFailure = 'unreachable' | 'timeout' | 'closed' | 'auth' | 'protocol'

export class ConnectError extends Error {
  readonly kind: ConnectFailure
  readonly info: ErrorInfo

  constructor(kind: ConnectFailure, info: ErrorInfo) {
    super(info.detail === undefined ? `${kind}: ${info.code}` : `${kind}: ${info.code}: ${info.detail}`)
    this.name = 'ConnectError'
    this.kind = kind
    this.info = info
  }
}

/** 连接断开的原因。bye：小程序先发了 bye；heartbeat-lost：连续 ping 不回；local：Host 自己关的；lost：没有 bye 就断了。 */
export interface CloseInfo {
  reason: 'bye' | 'heartbeat-lost' | 'local' | 'lost'
  bye?: ByeReason
  error: ErrorInfo
}

export interface ConnectOptions {
  /** 连接序号（AppConnection.id）。 */
  id: number
  endpoint: string
  /** run/token 里的口令（只在内存里用来算 HMAC）。 */
  token: string
  /** hello 的参数，hostNonce 由这里生成。 */
  hello: Omit<HelloParams, 'hostNonce'>
  /** 发现文件里的小程序 pid。 */
  appPid: number | null
  handlers: AppRequestHandlers
  /** 认证后小程序发来的通知（已按形状校验）。 */
  onNotification?: <M extends keyof AppToHostNotifications>(
    method: M,
    params: AppToHostNotifications[M],
    connection: CompanionConnection,
  ) => void
  /** 小程序报告正在做长操作：期间 ping 不回只记录、不判定失去连接（审查 SEC-18）。 */
  isBusy?: () => boolean
  logger?: HostLogger
  timings?: Partial<ClientTimings>
  signal?: AbortSignal
  /** 测试时替换 nonce 的生成。 */
  randomHex?: (bytes: number) => string
}

/** HMAC-SHA256(token, message) 的小写十六进制。token 是口令文件里的十六进制文本本身（按 UTF-8 取字节），不先解码。 */
export function proofHex(token: string, message: string): string {
  return createHmac('sha256', token).update(message, 'utf8').digest('hex')
}

/** 常数时间比较证明；actual 不是 64 位小写十六进制时直接不等（timingSafeEqual 要求等长，而 actual 来自对方）。 */
export function proofMatches(expectedHex: string, actual: unknown): boolean {
  if (typeof actual !== 'string' || !HEX_64.test(actual) || !HEX_64.test(expectedHex)) return false
  return timingSafeEqual(Buffer.from(expectedHex, 'hex'), Buffer.from(actual, 'hex'))
}

const HELLO_RESULT = v.object({
  protocol: v.number({ integer: true, min: 0 }),
  appVersion: v.string({ max: 64 }),
  appBuild: v.string({ max: 128 }),
  instanceId: v.string({ max: 128 }),
  appNonce: v.string({ pattern: HEX_64 }),
  appProof: v.string({ pattern: HEX_64 }),
}, { exact: false })

const AUTH_RESULT = v.object({ hostId: v.string({ min: 1, max: 128 }) }, { exact: false })

const ERROR_INFO = v.object({ code: v.string({ min: 1, max: 100 }), detail: v.optional(v.string({ max: 300 })) }, { exact: false })

const APP_STATE = v.object({
  shortcuts: v.array(v.object({
    command: v.literal('capture', 'main', 'compose'),
    accelerator: v.string({ max: 200 }),
    registered: v.boolean(),
    error: v.optional(ERROR_INFO),
    warning: v.optional(ERROR_INFO),
  }, { exact: false }), { max: 16 }),
  hosts: v.array(v.object({
    profile: v.string({ max: 200 }),
    hostVersion: v.string({ max: 64 }),
    active: v.boolean(),
  }, { exact: false }), { max: 64 }),
  busy: v.boolean(),
  updateAvailable: v.boolean(),
}, { exact: false })

const WINDOW_FLAGS = v.object({ main: v.boolean(), capture: v.boolean() }, { exact: false })

const SMOKE_REPORT = v.object({
  dbVersion: v.number({ integer: true, min: 0 }),
  sqliteSelfCheck: v.boolean(),
  windows: WINDOW_FLAGS,
  rendererReady: WINDOW_FLAGS,
  tray: v.boolean(),
  captureShowMs: v.nullable(v.number({ min: 0 })),
  captureFocusIssue: v.optional(v.nullable(v.literal('ui-no-report', 'os-no-focus'))),
}, { exact: false })

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function projectError(info: ErrorInfo): ErrorInfo {
  return info.detail === undefined ? { code: info.code } : { code: info.code, detail: info.detail }
}

/**
 * 校验小程序推来的 app.state，并按 Host 认识的字段投影一遍（同 D36 的做法）：它会原样进配置页的状态，
 * 新版小程序多出来的字段、不认识的东西不往页面上带。不合格时返回 null。
 */
export function projectAppState(raw: unknown): AppState | null {
  if (validate(APP_STATE, raw) !== null) return null
  const state = raw as AppState
  return {
    shortcuts: state.shortcuts.map((shortcut) => {
      const item: AppState['shortcuts'][number] = { command: shortcut.command, accelerator: shortcut.accelerator, registered: shortcut.registered }
      if (shortcut.error !== undefined) item.error = projectError(shortcut.error)
      if (shortcut.warning !== undefined) item.warning = projectError(shortcut.warning)
      return item
    }),
    hosts: state.hosts.map(host => ({ profile: host.profile, hostVersion: host.hostVersion, active: host.active })),
    busy: state.busy,
    updateAvailable: state.updateAvailable,
  }
}

/** 认证完成前对方给的 detail：只在全是安全字符时保留（SAFE_DETAIL）。 */
function safeDetail(detail: string | undefined): { detail?: string } {
  return detail !== undefined && SAFE_DETAIL.test(detail) ? { detail } : {}
}

/** 回复帧（有 id、没有 method）：认证前只把这种交给 RpcPeer。 */
function isResponse(message: unknown): boolean {
  return isRecord(message) && typeof message.method !== 'string' && (typeof message.id === 'number' || typeof message.id === 'string')
}

/** 一条认证过的连接。 */
export class CompanionConnection implements AppConnection {
  readonly id: number
  readonly signal: AbortSignal
  readonly app: { appVersion: string; appBuild: string; instanceId: string; pid: number | null }
  /** 小程序给这条连接分配的 ID。 */
  readonly hostId: string
  /** 小程序的协议版本。 */
  readonly protocol: number
  /** 协议版本和 Host 一致；不一致时工具和 AI 入口在这个 Host 上不可用（design-spec 5.8）。 */
  readonly compatible: boolean
  /** 和本 Host 的插件版本、构建哈希相比（design-spec 5.8）。 */
  readonly relation: VersionRelation
  readonly #session: Session

  constructor(session: Session, init: { hello: HelloResult; hostId: string; appPid: number | null; relation: VersionRelation }) {
    this.#session = session
    this.id = session.id
    this.signal = session.abort.signal
    this.app = { appVersion: init.hello.appVersion, appBuild: init.hello.appBuild, instanceId: init.hello.instanceId, pid: init.appPid }
    this.hostId = init.hostId
    this.protocol = init.hello.protocol
    this.compatible = init.hello.protocol === PROTOCOL_VERSION
    this.relation = init.relation
  }

  /** 已断开，或者 Host 自己已经关了它（还在把最后几帧送完）。 */
  get closed(): boolean {
    return this.#session.phase === 'closed' || this.#session.closing
  }

  request<M extends keyof HostToAppRequests>(
    method: M,
    params: HostToAppRequests[M]['params'],
    options?: { timeoutMs?: number },
  ): Promise<HostToAppRequests[M]['result']> {
    return this.#session.peer.request(method, params, options ?? {})
  }

  notify<M extends keyof HostToAppNotifications>(method: M, params: HostToAppNotifications[M]): void {
    this.#session.peer.notify(method, params)
  }

  /** 已注册处理函数的方法名（测试核对方法表）。 */
  handledMethods(): string[] {
    return this.#session.peer.handledMethods()
  }

  /** 连接断开时调用（已断开时立即调用）。返回取消订阅的函数。 */
  onClose(listener: (info: CloseInfo) => void): () => void {
    return this.#session.onClose(listener)
  }

  /**
   * 本地关闭：已写出的帧（例如 host.bye）先送完再断开。signal 立即中止、在途请求立即失败，之后到达的消息一律丢弃，
   * 不用等对方确认断开（最多 1 秒）：绑定在这条连接上的生成任务要马上停下（design-spec 10.10）。
   */
  close(): void {
    this.#session.closeLocally()
  }
}

type Phase = 'connecting' | 'handshaking' | 'authenticated' | 'closed'

/** 一次连接的全部状态。认证前由 connectApp 驱动，认证后由 CompanionConnection 对外。 */
class Session {
  readonly id: number
  readonly abort = new AbortController()
  readonly peer: HostPeer
  readonly #socket: Socket
  readonly #decoder: FrameDecoder
  readonly #logger: HostLogger
  readonly #timings: ClientTimings
  readonly #isBusy: () => boolean
  readonly #closeListeners = new Set<(info: CloseInfo) => void>()
  readonly #queued: unknown[] = []
  phase: Phase = 'connecting'
  /** socket 已经连上（区分「连不上端点」和「握手途中断开」）。 */
  connected = false
  #lineBytes = 0
  #rejected = 0
  /** 认证前出问题的原因（断开后据此拒绝握手）。 */
  #failure: ConnectError | null = null
  #connectError: string | null = null
  #bye: ByeReason | null = null
  #local = false
  #heartbeatLost = false
  #closeInfo: CloseInfo | null = null
  #pingTimer: NodeJS.Timeout | undefined
  #pingInFlight = false
  #misses = 0
  #graceTimer: NodeJS.Timeout | undefined
  #onHandshakeClosed: (() => void) | null = null

  constructor(id: number, socket: Socket, options: { logger: HostLogger; timings: ClientTimings; isBusy: () => boolean }) {
    this.id = id
    this.#socket = socket
    this.#logger = options.logger
    this.#timings = options.timings
    this.#isBusy = options.isBusy
    this.peer = new RpcPeer({
      defaultTimeoutMs: options.timings.requestTimeoutMs,
      send: (message) => {
        this.#write(message)
      },
      onProblem: (problem) => {
        // problem 只是固定的原因和方法名，不含参数；方法名是对方给的，去掉方法名里不会出现的字符再记。
        this.#logger.debug('companion channel: %s', problem.replace(UNSAFE_PROBLEM_CHARS, '_').slice(0, 200))
      },
    })
    this.#decoder = new FrameDecoder({
      maxFrameBytes: MAX_FRAME_BYTES,
      onFrame: (message) => {
        this.#onFrame(message)
      },
      onReject: (reason) => {
        this.#onReject(reason)
      },
    })
    socket.on('data', (chunk: Buffer) => {
      this.#guard('data', () => {
        this.#onData(chunk)
      })
    })
    socket.on('end', () => {
      this.#decoder.end()
    })
    socket.on('close', () => {
      this.#guard('close', () => {
        this.#onClose()
      })
    })
  }

  /** 认证前的失败：记下原因、立即断开（不再发任何消息）。 */
  fail(error: ConnectError): void {
    if (this.#failure === null) this.#failure = error
    this.#destroy()
  }

  connectFailed(code: string | null): void {
    this.#connectError = code
  }

  /** 握手期间连接断开时调用（让 connectApp 立即拒绝，而不是等到超时）。 */
  whenClosedDuringHandshake(listener: () => void): void {
    this.#onHandshakeClosed = listener
  }

  failure(): ConnectError {
    if (this.#failure !== null) return this.#failure
    if (!this.connected) return new ConnectError('unreachable', { code: 'daybook/channel/closed', detail: this.#connectError ?? 'not connected' })
    return new ConnectError('closed', { code: 'daybook/channel/closed', detail: 'closed during the handshake' })
  }

  /** 认证通过：把暂存的请求和通知按到达顺序交给 RpcPeer，开始心跳。 */
  authenticated(): void {
    this.phase = 'authenticated'
    // 关闭事件总是异步到达，这个循环里阶段不会变。
    for (const message of this.#queued.splice(0)) this.peer.receive(message)
    this.#startHeartbeat()
  }

  onClose(listener: (info: CloseInfo) => void): () => void {
    if (this.#closeInfo !== null) {
      listener(this.#closeInfo)
      return () => undefined
    }
    this.#closeListeners.add(listener)
    return () => {
      this.#closeListeners.delete(listener)
    }
  }

  /** 记下 bye 的原因：之后的断开按「小程序先说了再见」处理。 */
  sawBye(reason: ByeReason): void {
    this.#bye = reason
  }

  /** Host 自己已经关了这条连接（closeLocally），socket 还在把最后几帧送完。 */
  get closing(): boolean {
    return this.#local
  }

  closeLocally(): void {
    if (this.phase === 'closed' || this.#local) return
    this.#local = true
    this.#stopHeartbeat()
    // 先结束 socket 的写端：已经写出的帧（host.bye）照样送达。再让在途请求失败、中止 signal，不等对方确认断开。
    try {
      this.#socket.end()
    } catch {
      this.#destroy()
    }
    this.peer.close({ code: 'daybook/channel/closed' })
    this.abort.abort(new DaybookError('daybook/channel/closed'))
    if (this.#socket.destroyed) return
    this.#graceTimer = setTimeout(() => {
      this.#destroy()
    }, CLOSE_GRACE_MS)
    this.#graceTimer.unref()
  }

  #destroy(): void {
    this.#socket.destroy()
  }

  #write(message: unknown): void {
    const socket = this.#socket
    // RpcPeer 约定：传输已关闭时抛出，请求随即以 channel/closed 失败。
    if (this.phase === 'closed' || socket.destroyed || !socket.writable) throw new DaybookError('daybook/channel/closed')
    if (socket.writableLength > MAX_PENDING_WRITE_BYTES) {
      // 小程序没在读（卡死、停在断点上）。放到微任务里断开：这里在 RpcPeer 的 request / notify 调用栈里，直接关闭会重入。
      queueMicrotask(() => {
        this.#guard('overflow', () => {
          this.#logger.warn('companion connection %d: write buffer full; disconnecting', this.id)
          this.#destroy()
        })
      })
      throw new DaybookError('daybook/channel/closed', 'write buffer full')
    }
    socket.write(encodeFrame(message))
  }

  /**
   * 认证前逐行喂给解码器，同时自己数这一行的字节：超过 64 KiB 不等换行立即断开（对方可能根本不发换行）。
   * 认证后整块交给解码器（单帧 16 MiB，超长帧丢弃到下一个换行，不断开）。
   */
  #onData(chunk: Buffer): void {
    // Host 自己关了连接之后到达的消息不再处理（例如在途的 coach.start 不能在插件卸载后才开始执行）。
    if (this.phase === 'closed' || this.#failure !== null || this.#local) return
    if (this.phase === 'authenticated') {
      this.#decoder.push(chunk)
      return
    }
    let offset = 0
    while (offset < chunk.length) {
      const newline = chunk.indexOf(0x0a, offset)
      const lineEnd = newline === -1 ? chunk.length : newline
      this.#lineBytes += lineEnd - offset
      if (this.#lineBytes > PRE_AUTH_MAX_FRAME_BYTES) {
        this.#logger.warn('companion connection %d: oversized frame before authentication', this.id)
        this.fail(new ConnectError('closed', { code: 'daybook/channel/closed', detail: 'oversized frame before authentication' }))
        return
      }
      const next = newline === -1 ? chunk.length : newline + 1
      this.#decoder.push(chunk.subarray(offset, next))
      if (newline !== -1) this.#lineBytes = 0
      offset = next
      // fail() 只是销毁 socket，关闭事件稍后才到：已经判定失败就不再处理这块剩下的数据。
      // 用方法读：解码器的回调会改它，直接比较字段会被类型收窄判为「不可能」。
      if (this.#failed()) return
    }
  }

  #failed(): boolean {
    return this.#failure !== null
  }

  #onFrame(message: unknown): void {
    if (this.phase === 'closed' || this.#failure !== null || this.#local) return
    if (this.phase === 'authenticated' || isResponse(message)) {
      this.peer.receive(message)
      return
    }
    // 认证前对方发来的请求和通知：不回复、不分发，先放着；认证通过再按顺序处理，认证失败就随连接丢掉。
    if (this.#queued.length >= MAX_QUEUED_FRAMES) {
      this.fail(new ConnectError('closed', { code: 'daybook/channel/closed', detail: 'too many messages before authentication' }))
      return
    }
    this.#queued.push(message)
  }

  #onReject(reason: FrameRejection): void {
    if (this.phase === 'authenticated') {
      this.#rejected += 1
      if (this.#rejected <= REJECTED_FRAME_LOG_LIMIT) this.#logger.debug('companion connection %d: bad frame (%s)', this.id, reason)
      return
    }
    if (this.phase === 'closed' || this.#failure !== null) return
    this.#logger.warn('companion connection %d: bad frame before authentication (%s)', this.id, reason)
    this.fail(new ConnectError('closed', { code: 'daybook/channel/closed', detail: `bad frame before authentication: ${reason}` }))
  }

  #startHeartbeat(): void {
    this.#pingTimer = setInterval(() => {
      if (this.#pingInFlight || this.phase !== 'authenticated') return
      this.#pingInFlight = true
      background(this.#ping(), this.#logger, 'companion heartbeat')
    }, this.#timings.pingIntervalMs)
    this.#pingTimer.unref()
  }

  #stopHeartbeat(): void {
    clearInterval(this.#pingTimer)
    this.#pingTimer = undefined
  }

  async #ping(): Promise<void> {
    try {
      await this.peer.request('ping', {}, { timeoutMs: this.#timings.pingTimeoutMs })
      this.#misses = 0
    } catch {
      // 通道已经断了：交给关闭的处理流程，这里不算心跳失败。
      if (this.phase !== 'authenticated') return
      if (this.#isBusy()) {
        // 小程序在做长操作（恢复、全量清除、整库备份）：只记录，不判定（审查 SEC-18）。
        this.#logger.debug('companion connection %d: ping missed while the companion is busy', this.id)
        return
      }
      this.#misses += 1
      this.#logger.debug('companion connection %d: missed heartbeat %d/%d', this.id, this.#misses, this.#timings.pingMissLimit)
      if (this.#misses >= this.#timings.pingMissLimit) {
        this.#heartbeatLost = true
        this.#logger.warn('companion connection %d: %d heartbeats missed; disconnecting', this.id, this.#misses)
        this.#destroy()
      }
    } finally {
      this.#pingInFlight = false
    }
  }

  #onClose(): void {
    if (this.phase === 'closed') return
    const wasAuthenticated = this.phase === 'authenticated'
    this.phase = 'closed'
    this.#stopHeartbeat()
    clearTimeout(this.#graceTimer)
    this.#decoder.end()
    this.#queued.length = 0
    let info: CloseInfo
    if (this.#local) info = { reason: 'local', error: { code: 'daybook/channel/closed' } }
    else if (this.#bye !== null) info = { reason: 'bye', bye: this.#bye, error: { code: 'daybook/channel/closed', detail: `bye ${this.#bye}` } }
    else if (this.#heartbeatLost) info = { reason: 'heartbeat-lost', error: { code: 'daybook/companion/heartbeat-lost' } }
    else info = { reason: 'lost', error: { code: 'daybook/companion/exited' } }
    this.#closeInfo = info
    this.peer.close({ code: 'daybook/channel/closed' })
    this.abort.abort(new DaybookError('daybook/channel/closed'))
    if (!wasAuthenticated) {
      this.#onHandshakeClosed?.()
      return
    }
    for (const listener of [...this.#closeListeners]) {
      try {
        listener(info)
      } catch (error) {
        this.#logger.warn('companion close listener failed: %s', errorDetail(error))
      }
    }
    this.#closeListeners.clear()
  }

  /** 事件监听里调用别的代码时兜底：Host 里任何未捕获的异常都会让整个 dsh 退出。 */
  #guard(label: string, body: () => void): void {
    try {
      body()
    } catch (error) {
      this.#logger.warn('companion connection %s handler failed: %s', label, errorDetail(error))
    }
  }
}

/**
 * 连接小程序并完成双向认证，返回认证过的连接。失败时以 ConnectError 拒绝（signal 中止时以中止原因拒绝）。
 * 调用方在调用之前已经核对过发现文件和 socket 属主（discovery.ts）。
 */
export async function connectApp(options: ConnectOptions): Promise<CompanionConnection> {
  const timings: ClientTimings = { ...CLIENT_TIMINGS, ...options.timings }
  const logger = options.logger ?? silentLogger
  const randomHex = options.randomHex ?? ((bytes: number) => randomBytes(bytes).toString('hex'))
  options.signal?.throwIfAborted()

  let socket: Socket
  try {
    socket = createConnection({ path: options.endpoint })
  } catch (error) {
    throw new ConnectError('unreachable', { code: 'daybook/channel/closed', detail: errnoCode(error) ?? errorDetail(error) })
  }
  // 第一件事：挂 error 监听（连不上时的 ENOENT、ECONNREFUSED，对方断开时的 ECONNRESET、EPIPE）。真正的处理在 close 里。
  let session: Session | null = null
  socket.on('error', (error) => {
    session?.connectFailed(errnoCode(error) ?? 'error')
  })
  session = new Session(options.id, socket, { logger, timings, isBusy: options.isBusy ?? (() => false) })
  const current = session

  const { promise: closedEarly, reject: rejectClosed } = Promise.withResolvers<never>()
  closedEarly.catch(() => undefined)
  current.whenClosedDuringHandshake(() => {
    rejectClosed(current.failure())
  })
  const timer = setTimeout(() => {
    current.fail(new ConnectError('timeout', { code: 'daybook/companion/handshake-timeout' }))
  }, timings.handshakeMs)
  timer.unref()
  const onAbort = (): void => {
    current.fail(new ConnectError('closed', { code: 'daybook/channel/closed', detail: 'aborted' }))
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    await Promise.race([closedEarly, new Promise<void>((resolve) => {
      socket.once('connect', () => {
        resolve()
      })
    })])
    current.connected = true
    current.phase = 'handshaking'
    const hostNonce = randomHex(NONCE_BYTES)
    let hello: HelloResult
    try {
      hello = await Promise.race([closedEarly, current.peer.request('hello', { ...options.hello, hostNonce }, { timeoutMs: timings.handshakeMs })])
    } catch (error) {
      throw handshakeError(current, error)
    }
    // 先核对 nonce 和证明的格式与内容，再看别的字段：对不上就断开，之前不发任何别的消息（design-spec 6 第 3 步）。
    const raw: unknown = hello
    const appNonce = isRecord(raw) ? raw.appNonce : undefined
    const appProof = isRecord(raw) ? raw.appProof : undefined
    if (typeof appNonce !== 'string' || !HEX_64.test(appNonce) || !proofMatches(proofHex(options.token, appProofMessage(hostNonce, appNonce)), appProof)) {
      const failure = new ConnectError('auth', { code: 'daybook/channel/proof-mismatch' })
      current.fail(failure)
      throw failure
    }
    if (validate(HELLO_RESULT, raw) !== null) {
      const failure = new ConnectError('protocol', { code: 'daybook/companion/protocol-mismatch', detail: 'invalid hello result' })
      current.fail(failure)
      throw failure
    }
    let hostId: string
    try {
      const auth: unknown = await Promise.race([
        closedEarly,
        current.peer.request('auth', { hostProof: proofHex(options.token, hostProofMessage(hostNonce, appNonce)) }, { timeoutMs: timings.handshakeMs }),
      ])
      if (validate(AUTH_RESULT, auth) !== null || !isRecord(auth) || typeof auth.hostId !== 'string') {
        throw new ConnectError('protocol', { code: 'daybook/companion/protocol-mismatch', detail: 'invalid auth result' })
      }
      hostId = auth.hostId
    } catch (error) {
      throw handshakeError(current, error)
    }
    const relation = compareHostToApp(
      { version: options.hello.hostVersion, build: options.hello.hostBuild },
      { version: hello.appVersion, build: hello.appBuild },
    )
    const connection = new CompanionConnection(current, { hello, hostId, appPid: options.appPid, relation })
    registerHandlers(current.peer, options.handlers, connection)
    registerNotifications(current, connection, options.onNotification, logger)
    current.authenticated()
    return connection
  } catch (error) {
    current.fail(error instanceof ConnectError ? error : new ConnectError('closed', toErrorInfo(error, 'daybook/channel/closed')))
    if (options.signal?.aborted === true) throw options.signal.reason instanceof Error ? options.signal.reason : new Error('aborted')
    throw error instanceof ConnectError ? error : current.failure()
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * 握手请求失败时的归类：-32001 协议不兼容；-32602、-32601（小程序不认这条 hello：新版小程序要求的字段旧版 Host 没有给，
 * 或者对方根本不是 daybook）同样按不兼容处理，重启解决不了；-32011 证明不对；其余按连接断开或超时。
 * 这时还没核对过对方的证明，它给的 detail 只按 SAFE_DETAIL 留下安全的部分。
 */
function handshakeError(session: Session, error: unknown): ConnectError {
  if (error instanceof ConnectError) return error
  if (error instanceof RpcError) {
    const code = error.rpcCode
    if (code === RPC_ERROR.protocolMismatch || code === RPC_ERROR.invalidParams || code === RPC_ERROR.methodNotFound) {
      const failure = new ConnectError('protocol', { code: 'daybook/companion/protocol-mismatch', ...safeDetail(error.info.detail) })
      session.fail(failure)
      return failure
    }
    if (error.rpcCode === RPC_ERROR.unauthenticated) {
      const failure = new ConnectError('auth', { code: 'daybook/channel/proof-mismatch' })
      session.fail(failure)
      return failure
    }
    if (error.rpcCode === RPC_ERROR.timeout) {
      const failure = new ConnectError('timeout', { code: 'daybook/companion/handshake-timeout' })
      session.fail(failure)
      return failure
    }
  }
  return session.failure()
}

function registerHandlers(peer: HostPeer, handlers: AppRequestHandlers, connection: CompanionConnection): void {
  // 逐个写出来（而不是遍历方法表）：每个处理函数的参数和返回值类型都由方法表约束。测试核对注册的方法与 APP_TO_HOST_REQUESTS 一致。
  peer.handle('coach.start', params => handlers['coach.start'](params, connection))
  peer.handle('gen.start', params => handlers['gen.start'](params, connection))
  peer.handle('gen.cancel', params => handlers['gen.cancel'](params, connection))
  peer.handle('agent.send', params => handlers['agent.send'](params, connection))
  peer.handle('agent.cancel', params => handlers['agent.cancel'](params, connection))
  peer.handle('dsh.open', params => handlers['dsh.open'](params, connection))
}

function registerNotifications(
  session: Session,
  connection: CompanionConnection,
  dispatch: ConnectOptions['onNotification'],
  logger: HostLogger,
): void {
  for (const method of APP_TO_HOST_NOTIFICATIONS) {
    session.peer.on(method, (params: unknown) => {
      if (method === 'bye') {
        const reason = isRecord(params) ? params.reason : undefined
        if (typeof reason !== 'string' || !(BYE_REASONS as readonly string[]).includes(reason)) {
          logger.warn('companion connection %d: invalid bye ignored', connection.id)
          return
        }
        session.sawBye(reason as ByeReason)
        dispatch?.('bye', { reason: reason as ByeReason }, connection)
        return
      }
      if (method === 'app.state') {
        const state = projectAppState(params)
        if (state === null) {
          logger.warn('companion connection %d: invalid app.state ignored', connection.id)
          return
        }
        dispatch?.('app.state', state, connection)
        return
      }
      if (validate(SMOKE_REPORT, params) !== null) {
        logger.warn('companion connection %d: invalid smoke.report ignored', connection.id)
        return
      }
      dispatch?.('smoke.report', params as AppToHostNotifications['smoke.report'], connection)
    })
  }
}
