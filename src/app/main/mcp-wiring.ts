// 外部 Agent 的 MCP 服务接进小程序主进程（V0.1.4 design-spec 2.1、7、8）。只有这一个接线模块，入口 index.ts 里几行调用：
//   const mcp = wireMcp(companion, { tokenFile })
//   wireAi(companion, { onReady: mcp.onAiReady })
//   wireGen(companion, { agentPort: mcp.agentPort, onReady: mcp.onGenReady })
// - 监听：按 prefs.mcp 启停（enabled、port 变了才动）；开关关着不监听；端口被占用只记日志（mcp.listen-failed），路径 A 照常；
//   启停放在一条 Promise 链里串行，退出时（stopping 钩子）先关监听再关数据库；
// - 口令：<home>/mcp-token，32 字节随机数的十六进制，0600，第一次打开开关（或重新生成）时生成，跨重启不变；
//   不复用 run/token；不是用户数据，全量清除时不删；重新生成立即生效（HTTP 层每个请求现取）；
// - 渲染进程方法：mcp.info（偏好 + 监听状态 + 口令）、mcp.rotateToken；开关、端口、可见范围、写入方式经 prefs.update 改；
// - 工具拿到的服务是收窄过的（tool-kit.ts 的 McpServices），写入经 ai() 的建议路径。
// 日志只记状态：不把口令、请求头、参数、结果传给 logger（http.ts、tools.ts 同）。

import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { McpInfo, McpListenStatus, PartialAppHandlers } from '../../shared/app-api.ts'
import { DaybookError } from '../../shared/errors.ts'
import { agentDisplayName } from '../../shared/mcp.ts'
import type { McpPrefs } from '../../shared/types.ts'
import type { Companion, CompanionExtension, CompanionExtensionHost } from './companion.ts'
import type { AiDomain } from './domain/ai/index.ts'
import { ensureEmpty } from './domain/params.ts'
import type { GenReady } from './gen-wiring.ts'
import { errorCode } from './logger.ts'
import { createAgentGenPort, type AgentGenPort } from './mcp/agent-gen.ts'
import { McpHttpServer } from './mcp/http.ts'
import { handleRpc } from './mcp/protocol.ts'
import type { McpTool, McpToolContext } from './mcp/tool-kit.ts'
import { listTools, MCP_TOOLS, runTool } from './mcp/tools.ts'
import { writeFileAtomic } from './perms.ts'
import { defaultMcpPrefs } from './prefs.ts'
import { runTask } from './tasks.ts'

export interface McpWiringOptions {
  /** 口令文件（paths.mcpTokenFile）。 */
  tokenFile: string
  /** 只为单测：换一组工具。 */
  tools?: readonly McpTool[]
}

export interface McpWiring {
  /** 交给 wireGen 的 agentPort 选项：复盘、规划发给外部 Agent 的端口。 */
  agentPort: AgentGenPort
  /** 交给 wireAi 的 onReady 选项。 */
  onAiReady: (ai: () => AiDomain) => void
  /** 交给 wireGen 的 onReady 选项。 */
  onGenReady: (api: GenReady) => void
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

  const extension = (host: CompanionExtensionHost): CompanionExtension => {
    const { logger } = host
    let prefs: McpPrefs = defaultMcpPrefs()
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

    const contextOf = (agent: McpToolContext['agent']): McpToolContext => {
      const data = host.data()
      if (data === null) throw new DaybookError('daybook/db/unavailable')
      const locale = host.status().appearance.locale
      return {
        agent,
        agentName: agentDisplayName(agent, locale),
        locale,
        prefs,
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
      }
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
        logger,
        handle: (agent, body) => handleRpc(body, agent, {
          serverVersion: host.status().appVersion,
          listTools: () => listTools(tools),
          callTool: (callAgent, name, args) => runTool(tools, name, args, {
            agent: callAgent,
            logger,
            prefs: () => prefs,
            locale: () => host.status().appearance.locale,
            context: () => contextOf(callAgent),
          }),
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
        // 关掉开关、或把可见范围从「全部内容」降下来之后，Agent 再也交不回结果（submit_result 要「全部内容」档）：
        // 在途的复盘、规划任务结束为已取消，界面不再显示进行中，也不占着同类任务的名额。只改端口、写入方式时不动。
        const lostSubmit = (previous.enabled && !prefs.enabled) || (previous.visibility === 'full' && prefs.visibility !== 'full')
        if (lostSubmit) for (const jobId of agentPort.activeJobIds()) genApi?.jobs.cancel(jobId)
        runTask(logger, 'mcp.reconcile', enqueue(reconcile))
      },
      stopping: async () => {
        stopped = true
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
    extension,
  }
}
