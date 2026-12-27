// 生成任务（需求 V-02、P-02、AT-24；design-spec 10.7「生成任务由主进程持有」、10.10；testing-plan 3、3.2 的 reviews-plans 补充、
// 第 6 节「生成期间不阻塞」）：GenerationJobs 的状态机（替身 Host）、经真实 HostHub 的连接绑定，
// 最后一组经真实的 socket 服务和 FakeHost 走一遍主进程的接线（gen.start、gen.event、gen.progress、Host 断开、生成期间照常写入）。

import { mkdirSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GenerationJobView, GenerationProgress } from '../../../src/shared/app-api.ts'
import { DaybookError } from '../../../src/shared/errors.ts'
import { placeholders } from '../../../src/shared/i18n/index.ts'
import { RPC_ERROR, type AppToHostNotifications, type AppToHostRequests, type GenStartParams } from '../../../src/shared/protocol.ts'
import { RpcError } from '../../../src/shared/rpc.ts'
import { NO_PICK } from '../../../src/shared/model-pick.ts'
import type { ReviewDetail } from '../../../src/shared/types.ts'
import { GEN_JOB_ID_PATTERN } from '../../../src/llm/gen.ts'
import {
  GenerationJobs, MAX_FINISHED, MAX_RECEIVED_CHARS, type GenDone, type GenJobRequest, type GenJobsOptions, type GenOutcome,
} from '../../../src/app/main/domain/gen-jobs.ts'
import { GEN_STRINGS } from '../../../src/app/main/domain/gen/strings.ts'
import type { CompanionExtensionHost } from '../../../src/app/main/companion.ts'
import { createGenExtension, hostSavePath, hubGenPort } from '../../../src/app/main/gen-wiring.ts'
import { HostHub, type HubConnection } from '../../../src/app/main/host-hub.ts'
import { startCompanion } from '../main/infra/companion-harness.ts'
import { MemoryLogger, trapProcessErrors, useTempDir, waitUntil } from '../main/infra/helpers.ts'
import { MODEL } from './ai/helpers.ts'
import { FakeGenPort, reviewJson, USAGE } from './gen/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('gen-jobs')

afterEach(() => {
  vi.useRealTimers()
})

interface Setup {
  port: FakeGenPort
  jobs: GenerationJobs
  progress: GenerationProgress[]
  logs: Array<{ level: string; message: string; fields: unknown }>
}

function setup(options: Partial<GenJobsOptions> = {}): Setup {
  const port = new FakeGenPort()
  const progress: GenerationProgress[] = []
  const logs: Setup['logs'] = []
  const jobs = new GenerationJobs({
    port,
    log: {
      info: (message, fields) => logs.push({ level: 'info', message, fields }),
      warn: (message, fields) => logs.push({ level: 'warn', message, fields }),
      error: (message, fields) => logs.push({ level: 'error', message, fields }),
    },
    now: () => 1_000,
    progress: (event) => {
      progress.push(event)
    },
    progressIntervalMs: 0,
    ...options,
  })
  return { port, jobs, progress, logs }
}

const STORED: GenOutcome = { kind: 'stored', target: { id: 'rev_a', versionId: 'rvv_a' } }

function job(complete: (done: GenDone) => GenOutcome = () => STORED, extra: Partial<GenJobRequest> = {}): GenJobRequest {
  return { kind: 'review', purpose: 'daybook-review', system: 'system prompt', user: 'user prompt', complete, ...extra }
}

function lastProgress(progress: GenerationProgress[]): GenerationProgress | undefined {
  return progress.at(-1)
}

