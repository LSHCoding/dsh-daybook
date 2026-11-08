// daybook 的 Host 入口：name / inject / Config / apply，只负责组装（AGENTS.md 代码分层）。
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

export const name = 'dsh-daybook'

/** 全部依赖都可选，用到时再取（design-spec 4.2）。 */
export const inject: string[] = []

export interface DaybookConfig {
  materialBudget: number
  runtimeSource: 'auto' | 'mirror' | 'official'
}

export const Config: Schema<DaybookConfig> = Schema.object({
  materialBudget: Schema.natural().min(2000).max(400000).default(24000),
  runtimeSource: Schema.union(['auto', 'mirror', 'official'] as const).default('auto'),
})

export function apply(_ctx: Context, _config: DaybookConfig): void {
  // S7 接入 Host 组装。
}
