// Host 组装（src/index.ts → src/host.ts）的集成测试（testing-plan 第 3 节 tests/host/plugin.spec.ts 及 3.2 的补充行）：
// 真实的 cordis Context 加载插件，dsh 的服务和小程序都是替身（tests/host/harness.ts）。各模块自己的细节在各自的测试里
// （tests/tools、tests/coach、tests/llm、tests/companion、tests/web）；这里核对组装：注册了什么、请求和事件走对了路、生命周期对不对。

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isIdOf } from '../../src/shared/ids.ts'
import { routePath, ROUTE_NAMES } from '../../src/shared/panel.ts'
import type { GenEvent, HostState } from '../../src/shared/protocol.ts'
import { TOOL_NAMES } from '../../src/shared/tools.ts'
import { fakeExec, FakeTools } from '../tools/fakes.ts'
import { trapUnexpectedErrors } from '../web/fixtures.ts'
import { cleanupHarnesses, connected, FakeSkills, setup, volatileUpdate, waitFor, type Harness } from './harness.ts'

trapUnexpectedErrors()

afterEach(async () => {
  delete process.env.DSH_DAYBOOK_E2E
  await cleanupHarnesses()
})

const CONVERSATION_ID = `cnv_${'1'.repeat(32)}`

function hostStates(h: Harness): HostState[] {
  return h.app.calls('host.state') as HostState[]
}

function genEvents(h: Harness, jobId: string): GenEvent[] {
  return (h.app.calls('gen.event') as GenEvent[]).filter(event => event.jobId === jobId)
}

function tool(name: string) {
  const definition = FakeTools.registered.get(name)
  if (definition === undefined) throw new Error(`tool ${name} is not registered`)
  return definition
}

describe('加载：注册与连接', () => {
  it('五个 daybook_* 工具、技能提供方（一次）、配置页声明（owner 是插件本体的 fiber）、六条路由', async () => {
    const h = await setup()
    const fiber = h.start({ materialBudget: 30_000 })
    await connected(h)
    expect([...FakeTools.registered.keys()].sort()).toEqual([...TOOL_NAMES].sort())
    expect(FakeSkills.registerCalls).toBe(1)
    expect(FakeSkills.providers.map(provider => provider.name)).toEqual(['dsh-daybook'])
    expect(h.settings.configured).toHaveLength(1)
    expect(h.settings.configured[0]?.presentation).toEqual({ auto: false })
    // 不用 toBe 比较：cordis 的 Context 是代理，断言失败时 vitest 打印它会再抛一次错。
    expect(h.settings.configured[0]?.owner === fiber.ctx.fiber).toBe(true)
    expect([...h.routes.keys()].sort()).toEqual(ROUTE_NAMES.filter(name => name !== 'e2e').map(routePath).sort())
    // 读 dsh 设置一律脱敏。
    expect(h.settings.describeOptions.length).toBeGreaterThan(0)
    for (const options of h.settings.describeOptions) expect(options).toEqual({ redactSecrets: true })
  })

  it('先连上已在运行的小程序：握手后推 host.state（材料预算、外观、模型、在线页面数），配置页显示已连接', async () => {
    const h = await setup()
    h.start({ materialBudget: 30_000 })
    await connected(h)
    await waitFor(() => hostStates(h).some(state => state.model.available && state.catalog?.options), 'host.state with the models')
    const latest = hostStates(h).at(-1)
    expect(latest).toEqual({
      materialBudget: 30_000,
      appearance: { locale: null, theme: 'system' },
      model: { available: true, name: 'Fake Flash' },
      catalog: {
        options: [{ provider: 'fake', providerName: 'fake inc', model: 'fake-flash', name: 'Fake Flash', efforts: [] }],
        fallback: { provider: 'fake', model: 'fake-flash' },
      },
      pagesOnline: 0,
      // 替身里没有 sessionController 以外的会话服务：内置 Agent 不可用，带着原因。
      agent: { available: false, error: { code: 'daybook/agent/unavailable', detail: 'services' } },
    })
    const status = await h.status()
    expect(status).toMatchObject({
      profile: 'host-test',
      config: { materialBudget: 30_000, runtimeSource: 'auto' },
      companion: { state: 'connected', pid: process.pid, appVersion: '0.1.0' },
      dataDir: h.home,
      model: { available: true, name: 'Fake Flash' },
      platform: process.platform,
    })
    // hello 带的是这个 profile。
    expect(h.app.connections.some(connection => JSON.stringify(connection.frames[0]).includes('"profile":"host-test"'))).toBe(true)
  })

  it('教练会话的审批闸门按 <dsh>/daybook/coach 判定', async () => {
    const h = await setup()
    h.start()
    await connected(h)
    const allow = (): Promise<PreToolDecision> => Promise.resolve({ kind: 'allow' })
    const execution = (name: string, cwd: string): ToolExecution => ({
      callId: 'call-1', rootCallId: 'call-1', name, arguments: {}, signal: new AbortController().signal,
      agent: { id: 'session-a', session: { header: { cwd } } },
    }) as unknown as ToolExecution
    const coach = join(h.home, 'coach')
    // 没有 dsh 页面在线时没人能批准：先等一会儿，页面来了就照常询问。
    const waiting = h.ctx.waterfall('tools/pre-execute', execution('bash', coach), allow)
    await h.post('/api/dsh-daybook/client-state', { clientId: 'page-1', locale: 'en', visible: true })
    expect(await waiting).toMatchObject({ kind: 'ask' })
    expect(await h.ctx.waterfall('tools/pre-execute', execution('bash', coach), allow)).toMatchObject({ kind: 'ask' })
    expect(await h.ctx.waterfall('tools/pre-execute', execution('daybook_scope', coach), allow)).toEqual({ kind: 'allow' })
    expect(await h.ctx.waterfall('tools/pre-execute', execution('bash', join(h.dshHome, 'elsewhere')), allow)).toEqual({ kind: 'allow' })
  })
})

