// Host 的 socket 客户端：双向认证、认证前的限制、心跳、通知分发（design-spec 6、13；审查 SEC-01、SEC-18）。
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  ConnectError, connectApp, proofHex, proofMatches, type CloseInfo, type CompanionConnection, type ConnectOptions,
} from '../../src/companion/client.ts'
import type { AppConnection, AppRequestHandlers } from '../../src/link.ts'
import { DaybookError } from '../../src/shared/errors.ts'
import { APP_TO_HOST_REQUESTS, appProofMessage, PROTOCOL_VERSION, type AppState, type AppToHostNotifications } from '../../src/shared/protocol.ts'
import { RpcError } from '../../src/shared/rpc.ts'
import { MockApp, type MockKnobs } from '../fixtures/mock-app.ts'

const HELLO = { protocol: PROTOCOL_VERSION, hostVersion: '0.1.0', hostBuild: 'b'.repeat(64), profile: 'daybook-dev', pid: process.pid, desktop: false, e2e: false }
const APP_STATE: AppState = {
  shortcuts: [{ command: 'capture', accelerator: 'Alt+Space', registered: true }],
  hosts: [{ profile: 'daybook-dev', hostVersion: '0.1.0', active: true }],
  busy: false,
  updateAvailable: false,
}

let root: string
let home: string
const apps: MockApp[] = []
const connections: CompanionConnection[] = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dbc-'))
  home = join(root, 'daybook')
  await mkdir(join(home, 'run'), { recursive: true })
})

afterEach(async () => {
  for (const connection of connections.splice(0)) connection.close()
  for (const app of apps.splice(0)) await app.close()
  await rm(root, { recursive: true, force: true })
})

async function startApp(knobs: Partial<MockKnobs> = {}, extra: Partial<Parameters<typeof MockApp.start>[0]> = {}): Promise<MockApp> {
  const app = await MockApp.start({ home, knobs, ...extra })
  apps.push(app)
  return app
}

function handlers(log: Array<{ method: string; params: unknown; connection: AppConnection }> = []): AppRequestHandlers {
  return {
    'coach.start': async (params, connection) => {
      log.push({ method: 'coach.start', params, connection })
      return { sessionId: 'ses_1', model: null }
    },
    'gen.start': async (params, connection) => {
      log.push({ method: 'gen.start', params, connection })
      return { accepted: true, model: null }
    },
    'gen.cancel': async (params, connection) => {
      log.push({ method: 'gen.cancel', params, connection })
      return {}
    },
    'agent.send': async (params, connection) => {
      log.push({ method: 'agent.send', params, connection })
      return { sessionId: 'ses_2' }
    },
    'agent.cancel': async (params, connection) => {
      log.push({ method: 'agent.cancel', params, connection })
      return {}
    },
    'dsh.open': async (params, connection) => {
      log.push({ method: 'dsh.open', params, connection })
      throw new DaybookError('daybook/host/unavailable', 'no page')
    },
  }
}

async function connect(app: MockApp, overrides: Partial<ConnectOptions> = {}): Promise<CompanionConnection> {
  const connection = await connectApp({
    id: 1,
    endpoint: app.endpoint,
    token: app.token,
    hello: HELLO,
    appPid: app.pid,
    handlers: handlers(),
    timings: { handshakeMs: 2_000 },
    ...overrides,
  })
  connections.push(connection)
  return connection
}

async function failure(promise: Promise<unknown>): Promise<ConnectError> {
  const error = await promise.then(() => null, (e: unknown) => e)
  expect(error).toBeInstanceOf(ConnectError)
  return error as ConnectError
}

function closed(connection: CompanionConnection): Promise<CloseInfo> {
  return new Promise((resolve) => {
    connection.onClose(resolve)
  })
}

