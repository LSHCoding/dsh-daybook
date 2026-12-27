// 帧 → 动静（src/agent/convert.ts）。帧的形状取自真实 dsh 的录像（Dev-Docs/V0.1.9/reference/dsh-lab-2/out/q5-frames.json）。
import { describe, expect, it } from 'vitest'
import { createConverter } from '../../src/agent/convert.ts'

const stream = (frame: unknown) => ({ type: 'assistant-stream', frame })
const begin = (turn = 1) => stream({ type: 'start', turn, step: 1 })
const text = (value: string) => stream({ type: 'chunk', chunk: { type: 'text-delta', index: 1, text: value } })
const done = (eventType = 'assistant/message') => stream({ type: 'end', outcome: { kind: 'committed', eventType, seq: 14 } })
const event = (type: string, data: Record<string, unknown>) => ({ type: 'event', event: { type, seq: 1, data: { turn: 1, ...data } } })
const end = (reason: unknown) => event('turn/end', { reason })

function run(frames: unknown[], ours: (turn: number) => boolean = turn => turn === 1) {
  const convert = createConverter(ours)
  return frames.flatMap(frame => convert(frame))
}

describe('createConverter', () => {
  it('正文、想和写工具参数时的动静、工具（去掉 dsh 加的前缀）、用量、说完', () => {
    expect(run([
      { type: 'snapshot', assistantStream: { activeAttempt: { stream: [{ type: 'text-chunks', texts: ['上一轮'] }] } } },
      begin(), stream({ type: 'chunk', chunk: { type: 'reasoning-delta', text: '想' } }), text('我看看'),
      stream({ type: 'chunk', chunk: { type: 'tool-call-delta', index: 2, id: 'c1', argumentsDelta: '{"SECRET' } }),
      event('assistant/message', { usage: { inputTokens: 10, outputTokens: 2 } }), done(),
      event('tool/call', { name: 'mcp__daybook__daybook_get_schedule', arguments: '{"SECRET":1}' }),
      event('tool/result', {}), begin(), text('好了'), event('assistant/message', {}), done(), end({ kind: 'completed' }),
    ])).toEqual([
      { type: 'busy' },
      { type: 'text', delta: '我看看' },
      { type: 'busy' },
      { type: 'settled', usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: null } },
      { type: 'tool', name: 'daybook_get_schedule' },
      { type: 'text', delta: '好了' },
      { type: 'settled', usage: null },
      { type: 'end', error: null },
    ])
  })

  it('断流重说：说过的作废，没说过话的那次不用作废', () => {
    const retry = event('llm/retry', { failure: { code: 'TRANSPORT', message: 'SECRET' } })
    expect(run([begin(), text('前半句'), done('assistant/attempt'), retry, begin(), done('assistant/attempt'), retry, begin(), text('重来')])).toEqual([
      { type: 'text', delta: '前半句' },
      { type: 'retract' },
      { type: 'retry', error: { code: 'daybook/llm/network' } },
      { type: 'retry', error: { code: 'daybook/llm/network' } },
      { type: 'text', delta: '重来' },
    ])
    expect(run([begin(), text('半句'), stream({ type: 'end', outcome: { kind: 'abandoned' } })]).at(-1)).toEqual({ type: 'retract' })
  })

  it('这一轮怎么结束的 → 错误码，不带供应商的原文', () => {
    const failed = (code: string) => ({ kind: 'error', error: { code, message: 'SECRET from the provider', status: 401 } })
    const table: Array<[unknown, unknown]> = [
      [failed('AUTH'), { code: 'daybook/llm/auth' }],
      [failed('MISSING_CREDENTIAL'), { code: 'daybook/llm/no-model' }],
      [failed('QUOTA'), { code: 'daybook/llm/rate-limit' }],
      [failed('CONTEXT_WINDOW_EXCEEDED'), { code: 'daybook/llm/too-long' }],
      [failed('SERVER'), { code: 'daybook/llm/failed', detail: 'SERVER' }],
      [{ kind: 'max-tokens' }, { code: 'daybook/llm/truncated' }],
      [{ kind: 'aborted', reason: {} }, { code: 'daybook/llm/cancelled' }],
      [{ kind: 'interrupted' }, { code: 'daybook/llm/cancelled' }],
      [{ kind: 'blocked' }, { code: 'daybook/llm/failed', detail: 'blocked' }],
      [{ kind: 'something new' }, { code: 'daybook/llm/failed' }],
    ]
    for (const [reason, error] of table) expect(run([end(reason)])).toEqual([{ type: 'end', error }])
  })

  it('别的轮次的帧、形状不对的帧都不理', () => {
    expect(run([begin(2), text('页面里的'), event('tool/call', { turn: 2, name: 'x' }), event('turn/end', { turn: 2, reason: { kind: 'completed' } })])).toEqual([])
    expect(run([null, 1, {}, { type: 'event' }, { type: 'assistant-stream' }, stream({ type: 'chunk', chunk: null }), event('turn/end', { turn: 'x' })])).toEqual([])
  })
})
