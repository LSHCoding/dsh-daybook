// 给外部 Agent 的 GenPort（V0.1.4 design-spec 6.1）。GenerationJobs 只认 GenPort，现在的实现是 gen-wiring.ts 的 hubGenPort（交给 dsh 的模型）；
// 这里的 AgentGenPort 不调任何模型：start 只把提示词记下来，由 daybook_review_start / daybook_plan_start 经 take 取走交给 Agent，
// Agent 用自己的模型分析之后经 daybook_submit_result 调 submit，推一个 done 事件，GenerationJobs 照常解析、校验、存版本。
// routeGenPort 把两个端口合成一个：hostId 以 `agent:` 开头的走 AgentGenPort，其余走 Host。
// 等 Agent 的时候 GenerationJobs 的 180 秒看门狗不能把任务当成「没动静」结束掉：这里每 60 秒推一个空 delta 给它续时（空 delta 只续时，不推进度）；
// 另设 30 分钟的最长等待，到时按 daybook/llm/timeout 结束。同一种 purpose 同时只允许一个 Agent 任务在途。

import type { GenEvent, GenPurpose, GenStartParams } from '../../../shared/protocol.ts'
import { DaybookError } from '../../../shared/errors.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { agentDisplayName, agentOfHostId, isAgentHostId, type McpAgent } from '../../../shared/mcp.ts'
import type { ModelInfo } from '../../../shared/types.ts'
import type { GenPort } from '../domain/gen-jobs.ts'

/** start 登记的任务：start 工具用 take 取出提示词返回给 Agent。 */
export interface AgentGenJob {
  jobId: string
  purpose: GenPurpose
  system: string
  user: string
  agent: McpAgent
}

export interface AgentGenPort extends GenPort {
  /** 这个任务是不是交给外部 Agent 的（路由端口的 cancel 据此分流：GenPort.cancel 不带 hostId）。 */
  has(jobId: string): boolean
  /** Agent 交回了结果：推 done 事件（带「外部 Agent（…）」的模型信息，按 locale 写）。任务不在进行中时抛 daybook/not-found。 */
  submit(jobId: string, text: string, locale: Locale): void
  /** 取出记下的提示词（不删除任务）；不是 Agent 任务时返回 null。 */
  take(jobId: string): AgentGenJob | null
  /** 还在等 Agent 交回结果的任务（关掉 MCP、降低可见范围时据此结束它们）。 */
  activeJobIds(): string[]
}

const AGENT_MODEL_NAME: Record<Locale, (agent: string) => string> = {
  zh: agent => `外部 Agent（${agent}）`,
  en: agent => `External agent (${agent})`,
}

/**
 * 复盘页、规划页的「模型」显示这个名字（design-spec 4.3）。按交回结果时的界面语言写一次，随版本存下；
 * 和建议来源的「经 MCP · …」一样，之后切换语言不改写已存的版本。
 */
export function agentModelInfo(agent: McpAgent, locale: Locale): ModelInfo {
  return { provider: 'mcp', model: agent, name: AGENT_MODEL_NAME[locale](agentDisplayName(agent, locale)) }
}

/** 续时的间隔：比 GenerationJobs 的看门狗（IDLE_TIMEOUT_MS，180 秒）短得多，错过一两次也不会超时。 */
export const AGENT_KEEPALIVE_MS = 60_000
/** Agent 最长有这么久来分析并交回结果。 */
export const AGENT_MAX_WAIT_MS = 30 * 60_000

type Timer = ReturnType<typeof setTimeout>

interface ActiveJob extends AgentGenJob {
  onEvent: (event: GenEvent) => void
  keepAlive: Timer
  deadline: Timer
}

export function createAgentGenPort(): AgentGenPort {
  const jobs = new Map<string, ActiveJob>()
  /** 任务结束（交回、取消、超时）：撤销登记并停掉两个定时器。 */
  function drop(job: ActiveJob): void {
    clearInterval(job.keepAlive)
    clearTimeout(job.deadline)
    jobs.delete(job.jobId)
  }
  return {
    // 档位检查只在 tools-gen.ts 做；这里只认目标是不是 Agent
    ensureTarget: (hostId) => {
      if (agentOfHostId(hostId) === null) throw new DaybookError('daybook/host/target-offline')
    },
    start: (params: GenStartParams, onEvent, options) => {
      const agent = agentOfHostId(options.hostId)
      if (agent === null) return Promise.reject(new DaybookError('daybook/host/target-offline'))
      // 材料很大，两个 Agent 同时各做一份没有意义，也会让界面上分不清「正在生成」的是哪一个
      for (const other of jobs.values()) {
        if (other.purpose === params.purpose) {
          return Promise.reject(new DaybookError(
            'daybook/invalid-params',
            'Another external-agent job of this kind is already in progress. Submit its result, or ask the user to cancel it in daybook, before starting a new one.',
          ))
        }
      }
      const keepAlive = setInterval(() => {
        jobs.get(params.jobId)?.onEvent({ jobId: params.jobId, type: 'delta', text: '' })
      }, AGENT_KEEPALIVE_MS)
      const deadline = setTimeout(() => {
        const job = jobs.get(params.jobId)
        if (job === undefined) return
        drop(job)
        job.onEvent({ jobId: params.jobId, type: 'error', error: { code: 'daybook/llm/timeout' } })
      }, AGENT_MAX_WAIT_MS)
      // 两个定时器都不让进程为它们多活（小程序本来就常驻，单测进程结束时也不必等）
      keepAlive.unref()
      deadline.unref()
      jobs.set(params.jobId, {
        jobId: params.jobId, purpose: params.purpose, system: params.system, user: params.user, agent, onEvent, keepAlive, deadline,
      })
      return Promise.resolve({ model: null })
    },
    has: jobId => jobs.has(jobId),
    cancel: (jobId) => {
      const job = jobs.get(jobId)
      if (job !== undefined) drop(job)
      return Promise.resolve()
    },
    submit: (jobId, text, locale) => {
      const job = jobs.get(jobId)
      if (job === undefined) throw new DaybookError('daybook/not-found', 'job')
      drop(job)
      job.onEvent({ jobId, type: 'done', text, usage: null, model: agentModelInfo(job.agent, locale) })
    },
    activeJobIds: () => [...jobs.keys()],
    take: (jobId) => {
      const job = jobs.get(jobId)
      return job === undefined ? null : { jobId: job.jobId, purpose: job.purpose, system: job.system, user: job.user, agent: job.agent }
    },
  }
}

/**
 * 路由端口：ensureTarget、start 按 hostId 是否以 `agent:` 开头分流；cancel 没有 hostId，用 agent.has(jobId) 判断
 * （只有 Agent 端口登记过的任务才命中，其余交给 Host）。
 */
export function routeGenPort(hub: GenPort, agent: AgentGenPort): GenPort {
  return {
    ensureTarget: (hostId) => {
      if (isAgentHostId(hostId)) agent.ensureTarget(hostId)
      else hub.ensureTarget(hostId)
    },
    start: (params, onEvent, options) => (
      isAgentHostId(options.hostId) ? agent.start(params, onEvent, options) : hub.start(params, onEvent, options)
    ),
    cancel: jobId => (agent.has(jobId) ? agent.cancel(jobId) : hub.cancel(jobId)),
  }
}