describe('proofs', () => {
  it('use the token hex text as the HMAC key and compare in constant time', () => {
    const token = 'ab'.repeat(32)
    const expected = proofHex(token, appProofMessage('1'.repeat(64), '2'.repeat(64)))
    expect(expected).toMatch(/^[0-9a-f]{64}$/)
    expect(proofMatches(expected, expected)).toBe(true)
    expect(proofMatches(expected, expected.toUpperCase())).toBe(false)
    expect(proofMatches(expected, expected.slice(0, 62))).toBe(false)
    expect(proofMatches(expected, 42)).toBe(false)
    expect(proofHex(Buffer.from(token, 'hex').toString('latin1'), 'x')).not.toBe(proofHex(token, 'x'))
  })
})

describe('handshake', () => {
  it('authenticates both ways and exposes the app versions', async () => {
    const app = await startApp()
    const connection = await connect(app)
    expect(connection.app).toEqual({ appVersion: '0.1.0', appBuild: 'b'.repeat(64), instanceId: `instance-${app.pid}`, pid: app.pid })
    expect(connection.hostId).toBe('host-1')
    expect(connection.compatible).toBe(true)
    expect(connection.relation).toBe('same')
    expect(connection.signal.aborted).toBe(false)
    expect(connection.handledMethods().sort()).toEqual([...APP_TO_HOST_REQUESTS].sort())
    const frames = app.connections[0]?.frames ?? []
    expect(frames.map(frame => (frame as { method?: string }).method)).toEqual(['hello', 'auth'])
    const hello = frames[0] as { params: { hostNonce: string; profile: string; protocol: number } }
    expect(hello.params.hostNonce).toMatch(/^[0-9a-f]{64}$/)
    expect(hello.params).toMatchObject({ profile: 'daybook-dev', protocol: PROTOCOL_VERSION })
  })

  it('uses a fresh nonce every time', async () => {
    const app = await startApp()
    await connect(app)
    await connect(app)
    const nonces = app.connections.map(conn => (conn.frames[0] as { params: { hostNonce: string } }).params.hostNonce)
    expect(new Set(nonces).size).toBe(2)
  })

  it.each([
    ['0.0.9', 'b'.repeat(64), 'host-newer'],
    ['0.1.0', 'c'.repeat(64), 'host-newer'],
    ['0.2.0', 'b'.repeat(64), 'host-older'],
  ])('compares versions (app %s)', async (appVersion, appBuild, relation) => {
    const app = await startApp({}, { appVersion, appBuild })
    expect((await connect(app)).relation).toBe(relation)
  })

  it('delivers the app.state that follows the auth reply in the same chunk', async () => {
    const app = await startApp({ appState: APP_STATE })
    const seen: unknown[] = []
    await connect(app, {
      onNotification: (method, params) => {
        seen.push({ method, params })
      },
    })
    await app.waitFor(() => seen.length > 0, 2_000, 'app.state')
    expect(seen).toEqual([{ method: 'app.state', params: APP_STATE }])
  })

  it('disconnects on a wrong appProof without sending anything after hello', async () => {
    const app = await startApp({ wrongProof: true, chatterBeforeHello: true })
    const seen: unknown[] = []
    const log: unknown[] = []
    const error = await failure(connect(app, {
      handlers: handlers(log as never[]),
      onNotification: (method) => {
        seen.push(method)
      },
    }))
    expect(error.kind).toBe('auth')
    expect(error.info.code).toBe('daybook/channel/proof-mismatch')
    const conn = app.connections[0]
    await app.waitFor(() => conn?.closed, 2_000, 'disconnect')
    await delay(50)
    expect(conn?.frames.map(frame => (frame as { method?: string }).method)).toEqual(['hello'])
    // 冒充者在 hello 之前发来的请求和通知都没有被回复、没有被分发。
    expect(seen).toEqual([])
    expect(log).toEqual([])
  })

  it('treats a token that does not match the app as a proof failure', async () => {
    const app = await startApp()
    const error = await failure(connect(app, { token: 'cd'.repeat(32) }))
    expect(error.kind).toBe('auth')
    expect(app.connections[0]?.frames).toHaveLength(1)
  })

  it('reports -32011 from the app as a proof failure', async () => {
    const app = await startApp({ rejectAuth: true })
    const error = await failure(connect(app))
    expect(error).toMatchObject({ kind: 'auth', info: { code: 'daybook/channel/proof-mismatch' } })
  })

  it('reports -32001 as a protocol mismatch', async () => {
    const app = await startApp({ rejectProtocol: true })
    const error = await failure(connect(app))
    expect(error.kind).toBe('protocol')
    expect(error.info.code).toBe('daybook/companion/protocol-mismatch')
    // 真实小程序写的说明只有安全字符，保留下来给配置页和日志。
    expect(error.info.detail).toBe('app protocol 999')
  })

  it.each([
    ['-32602 (the app rejects our hello)', -32602],
    ['-32601 (not a daybook app)', -32601],
  ])('treats %s as incompatible', async (_name, rpcCode) => {
    const app = await startApp({ helloError: { rpcCode, code: 'daybook/invalid-params', detail: 'protocol' } })
    const error = await failure(connect(app))
    expect(error).toMatchObject({ kind: 'protocol', info: { code: 'daybook/companion/protocol-mismatch', detail: 'protocol' } })
  })

  it('drops an unsafe detail the unauthenticated peer sent', async () => {
    const app = await startApp({ helloError: { rpcCode: -32001, code: 'daybook/channel/protocol-mismatch', detail: 'x\nforged log line' } })
    const error = await failure(connect(app))
    expect(error.kind).toBe('protocol')
    expect(error.info).toEqual({ code: 'daybook/companion/protocol-mismatch' })
  })

  it('times out when the app never answers hello', async () => {
    const app = await startApp({ ignoreHello: true })
    const started = Date.now()
    const error = await failure(connect(app, { timings: { handshakeMs: 150 } }))
    expect(error).toMatchObject({ kind: 'timeout', info: { code: 'daybook/companion/handshake-timeout' } })
    expect(Date.now() - started).toBeLessThan(1_500)
  })

  it('counts connecting and the whole handshake against the timeout', async () => {
    const app = await startApp({ helloDelayMs: 400 })
    const error = await failure(connect(app, { timings: { handshakeMs: 150 } }))
    expect(error.kind).toBe('timeout')
  })

  it('reports an endpoint nobody listens on as unreachable', async () => {
    const app = await startApp()
    await app.crash()
    const error = await failure(connect(app))
    expect(error.kind).toBe('unreachable')
  })

  it('disconnects on a frame over 64 KiB before authentication', async () => {
    const app = await startApp({ oversizedHello: true })
    const error = await failure(connect(app))
    expect(error.kind).toBe('closed')
    expect(error.info.detail).toContain('oversized')
    expect(app.connections[0]?.frames).toHaveLength(1)
  })

  it('handles messages that arrived before authentication only after it succeeded', async () => {
    const app = await startApp({ chatterBeforeHello: true })
    const log: Array<{ method: string; params: unknown; connection: AppConnection }> = []
    const seen: string[] = []
    const connection = await connect(app, {
      handlers: handlers(log),
      onNotification: (method) => {
        seen.push(method)
      },
    })
    const conn = app.connections[0]
    await app.waitFor(() => conn?.frames.some(frame => (frame as { id?: unknown }).id === 'early-1'), 2_000, 'early reply')
    const order = conn?.frames.map(frame => (frame as { method?: string }).method ?? `reply:${String((frame as { id?: unknown }).id)}`)
    expect(order).toEqual(['hello', 'auth', 'reply:early-1'])
    expect(log.map(item => item.method)).toEqual(['dsh.open'])
    expect(log[0]?.connection).toBe(connection)
    expect(seen).toEqual(['bye'])
  })

  it('stops when aborted', async () => {
    const app = await startApp({ ignoreHello: true })
    const controller = new AbortController()
    const pending = connect(app, { signal: controller.signal })
    setTimeout(() => {
      controller.abort(new Error('disposed'))
    }, 30)
    await expect(pending).rejects.toThrow('disposed')
  })
})

