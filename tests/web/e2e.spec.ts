// 端到端测试命令（design-spec 4.4、13；testing-plan 第 5 节要的 Host 一侧命令：状态快照、请求计数、用假会话 ID 调用工具）。

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import type { AppConnection } from '../../src/link.ts'
import type { HostToAppRequests } from '../../src/shared/protocol.ts'
import { createE2eRunner, type E2eCounters, type E2eDeps } from '../../src/web/e2e.ts'
import { StatusStore } from '../../src/web/status-store.ts'
import { statusPieces, trapUnexpectedErrors } from './fixtures.ts'

trapUnexpectedErrors()

function setup(overrides: Partial<E2eDeps> = {}) {
  const store = new StatusStore(statusPieces())
  const counters: E2eCounters = { coachStart: 0, genStart: 2, genCancel: 0, dshOpen: 1 }
  const requests: Array<{ method: string; params: unknown; options: unknown }> = []
  let reply: unknown = { ok: true, data: { done: true } }
  const connection = {
    request: async (method: keyof HostToAppRequests, params: unknown, options?: unknown) => {
      requests.push({ method, params, options })
      return reply
    },
  } as unknown as AppConnection
  let current: AppConnection | null = null
  const executed: Array<{ args: unknown; exec: ToolRunContext }> = []
  const runner = createE2eRunner({
    link: { current: () => current },
    status: () => store.snapshot(),
    counters: () => ({ ...counters }),
    tool: (name) => {
      if (name !== 'daybook_scope') return undefined
      return {
        execute: async (args: unknown, exec: ToolRunContext) => {
          executed.push({ args, exec })
          return { attached: false, projects: [{ id: 'prj_1', name: 'Only titles' }] }
        },
      }
    },
    timeoutMs: 1_234,
    ...overrides,
  })
  return {
    runner,
    store,
    requests,
    executed,
    connect: () => {
      current = connection
    },
    reply: (value: unknown) => {
      reply = value
    },
  }
}

describe('Host 一侧的命令', () => {
  it('host.status 给出配置页的状态快照和请求计数；host.counters 只给计数', async () => {
    const { runner, store } = setup()
    const counters = { coachStart: 0, genStart: 2, genCancel: 0, dshOpen: 1 }
    expect(await runner({ action: 'host.status' })).toEqual({ ok: true, data: { status: store.snapshot(), counters } })
    expect(await runner({ action: 'host.counters' })).toEqual({ ok: true, data: counters })
  })

  it('host.tool 以给定的会话 ID 调用已注册工具的 execute，返回投影后的值', async () => {
    const { runner, executed } = setup()
    const result = await runner({ action: 'host.tool', params: { name: 'daybook_scope', sessionId: 'session-not-bound' } })
    expect(result).toEqual({ ok: true, data: { value: { attached: false, projects: [{ id: 'prj_1', name: 'Only titles' }] } } })
    expect(executed).toHaveLength(1)
    const exec = executed[0]?.exec
    expect(exec?.agent).toEqual({ id: 'session-not-bound' })
    expect(exec?.callId).toMatch(/^daybook-e2e-\d+$/)
    expect(exec?.signal.aborted).toBe(false)
    expect(executed[0]?.args).toEqual({})
  })

  it('host.tool 的参数不对、工具没注册、工具失败时以 ok: false 回复', async () => {
    const failing = setup({
      tool: () => ({
        execute: async () => {
          throw new Error('daybook 小程序没有连接，无法读取资料\n第二行')
        },
      }),
    })
    expect(await failing.runner({ action: 'host.tool', params: { name: 'daybook_scope', sessionId: 's-1' } }))
      .toEqual({ ok: false, error: { code: 'daybook/internal', detail: 'daybook 小程序没有连接，无法读取资料' } })
    const { runner } = setup()
    expect(await runner({ action: 'host.tool', params: { name: 'daybook_materials', sessionId: 's-1' } }))
      .toEqual({ ok: false, error: { code: 'daybook/internal', detail: 'tool not registered' } })
    for (const params of [
      undefined,
      { name: 'run_code', sessionId: 's-1' },
      { name: 'daybook_scope', sessionId: 'has space' },
      { name: 'daybook_scope', sessionId: 's-1', args: [1] },
    ]) {
      const result = await runner(params === undefined ? { action: 'host.tool' } : { action: 'host.tool', params })
      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe('daybook/invalid-params')
    }
  })
})

describe('转给小程序的命令', () => {
  it('小程序没连着时 channel/closed；连着时原样转给 e2e.run', async () => {
    const { runner, requests, connect } = setup()
    expect(await runner({ action: 'call', params: { method: 'projects.list' } })).toEqual({ ok: false, error: { code: 'daybook/channel/closed' } })
    connect()
    expect(await runner({ action: 'call', params: { method: 'projects.list' } })).toEqual({ ok: true, data: { done: true } })
    expect(requests).toEqual([{ method: 'e2e.run', params: { command: { action: 'call', params: { method: 'projects.list' } } }, options: { timeoutMs: 1_234 } }])
  })

  it('小程序回的结果形状不对时按内部错误', async () => {
    const { runner, connect, reply } = setup()
    connect()
    reply('nonsense')
    expect(await runner({ action: 'status' })).toEqual({ ok: false, error: { code: 'daybook/internal', detail: 'malformed e2e.run result' } })
  })
})
