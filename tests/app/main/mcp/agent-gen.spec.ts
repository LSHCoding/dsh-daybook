// 给外部 Agent 的生成端口与路由端口（design-spec 6.1）：登记与取出、提交、取消、60 秒续时、30 分钟超时、同一种任务只许一个在途。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AGENT_KEEPALIVE_MS, AGENT_MAX_WAIT_MS, agentModelInfo, createAgentGenPort, routeGenPort } from '../../../../src/app/main/mcp/agent-gen.ts'
import type { GenPort } from '../../../../src/app/main/domain/gen-jobs.ts'
import type { GenEvent, GenStartParams } from '../../../../src/shared/protocol.ts'
import { DaybookError } from '../../../../src/shared/errors.ts'
import { agentHostId } from '../../../../src/shared/mcp.ts'

class FakeHub implements GenPort {
  readonly ensured: Array<string | undefined> = []
  readonly started: Array<{ jobId: string; hostId?: string }> = []
  readonly cancelled: string[] = []
  ensureTarget(hostId: string | undefined): void {
    this.ensured.push(hostId)
  }

  start(params: GenStartParams, _onEvent: (event: GenEvent) => void, options: { hostId?: string }): Promise<{ model: null }> {
    this.started.push({ jobId: params.jobId, ...options })
    return Promise.resolve({ model: null })
  }

  cancel(jobId: string): Promise<void> {
    this.cancelled.push(jobId)
    return Promise.resolve()
  }
}

const PARAMS: GenStartParams = { jobId: 'gen-1', purpose: 'daybook-review', system: 'SYS', user: 'USER' }

describe('routeGenPort', () => {
  it('hostId 以 agent: 开头的走 Agent 端口，其余（含 undefined）走 Host', async () => {
    const hub = new FakeHub()
    const agent = createAgentGenPort()
    const port = routeGenPort(hub, agent)
    port.ensureTarget(undefined)
    port.ensureTarget('conn-3')
    port.ensureTarget(agentHostId('codex'))
    expect(hub.ensured).toEqual([undefined, 'conn-3'])
    await port.start(PARAMS, () => {}, { hostId: agentHostId('codex') })
    await port.start({ ...PARAMS, jobId: 'gen-2' }, () => {}, { hostId: 'conn-3' })
    await port.start({ ...PARAMS, jobId: 'gen-3' }, () => {}, {})
    expect(hub.started).toEqual([{ jobId: 'gen-2', hostId: 'conn-3' }, { jobId: 'gen-3' }])
    expect(agent.has('gen-1')).toBe(true)
    expect(agent.has('gen-2')).toBe(false)
  })

  it('cancel 用 has 分流：Agent 任务取消在 Agent 端口，Host 任务仍走 HostHub', async () => {
    const hub = new FakeHub()
    const agent = createAgentGenPort()
    const port = routeGenPort(hub, agent)
    await port.start(PARAMS, () => {}, { hostId: agentHostId('kimi') })
    await port.cancel('gen-1')
    expect(agent.has('gen-1')).toBe(false)
    expect(hub.cancelled).toEqual([])
    await port.cancel('gen-host')
    expect(hub.cancelled).toEqual(['gen-host'])
  })

  it('Agent 目标的 ensureTarget 不看 Host 在线与否：Host 没有任何连接时也放行', () => {
    const hub: GenPort = {
      ensureTarget: () => {
        throw new DaybookError('daybook/host/offline')
      },
      start: () => Promise.reject(new DaybookError('daybook/host/offline')),
      cancel: () => Promise.resolve(),
    }
    const port = routeGenPort(hub, createAgentGenPort())
    expect(() => {
      port.ensureTarget(agentHostId('claude-code'))
    }).not.toThrow()
    expect(() => {
      port.ensureTarget(undefined)
    }).toThrow(DaybookError)
  })
})