describe('生成任务的状态', () => {
  it('外部 Agent 发起的任务（hostId 为 agent:<agent>）在视图里带 agent，其余没有（审查 #113）', async () => {
    const { jobs } = setup()
    const { jobId: agentJob } = await jobs.start(job(undefined, { hostId: 'agent:claude-code' }))
    const { jobId: hostJob } = await jobs.start(job(undefined, { hostId: 'host-web' }))
    expect(jobs.list().find(item => item.jobId === agentJob)?.agent).toBe('claude-code')
    expect(jobs.list().find(item => item.jobId === hostJob)).not.toHaveProperty('agent')
  })

  it('Host 接受后返回 jobId；增量累加成全文、推字数和全文；done 交给 complete 落库，结束为 done 并带复盘与版本', async () => {
    const { port, jobs, progress } = setup()
    const completed: GenDone[] = []
    const { jobId } = await jobs.start(job((done) => {
      completed.push(done)
      return STORED
    }))
    // jobId 符合 Host 的格式（src/llm/gen.ts），请求里只有用途和两段提示词
    expect(jobId).toMatch(GEN_JOB_ID_PATTERN)
    expect(port.last()).toEqual({ jobId, purpose: 'daybook-review', system: 'system prompt', user: 'user prompt' })
    expect(jobs.list()).toEqual([{ jobId, kind: 'review', state: 'streaming', chars: 0, startedAt: 1_000, seen: false }])

    port.delta(jobId, '你好')
    port.delta(jobId, 'world')
    expect(lastProgress(progress)).toEqual({ jobId, kind: 'review', state: 'streaming', chars: 7, text: '你好world' })
    expect(jobs.get(jobId)).toMatchObject({ state: 'streaming', chars: 7 })

    port.done(jobId, '你好world')
    expect(completed).toEqual([{ text: '你好world', usage: USAGE, model: MODEL }])
    expect(lastProgress(progress)).toEqual({ jobId, kind: 'review', state: 'done', reviewId: 'rev_a', versionId: 'rvv_a' })
    // 结束的任务留到看过为止（页面重新打开时据此恢复显示）
    expect(jobs.list()).toMatchObject([{ jobId, state: 'done', target: { id: 'rev_a', versionId: 'rvv_a' }, seen: false }])
    jobs.markSeen(jobId)
    expect(jobs.list()).toEqual([])
    jobs.markSeen(jobId)
  })

  it('规划的结束事件带 planId；done 没带模型时用 gen.start 回复里的模型', async () => {
    const { port, jobs, progress } = setup()
    const completed: GenDone[] = []
    const { jobId } = await jobs.start(job((done) => {
      completed.push(done)
      return { kind: 'stored', target: { id: 'pln_a', versionId: 'plv_a' } }
    }, { kind: 'plan', purpose: 'daybook-plan' }))
    port.push({ jobId, type: 'done', text: '{}', usage: null, model: null })
    expect(completed).toEqual([{ text: '{}', usage: null, model: MODEL }])
    expect(lastProgress(progress)).toEqual({ jobId, kind: 'plan', state: 'done', planId: 'pln_a', versionId: 'plv_a' })
  })

  it('Host 拒绝 gen.start（没有模型）、发送目标不在线：不留下任务，错误原样交给调用方', async () => {
    const { port, jobs, progress } = setup()
    port.refuse = new RpcError(RPC_ERROR.business, { code: 'daybook/llm/no-model' })
    await expect(jobs.start(job())).rejects.toMatchObject({ info: { code: 'daybook/llm/no-model' } })
    expect(jobs.list()).toEqual([])
    port.offline = 'offline'
    await expect(jobs.start(job())).rejects.toMatchObject({ code: 'daybook/host/offline' })
    port.offline = 'target-offline'
    expect(() => {
      jobs.ensureTarget(undefined)
    }).toThrow(DaybookError)
    expect(port.starts).toHaveLength(1)
    expect(progress).toEqual([])
  })

  it('取消：请 Host 取消，之后到达的事件一律丢弃，什么都不落库；只取消同一类的任务', async () => {
    const { port, jobs, progress } = setup()
    const complete = vi.fn(() => STORED)
    const { jobId } = await jobs.start(job(complete))
    port.delta(jobId, '已经收到的一段')
    jobs.cancel(jobId, 'plan')
    expect(jobs.get(jobId)?.state).toBe('streaming')
    jobs.cancel(jobId, 'review')
    expect(port.cancels).toEqual([jobId])
    expect(lastProgress(progress)).toEqual({ jobId, kind: 'review', state: 'cancelled' })
    port.deliverLate({ jobId, type: 'delta', text: '迟到的' })
    port.deliverLate({ jobId, type: 'done', text: '迟到的全文', usage: null, model: null })
    expect(complete).not.toHaveBeenCalled()
    expect(jobs.get(jobId)).toMatchObject({ state: 'cancelled', chars: 0 })
    expect(jobs.get(jobId)?.raw).toBeUndefined()
    jobs.cancel(jobId)
    jobs.cancel('gen-unknown')
    expect(port.cancels).toEqual([jobId])
  })

  it('解析失败：不算完成，原文留在任务里直到看过（D23）', async () => {
    const { port, jobs, progress } = setup()
    const { jobId } = await jobs.start(job(() => ({ kind: 'parse-failed' })))
    port.done(jobId, '模型没按格式写')
    expect(lastProgress(progress)).toEqual({ jobId, kind: 'review', state: 'parse-failed', raw: '模型没按格式写' })
    expect(jobs.list()).toMatchObject([{ jobId, state: 'parse-failed', raw: '模型没按格式写', chars: 7 }])
    jobs.markSeen(jobId)
    expect(jobs.get(jobId)).toBeNull()
  })

  it('失败给出可读原因；输出被截断时保留已收到的原文；不认识的错误码归为模型调用失败', async () => {
    const { port, jobs } = setup()
    const auth = await jobs.start(job())
    port.error(auth.jobId, 'daybook/llm/auth')
    expect(jobs.get(auth.jobId)).toMatchObject({ state: 'error', error: { code: 'daybook/llm/auth' } })
    expect(jobs.get(auth.jobId)?.raw).toBeUndefined()

    const truncated = await jobs.start(job())
    port.delta(truncated.jobId, '```json\n{"facts":[')
    port.error(truncated.jobId, 'daybook/llm/truncated')
    expect(jobs.get(truncated.jobId)).toMatchObject({ state: 'error', error: { code: 'daybook/llm/truncated' }, raw: '```json\n{"facts":[' })

    const odd = await jobs.start(job())
    port.error(odd.jobId, 'vendor/strange', 'SERVER')
    expect(jobs.get(odd.jobId)).toMatchObject({ state: 'error', error: { code: 'daybook/llm/failed' } })
    const failed = await jobs.start(job())
    port.error(failed.jobId, 'daybook/llm/failed', 'HTTP_418')
    expect(jobs.get(failed.jobId)?.error).toEqual({ code: 'daybook/llm/failed', detail: 'HTTP_418' })
  })

  it('落库出错（生成期间复盘被删、数据库换了）：任务失败，原文留着', async () => {
    const { port, jobs } = setup()
    const { jobId } = await jobs.start(job(() => {
      throw new DaybookError('daybook/not-found', 'review')
    }))
    port.done(jobId, '全文')
    expect(jobs.get(jobId)).toMatchObject({ state: 'error', error: { code: 'daybook/not-found', detail: 'review' }, raw: '全文' })
  })

  it('Host 回复之前到达的事件等回复之后再处理；回复失败时连同任务一起丢掉', async () => {
    const { port, jobs, progress } = setup()
    port.hold = true
    const complete = vi.fn(() => STORED)
    const starting = jobs.start(job(complete))
    await Promise.resolve()
    const jobId = port.last().jobId
    port.delta(jobId, 'ab')
    port.done(jobId, 'ab')
    expect(complete).not.toHaveBeenCalled()
    expect(progress).toEqual([])
    port.release()
    await expect(starting).resolves.toEqual({ jobId })
    expect(complete).toHaveBeenCalledTimes(1)
    expect(jobs.get(jobId)?.state).toBe('done')

    const refused = jobs.start(job(complete))
    await Promise.resolve()
    const second = port.last().jobId
    port.disconnect()
    port.refuse = new RpcError(RPC_ERROR.channelClosed, { code: 'daybook/channel/closed' })
    port.release()
    await expect(refused).rejects.toMatchObject({ info: { code: 'daybook/channel/closed' } })
    expect(jobs.get(second)).toBeNull()
    expect(complete).toHaveBeenCalledTimes(1)
  })

  it('Host 还没接受的任务不对外列出：gen.jobs、get 都看不到；Host 拒绝或超时之后什么都没留下，也没有推过任何进度', async () => {
    const { port, jobs, progress } = setup()
    port.hold = true
    const refused = jobs.start(job())
    await Promise.resolve()
    const jobId = port.last().jobId
    // 页面恰好在这时读 gen.jobs：读不到它（读到了的话，Host 随后拒绝时界面会留下一个永远「生成中」的任务）
    expect(jobs.list()).toEqual([])
    expect(jobs.get(jobId)).toBeNull()
    port.delta(jobId, '回复之前就到的一段')
    expect(jobs.list()).toEqual([])
    port.refuse = new RpcError(RPC_ERROR.timeout, { code: 'daybook/channel/timeout', detail: 'gen.start' })
    port.release()
    await expect(refused).rejects.toMatchObject({ info: { code: 'daybook/channel/timeout' } })
    expect(jobs.list()).toEqual([])
    expect(progress).toEqual([])

    // Host 接受之后才出现，带回复之前收到的部分
    const accepted = jobs.start(job())
    await Promise.resolve()
    const second = port.last().jobId
    port.delta(second, 'ab')
    expect(jobs.list()).toEqual([])
    port.release()
    await expect(accepted).resolves.toEqual({ jobId: second })
    expect(jobs.list()).toEqual([{ jobId: second, kind: 'review', state: 'streaming', chars: 2, startedAt: 1_000, seen: false }])
    expect(progress).toEqual([{ jobId: second, kind: 'review', state: 'streaming', chars: 2, text: 'ab' }])
  })

  it('Host 回复之前点了取消：回复之后立即取消，不落库', async () => {
    const { port, jobs } = setup()
    port.hold = true
    const complete = vi.fn(() => STORED)
    const starting = jobs.start(job(complete))
    await Promise.resolve()
    const jobId = port.last().jobId
    jobs.cancel(jobId)
    port.release()
    await starting
    expect(port.cancels).toEqual([jobId])
    expect(jobs.get(jobId)?.state).toBe('cancelled')
  })

  it('看门狗：连续收不到事件就请 Host 取消并以超时失败；每个事件都重新计时', async () => {
    vi.useFakeTimers()
    const { port, jobs } = setup({ idleTimeoutMs: 1_000 })
    const { jobId } = await jobs.start(job())
    await vi.advanceTimersByTimeAsync(900)
    port.delta(jobId, 'x')
    await vi.advanceTimersByTimeAsync(900)
    expect(jobs.get(jobId)?.state).toBe('streaming')
    await vi.advanceTimersByTimeAsync(200)
    expect(jobs.get(jobId)).toMatchObject({ state: 'error', error: { code: 'daybook/llm/timeout' } })
    expect(port.cancels).toEqual([jobId])
  })

  it('进度节流：第一个增量立即推，间隔里的增量合并成一次；结束事件不等节流', async () => {
    vi.useFakeTimers()
    const { port, jobs, progress } = setup({ progressIntervalMs: 100 })
    const { jobId } = await jobs.start(job())
    port.delta(jobId, 'a')
    port.delta(jobId, 'b')
    port.delta(jobId, 'c')
    expect(progress.map(p => (p.state === 'streaming' ? p.chars : p.state))).toEqual([1])
    await vi.advanceTimersByTimeAsync(100)
    expect(progress.map(p => (p.state === 'streaming' ? p.chars : p.state))).toEqual([1, 3])
    await vi.advanceTimersByTimeAsync(300)
    port.delta(jobId, 'd')
    port.done(jobId, 'abcd')
    await vi.advanceTimersByTimeAsync(300)
    expect(progress.map(p => (p.state === 'streaming' ? p.chars : p.state))).toEqual([1, 3, 4, 'done'])
  })

  it('结束了还没看过的任务最多留 MAX_FINISHED 个（丢最早的）；进行中的不受影响', async () => {
    const { port, jobs } = setup()
    const running = await jobs.start(job())
    const finished: string[] = []
    for (let i = 0; i < MAX_FINISHED + 2; i++) {
      const { jobId } = await jobs.start(job())
      port.error(jobId, 'daybook/llm/rate-limit')
      finished.push(jobId)
    }
    const listed = jobs.list().map(item => item.jobId)
    expect(listed).toHaveLength(MAX_FINISHED + 1)
    expect(listed).toContain(running.jobId)
    expect(listed).not.toContain(finished[0])
    expect(listed).not.toContain(finished[1])
    // 新的在前
    expect(listed[0]).toBe(finished.at(-1))
  })

  it('按结束先后裁剪：最早开始、最后结束的任务刚结束时不会被丢掉（审查 #137）', async () => {
    const { port, jobs } = setup()
    // 最早开始的任务（比如等外部 Agent 交回结果的复盘）最后才结束
    const slow = await jobs.start(job())
    for (let i = 0; i < MAX_FINISHED; i++) {
      const { jobId } = await jobs.start(job())
      port.error(jobId, 'daybook/llm/rate-limit')
    }
    expect(jobs.get(slow.jobId)?.state).toBe('streaming')
    port.error(slow.jobId, 'daybook/llm/rate-limit')
    // 刚结束的这个还在，丢掉的是最早结束的那个
    expect(jobs.get(slow.jobId)).toMatchObject({ state: 'error' })
    expect(jobs.list()).toHaveLength(MAX_FINISHED)
    expect(jobs.list().map(item => item.jobId)).toContain(slow.jobId)
  })

  it('累计接收超过上限：请 Host 取消，按截断失败，已收到的部分留着', async () => {
    const { port, jobs } = setup()
    const { jobId } = await jobs.start(job())
    port.delta(jobId, 'a'.repeat(10))
    port.delta(jobId, 'b'.repeat(MAX_RECEIVED_CHARS))
    expect(port.cancels).toEqual([jobId])
    const view = jobs.get(jobId)
    expect(view).toMatchObject({ state: 'error', error: { code: 'daybook/llm/truncated' }, chars: MAX_RECEIVED_CHARS })
    expect(view?.raw?.startsWith('a'.repeat(10))).toBe(true)
  })

  it('Host 回复之前就超过上限：立即请 Host 取消，等回复之后才按截断结束；回复失败时什么都不出现', async () => {
    const { port, jobs, progress } = setup()
    port.hold = true
    const accepted = jobs.start(job())
    await Promise.resolve()
    const jobId = port.last().jobId
    port.delta(jobId, 'c'.repeat(MAX_RECEIVED_CHARS + 1))
    expect(port.cancels).toEqual([jobId])
    expect(progress).toEqual([])
    expect(jobs.list()).toEqual([])
    port.release()
    await expect(accepted).resolves.toEqual({ jobId })
    expect(jobs.get(jobId)).toMatchObject({ state: 'error', error: { code: 'daybook/llm/truncated' }, chars: MAX_RECEIVED_CHARS })
    expect(progress.map(event => event.state)).toEqual(['error'])

    const refused = jobs.start(job())
    await Promise.resolve()
    const second = port.last().jobId
    port.delta(second, 'd'.repeat(MAX_RECEIVED_CHARS + 1))
    port.refuse = new RpcError(RPC_ERROR.business, { code: 'daybook/llm/no-model' })
    port.release()
    await expect(refused).rejects.toMatchObject({ info: { code: 'daybook/llm/no-model' } })
    expect(jobs.get(second)).toBeNull()
    expect(progress.map(event => event.state)).toEqual(['error'])
  })

  it('日志里只有类型、状态、字数和错误码，没有提示词和模型输出', async () => {
    const { port, jobs, logs } = setup()
    const { jobId } = await jobs.start(job(() => ({ kind: 'parse-failed' }), { system: 'SENTINEL-SYSTEM', user: 'SENTINEL-USER' }))
    port.delta(jobId, 'SENTINEL-DELTA')
    port.done(jobId, 'SENTINEL-DONE')
    const text = JSON.stringify(logs)
    for (const sentinel of ['SENTINEL-SYSTEM', 'SENTINEL-USER', 'SENTINEL-DELTA', 'SENTINEL-DONE']) expect(text).not.toContain(sentinel)
    expect(logs.map(log => log.message)).toEqual(['gen: started', 'gen: finished'])
  })
})

