// Client ↔ Host 路由（design-spec 4.4；testing-plan 第 3 节 tests/web：配置校验与写入、长轮询、导航请求、session-scope、
// e2e 只在开关打开时注册）。路由用替身依赖单独测；在真实 cordis Context 里的组装见 tests/host/plugin.spec.ts。

import { describe, expect, it } from 'vitest'
import type { AppConnection } from '../../src/link.ts'
import { DaybookError, type ErrorInfo } from '../../src/shared/errors.ts'
import {
  ROUTE_NAMES, routePath, STATUS_POLL_TIMEOUT_MS, type CompanionAction, type DaybookConfig, type PanelStatus, type RouteName,
  type RuntimeAction,
} from '../../src/shared/panel.ts'
import { RPC_ERROR, type AppE2eCommand, type HostToAppRequests } from '../../src/shared/protocol.ts'
import { RpcError } from '../../src/shared/rpc.ts'
import { buildRoutes, isE2eEnabled, projectScopeSummary, type FetchRoute, type RouteDeps } from '../../src/web/routes.ts'
import { StatusStore } from '../../src/web/status-store.ts'
import { manualClock, statusPieces, trapUnexpectedErrors } from './fixtures.ts'

trapUnexpectedErrors()

const SENTINEL = 'SENTINEL-route-c0ffee'

interface Body {
  ok?: boolean
  error?: ErrorInfo
  errors?: Record<string, string>
  [key: string]: unknown
}

function harness(overrides: Partial<RouteDeps> = {}) {
  const clock = manualClock(1_700_000_000_000)
  const store = new StatusStore(statusPieces(), { now: clock.now })
  const calls = {
    config: [] as Array<Partial<DaybookConfig>>,
    companion: [] as CompanionAction[],
    runtime: [] as RuntimeAction[],
    scope: [] as unknown[],
  }
  const logs: unknown[][] = []
  let scopeReply: (params: unknown) => unknown = () => ({ attached: false })
  const connection = {
    id: 1,
    signal: new AbortController().signal,
    app: { appVersion: '0.1.0', appBuild: 'b', instanceId: 'i', pid: 1 },
    request: async (method: keyof HostToAppRequests, params: unknown) => {
      if (method !== 'scope.summary') throw new Error(`unexpected ${method}`)
      calls.scope.push(params)
      return scopeReply(params)
    },
    notify: () => undefined,
  } as unknown as AppConnection
  let current: AppConnection | null = null
  const deps: RouteDeps = {
    store,
    link: { current: () => current },
    updateConfig: async (patch) => {
      calls.config.push(patch)
    },
    companion: async (action) => {
      calls.companion.push(action)
    },
    runtime: async (action) => {
      calls.runtime.push(action)
    },
    pollTimeoutMs: 1_000,
    logger: {
      warn: (...args: unknown[]) => {
        logs.push(args)
      },
    },
    ...overrides,
  }
  const routes = new Map<string, FetchRoute>(buildRoutes(deps).map(route => [route.path, route]))
  type Reply = { status: number; body: Body; headers: Headers }
  const call = async (name: RouteName, init: RequestInit & { query?: string } = {}): Promise<Reply> => {
    const route = routes.get(routePath(name))
    if (route === undefined) throw new Error(`no route ${name}`)
    const { query, ...rest } = init
    const response = await route.fetch(new Request(`http://dsh.test${route.path}${query ?? ''}`, rest))
    return { status: response.status, body: (await response.json()) as Body, headers: response.headers }
  }
  const post = (name: RouteName, body: unknown) => call(name, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) })
  return {
    store,
    clock,
    calls,
    logs,
    routes,
    call,
    post,
    connect: () => {
      current = connection
    },
    replyScope: (reply: (params: unknown) => unknown) => {
      scopeReply = reply
    },
  }
}

