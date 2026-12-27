// 把和内置 Agent 的对话接进小程序主进程（V0.1.9 design-spec 1、2）。写法同 ai-wiring.ts，入口 index.ts 里几行调用：
//   const talks = wireTalks(companion, { endpoint: mcp.talkEndpoint, onReady: mcp.onTalksReady })
//   wireAi(companion, { onReady: (ai) => { mcp.onAiReady(ai); talks.onAiReady(ai) } })
// - 渲染进程方法：talk.*（主窗口全部、小窗按 CAPTURE_METHODS 放行；参数在 domain/talks/index.ts 里核对）；变化经 talk.event 推给两个窗口；
// - 每个打开的库一套 TalkService；数据库不可用时 talk.* 报 daybook/db/unavailable；
// - 要模型说话时经 agent-link.ts 发给选定的 Host；模型交预览从 MCP 回来（mcp-wiring.ts），用 onReady 交过去的那几个口子；
// - 换库、退出：在途的几轮不等了，结果也不再写进来。

import type { DatabaseSync } from 'node:sqlite'
import type { AgentPrefs, Id } from '../../shared/types.ts'
import { DaybookError } from '../../shared/errors.ts'
import { createAgentLink } from './agent-link.ts'
import type { Companion, CompanionExtension, CompanionExtensionHost } from './companion.ts'
import type { AiDomain } from './domain/ai/index.ts'
import { createTalkHandlers, createTalkService, type TalkService } from './domain/talks/index.ts'
import { errorCode } from './logger.ts'
import type { McpEndpoint, McpTalks } from './mcp-wiring.ts'
import { defaultAgentPrefs } from './prefs.ts'

/** 没定的预览隔这么久按现在的时间、日历重算一次（专注到点能写了、别处改了日历）；变了才推给界面。 */
const TICK_MS = 10_000

export interface TalkWiringOptions {
  /** 内置 Agent 的 MCP 监听（mcp-wiring.ts 的 talkEndpoint）。 */
  endpoint: (chatId: Id) => Promise<McpEndpoint>
  /** 把对话的口子交给 MCP（mcp-wiring.ts 的 onTalksReady）。 */
  onReady: (talks: McpTalks) => void
  /** 只为单测。 */
  silenceMs?: number
}

export interface TalkWiring {
  /** 交给 wireAi 的 onReady 选项：写入走它的建议路径。 */
  onAiReady: (ai: () => AiDomain) => void
}

export function wireTalks(companion: Companion, options: TalkWiringOptions): TalkWiring {
  let getAi: (() => AiDomain) | null = null
  const ai = (): AiDomain => {
    if (getAi === null) throw new DaybookError('daybook/internal')
    return getAi()
  }
  companion.extend(host => createTalkExtension(host, ai, options))
  return {
    onAiReady: (ready) => {
      getAi = ready
    },
  }
}

function createTalkExtension(host: CompanionExtensionHost, ai: () => AiDomain, options: TalkWiringOptions): CompanionExtension {
  const { logger } = host
  let visibility: AgentPrefs['visibility'] = defaultAgentPrefs().visibility
  /** 启动时也会来一次，那次只是读到原来的设置，不算改。 */
  let isKnown = false
  const cache = new WeakMap<DatabaseSync, TalkService>()

  const talks = (): TalkService => {
    const data = host.data()
    if (data === null) throw new DaybookError('daybook/db/unavailable')
    const cached = cache.get(data.context.db)
    if (cached !== undefined) return cached
    const created = createTalkService({
      ctx: data.context,
      services: data.services,
      ai,
      rules: host.rules,
      runAgent: (request) => {
        link.run(request)
      },
      cancelAgent: (talkId) => {
        link.cancel(talkId)
      },
      emit: (event) => {
        host.sendToAll('talk.event', event)
      },
    })
    cache.set(data.context.db, created)
    return created
  }

  const link = createAgentLink({
    hub: host.hub,
    rules: host.rules,
    port: talks,
    services: () => {
      const data = host.data()
      if (data === null) throw new DaybookError('daybook/db/unavailable')
      return data.services
    },
    visibility: () => visibility,
    endpoint: options.endpoint,
    logger,
    ...(options.silenceMs === undefined ? {} : { silenceMs: options.silenceMs }),
  })

  options.onReady({
    port: talks,
    knows: link.knows,
    roundOf: link.roundOf,
  })

  const ticker = setInterval(() => {
    // 数据库没打开（打不开、正在换库）时没有可算的
    if (host.data() === null) return
    try {
      talks().tick()
    } catch (error) {
      logger.warn('talk.tick-failed', { error: errorCode(error) })
    }
  }, TICK_MS)
  ticker.unref()

  return {
    handlers: createTalkHandlers(talks),
    databaseReplacing: () => {
      link.reset()
    },
    prefsChanged: (prefs) => {
      const before = visibility
      visibility = prefs.agent.visibility
      if (before !== 'full' || visibility === 'full' || !isKnown) {
        isKnown = true
        return
      }
      // 从「全部内容」收窄：上午读到过的说明、想法正文留在当天的对话里，会跟着后面每一句再发出去，所以换一个新的
      try {
        if (host.data() !== null) talks().forgetChat()
      } catch (error) {
        logger.warn('talk.forget-failed', { error: errorCode(error) })
      }
    },
    stopping: () => {
      clearInterval(ticker)
      link.reset()
    },
  }
}
