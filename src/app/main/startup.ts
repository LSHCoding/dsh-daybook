// 主进程启动的分支（design-spec 5.4「启动顺序」）：index.ts 把 Electron 的 app 和真实依赖传进来，这里只决定走哪条路，
// 不 import Electron，单测能直接驱动。
// 1. beginStartup（instance.ts）：umask 077 → 解析参数（没有 --daybook-home 就在 stderr 写原因、以退出码 2 退出，
//    不落到 Electron 默认的 userData）→ setPath('userData', <home>/electron) → requestSingleInstanceLock({ open, launch })；
// 2. 没拿到锁：按发现文件判断第一个实例是否卡死（必要时结束它并 relaunch），然后以 0 退出（第一个实例已经收到意图）；
// 3. 拿到锁：交给 startPrimary（生成口令、打开端点、写发现文件都在那之后，审查加固 4）。

import { beginStartup, resolveSecondInstance, type InstanceApp, type StartupResult, type TakeoverDeps } from './instance.ts'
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
  /** 日志（只在拿到数据目录之后创建：参数不对时不在任何地方写文件）。 */
  createLogger: (paths: CompanionPaths) => CompanionLogger
  takeoverDeps: (paths: CompanionPaths, logger: CompanionLogger) => TakeoverDeps
  startPrimary: (startup: PrimaryStartup, logger: CompanionLogger) => void
}

export function runStartup(deps: StartupDeps): StartupResult['kind'] {
  const result = beginStartup({
    argv: deps.argv,
    app: deps.app,
    ...(deps.platform === undefined ? {} : { platform: deps.platform }),
    ...(deps.umask === undefined ? {} : { umask: deps.umask }),
    ...(deps.writeStderr === undefined ? {} : { writeStderr: deps.writeStderr }),
  })
  if (result.kind === 'bad-args') return result.kind
  const logger = deps.createLogger(result.paths)
  if (result.kind === 'secondary') {
    runTask(logger, 'second-instance', () => resolveSecondInstance(deps.app, result.args.homeArg, deps.takeoverDeps(result.paths, logger)))
    return result.kind
  }
  deps.startPrimary(result, logger)
  return result.kind
}
