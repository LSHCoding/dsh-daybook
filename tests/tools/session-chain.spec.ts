// 工具调用的会话 ID 链（design-spec 10.4「范围解析」，审查 API G-7）。

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { MAX_SESSION_CHAIN } from '../../src/shared/tools.ts'
import { buildSessionChain, buildSessionChainOf, createParentLookup, type ParentLookup } from '../../src/tools/session-chain.ts'
import { provideService } from './fakes.ts'

/** 一张「会话 → 父会话」表做成的查找函数，记下查过哪些会话。 */
function tableLookup(parents: Record<string, string | undefined>): { lookup: ParentLookup; asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    lookup: (id) => {
      asked.push(id)
      return parents[id]
    },
  }
}

describe('buildSessionChainOf（只有会话 ID，会话芯片用）', () => {
  it('先查自己的父会话，再往上走；顶层会话只有自己', async () => {
    const { lookup, asked } = tableLookup({ 'side': 'coach', 'coach': 'root' })
    expect(await buildSessionChainOf('side', lookup)).toEqual(['side', 'coach', 'root'])
    expect(asked).toEqual(['side', 'coach', 'root'])
    expect(await buildSessionChainOf('coach-top', tableLookup({}).lookup)).toEqual(['coach-top'])
  })

  it('查父会话失败时按顶层处理', async () => {
    const failing: ParentLookup = () => {
      throw new Error('boom')
    }
    expect(await buildSessionChainOf('x', failing)).toEqual(['x'])
  })
})

describe('buildSessionChain', () => {
  it('没有 Agent（或 ID 为空）时链为空', async () => {
    const { lookup, asked } = tableLookup({})
    expect(await buildSessionChain(undefined, lookup)).toEqual([])
    expect(await buildSessionChain({ id: '' }, lookup)).toEqual([])
    expect(asked).toEqual([])
  })

  it('顶层会话只有它自己，不查父会话', async () => {
    const { lookup, asked } = tableLookup({})
    expect(await buildSessionChain({ id: 'session-a', session: { header: {} } }, lookup)).toEqual(['session-a'])
    expect(await buildSessionChain({ id: 'session-a' }, lookup)).toEqual(['session-a'])
    expect(asked).toEqual([])
  })

  it('第一层父会话读自己的会话头，更上层按 ID 查', async () => {
    const { lookup, asked } = tableLookup({ 'session-p1': 'session-p2', 'session-p2': undefined })
    const chain = await buildSessionChain({ id: 'session-a', session: { header: { parentSession: 'session-p1' } } }, lookup)
    expect(chain).toEqual(['session-a', 'session-p1', 'session-p2'])
    expect(asked).toEqual(['session-p1', 'session-p2'])
  })

  it('最多 6 个 ID（自己 + 5 层祖先），够数后不再查', async () => {
    expect(MAX_SESSION_CHAIN).toBe(6)
    const parents: Record<string, string> = {}
    for (let i = 1; i < 20; i++) parents[`session-p${i}`] = `session-p${i + 1}`
    const { lookup, asked } = tableLookup(parents)
    const chain = await buildSessionChain({ id: 'session-a', session: { header: { parentSession: 'session-p1' } } }, lookup)
    expect(chain).toEqual(['session-a', 'session-p1', 'session-p2', 'session-p3', 'session-p4', 'session-p5'])
    expect(asked).toEqual(['session-p1', 'session-p2', 'session-p3', 'session-p4'])
  })

  it('遇到环就停', async () => {
    const loop = tableLookup({ 'session-p1': 'session-p2', 'session-p2': 'session-a' })
    expect(await buildSessionChain({ id: 'session-a', session: { header: { parentSession: 'session-p1' } } }, loop.lookup))
      .toEqual(['session-a', 'session-p1', 'session-p2'])
    const self = tableLookup({})
    expect(await buildSessionChain({ id: 'session-a', session: { header: { parentSession: 'session-a' } } }, self.lookup))
      .toEqual(['session-a'])
    const twoCycle = tableLookup({ 'session-p1': 'session-p1' })
    expect(await buildSessionChain({ id: 'session-a', session: { header: { parentSession: 'session-p1' } } }, twoCycle.lookup))
      .toEqual(['session-a', 'session-p1'])
  })

  it('查父会话失败或返回空串时停在那一层，不让工具调用失败', async () => {
    const failing: ParentLookup = (id) => {
      if (id === 'session-p1') return Promise.reject(new Error('persistence unavailable'))
      return undefined
    }
    expect(await buildSessionChain({ id: 'session-a', session: { header: { parentSession: 'session-p1' } } }, failing))
      .toEqual(['session-a', 'session-p1'])
    const empty: ParentLookup = () => ''
    expect(await buildSessionChain({ id: 'session-a', session: { header: { parentSession: 'session-p1' } } }, empty))
      .toEqual(['session-a', 'session-p1'])
    const throwing: ParentLookup = () => {
      throw new Error('boom')
    }
    expect(await buildSessionChain({ id: 'session-a', session: { header: { parentSession: 'session-p1' } } }, throwing))
      .toEqual(['session-a', 'session-p1'])
  })

  it('走链途中取消：以取消原因拒绝，不交出截短的链', async () => {
    // 查找因取消而失败时看起来和「没有父会话」一样（返回 undefined 或抛错），链会悄悄短一截。
    for (const outcome of ['undefined', 'throw'] as const) {
      const controller = new AbortController()
      const lookup: ParentLookup = (id) => {
        if (id !== 'session-p1') return `${id}-parent`
        controller.abort(new Error('user stopped'))
        if (outcome === 'throw') throw new Error('stat aborted')
        return undefined
      }
      const agent = { id: 'session-a', session: { header: { parentSession: 'session-p1' } } }
      await expect(buildSessionChain(agent, lookup, controller.signal), outcome).rejects.toThrow('user stopped')
    }
  })

  it('没有取消时带上 signal 也照常走完', async () => {
    const { lookup } = tableLookup({ 'session-p1': 'session-p2' })
    const agent = { id: 'session-a', session: { header: { parentSession: 'session-p1' } } }
    expect(await buildSessionChain(agent, lookup, new AbortController().signal)).toEqual(['session-a', 'session-p1', 'session-p2'])
  })
})

