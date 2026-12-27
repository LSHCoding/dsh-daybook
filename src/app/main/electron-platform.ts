// platform.ts 接口的 Electron 实现。这里只做「把调用转给 Electron」，判断和流程都在 companion.ts 等可测试的模块里。
// 改编自 dsh-promptx 的 src/app/main/electron-platform.ts（同一维护者，MIT）。
// 窗口的安全设置（design-spec 13）：沙箱化、上下文隔离、不开 Node 集成；导航、新窗口、webview、权限请求一律拒绝；
// CSP 写在 renderer/index.html 里，这里对本地页面的响应再加同样的头兜底。
// 资源路径一律相对主进程包自己的目录（appDir，即 __dirname）：经引导目录启动时 app.getAppPath() 指向 app/boot（5.3）。

import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  MenuItem,
  nativeImage,
  nativeTheme,
  powerMonitor,
  screen,
  session,
  shell,
  Tray,
  type MenuItemConstructorOptions,
  type NativeImage,
} from 'electron'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Locale } from '../../shared/i18n/index.ts'
import { isMainStringKey, tMain } from '../../shared/i18n/main.ts'
import { TITLE_BAR_HEIGHT, TITLE_BAR_SYMBOL } from './appearance.ts'
import { applyAutostart } from './autostart.ts'
import { IPC, VIEW_ARG_PREFIX, type WindowKind } from './channels.ts'
import { electronDialogs, type DataIoDialogs } from './dataio-wiring.ts'
import { errorCode, type CompanionLogger } from './logger.ts'
import { CAPTURE_HEIGHT, CAPTURE_MIN_WIDTH, MAIN_MIN_SIZE, type Rect } from './placement.ts'
import type { CompanionPlatform, TrayHandle, WindowCreateOptions, WindowEventName, WindowHandle } from './platform.ts'
import { trayIconFile, type TrayAction, type TrayItem, type TrayModel } from './tray-model.ts'

/** design-spec 13 的 CSP，和 renderer/index.html 里的 meta 一致。 */
export const CONTENT_SECURITY_POLICY = "default-src 'none'; script-src file:; style-src file: 'unsafe-inline'; img-src file: data:; font-src file:; base-uri 'none'; form-action 'none'"

export interface ElectronPlatformOptions {
  /** 主进程包所在的目录：preload.cjs、renderer/、assets/ 都在这里。 */
  appDir: string
  logger: CompanionLogger
}

