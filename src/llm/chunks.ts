// 读 llm.stream 的块、换算用量、归类失败（design-spec 4.1 第 9 点、10.7「失败」「用量」、10.10）。
// 失败归类改编自 dsh-promptx 的 src/optimize/service.ts（同一维护者）的 classifyFailure，按 daybook 的错误码改写。
//
// 块来自 dsh 的适配器，可能是第三方实现，所以一律按 unknown 读，形状不对的块当成「其他」忽略。
// 模型服务返回的错误原文（failure.message、异常的 message）可能夹带请求内容，从不进 ErrorInfo 和日志：
// 认识的失败码给固定的错误码；不认识的归为 daybook/llm/failed，detail 只放 dsh 的失败码本身（大写字母、数字、下划线）。

import { DaybookError } from '../shared/errors.ts'
import type { ErrorCode } from '../shared/errors.ts'
import type { TokenUsage } from '../shared/types.ts'

/** 生成失败的错误：错误码一定是已知的 daybook 错误码（可以直接用来构造 DaybookError），detail 不带模型服务的原文。 */
export interface GenErrorInfo {
  code: ErrorCode
  detail?: string
}

/** finish 块的原因。kind 是 dsh 的 FinishReasonMap 的键（可扩展，未知的值原样保留）。 */
export interface FinishLike {
  kind: string
  failure: unknown
}

export type ParsedChunk =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning' }
  | { kind: 'usage'; usage: TokenUsage | null }
  | { kind: 'finish'; reason: FinishLike }
  | { kind: 'other' }

/** 把一个块读成 daybook 关心的几类。 */
export function readChunk(chunk: unknown): ParsedChunk {
  if (!isRecord(chunk)) return { kind: 'other' }
  switch (chunk.type) {
    case 'text-delta':
      return typeof chunk.text === 'string' ? { kind: 'text', text: chunk.text } : { kind: 'other' }
    case 'reasoning-delta':
      return { kind: 'reasoning' }
    case 'usage':
      return { kind: 'usage', usage: toTokenUsage(chunk.usage) }
    case 'finish':
      return { kind: 'finish', reason: readFinishReason(chunk.reason) }
    default:
      // block-start、block-end、tool-call-delta 和以后新增的块与生成结果无关。
      return { kind: 'other' }
  }
}

function readFinishReason(reason: unknown): FinishLike {
  // 没有 reason 的 finish 按正常结束处理（和 dsh-promptx 一致）：正文为空时由调用方归为「没有返回内容」。
  if (!isRecord(reason)) return { kind: 'stop', failure: undefined }
  return { kind: typeof reason.kind === 'string' ? reason.kind : 'stop', failure: reason.failure }
}

/**
 * dsh 的用量 → daybook 的 TokenUsage（design-spec 10.7「用量」）。dsh 的计数互不重叠：inputTokens 只含没命中缓存的输入，
 * 命中和写入缓存的在 cacheReadTokens、cacheWriteTokens 里（dsh-llm `lib/types/types.d.ts` 第 167 行）。
 * - 输入 = inputTokens + cacheReadTokens + cacheWriteTokens；输出 = outputTokens。
 * - totalTokens 有就照用；没有时用输入加输出。dsh 的计数互不重叠，这个和就是整次调用的总量，不是估算。
 *   契约里的 TokenUsage 还没有缓存字段、totalTokens 也不能为空（已提契约变更），等契约补上后改成原样转交。
 * 输入或输出不是非负整数时视为没有用量，返回 null（界面不显示，不估算）。
 */
