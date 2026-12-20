// 生成任务（需求 V-02、P-02、AT-24；design-spec 10.7「生成任务由主进程持有」、10.10；需求覆盖审查 11、17）。
//
// 复盘、规划的模型生成由主进程持有，和页面无关：用户可以离开复盘页去改日历、写记录（V-02「不阻塞」）。这里只用 Node，
// 和 Host 的往来经 GenPort（主进程里由 gen-wiring.ts 包 host-hub.ts 的 startGeneration / cancelGeneration，单测用替身）。
// - 开始：先查发送目标（选定的 Host 不在线就不组装、不登记），再登记任务、请 Host gen.start；Host 回复之前任务是 starting，
//   Host 拒绝（没有模型、连接断开、超时）时删掉任务并把错误交给调用方，不留下一个「失败的任务」。
//   starting 的任务不出现在 gen.jobs 里，也不推 gen.progress：界面要等 Host 接受、reviews/plans.generate 返回之后才知道这个任务。
//   坑：以前把它当「进行中」列出来，页面恰好在这时读了 gen.jobs，Host 随后拒绝，任务被删掉又没有结束事件，
//   界面就留着一个永远「生成中」、取消也没反应的任务（界面合并 gen.jobs 时保留主进程没再列出的本地任务）。
// - 进行中：只接受发起任务的那条连接推来的事件（hub 已经核对过连接），而且只在任务还在进行时接受；增量累加成全文，
//   按节流推 gen.progress（已收到的字数和到目前为止的全文，页面重新打开时也能显示原始输出）。
// - done：交给服务的 complete 解析、校验、落库。存了新版本 → done（带复盘或规划的 ID 与版本 ID）；
//   解析失败 → parse-failed，不存任何版本，原文留在任务里直到用户看过（D23）；落库出错 → error，原文同样留着。
// - error：可读的失败原因；daybook/llm/truncated（输出达到长度上限）保留已收到的原文供界面显示（审查 API G-1）。
//   发起任务的 Host 断开时 hub 以 daybook/channel/closed 结束任务（「与 dsh 的连接已断开」，需求覆盖审查 17）。
// - 取消：先把任务标为已取消（之后到达的任何事件都丢弃），再请 Host gen.cancel；取消不保存任何东西（V-02）。
// - 看门狗：连续 idleTimeoutMs 收不到任何事件就请 Host 取消并以超时失败。Host 自己 90 秒没有块就会报超时（10.10），
//   这里是兜底：结束事件万一丢了（例如超过单帧上限被丢弃），任务不能永远停在「生成中」。
// - gen.jobs 列出进行中和结束了还没看过的任务；gen.markSeen 之后结束的任务连同原文一起丢掉。结束的任务最多留 MAX_FINISHED 个。
// 页面在哪由界面自己知道：主进程在任务结束时推一次结束状态的 gen.progress，用户不在对应页面时由界面给出非打断的提示
// 「复盘已生成」并可点开（A-03、10.7）；没看过的结束任务也留在 gen.jobs 里，页面重新打开时据此恢复显示。
// 日志只记类型、状态、字数和错误码，不记提示词、模型输出。

import { randomBytes } from 'node:crypto'
import type { GenerationJobView, GenerationProgress } from '../../../shared/app-api.ts'
import { DaybookError, isErrorCode, toErrorInfo, type ErrorInfo } from '../../../shared/errors.ts'
import type { GenEvent, GenPurpose, GenStartParams } from '../../../shared/protocol.ts'
import { RpcError } from '../../../shared/rpc.ts'
import { agentOfHostId, type McpAgent } from '../../../shared/mcp.ts'
import type { Id, ModelInfo, TokenUsage } from '../../../shared/types.ts'
import type { DomainLog } from './context.ts'

export type GenKind = 'review' | 'plan'

/** 生成要用的 Host 能力（gen-wiring.ts 用 host-hub.ts 实现；单测用替身）。 */
export interface GenPort {
  /** 发送目标不可用时抛 daybook/host/offline 或 daybook/host/target-offline：先查，免得白白组装提示词。 */
  ensureTarget(hostId: string | undefined): void
  /**
   * 请选定的 Host（或 hostId 指定的那条连接）开始生成。先登记 jobId 再发请求（Host 可能在回复之前就推事件）；
   * 只把发起它的那条连接推来的事件交给 onEvent，连接断开时以 daybook/channel/closed 的 error 事件结束。
   */
  start(params: GenStartParams, onEvent: (event: GenEvent) => void, options: { hostId?: string }): Promise<{ model: ModelInfo | null }>
  /** 取消：先撤销登记（之后到达的事件一律丢弃），再尽力通知 Host。 */
  cancel(jobId: string): Promise<void>
}

