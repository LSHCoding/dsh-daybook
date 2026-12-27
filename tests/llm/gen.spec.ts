// 模型生成代理（src/llm/gen.ts）的行为测试：模拟的 llm 由测试逐块喂数据，计时器全部用假计时器。
// 受控的假流、假 llm 和 tick 改编自 dsh-promptx 的 tests/optimize/service.spec.ts（同一维护者）。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createGenService,
  GEN_DELTA_FLUSH_MS,
  GEN_IDLE_TIMEOUT_MS,
  GEN_MAX_OUTPUT_CHARS,
  GEN_MAX_PROMPT_CHARS,
  GEN_MAX_TOKENS,
} from '../../src/llm/gen.ts'
import type { GenService } from '../../src/llm/gen.ts'
import { MODEL_NAME_TIMEOUT_MS } from '../../src/llm/model-name.ts'
import type { GenDefaultModel, GenLlm, GenLogger, GenModelSelection, GenStreamRequest, ModelLookup } from '../../src/llm/types.ts'
import type { AppConnection } from '../../src/link.ts'
import { DaybookError } from '../../src/shared/errors.ts'
import { PLAN_MAX_TOKENS } from '../../src/shared/prompts/plan.ts'
import { REVIEW_MAX_TOKENS } from '../../src/shared/prompts/review.ts'
import { MAX_FRAME_BYTES } from '../../src/shared/protocol.ts'
import type { GenEvent, GenStartParams } from '../../src/shared/protocol.ts'
import { GenerationJobs, IDLE_TIMEOUT_MS } from '../../src/app/main/domain/gen-jobs.ts'
import type { GenerationProgress } from '../../src/shared/app-api.ts'
import { KIMI, modelLookup } from './models.ts'

// ───────────────────────────── 未处理的异常 ─────────────────────────────

// Host 里任何未处理的拒绝、计时器回调里的异常都会让整个 dsh 退出，测试里一旦出现就判失败。
const unexpected: unknown[] = []
const trap = (error: unknown) => {
  unexpected.push(error)
}

beforeEach(() => {
  unexpected.length = 0
  process.on('unhandledRejection', trap)
  process.on('uncaughtException', trap)
  vi.useFakeTimers()
})

afterEach(async () => {
  // 每个测试结束时任务都已结束（完成、失败、取消或 abortAll），不该留下任何计时器：空闲超时、增量合并、开始读流、取显示名。
  // 先记下再断言：afterEach 里的断言失败会跳过后面的清理，异常监听就漏到下一个测试里去了。
  const timersLeft = vi.getTimerCount()
  vi.useRealTimers()
  // 给迟到的拒绝一个机会冒出来。
  await new Promise(resolve => setImmediate(resolve))
  process.off('unhandledRejection', trap)
  process.off('uncaughtException', trap)
  expect(unexpected).toEqual([])
  expect(timersLeft).toBe(0)
})

// ───────────────────────────── 模拟的 llm 服务 ─────────────────────────────

/**
 * 由测试逐块喂数据的流。默认像 dsh-llm 一样理会 AbortSignal：中止后以 ABORTED 的 aborted finish 结束；
 * ignoreAbort 时不理会中止，继续吐测试喂进来的块（用来验证迟到的块被丢弃）。
 */
class ControlledStream {
  readonly #queue: unknown[] = []
  #wake: (() => void) | null = null
  #ended = false
  #aborted = false
  /** 迭代器已结束（正常结束或被调用方 return()）。 */
  closed = false
  ignoreAbort = false

  constructor(signal: AbortSignal | undefined) {
    signal?.addEventListener('abort', () => {
      this.#aborted = true
      this.#notify()
    })
  }

  push(...chunks: unknown[]): void {
    this.#queue.push(...chunks)
    this.#notify()
  }

  text(...parts: string[]): void {
    this.push(...parts.map(text => ({ type: 'text-delta', index: 0, text })))
  }

  reasoning(text: string): void {
    this.push({ type: 'reasoning-delta', index: 1, text })
  }

  usage(usage: Record<string, number>): void {
    this.push({ type: 'usage', usage })
  }

  finish(kind: 'stop' | 'max-tokens' | 'tool-calls' = 'stop'): void {
    this.push({ type: 'finish', reason: { kind } })
  }

  fail(code: string, message = `${code} failure`, kind: 'error' | 'aborted' = 'error'): void {
    this.push({ type: 'finish', reason: { kind, failure: { code, message } } })
  }

  end(): void {
    this.#ended = true
    this.#notify()
  }

  #notify(): void {
    const wake = this.#wake
    this.#wake = null
    wake?.()
  }

  async *iterate(): AsyncGenerator {
    try {
      for (;;) {
        const next = this.#queue.shift()
        if (next !== undefined) {
          yield next
          continue
        }
        if (this.#ended) return
        if (this.#aborted && !this.ignoreAbort) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
          return
        }
        await new Promise<void>((resolve) => {
          this.#wake = resolve
        })
      }
    } finally {
      this.closed = true
    }
  }
}

class FakeLlm implements GenLlm {
  readonly calls: GenStreamRequest[] = []
  readonly streams: ControlledStream[] = []
  /** 有值时用它的结果（模拟同步抛出或自定义的流）。 */
  override: ((request: GenStreamRequest) => AsyncIterable<unknown>) | undefined
  ignoreAbort = false
  modelInfo: (provider: string, model: string, signal?: AbortSignal) => Promise<unknown> = () => Promise.resolve({ name: 'DeepSeek V4 Flash' })
  /** 每次取显示名时拿到的 signal：任务结束时这个查询要被中止。 */
  readonly lookupSignals: AbortSignal[] = []

  stream(request: GenStreamRequest): AsyncIterable<unknown> {
    this.calls.push(request)
    if (this.override !== undefined) return this.override(request)
    const stream = new ControlledStream(request.signal)
    stream.ignoreAbort = this.ignoreAbort
    this.streams.push(stream)
    return stream.iterate()
  }

  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<unknown> {
    if (signal !== undefined) this.lookupSignals.push(signal)
    return this.modelInfo(provider, model, signal)
  }

