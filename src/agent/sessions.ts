// daybook 对话用的 dsh 会话：在 Host 里给每个会话装上三样东西（V0.1.9 design-spec 3，照 Dev-Docs/V0.1.9/reference/dsh-lab-2/lab-plugin/agents.js）。
//
// 1. 只留 daybook 自己的工具：restrict({ allow: [] }) 挡掉继承来的全部工具，以后才登记的全局工具也看不见；
//    会话自己作用域里登记的（下面的 MCP）不受它限制。别的插件也会往那里登记（dsh 0.3.0-rc.3 起默认打开的 Computer Use），
//    由预设里 dsh-tool-registry-native 的名单挡（cordis.patch.yml）；挂好之后再核对一遍，还有别的就不往下走。
// 2. 固定的系统提示词：小程序每句话都带全文，内容没变就逐字不变。dsh 不替换旧的，每变一次就把整段新的追加进历史。
// 3. 这个会话自己的一条 MCP 连接，指向小程序给内置 Agent 单开的监听。地址里带的是对话 ID，agent/created 时还不知道是哪段对话，
//    所以那时只做前两样，MCP 等 agent.send 拿到地址再挂。会话是 agent.send 建的，挂好之前没有人会往里面发话，第一次请求就带着工具。
//
// 为什么放在 Host 里、不放在预设的行里：预设的行要另开一个包入口，两个入口各带一份模块状态；插件停用后旧会话也留着旧的那份（实测）。
//
// 这些都登记在 agent.ctx 上，跟着会话走；插件停用时会话还活着，要自己一个个卸掉（dispose）。重新启用后已经开着的会话
// 不会再触发 agent/created，要自己遍历补上，MCP 照旧等下一次 agent.send。

import type { Context, Fiber } from '@deepseek-ai/cordis'
// 只为类型合并：agent/created、agent/disposed 事件（它的类型声明引用了 dsh-agent）。
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { background, type HostLogger } from '../background.ts'
import { DaybookError } from '../shared/errors.ts'
import {
  errorTag, isRecord, MCP_SERVER_NAME, PRESET_ID, serviceOf, TOOL_PREFIX, type AgentLike, type SessionLike,
} from './dsh.ts'

/** 连小程序的 MCP 最多等这么久。必须设：端口开着却不回话时，不设就没有上限。 */
const MCP_STARTUP_TIMEOUT_MS = 3_000
/** 系统提示词里自己那一段的名字；恢复会话时按它从日志里找上一次的内容，改名会让旧会话多出一份提示词。 */
const PROMPT_SECTION = 'daybook'
/**
 * 用户自己在 dsh 里用 daybook 预设新开了一个会话时给模型的话（从小程序开的会话不会用到它）。这种会话没有 daybook 的工具。
 */
const DIRECT_PROMPT = 'You are the assistant of daybook, a desktop app for schedules, tasks and notes. This conversation was started directly in dsh, so you have no access to the user\'s daybook data and no tools. Tell the user to talk to you from the Today page of the daybook app instead. Reply in the user\'s language.'

/** 动态 import 的 @deepseek-ai/dsh-mcp-client：一个 cordis 插件。 */
export type McpClientModule = typeof import('@deepseek-ai/dsh-mcp-client')
export type LoadMcpClient = () => Promise<McpClientModule>

export interface McpEndpoint {
  url: string
  token: string
}

interface LiveSession {
  readonly agent: AgentLike
  /** 限制工具、登记提示词的那几个 fiber。 */
  readonly fibers: Fiber[]
  ready: Promise<void>
  /** 挂、换、卸 MCP 排成一队：同一作用域里不能同时有两个同名的。 */
  queue: Promise<unknown>
  mcp: { key: string; owner: number; fiber: Fiber } | null
}

export interface ChatSessionsOptions {
  ctx: Context
  loadMcpClient: LoadMcpClient
  logger: Pick<HostLogger, 'info' | 'warn'>
}

export class ChatSessions {
  readonly #ctx: Context
  readonly #loadMcpClient: LoadMcpClient
  readonly #logger: Pick<HostLogger, 'info' | 'warn'>
  readonly #live = new Map<string, LiveSession>()
  /** 会话 ID → 小程序最近一次给的系统提示词。只在内存里。 */
  readonly #prompts = new Map<string, string>()
  #disposed = false

