// socket 服务认证之后的行为：处理函数的注入与默认值、e2e 方法的三个条件、通知交给 hub、关闭（design-spec 6、13）。
import { existsSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import type { HostConnection, HostRequestContext } from '../../../src/app/main/ipc-server.ts'
import { DaybookError } from '../../../src/shared/errors.ts'
import { HOST_TO_APP_REQUESTS, RPC_ERROR, type HostState } from '../../../src/shared/protocol.ts'
import { RpcError } from '../../../src/shared/rpc.ts'
import type { ScopeToolResult } from '../../../src/shared/tools.ts'
import { FakeHost } from './infra/fake-host.ts'
import { trapProcessErrors, useTempDir, waitUntil } from './infra/helpers.ts'
import { startServer, type ServerHarness, type ServerOverrides } from './infra/server.ts'

trapProcessErrors()
const tempDir = useTempDir('ipc')

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function server(overrides: ServerOverrides = {}): Promise<ServerHarness> {
  const harness = await startServer(tempDir(), overrides)
  cleanups.push(harness.close)
  return harness
}

async function host(harness: ServerHarness, options: Partial<Parameters<typeof FakeHost.connect>[0]> = {}): Promise<FakeHost> {
  const connected = await FakeHost.connect({ endpoint: harness.endpoint.path, token: harness.token, ...options })
  cleanups.push(() => connected.close())
  return connected
}

const UNATTACHED: ScopeToolResult = { attached: false, note: 'not attached', projects: [], tasks: [] }
const CALL = { sessionId: 'dsh-session', sessionChain: [], callId: 'call-1', args: {} }
const STATE: HostState = { materialBudget: 8_000, appearance: { locale: 'en', theme: 'light' }, model: { available: true, name: 'flash' }, catalog: { options: null, fallback: null }, pagesOnline: 2, agent: { available: false } }

async function rpcError(promise: Promise<unknown>): Promise<RpcError> {
  const error = await promise.catch((e: unknown) => e)
  if (!(error instanceof RpcError)) throw new Error('expected RpcError')
  return error
}

describe('处理函数', () => {
  it('ping 默认回 {}；没接上的方法回 daybook/host/unavailable', async () => {
    const harness = await server()
    const h = await host(harness)
    await expect(h.peer.request('ping', {})).resolves.toEqual({})
    const error = await rpcError(h.peer.request('tool.scope', CALL))
    expect(error.rpcCode).toBe(RPC_ERROR.business)
    expect(error.info).toEqual({ code: 'daybook/host/unavailable', detail: 'tool.scope' })
  })

  it('注入的处理函数拿到发来请求的连接；setHandler 对已建立的连接也生效，撤掉后回到默认', async () => {
    const harness = await server()
    const h = await host(harness, { profile: 'web', hostVersion: '0.1.2' })
    const contexts: HostRequestContext[] = []
    harness.server.setHandler('tool.scope', (params, context) => {
      contexts.push(context)
      expect(params).toEqual(CALL)
      return UNATTACHED
    })
    await expect(h.peer.request('tool.scope', CALL)).resolves.toEqual(UNATTACHED)
    expect(contexts[0]?.connection.id).toBe(h.hostId)
    expect(contexts[0]?.connection).toMatchObject({ profile: 'web', hostVersion: '0.1.2', hostBuild: 'test-build', desktop: false })
    harness.server.setHandler('tool.scope', undefined)
    expect((await rpcError(h.peer.request('tool.scope', CALL))).info.code).toBe('daybook/host/unavailable')
    harness.server.setHandler('ping', undefined)
    await expect(h.peer.request('ping', {})).resolves.toEqual({})
  })

  it('构造时注入的处理函数也生效；抛出的业务错误原样回给 Host', async () => {
    const harness = await server({
      handlers: {
        'ui.show': () => ({}),
        'app.quit': () => {
          throw new DaybookError('daybook/db/write-failed', 'EACCES')
        },
      },
    })
    const h = await host(harness)
    await expect(h.peer.request('ui.show', { target: 'main' })).resolves.toEqual({})
    expect((await rpcError(h.peer.request('app.quit', { reason: 'restart' }))).info).toEqual({ code: 'daybook/db/write-failed', detail: 'EACCES' })
  })

  it('认证之后的大帧（超过认证前的 64 KiB）照常处理', async () => {
    const harness = await server()
    harness.server.setHandler('tool.search', params => ({ attached: false, hits: [], note: String(params.args.query.length) }))
    const h = await host(harness)
    const query = 'x'.repeat(200 * 1024)
    await expect(h.peer.request('tool.search', { ...CALL, args: { query } })).resolves.toEqual({ attached: false, hits: [], note: String(query.length) })
  })

  it('注册的方法与协议表一致（hello、auth 在认证前单独处理）', async () => {
    const harness = await server()
    const h = await host(harness)
    await expect(h.peer.request('ping', {})).resolves.toEqual({})
    const connection = harness.server.connections()[0] as HostConnection
    expect(connection.peer.handledMethods().sort()).toEqual(HOST_TO_APP_REQUESTS.filter(m => m !== 'hello' && m !== 'auth' && m !== 'e2e.run').sort())
  })
})

describe('e2e.run 的三个条件（design-spec 13）', () => {
  const cases: Array<{ name: string; mode: 'e2e' | 'smoke' | null; defaultHome: boolean; hello: boolean; open: boolean }> = [
    { name: 'e2e 模式 + hello.e2e + 非默认目录', mode: 'e2e', defaultHome: false, hello: true, open: true },
    { name: '不是 e2e 模式', mode: null, defaultHome: false, hello: true, open: false },
    { name: '冒烟模式', mode: 'smoke', defaultHome: false, hello: true, open: false },
    { name: 'hello.e2e 为假', mode: 'e2e', defaultHome: false, hello: false, open: false },
    { name: '默认数据目录', mode: 'e2e', defaultHome: true, hello: true, open: false },
  ]
  for (const c of cases) {
    it(`${c.name} → ${c.open ? '开放' : '不开放'}`, async () => {
      const harness = await server({ mode: c.mode, defaultHome: c.defaultHome, handlers: { 'e2e.run': () => ({ ok: true }) } })
      const h = await host(harness, { e2e: c.hello })
      const request = h.peer.request('e2e.run', { command: { action: 'noop' } })
      if (c.open) {
        await expect(request).resolves.toEqual({ ok: true })
        expect(harness.server.connections()[0]?.e2eAllowed).toBe(true)
      } else {
        expect((await rpcError(request)).rpcCode).toBe(RPC_ERROR.methodNotFound)
      }
    })
  }
})

describe('通知与连接的结束', () => {
  it('host.state 交给 hub，也交给额外的订阅方', async () => {
    const harness = await server()
    const seen: string[] = []
    harness.server.onNotification((method) => {
      seen.push(method)
    })
    const h = await host(harness)
    h.peer.notify('host.state', STATE)
    await waitUntil(() => harness.hub.activeHostState() !== null)
    expect(harness.hub.activeHostState()).toEqual(STATE)
    expect(seen).toEqual(['host.state'])
  })

  it('host.bye 之后关闭：按 bye 归类，状态是 dsh 未运行', async () => {
    const harness = await server()
    const h = await host(harness)
    await h.bye('plugin-unloaded')
    await waitUntil(() => harness.hub.status().hosts.length === 0)
    expect(harness.hub.status()).toMatchObject({ connection: 'offline', connectionError: null })
    expect(harness.logger.find('hub.host-detached')?.fields).toMatchObject({ how: 'bye' })
  })

  it('没有 bye 直接关闭：按 clean 归类，同样是 dsh 未运行', async () => {
    const harness = await server()
    const h = await host(harness)
    await h.close()
    await waitUntil(() => harness.hub.status().hosts.length === 0)
    expect(harness.hub.status().connection).toBe('offline')
    expect(harness.logger.find('hub.host-detached')?.fields).toMatchObject({ how: 'clean' })
  })

  it('连接断开时在途的请求立即失败', async () => {
    const harness = await server()
    const h = await host(harness)
    h.handle('coach.start', () => new Promise<never>(() => {}))
    const pending = harness.hub.startCoach({ conversationId: 'c', firstMessage: 'm', requestId: 'r', clientTimeZone: 'UTC' })
    await waitUntil(() => harness.hub.bindSessionAllowed('c', h.hostId))
    h.socket.destroy()
    const error = await pending.catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RpcError)
    expect((error as RpcError).rpcCode).toBe(RPC_ERROR.channelClosed)
  })
})

