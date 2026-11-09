// src/llm/types.ts 的宽松接口要能直接接住 dsh 的真实服务（Host 组装时不需要类型断言）。
// 这些检查在 `pnpm typecheck`（tsconfig.json 包含 tests/）里生效；运行时只是一个空壳断言。

import type { Logger } from '@deepseek-ai/cordis'
import type { AgentDefaultModelConfig } from '@deepseek-ai/dsh-agent-default-model'
import type { GenerateOptions, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, expectTypeOf, it } from 'vitest'
import type { GenDefaultModel, GenLlm, GenLogger, GenStreamRequest } from '../../src/llm/types.ts'

describe('dsh 服务与本地宽松接口', () => {
  it('LlmRuntime、AgentDefaultModelConfig、cordis Logger 能直接赋给本地接口', () => {
    // 先确认 dsh 的声明真的解析到了（解析失败会退化成 any，下面的检查就形同虚设）。
    expectTypeOf<LlmRuntime>().not.toBeAny()
    expectTypeOf<AgentDefaultModelConfig>().not.toBeAny()
    expectTypeOf<ReturnType<AgentDefaultModelConfig['currentSelection']>>().not.toBeAny()
    expectTypeOf<Logger>().not.toBeAny()
    expectTypeOf<LlmRuntime>().toExtend<GenLlm>()
    expectTypeOf<AgentDefaultModelConfig>().toExtend<GenDefaultModel>()
    expectTypeOf<Logger>().toExtend<GenLogger>()
    // 官方的请求和块也能放进本地类型：本地类型只是更宽。
    expectTypeOf<GenerateOptions>().toExtend<GenStreamRequest>()
    expectTypeOf<AsyncIterable<StreamChunk>>().toExtend<ReturnType<GenLlm['stream']>>()
    // 官方的 purpose 只能是 never（LlmRequestPurposeMap 是空的），所以本地接口要把它放宽成 string。
    expectTypeOf<GenerateOptions['purpose']>().toEqualTypeOf<undefined>()
    expect(true).toBe(true)
  })
})
