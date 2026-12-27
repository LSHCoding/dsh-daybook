// 内置 Agent（V0.1.9 design-spec 3）：在小程序里直接用 dsh 的 Agent。Host 核心调用 applyAgent，把返回的处理函数登记到
// 小程序请求的处理表，把 status 放进 host.state。预设 daybook 写在 cordis.patch.yml。

import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { HostLogger } from '../background.ts'
import type { GenDefaultModel, GenLlm, ModelLookup } from '../llm/types.ts'
import { isRecord } from './dsh.ts'
import { createAgentService, type AgentService } from './service.ts'
import { ChatSessions, type LoadMcpClient } from './sessions.ts'
import { AgentStatusTracker } from './status.ts'
import { excludeFromUpload } from './upload.ts'

/** 会话的工作目录：<dsh>/daybook/agent。空目录，只用来在 dsh 侧栏里归成一组。 */
export const AGENT_DIR_NAME = 'agent'

export interface AgentOptions {
  /** <dsh>/daybook。 */
  daybookHome: string
  /** 「和教练聊」的会话的工作目录（coachDirOf）；它们也不进会话日志上传。 */
  coachDir: string
  getLlm: () => GenLlm | undefined
  getDefaultModel: () => GenDefaultModel | undefined
  models: ModelLookup
  modelAvailable: () => boolean
  logger: HostLogger
  /** 测试时替换。 */
  loadMcpClient?: LoadMcpClient
}

export interface AgentHost {
  readonly handlers: AgentService['handlers']
  readonly status: AgentStatusTracker
}

/**
 * 动态 import：写成顶层 import 的话，它解析不到时整个插件都加载不了，教练、复盘也跟着没了；
 * 这样只有内置 Agent 不可用。Node 会缓存成功的结果。
 */
const importMcpClient: LoadMcpClient = () => import('@deepseek-ai/dsh-mcp-client')

export function applyAgent(ctx: Context, options: AgentOptions): AgentHost {
  const { logger } = options
  const loadMcpClient = options.loadMcpClient ?? importMcpClient
  const agentDir = join(options.daybookHome, AGENT_DIR_NAME)
  const sessions = new ChatSessions({ ctx, loadMcpClient, logger })
  const service = createAgentService({
    ctx,
    agentDir,
    sessions,
    getLlm: options.getLlm,
    getDefaultModel: options.getDefaultModel,
    models: options.models,
    logger,
  })
  const status = new AgentStatusTracker({ ctx, loadMcpClient, modelAvailable: options.modelAvailable, logger })

  // 先登记收尾：下面装上去的东西都由它卸掉。
  ctx.effect(() => async () => {
    status.dispose()
    service.abortAll()
    await sessions.dispose()
  }, 'daybook: agent sessions')
  sessions.start()
  ctx.on('agent/inbox/claimed', ({ message, turn }) => {
    const requestId = requestIdOf(message)
    if (requestId !== null) service.claimed(requestId, turn)
  })
  ctx.on('agent/inbox/discarded', ({ message }) => {
    const requestId = requestIdOf(message)
    if (requestId !== null) service.discarded(requestId)
  })
  excludeFromUpload(ctx, [agentDir, options.coachDir])
  ctx.inject(['agentPresets', 'sessionController', 'agents', 'workspaceRegistry'], (child) => {
    child.effect(() => {
      status.refresh()
      return () => {
        // 服务正在撤下时还读得到它：等这一轮卸载结束再重读。
        setImmediate(() => {
          status.refresh()
        }).unref()
      }
    }, 'daybook: agent services')
  })
  return { handlers: service.handlers, status }
}

/** 经 sessionController.prompt 进来的话，source 里带着调用方给的 requestId（dsh-api-session-controller 的 user-rpc）。 */
function requestIdOf(message: unknown): string | null {
  const source = isRecord(message) ? message.source : undefined
  return isRecord(source) && typeof source.rpcId === 'string' ? source.rpcId : null
}