  lastLookupSignal(): AbortSignal {
    const signal = this.lookupSignals.at(-1)
    if (signal === undefined) throw new Error('no model name lookup yet')
    return signal
  }

  last(): ControlledStream {
    const stream = this.streams.at(-1)
    if (stream === undefined) throw new Error('no stream yet')
    return stream
  }

  lastSignal(): AbortSignal {
    const signal = this.calls.at(-1)?.signal
    if (signal === undefined) throw new Error('no request yet')
    return signal
  }
}

// ───────────────────────────── 模拟的连接 ─────────────────────────────

interface FakeConnection {
  connection: AppConnection
  events: GenEvent[]
  close(): void
}

let nextConnectionId = 1

function fakeConnection(receive?: (event: GenEvent) => void): FakeConnection {
  const controller = new AbortController()
  const events: GenEvent[] = []
  const connection: AppConnection = {
    id: nextConnectionId++,
    signal: controller.signal,
    app: { appVersion: '0.1.0', appBuild: 'test', instanceId: 'test-instance', pid: null },
    request: () => Promise.reject(new Error('not used in these tests')),
    notify: (method, params) => {
      // 和真实连接一样：断开后发的通知静默丢弃。
      if (controller.signal.aborted) return
      if (method === 'gen.event') {
        const event = structuredClone(params as GenEvent)
        events.push(event)
        receive?.(event)
      }
    },
  }
  return {
    connection,
    events,
    close: () => {
      controller.abort()
    },
  }
}

// ───────────────────────────── 组装 ─────────────────────────────

const SELECTION: GenModelSelection = { provider: 'deepseek', model: 'deepseek-v4-flash' }

interface Harness {
  service: GenService
  llm: FakeLlm
  logs: unknown[][]
  config: { llm: boolean; defaults: GenDefaultModel | undefined; models: ModelLookup }
  a: FakeConnection
  b: FakeConnection
}

function setup(selection: GenModelSelection = SELECTION): Harness {
  const llm = new FakeLlm()
  const logs: unknown[][] = []
  const record = (...args: unknown[]) => {
    logs.push(args)
  }
  const logger: GenLogger = { debug: record, info: record, warn: record }
  const config: Harness['config'] = { llm: true, defaults: { currentSelection: () => ({ ...selection }) }, models: modelLookup(null) }
  const service = createGenService({
    getLlm: () => (config.llm ? llm : undefined),
    getDefaultModel: () => config.defaults,
    models: { get: () => config.models.get(), reasoning: ref => config.models.reasoning(ref) },
    logger,
  })
  return { service, llm, logs, config, a: fakeConnection(), b: fakeConnection() }
}

function params(overrides: Partial<GenStartParams> = {}): GenStartParams {
  return { jobId: 'job_1', purpose: 'daybook-review', system: '只输出一个 json 代码块', user: '材料包', ...overrides }
}

