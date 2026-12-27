// 内置 Agent 的 Host 一侧（src/agent/）：真实的 cordis Context，dsh 的服务是替身（fakes.ts）。
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '../../src/shared/protocol.ts'
import { waitFor } from '../host/harness.ts'
import { KIMI, modelLookup } from '../llm/models.ts'
import { settle } from '../tools/fakes.ts'
import { CHAT, fakeAppConnection, fakeDsh, PREVIEW, sendParams, start, TALK, type FakeAgent, type FakeDsh } from './fakes.ts'

const opened: FakeDsh[] = []
afterEach(async () => {
  for (const dsh of opened.splice(0)) await dsh.close()
})

async function setup() {
  const dsh = await fakeDsh()
  opened.push(dsh)
  const plugin = start(dsh)
  await plugin.fiber
  await settle()
  const app = fakeAppConnection()
  return { dsh, plugin, app, handlers: plugin.host().handlers }
}

function feed(dsh: FakeDsh, sessionId = 'session-1') {
  const target = dsh.feeds.get(sessionId)
  if (target === undefined) throw new Error('no follow yet')
  const turn = dsh.agents.get(sessionId)?.turn ?? 0
  const event = (type: string, data: Record<string, unknown> = {}): void => {
    target.push({ type: 'event', event: { type, data: { turn, ...data } } })
  }
  return {
    say: (text: string): void => {
      target.push({ type: 'assistant-stream', frame: { type: 'start', turn } })
      target.push({ type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'text-delta', text } } })
    },
    /** 写着工具的参数：dsh 只有写完才报 tool/call。 */
    args: (argumentsDelta: string): void => {
      target.push({ type: 'assistant-stream', frame: { type: 'start', turn } })
      target.push({ type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'tool-call-delta', index: 0, id: 'c1', argumentsDelta } } })
    },
    drop: (): void => {
      target.push({ type: 'assistant-stream', frame: { type: 'end', outcome: { kind: 'committed', eventType: 'assistant/attempt' } } })
    },
    event,
    end: (reason: unknown = { kind: 'completed' }): void => {
      event('turn/end', { reason })
    },
  }
}

const last = (events: AgentEvent[]): AgentEvent | undefined => events.at(-1)
const agent = (dsh: FakeDsh, id = 'session-1'): FakeAgent => {
  const found = dsh.agents.get(id)
  if (found === undefined) throw new Error(`no ${id}`)
  return found
}
const rejection = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => null, (error: unknown) => error)

