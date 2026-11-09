import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lookupModelName, MODEL_NAME_TIMEOUT_MS } from '../../src/llm/model-name.ts'
import type { GenLlm, GenTimers } from '../../src/llm/types.ts'

const timers: GenTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

function llmWith(resolveModelInfo?: GenLlm['resolveModelInfo']): GenLlm & { signals: AbortSignal[] } {
  const signals: AbortSignal[] = []
  const llm: GenLlm & { signals: AbortSignal[] } = {
    signals,
    stream: () => {
      throw new Error('not used')
    },
  }
  if (resolveModelInfo !== undefined) {
    llm.resolveModelInfo = (provider, model, signal) => {
      if (signal !== undefined) signals.push(signal)
      return resolveModelInfo(provider, model, signal)
    }
  }
  return llm
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  expect(vi.getTimerCount()).toBe(0)
  vi.useRealTimers()
})

describe('lookupModelName', () => {
  it('取到显示名：去掉首尾空白、限制长度，计时器清掉', async () => {
    const lookup = lookupModelName(llmWith(() => Promise.resolve({ name: '  DeepSeek V4 Flash  ' })), 'p', 'm', timers)
    expect(await lookup.promise).toBe('DeepSeek V4 Flash')
    const long = lookupModelName(llmWith(() => Promise.resolve({ name: 'x'.repeat(500) })), 'p', 'm', timers)
    expect(await long.promise).toHaveLength(200)
  })

  it('没有 resolveModelInfo、同步抛出、查询失败、名字为空或不是字符串时用模型 id', async () => {
    expect(await lookupModelName(llmWith(), 'p', 'm', timers).promise).toBe('m')
    const throwing = llmWith(() => {
      throw new Error('boom')
    })
    expect(await lookupModelName(throwing, 'p', 'm', timers).promise).toBe('m')
    expect(await lookupModelName(llmWith(() => Promise.reject(new Error('boom'))), 'p', 'm', timers).promise).toBe('m')
    expect(await lookupModelName(llmWith(() => Promise.resolve({ name: '  ' })), 'p', 'm', timers).promise).toBe('m')
    expect(await lookupModelName(llmWith(() => Promise.resolve({ name: 42 })), 'p', 'm', timers).promise).toBe('m')
    expect(await lookupModelName(llmWith(() => Promise.resolve(null)), 'p', 'm', timers).promise).toBe('m')
  })

  it('5 秒取不到：用模型 id，并中止适配器的查询', async () => {
    const llm = llmWith(() => new Promise(() => {}))
    const lookup = lookupModelName(llm, 'p', 'm', timers)
    let name: string | null = null
    // lookup.promise 从不拒绝；接一个空的拒绝处理只是为了让 lint 看到它被处理了。
    lookup.promise.then(
      (value) => {
        name = value
      },
      () => {},
    )
    await vi.advanceTimersByTimeAsync(MODEL_NAME_TIMEOUT_MS - 1)
    expect(name).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(name).toBe('m')
    expect(llm.signals[0]?.aborted).toBe(true)
  })

  it('abort()：立即用模型 id 收尾、清掉计时器、中止查询；已有结果时不改', async () => {
    const llm = llmWith(() => new Promise(() => {}))
    const lookup = lookupModelName(llm, 'p', 'm', timers)
    lookup.abort()
    expect(await lookup.promise).toBe('m')
    expect(llm.signals[0]?.aborted).toBe(true)

    const done = lookupModelName(llmWith(() => Promise.resolve({ name: 'Display' })), 'p', 'm', timers)
    expect(await done.promise).toBe('Display')
    done.abort()
    expect(await done.promise).toBe('Display')
  })
})