// ───────────────────────────── 经真实的 HostHub ─────────────────────────────

class FakeConn implements HubConnection {
  readonly requests: Array<{ method: string; params: unknown }> = []
  readonly hostVersion = '0.1.0'
  readonly hostBuild = 'build-1'
  readonly connectedAt = 1_000

  constructor(readonly id: string, readonly profile: string) {}

  request<M extends keyof AppToHostRequests>(method: M, params: AppToHostRequests[M]['params']): Promise<AppToHostRequests[M]['result']> {
    this.requests.push({ method, params })
    const result: unknown = method === 'gen.start' ? { accepted: true, model: MODEL } : {}
    return Promise.resolve(result as AppToHostRequests[M]['result'])
  }

  notify<M extends keyof AppToHostNotifications>(_method: M, _params: AppToHostNotifications[M]): void {}
}

function hubSetup(): { hub: HostHub; jobs: GenerationJobs; web: FakeConn; desktop: FakeConn } {
  let preferred: string | null = null
  const hub = new HostHub({
    app: { version: '0.1.0', build: 'build-1' },
    preferred: { get: () => preferred, set: (profile) => { preferred = profile } },
    modelPick: () => NO_PICK,
    logger: new MemoryLogger(),
  })
  const jobs = new GenerationJobs({
    port: hubGenPort(hub),
    log: { info: () => {}, warn: () => {}, error: () => {} },
    now: () => 1_000,
    progress: () => {},
    progressIntervalMs: 0,
  })
  return { hub, jobs, web: new FakeConn('host-web', 'web'), desktop: new FakeConn('host-desktop', 'desktop') }
}