/** 推进假计时器并让微任务跑完（async generator 的每一块都要经过好几次微任务）。 */
async function tick(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

/** 在 connection 上开始一个任务，并让读流开始（读流推迟到下一个宏任务）。 */
async function start(h: Harness, connection: FakeConnection = h.a, overrides: Partial<GenStartParams> = {}) {
  const result = await h.service.handlers['gen.start'](params(overrides), connection.connection)
  await tick()
  return result
}

function cancel(h: Harness, connection: FakeConnection, jobId = 'job_1') {
  return h.service.handlers['gen.cancel']({ jobId }, connection.connection)
}

async function expectDaybookError(promise: Promise<unknown>, code: string): Promise<DaybookError> {
  const error: unknown = await promise.then(
    () => null,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(DaybookError)
  expect((error as DaybookError).code).toBe(code)
  return error as DaybookError
}

// ───────────────────────────── 测试 ─────────────────────────────

describe('gen.start：请求组装', () => {
  it('用默认模型、系统说明、唯一一条用户消息、按用途的 maxTokens 和 purpose 调用 llm.stream', async () => {
    const h = setup({ provider: 'p', model: 'm', reasoningEffort: 'high' })
    const result = await start(h)
    expect(result).toEqual({ accepted: true, model: { provider: 'p', model: 'm', name: 'm' } })
    expect(h.llm.calls).toHaveLength(1)
    const request = h.llm.calls[0]!
    expect(request.provider).toBe('p')
    expect(request.model).toBe('m')
    expect(request.reasoningEffort).toBe('high')
    expect(request.system).toBe('只输出一个 json 代码块')
    expect(request.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: '材料包' }] }])
    expect(request.maxTokens).toBe(REVIEW_MAX_TOKENS)
    expect(request.purpose).toBe('daybook-review')
    expect(request.signal).toBeInstanceOf(AbortSignal)
    expect(request.signal?.aborted).toBe(false)
    h.service.abortAll()
  })

  it('规划用 PLAN_MAX_TOKENS；默认模型没有 reasoningEffort 时请求里也没有这个字段', async () => {
    const h = setup()
    await start(h, h.a, { purpose: 'daybook-plan' })
    const request = h.llm.calls[0]!
    expect(request.maxTokens).toBe(PLAN_MAX_TOKENS)
    expect(request.purpose).toBe('daybook-plan')
    expect(Object.hasOwn(request, 'reasoningEffort')).toBe(false)
    expect(GEN_MAX_TOKENS).toEqual({ 'daybook-review': 16_000, 'daybook-plan': 12_000 })
    h.service.abortAll()
  })

  it('回复总在这个任务的任何 gen.event 之前：读流推迟到下一个宏任务', async () => {
    const h = setup()
    // 一开始就吐出全部内容的流：如果读流不推迟，delta、done 会在几个微任务之内发出。
    h.llm.override = () => (async function* () {
      yield { type: 'text-delta', index: 0, text: '{}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
    const reply = (async () => {
      const result = await h.service.handlers['gen.start'](params(), h.a.connection)
      // RPC 层和 Host 的组装可能再隔若干个微任务才把回复写出去。
      for (let i = 0; i < 50; i++) await Promise.resolve()
      return { result, eventsBeforeReply: h.a.events.length }
    })()
    await tick()
    const { result, eventsBeforeReply } = await reply
    expect(result.accepted).toBe(true)
    expect(eventsBeforeReply).toBe(0)
    expect(h.a.events.map(event => event.type)).toEqual(['delta', 'done'])
  })

  it('时间参数与 design-spec 10.10 一致', () => {
    expect(GEN_DELTA_FLUSH_MS).toBe(100)
    expect(GEN_IDLE_TIMEOUT_MS).toBe(90_000)
    expect(MODEL_NAME_TIMEOUT_MS).toBe(5_000)
  })
})

describe('gen.event：增量、完成与用量', () => {
  it('text-delta 每 100 ms 合并推一次；推理正文不转发', async () => {
    const h = setup()
    await start(h)
    const stream = h.llm.last()
    stream.reasoning('先想一想')
    stream.text('一', '二')
    await tick()
    expect(h.a.events).toEqual([])
    await tick(GEN_DELTA_FLUSH_MS - 1)
    expect(h.a.events).toEqual([])
    await tick(1)
    expect(h.a.events).toEqual([{ jobId: 'job_1', type: 'delta', text: '一二' }])

    stream.text('三')
    stream.reasoning('再想一想')
    stream.text('四')
    await tick(GEN_DELTA_FLUSH_MS)
    expect(h.a.events.at(-1)).toEqual({ jobId: 'job_1', type: 'delta', text: '三四' })
    expect(h.a.events).toHaveLength(2)
    expect(JSON.stringify(h.a.events)).not.toContain('想一想')
    h.service.abortAll()
  })

  it('stop：先推完攒下的增量，再推 done（全文、原样的用量、显示名），任务随即被忘掉、计时器全部清掉', async () => {
    const h = setup()
    await start(h)
    const stream = h.llm.last()
    stream.text('{"goal":', '1}')
    stream.usage({ inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 10, outputTokens: 50, totalTokens: 1060 })
    stream.finish()
    await tick()
    expect(h.a.events).toEqual([
      { jobId: 'job_1', type: 'delta', text: '{"goal":1}' },
      {
        jobId: 'job_1',
        type: 'done',
        text: '{"goal":1}',
        // dsh 的计数原样转交：inputTokens 只是未命中缓存的输入，界面自己相加，这里加了就算两遍。
        usage: { inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 10, outputTokens: 50, totalTokens: 1060 },
        model: { provider: 'deepseek', model: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
      },
    ])
    expect(h.service.activeJobs()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(stream.closed).toBe(true)
    // 正常结束不中止请求。
    expect(h.llm.lastSignal().aborted).toBe(false)
  })

  it('没有 totalTokens 时合计为 null（不拿各项相加补）、缺的缓存字段按 0；没有 usage 块时 usage 为 null', async () => {
    const h = setup()
    await start(h)
    h.llm.last().text('{}')
    h.llm.last().usage({ inputTokens: 10, cacheReadTokens: 4, outputTokens: 5 })
    h.llm.last().finish()
    await tick()
    expect(h.a.events.at(-1)).toMatchObject({
      type: 'done',
      usage: { inputTokens: 10, cacheReadTokens: 4, cacheWriteTokens: 0, outputTokens: 5, totalTokens: null },
    })

    await start(h, h.a, { jobId: 'job_2' })
    h.llm.last().text('{}')
    h.llm.last().finish()
    await tick()
    expect(h.a.events.at(-1)).toMatchObject({ jobId: 'job_2', type: 'done', usage: null })
  })

  it('用量取最后一个合法的 usage 块；不合法的块不覆盖前面的', async () => {
    const h = setup()
    await start(h)
    h.llm.last().text('{}')
    h.llm.last().usage({ inputTokens: 1, outputTokens: 1 })
    h.llm.last().usage({ inputTokens: 10, cacheWriteTokens: 2, outputTokens: 5, totalTokens: 17 })
    h.llm.last().usage({ inputTokens: 10, cacheReadTokens: -3, outputTokens: 5 })
    h.llm.last().finish()
    await tick()
    expect(h.a.events.at(-1)).toMatchObject({
      type: 'done',
      usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 2, outputTokens: 5, totalTokens: 17 },
    })
  })

  it('done 事件最坏情况下也装得进一帧（MAX_FRAME_BYTES）', () => {
    // JSON 里一个 UTF-16 码元最多编成 6 字节：控制字符和孤立的代理项都写成 \u 加四位十六进制。
    // 用 fromCharCode 拼，不在源码里写转义（工具写文件时可能把转义解码成真的字符）。
    const worst = String.fromCharCode(1, 0xd800).repeat(GEN_MAX_OUTPUT_CHARS / 2)
    expect(worst).toHaveLength(GEN_MAX_OUTPUT_CHARS)
    const done: GenEvent = {
      jobId: 'j'.repeat(100),
      type: 'done',
      text: worst,
      usage: { inputTokens: 1e9, cacheReadTokens: 1e9, cacheWriteTokens: 1e9, outputTokens: 1e9, totalTokens: 4e9 },
      model: { provider: 'p'.repeat(200), model: 'm'.repeat(200), name: 'n'.repeat(200) },
    }
    const frame = `${JSON.stringify({ jsonrpc: '2.0', method: 'gen.event', params: done })}\n`
    expect(Buffer.byteLength(frame)).toBeGreaterThan(GEN_MAX_OUTPUT_CHARS * 6)
    expect(Buffer.byteLength(frame)).toBeLessThan(MAX_FRAME_BYTES)
  })

  it('tool-calls 和不认识的结束原因：有正文就按完成处理', async () => {
    const h = setup()
    await start(h)
    h.llm.last().text('{}')
    h.llm.last().finish('tool-calls')
    await tick()
    expect(h.a.events.at(-1)).toMatchObject({ type: 'done', text: '{}' })

    await start(h, h.a, { jobId: 'job_2' })
    h.llm.last().text('{}')
    h.llm.last().push({ type: 'finish', reason: { kind: 'content-filter' } })
    await tick()
    expect(h.a.events.at(-1)).toMatchObject({ jobId: 'job_2', type: 'done', text: '{}' })
  })

  it('显示名取不到时用模型 id；取名最多等 5 秒', async () => {
    const h = setup()
    h.llm.modelInfo = () => Promise.reject(new Error('lookup failed'))
    await start(h)
    h.llm.last().text('{}')
    h.llm.last().finish()
    await tick()
    expect(h.a.events.at(-1)).toMatchObject({ type: 'done', model: { name: 'deepseek-v4-flash' } })

    h.llm.modelInfo = () => new Promise(() => {})
    await start(h, h.a, { jobId: 'job_2' })
    h.llm.last().text('{}')
    h.llm.last().finish()
    await tick()
    // 增量已经推出，done 在等显示名。
    expect(h.a.events.at(-1)).toMatchObject({ jobId: 'job_2', type: 'delta' })
    await tick(MODEL_NAME_TIMEOUT_MS)
    expect(h.a.events.at(-1)).toMatchObject({ jobId: 'job_2', type: 'done', model: { name: 'deepseek-v4-flash' } })
    expect(h.service.activeJobs()).toBe(0)
  })

  it('max-tokens：推完已收到的增量后推 daybook/llm/truncated', async () => {
    const h = setup()
    await start(h)
    h.llm.last().text('{"facts":[')
    h.llm.last().finish('max-tokens')
    await tick()
    expect(h.a.events).toEqual([
      { jobId: 'job_1', type: 'delta', text: '{"facts":[' },
      { jobId: 'job_1', type: 'error', error: { code: 'daybook/llm/truncated' } },
    ])
    expect(h.service.activeJobs()).toBe(0)
  })

  it('stop 但正文为空白或只有推理内容：daybook/llm/empty-response', async () => {
    const h = setup()
    await start(h)
    h.llm.last().reasoning('只想不说')
    h.llm.last().finish()
    await tick()
    expect(h.a.events).toEqual([{ jobId: 'job_1', type: 'error', error: { code: 'daybook/llm/empty-response' } }])

    await start(h, h.a, { jobId: 'job_2' })
    h.llm.last().text(' \n ')
    h.llm.last().finish()
    await tick()
    expect(h.a.events.at(-1)).toEqual({ jobId: 'job_2', type: 'error', error: { code: 'daybook/llm/empty-response' } })
  })

  it('流没有 finish 就结束：有正文按完成处理，没有正文按没有返回内容', async () => {
    const h = setup()
    await start(h)
    h.llm.last().text('{}')
    h.llm.last().end()
    await tick()
    expect(h.a.events.at(-1)).toMatchObject({ type: 'done', text: '{}' })

    await start(h, h.a, { jobId: 'job_2' })
    h.llm.last().end()
    await tick()
    expect(h.a.events.at(-1)).toEqual({ jobId: 'job_2', type: 'error', error: { code: 'daybook/llm/empty-response' } })
  })

  it('累计输出超过上限：推完已收到的部分，中止请求，按截断失败', async () => {
    const h = setup()
    await start(h)
    h.llm.last().text('x'.repeat(GEN_MAX_OUTPUT_CHARS))
    h.llm.last().text('y')
    await tick()
    expect(h.a.events).toHaveLength(2)
    expect(h.a.events[0]).toMatchObject({ type: 'delta' })
    expect((h.a.events[0] as { text: string }).text).toHaveLength(GEN_MAX_OUTPUT_CHARS)
    expect(h.a.events[1]).toEqual({ jobId: 'job_1', type: 'error', error: { code: 'daybook/llm/truncated' } })
    expect(h.llm.lastSignal().aborted).toBe(true)
    expect(h.service.activeJobs()).toBe(0)
  })
})

describe('超时', () => {
  it('连续 90 秒收不到任何块：中止请求、推 daybook/llm/timeout，之后迟到的块丢弃', async () => {
    const h = setup()
    h.llm.ignoreAbort = true
    await start(h)
    h.llm.last().text('部分')
    await tick(GEN_IDLE_TIMEOUT_MS - 1)
    expect(h.a.events).toEqual([{ jobId: 'job_1', type: 'delta', text: '部分' }])
    expect(h.llm.lastSignal().aborted).toBe(false)
    await tick(1)
    expect(h.a.events.at(-1)).toEqual({ jobId: 'job_1', type: 'error', error: { code: 'daybook/llm/timeout' } })
    expect(h.llm.lastSignal().aborted).toBe(true)
    expect(h.service.activeJobs()).toBe(0)
    // 不理会中止的流还挂着，但这个任务的计时器已经一个不剩。
    expect(vi.getTimerCount()).toBe(0)

    h.llm.last().text('迟到的块')
    h.llm.last().finish()
    await tick(GEN_DELTA_FLUSH_MS * 10)
    expect(h.a.events).toHaveLength(2)
    expect(h.llm.last().closed).toBe(true)
  })

  it.each(['done', 'cancelled'] as const)('240 秒持续推理：小程序不中止，之后可正常 %s', async (finish) => {
    const h = setup()
    let receive: ((event: GenEvent) => void) | undefined
    const wire = fakeConnection(event => receive?.(event))
    const progress: GenerationProgress[] = []
    const complete = vi.fn(() => ({ kind: 'stored' as const, target: { id: 'pln_a', versionId: 'plv_a' } }))
    const jobs = new GenerationJobs({
      port: {
        ensureTarget: () => {},
        start: async (request, onEvent) => {
          receive = onEvent
          return await h.service.handlers['gen.start'](request, wire.connection)
        },
        cancel: async (jobId) => {
          await h.service.handlers['gen.cancel']({ jobId }, wire.connection)
        },
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
      now: Date.now,
      progress: (event) => {
        progress.push(event)
      },
    })
    const { jobId } = await jobs.start({ kind: 'plan', purpose: 'daybook-plan', system: '输出 JSON', user: '所选材料', complete })
    try {
      await tick()
      const reasoningTime = 240_000
      expect(reasoningTime).toBeGreaterThan(IDLE_TIMEOUT_MS)
      for (let elapsed = 0; elapsed < reasoningTime; elapsed += 10_000) {
        await tick(10_000)
        h.llm.last().reasoning('不得转发的推理正文')
        await tick()
      }
      expect(jobs.get(jobId)).toMatchObject({ state: 'streaming', chars: 0 })
      expect(h.llm.lastSignal().aborted).toBe(false)
      expect(wire.events).toEqual(Array.from({ length: 8 }, () => ({ jobId, type: 'delta', text: '' })))
      expect(progress).toEqual([])

      if (finish === 'cancelled') jobs.cancel(jobId)
      h.llm.last().text('{"blocks":[]}')
      h.llm.last().finish()
      await tick()
      expect(jobs.get(jobId)?.state).toBe(finish)
      if (finish === 'done') {
        expect(complete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '{"blocks":[]}' }))
        expect(wire.events.at(-1)).toMatchObject({ jobId, type: 'done', text: '{"blocks":[]}' })
      } else {
        expect(complete).not.toHaveBeenCalled()
        expect(h.llm.lastSignal().aborted).toBe(true)
        expect(wire.events).toHaveLength(8)
      }
    } finally {
      h.service.abortAll()
      jobs.reset()
    }
  })

  it('一直等不到第一个块也算超时；reasoning-delta、usage 都算有动静', async () => {
    const h = setup()
    await start(h)
    await tick(GEN_IDLE_TIMEOUT_MS)
    expect(h.a.events).toEqual([{ jobId: 'job_1', type: 'error', error: { code: 'daybook/llm/timeout' } }])

    await start(h, h.b, { jobId: 'job_2' })
    for (let i = 0; i < 3; i++) {
      await tick(GEN_IDLE_TIMEOUT_MS - 1_000)
      if (i === 1) h.llm.last().usage({ inputTokens: 1, outputTokens: 1 })
      else h.llm.last().reasoning('还在想')
    }
    await tick()
    expect(h.b.events).toEqual([
      { jobId: 'job_2', type: 'delta', text: '' },
      { jobId: 'job_2', type: 'delta', text: '' },
    ])
    expect(h.service.activeJobs()).toBe(1)
    await tick(GEN_IDLE_TIMEOUT_MS)
    expect(h.b.events.at(-1)).toEqual({ jobId: 'job_2', type: 'error', error: { code: 'daybook/llm/timeout' } })
    expect(h.b.events).toHaveLength(3)
  })
})

describe('失败归类', () => {
  const table: Array<[string, 'error' | 'aborted', string]> = [
    ['MISSING_CREDENTIAL', 'error', 'daybook/llm/no-model'],
    ['INVALID_CREDENTIAL', 'error', 'daybook/llm/no-model'],
    ['ACCOUNT_SIGN_IN_REQUIRED', 'error', 'daybook/llm/no-model'],
    ['NO_ADAPTER', 'error', 'daybook/llm/no-model'],
    ['UNKNOWN_MODEL', 'error', 'daybook/llm/no-model'],
    ['AUTH', 'error', 'daybook/llm/auth'],
    ['RATE_LIMIT', 'error', 'daybook/llm/rate-limit'],
    ['QUOTA', 'error', 'daybook/llm/rate-limit'],
    ['ACCOUNT_QUOTA', 'error', 'daybook/llm/rate-limit'],
    ['TRANSPORT', 'error', 'daybook/llm/network'],
    ['STREAM_CLOSED', 'error', 'daybook/llm/network'],
    ['TIMEOUT', 'error', 'daybook/llm/timeout'],
    ['EMPTY_RESPONSE', 'error', 'daybook/llm/empty-response'],
    ['ABORTED', 'aborted', 'daybook/llm/cancelled'],
    ['SOMETHING_ELSE', 'aborted', 'daybook/llm/cancelled'],
    ['SERVER', 'error', 'daybook/llm/failed'],
  ]

  it.each(table)('finish %s（%s）→ %s，错误里不带模型服务的原文', async (code, kind, expected) => {
    const h = setup()
    await start(h)
    h.llm.last().text('部分')
    h.llm.last().fail(code, 'provider said: 材料里的原文', kind)
    await tick()
    expect(h.a.events).toHaveLength(2)
    expect(h.a.events[0]).toEqual({ jobId: 'job_1', type: 'delta', text: '部分' })
    const last = h.a.events[1]!
    expect(last.type).toBe('error')
    if (last.type !== 'error') return
    expect(last.error.code).toBe(expected)
    expect(JSON.stringify(last.error)).not.toContain('材料里的原文')
    // 不认识的失败只带 dsh 的失败码本身。
    if (expected === 'daybook/llm/failed') expect(last.error.detail).toBe(code)
    else expect(last.error.detail).toBeUndefined()
    expect(h.service.activeJobs()).toBe(0)
  })

  it('读流时抛出：按失败码归类，没有码的归为 failed，都不会变成未处理的拒绝', async () => {
    const h = setup()
    h.llm.override = () => (async function* () {
      yield { type: 'text-delta', index: 0, text: '部分' }
      throw Object.assign(new Error('middleware: 材料里的原文'), { code: 'RATE_LIMIT' })
    })()
    await start(h)
    await tick()
    expect(h.a.events).toEqual([
      { jobId: 'job_1', type: 'delta', text: '部分' },
      { jobId: 'job_1', type: 'error', error: { code: 'daybook/llm/rate-limit' } },
    ])

    h.llm.override = () => (async function* () {
      yield* []
      throw new Error('材料里的原文')
    })()
    await start(h, h.a, { jobId: 'job_2' })
    await tick()
    expect(h.a.events.at(-1)).toEqual({ jobId: 'job_2', type: 'error', error: { code: 'daybook/llm/failed' } })

    // 返回的东西根本不能迭代：同样归为 failed。
    h.llm.override = () => ({}) as AsyncIterable<unknown>
    await start(h, h.a, { jobId: 'job_3' })
    await tick()
    expect(h.a.events.at(-1)).toEqual({ jobId: 'job_3', type: 'error', error: { code: 'daybook/llm/failed' } })
    expect(h.service.activeJobs()).toBe(0)
  })

  it('llm.stream 同步抛出：gen.start 以归类后的错误码拒绝，不留下任务', async () => {
    const h = setup()
    h.llm.override = () => {
      throw Object.assign(new Error('no adapter for 材料里的原文'), { code: 'NO_ADAPTER' })
    }
    const error = await expectDaybookError(h.service.handlers['gen.start'](params(), h.a.connection), 'daybook/llm/no-model')
    expect(error.detail).toBeUndefined()
    expect(h.service.activeJobs()).toBe(0)
    await tick(GEN_IDLE_TIMEOUT_MS)
    expect(h.a.events).toEqual([])
  })

  it('不自动重试：每次 gen.start 只发一次请求', async () => {
    const h = setup()
    await start(h)
    h.llm.last().fail('SERVER')
    await tick(GEN_IDLE_TIMEOUT_MS * 2)
    expect(h.llm.calls).toHaveLength(1)
  })
})

describe('取消与连接', () => {
  it('同一条连接取消：中止请求，攒下的增量也不推，之后什么都不推；计时器和取显示名的查询一起收掉', async () => {
    const h = setup()
    h.llm.ignoreAbort = true
    h.llm.modelInfo = () => new Promise(() => {})
    await start(h)
    h.llm.last().text('攒着还没推')
    await tick()
    // 空闲超时、增量合并、取显示名的计时器都还在。
    expect(vi.getTimerCount()).toBe(3)
    expect(await cancel(h, h.a)).toEqual({})
    expect(h.llm.lastSignal().aborted).toBe(true)
    expect(h.llm.lastLookupSignal().aborted).toBe(true)
    expect(h.service.activeJobs()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)

    h.llm.last().text('迟到的块')
    h.llm.last().finish()
    await tick(GEN_IDLE_TIMEOUT_MS * 2)
    expect(h.a.events).toEqual([])
    expect(h.llm.last().closed).toBe(true)
  })

  it('别的连接取消不了；取消不存在或已结束的任务什么也不做', async () => {
    const h = setup()
    await start(h)
    expect(await cancel(h, h.b)).toEqual({})
    expect(await cancel(h, h.a, 'job_unknown')).toEqual({})
    expect(h.llm.lastSignal().aborted).toBe(false)
    expect(h.service.activeJobs()).toBe(1)

    h.llm.last().text('{}')
    h.llm.last().finish()
    await tick()
    expect(h.a.events.at(-1)).toMatchObject({ type: 'done' })
    expect(h.b.events).toEqual([])
    // 已结束的任务再取消也只是返回空结果。
    expect(await cancel(h, h.a)).toEqual({})
  })

  it('收尾等显示名期间被取消：不再推 done，取显示名的查询被中止、5 秒的计时器清掉', async () => {
    const h = setup()
    h.llm.modelInfo = () => new Promise(() => {})
    await start(h)
    h.llm.last().text('{}')
    h.llm.last().finish()
    await tick()
    expect(h.a.events).toEqual([{ jobId: 'job_1', type: 'delta', text: '{}' }])
    expect(h.llm.lastLookupSignal().aborted).toBe(false)
    expect(vi.getTimerCount()).toBe(1)
    await cancel(h, h.a)
    expect(h.llm.lastLookupSignal().aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    await tick(MODEL_NAME_TIMEOUT_MS * 2)
    expect(h.a.events).toHaveLength(1)
    expect(h.service.activeJobs()).toBe(0)
  })

  it('读流还没开始就取消：开始读流的计时器也清掉，之后不读流、不推送', async () => {
    const h = setup()
    // 不 tick：读流推迟到下一个宏任务，这时还没开始。
    await h.service.handlers['gen.start'](params(), h.a.connection)
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    await cancel(h, h.a)
    expect(h.llm.lastSignal().aborted).toBe(true)
    expect(h.llm.lastLookupSignal().aborted).toBe(true)
    expect(h.service.activeJobs()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    await tick(GEN_IDLE_TIMEOUT_MS)
    expect(h.a.events).toEqual([])
    expect(h.llm.last().closed).toBe(false)
  })

  it('发起任务的连接断开：静默中止它上面的全部任务，别的连接上的任务不受影响', async () => {
    const h = setup()
    await start(h, h.a, { jobId: 'job_1' })
    const first = h.llm.lastSignal()
    await start(h, h.a, { jobId: 'job_2' })
    const second = h.llm.lastSignal()
    await start(h, h.b, { jobId: 'job_3' })
    const third = h.llm.last()
    h.llm.streams[0]!.text('攒着还没推')
    await tick()

    h.a.close()
    await tick()
    expect(first.aborted).toBe(true)
    expect(second.aborted).toBe(true)
    expect(h.llm.lastSignal().aborted).toBe(false)
    expect(h.service.activeJobs()).toBe(1)

    third.text('{}')
    third.finish()
    await tick()
    expect(h.b.events.at(-1)).toMatchObject({ jobId: 'job_3', type: 'done' })
    expect(h.service.activeJobs()).toBe(0)
    // 断开时中止的两个任务没有留下计时器（在推进 90 秒之前核对，否则过期的计时器自己就没了）。
    expect(vi.getTimerCount()).toBe(0)
    await tick(GEN_IDLE_TIMEOUT_MS)
    expect(h.a.events).toEqual([])
  })

  it('每条连接只挂一个 abort 监听，最后一个任务结束时摘掉', async () => {
    const h = setup()
    const add = vi.spyOn(h.a.connection.signal, 'addEventListener')
    const remove = vi.spyOn(h.a.connection.signal, 'removeEventListener')
    for (const jobId of ['job_1', 'job_2', 'job_3']) await start(h, h.a, { jobId })
    expect(add).toHaveBeenCalledTimes(1)
    for (const stream of h.llm.streams) {
      stream.text('{}')
      stream.finish()
    }
    await tick()
    expect(h.a.events.filter(event => event.type === 'done')).toHaveLength(3)
    expect(remove).toHaveBeenCalledTimes(1)
    expect(remove.mock.calls[0]![1]).toBe(add.mock.calls[0]![1])
  })

  it('连接已经断开时 gen.start 被拒绝', async () => {
    const h = setup()
    h.a.close()
    await expectDaybookError(h.service.handlers['gen.start'](params(), h.a.connection), 'daybook/channel/closed')
    expect(h.llm.calls).toHaveLength(0)
  })

  it('abortAll 静默中止全部任务；之后还能开始新任务', async () => {
    const h = setup()
    await start(h, h.a, { jobId: 'job_1' })
    await start(h, h.b, { jobId: 'job_2' })
    h.service.abortAll()
    expect(h.service.activeJobs()).toBe(0)
    expect(h.llm.calls.every(call => call.signal?.aborted === true)).toBe(true)
    expect(h.llm.lookupSignals.every(signal => signal.aborted)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    await tick(GEN_IDLE_TIMEOUT_MS * 2)
    expect(h.a.events).toEqual([])
    expect(h.b.events).toEqual([])

    await start(h, h.a, { jobId: 'job_1' })
    h.llm.last().text('{}')
    h.llm.last().finish()
    await tick()
    expect(h.a.events.at(-1)).toMatchObject({ jobId: 'job_1', type: 'done' })
  })
})

describe('参数与可用性', () => {
  it('进行中的 jobId 重复时拒绝（别的连接也一样）；结束后的任务被忘掉，jobId 可以再用', async () => {
    const h = setup()
    await start(h)
    await expectDaybookError(h.service.handlers['gen.start'](params(), h.a.connection), 'daybook/invalid-params')
    await expectDaybookError(h.service.handlers['gen.start'](params(), h.b.connection), 'daybook/invalid-params')
    expect(h.llm.calls).toHaveLength(1)

    h.llm.last().text('{}')
    h.llm.last().finish()
    await tick()
    expect(h.service.activeJobs()).toBe(0)
    await start(h)
    expect(h.llm.calls).toHaveLength(2)
    h.service.abortAll()
  })

  it('没有 llm、没有默认模型、读默认模型出错、provider 或 model 为空：daybook/llm/no-model', async () => {
    const h = setup()
    const attempt = () => expectDaybookError(h.service.handlers['gen.start'](params(), h.a.connection), 'daybook/llm/no-model')

    h.config.llm = false
    await attempt()
    h.config.llm = true

    h.config.defaults = undefined
    await attempt()
    h.config.defaults = {
      currentSelection: () => {
        throw new Error('settings unreadable')
      },
    }
    await attempt()
    h.config.defaults = { currentSelection: () => ({ provider: '', model: 'm' }) }
    await attempt()
    h.config.defaults = { currentSelection: () => ({ provider: 'p', model: '  ' }) }
    await attempt()

    expect(h.llm.calls).toHaveLength(0)
    expect(h.service.activeJobs()).toBe(0)
  })

  it('参数不合法：daybook/invalid-params，错误里只有出错的路径', async () => {
    const h = setup()
    const bad: Array<[unknown, string]> = [
      [null, '(root)'],
      [{ ...params(), jobId: '' }, 'jobId'],
      [{ ...params(), jobId: 'has space' }, 'jobId'],
      [{ ...params(), jobId: 'line\nbreak' }, 'jobId'],
      [{ ...params(), jobId: 'x'.repeat(101) }, 'jobId'],
      [{ ...params(), jobId: 42 }, 'jobId'],
      [{ ...params(), purpose: 'daybook-coach' }, 'purpose'],
      [{ ...params(), purpose: 'constructor' }, 'purpose'],
      [{ ...params(), system: '' }, 'system'],
      [{ ...params(), user: 'x'.repeat(GEN_MAX_PROMPT_CHARS + 1) }, 'user'],
      [{ ...params(), pick: { model: { provider: 'moonshot' } } }, 'pick.model.model'],
      [{ ...params(), pick: null }, 'pick'],
    ]
    for (const [value, path] of bad) {
      const error = await expectDaybookError(h.service.handlers['gen.start'](value as GenStartParams, h.a.connection), 'daybook/invalid-params')
      expect(error.detail).toBe(path)
    }
    // 上限本身是允许的；多出来的字段忽略（以后的小程序可能多传）。
    await start(h, h.a, { user: 'x'.repeat(GEN_MAX_PROMPT_CHARS), jobId: 'a'.repeat(100) })
    await start(h, h.a, { jobId: 'job_extra', ...({ extra: true } as object) })
    expect(h.llm.calls).toHaveLength(2)
    h.service.abortAll()

    const error = await expectDaybookError(
      h.service.handlers['gen.cancel']({ jobId: 'bad id' }, h.a.connection),
      'daybook/invalid-params',
    )
    expect(error.detail).toBe('jobId')
  })
})

describe('用户选了模型', () => {
  const requestOf = async (h: Harness, overrides: Partial<GenStartParams>): Promise<GenStreamRequest> => {
    await start(h, h.a, { jobId: `job_${h.llm.calls.length}`, ...overrides })
    const request = h.llm.calls.at(-1)
    if (request === undefined) throw new Error('no request')
    return request
  }

  it('选的模型和强度交给 llm.stream，默认里的强度不跟过去；输出上限放宽一倍', async () => {
    const h = setup({ ...SELECTION, reasoningEffort: 'medium' })
    h.config.models = modelLookup([{ ...SELECTION, efforts: ['off', 'low', 'high'] }, { ...KIMI, efforts: ['low', 'high', 'max'] }])
    const auto = await requestOf(h, { pick: { model: KIMI } })
    expect(auto).toMatchObject({ ...KIMI, reasoningEffort: 'high', maxTokens: REVIEW_MAX_TOKENS * 2 })
    const max = await requestOf(h, { purpose: 'daybook-plan', pick: { model: KIMI, effort: 'max' } })
    expect(max).toMatchObject({ ...KIMI, reasoningEffort: 'max', maxTokens: PLAN_MAX_TOKENS * 2 })
    // 只选强度：模型还是默认的。
    expect(await requestOf(h, { pick: { effort: 'low' } })).toMatchObject({ ...SELECTION, reasoningEffort: 'low', maxTokens: REVIEW_MAX_TOKENS * 2 })
    // 选的强度没有了：等于什么都没选；默认里的 medium 它也不认，不带。
    const plain = await requestOf(h, { pick: { effort: 'max' } })
    expect(plain).toMatchObject({ ...SELECTION, maxTokens: REVIEW_MAX_TOKENS })
    expect(Object.hasOwn(plain, 'reasoningEffort')).toBe(false)
    h.service.abortAll()
  })

  it('清单还没读到：先答应，现问一次档位再发，选的强度和自动都算数；没选过的不问、照旧马上发', async () => {
    const h = setup({ ...SELECTION, reasoningEffort: 'max' })
    h.llm.modelInfo = () => Promise.resolve({ name: 'x', reasoning: { efforts: ['low', 'high', 'max'].map(id => ({ id, name: id })) } })
    const cases: Array<[NonNullable<GenStartParams['pick']>, object]> = [
      [{ model: KIMI, effort: 'low' }, { ...KIMI, reasoningEffort: 'low' }],
      [{ model: KIMI }, { ...KIMI, reasoningEffort: 'high' }],
      [{ effort: 'low' }, { ...SELECTION, reasoningEffort: 'low' }],
    ]
    for (const [i, [pick, expected]] of cases.entries()) {
      await start(h, h.a, { jobId: `job_late_${i}`, pick })
      await tick()
      expect(h.llm.calls).toHaveLength(i + 1)
      expect(h.llm.calls.at(-1)).toMatchObject({ ...expected, maxTokens: REVIEW_MAX_TOKENS * 2 })
    }
    expect(await requestOf(h, {})).toMatchObject({ ...SELECTION, reasoningEffort: 'max', maxTokens: REVIEW_MAX_TOKENS })
    h.service.abortAll()
  })

  it('现问档位时问不到：照样发，不带强度；问的时候取消了就不发', async () => {
    const h = setup()
    h.llm.modelInfo = () => Promise.reject(new Error('x'))
    await start(h, h.a, { pick: { model: KIMI, effort: 'max' } })
    await tick()
    expect(h.llm.calls.at(-1)).toMatchObject(KIMI)
    expect(Object.hasOwn(h.llm.calls.at(-1) ?? {}, 'reasoningEffort')).toBe(false)
    let answer = (_value: unknown): void => {}
    h.llm.modelInfo = () => new Promise((resolve) => {
      answer = resolve
    })
    await start(h, h.a, { jobId: 'job_stopped', pick: { model: KIMI } })
    await tick()
    h.service.abortAll()
    answer({ name: 'x' })
    await tick()
    expect(h.llm.calls).toHaveLength(1)
  })

  it('选的已经不在了：model-gone，不发请求，不换成默认的', async () => {
    const h = setup()
    h.config.models = modelLookup([SELECTION])
    await expectDaybookError(start(h, h.a, { pick: { model: KIMI } }), 'daybook/llm/model-gone')
    expect(h.llm.calls).toEqual([])
    expect(h.service.activeJobs()).toBe(0)
  })

  it('请求发出去、或者当场才发现没有它：用自己选的报 model-gone，跟着默认的还是 no-model', async () => {
    const h = setup()
    h.config.models = modelLookup([{ ...KIMI, efforts: [] }])
    for (const [pick, code] of [[{ model: KIMI }, 'daybook/llm/model-gone'], [undefined, 'daybook/llm/no-model']] as const) {
      const jobId = pick === undefined ? 'job_default' : 'job_picked'
      const overrides = pick === undefined ? { jobId } : { jobId, pick }
      h.llm.override = undefined
      await start(h, h.a, overrides)
      h.llm.last().fail('MISSING_CREDENTIAL')
      await tick()
      expect(h.a.events.at(-1)).toEqual({ jobId, type: 'error', error: { code } })
      h.llm.override = () => {
        throw Object.assign(new Error('no adapter'), { code: 'NO_ADAPTER' })
      }
      await expectDaybookError(start(h, h.a, overrides), code)
    }
  })
})

describe('日志不含内容', () => {
  const SENTINEL = 'SENTINEL-材料-7f3a'

  it('提示词、模型输出、模型服务的错误原文都不进日志和错误信息', async () => {
    const h = setup()
    const withSentinel = { system: `系统 ${SENTINEL}`, user: `材料 ${SENTINEL}` }

    // 完成
    await start(h, h.a, { jobId: 'job_done', ...withSentinel })
    h.llm.last().reasoning(`推理 ${SENTINEL}`)
    h.llm.last().text(`{"text":"${SENTINEL}"}`)
    h.llm.last().finish()
    await tick()
    // finish 里的失败
    await start(h, h.a, { jobId: 'job_fail', ...withSentinel })
    h.llm.last().text(SENTINEL)
    h.llm.last().fail('SERVER', `upstream echoed ${SENTINEL}`)
    await tick()
    // 截断
    await start(h, h.a, { jobId: 'job_cut', ...withSentinel })
    h.llm.last().text(SENTINEL)
    h.llm.last().finish('max-tokens')
    await tick()
    // 超时
    await start(h, h.a, { jobId: 'job_idle', ...withSentinel })
    h.llm.last().text(SENTINEL)
    await tick(GEN_IDLE_TIMEOUT_MS)
    // 取消
    await start(h, h.a, { jobId: 'job_cancel', ...withSentinel })
    h.llm.last().text(SENTINEL)
    await cancel(h, h.a, 'job_cancel')
    // 读流时抛出
    h.llm.override = () => (async function* () {
      yield { type: 'text-delta', index: 0, text: SENTINEL }
      throw new Error(`thrown ${SENTINEL}`)
    })()
    await start(h, h.a, { jobId: 'job_throw', ...withSentinel })
    await tick()
    // 同步抛出
    h.llm.override = () => {
      throw Object.assign(new Error(`sync ${SENTINEL}`), { code: 'SERVER' })
    }
    await h.service.handlers['gen.start'](params({ jobId: 'job_sync', ...withSentinel }), h.a.connection).catch(() => {})

    expect(h.logs.length).toBeGreaterThan(0)
    expect(JSON.stringify(h.logs)).not.toContain(SENTINEL)
    for (const event of h.a.events) {
      if (event.type === 'error') expect(JSON.stringify(event.error)).not.toContain(SENTINEL)
    }
    // 日志里有结果和耗时，方便排查。
    expect(JSON.stringify(h.logs)).toContain('daybook/llm/timeout')
  })
})
