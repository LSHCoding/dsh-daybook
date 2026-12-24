// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply, inject, type ClientContext } from '../../src/client/index.tsx'
import { en, zh } from '../../src/client/locale.ts'
import { deferred, installRejectionTraps, jsonResponse, makeStatus, setVisibility, tEn, tZh, type Deferred } from './fixtures.ts'

installRejectionTraps()

interface Registration {
  options: Record<string, unknown>
  component: (props: Record<string, unknown>) => ReactNode
  disposed: boolean
}

/** 本测试文件建过的 Context：测试中途失败时由 afterEach 卸载，长轮询循环不会漏到下一个测试里。 */
const liveContexts = new Set<{ unload: () => void }>()

/**
 * 模拟 dsh 交给 apply 的 Context：effect 记下清理函数，插件卸载时倒序执行，和 cordis 的 fiber 一样；
 * inject(deps, callback) 像 cordis 一样在依赖的服务可用时运行子插件（服务重新出现时再运行一次），卸载后不再运行。
 */
function createFakeContext() {
  const disposers: Array<() => void> = []
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const registrations: Registration[] = []
  const injections: Array<{ key: string; disposed: boolean }> = []
  const dictionaries: Array<{ ns: string; dicts: unknown; disposed: boolean }> = []
  const subPlugins: Array<{ deps: string[]; callback: () => void }> = []
  const openBundle = vi.fn<(name: string) => void>()
  const openSession = vi.fn<(target: string) => void>()
  const available = new Set(['pluginNavigation', 'uiWorkspace'])
  let unloaded = false
  let active = 'zh-CN'

  const service = (name: string): unknown => {
    if (!available.has(name)) return undefined
    if (name === 'pluginNavigation') return { openBundle, openList: vi.fn() }
    if (name === 'uiWorkspace') return { openSession, openWorkspace: vi.fn() }
    return undefined
  }

  const ctx = {
    inject: (deps: string[], callback: () => void) => {
      if (unloaded) throw new Error('inactive context')
      subPlugins.push({ deps, callback })
      if (deps.every(name => available.has(name))) callback()
    },
    effect: (execute: () => () => unknown, _label?: string) => {
      const dispose = execute()
      let done = false
      const run = (): void => {
        if (done) return
        done = true
        dispose()
      }
      disposers.push(run)
      return run
    },
    on: (name: string, listener: (...args: unknown[]) => void) => {
      const set = listeners.get(name) ?? new Set()
      set.add(listener)
      listeners.set(name, set)
      return () => set.delete(listener)
    },
    get: (name: string) => service(name),
    locale: {
      register: (ns: string, dicts: unknown) => {
        const record = { ns, dicts, disposed: false }
        dictionaries.push(record)
        return () => {
          record.disposed = true
        }
      },
      getLocale: () => ({ active, locales: [], revision: 0 }),
    },
    slots: {
      inject: (key: string, callback: () => () => void) => {
        const record = { key, disposed: false }
        injections.push(record)
        const dispose = callback()
        return () => {
          record.disposed = true
          dispose()
        }
      },
      register: (options: Record<string, unknown>, component: Registration['component']) => {
        const record: Registration = { options, component, disposed: false }
        registrations.push(record)
        return () => {
          record.disposed = true
        }
      },
    },
  }

  const fake = {
    ctx: ctx as unknown as ClientContext,
    registrations,
    injections,
    dictionaries,
    openBundle,
    openSession,
    registration: (name: string) => registrations.find(item => item.options.name === name),
    listenerCount: (name: string) => listeners.get(name)?.size ?? 0,
    emit: (name: string, ...args: unknown[]) => {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
    },
    setLocale: (value: string) => {
      active = value
    },
    setAvailable: (name: string, value: boolean) => {
      const appeared = value && !available.has(name)
      if (value) available.add(name)
      else available.delete(name)
      if (!appeared || unloaded) return
      for (const plugin of subPlugins) {
        if (plugin.deps.includes(name) && plugin.deps.every(dep => available.has(dep))) plugin.callback()
      }
    },
    subPluginDeps: () => subPlugins.map(plugin => plugin.deps),
    unload: () => {
      unloaded = true
      subPlugins.length = 0
      liveContexts.delete(fake)
      for (const dispose of disposers.splice(0).reverse()) dispose()
    },
  }
  liveContexts.add(fake)
  return fake
}