describe('authenticated connection', () => {
  it('routes app requests to the handlers with the connection they arrived on', async () => {
    const app = await startApp()
    const log: Array<{ method: string; params: unknown; connection: AppConnection }> = []
    const connection = await connect(app, { handlers: handlers(log) })
    const peer = app.authenticated()[0]?.peer
    expect(await peer?.request('coach.start', {
      conversationId: 'cnv_1', firstMessage: 'hi', requestId: 'r1', clientTimeZone: 'Asia/Shanghai',
    })).toEqual({ sessionId: 'ses_1', model: null })
    expect(log[0]).toMatchObject({ method: 'coach.start', params: { conversationId: 'cnv_1' } })
    expect(log[0]?.connection).toBe(connection)
    const error = await peer?.request('dsh.open', { target: 'app' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RpcError)
    expect((error as RpcError).info.code).toBe('daybook/host/unavailable')
  })

  it('sends requests and notifications to the app', async () => {
    const app = await startApp()
    const connection = await connect(app)
    expect(await connection.request('ui.show', { target: 'main' })).toEqual({})
    connection.notify('host.state', {
      materialBudget: 24_000,
      appearance: { locale: 'zh', theme: 'system' },
      model: { available: true, name: 'm' },
      pagesOnline: 1,
      agent: { available: true },
    })
    await app.waitFor(() => app.calls('host.state').length > 0, 2_000, 'host.state')
    expect(app.calls('ui.show')).toEqual([{ target: 'main' }])
  })

  it('reports bye, then the disconnect, and aborts the connection signal', async () => {
    const app = await startApp()
    const seen: Array<{ method: keyof AppToHostNotifications; params: unknown }> = []
    const connection = await connect(app, {
      onNotification: (method, params) => {
        seen.push({ method, params })
      },
    })
    const done = closed(connection)
    await app.exit({ bye: 'user-quit' })
    expect(await done).toEqual({ reason: 'bye', bye: 'user-quit', error: { code: 'daybook/channel/closed', detail: 'bye user-quit' } })
    expect(seen).toEqual([{ method: 'bye', params: { reason: 'user-quit' } }])
    expect(connection.signal.aborted).toBe(true)
    expect(connection.closed).toBe(true)
    const error = await connection.request('ui.show', { target: 'main' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RpcError)
    expect((error as RpcError).info.code).toBe('daybook/channel/closed')
    connection.notify('host.bye', { reason: 'shutdown' })
  })

  it('reports an unannounced disconnect as lost', async () => {
    const app = await startApp()
    const connection = await connect(app)
    const done = closed(connection)
    await app.crash()
    expect(await done).toEqual({ reason: 'lost', error: { code: 'daybook/companion/exited' } })
  })

  it('reports a local close as local and flushes what was written before', async () => {
    const app = await startApp()
    const connection = await connect(app)
    const done = closed(connection)
    connection.notify('host.bye', { reason: 'plugin-unloaded' })
    connection.close()
    expect((await done).reason).toBe('local')
    await app.waitFor(() => app.calls('host.bye').length > 0, 2_000, 'host.bye')
    expect(app.calls('host.bye')).toEqual([{ reason: 'plugin-unloaded' }])
    // 已经断开时再订阅：立即拿到结果。
    expect(await closed(connection)).toMatchObject({ reason: 'local' })
  })

  it('aborts the signal and fails in-flight requests at once on a local close, and ignores what arrives afterwards', async () => {
    const app = await startApp({ noPong: true })
    const seen: string[] = []
    const connection = await connect(app, {
      onNotification: (method) => {
        seen.push(method)
      },
    })
    const pending = connection.request('ping', {}).catch((e: unknown) => e)
    await app.waitFor(() => app.calls('ping').length > 0, 2_000, 'ping')
    connection.close()
    expect(connection.signal.aborted).toBe(true)
    expect(connection.closed).toBe(true)
    const error = await pending
    expect(error).toBeInstanceOf(RpcError)
    expect((error as RpcError).info.code).toBe('daybook/channel/closed')
    // 小程序这时推来的通知不再分发。
    app.authenticated()[0]?.socket.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'app.state', params: APP_STATE })}\n`)
    expect((await closed(connection)).reason).toBe('local')
    expect(seen).toEqual([])
  })

  it('passes on only the app.state fields the Host knows', async () => {
    const app = await startApp()
    const seen: unknown[] = []
    await connect(app, {
      onNotification: (_method, params) => {
        seen.push(params)
      },
    })
    const conn = app.authenticated()[0]
    const extended = {
      shortcuts: [{
        command: 'capture', accelerator: 'Alt+Space', registered: false, error: { code: 'daybook/shortcut/taken', detail: 'x', extra: 1 }, future: true,
      }],
      hosts: [{ profile: 'daybook-dev', hostVersion: '0.1.0', active: true, connectedAt: 5 }],
      busy: false,
      updateAvailable: false,
      somethingNew: { nested: true },
    }
    conn?.socket.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'app.state', params: extended })}\n`)
    await app.waitFor(() => seen.length > 0, 2_000, 'app.state')
    expect(seen).toEqual([{
      shortcuts: [{ command: 'capture', accelerator: 'Alt+Space', registered: false, error: { code: 'daybook/shortcut/taken', detail: 'x' } }],
      hosts: [{ profile: 'daybook-dev', hostVersion: '0.1.0', active: true }],
      busy: false,
      updateAvailable: false,
    }])
  })

  it('ignores a malformed bye and app.state', async () => {
    const app = await startApp()
    const seen: string[] = []
    const connection = await connect(app, {
      onNotification: (method) => {
        seen.push(method)
      },
    })
    const conn = app.authenticated()[0]
    conn?.socket.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'bye', params: { reason: 'whatever' } })}\n`)
    conn?.socket.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'app.state', params: { busy: 'yes' } })}\n`)
    conn?.socket.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'app.state', params: APP_STATE })}\n`)
    await app.waitFor(() => seen.length > 0, 2_000, 'app.state')
    expect(seen).toEqual(['app.state'])
    const done = closed(connection)
    await app.crash()
    expect((await done).reason).toBe('lost')
  })
})

describe('heartbeat', () => {
  const fast = { handshakeMs: 2_000, pingIntervalMs: 20, pingTimeoutMs: 15, pingMissLimit: 3 }

  it('disconnects after three unanswered pings', async () => {
    const app = await startApp({ noPong: true })
    const connection = await connect(app, { timings: fast })
    const started = Date.now()
    const info = await closed(connection)
    expect(info).toEqual({ reason: 'heartbeat-lost', error: { code: 'daybook/companion/heartbeat-lost' } })
    expect(app.calls('ping').length).toBeGreaterThanOrEqual(3)
    expect(Date.now() - started).toBeGreaterThanOrEqual(40)
  })

  it('keeps the connection while the app reports busy', async () => {
    const app = await startApp({ noPong: true })
    let busy = true
    const connection = await connect(app, { timings: fast, isBusy: () => busy })
    await app.waitFor(() => app.calls('ping').length >= 5, 2_000, 'pings')
    expect(connection.closed).toBe(false)
    busy = false
    expect((await closed(connection)).reason).toBe('heartbeat-lost')
  })

  it('stays connected when pings are answered', async () => {
    const app = await startApp()
    const connection = await connect(app, { timings: fast })
    await app.waitFor(() => app.calls('ping').length >= 5, 2_000, 'pings')
    expect(connection.closed).toBe(false)
  })
})
