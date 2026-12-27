// 复盘、规划的模型生成代理（design-spec 6 的 gen.start / gen.cancel / gen.event、10.7、10.10）。
// 改编自 dsh-promptx 的 src/optimize/service.ts（同一维护者）：读流循环、增量合并推送、推送顺序、计时器与异常兜底。
//
// 提示词由小程序组装（shared/prompts/），Host 只调用 dsh 的模型（用户选的，没选就是 dsh 的默认，selection.ts），把事件推回发起任务的那条连接：
// - 正文按 100 ms 合并成一条 `gen.event { type: 'delta' }`；推理期间最多每 30 秒发一个空增量，推理正文不转发；记下最后一次有效的 usage。
// - finish 为 stop：先推完攒下的增量，再推 done（全文、用量、模型显示名）；全文为空白时按「没有返回内容」失败。
//   max-tokens：推完增量后推 error（daybook/llm/truncated），已收到的原文就是前面推出的增量。error、aborted 按 chunks.ts 归类。
// - 连续 90 秒收不到任何块（reasoning-delta、usage 也算）就中止请求，推 daybook/llm/timeout。不自动重试。
// - 任务绑定在发起它的连接上：只有这条连接能取消它；连接断开时它上面的任务全部静默中止（小程序自己把它们标为失败）。
//   取消、断开、abortAll 之后这个任务什么都不再推送，迟到的块一律丢弃。结束的任务立即从表里删掉。
//
// 推送顺序：gen.start 同步建好任务、调用 llm.stream()（要先问推理档位时推迟到读流里），读流推迟到下一个宏任务。RPC 的回复在微任务里发出，
// 所以回复总排在这个任务的任何 gen.event 之前（同 dsh-promptx 的「推送顺序的约定」）。
//
// Host 进程里未处理的拒绝、计时器回调或 abort 监听里抛出的异常都会让整个 dsh 退出：读流循环自己捕获一切，
// 计时器和监听的回调都包在 guard 里。日志只记任务 ID、用途、结果（错误码）、耗时和字数，
// 不记提示词、模型输出和模型服务返回的错误原文（design-spec 14）。

import type { AppConnection, AppRequestHandler } from '../link.ts'
import { DaybookError } from '../shared/errors.ts'
import { PLAN_MAX_TOKENS } from '../shared/prompts/plan.ts'
import { REVIEW_MAX_TOKENS } from '../shared/prompts/review.ts'
import type { GenEvent, GenPurpose, GenStartParams, ModelRequest } from '../shared/protocol.ts'
import type { ModelInfo, TokenUsage } from '../shared/types.ts'
import { v, validate } from '../shared/validate.ts'
import { errorFromFinish, errorFromThrown, readChunk } from './chunks.ts'
import type { FinishLike, GenErrorInfo } from './chunks.ts'
import { lookupModelName } from './model-name.ts'
import type { ModelNameLookup } from './model-name.ts'
import { askReasoning } from './reasoning.ts'
import { chooseModel, PICK_PARAMS, pickedError, settleEffort } from './selection.ts'
import type { GenDefaultModel, GenLlm, GenLogger, GenTimers, ModelLookup, ModelReasoning } from './types.ts'

/** 增量合并推送的间隔（design-spec 10.10）。 */
export const GEN_DELTA_FLUSH_MS = 100

/** 推理期间用空增量让小程序知道任务仍在继续（design-spec 10.10）。 */
const GEN_REASONING_HEARTBEAT_MS = 30_000

/** 连续这么久收不到任何块就算超时（design-spec 10.10）。 */
export const GEN_IDLE_TIMEOUT_MS = 90_000

/** 每种用途显式设的输出上限（design-spec 4.1 第 9 点）；数值和提示词放在一起（shared/prompts/）。 */
export const GEN_MAX_TOKENS: Readonly<Record<GenPurpose, number>> = {
  'daybook-review': REVIEW_MAX_TOKENS,
  'daybook-plan': PLAN_MAX_TOKENS,
}

/** 用户另选了模型或强度时，输出上限放宽到这么多倍：思考的字也算在输出里，想得久了正文就会被截断。 */
export const GEN_PICKED_TOKENS_FACTOR = 2

/** jobId 是小程序生成的不透明 ID。只允许这些字符，写进日志也不会混进换行之类的东西。 */
export const GEN_JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/

/**
 * system、user 各自的长度上限（UTF-16 码元）。材料预算最多 40 万估算 token（design-spec 4.3），4 Mi 字符绰绰有余；
 * 整个请求还受认证后的单帧上限 MAX_FRAME_BYTES（shared/protocol.ts，16 MiB）限制。
 */