describe('agent.send', () => {
  it('第一句：建会话、先改名、挂好这段对话自己的 MCP、选模型，再发', async () => {
    const { dsh, app, handlers } = await setup()
    dsh.defaultModel = { provider: 'fake', model: 'fake-flash', reasoningEffort: 'high' }
    const params = sendParams({ title: `第一\n行 ${'长'.repeat(40)}` })
    expect(await handlers['agent.send'](params, app.connection)).toEqual({ sessionId: 'session-1' })
    expect(dsh.log).toEqual(['workspace daybook agent', 'create ws-1 daybook', 'rename', 'mount', 'follow', 'prompt'])
    expect(Buffer.byteLength(agent(dsh).title)).toBeLessThanOrEqual(80)
    expect(agent(dsh).title.startsWith('第一 行 长')).toBe(true)
    expect(dsh.mounts).toEqual([{ url: params.mcp.url, authorization: `Bearer ${params.mcp.token}`, agent: 'session-1' }])
    expect(agent(dsh).tools).toEqual([PREVIEW])
    expect(agent(dsh).restrictions).toBe(1)
    expect(agent(dsh).prompt()).toBe('SECRET-SYSTEM')
    expect(agent(dsh).selections).toEqual([{ provider: 'fake', model: 'fake-flash', reasoningEffort: 'off' }])
    expect(dsh.prompts).toEqual([{ requestId: 'req-1', sessionId: 'session-1', text: 'SECRET-TEXT' }])
  })

  it('事件：正文是到目前为止的全文，工具前先推完正文，说完带用量和模型', async () => {
    const { dsh, app, handlers } = await setup()
    await handlers['agent.send'](sendParams(), app.connection)
    const f = feed(dsh)
    f.say('我看看。')
    f.event('assistant/message', { usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } })
    f.event('tool/call', { name: PREVIEW })
    f.say('好了。')
    f.event('assistant/message', { usage: { inputTokens: 20, outputTokens: 3, cacheReadTokens: 5, totalTokens: 28 } })
    f.end()
    await waitFor(() => last(app.events)?.type === 'done', 'done')
    const base = { talkId: TALK, round: 1 }
    expect(app.events).toEqual([
      { ...base, type: 'text', text: '我看看。' },
      { ...base, type: 'tool', name: 'daybook_preview' },
      { ...base, type: 'text', text: '我看看。\n\n好了。' },
      {
        ...base,
        type: 'done',
        text: '我看看。\n\n好了。',
        usage: { inputTokens: 30, outputTokens: 5, cacheReadTokens: 5, cacheWriteTokens: 0, totalTokens: 40 },
        model: { provider: 'fake', model: 'fake-flash', name: 'Fake Flash' },
      },
    ])
  })

  it('写很长的工具参数时没有正文：隔一段推一次心跳，小程序才不会当成没有回应', async () => {
    const { dsh, app, handlers } = await setup()
    const clock = vi.spyOn(performance, 'now')
    try {
      const startedAt = performance.now()
      clock.mockReturnValue(startedAt)
      await handlers['agent.send'](sendParams(), app.connection)
      const f = feed(dsh)
      f.args('{"items":[')
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(app.events).toEqual([])
      clock.mockReturnValue(startedAt + 21_000)
      f.args('SECRET')
      f.args('SECRET')
      await waitFor(() => app.events.length > 0, 'heartbeat')
      clock.mockReturnValue(startedAt + 42_000)
      f.args('SECRET')
      await waitFor(() => app.events.length > 1, 'second heartbeat')
      expect(app.events).toEqual([1, 2].map(() => ({ talkId: TALK, round: 1, type: 'text', text: '' })))
    } finally {
      clock.mockRestore()
    }
  })

  it('断流重说：先撤掉说过的，再报正在重试；出错时带错误码结束', async () => {
    const { dsh, app, handlers } = await setup()
    await handlers['agent.send'](sendParams(), app.connection)
    const f = feed(dsh)
    f.say('前半句')
    await waitFor(() => app.events.length === 1, 'first text')
    f.drop()
    f.event('llm/retry', { failure: { code: 'TRANSPORT', message: 'SECRET-PROVIDER' } })
    f.end({ kind: 'error', error: { code: 'AUTH', message: 'SECRET-PROVIDER' } })
    await waitFor(() => last(app.events)?.type === 'error', 'error')
    expect(app.events.map(({ talkId: _talk, round: _round, ...rest }) => rest)).toEqual([
      { type: 'text', text: '前半句' },
      { type: 'text', text: '' },
      { type: 'retry', error: { code: 'daybook/llm/network' } },
      { type: 'error', error: { code: 'daybook/llm/auth' } },
    ])
  })

  it('第二句接着同一个会话；地址没变不重挂，变了就换', async () => {
    const { dsh, app, handlers } = await setup()
    const { sessionId } = await handlers['agent.send'](sendParams(), app.connection)
    await handlers['agent.send'](sendParams({ round: 2, sessionId }), app.connection)
    expect(dsh.mounts).toHaveLength(1)
    const mcp = { url: `http://127.0.0.1:41299/mcp/dsh/${TALK}`, token: 'B'.repeat(64) }
    expect(await handlers['agent.send'](sendParams({ round: 3, sessionId, mcp, system: '新规则' }), app.connection)).toEqual({ sessionId })
    expect(dsh.mounts.map(mount => mount.url)).toEqual([sendParams().mcp.url, mcp.url])
    expect(agent(dsh).tools).toEqual([PREVIEW])
    expect(agent(dsh).prompt()).toBe('新规则')
    expect(dsh.log.filter(step => step.startsWith('create'))).toHaveLength(1)
  })

  it('归档的先解档；dsh 重启后先恢复，提示词用日志里上一次的；会话没了就重建并交回新的 ID', async () => {
    const { dsh, app, handlers } = await setup()
    const saved = {
      type: 'system/message',
      data: { message: { content: [{ type: 'text', text: '上一次的提示词' }], source: { sections: [{ name: 'daybook', state: 'active', contentIndex: 0 }] } } },
    }
    // 用户先在 dsh 页面里打开它：小程序还没给提示词。
    const restored = await dsh.open('session-old', [saved, { type: 'turn/end', data: {} }])
    expect(restored.prompt()).toBe('上一次的提示词')
    expect(restored.tools).toEqual([])
    dsh.archived.add('session-old')
    expect(await handlers['agent.send'](sendParams({ sessionId: 'session-old' }), app.connection)).toEqual({ sessionId: 'session-old' })
    expect(dsh.archived.size).toBe(0)
    expect(restored.prompt()).toBe('SECRET-SYSTEM')
    const other = `tlk_${'b'.repeat(32)}`
    const gone = sendParams({ talkId: other, requestId: 'req-b1', sessionId: 'session-gone' })
    expect(await handlers['agent.send'](gone, app.connection)).toEqual({ sessionId: 'session-1' })
    // 小程序没等到那次回复，还拿着旧的：不再重建。
    expect(await handlers['agent.send']({ ...gone, round: 2, requestId: 'req-b2' }, app.connection)).toEqual({ sessionId: 'session-1' })
  })

  it('同一个对话里换了一段：还是那个会话，工具不重挂；前一段还在跑的先停', async () => {
    const { dsh, app, handlers } = await setup()
    const other = `tlk_${'b'.repeat(32)}`
    expect(await handlers['agent.send'](sendParams(), app.connection)).toEqual({ sessionId: 'session-1' })
    const mounts = dsh.log.filter(step => step.startsWith('mount')).length
    expect(await handlers['agent.send'](sendParams({ talkId: other, chatId: CHAT, sessionId: 'session-1', requestId: 'req-b1' }), app.connection)).toEqual({ sessionId: 'session-1' })
    expect(dsh.log.filter(step => step.startsWith('create'))).toHaveLength(1)
    expect(dsh.log.filter(step => step.startsWith('mount'))).toHaveLength(mounts)
    expect(dsh.prompts.map(prompt => prompt.requestId)).toEqual(['req-1', 'req-b1'])
    // 事件带着各自那一段；停的是现在这段
    const { cancels } = agent(dsh)
    await handlers['agent.cancel']({ talkId: TALK }, app.connection)
    expect(agent(dsh).cancels).toBe(cancels)
    await handlers['agent.cancel']({ talkId: other }, app.connection)
    expect(agent(dsh).cancels).toBe(cancels + 1)
  })

  it('同一段里换了新的对话：不接旧会话', async () => {
    const { app, handlers } = await setup()
    await handlers['agent.send'](sendParams(), app.connection)
    expect(await handlers['agent.send'](sendParams({ chatId: `tlk_${'d'.repeat(32)}`, round: 2 }), app.connection)).toEqual({ sessionId: 'session-2' })
  })

  it('会话正被同一个 DSH_HOME 里的另一个 dsh 占着：另建一个接着说，交回新的 ID', async () => {
    const { dsh, app, handlers } = await setup()
    dsh.held.add('session-held')
    expect(await handlers['agent.send'](sendParams({ sessionId: 'session-held' }), app.connection)).toEqual({ sessionId: 'session-1' })
    expect(dsh.prompts).toEqual([{ requestId: 'req-1', sessionId: 'session-1', text: 'SECRET-TEXT' }])
  })

  it('会话是更新的 dsh 写的、退回旧版后打不开：另建一个接着说；别的打不开照旧报错，不悄悄丢掉历史', async () => {
    const { dsh, app, handlers } = await setup()
    dsh.refused.set('session-newer', 'resume failed: session "session-newer" contains event type "environment/change" (seq 5) unknown to this harness version')
    expect(await handlers['agent.send'](sendParams({ sessionId: 'session-newer' }), app.connection)).toEqual({ sessionId: 'session-1' })
    expect(dsh.prompts.map(prompt => prompt.sessionId)).toEqual(['session-1'])
    dsh.refused.set('session-bad', 'resume failed: EIO')
    await expect(handlers['agent.send'](sendParams({ talkId: 'tlk-b', sessionId: 'session-bad' }), app.connection))
      .rejects.toMatchObject({ code: 'daybook/host/unavailable', detail: 'gateway/internal' })
    expect(dsh.prompts).toHaveLength(1)
  })

  it('模型跟着用户在 dsh 里的默认走；关不掉思考时用最低的一档', async () => {
    const { dsh, app, handlers } = await setup()
    dsh.efforts = ['high', 'max']
    const { sessionId } = await handlers['agent.send'](sendParams(), app.connection)
    dsh.defaultModel = { provider: 'other', model: 'pro', reasoningEffort: 'max' }
    await handlers['agent.send'](sendParams({ round: 2, sessionId, reasoning: 'default' }), app.connection)
    expect(agent(dsh).selections).toEqual([{ provider: 'fake', model: 'fake-flash', reasoningEffort: 'high' }, { provider: 'other', model: 'pro', reasoningEffort: 'max' }])
  })

  it('参数不合格、地址不是本机的，不往下走', async () => {
    const { dsh, app, handlers } = await setup()
    const bad = [
      sendParams({ talkId: 'a b' }), sendParams({ text: '  ' }), sendParams({ system: '' }), sendParams({ round: 1.5 }),
      sendParams({ pick: { model: { provider: 'moonshot' } } as never }), sendParams({ pick: { effort: '' } }),
      sendParams({ mcp: { url: 'http://192.0.2.1:80/mcp/dsh/x', token: 'A'.repeat(64) } }),
      sendParams({ mcp: { url: 'http://127.0.0.1:80/x', token: 'bad\r\ntoken-with-a-line-break' } }),
    ]
    for (const params of bad) expect(await rejection(handlers['agent.send'](params, app.connection))).toMatchObject({ code: 'daybook/invalid-params' })
    expect(dsh.log).toEqual([])
  })

  it('工具接不上：不发这句话，报 tools-failed；下一句再试，还是同一个会话', async () => {
    const { dsh, app, handlers } = await setup()
    dsh.mcpError = Object.assign(new Error('SECRET-URL'), { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) })
    expect(await rejection(handlers['agent.send'](sendParams(), app.connection))).toMatchObject({ code: 'daybook/agent/tools-failed', detail: 'ECONNREFUSED' })
    expect(dsh.prompts).toEqual([])
    dsh.mcpError = null
    expect(await handlers['agent.send'](sendParams({ round: 2 }), app.connection)).toEqual({ sessionId: 'session-1' })
  })
})