describe('经真实的 HostHub（连接绑定，需求覆盖审查 17）', () => {
  it('发送目标：没有 Host 时 dsh 未运行，指定的连接不在时选定的不在线', async () => {
    const { hub, jobs, web } = hubSetup()
    await expect(jobs.start(job())).rejects.toMatchObject({ code: 'daybook/host/offline' })
    hub.attach(web)
    await expect(jobs.start(job(undefined, { hostId: 'host-gone' }))).rejects.toMatchObject({ code: 'daybook/host/target-offline' })
    await expect(jobs.start(job(undefined, { hostId: 'host-web' }))).resolves.toMatchObject({ jobId: expect.any(String) as unknown })
  })

  it('只累加发起任务的那条连接推来的事件；那条连接断开时任务以「与 dsh 的连接已断开」失败', async () => {
    const { hub, jobs, web, desktop } = hubSetup()
    hub.attach(web)
    hub.attach(desktop)
    const { jobId } = await jobs.start(job())
    expect(web.requests.map(r => r.method)).toEqual(['gen.start'])
    hub.notification('gen.event', { jobId, type: 'delta', text: 'ab' }, web)
    hub.notification('gen.event', { jobId, type: 'delta', text: 'forged' }, desktop)
    hub.notification('gen.event', { jobId, type: 'done', text: 'forged', usage: null, model: null }, desktop)
    expect(jobs.get(jobId)).toMatchObject({ state: 'streaming', chars: 2 })
    hub.detach(desktop, 'lost')
    expect(jobs.get(jobId)?.state).toBe('streaming')
    hub.detach(web, 'lost')
    expect(jobs.get(jobId)).toMatchObject({ state: 'error', error: { code: 'daybook/channel/closed' } })
  })

  it('真实 HostHub 接受空增量，重置看门狗且不改字数', async () => {
    vi.useFakeTimers()
    const { hub, jobs, web } = hubSetup()
    hub.attach(web)
    try {
      const { jobId } = await jobs.start(job())
      await vi.advanceTimersByTimeAsync(179_999)
      hub.notification('gen.event', { jobId, type: 'delta', text: '' }, web)
      await vi.advanceTimersByTimeAsync(179_999)
      expect(jobs.get(jobId)).toMatchObject({ state: 'streaming', chars: 0 })
      hub.notification('gen.event', { jobId, type: 'done', text: '完整输出', usage: null, model: null }, web)
      expect(jobs.get(jobId)?.state).toBe('done')
    } finally {
      jobs.reset()
    }
  })

  it('取消经 hub 发 gen.cancel，之后同名的事件丢弃', async () => {
    const { hub, jobs, web } = hubSetup()
    hub.attach(web)
    const complete = vi.fn(() => STORED)
    const { jobId } = await jobs.start(job(complete))
    jobs.cancel(jobId)
    await waitUntil(() => web.requests.some(r => r.method === 'gen.cancel'))
    expect(web.requests.at(-1)).toEqual({ method: 'gen.cancel', params: { jobId } })
    hub.notification('gen.event', { jobId, type: 'done', text: 'late', usage: null, model: null }, web)
    expect(complete).not.toHaveBeenCalled()
    expect(jobs.get(jobId)?.state).toBe('cancelled')
  })
})

