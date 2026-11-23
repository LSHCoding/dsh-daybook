// 渲染进程方法的分发（design-spec 8.2，审查加固 5）：方法在来源窗口的白名单里（主窗口是完整的方法表，快速记录小窗只有
// CAPTURE_METHODS）、参数是普通对象，才交给处理函数（领域服务或主进程外壳）；字段由各处理函数自己校验。
// 预加载脚本那边也有一份同样的白名单，这里不依赖它：渲染进程被攻破时预加载的检查可以被绕过，主进程这一层不能。
// 结果以 IpcResult 返回，失败时只带 ErrorInfo（错误码 + 系统错误信息），界面按错误码取文案（N-02）。
// 端到端命令（e2e.ts）以主窗口的身份走同一个分发器，所以校验和领域服务都是同一套。

import { CAPTURE_METHODS, isAppMethod, type AppMethod, type IpcResult } from '../../shared/app-api.ts'
import { DaybookError, toErrorInfo, type ErrorInfo } from '../../shared/errors.ts'
import { RpcError } from '../../shared/rpc.ts'
import type { WindowKind } from './channels.ts'
import { type CompanionLogger } from './logger.ts'

/** 一个方法的处理函数（参数的类型由处理函数自己校验）。 */
export type MethodHandler = (params: unknown) => unknown

export interface DispatcherOptions {
  /** 方法的处理函数；还没实现的方法返回 undefined。 */
  handler: (method: AppMethod) => MethodHandler | undefined
  logger: CompanionLogger
  /** 单调时钟（毫秒）：慢调用记日志。 */
  now: () => number
  /**
   * 现在不接受调用的原因（例如正在退出：数据库马上就关了）；返回 null 表示照常。
   * 被拒绝的调用不记日志：退出时界面收到最后几个事件还会再来查一次，记下来只是噪音。
   */
  refuse?: (method: AppMethod, source: WindowKind) => ErrorInfo | null
  slowCallMs?: number
}

/** 结构化克隆送来的普通对象（不是数组、不是 null、原型是 Object 或 null）。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** 任意异常换成 ErrorInfo：业务错误原样，Host 请求的失败取它带回的业务错误，其他异常一律 internal（detail 只取第一行）。 */
export function errorInfoOf(error: unknown): ErrorInfo {
  if (error instanceof DaybookError) return error.toInfo()
  if (error instanceof RpcError) return error.info
  return toErrorInfo(error)
}

export function allowedFor(source: WindowKind, method: unknown): method is AppMethod {
  if (source === 'main') return isAppMethod(method)
  return typeof method === 'string' && (CAPTURE_METHODS as readonly string[]).includes(method)
}

export class Dispatcher {
  readonly #handler: (method: AppMethod) => MethodHandler | undefined
  readonly #logger: CompanionLogger
  readonly #now: () => number
  readonly #refuse: NonNullable<DispatcherOptions['refuse']>
  readonly #slowCallMs: number

  constructor(options: DispatcherOptions) {
    this.#handler = options.handler
    this.#logger = options.logger
    this.#now = options.now
    this.#refuse = options.refuse ?? (() => null)
    this.#slowCallMs = options.slowCallMs ?? 500
  }

  async dispatch(method: unknown, params: unknown, source: WindowKind): Promise<IpcResult<unknown>> {
    if (!allowedFor(source, method)) {
      // 不认识的方法名不写进日志（可能是任意字符串）。
      this.#logger.warn('ipc.method-rejected', { source, method: isAppMethod(method) ? method : 'unknown' })
      return { ok: false, error: { code: 'daybook/invalid-params', detail: 'method' } }
    }
    // 没有参数的方法，界面可能什么都不传；其余一律要普通对象。
    const input = params === undefined ? {} : params
    if (!isPlainObject(input)) {
      this.#logger.warn('ipc.params-rejected', { source, method })
      return { ok: false, error: { code: 'daybook/invalid-params', detail: '(root)' } }
    }
    const refused = this.#refuse(method, source)
    if (refused !== null) return { ok: false, error: refused }
    const handler = this.#handler(method)
    if (handler === undefined) return { ok: false, error: { code: 'daybook/internal', detail: `not implemented: ${method}` } }
    const started = this.#now()
    try {
      const value: unknown = await handler(input)
      const ms = this.#now() - started
      if (ms >= this.#slowCallMs) this.#logger.info('ipc.slow-call', { method, ms })
      return { ok: true, value }
    } catch (error) {
      const info = errorInfoOf(error)
      this.#logger.warn('ipc.call-failed', { method, code: info.code })
      return { ok: false, error: info }
    }
  }
}
