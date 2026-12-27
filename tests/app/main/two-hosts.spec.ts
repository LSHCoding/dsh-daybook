// 两个 profile 的 Host 同时连到同一个小程序（AT-40 的通道部分，design-spec 5.5「多个 Host」、第 6 节「发送目标」）。
// 真实的 socket、真实的双向认证；数据层还没接上，工具请求用一个确定的替身处理函数代表「读同一个库」。
import { afterEach, describe, expect, it } from 'vitest'
import type { AppState, GenEvent } from '../../../src/shared/protocol.ts'
import { RpcError } from '../../../src/shared/rpc.ts'
import type { MaterialsToolResult } from '../../../src/shared/tools.ts'
import { FakeHost } from './infra/fake-host.ts'
import { trapProcessErrors, useTempDir, waitUntil } from './infra/helpers.ts'
import { startServer, type ServerHarness } from './infra/server.ts'

trapProcessErrors()
const tempDir = useTempDir('two-hosts')

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Setup {
  harness: ServerHarness
  web: FakeHost
  desktop: FakeHost
  /** 每次工具调用来自哪条连接。 */
  toolCalls: string[]
}

async function setup(): Promise<Setup> {
  const harness = await startServer(tempDir())
  cleanups.push(harness.close)
  const toolCalls: string[] = []
  const shared: MaterialsToolResult = { attached: false, items: [], nextCursor: '', note: 'not attached' }
  harness.server.setHandler('tool.materials', (_params, context) => {
    toolCalls.push(context.connection.profile)
    return shared
  })
  const web = await FakeHost.connect({ endpoint: harness.endpoint.path, token: harness.token, profile: 'web' })
  cleanups.push(() => web.close())
  const desktop = await FakeHost.connect({ endpoint: harness.endpoint.path, token: harness.token, profile: 'desktop', desktop: true })
  cleanups.push(() => desktop.close())
  await waitUntil(() => harness.hub.status().hosts.length === 2)
  return { harness, web, desktop, toolCalls }
}

const CALL = { sessionId: 'dsh-session', sessionChain: [], callId: 'c1', args: {} }

