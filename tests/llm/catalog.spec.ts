// 能选的模型的清单（src/llm/catalog.ts）：错了的后果是用户选好的模型被说成「用不了了」，或者没完没了地去问服务商。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CATALOG_EFFORTS_TIMEOUT_MS, CATALOG_GAP_MS, CATALOG_LIST_TIMEOUT_MS, CATALOG_RETRY_MS, CATALOG_SETTLE_MS,
  ModelCatalogTracker,
} from '../../src/llm/catalog.ts'
import { reasoningOf } from '../../src/llm/reasoning.ts'
import type { GenLlm, GenModelSelection } from '../../src/llm/types.ts'
import { MODEL_EFFORTS_MAX, MODEL_NAME_MAX, MODEL_OPTIONS_MAX } from '../../src/shared/model-pick.ts'
import { recordingLogger } from '../tools/fakes.ts'

beforeEach(() => {
  vi.useFakeTimers()
})

const trackers: ModelCatalogTracker[] = []
afterEach(() => {
  for (const tracker of trackers.splice(0)) tracker.dispose()
  const left = vi.getTimerCount()
  vi.useRealTimers()
  expect(left).toBe(0)
})

interface Provider {
  name?: unknown
  list: () => Promise<unknown>
}

const models = (...ids: string[]) => () => Promise.resolve(ids.map(id => ({ id, name: id.toUpperCase() })))

