// 小程序和 dsh 的 Agent 之间的一轮（V0.1.9 design-spec 2.5）：发送、事件、没有回应、断开、迟到的工具调用，和什么时候带日程。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENT_GONE_MS, AGENT_MAX_CALLS, AGENT_REASONING, AGENT_SILENCE_MS, createAgentLink, type AgentLink } from '../../../src/app/main/agent-link.ts'
import type { TalkAgentPort, TalkAgentRequest, TalkPromptState } from '../../../src/app/main/domain/talks/ports.ts'
import type { AgentAccepted } from '../../../src/app/main/host-hub.ts'
import type { RulesContents } from '../../../src/app/main/rules.ts'
import { DaybookError } from '../../../src/shared/errors.ts'
import type { AgentEvent, AgentSendParams } from '../../../src/shared/protocol.ts'
import { createEnv, type TestEnv } from '../domain/helpers.ts'
import { MemoryLogger, trapProcessErrors } from './infra/helpers.ts'

trapProcessErrors()

const TALK = `tlk_${'1'.repeat(32)}`
/** 当天的对话：几段共用一个。 */
const CHAT = `tlk_${'c'.repeat(32)}`
const TOKEN = 'SECRET-TOKEN'

let env: TestEnv
let logger: MemoryLogger
let link: AgentLink
let said: string[]
let sent: Array<{ params: AgentSendParams; emit: (event: AgentEvent) => void }>
let cancelled: string[]
let available: boolean
let profile: string
let answer: (params: AgentSendParams) => Promise<AgentAccepted>
let rules: RulesContents
let hostId: string

beforeEach(() => {
  vi.useFakeTimers()
  env = createEnv()
  logger = new MemoryLogger()
  said = []
  sent = []
  cancelled = []
  available = true
  profile = 'web'
  hostId = 'h1'
  rules = { problem: null, files: [{ file: 'AGENTS.md', text: 'SECRET-RULE' }] }
  answer = () => Promise.resolve({ sessionId: 'ses-1', hostId: 'h1', profile, source: null })
  const port: TalkAgentPort = {
    promptState: (): TalkPromptState => ({
      now: env.clock.now, tz: env.clock.tz, today: '2026-11-11', viewing: null, pointing: null, preview: null, question: null, chosen: null, previous: [], others: [],
    }),
    submitPreview: () => {
      throw new Error('not here')
    },
    checkPreview: () => {
      throw new Error('not here')
    },
    agentStarted: (_, round, chatId, sessionId) => {
      expect(chatId).toBe(CHAT)
      said.push(`${round} started ${sessionId}`)
    },
    agentStep: (_, round, step) => said.push(`${round} ${step}`),
    agentText: (_, round, text) => said.push(`${round} text ${text}`),
    agentDone: (_, round, text) => said.push(`${round} done ${text}`),
    agentFailed: (_, round, error, source) => said.push(`${round} failed ${JSON.stringify(error)}${source === undefined ? '' : ` ${source.providerName}`}`),
  }
  link = createAgentLink({
    hub: {
      agentAvailable: () => available,
      activeHost: () => ({ id: hostId, profile, hostVersion: '', connectedAt: 0, outdated: null, modelAvailable: true, modelName: null, agentAvailable: true, pagesOnline: 0 }),
      sendAgent: (params, emit) => {
        sent.push({ params, emit })
        return answer(params)
      },
      cancelAgent: (talkId) => {
        cancelled.push(talkId)
        return Promise.resolve()
      },
    },
    rules: { readAll: () => rules },
    port: () => port,
    services: () => env.s,
    visibility: () => 'full',
    endpoint: chatId => Promise.resolve({ url: `http://127.0.0.1:1/mcp/dsh/${chatId}`, token: TOKEN }),
    logger,
  })
})

afterEach(() => {
  link.reset()
  vi.useRealTimers()
  env.close()
})

const ask = (round: number, text = '下午写方案', sessionId: string | null = null): TalkAgentRequest => ({ talkId: TALK, chatId: CHAT, round, sessionId, text, context: null })
const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0)
type Body = AgentEvent extends infer E ? E extends AgentEvent ? Omit<E, 'talkId' | 'round'> : never : never
const event = (index: number, body: Body): void => {
  const { params, emit } = sent[index]!
  emit({ talkId: params.talkId, round: params.round, ...body })
}
const done = (index: number, text = '好'): void => {
  event(index, { type: 'done', text, usage: null, model: null })
}

