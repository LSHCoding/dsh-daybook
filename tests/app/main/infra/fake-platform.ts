// Companion 集成测试用的假平台（platform.ts 的 CompanionPlatform）：窗口、菜单栏图标、全局快捷键、IPC、Dock、对话框、
// 退出与重启都记录调用，测试按需触发 before-quit、关机、第二个实例等事件。
// 和真实 Electron 对齐的几处：show() 在窗口原本隐藏时同步发 show 事件；hide() 在有焦点时先发 blur；close 先发可阻止的 close 事件。
// 改编自 dsh-promptx 的 tests/app/main/fakes.ts（同一维护者，MIT）。

import type { AppEvent } from '../../../../src/shared/app-api.ts'
import type { AutostartResult, AutostartTarget } from '../../../../src/app/main/autostart.ts'
import type { WindowKind } from '../../../../src/app/main/channels.ts'
import type { OpenFileRequest, SaveFileRequest } from '../../../../src/app/main/dataio-wiring.ts'
import type { IpcEventLike, IpcMainLike } from '../../../../src/app/main/ipc.ts'
import type { Rect } from '../../../../src/app/main/placement.ts'
import type {
  AppMenuActions, AppMenuLabels, CompanionPlatform, DockHandle, MessageBoxRequest, TrayHandle, WindowCreateOptions, WindowEventName,
  WindowHandle,
} from '../../../../src/app/main/platform.ts'
import type { TrayAction, TrayModel } from '../../../../src/app/main/tray-model.ts'
import type { WorkspaceOptions } from '../../../../src/app/main/window-controller.ts'

export const WORK_AREA: Rect = { x: 0, y: 25, width: 1440, height: 875 }

type Listener = () => void

export class FakeWindow implements WindowHandle {
  readonly kind: WindowKind
  visible = false
  focused = false
  destroyed = false
  bounds: Rect
  /** 全屏、最大化时 getNormalBounds 返回的原来的位置和大小；null 表示普通状态（等于 bounds）。 */
  normalBounds: Rect | null = null
  background: string
  readonly calls: string[] = []
  readonly sent: Array<{ event: AppEvent; payload: unknown }> = []
  readonly sender: { id: string }
  readonly #listeners = new Map<string, Listener[]>()
  #once: Listener[] = []
  readonly #close: Array<(prevent: () => void) => void> = []
  readonly #gone: Array<(reason: string) => void> = []
  readonly #sessionEnd: Listener[] = []

  constructor(kind: WindowKind, options: WindowCreateOptions) {
    this.kind = kind
    this.bounds = { ...options.bounds }
    this.background = options.backgroundColor
    this.sender = { id: `${kind} webContents` }
  }

  isVisible(): boolean {
    return this.visible
  }