export const GEN_MAX_PROMPT_CHARS = 4 * 1024 * 1024

/**
 * 一次生成累计输出的上限。正常情况下 maxTokens 已经限住了输出；这是防适配器失控的兜底：done 事件要装下全文，
 * 超过 MAX_FRAME_BYTES（shared/protocol.ts）的帧会被小程序丢弃，任务就再也收不到结果。超过时中止请求、按「被截断」失败。
 * JSON 里一个 UTF-16 码元最多编成 6 字节（`\u001f`、孤立的代理项），1 Mi 字符的全文最多约 6 MiB，留足了余量
 * （tests/llm/gen.spec.ts 按最坏情况核对）。
 */
export const GEN_MAX_OUTPUT_CHARS = 1024 * 1024

export interface GenServiceOptions {
  /** dsh 的 llm 服务；不存在时返回 undefined（Host 组装时传 `() => ctx.get('llm')`）。 */
  getLlm: () => GenLlm | undefined
  /** dsh 的 agentDefaultModel 服务；不存在时返回 undefined。 */
  getDefaultModel: () => GenDefaultModel | undefined
  /** dsh 里能选的模型：核对用户选的。 */
  models: ModelLookup
  logger: GenLogger
  /** 默认用 Node 的计时器（unref）。 */
  timers?: GenTimers
}

export interface GenHandlers {
  readonly 'gen.start': AppRequestHandler<'gen.start'>
  readonly 'gen.cancel': AppRequestHandler<'gen.cancel'>
}

export interface GenService {
  /** 交给 AppLink 分发的请求处理函数（小程序 → Host 的 gen.start、gen.cancel）。 */
  readonly handlers: GenHandlers
  /** 静默中止全部进行中的任务，不推送任何事件（插件卸载时调用）。之后仍然可以开始新任务。 */
  abortAll(): void
  /** 进行中的任务数（诊断和测试用）。 */
  activeJobs(): number
}

/**
 * - streaming：在读流；
 * - settling：收到了 finish，正在收尾（推完增量、等模型显示名），不再接收块，但还能被取消；
 * - ended：已结束（完成、失败、取消、断开），之后什么都不推送。
 */
type JobPhase = 'streaming' | 'settling' | 'ended'

interface Job {
  readonly jobId: string
  readonly purpose: GenPurpose
  readonly connection: AppConnection
  /** 中止这次模型请求。 */
  readonly controller: AbortController
  readonly provider: string
  readonly model: string
  readonly pick: ModelRequest | undefined
  readonly name: ModelNameLookup
  readonly startedAt: number
  phase: JobPhase
  /** 已收到的全文。 */
  text: string
  /** 已收到、还没推出去的增量。 */
  pending: string
  /** 上一条实际推送的增量时间（单调时钟），未推送时是任务开始时间。 */
  lastDeltaAt: number
  usage: TokenUsage | null
  /** 计时器句柄；undefined 表示没有。 */
  startTimer: unknown
  flushTimer: unknown
  idleTimer: unknown
}

/** 一条连接上的 abort 监听：每条连接只挂一个，最后一个任务结束时摘掉（AbortSignal 挂太多监听 Node 会告警）。 */
interface ConnectionWatch {
  readonly signal: AbortSignal
  readonly listener: () => void
  jobs: number
}

const START_PARAMS = v.object({
  jobId: v.string({ pattern: GEN_JOB_ID_PATTERN }),
  purpose: v.test(value => typeof value === 'string' && Object.hasOwn(GEN_MAX_TOKENS, value)),
  system: v.string({ min: 1, max: GEN_MAX_PROMPT_CHARS }),
  user: v.string({ min: 1, max: GEN_MAX_PROMPT_CHARS }),
  pick: v.optional(PICK_PARAMS),
}, { exact: false })

const CANCEL_PARAMS = v.object({ jobId: v.string({ pattern: GEN_JOB_ID_PATTERN }) }, { exact: false })

