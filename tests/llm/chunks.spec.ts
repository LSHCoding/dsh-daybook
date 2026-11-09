import { describe, expect, it } from 'vitest'
import { classifyFailure, errorFromFinish, errorFromThrown, readChunk, toTokenUsage } from '../../src/llm/chunks.ts'
import { DaybookError, isErrorCode } from '../../src/shared/errors.ts'

describe('readChunk', () => {
  it('分出正文、推理、用量、结束和其他', () => {
    expect(readChunk({ type: 'text-delta', index: 0, text: '一' })).toEqual({ kind: 'text', text: '一' })
    expect(readChunk({ type: 'reasoning-delta', index: 0, text: '想' })).toEqual({ kind: 'reasoning' })
    expect(readChunk({ type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } }))
      .toEqual({ kind: 'usage', usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } })
    expect(readChunk({ type: 'finish', reason: { kind: 'max-tokens' } })).toEqual({ kind: 'finish', reason: { kind: 'max-tokens', failure: undefined } })
    const failure = { code: 'AUTH', message: 'denied' }
    expect(readChunk({ type: 'finish', reason: { kind: 'error', failure } })).toEqual({ kind: 'finish', reason: { kind: 'error', failure } })
    for (const chunk of [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'tool-call-delta' }, { type: 'future-chunk' }, null, 'text', 42]) {
      expect(readChunk(chunk)).toEqual({ kind: 'other' })
    }
  })

  it('形状不对的块：正文不是字符串的忽略；finish 没有 reason 或 kind 时按 stop', () => {
    expect(readChunk({ type: 'text-delta', index: 0 })).toEqual({ kind: 'other' })
    expect(readChunk({ type: 'text-delta', index: 0, text: 5 })).toEqual({ kind: 'other' })
    expect(readChunk({ type: 'finish' })).toEqual({ kind: 'finish', reason: { kind: 'stop', failure: undefined } })
    expect(readChunk({ type: 'finish', reason: { kind: 7 } })).toEqual({ kind: 'finish', reason: { kind: 'stop', failure: undefined } })
    expect(readChunk({ type: 'usage', usage: 'lots' })).toEqual({ kind: 'usage', usage: null })
  })
})

describe('toTokenUsage', () => {
  it('输入 = 未命中缓存 + 命中缓存 + 写入缓存；有 totalTokens 就照用', () => {
    const raw = { inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 10, outputTokens: 50, totalTokens: 1060, reasoningTokens: 20 }
    expect(toTokenUsage(raw)).toEqual({ inputTokens: 1010, outputTokens: 50, totalTokens: 1060 })
  })

  it('没有 totalTokens 时合计用输入加输出；缓存字段不合法时按 0', () => {
    expect(toTokenUsage({ inputTokens: 100, cacheReadTokens: 20, outputTokens: 5 }))
      .toEqual({ inputTokens: 120, outputTokens: 5, totalTokens: 125 })
    expect(toTokenUsage({ inputTokens: 100, cacheReadTokens: -1, cacheWriteTokens: 1.5, outputTokens: 5, totalTokens: Number.NaN }))
      .toEqual({ inputTokens: 100, outputTokens: 5, totalTokens: 105 })
  })

  it('输入或输出缺失、为负数、不是整数时视为没有用量（不估算）', () => {
    for (const raw of [undefined, null, {}, { inputTokens: 1 }, { outputTokens: 1 }, { inputTokens: -1, outputTokens: 1 },
      { inputTokens: 1.5, outputTokens: 1 }, { inputTokens: '1', outputTokens: 1 }, { inputTokens: Infinity, outputTokens: 1 }]) {
      expect(toTokenUsage(raw)).toBeNull()
    }
  })
})

