// 退出、重启与删除运行时前的退出（design-spec 5.7、5.8、5.2，需求 A-01、A-04、R-01）。
//
// 四种来源，同一条收尾：
// - 用户退出（菜单栏「退出」、设置页「退出 daybook」、⌘Q、Dock 右键「退出」，后两者经 before-quit）：
//   有运行中或暂停的会话时先用**异步**对话框问「结束会话」还是「保持会话，下次启动时核对」，选「取消」就不退出；
// - 系统关机或注销（powerMonitor 的 shutdown、Windows 窗口的 session-end）和收到的信号：不问，会话置为待核对；
// - 用户点「重启小窗」：小程序自己重启（5.8），有新副本时 bye 说 update，否则说 restart；
// - Host 的 app.quit：restart、update 自己重启；runtime-delete 只退出，发起请求的 Host 在期限内等到退出后自行删除。
// - 全量清除同时删除运行时：写待删标记后退出，通知 Host 删除运行时。
// 收尾的顺序（5.7）：落盘草稿和窗口位置 → 向所有 Host 发 bye → 关闭端点、删除发现文件和口令 → 关闭数据库 → app.exit(0)。
// 重启和删除运行时都不弹对话框：会话照「保持」处理（退出时刻记为最后活动时间），下次启动时核对。
// 主进程不用同步对话框（dialog.*Sync）：事件循环停住会被 Host 判为卡死（审查 SEC-18）。

import type { ByeReason, QuitReason } from '../../shared/protocol.ts'
import { errorCode, type CompanionLogger } from './logger.ts'
import { withTimeout } from './tasks.ts'

export type QuitRequest =
  | { kind: 'user' }
  | { kind: 'shutdown' }
  | { kind: 'restart' }
  | { kind: 'clear-runtime' }
  | { kind: 'host'; reason: QuitReason }

/** quit：已开始收尾并退出；cancelled：用户在对话框里取消；busy：已经在退出（或在问用户）了，这次请求被合并。 */
export type QuitOutcome = 'quit' | 'cancelled' | 'busy'

export interface OpenSessionInfo {
  id: string
  taskTitle: string
  /** 待核对的会话不能结束，退出时也不问，原样留到下次启动核对。 */
  pending: boolean
}

export type SessionChoice = 'end' | 'keep' | 'cancel'

export interface QuitPlan {
  bye: ByeReason
  /** 有会话时先问用户。 */
  ask: boolean
  /** 不问时保留会话（置为待核对）。 */
  keepSession: boolean
  relaunch: boolean
  runtimeDelete: boolean
}

/** 每种请求怎样收尾（纯函数）。 */
export function planQuit(request: QuitRequest, updateAvailable: boolean): QuitPlan {
  switch (request.kind) {
    case 'user':
      return { bye: 'user-quit', ask: true, keepSession: false, relaunch: false, runtimeDelete: false }
    case 'shutdown':
      return { bye: 'shutdown', ask: false, keepSession: true, relaunch: false, runtimeDelete: false }
    case 'restart':
      return { bye: updateAvailable ? 'update' : 'restart', ask: false, keepSession: true, relaunch: true, runtimeDelete: false }
    case 'clear-runtime':
      return { bye: 'runtime-delete', ask: false, keepSession: true, relaunch: false, runtimeDelete: true }
    case 'host':
      if (request.reason === 'runtime-delete') {
        // 配置页可以放弃删除，其他 Host 不能把同一次退出当成全量清除。
        return { bye: 'shutdown', ask: false, keepSession: true, relaunch: false, runtimeDelete: false }
      }
      return { bye: request.reason, ask: false, keepSession: true, relaunch: true, runtimeDelete: false }
  }
}

export interface QuitSteps {
  openSession(): OpenSessionInfo | null
  askAboutSession(session: OpenSessionInfo): Promise<SessionChoice>
  endSession(id: string): void
  /** 「保持会话」：退出时刻记为最后活动时间并置为待核对（sessions.markPendingOnQuit）。 */
  keepSession(): void
  /** 计时器、全局快捷键、菜单栏图标：先停掉，收尾期间不再有新的写入。 */
  teardown(): void
  /** 请求小窗写完草稿、主窗口补存没存上的编辑（说明、笔记正文、标题），两边同时进行，各自最多等待一个短超时。 */
  flushDraft(): Promise<void>
  /** 窗口位置、偏好落盘。 */
  saveState(): void
  /** 写运行时的待删标记（5.2）。 */
  markRuntimeDelete(): void
  /** 当前已认证的 Host 数（没有 Host 时由小程序自己删运行时）。 */
  hostCount(): number
  bye(reason: ByeReason): void
  closeServer(): Promise<void>
  stopDiscovery(): void
  closeDatabase(): void
  /** 没有 Host 连着时直接删运行时（macOS、Linux；Windows 只留标记）。 */
  deleteRuntimeNow(): void
  updateAvailable(): boolean
  relaunch(): void
  exit(code: number): void
}

export interface QuitFlowOptions {
  steps: QuitSteps
  logger: CompanionLogger
  /** 关闭 socket 服务最多等这么久（bye 要先送出去，但不能让退出卡住：冒烟测试要求 5 秒内退出）。 */
  closeTimeoutMs?: number
}

export class QuitFlow {
  readonly #steps: QuitSteps
  readonly #logger: CompanionLogger
  readonly #closeTimeoutMs: number
  #state: 'idle' | 'asking' | 'finalizing' | 'done' = 'idle'

