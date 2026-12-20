// Host ↔ 小程序通道的服务端（design-spec 6、13，审查 SEC-01）：本机 socket 上的 NDJSON + JSON-RPC 2.0。
//
// 每条连接一个状态机：awaiting-hello → awaiting-auth → authenticated（或 closed）。
// - 双向 HMAC 认证，口令从不上通道：hello 带 hostNonce → 回 appNonce 和 appProof；auth 带 hostProof → 用 timingSafeEqual 核对 → 回 hostId。
//   HMAC-SHA256 的密钥是口令文件里的十六进制文本本身（按 UTF-8 字节），证明是小写十六进制；消息格式取 shared/protocol.ts 的
//   appProofMessage、hostProofMessage。Host 一侧必须按同样的方式计算。
// - 认证完成前只接受 hello、auth 两个请求，其他任何消息（包括通知、坏帧、空行）都断开连接；单帧超过 64 KiB 立即断开
//   （不等换行，自己数这一行的字节）；同时最多 8 个未认证连接，再来的直接断开；5 秒内没完成认证也断开。
// - 协议版本不一致回 -32001 并断开；hostProof 不对回 -32011 并断开；两者都告诉 hub「连接异常」。
// - 认证之后交给 shared/rpc.ts 的 RpcPeer，单帧上限 MAX_FRAME_BYTES（16 MiB，两端共用 shared/protocol.ts 的常量），
//   超长帧丢弃到下一个换行（不断开）。
// Host → 小程序的请求处理函数由外面注入（工具、范围摘要、绑定会话、显示窗口、退出、端到端），没接上的一律回
// daybook/host/unavailable；ping 默认回 {}。e2e.run 只在三个条件同时满足时注册：以 --daybook-mode=e2e 启动、
// 这条连接的 hello.e2e 为真、数据目录不是默认的 ~/.dsh/daybook（design-spec 13）。

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import { DaybookError, type ErrorInfo } from '../../shared/errors.ts'
import { encodeFrame, FrameDecoder, type FrameRejection } from '../../shared/ndjson.ts'
import {
  appProofMessage, AUTH_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS, HOST_TO_APP_NOTIFICATIONS, HOST_TO_APP_REQUESTS, hostProofMessage,
  MAX_FRAME_BYTES, MAX_UNAUTHENTICATED_CONNECTIONS, PRE_AUTH_MAX_FRAME_BYTES, PROTOCOL_VERSION, RPC_ERROR,
  type AppToHostNotifications, type AppToHostRequests, type HelloParams, type HelloResult,
  type HostToAppNotifications, type HostToAppRequests,
} from '../../shared/protocol.ts'
import { RpcPeer } from '../../shared/rpc.ts'
import { v, validate } from '../../shared/validate.ts'
import type { RunMode } from './args.ts'
import { listenEndpoint, removeEndpoint, type Endpoint } from './endpoint.ts'
import type { CloseKind, HubConnection } from './host-hub.ts'
import type { InstanceLock } from './instance.ts'
import { createLogLimiter } from './log-limit.ts'
import { errorCode, type CompanionLogger } from './logger.ts'

/** 回复错误后等对方读完再强制断开的时间。 */
const CLOSE_GRACE_MS = 1_000
/** 连上之后这么久还没发 hello 就断开：名额有限（8 个），不发 hello 的连接不能占着。 */
const HELLO_TIMEOUT_MS = 1_000
const NONCE_BYTES = 32
const HEX_64 = /^[0-9a-f]{64}$/

export type AppPeer = RpcPeer<AppToHostRequests, AppToHostNotifications, HostToAppRequests, HostToAppNotifications>

/** 认证之后由注入的处理函数负责的方法。 */
export type HandledHostRequest = Exclude<keyof HostToAppRequests, 'hello' | 'auth'>

export interface HostRequestContext {
  /** 发来请求的那条连接（bindSession、工具调用按它区分 Host）。 */
  connection: HostConnection
}