describe('用户选了模型', () => {
  const kimi = { ...KIMI, efforts: ['low', 'high', 'max'], defaultEffort: 'max' }

  it('选的模型和强度交给 dsh，默认里的强度不跟过去；中途换、换回默认都是同一个会话', async () => {
    const { dsh, app, handlers } = await setup()
    dsh.defaultModel = { provider: 'fake', model: 'fake-flash', reasoningEffort: 'medium' }
    dsh.models = modelLookup([kimi])
    const { sessionId } = await handlers['agent.send'](sendParams({ pick: { model: KIMI } }), app.connection)
    await handlers['agent.send'](sendParams({ round: 2, sessionId, pick: { model: KIMI, effort: 'high' } }), app.connection)
    // 换过默认模型之后，之前选的档位可能就不在了：按自动，不报错。
    await handlers['agent.send'](sendParams({ round: 3, sessionId, pick: { model: KIMI, effort: 'medium' } }), app.connection)
    await handlers['agent.send'](sendParams({ round: 4, sessionId, pick: { effort: 'high' } }), app.connection)
    await handlers['agent.send'](sendParams({ round: 5, sessionId }), app.connection)
    expect(agent(dsh).selections).toEqual([
      { ...KIMI, reasoningEffort: 'low' },
      { ...KIMI, reasoningEffort: 'high' },
      { ...KIMI, reasoningEffort: 'low' },
      { provider: 'fake', model: 'fake-flash', reasoningEffort: 'high' },
      { provider: 'fake', model: 'fake-flash', reasoningEffort: 'off' },
    ])
    expect(dsh.prompts.map(prompt => prompt.sessionId)).toEqual(Array(5).fill('session-1'))
  })

  it('清单还没读到：放行，档位现问一次', async () => {
    const { dsh, app, handlers } = await setup()
    dsh.efforts = ['low', 'max']
    await handlers['agent.send'](sendParams({ pick: { model: KIMI, effort: 'max' } }), app.connection)
    expect(agent(dsh).selections).toEqual([{ ...KIMI, reasoningEffort: 'max' }])
  })

  it('选的已经不在了：不建会话、不发这句话，报 model-gone；换一个再说，历史里没有重复的', async () => {
    const { dsh, app, handlers } = await setup()
    dsh.models = modelLookup([])
    expect(await rejection(handlers['agent.send'](sendParams({ pick: { model: KIMI } }), app.connection))).toMatchObject({ code: 'daybook/llm/model-gone' })
    expect(dsh.log).toEqual([])
    await handlers['agent.send'](sendParams({ round: 2 }), app.connection)
    expect(dsh.prompts.map(prompt => prompt.requestId)).toEqual(['req-2'])
  })

  it('请求发出去才发现密钥没了：用自己选的报 model-gone，跟着默认的还是 no-model', async () => {
    const { dsh, app, handlers } = await setup()
    dsh.models = modelLookup([kimi])
    const failed = async (params: Parameters<typeof sendParams>[0]): Promise<unknown> => {
      await handlers['agent.send'](sendParams(params), app.connection)
      const { length } = app.events
      const f = feed(dsh)
      f.end({ kind: 'error', error: { code: 'MISSING_CREDENTIAL', message: 'SECRET' } })
      await waitFor(() => app.events.length > length, 'error')
      return last(app.events)
    }
    expect(await failed({ pick: { model: KIMI } })).toEqual({ talkId: TALK, round: 1, type: 'error', error: { code: 'daybook/llm/model-gone' } })
    expect(await failed({ round: 2, pick: { effort: 'low' } })).toMatchObject({ error: { code: 'daybook/llm/no-model' } })
  })

  it('dsh 当场拒绝也一样；和模型无关的拒绝照旧', async () => {
    const { dsh, app, handlers } = await setup()
    const controller = (dsh.ctx.get as (name: string) => unknown)('sessionController') as { prompt: () => Promise<unknown> }
    const refuse = async (code: string, round: number): Promise<unknown> => {
      controller.prompt = () => Promise.reject(Object.assign(new Error('SECRET'), { code }))
      return await rejection(handlers['agent.send'](sendParams({ round, pick: { model: KIMI } }), app.connection))
    }
    expect(await refuse('NO_ADAPTER', 1)).toMatchObject({ code: 'daybook/llm/model-gone' })
    expect(await refuse('session/agent-busy', 2)).toMatchObject({ code: 'daybook/host/unavailable', detail: 'session/agent-busy' })
  })

  it('说完报的是选的那个模型', async () => {
    const { dsh, app, handlers } = await setup()
    dsh.models = modelLookup([kimi])
    await handlers['agent.send'](sendParams({ pick: { model: KIMI } }), app.connection)
    const f = feed(dsh)
    f.say('好了。')
    f.end()
    await waitFor(() => last(app.events)?.type === 'done', 'done')
    expect(last(app.events)).toMatchObject({ model: KIMI })
  })
})

