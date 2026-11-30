// macOS 的 Dock 图标：普通主窗口显示期间出现在 Dock 和 ⌘Tab。浮窗显示期间采用 accessory 模式。
//
// 普通主窗口等 Dock 就绪后再显示。隐藏延后 1.1 秒，减少连续开关窗口时 Dock 图标的闪动。
// 浮窗需要在窗口激活前就进入 accessory 模式，才能盖在其他应用的全屏 Space 上，因此这条路径直接切换。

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
  /** 普通窗口距上次 show 至少这么久才 hide（默认 1.1 秒）。 */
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
  #floating = false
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

  setFloating(floating: boolean): void {
    if (this.#disposed || floating === this.#floating) return
    this.#floating = floating
    if (floating) {
      this.#cancelTimer()
      this.#hideForFloating()
    } else if (this.#mainVisible()) {
      void this.ensureShown().catch(() => undefined)
    }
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
      if (this.#shown || this.#floating) return
      this.#lastShowAt = this.#now()
      await this.#dock.show()
      this.#shown = true
      this.#hideForFloating()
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

  #hideForFloating(): void {
    if (!this.#floating || !this.#shown) return
    this.#dock.hide()
    this.#shown = false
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