// ───────────────────────────── 文案与保存对话框 ─────────────────────────────

describe('复盘与规划的文案字典、保存对话框', () => {
  it('中英两份键一致、同一键的占位符一致、没有空串', () => {
    expect(Object.keys(GEN_STRINGS.en).sort()).toEqual(Object.keys(GEN_STRINGS.zh).sort())
    for (const key of Object.keys(GEN_STRINGS.zh) as Array<keyof typeof GEN_STRINGS.zh>) {
      expect(GEN_STRINGS.zh[key], key).not.toBe('')
      expect(GEN_STRINGS.en[key], key).not.toBe('')
      expect(placeholders(GEN_STRINGS.en[key]), key).toEqual(placeholders(GEN_STRINGS.zh[key]))
    }
  })

  it('导出对话框走平台层的保存框（和数据导出同一条路，「文稿」目录兜底与父窗口都在那里）：只列 .md；取消时为 null', async () => {
    const harness = await startCompanion(tempDir())
    try {
      let captured: CompanionExtensionHost | null = null
      harness.companion.extend((host) => {
        captured = host
        return {}
      })
      const host = captured as CompanionExtensionHost | null
      expect(host).not.toBeNull()
      const choose = hostSavePath(host!)
      const request = { title: '导出复盘', message: '可能含敏感工作内容', defaultName: 'daybook-review-2026-11-11.md', filterName: 'Markdown' }
      harness.platform.saveAnswers.push('/Users/someone/Documents/r.md')
      await expect(choose(request)).resolves.toBe('/Users/someone/Documents/r.md')
      expect(harness.platform.saveDialogs[0]?.request).toEqual({
        title: '导出复盘',
        message: '可能含敏感工作内容',
        defaultName: 'daybook-review-2026-11-11.md',
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      })
      await expect(choose(request)).resolves.toBeNull()
      expect(harness.platform.saveDialogs).toHaveLength(2)
    } finally {
      await harness.close()
    }
  })
})

