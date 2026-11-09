// 测试用的「模拟 Host」：经真实的本机 socket 完成双向 HMAC 认证（design-spec 6），之后用 RpcPeer 收发。
// Host 一侧的握手逻辑在这里独立实现一遍（不调用 ipc-server.ts 的 HMAC 函数），两边互相印证；
// 下一个切片（Host 的连接器）和冒烟测试按同样的步骤做：
// 1. 连接前核对 socket 属主（checkEndpointOwner）：不是自己的就当作没有小程序，不连接、什么都不发（design-spec 5.4 读取方校验）；
// 2. 发 hello { protocol, hostVersion, hostBuild, profile, pid, desktop, e2e, hostNonce }；
// 3. 先核对回复的形状（是对象、appNonce 和 appProof 是 64 位小写十六进制、protocol 是整数），再用自己读到的口令核对
//    appProof = HMAC-SHA256(token, appProofMessage(hostNonce, appNonce))，常数时间比较；任何一步不通过就断开，
//    **之前不发任何别的消息**（挡住冒充小程序的进程）；回复的协议号和自己的不一致也断开；
// 4. 发 auth { hostProof = HMAC-SHA256(token, hostProofMessage(hostNonce, appNonce)) }，收到 { hostId } 后认证完成。
// HMAC 的密钥是口令文件里的十六进制文本本身（UTF-8 字节，不做 hex 解码），证明是小写十六进制（shared/protocol.ts 的约定）。
// 处理收到的帧时出的任何错都在 socket 的 'data' 监听里接住并断开：Host 跑在 dsh 进程里，未捕获异常会拖垮 dsh（design-spec 13）。

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { connect, type Socket } from 'node:net'
import { checkEndpointOwner, type OwnerCheck } from '../../../../src/app/main/endpoint.ts'
import { DaybookError } from '../../../../src/shared/errors.ts'
import { encodeFrame, FrameDecoder } from '../../../../src/shared/ndjson.ts'
import {
  APP_TO_HOST_NOTIFICATIONS, APP_TO_HOST_REQUESTS, appProofMessage, hostProofMessage, MAX_FRAME_BYTES, PROTOCOL_VERSION, RPC_ERROR,
  type AppToHostNotifications, type AppToHostRequests, type HelloResult, type HostByeReason,
  type HostToAppNotifications, type HostToAppRequests,
} from '../../../../src/shared/protocol.ts'
import { RpcError, RpcPeer } from '../../../../src/shared/rpc.ts'

export type HostPeer = RpcPeer<HostToAppRequests, HostToAppNotifications, AppToHostRequests, AppToHostNotifications>

type AnyHandler = (params: unknown) => unknown

export interface FakeHostOptions {
  endpoint: string
  token: string
  profile?: string
  hostVersion?: string
  hostBuild?: string
  protocol?: number
  e2e?: boolean
  desktop?: boolean
  pid?: number
  /** 故意把 hostProof 算错（测试小程序拒绝）。 */
  corruptHostProof?: boolean
  timeoutMs?: number
  /** 核对 socket 属主时当作「自己」的 uid（测试属主对不上的情况）；不给时是当前用户。 */
  ownerUid?: number | null
}

/** 连接前的属主核对没通过：没有建立连接，也什么都没发。 */
export class EndpointRejected extends Error {
  readonly reason: Exclude<OwnerCheck, { ok: true }>['reason']

  constructor(reason: Exclude<OwnerCheck, { ok: true }>['reason']) {
    super(`endpoint rejected: ${reason}`)
    this.name = 'EndpointRejected'
    this.reason = reason
  }
}

const HEX_64 = /^[0-9a-f]{64}$/

/** Host 一侧的 HMAC：密钥是口令的十六进制文本按 UTF-8 取的字节。 */
export function hmacHex(token: string, message: string): string {
  return createHmac('sha256', Buffer.from(token, 'utf8')).update(message, 'utf8').digest('hex')
}