export type HostRequestHandler<M extends HandledHostRequest> = (
  params: HostToAppRequests[M]['params'],
  context: HostRequestContext,
) => HostToAppRequests[M]['result'] | Promise<HostToAppRequests[M]['result']>

export type HostRequestHandlers = { [M in HandledHostRequest]?: HostRequestHandler<M> | undefined }

/** socket 服务需要 hub 做的事；host-hub.ts 的 HostHub 实现它。 */
export interface IpcHub {
  handshake(phase: 'started' | 'ended', id: string): void
  attach(conn: HostConnection): void
  detach(conn: HostConnection, how: CloseKind): void
  authFailed(error: ErrorInfo): void
  notification(method: keyof HostToAppNotifications, params: unknown, conn: HostConnection): void
  bindSessionAllowed(conversationId: string, connectionId: string): boolean
}

export type NotificationListener = (method: keyof HostToAppNotifications, params: unknown, connection: HostConnection) => void

/**
 * HMAC-SHA256(token, message)，小写十六进制（shared/protocol.ts 的编码约定）。密钥是口令文件里的十六进制文本本身，
 * 按 UTF-8 取字节，不先解码成 32 字节：两端只要有一端「顺手」做了 hex 解码，证明就永远对不上，这里写明字节来源防止被「改对」。
 */
export function proofHex(token: string, message: string): string {
  return createHmac('sha256', Buffer.from(token, 'utf8')).update(message, 'utf8').digest('hex')
}

/** 常数时间比较两个证明；actual 不是 64 位小写十六进制时直接不等（timingSafeEqual 要求等长）。 */
export function proofsEqual(expectedHex: string, actual: unknown): boolean {
  if (typeof actual !== 'string' || !HEX_64.test(actual) || !HEX_64.test(expectedHex)) return false
  return timingSafeEqual(Buffer.from(expectedHex, 'hex'), Buffer.from(actual, 'hex'))
}

export interface HostConnectionInit {
  id: string
  hello: HelloParams
  connectedAt: number
  e2eAllowed: boolean
  peer: AppPeer
  socket: Socket
}

/** 一条认证过的 Host 连接。 */
export class HostConnection implements HubConnection {
  readonly id: string
  readonly profile: string
  readonly hostVersion: string
  readonly hostBuild: string
  readonly hostPid: number
  /** Host 运行在 dsh 桌面版里。 */
  readonly desktop: boolean
  readonly connectedAt: number
  readonly e2eAllowed: boolean
  readonly peer: AppPeer
  readonly #socket: Socket

  constructor(init: HostConnectionInit) {
    this.id = init.id
    this.profile = init.hello.profile
    this.hostVersion = init.hello.hostVersion
    this.hostBuild = init.hello.hostBuild
    this.hostPid = init.hello.pid
    this.desktop = init.hello.desktop
    this.connectedAt = init.connectedAt
    this.e2eAllowed = init.e2eAllowed
    this.peer = init.peer
    this.#socket = init.socket
  }

  get closed(): boolean {
    return this.peer.closed
  }

  request<M extends keyof AppToHostRequests>(
    method: M,
    params: AppToHostRequests[M]['params'],
    options?: { timeoutMs?: number },
  ): Promise<AppToHostRequests[M]['result']> {
    return this.peer.request(method, params, options)
  }

  notify<M extends keyof AppToHostNotifications>(method: M, params: AppToHostNotifications[M]): void {
    this.peer.notify(method, params)
  }

  /** 关闭这条连接（已写出的帧先送完）。 */
  close(): void {
    this.#socket.end()
  }
}

type Phase = 'awaiting-hello' | 'awaiting-auth' | 'authenticated' | 'closed'

interface ConnState {
  id: string
  socket: Socket
  phase: Phase
  /** 还计在「未认证连接」里。 */
  counted: boolean
  /** 认证前这一行已经收到的字节数。 */
  lineBytes: number
  hello: HelloParams | null
  appNonce: string | null
  handshaking: boolean
  connection: HostConnection | null
  byeReceived: boolean
  sawError: boolean
  closedLocally: boolean
  authTimer: ReturnType<typeof setTimeout> | null
  helloTimer: ReturnType<typeof setTimeout> | null
}