export function createElectronPlatform(options: ElectronPlatformOptions): CompanionPlatform {
  const { appDir, logger } = options
  const mac = process.platform === 'darwin'
  let sessionHardened = false
  const harden = (): void => {
    if (sessionHardened) return
    sessionHardened = true
    const ses = session.defaultSession
    ses.setPermissionRequestHandler((_contents, _permission, callback) => {
      callback(false)
    })
    ses.setPermissionCheckHandler(() => false)
    ses.webRequest.onHeadersReceived((details, callback) => {
      callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [CONTENT_SECURITY_POLICY] } })
    })
  }
  /** 对话框挂在哪个 BrowserWindow 上：WindowHandle 只认得自己的 webContents，按它找回窗口；找不到时不带父窗口。 */
  const ownerOf = (parent: WindowHandle | null): BrowserWindow | null => {
    if (parent === null) return null
    return BrowserWindow.getAllWindows().find(win => parent.isSender(win.webContents)) ?? null
  }
  /** 导出、恢复选文件的对话框（dataio-wiring.ts 的 electronDialogs），父窗口按这一次的 parent 绑好。 */
  const fileDialogs = (parent: WindowHandle | null): DataIoDialogs => {
    const owner = ownerOf(parent)
    return electronDialogs({
      showSaveDialog: options => (owner === null ? dialog.showSaveDialog(options) : dialog.showSaveDialog(owner, options)),
      showOpenDialog: options => (owner === null ? dialog.showOpenDialog(options) : dialog.showOpenDialog(owner, options)),
      defaultDir: documentsDir,
    })
  }
  return {
    platform: process.platform,
    argv: process.argv,
    execPath: process.execPath,
    monotonic: () => performance.now(),
    whenReady: () => app.whenReady(),
    createWindow: (kind, windowOptions) => {
      harden()
      return createWindow(appDir, kind, windowOptions, logger)
    },
    createTray: onAction => createTray(appDir, onAction, logger),
    dock: mac && app.dock !== undefined
      ? {
        // 浮窗要在激活前切到 accessory。app.dock.hide() 在 Dock 刚显示后会被 Electron 跳过。
        show: () => {
          app.setActivationPolicy('regular')
          return Promise.resolve()
        },
        hide: () => {
          app.setActivationPolicy('accessory')
        },
      }
      : null,
    setAppMenu: (labels, actions) => {
      if (labels === null) {
        Menu.setApplicationMenu(null)
        return
      }
      const iconPath = join(appDir, 'assets', 'icon', 'icon.png')
      const icon = nativeImage.createFromPath(iconPath)
      if (!icon.isEmpty()) app.dock?.setIcon(icon)
      const menu = Menu.buildFromTemplate([
        {
          label: labels.appName,
          submenu: [
            { label: labels.about, role: 'about' },
            { type: 'separator' },
            { label: labels.settings, accelerator: 'CommandOrControl+,', click: actions.settings },
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            // 不用 role: 'quit'：它直接 app.quit()，这里要走同一个用户退出流程（有会话时先问，5.7）。
            { label: labels.quit, accelerator: 'Command+Q', click: actions.quit },
          ],
        },
        { label: labels.edit, role: 'editMenu' },
        { label: labels.window, role: 'windowMenu' },
      ])
      // Electron 在 macOS 的默认窗口菜单中没有 close。保留系统的窗口菜单，把 ⌘W 交给原生关闭动作。
      const windows = menu.items.find(item => item.role?.toLowerCase() === 'windowmenu')?.submenu
      if (windows != null && !windows.items.some(item => item.role === 'close')) windows.insert(0, new MenuItem({ role: 'close' }))
      localizeMenu(menu, labels.locale)
      Menu.setApplicationMenu(menu)
    },
    setAboutPanel: (version) => {
      app.setAboutPanelOptions({ applicationName: 'daybook', applicationVersion: version, version: '' })
    },
    // app.show()、app.hide() 只在 macOS 上存在。
    appShow: () => {
      if (mac) app.show()
    },
    appHide: () => {
      if (mac) app.hide()
    },
    appFocusSteal: () => {
      if (mac) app.focus({ steal: true })
    },
    relaunch: (args) => {
      app.relaunch({ args: [...args], execPath: process.execPath })
    },
    exit: (code) => {
      app.exit(code)
    },
    showMessageBox: async (request, parent) => {
      const boxOptions = {
        type: 'question' as const,
        title: request.title,
        message: request.message,
        detail: request.detail,
        buttons: request.buttons,
        defaultId: request.defaultId,
        cancelId: request.cancelId,
        noLink: true,
      }
      const owner = ownerOf(parent)
      const result = owner === null ? await dialog.showMessageBox(boxOptions) : await dialog.showMessageBox(owner, boxOptions)
      return result.response
    },
    showSaveDialog: (request, parent) => fileDialogs(parent).saveFile(request),
    showOpenDialog: (request, parent) => fileDialogs(parent).openFile(request),
    // 坑：界面里 removeItem 只在 LevelDB 的日志末尾记一笔「删了」，旧值的原文还在文件里；这个接口会把文件重写一遍。
    clearWebStorage: () => session.defaultSession.clearStorageData({ storages: ['localstorage'] }),
    shortcuts: {
      register: (accelerator, callback) => globalShortcut.register(accelerator, callback),
      unregister: (accelerator) => {
        globalShortcut.unregister(accelerator)
      },
      unregisterAll: () => {
        globalShortcut.unregisterAll()
      },
    },
    readSystemHotkeys: mac ? readSymbolicHotkeysXml : undefined,
    workAreas: () => screen.getAllDisplays().map(display => display.workArea),
    primaryWorkArea: () => screen.getPrimaryDisplay().workArea,
    cursorWorkArea: () => screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea,
    workAreaFor: bounds => screen.getDisplayMatching(bounds).workArea,
    openExternal: url => shell.openExternal(url),
    openPath: path => shell.openPath(path),
    showItemInFolder: (path) => {
      shell.showItemInFolder(path)
    },
    preferredLanguages: () => app.getPreferredSystemLanguages(),
    systemDark: () => nativeTheme.shouldUseDarkColors,
    onThemeUpdated: (listener) => {
      nativeTheme.on('updated', listener)
    },
    ipc: ipcMain,
    applyAutostart: (enabled, target) => applyAutostart(enabled, target, {
      platform: process.platform,
      userHome: homedir(),
      env: process.env,
      setLoginItemSettings: (settings) => {
        app.setLoginItemSettings(settings)
      },
    }),
    onBeforeQuit: (listener) => {
      app.on('before-quit', (event) => {
        listener(() => {
          event.preventDefault()
        })
      })
    },
    onPowerShutdown: (listener) => {
      // 只在 macOS、Linux 上有（Windows 用窗口的 session-end）。不调 preventDefault：收尾很快，收到就开始退出。
      if (process.platform === 'win32') return
      powerMonitor.on('shutdown', () => {
        listener()
      })
    },
    onSecondInstance: (listener) => {
      app.on('second-instance', (_event, argv, _workingDirectory, additionalData) => {
        listener(argv, additionalData)
      })
    },
    onActivate: (listener) => {
      app.on('activate', () => {
        listener()
      })
    },
    onSignal: (listener) => {
      const signals: NodeJS.Signals[] = process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP']
      for (const signal of signals) {
        process.on(signal, () => {
          listener(signal)
        })
      }
    },
  }
}

