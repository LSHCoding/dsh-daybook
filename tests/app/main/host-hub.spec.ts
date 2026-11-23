import { describe, expect, it } from 'vitest'
import {
  classifyConnection, HostHub, hostOutdated, parseGenEvent, parseHostState,
  type HubConnection, type HubStatus, type PreferredProfileStore,
} from '../../../src/app/main/host-hub.ts'
import { compareSemver } from '../../../src/shared/version.ts'
import { DaybookError } from '../../../src/shared/errors.ts'
import {
  RPC_ERROR, type AppState, type AppToHostNotifications, type AppToHostRequests, type GenEvent, type HostState,
} from '../../../src/shared/protocol.ts'
import type { TokenUsage } from '../../../src/shared/types.ts'
import { RpcError } from '../../../src/shared/rpc.ts'
import { MemoryLogger, trapProcessErrors } from './infra/helpers.ts'

trapProcessErrors()

type Responder = (params: unknown) => Promise<unknown>

class FakeConn implements HubConnection {
  readonly requests: Array<{ method: string; params: unknown }> = []
  readonly notes: Array<{ method: string; params: unknown }> = []
  readonly responders = new Map<string, Responder>()

  constructor(
    readonly id: string,
    readonly profile: string,
    readonly hostVersion = '0.1.0',
    readonly hostBuild = 'build-1',
    readonly connectedAt = 1_000,
  ) {}

  request<M extends keyof AppToHostRequests>(method: M, params: AppToHostRequests[M]['params']): Promise<AppToHostRequests[M]['result']> {
    this.requests.push({ method, params })
    const responder = this.responders.get(method)
    if (responder === undefined) return Promise.reject(new RpcError(RPC_ERROR.methodNotFound, { code: 'daybook/internal' }))
    return responder(params) as Promise<AppToHostRequests[M]['result']>
  }

  notify<M extends keyof AppToHostNotifications>(method: M, params: AppToHostNotifications[M]): void {
    this.notes.push({ method, params })
  }

  notesOf(method: string): unknown[] {
    return this.notes.filter(note => note.method === method).map(note => note.params)
  }
}

function memoryPreferred(initial: string | null = null): PreferredProfileStore & { saved: string[]; reset: () => void } {
  let value = initial
  const saved: string[] = []
  return {
    saved,
    get: () => value,
    set: (profile) => {
      value = profile
      saved.push(profile)
    },
    reset: () => {
      value = null
    },
  }
}

function setup(initial: string | null = null) {
  const preferred = memoryPreferred(initial)
  const logger = new MemoryLogger()
  const hub = new HostHub({ app: { version: '0.1.0', build: 'build-1' }, preferred, logger })
  const statuses: HubStatus[] = []
  hub.onStatusChange((status) => {
    statuses.push(status)
  })
  return { hub, preferred, logger, statuses }
}

const STATE: HostState = { materialBudget: 24_000, appearance: { locale: 'zh', theme: 'dark' }, model: { available: true, name: 'deepseek-flash' }, pagesOnline: 1 }

const COACH = { conversationId: `cnv_${'1'.repeat(32)}`, firstMessage: 'x', requestId: 'r', clientTimeZone: 'Asia/Shanghai' }

/** 契约的 TokenUsage：未命中缓存的输入、缓存读写、输出，合计可以为 null。 */
const USAGE: TokenUsage = { inputTokens: 10, cacheReadTokens: 90, cacheWriteTokens: 5, outputTokens: 7, totalTokens: 112 }

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  let reject: (error: unknown) => void = () => {}
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('classifyConnection', () => {
  it('有认证过的 Host → 已连接；最近一次认证失败 → 连接异常；握手中 → 正在连接；否则 dsh 未运行', () => {
    const failure = { code: 'daybook/channel/unauthenticated' }
    expect(classifyConnection({ authenticated: 1, handshaking: 0, lastFailure: failure })).toEqual({ state: 'connected', error: null })
    expect(classifyConnection({ authenticated: 0, handshaking: 1, lastFailure: failure })).toEqual({ state: 'error', error: failure })
    expect(classifyConnection({ authenticated: 0, handshaking: 1, lastFailure: null })).toEqual({ state: 'connecting', error: null })
    expect(classifyConnection({ authenticated: 0, handshaking: 0, lastFailure: null })).toEqual({ state: 'offline', error: null })
  })
})