/** Host 推来的 done。model 为 null 时用 gen.start 回复里的模型。 */
export interface GenDone {
  text: string
  usage: TokenUsage | null
  model: ModelInfo | null
}

/** 服务落库的结果：存了新版本；或者解析失败（不存版本，原文留在任务里）。抛出的异常按失败处理。 */
export type GenOutcome = { kind: 'stored'; target: { id: Id; versionId: Id } } | { kind: 'parse-failed' }

export interface GenJobRequest {
  kind: GenKind
  purpose: GenPurpose
  system: string
  user: string
  hostId?: string
  /** 收到 done 时同步调用：解析、校验、写库。 */
  complete: (done: GenDone) => GenOutcome
}

export interface GenJobsOptions {
  port: GenPort
  log: DomainLog
  /** 墙上时钟（任务的开始时间，显示用）。 */
  now: () => number
  /** 推给主窗口的进度与结束状态（gen.progress）。 */
  progress: (event: GenerationProgress) => void
  /** 进行中的进度最多每这么久推一次（第一次立即推）；0 表示每个增量都推。 */
  progressIntervalMs?: number
  /** 连续这么久收不到任何事件就以超时失败。 */
  idleTimeoutMs?: number
}

/** 进度节流的默认间隔：Host 每 100 ms 合并一次增量，界面不需要更密。 */
export const PROGRESS_INTERVAL_MS = 250
/** 看门狗：Host 自己 90 秒没有块就报超时（10.10），这里给两倍的余量。 */
export const IDLE_TIMEOUT_MS = 180_000
/**
 * 一次生成累计接收的上限（UTF-16 码元）。Host 自己限制在 1 Mi 字符（src/llm/gen.ts 的 GEN_MAX_OUTPUT_CHARS，小程序不 import Host 的代码），
 * 这里多给一倍，只挡失控的 Host：超过时请 Host 取消，按「被截断」失败，已收到的部分留着显示。
 */
export const MAX_RECEIVED_CHARS = 2 * 1024 * 1024
/** 结束了还没看过的任务最多留这么多个（原文可能很长，不能无限攒着）。 */
export const MAX_FINISHED = 20

type Phase = 'starting' | 'streaming' | 'done' | 'parse-failed' | 'error' | 'cancelled'
type Timer = ReturnType<typeof setTimeout>

interface Job {
  readonly jobId: string
  readonly kind: GenKind
  readonly startedAt: number
  /** 外部 Agent 发起的任务记下是哪一个（hostId 为 agent:<agent>），#view 带给界面。 */
  readonly agent: McpAgent | null
  /** 结束的先后序号（越大越晚结束，没结束时为 0）：裁剪按它排，不按开始顺序。 */
  finishedSeq: number
  readonly complete: (done: GenDone) => GenOutcome
  phase: Phase
  text: string
  acceptedModel: ModelInfo | null
  /** Host 回复 gen.start 之前到达的结束事件：回复之后再处理（回复失败时连同任务一起丢掉）。 */
  pendingEnd: GenEvent | null
  /** Host 回复之前就收到了取消。starting 的任务不对外列出，界面拿不到它的 jobId，这里只是兜底。 */
  cancelRequested: boolean
  target?: { id: Id; versionId: Id }
  raw?: string
  error?: ErrorInfo
  progressTimer: Timer | null
  progressDirty: boolean
  idleTimer: Timer | null
}

/** jobId：Host 只接受字母数字开头、由字母数字和 _ . : - 组成的短串（src/llm/gen.ts 的 GEN_JOB_ID_PATTERN）。 */
function newJobId(): string {
  return `gen-${randomBytes(12).toString('hex')}`
}

function running(job: Job): boolean {
  return job.phase === 'starting' || job.phase === 'streaming'
}

/** Host 推来的错误码：不认识的归为 llm/failed（界面按错误码取文案，认不出的码只能显示「意外错误」）。 */
function knownError(info: ErrorInfo): ErrorInfo {
  if (!isErrorCode(info.code)) return { code: 'daybook/llm/failed' }
  return info.detail === undefined ? { code: info.code } : { code: info.code, detail: info.detail }
}

