// 快速记录小窗的显示、隐藏与焦点交还（design-spec 9.1、9.2，需求 A-02，D33）。窗口和 app 都通过接口传进来，测试用假对象记录调用顺序。
// 改编自 dsh-promptx 的 src/app/main/window-controller.ts（同一维护者，MIT）：macOS 的显示序列沿用，去掉失焦隐藏
// （daybook 的小窗在焦点去了别的应用时不隐藏，A-02），隐藏时按 9.1 的表交还焦点。
//
// macOS 显示序列（不用 type: 'panel'，它会让窗口出现在所有桌面空间）：
//   setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
//   → app.show() → win.show() → win.focus() → app.focus({ steal: true })
//   窗口 show 事件之后约 50 ms：setVisibleOnAllWorkspaces(false, { visibleOnFullScreen: true, skipTransformProcessType: true })
// 第一步让小窗出现在当前空间（包括全屏应用的空间），最后一步让它留在这个空间、切换空间时不跟着走。两次都必须带
// skipTransformProcessType：不带的话每次调用都会切换进程类型，Dock 图标和窗口闪一下，还会改掉 dock.ts 的 Dock 状态；
// 两次都必须带 visibleOnFullScreen：第二次不带时 Electron 按 false 处理，清掉 FullScreenAuxiliary，小窗就不能留在全屏应用上方（审查 API I-6）。
//
// 焦点交还（9.1 的表，呼出前记下主窗口是否可见、本应用是否在前台）：
// | 呼出前                             | 隐藏时                                                                 |
// | 本应用不在前台、主窗口不可见       | macOS app.hide()；Windows、Linux 只隐藏小窗                            |
// | 本应用不在前台、主窗口可见         | macOS app.hide() 后约 50 ms main.showInactive()；Windows、Linux 只隐藏小窗 |
// | 本应用在前台（用户正在用主窗口）   | 只隐藏小窗，焦点回到主窗口                                             |
// 另加一条：小窗显示期间主窗口被叫到前台（小窗里点了「打开主窗口」、会话需要核对时主程序把主窗口叫出来，主程序随后调 mainRaised），
// 隐藏时同样把焦点交给主窗口：不能按第一行 app.hide() 把刚打开的主窗口也藏起来，也不能按第二行让它退回后台、焦点还给呼出前的应用。

import { errorCode, type CompanionLogger } from './logger.ts'

export interface WorkspaceOptions {
  visibleOnFullScreen: boolean
  skipTransformProcessType: boolean
}

export interface CaptureWindowLike {
  isVisible(): boolean
  isFocused(): boolean
  show(): void
  hide(): void
  focus(): void
  setVisibleOnAllWorkspaces(visible: boolean, options: WorkspaceOptions): void
  /** 只听下一次 show 事件。 */
  onceShow(listener: () => void): void
}

export interface MainWindowLike {
  isVisible(): boolean
  isFocused(): boolean
  showInactive(): void
  focus(): void
}

export interface AppFocusLike {
  /** macOS：app.show()。 */
  show(): void
  /** macOS：app.hide()，系统把激活状态还给呼出前的应用。 */
  hide(): void
  /** macOS：app.focus({ steal: true })。 */
  focusSteal(): void
}

export interface HandbackBefore {
  mainVisible: boolean
  appFrontmost: boolean
}

export type HandbackPlan = 'focus-main' | 'app-hide' | 'app-hide-show-main-inactive' | 'hide-only'

/** 隐藏小窗时怎样交还焦点（纯函数，9.1 的表）。mainVisibleNow 是隐藏那一刻主窗口是否可见。 */
export function handbackPlan(platform: string, before: HandbackBefore, mainVisibleNow: boolean): HandbackPlan {
  if (mainVisibleNow && (before.appFrontmost || !before.mainVisible)) return 'focus-main'
  if (platform !== 'darwin') return 'hide-only'
  return mainVisibleNow ? 'app-hide-show-main-inactive' : 'app-hide'
}

export type ToggleResult = 'shown' | 'focused' | 'hidden'

export interface CaptureControllerOptions {
  platform: string
  window: CaptureWindowLike
  /** 主窗口；还没建好时为 null。 */
  main: () => MainWindowLike | null
  app: AppFocusLike
  /** 从隐藏变为显示之前调用：放到记住的位置。已经可见时不调用，不挪动用户正在看的窗口。 */
  beforeShow: () => void
  /** 显示或重新拿回焦点之后调用（主进程据此发 capture.shown，界面把焦点放进输入区）。 */
  onShown: (reason: string) => void
  onHidden: (reason: string) => void
  logger: CompanionLogger
  /** show 事件之后多久把「所有空间可见」关掉。 */
  workspaceResetDelayMs?: number
  /** app.hide() 之后多久把主窗口 showInactive 回来。 */
  showInactiveDelayMs?: number
}