interface RpcRequest {
  id: number | string
  method: string
  params: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRequest(message: unknown): RpcRequest | null {
  if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return null
  const { id } = message
  if (typeof id !== 'number' && typeof id !== 'string') return null
  return { id, method: message.method, params: message.params }
}

function errorResponse(id: number | string, rpcCode: number, info: ErrorInfo): unknown {
  return { jsonrpc: '2.0', id, error: { code: rpcCode, message: info.code, data: info } }
}

// protocol 先单独核对（新版 Host 的 hello 可能多出或少了字段，也要回「协议不兼容」而不是「参数不对」），其余字段再按这个检查。
const HELLO_PARAMS = v.object({
  protocol: v.number({ integer: true, min: 0 }),
  hostVersion: v.string({ max: 64 }),
  hostBuild: v.string({ max: 128 }),
  profile: v.string({ max: 128 }),
  pid: v.number({ integer: true, min: 0 }),
  desktop: v.boolean(),
  e2e: v.boolean(),
  hostNonce: v.string({ pattern: HEX_64 }),
}, { exact: false })

export interface IpcServerOptions {
  /** 只有拿到单实例锁的实例能打开端点（design-spec 5.4 第 5 步）。 */
  lock: InstanceLock
  endpoint: Endpoint
  token: string
  app: { version: string; build: string; instanceId: string }
  /** 启动模式；e2e 方法的三个条件之一。 */
  mode: RunMode | null
  /** 数据目录是不是默认的 ~/.dsh/daybook；是的话无论如何都不开放 e2e 方法。 */
  defaultHome: boolean
  hub: IpcHub
  logger: CompanionLogger
  handlers?: HostRequestHandlers
  randomHex?: (bytes: number) => string
  now?: () => number
  authTimeoutMs?: number
  helloTimeoutMs?: number
  maxUnauthenticated?: number
  requestTimeoutMs?: number
}

export class IpcServer {
  readonly #endpoint: Endpoint
  readonly #token: string
  readonly #app: { version: string; build: string; instanceId: string }
  readonly #e2eMode: boolean
  readonly #hub: IpcHub
  readonly #logger: CompanionLogger
  readonly #randomHex: (bytes: number) => string
  readonly #now: () => number
  readonly #authTimeoutMs: number
  readonly #helloTimeoutMs: number
  /** 未认证连接的日志按事件限流（见 log-limit.ts）。 */
  readonly #logLimit = createLogLimiter()
  readonly #maxUnauthenticated: number
  readonly #requestTimeoutMs: number
  readonly #handlers: HostRequestHandlers
  readonly #server: Server
  readonly #states = new Set<ConnState>()
  readonly #notificationListeners = new Set<NotificationListener>()
  readonly #idleWaiters: Array<() => void> = []
  #unauthenticated = 0
  #seq = 0
  #closing = false

