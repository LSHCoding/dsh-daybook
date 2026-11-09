// Host 直接调用模型时用到的 dsh 服务的最小接口（design-spec 4.2、10.10）。
//
// 只写 daybook 用到的成员，字段尽量宽：dsh 还在 developer preview，适配器可能是第三方的，运行时拿到的东西
// 一律按 unknown 读。dsh 的 LlmRuntime、AgentDefaultModelConfig 能直接赋给这里的接口（tests/llm/types.spec.ts
// 在类型层面核对），Host 组装时不需要类型断言。

import type { Logger } from '@deepseek-ai/cordis'

/**
 * llm.stream 的请求：dsh-llm 0.2.2-rc.1 `lib/types/types.d.ts` 第 538 行 `GenerateOptions` 里 daybook 用到的字段，
 * 可选性和官方一致，这样官方的 GenerateOptions 能赋给它（stream 写成方法签名，参数按双向协变核对）。
 * - purpose 写成 string：官方的 `LlmRequestPurposeMap` 是空的，`GenerateOptions['purpose']` 只能是 never
 *   （design-spec 10.10「purpose 的类型用本地宽松接口」）。
 * - messages 写成 unknown[]：daybook 只发一条用户消息 `{ role: 'user', content: [{ type: 'text', text }] }`
 *   （官方的 `RequestUserInput`，`lib/types/types.d.ts` 第 509 行）。
 * - reasoningEffort 官方是带品牌的 `ReasoningEffortId`，这里放宽成 string：daybook 只把默认模型选择里的值原样转交。
 */
export interface GenStreamRequest {
  provider: string
  model: string
  reasoningEffort?: string
  system?: string
  messages: readonly unknown[]
  maxTokens?: number
  signal?: AbortSignal
  purpose?: string
}

/** dsh 的 `llm` 服务（dsh-llm 0.2.2-rc.1 `lib/types/index.d.ts` 的 `LlmRuntime`，第 377、433 行）里用到的部分。 */
export interface GenLlm {
  /**
   * 流式调用一次模型。块的形状见 dsh-llm `lib/types/types.d.ts` 第 458 行的 `StreamChunk`：text-delta、reasoning-delta、
   * usage、finish（reason.kind 为 stop / tool-calls / max-tokens / aborted / error，后两种带 failure）。
   * 适配器的失败由 LlmRuntime 归一成 error 或 aborted 的 finish；中间件和清理阶段的失败仍然会抛出。
   */
  stream(request: GenStreamRequest): AsyncIterable<unknown>
  /** 取模型的显示名（返回 `LlmResolvedModelInfo`，用到其中的 name）。 */
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<unknown>
}

/** 默认模型的选择（dsh-agent 0.2.2-rc.1 `lib/types/types.d.ts` 第 69 行的 `ModelSelection`）。 */
export interface GenModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

/** dsh 的 `agentDefaultModel` 服务（dsh-agent-default-model 0.2.2-rc.1 `lib/types/index.d.ts` 第 42 行）里用到的部分。 */
export interface GenDefaultModel {
  /** 读当前的默认模型选择，返回一份脱离服务内部状态的副本。 */
  currentSelection(): GenModelSelection
}

/** 只记任务 ID、用途、错误码、耗时和数量的日志（cordis Logger 的子集，Host 传 `ctx.logger('daybook')`）。 */
export type GenLogger = Pick<Logger, 'debug' | 'info' | 'warn'>

/** 计时器。默认用 Node 的 setTimeout（unref，不挡进程退出），测试可以替换。 */
export interface GenTimers {
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}