export const defaultTimers: GenTimers = {
  setTimeout(callback, ms) {
    const timer = setTimeout(callback, ms)
    // 计时器不应阻止进程退出。
    ;(timer as { unref?: () => void }).unref?.()
    return timer
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

export function createGenService(options: GenServiceOptions): GenService {
  const timers = options.timers ?? defaultTimers
  const jobs = new Map<string, Job>()
  const watches = new Map<number, ConnectionWatch>()

  // ───────────────────────────── 请求处理 ─────────────────────────────

  function start(params: GenStartParams, connection: AppConnection): { accepted: true; model: ModelInfo } {
    // params 来自小程序，按不可信输入校验；错误里只带出错的路径，不带值。
    const bad = validate(START_PARAMS, params)
    if (bad !== null) throw new DaybookError('daybook/invalid-params', bad)
    const { jobId, purpose, system, user, pick } = params
    if (jobs.has(jobId)) throw new DaybookError('daybook/invalid-params', 'jobId: duplicate')
    // 连接已经断开：回复送不回去，任务也没人接收。
    if (connection.signal.aborted) throw new DaybookError('daybook/channel/closed')
    const llm = safeGet(options.getLlm)
    if (llm === undefined) throw new DaybookError('daybook/llm/no-model')
    const chosen = chooseModel(pick, options.models.get(), safeGet(options.getDefaultModel), llm)
    const controller = new AbortController()
    const request = (reasoning: ModelReasoning | null): AsyncIterable<unknown> => {
      const selection = settleEffort(chosen, pick, reasoning, 'gen')
      const picked = pick?.model !== undefined || (pick?.effort !== undefined && pick.effort === selection.reasoningEffort)
      return llm.stream({
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
        maxTokens: GEN_MAX_TOKENS[purpose] * (picked ? GEN_PICKED_TOKENS_FACTOR : 1),
        signal: controller.signal,
        purpose,
      })
    }
    // 选了模型或强度、清单里却还没有它的档位（dsh 刚启动）：先答应下来，读流时问到了再发请求。
    // 不问就发的话，选的强度会被悄悄丢掉，服务商多半按最高一档想。
    const asked = async function* (): AsyncIterable<unknown> {
      const reasoning = await askReasoning(llm, chosen, timers)
      if (!controller.signal.aborted) yield* request(reasoning)
    }
    const known = options.models.reasoning(chosen)
    let stream: AsyncIterable<unknown>
    try {
      stream = known === null && pick !== undefined ? asked() : request(known)
    } catch (error) {
      // llm/stream 瀑布的中间件可能同步抛出：任务没有开始，直接以归类后的错误码回复 gen.start。
      controller.abort()
      const info: GenErrorInfo = pickedError(errorFromThrown(error), pick)
      log('info', 'gen %s (%s) not started: %s', jobId, purpose, info.code)
      throw new DaybookError(info.code, info.detail)
    }

    const job: Job = {
      jobId,
      purpose,
      connection,
      controller,
      provider: chosen.provider,
      model: chosen.model,
      pick,
      // 显示名和请求同时去取，done 时通常早就有了（最多等 5 秒，取不到用模型 id）。
      name: lookupModelName(llm, chosen.provider, chosen.model, timers),
      startedAt: Date.now(),
      phase: 'streaming',
      text: '',
      pending: '',
      lastDeltaAt: performance.now(),
      usage: null,
      startTimer: undefined,
      flushTimer: undefined,
      idleTimer: undefined,
    }
    jobs.set(jobId, job)
    watch(connection)
    // 从开始就计时：一直等不到第一个块也算超时。
    armIdle(job)
    job.startTimer = timers.setTimeout(() => {
      guard('gen start', () => {
        job.startTimer = undefined
        if (job.phase === 'streaming') consumeInBackground(job, stream)
      })
    }, 0)
    log('debug', 'gen %s (%s) started', jobId, purpose)
    // 回复里的显示名先用模型 id：不为了取名推迟回复；done 事件里带的是取到的显示名。
    return { accepted: true, model: { provider: chosen.provider, model: chosen.model, name: chosen.model } }
  }

  function cancel(params: { jobId: string }, connection: AppConnection): Record<string, never> {
    const bad = validate(CANCEL_PARAMS, params)
    if (bad !== null) throw new DaybookError('daybook/invalid-params', bad)
    const job = jobs.get(params.jobId)
    // 只能取消同一条连接上发起的任务；别的连接的、已结束的、不存在的任务什么也不做（重复取消也一样）。
    if (job !== undefined && job.connection.id === connection.id) stop(job, 'cancelled')
    return {}
  }

  // ───────────────────────────── 读流 ─────────────────────────────

  function consumeInBackground(job: Job, stream: AsyncIterable<unknown>): void {
    consume(job, stream).catch(() => {
      // consume 自己捕获一切，进这个回调只可能是本文件的缺陷；任务不能卡在进行中，按内部错误结束。
      guard('gen stream', () => {
        fail(job, { code: 'daybook/internal' }, true)
      })
    })
  }

  /** 读完一次请求的流。所有异常都在这里变成任务的结果；返回的 Promise 不会因为模型或适配器的问题拒绝。 */
  async function consume(job: Job, stream: AsyncIterable<unknown>): Promise<void> {
    try {
      for await (const chunk of stream) {
        // 取消、断开、超时之后迟到的块直接丢弃；跳出循环会调用迭代器的 return()，让 dsh-llm 尽快关掉请求。
        if (job.phase !== 'streaming') return
        armIdle(job)
        const parsed = readChunk(chunk)
        switch (parsed.kind) {
          case 'text':
            // 累计输出超过上限时 appendText 结束任务、返回 false。
            if (!appendText(job, parsed.text)) return
            break
          case 'usage':
            if (parsed.usage !== null) job.usage = parsed.usage
            break
          case 'finish':
            // 收到 finish 就收尾，不等迭代器关闭（同 dsh-promptx：关掉适配器的流，例如 HTTP 响应体，可能慢）。
            settleInBackground(job, parsed.reason)
            return
          case 'reasoning':
            // 正文正在等合并推送时，等它的增量重置小程序的看门狗。
            if (job.pending === '' && performance.now() - job.lastDeltaAt >= GEN_REASONING_HEARTBEAT_MS) sendDelta(job, '')
            break
          // 复盘和规划的请求不带工具。
          case 'tool-call':
          case 'other':
            break
        }
      }
      // 没有 finish 就结束的流（dsh-llm 自己总会补一个 finish，只可能来自 llm/stream 的中间件）：
      // 按正常结束处理，全文为空时归为「没有返回内容」（同 dsh-promptx）。
      if (job.phase === 'streaming') settleInBackground(job, { kind: 'stop', failure: undefined })
    } catch (error) {
      // 读流时抛出：中间件或关闭迭代器失败。已经在收尾或已结束的任务不受影响。
      if (job.phase === 'streaming') fail(job, errorFromThrown(error), true)
    }
  }

  /** 记下一段正文，第一段攒下时开始 100 ms 的计时。累计输出超过上限时按「被截断」结束任务并返回 false。 */
  function appendText(job: Job, text: string): boolean {
    if (text === '') return true
    if (job.text.length + text.length > GEN_MAX_OUTPUT_CHARS) {
      fail(job, { code: 'daybook/llm/truncated' }, true)
      return false
    }
    job.text += text
    job.pending += text
    if (job.flushTimer === undefined) {
      job.flushTimer = timers.setTimeout(() => {
        guard('gen flush', () => {
          job.flushTimer = undefined
          flush(job)
        })
      }, GEN_DELTA_FLUSH_MS)
    }
    return true
  }

  /** 把攒下的增量推出去。已结束的任务不推。 */
  function flush(job: Job): void {
    clearTimer(job.flushTimer)
    job.flushTimer = undefined
    if (job.pending === '' || job.phase === 'ended') return
    const text = job.pending
    job.pending = ''
    sendDelta(job, text)
  }

  function sendDelta(job: Job, text: string): void {
    job.lastDeltaAt = performance.now()
    send(job, { jobId: job.jobId, type: 'delta', text })
  }

  function armIdle(job: Job): void {
    clearTimer(job.idleTimer)
    job.idleTimer = timers.setTimeout(() => {
      guard('gen idle', () => {
        job.idleTimer = undefined
        if (job.phase === 'streaming') fail(job, { code: 'daybook/llm/timeout' }, true)
      })
    }, GEN_IDLE_TIMEOUT_MS)
  }

  // ───────────────────────────── 收尾 ─────────────────────────────

  function settleInBackground(job: Job, reason: FinishLike): void {
    job.phase = 'settling'
    clearTimer(job.idleTimer)
    job.idleTimer = undefined
    settle(job, reason).catch(() => {
      guard('gen settle', () => {
        fail(job, { code: 'daybook/internal' }, true)
      })
    })
  }

  async function settle(job: Job, reason: FinishLike): Promise<void> {
    if (reason.kind === 'max-tokens') {
      fail(job, { code: 'daybook/llm/truncated' }, false)
      return
    }
    if (reason.kind === 'error' || reason.kind === 'aborted') {
      fail(job, errorFromFinish(reason), false)
      return
    }
    // stop，以及 tool-calls 和以后新增的结束原因：有正文就算完成，结构对不对由小程序解析时判断。
    flush(job)
    if (job.text.trim() === '') {
      fail(job, { code: 'daybook/llm/empty-response' }, false)
      return
    }
    const name = await job.name.promise
    // 等显示名期间可能被取消或断开。
    if (job.phase === 'ended') return
    end(job, false)
    send(job, {
      jobId: job.jobId,
      type: 'done',
      text: job.text,
      usage: job.usage,
      model: { provider: job.provider, model: job.model, name },
    })
    logOutcome(job, 'done')
  }

  /** 以错误结束：先推完攒下的增量，再推 error。abort 为 true 时同时中止请求（超时、输出超限、内部错误）。 */
  function fail(job: Job, reason: GenErrorInfo, abort: boolean): void {
    if (job.phase === 'ended') return
    const error: GenErrorInfo = pickedError(reason, job.pick)
    flush(job)
    end(job, abort)
    send(job, { jobId: job.jobId, type: 'error', error })
    logOutcome(job, error.code)
  }

  /** 静默结束（取消、连接断开、abortAll）：攒下的增量也不推了，之后什么都不推送。 */
  function stop(job: Job, reason: string): void {
    if (job.phase === 'ended') return
    end(job, true)
    logOutcome(job, reason)
  }

  function end(job: Job, abort: boolean): void {
    job.phase = 'ended'
    if (jobs.get(job.jobId) === job) jobs.delete(job.jobId)
    clearTimer(job.startTimer)
    clearTimer(job.flushTimer)
    clearTimer(job.idleTimer)
    job.startTimer = undefined
    job.flushTimer = undefined
    job.idleTimer = undefined
    job.pending = ''
    unwatch(job.connection)
    job.name.abort()
    // 先标为结束再中止：适配器在 abort 监听里同步吐出的块也会被当成迟到的块丢掉。
    if (abort) job.controller.abort()
  }

  // ───────────────────────────── 连接 ─────────────────────────────

  function watch(connection: AppConnection): void {
    const existing = watches.get(connection.id)
    if (existing !== undefined) {
      existing.jobs++
      return
    }
    const listener = () => {
      guard('gen connection closed', () => {
        for (const job of [...jobs.values()]) {
          if (job.connection.id === connection.id) stop(job, 'connection closed')
        }
      })
    }
    connection.signal.addEventListener('abort', listener, { once: true })
    watches.set(connection.id, { signal: connection.signal, listener, jobs: 1 })
  }

  function unwatch(connection: AppConnection): void {
    const entry = watches.get(connection.id)
    if (entry === undefined) return
    entry.jobs--
    if (entry.jobs > 0) return
    entry.signal.removeEventListener('abort', entry.listener)
    watches.delete(connection.id)
  }

  // ───────────────────────────── 工具 ─────────────────────────────

  function send(job: Job, event: GenEvent): void {
    try {
      job.connection.notify('gen.event', event)
    } catch {
      // AppConnection.notify 在连接断开时静默丢弃；它自己出了问题也不能打断任务的收尾。
      log('warn', 'gen %s event not delivered', job.jobId)
    }
  }

  function clearTimer(handle: unknown): void {
    if (handle !== undefined) timers.clearTimeout(handle)
  }

  function logOutcome(job: Job, outcome: string): void {
    log('info', 'gen %s (%s) %s after %d ms, %d chars', job.jobId, job.purpose, outcome, Date.now() - job.startedAt, job.text.length)
  }

  function log(level: 'debug' | 'info' | 'warn', format: string, ...args: unknown[]): void {
    try {
      options.logger[level](format, ...args)
    } catch {
      // 日志本身出错时也不能抛出。
    }
  }

  /** 计时器回调和 abort 监听里抛出的异常会变成未捕获异常，让整个 dsh 退出；这里兜住，只记异常的类型名。 */
  function guard(label: string, task: () => void): void {
    try {
      task()
    } catch (error) {
      log('warn', '%s failed: %s', label, error instanceof Error ? error.name : typeof error)
    }
  }

  return {
    handlers: {
      // 同步抛出的 DaybookError 在 Promise 的执行器里变成拒绝，由 RPC 层以业务错误回复。
      'gen.start': (params, connection) => new Promise((resolve) => {
        resolve(start(params, connection))
      }),
      'gen.cancel': (params, connection) => new Promise((resolve) => {
        resolve(cancel(params, connection))
      }),
    },
    abortAll() {
      for (const job of [...jobs.values()]) stop(job, 'aborted')
    },
    activeJobs() {
      return jobs.size
    },
  }
}

function safeGet<T>(get: () => T | undefined): T | undefined {
  try {
    return get()
  } catch {
    return undefined
  }
}
