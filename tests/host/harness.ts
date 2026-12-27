// tests/host/*.spec.ts 共用的测试台（testing-plan 第 2 节「Host 插件：真实 cordis Context + 模拟小程序服务端 + 模拟
// llm / sessionController / skills / tools」）。做法照 dsh-promptx 的 tests/host/harness.ts：真实的 cordis Context 加载 src/index.ts。
//
// - 小程序是 tests/fixtures/mock-app.ts 的 MockApp（说真实的协议：发现文件、口令、socket、双向认证），pid 用测试进程自己的，
//   Host 的进程表就认它活着。它先启动、插件后加载：Host 加载后先读发现文件试连，连上就不会去下载运行时、启动 Electron；
// - 全局 fetch 换成一律失败的替身：万一试连没成、走到「需要启动」，下载运行时也只会失败，测试不会真的上网；
// - dsh 的服务都是替身：tools（tests/tools/fakes.ts 的 FakeTools）、skills、settings、connection（记下注册的路由）、
//   llm、agentDefaultModel、sessionController、webApp、dshHomePath、profileContext。

import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { format } from 'node:util'
import { Context, Service, type Fiber } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { vi } from 'vitest'
import * as Daybook from '../../src/index.ts'
import type { PanelStatus } from '../../src/shared/panel.ts'
import type { ErrorInfo } from '../../src/shared/errors.ts'
import { MockApp, type MockAppOptions, type MockConnection } from '../fixtures/mock-app.ts'
import { FakeTools } from '../tools/fakes.ts'

// ───────────────────────────── dsh 服务的替身 ─────────────────────────────

/** skills 服务替身（同 tests/coach/skill.spec.ts）：把提供方挂在调用方的 fiber 上，记下注册了几次。 */
export interface FakeSkillProvider {
  name: string
  list: (options: object) => Promise<unknown[]>
  get: (candidate: unknown, options: object) => Promise<unknown>
}

export class FakeSkills extends Service {
  static providers: FakeSkillProvider[] = []
  static registerCalls = 0

  constructor(ctx: Context) {
    super(ctx, 'skills')
  }

  registerProvider(create: (control: { signal: AbortSignal; invalidate: () => void }) => FakeSkillProvider): () => Promise<void> {
    FakeSkills.registerCalls += 1
    const lifecycle = new AbortController()
    const provider = create({ signal: lifecycle.signal, invalidate: () => undefined })
    return this.ctx.effect(() => {
      FakeSkills.providers.push(provider)
      return () => {
        FakeSkills.providers = FakeSkills.providers.filter(item => item !== provider)
        lifecycle.abort()
      }
    }, 'fake skills.registerProvider()')
  }

  static reset(): void {
    FakeSkills.providers = []
    FakeSkills.registerCalls = 0
  }
}

/** webServer 服务替身：只用来当 webserver/entry-url 事件的 thisArg（真实的事件以 ctx.webServer 为主体触发）。 */
export class FakeWebServer extends Service {
  constructor(ctx: Context) {
    super(ctx, 'webServer')
  }
}

/** tools 服务替身加上 ToolsService.get（端到端命令按名字找已注册的工具）。 */
export class FakeToolsWithLookup extends FakeTools {
  get(name: string): ToolDefinition | undefined {
    return FakeTools.registered.get(name)
  }
}

/** settings 服务替身（dsh-settings 的 SettingsForms：configure、describe、update）。 */
export class FakeSettings {
  readonly configured: Array<{ presentation: { auto?: boolean }; owner: unknown; disposed: boolean }> = []
  readonly updates: Array<{ ns: string; patch: unknown }> = []
  readonly describeOptions: unknown[] = []
  preferences: { locale?: string; theme?: string } = {}
  failUpdate: Error | null = null

  configure(presentation: { auto?: boolean }, owner?: unknown): () => void {
    const record = { presentation, owner, disposed: false }
    this.configured.push(record)
    return () => {
      record.disposed = true
    }
  }

  describe(options?: { redactSecrets?: boolean }): Array<{ ns: string; value: unknown }> {
    this.describeOptions.push(options)
    return [
      { ns: 'locale', value: { preference: this.preferences.locale } },
      { ns: 'ui-theme', value: { preference: this.preferences.theme ?? 'system' } },
      { ns: 'llm-deepseek', value: { apiKey: '[redacted]' } },
    ]
  }

  async update(ns: string, patch: unknown): Promise<void> {
    if (this.failUpdate !== null) throw this.failUpdate
    this.updates.push({ ns, patch })
  }
}

export interface FakeRoute {
  path: string
  methods: readonly string[]
  fetch: (request: Request) => Promise<Response>
}

/** sessionController 替身：记下调用顺序；prompt、create 可以设成失败。 */
export class FakeSessionController {
  readonly events: string[]
  readonly creates: unknown[] = []
  readonly prompts: unknown[] = []
  failCreate: Error | null = null
  failPrompt: Error | null = null

  constructor(events: string[]) {
    this.events = events
  }