describe('连接状态', () => {
  it('host.bye 或正常关闭后只是 dsh 未运行，不算连接异常（审查 需求覆盖 7）', () => {
    const { hub } = setup()
    expect(hub.status().connection).toBe('offline')
    const a = new FakeConn('h1', 'web')
    hub.handshake('started', 'c1')
    expect(hub.status().connection).toBe('connecting')
    hub.attach(a)
    hub.handshake('ended', 'c1')
    expect(hub.status().connection).toBe('connected')
    hub.notification('host.bye', { reason: 'shutdown' }, a)
    hub.detach(a, 'bye')
    expect(hub.status()).toMatchObject({ connection: 'offline', connectionError: null, hosts: [] })
  })

  it('认证失败、协议不兼容显示连接异常，直到有 Host 认证成功', () => {
    const { hub } = setup()
    hub.authFailed({ code: 'daybook/channel/protocol-mismatch', detail: 'app protocol 1' })
    expect(hub.status()).toMatchObject({ connection: 'error', connectionError: { code: 'daybook/channel/protocol-mismatch' } })
    hub.attach(new FakeConn('h1', 'web'))
    expect(hub.status()).toMatchObject({ connection: 'connected', connectionError: null })
  })

  it('有 Host 连着时别的连接认证失败，之后这个 Host 正常离开：最近的是离开，显示 dsh 未运行', () => {
    for (const how of ['bye', 'clean', 'lost'] as const) {
      const { hub } = setup()
      const web = new FakeConn('h1', 'web')
      hub.attach(web)
      hub.authFailed({ code: 'daybook/channel/protocol-mismatch', detail: 'app protocol 1' })
      expect(hub.status().connection).toBe('connected')
      if (how === 'bye') hub.notification('host.bye', { reason: 'shutdown' }, web)
      hub.detach(web, how)
      expect(hub.status()).toMatchObject({ connection: 'offline', connectionError: null })
      // 之后再有连接认证失败，照样显示连接异常。
      hub.authFailed({ code: 'daybook/channel/unauthenticated' })
      expect(hub.status()).toMatchObject({ connection: 'error', connectionError: { code: 'daybook/channel/unauthenticated' } })
    }
  })

  it('状态变化时通知订阅方，没变化时不重复通知', () => {
    const { hub, statuses } = setup()
    const a = new FakeConn('h1', 'web')
    hub.attach(a)
    hub.notification('host.state', STATE, a)
    hub.notification('host.state', STATE, a)
    expect(statuses.map(s => s.connection)).toEqual(['connected', 'connected'])
    expect(statuses[1]?.hosts[0]).toMatchObject({ modelAvailable: true, modelName: 'deepseek-flash', pagesOnline: 1 })
  })
})