export function toTokenUsage(raw: unknown): TokenUsage | null {
  if (!isRecord(raw)) return null
  const input = tokenCount(raw.inputTokens)
  const output = tokenCount(raw.outputTokens)
  if (input === null || output === null) return null
  const billedInput = input + (tokenCount(raw.cacheReadTokens) ?? 0) + (tokenCount(raw.cacheWriteTokens) ?? 0)
  return { inputTokens: billedInput, outputTokens: output, totalTokens: tokenCount(raw.totalTokens) ?? billedInput + output }
}

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * 「dsh 里没有可用的模型」类失败（同 dsh-promptx design-spec 6.3）。没配 API Key 这类问题要等请求发出才知道，
 * 由适配器在请求时以失败的 finish 返回（dsh-llm-deepseek-api-key 每次调用时才解析密钥）。
 */
const NO_MODEL_CODES: ReadonlySet<string> = new Set([
  'MISSING_CREDENTIAL',
  'INVALID_CREDENTIAL',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'NO_ADAPTER',
  'UNKNOWN_MODEL',
])

/** dsh 的失败码 → daybook 的错误码（小程序按错误码取文案）。 */
const FAILURE_CODES: ReadonlyMap<string, ErrorCode> = new Map<string, ErrorCode>([
  ['AUTH', 'daybook/llm/auth'],
  ['RATE_LIMIT', 'daybook/llm/rate-limit'],
  ['QUOTA', 'daybook/llm/rate-limit'],
  ['ACCOUNT_QUOTA', 'daybook/llm/rate-limit'],
  ['TRANSPORT', 'daybook/llm/network'],
  // DeepSeek 适配器在流没收到结束事件就断了时报 STREAM_CLOSED（dsh-llm-deepseek 的 Messages 流），本质是连接中途断开。
  ['STREAM_CLOSED', 'daybook/llm/network'],
  ['TIMEOUT', 'daybook/llm/timeout'],
  ['EMPTY_RESPONSE', 'daybook/llm/empty-response'],
])

/** dsh 的失败码只由大写字母、数字、下划线组成（例如 SERVER、HTTP_418）；只有这种形状的才放进 detail。 */
const SAFE_FAILURE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/

/**
 * 归类一次失败。code 是 dsh 的失败码（LlmFailure.code 或 LlmError.code），aborted 表示 finish 的 kind 是 aborted。
 * ABORTED 和不认识的中止都按取消处理；不认识的失败归为 daybook/llm/failed。
 */
export function classifyFailure(code: string, aborted: boolean): GenErrorInfo {
  if (code === 'ABORTED') return { code: 'daybook/llm/cancelled' }
  if (NO_MODEL_CODES.has(code)) return { code: 'daybook/llm/no-model' }
  const mapped = FAILURE_CODES.get(code)
  if (mapped !== undefined) return { code: mapped }
  if (aborted) return { code: 'daybook/llm/cancelled' }
  return SAFE_FAILURE_CODE.test(code) ? { code: 'daybook/llm/failed', detail: code } : { code: 'daybook/llm/failed' }
}

/** finish 的 kind 为 error 或 aborted 时的错误。 */
export function errorFromFinish(reason: FinishLike): GenErrorInfo {
  return classifyFailure(readString(reason.failure, 'code'), reason.kind === 'aborted')
}

/**
 * llm.stream 同步抛出、或读流时抛出（中间件、清理阶段的失败）的异常。DaybookError 原样转交；
 * 带 code 的（LlmError、HarnessError）按失败码归类；AbortError 按取消、TimeoutError 按超时；其他一律 daybook/llm/failed。
 */
export function errorFromThrown(error: unknown): GenErrorInfo {
  if (error instanceof DaybookError) return error.detail === undefined ? { code: error.code } : { code: error.code, detail: error.detail }
  const name = error instanceof Error ? error.name : ''
  if (name === 'AbortError') return { code: 'daybook/llm/cancelled' }
  if (name === 'TimeoutError') return { code: 'daybook/llm/timeout' }
  const code = readString(error, 'code')
  return code === '' ? { code: 'daybook/llm/failed' } : classifyFailure(code, false)
}

export function readString(value: unknown, key: string): string {
  if (!isRecord(value)) return ''
  const field = value[key]
  return typeof field === 'string' ? field : ''
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
