// MCP 的 HTTP 外壳（design-spec 7、12.1）：五道检查的顺序与返回码、只绑回环、串行、端口占用只记日志、口令轮换立即生效。
// 监听 0 号端口，Host 头用 node:http 手写（fetch 不让改 Host）。
import { createServer, request, type Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agentRoute, McpHttpServer, MCP_MAX_BODY_BYTES, talkPath, talkRoute, type McpHttpReply } from '../../../../src/app/main/mcp/http.ts'
import type { McpAgent } from '../../../../src/shared/mcp.ts'
import { MemoryLogger } from '../infra/helpers.ts'

const TOKEN = 'a'.repeat(64)

interface Sent {
  status: number
  body: string
  headers: Record<string, string | string[] | undefined>
}

interface SendOptions {
  method?: string
  path?: string
  headers?: Record<string, string | undefined>
  body?: string
  /** 不给时按 127.0.0.1:<端口>。 */
  host?: string
  auth?: string | null
}

let logger: MemoryLogger
let server: McpHttpServer
let token = TOKEN
let calls: Array<{ agent: McpAgent; body: string }>
let handle: (agent: McpAgent, body: string) => Promise<McpHttpReply>
const extras: Array<{ close: () => Promise<void> }> = []

function send(port: number, options: SendOptions = {}): Promise<Sent> {
  const headers: Record<string, string> = {
    Host: options.host ?? `127.0.0.1:${port}`,
    'Content-Type': 'application/json',
  }
  if (options.auth !== null) headers.Authorization = options.auth ?? `Bearer ${TOKEN}`
  // 值为 undefined 的覆盖项表示去掉这个头
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    if (value === undefined) Reflect.deleteProperty(headers, key)
    else headers[key] = value
  }
  const body = options.body ?? '{"jsonrpc":"2.0","id":1,"method":"ping"}'
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: options.method ?? 'POST', path: options.path ?? '/mcp/claude-code', headers, agent: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers })
      })
    })
    req.on('error', reject)
    req.end(options.method === 'GET' ? undefined : body)
  })
}

async function start(options: { maxBodyBytes?: number; now?: () => number } = {}): Promise<number> {
  server = new McpHttpServer({
    port: 0,
    token: () => token,
    route: agentRoute,
    logger,
    handle: (agent, body) => handle(agent, body),
    ...options,
  })
  const result = await server.listen()
  if (!result.ok) throw new Error(`listen failed: ${result.code}`)
  return result.port
}

beforeEach(() => {
  logger = new MemoryLogger()
  token = TOKEN
  calls = []
  handle = (agent, body) => {
    calls.push({ agent, body })
    return Promise.resolve({ status: 200, body: '{"jsonrpc":"2.0","id":1,"result":{}}' })
  }
})

afterEach(async () => {
  await server.close()
  for (const extra of extras.splice(0)) await extra.close()
})