describe('注册', () => {
  it('六条路由各自按精确路径注册（buffered），没有 e2e 依赖时不注册 e2e', () => {
    const { routes } = harness()
    expect([...routes.keys()].sort()).toEqual(ROUTE_NAMES.filter(name => name !== 'e2e').map(routePath).sort())
    for (const route of routes.values()) expect(route.requestBody).toBe('buffered')
    expect(routes.get('/api/dsh-daybook/status')?.methods).toEqual(['GET'])
    expect(routes.get('/api/dsh-daybook/session-scope')?.methods).toEqual(['GET'])
    for (const name of ['config', 'companion', 'runtime', 'client-state'] as const) expect(routes.get(routePath(name))?.methods).toEqual(['POST'])
  })

  it('e2e 只在提供了处理函数时注册；开关只认 DSH_DAYBOOK_E2E=1', () => {
    const { routes } = harness({ e2e: async () => ({ ok: true }) })
    expect(routes.has('/api/dsh-daybook/e2e')).toBe(true)
    expect(isE2eEnabled({ DSH_DAYBOOK_E2E: '1' })).toBe(true)
    for (const value of [undefined, '', '0', 'true', 'yes', ' 1']) expect(isE2eEnabled({ DSH_DAYBOOK_E2E: value })).toBe(false)
    expect(isE2eEnabled({ DAYBOOK_E2E: '1' })).toBe(false)
  })
})

describe('status：长轮询', () => {
  it('第一次轮询（不带 since）立即返回完整状态，不能被缓存', async () => {
    const { call, store } = harness()
    const { status, body, headers } = await call('status', { query: '?clientId=page-1' })
    expect(status).toBe(200)
    expect(body).toMatchObject({ seq: store.seq, profile: 'daybook-dev', navigate: null })
    expect(headers.get('cache-control')).toBe('no-store')
    expect(headers.get('content-type')).toContain('application/json')
  })

  it('since 等于当前序号时挂起，状态变化时带着新序号返回', async () => {
    const { call, store } = harness({ pollTimeoutMs: STATUS_POLL_TIMEOUT_MS })
    const since = store.seq
    const pending = call('status', { query: `?since=${since}&clientId=page-1` })
    await new Promise(resolve => setTimeout(resolve, 20))
    store.patch({ permissionWarning: true })
    const { body } = await pending
    expect(body.seq).toBe(since + 1)
    expect(body.permissionWarning).toBe(true)
  })

  it('超时后返回没变的状态；since 不合法时按第一次轮询处理', async () => {
    const { call, store } = harness({ pollTimeoutMs: 30 })
    const since = store.seq
    expect((await call('status', { query: `?since=${since}` })).body.seq).toBe(since)
    expect((await call('status', { query: '?since=-1' })).body.seq).toBe(since)
    expect((await call('status', { query: '?since=abc&clientId=%3Cscript%3E' })).body.seq).toBe(since)
  })

  it('页面断开（请求中止）时立即结束等待', async () => {
    const { routes, store } = harness({ pollTimeoutMs: 60_000 })
    const controller = new AbortController()
    const route = routes.get('/api/dsh-daybook/status')
    const pending = route?.fetch(new Request(`http://dsh.test/api/dsh-daybook/status?since=${store.seq}`, { signal: controller.signal }))
    controller.abort()
    const response = await pending
    expect(response?.status).toBe(200)
  })

  it('导航请求只出现在目标页面的状态里', async () => {
    const { call, post, store } = harness()
    await post('client-state', { clientId: 'page-a', locale: 'zh-CN', visible: true })
    await post('client-state', { clientId: 'page-b', locale: 'en', visible: false })
    const seq = store.requestNavigate({ kind: 'session', sessionId: 'session-9' })
    const a = await call('status', { query: '?clientId=page-a' })
    const b = await call('status', { query: '?clientId=page-b' })
    expect(a.body.navigate).toEqual({ seq, ageMs: 0, target: { kind: 'session', sessionId: 'session-9' } })
    expect(b.body.navigate).toBeNull()
  })
})

