// MCP 的 HTTP 外壳（V0.1.4 design-spec 2.1、7）：node:http，只绑 127.0.0.1，每个请求一个 POST、回一个 JSON（Streamable HTTP 的最简形态，
// 不开 SSE、不发 Mcp-Session-Id）。
// 请求检查按这个顺序，前一道不过就不看后面的：
//   ① Host 头必须是 127.0.0.1:<端口> 或 localhost:<端口>（挡 DNS 重绑定）→ 403
//   ② 带 Origin 头一律拒绝（浏览器页面发来的请求；本机的 Agent 客户端不会带）→ 403
//   ③ Authorization: Bearer <口令>，两边先 sha256 再 timingSafeEqual（长度不同也不会提前返回）；不接受查询串里的口令 → 401
//   ④ 路径：由 route 认出调用方，认不出 → 404。外部接入只认 /mcp/<agent>（agentRoute），内置 Agent 的监听只认 /mcp/dsh/<talkId>
//      （talkRoute）。两个监听是两个实例，端口、口令、路径都不通用：拿外部口令打内置的端口过不了 ③，拿内置路径打外部的端口过不了 ④
//   ⑤ 只收 POST（405）、application/json（415）、请求体不超过 1 MiB（413）
// 请求体通过检查之后挂进一条 Promise 链串行处理：同一时刻只执行一个工具（node:sqlite 是同步 API，连发请求会拖慢快速记录小窗）。
// 日志只记原因类别和错误码；口令、请求头、请求体和结果一律不传给 logger。

import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { BUILTIN_AGENT, isMcpAgent, type McpAgent } from '../../../shared/mcp.ts'
import { isIdOf } from '../../../shared/ids.ts'
import { createLogLimiter } from '../log-limit.ts'
import { errorCode, type CompanionLogger } from '../logger.ts'

/** 请求体上限（design-spec 7 ⑤）。 */
export const MCP_MAX_BODY_BYTES = 1024 * 1024

export interface McpHttpReply {
  status: number
  /** 已经序列化好的 JSON；null 表示没有响应体（202）。 */
  body: string | null
}

/** 外部 Agent 的路径：`/mcp/<agent>`，agent 只认固定集合。 */
export function agentRoute(pathname: string): McpAgent | null {
  const agent = /^\/mcp\/([^/]+)$/.exec(pathname)?.[1]
  return isMcpAgent(agent) ? agent : null
}

const TALK_PATH = `/mcp/${BUILTIN_AGENT}/`

/** 内置 Agent 的路径：`/mcp/dsh/<talkId>`。这里只看形状，对话在不在由 tools/call 核对。 */
export function talkRoute(pathname: string): string | null {
  const talkId = pathname.startsWith(TALK_PATH) ? pathname.slice(TALK_PATH.length) : ''
  return isIdOf('talk', talkId) ? talkId : null
}

export function talkPath(talkId: string): string {
  return `${TALK_PATH}${talkId}`
}

export interface McpHttpOptions<C extends string = McpAgent> {
  /** 监听端口；0 让系统挑一个（内置 Agent 的监听、单测）。 */
  port: number
  /** 当前口令。每个请求现取：重新生成口令之后旧口令立即失效。 */
  token: () => string
  /** 从路径认出调用方；认不出返回 null（404）。 */
  route: (pathname: string) => C | null
  /** 通过全部检查后处理一个请求体（JSON-RPC 文本）。这里保证串行调用。 */
  handle: (caller: C, body: string) => Promise<McpHttpReply>
  logger: CompanionLogger
  maxBodyBytes?: number
  /** 只为单测：限流用的时钟。 */
  now?: () => number
}

export type McpListenResult =
  | { ok: true; port: number }
  | { ok: false; status: 'port-in-use' | 'error'; code: string }