describe('McpHttpServer', () => {
  it('通过全部检查的 POST：回 JSON，agent 取自路径，请求体原样交给处理函数', async () => {
    const port = await start()
    const sent = await send(port, { path: '/mcp/codex', body: '{"hello":"世界"}' })
    expect(sent.status).toBe(200)
    expect(sent.headers['content-type']).toBe('application/json')
    expect(JSON.parse(sent.body)).toEqual({ jsonrpc: '2.0', id: 1, result: {} })
    expect(calls).toEqual([{ agent: 'codex', body: '{"hello":"世界"}' }])
  })

  it('内容类型带 charset、scheme 大小写不同、Host 用 localhost 都接受', async () => {
    const port = await start()
    expect((await send(port, { headers: { 'Content-Type': 'application/json; charset=utf-8' } })).status).toBe(200)
    expect((await send(port, { auth: `bearer ${TOKEN}` })).status).toBe(200)
    expect((await send(port, { host: `LOCALHOST:${port}` })).status).toBe(200)
  })

  it('202 没有响应体', async () => {
    handle = () => Promise.resolve({ status: 202, body: null })
    const port = await start()
    const sent = await send(port)
    expect(sent.status).toBe(202)
    expect(sent.body).toBe('')
  })

  it('只绑 127.0.0.1', async () => {
    await start()
    expect(server.host).toBe('127.0.0.1')
  })

  it('① Host 头不是 127.0.0.1:<端口> 或 localhost:<端口> 一律 403，即使口令对', async () => {
    const port = await start()
    for (const host of ['evil.example.com', `evil.example.com:${port}`, `127.0.0.1:${port + 1}`, '127.0.0.1', `localhost.evil.com:${port}`, `[::1]:${port}`]) {
      expect((await send(port, { host })).status, host).toBe(403)
    }
    expect(calls).toEqual([])
    expect(logger.entries.filter(entry => entry.event === 'mcp.auth-failed').every(entry => (entry.fields as { reason: string }).reason === 'host')).toBe(true)
  })

  it('② 带 Origin 头一律 403（口令对也一样）', async () => {
    const port = await start()
    expect((await send(port, { headers: { Origin: 'http://127.0.0.1' } })).status).toBe(403)
    expect((await send(port, { headers: { Origin: 'null' } })).status).toBe(403)
    expect(logger.find('mcp.auth-failed')?.fields).toEqual({ reason: 'origin' })
    expect(calls).toEqual([])
  })

  it('③ 口令：缺、错、长度不同、前缀相同、只在查询串里都是 401，带 WWW-Authenticate', async () => {
    const port = await start()
    const cases: SendOptions[] = [
      { auth: null },
      { auth: 'Bearer wrong' },
      { auth: `Bearer ${TOKEN}x` },
      { auth: `Bearer ${TOKEN.slice(0, 63)}` },
      { auth: `Bearer ${'a'.repeat(63)}b` },
      { auth: 'Basic YTpi' },
      { auth: TOKEN },
      { auth: null, path: `/mcp/claude-code?token=${TOKEN}` },
      { auth: null, path: `/mcp/claude-code?access_token=${TOKEN}` },
    ]
    for (const item of cases) {
      const sent = await send(port, item)
      expect(sent.status, JSON.stringify(item.auth)).toBe(401)
      expect(sent.headers['www-authenticate']).toBe('Bearer')
    }
    expect(calls).toEqual([])
    // 日志只有原因类别，没有口令和请求头
    expect(logger.dump()).not.toContain(TOKEN)
    expect(logger.dump()).not.toContain('wrong')
    expect(logger.entries.every(entry => entry.event === 'mcp.auth-failed')).toBe(true)
  })

  it('被拒请求的日志按原因限流：每种原因每分钟只记第一条，下一次带上被压掉的条数（审查 #168）', async () => {
    let now = 1_000_000
    const port = await start({ now: () => now })
    for (let i = 0; i < 50; i++) {
      expect((await send(port, { headers: { Origin: 'http://evil.example' } })).status).toBe(403)
      expect((await send(port, { auth: 'Bearer wrong' })).status).toBe(401)
    }
    const failed = (): Array<Record<string, unknown>> => logger.entries.filter(entry => entry.event === 'mcp.auth-failed').map(entry => entry.fields as Record<string, unknown>)
    // 两种原因各一条；请求照常回 403、401
    expect(failed()).toEqual([{ reason: 'origin' }, { reason: 'bad-token' }])
    now += 60_000
    await send(port, { auth: 'Bearer wrong' })
    expect(failed().at(-1)).toEqual({ reason: 'bad-token', suppressed: 49 })
  })

  it('③ 口令轮换：口令函数换了值，旧口令马上失效', async () => {
    const port = await start()
    expect((await send(port)).status).toBe(200)
    token = 'b'.repeat(64)
    expect((await send(port)).status).toBe(401)
    expect((await send(port, { auth: `Bearer ${token}` })).status).toBe(200)
  })

  it('④ 路径只认 /mcp/<固定的 agent>：未知 agent、别的路径、多一级都是 404', async () => {
    const port = await start()
    for (const path of ['/mcp/unknown', '/mcp/', '/mcp', '/', '/mcp/claude-code/extra', '/other/claude-code', '/mcp/Claude-Code']) {
      expect((await send(port, { path })).status, path).toBe(404)
    }
    for (const agent of ['claude-code', 'codex', 'kimi', 'workbuddy', 'other']) {
      expect((await send(port, { path: `/mcp/${agent}` })).status, agent).toBe(200)
    }
    // 查询串不影响路径匹配
    expect((await send(port, { path: '/mcp/kimi?x=1' })).status).toBe(200)
  })

  it('内置 Agent 的监听只认 /mcp/dsh/<talkId>；两边的口令和路径都不通用', async () => {
    const talkId = `tlk_${'0'.repeat(31)}1`
    const external = await start()
    const secret = 'c'.repeat(64)
    const seen: string[] = []
    const builtin = new McpHttpServer<string>({
      port: 0,
      token: () => secret,
      route: talkRoute,
      logger,
      handle: (caller) => {
        seen.push(caller)
        return Promise.resolve({ status: 200, body: '{}' })
      },
    })
    extras.push(builtin)
    const opened = await builtin.listen()
    if (!opened.ok) throw new Error('listen failed')
    const inside = opened.port
    expect(builtin.host).toBe('127.0.0.1')
    const own = { auth: `Bearer ${secret}` }
    expect((await send(inside, { ...own, path: talkPath(talkId) })).status).toBe(200)
    expect(seen).toEqual([talkId])
    // 外部口令打内置：过不了口令这一关；内置口令打外部也一样
    expect((await send(inside, { path: talkPath(talkId) })).status).toBe(401)
    expect((await send(external, { ...own, path: '/mcp/codex' })).status).toBe(401)
    // 口令对、路径不是自己的
    expect((await send(external, { path: talkPath(talkId) })).status).toBe(404)
    expect((await send(external, { path: '/mcp/dsh' })).status).toBe(404)
    for (const path of ['/mcp/codex', '/mcp/dsh', '/mcp/dsh/', '/mcp/dsh/x', `${talkPath(talkId)}/x`, `/mcp/dsh/${talkId.replace('tlk', 'tsk')}`]) {
      expect((await send(inside, { ...own, path })).status, path).toBe(404)
    }
    expect(calls).toEqual([])
    expect(seen).toEqual([talkId])
  })

  it('④ 请求目标格式异常也只是 404，不会抛出异常打断进程', async () => {
    const port = await start()
    for (const path of ['http://[', '//[', '/mcp/claude-code%', 'http://[::1']) {
      const sent = await send(port, { path }).catch((error: unknown) => error as NodeJS.ErrnoException)
      if (sent instanceof Error) {
        // 只有被 http 解析器自己拒绝的目标才允许断开；已知会让 new URL 抛错的 http://[ 必须收到 404
        expect(path, String(sent)).not.toBe('http://[')
        continue
      }
      expect(sent.status, path).toBe(404)
    }
    // 服务器还活着
    expect((await send(port)).status).toBe(200)
  })

  it('拒绝的请求声明 Connection: close，不读请求体（没口令的超大请求体不会被读完）', async () => {
    const port = await start()
    for (const options of [{ host: 'evil.com' }, { auth: null }, { path: '/mcp/unknown' }, { method: 'PUT' }, { headers: { 'Content-Type': 'text/plain' } }]) {
      const sent = await send(port, { ...options, body: 'x'.repeat(256 * 1024) }).catch((error: unknown) => error as NodeJS.ErrnoException)
      if (sent instanceof Error) {
        expect(['ECONNRESET', 'EPIPE']).toContain(sent.code)
        continue
      }
      expect(sent.status).toBeGreaterThanOrEqual(400)
      expect(sent.headers.connection).toBe('close')
    }
    expect(calls).toEqual([])
  })

  it('⑤ 只收 POST（405，Allow: POST）、application/json（415）', async () => {
    const port = await start()
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
      const sent = await send(port, { method })
      expect(sent.status, method).toBe(405)
      expect(sent.headers.allow).toBe('POST')
    }
    expect((await send(port, { headers: { 'Content-Type': 'text/plain' } })).status).toBe(415)
    expect((await send(port, { headers: { 'Content-Type': undefined } })).status).toBe(415)
    expect(calls).toEqual([])
  })

  it('⑤ 请求体超过上限 413（声明的长度、实际的长度都挡），没超的照常处理', async () => {
    const port = await start({ maxBodyBytes: 64 })
    expect((await send(port, { body: 'x'.repeat(64) })).status).toBe(200)
    const big = await send(port, { body: 'x'.repeat(65) }).catch((error: unknown) => error as NodeJS.ErrnoException)
    // 服务端回 413 后断开连接：客户端要么收到 413，要么在写请求体时看到连接被重置
    if (big instanceof Error) expect(['ECONNRESET', 'EPIPE']).toContain(big.code)
    else expect(big.status).toBe(413)
    expect(calls.map(call => call.body.length)).toEqual([64])
  })

  it('请求体的默认上限是 1 MiB', async () => {
    expect(MCP_MAX_BODY_BYTES).toBe(1024 * 1024)
    const port = await start()
    const over = await send(port, { body: ' '.repeat(MCP_MAX_BODY_BYTES + 1) }).catch((error: unknown) => error as NodeJS.ErrnoException)
    if (over instanceof Error) expect(['ECONNRESET', 'EPIPE']).toContain(over.code)
    else expect(over.status).toBe(413)
    expect(calls).toEqual([])
  })

  it('检查的顺序：Host → Origin → 口令 → 路径 → 方法 → 内容类型', async () => {
    const port = await start()
    // Host 不对时，口令错、路径错、方法错都不看
    expect((await send(port, { host: 'evil.com', auth: null, path: '/x', method: 'GET' })).status).toBe(403)
    // Origin 排在口令前面
    expect((await send(port, { headers: { Origin: 'http://a' }, auth: 'Bearer wrong' })).status).toBe(403)
    // 口令排在路径前面：没口令不会泄露哪些路径存在
    expect((await send(port, { auth: null, path: '/mcp/unknown' })).status).toBe(401)
    // 路径排在方法前面
    expect((await send(port, { path: '/mcp/unknown', method: 'GET' })).status).toBe(404)
    // 方法排在内容类型前面
    expect((await send(port, { method: 'GET', headers: { 'Content-Type': 'text/plain' } })).status).toBe(405)
  })

  it('请求串行处理：后一个等前一个做完才开始', async () => {
    const events: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    handle = async (_agent, body) => {
      events.push(`start ${body}`)
      if (body === 'first') await gate
      events.push(`end ${body}`)
      return { status: 200, body: '{}' }
    }
    const port = await start()
    const first = send(port, { body: 'first' })
    // 第一个已经进了处理函数，再发第二个
    while (!events.includes('start first')) await new Promise(resolve => setTimeout(resolve, 5))
    const second = send(port, { body: 'second' })
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(events).toEqual(['start first'])
    release()
    await Promise.all([first, second])
    expect(events).toEqual(['start first', 'end first', 'start second', 'end second'])
  })

  it('处理函数抛错：回 500，后面的请求照常处理，日志只有错误码', async () => {
    let fail = true
    handle = () => {
      if (fail) return Promise.reject(new Error('SECRET-MESSAGE'))
      return Promise.resolve({ status: 200, body: '{}' })
    }
    const port = await start()
    expect((await send(port)).status).toBe(500)
    fail = false
    expect((await send(port)).status).toBe(200)
    expect(logger.find('mcp.handler-failed')?.fields).toEqual({ error: 'Error' })
    expect(logger.dump()).not.toContain('SECRET-MESSAGE')
  })

  it('close：端口释放（连接被拒），keep-alive 的连接也被断开', async () => {
    const port = await start()
    expect((await send(port)).status).toBe(200)
    await server.close()
    await expect(send(port)).rejects.toMatchObject({ code: 'ECONNREFUSED' })
  })

  it('端口被占用：listen 返回 port-in-use，只记日志，不抛错', async () => {
    const blocker: Server = createServer()
    await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve))
    extras.push({
      close: () => new Promise<void>((resolve) => {
        blocker.close(() => {
          resolve()
        })
      }),
    })
    const busy = (blocker.address() as AddressInfo).port
    server = new McpHttpServer({ port: busy, token: () => TOKEN, route: agentRoute, logger, handle })
    const result = await server.listen()
    expect(result).toEqual({ ok: false, status: 'port-in-use', code: 'EADDRINUSE' })
    expect(logger.find('mcp.listen-failed')).toMatchObject({ level: 'warn', fields: { code: 'EADDRINUSE' } })
    // 没监听过时 close 是空操作
    await server.close()
  })
})
