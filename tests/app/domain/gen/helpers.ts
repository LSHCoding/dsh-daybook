// 复盘、规划与生成任务单测的公共环境：在 createAiEnv 的临时库上组装复盘、规划服务和生成任务（GenerationJobs），
// Host 换成截获 gen.start 的替身 FakeGenPort：测试读它收到的提示词（system、user），再像 hub 一样把 gen.event 推回去。

import type { GenerationProgress } from '../../../../src/shared/app-api.ts'
import type { GenEvent, GenStartParams } from '../../../../src/shared/protocol.ts'
import type { TokenUsage } from '../../../../src/shared/types.ts'
import { DaybookError } from '../../../../src/shared/errors.ts'
import type { DomainContext } from '../../../../src/app/main/domain/context.ts'
import { GenerationJobs, type GenPort } from '../../../../src/app/main/domain/gen-jobs.ts'
import { createGenDomain, type GenDomain } from '../../../../src/app/main/domain/gen/index.ts'
import type { MarkdownSaveRequest } from '../../../../src/app/main/domain/reviews.ts'
import { createAiEnv, MODEL, type AiEnv } from '../ai/helpers.ts'

export const USAGE: TokenUsage = { inputTokens: 1_200, cacheReadTokens: 300, cacheWriteTokens: 0, outputTokens: 450, totalTokens: null }

/**
 * 模拟 Host（经 hub）：先登记 jobId 再「发」gen.start（和 host-hub.ts 一样），只把事件交给发起任务的回调，
 * 结束事件和取消之后撤销登记。deliverLate 绕过登记直接投递，用来检查任务自己丢弃迟到的事件。
 */
export class FakeGenPort implements GenPort {
  readonly starts: GenStartParams[] = []
  readonly cancels: string[] = []
  offline: 'none' | 'offline' | 'target-offline' = 'none'
  /** 下一次 gen.start 以它拒绝（例如 Host 回 daybook/llm/no-model）；null 表示接受。 */
  refuse: unknown = null
  /** gen.start 挂起，直到 release()。 */
  hold = false
  readonly #listeners = new Map<string, (event: GenEvent) => void>()
  readonly #all = new Map<string, (event: GenEvent) => void>()
  #release: (() => void) | null = null

  ensureTarget(_hostId: string | undefined): void {
    if (this.offline === 'offline') throw new DaybookError('daybook/host/offline')
    if (this.offline === 'target-offline') throw new DaybookError('daybook/host/target-offline')
  }

  async start(params: GenStartParams, onEvent: (event: GenEvent) => void): Promise<{ model: typeof MODEL | null }> {
    this.starts.push(params)
    this.#listeners.set(params.jobId, onEvent)
    this.#all.set(params.jobId, onEvent)
    if (this.hold) {
      await new Promise<void>((resolve) => {
        this.#release = resolve
      })
    } else {
      await Promise.resolve()
    }
    if (this.refuse !== null) {
      const error = this.refuse
      this.refuse = null
      this.#listeners.delete(params.jobId)
      throw error
    }
    return { model: MODEL }
  }

  async cancel(jobId: string): Promise<void> {
    this.cancels.push(jobId)
    this.#listeners.delete(jobId)
    await Promise.resolve()
  }

  release(): void {
    this.#release?.()
    this.#release = null
  }

  /** 最近一次 gen.start。 */
  last(): GenStartParams {
    const last = this.starts.at(-1)
    if (last === undefined) throw new Error('no gen.start yet')
    return last
  }

  /** 像 hub 一样投递：只给还登记着的任务，结束事件之后撤销登记。返回是否投递了。 */
  push(event: GenEvent): boolean {
    const listener = this.#listeners.get(event.jobId)
    if (listener === undefined) return false
    if (event.type !== 'delta') this.#listeners.delete(event.jobId)
    listener(event)
    return true
  }