describe('停、改口、断开', () => {
  it('agent.cancel：dsh 那边停下，之后的什么都不推；别的连接停不了', async () => {
    const { dsh, app, handlers } = await setup()
    await handlers['agent.send'](sendParams(), app.connection)
    const f = feed(dsh)
    const { cancels } = agent(dsh)
    await handlers['agent.cancel']({ talkId: TALK }, fakeAppConnection(2).connection)
    expect(agent(dsh).cancels).toBe(cancels)
    f.say('半句')
    expect(await handlers['agent.cancel']({ talkId: TALK }, app.connection)).toEqual({})
    expect(agent(dsh).cancels).toBe(cancels + 1)
    f.end()
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(app.events).toEqual([])
  })

  it('上一句还在建会话就又说了一句：只建一个会话，只发后一句，两次都交回会话 ID', async () => {
    const { dsh, app, handlers } = await setup()
    let open = (): void => {}
    dsh.mcpGate = new Promise((resolve) => {
      open = resolve
    })
    const first = handlers['agent.send'](sendParams(), app.connection)
    await waitFor(() => dsh.mounts.length === 1, 'mounting')
    const second = handlers['agent.send'](sendParams({ round: 2 }), app.connection)
    open()
    expect(await Promise.all([first, second])).toEqual([{ sessionId: 'session-1' }, { sessionId: 'session-1' }])
    expect(dsh.prompts.map(prompt => prompt.requestId)).toEqual(['req-2'])
  })

  it('上一轮没说完就来新的一句：旧的停掉，新的一轮照常', async () => {
    const { dsh, app, handlers } = await setup()
    const { sessionId } = await handlers['agent.send'](sendParams(), app.connection)
    const old = feed(dsh)
    await handlers['agent.send'](sendParams({ round: 2, sessionId }), app.connection)
    old.say('旧的')
    const f = feed(dsh)
    f.say('新的')
    f.end()
    await waitFor(() => last(app.events)?.type === 'done', 'done')
    expect(app.events.every(event => event.round === 2)).toBe(true)
    expect(last(app.events)).toMatchObject({ text: '新的' })
  })

  it('小程序断开：停掉它的那几轮，卸掉它的工具', async () => {
    const { dsh, app, handlers } = await setup()
    await handlers['agent.send'](sendParams(), app.connection)
    const { cancels } = agent(dsh)
    app.close()
    await waitFor(() => agent(dsh).tools.length === 0, 'unmounted')
    expect(agent(dsh).cancels).toBe(cancels + 1)
    const again = fakeAppConnection(2)
    await handlers['agent.send'](sendParams({ round: 2, sessionId: 'session-1' }), again.connection)
    expect(agent(dsh).tools).toEqual([PREVIEW])
  })

  it('话还没被领走就在 dsh 里被删掉：按取消结束', async () => {
    const { dsh, app, handlers } = await setup()
    await handlers['agent.send'](sendParams(), app.connection)
    dsh.ctx.emit('agent/inbox/discarded' as never, { message: { source: { kind: 'user', rpcId: 'req-1' } } } as never)
    expect(app.events).toEqual([{ talkId: TALK, round: 1, type: 'error', error: { code: 'daybook/llm/cancelled' } }])
  })
})

