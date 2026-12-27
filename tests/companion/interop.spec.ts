// Host 的 socket 客户端对真实的小程序 socket 服务（S4a 的 IpcServer + HostHub，Node 里直接跑，不开 Electron）：
// 证明两端对 HMAC 的编码、帧、方法表、app.state 和 host.state 的形状理解一致（design-spec 6）。
// 只有测试同时用到两端的实现；源码里 Host 和小程序只经 shared/ 的协议说话（AGENTS.md「代码分层」）。
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { DiscoveryPublisher, issueToken } from '../../src/app/main/discovery.ts'
import { ConnectError, connectApp, type CloseInfo, type CompanionConnection, type ConnectOptions } from '../../src/companion/client.ts'
import { checkSocketOwner, readDiscovery, readToken } from '../../src/companion/discovery.ts'
import type { AppConnection, AppRequestHandlers } from '../../src/link.ts'
import { PROTOCOL_VERSION, type AgentSendParams, type AppState, type AppToHostNotifications, type HostState } from '../../src/shared/protocol.ts'
import { acquireTestLock, trapProcessErrors, useTempDir, waitUntil } from '../app/main/infra/helpers.ts'
import { startServer, type ServerHarness } from '../app/main/infra/server.ts'

trapProcessErrors()
const tempDir = useTempDir('host-interop')

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const HELLO = { protocol: PROTOCOL_VERSION, hostVersion: '0.1.0', hostBuild: 'test-build', profile: 'daybook-dev', pid: process.pid, desktop: false, e2e: false }

interface Seen {
  notifications: Array<{ method: keyof AppToHostNotifications; params: unknown }>
  coach: Array<{ params: unknown; connection: AppConnection }>
}

interface Setup {
  harness: ServerHarness
  connection: CompanionConnection
  seen: Seen
}

async function setup(overrides: Partial<ConnectOptions> = {}): Promise<Setup> {
  const harness = await startServer(tempDir())
  cleanups.push(harness.close)
  const seen: Seen = { notifications: [], coach: [] }
  const handlers: AppRequestHandlers = {
    'coach.start': async (params, connection) => {
      seen.coach.push({ params, connection })
      return { sessionId: 'ses_interop', model: { provider: 'deepseek', model: 'deepseek-chat', name: 'DeepSeek' } }
    },
    'gen.start': async () => ({ accepted: true, model: null }),
    'gen.cancel': async () => ({}),
    'agent.send': async () => ({ sessionId: 'ses_agent' }),
    'agent.cancel': async () => ({}),
    'dsh.open': async () => ({ open: null, navigated: false }),
  }
  const connection = await connectApp({
    id: 1,
    endpoint: harness.endpoint.path,
    token: harness.token,
    hello: HELLO,
    appPid: null,
    handlers,
    onNotification: (method, params) => {
      seen.notifications.push({ method, params })
    },
    timings: { handshakeMs: 3_000 },
    ...overrides,
  })
  cleanups.push(() => {
    connection.close()
  })
  return { harness, connection, seen }
}

function closed(connection: CompanionConnection): Promise<CloseInfo> {
  return new Promise((resolve) => {
    connection.onClose(resolve)
  })
}