describe('发送目标（审查 SEC-09，D30）', () => {
  it('第一个连上的 Host 成为选定目标并记进偏好；后来的不改变它', () => {
    const { hub, preferred } = setup()
    hub.attach(new FakeConn('h1', 'web'))
    hub.attach(new FakeConn('h2', 'desktop'))
    expect(preferred.saved).toEqual(['web'])
    expect(hub.status()).toMatchObject({ activeHostId: 'h1', preferredProfile: null })
    expect(hub.appState().hosts).toEqual([
      { profile: 'web', hostVersion: '0.1.0', active: true },
      { profile: 'desktop', hostVersion: '0.1.0', active: false },
    ])
  })

  it('选定的 Host 不在线时不自动换用别的：请求以 target-offline 失败，界面拿到选定的 profile', async () => {
    const { hub } = setup('web')
    const desktop = new FakeConn('h2', 'desktop')
    desktop.responders.set('coach.start', () => Promise.resolve({ sessionId: 's', model: null }))
    hub.attach(desktop)
    expect(hub.status()).toMatchObject({ activeHostId: null, preferredProfile: 'web', connection: 'connected' })
    await expect(hub.startCoach(COACH)).rejects.toMatchObject({ code: 'daybook/host/target-offline' })
    expect(desktop.requests).toEqual([])
  })

  it('没有任何 Host 时请求以 host/offline 失败', async () => {
    const { hub } = setup()
    await expect(hub.startGeneration({ jobId: 'j', purpose: 'daybook-review', system: 's', user: 'u' }, () => {})).rejects.toMatchObject({
      code: 'daybook/host/offline',
    })
  })

  it('用户切换目标后记进偏好；不认识的 hostId 报 target-offline', () => {
    const { hub, preferred } = setup()
    hub.attach(new FakeConn('h1', 'web'))
    hub.attach(new FakeConn('h2', 'desktop'))
    hub.selectHost('h2')
    expect(preferred.get()).toBe('desktop')
    expect(hub.status().activeHostId).toBe('h2')
    expect(() => {
      hub.selectHost('nope')
    }).toThrow(DaybookError)
  })

  it('偏好被重置（全量清除）时一直连着的最早那个仍是目标，下一次连接时把它记下', () => {
    const { hub, preferred } = setup()
    hub.attach(new FakeConn('h1', 'web'))
    preferred.reset()
    expect(hub.status()).toMatchObject({ activeHostId: 'h1', preferredProfile: null })
    hub.attach(new FakeConn('h2', 'desktop'))
    expect(preferred.saved).toEqual(['web', 'web'])
    expect(hub.status().activeHostId).toBe('h1')
  })

  it('同一个 profile 有两条连接：默认最早的，明确选过的优先；选中的断开后回到最早的', () => {
    const { hub } = setup()
    const first = new FakeConn('h1', 'web')
    const second = new FakeConn('h2', 'web')
    hub.attach(first)
    hub.attach(second)
    expect(hub.status().activeHostId).toBe('h1')
    hub.selectHost('h2')
    expect(hub.status().activeHostId).toBe('h2')
    hub.detach(second, 'clean')
    expect(hub.status().activeHostId).toBe('h1')
  })

  it('请求只发给选定的 Host；hostId 指定时发给它', async () => {
    const { hub } = setup()
    const web = new FakeConn('h1', 'web')
    const desktop = new FakeConn('h2', 'desktop')
    for (const conn of [web, desktop]) conn.responders.set('coach.start', () => Promise.resolve({ sessionId: `s-${conn.id}`, model: null }))
    hub.attach(web)
    hub.attach(desktop)
    await expect(hub.startCoach(COACH)).resolves.toEqual({ sessionId: 's-h1', model: null, hostId: 'h1', profile: 'web' })
    await expect(hub.startCoach(COACH, { hostId: 'h2' })).resolves.toMatchObject({ sessionId: 's-h2', profile: 'desktop' })
    expect(web.requests.map(r => r.method)).toEqual(['coach.start'])
    expect(desktop.requests.map(r => r.method)).toEqual(['coach.start'])
  })

  it('「在 dsh 里打开这段对话」发给对话记录里的 profile 对应的 Host', async () => {
    const { hub } = setup()
    const web = new FakeConn('h1', 'web')
    const desktop = new FakeConn('h2', 'desktop')
    desktop.responders.set('dsh.open', () => Promise.resolve({ open: 'dsh://open', navigated: true }))
    hub.attach(web)
    hub.attach(desktop)
    await expect(hub.openDsh({ target: 'session', sessionId: 's' }, { profile: 'desktop' })).resolves.toEqual({ open: 'dsh://open', navigated: true })
    await expect(hub.openDsh({ target: 'app' }, { profile: 'gone' })).rejects.toMatchObject({ code: 'daybook/host/target-offline' })
    expect(web.requests).toEqual([])
  })
})