const MAC_WORKSPACE_OPTIONS: WorkspaceOptions = { visibleOnFullScreen: true, skipTransformProcessType: true }

/** show 事件迟迟不来（极少见）时，最多等这么久也要把「所有空间可见」关掉，否则小窗会跟着切换空间。 */
const WORKSPACE_RESET_FALLBACK_MS = 1_000

export class CaptureController {
  readonly #mac: boolean
  readonly #platform: string
  readonly #window: CaptureWindowLike
  readonly #main: () => MainWindowLike | null
  readonly #app: AppFocusLike
  readonly #beforeShow: () => void
  readonly #onShown: (reason: string) => void
  readonly #onHidden: (reason: string) => void
  readonly #logger: CompanionLogger
  readonly #workspaceResetDelayMs: number
  readonly #showInactiveDelayMs: number
  /** 最近一次呼出或取回焦点之前的状态；小窗隐藏时用掉。 */
  #before: HandbackBefore | null = null
  #mainBlurTimer: ReturnType<typeof setTimeout> | null = null
  #showToken = 0
  /** 已经排过「关闭所有空间可见」的那一次显示的代号。 */
  #scheduledToken = 0
  #workspaceTimer: ReturnType<typeof setTimeout> | null = null
  #workspaceFallback: ReturnType<typeof setTimeout> | null = null
  #inactiveTimer: ReturnType<typeof setTimeout> | null = null
  #disposed = false

  constructor(options: CaptureControllerOptions) {
    this.#platform = options.platform
    this.#mac = options.platform === 'darwin'
    this.#window = options.window
    this.#main = options.main
    this.#app = options.app
    this.#beforeShow = options.beforeShow
    this.#onShown = options.onShown
    this.#onHidden = options.onHidden
    this.#logger = options.logger
    this.#workspaceResetDelayMs = options.workspaceResetDelayMs ?? 50
    this.#showInactiveDelayMs = options.showInactiveDelayMs ?? 50
  }

  get visible(): boolean {
    return this.#window.isVisible()
  }

  get focused(): boolean {
    return this.#window.isFocused()
  }