  constructor(options: IpcServerOptions) {
    options.lock.assertHeld()
    this.#endpoint = options.endpoint
    this.#token = options.token
    this.#app = options.app
    this.#e2eMode = options.mode === 'e2e' && !options.defaultHome
    this.#hub = options.hub
    this.#logger = options.logger
    this.#randomHex = options.randomHex ?? (bytes => randomBytes(bytes).toString('hex'))
    this.#now = options.now ?? (() => Date.now())
    this.#authTimeoutMs = options.authTimeoutMs ?? AUTH_TIMEOUT_MS
    this.#helloTimeoutMs = options.helloTimeoutMs ?? HELLO_TIMEOUT_MS
    this.#maxUnauthenticated = options.maxUnauthenticated ?? MAX_UNAUTHENTICATED_CONNECTIONS
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.#handlers = { ping: () => ({}), ...options.handlers }
    this.#server = createServer({ allowHalfOpen: false }, (socket) => {
      this.#accept(socket)
    })
    this.#server.on('error', (error) => {
      this.#logger.warn('ipc.server-error', { error: errorCode(error) })
    })
  }

  get endpoint(): Endpoint {
    return this.#endpoint
  }

  /** 当前未认证的连接数（测试用）。 */
  get unauthenticatedCount(): number {
    return this.#unauthenticated
  }

  async listen(): Promise<void> {
    await listenEndpoint(this.#server, this.#endpoint)
    this.#logger.info('ipc.listening', { kind: this.#endpoint.kind })
  }

  /** 接上（或撤掉）一个 Host → 小程序请求的处理函数；对已经建立的连接同样生效。 */
  setHandler<M extends HandledHostRequest>(method: M, handler: HostRequestHandler<M> | undefined): void {
    if (handler === undefined) {
      if (method === 'ping') this.#handlers.ping = () => ({})
      else this.#handlers[method] = undefined
      return
    }
    this.#handlers[method] = handler as HostRequestHandlers[M]
  }

  /** 订阅 Host 发来的通知（hub 之外的订阅方用）。 */
  onNotification(listener: NotificationListener): () => void {
    this.#notificationListeners.add(listener)
    return () => {
      this.#notificationListeners.delete(listener)
    }
  }

  connections(): HostConnection[] {
    const list: HostConnection[] = []
    for (const state of this.#states) {
      if (state.connection !== null && state.phase === 'authenticated') list.push(state.connection)
    }
    return list
  }

  /**
   * 关闭：不再接受新连接，所有连接先 end（已经写出的 bye 等帧送完），gracefulMs 后还没断开的强制断开，
   * 最后删除 socket 文件和回退目录。调用方应先 hub.broadcastBye()。
   */
  async close(gracefulMs = CLOSE_GRACE_MS): Promise<void> {
    if (this.#closing) return
    this.#closing = true
    for (const state of this.#states) {
      state.closedLocally = true
      state.socket.end()
    }
    await this.#waitIdle(gracefulMs)
    for (const state of this.#states) state.socket.destroy()
    await new Promise<void>((resolve) => {
      this.#server.close(() => {
        resolve()
      })
    })
    try {
      removeEndpoint(this.#endpoint)
    } catch (error) {
      this.#logger.warn('ipc.endpoint-remove-failed', { error: errorCode(error) })
    }
    this.#logger.info('ipc.closed')
  }

  #waitIdle(maxMs: number): Promise<void> {
    if (this.#states.size === 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        resolve()
      }, maxMs)
      timer.unref()
      this.#idleWaiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  #accept(socket: Socket): void {
    // 先挂 error：对方断开时的 ECONNRESET 不能变成未捕获异常（design-spec 4.2）。真正的处理在 close 里。
    socket.on('error', () => {})
    if (this.#closing) {
      socket.destroy()
      return
    }
    if (this.#unauthenticated >= this.#maxUnauthenticated) {
      // 名额满了先踢掉最早一条还停在 awaiting-hello 的连接：另一个账户（Windows 上管道名谁都能列出来）可以用不发 hello 的连接占满名额，
      // 「满了就拒新连接」会让 Host 一直连不上。只有读权限的连接发不了 hello，到不了 awaiting-auth；Host 的连接是最新的一条，
      // 连上马上发 hello，轮不到被踢。已经发过 hello、在等 auth 的连接不踢，免得挤掉正在握手的 Host。
      const oldest = [...this.#states].find(other => other.phase === 'awaiting-hello')
      const suppressed = this.#logLimit('too-many-unauthenticated')
      if (suppressed !== null) {
        this.#logger.warn('ipc.too-many-unauthenticated', suppressed > 0 ? { limit: this.#maxUnauthenticated, suppressed } : { limit: this.#maxUnauthenticated })
      }
      if (oldest === undefined) {
        socket.destroy()
        return
      }
      this.#destroy(oldest)
    }
    this.#seq += 1
    const state: ConnState = {
      id: `conn-${this.#seq}`,
      socket,
      phase: 'awaiting-hello',
      counted: true,
      lineBytes: 0,
      hello: null,
      appNonce: null,
      handshaking: false,
      connection: null,
      byeReceived: false,
      sawError: false,
      closedLocally: false,
      authTimer: null,
      helloTimer: null,
    }
    this.#unauthenticated += 1
    this.#states.add(state)
    state.authTimer = setTimeout(() => {
      if (state.phase === 'authenticated' || state.phase === 'closed') return
      const suppressed = this.#logLimit('auth-timeout')
      if (suppressed !== null) this.#logger.warn('ipc.auth-timeout', suppressed > 0 ? { suppressed } : undefined)
      this.#destroy(state)
    }, this.#authTimeoutMs)
    state.authTimer.unref()
    // hello 单独计时：连上后很快就会发，不发的不留着占名额
    state.helloTimer = setTimeout(() => {
      if (state.phase !== 'awaiting-hello') return
      const suppressed = this.#logLimit('hello-timeout')
      if (suppressed !== null) this.#logger.warn('ipc.hello-timeout', suppressed > 0 ? { suppressed } : undefined)
      this.#destroy(state)
    }, this.#helloTimeoutMs)
    state.helloTimer.unref()

    const decoder = new FrameDecoder({
      maxFrameBytes: MAX_FRAME_BYTES,
      onFrame: (value) => {
        this.#onFrame(state, value)
      },
      onReject: (reason) => {
        this.#onReject(state, reason)
      },
    })
    socket.on('data', (chunk: Buffer) => {
      this.#onData(state, decoder, chunk)
    })
    socket.on('end', () => {
      decoder.end()
    })
    socket.on('error', () => {
      state.sawError = true
    })
    socket.on('close', () => {
      this.#onClose(state)
    })
  }

  /**
   * 认证前逐行喂给解码器，同时自己数这一行的字节：超过 64 KiB 不等换行立即断开。
   * 认证在某一行里完成后（hello、auth 的处理都是同步的），这块数据剩下的部分直接交给解码器，按认证后的规则处理。
   */
  #onData(state: ConnState, decoder: FrameDecoder, chunk: Buffer): void {
    let offset = 0
    while (offset < chunk.length && (state.phase === 'awaiting-hello' || state.phase === 'awaiting-auth')) {
      const newline = chunk.indexOf(0x0a, offset)
      const lineEnd = newline === -1 ? chunk.length : newline
      state.lineBytes += lineEnd - offset
      if (state.lineBytes > PRE_AUTH_MAX_FRAME_BYTES) {
        this.#logger.warn('ipc.pre-auth-oversized')
        this.#destroy(state)
        return
      }
      const next = newline === -1 ? chunk.length : newline + 1
      decoder.push(chunk.subarray(offset, next))
      if (newline !== -1) state.lineBytes = 0
      offset = next
    }
    if (offset < chunk.length && state.phase === 'authenticated') decoder.push(chunk.subarray(offset))
  }

  #onFrame(state: ConnState, value: unknown): void {
    if (state.phase === 'closed') return
    if (state.phase === 'authenticated') {
      state.connection?.peer.receive(value)
      return
    }
    const request = asRequest(value)
    if (state.phase === 'awaiting-hello' && request?.method === 'hello') {
      this.#onHello(state, request)
      return
    }
    if (state.phase === 'awaiting-auth' && request?.method === 'auth') {
      this.#onAuth(state, request)
      return
    }
    // 认证前的其他任何消息：有 id 的回 -32011 再断开，通知和坏消息直接断开（design-spec 6 第 5 点）。
    this.#logger.warn('ipc.unauthenticated-message', { phase: state.phase })
    if (request === null) this.#destroy(state)
    else this.#replyAndClose(state, errorResponse(request.id, RPC_ERROR.unauthenticated, { code: 'daybook/channel/unauthenticated' }))
  }

  #onReject(state: ConnState, reason: FrameRejection): void {
    if (state.phase === 'authenticated') {
      this.#logger.warn('ipc.frame-rejected', { reason })
      return
    }
    if (state.phase === 'closed') return
    this.#logger.warn('ipc.pre-auth-rejected', { reason })
    this.#destroy(state)
  }

  #onHello(state: ConnState, request: RpcRequest): void {
    const protocol = isRecord(request.params) ? request.params.protocol : undefined
    // 没有协议号的 hello 只是格式不对，不算「协议不兼容」：随便一个本机进程发一条坏 hello 不该让状态变成连接异常。
    if (typeof protocol === 'number' && protocol !== PROTOCOL_VERSION) {
      const info: ErrorInfo = { code: 'daybook/channel/protocol-mismatch', detail: `app protocol ${PROTOCOL_VERSION}, app version ${this.#app.version}` }
      this.#hub.authFailed(info)
      this.#replyAndClose(state, errorResponse(request.id, RPC_ERROR.protocolMismatch, info))
      return
    }
    const bad = validate(HELLO_PARAMS, request.params)
    if (bad !== null) {
      this.#replyAndClose(state, errorResponse(request.id, RPC_ERROR.invalidParams, { code: 'daybook/invalid-params', detail: bad }))
      return
    }
    const hello = request.params as HelloParams
    const appNonce = this.#randomHex(NONCE_BYTES)
    state.hello = hello
    state.appNonce = appNonce
    state.phase = 'awaiting-auth'
    if (state.helloTimer !== null) clearTimeout(state.helloTimer)
    state.helloTimer = null
    state.handshaking = true
    this.#hub.handshake('started', state.id)
    const result: HelloResult = {
      protocol: PROTOCOL_VERSION,
      appVersion: this.#app.version,
      appBuild: this.#app.build,
      instanceId: this.#app.instanceId,
      appNonce,
      appProof: proofHex(this.#token, appProofMessage(hello.hostNonce, appNonce)),
    }
    this.#write(state, { jsonrpc: '2.0', id: request.id, result })
  }

  #onAuth(state: ConnState, request: RpcRequest): void {
    const { hello, appNonce } = state
    if (hello === null || appNonce === null) {
      this.#destroy(state)
      return
    }
    const hostProof = isRecord(request.params) ? request.params.hostProof : undefined
    const expected = proofHex(this.#token, hostProofMessage(hello.hostNonce, appNonce))
    if (!proofsEqual(expected, hostProof)) {
      const info: ErrorInfo = { code: 'daybook/channel/unauthenticated' }
      this.#hub.authFailed(info)
      this.#replyAndClose(state, errorResponse(request.id, RPC_ERROR.unauthenticated, info))
      return
    }

    state.phase = 'authenticated'
    this.#uncount(state)
    if (state.authTimer !== null) clearTimeout(state.authTimer)
    state.authTimer = null
    const hostId = `host-${this.#randomHex(8)}`
    const e2eAllowed = this.#e2eMode && hello.e2e
    const connection = this.#createConnection(state, hostId, hello, e2eAllowed)
    state.connection = connection
    // 先回复 auth，再登记到 hub（hub 会马上推 app.state），保证 Host 先收到 hostId。
    this.#write(state, { jsonrpc: '2.0', id: request.id, result: { hostId } })
    this.#logger.info('ipc.authenticated', { hostId, e2e: e2eAllowed })
    this.#hub.attach(connection)
    this.#endHandshake(state)
  }

  #createConnection(state: ConnState, hostId: string, hello: HelloParams, e2eAllowed: boolean): HostConnection {
    const { socket } = state
    const peer: AppPeer = new RpcPeer({
      send: (message) => {
        // RpcPeer 约定：传输已关闭时抛出，请求随即以 channel/closed 失败。
        if (socket.destroyed || !socket.writable) throw new Error('socket closed')
        socket.write(encodeFrame(message))
      },
      defaultTimeoutMs: this.#requestTimeoutMs,
      onProblem: (problem) => {
        // problem 是方法名和固定的原因，不含参数。
        this.#logger.warn('rpc.problem', { problem: problem.replace(/[^A-Za-z0-9_.:/@+-]/g, '_') })
      },
    })
    const connection = new HostConnection({ id: hostId, hello, connectedAt: this.#now(), e2eAllowed, peer, socket })
    for (const method of HOST_TO_APP_REQUESTS) {
      if (method === 'hello' || method === 'auth') continue
      if (method === 'e2e.run' && !e2eAllowed) continue
      this.#register(peer, method, connection)
    }
    for (const method of HOST_TO_APP_NOTIFICATIONS) {
      peer.on(method, (params) => {
        if (method === 'host.bye') state.byeReceived = true
        this.#hub.notification(method, params, connection)
        for (const listener of [...this.#notificationListeners]) {
          try {
            listener(method, params, connection)
          } catch (error) {
            this.#logger.warn('ipc.listener-failed', { method, error: errorCode(error) })
          }
        }
      })
    }
    return connection
  }

  #register(peer: AppPeer, method: HandledHostRequest, connection: HostConnection): void {
    peer.handle(method, params => this.#dispatch(method, params, connection))
  }

  #dispatch<M extends HandledHostRequest>(
    method: M,
    params: HostToAppRequests[M]['params'],
    connection: HostConnection,
  ): HostToAppRequests[M]['result'] | Promise<HostToAppRequests[M]['result']> {
    if (method === 'conversation.bindSession') {
      // 只接受同一条连接上在途的 coach.start 对应的对话（审查 SEC-12）；领域服务再核对状态和已绑定的会话。
      const raw: unknown = params
      const conversationId = isRecord(raw) ? raw.conversationId : undefined
      if (typeof conversationId !== 'string' || !this.#hub.bindSessionAllowed(conversationId, connection.id)) {
        throw new DaybookError('daybook/invalid-params', 'conversation is not starting on this connection')
      }
    }
    const handler = this.#handlers[method]
    if (handler === undefined) throw new DaybookError('daybook/host/unavailable', method)
    return handler(params, { connection })
  }

  #write(state: ConnState, message: unknown): void {
    try {
      state.socket.write(encodeFrame(message))
    } catch (error) {
      this.#logger.warn('ipc.write-failed', { error: errorCode(error) })
    }
  }

  /** 回复一条错误后关闭：先 end（回复送完），对方迟迟不断开时强制断开。之后收到的数据一律不处理。 */
  #replyAndClose(state: ConnState, message: unknown): void {
    state.phase = 'closed'
    this.#uncount(state)
    try {
      state.socket.end(encodeFrame(message))
    } catch {
      state.socket.destroy()
      return
    }
    const timer = setTimeout(() => {
      state.socket.destroy()
    }, CLOSE_GRACE_MS)
    timer.unref()
  }

  #destroy(state: ConnState): void {
    state.phase = 'closed'
    this.#uncount(state)
    state.socket.destroy()
  }

  #uncount(state: ConnState): void {
    if (!state.counted) return
    state.counted = false
    this.#unauthenticated -= 1
  }

  #endHandshake(state: ConnState): void {
    if (!state.handshaking) return
    state.handshaking = false
    this.#hub.handshake('ended', state.id)
  }

  #onClose(state: ConnState): void {
    if (state.authTimer !== null) clearTimeout(state.authTimer)
    state.authTimer = null
    if (state.helloTimer !== null) clearTimeout(state.helloTimer)
    state.helloTimer = null
    this.#uncount(state)
    this.#endHandshake(state)
    const { connection } = state
    state.phase = 'closed'
    this.#states.delete(state)
    if (connection !== null) {
      let how: CloseKind = 'clean'
      if (state.closedLocally) how = 'local'
      else if (state.byeReceived) how = 'bye'
      else if (state.sawError) how = 'lost'
      connection.peer.close({ code: 'daybook/channel/closed' })
      this.#hub.detach(connection, how)
    }
    if (this.#states.size === 0) {
      for (const waiter of this.#idleWaiters.splice(0)) waiter()
    }
  }
}