describe('createParentLookup', () => {
  it('活着的会话优先：先 agents，再 sessions', async () => {
    const ctx = new Context()
    provideService(ctx, 'agents', { get: (id: string) => (id === 'live-agent' ? { session: { header: { parentSession: 'from-agent' } } } : undefined) })
    provideService(ctx, 'sessions', { get: (id: string) => (id === 'live-session' ? { header: { parentSession: 'from-store' } } : undefined) })
    provideService(ctx, 'sessionPersistence', { stat: () => Promise.reject(new Error('must not be called')) })
    const lookup = createParentLookup(ctx)
    expect(await lookup('live-agent')).toBe('from-agent')
    expect(await lookup('live-session')).toBe('from-store')
    await ctx.fiber.dispose()
  })

  it('父 Agent 不在线时读持久化的会话头，并把取消信号传下去', async () => {
    const ctx = new Context()
    const seen: Array<{ id: string; signal: AbortSignal | undefined }> = []
    provideService(ctx, 'agents', { get: () => undefined })
    provideService(ctx, 'sessionPersistence', {
      stat: (id: string, options?: { signal?: AbortSignal }) => {
        seen.push({ id, signal: options?.signal })
        return Promise.resolve(id === 'cold' ? { header: { parentSession: 'cold-parent' } } : undefined)
      },
    })
    const controller = new AbortController()
    const lookup = createParentLookup(ctx, controller.signal)
    expect(await lookup('cold')).toBe('cold-parent')
    expect(await lookup('missing')).toBeUndefined()
    expect(seen.map(s => s.id)).toEqual(['cold', 'missing'])
    expect(seen[0]?.signal).toBe(controller.signal)
    await ctx.fiber.dispose()
  })

  it('服务都不在、或服务抛异常时当作没有父会话', async () => {
    const empty = new Context()
    expect(await createParentLookup(empty)('session-x')).toBeUndefined()
    await empty.fiber.dispose()

    const broken = new Context()
    provideService(broken, 'agents', {
      get: () => {
        throw new Error('agents unloading')
      },
    })
    provideService(broken, 'sessions', {
      get: () => {
        throw new Error('sessions unloading')
      },
    })
    provideService(broken, 'sessionPersistence', { stat: () => Promise.reject(new Error('disk')) })
    expect(await createParentLookup(broken)('session-x')).toBeUndefined()
    await broken.fiber.dispose()
  })

  it('取消后不把 stat 的失败当作「没有父会话」：抛出取消原因，已经取消时不再查', async () => {
    const ctx = new Context()
    const controller = new AbortController()
    const asked: string[] = []
    provideService(ctx, 'agents', {
      get: (id: string) => {
        asked.push(id)
        return undefined
      },
    })
    provideService(ctx, 'sessionPersistence', {
      stat: (_id: string, options?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted', 'AbortError'))
        }, { once: true })
      }),
    })
    const lookup = createParentLookup(ctx, controller.signal)
    const pending = lookup('cold')
    controller.abort(new Error('user stopped'))
    await expect(pending).rejects.toThrow('user stopped')
    await expect(Promise.resolve().then(() => lookup('another'))).rejects.toThrow('user stopped')
    expect(asked).toEqual(['cold'])
    await ctx.fiber.dispose()
  })

  it('子会话的整条链：活着的父会话、持久化的祖父会话', async () => {
    const ctx = new Context()
    provideService(ctx, 'agents', { get: (id: string) => (id === 'session-p1' ? { session: { header: { parentSession: 'session-p2' } } } : undefined) })
    provideService(ctx, 'sessionPersistence', {
      stat: (id: string) => Promise.resolve(id === 'session-p2' ? { header: { parentSession: 'session-root' } } : { header: {} }),
    })
    const chain = await buildSessionChain(
      { id: 'session-child', session: { header: { parentSession: 'session-p1' } } },
      createParentLookup(ctx),
    )
    expect(chain).toEqual(['session-child', 'session-p1', 'session-p2', 'session-root'])
    await ctx.fiber.dispose()
  })
})
