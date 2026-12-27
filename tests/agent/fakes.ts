// tests/agent 用的 dsh 替身：真实的 cordis Context 上放假的 sessionController、agents、agentPresets、tools、systemPrompt 等服务。
// 行为照 dsh 0.3.0-rc.1 的实测（Dev-Docs/V0.1.9/reference/dsh-trial-2.md），真实 dsh 上的端到端另做。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { applyAgent, type AgentHost } from '../../src/agent/index.ts'
import type { LoadMcpClient } from '../../src/agent/sessions.ts'
import type { ModelLookup } from '../../src/llm/types.ts'
import type { AppConnection } from '../../src/link.ts'
import type { AgentEvent, AgentSendParams } from '../../src/shared/protocol.ts'
import { modelLookup } from '../llm/models.ts'
import { recordingLogger } from '../tools/fakes.ts'

/** 手动喂的异步序列。 */
class Feed implements AsyncIterableIterator<unknown> {
  readonly #items: unknown[] = []
  readonly #waiting: Array<(result: IteratorResult<unknown>) => void> = []
  #closed = false

  push(item: unknown): void {
    const waiter = this.#waiting.shift()
    if (waiter === undefined) this.#items.push(item)
    else waiter({ done: false, value: item })
  }

  next(): Promise<IteratorResult<unknown>> {
    if (this.#items.length > 0) return Promise.resolve({ done: false, value: this.#items.shift() })
    if (this.#closed) return Promise.resolve({ done: true, value: undefined })
    return new Promise((resolve) => {
      this.#waiting.push(resolve)
    })
  }

  return(): Promise<IteratorResult<unknown>> {
    this.#closed = true
    for (const waiter of this.#waiting.splice(0)) waiter({ done: true, value: undefined })
    return Promise.resolve({ done: true, value: undefined })
  }

  [Symbol.asyncIterator](): this {
    return this
  }
}

export interface FakeSection { name: string; text: () => string }

export class FakeAgent {
  readonly tools: string[] = []
  readonly sections: FakeSection[] = []
  readonly selections: unknown[] = []
  restrictions = 0
  cancels = 0
  turn = 0
  title = ''
  readonly id: string
  readonly ctx: Context
  readonly session: { header: { cwd: string }; events: unknown[]; readEvents: () => Promise<unknown[]> }
  readonly model = {
    select: (selection: unknown): void => {
      this.selections.push(selection)
    },
  }

  constructor(id: string, ctx: Context, cwd: string, events: unknown[]) {
    this.id = id
    this.ctx = ctx
    this.session = { header: { cwd }, events, readEvents: () => Promise.resolve(events) }
  }

  cancel(): void {
    this.cancels += 1
  }

  prompt(): string | undefined {
    return this.sections.at(-1)?.text()
  }
}

export interface FakeDsh {
  ctx: Context
  dir: string
  agents: Map<string, FakeAgent>
  /** 从小程序的话开始，按顺序记下 dsh 收到了什么。 */
  log: string[]
  prompts: Array<{ requestId: string; sessionId: string; text: string }>
  mounts: Array<{ url: string; authorization: string; agent: string }>
  archived: Set<string>
  /** 正被同一个 DSH_HOME 里的另一个 dsh 占着写的会话：恢复不了。 */
  held: Set<string>
  /** 打不开、以 gateway/internal 拒绝的会话 → dsh 给的说明。 */
  refused: Map<string, string>
  /** 设了就让 composedPreset 抛异常：以后的 dsh 改了接口。 */
  presetsBroken: boolean
  exclusions: Array<(request: { sessionId: string }) => boolean>
  feeds: Map<string, Feed>
  presets: Array<{ id: string; broken?: string }>
  presetOf: Map<string, string>
  defaultModel: { provider: string; model: string; reasoningEffort?: string }
  efforts: string[]
  /** 清单跟踪器的替身。默认什么都没读到。 */
  models: ModelLookup
  /** 设了就让 MCP 挂不上。 */
  mcpError: Error | null
  /** 设了就让 MCP 挂着不返回，直到它完成。 */
  mcpGate: Promise<void> | null
  loadMcpClient: LoadMcpClient
  /** 恢复一个会话（dsh 重启后）：触发 agent/created。 */
  open: (id: string, events?: unknown[], source?: 'startup' | 'resume', preset?: string) => Promise<FakeAgent>
  close: () => Promise<void>
}

export const PREVIEW = 'mcp__daybook__daybook_preview'

export async function fakeDsh(): Promise<FakeDsh> {
  const ctx = new Context()
  const dir = mkdtempSync(join(tmpdir(), 'dba-'))
  /** 会话 ID → 日志：dsh 重启后还在。 */
  const stored = new Map<string, unknown[]>()
  let count = 0
  const dsh: FakeDsh = {
    ctx,
    dir,
    agents: new Map(),
    log: [],
    prompts: [],
    mounts: [],
    archived: new Set(),
    held: new Set(),
    refused: new Map(),
    presetsBroken: false,
    exclusions: [],
    feeds: new Map(),
    presets: [{ id: 'standard' }, { id: 'daybook' }],
    presetOf: new Map(),
    defaultModel: { provider: 'fake', model: 'fake-flash' },
    efforts: ['off', 'low', 'high'],
    models: modelLookup(null),
    mcpError: null,
    mcpGate: null,
    loadMcpClient: () => Promise.resolve(client as never),
    open: async (id, events = stored.get(id) ?? [], source = 'resume', preset = 'daybook') => {
      stored.set(id, events)
      let child = ctx
      await ctx.plugin((inner: Context) => {
        child = inner
      })
      const agent = new FakeAgent(id, child, join(dir, 'agent'), events)
      dsh.agents.set(id, agent)
      dsh.presetOf.set(id, preset)
      await ctx.serial('agent/created' as never, { agent, source } as never)
      return agent
    },
    close: async () => {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
  const agentOf = (inner: Context): FakeAgent | undefined => [...dsh.agents.values()].find((agent) => {
    for (let fiber = inner.fiber; ; fiber = fiber.parent.fiber) {
      if (fiber.uid === agent.ctx.fiber.uid) return true
      if (fiber.uid === fiber.parent.fiber.uid) return false
    }
  })
  const scopeOf = (inner: Context): FakeAgent => {
    const agent = agentOf(inner)
    if (agent === undefined) throw new Error('not in an agent scope')
    return agent
  }
  const client = {
    name: 'fake-mcp-client',
    apply: async (inner: Context, config: { url: string; headers: Record<string, string> }) => {
      const agent = scopeOf(inner)
      dsh.log.push('mount')
      dsh.mounts.push({ url: config.url, authorization: config.headers.Authorization ?? '', agent: agent.id })
      if (dsh.mcpGate !== null) await dsh.mcpGate
      if (dsh.mcpError !== null) throw dsh.mcpError
      inner.effect(() => {
        agent.tools.push(PREVIEW)
        return () => {
          agent.tools.splice(agent.tools.indexOf(PREVIEW), 1)
        }
      })
    },
  }
  /** 登记挂在调用方的 fiber 上，和真的服务一样：this.ctx 是 cordis 追踪到的调用方。 */
  class Tools extends Service {
    constructor(inner: Context) {
      super(inner, 'tools')
    }

    getAll(agent: FakeAgent): Array<{ name: string }> {
      return [...agent.tools, ...agent.restrictions > 0 ? [] : ['bash']].map(name => ({ name }))
    }

    restrict(filter: { allow: string[] }): unknown {
      const agent = scopeOf(this.ctx)
      if (filter.allow.length > 0) throw new Error('only an empty allow list is expected')
      return this.ctx.effect(() => {
        agent.restrictions += 1
        return () => {
          agent.restrictions -= 1
        }
      })
    }
  }
  class SystemPrompt extends Service {
    constructor(inner: Context) {
      super(inner, 'systemPrompt')
    }

    suppressRuntimeContext(): void {}

    section(section: FakeSection): unknown {
      const agent = scopeOf(this.ctx)
      return this.ctx.effect(() => {
        agent.sections.push(section)
        return () => {
          agent.sections.splice(agent.sections.indexOf(section), 1)
        }
      })
    }
  }
  await ctx.plugin(Tools)
  await ctx.plugin(SystemPrompt)
  ctx.provide('agents', { get: (id: string) => dsh.agents.get(id), list: () => [...dsh.agents.values()] })
  ctx.provide('agentPresets', {
    composedPreset: (inner: Context) => {
      if (dsh.presetsBroken) throw new TypeError('composedPreset changed')
      return dsh.presetOf.get(agentOf(inner)?.id ?? '')
    },
    presetForSession: (session: unknown) => dsh.presetOf.get([...dsh.agents.values()].find(agent => agent.session === session)?.id ?? '') ?? null,
    list: () => Promise.resolve(dsh.presets),
  })
  ctx.provide('sessions', { get: (id: string) => dsh.agents.get(id)?.session })
  ctx.provide('sessionLogDeepSeek', {
    registerExclusion: (exclude: (request: { sessionId: string }) => boolean) => {
      dsh.exclusions.push(exclude)
      return () => Promise.resolve()
    },
  })
  ctx.provide('workspaceRegistry', {
    create: (path: string, title: string) => {
      dsh.log.push(`workspace ${title} ${path === join(dir, 'agent') ? 'agent' : path}`)
      return Promise.resolve({ id: 'ws-1' })
    },
    unarchiveSession: (id: string) => {
      dsh.archived.delete(id)
      return Promise.resolve()
    },
  })
  ctx.provide('sessionController', {
    create: async (request: { workspaceId: string; agentPreset: string }) => {
      dsh.log.push(`create ${request.workspaceId} ${request.agentPreset}`)
      const id = `session-${++count}`
      await dsh.open(id, [], 'startup', request.agentPreset)
      return { sessionId: id }
    },
    rename: ({ sessionId, title }: { sessionId: string; title: string }) => {
      dsh.log.push('rename')
      const agent = dsh.agents.get(sessionId)
      if (agent !== undefined) agent.title = title
      return Promise.resolve({})
    },
    resolveAgent: async (id: string) => {
      const live = dsh.agents.get(id)
      if (live !== undefined) return { agent: live }
      const refusal = dsh.refused.get(id)
      if (refusal !== undefined) return { error: Object.assign(new Error(refusal), { code: 'gateway/internal' }) }
      if (dsh.held.has(id)) return { error: Object.assign(new Error('x'), { code: 'session/writer-held' }) }
      if (!stored.has(id)) return { error: Object.assign(new Error('x'), { code: 'session/not-found' }) }
      return { agent: await dsh.open(id) }
    },
    follow: ({ address }: { address: { sessionId: string } }) => {
      dsh.log.push('follow')
      const feed = new Feed()
      feed.push({ type: 'snapshot' })
      dsh.feeds.set(address.sessionId, feed)
      return feed
    },
    prompt: ({ requestId, sessionId, content }: { requestId: string; sessionId: string; content: Array<{ text: string }> }) => {
      const agent = dsh.agents.get(sessionId)
      if (agent === undefined) return Promise.reject(new Error('no agent'))
      dsh.log.push('prompt')
      dsh.prompts.push({ requestId, sessionId, text: content[0]?.text ?? '' })
      agent.turn += 1
      ctx.emit('agent/inbox/claimed' as never, { agent, message: { source: { kind: 'user', rpcId: requestId } }, turn: agent.turn } as never)
      return Promise.resolve({ accepted: true })
    },
  })
  return dsh
}

export function fakeAppConnection(id = 1) {
  const controller = new AbortController()
  const events: AgentEvent[] = []
  const connection: AppConnection = {
    id,
    signal: controller.signal,
    app: { appVersion: '0.1.9', appBuild: 'test', instanceId: 'i', pid: null },
    request: () => Promise.reject(new Error('not used')),
    notify: (method, params) => {
      if (method === 'agent.event') events.push(params as AgentEvent)
    },
  }
  return {
    connection,
    events,
    close: () => {
      controller.abort()
    },
  }
}

export function start(dsh: FakeDsh) {
  const log = recordingLogger()
  let host: AgentHost | null = null
  const fiber = dsh.ctx.plugin((child: Context) => {
    host = applyAgent(child, {
      daybookHome: dsh.dir,
      coachDir: join(dsh.dir, 'coach'),
      getLlm: () => ({
        stream: () => {
          throw new Error('not used')
        },
        resolveModelInfo: () => Promise.resolve({ name: 'Fake Flash', reasoning: { efforts: dsh.efforts.map(id => ({ id, name: id })) } }),
      }),
      getDefaultModel: () => ({ currentSelection: () => dsh.defaultModel }),
      models: { get: () => dsh.models.get(), reasoning: ref => dsh.models.reasoning(ref) },
      modelAvailable: () => true,
      logger: log.logger,
      loadMcpClient: dsh.loadMcpClient,
    })
  })
  return { fiber, log, host: () => host as unknown as AgentHost }
}

export const TALK = `tlk_${'a'.repeat(32)}`
/** 当天的对话：几段共用。 */
export const CHAT = `tlk_${'c'.repeat(32)}`

export function sendParams(patch: Partial<AgentSendParams> = {}): AgentSendParams {
  const round = patch.round ?? 1
  return {
    talkId: TALK,
    // 用例换了段多半是要另一个对话；同一个对话里的几段自己写明 chatId
    chatId: patch.talkId ?? CHAT,
    round,
    requestId: `req-${round}`,
    title: '写周报',
    system: 'SECRET-SYSTEM',
    text: 'SECRET-TEXT',
    clientTimeZone: 'Asia/Shanghai',
    reasoning: 'off',
    mcp: { url: `http://127.0.0.1:41234/mcp/dsh/${TALK}`, token: 'SECRETTOKEN'.repeat(4) },
    ...patch,
  }
}
