// 后台任务的统一入口（design-spec 4.2、13）。改编自 dsh-promptx 的 src/background.ts（同一维护者，MIT）。
// Host 进程里任何未处理的 Promise 拒绝都会让整个 dsh 退出（dsh-app-boot 的 fail-loud 处理），
// 所以「发出去不等结果」的异步任务一律经过这里：总是挂上 catch，只把错误码和系统错误信息写日志，不写用户内容。

import { toErrorInfo } from './shared/errors.ts'

/** Host 的日志接口。cordis 的 Logger（`ctx.logger('daybook')`）结构上满足它，可以直接传进来。 */
export interface HostLogger {
  debug: (format: string, ...args: unknown[]) => void
  info: (format: string, ...args: unknown[]) => void
  warn: (format: string, ...args: unknown[]) => void
  error: (format: string, ...args: unknown[]) => void
}

/** 什么也不记的日志（测试和没有日志的调用方用）。 */
export const silentLogger: HostLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

/**
 * 在后台跑一个任务，不等结果。task 可以是已经开始的 Promise，也可以是返回 Promise 的函数（函数同步抛出也接住）。
 * 失败时只记一行「label failed: 错误码 (系统错误信息)」。
 */
export function background(task: Promise<unknown> | (() => Promise<unknown>), logger: Pick<HostLogger, 'warn'>, label = 'background task'): void {
  let promise: Promise<unknown>
  try {
    promise = typeof task === 'function' ? task() : task
  } catch (error) {
    report(logger, label, error)
    return
  }
  promise.catch((error: unknown) => {
    report(logger, label, error)
  })
}

function report(logger: Pick<HostLogger, 'warn'>, label: string, error: unknown): void {
  const info = toErrorInfo(error)
  try {
    logger.warn('%s failed: %s%s', label, info.code, info.detail === undefined ? '' : ` (${info.detail})`)
  } catch {
    // 日志本身出错时也不能抛出。
  }
}