function setup() {
  const state = {
    present: true,
    selection: { provider: 'deepseek', model: 'flash' } as GenModelSelection,
    providers: { deepseek: { name: 'DeepSeek', list: models('flash', 'pro') }, moonshot: { name: 'Kimi', list: models('kimi-k3') } } as Record<string, Provider>,
    resolve: (_provider: string, model: string): Promise<unknown> => Promise.resolve({
      reasoning: { efforts: (model === 'kimi-k3' ? ['low', 'high', 'max'] : ['off', 'low', 'high']).map(id => ({ id, name: id })), defaultEffort: 'high' },
    }),
    ready: (): Promise<void> => Promise.resolve(),
    reads: 0,
  }
  const llm: GenLlm = {
    stream: () => {
      throw new Error('not used')
    },
    listProviders: () => {
      state.reads += 1
      return Object.entries(state.providers).map(([id, provider]) => ({ id, name: provider.name }))
    },
    listModels: id => state.providers[id]?.list() ?? Promise.reject(new Error('gone')),
    resolveModelInfo: (provider, model) => state.resolve(provider, model),
  }
  const log = recordingLogger()
  const tracker = new ModelCatalogTracker({
    getLlm: () => (state.present ? llm : undefined),
    getDefaultModel: () => ({ currentSelection: () => state.selection }),
    ready: () => state.ready(),
    logger: log.logger,
  })
  trackers.push(tracker)
  const changed = vi.fn()
  tracker.onChange(changed)
  return { state, tracker, changed, log, ids: () => tracker.get().options?.map(option => `${option.provider}/${option.model}`) ?? null }
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const read = async (tracker: ModelCatalogTracker): Promise<void> => {
  tracker.refresh()
  await pass(CATALOG_GAP_MS)
}

describe('读清单', () => {
  it('各家的模型带着档位（从低到高）列出来，默认模型是 fallback', async () => {
    const { tracker, changed } = setup()
    await read(tracker)
    const efforts = (...ids: string[]) => ids.map(id => ({ id, name: id }))
    expect(tracker.get()).toEqual({
      options: [
        { provider: 'deepseek', providerName: 'DeepSeek', model: 'flash', name: 'FLASH', efforts: efforts('off', 'low', 'high') },
        { provider: 'deepseek', providerName: 'DeepSeek', model: 'pro', name: 'PRO', efforts: efforts('off', 'low', 'high') },
        { provider: 'moonshot', providerName: 'Kimi', model: 'kimi-k3', name: 'KIMI-K3', efforts: efforts('low', 'high', 'max') },
      ],
      fallback: { provider: 'deepseek', model: 'flash' },
    })
    expect(tracker.reasoning({ provider: 'moonshot', model: 'kimi-k3' })?.defaultEffort).toBe('high')
    expect(tracker.reasoning({ provider: 'moonshot', model: 'other' })).toBeNull()
    // 再读一遍没有变化就不通知。
    const calls = changed.mock.calls.length
    await read(tracker)
    expect(changed).toHaveBeenCalledTimes(calls)
  })

  it('dsh 的插件树没加载完之前是 null（还没读到），fallback 先给', async () => {
    const { state, tracker, ids } = setup()
    let loaded = (): void => {}
    state.ready = () => new Promise((resolve) => {
      loaded = resolve
    })
    state.providers = {}
    tracker.refresh()
    await pass(5_000)
    expect(tracker.get()).toEqual({ options: null, fallback: { provider: 'deepseek', model: 'flash' } })
    expect(state.reads).toBe(0)
    state.providers = { moonshot: { list: models('kimi-k3') } }
    loaded()
    await pass(0)
    expect(ids()).toEqual(['moonshot/kimi-k3'])
  })

  it('llm 服务不在了回到 null，不是空清单；正在读的那次作废；回来了再读', async () => {
    const { state, tracker, ids } = setup()
    await read(tracker)
    let answer = (_value: unknown): void => {}
    state.providers.moonshot = {
      list: () => new Promise((resolve) => {
        answer = resolve
      }),
    }
    await read(tracker)
    state.present = false
    tracker.refresh()
    expect(tracker.get().options).toBeNull()
    answer([{ id: 'kimi-k3' }])
    await pass(10_000)
    expect(tracker.get().options).toBeNull()
    state.present = true
    state.providers.moonshot = { list: models('kimi-k3') }
    await read(tracker)
    expect(ids()).toHaveLength(3)
  })

  it('清单为空的家不列；全都为空是空清单，不是 null', async () => {
    const { state, tracker, ids } = setup()
    state.providers.deepseek = { list: models() }
    await read(tracker)
    expect(ids()).toEqual(['moonshot/kimi-k3'])
    state.providers.moonshot = { list: models() }
    await read(tracker)
    expect(ids()).toEqual([])
  })

  it('默认模型变了，fallback 马上跟着变，不等清单', async () => {
    const { state, tracker, changed } = setup()
    await read(tracker)
    changed.mockClear()
    state.selection = { provider: 'moonshot', model: 'kimi-k3' }
    tracker.refresh()
    expect(tracker.get().fallback).toEqual({ provider: 'moonshot', model: 'kimi-k3' })
    expect(changed).toHaveBeenCalledTimes(1)
  })
})

describe('读不到', () => {
  it('一家报错、一家不回话：沿用它们上次的，别家照常更新；只记一次日志，不带原文', async () => {
    const { state, tracker, log, ids } = setup()
    await read(tracker)
    state.providers.deepseek = { list: () => Promise.reject(Object.assign(new Error('SECRET-URL'), { code: 'INVALID_CATALOG' })) }
    state.providers.moonshot = { list: () => new Promise(() => {}) }
    state.providers.extra = { list: models('x') }
    for (let i = 0; i < 2; i++) {
      await read(tracker)
      await pass(CATALOG_LIST_TIMEOUT_MS)
      expect(ids()).toEqual(['deepseek/flash', 'deepseek/pro', 'moonshot/kimi-k3', 'extra/x'])
    }
    expect(log.calls.map(call => call.args.at(-1))).toEqual(['provider deepseek not listed [INVALID_CATALOG]', 'provider moonshot not listed [daybook/llm/timeout]'])
    expect(log.text()).not.toContain('SECRET')
  })

  it('从来没读到过的那家先不列，过一会儿自己再试', async () => {
    const { state, tracker, ids } = setup()
    state.providers.moonshot = { list: () => Promise.reject(new Error('offline')) }
    await read(tracker)
    expect(ids()).toEqual(['deepseek/flash', 'deepseek/pro'])
    // 说清楚是没读到：不能当成里面没有，选了它的人会白白重选
    expect(tracker.get().unread).toEqual(['moonshot'])
    state.providers.moonshot = { list: models('kimi-k3') }
    await pass(CATALOG_RETRY_MS)
    expect(tracker.get().unread).toBeUndefined()
    expect(ids()).toContain('moonshot/kimi-k3')
    const { reads } = state
    await pass(CATALOG_RETRY_MS * 3)
    expect(state.reads).toBe(reads)
  })

  it('档位问不到、问不完：模型照列，档位沿用上次的，没有上次的是空的', async () => {
    const { state, tracker } = setup()
    await read(tracker)
    state.providers.moonshot = { list: models('kimi-k3', 'kimi-k4') }
    state.resolve = (_provider, model) => model === 'pro' ? Promise.reject(new Error('x')) : new Promise(() => {})
    await read(tracker)
    await pass(CATALOG_EFFORTS_TIMEOUT_MS)
    expect(tracker.get().options?.map(option => [option.model, option.efforts.length])).toEqual([['flash', 3], ['pro', 3], ['kimi-k3', 3], ['kimi-k4', 0]])
    // 空的里要分得清：没问到是不知道，不能当成「这个模型没有档位」。
    expect(tracker.reasoning({ provider: 'moonshot', model: 'kimi-k4' })).toBeNull()
  })

  it('四百多个模型不会一起去问', async () => {
    const { state, tracker, ids } = setup()
    state.providers = { openrouter: { list: models(...Array.from({ length: 450 }, (_, i) => `m${i}`)) } }
    let running = 0
    let most = 0
    state.resolve = async () => {
      running += 1
      most = Math.max(most, running)
      await Promise.resolve()
      running -= 1
      return {}
    }
    await read(tracker)
    expect(ids()).toHaveLength(450)
    expect(most).toBeLessThanOrEqual(10)
  })
})

describe('什么时候读', () => {
  it('一串事件只读一次；之后的事件会更新；两次读取之间有间隔', async () => {
    const { state, tracker, ids } = setup()
    for (let i = 0; i < 5; i++) tracker.refresh()
    expect(state.reads).toBe(0)
    await pass(CATALOG_SETTLE_MS)
    expect(state.reads).toBe(1)
    delete state.providers.moonshot
    tracker.refresh()
    await pass(CATALOG_GAP_MS - 100)
    expect(state.reads).toBe(1)
    await pass(200)
    expect(state.reads).toBe(2)
    expect(ids()).toEqual(['deepseek/flash', 'deepseek/pro'])
  })

  it('读的时候来的刷新不丢：读完再补一次', async () => {
    const { state, tracker, ids } = setup()
    let answer = (_value: unknown): void => {}
    state.providers = {
      deepseek: {
        list: () => new Promise((resolve) => {
          answer = resolve
        }),
      },
    }
    tracker.refresh()
    await pass(CATALOG_SETTLE_MS)
    state.providers = { deepseek: { list: models('flash') }, moonshot: { list: models('kimi-k3') } }
    tracker.refresh()
    answer([{ id: 'flash' }])
    await pass(0)
    expect(ids()).toEqual(['deepseek/flash'])
    await pass(CATALOG_GAP_MS)
    expect(ids()).toEqual(['deepseek/flash', 'moonshot/kimi-k3'])
  })

  it('读一遍就触发「清单变了」的适配器：越读越稀，不来回转；真有变化时照常很快读到', async () => {
    const { state, tracker, ids } = setup()
    state.providers.moonshot = {
      list: () => {
        tracker.refresh()
        return models('kimi-k3')()
      },
    }
    tracker.refresh()
    await pass(60 * 60_000)
    expect(state.reads).toBeLessThan(25)
    state.providers.extra = { list: models('x') }
    tracker.refresh()
    await pass(CATALOG_GAP_MS)
    expect(ids()).toContain('extra/x')
  })

  it('dispose 之后不再读、不再通知', async () => {
    const { state, tracker, changed } = setup()
    tracker.refresh()
    tracker.dispose()
    tracker.refresh()
    changed.mockClear()
    await pass(60_000)
    expect(state.reads).toBe(0)
    expect(changed).not.toHaveBeenCalled()
  })
})

describe('第三方给的内容', () => {
  it('坏了的只丢那一条；名字截短，ID 超长的不要（截短就成了另一个模型）', async () => {
    const { state, tracker, ids } = setup()
    const long = 'x'.repeat(MODEL_NAME_MAX + 1)
    state.providers = {
      [long]: { list: models('m') },
      odd: { name: 42, list: () => Promise.resolve([null, 'text', { name: 'no id' }, { id: '' }, { id: long }, { id: 'a', name: long }, { id: 'b', name: ' ' }]) },
    }
    await read(tracker)
    expect(ids()).toEqual(['odd/a', 'odd/b'])
    expect(tracker.get().options?.map(option => [option.providerName, option.name.length, option.name.slice(0, 1)])).toEqual([['odd', MODEL_NAME_MAX, 'x'], ['odd', 1, 'b']])
  })

  it('数量超过上限：截断，记一条日志', async () => {
    const { state, tracker, log, ids } = setup()
    state.providers = {
      a: { list: models(...Array.from({ length: MODEL_OPTIONS_MAX - 1 }, (_, i) => `m${i}`)) },
      b: { list: models('b1', 'b2') },
    }
    await read(tracker)
    await read(tracker)
    expect(ids()).toHaveLength(MODEL_OPTIONS_MAX)
    expect(ids()?.at(-1)).toBe('b/b1')
    expect(log.calls).toHaveLength(1)
  })

  it('reasoningOf：形状不对的档位丢掉，太多的截断；默认的那一档不在里面就不算', () => {
    expect(reasoningOf(undefined)).toBeNull()
    expect(reasoningOf({ name: 'x' })).toEqual({ efforts: [] })
    expect(reasoningOf({ reasoning: { efforts: [{ id: 'low' }, 3, { id: 'high', name: 'High' }], defaultEffort: 'max' } }))
      .toEqual({ efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'High' }] })
    expect(reasoningOf({ reasoning: { efforts: Array.from({ length: 50 }, (_, i) => ({ id: `e${i}` })) } })?.efforts).toHaveLength(MODEL_EFFORTS_MAX)
  })
})