describe('配置变化与外观', () => {
  it('loader/volatile-update 把新的材料预算推给小程序，配置页同步显示', async () => {
    const h = await setup()
    const fiber = h.start({ materialBudget: 30_000 })
    await connected(h)
    await waitFor(() => hostStates(h).length > 0, 'first host.state')
    volatileUpdate(fiber, { materialBudget: 45_000, runtimeSource: 'official' })
    await waitFor(() => hostStates(h).at(-1)?.materialBudget === 45_000, 'host.state with the new budget')
    expect((await h.status()).config).toEqual({ materialBudget: 45_000, runtimeSource: 'official' })
  })

  it('runtimeSource 改了之后，下一次下载按新的下载源（运行时每次开始下载时现读配置）', async () => {
    const h = await setup()
    // 没有在运行的小程序：Host 要自己启动，先得下载运行时（全局 fetch 是一律失败的替身，只记地址）。
    await h.app.exit()
    const fiber = h.start({ runtimeSource: 'official' })
    await waitFor(async () => (await h.status()).companion.state === 'failed', 'runtime download failed')
    expect(h.fetched.length).toBeGreaterThan(0)
    expect(h.fetched.every(url => url.startsWith('https://github.com/electron/electron/releases/download/'))).toBe(true)
    expect((await h.status()).runtime.error?.code).toBe('daybook/runtime/download-failed')
    const before = h.fetched.length
    volatileUpdate(fiber, { runtimeSource: 'mirror' })
    expect(await h.post('/api/dsh-daybook/runtime', { action: 'download' })).toMatchObject({ status: 200, body: { ok: true } })
    await waitFor(() => h.fetched.length > before, 'second download')
    expect(h.fetched.slice(before).every(url => url.startsWith('https://cdn.npmmirror.com/binaries/electron/'))).toBe(true)
    await waitFor(async () => (await h.status()).companion.state === 'failed', 'second download failed')
  })

  it('语言变化（dsh 设置、页面上报）推新的外观，技能提供方不重新注册，正文按新语言给', async () => {
    const h = await setup()
    h.start()
    await connected(h)
    await h.post('/api/dsh-daybook/client-state', { clientId: 'page-1', locale: 'zh-CN', visible: true })
    await waitFor(() => hostStates(h).at(-1)?.appearance.locale === 'zh', 'page locale')
    expect(hostStates(h).at(-1)?.pagesOnline).toBe(1)
    h.settings.preferences = { locale: 'en', theme: 'dark' }
    h.ctx.emit('settings/document-updated', 'locale' as never, 2)
    h.ctx.emit('settings/document-updated', 'ui-theme' as never, 2)
    await waitFor(() => {
      const appearance = hostStates(h).at(-1)?.appearance
      return appearance?.locale === 'en' && appearance.theme === 'dark'
    }, 'settings locale and theme')
    expect(FakeSkills.registerCalls).toBe(1)
    const provider = FakeSkills.providers[0]
    const [candidate] = (await provider?.list({})) ?? []
    const definition = (await provider?.get(candidate, {})) as { content: string } | undefined
    const english = await readFile(join(import.meta.dirname, '..', '..', 'src', 'skills', 'daybook-coach', 'SKILL.en.md'), 'utf8')
    expect(definition?.content).toBe(english)
  })
})

