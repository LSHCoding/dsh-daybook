// daybook 的 Host 入口：name / inject / Config / apply，只负责组装（AGENTS.md 代码分层）。
// 组装细节在 host.ts；各业务在 companion、tools、coach、llm、web 目录里。模块顶层没有副作用。

import type { Context } from '@deepseek-ai/cordis'
import { Config, type ConfigRefs } from './config.ts'
import { startDaybookHost } from './host.ts'

export const name = 'dsh-daybook'

/**
 * 全部依赖都可选，用到时 ctx.get 或 ctx.inject 子插件（design-spec 4.2）：任何必需服务被重新提供都会让插件整体重载、
 * 断开与小程序的连接。
 */
export const inject: string[] = []

export { Config }

export function apply(ctx: Context, config: ConfigRefs): void {
  startDaybookHost(ctx, config)
}