interface StatusRequest {
  url: string
  signal: AbortSignal
  reply: Deferred<Response>
}

let statusRequests: StatusRequest[] = []
let scopeRequests: string[] = []
let scopeReply: unknown = { attached: false }
let posts: Array<{ url: string; body: unknown }> = []
const fetchSpy = vi.fn((input: string, init: RequestInit): Promise<Response> => {
  if (input.startsWith('api/dsh-daybook/status')) {
    const reply = deferred<Response>()
    const signal = init.signal!
    signal.addEventListener('abort', () => {
      reply.reject(new DOMException('The operation was aborted.', 'AbortError'))
    })
    statusRequests.push({ url: input, signal, reply })
    return reply.promise
  }
  if (input.startsWith('api/dsh-daybook/session-scope')) {
    scopeRequests.push(input)
    return Promise.resolve(jsonResponse(scopeReply))
  }
  expect(init.method).toBe('POST')
  expect(typeof init.body).toBe('string')
  posts.push({ url: input, body: JSON.parse(init.body as string) })
  return Promise.resolve(jsonResponse({ ok: true }))
})

beforeEach(() => {
  statusRequests = []
  scopeRequests = []
  scopeReply = { attached: false }
  posts = []
  fetchSpy.mockClear()
  vi.stubGlobal('fetch', fetchSpy)
})

afterEach(() => {
  cleanup()
  for (const fake of [...liveContexts]) fake.unload()
  vi.unstubAllGlobals()
})

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  })
}

async function replyStatus(index: number, body: unknown): Promise<void> {
  statusRequests[index]!.reply.resolve(jsonResponse(body))
  await settle()
}

const pluginPage = (seq: number, ageMs: number) => ({ seq, ageMs, target: { kind: 'plugin-page' as const } })
const session = (seq: number, ageMs: number, sessionId = 'ses-9') => ({ seq, ageMs, target: { kind: 'session' as const, sessionId } })