describe('能选的模型', () => {
  const offered = (h: Harness): string[] | null => hostStates(h).at(-1)?.catalog?.options?.map(option => option.model) ?? null

  /** 两次读清单之间要隔几秒：把时钟往前拨，不真的等。 */
  let skipped = 0
  const skipGap = (): void => {
    skipped += 10_000
  }
  beforeEach(() => {
    skipped = 0
    const real = performance.now.bind(performance)
    vi.spyOn(performance, 'now').mockImplementation(() => real() + skipped)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each(['llm/adapters-updated', 'llm/models-updated', 'credentials/reference-updated', 'credentials/record-updated', 'settings/document-updated'])(
    '%s 之后把新的清单推给小程序，没变就不推', async (event) => {
      const h = await setup()
      h.start()
      await connected(h)
      await waitFor(() => offered(h)?.length === 1, 'first catalog')
      const listed = vi.spyOn(h.llm, 'listProviders')
      h.llm.providers.moonshot = ['kimi-k3']
      skipGap()
      h.ctx.emit(event as never, 'llm-pi-ai' as never)
      await waitFor(() => offered(h)?.includes('kimi-k3') === true, 'new catalog')
      const { length } = hostStates(h)
      const calls = listed.mock.calls.length
      skipGap()
      h.ctx.emit(event as never, 'llm-pi-ai' as never)
      await waitFor(() => listed.mock.calls.length > calls, 'read again')
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(hostStates(h)).toHaveLength(length)
    },
  )

  it('dsh 的默认模型换了，fallback 跟着换', async () => {
    const h = await setup()
    h.llm.providers.moonshot = ['kimi-k3']
    h.start()
    await connected(h)
    await waitFor(() => offered(h)?.length === 2, 'catalog')
    Object.assign(h.defaultModel, { provider: 'moonshot', model: 'kimi-k3' })
    h.ctx.emit('settings/document-updated', 'agent-default-model' as never, 2)
    await waitFor(() => hostStates(h).at(-1)?.catalog?.fallback?.model === 'kimi-k3', 'fallback')
  })

  it('llm 服务撤下时回到「还没读到」，不说都没有了', async () => {
    const h = await setup({ noModel: true })
    h.ctx.provide('agentDefaultModel', { currentSelection: () => ({ ...h.defaultModel }) })
    const service = h.ctx.plugin((child) => {
      child.provide('llm', h.llm)
    })
    h.start()
    await connected(h)
    await waitFor(() => offered(h)?.length === 1, 'catalog')
    await service.dispose()
    await waitFor(() => hostStates(h).at(-1)?.catalog?.options === null, 'unknown again')
  })

  it('gen.start 用选的那个；选的从 dsh 里去掉之后拒绝', async () => {
    const h = await setup()
    h.llm.providers.moonshot = ['kimi-k3']
    h.start()
    await connected(h)
    await waitFor(() => offered(h)?.length === 2, 'catalog')
    const peer = h.connection().peer
    const request = { purpose: 'daybook-review' as const, system: 's', user: 'u', pick: { model: { provider: 'moonshot', model: 'kimi-k3' } } }
    await peer?.request('gen.start', { jobId: 'job-pick', ...request })
    await waitFor(() => genEvents(h, 'job-pick').some(event => event.type === 'done'), 'gen done')
    expect(h.llm.requests).toMatchObject([{ provider: 'moonshot', model: 'kimi-k3', reasoningEffort: 'high', maxTokens: 32_000 }])
    delete h.llm.providers.moonshot
    skipGap()
    h.ctx.emit('llm/adapters-updated')
    await waitFor(() => offered(h)?.length === 1, 'catalog without it')
    const error = await peer?.request('gen.start', { jobId: 'job-gone', ...request }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ info: { code: 'daybook/llm/model-gone' } })
    expect(h.llm.requests).toHaveLength(1)
  })
})

describe('工具', () => {
  it('把 exec.agent.id 和会话链转给小程序，结果按 Host 的白名单投影', async () => {
    const h = await setup()
    h.start()
    await connected(h)
    const received: unknown[] = []
    h.connection().peer?.handle('tool.scope', (params) => {
      received.push(params)
      return { attached: false, note: 'no scope', projects: [{ id: `prj_${'a'.repeat(32)}`, title: 'Project' }], tasks: [], extra: 'dropped' } as never
    })
    const value = await tool('daybook_scope').execute({}, fakeExec({ callId: 'call-9', agent: { id: 'session-xyz' } }))
    expect(received).toEqual([{ sessionId: 'session-xyz', sessionChain: ['session-xyz'], callId: 'call-9', args: {} }])
    expect(value).toEqual({ attached: false, note: 'no scope', projects: [{ id: `prj_${'a'.repeat(32)}`, title: 'Project' }], tasks: [] })
  })

  it('小程序没有连接时，工具以看得懂的说明失败', async () => {
    const h = await setup()
    h.start()
    await connected(h)
    await h.app.exit({ bye: 'user-quit' })
    await waitFor(async () => (await h.status()).companion.state === 'stopped-by-user', 'stopped by user')
    await expect(tool('daybook_scope').execute({}, fakeExec())).rejects.toThrow(/daybook 小程序没有连接|daybook app is not connected/)
    await expect(tool('daybook_propose').execute({ proposals: [] }, fakeExec())).rejects.toThrow(/daybook/)
  })
})

describe('小程序发来的请求', () => {
  it('coach.start：create → bindSession → prompt，回会话 ID 和模型', async () => {
    const h = await setup()
    h.start()
    await connected(h)
    const peer = h.connection().peer
    peer?.handle('conversation.bindSession', (params) => {
      h.events.push('bind')
      expect(params).toMatchObject({ conversationId: CONVERSATION_ID, sessionId: 'session-coach-1', hostProfile: 'host-test' })
      return {}
    })
    const result = await peer?.request('coach.start', {
      conversationId: CONVERSATION_ID,
      firstMessage: '/daybook-coach\n请先看看附加的范围',
      requestId: `daybook-${CONVERSATION_ID}`,
      clientTimeZone: 'Asia/Shanghai',
    }, { timeoutMs: 5_000 })
    expect(result).toEqual({ sessionId: 'session-coach-1', model: { provider: 'fake', model: 'fake-flash', name: 'Fake Flash' } })
    expect(h.events).toEqual(['create', 'bind', 'prompt'])
    expect(h.sessions.creates).toEqual([{ cwd: join(h.home, 'coach') }])
    expect(h.sessions.prompts).toMatchObject([{ requestId: `daybook-${CONVERSATION_ID}`, sessionId: 'session-coach-1', mode: 'queue' }])
  })

  it('coach.start：prompt 失败时报 coach/prompt-failed（小程序保留记录、重试时复用会话）', async () => {
    const h = await setup()
    h.start()
    await connected(h)
    const peer = h.connection().peer
    peer?.handle('conversation.bindSession', () => ({}))
    h.sessions.failPrompt = new Error('model refused')
    const error = await peer?.request('coach.start', {
      conversationId: CONVERSATION_ID,
      firstMessage: 'hello',
      requestId: `daybook-${CONVERSATION_ID}`,
      clientTimeZone: 'UTC',
    }, { timeoutMs: 5_000 }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ info: { code: 'daybook/coach/prompt-failed' } })
    expect(h.events).toEqual(['create', 'prompt'])
  })

  it('gen.start：只转发正文增量，最后推 done（全文、用量、模型显示名）；只推回发起的连接', async () => {
    const h = await setup()
    h.start()
    await connected(h)
    const peer = h.connection().peer
    const accepted = await peer?.request('gen.start', { jobId: 'job-1', purpose: 'daybook-review', system: 'sys', user: 'usr' })
    expect(accepted).toEqual({ accepted: true, model: { provider: 'fake', model: 'fake-flash', name: 'fake-flash' } })
    await waitFor(() => genEvents(h, 'job-1').some(event => event.type === 'done'), 'gen done')
    const events = genEvents(h, 'job-1')
    expect(events.filter(event => event.type === 'delta').map(event => (event as { text: string }).text).join('')).toBe('Hello world')
    expect(events.at(-1)).toEqual({
      jobId: 'job-1',
      type: 'done',
      text: 'Hello world',
      usage: { inputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: 0, outputTokens: 5, totalTokens: null },
      model: { provider: 'fake', model: 'fake-flash', name: 'Fake Flash' },
    })
    expect(h.llm.requests[0]).toMatchObject({ provider: 'fake', model: 'fake-flash', system: 'sys', maxTokens: 16_000, purpose: 'daybook-review' })
  })

  it('gen.cancel：中止这条连接上的任务（模型请求的 signal 中止），之后不再推事件', async () => {
    const h = await setup()
    h.start()
    await connected(h)
    let requestSignal: AbortSignal | undefined
    h.llm.stream = ((request: { signal?: AbortSignal }) => {
      const signal = request.signal
      requestSignal = signal
      return (async function* () {
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => {
            resolve()
          }, { once: true })
        })
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
      })()
    }) as never
    const peer = h.connection().peer
    await peer?.request('gen.start', { jobId: 'job-cancel', purpose: 'daybook-review', system: 's', user: 'u' })
    await waitFor(() => requestSignal !== undefined, 'stream started')
    expect(await peer?.request('gen.cancel', { jobId: 'job-cancel' })).toEqual({})
    await waitFor(() => requestSignal?.aborted === true, 'request aborted')
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(genEvents(h, 'job-cancel')).toEqual([])
  })

  it('gen.start：模型失败时推 error（错误码归类，不带模型的原文）', async () => {
    const h = await setup()
    h.start()
    await connected(h)
    h.llm.chunks = [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'slow down' } } }]
    await h.connection().peer?.request('gen.start', { jobId: 'job-2', purpose: 'daybook-plan', system: 's', user: 'u' })
    await waitFor(() => genEvents(h, 'job-2').length > 0, 'gen error')
    expect(genEvents(h, 'job-2')).toEqual([{ jobId: 'job-2', type: 'error', error: { code: 'daybook/llm/rate-limit' } }])
  })

  it('gen.start：没有模型服务时以 daybook/llm/no-model 拒绝', async () => {
    const h = await setup({ noModel: true })
    h.start()
    await connected(h)
    const error = await h.connection().peer?.request('gen.start', { jobId: 'job-3', purpose: 'daybook-review', system: 's', user: 'u' })
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({ info: { code: 'daybook/llm/no-model' } })
    expect((await h.status()).model).toEqual({ available: false, name: null })
  })

  it('dsh.open：没有插件提供 webserver/entry-url 入口时 open 为 null', async () => {
    const h = await setup({ noEntryUrl: true })
    h.start()
    await connected(h)
    const peer = h.connection().peer
    expect(await peer?.request('dsh.open', { target: 'plugin-page' })).toEqual({ open: null, navigated: false })
  })

  it('dsh.open：插件页、会话变成导航请求；dsh web 没有页面在线时回带口令的地址', async () => {
    const h = await setup()
    h.start()
    await connected(h)
    const peer = h.connection().peer
    expect(await peer?.request('dsh.open', { target: 'plugin-page' })).toEqual({ open: 'http://127.0.0.1:5173/?token=secret-web-token', navigated: false })
    expect((await h.status()).navigate).toMatchObject({ target: { kind: 'plugin-page' } })
    await h.post('/api/dsh-daybook/client-state', { clientId: 'page-1', locale: 'en', visible: true })
    expect(await peer?.request('dsh.open', { target: 'session', sessionId: 'session-77' })).toEqual({ open: null, navigated: true })
    const page = (await h.get('/api/dsh-daybook/status?clientId=page-1')).body
    expect(page.navigate).toMatchObject({ target: { kind: 'session', sessionId: 'session-77' } })
    const error = await peer?.request('dsh.open', { target: 'session' }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ info: { code: 'daybook/invalid-params' } })
  })
})