describe('config', () => {
  it('合法的改动写进 dsh 设置；空改动不写', async () => {
    const { post, calls } = harness()
    expect(await post('config', { patch: { materialBudget: 50_000, runtimeSource: 'mirror' } })).toMatchObject({ status: 200, body: { ok: true } })
    expect(await post('config', { patch: {} })).toMatchObject({ status: 200, body: { ok: true } })
    expect(calls.config).toEqual([{ materialBudget: 50_000, runtimeSource: 'mirror' }])
  })

  it('不认识的字段、请求体不对一律 400，什么都不写', async () => {
    const { post, calls } = harness()
    for (const request of [
      { patch: { materialBudget: 50_000, [SENTINEL]: 1 } },
      { patch: { materialBudget: 50_000 }, extra: SENTINEL },
      { patch: SENTINEL },
      { patch: [1] },
      {},
      `not json ${SENTINEL}`,
      [1, 2],
    ]) {
      const { status, body } = await post('config', request)
      expect(status).toBe(400)
      expect(body.ok).toBe(false)
      expect(body.errors).toEqual({})
      expect(body.error?.code).toBe('daybook/invalid-params')
      expect(JSON.stringify(body)).not.toContain(SENTINEL)
    }
    expect(calls.config).toEqual([])
  })

  it('取值不合法时 400，带字段级错误', async () => {
    const { post, calls } = harness()
    for (const patch of [{ materialBudget: 1_999 }, { materialBudget: 400_001 }, { materialBudget: 2_500.5 }, { materialBudget: '24000' }]) {
      expect(await post('config', { patch })).toMatchObject({ status: 400, body: { ok: false, errors: { materialBudget: 'value-invalid' } } })
    }
    expect(await post('config', { patch: { runtimeSource: 'cdn', materialBudget: 2_000 } }))
      .toMatchObject({ status: 400, body: { ok: false, errors: { runtimeSource: 'value-invalid' } } })
    expect(calls.config).toEqual([])
  })

  it('写入失败：DaybookError 为 409，其他异常为 500；日志只有错误码', async () => {
    const unavailable = harness({
      updateConfig: async () => {
        throw new DaybookError('daybook/settings/unavailable')
      },
    })
    expect(await unavailable.post('config', { patch: { materialBudget: 3_000 } })).toMatchObject({
      status: 409,
      body: { ok: false, errors: {}, error: { code: 'daybook/settings/unavailable' } },
    })
    const broken = harness({
      updateConfig: async () => {
        throw new Error(`write failed: ${SENTINEL}`)
      },
    })
    expect(await broken.post('config', { patch: { materialBudget: 3_000 } })).toMatchObject({
      status: 500,
      body: { ok: false, errors: {}, error: { code: 'daybook/internal' } },
    })
    expect(broken.logs).toHaveLength(1)
    expect(JSON.stringify(broken.logs)).toContain('daybook/internal')
    expect(JSON.stringify([...unavailable.logs, ...broken.logs])).not.toContain(SENTINEL)
  })
})

describe('companion 与 runtime', () => {
  it('四种小程序操作原样转给 Host；参数不对时 400', async () => {
    const { post, calls } = harness()
    const conversationId = `cnv_${'a'.repeat(32)}`
    for (const action of [{ action: 'start' }, { action: 'restart' }, { action: 'open-main' }, { action: 'open-conversation', conversationId }]) {
      expect(await post('companion', action)).toMatchObject({ status: 200, body: { ok: true } })
    }
    expect(calls.companion).toEqual([{ action: 'start' }, { action: 'restart' }, { action: 'open-main' }, { action: 'open-conversation', conversationId }])
    for (const action of [
      { action: 'open-conversation' },
      { action: 'open-conversation', conversationId: SENTINEL },
      { action: 'start', extra: true },
      { action: 'show' },
      { action: SENTINEL },
    ]) {
      const { status, body } = await post('companion', action)
      expect(status).toBe(400)
      expect(JSON.stringify(body)).not.toContain(SENTINEL)
    }
    expect(calls.companion).toHaveLength(4)
  })

  it('小程序操作失败时以 409 返回错误码', async () => {
    const { post } = harness({
      companion: async () => {
        throw new DaybookError('daybook/companion/handshake-timeout')
      },
    })
    expect(await post('companion', { action: 'open-main' })).toMatchObject({
      status: 409,
      body: { ok: false, error: { code: 'daybook/companion/handshake-timeout' } },
    })
  })

  it('下载、删除运行时；删除 5 秒后放弃时返回 daybook/runtime/app-running', async () => {
    const { post, calls } = harness()
    expect(await post('runtime', { action: 'download' })).toMatchObject({ status: 200, body: { ok: true } })
    expect(await post('runtime', { action: 'delete' })).toMatchObject({ status: 200, body: { ok: true } })
    expect(calls.runtime).toEqual([{ action: 'download' }, { action: 'delete' }])
    expect((await post('runtime', { action: 'pause' })).status).toBe(400)
    const giveUp = harness({
      runtime: async () => {
        throw new DaybookError('daybook/runtime/app-running', 'the companion is still running')
      },
    })
    expect(await giveUp.post('runtime', { action: 'delete' })).toMatchObject({
      status: 409,
      body: { ok: false, error: { code: 'daybook/runtime/app-running' } },
    })
  })
})