describe('开对话的绑定（审查 SEC-12）', () => {
  it('bindSession 只在同一条连接上 coach.start 在途时被允许', async () => {
    const { hub } = setup()
    const web = new FakeConn('h1', 'web')
    const other = new FakeConn('h2', 'other')
    const pending = deferred<unknown>()
    web.responders.set('coach.start', () => pending.promise)
    hub.attach(web)
    hub.attach(other)
    expect(hub.bindSessionAllowed(COACH.conversationId, 'h1')).toBe(false)
    const started = hub.startCoach(COACH)
    expect(hub.bindSessionAllowed(COACH.conversationId, 'h1')).toBe(true)
    expect(hub.bindSessionAllowed(COACH.conversationId, 'h2')).toBe(false)
    await expect(hub.startCoach(COACH)).rejects.toMatchObject({ code: 'daybook/conversation/start-failed' })
    pending.resolve({ sessionId: 'dsh-session-1', model: { provider: 'deepseek', model: 'flash', name: 'DeepSeek Flash' } })
    await expect(started).resolves.toMatchObject({ sessionId: 'dsh-session-1', model: { name: 'DeepSeek Flash' } })
    expect(hub.bindSessionAllowed(COACH.conversationId, 'h1')).toBe(false)
  })

  it('连接断开时撤销绑定；结果格式不对时报 unknown-result', async () => {
    const { hub } = setup()
    const web = new FakeConn('h1', 'web')
    const pending = deferred<unknown>()
    web.responders.set('coach.start', () => pending.promise)
    hub.attach(web)
    const started = hub.startCoach(COACH)
    hub.detach(web, 'lost')
    expect(hub.bindSessionAllowed(COACH.conversationId, 'h1')).toBe(false)
    pending.resolve({ sessionId: 42 })
    await expect(started).rejects.toMatchObject({ code: 'daybook/conversation/unknown-result' })
  })
})