describe('两个已认证的 Host 同时在线', () => {
  it('都登记在 hub 里；第一个连上的成为发送目标', async () => {
    const { harness, web, desktop } = await setup()
    expect(harness.hub.status()).toMatchObject({ connection: 'connected', activeHostId: web.hostId, preferredProfile: null })
    expect(harness.hub.status().hosts.map(h => [h.id, h.profile])).toEqual([[web.hostId, 'web'], [desktop.hostId, 'desktop']])
    expect(harness.preferred.get()).toBe('web')
  })

  it('两边都收到 app.state，里面列着两个 profile 和选定的那个', async () => {
    const { web, desktop } = await setup()
    const latest = async (h: FakeHost): Promise<AppState> => {
      await waitUntil(() => h.notificationsOf('app.state').some(s => (s as AppState).hosts.length === 2))
      return h.notificationsOf('app.state').at(-1) as AppState
    }
    for (const h of [web, desktop]) {
      expect((await latest(h)).hosts).toEqual([
        { profile: 'web', hostVersion: '0.1.0', active: true },
        { profile: 'desktop', hostVersion: '0.1.0', active: false },
      ])
    }
  })

  it('小程序的通知两边都收到（app.state 更新、bye）', async () => {
    const { harness, web, desktop } = await setup()
    harness.hub.updateAppState({ updateAvailable: true })
    harness.hub.broadcastBye('update')
    for (const h of [web, desktop]) {
      await h.waitForNotification('bye')
      expect(h.notificationsOf('bye')).toEqual([{ reason: 'update' }])
      expect(h.notificationsOf('app.state').at(-1)).toMatchObject({ updateAvailable: true })
    }
  })

  it('两边调用同一个工具得到同样的结果，小程序分得清是哪条连接', async () => {
    const { web, desktop, toolCalls } = await setup()
    const [a, b] = await Promise.all([web.peer.request('tool.materials', CALL), desktop.peer.request('tool.materials', CALL)])
    expect(a).toEqual(b)
    expect(toolCalls.sort()).toEqual(['desktop', 'web'])
  })

  it('开对话只发给选定的 Host；切换目标后只发给新的那个', async () => {
    const { harness, web, desktop } = await setup()
    const started: string[] = []
    web.handle('coach.start', () => {
      started.push('web')
      return { sessionId: 'web-session', model: null }
    })
    desktop.handle('coach.start', () => {
      started.push('desktop')
      return { sessionId: 'desktop-session', model: null }
    })
    const params = { conversationId: 'cnv-1', firstMessage: 'm', requestId: 'r', clientTimeZone: 'Asia/Shanghai' }
    await expect(harness.hub.startCoach(params)).resolves.toMatchObject({ sessionId: 'web-session', profile: 'web' })
    harness.hub.selectHost(desktop.hostId)
    await expect(harness.hub.startCoach({ ...params, conversationId: 'cnv-2' })).resolves.toMatchObject({ sessionId: 'desktop-session' })
    expect(started).toEqual(['web', 'desktop'])
    expect(harness.preferred.get()).toBe('desktop')
    await waitUntil(() => (web.notificationsOf('app.state').at(-1) as AppState).hosts[1]?.active === true)
  })

  it('生成只接受发起它的 Host 推来的事件', async () => {
    const { harness, web, desktop } = await setup()
    web.handle('gen.start', () => ({ accepted: true, model: null }))
    const events: GenEvent[] = []
    await harness.hub.startGeneration({ jobId: 'job-1', purpose: 'daybook-plan', system: 's', user: 'u' }, (event) => {
      events.push(event)
    })
    desktop.peer.notify('gen.event', { jobId: 'job-1', type: 'delta', text: 'from-desktop' })
    web.peer.notify('gen.event', { jobId: 'job-1', type: 'delta', text: 'from-web' })
    web.peer.notify('gen.event', { jobId: 'job-1', type: 'done', text: 'from-web', usage: null, model: null })
    await waitUntil(() => events.length === 2)
    expect(events.map(e => (e.type === 'error' ? e.error.code : e.text))).toEqual(['from-web', 'from-web'])
  })

  it('选定的 Host 离开后不自动换用另一个；它回来后照常发给它', async () => {
    const { harness, web, desktop } = await setup()
    desktop.handle('coach.start', () => ({ sessionId: 'desktop-session', model: null }))
    await web.bye('shutdown')
    await waitUntil(() => harness.hub.status().hosts.length === 1)
    expect(harness.hub.status()).toMatchObject({ connection: 'connected', activeHostId: null, preferredProfile: 'web' })
    const error = await harness.hub.startCoach({ conversationId: 'c', firstMessage: 'm', requestId: 'r', clientTimeZone: 'UTC' }).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'daybook/host/target-offline' })
    expect(error).not.toBeInstanceOf(RpcError)

    const back = await FakeHost.connect({ endpoint: harness.endpoint.path, token: harness.token, profile: 'web' })
    cleanups.push(() => back.close())
    back.handle('coach.start', () => ({ sessionId: 'web-again', model: null }))
    await waitUntil(() => harness.hub.status().activeHostId === back.hostId)
    await expect(harness.hub.startCoach({ conversationId: 'c', firstMessage: 'm', requestId: 'r', clientTimeZone: 'UTC' }))
      .resolves.toMatchObject({ sessionId: 'web-again' })
  })

  it('选定的 Host 推来的外观才生效', async () => {
    const { harness, web, desktop } = await setup()
    const agent = { available: false }
    desktop.peer.notify('host.state', { agent, materialBudget: 1, appearance: { locale: 'en', theme: 'light' }, model: { available: false, name: null }, pagesOnline: 0 })
    web.peer.notify('host.state', { agent, materialBudget: 2, appearance: { locale: 'zh', theme: 'dark' }, model: { available: true, name: 'flash' }, pagesOnline: 1 })
    await waitUntil(() => harness.hub.status().hosts.every(h => h.pagesOnline === (h.profile === 'web' ? 1 : 0)) && harness.hub.activeHostState() !== null)
    expect(harness.hub.activeHostState()?.appearance).toEqual({ locale: 'zh', theme: 'dark' })
  })
})