/** gen.start 失败的错误码（日志用）：Host 回的业务错误、通道错误或本地的 DaybookError。 */
function codeOf(error: unknown): string {
  if (error instanceof RpcError) return error.info.code
  if (error instanceof DaybookError) return error.code
  return 'daybook/internal'
}

export class GenerationJobs {
  readonly #port: GenPort
  readonly #log: DomainLog
  readonly #now: () => number
  readonly #progress: (event: GenerationProgress) => void
  readonly #progressIntervalMs: number
  readonly #idleTimeoutMs: number
  /** 按开始的先后排列。 */
  readonly #jobs = new Map<string, Job>()
  #finishCount = 0

  constructor(options: GenJobsOptions) {
    this.#port = options.port
    this.#log = options.log
    this.#now = options.now
    this.#progress = options.progress
    this.#progressIntervalMs = options.progressIntervalMs ?? PROGRESS_INTERVAL_MS
    this.#idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS
  }

  /** 发送目标现在不可用时抛错（服务在收集材料之前先查）。 */
  ensureTarget(hostId: string | undefined): void {
    this.#port.ensureTarget(hostId)
  }

  /** 开始一次生成；Host 接受之后返回 jobId。Host 拒绝时不留下任务，错误原样抛给调用方。 */
  async start(request: GenJobRequest): Promise<{ jobId: string }> {
    this.#port.ensureTarget(request.hostId)
    const jobId = newJobId()
    const job: Job = {
      jobId,
      kind: request.kind,
      startedAt: this.#now(),
      agent: agentOfHostId(request.hostId),
      finishedSeq: 0,
      complete: request.complete,
      phase: 'starting',
      text: '',
      acceptedModel: null,
      pendingEnd: null,
      cancelRequested: false,
      progressTimer: null,
      progressDirty: false,
      idleTimer: null,
    }
    this.#jobs.set(jobId, job)
    this.#armIdle(job)
    let accepted: { model: ModelInfo | null }
    try {
      accepted = await this.#port.start(
        { jobId, purpose: request.purpose, system: request.system, user: request.user },
        (event) => {
          this.#onEvent(jobId, event)
        },
        request.hostId === undefined ? {} : { hostId: request.hostId },
      )
    } catch (error) {
      if (!this.#jobs.has(jobId)) throw new DaybookError('daybook/llm/cancelled')
      this.#discard(job)
      this.#log.info('gen: start refused', { kind: job.kind, code: codeOf(error) })
      throw error
    }
    // 等 Host 接受期间可能已经换库；这时不能把旧任务 ID 交给界面重新登记。
    if (!this.#jobs.has(jobId)) throw new DaybookError('daybook/llm/cancelled')
    if (job.phase !== 'starting') return { jobId }
    job.acceptedModel = accepted.model
    job.phase = 'streaming'
    this.#log.info('gen: started', { kind: job.kind })
    if (job.cancelRequested) {
      this.#cancelJob(job)
      return { jobId }
    }
    const pending = job.pendingEnd
    job.pendingEnd = null
    if (pending !== null) this.#onEvent(jobId, pending)
    else if (job.text !== '') this.#scheduleProgress(job)
    return { jobId }
  }

  /** 取消（V-02：取消后不保存）。kind 给出时只取消这一类的任务；不认识的、已结束的任务什么都不做。 */
  cancel(jobId: string, kind?: GenKind): void {
    const job = this.#jobs.get(jobId)
    if (job === undefined || (kind !== undefined && job.kind !== kind)) return
    if (job.phase === 'starting') {
      job.cancelRequested = true
      return
    }
    if (job.phase === 'streaming') this.#cancelJob(job)
  }

  /** 恢复、清除换库时，丢掉旧数据上的任务；还没向界面登记的也一并请 Host 停止。 */
  reset(): void {
    for (const job of this.#jobs.values()) {
      if (job.phase === 'streaming') this.#cancelJob(job)
      else if (job.phase === 'starting') this.#requestHostCancel(job.jobId)
      this.#discard(job)
    }
  }

  /** gen.jobs：进行中的和结束了还没看过的，新的在前。Host 还没接受的（starting）不列出，见文件头。 */
  list(): GenerationJobView[] {
    const views: GenerationJobView[] = []
    for (const job of [...this.#jobs.values()].reverse()) {
      const view = this.#view(job)
      if (view !== null) views.push(view)
    }
    return views
  }

  /** gen.markSeen：结束的任务看过了就丢掉（连同解析失败的原文）；进行中的不受影响，结束后照常留到看过为止。 */
  markSeen(jobId: string): void {
    const job = this.#jobs.get(jobId)
    if (job === undefined || running(job)) return
    this.#discard(job)
  }

  /** 某个任务的视图（测试、服务用）；和 gen.jobs 一样，Host 还没接受的任务看不到。 */
  get(jobId: string): GenerationJobView | null {
    const job = this.#jobs.get(jobId)
    return job === undefined ? null : this.#view(job)
  }

  // ───────────── 内部 ─────────────

  /** 对外的视图；starting 的任务没有（Host 拒绝时它连同错误一起交回调用方，界面从没见过它）。 */
  #view(job: Job): GenerationJobView | null {
    if (job.phase === 'starting') return null
    const view: GenerationJobView = {
      jobId: job.jobId,
      kind: job.kind,
      state: job.phase,
      chars: job.raw?.length ?? job.text.length,
      startedAt: job.startedAt,
      seen: false,
    }
    if (job.agent !== null) view.agent = job.agent
    if (job.target !== undefined) view.target = { ...job.target }
    if (job.raw !== undefined) view.raw = job.raw
    if (job.error !== undefined) view.error = { ...job.error }
    return view
  }

  #onEvent(jobId: string, event: GenEvent): void {
    try {
      const job = this.#jobs.get(jobId)
      // 结束了、取消了的任务：迟到的事件一律丢弃
      if (job === undefined || !running(job)) return
      this.#armIdle(job)
      if (event.type === 'delta') {
        // 空增量只给看门狗续时，不推没有变化的字数或原文。
        if (event.text !== '') this.#append(job, event.text)
        return
      }
      if (job.phase === 'starting') {
        // Host 先回复再推事件（src/llm/gen.ts「推送顺序」）；回复之前就到的结束事件只可能来自连接断开，等回复的结果再定
        job.pendingEnd ??= event
        return
      }
      if (event.type === 'done') this.#finishDone(job, { text: event.text, usage: event.usage, model: event.model ?? job.acceptedModel })
      else this.#finishError(job, knownError(event.error))
    } catch (error) {
      // hub 的分发也会接住，这里再兜一层：事件处理出错不能让任务悬着
      this.#log.warn('gen: event handling failed', { code: codeOf(error) })
    }
  }