function equalHex(expected: string, actual: unknown): boolean {
  if (typeof actual !== 'string' || !HEX_64.test(actual) || !HEX_64.test(expected)) return false
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'))
}

/** hello 回复的形状核对：拿不合格的回复算 HMAC 会在 'data' 监听里抛异常，所以先核对再用。 */
export function parseHelloResult(value: unknown): HelloResult | null {
  if (!isRecord(value)) return null
  const { protocol, appVersion, appBuild, instanceId, appNonce, appProof } = value
  if (typeof protocol !== 'number' || !Number.isInteger(protocol)) return null
  if (typeof appVersion !== 'string' || typeof appBuild !== 'string' || typeof instanceId !== 'string') return null
  if (typeof appNonce !== 'string' || !HEX_64.test(appNonce) || typeof appProof !== 'string' || !HEX_64.test(appProof)) return null
  return { protocol, appVersion, appBuild, instanceId, appNonce, appProof }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rpcErrorOf(message: Record<string, unknown>): RpcError | null {
  if (!isRecord(message.error)) return null
  const code = typeof message.error.code === 'number' ? message.error.code : RPC_ERROR.internal
  const data = message.error.data
  const info = isRecord(data) && typeof data.code === 'string'
    ? (typeof data.detail === 'string' ? { code: data.code, detail: data.detail } : { code: data.code })
    : { code: 'daybook/internal' }
  return new RpcError(code, info)
}

/** 等到 condition 成立：每次相关事件发生时调用 waiters 里的函数重新检查。 */
function waitFor(waiters: Set<() => void>, condition: () => boolean, timeoutMs: number): Promise<void> {
  if (condition()) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const check = (): void => {
      if (!condition()) return
      clearTimeout(timer)
      waiters.delete(check)
      resolve()
    }
    const timer = setTimeout(() => {
      waiters.delete(check)
      reject(new Error('timed out waiting'))
    }, timeoutMs)
    waiters.add(check)
  })
}

/** 一个认证完成的模拟 Host。 */
export class FakeHost {
  readonly socket: Socket
  readonly peer: HostPeer
  readonly hello: HelloResult
  readonly hostId: string
  readonly notifications: Array<{ method: string; params: unknown }> = []
  readonly #handlers = new Map<string, AnyHandler>()
  readonly #waiters = new Set<() => void>()
  #closed = false