describe('client-state', () => {
  it('记下页面的可见性和语言；参数不对时 400', async () => {
    const { post, store } = harness()
    expect(await post('client-state', { clientId: 'page-1', locale: 'zh-CN', visible: true })).toMatchObject({ status: 200, body: { ok: true } })
    expect(store.reportedLocale()).toBe('zh-CN')
    expect(store.onlinePages()).toBe(1)
    for (const body of [
      { clientId: 'page 1', locale: 'en', visible: true },
      { clientId: 'page-1', locale: 'en', visible: 'yes' },
      { clientId: 'page-1', locale: 'x'.repeat(36), visible: true },
      { clientId: 'page-1', locale: 'en', visible: true, extra: 1 },
    ]) {
      expect((await post('client-state', body)).status).toBe(400)
    }
    expect(store.reportedLocale()).toBe('zh-CN')
  })
})

describe('session-scope', () => {
  const summary = { attached: true, conversationId: `cnv_${'b'.repeat(32)}`, scopeLabel: '任务「写周报」', entryCount: 3, mode: 'materials' }

  it('会话 ID 缺失或不合法时 400', async () => {
    const { call } = harness()
    for (const query of ['', '?sessionId=', '?sessionId=a%20b', `?sessionId=${'x'.repeat(201)}`]) {
      expect((await call('session-scope', { query })).status).toBe(400)
    }
  })

  it('小程序没连着时回 attached: false', async () => {
    const { call, calls } = harness()
    expect(await call('session-scope', { query: '?sessionId=session-1' })).toMatchObject({ status: 200, body: { attached: false } })
    expect(calls.scope).toEqual([])
  })

  it('连着时问小程序 scope.summary，只取认识的字段', async () => {
    const { call, calls, connect, replyScope } = harness()
    connect()
    replyScope(() => ({ ...summary, extra: 'from a newer app' }))
    const { status, body } = await call('session-scope', { query: '?sessionId=session-1' })
    expect(status).toBe(200)
    expect(body).toEqual(summary)
    expect(calls.scope).toEqual([{ sessionId: 'session-1', sessionChain: ['session-1'] }])
  })

  it('旁支、子代理会话：按会话链问小程序，链第一个是会话自己', async () => {
    const { call, calls, connect, replyScope } = harness({ sessionChain: async sessionId => [sessionId, 'coach-1'] })
    connect()
    replyScope(() => summary)
    expect((await call('session-scope', { query: '?sessionId=side-1' })).body).toEqual(summary)
    expect(calls.scope).toEqual([{ sessionId: 'side-1', sessionChain: ['side-1', 'coach-1'] }])
  })

  it('连接中途断开、旧版小程序没有这个方法：按没有附加范围；业务错误 409，形状不对 500', async () => {
    const { call, connect, replyScope } = harness()
    connect()
    replyScope(() => {
      throw new RpcError(RPC_ERROR.channelClosed, { code: 'daybook/channel/closed' })
    })
    expect((await call('session-scope', { query: '?sessionId=session-1' })).body).toEqual({ attached: false })
    replyScope(() => {
      throw new RpcError(RPC_ERROR.methodNotFound, { code: 'daybook/internal' })
    })
    expect((await call('session-scope', { query: '?sessionId=session-1' })).body).toEqual({ attached: false })
    replyScope(() => {
      throw new RpcError(RPC_ERROR.business, { code: 'daybook/not-found', detail: 'conversation' })
    })
    expect(await call('session-scope', { query: '?sessionId=session-1' })).toMatchObject({
      status: 409,
      body: { ok: false, error: { code: 'daybook/not-found', detail: 'conversation' } },
    })
    replyScope(() => ({ attached: true, conversationId: 'cnv_x' }))
    expect(await call('session-scope', { query: '?sessionId=session-1' })).toMatchObject({ status: 500, body: { ok: false } })
  })

  it('projectScopeSummary 的形状检查', () => {
    expect(projectScopeSummary({ attached: false, conversationId: 'x' })).toEqual({ attached: false })
    // 不认识的模式不带出去，其余照常。
    expect(projectScopeSummary({ ...summary, mode: 'other' })).toEqual({
      attached: true, conversationId: summary.conversationId, scopeLabel: summary.scopeLabel, entryCount: 3,
    })
    expect(projectScopeSummary({ ...summary, entryCount: -1 })).toBeNull()
    expect(projectScopeSummary({ ...summary, scopeLabel: '' })).toBeNull()
    expect(projectScopeSummary(null)).toBeNull()
    expect(projectScopeSummary({ attached: 'yes' })).toBeNull()
  })
})

