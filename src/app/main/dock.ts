// macOS 的 Dock 图标（design-spec 9.1、D9，审查 API G-4）：主窗口显示期间出现在 Dock 和 ⌘Tab，隐藏后回到只有菜单栏图标。
//
// 两个坑，所以用一个串行的小状态机，而不是在窗口事件里直接 show / hide：
// - app.dock.show() 返回 Promise：进程类型从 UIElement 切到 Foreground 是异步的，要等它完成再显示主窗口，
//   否则窗口出来了应用却还没激活，主窗口落在别的应用后面；
// - Electron 的 Browser::DockHide 在上一次 DockShow 之后不到 1 秒时什么都不做（shell/browser/browser_mac.mm：
//   连续快速切换会让 macOS 留下多个 Dock 图标，Electron 用 1 秒的间隔挡住）。直接调用会被静默忽略，Dock 图标就一直留着。
//   所以隐藏推迟到距上次 show 1.1 秒以后，执行前再确认主窗口确实是隐藏的（这期间可能又被打开了，
//   例如快速记录小窗隐藏时 app.hide() 之后又 showInactive 回来的主窗口）。
// 所有操作排进同一条 Promise 链，show 和 hide 不会交错执行。

import { errorCode, type CompanionLogger } from './logger.ts'

export interface DockLike {
  show(): Promise<void>
  hide(): void
}

export interface DockControllerOptions {
  dock: DockLike
  /** 主窗口现在是否可见。 */
  mainVisible: () => boolean
  /** 单调时钟（毫秒）。 */
  now: () => number
  logger: Pick<CompanionLogger, 'warn'>
  /** 距上次 show 至少这么久才 hide（默认 1.1 秒，比 Electron 的 1 秒多留一点）。 */
  hideGapMs?: number
}

export const DOCK_HIDE_GAP_MS = 1_100

export class DockController {
  readonly #dock: DockLike
  readonly #mainVisible: () => boolean
  readonly #now: () => number
  readonly #logger: Pick<CompanionLogger, 'warn'>
  readonly #gapMs: number
  /** Electron 启动时进程是普通应用，Dock 图标在；启动后由调用方 hideNow() 收起。 */
  #shown = true
  #lastShowAt = Number.NEGATIVE_INFINITY
  #chain: Promise<void> = Promise.resolve()
  #timer: ReturnType<typeof setTimeout> | null = null
  #disposed = false

  constructor(options: DockControllerOptions) {
    this.#dock = options.dock
    this.#mainVisible = options.mainVisible
    this.#now = options.now
    this.#logger = options.logger
    this.#gapMs = options.hideGapMs ?? DOCK_HIDE_GAP_MS
  }

  /** Dock 图标当前是否显示（测试和诊断用）。 */
  get shown(): boolean {
    return this.#shown
  }

  /** 启动时还没有主窗口：立即收起 Dock 图标（这时离上一次 show 很远，不受 1 秒限制）。 */
  hideNow(): void {
    if (this.#disposed) return
    this.#cancelTimer()
    this.#enqueue(() => {
      if (this.#mainVisible() || !this.#shown) return
      this.#dock.hide()
      this.#shown = false
    }).catch(() => undefined)
  }

  /** 主窗口要显示：等 Dock 图标出现再返回（9.1「等它完成」）。排在前面的隐藏作废。 */
  ensureShown(): Promise<void> {
    if (this.#disposed) return Promise.resolve()
    this.#cancelTimer()
    return this.#enqueue(async () => {
      if (this.#shown) return
      this.#lastShowAt = this.#now()
      await this.#dock.show()
      this.#shown = true
    })
  }

  /** 主窗口隐藏后调用：推迟到距上次 show 至少 1.1 秒，执行时主窗口仍然隐藏才收起。 */
  scheduleHide(): void {
    if (this.#disposed || this.#timer !== null) return
    const wait = Math.max(0, this.#lastShowAt + this.#gapMs - this.#now())
    this.#timer = setTimeout(() => {
      this.#timer = null
      this.#enqueue(() => {
        if (!this.#shown || this.#mainVisible()) return
        // 等待期间又 show 过一次（链上排在前面）：重新计时。
        if (this.#now() - this.#lastShowAt < this.#gapMs) {
          this.scheduleHide()
          return
        }
        this.#dock.hide()
        this.#shown = false
      }).catch(() => undefined)
    }, wait)
  }

  dispose(): void {
    this.#disposed = true
    this.#cancelTimer()
  }

  #cancelTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer)
    this.#timer = null
  }

  /** 排进串行链。单步出错只记日志，不打断后面的步骤；返回这一步完成的 Promise（不会拒绝）。 */
  #enqueue(step: () => void | Promise<void>): Promise<void> {
    const run = this.#chain.then(step).catch((error: unknown) => {
      this.#logger.warn('dock.step-failed', { error: errorCode(error) })
    })
    this.#chain = run
    return run
  }
}