  isFocused(): boolean {
    return this.focused
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  setFloating(floating: boolean): void {
    this.calls.push(`floating:${floating}`)
  }

  show(): void {
    this.calls.push('show')
    if (this.visible) return
    this.visible = true
    this.emit('show')
    const once = this.#once
    this.#once = []
    for (const listener of once) listener()
  }

  showInactive(): void {
    this.calls.push('showInactive')
    if (this.visible) return
    this.visible = true
    this.emit('show')
  }

  hide(): void {
    this.calls.push('hide')
    if (!this.visible) return
    this.visible = false
    if (this.focused) {
      this.focused = false
      this.emit('blur')
    }
    this.emit('hide')
  }

  focus(): void {
    this.calls.push('focus')
    if (!this.visible || this.focused) return
    this.focused = true
    this.emit('focus')
  }

  /** 用户切到了别的应用。 */
  blur(): void {
    if (!this.focused) return
    this.focused = false
    this.emit('blur')
  }

  setVisibleOnAllWorkspaces(visible: boolean, options: WorkspaceOptions): void {
    this.calls.push(`workspaces:${visible}:${options.visibleOnFullScreen}:${options.skipTransformProcessType}`)
  }

  onceShow(listener: () => void): void {
    this.#once.push(listener)
  }

  getBounds(): Rect {
    return { ...this.bounds }
  }

  getNormalBounds(): Rect {
    return { ...(this.normalBounds ?? this.bounds) }
  }

  setBounds(bounds: Rect): void {
    this.calls.push('setBounds')
    this.bounds = { ...bounds }
  }

  setBackgroundColor(color: string): void {
    this.background = color
  }

  titleBarOverlay: { color: string; symbolColor: string } | null = null

  setTitleBarOverlay(color: string, symbolColor: string): void {
    this.titleBarOverlay = { color, symbolColor }
  }

  send(event: AppEvent, payload: unknown): void {
    if (this.destroyed) return
    this.sent.push({ event, payload })
  }

  sentOf(event: AppEvent): unknown[] {
    return this.sent.filter(item => item.event === event).map(item => item.payload)
  }

  isSender(sender: unknown): boolean {
    return sender === this.sender
  }

  reload(): void {
    this.calls.push('reload')
  }

  crashRenderer(): void {
    this.calls.push('crashRenderer')
  }

  destroy(): void {
    this.destroyed = true
  }

  on(event: WindowEventName, listener: () => void): void {
    const list = this.#listeners.get(event) ?? []
    list.push(listener)
    this.#listeners.set(event, list)
  }

  onClose(listener: (prevent: () => void) => void): void {
    this.#close.push(listener)
  }

  onRendererGone(listener: (reason: string) => void): void {
    this.#gone.push(listener)
  }

  onSessionEnd(listener: () => void): void {
    this.#sessionEnd.push(listener)
  }

  emit(event: WindowEventName): void {
    for (const listener of this.#listeners.get(event) ?? []) listener()
  }

  /** 界面加载完（webContents 的 did-finish-load）。 */
  load(): void {
    this.emit('loaded')
  }

  /** 关闭按钮、Alt+F4：先发可阻止的 close。返回是否被阻止。 */
  userClose(): boolean {
    let prevented = false
    for (const listener of this.#close) {
      listener(() => {
        prevented = true
      })
    }
    if (!prevented) {
      this.visible = false
      this.destroyed = true
    }
    return prevented
  }

  rendererGone(reason: string): void {
    for (const listener of this.#gone) listener(reason)
  }

  sessionEnd(): void {
    for (const listener of this.#sessionEnd) listener()
  }
}

export class FakeTray implements TrayHandle {
  readonly models: TrayModel[] = []
  destroyed = false

  update(model: TrayModel): void {
    this.models.push(model)
  }

  destroy(): void {
    this.destroyed = true
  }

  get last(): TrayModel | undefined {
    return this.models.at(-1)
  }
}

export class FakeShortcuts {
  readonly registered = new Map<string, () => void>()
  readonly taken = new Set<string>()
  readonly calls: string[] = []

  register(accelerator: string, callback: () => void): boolean {
    this.calls.push(`register ${accelerator}`)
    if (this.taken.has(accelerator) || this.registered.has(accelerator)) return false
    this.registered.set(accelerator, callback)
    return true
  }

  unregister(accelerator: string): void {
    this.calls.push(`unregister ${accelerator}`)
    this.registered.delete(accelerator)
  }

  unregisterAll(): void {
    this.calls.push('unregisterAll')
    this.registered.clear()
  }

  press(accelerator: string): void {
    const callback = this.registered.get(accelerator)
    if (callback === undefined) throw new Error(`${accelerator} is not registered`)
    callback()
  }
}

type IpcListener = (event: IpcEventLike, ...args: unknown[]) => unknown

export class FakeIpc implements IpcMainLike {
  readonly handlers = new Map<string, IpcListener>()
  readonly listeners = new Map<string, IpcListener>()

  handle(channel: string, listener: IpcListener): void {
    this.handlers.set(channel, listener)
  }

  on(channel: string, listener: (event: IpcEventLike, ...args: unknown[]) => void): void {
    this.listeners.set(channel, listener)
  }

  /** 渲染进程的 ipcRenderer.invoke。 */
  async invoke(channel: string, sender: unknown, ...args: unknown[]): Promise<unknown> {
    const handler = this.handlers.get(channel)
    if (handler === undefined) throw new Error(`no handler for ${channel}`)
    return await handler({ sender }, ...args)
  }

  /** 渲染进程的 ipcRenderer.send。 */
  send(channel: string, sender: unknown, ...args: unknown[]): void {
    const listener = this.listeners.get(channel)
    if (listener === undefined) throw new Error(`no listener for ${channel}`)
    listener({ sender }, ...args)
  }
}

export class FakeDock implements DockHandle {
  readonly calls: string[] = []

  show(): Promise<void> {
    this.calls.push('show')
    return Promise.resolve()
  }

  hide(): void {
    this.calls.push('hide')
  }
}

export interface FakePlatformOptions {
  platform?: NodeJS.Platform
  argv?: string[]
  /** 菜单栏图标建不出来（原版 GNOME）。 */
  noTray?: boolean
  /** macOS 上读到的系统快捷键 plist。 */
  systemHotkeys?: string | null
  /** 启动前就被别的应用占用的组合（register() 返回 false）。 */
  takenShortcuts?: string[]
}

export class FakePlatform implements CompanionPlatform {
  readonly platform: NodeJS.Platform
  readonly argv: readonly string[]
  readonly execPath = '/Applications/Electron.app/Contents/MacOS/Electron'
  readonly windows: FakeWindow[] = []
  readonly trays: FakeTray[] = []
  readonly dock: FakeDock | null
  readonly shortcuts = new FakeShortcuts()
  readonly ipc = new FakeIpc()
  readonly readSystemHotkeys: (() => Promise<string | null>) | undefined
  readonly exits: number[] = []
  readonly relaunches: Array<readonly string[]> = []
  readonly appCalls: string[] = []
  readonly menus: Array<AppMenuLabels | null> = []
  menuActions: AppMenuActions | null = null
  readonly messageBoxes: Array<{ request: MessageBoxRequest; parent: WindowHandle | null }> = []
  /** 对话框按下的按钮（依次取用）；没有时永远不回答（模拟用户还没选）。 */
  readonly messageBoxAnswers: number[] = []
  readonly saveDialogs: Array<{ request: SaveFileRequest; parent: WindowHandle | null }> = []
  readonly openDialogs: Array<{ request: OpenFileRequest; parent: WindowHandle | null }> = []
  /** 保存、打开对话框选定的路径（依次取用，null 表示用户取消）；没有排好的回答时按取消处理。 */
  readonly saveAnswers: Array<string | null> = []
  readonly openAnswers: Array<string | null> = []
  readonly autostartCalls: Array<{ enabled: boolean; target: AutostartTarget }> = []
  autostartResult: AutostartResult = { ok: true, location: 'test' }
  readonly opened: string[] = []
  readonly openedPaths: string[] = []
  readonly revealed: string[] = []
  trayAction: ((action: TrayAction) => void) | null = null
  readonly #noTray: boolean
  readonly #beforeQuit: Array<(prevent: () => void) => void> = []
  readonly #shutdown: Listener[] = []
  readonly #secondInstance: Array<(argv: string[], data: unknown) => void> = []
  readonly #activate: Listener[] = []
  readonly #signal: Array<(signal: string) => void> = []
  readonly #themeUpdated: Listener[] = []
  readonly #ready = Promise.withResolvers<undefined>()
  dark = false
  languages: string[] = ['zh-CN']
  monotonicNow = 1_000

  constructor(options: FakePlatformOptions = {}) {
    this.platform = options.platform ?? 'darwin'
    this.argv = options.argv ?? ['electron', 'lib/app', '--daybook-home=/tmp/x']
    this.dock = this.platform === 'darwin' ? new FakeDock() : null
    this.#noTray = options.noTray === true
    for (const accelerator of options.takenShortcuts ?? []) this.shortcuts.taken.add(accelerator)
    const hotkeys = options.systemHotkeys
    this.readSystemHotkeys = this.platform === 'darwin' ? () => Promise.resolve(hotkeys ?? null) : undefined
  }

  /** app ready。 */
  ready(): void {
    this.#ready.resolve(undefined)
  }

  monotonic(): number {
    return this.monotonicNow
  }

  whenReady(): Promise<void> {
    return this.#ready.promise
  }

  createWindow(kind: WindowKind, options: WindowCreateOptions): WindowHandle {
    const window = new FakeWindow(kind, options)
    this.windows.push(window)
    return window
  }

  window(kind: WindowKind): FakeWindow {
    const window = this.windows.find(item => item.kind === kind)
    if (window === undefined) throw new Error(`no ${kind} window`)
    return window
  }

  createTray(onAction: (action: TrayAction) => void): TrayHandle | null {
    if (this.#noTray) return null
    this.trayAction = onAction
    const tray = new FakeTray()
    this.trays.push(tray)
    return tray
  }

  get tray(): FakeTray {
    const tray = this.trays.at(-1)
    if (tray === undefined) throw new Error('no tray')
    return tray
  }

  setAppMenu(labels: AppMenuLabels | null, actions: AppMenuActions): void {
    this.menus.push(labels)
    this.menuActions = actions
  }

  setAboutPanel(version: string): void {
    this.appCalls.push(`about:${version}`)
  }

  appShow(): void {
    this.appCalls.push('show')
  }

  appHide(): void {
    this.appCalls.push('hide')
  }

  appFocusSteal(): void {
    this.appCalls.push('focusSteal')
  }

  relaunch(args: readonly string[]): void {
    this.relaunches.push(args)
  }

  exit(code: number): void {
    this.exits.push(code)
  }

  showMessageBox(request: MessageBoxRequest, parent: WindowHandle | null): Promise<number> {
    this.messageBoxes.push({ request, parent })
    const answer = this.messageBoxAnswers.shift()
    return answer === undefined ? new Promise<number>(() => {}) : Promise.resolve(answer)
  }

  showSaveDialog(request: SaveFileRequest, parent: WindowHandle | null): Promise<string | null> {
    this.saveDialogs.push({ request, parent })
    return Promise.resolve(this.saveAnswers.shift() ?? null)
  }

  showOpenDialog(request: OpenFileRequest, parent: WindowHandle | null): Promise<string | null> {
    this.openDialogs.push({ request, parent })
    return Promise.resolve(this.openAnswers.shift() ?? null)
  }

  clearWebStorage(): Promise<void> {
    return Promise.resolve()
  }

  workAreas(): Rect[] {
    return [WORK_AREA]
  }

  primaryWorkArea(): Rect {
    return WORK_AREA
  }

  cursorWorkArea(): Rect {
    return WORK_AREA
  }

  workAreaFor(): Rect {
    return WORK_AREA
  }

  openExternal(url: string): Promise<void> {
    this.opened.push(url)
    return Promise.resolve()
  }

  openPath(path: string): Promise<string> {
    this.openedPaths.push(path)
    return Promise.resolve('')
  }

  showItemInFolder(path: string): void {
    this.revealed.push(path)
  }

  preferredLanguages(): string[] {
    return this.languages
  }

  systemDark(): boolean {
    return this.dark
  }

  onThemeUpdated(listener: () => void): void {
    this.#themeUpdated.push(listener)
  }

  applyAutostart(enabled: boolean, target: AutostartTarget): AutostartResult {
    this.autostartCalls.push({ enabled, target })
    return this.autostartResult
  }

  onBeforeQuit(listener: (prevent: () => void) => void): void {
    this.#beforeQuit.push(listener)
  }

  onPowerShutdown(listener: () => void): void {
    this.#shutdown.push(listener)
  }

  onSecondInstance(listener: (argv: string[], additionalData: unknown) => void): void {
    this.#secondInstance.push(listener)
  }

  onActivate(listener: () => void): void {
    this.#activate.push(listener)
  }

  onSignal(listener: (signal: string) => void): void {
    this.#signal.push(listener)
  }

  // ───────────── 测试触发的事件 ─────────────

  /** 返回 before-quit 是否被阻止。 */
  beforeQuit(): boolean {
    let prevented = false
    for (const listener of this.#beforeQuit) {
      listener(() => {
        prevented = true
      })
    }
    return prevented
  }

  powerShutdown(): void {
    for (const listener of this.#shutdown) listener()
  }

  secondInstance(argv: string[], data: unknown): void {
    for (const listener of this.#secondInstance) listener(argv, data)
  }

  activate(): void {
    for (const listener of this.#activate) listener()
  }

  signal(name: string): void {
    for (const listener of this.#signal) listener(name)
  }

  themeUpdated(): void {
    for (const listener of this.#themeUpdated) listener()
  }
}