async function turn(round: number, text?: string): Promise<AgentSendParams> {
  link.run(ask(round, text))
  await settle()
  return sent.at(-1)!.params
}

describe('发送', () => {
  it('系统提示词带规则全文，话里有日程、状态和原话；标题是日子和时刻；强度先用低', async () => {
    env.s.projects.create({ name: '官网' })
    const params = await turn(1, '下午两点到四点写官网改版的方案，然后去趟超市买菜')
    expect(params).toMatchObject({
      talkId: TALK, chatId: CHAT, round: 1, title: expect.stringMatching(/^\d{2}-\d{2} \d{2}:\d{2}$/) as string,
      clientTimeZone: env.clock.tz, reasoning: AGENT_REASONING,
      mcp: { url: `http://127.0.0.1:1/mcp/dsh/${CHAT}`, token: TOKEN },
    })
    expect(AGENT_REASONING).toBe('low')
    expect(params).not.toHaveProperty('sessionId')
    expect(params.system).toContain('SECRET-RULE')
    expect(params.text).toMatch(/^<daybook_data>\n[\s\S]*官网[\s\S]*<daybook_state>[\s\S]*<\/daybook_state>\n\n下午两点到四点写/)
    expect(said).toEqual(['1 started ses-1'])
  })

  it('没有能用的 Agent 当场抛 offline；规则文件夹读不了也当场说，不装作没有规则', () => {
    available = false
    expect(() => {
      link.run(ask(1))
    }).toThrow('daybook/host/offline')
    available = true
    rules = { problem: 'missing', files: [] }
    expect(() => {
      link.run(ask(1))
    }).toThrow('daybook/rules/unavailable')
    expect(sent).toEqual([])
  })

  it('发不出去：这一轮失败，只带错误码', async () => {
    answer = () => Promise.reject(new DaybookError('daybook/agent/tools-failed', 'SECRET detail'))
    await turn(1)
    expect(said).toEqual(['1 failed {"code":"daybook/agent/tools-failed"}'])
    answer = () => Promise.reject(new TypeError('SECRET'))
    await turn(2)
    await vi.advanceTimersByTimeAsync(AGENT_GONE_MS)
    expect(said.at(-1)).toBe('2 failed {"code":"daybook/host/unavailable"}')
    expect(logger.dump()).not.toContain('SECRET')
  })
})