// ───────────────────────────── 接进主进程 ─────────────────────────────

describe('接进主进程（真实的 socket 服务、FakeHost）', () => {
  const output = {
    goal: { text: '验证方案', missing: false },
    facts: [],
    practices: [],
    explanations: [{ text: '材料不足', kind: 'unknown', sources: [] }],
    questions: [],
    nextSteps: [{ text: '先写评价标准' }],
    statsQuoted: [],
  }

  it('gen.start 发给选定的 Host；进度和结束推给主窗口；生成在途时记录、日历照常写入；Host 断开时在途任务失败', async () => {
    const harness = await startCompanion(tempDir())
    try {
      harness.companion.extend(host => createGenExtension(host, { chooseSavePath: async () => null, timings: { progressIntervalMs: 0 } }))
      const web = await harness.connect({ profile: 'web' })
      const starts: GenStartParams[] = []
      web.handle('gen.start', (params) => {
        starts.push(params)
        return { accepted: true, model: MODEL }
      })
      web.handle('gen.cancel', () => ({}))
      const { project } = await harness.ok<{ project: { id: string } }>('projects.create', { name: '论文实验', intent: '验证方案' })
      const task = await harness.ok<{ id: string }>('tasks.create', { title: '实现最小对照', projectId: project.id })
      await harness.ok('entries.create', { body: 'SENTINEL 评价标准还没定', target: { kind: 'task', id: task.id } })
      const scope = { kind: 'project', projectId: project.id }

      const { jobId } = await harness.ok<{ jobId: string }>('reviews.generate', { scope, exclusions: [], excludeTypes: [], truncate: false })
      expect(starts.map(s => [s.jobId, s.purpose])).toEqual([[jobId, 'daybook-review']])
      expect(starts[0]?.user).toContain('SENTINEL 评价标准还没定')
      web.peer.notify('gen.event', { jobId, type: 'delta', text: '```json' })
      const main = harness.platform.window('main')
      await waitUntil(() => main.sentOf('gen.progress').length === 1)
      expect(main.sentOf('gen.progress')).toEqual([{ jobId, kind: 'review', state: 'streaming', chars: 7, text: '```json' }])

      // 生成在途：记录、日历、任务照常写入（testing-plan 第 6 节「生成期间不阻塞」）
      const started = performance.now()
      await harness.ok('entries.create', { body: '生成期间写的一条', target: { kind: 'task', id: task.id } })
      const day = Date.UTC(2026, 10, 12, 1, 0)
      await harness.ok('blocks.create', { draft: { kind: 'routine', taskId: null, title: '周会', startAt: day, endAt: day + 3_600_000, note: '' }, acceptOverlap: false })
      await harness.ok('tasks.update', { id: task.id, description: '改说明' })
      expect(performance.now() - started).toBeLessThan(2_000)
      expect(await harness.ok<GenerationJobView[]>('gen.jobs')).toMatchObject([{ jobId, kind: 'review', state: 'streaming' }])

      web.peer.notify('gen.event', { jobId, type: 'done', text: reviewJson(output), usage: USAGE, model: null })
      await waitUntil(() => main.sentOf('gen.progress').length === 2)
      const done = main.sentOf('gen.progress')[1] as Extract<GenerationProgress, { state: 'done'; kind: 'review' }>
      expect(done).toMatchObject({ jobId, kind: 'review', state: 'done' })
      const review = await harness.ok<ReviewDetail>('reviews.get', { id: done.reviewId })
      expect(review).toMatchObject({ summary: { status: 'draft', versionCount: 1 }, version: { model: MODEL, usage: USAGE, output: { nextSteps: [{ text: '先写评价标准' }] } } })
      await harness.ok('gen.markSeen', { jobId })
      expect(await harness.ok('gen.jobs')).toEqual([])

      // 重新生成，Host 中途断开：在途的任务以「与 dsh 的连接已断开」失败，旧版本不变
      const second = await harness.ok<{ jobId: string }>('reviews.generate', { scope, exclusions: [], excludeTypes: [], truncate: false, reviewId: done.reviewId })
      web.peer.notify('gen.event', { jobId: second.jobId, type: 'delta', text: 'partial' })
      await waitUntil(() => main.sentOf('gen.progress').length === 3)
      await web.close()
      await waitUntil(() => main.sentOf('gen.progress').length === 4)
      expect(main.sentOf('gen.progress')[3]).toEqual({ jobId: second.jobId, kind: 'review', state: 'error', error: { code: 'daybook/channel/closed' } })
      expect(await harness.ok<GenerationJobView[]>('gen.jobs')).toMatchObject([{ jobId: second.jobId, state: 'error', error: { code: 'daybook/channel/closed' } }])
      expect((await harness.ok<ReviewDetail>('reviews.get', { id: done.reviewId })).versions).toHaveLength(1)
      // 没有 Host 时发不出去，不留下任务
      await expect(harness.call('reviews.generate', { scope, exclusions: [], excludeTypes: [], truncate: false }))
        .resolves.toMatchObject({ ok: false, error: { code: 'daybook/host/offline' } })
      expect(harness.logger.dump()).not.toContain('SENTINEL')
    } finally {
      await harness.close()
    }
  })

  it('规划经主进程：预览、生成、确认所选，新块出现在日历上（来源 AI）；解析失败的原文不进日志', async () => {
    const harness = await startCompanion(tempDir())
    try {
      harness.companion.extend(host => createGenExtension(host, { chooseSavePath: async () => null, timings: { progressIntervalMs: 0 } }))
      const web = await harness.connect({ profile: 'web' })
      const starts: GenStartParams[] = []
      web.handle('gen.start', (params) => {
        starts.push(params)
        return { accepted: true, model: MODEL }
      })
      const task = await harness.ok<{ id: string }>('tasks.create', { title: '实现最小对照' })
      const request = {
        horizon: 'day', startDate: '2026-11-12', windows: [{ date: '2026-11-12', start: '09:00', end: '12:00' }], taskIds: [task.id],
        includeEntries: false, exclusions: [], truncate: false,
      }
      const preview = await harness.ok<{ groups: Array<{ type: string; items: unknown[] }> }>('plans.preview', { request })
      expect(preview.groups.find(group => group.type === 'task')?.items).toHaveLength(1)
      await expect(harness.call('plans.generate', { request: { ...request, windows: [] } }))
        .resolves.toMatchObject({ ok: false, error: { code: 'daybook/plan/no-windows' } })

      const main = harness.platform.window('main')
      const failed = await harness.ok<{ jobId: string }>('plans.generate', { request })
      web.peer.notify('gen.event', { jobId: failed.jobId, type: 'done', text: 'SENTINEL-RAW 不是规划', usage: null, model: null })
      await waitUntil(() => main.sentOf('gen.progress').length === 1)
      expect(main.sentOf('gen.progress')[0]).toEqual({ jobId: failed.jobId, kind: 'plan', state: 'parse-failed', raw: 'SENTINEL-RAW 不是规划' })
      expect(harness.logger.dump()).not.toContain('SENTINEL-RAW')

      const { jobId } = await harness.ok<{ jobId: string }>('plans.generate', { request })
      expect(starts.at(-1)?.purpose).toBe('daybook-plan')
      const plan = { blocks: [{ taskId: task.id, newTaskIndex: -1, start: '2026-11-12T09:30', end: '2026-11-12T11:00', reason: '上午整块', assumptions: [], sources: [] }] }
      web.peer.notify('gen.event', { jobId, type: 'done', text: `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``, usage: null, model: null })
      await waitUntil(() => main.sentOf('gen.progress').length === 2)
      const done = main.sentOf('gen.progress')[1] as Extract<GenerationProgress, { state: 'done'; kind: 'plan' }>
      const detail = await harness.ok<{ version: { id: string; checks: Array<{ errors: unknown[]; warnings: unknown[] }> } }>('plans.get', { id: done.planId })
      expect(detail.version.checks).toEqual([expect.objectContaining({ errors: [], warnings: [] })])
      const outcomes = await harness.ok<Array<{ ok: boolean }>>('plans.confirmSelected', { versionId: detail.version.id, items: [{ kind: 'block', index: 0 }] })
      expect(outcomes.map(outcome => outcome.ok)).toEqual([true])
      const calendar = await harness.ok<{ blocks: Array<{ block: { taskId: string; source: string } }> }>('blocks.range', {
        from: Date.UTC(2026, 10, 11, 16, 0), to: Date.UTC(2026, 10, 12, 16, 0),
      })
      expect(calendar.blocks.map(item => [item.block.taskId, item.block.source])).toEqual([[task.id, 'ai']])
      // 规划的建议不算进待确认数
      expect(await harness.ok('proposals.count')).toEqual({ pending: 0 })
      expect(await harness.ok<Array<{ id: string }>>('plans.list')).toHaveLength(1)
    } finally {
      await harness.close()
    }
  })

  it('数据库打不开时复盘、规划方法报数据不可用；生成任务的列表照常', async () => {
    const harness = await startCompanion(tempDir(), {
      before: (paths) => {
        // 把数据库文件换成一个目录：SQLite 打不开它，小程序照常运行（7.1）
        mkdirSync(paths.dbFile, { recursive: true })
      },
    })
    try {
      harness.companion.extend(host => createGenExtension(host, { chooseSavePath: async () => null }))
      await expect(harness.call('reviews.list', {})).resolves.toMatchObject({ ok: false, error: { code: 'daybook/db/unavailable' } })
      await expect(harness.call('plans.list', {})).resolves.toMatchObject({ ok: false, error: { code: 'daybook/db/unavailable' } })
      await expect(harness.ok('gen.jobs')).resolves.toEqual([])
      await expect(harness.ok('gen.markSeen', { jobId: 'gen-x' })).resolves.toEqual({})
      await expect(harness.call('gen.markSeen', { jobId: 42 })).resolves.toMatchObject({ ok: false, error: { code: 'daybook/invalid-params' } })
    } finally {
      await harness.close()
    }
  })
})
