// 外部 Agent 的 MCP 服务接进小程序主进程（V0.1.4 design-spec 2.1、7、8）。只有这一个接线模块，入口 index.ts 里几行调用：
//   const mcp = wireMcp(companion, { tokenFile })
//   wireAi(companion, { onReady: mcp.onAiReady })
//   wireGen(companion, { agentPort: mcp.agentPort, onReady: mcp.onGenReady })
// - 监听：按 prefs.mcp 启停（enabled、port 变了才动）；开关关着不监听；端口被占用只记日志（mcp.listen-failed），路径 A 照常；
//   启停放在一条 Promise 链里串行，退出时（stopping 钩子）先关监听再关数据库；
// - 口令：<home>/mcp-token，32 字节随机数的十六进制，0600，第一次打开开关（或重新生成）时生成，跨重启不变；
//   不复用 run/token；不是用户数据，全量清除时不删；重新生成立即生效（HTTP 层每个请求现取）；
// - 渲染进程方法：mcp.info（偏好 + 监听状态 + 口令）、mcp.rotateToken；开关、端口、可见范围、写入方式经 prefs.update 改；
// - 内置 Agent 的监听（V0.1.9 design-spec 2.4）：同一套 http.ts 另开一个，端口由系统挑，口令每次启动随机、只在内存里，跟着小程序启停，
//   和上面的开关、端口、口令都没有关系；路径 /mcp/dsh/<talkId>，只有读工具和 daybook_preview，可见范围取 prefs.agent.visibility。
//   地址和口令经已认证的 Host 通道交过去（agent.send），不落盘；
// - 工具拿到的服务是收窄过的（tool-kit.ts 的 McpServices），写入经 ai() 的建议路径。
// 日志只记状态：不把口令、请求头、参数、结果传给 logger（http.ts、tools.ts 同）。

import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { McpInfo, McpListenStatus, PartialAppHandlers } from '../../shared/app-api.ts'
import { DaybookError } from '../../shared/errors.ts'
import { agentDisplayName, BUILTIN_AGENT, type McpAgent, type McpCaller } from '../../shared/mcp.ts'
import type { AgentPrefs, Id, McpPrefs } from '../../shared/types.ts'
import type { Companion, CompanionExtension, CompanionExtensionHost } from './companion.ts'
import type { AiDomain } from './domain/ai/index.ts'
import { ensureEmpty } from './domain/params.ts'
import type { TalkAgentPort, TalkPreviewResult } from './domain/talks/ports.ts'
import type { GenReady } from './gen-wiring.ts'
import { errorCode } from './logger.ts'
import { createAgentGenPort, type AgentGenPort } from './mcp/agent-gen.ts'
import { agentRoute, McpHttpServer, talkPath, talkRoute } from './mcp/http.ts'
import { handleRpc } from './mcp/protocol.ts'
import type { McpTool, McpToolContext } from './mcp/tool-kit.ts'
import { BUILTIN_TOOLS, listTools, MCP_TOOLS, runTool } from './mcp/tools.ts'
import { writeFileAtomic } from './perms.ts'
import { defaultAgentPrefs, defaultMcpPrefs } from './prefs.ts'
import { runTask } from './tasks.ts'

export interface McpWiringOptions {
  /** 口令文件（paths.mcpTokenFile）。 */
  tokenFile: string
  /** 只为单测：换一组工具。 */
  tools?: readonly McpTool[]
}

/** 对话那边给 MCP 用的（talk-wiring.ts）。 */
export interface McpTalks {
  port: () => TalkAgentPort
  /** 这次运行里说过话的对话（一天一个，不是页面上的一段）。 */
  knows: (chatId: Id) => boolean
  /** 这个对话在等哪一段的第几轮；没有在等的是 null。 */
  roundOf: (chatId: Id) => { talkId: Id; round: number } | null
}

export interface McpEndpoint {
  url: string
  token: string
}

export interface McpWiring {
  /** 交给 wireGen 的 agentPort 选项：复盘、规划发给外部 Agent 的端口。 */
  agentPort: AgentGenPort
  /** 交给 wireAi 的 onReady 选项。 */
  onAiReady: (ai: () => AiDomain) => void
  /** 交给 wireGen 的 onReady 选项。 */
  onGenReady: (api: GenReady) => void
  /** 交给 wireTalks 的 onReady 选项。 */
  onTalksReady: (talks: McpTalks) => void
  /** 这个对话的内置 Agent 连哪里。没监听成时再试一次，还不行就抛错。 */
  talkEndpoint: (chatId: Id) => Promise<McpEndpoint>
  extension: (host: CompanionExtensionHost) => CompanionExtension
}

const TOKEN_PATTERN = /^[0-9a-f]{64}$/

/** 入口里调用一次，返回要接给 wireAi、wireGen 的几个回调。 */
export function wireMcp(companion: Companion, options: McpWiringOptions): McpWiring {
  const wiring = createMcpWiring(options)
  companion.extend(wiring.extension)
  return wiring
}