describe('生成任务的绑定', () => {
  const PARAMS = { jobId: 'job-1', purpose: 'daybook-review' as const, system: 's', user: 'u' }

  it('只接受发起任务的那条连接的事件；done 之后的事件丢弃', async () => {
    const { hub, logger } = setup()
    const web = new FakeConn('h1', 'web')
    const other = new FakeConn('h2', 'other')
    web.responders.set('gen.start', () => Promise.resolve({ accepted: true, model: null }))
    hub.attach(web)
    hub.attach(other)
    const events: GenEvent[] = []
    await expect(hub.startGeneration(PARAMS, (e) => {
      events.push(e)
    })).resolves.toEqual({ model: null, hostId: 'h1', profile: 'web' })
    hub.notification('gen.event', { jobId: 'job-1', type: 'delta', text: 'a' }, web)
    hub.notification('gen.event', { jobId: 'job-1', type: 'delta', text: 'forged' }, other)
    hub.notification('gen.event', { jobId: 'job-1', type: 'done', text: 'ab', usage: USAGE, model: null }, web)
    hub.notification('gen.event', { jobId: 'job-1', type: 'delta', text: 'late' }, web)
    expect(events).toEqual([
      { jobId: 'job-1', type: 'delta', text: 'a' },
      { jobId: 'job-1', type: 'done', text: 'ab', usage: USAGE, model: null },
    ])
    expect(logger.events('warn')).toContain('hub.gen-event-foreign')
  })

  it('Host 可能在回复 gen.start 之前就推事件：先登记再发请求', async () => {
    const { hub } = setup()
    const web = new FakeConn('h1', 'web')
    const events: GenEvent[] = []
    web.responders.set('gen.start', () => {
      hub.notification('gen.event', { jobId: 'job-1', type: 'delta', text: 'early' }, web)
      return Promise.resolve({ accepted: true, model: null })
    })
    hub.attach(web)
    await hub.startGeneration(PARAMS, (e) => {
      events.push(e)
    })
    expect(events).toEqual([{ jobId: 'job-1', type: 'delta', text: 'early' }])
  })

  it('取消后到达的事件一律丢弃，并通知 Host 取消', async () => {
    const { hub } = setup()
    const web = new FakeConn('h1', 'web')
    web.responders.set('gen.start', () => Promise.resolve({ accepted: true, model: null }))
    web.responders.set('gen.cancel', () => Promise.resolve({}))
    hub.attach(web)
    const events: GenEvent[] = []
    await hub.startGeneration(PARAMS, (e) => {
      events.push(e)
    })
    await hub.cancelGeneration('job-1')
    hub.notification('gen.event', { jobId: 'job-1', type: 'delta', text: 'after-cancel' }, web)
    expect(events).toEqual([])
    expect(web.requests.map(r => r.method)).toEqual(['gen.start', 'gen.cancel'])
    await hub.cancelGeneration('unknown-job')
  })

  it('连接断开时在途的任务以 channel/closed 失败', async () => {
    const { hub } = setup()
    const web = new FakeConn('h1', 'web')
    web.responders.set('gen.start', () => Promise.resolve({ accepted: true, model: null }))
    hub.attach(web)
    const events: GenEvent[] = []
    await hub.startGeneration(PARAMS, (e) => {
      events.push(e)
    })
    hub.detach(web, 'lost')
    expect(events).toEqual([{ jobId: 'job-1', type: 'error', error: { code: 'daybook/channel/closed' } }])
  })

  it('gen.start 失败时撤销登记；超时还会补发 gen.cancel', async () => {
    const { hub } = setup()
    const web = new FakeConn('h1', 'web')
    web.responders.set('gen.start', () => Promise.reject(new RpcError(RPC_ERROR.timeout, { code: 'daybook/channel/timeout' })))
    web.responders.set('gen.cancel', () => Promise.resolve({}))
    hub.attach(web)
    const events: GenEvent[] = []
    await expect(hub.startGeneration(PARAMS, (e) => {
      events.push(e)
    })).rejects.toBeInstanceOf(RpcError)
    hub.notification('gen.event', { jobId: 'job-1', type: 'delta', text: 'x' }, web)
    expect(events).toEqual([])
    expect(web.requests.map(r => r.method)).toEqual(['gen.start', 'gen.cancel'])
  })

  it('同一个 jobId 不能同时有两个任务；格式不对的 delta、不认识的类型被忽略', async () => {
    const { hub, logger } = setup()
    const web = new FakeConn('h1', 'web')
    web.responders.set('gen.start', () => Promise.resolve({ accepted: true, model: null }))
    hub.attach(web)
    const events: GenEvent[] = []
    await hub.startGeneration(PARAMS, (e) => {
      events.push(e)
    })
    await expect(hub.startGeneration(PARAMS, () => {})).rejects.toMatchObject({ code: 'daybook/invalid-params' })
    hub.notification('gen.event', { jobId: 'job-1', type: 'bogus' }, web)
    hub.notification('gen.event', { jobId: 'job-1', type: 'delta', text: 42 }, web)
    expect(logger.events('warn')).toContain('hub.gen-event-invalid')
    expect(events).toEqual([])
    // 任务还在：之后合格的事件照常送达。
    hub.notification('gen.event', { jobId: 'job-1', type: 'done', text: 't', usage: null, model: null }, web)
    expect(events).toEqual([{ jobId: 'job-1', type: 'done', text: 't', usage: null, model: null }])
  })

  it('服务方没报告合计（totalTokens 为 null）的 done 照常送达，缓存读写的计数原样保留', async () => {
    const { hub } = setup()
    const web = new FakeConn('h1', 'web')
    web.responders.set('gen.start', () => Promise.resolve({ accepted: true, model: null }))
    hub.attach(web)
    const events: GenEvent[] = []
    await hub.startGeneration(PARAMS, (e) => {
      events.push(e)
    })
    const usage: TokenUsage = { ...USAGE, totalTokens: null }
    hub.notification('gen.event', { jobId: 'job-1', type: 'done', text: 'review', usage: { ...usage, extra: 1 }, model: null }, web)
    expect(events).toEqual([{ jobId: 'job-1', type: 'done', text: 'review', usage, model: null }])
  })

  it('发起任务的连接发来格式不对的 done / error：以 llm/failed 结束任务，不让它悬着', async () => {
    for (const bad of [
      { jobId: 'job-1', type: 'done', text: 'ab', usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 }, model: null },
      { jobId: 'job-1', type: 'done', text: 42, usage: null, model: null },
      { jobId: 'job-1', type: 'error', error: { code: 7 } },
    ]) {
      const { hub, logger } = setup()
      const web = new FakeConn('h1', 'web')
      const other = new FakeConn('h2', 'other')
      web.responders.set('gen.start', () => Promise.resolve({ accepted: true, model: null }))
      hub.attach(web)
      hub.attach(other)
      const events: GenEvent[] = []
      await hub.startGeneration(PARAMS, (e) => {
        events.push(e)
      })
      // 别的连接发来的坏事件不能结束别人的任务。
      hub.notification('gen.event', bad, other)
      expect(events).toEqual([])
      hub.notification('gen.event', bad, web)
      expect(events).toEqual([{ jobId: 'job-1', type: 'error', error: { code: 'daybook/llm/failed', detail: 'invalid gen.event' } }])
      expect(logger.events('warn')).toContain('hub.gen-event-invalid')
      // 任务已经结束：之后的事件一律丢弃。
      hub.notification('gen.event', { jobId: 'job-1', type: 'done', text: 'late', usage: null, model: null }, web)
      expect(events).toHaveLength(1)
    }
  })
})