describe('会话的装配和收尾', () => {
  it('别的预设的会话不碰', async () => {
    const { dsh } = await setup()
    const other = await dsh.open('session-std', [], 'startup', 'standard')
    expect([other.restrictions, other.sections.length]).toEqual([0, 0])
  })

  it('认不出会话用的哪个预设（dsh 改了接口）：只记一条警告，别人的会话照常打开', async () => {
    const { dsh } = await setup()
    dsh.presetsBroken = true
    const other = await dsh.open('session-std', [], 'startup', 'standard')
    expect([other.restrictions, other.sections.length]).toEqual([0, 0])
  })

  it('插件停用时都卸掉；重新启用时给已经开着的补上限制和提示词，工具等下一句', async () => {
    const { dsh, plugin, app, handlers } = await setup()
    await handlers['agent.send'](sendParams(), app.connection)
    await plugin.fiber.dispose()
    expect([agent(dsh).restrictions, agent(dsh).sections.length, agent(dsh).tools.length]).toEqual([0, 0, 0])
    const next = start(dsh)
    await next.fiber
    await waitFor(() => agent(dsh).sections.length === 1, 'reattached')
    expect([agent(dsh).restrictions, agent(dsh).tools.length]).toEqual([1, 0])
    await next.host().handlers['agent.send'](sendParams({ round: 2, sessionId: 'session-1' }), app.connection)
    expect(agent(dsh).tools).toEqual([PREVIEW])
  })

  it('会话日志上传：排除 daybook 预设的和教练目录里的，别的不排除', async () => {
    const { dsh } = await setup()
    await dsh.open('session-a')
    const std = await dsh.open('session-b', [], 'startup', 'standard')
    std.session.header.cwd = '/elsewhere'
    const coach = await dsh.open('session-c', [], 'startup', 'standard')
    coach.session.header.cwd = join(dsh.dir, 'coach')
    const [excluded] = dsh.exclusions
    expect(['session-a', 'session-b', 'session-c', 'session-x'].map(sessionId => excluded?.({ sessionId }))).toEqual([true, false, true, false])
  })

  it('日志和错误里没有提示词、用户的话、口令、供应商的原文', async () => {
    const { dsh, plugin, app, handlers } = await setup()
    await handlers['agent.send'](sendParams(), app.connection)
    feed(dsh).end({ kind: 'error', error: { code: 'SERVER', message: 'SECRET-PROVIDER' } })
    await waitFor(() => last(app.events)?.type === 'error', 'error')
    dsh.mcpError = new Error('SECRET-URL')
    const mcp = { url: `http://127.0.0.1:41299/mcp/dsh/${TALK}`, token: 'SECRETOTHER'.repeat(4) }
    const error = await rejection(handlers['agent.send'](sendParams({ round: 2, sessionId: 'session-1', mcp }), app.connection))
    expect(plugin.log.calls.length).toBeGreaterThan(0)
    expect(plugin.log.text() + JSON.stringify(app.events) + String(error)).not.toMatch(/SECRET|写周报/)
  })
})

