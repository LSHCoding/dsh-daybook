import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createApi,
  createClientId,
  createClientStateReporter,
  createNavigationHandler,
  createStatusLoop,
  NAVIGATE_MAX_AGE_MS,
  parseConfigUpdateResult,
  parsePanelStatus,
  parseSessionScope,
  POLL_GUARD_MS,
  POST_GUARD_MS,
  routeUrl,
  type DaybookApi,
  type FetchLike,
  type NavigateTarget,
  type StatusSnapshot,
} from '../../src/client/api.ts'
import { DaybookError } from '../../src/shared/errors.ts'
import type { ActionResult, ClientStateReport, PanelStatus } from '../../src/shared/panel.ts'
import {
  deferred,
  installRejectionTraps,
  jsonResponse,
  makeAppState,
  makeCompanion,
  makeStatus,
  stallingFetch,
  type Deferred,
} from './fixtures.ts'

installRejectionTraps()

afterEach(() => {
  vi.useRealTimers()
})

interface FetchCall {
  input: string
  init: RequestInit
}

function fakeFetch(respond: (call: FetchCall) => Promise<Response>): { fetch: FetchLike; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  return {
    calls,
    fetch: (input, init) => {
      const call = { input, init }
      calls.push(call)
      return respond(call)
    },
  }
}

function bodyOf(call: FetchCall | undefined): unknown {
  const body = call?.init.body
  expect(typeof body).toBe('string')
  return JSON.parse(body as string)
}

const CONVERSATION = `cnv_${'a'.repeat(32)}`

