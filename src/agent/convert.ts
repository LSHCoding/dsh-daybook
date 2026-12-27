// dsh 会话的帧 → 内置 Agent 这一轮的动静。纯函数，照 Dev-Docs/V0.1.9/reference/dsh-lab-2/convert.mjs 改写，
// 真实的帧见同目录 out/q5-frames.json。帧的类型是 dsh-api-session-controller 的 SessionFollowFrame，一律按 unknown 读。
//
// 只看自己那一轮（turn）：同一个会话里，用户可以在 dsh 页面里自己说话，刚取消的上一轮也会晚到几帧。
// 模型服务给的错误原文（failure.message）不往外带，只按 dsh 的错误码归类（llm/chunks.ts）。

import type { ErrorInfo } from '../shared/errors.ts'
import type { TokenUsage } from '../shared/types.ts'
import { classifyFailure, readChunk, readString, toTokenUsage } from '../llm/chunks.ts'
import { isRecord, TOOL_PREFIX } from './dsh.ts'

export type AgentSignal =
  /** 正文增量。 */
  | { type: 'text'; delta: string }
  /** 在想，或者在写工具的参数：有动静，但没有正文。dsh 要等参数写完才报 tool/call，一份长的预览能写一分多钟。 */
  | { type: 'busy' }
  /** 正在说的这一段作废：断流后 dsh 会从头再说一遍。 */
  | { type: 'retract' }
  /** 这一次模型请求说完了，后面的正文是新的一段。usage 是这次请求的用量。 */
  | { type: 'settled'; usage: TokenUsage | null }
  | { type: 'tool'; name: string }
  | { type: 'retry'; error: ErrorInfo }
  /** 这一轮结束；error 为 null 是正常说完。 */
  | { type: 'end'; error: ErrorInfo | null }

/** 一轮用一个。isOurs 告诉它第几轮是自己的；帧按顺序喂进来。 */
export function createConverter(isOurs: (turn: number) => boolean): (frame: unknown) => AgentSignal[] {
  /** 正在流的这次请求是不是自己那一轮的；chunk、end 帧上没有轮次，只有 start 有。 */
  let streaming = false
  /** 这次请求推过正文没有：没推过就不用作废。 */
  let spoke = false

  function onStream(frame: Record<string, unknown>): AgentSignal[] {
    if (frame.type === 'start') {
      streaming = ours(frame)
      spoke = false
      return []
    }
    if (!streaming) return []
    if (frame.type === 'chunk') {
      const chunk = readChunk(frame.chunk)
      if (chunk.kind === 'reasoning' || chunk.kind === 'tool-call') return [{ type: 'busy' }]
      if (chunk.kind !== 'text' || chunk.text === '') return []
      spoke = true
      return [{ type: 'text', delta: chunk.text }]
    }
    if (frame.type === 'end') {
      streaming = false
      const outcome = isRecord(frame.outcome) ? frame.outcome : {}
      // 落盘成 assistant/message 的才算数；assistant/attempt 和 abandoned 都是这次没说成。
      if (outcome.kind === 'committed' && outcome.eventType === 'assistant/message') return []
      return spoke ? [{ type: 'retract' }] : []
    }
    return []
  }

  function onEvent(event: Record<string, unknown>): AgentSignal[] {
    const data = isRecord(event.data) ? event.data : {}
    if (!ours(data)) return []
    switch (event.type) {
      case 'assistant/message':
        return [{ type: 'settled', usage: toTokenUsage(data.usage) }]
      case 'tool/call': {
        const name = readString(data, 'name')
        return [{ type: 'tool', name: name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name }]
      }
      case 'llm/retry':
        return [{ type: 'retry', error: classifyFailure(readString(data.failure, 'code'), false) }]
      case 'turn/end':
        return [{ type: 'end', error: endError(data.reason) }]
      default:
        return []
    }
  }

  function ours(data: Record<string, unknown>): boolean {
    return typeof data.turn === 'number' && isOurs(data.turn)
  }

  return (frame) => {
    if (!isRecord(frame)) return []
    if (frame.type === 'assistant-stream' && isRecord(frame.frame)) return onStream(frame.frame)
    if (frame.type === 'event' && isRecord(frame.event)) return onEvent(frame.event)
    // snapshot 是接上那一刻以前的内容，自己这一轮还没开始。
    return []
  }
}

/** turn/end 的原因（dsh-session 的 TurnEndReasonMap）→ 错误；正常说完是 null。 */
function endError(reason: unknown): ErrorInfo | null {
  const kind = readString(reason, 'kind')
  switch (kind) {
    case 'completed':
      return null
    case 'max-tokens':
      return { code: 'daybook/llm/truncated' }
    // 不是 daybook 取消的（那时这一轮已经不看了）：用户在 dsh 页面里按了停。
    case 'aborted':
    case 'interrupted':
      return { code: 'daybook/llm/cancelled' }
    case 'error':
      return classifyFailure(readString(isRecord(reason) ? reason.error : undefined, 'code'), false)
    // blocked：会话在这一瞬间被归档，或者别的插件不让说。
    default:
      return kind === 'blocked' ? { code: 'daybook/llm/failed', detail: 'blocked' } : { code: 'daybook/llm/failed' }
  }
}