describe('能不能用', () => {
  it('预设不在、坏了、组件解析不到时说明原因，变了才通知', async () => {
    const { dsh, plugin } = await setup()
    const { status } = plugin.host()
    await waitFor(() => status.get().available, 'available')
    const changed = vi.fn()
    status.onChange(changed)
    const check = async (code: string, detail: string): Promise<void> => {
      status.refresh()
      await waitFor(() => status.get().error?.detail === detail, detail)
      expect(status.get()).toEqual({ available: false, error: { code, detail } })
    }
    dsh.presets = [{ id: 'standard' }]
    await check('daybook/agent/unavailable', 'preset-missing')
    dsh.presets = [{ id: 'daybook', broken: '/Users/someone/SECRET' }]
    await check('daybook/agent/unavailable', 'preset-broken')
    status.refresh()
    await settle()
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('dsh-mcp-client 解析不到：只是内置 Agent 不可用', async () => {
    const dsh = await fakeDsh()
    opened.push(dsh)
    dsh.loadMcpClient = () => Promise.reject(Object.assign(new Error('Cannot find package'), { code: 'ERR_MODULE_NOT_FOUND' }))
    const plugin = start(dsh)
    await plugin.fiber
    await waitFor(() => plugin.host().status.get().error?.detail === 'ERR_MODULE_NOT_FOUND', 'status')
    expect(await rejection(plugin.host().handlers['agent.send'](sendParams(), fakeAppConnection().connection)))
      .toMatchObject({ code: 'daybook/agent/unavailable', detail: 'ERR_MODULE_NOT_FOUND' })
  })
})
