// 内置 Agent 能不能用（host.state 的 agent，V0.1.9 design-spec 3）：dsh 的几个服务在不在、预设在不在、有没有坏、
// dsh-mcp-client 能不能解析、有没有能用的模型。结果变了才通知。

import type { Context } from '@deepseek-ai/cordis'
import { background, type HostLogger } from '../background.ts'
import type { ErrorInfo } from '../shared/errors.ts'
import type { HostState } from '../shared/protocol.ts'
import { errorTag, PRESET_ID, serviceOf } from './dsh.ts'
import type { LoadMcpClient } from './sessions.ts'

export type AgentAvailability = HostState['agent']

const NEEDED_SERVICES = ['sessionController', 'agents', 'workspaceRegistry'] as const

export interface AgentStatusOptions {
  ctx: Context
  loadMcpClient: LoadMcpClient
  modelAvailable: () => boolean
  logger: Pick<HostLogger, 'info' | 'warn'>
}

export class AgentStatusTracker {
  readonly #options: AgentStatusOptions
  readonly #listeners = new Set<() => void>()
  #state: AgentAvailability = unavailable('starting')
  #generation = 0
  #disposed = false

  constructor(options: AgentStatusOptions) {
    this.#options = options
  }

  get(): AgentAvailability {
    return this.#state
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  /**
   * 重新看一遍（服务出现或消失、默认模型变了、小程序连上、定时）。在后台做：预设的检查会等 dsh 的插件树加载完，
   * 在插件自己的激活过程里等它就死锁了。
   */
  refresh(): void {
    if (this.#disposed) return
    this.#generation += 1
    const generation = this.#generation
    background(async () => {
      const next = await this.#check()
      if (generation !== this.#generation || this.#disposed) return
      this.#set(next)
    }, this.#options.logger, 'daybook agent status')
  }

  dispose(): void {
    this.#disposed = true
    this.#listeners.clear()
  }

  async #check(): Promise<AgentAvailability> {
    const { ctx, loadMcpClient, modelAvailable } = this.#options
    if (NEEDED_SERVICES.some(name => serviceOf(ctx, name) === undefined)) return unavailable('services')
    const presets = serviceOf(ctx, 'agentPresets')
    if (presets === undefined) return unavailable('presets')
    // 刚启动时自己的预设那一行可能还没加载完，这时看会以为没有。
    await serviceOf(ctx, 'loader')?.await?.()
    const preset = (await presets.list()).find(item => item.id === PRESET_ID)
    if (preset === undefined) return unavailable('preset-missing')
    // broken 里是 dsh 写的原因，可能带本机路径，不往外传。
    if (preset.broken !== undefined) return unavailable('preset-broken')
    try {
      await loadMcpClient()
    } catch (error) {
      return unavailable(errorTag(error))
    }
    return modelAvailable() ? { available: true } : { available: false, error: { code: 'daybook/llm/no-model' } }
  }

  #set(next: AgentAvailability): void {
    if (JSON.stringify(next) === JSON.stringify(this.#state)) return
    this.#state = next
    this.#options.logger.info('daybook agent: %s', next.available ? 'available' : `${next.error?.code ?? '-'} [${next.error?.detail ?? '-'}]`)
    for (const listener of [...this.#listeners]) listener()
  }
}

function unavailable(detail: string): AgentAvailability {
  const error: ErrorInfo = { code: 'daybook/agent/unavailable', detail }
  return { available: false, error }
}