describe('配置页的路由', () => {
  it('保存配置写进 dsh 设置的 daybook 条目；不合法的不写', async () => {
    const h = await setup()
    h.start()
    await connected(h)
    expect(await h.post('/api/dsh-daybook/config', { patch: { materialBudget: 50_000 } })).toMatchObject({ status: 200, body: { ok: true } })
    expect(await h.post('/api/dsh-daybook/config', { patch: { materialBudget: 1 } })).toMatchObject({ status: 400 })
    expect(h.settings.updates).toEqual([{ ns: 'daybook', patch: { materialBudget: 50_000 } }])
    h.settings.failUpdate = new Error('conflict')
    expect(await h.post('/api/dsh-daybook/config', { patch: { runtimeSource: 'mirror' } })).toMatchObject({
      status: 409,
      body: { ok: false, error: { code: 'daybook/settings/unavailable', detail: 'Error' } },
    })
  })

  it('「查看范围」请小程序打开这条对话记录；会话芯片的范围摘要来自小程序', async () => {
    const h = await setup()
    h.start()
    await connected(h)
    expect(await h.post('/api/dsh-daybook/companion', { action: 'open-conversation', conversationId: CONVERSATION_ID }))
      .toMatchObject({ status: 200, body: { ok: true } })
    expect(h.app.calls('ui.show')).toEqual([{ target: 'main', page: { name: 'conversation', id: CONVERSATION_ID } }])
    expect(await h.get('/api/dsh-daybook/session-scope?sessionId=session-1')).toMatchObject({ status: 200, body: { attached: false } })
    expect(h.app.calls('scope.summary')).toEqual([{ sessionId: 'session-1', sessionChain: ['session-1'] }])
    expect(isIdOf('conversation', CONVERSATION_ID)).toBe(true)
  })
})