/** 改文案时沿用 Electron 生成的菜单项，保留原生命令和系统补加的子项。 */
function localizeMenu(menu: Menu, locale: Locale): void {
  for (const item of menu.items) {
    // Substitutions 和 Speech 是无 role 的菜单分组，Electron 以默认英文标签标识它们。
    const key = `menu.${(item.role || item.label || '').toLowerCase()}`
    if (isMainStringKey(key)) item.label = tMain(locale, key)
    // 坑：Electron 的 MenuItem 没有子菜单时 submenu 是 null（overrideReadOnlyProperty 的默认值），不是 undefined；
    // 只排除 undefined 会在第一个叶子项（关于）上读 null.items 抛 TypeError，setApplicationMenu 根本没执行，菜单栏停在 Electron 默认菜单。
    if (item.submenu != null) localizeMenu(item.submenu, locale)
  }
}

/**
 * 保存、打开对话框的默认目录「文稿」。坑：个别 Linux 桌面没有登记这个目录，app.getPath('documents') 会抛错；
 * 那时退回主目录，不让导出、恢复因为一个默认目录失败。
 */
function documentsDir(): string {
  try {
    return app.getPath('documents')
  } catch {
    return homedir()
  }
}

/**
 * `defaults export com.apple.symbolichotkeys -` 输出系统快捷键的 plist XML。用绝对路径，不受 PATH 影响；
 * 失败（超时、不存在、非零退出）时得到 null，不提示冲突。execFile 带回调时启动失败也走回调，不会抛 error 事件。
 */
function readSymbolicHotkeysXml(): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    try {
      const child = execFile('/usr/bin/defaults', ['export', 'com.apple.symbolichotkeys', '-'], {
        encoding: 'utf8',
        timeout: 3000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      }, (error, stdout) => {
        resolve(error === null ? stdout : null)
      })
      child.on('error', () => {
        resolve(null)
      })
    } catch {
      resolve(null)
    }
  })
}