describe('Client 入口', () => {
  it('声明依赖 slots 和 locale', () => {
    expect(inject).toEqual(['slots', 'locale'])
  })

  it('apply 注册文案、配置页（键 dsh-daybook）和范围芯片（id daybook-scope），并启动长轮询和状态上报', () => {
    const fake = createFakeContext()
    const restore = setVisibility('visible')
    try {
      apply(fake.ctx)
    } finally {
      restore()
    }

    expect(fake.dictionaries).toEqual([{ ns: 'daybook', dicts: { zh, en }, disposed: false }])
    expect(fake.injections.map(item => item.key)).toEqual(['plugins.bundle.config', 'conversation.composer.dock'])
    expect(fake.registrations.map(item => item.options)).toEqual([
      { name: 'plugins.bundle.config', key: 'dsh-daybook', locale: 'daybook' },
      { name: 'conversation.composer.dock', id: 'daybook-scope', locale: 'daybook' },
    ])
    // 一个页面只有一个长轮询循环；导航服务和工作区服务各挂一个补切的子插件。
    expect(statusRequests).toHaveLength(1)
    expect(fake.subPluginDeps()).toEqual([['pluginNavigation'], ['uiWorkspace']])
    const clientId = /clientId=([0-9a-f]{32})$/.exec(statusRequests[0]!.url)?.[1]
    expect(statusRequests[0]?.url).toBe(`api/dsh-daybook/status?clientId=${clientId}`)
    expect(posts).toEqual([{ url: 'api/dsh-daybook/client-state', body: { clientId, locale: 'zh-CN', visible: true } }])
    fake.unload()
  })

  it('配置页组件从长轮询拿状态；summary 视图只给一句概述', async () => {
    const fake = createFakeContext()
    apply(fake.ctx)
    const Entry = fake.registration('plugins.bundle.config')!.component
    expect(Entry({ view: 'summary', t: tZh })).toBe(zh.summary)

    render(createElement(Entry, { view: 'page', t: tZh }))
    expect(screen.getByRole('status').textContent).toBe(zh.loading)

    await replyStatus(0, makeStatus({ seq: 3 }))
    expect(screen.getByRole('button', { name: '保存' })).toBeTruthy()
    expect(statusRequests).toHaveLength(2)
    expect(statusRequests[1]?.url).toMatch(/^api\/dsh-daybook\/status\?since=3&clientId=[0-9a-f]{32}$/)
    fake.unload()
  })

  it('配置页的错误码文案按当前界面语言取（shared 的错误字典），和 dsh 注入的 t 一致', async () => {
    const fake = createFakeContext()
    fake.setLocale('en-US')
    apply(fake.ctx)
    render(createElement(fake.registration('plugins.bundle.config')!.component, { view: 'page', t: tEn }))
    await act(async () => {
      statusRequests[0]!.reply.reject(new TypeError('Failed to fetch'))
      await settle()
    })
    expect(screen.getByRole('status').textContent).toBe('Cannot reach the daybook plugin (The connection to dsh was lost (Failed to fetch)). Retrying…')
    fake.unload()
  })

  it('收到 60 秒内的「打开插件配置页」请求时切到插件页，同一个请求只切一次（第一次轮询也算）', async () => {
    const fake = createFakeContext()
    apply(fake.ctx)
    await replyStatus(0, makeStatus({ seq: 5, navigate: pluginPage(2, 1_500) }))
    expect(fake.openBundle).toHaveBeenCalledTimes(1)
    expect(fake.openBundle).toHaveBeenCalledWith('dsh-daybook')

    await replyStatus(1, makeStatus({ seq: 6, navigate: pluginPage(2, 26_500) }))
    expect(fake.openBundle).toHaveBeenCalledTimes(1)

    await replyStatus(2, makeStatus({ seq: 7, navigate: pluginPage(3, 70_000) }))
    expect(fake.openBundle).toHaveBeenCalledTimes(1)
    expect(fake.openSession).not.toHaveBeenCalled()
    fake.unload()
  })

  it('收到「在 dsh 里打开这段对话」请求时用工作区服务切到那个会话', async () => {
    const fake = createFakeContext()
    apply(fake.ctx)
    await replyStatus(0, makeStatus({ seq: 5, navigate: session(4, 3_000, 'ses-42') }))
    expect(fake.openSession).toHaveBeenCalledTimes(1)
    expect(fake.openSession).toHaveBeenCalledWith('ses-42')
    await replyStatus(1, makeStatus({ seq: 6, navigate: session(4, 28_000, 'ses-42') }))
    expect(fake.openSession).toHaveBeenCalledTimes(1)
    expect(fake.openBundle).not.toHaveBeenCalled()
    fake.unload()
  })

  it('新打开的页面第一次轮询时服务还没到：服务一出现就切，不用等下一次轮询；同一个请求只切一次', async () => {
    const fake = createFakeContext()
    fake.setAvailable('pluginNavigation', false)
    fake.setAvailable('uiWorkspace', false)
    apply(fake.ctx)
    await replyStatus(0, makeStatus({ seq: 1, navigate: session(1, 1_500, 'ses-7') }))
    expect(fake.openSession).not.toHaveBeenCalled()
    expect(statusRequests).toHaveLength(2)

    // 不相干的服务出现不会切。
    fake.setAvailable('pluginNavigation', true)
    expect(fake.openSession).not.toHaveBeenCalled()
    fake.setAvailable('uiWorkspace', true)
    expect(fake.openSession).toHaveBeenCalledTimes(1)
    expect(fake.openSession).toHaveBeenCalledWith('ses-7')
    await replyStatus(1, makeStatus({ seq: 2, navigate: session(1, 26_500, 'ses-7') }))
    expect(fake.openSession).toHaveBeenCalledTimes(1)
    fake.unload()
  })

  it('服务一直不在：什么也不做，也不出错，轮询照常', async () => {
    const fake = createFakeContext()
    fake.setAvailable('pluginNavigation', false)
    apply(fake.ctx)
    await replyStatus(0, makeStatus({ seq: 1, navigate: pluginPage(4, 0) }))
    await replyStatus(1, makeStatus({ seq: 2, navigate: pluginPage(4, 25_000) }))
    expect(fake.openBundle).not.toHaveBeenCalled()
    expect(statusRequests).toHaveLength(3)
    fake.unload()
  })

  it('切页抛异常不影响轮询，同一个请求不反复重试', async () => {
    const fake = createFakeContext()
    fake.openBundle.mockImplementation(() => {
      throw new Error('panel reloading')
    })
    apply(fake.ctx)
    await replyStatus(0, makeStatus({ seq: 1, navigate: pluginPage(4, 0) }))
    await replyStatus(1, makeStatus({ seq: 2, navigate: pluginPage(4, 1_000) }))
    expect(fake.openBundle).toHaveBeenCalledTimes(1)
    expect(statusRequests).toHaveLength(3)
    fake.unload()
  })

  it('界面语言切换、页面可见性变化时上报页面状态', async () => {
    const fake = createFakeContext()
    apply(fake.ctx)
    await settle()
    const clientId = (posts[0]?.body as { clientId: string }).clientId

    fake.setLocale('en')
    fake.emit('locale/change', { active: 'en', locales: [], revision: 1 })
    await settle()
    expect(posts.at(-1)?.body).toEqual({ clientId, locale: 'en', visible: document.visibilityState === 'visible' })

    const restore = setVisibility('hidden')
    try {
      document.dispatchEvent(new Event('visibilitychange'))
      await settle()
    } finally {
      restore()
    }
    expect(posts.at(-1)?.body).toEqual({ clientId, locale: 'en', visible: false })
    expect(posts).toHaveLength(3)
    fake.unload()
  })

  it('范围芯片按会话 ID 取范围；点「查看范围」请小程序打开这条对话记录', async () => {
    const conversationId = `cnv_${'c'.repeat(32)}`
    scopeReply = { attached: true, conversationId, scopeLabel: '任务「实现最小对照」', entryCount: 3, mode: 'scope-only' }
    const fake = createFakeContext()
    apply(fake.ctx)
    const Chip = fake.registration('conversation.composer.dock')!.component
    render(createElement(Chip, { sessionId: 'ses-1', t: tZh }))
    await settle()
    expect(scopeRequests).toEqual(['api/dsh-daybook/session-scope?sessionId=ses-1'])
    expect(screen.getByRole('group', { name: 'daybook 范围' }).textContent).toContain('已附加：任务「实现最小对照」 · 3 条想法')

    fireEvent.click(screen.getByRole('button', { name: '查看范围' }))
    await settle()
    expect(posts.at(-1)).toEqual({ url: 'api/dsh-daybook/companion', body: { action: 'open-conversation', conversationId } })
    fake.unload()
  })

  it('没有登记范围的会话不显示芯片', async () => {
    const fake = createFakeContext()
    apply(fake.ctx)
    const { container } = render(createElement(fake.registration('conversation.composer.dock')!.component, { sessionId: 'ses-2', t: tZh }))
    await settle()
    expect(scopeRequests).toHaveLength(1)
    expect(container.innerHTML).toBe('')
    fake.unload()
  })

  it('插件卸载时全部清理：中止长轮询、撤下配置页、芯片和文案、移除监听，之后不再发请求', async () => {
    const fake = createFakeContext()
    apply(fake.ctx)
    await settle()
    expect(fake.listenerCount('locale/change')).toBe(1)

    fake.unload()
    expect(statusRequests[0]?.signal.aborted).toBe(true)
    expect(fake.registrations.every(item => item.disposed)).toBe(true)
    expect(fake.injections.every(item => item.disposed)).toBe(true)
    expect(fake.dictionaries.every(item => item.disposed)).toBe(true)
    expect(fake.listenerCount('locale/change')).toBe(0)

    const before = fetchSpy.mock.calls.length
    fake.emit('locale/change', { active: 'en', locales: [], revision: 2 })
    document.dispatchEvent(new Event('visibilitychange'))
    fake.setAvailable('pluginNavigation', false)
    fake.setAvailable('pluginNavigation', true)
    await settle()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(fetchSpy.mock.calls.length).toBe(before)
    expect(statusRequests).toHaveLength(1)
    expect(fake.openBundle).not.toHaveBeenCalled()
  })
})