  #append(job: Job, text: string): void {
    if (job.text.length + text.length > MAX_RECEIVED_CHARS) {
      job.text += text.slice(0, Math.max(0, MAX_RECEIVED_CHARS - job.text.length))
      this.#requestHostCancel(job.jobId)
      if (job.phase === 'starting') {
        // Host 还没接受：任务还不对外出现（见文件头），截断和别的提前到达的结束事件一样等回复的结果
        job.pendingEnd ??= { jobId: job.jobId, type: 'error', error: { code: 'daybook/llm/truncated' } }
        return
      }
      this.#finishError(job, { code: 'daybook/llm/truncated' })
      return
    }
    job.text += text
    if (job.phase === 'streaming') this.#scheduleProgress(job)
  }

  #finishDone(job: Job, done: GenDone): void {
    let outcome: GenOutcome
    try {
      outcome = job.complete(done)
    } catch (error) {
      // 落库失败（数据库被恢复或清除、复盘在生成期间被删）：失败原因交给界面，原文留着，用户看得到模型写了什么
      this.#finish(job, 'error', { error: toErrorInfo(error), raw: done.text })
      return
    }
    if (outcome.kind === 'stored') this.#finish(job, 'done', { target: outcome.target })
    else this.#finish(job, 'parse-failed', { raw: done.text })
  }

  #finishError(job: Job, error: ErrorInfo): void {
    // 截断时已收到的原文就是前面推来的增量（10.10），留着给界面显示
    if (error.code === 'daybook/llm/truncated') this.#finish(job, 'error', { error, raw: job.text })
    else this.#finish(job, 'error', { error })
  }

  #cancelJob(job: Job): void {
    this.#finish(job, 'cancelled', {})
    this.#requestHostCancel(job.jobId)
  }

  #requestHostCancel(jobId: string): void {
    let promise: Promise<void>
    try {
      promise = this.#port.cancel(jobId)
    } catch (error) {
      this.#log.warn('gen: cancel failed', { code: codeOf(error) })
      return
    }
    promise.catch((error: unknown) => {
      this.#log.warn('gen: cancel failed', { code: codeOf(error) })
    })
  }

  #finish(job: Job, phase: Exclude<Phase, 'starting' | 'streaming'>, extras: { target?: { id: Id; versionId: Id }; raw?: string; error?: ErrorInfo }): void {
    this.#clearTimers(job)
    const chars = extras.raw?.length ?? job.text.length
    job.phase = phase
    job.finishedSeq = ++this.#finishCount
    job.text = ''
    if (extras.target !== undefined) job.target = extras.target
    if (extras.raw !== undefined) job.raw = extras.raw
    if (extras.error !== undefined) job.error = extras.error
    this.#log.info('gen: finished', { kind: job.kind, state: phase, chars, code: extras.error?.code ?? null })
    this.#emit(this.#endEvent(job, phase))
    this.#trimFinished()
  }

  #endEvent(job: Job, phase: Exclude<Phase, 'starting' | 'streaming'>): GenerationProgress {
    const { jobId, kind } = job
    switch (phase) {
      case 'done': {
        const target = job.target ?? { id: '', versionId: '' }
        return kind === 'review'
          ? { jobId, kind, state: 'done', reviewId: target.id, versionId: target.versionId }
          : { jobId, kind, state: 'done', planId: target.id, versionId: target.versionId }
      }
      case 'parse-failed': return { jobId, kind, state: 'parse-failed', raw: job.raw ?? '' }
      case 'error': return { jobId, kind, state: 'error', error: job.error ?? { code: 'daybook/llm/failed' } }
      case 'cancelled': return { jobId, kind, state: 'cancelled' }
    }
  }

  /**
   * 结束了还没看过的任务超过上限时，丢掉最早结束的那些。不能按开始顺序（Map 的插入顺序）丢：
   * 最早开始的任务（例如等外部 Agent 交回结果的复盘）最后才结束，按开始顺序会在它刚结束时就把它丢掉，调用方事后查不到结果。
   */
  #trimFinished(): void {
    const finished = [...this.#jobs.values()].filter(job => !running(job)).sort((a, b) => a.finishedSeq - b.finishedSeq)
    for (const job of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED))) this.#jobs.delete(job.jobId)
  }

  #discard(job: Job): void {
    this.#clearTimers(job)
    this.#jobs.delete(job.jobId)
  }

  // 进度节流：第一个增量立即推，之后每个间隔最多推一次（间隔里有新增量就在间隔结束时补推）
  #scheduleProgress(job: Job): void {
    if (this.#progressIntervalMs <= 0) {
      this.#emitStreaming(job)
      return
    }
    if (job.progressTimer !== null) {
      job.progressDirty = true
      return
    }
    this.#emitStreaming(job)
    this.#cooldown(job)
  }

  #cooldown(job: Job): void {
    job.progressTimer = setTimeout(() => {
      job.progressTimer = null
      if (!job.progressDirty || job.phase !== 'streaming') return
      job.progressDirty = false
      this.#emitStreaming(job)
      this.#cooldown(job)
    }, this.#progressIntervalMs)
  }

  #emitStreaming(job: Job): void {
    this.#emit({ jobId: job.jobId, kind: job.kind, state: 'streaming', chars: job.text.length, text: job.text })
  }

  #emit(event: GenerationProgress): void {
    try {
      this.#progress(event)
    } catch (error) {
      this.#log.warn('gen: progress delivery failed', { code: codeOf(error) })
    }
  }

  #armIdle(job: Job): void {
    if (job.idleTimer !== null) clearTimeout(job.idleTimer)
    job.idleTimer = setTimeout(() => {
      job.idleTimer = null
      try {
        if (!running(job)) return
        this.#log.warn('gen: idle timeout', { kind: job.kind })
        this.#requestHostCancel(job.jobId)
        if (job.phase === 'starting') {
          // Host 一直没回复 gen.start（hub 的请求超时会先到，这里只是兜底）：结束事件等回复失败时一起丢掉
          job.pendingEnd = { jobId: job.jobId, type: 'error', error: { code: 'daybook/llm/timeout' } }
          return
        }
        this.#finishError(job, { code: 'daybook/llm/timeout' })
      } catch (error) {
        this.#log.warn('gen: idle handling failed', { code: codeOf(error) })
      }
    }, this.#idleTimeoutMs)
    // 看门狗不让进程为它多活（小程序本来就常驻，单测进程结束时也不必等它）
    job.idleTimer.unref()
  }

  #clearTimers(job: Job): void {
    if (job.idleTimer !== null) clearTimeout(job.idleTimer)
    if (job.progressTimer !== null) clearTimeout(job.progressTimer)
    job.idleTimer = null
    job.progressTimer = null
    job.progressDirty = false
  }
}