function createWindow(appDir: string, kind: WindowKind, options: WindowCreateOptions, logger: CompanionLogger): WindowHandle {
  const capture = kind === 'capture'
  const mac = process.platform === 'darwin'
  const { bounds } = options
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    ...(capture
      ? {
        frame: false,
        // 可以拖边缘改大小；最小宽高保证底栏不被切掉。
        resizable: true,
        minWidth: CAPTURE_MIN_WIDTH,
        minHeight: CAPTURE_HEIGHT.min,
        minimizable: false,
        maximizable: false,
        skipTaskbar: true,
        hasShadow: true,
        ...(mac ? {} : { fullscreenable: false, alwaysOnTop: true }),
      }
      : {
        minWidth: MAIN_MIN_SIZE.width,
        minHeight: MAIN_MIN_SIZE.height,
        autoHideMenuBar: true,
        // 网页区就是窗口外框（spec 3）：macOS 红绿灯画在侧栏顶行，Windows / Linux 由 titleBarOverlay 画系统按钮。
        titleBarStyle: mac ? 'hiddenInset' : 'hidden',
        ...(mac
          ? { trafficLightPosition: { x: 20, y: 20 } }
          : {
            titleBarOverlay: {
              color: options.backgroundColor,
              symbolColor: options.titleBarSymbolColor ?? TITLE_BAR_SYMBOL.light,
              height: TITLE_BAR_HEIGHT,
            },
          }),
      }),
    show: false,
    title: 'daybook',
    backgroundColor: options.backgroundColor,
    webPreferences: {
      preload: join(appDir, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
      navigateOnDragDrop: false,
      // 小窗预先建好、平时隐藏：不节流，呼出时界面马上能响应（N-01 ≤ 300 ms）。
      backgroundThrottling: !capture,
      additionalArguments: [`${VIEW_ARG_PREFIX}${kind}`],
    },
  })
  if (capture && !mac) win.setAlwaysOnTop(true, 'floating')
  const contents = win.webContents
  contents.on('will-navigate', (event) => {
    event.preventDefault()
  })
  contents.on('will-redirect', (event) => {
    event.preventDefault()
  })
  contents.on('will-attach-webview', (event) => {
    event.preventDefault()
  })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))

  const indexHtml = join(appDir, 'renderer', 'index.html')
  const load = (): void => {
    // loadFile 的 Promise 在页面加载失败（包括被中止）时拒绝；只记日志，冒烟测试会发现界面没有就绪。
    // 坑：界面还没加载完就退出（启动后马上收到 app.quit、SIGTERM）时，app.exit 先销毁窗口，加载随之以 ERR_FAILED 中止，
    // 这个拒绝在 quit.exit 之后才到。那不是界面的问题，记成 WARN 只会误导看日志的人，所以窗口已经销毁时不记。
    win.loadFile(indexHtml, { query: { view: kind } }).catch((error: unknown) => {
      if (win.isDestroyed()) return
      logger.warn('renderer.load-rejected', { window: kind, error: errorCode(error) })
    })
  }
  load()

  // BrowserWindow 和 webContents 的 on() 按事件名分了很多重载，联合类型的事件名匹配不上任何一个，按普通 EventEmitter 用。
  const windowEmitter: NodeJS.EventEmitter = win
  const contentsEmitter: NodeJS.EventEmitter = contents
  // moved、resized 只在 macOS、Windows 上有；Linux 上换成 move、resize（拖动过程中连续触发，偏好写入本来就防抖）。
  const linux = process.platform === 'linux'
  const subscribe = (event: WindowEventName, listener: () => void): void => {
    switch (event) {
      case 'loaded':
        contentsEmitter.on('did-finish-load', listener)
        return
      case 'load-failed':
        contentsEmitter.on('did-fail-load', (_event: unknown, _code: unknown, _description: unknown, _url: unknown, isMainFrame: unknown) => {
          if (isMainFrame === true) listener()
        })
        return
      case 'moved':
        windowEmitter.on(linux ? 'move' : 'moved', listener)
        return
      case 'resized':
        windowEmitter.on(linux ? 'resize' : 'resized', listener)
        return
      default:
        windowEmitter.on(event, listener)
    }
  }
  const rect = (): Rect => win.getBounds()
  return {
    kind,
    isVisible: () => !win.isDestroyed() && win.isVisible(),
    isFocused: () => !win.isDestroyed() && win.isFocused(),
    isDestroyed: () => win.isDestroyed(),
    setFloating: (floating) => {
      // 浮窗加入其他应用的全屏 Space 时用 FullScreenAuxiliary，普通主窗口恢复 FullScreenPrimary。
      win.setFullScreenable(!floating)
      // Electron 用 macOS 的 Transient 标记隐藏 Mission Control 里的窗口，也让它在台前调度中以浮窗显示。
      win.setHiddenInMissionControl(floating)
      win.setAlwaysOnTop(floating, 'floating')
    },
    show: () => {
      win.show()
    },
    showInactive: () => {
      win.showInactive()
    },
    hide: () => {
      win.hide()
    },
    focus: () => {
      win.focus()
    },
    setVisibleOnAllWorkspaces: (visible, workspaceOptions) => {
      win.setVisibleOnAllWorkspaces(visible, workspaceOptions)
    },
    onceShow: (listener) => {
      win.once('show', listener)
    },
    getBounds: rect,
    getNormalBounds: () => win.getNormalBounds(),
    setBounds: (next) => {
      win.setBounds(next)
    },
    setBackgroundColor: (color) => {
      win.setBackgroundColor(color)
    },
    setTitleBarOverlay: (color, symbolColor) => {
      // 小窗没有标题栏，macOS 的红绿灯由系统画；setTitleBarOverlay 只在 Windows / Linux 的 overlay 窗口上有意义。
      if (capture || mac) return
      win.setTitleBarOverlay({ color, symbolColor, height: TITLE_BAR_HEIGHT })
    },
    send: (event, payload) => {
      if (win.isDestroyed() || contents.isDestroyed()) return
      contents.send(IPC.event, event, payload)
    },
    isSender: sender => !contents.isDestroyed() && sender === contents,
    reload: load,
    crashRenderer: () => {
      if (!contents.isDestroyed()) contents.forcefullyCrashRenderer()
    },
    destroy: () => {
      if (!win.isDestroyed()) win.destroy()
    },
    on: subscribe,
    onClose: (listener) => {
      win.on('close', (event) => {
        listener(() => {
          event.preventDefault()
        })
      })
    },
    onRendererGone: (listener) => {
      contents.on('render-process-gone', (_event, details) => {
        listener(details.reason)
      })
    },
    onSessionEnd: (listener) => {
      if (process.platform !== 'win32') return
      windowEmitter.on('session-end', () => {
        listener()
      })
    },
  }
}