describe('事件', () => {
  it('工具名翻成一行灰字，认不出的写「在想」；重试完了换回来；说完收尾', async () => {
    await turn(1)
    said = []
    for (const name of ['daybook_get_schedule', 'daybook_get_task', 'daybook_list_projects', 'daybook_list_entries', 'daybook_search', 'daybook_preview', 'x', 'constructor', 'toString', '__proto__']) {
      event(0, { type: 'tool', name })
    }
    event(0, { type: 'retry', error: { code: 'daybook/llm/failed' } })
    event(0, { type: 'text', text: '半句' })
    event(0, { type: 'text', text: '半句完' })
    done(0, '半句完')
    event(0, { type: 'text', text: '晚到' })
    expect(said).toEqual([
      '1 reading-schedule', '1 reading-tasks', '1 reading-projects', '1 reading-entries', '1 searching', '1 previewing', '1 thinking', '1 thinking', '1 thinking', '1 thinking', '1 retrying',
      '1 thinking', '1 text 半句', '1 text 半句完', '1 done 半句完',
    ])
    await vi.advanceTimersByTimeAsync(AGENT_SILENCE_MS * 2)
    expect(said).toHaveLength(15)
    expect(cancelled).toEqual([])
  })

  it('出错：只交错误码，认不出的按模型出错', async () => {
    await turn(1)
    event(0, { type: 'error', error: { code: 'daybook/llm/auth' } })
    await turn(2)
    event(1, { type: 'error', error: { code: 'vendor said SECRET' } })
    expect(said.filter(line => line.includes('failed'))).toEqual(['1 failed {"code":"daybook/llm/auth"}', '2 failed {"code":"daybook/llm/failed"}'])
  })

  it('等回话的途中 dsh 退出：连接断了、或者先报处理不了随后断开，都算 dsh 没开；dsh 还在的照实说', async () => {
    await turn(1)
    event(0, { type: 'error', error: { code: 'daybook/channel/closed' } })
    expect(said.at(-1)).toBe('1 failed {"code":"daybook/host/offline"}')

    await turn(2)
    event(1, { type: 'error', error: { code: 'daybook/host/unavailable' } })
    expect(said.at(-1)).toBe('2 started ses-1')
    expect(link.roundOf(CHAT)).toBeNull()
    available = false
    await vi.advanceTimersByTimeAsync(AGENT_GONE_MS)
    expect(said.at(-1)).toBe('2 failed {"code":"daybook/host/offline"}')

    available = true
    await turn(3)
    event(2, { type: 'error', error: { code: 'daybook/host/unavailable' } })
    await vi.advanceTimersByTimeAsync(AGENT_GONE_MS)
    expect(said.at(-1)).toBe('3 failed {"code":"daybook/host/unavailable"}')

    // 等着看的时候按了停：不再说什么
    await turn(4)
    event(3, { type: 'error', error: { code: 'daybook/host/unavailable' } })
    link.cancel(TALK)
    await vi.advanceTimersByTimeAsync(AGENT_GONE_MS)
    expect(said.at(-1)).toBe('4 started ses-1')
  })

  it('60 秒没有动静算没有回应并取消；事件、工具调用都算动静', async () => {
    await turn(1)
    await vi.advanceTimersByTimeAsync(AGENT_SILENCE_MS - 1)
    event(0, { type: 'tool', name: 'daybook_search' })
    await vi.advanceTimersByTimeAsync(AGENT_SILENCE_MS - 1)
    expect(link.roundOf(CHAT)).toEqual({ talkId: TALK, round: 1 })
    await vi.advanceTimersByTimeAsync(AGENT_SILENCE_MS - 1)
    expect(cancelled).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(cancelled).toEqual([TALK])
    expect(said.at(-1)).toBe('1 failed {"code":"daybook/talk/no-response"}')
    expect(link.roundOf(CHAT)).toBeNull()
  })

  it('一轮里反复调工具：到了上限就取消，说清楚；下一轮重新数', async () => {
    await turn(1)
    for (let i = 0; i < AGENT_MAX_CALLS; i++) event(0, { type: 'tool', name: 'daybook_get_schedule' })
    expect(cancelled).toEqual([])
    event(0, { type: 'tool', name: 'daybook_get_schedule' })
    expect(cancelled).toEqual([TALK])
    expect(said.at(-1)).toBe('1 failed {"code":"daybook/talk/too-many-steps"}')
    expect(link.roundOf(CHAT)).toBeNull()
    await turn(2)
    event(1, { type: 'tool', name: 'daybook_get_schedule' })
    expect(said.at(-1)).toBe('2 reading-schedule')
  })

  it('发出去一直没有回复也算没有回应', async () => {
    answer = () => new Promise(() => {})
    await turn(1)
    await vi.advanceTimersByTimeAsync(AGENT_SILENCE_MS)
    expect(said).toEqual(['1 failed {"code":"daybook/talk/no-response"}'])
  })

  it('按了停：之后到的都不理；会话照样记住，下一句接着用', async () => {
    link.run(ask(1))
    link.cancel(TALK)
    await settle()
    // 还没发就停了：不发
    expect(sent).toEqual([])
    link.run(ask(2))
    await settle()
    link.cancel(TALK)
    event(0, { type: 'text', text: '晚到' })
    expect(said).toEqual(['2 started ses-1'])
    expect(await turn(3)).toMatchObject({ sessionId: 'ses-1' })
  })

  it('同一个对话里另起一段：同一个会话，日程没变不再给一遍；工具算在新的那一段上；没说过话的对话不认', async () => {
    await turn(1)
    event(0, { type: 'text', text: '好' })
    done(0)
    const other = `tlk_${'2'.repeat(32)}`
    link.run({ ...ask(1, '五点回邮件'), talkId: other })
    await settle()
    expect(sent.at(-1)!.params).toMatchObject({ talkId: other, chatId: CHAT, sessionId: 'ses-1' })
    expect(sent.at(-1)!.params.text).not.toContain('<daybook_data>')
    expect(link.roundOf(CHAT)).toEqual({ talkId: other, round: 1 })
    expect(link.knows(CHAT)).toBe(true)
    expect(link.knows(other)).toBe(false)
    link.reset()
    expect(link.knows(CHAT)).toBe(false)
  })

  it('上一段照写完了、那一轮还没收尾就说下一句：工具算在新的那一段上', async () => {
    await turn(1)
    event(0, { type: 'tool', name: 'daybook_preview' })
    const other = `tlk_${'2'.repeat(32)}`
    link.run({ ...ask(1, '七点到八点散步'), talkId: other })
    await settle()
    expect(link.roundOf(CHAT)).toEqual({ talkId: other, round: 1 })
    // 上一轮迟到的收尾不算
    said.length = 0
    done(0)
    expect(said).toEqual([])
  })

  it('换了一轮、dsh 还没接下时来的工具调用是上一轮的：不算在新的一轮里', async () => {
    await turn(1)
    expect(link.roundOf(CHAT)).toEqual({ talkId: TALK, round: 1 })
    let accept: (value: AgentAccepted) => void = () => {}
    answer = () => new Promise((resolve) => {
      accept = resolve
    })
    await turn(2)
    expect(link.roundOf(CHAT)).toBeNull()
    accept({ sessionId: 'ses-1', hostId: 'h1', profile, source: null })
    await settle()
    expect(link.roundOf(CHAT)).toEqual({ talkId: TALK, round: 2 })
  })
})