  constructor(options: ChatSessionsOptions) {
    this.#ctx = options.ctx
    this.#loadMcpClient = options.loadMcpClient
    this.#logger = options.logger
  }

  /** 登记监听（插件 apply 时调用一次）。 */
  start(): void {
    // dsh 等这个监听结束才放第一句话进来，所以限制和提示词一定赶在第一次请求之前。
    this.#ctx.on('agent/created', async ({ agent, source }) => {
      if (this.#isOurs(agent)) await this.#attach(agent, source === 'startup')
      return undefined
    })
    this.#ctx.on('agent/disposed', ({ agent }) => {
      if (this.#live.get(agent.id)?.agent === agent) this.#live.delete(agent.id)
    })
    this.#ctx.inject(['agents', 'agentPresets'], (child) => {
      for (const agent of serviceOf(child, 'agents')?.list() ?? []) {
        if (this.#isOurs(agent) && !this.#live.has(agent.id)) background(this.#attach(agent, false), this.#logger, 'daybook agent session')
      }
    })
  }

  /** 内存里这个会话的 Agent，限制和提示词都已经装好；不是 daybook 预设的会话返回 null。 */
  async get(sessionId: string): Promise<AgentLike | null> {
    const session = this.#live.get(sessionId)
    if (session === undefined) return null
    await session.ready
    return session.agent
  }

  setPrompt(sessionId: string, text: string): void {
    this.#prompts.set(sessionId, text)
  }

  /**
   * 让这个会话接上小程序的工具，接好才返回；地址和口令没变、工具也还在就什么都不做。owner 是小程序那条连接的序号，
   * 连接断开时按它卸掉。接不上时抛 daybook/agent/tools-failed。
   */
  async mount(sessionId: string, endpoint: McpEndpoint, owner: number): Promise<void> {
    const session = this.#live.get(sessionId)
    if (session === undefined) throw new DaybookError('daybook/agent/tools-failed', 'session')
    await this.#enqueue(session, async () => {
      const key = `${endpoint.url}\n${endpoint.token}`
      if (session.mcp?.key === key && this.#onlyOurTools(session.agent)) {
        session.mcp.owner = owner
        return
      }
      await this.#unmount(session)
      const client = await this.#loadMcpClient().catch((error: unknown) => {
        throw new DaybookError('daybook/agent/unavailable', errorTag(error))
      })
      if (this.#disposed) throw new DaybookError('daybook/channel/closed')
      // mcpResources 单独一个域：不然 dsh 会给这个会话加 list_mcp_resources 等三个工具。
      const fiber = session.agent.ctx.isolate('mcpResources').plugin(client, {
        serverName: MCP_SERVER_NAME,
        transport: 'streamable-http',
        url: endpoint.url,
        headers: { Authorization: `Bearer ${endpoint.token}` },
        startupTimeoutMs: MCP_STARTUP_TIMEOUT_MS,
        // 不设的话接不上也不报错，只是没有工具。
        failOnStartupError: true,
        // 小程序重启后端口和口令都变了，重连没有用，由下一次 agent.send 换。
        reconnect: { enabled: false },
      })
      session.mcp = { key, owner, fiber }
      try {
        await fiber
      } catch (error) {
        await this.#unmount(session)
        throw new DaybookError('daybook/agent/tools-failed', errorTag(error))
      }
      // 限制没生效（混进了别的工具）或者一个工具都没有时不往下走。
      if (!this.#onlyOurTools(session.agent)) {
        await this.#unmount(session)
        throw new DaybookError('daybook/agent/tools-failed', 'tools')
      }
    })
  }

  /** 小程序那条连接断开：它的监听也没了，卸掉工具，免得模型调了只拿到一句英文的连接错误。 */
  unmountOwnedBy(owner: number): void {
    for (const session of this.#live.values()) {
      if (session.mcp?.owner !== owner) continue
      this.#enqueue(session, async () => {
        if (session.mcp?.owner === owner) await this.#unmount(session)
      }).catch((error: unknown) => {
        this.#logger.warn('agent session %s: unmount failed [%s]', session.agent.id, errorTag(error))
      })
    }
  }

  /** 插件卸载：会话还活着，把装上去的都卸掉。 */
  async dispose(): Promise<void> {
    this.#disposed = true
    const sessions = [...this.#live.values()]
    this.#live.clear()
    this.#prompts.clear()
    await Promise.allSettled(sessions.map(async (session) => {
      await session.ready
      await this.#enqueue(session, () => this.#unmount(session))
      await Promise.allSettled(session.fibers.map(fiber => fiber.dispose()))
    }))
  }

  /** 坑：dsh 建每个会话都等 agent/created 的监听，这里抛异常，用户在 dsh 里一个会话都打不开。dsh 改了接口时只当作不是我们的。 */
  #isOurs(agent: AgentLike): boolean {
    try {
      return serviceOf(this.#ctx, 'agentPresets')?.composedPreset(agent.ctx) === PRESET_ID
    } catch (error) {
      this.#logger.warn('agent session preset not readable [%s]', errorTag(error))
      return false
    }
  }

  #attach(agent: AgentLike, blank: boolean): Promise<void> {
    if (this.#disposed) return Promise.resolve()
    const session: LiveSession = { agent, fibers: [], ready: Promise.resolve(), queue: Promise.resolve(), mcp: null }
    this.#live.set(agent.id, session)
    // 装不上只记日志：抛出去会让用户在 dsh 里打不开这个会话；从小程序说话时 mount 会再核对一遍工具。
    session.ready = this.#equip(session, blank).catch((error: unknown) => {
      this.#logger.warn('agent session %s: setup failed [%s]', agent.id, errorTag(error))
    })
    return session.ready
  }

  async #equip(session: LiveSession, blank: boolean): Promise<void> {
    const { agent, fibers } = session
    const restricted = agent.ctx.inject(['tools'], (child) => {
      serviceOf(child, 'tools')?.restrict({ allow: [] })
    })
    fibers.push(restricted)
    await restricted
    // dsh 重启、插件升级后内存里没有提示词。用户先在 dsh 页面里往这个会话说话时用日志里上一次的，不让别的文字进历史。
    const saved = blank ? null : await lastPrompt(agent.session)
    const prompted = agent.ctx.inject(['systemPrompt'], (child) => {
      const systemPrompt = serviceOf(child, 'systemPrompt')
      systemPrompt?.suppressRuntimeContext()
      systemPrompt?.section({
        name: PROMPT_SECTION,
        order: 0,
        // 完整的系统提示词：dsh 自己那套写代码的不要。
        complete: true,
        // 规则文件里的花括号原样给模型。
        interpolate: false,
        text: () => this.#prompts.get(agent.id) ?? saved ?? DIRECT_PROMPT,
      })
    })
    fibers.push(prompted)
    await prompted
  }

  #enqueue<T>(session: LiveSession, task: () => Promise<T>): Promise<T> {
    const result = session.queue.then(task)
    session.queue = result.catch(() => undefined)
    return result
  }

  async #unmount(session: LiveSession): Promise<void> {
    const mounted = session.mcp
    session.mcp = null
    await mounted?.fiber.dispose()
  }

  #onlyOurTools(agent: AgentLike): boolean {
    const names = serviceOf(agent.ctx, 'tools')?.getAll(agent).map(tool => tool.name) ?? []
    return names.length > 0 && names.every(name => name.startsWith(TOOL_PREFIX))
  }
}

/** 会话日志里最近一次生效的 daybook 系统提示词；没有时为 null。 */
async function lastPrompt(session: SessionLike): Promise<string | null> {
  const events = await session.readEvents()
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (!isRecord(event) || event.type !== 'system/message' || !isRecord(event.data) || !isRecord(event.data.message)) continue
    const { content, source } = event.data.message
    if (!isRecord(source) || !Array.isArray(source.sections) || !Array.isArray(content)) continue
    const section: unknown = source.sections.find(item => isRecord(item) && item.name === PROMPT_SECTION && item.state === 'active')
    if (!isRecord(section) || typeof section.contentIndex !== 'number') continue
    const block: unknown = content[section.contentIndex]
    if (isRecord(block) && typeof block.text === 'string') return block.text
  }
  return null
}
