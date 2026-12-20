// 生成任务（复盘、规划）在界面上的状态（design-spec 10.7、10.8，需求覆盖审查 11）。任务由主进程持有，和页面无关：
// 用户可以离开复盘页、规划页去改日历、记录（V-02「不阻塞」）。界面把 gen.jobs（进行中和刚结束的任务，页面重新打开时据此恢复）
// 和 gen.progress 事件合并成一张表；这个窗口发起的任务另外记下发起时的请求和它属于哪份复盘、规划：失败、取消后的「重试」
// 原样再发一次（从不自动重试，V-02），页面据此把任务挂到对应的复盘或规划上。
// 纯函数，总控、页面和测试共用。

import type { GenerationJobView, GenerationProgress } from '../../../../shared/app-api.ts'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { McpAgent } from '../../../../shared/mcp.ts'
import type { Id, MaterialRequest, PlanRequest, TokenUsage } from '../../../../shared/types.ts'

export type JobKind = 'review' | 'plan'
export type JobState = GenerationJobView['state']

/**
 * 这个窗口发起的任务的来历。reviewId、planId 为 null 是新建（完成后才有复盘、规划），否则是那一份的重新生成、修改再生成。
 * 页面重新打开后从 gen.jobs 恢复的任务没有来历（契约里没有，已提契约请求），只能在列表上显示，不能原样重试。
 */
export type JobOrigin =
  | { kind: 'review'; reviewId: Id | null; request: MaterialRequest; label: string }
  | { kind: 'plan'; planId: Id | null; request: PlanRequest; note: string }

export interface GenJob {
  jobId: string
  kind: JobKind
  state: JobState
  /** 已收到的字数（主进程计的数，以它为准）。 */
  chars: number
  /** 收到的原始输出：流式时是这个窗口收到的部分，解析失败时是主进程保留的原文。 */
  text: string
  startedAt: number
  /** 完成后的复盘或规划与版本。 */
  target: { id: Id; versionId: Id } | null
  error: ErrorInfo | null
  /** 用户看过了（主进程据此丢掉保留的原文，gen.markSeen）。 */
  seen: boolean
  origin: JobOrigin | null
  /** 外部 Agent 发起的任务：这个窗口里没有它的请求，不能重试，说明也不同于窗口重新载入。 */
  agent: McpAgent | null
}

export function isTerminal(state: JobState): boolean {
  return state !== 'streaming'
}

export function jobFromView(view: GenerationJobView, origin: JobOrigin | null = null): GenJob {
  return {
    jobId: view.jobId,
    kind: view.kind,
    state: view.state,
    chars: view.chars,
    text: view.raw ?? '',
    startedAt: view.startedAt,
    target: view.target ?? null,
    error: view.error ?? null,
    seen: view.seen,
    origin,
    agent: view.agent ?? null,
  }
}

/**
 * 合并 gen.jobs 的结果：主进程列出的以它为准，这个窗口已经有的保留收到的原文和来历；主进程没列出的本地任务照旧留着
 * （刚发起、主进程的列表还没包含它的，之后由 gen.progress 更新），用户关掉提示时才从表里去掉。
 */
export function mergeJobViews(jobs: readonly GenJob[], views: readonly GenerationJobView[]): GenJob[] {
  const byId = new Map(jobs.map(job => [job.jobId, job]))
  const merged: GenJob[] = []
  for (const view of views) {
    const local = byId.get(view.jobId)
    byId.delete(view.jobId)
    if (local === undefined) {
      merged.push(jobFromView(view))
      continue
    }
    // 本地已经结束的任务不被一份更早的列表改回进行中。
    if (isTerminal(local.state) && !isTerminal(view.state)) {
      merged.push(local)
      continue
    }
    const fresh = jobFromView(view, local.origin)
    merged.push({ ...fresh, text: view.raw ?? local.text, seen: local.seen || view.seen })
  }
  return [...merged, ...byId.values()].sort((a, b) => a.startedAt - b.startedAt)
}

/**
 * 流式进度里的正文。契约（GenerationProgress）写明 text 是到此为止的全文、chars 是它的 JS 字符串长度，所以 text 至少有 chars 长
 * 就是全文。比 chars 短的只当成新增的一段接在已有的后面：这样就算主进程以后改成只发增量也不会重复显示；页面中途打开
 * （gen.jobs 只给字数不给正文）时接不全，界面另外说明前面的没有显示。
 */