  async create(request: { cwd?: string; sessionId?: string }): Promise<unknown> {
    this.events.push('create')
    this.creates.push(request)
    if (this.failCreate !== null) throw this.failCreate
    return { sessionId: request.sessionId ?? 'session-coach-1' }
  }

  async prompt(request: unknown, _signal: AbortSignal): Promise<unknown> {
    this.events.push('prompt')
    this.prompts.push(request)
    if (this.failPrompt !== null) throw this.failPrompt
    return {}
  }
}

/** llm 替身：按 chunks 的设定吐块；resolveModelInfo 给显示名和档位；providers 是各家的模型。 */
export class FakeLlm {
  providers: Record<string, string[]> = { fake: ['fake-flash'] }
  readonly requests: Array<Record<string, unknown>> = []
  chunks: unknown[] = [
    { type: 'text-delta', index: 0, text: 'Hello ' },
    { type: 'reasoning-delta', index: 0, text: 'thinking' },
    { type: 'text-delta', index: 0, text: 'world' },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]

  stream(request: Record<string, unknown>): AsyncIterable<unknown> {
    this.requests.push(request)
    const chunks = this.chunks
    return (async function* () {
      for (const chunk of chunks) yield chunk
    })()
  }

  async resolveModelInfo(_provider: string, model: string): Promise<unknown> {
    return model === 'kimi-k3' ? { name: 'Kimi K3', reasoning: { efforts: ['low', 'high', 'max'].map(id => ({ id, name: id })) } } : { name: 'Fake Flash' }
  }

  listProviders(): unknown {
    return Object.keys(this.providers).map(id => ({ id, name: `${id} inc` }))
  }

  async listModels(provider: string): Promise<unknown> {
    return (this.providers[provider] ?? []).map(id => ({ id, name: id === 'kimi-k3' ? 'Kimi K3' : 'Fake Flash' }))
  }
}

// ───────────────────────────── 测试台 ─────────────────────────────

export interface Reply {
  status: number
  body: { ok?: boolean; error?: ErrorInfo; [key: string]: unknown }
}

export interface Harness {
  dshHome: string
  home: string
  ctx: Context
  app: MockApp
  routes: Map<string, FakeRoute>
  settings: FakeSettings
  sessions: FakeSessionController
  llm: FakeLlm
  /** dsh 的默认模型；改了要自己发 settings/document-updated。 */
  defaultModel: { provider: string; model: string }
  /** 按顺序记下 create、bind、prompt（coach.start 的顺序）。 */
  events: string[]
  /** 运行时下载请求过的地址（全局 fetch 的替身一律失败，只记地址）。 */
  fetched: string[]
  /** 全部日志（cordis exporter 收到的每一条，按 printf 展开），检查哨兵用。 */
  logText: () => string
  /** host.log 的内容（还没有时为空串）。 */
  hostLog: () => Promise<string>
  start: (config?: Record<string, unknown>, parent?: Context) => Fiber
  call: (path: string, init?: RequestInit) => Promise<Reply>
  get: (path: string) => Promise<Reply>
  post: (path: string, body: unknown) => Promise<Reply>
  status: () => Promise<PanelStatus>
  /** 当前（最近认证的）连接。 */
  connection: () => MockConnection
}

const roots: string[] = []
const contexts: Context[] = []
const apps: MockApp[] = []

/** 在 afterEach 里调用：卸载所有 Context、关掉模拟小程序、恢复 fetch、删掉临时目录。 */
export async function cleanupHarnesses(): Promise<void> {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const app of apps.splice(0)) await app.close()
  vi.unstubAllGlobals()
  FakeTools.reset()
  FakeSkills.reset()
  // 卸载后仍在收尾的后台任务（安装副本）可能还在写文件：删除时遇到 ENOTEMPTY 重试几次（同 tests/companion/launcher.spec.ts）。
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })))
}

export interface SetupOptions {
  app?: Partial<MockAppOptions>
  /** 不放 llm 和 agentDefaultModel（「没有模型」）。 */
  noModel?: boolean
  /** 没有插件往 webserver/entry-url 追加入口（「拿不到 dsh 网页地址」）。 */
  noEntryUrl?: boolean
}

