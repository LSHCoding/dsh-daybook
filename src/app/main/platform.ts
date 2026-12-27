// 主进程用到的 Electron 能力，写成接口：companion.ts 只依赖这些接口，测试传假实现；
// 真正的 Electron 调用集中在 electron-platform.ts（薄适配，不放逻辑）。做法同 dsh-promptx 的 src/app/main/platform.ts。

import type { Locale } from '../../shared/i18n/index.ts'
import type { AppEvent } from '../../shared/app-api.ts'
import type { AutostartResult, AutostartTarget } from './autostart.ts'
import type { WindowKind } from './channels.ts'
import type { OpenFileRequest, SaveFileRequest } from './dataio-wiring.ts'
import type { IpcMainLike } from './ipc.ts'
import type { Rect } from './placement.ts'
import type { ShortcutBackend } from './shortcuts.ts'
import type { TrayAction, TrayModel } from './tray-model.ts'
import type { CaptureWindowLike, MainWindowLike } from './window-controller.ts'

/**
 * 窗口事件。moved、resized 由适配层按平台对上（Linux 上没有这两个，换成 move、resize）；
 * loaded / load-failed 是 webContents 的 did-finish-load / 主框架的 did-fail-load，只用于日志：界面脚本启动时出错，
 * 页面照样「加载完」。界面是否就绪看它有没有经桥调用过方法（ipc.ts 的 rendererCalled）。
 */
export type WindowEventName = 'show' | 'hide' | 'focus' | 'blur' | 'moved' | 'resized' | 'unresponsive' | 'responsive' | 'loaded' | 'load-failed'

export interface WindowHandle extends CaptureWindowLike, MainWindowLike {
  readonly kind: WindowKind
  isDestroyed(): boolean
  setFloating(floating: boolean): void
  getBounds(): Rect
  /** 全屏、最大化之前（或普通状态下就是当前）的位置和大小。记住主窗口大小用它：全屏时 getBounds 是整块屏幕。 */
  getNormalBounds(): Rect
  setBounds(bounds: Rect): void
  setBackgroundColor(color: string): void
  /** 切换明暗时同步 Windows / Linux 主窗口的 titleBarOverlay；其他窗口和平台什么都不做。 */
  setTitleBarOverlay(color: string, symbolColor: string): void
  /** 发事件给渲染进程；webContents 已销毁时什么都不做。 */
  send(event: AppEvent, payload: unknown): void
  /** IPC 消息是否来自这个窗口自己的 webContents。 */
  isSender(sender: unknown): boolean
  /** 重新加载界面（渲染进程崩溃后）。 */
  reload(): void
  /** 强制结束渲染进程（界面卡死超过上限）。 */
  crashRenderer(): void
  /** 退出时销毁（不再拦关闭）。 */
  destroy(): void
  on(event: WindowEventName, listener: () => void): void
  /** 窗口要关闭（关闭按钮、⌘W、Alt+F4、窗口管理器）；调用 prevent() 阻止。 */
  onClose(listener: (prevent: () => void) => void): void
  /** render-process-gone，参数是 details.reason。 */
  onRendererGone(listener: (reason: string) => void): void
  /** Windows：系统注销、关机、重启。Electron 44 里 session-end 是窗口事件（不是 app 的）。 */
  onSessionEnd(listener: () => void): void
}

export interface WindowCreateOptions {
  bounds: Rect
  backgroundColor: string
  /** 主窗口在 Windows / Linux 上 titleBarOverlay 的图标色；其他情况忽略。 */
  titleBarSymbolColor?: string
}

export interface TrayHandle {
  update(model: TrayModel): void
  destroy(): void
}

export interface DockHandle {
  show(): Promise<void>
  hide(): void
}

/** macOS 应用菜单（5.7）：应用菜单（关于、设置…、退出 daybook）、编辑菜单（没有 Dock 图标时也能用 ⌘C、⌘V、⌘A）、窗口菜单。 */
export interface AppMenuLabels {
  locale: Locale
  appName: string
  about: string
  settings: string
  quit: string
  edit: string
  window: string
}

