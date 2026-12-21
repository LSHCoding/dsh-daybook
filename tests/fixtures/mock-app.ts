// 测试用的假小程序：说真实的协议——写发现文件和口令，在真实的 Unix 域套接字 / 命名管道上监听，做双向认证的小程序一侧，
// 认证后按方法表处理 Host 的请求、记录收到的一切（design-spec 5.4、6）。只给 tests/ 用，小程序本身的实现在 src/app/main/。
//
// 开关（knobs）用来模拟各种异常：证明不对、hello 很慢或不回、协议不兼容、拒绝 auth、不回 ping、认证前发超长帧或别的消息、
// 收到 app.quit 时退出或赖着不走。pid 是假的（默认从一个计数器取），测试用自己的进程表回答它是否还活着。

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { encodeFrame, FrameDecoder } from '../../src/shared/ndjson.ts'
import {
  appProofMessage, hostProofMessage, MAX_FRAME_BYTES, PROTOCOL_VERSION, RPC_ERROR,
  type AppState, type AppToHostNotifications, type AppToHostRequests, type ByeReason, type DiscoveryFile, type HostToAppNotifications,
  type HostToAppRequests, type QuitReason,
} from '../../src/shared/protocol.ts'
import { RpcPeer } from '../../src/shared/rpc.ts'

export type AppPeer = RpcPeer<AppToHostRequests, AppToHostNotifications, HostToAppRequests, HostToAppNotifications>

const BACKSLASH = String.fromCharCode(92)
const PIPE_PREFIX = `${BACKSLASH}${BACKSLASH}.${BACKSLASH}pipe${BACKSLASH}`

export interface MockKnobs {
  /** appProof 用错误的口令计算（冒充者）。 */
  wrongProof: boolean
  /** 拖这么久再回 hello。 */
  helloDelayMs: number
  /** 根本不回 hello。 */
  ignoreHello: boolean
  /** hello 回 -32001（协议不兼容）。 */
  rejectProtocol: boolean
  /** hello 回这个错误（任意错误码和 detail，例如 -32602 参数不对、带换行的 detail）；优先于 rejectProtocol。 */
  helloError: { rpcCode: number; code: string; detail?: string } | null
  /** auth 一律回 -32011（不管 hostProof 对不对）。 */
  rejectAuth: boolean
  /** 前这么多次 auth 回 -32011，之后正常（模拟「Host 刚好读到旧口令」）。 */
  rejectAuthCount: number
  /** 不回 ping。 */
  noPong: boolean
  /** hello 的回复超过 64 KiB。 */
  oversizedHello: boolean
  /** 回 hello 之前先发一个请求和一个通知（认证前 Host 不应回复也不应分发）。 */
  chatterBeforeHello: boolean
  /** 认证后立即推的 app.state（和 auth 的回复写在同一块数据里）；null 不推。 */
  appState: AppState | null
  /** 收到 app.quit 时做什么。默认：回复后发 bye（原因同 app.quit）并退出。 */
  onQuit: ((reason: QuitReason, app: MockApp) => void | Promise<void>) | null
}

export interface MockConnection {
  readonly id: number
  readonly socket: Socket
  authenticated: boolean
  closed: boolean
  /** 收到的每一帧（原样），按到达顺序。 */
  readonly frames: unknown[]
  peer: AppPeer | null
}

export interface Received {
  connection: number
  method: string
  params: unknown
}

export interface MockAppOptions {
  /** `<dsh>/daybook`（小程序的 --daybook-home）。 */
  home: string
  pid?: number
  token?: string
  /** 写进 run/token 的内容；和 token 不同时模拟「Host 读到的口令不对」。 */
  tokenFile?: string
  appVersion?: string
  appBuild?: string
  appDir?: string
  runtimeDir?: string
  busy?: boolean
  /** 写进发现文件的心跳时刻；默认现在。 */
  heartbeatAt?: number
  /** 自动刷新心跳的间隔；不传时不自动刷新。 */
  heartbeatMs?: number
  knobs?: Partial<MockKnobs>
}