describe('the Host client against the real app socket server', () => {
  it('completes the mutual HMAC handshake and both sides agree on versions and profile', async () => {
    const { harness, connection, seen } = await setup()
    expect(connection.app).toEqual({ appVersion: '0.1.0', appBuild: 'test-build', instanceId: 'instance-1', pid: null })
    expect(connection.compatible).toBe(true)
    expect(connection.relation).toBe('same')
    expect(connection.hostId).toMatch(/^host-/)
    expect(harness.hub.status()).toMatchObject({ connection: 'connected', activeHostId: connection.hostId })
    expect(harness.hub.status().hosts.map(host => host.profile)).toEqual(['daybook-dev'])
    // 小程序认证后推来的 app.state 过了 Host 的校验和投影。
    await waitUntil(() => seen.notifications.some(item => item.method === 'app.state'))
    const state = seen.notifications.find(item => item.method === 'app.state')?.params as AppState
    expect(state.hosts).toEqual([{ profile: 'daybook-dev', hostVersion: '0.1.0', active: true }])
    expect(typeof state.busy).toBe('boolean')
  })

  it('pushes a host.state the app accepts', async () => {
    const { harness, connection } = await setup()
    const state: HostState = { materialBudget: 50_000, appearance: { locale: 'en', theme: 'dark' }, model: { available: true, name: 'DeepSeek' }, pagesOnline: 2, agent: { available: false } }
    connection.notify('host.state', state)
    await waitUntil(() => harness.hub.activeHostState() !== null)
    // 没带清单（旧的 Host、还没读到）当作还没读到
    expect(harness.hub.activeHostState()).toEqual({ ...state, catalog: { options: null, fallback: null } })
    const catalog: HostState['catalog'] = {
      options: [{ provider: 'moonshotai-cn', providerName: 'Kimi', model: 'kimi-k3', name: 'Kimi K3', efforts: [{ id: 'low', name: 'Low' }] }],
      fallback: { provider: 'deepseek-official', model: 'deepseek-flash' },
    }
    connection.notify('host.state', { ...state, catalog })
    await waitUntil(() => harness.hub.activeHostState()?.catalog?.options !== null)
    expect(harness.hub.activeHostState()).toEqual({ ...state, catalog })
  })

  it('serves coach.start from the app with the connection it arrived on', async () => {
    const { harness, connection, seen } = await setup()
    const params = {
      conversationId: 'cnv_0123456789abcdef0123456789abcdef', firstMessage: 'hi', requestId: 'req-1', clientTimeZone: 'Asia/Shanghai',
    }
    const started = await harness.hub.startCoach(params)
    expect(started).toMatchObject({ sessionId: 'ses_interop', hostId: connection.hostId, profile: 'daybook-dev' })
    expect(seen.coach).toHaveLength(1)
    expect(seen.coach[0]?.params).toEqual(params)
    expect(seen.coach[0]?.connection).toBe(connection)
  })

  it('carries agent.send to the handler and agent.event back to the round that sent it', async () => {
    const { harness, connection } = await setup()
    const events: unknown[] = []
    const talkId = `tlk_${'1'.repeat(32)}`
    const params: AgentSendParams = {
      talkId, chatId: 'chat', round: 1, requestId: 'req-1', title: 't', system: 's', text: 'hi', clientTimeZone: 'Asia/Shanghai', reasoning: 'off',
      mcp: { url: `http://127.0.0.1:41234/mcp/dsh/${talkId}`, token: 'a'.repeat(64) },
    }
    expect(await harness.hub.sendAgent(params, event => events.push(event))).toMatchObject({ sessionId: 'ses_agent' })
    connection.notify('agent.event', { talkId, round: 1, type: 'tool', name: 'daybook_preview' })
    connection.notify('agent.event', { talkId, round: 1, type: 'done', text: 'ok', usage: null, model: null })
    await waitUntil(() => events.length === 2)
    expect(events).toEqual([
      { talkId, round: 1, type: 'tool', name: 'daybook_preview' },
      { talkId, round: 1, type: 'done', text: 'ok', usage: null, model: null },
    ])
  })

  it('answers ping, and the app sees host.bye then a clean close as "dsh not running"', async () => {
    const { harness, connection } = await setup()
    expect(await connection.request('ping', {})).toEqual({})
    const done = closed(connection)
    connection.notify('host.bye', { reason: 'plugin-unloaded' })
    connection.close()
    expect((await done).reason).toBe('local')
    await waitUntil(() => harness.hub.status().hosts.length === 0)
    expect(harness.hub.status()).toMatchObject({ connection: 'offline', connectionError: null })
  })

  it('reports the app\'s bye and the close that follows', async () => {
    const { harness, connection, seen } = await setup()
    const done = closed(connection)
    harness.hub.broadcastBye('update')
    await waitUntil(() => seen.notifications.some(item => item.method === 'bye'))
    await harness.close()
    expect(await done).toMatchObject({ reason: 'bye', bye: 'update' })
    expect(connection.signal.aborted).toBe(true)
  })

  it('refuses to authenticate with a token that is not the app\'s, without sending auth', async () => {
    const harness = await startServer(tempDir())
    cleanups.push(harness.close)
    const error = await connectApp({
      id: 1,
      endpoint: harness.endpoint.path,
      token: 'ab'.repeat(32),
      hello: HELLO,
      appPid: null,
      handlers: {
        'coach.start': async () => ({ sessionId: 'x', model: null }),
        'gen.start': async () => ({ accepted: true, model: null }),
        'gen.cancel': async () => ({}),
        'agent.send': async () => ({ sessionId: 'ses_agent' }),
        'agent.cancel': async () => ({}),
        'dsh.open': async () => ({ open: null, navigated: false }),
      },
      timings: { handshakeMs: 3_000 },
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ConnectError)
    expect((error as ConnectError).kind).toBe('auth')
    // Host 在 auth 之前就断开了：小程序没收到 Host 的证明，不记「认证失败」，状态仍是「dsh 未运行」。
    await waitUntil(() => harness.server.unauthenticatedCount === 0)
    expect(harness.hub.status()).toMatchObject({ connection: 'offline', hosts: [] })
  })

  it('reads the discovery file and token the app writes, and accepts its socket', async () => {
    const harness = await startServer(tempDir())
    cleanups.push(harness.close)
    const lock = acquireTestLock(harness.home)
    const tokenFile = join(harness.home, 'run', 'token')
    const token = issueToken(lock, tokenFile)
    const publisher = new DiscoveryPublisher({
      lock,
      file: join(harness.home, 'run', 'companion.json'),
      tokenFile,
      logger: harness.logger,
      info: {
        pid: process.pid, appVersion: '0.1.0', appBuild: 'test-build', endpoint: harness.endpoint.path, dataDir: harness.home,
        appDir: join(harness.home, 'app', '0.1.0-0123456789ab'), runtimeDir: join(harness.home, 'runtime', '44.10.2-darwin-arm64'),
        startedAt: Date.now(),
      },
    })
    expect(publisher.start()).toBe(true)
    cleanups.push(() => {
      publisher.stop()
    })
    const read = await readDiscovery(join(harness.home, 'run', 'companion.json'), { platform: process.platform })
    expect(read).toEqual({ ok: true, discovery: publisher.current() })
    expect(await readToken(tokenFile)).toBe(token)
    expect(await checkSocketOwner(harness.endpoint.path)).toEqual({ ok: true })
    publisher.setBusy(true)
    const busy = await readDiscovery(join(harness.home, 'run', 'companion.json'), { platform: process.platform })
    expect(busy.ok && busy.discovery.busy).toBe(true)
  })

  it('treats an app that speaks another protocol version as incompatible', async () => {
    const harness = await startServer(tempDir())
    cleanups.push(harness.close)
    const error = await connectApp({
      id: 1,
      endpoint: harness.endpoint.path,
      token: harness.token,
      hello: { ...HELLO, protocol: 99 },
      appPid: null,
      handlers: {
        'coach.start': async () => ({ sessionId: 'x', model: null }),
        'gen.start': async () => ({ accepted: true, model: null }),
        'gen.cancel': async () => ({}),
        'agent.send': async () => ({ sessionId: 'ses_agent' }),
        'agent.cancel': async () => ({}),
        'dsh.open': async () => ({ open: null, navigated: false }),
      },
      timings: { handshakeMs: 3_000 },
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ConnectError)
    expect(error).toMatchObject({ kind: 'protocol', info: { code: 'daybook/companion/protocol-mismatch', detail: `app protocol ${PROTOCOL_VERSION}, app version 0.1.0` } })
  })
})