export async function setup(options: SetupOptions = {}): Promise<Harness> {
  // 前缀短一点：socket 路径太长时小程序要退到 tmpdir 下另建目录。
  const root = await mkdtemp(join(tmpdir(), 'dbh-'))
  roots.push(root)
  const dshHome = join(root, 'dsh')
  const home = join(dshHome, 'daybook')
  await mkdir(join(home, 'run'), { recursive: true, mode: 0o700 })
  const fetched: string[] = []
  vi.stubGlobal('fetch', (input: unknown) => {
    fetched.push(input instanceof Request ? input.url : String(input))
    return Promise.reject(new Error('network disabled in tests'))
  })
  const app = await MockApp.start({ home, pid: process.pid, heartbeatMs: 1_000, ...options.app })
  apps.push(app)

  const ctx = new Context()
  contexts.push(ctx)
  const lines: string[] = []
  ctx.logger.exporter({
    levels: { default: 3 },
    export: (message) => {
      lines.push(`${message.type} ${message.name} ${JSON.stringify(message.args)} ${format(...(message.args as [unknown, ...unknown[]]))}`)
    },
  })
  ctx.provide('dshHomePath', (...parts: string[]) => join(dshHome, ...parts))
  ctx.provide('profileContext', { name: 'host-test' })
  await ctx.plugin(FakeToolsWithLookup)
  await ctx.plugin(FakeSkills)
  const settings = new FakeSettings()
  ctx.provide('settings', settings)
  const routes = new Map<string, FakeRoute>()
  ctx.provide('connection', {
    fetch: {
      register(route: FakeRoute) {
        routes.set(route.path, route)
        return () => {
          if (routes.get(route.path) === route) routes.delete(route.path)
          return Promise.resolve()
        }
      },
    },
  })
  await ctx.plugin(FakeWebServer)
  // 照 dsh-host-authentication-token：认证插件监听 webserver/entry-url，追加带口令且标了 open 的入口。
  if (options.noEntryUrl !== true) {
    // 事件类型由 src/host.ts 的 declare module 补上。
    ctx.on('webserver/entry-url', (baseUrl, entries) => {
      entries.push({ label: 'dsh web', url: `${baseUrl}?token=secret-web-token`, open: true })
    })
  }
  ctx.provide('webApp', { getAdvertisedUrl: () => 'http://127.0.0.1:5173/' })
  const events: string[] = []
  const sessions = new FakeSessionController(events)
  ctx.provide('sessionController', sessions)
  const llm = new FakeLlm()
  const defaultModel = { provider: 'fake', model: 'fake-flash' }
  if (options.noModel !== true) {
    ctx.provide('llm', llm)
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ ...defaultModel }) })
  }

  const call = async (path: string, init?: RequestInit): Promise<Reply> => {
    const route = routes.get(path.split('?', 1)[0] ?? path)
    if (route === undefined) throw new Error(`no route ${path}`)
    const response = await route.fetch(new Request(`http://dsh.test${path}`, init))
    return { status: response.status, body: (await response.json()) as Reply['body'] }
  }
  return {
    dshHome,
    home,
    ctx,
    app,
    routes,
    settings,
    sessions,
    llm,
    defaultModel,
    events,
    fetched,
    logText: () => lines.join('\n'),
    hostLog: async () => {
      try {
        return await readFile(join(home, 'logs', 'host.log'), 'utf8')
      } catch {
        return ''
      }
    },
    start: (config = {}, parent = ctx) => parent.plugin(Daybook, config),
    call,
    get: path => call(path),
    post: (path, body) => call(path, { method: 'POST', body: JSON.stringify(body) }),
    status: async () => (await call('/api/dsh-daybook/status')).body as unknown as PanelStatus,
    connection: () => {
      const connection = app.authenticated().at(-1)
      if (connection === undefined) throw new Error('no authenticated connection')
      return connection
    },
  }
}

/** 条件里的异常（例如路由还没注册）按「还没满足」处理。 */
export async function waitFor(condition: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let ok = false
    try {
      ok = await condition()
    } catch {
      ok = false
    }
    if (ok) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** 等 Host 连上模拟小程序（配置页状态为 connected）。 */
export async function connected(h: Harness): Promise<void> {
  await waitFor(async () => (await h.status()).companion.state === 'connected', 'companion connected')
}

/**
 * 照 cordis-plugin-loader 的 _commitVolatile 模拟一次 volatile 配置更新：把新值写进插件拿到的引用里，
 * 再只对这个插件的 fiber 派发 loader/volatile-update（loader 不在本仓库的依赖里，所以在这里重做它的两步）。
 * 写入用的是 cosmokit 的全局符号 Symbol.for('cosmokit.volatile.write')（它的 updateVolatile 就是调用这个函数）。
 */
export function volatileUpdate(returned: Fiber, patch: Record<string, unknown>): void {
  // loader 用的是 entry.fiber.ctx.fiber（插件上下文自己的 fiber），不是 ctx.plugin() 交回来的那个对象；
  // 监听者的 owner.fiber 也是前者，按后者过滤就一个也收不到。
  const fiber = returned.ctx.fiber
  const refs = fiber.effectiveConfig as Record<string, Record<symbol, ((value: unknown) => void) | undefined>>
  const write = Symbol.for('cosmokit.volatile.write')
  for (const [key, value] of Object.entries(patch)) {
    const ref = refs[key]
    if (ref?.[write] === undefined) throw new Error(`config field ${key} is not volatile`)
    ref[write](value)
  }
  const self = Object.create(fiber.ctx) as Record<symbol, unknown>
  self[Context.filter] = (owner: Context) => owner.fiber === fiber
  const events = fiber.ctx as unknown as { emit(thisArg: unknown, name: string, ...args: unknown[]): void }
  events.emit(self, 'loader/volatile-update', Object.keys(patch).map(key => [key]))
}