describe('host.state 只取选定的 Host（design-spec 6、12）', () => {
  it('别的 Host 推来的值不影响生效的外观和模型', () => {
    const { hub } = setup()
    const web = new FakeConn('h1', 'web')
    const desktop = new FakeConn('h2', 'desktop')
    hub.attach(web)
    hub.attach(desktop)
    const seen: Array<HostState | null> = []
    hub.onHostState((state) => {
      seen.push(state)
    })
    hub.notification('host.state', { ...STATE, appearance: { locale: 'en', theme: 'light' } }, desktop)
    expect(hub.activeHostState()).toBeNull()
    expect(seen).toEqual([])
    hub.notification('host.state', STATE, web)
    expect(hub.activeHostState()).toEqual(STATE)
    expect(seen).toEqual([STATE])
    hub.selectHost('h2')
    expect(hub.activeHostState()?.appearance.locale).toBe('en')
    hub.detach(desktop, 'clean')
    expect(seen.at(-1)).toBeNull()
  })

  it('格式不对的 host.state 被忽略', () => {
    const { hub, logger } = setup()
    const web = new FakeConn('h1', 'web')
    hub.attach(web)
    hub.notification('host.state', { ...STATE, appearance: { locale: 'fr', theme: 'dark' } }, web)
    expect(hub.activeHostState()).toBeNull()
    expect(logger.events('warn')).toContain('hub.host-state-invalid')
  })
})

describe('app.state 与 bye', () => {
  it('新 Host 连上、切换目标、状态更新时推给所有 Host；没变化时不重推', () => {
    const { hub } = setup()
    const web = new FakeConn('h1', 'web')
    const desktop = new FakeConn('h2', 'desktop')
    hub.attach(web)
    hub.attach(desktop)
    expect(web.notesOf('app.state')).toHaveLength(2)
    expect(desktop.notesOf('app.state')).toHaveLength(1)
    hub.updateAppState({ busy: true })
    hub.updateAppState({ busy: true })
    expect(desktop.notesOf('app.state')).toHaveLength(2)
    expect(desktop.notesOf('app.state').at(-1)).toMatchObject({ busy: true, updateAvailable: false, shortcuts: [] })
    hub.selectHost('h2')
    expect(desktop.notesOf('app.state').at(-1)).toMatchObject({ hosts: [{ profile: 'web', active: false }, { profile: 'desktop', active: true }] })
  })

  it('app.state 变化时通知订阅方（发现文件的 busy 跟着它变），没变化时不重复通知', () => {
    const { hub } = setup()
    const seen: AppState[] = []
    hub.onAppStateChange((state) => {
      seen.push(state)
    })
    hub.updateAppState({ busy: true })
    hub.updateAppState({ busy: true })
    hub.updateAppState({ busy: false })
    expect(seen.map(state => state.busy)).toEqual([true, false])
    hub.attach(new FakeConn('h1', 'web'))
    expect(seen.at(-1)?.hosts).toEqual([{ profile: 'web', hostVersion: '0.1.0', active: true }])
  })

  it('退出前向所有 Host 发 bye', () => {
    const { hub } = setup()
    const web = new FakeConn('h1', 'web')
    const desktop = new FakeConn('h2', 'desktop')
    hub.attach(web)
    hub.attach(desktop)
    hub.broadcastBye('user-quit')
    expect(web.notesOf('bye')).toEqual([{ reason: 'user-quit' }])
    expect(desktop.notesOf('bye')).toEqual([{ reason: 'user-quit' }])
  })

  it('订阅方抛错不影响别的订阅方', () => {
    const { hub, logger } = setup()
    hub.onStatusChange(() => {
      throw new Error('boom')
    })
    hub.attach(new FakeConn('h1', 'web'))
    expect(hub.status().connection).toBe('connected')
    expect(logger.events('warn')).toContain('hub.listener-failed')
  })
})

