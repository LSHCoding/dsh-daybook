// 主进程启动的分支（design-spec 5.4「启动顺序」，细节见 instance.ts 文件头）：index.ts 把 Electron 的 app 和真实依赖传进来，
// 这里只决定走哪条路，不 import Electron，单测能直接驱动。
// 1. prepareStartup（instance.ts）：umask 077 → 解析参数（没有 --daybook-home 就在 stderr 写原因、以退出码 2 退出，
//    不落到 Electron 默认的 userData）→ setPath('userData', <home>/electron)；
// 2. 取锁之前看发现文件：持有者像是卡死了（holderLooksStale）就先观察、核对、结束它并 relaunch，不去碰 Electron 的锁
//    （Chromium 会在 20 秒后不经核对地结束持锁进程，审查 #6）；只有这条路是异步的，其余情况同步往下走；
// 3. acquireInstance：requestSingleInstanceLock({ open, launch }) → 收紧 <home>、run/ → 数据目录锁；
// 4. 没拿到锁（任何一把）：按发现文件判断第一个实例是否卡死（必要时结束它并 relaunch），然后以 0 退出（第一个实例已经收到意图）；
// 5. 拿到锁：挂上 ready 看门狗，交给 startPrimary（生成口令、打开端点、写发现文件都在那之后，审查加固 4）。

import {
  acquireInstance, armReadyWatchdog, holderLooksStale, prepareStartup, resolveSecondInstance, takeOverBeforeLock,
  type DataDirLockResult, type InstanceApp, type PreparedStartup, type StartupResult, type TakeoverDeps,
} from './instance.ts'
import type { CompanionLogger } from './logger.ts'
import type { CompanionPaths } from './paths.ts'
import { runTask } from './tasks.ts'

export type PrimaryStartup = Extract<StartupResult, { kind: 'primary' }>

export interface StartupDeps {
  argv: readonly string[]
  app: InstanceApp
  platform?: NodeJS.Platform
  umask?: (mask: number) => number
  writeStderr?: (text: string) => void
  /** 取数据目录锁；默认 instance.ts 的 lockDataDir。 */
  lockDataDir?: (paths: CompanionPaths) => DataDirLockResult
  /** ready 看门狗的上限（默认 READY_WATCHDOG_MS）。 */
  readyTimeoutMs?: number
  /** 日志（只在拿到数据目录之后创建：参数不对时不在任何地方写文件）。 */
  createLogger: (paths: CompanionPaths) => CompanionLogger
  takeoverDeps: (paths: CompanionPaths, logger: CompanionLogger) => TakeoverDeps
  startPrimary: (startup: PrimaryStartup, logger: CompanionLogger) => void
}

/** 返回走了哪条路；'checking' 表示正在取锁之前观察一个像是卡死的实例，之后再取锁或 relaunch。 */
export function runStartup(deps: StartupDeps): StartupResult['kind'] | 'checking' {
  const prepared = prepareStartup(deps)
  if (prepared.kind === 'bad-args') return prepared.kind
  const logger = deps.createLogger(prepared.paths)
  const takeover = deps.takeoverDeps(prepared.paths, logger)
  if (holderLooksStale(takeover)) {
    runTask(logger, 'takeover-before-lock', async () => {
      if (await takeOverBeforeLock(deps.app, prepared.args.homeArg, takeover)) continueStartup(deps, prepared, logger, takeover)
    })
    return 'checking'
  }
  return continueStartup(deps, prepared, logger, takeover)
}

function continueStartup(
  deps: StartupDeps,
  prepared: Extract<PreparedStartup, { kind: 'prepared' }>,
  logger: CompanionLogger,
  takeover: TakeoverDeps,
): Exclude<StartupResult['kind'], 'bad-args'> {
  const result = acquireInstance(deps, prepared)
  if (result.kind === 'secondary') {
    if (result.reason === 'data-lock') logger.warn('instance.data-lock-busy')
    runTask(logger, 'second-instance', () => resolveSecondInstance(deps.app, result.args.homeArg, takeover))
    return result.kind
  }
  if (result.dataLockError !== null) logger.warn('instance.data-lock-failed', { error: result.dataLockError })
  armReadyWatchdog(deps.app, logger, { argv: deps.argv, ...(deps.readyTimeoutMs === undefined ? {} : { timeoutMs: deps.readyTimeoutMs }) })
  deps.startPrimary(result, logger)
  return result.kind
}