let nextPid = 50_000

/** 一个不会和本机真实进程撞上的假 pid（测试的进程表只认 MockApp 登记过的）。 */
export function fakePid(): number {
  nextPid += 1
  return nextPid
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function proof(token: string, message: string): string {
  return createHmac('sha256', token).update(message, 'utf8').digest('hex')
}

/** 端点：照小程序的规则（<home>/run/s-<r>.sock，超过 100 字节时在 tmpdir 下 mkdtemp；Windows 用命名管道）。 */
async function makeEndpoint(home: string): Promise<{ path: string; tempDir: string | null }> {
  const r = randomBytes(16).toString('hex')
  if (process.platform === 'win32') return { path: `${PIPE_PREFIX}daybook-${r}`, tempDir: null }
  const inRun = posix.join(home, 'run', `s-${r}.sock`)
  if (Buffer.byteLength(inRun) <= 100) return { path: inRun, tempDir: null }
  const dir = await mkdtemp(posix.join(tmpdir(), 'daybook-'))
  return { path: posix.join(dir, 's.sock'), tempDir: dir }
}

/** 一个格式正确、但没人在监听的端点（残留的发现文件里用）：Windows 是命名管道，其他平台是临时目录里的 socket。 */
export function deadEndpoint(): string {
  if (process.platform === 'win32') return `${PIPE_PREFIX}daybook-${randomBytes(16).toString('hex')}`
  return posix.join(tmpdir(), `daybook-${randomBytes(3).toString('hex')}`, 's.sock')
}

export class MockApp {
  readonly home: string
  readonly pid: number
  readonly token: string
  readonly appVersion: string
  readonly appBuild: string
  readonly startedAt: number
  readonly connections: MockConnection[] = []
  readonly received: Received[] = []
  /** 小程序一侧生成、发出去的 nonce 和证明（日志哨兵测试检查它们不出现在 Host 的日志里）。 */
  readonly secrets: string[] = []
  knobs: MockKnobs
  endpoint = ''
  running = false
  busy: boolean
  heartbeatAt: number
  readonly #appDir: string
  readonly #runtimeDir: string
  readonly #tokenFile: string
  #server: Server | null = null
  /** 卡死之后接进来的连接（不处理，只在关闭时一起断开）。 */
  readonly #frozen: Socket[] = []
  #tempDir: string | null = null
  #heartbeatTimer: NodeJS.Timeout | undefined
  #seq = 0

  private constructor(options: MockAppOptions) {
    this.home = options.home
    this.pid = options.pid ?? fakePid()
    this.token = options.token ?? randomBytes(32).toString('hex')
    this.#tokenFile = options.tokenFile ?? this.token
    this.appVersion = options.appVersion ?? '0.1.0'
    this.appBuild = options.appBuild ?? 'b'.repeat(64)
    this.#appDir = options.appDir ?? join(options.home, 'app', `${this.appVersion}-${this.appBuild.slice(0, 12)}`)
    this.#runtimeDir = options.runtimeDir ?? join(options.home, 'runtime', `44.10.2-${process.platform}-${process.arch}`)
    this.busy = options.busy ?? false
    this.startedAt = Date.now()
    this.heartbeatAt = options.heartbeatAt ?? this.startedAt
    this.knobs = {
      wrongProof: false,
      helloDelayMs: 0,
      ignoreHello: false,
      rejectProtocol: false,
      helloError: null,
      rejectAuth: false,
      rejectAuthCount: 0,
      noPong: false,
      oversizedHello: false,
      chatterBeforeHello: false,
      appState: null,
      onQuit: null,
      ...options.knobs,
    }
  }

  /** 启动：监听端点，写口令和发现文件（顺序同小程序：先口令、再端点、最后发现文件）。 */
  /** onCreated 在开始监听、写发现文件之前调用，调用方可以先登记这个实例（见 FakeLauncher.launch）。 */
  static async start(options: MockAppOptions, onCreated?: (app: MockApp) => void): Promise<MockApp> {
    const app = new MockApp(options)
    onCreated?.(app)
    await app.#listen()
    if (options.heartbeatMs !== undefined) {
      app.#heartbeatTimer = setInterval(() => {
        app.refreshHeartbeat().catch(() => undefined)
      }, options.heartbeatMs)
      app.#heartbeatTimer.unref()
    }
    return app
  }

  get discoveryFile(): string {
    return join(this.home, 'run', 'companion.json')
  }

  get tokenPath(): string {
    return join(this.home, 'run', 'token')
  }

  discovery(): DiscoveryFile {
    return {
      version: 1,
      pid: this.pid,
      appVersion: this.appVersion,
      appBuild: this.appBuild,
      protocol: PROTOCOL_VERSION,
      endpoint: this.endpoint,
      dataDir: this.home,
      appDir: this.#appDir,
      runtimeDir: this.#runtimeDir,
      startedAt: this.startedAt,
      heartbeatAt: this.heartbeatAt,
      busy: this.busy,
    }
  }

  /**
   * 和真实小程序一样原子写入（src/app/main/discovery.ts）：心跳每次都重写这个文件，直接 writeFile 会先截断再写，
   * 负载高时 Host 正好读到空文件或半个 JSON，当成「没有小程序」多跑一轮。
   */
  async writeDiscovery(): Promise<void> {
    const temp = `${this.discoveryFile}.${this.pid}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(temp, `${JSON.stringify(this.discovery())}\n`, { mode: 0o600 })
    await rename(temp, this.discoveryFile)
  }

  async refreshHeartbeat(at: number = Date.now()): Promise<void> {
    this.heartbeatAt = at
    if (this.running) await this.writeDiscovery()
  }

  async setBusy(busy: boolean): Promise<void> {
    this.busy = busy
    await this.writeDiscovery()
  }

  /** 认证过的连接。 */
  authenticated(): MockConnection[] {
    return this.connections.filter(conn => conn.authenticated && !conn.closed)
  }

  /** 某个方法收到的参数（认证后），按到达顺序。 */
  calls(method: string): unknown[] {
    return this.received.filter(item => item.method === method).map(item => item.params)
  }

  notifyAll<M extends keyof AppToHostNotifications>(method: M, params: AppToHostNotifications[M]): void {
    for (const conn of this.authenticated()) conn.peer?.notify(method, params)
  }

  sendBye(reason: ByeReason): void {
    this.notifyAll('bye', { reason })
  }

  pushAppState(state: AppState): void {
    this.knobs.appState = state
    this.notifyAll('app.state', state)
  }

  /** 正常退出：先发 bye（给了原因时），把已写出的帧送完再断开，关掉端点，删掉发现文件、口令和 socket。 */
  async exit(options: { bye?: ByeReason } = {}): Promise<void> {
    if (!this.running) return
    if (options.bye !== undefined) this.sendBye(options.bye)
    this.running = false
    clearInterval(this.#heartbeatTimer)
    await this.#closeServer(false)
    await rm(this.discoveryFile, { force: true })
    await rm(this.tokenPath, { force: true })
    await this.#removeEndpoint()
  }

  /** 崩溃：立即断开所有连接、关掉端点，发现文件和口令留在原地（变成残留）。 */
  async crash(): Promise<void> {
    if (!this.running) return
    this.running = false
    clearInterval(this.#heartbeatTimer)
    await this.#closeServer(true)
  }

  /** 卡死：端点还在、进程还在，但不再处理任何消息、不再刷新心跳。 */
  freeze(): void {
    clearInterval(this.#heartbeatTimer)
    for (const conn of this.connections) conn.socket.pause()
    this.#server?.removeAllListeners('connection')
    this.#server?.on('connection', (socket: Socket) => {
      socket.on('error', () => undefined)
      socket.pause()
      this.#frozen.push(socket)
    })
  }

  /** 测试收尾。 */
  async close(): Promise<void> {
    if (this.running) await this.crash()
    await this.#removeEndpoint()
  }

  /** 等到 predicate 返回真值。 */
  async waitFor<T>(predicate: () => T | undefined | null | false, timeoutMs = 5_000, what = 'condition'): Promise<T> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const value = predicate()
      if (value !== undefined && value !== null && value !== false) return value
      if (Date.now() > deadline) throw new Error(`mock app: timed out waiting for ${what}`)
      await delay(5)
    }
  }

  async #listen(): Promise<void> {
    const endpoint = await makeEndpoint(this.home)
    this.endpoint = endpoint.path
    this.#tempDir = endpoint.tempDir
    await writeFile(this.tokenPath, `${this.#tokenFile}\n`, { mode: 0o600 })
    const server = createServer((socket) => {
      this.#accept(socket)
    })
    server.on('error', () => undefined)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.endpoint, () => {
        server.off('error', reject)
        resolve()
      })
    })
    this.#server = server
    this.running = true
    await this.writeDiscovery()
  }

  async #closeServer(abrupt: boolean): Promise<void> {
    const server = this.#server
    this.#server = null
    for (const socket of this.#frozen) socket.destroy()
    for (const conn of this.connections) {
      if (abrupt) conn.socket.destroy()
      else conn.socket.end()
    }
    if (server === null) return
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
      // 正常退出时给已写出的帧一点时间送达，再强制断开还没关的连接；server.close 要等所有连接都断开才回调。
      setTimeout(() => {
        for (const conn of this.connections) conn.socket.destroy()
        for (const socket of this.#frozen) socket.destroy()
      }, abrupt ? 0 : 200).unref()
      setTimeout(resolve, 1_000).unref()
    })
  }

  async #removeEndpoint(): Promise<void> {
    if (process.platform !== 'win32') await rm(this.endpoint, { force: true })
    if (this.#tempDir !== null) await rm(this.#tempDir, { recursive: true, force: true })
  }

  #accept(socket: Socket): void {
    socket.on('error', () => undefined)
    this.#seq += 1
    const conn: MockConnection = { id: this.#seq, socket, authenticated: false, closed: false, frames: [], peer: null }
    this.connections.push(conn)
    let hostNonce: string | null = null
    let appNonce: string | null = null
    const write = (message: unknown): void => {
      if (!socket.destroyed && socket.writable) socket.write(encodeFrame(message))
    }
    const replyError = (id: unknown, code: number, info: { code: string; detail?: string }): void => {
      socket.end(encodeFrame({ jsonrpc: '2.0', id, error: { code, message: info.code, data: info } }))
    }
    const decoder = new FrameDecoder({
      maxFrameBytes: MAX_FRAME_BYTES,
      onFrame: (message) => {
        conn.frames.push(message)
        if (conn.authenticated) {
          conn.peer?.receive(message)
          return
        }
        if (!isRecord(message) || typeof message.method !== 'string') {
          socket.destroy()
          return
        }
        const { id, method, params } = message
        if (method === 'hello' && hostNonce === null) {
          const nonce = isRecord(params) ? params.hostNonce : undefined
          if (typeof nonce !== 'string') {
            socket.destroy()
            return
          }
          hostNonce = nonce
          appNonce = randomBytes(32).toString('hex')
          this.#replyHello(conn, id, nonce, appNonce, write, replyError).catch(() => undefined)
          return
        }
        if (method === 'auth' && hostNonce !== null && appNonce !== null) {
          const hostProof = isRecord(params) ? params.hostProof : undefined
          const expected = proof(this.token, hostProofMessage(hostNonce, appNonce))
          const ok = typeof hostProof === 'string' && hostProof.length === expected.length &&
            timingSafeEqual(Buffer.from(hostProof), Buffer.from(expected))
          const rejectOnce = this.knobs.rejectAuthCount > 0
          if (rejectOnce) this.knobs.rejectAuthCount -= 1
          if (!ok || this.knobs.rejectAuth || rejectOnce) {
            replyError(id, RPC_ERROR.unauthenticated, { code: 'daybook/channel/unauthenticated' })
            return
          }
          conn.authenticated = true
          conn.peer = this.#createPeer(conn, write)
          // 先回 auth，再在同一块数据里推 app.state（真实的小程序也是这样）：Host 不能漏掉紧跟在认证回复后面的通知。
          const frames = [encodeFrame({ jsonrpc: '2.0', id, result: { hostId: `host-${conn.id}` } })]
          if (this.knobs.appState !== null) frames.push(encodeFrame({ jsonrpc: '2.0', method: 'app.state', params: this.knobs.appState }))
          socket.write(frames.join(''))
          return
        }
        if (id !== undefined) replyError(id, RPC_ERROR.unauthenticated, { code: 'daybook/channel/unauthenticated' })
        else socket.destroy()
      },
    })
    socket.on('data', (chunk: Buffer) => {
      decoder.push(chunk)
    })
    socket.on('close', () => {
      conn.closed = true
      conn.peer?.close()
    })
  }

  async #replyHello(
    conn: MockConnection,
    id: unknown,
    hostNonce: string,
    appNonce: string,
    write: (message: unknown) => void,
    replyError: (id: unknown, code: number, info: { code: string; detail?: string }) => void,
  ): Promise<void> {
    if (this.knobs.ignoreHello) return
    if (this.knobs.helloDelayMs > 0) await delay(this.knobs.helloDelayMs)
    if (conn.closed) return
    const helloError = this.knobs.helloError
    if (helloError !== null) {
      const info = helloError.detail === undefined ? { code: helloError.code } : { code: helloError.code, detail: helloError.detail }
      replyError(id, helloError.rpcCode, info)
      return
    }
    if (this.knobs.rejectProtocol) {
      replyError(id, RPC_ERROR.protocolMismatch, { code: 'daybook/channel/protocol-mismatch', detail: 'app protocol 999' })
      return
    }
    if (this.knobs.chatterBeforeHello) {
      write({ jsonrpc: '2.0', id: 'early-1', method: 'dsh.open', params: { target: 'app' } })
      write({ jsonrpc: '2.0', method: 'bye', params: { reason: 'user-quit' } })
    }
    const key = this.knobs.wrongProof ? `${this.token}-not` : this.token
    const appProof = proof(key, appProofMessage(hostNonce, appNonce))
    this.secrets.push(appNonce, appProof)
    const result: Record<string, unknown> = {
      protocol: PROTOCOL_VERSION,
      appVersion: this.appVersion,
      appBuild: this.appBuild,
      instanceId: `instance-${this.pid}`,
      appNonce,
      appProof,
    }
    if (this.knobs.oversizedHello) result.padding = 'x'.repeat(70 * 1024)
    write({ jsonrpc: '2.0', id, result })
  }

  #createPeer(conn: MockConnection, write: (message: unknown) => void): AppPeer {
    const peer: AppPeer = new RpcPeer({
      send: (message) => {
        if (conn.closed) throw new Error('closed')
        write(message)
      },
      defaultTimeoutMs: 5_000,
    })
    const record = (method: string, params: unknown): void => {
      this.received.push({ connection: conn.id, method, params })
    }
    peer.handle('ping', async (params) => {
      record('ping', params)
      if (this.knobs.noPong) await new Promise<never>(() => undefined)
      return {}
    })
    peer.handle('ui.show', (params) => {
      record('ui.show', params)
      return {}
    })
    peer.handle('scope.summary', (params) => {
      record('scope.summary', params)
      return { attached: false }
    })
    peer.handle('app.quit', (params) => {
      record('app.quit', params)
      const handler = this.knobs.onQuit ?? (async (reason: QuitReason, app: MockApp) => {
        await delay(10)
        await app.exit({ bye: reason })
      })
      setTimeout(() => {
        Promise.resolve(handler(params.reason, this)).catch(() => undefined)
      }, 0).unref()
      return {}
    })
    for (const method of ['host.state', 'host.bye', 'gen.event'] as const) {
      peer.on(method, (params) => {
        record(method, params)
      })
    }
    return peer
  }
}