  private constructor(socket: Socket, hello: HelloResult, hostId: string) {
    this.socket = socket
    this.hello = hello
    this.hostId = hostId
    this.peer = new RpcPeer({
      send: (message) => {
        if (socket.destroyed) throw new Error('socket closed')
        socket.write(encodeFrame(message))
      },
      defaultTimeoutMs: 5_000,
    })
    for (const method of APP_TO_HOST_REQUESTS) {
      this.peer.handle(method, async (params) => {
        const handler = this.#handlers.get(method)
        if (handler === undefined) throw new DaybookError('daybook/host/unavailable', method)
        return await handler(params) as never
      })
    }
    for (const method of APP_TO_HOST_NOTIFICATIONS) {
      this.peer.on(method, (params) => {
        this.notifications.push({ method, params })
        for (const waiter of [...this.#waiters]) waiter()
      })
    }
    socket.on('close', () => {
      this.#closed = true
      this.peer.close()
      for (const waiter of [...this.#waiters]) waiter()
    })
  }

  get closed(): boolean {
    return this.#closed
  }

  /** 设置小程序 → Host 请求（coach.start 等）的处理函数。 */
  handle<M extends keyof AppToHostRequests>(
    method: M,
    handler: (params: AppToHostRequests[M]['params']) => AppToHostRequests[M]['result'] | Promise<AppToHostRequests[M]['result']>,
  ): void {
    this.#handlers.set(method, handler as AnyHandler)
  }

  notificationsOf(method: string): unknown[] {
    return this.notifications.filter(item => item.method === method).map(item => item.params)
  }

  /** 等到收到第 n 条（从 1 数）指定方法的通知。 */
  async waitForNotification(method: string, count = 1, timeoutMs = 3_000): Promise<unknown> {
    await this.#waitFor(() => this.notificationsOf(method).length >= count, timeoutMs)
    return this.notificationsOf(method)[count - 1]
  }

  async waitClosed(timeoutMs = 3_000): Promise<void> {
    await this.#waitFor(() => this.#closed, timeoutMs)
  }

  /** Host 正常离开：发 host.bye，再关闭连接（design-spec 5.5「Host 离开」）。 */
  async bye(reason: HostByeReason = 'shutdown'): Promise<void> {
    this.peer.notify('host.bye', { reason })
    await this.close()
  }

  async close(): Promise<void> {
    if (!this.#closed) this.socket.end()
    await this.waitClosed()
  }

  #waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
    return waitFor(this.#waiters, condition, timeoutMs)
  }

  /**
   * 连接并完成双向认证。socket 属主不是自己时以 EndpointRejected 拒绝，不建立连接；
   * hello 回复格式不对或 appProof 不对时以 daybook/channel/proof-mismatch 拒绝，并且在此之前除了 hello 什么都没发；
   * 小程序回错误（协议不兼容、认证失败）时以对应的 RpcError 拒绝。
   */
  static connect(options: FakeHostOptions): Promise<FakeHost> {
    // 第 1 步：连接之前核对属主（审查 SEC-01 第 4 点）。别的本机账户在小程序退出后抢注同名路径时，这里就停下。
    const owner = checkEndpointOwner(options.endpoint, options.ownerUid === undefined ? {} : { uid: options.ownerUid })
    if (!owner.ok) return Promise.reject(new EndpointRejected(owner.reason))
    return new Promise<FakeHost>((resolve, reject) => {
      const socket = connect(options.endpoint)
      const hostNonce = randomBytes(32).toString('hex')
      const protocol = options.protocol ?? PROTOCOL_VERSION
      let settled = false
      let onFrame: (frame: unknown) => void = () => {}
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        reject(error)
      }
      const decoder = new FrameDecoder({
        maxFrameBytes: MAX_FRAME_BYTES,
        onFrame: (frame) => {
          try {
            onFrame(frame)
          } catch (error) {
            // 处理帧时的任何错误都不能从 'data' 监听里逃出去：认证前按握手失败处理，认证后断开连接。
            if (settled) socket.destroy()
            else fail(error instanceof Error ? error : new Error('handshake failed'))
          }
        },
      })
      const timer = setTimeout(() => {
        fail(new Error('handshake timed out'))
      }, options.timeoutMs ?? 3_000)
      socket.on('data', (chunk: Buffer) => {
        decoder.push(chunk)
      })
      socket.on('error', (error) => {
        fail(error)
      })
      socket.on('close', () => {
        fail(new Error('connection closed during handshake'))
      })
      socket.on('connect', () => {
        socket.write(encodeFrame({
          jsonrpc: '2.0',
          id: 1,
          method: 'hello',
          params: {
            protocol,
            hostVersion: options.hostVersion ?? '0.1.0',
            hostBuild: options.hostBuild ?? 'test-build',
            profile: options.profile ?? 'test',
            pid: options.pid ?? process.pid,
            desktop: options.desktop ?? false,
            e2e: options.e2e ?? false,
            hostNonce,
          },
        }))
      })
      onFrame = (frame) => {
        if (!isRecord(frame) || frame.id !== 1) {
          fail(new Error('unexpected frame before hello reply'))
          return
        }
        const error = rpcErrorOf(frame)
        if (error !== null) {
          fail(error)
          return
        }
        const hello = parseHelloResult(frame.result)
        if (hello === null) {
          // 回复格式不对：没法核对小程序的身份，和证明不对一样处理，断开，不再发任何消息。
          fail(new DaybookError('daybook/channel/proof-mismatch', 'malformed hello result'))
          return
        }
        const expected = hmacHex(options.token, appProofMessage(hostNonce, hello.appNonce))
        if (!equalHex(expected, hello.appProof)) {
          // 冒充的小程序：断开，不再发任何消息。
          fail(new DaybookError('daybook/channel/proof-mismatch'))
          return
        }
        if (hello.protocol !== protocol) {
          // 协议不一致时小程序本该回 -32001；回了成功但协议号不同，同样不能继续。
          fail(new DaybookError('daybook/channel/protocol-mismatch', `app protocol ${hello.protocol}`))
          return
        }
        let hostProof = hmacHex(options.token, hostProofMessage(hostNonce, hello.appNonce))
        if (options.corruptHostProof === true) hostProof = `${hostProof.slice(0, -1)}${hostProof.endsWith('0') ? '1' : '0'}`
        onFrame = (reply) => {
          if (!isRecord(reply) || reply.id !== 2) {
            fail(new Error('unexpected frame before auth reply'))
            return
          }
          const authError = rpcErrorOf(reply)
          if (authError !== null) {
            fail(authError)
            return
          }
          const hostId = isRecord(reply.result) && typeof reply.result.hostId === 'string' ? reply.result.hostId : ''
          if (hostId === '') {
            fail(new Error('malformed auth result'))
            return
          }
          settled = true
          clearTimeout(timer)
          socket.removeAllListeners('error')
          socket.removeAllListeners('close')
          socket.on('error', () => {})
          const host = new FakeHost(socket, hello, hostId)
          // 同一块数据里紧跟在 auth 回复后面的帧（例如 app.state）也交给 RpcPeer。
          onFrame = (next) => {
            host.peer.receive(next)
          }
          resolve(host)
        }
        socket.write(encodeFrame({ jsonrpc: '2.0', id: 2, method: 'auth', params: { hostProof } }))
      }
    })
  }
}

/** 不做握手的原始连接：直接写字节、收帧，用来测认证前的各种违规。 */
export class RawClient {
  readonly socket: Socket
  readonly frames: unknown[] = []
  #closed = false
  readonly #waiters = new Set<() => void>()

  private constructor(socket: Socket) {
    this.socket = socket
    const decoder = new FrameDecoder({
      maxFrameBytes: MAX_FRAME_BYTES,
      onFrame: (frame) => {
        this.frames.push(frame)
        this.#wake()
      },
    })
    socket.on('data', (chunk: Buffer) => {
      decoder.push(chunk)
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      this.#closed = true
      this.#wake()
    })
  }

  static connect(endpoint: string): Promise<RawClient> {
    return new Promise<RawClient>((resolve, reject) => {
      const socket = connect(endpoint)
      socket.once('error', reject)
      socket.once('connect', () => {
        socket.off('error', reject)
        resolve(new RawClient(socket))
      })
    })
  }

  get closed(): boolean {
    return this.#closed
  }

  send(message: unknown): void {
    this.socket.write(encodeFrame(message))
  }

  write(data: string | Uint8Array): void {
    this.socket.write(data)
  }

  async nextFrame(index = 0, timeoutMs = 3_000): Promise<unknown> {
    await this.#waitFor(() => this.frames.length > index, timeoutMs)
    return this.frames[index]
  }

  async waitClosed(timeoutMs = 3_000): Promise<void> {
    await this.#waitFor(() => this.#closed, timeoutMs)
  }

  destroy(): void {
    this.socket.destroy()
  }

  #wake(): void {
    for (const waiter of [...this.#waiters]) waiter()
  }

  #waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
    return waitFor(this.#waiters, condition, timeoutMs)
  }
}

/** 一个合法格式的 hello 参数（原始连接测试用）。 */
export function helloParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: PROTOCOL_VERSION,
    hostVersion: '0.1.0',
    hostBuild: 'test-build',
    profile: 'raw',
    pid: process.pid,
    desktop: false,
    e2e: false,
    hostNonce: randomBytes(32).toString('hex'),
    ...overrides,
  }
}