describe('端到端路由（DSH_DAYBOOK_E2E=1）', () => {
  it('只在 Host 进程设置了开关时注册；能看计数、用假会话 ID 调工具、把命令转给小程序', async () => {
    process.env.DSH_DAYBOOK_E2E = '1'
    const h = await setup()
    h.start()
    await connected(h)
    expect(h.routes.has('/api/dsh-daybook/e2e')).toBe(true)
    const counters = await h.post('/api/dsh-daybook/e2e', { command: { action: 'host.counters' } })
    expect(counters).toMatchObject({ status: 200, body: { ok: true, data: { coachStart: 0, genStart: 0 } } })
    const toolCalls: unknown[] = []
    h.connection().peer?.handle('tool.materials', (params) => {
      toolCalls.push(params)
      return { attached: false, items: [], nextCursor: '', note: 'no scope' }
    })
    const materials = await h.post('/api/dsh-daybook/e2e', {
      command: { action: 'host.tool', params: { name: 'daybook_materials', sessionId: 'session-not-bound' } },
    })
    expect(materials.body).toEqual({ ok: true, data: { value: { attached: false, items: [], nextCursor: '', note: 'no scope' } } })
    expect(toolCalls).toMatchObject([{ sessionId: 'session-not-bound', sessionChain: ['session-not-bound'] }])
    // 小程序这边没有 e2e.run（MockApp 不注册它）：转过去的命令以方法不存在失败，说明确实转给了小程序。
    const forwarded = await h.post('/api/dsh-daybook/e2e', { command: { action: 'call', params: { method: 'projects.list' } } })
    expect(forwarded.status).toBe(500)
    const status = await h.post('/api/dsh-daybook/e2e', { command: { action: 'host.status' } })
    expect(status.body).toMatchObject({ ok: true, data: { status: { companion: { state: 'connected' } }, counters: { genStart: 0 } } })
  })
})