describe('createApi：请求的地址和格式', () => {
  it('用相对路径 api/dsh-daybook/…（契约路径去掉开头的 /），兼容 --public-url', () => {
    expect(routeUrl('status')).toBe('api/dsh-daybook/status')
    expect(routeUrl('session-scope')).toBe('api/dsh-daybook/session-scope')
  })

  it('第一次长轮询不带 since，之后带上序号和页面 id', async () => {
    const { fetch, calls } = fakeFetch(() => Promise.resolve(jsonResponse(makeStatus({ seq: 7 }))))
    const api = createApi(fetch)
    const signal = new AbortController().signal
    await expect(api.status({ since: null, clientId: 'abc' }, signal)).resolves.toEqual(makeStatus({ seq: 7 }))
    await api.status({ since: 7, clientId: 'abc' }, signal)
    expect(calls.map(call => call.input)).toEqual([
      'api/dsh-daybook/status?clientId=abc',
      'api/dsh-daybook/status?since=7&clientId=abc',
    ])
    expect(calls[0]?.init.method).toBe('GET')
    expect(calls[0]?.init.signal).toBe(signal)
  })

  it('长轮询的 HTTP 错误、不是 JSON、形状不对都抛 DaybookError', async () => {
    const signal = new AbortController().signal
    const responses = [
      new Response('nope', { status: 503 }),
      new Response('not json', { status: 200 }),
      jsonResponse({ seq: 1 }),
    ]
    const { fetch } = fakeFetch(() => Promise.resolve(responses.shift()!))
    const api = createApi(fetch)
    for (const detail of ['HTTP 503', 'malformed status', 'malformed status']) {
      const error: unknown = await api.status({ since: null, clientId: 'x' }, signal).then(() => null, (e: unknown) => e)
      expect(error).toBeInstanceOf(DaybookError)
      expect((error as DaybookError).toInfo()).toEqual({ code: 'daybook/internal', detail })
    }
  })

  it('保存配置：POST { patch } 的 JSON', async () => {
    const { fetch, calls } = fakeFetch(() => Promise.resolve(jsonResponse({ ok: true })))
    const result = await createApi(fetch).saveConfig({ materialBudget: 30_000, runtimeSource: 'mirror' })
    expect(result).toEqual({ ok: true })
    expect(calls[0]?.input).toBe('api/dsh-daybook/config')
    expect(calls[0]?.init.method).toBe('POST')
    expect(calls[0]?.init.headers).toMatchObject({ 'content-type': 'application/json' })
    expect(bodyOf(calls[0])).toEqual({ patch: { materialBudget: 30_000, runtimeSource: 'mirror' } })
  })

  it('保存配置：字段错误原样带回，不认识的字段和错误码丢掉', async () => {
    const { fetch } = fakeFetch(() => Promise.resolve(jsonResponse({
      ok: false,
      errors: { materialBudget: 'value-invalid', runtimeSource: 'nonsense', bogus: 'value-invalid' },
    }, 400)))
    expect(await createApi(fetch).saveConfig({ materialBudget: 1 })).toEqual({ ok: false, errors: { materialBudget: 'value-invalid' } })
  })

  it('保存配置：连不上、回复不是 JSON 时不抛异常，以失败结果返回', async () => {
    const offline = fakeFetch(() => Promise.reject(new TypeError('Failed to fetch')))
    expect(await createApi(offline.fetch).saveConfig({ runtimeSource: 'mirror' })).toEqual({
      ok: false, errors: {}, error: { code: 'daybook/channel/closed', detail: 'Failed to fetch' },
    })
    const broken = fakeFetch(() => Promise.resolve(new Response('<html>', { status: 502 })))
    expect(await createApi(broken.fetch).saveConfig({ runtimeSource: 'mirror' })).toEqual({
      ok: false, errors: {}, error: { code: 'daybook/internal', detail: 'HTTP 502' },
    })
    const unavailable = fakeFetch(() => Promise.resolve(jsonResponse({ ok: false, errors: {}, error: { code: 'daybook/settings/unavailable' } }, 503)))
    expect(await createApi(unavailable.fetch).saveConfig({ runtimeSource: 'mirror' })).toEqual({
      ok: false, errors: {}, error: { code: 'daybook/settings/unavailable' },
    })
  })

  it('动作：启动、重启、打开主窗口、打开对话记录，下载、删除运行时，上报页面状态', async () => {
    const { fetch, calls } = fakeFetch(() => Promise.resolve(jsonResponse({ ok: true })))
    const api = createApi(fetch)
    expect(await api.companion({ action: 'start' })).toEqual({ ok: true })
    expect(await api.companion({ action: 'restart' })).toEqual({ ok: true })
    expect(await api.companion({ action: 'open-main' })).toEqual({ ok: true })
    expect(await api.companion({ action: 'open-conversation', conversationId: CONVERSATION })).toEqual({ ok: true })
    expect(await api.runtime({ action: 'download' })).toEqual({ ok: true })
    expect(await api.runtime({ action: 'delete' })).toEqual({ ok: true })
    const report: ClientStateReport = { clientId: 'c1', locale: 'zh-CN', visible: true }
    expect(await api.clientState(report)).toEqual({ ok: true })
    expect(calls.map(call => call.input)).toEqual([
      'api/dsh-daybook/companion', 'api/dsh-daybook/companion', 'api/dsh-daybook/companion', 'api/dsh-daybook/companion',
      'api/dsh-daybook/runtime', 'api/dsh-daybook/runtime', 'api/dsh-daybook/client-state',
    ])
    expect(calls.map(bodyOf)).toEqual([
      { action: 'start' }, { action: 'restart' }, { action: 'open-main' }, { action: 'open-conversation', conversationId: CONVERSATION },
      { action: 'download' }, { action: 'delete' }, report,
    ])
    expect(calls.every(call => call.init.method === 'POST')).toBe(true)
  })

  it('动作失败：带回 Host 的错误；没有错误时按 HTTP 状态码归类；连不上算连接断开', async () => {
    const replies = [
      jsonResponse({ ok: false, error: { code: 'daybook/runtime/in-use', detail: '44.10.2-darwin-arm64' } }, 409),
      jsonResponse({ ok: false }, 500),
      new Response('', { status: 404 }),
      jsonResponse({ ok: false }),
      new Response(null, { status: 204 }),
    ]
    const { fetch } = fakeFetch(() => Promise.resolve(replies.shift()!))
    const api = createApi(fetch)
    expect(await api.runtime({ action: 'delete' })).toEqual({ ok: false, error: { code: 'daybook/runtime/in-use', detail: '44.10.2-darwin-arm64' } })
    expect(await api.companion({ action: 'restart' })).toEqual({ ok: false, error: { code: 'daybook/internal', detail: 'HTTP 500' } })
    expect(await api.companion({ action: 'open-main' })).toEqual({ ok: false, error: { code: 'daybook/internal', detail: 'HTTP 404' } })
    expect(await api.runtime({ action: 'download' })).toEqual({ ok: false, error: { code: 'daybook/internal' } })
    // 没有回复体的 2xx 算成功。
    expect(await api.companion({ action: 'start' })).toEqual({ ok: true })
    const offline = fakeFetch(() => Promise.reject(new Error('offline')))
    expect(await createApi(offline.fetch).runtime({ action: 'download' })).toEqual({ ok: false, error: { code: 'daybook/channel/closed', detail: 'offline' } })
  })

  it('会话芯片的范围摘要：GET session-scope?sessionId=，任何失败都返回 null，不抛异常', async () => {
    const summary = { attached: true, conversationId: CONVERSATION, scopeLabel: '任务「实现最小对照」', entryCount: 3, mode: 'materials' }
    const replies = [
      jsonResponse(summary),
      jsonResponse({ attached: false }),
      new Response('nope', { status: 500 }),
      new Response('not json', { status: 200 }),
      jsonResponse({ attached: true }),
    ]
    const { fetch, calls } = fakeFetch(() => Promise.resolve(replies.shift()!))
    const api = createApi(fetch)
    const signal = new AbortController().signal
    expect(await api.sessionScope('ses-1', signal)).toEqual(summary)
    expect(calls[0]?.input).toBe('api/dsh-daybook/session-scope?sessionId=ses-1')
    expect(calls[0]?.init.method).toBe('GET')
    expect(calls[0]?.init.signal).toBe(signal)
    expect(await api.sessionScope('ses-1')).toEqual({ attached: false })
    expect(calls[1]?.init).not.toHaveProperty('signal')
    expect(await api.sessionScope('ses-1')).toBeNull()
    expect(await api.sessionScope('ses-1')).toBeNull()
    expect(await api.sessionScope('ses-1')).toBeNull()

    const offline = fakeFetch(() => Promise.reject(new DOMException('The operation was aborted.', 'AbortError')))
    expect(await createApi(offline.fetch).sessionScope('a b&c')).toBeNull()
    expect(offline.calls[0]?.input).toBe('api/dsh-daybook/session-scope?sessionId=a+b%26c')
  })

  it('默认用页面的 fetch，并且不脱离 window 调用', async () => {
    const spy = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ ok: true })))
    vi.stubGlobal('fetch', spy)
    try {
      expect(await createApi().companion({ action: 'open-main' })).toEqual({ ok: true })
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

/** 记下 Promise 的结果，还没结算时是 'pending'：卡住的请求直接 await 会把测试挂到超时，这样失败得清楚。 */
function track<T>(promise: Promise<T>): { readonly value: T | 'pending' } {
  const box: { value: T | 'pending' } = { value: 'pending' }
  promise.then((value) => {
    box.value = value
  }, () => undefined)
  return box
}

describe('createApi：POST 的兜底超时（连接卡在半路，例如电脑睡眠后唤醒）', () => {
  const TIMEOUT = { code: 'daybook/channel/timeout' }

  it('60 秒还没有回复就中止请求，按超时失败返回：保存配置、小程序与运行时的动作、芯片的打开对话、页面状态上报', async () => {
    vi.useFakeTimers()
    const { fetch, calls } = stallingFetch()
    const api = createApi(fetch)
    const results = [
      track(api.saveConfig({ runtimeSource: 'mirror' })),
      track(api.companion({ action: 'start' })),
      track(api.companion({ action: 'open-conversation', conversationId: CONVERSATION })),
      track(api.runtime({ action: 'delete' })),
      track(api.clientState({ clientId: 'c1', locale: 'zh-CN', visible: true })),
    ]
    await vi.advanceTimersByTimeAsync(POST_GUARD_MS - 1)
    expect(results.every(result => result.value === 'pending')).toBe(true)
    expect(calls.map(call => call.init.signal?.aborted)).toEqual([false, false, false, false, false])
    await vi.advanceTimersByTimeAsync(1)
    expect(results.map(result => result.value)).toEqual([
      { ok: false, errors: {}, error: TIMEOUT },
      { ok: false, error: TIMEOUT },
      { ok: false, error: TIMEOUT },
      { ok: false, error: TIMEOUT },
      { ok: false, error: TIMEOUT },
    ])
    expect(calls.map(call => call.init.signal?.aborted)).toEqual([true, true, true, true, true])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('回复头到了、回复体卡在半路：同样按超时处理，不按 HTTP 状态码算成功', async () => {
    vi.useFakeTimers()
    const { fetch } = stallingFetch(() => 'headers-only')
    const result = track(createApi(fetch).runtime({ action: 'download' }))
    await vi.advanceTimersByTimeAsync(POST_GUARD_MS)
    expect(result.value).toEqual({ ok: false, error: TIMEOUT })
  })

  it('按时回复的请求不留计时器；连不上照旧算连接断开', async () => {
    vi.useFakeTimers()
    const answered = stallingFetch(() => jsonResponse({ ok: true }))
    expect(await createApi(answered.fetch).companion({ action: 'open-main' })).toEqual({ ok: true })
    expect(vi.getTimerCount()).toBe(0)
    const offline = fakeFetch(() => Promise.reject(new TypeError('Failed to fetch')))
    expect(await createApi(offline.fetch).companion({ action: 'open-main' }))
      .toEqual({ ok: false, error: { code: 'daybook/channel/closed', detail: 'Failed to fetch' } })
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('parsePanelStatus：长轮询回复的形状检查', () => {
  it('合法的状态原样通过', () => {
    const status = makeStatus({
      navigate: { seq: 3, ageMs: 1200, target: { kind: 'session', sessionId: 'ses-9' } },
      runtime: {
        state: 'downloading', version: '44.10.2', dir: '/r', received: 10, total: 20, source: 'mirror', paused: false,
        inUse: ['44.9.0-darwin-arm64'], error: { code: 'daybook/runtime/locked' },
      },
      companion: makeCompanion({
        state: 'failed',
        error: { code: 'daybook/companion/exited' },
        restartsExhausted: true,
        outdated: 'host-older',
        appState: makeAppState({
          shortcuts: [{ command: 'capture', accelerator: 'Command+Space', registered: true, warning: { code: 'daybook/shortcut/system-conflict', detail: 'Spotlight' } }],
          busy: true,
          updateAvailable: true,
        }),
      }),
      launcherPath: null,
      permissionWarning: true,
      model: { available: false, name: null },
    })
    expect(parsePanelStatus(JSON.parse(JSON.stringify(status)))).toEqual(status)
    expect(parsePanelStatus(makeStatus({ navigate: { seq: 1, ageMs: 0, target: { kind: 'plugin-page' } } }))?.navigate)
      .toEqual({ seq: 1, ageMs: 0, target: { kind: 'plugin-page' } })
  })

  it('核心字段不对时整份拒绝', () => {
    const good = makeStatus()
    const broken: unknown[] = [
      null,
      [],
      { ...good, seq: '1' },
      { ...good, config: { ...good.config, materialBudget: '24000' } },
      { ...good, config: { ...good.config, runtimeSource: 'ftp' } },
      { ...good, runtime: { ...good.runtime, state: 'sleeping' } },
      { ...good, runtime: { state: 'ready' } },
      { ...good, companion: { state: 'zombie' } },
      { ...good, companion: null },
    ]
    for (const value of broken) expect(parsePanelStatus(value)).toBeNull()
  })

  it('次要字段缺了或不对时用空值；小程序推来的 app.state 只取认识的部分', () => {
    const { profile: _a, platform: _b, dataDir: _c, launcherPath: _d, permissionWarning: _e, model: _f, ...core } = makeStatus()
    const parsed = parsePanelStatus({
      ...core,
      navigate: { seq: 2, ageMs: 10, target: { kind: 'session' } },
      companion: {
        state: 'connected',
        outdated: 'sideways',
        pid: 'x',
        appState: {
          shortcuts: [
            { command: 'capture', accelerator: 'Control+Alt+N', registered: true, error: 'nope' },
            { command: 'future', accelerator: 'Control+Alt+F', registered: true },
            { command: 'main', accelerator: 7, registered: true },
          ],
          hosts: [{ profile: 'work', hostVersion: '0.2.0' }, { profile: 3 }],
        },
      },
    })
    expect(parsed).toMatchObject({
      profile: '', platform: '', dataDir: '', launcherPath: null, permissionWarning: false, model: { available: false, name: null }, navigate: null,
    })
    expect(parsed?.companion).toEqual({
      state: 'connected',
      outdated: null,
      appState: {
        shortcuts: [{ command: 'capture', accelerator: 'Control+Alt+N', registered: true }],
        hosts: [{ profile: 'work', hostVersion: '0.2.0', active: false }],
        busy: false,
        updateAvailable: false,
      },
    })
    expect(parsePanelStatus({ ...core, companion: { state: 'stopped-by-user', appState: 'x' } })?.companion)
      .toEqual({ state: 'stopped-by-user', outdated: null, appState: null })
  })

  it('保存结果的形状检查', () => {
    expect(parseConfigUpdateResult({ ok: true, extra: 1 })).toEqual({ ok: true })
    expect(parseConfigUpdateResult({ ok: false })).toEqual({ ok: false, errors: {} })
    expect(parseConfigUpdateResult({ ok: false, errors: [], error: { code: 'daybook/internal', detail: 'x' } }))
      .toEqual({ ok: false, errors: {}, error: { code: 'daybook/internal', detail: 'x' } })
    expect(parseConfigUpdateResult({ ok: 'yes' })).toBeNull()
    expect(parseConfigUpdateResult('ok')).toBeNull()
  })

  it('范围摘要的形状检查：附加了范围就必须带齐对话记录、标签和记录数', () => {
    expect(parseSessionScope({ attached: false, conversationId: CONVERSATION })).toEqual({ attached: false })
    expect(parseSessionScope({ attached: true, conversationId: CONVERSATION, scopeLabel: 'L', entryCount: 0, mode: 'other' }))
      .toEqual({ attached: true, conversationId: CONVERSATION, scopeLabel: 'L', entryCount: 0 })
    const broken: unknown[] = [
      null,
      { attached: 'yes' },
      { attached: true, scopeLabel: 'L', entryCount: 1 },
      { attached: true, conversationId: CONVERSATION, entryCount: 1 },
      { attached: true, conversationId: CONVERSATION, scopeLabel: '', entryCount: 1 },
      { attached: true, conversationId: CONVERSATION, scopeLabel: 'L', entryCount: -1 },
      { attached: true, conversationId: CONVERSATION, scopeLabel: 'L', entryCount: 1.5 },
    ]
    for (const value of broken) expect(parseSessionScope(value)).toBeNull()
  })
})

interface StatusCall {
  since: number | null
  clientId: string
  signal: AbortSignal
  reply: Deferred<PanelStatus>
}

/** 一个可以逐个回复的长轮询接口；请求被中止时以 AbortError 结束，和浏览器的 fetch 一样。 */
function fakeStatusApi(): { api: Pick<DaybookApi, 'status'>; calls: StatusCall[] } {
  const calls: StatusCall[] = []
  return {
    calls,
    api: {
      status: ({ since, clientId }, signal) => {
        const reply = deferred<PanelStatus>()
        signal.addEventListener('abort', () => {
          reply.reject(new DOMException('The operation was aborted.', 'AbortError'))
        })
        calls.push({ since, clientId, signal, reply })
        return reply.promise
      },
    },
  }
}

describe('createStatusLoop：长轮询循环', () => {
  it('第一次不带序号，之后每次带上上一次的序号；拿到的状态推给订阅者', async () => {
    vi.useFakeTimers()
    const { api, calls } = fakeStatusApi()
    const seen: PanelStatus[] = []
    const loop = createStatusLoop({ api, clientId: 'page-1', onStatus: status => seen.push(status) })
    const snapshots: StatusSnapshot[] = []
    const unsubscribe = loop.subscribe(() => snapshots.push(loop.getSnapshot()))
    expect(loop.getSnapshot()).toEqual({ status: null, error: null })
    loop.start()
    loop.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ since: null, clientId: 'page-1' })

    calls[0]!.reply.resolve(makeStatus({ seq: 4 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(loop.getSnapshot()).toEqual({ status: makeStatus({ seq: 4 }), error: null })
    expect(seen.map(status => status.seq)).toEqual([4])
    expect(calls).toHaveLength(2)
    expect(calls[1]?.since).toBe(4)

    unsubscribe()
    calls[1]!.reply.resolve(makeStatus({ seq: 9 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(snapshots).toHaveLength(1)
    expect(calls[2]?.since).toBe(9)
    loop.dispose()
  })

  it('出错后先等 1 秒，再出错等 5 秒；成功一次后重新计数', async () => {
    vi.useFakeTimers()
    const { api, calls } = fakeStatusApi()
    const loop = createStatusLoop({ api, clientId: 'p' })
    loop.start()
    await vi.advanceTimersByTimeAsync(0)

    calls[0]!.reply.reject(new TypeError('Failed to fetch'))
    await vi.advanceTimersByTimeAsync(0)
    expect(loop.getSnapshot()).toEqual({ status: null, error: { code: 'daybook/channel/closed', detail: 'Failed to fetch' } })
    await vi.advanceTimersByTimeAsync(999)
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.since).toBeNull()

    calls[1]!.reply.reject(new DaybookError('daybook/internal', 'HTTP 502'))
    await vi.advanceTimersByTimeAsync(4_999)
    expect(calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toHaveLength(3)
    calls[2]!.reply.reject(new TypeError('Failed to fetch'))
    await vi.advanceTimersByTimeAsync(4_999)
    expect(calls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toHaveLength(4)

    calls[3]!.reply.resolve(makeStatus({ seq: 2 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(loop.getSnapshot()).toEqual({ status: makeStatus({ seq: 2 }), error: null })

    // 有过状态之后再出错：保留旧状态，同时给出错误；等待重新从 1 秒算起，恢复后带上最后的序号。
    calls[4]!.reply.reject(new TypeError('Failed to fetch'))
    await vi.advanceTimersByTimeAsync(0)
    expect(loop.getSnapshot().status).toEqual(makeStatus({ seq: 2 }))
    expect(loop.getSnapshot().error?.code).toBe('daybook/channel/closed')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls).toHaveLength(6)
    expect(calls[5]?.since).toBe(2)
    loop.dispose()
  })

  it('失败之后重新成功时回调一次（dsh 重启后重新上报页面状态）；一直成功时不回调', async () => {
    vi.useFakeTimers()
    const { api, calls } = fakeStatusApi()
    let recovered = 0
    const loop = createStatusLoop({ api, clientId: 'p', onRecovered: () => {
      recovered += 1
    } })
    loop.start()
    await vi.advanceTimersByTimeAsync(0)
    calls[0]!.reply.resolve(makeStatus({ seq: 1 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(recovered).toBe(0)
    calls[1]!.reply.reject(new TypeError('Failed to fetch'))
    await vi.advanceTimersByTimeAsync(1_000)
    calls[2]!.reply.resolve(makeStatus({ seq: 1 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(recovered).toBe(1)
    loop.dispose()
  })

  it('一次轮询 40 秒还没回复就断开重连，记为超时', async () => {
    vi.useFakeTimers()
    const { api, calls } = fakeStatusApi()
    const loop = createStatusLoop({ api, clientId: 'p' })
    loop.start()
    await vi.advanceTimersByTimeAsync(POLL_GUARD_MS - 1)
    expect(calls[0]?.signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls[0]?.signal.aborted).toBe(true)
    expect(loop.getSnapshot().error).toEqual({ code: 'daybook/channel/timeout' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls).toHaveLength(2)
    loop.dispose()
  })

  it('dispose 中止在途的请求，之后不再发请求，也不留计时器', async () => {
    vi.useFakeTimers()
    const { api, calls } = fakeStatusApi()
    const loop = createStatusLoop({ api, clientId: 'p' })
    loop.start()
    await vi.advanceTimersByTimeAsync(0)
    loop.dispose()
    expect(calls[0]?.signal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(loop.getSnapshot()).toEqual({ status: null, error: null })
    loop.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(1)
  })

  it('等待重试期间 dispose：等待立即结束，不留计时器', async () => {
    vi.useFakeTimers()
    const { api, calls } = fakeStatusApi()
    const loop = createStatusLoop({ api, clientId: 'p' })
    loop.start()
    await vi.advanceTimersByTimeAsync(0)
    calls[0]!.reply.reject(new TypeError('Failed to fetch'))
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(1)
    loop.dispose()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls).toHaveLength(1)
  })

  it('序号没变却马上回来的轮询（Host 没挂起）：下一次至少隔 1 秒，不会把页面拖进死循环', async () => {
    vi.useFakeTimers()
    const { api, calls } = fakeStatusApi()
    const loop = createStatusLoop({ api, clientId: 'p' })
    loop.start()
    await vi.advanceTimersByTimeAsync(0)
    calls[0]!.reply.resolve(makeStatus({ seq: 4 }))
    await vi.advanceTimersByTimeAsync(0)
    // 序号变了（第一次）：立即发下一次。
    expect(calls).toHaveLength(2)
    calls[1]!.reply.resolve(makeStatus({ seq: 4 }))
    await vi.advanceTimersByTimeAsync(999)
    expect(calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toHaveLength(3)
    // 正常的超时回复（挂了 25 秒、序号没变）：立即重新挂上。
    await vi.advanceTimersByTimeAsync(25_000)
    calls[2]!.reply.resolve(makeStatus({ seq: 4 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(4)
    loop.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('onStatus 抛出的异常不影响轮询', async () => {
    vi.useFakeTimers()
    const { api, calls } = fakeStatusApi()
    const loop = createStatusLoop({
      api,
      clientId: 'p',
      onStatus: () => {
        throw new Error('navigation broke')
      },
    })
    loop.start()
    await vi.advanceTimersByTimeAsync(0)
    calls[0]!.reply.resolve(makeStatus({ seq: 3 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(loop.getSnapshot()).toEqual({ status: makeStatus({ seq: 3 }), error: null })
    expect(calls).toHaveLength(2)
    loop.dispose()
  })
})

describe('createNavigationHandler：导航请求的规则', () => {
  const PLUGIN: NavigateTarget = { kind: 'plugin-page' }
  const SESSION: NavigateTarget = { kind: 'session', sessionId: 'ses-42' }
  const at = (seq: number, navigate: PanelStatus['navigate']): PanelStatus => makeStatus({ seq, navigate })
  const opener = () => vi.fn<(target: NavigateTarget) => boolean>(() => true)

  it('切插件页和切会话都把目标交给 open', () => {
    const open = opener()
    const handler = createNavigationHandler(open)
    handler.handle(at(1, { seq: 1, ageMs: 0, target: PLUGIN }))
    handler.handle(at(2, { seq: 2, ageMs: 0, target: SESSION }))
    expect(open.mock.calls).toEqual([[PLUGIN], [SESSION]])
  })

  it('新页面第一次轮询拿到 59 秒前的请求就切；61 秒前的不切', () => {
    const open = opener()
    createNavigationHandler(open).handle(at(1_700_000_000_500, { seq: 1_700_000_000_000, ageMs: 59_000, target: SESSION }))
    expect(open).toHaveBeenCalledTimes(1)
    const late = opener()
    createNavigationHandler(late).handle(at(1_700_000_000_500, { seq: 1_700_000_000_000, ageMs: 61_000, target: SESSION }))
    expect(late).not.toHaveBeenCalled()
  })

  it('同一个请求只切一次；序号更大的新请求再切', () => {
    const open = opener()
    const handler = createNavigationHandler(open)
    handler.handle(at(10, { seq: 1, ageMs: 59_999, target: PLUGIN }))
    expect(open).toHaveBeenCalledTimes(1)
    handler.handle(at(11, { seq: 1, ageMs: 200, target: PLUGIN }))
    handler.handle(at(12, { seq: 1, ageMs: 30_000, target: PLUGIN }))
    expect(open).toHaveBeenCalledTimes(1)
    handler.handle(at(13, { seq: 2, ageMs: 10, target: SESSION }))
    expect(open).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenLastCalledWith(SESSION)
  })

  it('满 60 秒的请求不切（新打开的页面不会被很久以前的请求带走）', () => {
    const open = opener()
    const handler = createNavigationHandler(open)
    handler.handle(at(1, { seq: 5, ageMs: NAVIGATE_MAX_AGE_MS, target: PLUGIN }))
    handler.handle(at(2, { seq: 5, ageMs: 120_000, target: PLUGIN }))
    handler.handle(at(3, null))
    expect(open).not.toHaveBeenCalled()
  })

  it('序号比处理过的小时不切', () => {
    const open = opener()
    const handler = createNavigationHandler(open)
    handler.handle(at(5, { seq: 4, ageMs: 0, target: SESSION }))
    handler.handle(at(6, { seq: 3, ageMs: 0, target: SESSION }))
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('状态序号变小（Host 重启时时钟被往回拨过）后，新 Host 的请求照样切', () => {
    const open = opener()
    const handler = createNavigationHandler(open)
    handler.handle(at(80, { seq: 3, ageMs: 100, target: PLUGIN }))
    expect(open).toHaveBeenCalledTimes(1)
    handler.handle(at(2, null))
    handler.handle(at(3, { seq: 1, ageMs: 100, target: PLUGIN }))
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('切页出错也记下这个请求，不反复重试', () => {
    const open = vi.fn<(target: NavigateTarget) => boolean>(() => {
      throw new Error('panel unavailable')
    })
    const handler = createNavigationHandler(open)
    expect(() => {
      handler.handle(at(1, { seq: 1, ageMs: 0, target: PLUGIN }))
    }).toThrow('panel unavailable')
    handler.handle(at(2, { seq: 1, ageMs: 0, target: PLUGIN }))
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('服务出现时（retry）补切待切的请求，目标不变；过期按收到时的 ageMs 加上本地经过的时间算', () => {
    let clock = 1_000_000
    let available = false
    const open = vi.fn<(target: NavigateTarget) => boolean>(() => available)
    const handler = createNavigationHandler(open, { now: () => clock })
    // 没有待切的请求时 retry 什么也不做。
    handler.retry()
    expect(open).not.toHaveBeenCalled()

    handler.handle(at(1, { seq: 3, ageMs: 2_000, target: SESSION }))
    expect(open).toHaveBeenCalledTimes(1)
    clock += 30_000
    available = true
    handler.retry()
    expect(open).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenLastCalledWith(SESSION)
    // 切成了：同一个请求不再切。
    handler.retry()
    handler.handle(at(2, { seq: 3, ageMs: 33_000, target: SESSION }))
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('待切的请求过期后，服务再出现也不切', () => {
    let clock = 0
    const open = vi.fn<(target: NavigateTarget) => boolean>(() => false)
    const handler = createNavigationHandler(open, { now: () => clock })
    handler.handle(at(1, { seq: 3, ageMs: 50_000, target: PLUGIN }))
    clock += 9_999
    handler.retry()
    expect(open).toHaveBeenCalledTimes(2)
    clock += 1
    open.mockImplementation(() => true)
    handler.retry()
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('最新状态里已经没有这个页面该切的请求（Host 改成只切别的页面）：待切的作废', () => {
    const open = vi.fn<(target: NavigateTarget) => boolean>(() => false)
    const handler = createNavigationHandler(open)
    handler.handle(at(1, { seq: 3, ageMs: 0, target: SESSION }))
    handler.handle(at(2, null))
    open.mockImplementation(() => true)
    handler.retry()
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('retry 时切页出错：记为处理过，异常照常抛出', () => {
    const open = vi.fn<(target: NavigateTarget) => boolean>(() => false)
    const handler = createNavigationHandler(open)
    handler.handle(at(1, { seq: 3, ageMs: 0, target: PLUGIN }))
    open.mockImplementation(() => {
      throw new Error('panel unavailable')
    })
    expect(() => {
      handler.retry()
    }).toThrow('panel unavailable')
    handler.retry()
    handler.handle(at(2, { seq: 3, ageMs: 100, target: PLUGIN }))
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('服务暂时不在（open 返回 false）：不算处理过，60 秒内下一次拿到状态时再切', () => {
    let available = false
    const open = vi.fn<(target: NavigateTarget) => boolean>(() => available)
    const handler = createNavigationHandler(open)
    handler.handle(at(1, { seq: 7, ageMs: 1_000, target: SESSION }))
    expect(open).toHaveBeenCalledTimes(1)
    available = true
    handler.handle(at(2, { seq: 7, ageMs: 26_000, target: SESSION }))
    expect(open).toHaveBeenCalledTimes(2)
    handler.handle(at(3, { seq: 7, ageMs: 40_000, target: SESSION }))
    expect(open).toHaveBeenCalledTimes(2)
    const late = vi.fn<(target: NavigateTarget) => boolean>(() => false)
    const lateHandler = createNavigationHandler(late)
    lateHandler.handle(at(1, { seq: 9, ageMs: 50_000, target: SESSION }))
    lateHandler.handle(at(2, { seq: 9, ageMs: 75_000, target: SESSION }))
    expect(late).toHaveBeenCalledTimes(1)
  })

  it('接在长轮询循环上：页面刚打开的第一次轮询就切', async () => {
    vi.useFakeTimers()
    const { api, calls } = fakeStatusApi()
    const open = opener()
    const handler = createNavigationHandler(open)
    const loop = createStatusLoop({ api, clientId: 'p', onStatus: handler.handle })
    loop.start()
    await vi.advanceTimersByTimeAsync(0)
    calls[0]!.reply.resolve(at(1, { seq: 1, ageMs: 2_000, target: SESSION }))
    await vi.advanceTimersByTimeAsync(0)
    expect(open).toHaveBeenCalledTimes(1)
    calls[1]!.reply.resolve(at(2, { seq: 1, ageMs: 27_000, target: SESSION }))
    await vi.advanceTimersByTimeAsync(0)
    expect(open).toHaveBeenCalledTimes(1)
    loop.dispose()
  })
})

describe('createClientStateReporter：页面状态上报', () => {
  interface Setup {
    reporter: ReturnType<typeof createClientStateReporter>
    replies: Array<Deferred<ActionResult>>
    sent: ClientStateReport[]
    state: ClientStateReport
  }

  function setup(): Setup {
    const replies: Array<Deferred<ActionResult>> = []
    const sent: ClientStateReport[] = []
    const state: ClientStateReport = { clientId: 'c1', locale: 'zh-CN', visible: true }
    const reporter = createClientStateReporter({
      api: {
        clientState: (report) => {
          sent.push(report)
          const reply = deferred<ActionResult>()
          replies.push(reply)
          return reply.promise
        },
      },
      read: () => ({ ...state }),
    })
    return { reporter, replies, sent, state }
  }

  it('发出的是发送时的最新状态', () => {
    const { reporter, sent, state } = setup()
    state.locale = 'en'
    reporter.report()
    expect(sent).toEqual([{ clientId: 'c1', locale: 'en', visible: true }])
  })

  it('在途期间的多次变化合并成一次，回来后按最新状态再发', async () => {
    const { reporter, replies, sent, state } = setup()
    reporter.report()
    state.visible = false
    reporter.report()
    state.locale = 'en'
    reporter.report()
    expect(sent).toHaveLength(1)
    replies[0]!.resolve({ ok: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(sent).toEqual([
      { clientId: 'c1', locale: 'zh-CN', visible: true },
      { clientId: 'c1', locale: 'en', visible: false },
    ])
  })

  it('上报失败不抛异常，下一次变化照常发', async () => {
    const { reporter, replies, sent } = setup()
    reporter.report()
    replies[0]!.reject(new TypeError('Failed to fetch'))
    await Promise.resolve()
    await Promise.resolve()
    reporter.report()
    expect(sent).toHaveLength(2)
  })

  it('dispose 之后不再发，排队的也丢掉', async () => {
    const { reporter, replies, sent } = setup()
    reporter.report()
    reporter.report()
    reporter.dispose()
    replies[0]!.resolve({ ok: true })
    await Promise.resolve()
    await Promise.resolve()
    reporter.report()
    expect(sent).toHaveLength(1)
  })

  it('接在真实的 createApi 上：在途的上报卡住时，60 秒后按超时结束，排队的变化照常发出', async () => {
    vi.useFakeTimers()
    const { fetch, calls } = stallingFetch()
    const state: ClientStateReport = { clientId: 'c1', locale: 'zh-CN', visible: true }
    const reporter = createClientStateReporter({ api: createApi(fetch), read: () => ({ ...state }) })
    reporter.report()
    state.locale = 'en'
    reporter.report()
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(POST_GUARD_MS)
    expect(calls).toHaveLength(2)
    expect(bodyOf(calls[1])).toEqual({ clientId: 'c1', locale: 'en', visible: true })
    reporter.dispose()
    // 第二个也会按时结束，不留计时器。
    await vi.advanceTimersByTimeAsync(POST_GUARD_MS)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('请求同步抛错或读取状态出错：这次不发，之后还能再发', () => {
    let fail = true
    let calls = 0
    const reporter = createClientStateReporter({
      api: {
        clientState: () => {
          calls += 1
          if (calls === 1) throw new Error('boom')
          return Promise.resolve({ ok: true })
        },
      },
      read: () => {
        if (fail) {
          fail = false
          throw new Error('locale service gone')
        }
        return { clientId: 'c', locale: 'en', visible: true }
      },
    })
    expect(() => {
      reporter.report()
    }).not.toThrow()
    expect(calls).toBe(0)
    expect(() => {
      reporter.report()
    }).not.toThrow()
    reporter.report()
    expect(calls).toBe(2)
  })
})

describe('createClientId', () => {
  it('16 个随机字节写成 32 位小写十六进制', () => {
    const id = createClientId((bytes) => {
      bytes.forEach((_, index) => {
        bytes[index] = index * 17
      })
    })
    expect(id).toBe('00112233445566778899aabbccddeeff')
  })

  it('默认用 crypto.getRandomValues（不用浏览器在非安全来源上不给的 randomUUID）', () => {
    const spy = vi.spyOn(crypto, 'getRandomValues')
    try {
      const a = createClientId()
      const b = createClientId()
      expect(a).toMatch(/^[0-9a-f]{32}$/)
      expect(a).not.toBe(b)
      expect(spy).toHaveBeenCalledTimes(2)
    } finally {
      spy.mockRestore()
    }
  })
})