describe('失败归类', () => {
  it('认识的失败码给固定的错误码，不带 detail', () => {
    const table: Array<[string, string]> = [
      ['MISSING_CREDENTIAL', 'daybook/llm/no-model'],
      ['INVALID_CREDENTIAL', 'daybook/llm/no-model'],
      ['ACCOUNT_SIGN_IN_REQUIRED', 'daybook/llm/no-model'],
      ['NO_ADAPTER', 'daybook/llm/no-model'],
      ['UNKNOWN_MODEL', 'daybook/llm/no-model'],
      ['AUTH', 'daybook/llm/auth'],
      ['RATE_LIMIT', 'daybook/llm/rate-limit'],
      ['QUOTA', 'daybook/llm/rate-limit'],
      ['ACCOUNT_QUOTA', 'daybook/llm/rate-limit'],
      ['TRANSPORT', 'daybook/llm/network'],
      ['STREAM_CLOSED', 'daybook/llm/network'],
      ['TIMEOUT', 'daybook/llm/timeout'],
      ['EMPTY_RESPONSE', 'daybook/llm/empty-response'],
      ['ABORTED', 'daybook/llm/cancelled'],
    ]
    for (const [code, expected] of table) {
      expect(classifyFailure(code, false)).toEqual({ code: expected })
      expect(isErrorCode(expected)).toBe(true)
    }
    // 中止的 finish 里带了认识的失败码，仍按失败码归类。
    expect(classifyFailure('RATE_LIMIT', true)).toEqual({ code: 'daybook/llm/rate-limit' })
  })

  it('不认识的中止按取消；不认识的失败归为 failed，detail 只放形状安全的失败码', () => {
    expect(classifyFailure('SOMETHING', true)).toEqual({ code: 'daybook/llm/cancelled' })
    expect(classifyFailure('SERVER', false)).toEqual({ code: 'daybook/llm/failed', detail: 'SERVER' })
    expect(classifyFailure('HTTP_418', false)).toEqual({ code: 'daybook/llm/failed', detail: 'HTTP_418' })
    for (const code of ['', 'server error: 材料', 'lower_case', 'A'.repeat(65), 'BAD\nCODE']) {
      expect(classifyFailure(code, false)).toEqual({ code: 'daybook/llm/failed' })
    }
  })

  it('finish 的失败只看 failure.code 和 kind，不看 message', () => {
    expect(errorFromFinish({ kind: 'error', failure: { code: 'AUTH', message: '原文' } })).toEqual({ code: 'daybook/llm/auth' })
    expect(errorFromFinish({ kind: 'aborted', failure: { message: '原文' } })).toEqual({ code: 'daybook/llm/cancelled' })
    expect(errorFromFinish({ kind: 'error', failure: undefined })).toEqual({ code: 'daybook/llm/failed' })
    expect(errorFromFinish({ kind: 'error', failure: { code: 42 } })).toEqual({ code: 'daybook/llm/failed' })
  })

  it('抛出的异常：DaybookError 原样，带 code 的按失败码，AbortError、TimeoutError 按名字，其他归为 failed', () => {
    expect(errorFromThrown(new DaybookError('daybook/llm/no-model'))).toEqual({ code: 'daybook/llm/no-model' })
    expect(errorFromThrown(new DaybookError('daybook/internal', 'x'))).toEqual({ code: 'daybook/internal', detail: 'x' })
    expect(errorFromThrown(Object.assign(new Error('原文'), { code: 'TRANSPORT' }))).toEqual({ code: 'daybook/llm/network' })
    expect(errorFromThrown({ code: 'AUTH', message: '原文' })).toEqual({ code: 'daybook/llm/auth' })
    expect(errorFromThrown(new DOMException('原文', 'AbortError'))).toEqual({ code: 'daybook/llm/cancelled' })
    expect(errorFromThrown(new DOMException('原文', 'TimeoutError'))).toEqual({ code: 'daybook/llm/timeout' })
    expect(errorFromThrown(new Error('原文'))).toEqual({ code: 'daybook/llm/failed' })
    expect(errorFromThrown('原文')).toEqual({ code: 'daybook/llm/failed' })
    expect(errorFromThrown(undefined)).toEqual({ code: 'daybook/llm/failed' })
  })
})