describe('e2e', () => {
  it('命令原样交给处理函数，结果原样返回；命令格式不对时 400', async () => {
    const seen: AppE2eCommand[] = []
    const { post } = harness({
      e2e: async (command) => {
        seen.push(command)
        return { ok: true, data: { echoed: command.action } }
      },
    })
    expect(await post('e2e', { command: { action: 'call', params: { method: 'projects.list' } } }))
      .toMatchObject({ status: 200, body: { ok: true, data: { echoed: 'call' } } })
    expect(await post('e2e', { command: { action: 'host.status' } })).toMatchObject({ status: 200 })
    expect(seen).toEqual([{ action: 'call', params: { method: 'projects.list' } }, { action: 'host.status' }])
    for (const body of [{}, { command: 'call' }, { command: { action: 'Call' } }, { command: { action: 'call', extra: 1 } }, { command: {}, x: 1 }]) {
      expect((await post('e2e', body)).status).toBe(400)
    }
    expect(seen).toHaveLength(2)
  })
})

describe('处理函数不抛异常', () => {
  it('读请求体失败、处理函数同步抛出时照样给出 JSON 响应', async () => {
    const { routes } = harness({
      companion: () => {
        throw new Error(`sync ${SENTINEL}`)
      },
    })
    const unreadable = {
      url: 'http://dsh.test/api/dsh-daybook/config',
      text: () => Promise.reject(new Error('stream broke')),
    } as unknown as Request
    const config = await routes.get('/api/dsh-daybook/config')?.fetch(unreadable)
    expect(config?.status).toBe(400)
    const companion = await routes.get('/api/dsh-daybook/companion')?.fetch(new Request('http://dsh.test/api/dsh-daybook/companion', {
      method: 'POST',
      body: JSON.stringify({ action: 'start' }),
    }))
    expect(companion?.status).toBe(500)
    expect((await companion?.json()) as Body).toEqual({ ok: false, error: { code: 'daybook/internal' } })
  })

  it('日志出错时也不抛', async () => {
    const { post } = harness({
      runtime: async () => {
        throw new Error('boom')
      },
      logger: {
        warn: () => {
          throw new Error('logger broke')
        },
      },
    })
    expect((await post('runtime', { action: 'delete' })).status).toBe(500)
  })
})

describe('状态快照的形状', () => {
  it('长轮询返回的就是 PanelStatus（Client 的 parsePanelStatus 认得出来）', async () => {
    const { parsePanelStatus } = await import('../../src/client/api.ts')
    const { call } = harness()
    const { body } = await call('status')
    const parsed = parsePanelStatus(body)
    expect(parsed).not.toBeNull()
    expect(parsed).toEqual(body as unknown as PanelStatus)
  })
})