  constructor(options: QuitFlowOptions) {
    this.#steps = options.steps
    this.#logger = options.logger
    this.#closeTimeoutMs = options.closeTimeoutMs ?? 2_000
  }

  get state(): 'idle' | 'asking' | 'finalizing' | 'done' {
    return this.#state
  }

  /** 已经开始收尾（之后窗口的关闭不再拦成隐藏，渲染进程结束也不当成崩溃）。 */
  get finalizing(): boolean {
    return this.#state === 'finalizing' || this.#state === 'done'
  }

  /** 正在问用户要不要结束会话。 */
  get asking(): boolean {
    return this.#state === 'asking'
  }

  async request(request: QuitRequest): Promise<QuitOutcome> {
    if (this.finalizing) return 'busy'
    const plan = planQuit(request, this.#safe('update-check', () => this.#steps.updateAvailable(), false))
    this.#logger.info('quit.request', { kind: request.kind, bye: plan.bye })
    if (plan.ask) {
      if (this.#state === 'asking') return 'busy'
      const decided = await this.#askIfNeeded()
      if (decided !== 'go') return decided
      const state = this.#stateNow()
      if (state === 'finalizing' || state === 'done') return 'busy'
    } else if (plan.keepSession) {
      this.#step('keep-session', () => {
        this.#steps.keepSession()
      })
    }
    await this.#finalize(plan)
    return 'quit'
  }

  /** 有会话就问；返回 go 表示继续退出。问的期间别的请求（关机、Host）抢先开始收尾时返回 busy。 */
  async #askIfNeeded(): Promise<'go' | 'cancelled' | 'busy'> {
    const session = this.#safe('open-session', () => this.#steps.openSession(), null)
    if (session === null) return 'go'
    if (session.pending) {
      // 待核对的会话原样留着，下次启动时核对；markPendingOnQuit 对它不做任何改动，这里只是保证一致。
      this.#step('keep-session', () => {
        this.#steps.keepSession()
      })
      return 'go'
    }
    this.#state = 'asking'
    let choice: SessionChoice
    try {
      choice = await this.#steps.askAboutSession(session)
    } catch (error) {
      this.#logger.warn('quit.ask-failed', { error: errorCode(error) })
      choice = 'cancel'
    }
    // 问的期间关机、Host 的退出请求抢先开始了收尾：这次的选择作废。
    if (this.#stateNow() !== 'asking') return 'busy'
    this.#state = 'idle'
    this.#logger.info('quit.session-choice', { choice })
    if (choice === 'cancel') return 'cancelled'
    if (choice === 'end') {
      try {
        this.#steps.endSession(session.id)
      } catch (error) {
        // 结束失败（例如刚好检测到长空白、会话转为待核对）：照「保持」处理，下次启动时核对，不丢这段会话。
        this.#logger.warn('quit.end-session-failed', { error: errorCode(error) })
        this.#step('keep-session', () => {
          this.#steps.keepSession()
        })
      }
    } else {
      this.#step('keep-session', () => {
        this.#steps.keepSession()
      })
    }
    return 'go'
  }

  async #finalize(plan: QuitPlan): Promise<void> {
    this.#state = 'finalizing'
    const steps = this.#steps
    this.#step('teardown', () => {
      steps.teardown()
    })
    try {
      await steps.flushDraft()
    } catch (error) {
      this.#logger.warn('quit.step-failed', { step: 'flush-draft', error: errorCode(error) })
    }
    this.#step('save-state', () => {
      steps.saveState()
    })
    // 没有 Host 连着时只能由小程序自己删运行时；连着的 Host 收到 bye 后会等进程退出再删（5.2）。
    const deleteNow = plan.runtimeDelete && this.#safe('host-count', () => steps.hostCount(), 0) === 0
    if (plan.runtimeDelete) {
      this.#step('runtime-marker', () => {
        steps.markRuntimeDelete()
      })
    }
    this.#step('bye', () => {
      steps.bye(plan.bye)
    })
    try {
      await withTimeout(steps.closeServer(), this.#closeTimeoutMs, undefined)
    } catch (error) {
      this.#logger.warn('quit.step-failed', { step: 'close-server', error: errorCode(error) })
    }
    this.#step('discovery', () => {
      steps.stopDiscovery()
    })
    this.#step('database', () => {
      steps.closeDatabase()
    })
    if (deleteNow) {
      this.#step('runtime-delete', () => {
        steps.deleteRuntimeNow()
      })
    }
    if (plan.relaunch) {
      this.#step('relaunch', () => {
        steps.relaunch()
      })
    }
    this.#state = 'done'
    this.#logger.info('quit.exit', { bye: plan.bye, relaunch: plan.relaunch })
    steps.exit(0)
  }

  /** 读当前状态。写成方法：await 之后再查时，类型收窄会把它当成还是 await 之前赋的值。 */
  #stateNow(): QuitFlow['state'] {
    return this.#state
  }

  #step(name: string, run: () => void): void {
    try {
      run()
    } catch (error) {
      this.#logger.warn('quit.step-failed', { step: name, error: errorCode(error) })
    }
  }

  #safe<T>(name: string, run: () => T, fallback: T): T {
    try {
      return run()
    } catch (error) {
      this.#logger.warn('quit.step-failed', { step: name, error: errorCode(error) })
      return fallback
    }
  }
}