export function createMcpWiring(options: McpWiringOptions): McpWiring {
  const tools = options.tools ?? MCP_TOOLS
  const agentPort = createAgentGenPort()
  let getAi: (() => AiDomain) | null = null
  let genApi: GenReady | null = null
  let talksApi: McpTalks | null = null
  let openBuiltin: (() => Promise<{ port: number; token: string }>) | null = null

  const talksOf = (): McpTalks => {
    if (talksApi === null) throw new DaybookError('daybook/internal')
    return talksApi
  }

  const extension = (host: CompanionExtensionHost): CompanionExtension => {
    const { logger } = host
    let prefs: McpPrefs = defaultMcpPrefs()
    let agentPrefs: AgentPrefs = defaultAgentPrefs()
    let status: McpListenStatus = 'off'
    let server: McpHttpServer | null = null
    let listenPort = 0
    let token: string | null = null
    let stopped = false
    /** 启停串行：偏好连续变化时，后一次等前一次做完再按最新的偏好对账。 */
    let chain: Promise<void> = Promise.resolve()

    /** 取口令；没有就生成并写盘（写不进去只记日志，这次运行里仍然有效）。 */
    const ensureToken = (): string => {
      if (token !== null) return token
      try {
        const saved = readFileSync(options.tokenFile, 'utf8').trim()
        if (TOKEN_PATTERN.test(saved)) {
          token = saved
          return saved
        }
      } catch {
        // 文件不存在或读不了：生成新的。
      }
      const fresh = randomBytes(32).toString('hex')
      try {
        writeFileAtomic(options.tokenFile, `${fresh}\n`)
      } catch (error) {
        logger.warn('mcp.token-write-failed', { error: errorCode(error) })
      }
      token = fresh
      return fresh
    }

    const aiOf = (): AiDomain => {
      if (getAi === null) throw new DaybookError('daybook/internal')
      return getAi()
    }

    const contextOf = (agent: McpCaller, callerPrefs: McpPrefs, preview: McpToolContext['preview']): McpToolContext => {
      const data = host.data()
      if (data === null) throw new DaybookError('daybook/db/unavailable')
      const locale = host.status().appearance.locale
      return {
        agent,
        agentName: agent === BUILTIN_AGENT ? 'dsh' : agentDisplayName(agent, locale),
        locale,
        prefs: callerPrefs,
        now: () => data.context.now(),
        tz: () => data.context.tz(),
        services: data.services,
        ai: aiOf,
        gen: () => {
          if (genApi === null) throw new DaybookError('daybook/internal')
          return genApi.gen()
        },
        // 复盘、规划没接上时只有用到 jobs 的工具才会失败，读工具不受影响
        get jobs() {
          if (genApi === null) throw new DaybookError('daybook/internal')
          return genApi.jobs
        },
        agentGen: agentPort,
        preview,
      }
    }

    const call = (agent: McpCaller, list: readonly McpTool[], callerPrefs: () => McpPrefs, context: () => McpToolContext) =>
      (name: string, args: Record<string, unknown>) => runTool(list, name, args, {
        agent, logger, prefs: callerPrefs, locale: () => host.status().appearance.locale, context,
      })

    const callExternal = (agent: McpAgent, name: string, args: Record<string, unknown>) =>
      call(agent, tools, () => prefs, () => contextOf(agent, prefs, input => talksOf().port().checkPreview(input)))(name, args)

    // ───────────── 内置 Agent 的监听 ─────────────

    let builtin: { server: McpHttpServer<string>; token: string } | null = null
    let builtinOpening: Promise<{ port: number; token: string }> | null = null

    /** 范围用内置 Agent 自己的设置；写入方式对它没有意义（没有写工具）。 */
    const builtinPrefs = (): McpPrefs => ({ ...prefs, visibility: agentPrefs.visibility })

    const submitPreview = (chatId: Id, input: Record<string, unknown>): TalkPreviewResult => {
      const talks = talksOf()
      const waiting = talks.roundOf(chatId)
      if (waiting === null) return { outcome: 'stale', errors: [], notes: [], items: [], overlaps: [], laterThanDue: [], missing: [] }
      return talks.port().submitPreview(waiting.talkId, waiting.round, input)
    }

    /**
     * initialize、tools/list 不核对是哪段对话：会话在建的时候就来连了，那时只要工具列表。真的调工具时才核对，
     * 已经没有的对话（清空过数据）拿不到任何内容。
     */
    const callBuiltin = (chatId: Id, name: string, args: Record<string, unknown>) =>
      call(BUILTIN_AGENT, BUILTIN_TOOLS, builtinPrefs, () => {
        const talks = talksOf()
        if (!talks.knows(chatId)) throw new DaybookError('daybook/not-found', 'talk')
        // 调读工具也算这一轮有动静
        talks.roundOf(chatId)
        return contextOf(BUILTIN_AGENT, builtinPrefs(), input => submitPreview(chatId, input))
      })(name, args)

    const listenBuiltin = async (): Promise<{ port: number; token: string }> => {
      if (builtin !== null) return { port: builtin.server.port, token: builtin.token }
      const secret = randomBytes(32).toString('hex')
      const created = new McpHttpServer<string>({
        port: 0,
        token: () => secret,
        route: talkRoute,
        logger,
        handle: (chatId, body) => handleRpc(body, chatId, {
          serverVersion: host.status().appVersion,
          listTools: () => listTools(BUILTIN_TOOLS),
          callTool: callBuiltin,
        }),
      })
      const result = await created.listen()
      if (!result.ok) throw new DaybookError('daybook/agent/unavailable')
      if (stopped) {
        await created.close()
        throw new DaybookError('daybook/channel/closed')
      }
      builtin = { server: created, token: secret }
      logger.info('mcp.builtin-listening', { port: result.port })
      return { port: result.port, token: secret }
    }

    openBuiltin = () => {
      if (stopped) return Promise.reject(new DaybookError('daybook/channel/closed'))
      builtinOpening ??= listenBuiltin().finally(() => {
        builtinOpening = null
      })
      return builtinOpening
    }

    const stopServer = async (): Promise<void> => {
      const current = server
      server = null
      status = 'off'
      if (current === null) return
      await current.close()
      logger.info('mcp.stopped')
    }

    const startServer = async (): Promise<void> => {
      const requested = prefs.port
      const created = new McpHttpServer({
        port: requested,
        token: ensureToken,
        route: agentRoute,
        logger,
        handle: (agent, body) => handleRpc(body, agent, {
          serverVersion: host.status().appVersion,
          listTools: () => listTools(tools),
          callTool: callExternal,
        }),
      })
      ensureToken()
      const result = await created.listen()
      if (result.ok) {
        server = created
        listenPort = requested
        status = 'listening'
        logger.info('mcp.listening', { port: result.port })
      } else {
        status = result.status
      }
    }

    /** 按当前偏好对账：该关的关、该换端口的重开、该开的开（开着且端口没变时什么都不做）。 */
    const reconcile = async (): Promise<void> => {
      if (stopped) return
      if (server !== null && (!prefs.enabled || listenPort !== prefs.port)) await stopServer()
      if (!prefs.enabled) {
        status = 'off'
        return
      }
      if (server === null) await startServer()
    }

    const enqueue = (work: () => Promise<void>): Promise<void> => {
      chain = chain.then(work).catch((error: unknown) => {
        status = 'error'
        logger.error('mcp.reconcile-failed', { error: errorCode(error) })
      })
      return chain
    }

    // 开关关着时不为设置页生成口令（design-spec 7：第一次打开开关时生成），也不把已有的口令给出去；设置页在 token 为空时不显示接入片段
    const info = (): McpInfo => ({ ...prefs, status, token: prefs.enabled ? ensureToken() : '' })

    const handlers: PartialAppHandlers = {
      'mcp.info': async (params) => {
        ensureEmpty(params)
        await chain
        return info()
      },
      'mcp.rotateToken': async (params) => {
        ensureEmpty(params)
        const fresh = randomBytes(32).toString('hex')
        try {
          writeFileAtomic(options.tokenFile, `${fresh}\n`)
        } catch (error) {
          logger.warn('mcp.token-write-failed', { error: errorCode(error) })
          // 写不进去时旧口令保持有效，界面按错误提示，不留下「内存里换了、文件里没换」的状态
          throw new DaybookError('daybook/db/write-failed')
        }
        token = fresh
        logger.info('mcp.token-rotated')
        await chain
        return info()
      },
    }

    return {
      handlers,
      prefsChanged: (next) => {
        const previous = prefs
        prefs = { ...next.mcp }
        agentPrefs = { ...next.agent }
        // 关掉开关、或把可见范围从「全部内容」降下来之后，Agent 再也交不回结果（submit_result 要「全部内容」档）：
        // 在途的复盘、规划任务结束为已取消，界面不再显示进行中，也不占着同类任务的名额。只改端口、写入方式时不动。
        const lostSubmit = (previous.enabled && !prefs.enabled) || (previous.visibility === 'full' && prefs.visibility !== 'full')
        if (lostSubmit) for (const jobId of agentPort.activeJobIds()) genApi?.jobs.cancel(jobId)
        runTask(logger, 'mcp.reconcile', enqueue(reconcile))
        // 偏好读入就是小程序起来了：先把内置的监听开好，第一句话不用等
        if (builtin === null && !stopped) runTask(logger, 'mcp.builtin', openBuiltin?.() ?? Promise.resolve())
      },
      stopping: async () => {
        stopped = true
        await builtinOpening?.catch(() => undefined)
        const open = builtin
        builtin = null
        await open?.server.close()
        await enqueue(stopServer)
      },
    }
  }

  return {
    agentPort,
    onAiReady: (ai) => {
      getAi = ai
    },
    onGenReady: (api) => {
      genApi = api
    },
    onTalksReady: (talks) => {
      talksApi = talks
    },
    talkEndpoint: async (talkId) => {
      if (openBuiltin === null) throw new DaybookError('daybook/internal')
      const { port, token } = await openBuiltin()
      return { url: `http://127.0.0.1:${port}${talkPath(talkId)}`, token }
    },
    extension,
  }
}
