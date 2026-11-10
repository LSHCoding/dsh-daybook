// 渲染进程崩溃和卡死的处理（design-spec 9.1「渲染进程崩溃」）。改编自 dsh-promptx 的 src/app/main/renderer-health.ts（同一维护者，MIT）。
// Host 的心跳只能证明主进程活着：渲染进程崩了（内存不足、GPU 进程出错），主进程照样回 ping，窗口却是一片空白，所以由主进程自己处理：
// - render-process-gone 且原因不是 clean-exit：重新加载界面；
// - 60 秒内第 3 次崩溃：不再自动重载（避免崩溃、重载、再崩溃的循环一直吃 CPU），菜单栏提示，用户下次打开这个窗口时再重载一次；
// - 界面 unresponsive 超过 10 秒：强制结束渲染进程，接着走上面的崩溃处理。
// 和 dsh-promptx 不同：那边界面反复崩溃时让主进程退出、交给 Host 重启；daybook 的小程序常驻，dsh 离线时没人重启它，
// 而数据都在主进程里、路径 A 的全局快捷键和菜单栏照样能用，所以界面出错不退出主进程。

export type GoneDecision = 'ignore' | 'reload' | 'give-up'

export const RENDERER_CRASH_WINDOW_MS = 60_000
export const RENDERER_MAX_CRASHES = 3
export const RENDERER_UNRESPONSIVE_LIMIT_MS = 10_000

export interface RendererHealthOptions {
  /** 卡死超过上限：调用方强制结束渲染进程（webContents.forcefullyCrashRenderer）。 */
  onUnresponsiveLimit: () => void
  /** 单调时钟（毫秒）。 */
  now: () => number
  crashWindowMs?: number
  maxCrashes?: number
  unresponsiveLimitMs?: number
}

export class RendererHealth {
  readonly #onUnresponsiveLimit: () => void
  readonly #now: () => number
  readonly #crashWindowMs: number
  readonly #maxCrashes: number
  readonly #unresponsiveLimitMs: number
  #crashes: number[] = []
  #unresponsiveTimer: ReturnType<typeof setTimeout> | null = null
  #broken = false

  constructor(options: RendererHealthOptions) {
    this.#onUnresponsiveLimit = options.onUnresponsiveLimit
    this.#now = options.now
    this.#crashWindowMs = options.crashWindowMs ?? RENDERER_CRASH_WINDOW_MS
    this.#maxCrashes = options.maxCrashes ?? RENDERER_MAX_CRASHES
    this.#unresponsiveLimitMs = options.unresponsiveLimitMs ?? RENDERER_UNRESPONSIVE_LIMIT_MS
  }

  /** 已经放弃自动重载，等用户下次打开窗口。 */
  get broken(): boolean {
    return this.#broken
  }

  /** render-process-gone。reload：调用方重新加载界面；give-up：不再自动重载。 */
  gone(reason: string): GoneDecision {
    // clean-exit：渲染进程正常结束（窗口在销毁），不是崩溃。
    if (reason === 'clean-exit') return 'ignore'
    this.#clearUnresponsive()
    const now = this.#now()
    this.#crashes = [...this.#crashes.filter(at => now - at <= this.#crashWindowMs), now]
    if (this.#crashes.length >= this.#maxCrashes) {
      this.#broken = true
      return 'give-up'
    }
    return 'reload'
  }

  /** 用户要打开这个窗口：放弃过自动重载时返回 true（调用方重载一次），崩溃计数重新开始。 */
  retry(): boolean {
    if (!this.#broken) return false
    this.#broken = false
    this.#crashes = []
    return true
  }

  unresponsive(): void {
    if (this.#unresponsiveTimer !== null) return
    this.#unresponsiveTimer = setTimeout(() => {
      this.#unresponsiveTimer = null
      this.#onUnresponsiveLimit()
    }, this.#unresponsiveLimitMs)
  }

  responsive(): void {
    this.#clearUnresponsive()
  }

  dispose(): void {
    this.#clearUnresponsive()
  }

  #clearUnresponsive(): void {
    if (this.#unresponsiveTimer !== null) clearTimeout(this.#unresponsiveTimer)
    this.#unresponsiveTimer = null
  }
}
