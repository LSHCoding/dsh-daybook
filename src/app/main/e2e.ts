// 端到端命令 e2e.run 的小程序一侧（design-spec 13，testing-plan 第 5 节）：scripts/e2e-local.mjs 经 Host 的
// /api/dsh-daybook/e2e 驱动小程序走一遍路径 A。只在三个条件同时满足时注册（ipc-server.ts 负责）：以 --daybook-mode=e2e 启动、
// 这条连接的 hello.e2e 为真、数据目录不是默认的 ~/.dsh/daybook。
// - call：params 为 { method, params }，以主窗口的身份走和渲染进程完全相同的方法表（同样的白名单、参数形状检查、同一套领域服务），
//   返回它的结果；
// - status：app.status 加上两个窗口的可见性和焦点。

import type { IpcResult } from '../../shared/app-api.ts'
import type { AppE2eResult } from '../../shared/protocol.ts'
import type { AppStatus } from '../../shared/types.ts'

export interface E2eWindowState {
  exists: boolean
  visible: boolean
  focused: boolean
}

export interface E2eDeps {
  /** 以主窗口的身份调用渲染进程的方法表（dispatcher.ts）。 */
  call: (method: unknown, params: unknown) => Promise<IpcResult<unknown>>
  status: () => AppStatus
  windows: () => { main: E2eWindowState; capture: E2eWindowState }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalid(detail: string): AppE2eResult {
  return { ok: false, error: { code: 'daybook/invalid-params', detail } }
}

export async function runE2eCommand(params: unknown, deps: E2eDeps): Promise<AppE2eResult> {
  const command = isRecord(params) ? params.command : undefined
  if (!isRecord(command) || typeof command.action !== 'string') return invalid('command')
  switch (command.action) {
    case 'call': {
      const call = command.params
      if (!isRecord(call) || typeof call.method !== 'string') return invalid('command.params.method')
      const result = await deps.call(call.method, call.params)
      return result.ok ? { ok: true, data: result.value } : { ok: false, error: result.error }
    }
    case 'status':
      return { ok: true, data: { status: deps.status(), windows: deps.windows() } }
    default:
      return invalid('command.action')
  }
}