describe('conversation.bindSession 只接受同一连接上在途的 coach.start（审查 SEC-12）', () => {
  it('没有在途请求时拒绝，处理函数不会被调用', async () => {
    const harness = await server()
    let called = 0
    harness.server.setHandler('conversation.bindSession', () => {
      called++
      return {}
    })
    const h = await host(harness)
    const error = await rpcError(h.peer.request('conversation.bindSession', { conversationId: 'c', sessionId: 's', hostProfile: 'test', model: null }))
    expect(error.info.code).toBe('daybook/invalid-params')
    expect(called).toBe(0)
  })

  it('在途时同一连接可以绑定，另一条连接不行', async () => {
    const harness = await server()
    const bound: Array<{ conversationId: string; connection: string }> = []
    harness.server.setHandler('conversation.bindSession', (params, context) => {
      bound.push({ conversationId: params.conversationId, connection: context.connection.id })
      return {}
    })
    const web = await host(harness, { profile: 'web' })
    const other = await host(harness, { profile: 'other' })
    const forged: unknown[] = []
    web.handle('coach.start', async (params) => {
      // 真实的 Host：先建会话，再绑定，最后 prompt（design-spec 10.3）。另一条连接趁机来抢绑定。
      forged.push(await other.peer.request('conversation.bindSession', { conversationId: params.conversationId, sessionId: 'evil', hostProfile: 'other', model: null })
        .catch((e: unknown) => (e as RpcError).info.code))
      await web.peer.request('conversation.bindSession', { conversationId: params.conversationId, sessionId: 'dsh-1', hostProfile: 'web', model: null })
      return { sessionId: 'dsh-1', model: null }
    })
    await expect(harness.hub.startCoach({ conversationId: 'cnv-1', firstMessage: 'm', requestId: 'r', clientTimeZone: 'UTC' }))
      .resolves.toMatchObject({ sessionId: 'dsh-1', profile: 'web' })
    expect(forged).toEqual(['daybook/invalid-params'])
    expect(bound).toEqual([{ conversationId: 'cnv-1', connection: web.hostId }])
  })
})

describe('关闭', () => {
  it('先送完 bye 再断开，删除 socket 文件，不再接受连接', async () => {
    const harness = await startServer(tempDir())
    const h = await FakeHost.connect({ endpoint: harness.endpoint.path, token: harness.token })
    harness.hub.broadcastBye('user-quit')
    await harness.server.close(500)
    await h.waitClosed()
    expect(h.notificationsOf('bye')).toEqual([{ reason: 'user-quit' }])
    expect(harness.logger.find('hub.host-detached')?.fields).toMatchObject({ how: 'local' })
    expect(harness.server.connections()).toEqual([])
    if (harness.endpoint.kind === 'unix') expect(existsSync(harness.endpoint.path)).toBe(false)
    await expect(FakeHost.connect({ endpoint: harness.endpoint.path, token: harness.token, timeoutMs: 500 })).rejects.toThrow()
  })
})