function createTray(appDir: string, onAction: (action: TrayAction) => void, logger: CompanionLogger): TrayHandle | null {
  const images = new Map<string, NativeImage>()
  const mac = process.platform === 'darwin'
  // macOS 用模板图（文件名带 Template，系统按菜单栏明暗着色）；@2x 版本由 nativeImage 按同名规则自动加载。
  const imageFor = (file: string): NativeImage => {
    let image = images.get(file)
    if (image === undefined) {
      image = nativeImage.createFromPath(join(appDir, 'assets', 'tray', file))
      if (mac) image.setTemplateImage(true)
      if (image.isEmpty()) logger.warn('tray.icon-missing')
      images.set(file, image)
    }
    return image
  }

  let icon = trayIconFile('idle', false, process.platform)
  let tray: Tray
  try {
    tray = new Tray(imageFor(icon))
  } catch (error) {
    logger.warn('tray.create-failed', { error: errorCode(error) })
    return null
  }
  let tooltip = 'daybook'
  tray.setToolTip(tooltip)
  // Windows 上左键点击通知区图标默认不弹菜单。
  if (process.platform === 'win32') {
    tray.on('click', () => {
      tray.popUpContextMenu()
    })
  }
  let menuKey = ''
  return {
    // 内容没变就不重建：菜单正开着时整份替换会让它闪一下。
    update(model: TrayModel) {
      const nextIcon = trayIconFile(model.icon, model.attention, process.platform)
      if (nextIcon !== icon) {
        icon = nextIcon
        tray.setImage(imageFor(icon))
      }
      if (model.tooltip !== tooltip) {
        tooltip = model.tooltip
        tray.setToolTip(tooltip)
      }
      const key = JSON.stringify(model.items)
      if (key === menuKey) return
      menuKey = key
      tray.setContextMenu(Menu.buildFromTemplate(model.items.map(item => toMenuItem(item, onAction))))
    },
    destroy() {
      tray.destroy()
    },
  }
}

function toMenuItem(item: TrayItem, onAction: (action: TrayAction) => void): MenuItemConstructorOptions {
  switch (item.kind) {
    case 'status':
      return { label: item.label, enabled: false }
    case 'separator':
      return { type: 'separator' }
    case 'submenu':
      return { label: item.label, submenu: item.items.map(child => toMenuItem(child, onAction)) }
    case 'action':
      return {
        label: item.label,
        // 只显示组合，不登记成菜单快捷键：全局快捷键已经由 globalShortcut 登记过了。
        ...(item.accelerator === null ? {} : { accelerator: item.accelerator, registerAccelerator: false }),
        click: () => {
          onAction(item.action)
        },
      }
  }
}
