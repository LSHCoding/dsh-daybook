// 预加载桥之上的一层薄封装：调用失败时抛出带 ErrorInfo 的 ApiError，界面按错误码取文案（design-spec 8.2、N-02）。
// 预加载桥本身的请求失败也不会抛普通异常给界面：IPC 断开之类的异常一律换成 daybook/internal。

import type { AppEvent, AppEvents, AppMethod, AppParams, AppResult, DaybookBridge, WindowOps } from '../../shared/app-api.ts'
import { toErrorInfo, type ErrorInfo } from '../../shared/errors.ts'

export class ApiError extends Error {
  readonly info: ErrorInfo

  constructor(info: ErrorInfo) {
    super(info.code)
    this.name = 'ApiError'
    this.info = info
  }
}

export interface Api {
  readonly platform: string
  readonly view: 'main' | 'capture'
  readonly window: WindowOps
  call: <M extends AppMethod>(method: M, params: AppParams<M>) => Promise<AppResult<M>>
  on: <E extends AppEvent>(event: E, listener: (payload: AppEvents[E]) => void) => () => void
}

export function createApi(bridge: DaybookBridge): Api {
  return {
    platform: bridge.platform,
    view: bridge.view,
    window: bridge.window,
    call: async <M extends AppMethod>(method: M, params: AppParams<M>): Promise<AppResult<M>> => {
      let result
      try {
        result = await bridge.call(method, params)
      } catch (error: unknown) {
        throw new ApiError(toErrorInfo(error))
      }
      if (!result.ok) throw new ApiError(result.error)
      return result.value
    },
    on: (event, listener) => bridge.on(event, listener),
  }
}

/** 任意异常换成 ErrorInfo：ApiError 带着主进程给的错误码，界面自己的异常归为 internal。 */
export function errorInfoOf(error: unknown): ErrorInfo {
  return error instanceof ApiError ? error.info : toErrorInfo(error)
}

export function isErrorCode(error: unknown, code: string): boolean {
  return error instanceof ApiError && error.info.code === code
}

/**
 * 组件里发起异步操作：桥的失败已经换成 ApiError，由各处自己显示；这里只兜底界面代码自己的异常，
 * 不留下没人处理的 Promise 拒绝（lint 的 no-floating-promises 连 void 也不放过，design-spec D20）。
 */
export function run(task: Promise<unknown>, onError: (error: unknown) => void = logError): void {
  task.catch(onError)
}

function logError(error: unknown): void {
  // 只记错误码或异常类型，不记用户内容（N-03）。
  console.error('[daybook] renderer task failed', error instanceof ApiError ? error.info.code : error instanceof Error ? error.name : 'unknown')
}

/** 保存记录的幂等键。不用 crypto.randomUUID：lint 规则禁止（非安全上下文里不可用）。 */
export function randomId(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}