  delta(jobId: string, text: string): boolean {
    return this.push({ jobId, type: 'delta', text })
  }

  done(jobId: string, text: string, usage: TokenUsage | null = USAGE): boolean {
    return this.push({ jobId, type: 'done', text, usage, model: MODEL })
  }

  error(jobId: string, code: string, detail?: string): boolean {
    return this.push({ jobId, type: 'error', error: detail === undefined ? { code } : { code, detail } })
  }

  /** 发起任务的连接断开：hub 以 daybook/channel/closed 结束这条连接上的全部任务（host-hub.ts 的 detach）。 */
  disconnect(): void {
    for (const [jobId, listener] of [...this.#listeners]) {
      this.#listeners.delete(jobId)
      listener({ jobId, type: 'error', error: { code: 'daybook/channel/closed' } })
    }
  }

  /** 绕过登记直接交给任务的回调（取消、结束之后迟到的事件）。 */
  deliverLate(event: GenEvent): void {
    this.#all.get(event.jobId)?.(event)
  }
}

export interface GenEnv extends AiEnv {
  port: FakeGenPort
  jobs: GenerationJobs
  gen: GenDomain
  progress: GenerationProgress[]
  saves: MarkdownSaveRequest[]
  /** 保存对话框的回答（null 表示用户取消）。 */
  savePath: { value: string | null }
}

/** createEnv 没有把领域环境交出来：按同样的时钟、时区、通知重新拼一个（同一个库、同一个 emitted 记录）。 */
export function contextOf(env: AiEnv): DomainContext {
  return {
    db: env.db,
    now: () => env.clock.now,
    tz: () => env.clock.tz,
    emit: (kinds) => {
      env.emitted.push(kinds)
    },
    log: {
      info: (message, fields) => env.logs.push({ level: 'info', message, fields }),
      warn: (message, fields) => env.logs.push({ level: 'warn', message, fields }),
      error: (message, fields) => env.logs.push({ level: 'error', message, fields }),
    },
    reconcileNeeded: (info) => {
      env.reconcileEvents.push(info)
    },
  }
}

export function createGenEnv(options: { tz?: string; now?: number } = {}): GenEnv {
  const env = createAiEnv(options) as GenEnv
  env.port = new FakeGenPort()
  env.progress = []
  env.saves = []
  env.savePath = { value: null }
  env.jobs = new GenerationJobs({
    port: env.port,
    log: contextOf(env).log,
    now: () => env.clock.now,
    progress: (event) => {
      env.progress.push(event)
    },
    // 每个增量都推一次进度：单测不等计时器
    progressIntervalMs: 0,
  })
  const build = (): void => {
    env.gen = createGenDomain({
      ctx: contextOf(env),
      services: env.s,
      jobs: env.jobs,
      locale: () => env.locale.value,
      budget: () => env.budget.value,
      chooseSavePath: async (request) => {
        env.saves.push(request)
        await Promise.resolve()
        return env.savePath.value
      },
      onProposalsChanged: () => {
        env.changes.count += 1
      },
    })
  }
  build()
  const restartAi = env.restart.bind(env)
  env.restart = () => {
    restartAi()
    build()
  }
  return env
}

/** 等排着的微任务跑完（替身的 gen.start 回复在下一个微任务里）。 */
export async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

/** 从提示词里取出 <daybook_materials> 块的载荷：转义都是合法的 JSON 转义，JSON.parse 得到原值。 */
export function materialsOf(user: string): unknown {
  const match = /<daybook_materials note="[^"]*">\n([\s\S]*?)\n<\/daybook_materials>/.exec(user)
  if (match === null) throw new Error('no <daybook_materials> block')
  return JSON.parse(match[1] ?? '') as unknown
}

/** 一段合格的复盘输出（代码块里的 JSON）。 */
export function reviewJson(output: unknown): string {
  return `下面是复盘：\n\`\`\`json\n${JSON.stringify(output)}\n\`\`\`\n`
}