it('模型那边出错时带上这句话发给了哪一家', async () => {
  answer = () => Promise.resolve({ sessionId: 'ses-1', hostId: 'h1', profile, source: { provider: 'deepseek-official', providerName: 'DeepSeek API' } })
  await turn(1)
  event(0, { type: 'error', error: { code: 'daybook/llm/auth' } })
  expect(said.at(-1)).toBe('1 failed {"code":"daybook/llm/auth"} DeepSeek API')
})

describe('什么时候带日程', () => {
  const carries = (params: AgentSendParams): 'first' | 'replaces' | 'none' => (
    !params.text.includes('<daybook_data>') ? 'none' : params.text.includes('替换前面给过的') ? 'replaces' : 'first')

  it('第一句带；没变就不带；日程变了、隔了一天再说，整份再给一次', async () => {
    expect(carries(await turn(1))).toBe('first')
    done(0)
    expect(carries(await turn(2))).toBe('none')
    done(1)
    env.s.tasks.create({ title: '新任务' })
    expect(carries(await turn(3))).toBe('replaces')
    done(2)
    expect(carries(await turn(4))).toBe('none')
    done(3)
    env.clock.now += 24 * 60 * 60_000
    expect(carries(await turn(5))).toBe('replaces')
  })

  it('dsh 重启过（换了连接）：会话可能要另建，日程再给一次', async () => {
    await turn(1)
    done(0)
    hostId = 'h2'
    expect(carries(await turn(2))).toBe('replaces')
    done(1)
    expect(carries(await turn(3))).toBe('none')
  })

  it('上一轮没有动静就断了：不知道进没进历史，下一轮再带', async () => {
    await turn(1)
    link.cancel(TALK)
    expect(carries(await turn(2))).toBe('replaces')
  })

  it('小程序重启后第一句带着旧会话的 ID，日程再给一次', async () => {
    link.run(ask(7, '接着说', 'ses-old'))
    await settle()
    expect(sent[0]?.params.sessionId).toBe('ses-old')
    expect(carries(sent[0]!.params)).toBe('replaces')
  })

  it('换了发送目标：不带旧会话的 ID，当作第一句；dsh 那边会话没了另建了一个，下一轮补上', async () => {
    await turn(1)
    done(0)
    profile = 'desktop'
    const moved = await turn(2)
    expect(moved).not.toHaveProperty('sessionId')
    expect(carries(moved)).toBe('first')
    done(1)
    answer = () => Promise.resolve({ sessionId: 'ses-new', hostId: 'h1', profile, source: null })
    expect(carries(await turn(3))).toBe('none')
    done(2)
    const after = await turn(4)
    expect(after.sessionId).toBe('ses-new')
    expect(carries(after)).toBe('replaces')
  })
})

it('日志里没有正文、规则、口令', async () => {
  await turn(1, 'SECRET-WORDS')
  event(0, { type: 'text', text: 'SECRET-REPLY' })
  event(0, { type: 'error', error: { code: 'daybook/llm/auth' } })
  expect(logger.dump()).not.toContain('SECRET')
  expect(logger.find('agent.failed')?.fields).toEqual({ round: 1, code: 'daybook/llm/auth' })
})