describe('createAgentGenPort', () => {
  it('start 记下提示词和 Agent，take 取出；submit 推 done，模型是「外部 Agent（…）」，之后任务结束', async () => {
    const agent = createAgentGenPort()
    const events: GenEvent[] = []
    await expect(agent.start(PARAMS, event => events.push(event), { hostId: agentHostId('claude-code') })).resolves.toEqual({ model: null })
    expect(agent.take('gen-1')).toEqual({ jobId: 'gen-1', purpose: 'daybook-review', system: 'SYS', user: 'USER', agent: 'claude-code' })
    agent.submit('gen-1', '{"goal":"x"}', 'zh')
    expect(events).toEqual([{
      jobId: 'gen-1',
      type: 'done',
      text: '{"goal":"x"}',
      usage: null,
      model: { provider: 'mcp', model: 'claude-code', name: '外部 Agent（Claude Code）' },
    }])
    expect(agent.has('gen-1')).toBe(false)
    expect(agent.take('gen-1')).toBeNull()
    expect(() => {
      agent.submit('gen-1', 'again', 'zh')
    }).toThrow(DaybookError)
  })

  it('目标不是 Agent 时拒绝；cancel 之后 submit 报找不到', async () => {
    const agent = createAgentGenPort()
    expect(() => {
      agent.ensureTarget('conn-1')
    }).toThrow(DaybookError)
    expect(() => {
      agent.ensureTarget(undefined)
    }).toThrow(DaybookError)
    await expect(agent.start(PARAMS, () => {}, { hostId: 'conn-1' })).rejects.toBeInstanceOf(DaybookError)
    await agent.start(PARAMS, () => {}, { hostId: agentHostId('other') })
    await agent.cancel('gen-1')
    expect(() => {
      agent.submit('gen-1', 'x', 'zh')
    }).toThrow(DaybookError)
  })

  it('agentModelInfo 按交回时的界面语言写显示名', () => {
    expect(agentModelInfo('other', 'zh')).toEqual({ provider: 'mcp', model: 'other', name: '外部 Agent（其他）' })
    expect(agentModelInfo('other', 'en')).toEqual({ provider: 'mcp', model: 'other', name: 'External agent (Other)' })
    expect(agentModelInfo('claude-code', 'en').name).toBe('External agent (Claude Code)')
  })
})

describe('createAgentGenPort 的保活与超时', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('每 60 秒推一个空 delta（给 GenerationJobs 的看门狗续时），提交之后停止', async () => {
    vi.useFakeTimers()
    const agent = createAgentGenPort()
    const events: GenEvent[] = []
    await agent.start(PARAMS, event => events.push(event), { hostId: agentHostId('codex') })
    await vi.advanceTimersByTimeAsync(AGENT_KEEPALIVE_MS - 1)
    expect(events).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(events).toEqual([{ jobId: 'gen-1', type: 'delta', text: '' }])
    await vi.advanceTimersByTimeAsync(AGENT_KEEPALIVE_MS * 2)
    expect(events.filter(event => event.type === 'delta')).toHaveLength(3)
    agent.submit('gen-1', 'x', 'zh')
    const after = events.length
    await vi.advanceTimersByTimeAsync(AGENT_MAX_WAIT_MS)
    expect(events).toHaveLength(after)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('等满 30 分钟推 daybook/llm/timeout 并撤销登记；之后提交报找不到', async () => {
    vi.useFakeTimers()
    const agent = createAgentGenPort()
    const events: GenEvent[] = []
    await agent.start(PARAMS, event => events.push(event), { hostId: agentHostId('codex') })
    await vi.advanceTimersByTimeAsync(AGENT_MAX_WAIT_MS - 1)
    expect(agent.has('gen-1')).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(events.at(-1)).toEqual({ jobId: 'gen-1', type: 'error', error: { code: 'daybook/llm/timeout' } })
    expect(agent.has('gen-1')).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    expect(() => {
      agent.submit('gen-1', 'late', 'zh')
    }).toThrow(DaybookError)
  })

  it('取消之后定时器都停了，不再推任何事件', async () => {
    vi.useFakeTimers()
    const agent = createAgentGenPort()
    const events: GenEvent[] = []
    await agent.start(PARAMS, event => events.push(event), { hostId: agentHostId('codex') })
    await agent.cancel('gen-1')
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(AGENT_MAX_WAIT_MS)
    expect(events).toEqual([])
  })

  it('同一种 purpose 同时只许一个任务在途；换一种、或前一个结束之后可以再开', async () => {
    const agent = createAgentGenPort()
    const options = { hostId: agentHostId('codex') }
    await agent.start(PARAMS, () => {}, options)
    await expect(agent.start({ ...PARAMS, jobId: 'gen-2' }, () => {}, { hostId: agentHostId('kimi') })).rejects.toMatchObject({ code: 'daybook/invalid-params' })
    expect(agent.has('gen-2')).toBe(false)
    await expect(agent.start({ ...PARAMS, jobId: 'gen-3', purpose: 'daybook-plan' }, () => {}, options)).resolves.toEqual({ model: null })
    agent.submit('gen-1', 'x', 'zh')
    await expect(agent.start({ ...PARAMS, jobId: 'gen-4' }, () => {}, options)).resolves.toEqual({ model: null })
    await agent.cancel('gen-3')
    await agent.cancel('gen-4')
  })
})