describe('卸载', () => {
  it('插件卸载：中止生成、发 host.bye { plugin-unloaded } 再断开，不结束小程序', async () => {
    const h = await setup()
    const fiber = h.start()
    await connected(h)
    // 一个等到被中止才结束的生成任务：卸载时要被静默中止（abortAll），不再往连接上推事件。
    let requestSignal: AbortSignal | undefined
    h.llm.stream = ((request: { signal?: AbortSignal }) => {
      const signal = request.signal
      requestSignal = signal
      return (async function* () {
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => {
            resolve()
          }, { once: true })
        })
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
      })()
    }) as never
    await h.connection().peer?.request('gen.start', { jobId: 'job-hang', purpose: 'daybook-review', system: 's', user: 'u' })
    await waitFor(() => requestSignal !== undefined, 'stream started')
    await fiber.dispose()
    expect(requestSignal?.aborted).toBe(true)
    await waitFor(() => h.app.calls('host.bye').length > 0, 'host.bye')
    expect(h.app.calls('host.bye')).toEqual([{ reason: 'plugin-unloaded' }])
    expect(h.app.calls('app.quit')).toEqual([])
    expect(h.app.running).toBe(true)
    await waitFor(() => h.app.authenticated().length === 0, 'connection closed')
    expect(genEvents(h, 'job-hang')).toEqual([])
    expect([...FakeTools.registered.keys()]).toEqual([])
    expect(FakeSkills.providers).toEqual([])
    expect(h.routes.size).toBe(0)
    expect(h.settings.configured[0]?.disposed).toBe(true)
  })

  it('dsh 退出（整棵插件树一起卸载）时 host.bye 的原因是 shutdown', async () => {
    const h = await setup()
    const parent = h.ctx.plugin((child) => {
      h.start({}, child)
    })
    await connected(h)
    await parent.dispose()
    await waitFor(() => h.app.calls('host.bye').length > 0, 'host.bye')
    expect(h.app.calls('host.bye')).toEqual([{ reason: 'shutdown' }])
    expect(h.app.running).toBe(true)
  })

  it('host.log 记下启动、连接和离开，0600', async () => {
    const h = await setup()
    const fiber = h.start()
    await connected(h)
    await fiber.dispose()
    const log = await h.hostLog()
    expect(log).toMatch(/ INFO daybook host started/)
    expect(log).toMatch(/ INFO companion connected/)
    expect(log).toMatch(/ INFO daybook host stopped \(plugin-unloaded\)/)
  })
})
