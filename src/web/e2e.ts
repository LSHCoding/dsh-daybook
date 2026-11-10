// 端到端测试命令（design-spec 4.4、13；testing-plan 第 5 节，scripts/e2e-local.mjs 经 POST /api/dsh-daybook/e2e 驱动）。
// 只在 Host 进程的 DSH_DAYBOOK_E2E=1 时注册（routes.ts 的 isE2eEnabled），请求体是 { command: { action, params? } }。
//
// Host 自己处理的命令（host. 开头）：
// - host.status：配置页看到的状态快照（PanelStatus：运行时、小程序连接、pid、启动入口……），加上请求计数；
// - host.counters：小程序发来的 coach.start、gen.start、gen.cancel、dsh.open 请求数（路径 A 全程「没有模型请求」的判定）；
// - host.tool：params { name, sessionId, args? }，以一个假的、未登记的 dsh 会话 ID 调用已注册的 daybook_* 工具的 execute，
//   返回投影后的值（「未附加范围时只返回标题和 ID、没有正文」的判定）。
// 其余命令原样转给小程序的 e2e.run（小程序只在 --daybook-mode=e2e、hello.e2e 为真、数据目录不是默认目录时开放它）。
// 结果只回给发起的页面，不写日志。

import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AppLink } from '../link.ts'
import type { PanelStatus } from '../shared/panel.ts'
import type { AppE2eCommand, AppE2eResult } from '../shared/protocol.ts'
import { TOOL_NAMES } from '../shared/tools.ts'

/** 小程序发来的请求计数（Host 组装时包住各个处理函数来数）。 */
export interface E2eCounters {
  coachStart: number
  genStart: number
  genCancel: number
  dshOpen: number
}

export interface E2eDeps {
  link: Pick<AppLink, 'current'>
  status: () => PanelStatus
  counters: () => E2eCounters
  /** 按名字找已注册的工具（ctx.tools.get，全局视图）；tools 服务不在或没有这个工具时返回 undefined。 */
  tool: (name: string) => Pick<ToolDefinition, 'execute'> | undefined
  /** 转给小程序、调用工具的超时。 */
  timeoutMs?: number
}

/** 驱动路径 A 的命令里最慢的是小程序一侧的整库操作；一分钟足够。 */
export const E2E_TIMEOUT_MS = 60_000

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/

export function createE2eRunner(deps: E2eDeps): (command: AppE2eCommand) => Promise<AppE2eResult> {
  const timeoutMs = deps.timeoutMs ?? E2E_TIMEOUT_MS
  let calls = 0

  const runTool = async (params: unknown): Promise<AppE2eResult> => {
    if (!isRecord(params)) return invalid('params')
    const { name, sessionId, args } = params
    if (typeof name !== 'string' || !(TOOL_NAMES as readonly string[]).includes(name)) return invalid('params.name')
    if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return invalid('params.sessionId')
    if (args !== undefined && !isRecord(args)) return invalid('params.args')
    const definition = deps.tool(name)
    if (definition === undefined) return { ok: false, error: { code: 'daybook/internal', detail: 'tool not registered' } }
    calls += 1
    const callId = `daybook-e2e-${calls}`
    // dsh 的执行器给工具体的 ToolRunContext：工具体只读 callId、agent（会话 ID 与会话头）和 signal（tools/index.ts 的 ToolCaller）。
    // 这里只有会话 ID、没有会话头：模拟一个没有登记范围的普通 dsh 会话。
    const exec = {
      callId,
      rootCallId: callId,
      name,
      arguments: args ?? {},
      agent: { id: sessionId },
      signal: AbortSignal.timeout(timeoutMs),
      token: {},
      deferContext: () => undefined,
      concludeTurn: () => undefined,
    } as unknown as ToolRunContext
    try {
      return { ok: true, data: { value: await definition.execute(args ?? {}, exec) } }
    } catch (error) {
      // 工具失败时抛出的是给模型看的说明（不带用户内容），原样交回给测试脚本判定。
      const message = error instanceof Error ? error.message.split('\n', 1)[0] ?? '' : typeof error
      return { ok: false, error: { code: 'daybook/internal', detail: message.slice(0, 300) } }
    }
  }

  return async (command) => {
    switch (command.action) {
      case 'host.status':
        return { ok: true, data: { status: deps.status(), counters: deps.counters() } }
      case 'host.counters':
        return { ok: true, data: deps.counters() }
      case 'host.tool':
        return runTool(command.params)
      default: {
        const connection = deps.link.current()
        if (connection === null) return { ok: false, error: { code: 'daybook/channel/closed' } }
        const result: unknown = await connection.request('e2e.run', { command }, { timeoutMs })
        if (!isRecord(result) || typeof result.ok !== 'boolean') {
          return { ok: false, error: { code: 'daybook/internal', detail: 'malformed e2e.run result' } }
        }
        return result as unknown as AppE2eResult
      }
    }
  }
}

function invalid(path: string): AppE2eResult {
  return { ok: false, error: { code: 'daybook/invalid-params', detail: path } }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