  /** 显示并把焦点给小窗。已经可见时同样走一遍：可见但没焦点、或在别的桌面空间时，把它带到当前空间并拿回焦点。 */
  show(reason: string): void {
    if (this.#disposed) return
    // 上一次隐藏排的 showInactive 还没执行：用户又呼出了小窗，主窗口保持原样。
    this.#cancelInactive()
    const wasVisible = this.#window.isVisible()
    if (!wasVisible || !this.#window.isFocused()) this.#rememberFocus()
    if (!wasVisible) {
      try {
        this.#beforeShow()
      } catch (error) {
        // 位置算不出来也要显示：用窗口当前的位置。
        this.#logger.warn('capture.place-failed', { error: errorCode(error) })
      }
    }
    if (this.#mac) {
      this.#showMac(wasVisible)
    } else {
      this.#window.show()
      this.#window.focus()
    }
    this.#onShown(reason)
  }

  hide(reason: string): void {
    if (this.#disposed) return
    if (!this.#window.isVisible()) return
    const before = this.#before ?? { mainVisible: false, appFrontmost: false }
    this.#before = null
    const main = this.#main()
    const plan = handbackPlan(this.#platform, before, main?.isVisible() ?? false)
    this.#window.hide()
    if (this.#mac && (this.#workspaceTimer !== null || this.#workspaceFallback !== null)) {
      // 显示后 50 ms 内就隐藏：那一步还没做，现在补上，窗口不留在「所有空间可见」的状态里。
      this.#cancelWorkspaceReset()
      this.#window.setVisibleOnAllWorkspaces(false, MAC_WORKSPACE_OPTIONS)
    }
    switch (plan) {
      case 'focus-main':
        main?.focus()
        break
      case 'app-hide':
        this.#app.hide()
        break
      case 'app-hide-show-main-inactive':
        this.#app.hide()
        // app.hide() 连主窗口一起藏了：稍等一下把它不抢焦点地放回来（9.1 第二行，依赖 macOS 行为，列入手工验收）。
        this.#inactiveTimer = setTimeout(() => {
          this.#inactiveTimer = null
          if (!this.#disposed) this.#main()?.showInactive()
        }, this.#showInactiveDelayMs)
        break
      case 'hide-only':
        break
    }
    this.#onHidden(reason)
  }

  /** 快速记录的全局快捷键（9.2）：不可见 → 显示；可见且有焦点 → 隐藏；可见但没有焦点 → 拿回焦点，不隐藏。 */
  toggle(reason: string): ToggleResult {
    if (!this.#window.isVisible()) {
      this.show(reason)
      return 'shown'
    }
    if (this.#window.isFocused()) {
      this.hide(reason)
      return 'hidden'
    }
    this.show(reason)
    return 'focused'
  }

  /**
   * 小窗显示期间主窗口被叫到前台（小窗里点「打开主窗口」「查看」、会话需要核对、菜单栏、快捷键或 Host 打开主窗口）：
   * 用户接下来要用的是主窗口，之后隐藏小窗时把焦点交给它。坑：呼出前的快照这时已经过时——呼出前主窗口可见、本应用不在前台时，
   * 按快照走的是 app.hide() 再 showInactive，刚叫到前台的主窗口会退回后台，焦点还给呼出前的应用。小窗没显示时什么都不做。
   */
  mainRaised(): void {
    if (this.#before !== null) this.#before = { mainVisible: true, appFrontmost: true }
  }

  captureBlurred(): void {
    if (this.#before !== null) this.#rememberFocus()
  }

  mainBlurred(): void {
    if (this.#before === null || this.#window.isFocused()) return
    if (this.#mainBlurTimer !== null) clearTimeout(this.#mainBlurTimer)
    const before = this.#before
    // 从主窗口点击小窗时，blur 可能先到。等这次焦点切换之后再判断是否已离开 daybook。
    this.#mainBlurTimer = setTimeout(() => {
      this.#mainBlurTimer = null
      if (this.#before === before && !this.#window.isFocused() && this.#main()?.isFocused() !== true) this.#rememberFocus()
    }, 0)
  }

  #rememberFocus(): void {
    const main = this.#main()
    this.#before = { mainVisible: main?.isVisible() ?? false, appFrontmost: main?.isFocused() ?? false }
  }

  dispose(): void {
    this.#disposed = true
    if (this.#mainBlurTimer !== null) clearTimeout(this.#mainBlurTimer)
    this.#mainBlurTimer = null
    this.#cancelWorkspaceReset()
    this.#cancelInactive()
  }

  #showMac(wasVisible: boolean): void {
    this.#cancelWorkspaceReset()
    const token = ++this.#showToken
    if (!wasVisible) {
      // 先挂好 show 监听再显示：show 事件可能在 win.show() 里同步发出。
      this.#window.onceShow(() => {
        this.#scheduleWorkspaceReset(token)
      })
      this.#workspaceFallback = setTimeout(() => {
        this.#workspaceFallback = null
        this.#scheduleWorkspaceReset(token)
      }, WORKSPACE_RESET_FALLBACK_MS)
    }
    this.#window.setVisibleOnAllWorkspaces(true, MAC_WORKSPACE_OPTIONS)
    this.#app.show()
    this.#window.show()
    this.#window.focus()
    this.#app.focusSteal()
    // 已经可见的窗口不会再收到 show 事件，直接排上关闭「所有空间可见」的那一步。
    if (wasVisible) this.#scheduleWorkspaceReset(token)
  }

  #scheduleWorkspaceReset(token: number): void {
    // 旧的显示序列留下的 show 监听、已经排过的这一次：都不再排。
    if (token !== this.#showToken || token === this.#scheduledToken || this.#disposed) return
    this.#scheduledToken = token
    if (this.#workspaceFallback !== null) {
      clearTimeout(this.#workspaceFallback)
      this.#workspaceFallback = null
    }
    this.#workspaceTimer = setTimeout(() => {
      this.#workspaceTimer = null
      if (this.#disposed) return
      this.#window.setVisibleOnAllWorkspaces(false, MAC_WORKSPACE_OPTIONS)
    }, this.#workspaceResetDelayMs)
  }

  #cancelWorkspaceReset(): void {
    if (this.#workspaceTimer !== null) clearTimeout(this.#workspaceTimer)
    if (this.#workspaceFallback !== null) clearTimeout(this.#workspaceFallback)
    this.#workspaceTimer = null
    this.#workspaceFallback = null
  }

  #cancelInactive(): void {
    if (this.#inactiveTimer !== null) clearTimeout(this.#inactiveTimer)
    this.#inactiveTimer = null
  }
}