/** 两边先做 sha256 再比较：固定 32 字节，timingSafeEqual 不会因为长度不同抛错，也不泄露口令长度。 */
function sameToken(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

/** Authorization: Bearer <口令>；scheme 不区分大小写，口令取空白后面的整段。 */
function bearerOf(header: string | undefined): string | null {
  if (header === undefined) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

function send(response: ServerResponse, status: number, body: string | null, extra: Record<string, string> = {}): void {
  const headers: Record<string, string> = { 'Cache-Control': 'no-store', ...extra }
  if (body !== null) {
    headers['Content-Type'] = 'application/json'
    headers['Content-Length'] = String(Buffer.byteLength(body))
  }
  response.writeHead(status, headers)
  response.end(body ?? undefined)
}

function sendError(response: ServerResponse, status: number, error: string, extra: Record<string, string> = {}): void {
  send(response, status, JSON.stringify({ error }), extra)
}

/**
 * 拒绝一个请求：回错误、声明 Connection: close，响应写完后断开连接，不去读请求体。
 * 坑：拒绝之后如果 resume() 把请求体读完再丢，没有口令的本机进程也能用一个超大或不停分块的请求体占住主进程的事件循环
 * （快速记录小窗、计时在同一个循环里）。1 MiB 的上限只对通过鉴权的请求生效，所以每个拒绝分支都走这里。
 */
function reject(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  error: string,
  extra: Record<string, string> = {},
): void {
  sendError(response, status, error, { ...extra, Connection: 'close' })
  response.once('finish', () => {
    request.destroy()
  })
}

export class McpHttpServer<C extends string = McpAgent> {
  readonly #options: McpHttpOptions<C>
  readonly #maxBody: number
  #server: Server | null = null
  #port = 0
  /** 串行链：每个请求的处理接在上一个后面；上一个失败也不影响后面的。 */
  #tail: Promise<unknown> = Promise.resolve()
  /** 被拒请求的日志按原因限流：没有口令的一方也能循环发请求，不能让它把诊断日志轮换光。 */
  readonly #authLogLimit: (reason: string) => number | null

  constructor(options: McpHttpOptions<C>) {
    this.#options = options
    this.#maxBody = options.maxBodyBytes ?? MCP_MAX_BODY_BYTES
    this.#authLogLimit = createLogLimiter(options.now)
  }

  /** 实际监听的端口（listen 成功之后）。 */
  get port(): number {
    return this.#port
  }

  /** 实际绑定的地址（listen 成功之后）：应当只会是 127.0.0.1。 */
  get host(): string | null {
    const address = this.#server?.address()
    return typeof address === 'object' && address !== null ? address.address : null
  }

  /**
   * 开始监听。端口被占用等失败只记日志、通过返回值告诉调用方，不抛错：路径 A 照常（design-spec 2.4）。
   * 只绑 127.0.0.1：IPv4 回环，不绑 0.0.0.0，也不绑 ::1。
   */
  listen(): Promise<McpListenResult> {
    const server = createServer((request, response) => {
      try {
        this.#onRequest(request, response)
      } catch (error) {
        // 任何没想到的异常都不能逃出监听回调：那会变成 uncaughtException，让常驻小程序整个退出
        this.#options.logger.error('mcp.request-failed', { error: errorCode(error) })
        if (!response.headersSent) reject(request, response, 500, 'internal')
        else response.destroy()
      }
    })
    return new Promise((resolve) => {
      server.once('error', (error: NodeJS.ErrnoException) => {
        const code = error.code ?? 'unknown'
        this.#options.logger.warn('mcp.listen-failed', { code })
        resolve({ ok: false, status: code === 'EADDRINUSE' ? 'port-in-use' : 'error', code })
      })
      server.listen({ host: '127.0.0.1', port: this.#options.port, exclusive: true }, () => {
        const address = server.address()
        this.#port = typeof address === 'object' && address !== null ? address.port : this.#options.port
        this.#server = server
        // 监听之后的运行期错误只记日志（监听阶段的错误由上面的 once 处理）
        server.on('error', (error: NodeJS.ErrnoException) => {
          this.#options.logger.warn('mcp.server-error', { code: errorCode(error) })
        })
        resolve({ ok: true, port: this.#port })
      })
    })
  }

  /** 停止监听并断开已有连接（keep-alive 的连接不断开会让端口一直释放不掉），等已经在处理的请求做完。 */
  async close(): Promise<void> {
    const server = this.#server
    this.#server = null
    if (server === null) return
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
      server.closeAllConnections()
    })
    await this.#tail.catch(() => undefined)
  }

  #authFailed(request: IncomingMessage, response: ServerResponse, status: 401 | 403, reason: string): void {
    const suppressed = this.#authLogLimit(reason)
    if (suppressed !== null) this.#options.logger.warn('mcp.auth-failed', suppressed > 0 ? { reason, suppressed } : { reason })
    if (status === 401) reject(request, response, 401, 'unauthorized', { 'WWW-Authenticate': 'Bearer' })
    else reject(request, response, 403, 'forbidden')
  }

  #onRequest(request: IncomingMessage, response: ServerResponse): void {
    // ① Host 头：端口以实际监听的为准
    const host = (request.headers.host ?? '').toLowerCase()
    if (host !== `127.0.0.1:${this.#port}` && host !== `localhost:${this.#port}`) {
      this.#authFailed(request, response, 403, 'host')
      return
    }
    // ② Origin：有就拒绝
    if (request.headers.origin !== undefined) {
      this.#authFailed(request, response, 403, 'origin')
      return
    }
    // ③ 口令：只看 Authorization 头，查询串里带的不算
    const given = bearerOf(request.headers.authorization)
    if (given === null) {
      this.#authFailed(request, response, 401, 'no-token')
      return
    }
    if (!sameToken(given, this.#options.token())) {
      this.#authFailed(request, response, 401, 'bad-token')
      return
    }
    // ④ 路径
    // 不用 new URL 解析：请求目标格式异常（例如 `[`）时它会抛 TypeError
    const pathname = (request.url ?? '/').split('?', 1)[0] ?? '/'
    const caller = this.#options.route(pathname)
    if (caller === null) {
      reject(request, response, 404, 'not-found')
      return
    }
    // ⑤ 方法、内容类型、请求体
    if (request.method !== 'POST') {
      reject(request, response, 405, 'method-not-allowed', { Allow: 'POST' })
      return
    }
    const contentType = (request.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase()
    if (contentType !== 'application/json') {
      reject(request, response, 415, 'unsupported-media-type')
      return
    }
    this.#readBody(request, response, (body) => {
      this.#enqueue(caller, body, response)
    })
  }

  /** 读请求体，超过上限就回 413 并断开连接（不把整个超大的体读完）。 */
  #readBody(request: IncomingMessage, response: ServerResponse, done: (body: string) => void): void {
    const declared = Number(request.headers['content-length'])
    const tooLarge = (): void => {
      request.removeAllListeners('data')
      reject(request, response, 413, 'payload-too-large')
    }
    if (Number.isFinite(declared) && declared > this.#maxBody) {
      tooLarge()
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    let aborted = false
    request.on('data', (chunk: Buffer) => {
      if (aborted) return
      size += chunk.length
      if (size > this.#maxBody) {
        aborted = true
        tooLarge()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (!aborted) done(Buffer.concat(chunks).toString('utf8'))
    })
    request.on('error', () => {
      // 客户端中途断开：没有谁在等响应了。
    })
  }

  #enqueue(caller: C, body: string, response: ServerResponse): void {
    const run = async (): Promise<void> => {
      let reply: McpHttpReply
      try {
        reply = await this.#options.handle(caller, body)
      } catch (error) {
        this.#options.logger.error('mcp.handler-failed', { error: errorCode(error) })
        sendError(response, 500, 'internal')
        return
      }
      if (!response.writableEnded && !response.destroyed) send(response, reply.status, reply.body)
    }
    this.#tail = this.#tail.then(run, run)
  }
}