export function streamedText(previous: string, chars: number, text: string): string {
  if (text.length >= chars) return text
  return previous + text
}

export interface ProgressResult {
  jobs: GenJob[]
  /** 这次事件更新后的任务；事件被丢弃（任务已经结束后晚到的进度）时为 null。 */
  job: GenJob | null
  /** 这次事件让任务结束了（完成、解析失败、失败、取消）。 */
  finished: boolean
}

function apply(job: GenJob, event: GenerationProgress): GenJob {
  switch (event.state) {
    case 'streaming':
      return { ...job, state: 'streaming', chars: event.chars, text: streamedText(job.text, event.chars, event.text) }
    case 'done':
      return { ...job, state: 'done', target: { id: event.kind === 'review' ? event.reviewId : event.planId, versionId: event.versionId } }
    case 'parse-failed':
      return { ...job, state: 'parse-failed', text: event.raw, chars: Math.max(job.chars, event.raw.length) }
    case 'error':
      return { ...job, state: 'error', error: event.error }
    case 'cancelled':
      return { ...job, state: 'cancelled' }
  }
}

/**
 * 一条 gen.progress 事件：更新（或补上）那个任务。任务已经结束后再到的事件（取消后晚到的进度、重复的结束事件）一律丢弃：
 * 取消后不保存，界面也不能再显示成进行中（V-02）。
 */
export function applyProgress(jobs: readonly GenJob[], event: GenerationProgress, now: number): ProgressResult {
  const index = jobs.findIndex(job => job.jobId === event.jobId)
  const existing = index < 0 ? undefined : jobs[index]
  if (existing !== undefined && isTerminal(existing.state)) return { jobs: [...jobs], job: null, finished: false }
  const base: GenJob = existing ?? {
    jobId: event.jobId,
    kind: event.kind,
    state: 'streaming',
    chars: 0,
    text: '',
    startedAt: now,
    target: null,
    error: null,
    seen: false,
    origin: null,
    agent: null,
  }
  const job = apply(base, event)
  const next = index < 0 ? [...jobs, job] : jobs.map(item => (item.jobId === job.jobId ? job : item))
  return { jobs: next, job, finished: isTerminal(job.state) }
}

/** 复盘页上显示的任务：这份复盘的重新生成（这个窗口发起的），或完成后指向它、用户还没看过的。 */
export function jobsForReview(jobs: readonly GenJob[], reviewId: Id): GenJob[] {
  return jobs.filter(job => job.kind === 'review' && !job.seen
    && ((job.origin?.kind === 'review' && job.origin.reviewId === reviewId) || job.target?.id === reviewId))
}

/** 规划页上显示的任务：有 planId 时是那份规划的修改再生成，没有时是新建的和不知道属于哪份的。 */
export function jobsForPlan(jobs: readonly GenJob[], planId: Id | null): GenJob[] {
  return jobs.filter((job) => {
    if (job.kind !== 'plan' || job.seen) return false
    const origin = job.origin?.kind === 'plan' ? job.origin.planId : null
    if (planId === null) return origin === null
    return origin === planId || job.target?.id === planId
  })
}

/** 复盘列表上显示的任务：还没看过的全部复盘任务（新建的、重新生成的、页面重新打开后不知道属于哪份的）。 */
export function reviewListJobs(jobs: readonly GenJob[]): GenJob[] {
  return jobs.filter(job => job.kind === 'review' && !job.seen)
}

/** 能不能原样重试：这个窗口发起的、已经失败或取消的任务。 */
export function canRetry(job: GenJob): boolean {
  return job.origin !== null && (job.state === 'error' || job.state === 'parse-failed' || job.state === 'cancelled')
}

/**
 * 用量的显示（design-spec 10.7，审查 API G-2）：输入 = 未命中缓存的输入 + 缓存读 + 缓存写，缓存命中（缓存读）另列，
 * 输出照原数；服务方报告了合计才显示合计，不自己加，也不估算。没有用量（null）就整行不显示。
 */
export interface UsageParts {
  input: number
  cacheHit: number
  output: number
  total: number | null
}

export function usageParts(usage: TokenUsage | null): UsageParts | null {
  if (usage === null) return null
  return {
    input: usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
    cacheHit: usage.cacheReadTokens,
    output: usage.outputTokens,
    total: usage.totalTokens,
  }
}