describe('版本比较（design-spec 5.8）', () => {
  it('SemVer 先后', () => {
    expect(compareSemver('0.1.1', '0.1.0')).toBe(1)
    expect(compareSemver('0.1.0', '0.2.0')).toBe(-1)
    expect(compareSemver('1.0.0', '1.0.0-rc.1')).toBe(1)
    expect(compareSemver('1.0.0-rc.2', '1.0.0-rc.10')).toBe(-1)
    expect(compareSemver('1.0.0-alpha', '1.0.0-1')).toBe(1)
    expect(compareSemver('1.0.0+b1', '1.0.0+b2')).toBe(0)
    expect(compareSemver('x', '1.0.0')).toBeNull()
  })

  it('Host 更新（版本号更大，或同版本不同构建）→ host-newer；更旧 → host-older', () => {
    const app = { version: '0.1.0', build: 'aaa' }
    expect(hostOutdated(app, { version: '0.2.0', build: 'x' })).toBe('host-newer')
    expect(hostOutdated(app, { version: '0.1.0', build: 'bbb' })).toBe('host-newer')
    expect(hostOutdated(app, { version: '0.1.0', build: 'aaa' })).toBeNull()
    expect(hostOutdated(app, { version: '0.0.9', build: 'x' })).toBe('host-older')
    expect(hostOutdated(app, { version: 'dev', build: 'x' })).toBeNull()
  })

  it('HostView 带上版本关系', () => {
    const { hub } = setup()
    hub.attach(new FakeConn('h1', 'web', '0.2.0'))
    expect(hub.activeHost()).toMatchObject({ id: 'h1', profile: 'web', outdated: 'host-newer', modelAvailable: false, pagesOnline: 0 })
  })
})

describe('边界校验', () => {
  it('parseHostState 只取认识的字段', () => {
    expect(parseHostState({ ...STATE, extra: 1 })).toEqual(STATE)
    expect(parseHostState({ ...STATE, materialBudget: -1 })).toBeNull()
    expect(parseHostState(null)).toBeNull()
  })

  it('parseGenEvent 三种事件', () => {
    expect(parseGenEvent({ jobId: 'j', type: 'error', error: { code: 'daybook/llm/auth', detail: 'HTTP 401' } }))
      .toEqual({ jobId: 'j', type: 'error', error: { code: 'daybook/llm/auth', detail: 'HTTP 401' } })
    expect(parseGenEvent({ jobId: 'j', type: 'done', text: '', usage: null, model: { provider: 'p', model: 'm', name: 'n' } }))
      .toEqual({ jobId: 'j', type: 'done', text: '', usage: null, model: { provider: 'p', model: 'm', name: 'n' } })
    expect(parseGenEvent({ jobId: '', type: 'delta', text: '' })).toBeNull()
  })

  it('parseGenEvent 按契约的 TokenUsage 原样复制五个字段：合计可以为 null，缺字段、负数拒收', () => {
    const done = (usage: unknown): unknown => parseGenEvent({ jobId: 'j', type: 'done', text: 't', usage, model: null })
    expect(done(USAGE)).toEqual({ jobId: 'j', type: 'done', text: 't', usage: USAGE, model: null })
    expect(done({ ...USAGE, totalTokens: null })).toMatchObject({ usage: { ...USAGE, totalTokens: null } })
    expect(done({ inputTokens: 10, outputTokens: 7, totalTokens: 17 })).toBeNull()
    expect(done({ ...USAGE, cacheReadTokens: -1 })).toBeNull()
    expect(done({ ...USAGE, totalTokens: '112' })).toBeNull()
  })
})