export interface AppMenuActions {
  settings: () => void
  quit: () => void
}

export interface MessageBoxRequest {
  title: string
  message: string
  detail: string
  buttons: string[]
  defaultId: number
  cancelId: number
}

export interface CompanionPlatform {
  readonly platform: NodeJS.Platform
  /** 进程的启动参数（重启时原样带上）。 */
  readonly argv: readonly string[]
  readonly execPath: string
  /** 单调时钟（毫秒），只用于计算耗时和间隔。 */
  monotonic(): number
  whenReady(): Promise<void>
  /** 建好隐藏的窗口并开始加载界面。 */
  createWindow(kind: WindowKind, options: WindowCreateOptions): WindowHandle
  /** 建不出来（例如原版 GNOME 没有托盘）时返回 null。 */
  createTray(onAction: (action: TrayAction) => void): TrayHandle | null
  /** macOS 的 Dock；其他平台为 null。 */
  readonly dock: DockHandle | null
  /** 设应用菜单；labels 为 null 时（Windows、Linux）去掉默认菜单。 */
  setAppMenu(labels: AppMenuLabels | null, actions: AppMenuActions): void
  setAboutPanel(version: string): void
  /** 以下三个只在 macOS 上有作用。 */
  appShow(): void
  appHide(): void
  appFocusSteal(): void
  relaunch(args: readonly string[]): void
  exit(code: number): void
  /** 异步对话框（主进程不用同步对话框，审查 SEC-18）。返回按下的按钮序号。 */
  showMessageBox(request: MessageBoxRequest, parent: WindowHandle | null): Promise<number>
  /**
   * 导出、恢复选文件的系统对话框（design-spec 11.1、11.2），同样是异步的。默认目录是「文稿」（app.getPath('documents')），
   * parent 不为 null 时挂在它上面；返回选定的路径，取消时为 null。
   */
  showSaveDialog(request: SaveFileRequest, parent: WindowHandle | null): Promise<string | null>
  showOpenDialog(request: OpenFileRequest, parent: WindowHandle | null): Promise<string | null>
  /** 全部窗口的 localStorage 抹掉，磁盘上的旧值也不留。 */
  clearWebStorage(): Promise<void>
  readonly shortcuts: ShortcutBackend & { unregisterAll(): void }
  /** macOS 上读系统快捷键的 plist XML；其他平台没有。 */
  readonly readSystemHotkeys: (() => Promise<string | null>) | undefined
  /** 以下四个只在 app ready 之后调用（screen 模块在 ready 之前不能用）。 */
  workAreas(): Rect[]
  primaryWorkArea(): Rect
  cursorWorkArea(): Rect
  workAreaFor(bounds: Rect): Rect
  openExternal(url: string): Promise<void>
  /** shell.openPath：成功时返回空串，失败时返回原因。 */
  openPath(path: string): Promise<string>
  showItemInFolder(path: string): void
  preferredLanguages(): string[]
  systemDark(): boolean
  onThemeUpdated(listener: () => void): void
  readonly ipc: IpcMainLike
  /** 开机自启的登记与撤销（autostart.ts 的 applyAutostart，带上这台机器的主目录和环境）。 */
  applyAutostart(enabled: boolean, target: AutostartTarget): AutostartResult
  onBeforeQuit(listener: (prevent: () => void) => void): void
  /** powerMonitor 的 shutdown（macOS、Linux）：系统关机或注销。只在 app ready 之后注册。 */
  onPowerShutdown(listener: () => void): void
  onSecondInstance(listener: (argv: string[], additionalData: unknown) => void): void
  /** macOS 点 Dock 图标、Finder 里再次打开应用。 */
  onActivate(listener: () => void): void
  onSignal(listener: (signal: string) => void): void
}
