// 小程序主进程的组装（design-spec 5.4–5.8、9.1–9.3、9.6、9.7、12、13）：数据库与领域服务、偏好、与 Host 的 socket 服务和发现文件、
// 两个窗口、Dock、应用菜单、菜单栏图标、全局快捷键、渲染进程 IPC、会话心跳与核对、退出流程、冒烟模式、端到端命令，
// 以及恢复、全量清除时数据库的重开、生成任务的丢弃与偏好、草稿的重置（dataIoShell，11.2、11.3）。
// 只依赖 platform.ts 的接口，Electron 的调用都在 electron-platform.ts；测试用假平台驱动这里。
//
// 启动（拿到单实例锁之后，index.ts 调 start）：
// 1. 读偏好；打开数据库（失败时照常运行，AppStatus.dataError 写明原因，绝不重建文件，7.1）；未结束的会话一律置为待核对（9.7）；
//    读快速记录小窗的草稿；
// 2. 生成口令、打开端点、listen，成功后写发现文件并每 10 秒刷新心跳（5.4 第 5 步）；
// 3. app ready 之后：应用菜单（macOS）、Dock、IPC、两个窗口（预先建好并加载，呼出只是显示，N-01）、菜单栏图标、全局快捷键、
//    关机与第二个实例的监听、开机自启的重写、30 秒的心跳；第一次启动（还没问过自启）时显示主窗口并询问（5.6）。
// 数据只在这里读写：Host 的请求和渲染进程的请求都走同一套领域服务（8.1）。

import type { DatabaseSync } from 'node:sqlite'
import { existsSync, readdirSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { AppEvent, AppEvents, AppMethod, AppResult, DataInfo, OpenDshResult, PartialAppHandlers } from '../../shared/app-api.ts'
import { DaybookError, type ErrorInfo } from '../../shared/errors.ts'
import { sessionName } from '../../shared/i18n/common.ts'
import type { Locale } from '../../shared/i18n/index.ts'
import { tMain } from '../../shared/i18n/main.ts'
import { MATERIAL_BUDGET } from '../../shared/panel.ts'
import type { QuitReason, SmokeReport } from '../../shared/protocol.ts'
import { sessionDurationMs } from '../../shared/time-rules.ts'
import { localDateOf, systemTimeZone } from '../../shared/time.ts'
import type { RulesInfo } from '../../shared/talk.ts'
import type { AppStatus, DataKind, Prefs, ReconcileInfo, UiContext, UiPage } from '../../shared/types.ts'
import { v, validate } from '../../shared/validate.ts'
import type { AppInfo } from './app-info.ts'
import { CAPTURE_BACKGROUND, nextLastDshAppearance, resolveAppearance, TITLE_BAR_SYMBOL, WINDOW_BACKGROUND, type ResolvedAppearance, type SystemAppearanceSource } from './appearance.ts'
import type { CompanionArgs } from './args.ts'
import type { AutostartTarget } from './autostart.ts'
import { CaptureService } from './capture.ts'
import type { WindowKind } from './channels.ts'
import type { DataIoShell, SaveFileRequest } from './dataio-wiring.ts'
import { DiscoveryPublisher, issueToken } from './discovery.ts'
import { Dispatcher, errorInfoOf, type MethodHandler } from './dispatcher.ts'
import { DockController } from './dock.ts'
import { keepsDatabaseClosed } from './domain/dataio.ts'
import { createDomain, type Domain, type DomainContext, type DomainLog, type DomainServices } from './domain/index.ts'
import { runE2eCommand } from './e2e.ts'
import { createEndpoint } from './endpoint.ts'
import { HostHub } from './host-hub.ts'
import type { HomeReport, InstanceLock } from './instance.ts'
import { parseSecondInstanceIntent, READY_RELAUNCH_ARG } from './instance.ts'
import { IpcServer, type HandledHostRequest, type HostRequestHandlers } from './ipc-server.ts'
import { registerIpc } from './ipc.ts'
import { errorCode, type CompanionLogger } from './logger.ts'
import type { CompanionPaths } from './paths.ts'
import { ensureSecureDir, restrictWindowsAcl } from './perms.ts'
import { captureBounds, mainWindowBounds, resizeCaptureBounds, sameRect, CAPTURE_HEIGHT, CAPTURE_MIN_WIDTH, CAPTURE_WIDTH } from './placement.ts'
import type { CompanionPlatform, TrayHandle, WindowHandle } from './platform.ts'
import { parseUiPage, PrefsStore } from './prefs.ts'
import { QuitFlow, type OpenSessionInfo, type QuitOutcome, type QuitRequest, type QuitSteps, type SessionChoice } from './quit.ts'
import { RendererHealth } from './renderer-health.ts'
import { RulesStore } from './rules.ts'
import { deleteRuntimeNow, markRuntimeDelete } from './runtime-delete.ts'
import { createShellHandlers } from './shell-handlers.ts'
import { ShortcutManager, type ShortcutCommand } from './shortcuts.ts'
import { median, sqliteSelfCheck } from './smoke.ts'
import { runTask, withTimeout } from './tasks.ts'
import { buildTrayModel, type TrayAction, type TraySession } from './tray-model.ts'
import { isUpdateAvailable } from './updates.ts'
import { CaptureController, MacWorkspaceWindow } from './window-controller.ts'
import { runCommand } from './infra/process.ts'
import { openDatabase } from './store/db.ts'

export interface CompanionTimings {
  /** 会话心跳（9.7）与菜单栏刷新的间隔。 */
  heartbeatMs: number
  /** 检查有没有新的安装副本的间隔（5.8）。 */
  updateCheckMs: number
  /** 冒烟模式：界面迟迟不就绪时，最多等这么久也要把报告发出去，失败原因才看得出来。 */
  smokeReportMs: number
  /** 冒烟模式：等小窗输入框拿到焦点的上限。 */
  smokeFocusMs: number
  /** 冒烟模式：量几次呼出耗时（取中位数，testing-plan 第 6 节）。 */
  smokeRounds: number
  /** 冒烟模式：没有 Host 连着超过这么久就退出（测试进程中途死掉时不留下常驻的小程序）。 */
  smokeIdleMs: number
  /** 退出时关闭 socket 服务的宽限（bye 先送完）。 */
  serverCloseGraceMs: number
  /** 退出时等待小窗冲刷草稿的上限。 */
  captureFlushMs: number
  /** 退出时等待主窗口补存编辑（说明、笔记正文、标题）的上限。和小窗的冲刷同时进行。 */
  mainFlushMs: number
}

export const DEFAULT_TIMINGS: CompanionTimings = {
  heartbeatMs: 30_000,
  updateCheckMs: 60_000,
  smokeReportMs: 30_000,
  smokeFocusMs: 3_000,
  smokeRounds: 5,
  smokeIdleMs: 120_000,
  serverCloseGraceMs: 1_000,
  captureFlushMs: 500,
  // 主窗口的补存要真的写一次库（tasks.update、notes.update），比小窗落盘草稿多给一点；仍远在冒烟测试的 5 秒退出期限内。
  mainFlushMs: 1_000,
}

export interface CompanionOptions {
  platform: CompanionPlatform
  args: CompanionArgs
  paths: CompanionPaths
  lock: InstanceLock
  home: HomeReport
  logger: CompanionLogger
  app: AppInfo
  /** 正在使用的 Electron 运行时版本目录（发现文件的 runtimeDir）。 */
  runtimeDir: string
  /** 数据目录是不是默认的 ~/.dsh/daybook（是的话不开放端到端命令）。 */
  defaultHome: boolean
  /** 墙上时钟（UTC 毫秒）。 */
  now?: () => number
  /** 当前系统时区（IANA 名）。 */
  timeZone?: () => string
  timings?: Partial<CompanionTimings>
}

/**
 * 后面切片的接线模块（AI 链路的 ai-wiring.ts 等）经 Companion.extend 接进主进程：入口 index.ts 里一行调用，
 * 并行开发的切片不必各自改这个文件。扩展只拿到这里列出的能力；导出、恢复与全量清除要的关库重开、重置偏好等
 * 另经 Companion.dataIoShell 只给 dataio-wiring.ts。
 */
export interface CompanionExtensionHost {
  readonly logger: CompanionLogger
  readonly hub: HostHub
  /** 内置 Agent 的协作规则文件夹（V0.1.9）。 */
  readonly rules: RulesStore
  /** 当前打开的数据库的领域环境与服务；数据库打不开、或退出收尾时已经关闭，为 null。 */
  data(): { context: DomainContext; services: DomainServices } | null
  status(): AppStatus
  /** 推给主窗口的界面（界面还没就绪时先排着，和外壳自己的事件一样）。 */
  sendToMain<E extends AppEvent>(event: E, payload: AppEvents[E]): void
  /** 推给主窗口和快速记录小窗（对话在两处都看得到，V0.1.9）。 */
  sendToAll<E extends AppEvent>(event: E, payload: AppEvents[E]): void
  /** 扩展提供的状态（待确认的建议数）变了：重新推 app.status、刷新菜单栏。 */
  statusChanged(): void
  /** 把 Host 给的 dsh 地址交给系统打开；只接受 isAllowedDshUrl 认可的地址，不认可时抛 daybook/host/unavailable。 */
  openDshUrl(url: string): Promise<void>
  /** 系统保存对话框：走平台层（「文稿」目录取不到时退回主目录、挂在可见的主窗口上），和数据导出同一条路。取消时为 null。 */
  saveFile(request: SaveFileRequest): Promise<string | null>
}

export interface CompanionExtension {
  /** 渲染进程的方法；优先于外壳里的占位实现（例如 proposals.count 回 0）。 */
  readonly handlers?: PartialAppHandlers
  /** Host → 小程序的请求（tool.*、scope.summary、conversation.bindSession 等）。 */
  readonly hostHandlers?: HostRequestHandlers
  /** 数据库打开之后调用一次（启动时的收尾）；extend 时数据库已经打开就立即调用。 */
  databaseOpened?(): void
  /** 恢复或清除换库前丢掉基于旧数据的临时状态；启动时不调用。 */
  databaseReplacing?(): void
  /** AppStatus.pendingProposals 与菜单栏上的数量。 */
  pendingProposals?(): number
  /**
   * 偏好读入之后（启动时一次，extend 时偏好已读入就立即调用）、设置页修改了 mcp 或 agent 偏好之后（#updatePrefs、换规则文件夹）、
   * 偏好重置之后（#resetPrefs）调用，传当时的完整偏好。MCP 扩展据此启停监听；扩展自己比较前后的值，没变化时不做事。出错只记日志，不影响设置页的修改。
   */
  prefsChanged?(prefs: Prefs): void
  /** 退出收尾里关闭 socket 服务的那一步调用（数据库关闭之前）；扩展在这里关掉自己的监听。出错只记日志，退出照常继续。 */
  stopping?(): void | Promise<void>
}

/** 界面就绪之前发出的事件先排着（最多这么多条），就绪时再送：之前送过去的，界面还没订阅，会被预加载脚本丢掉。 */
const MAX_QUEUED_EVENTS = 50

const UI_SHOW = v.object({ target: v.literal('main', 'capture'), page: v.optional(v.any()) })
const APP_QUIT = v.object({ reason: v.literal('restart', 'update', 'runtime-delete') })

/** 领域服务负责的方法（domain/index.ts 的 DomainMethod）。 */
function isDomainMethod(method: AppMethod): boolean {
  return /^(projects|notes|tasks|blocks|sessions|focus|entries)\./.test(method) || method === 'search.query'
}

/** 领域服务的日志接到小程序日志上：消息是固定的英文短句，改写成日志的事件名（带空格的事件名会被日志整个打码）。 */
function domainLog(logger: CompanionLogger): DomainLog {
  const event = (message: string): string => `domain.${message.replace(/:\s*/g, '.').replace(/[^A-Za-z0-9_.:/@+-]+/g, '-')}`
  return {
    info: (message, fields) => {
      logger.info(event(message), fields)
    },
    warn: (message, fields) => {
      logger.warn(event(message), fields)
    },
    error: (message, fields) => {
      logger.error(event(message), fields)
    },
  }
}

/**
 * 「打开 dsh」只交给系统打开两种地址（design-spec 13）：dsh://open（桌面版把窗口带到前台）和 Host 给的本机地址（dsh web）。
 * dsh:// 只认 open、不带路由：桌面版只接受这一种（dsh-plugin-notes 第 8 条），别的 dsh:// 地址交给系统就是放宽了白名单。
 * 带用户名、密码的地址一律不认（Host 不会给这种地址）。地址里可能带口令，不进日志。
 */
export function isAllowedDshUrl(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.username !== '' || parsed.password !== '') return false
  if (parsed.protocol === 'dsh:') {
    // dsh 不是「特殊协议」，主机名原样保留大小写：只认小写的 open。
    return parsed.hostname === 'open' && parsed.port === '' && (parsed.pathname === '' || parsed.pathname === '/')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]' || parsed.hostname === '::1'
}

/** 把扩展的一个 Host 请求处理函数登记到 socket 服务上（泛型保证方法名和处理函数的参数类型对得上）。 */
function installHostHandler<M extends HandledHostRequest>(server: IpcServer, method: M, handler: HostRequestHandlers[M]): void {
  server.setHandler(method, handler)
}

/**
 * 重启时带上原来的参数（5.8），去掉 --daybook-open：重启不该再次弹出窗口。
 * 也去掉 ready 看门狗的标记：走到这里时已经 ready 过，重启出来的进程应当有自己的看门狗。
 */
export function relaunchArgs(argv: readonly string[]): string[] {
  return argv.slice(1).filter(arg => !arg.startsWith('--daybook-open=') && arg !== READY_RELAUNCH_ARG)
}

/** 系统的语言和明暗（appearance.ts 的 SystemAppearanceSource）：每次现读，系统设置改了不用重启。 */
function systemSource(platform: CompanionPlatform): SystemAppearanceSource {
  return {
    getPreferredSystemLanguages: () => platform.preferredLanguages(),
    nativeTheme: {
      get shouldUseDarkColors() {
        return platform.systemDark()
      },
    },
  }
}

interface WindowRuntime {
  /** webContents 的 did-finish-load 之后为 true。只记日志：界面脚本启动时出错，页面照样「加载完」。 */
  loaded: boolean
  /**
   * 界面经桥调用过方法（ipc.ts 的 rendererCalled）：界面脚本跑起来了，并且已经订阅了事件（两个界面都是先订阅再调用）。
   * 事件在这之后才直接送；冒烟报告的 rendererReady 也看它。崩溃、重新加载时清掉。
   */
  ready: boolean
  queue: Array<[AppEvent, unknown]>
  health: RendererHealth
}

export class Companion {
  readonly #platform: CompanionPlatform
  readonly #args: CompanionArgs
  readonly #paths: CompanionPaths
  readonly #lock: InstanceLock
  readonly #homeReport: HomeReport
  readonly #logger: CompanionLogger
  readonly #app: AppInfo
  readonly #runtimeDir: string
  readonly #defaultHome: boolean
  readonly #now: () => number
  readonly #timeZone: () => string
  readonly #timings: CompanionTimings
  readonly #instanceId = randomBytes(8).toString('hex')
  readonly #startedAt: number
  readonly #prefs: PrefsStore
  readonly #hub: HostHub
  readonly #capture: CaptureService
  readonly #rules: RulesStore
  readonly #dispatcher: Dispatcher
  readonly #shell: PartialAppHandlers
  readonly #shortcuts: ShortcutManager
  readonly #quit: QuitFlow
  #server: IpcServer | null = null
  #publisher: DiscoveryPublisher | null = null
  #db: DatabaseSync | null = null
  #domain: Domain | null = null
  #domainContext: DomainContext | null = null
  readonly #extensions: CompanionExtension[] = []
  #prefsLoaded = false
  #dataError: ErrorInfo | null = null
  #dbVersion = 0
  #startupReconcile: ReconcileInfo | null = null
  #dock: DockController | null = null
  #main: WindowHandle | null = null
  #mainWorkspace: MacWorkspaceWindow | null = null
  #mainFloating = false
  #mainShowGeneration = 0
  #captureWindow: WindowHandle | null = null
  #captureCtl: CaptureController | null = null
  /** 界面最近一次请求的内容高度、#fitCapture 最近算出的高度，和用户拖出来的高度（连同宽度存在偏好里，跨重启沿用）。 */
  #captureContentHeight: number = CAPTURE_HEIGHT.initial
  #captureFitHeight: number = CAPTURE_HEIGHT.initial
  #captureUserHeight = 0
  /** 往下伸不开、把小窗往上挪过：原来的 y 和挪到的 y。 */
  #captureLift: { from: number; to: number } | null = null
  #tray: TrayHandle | null = null
  readonly #windows: Record<WindowKind, WindowRuntime>
  #booted = false
  #pendingShow: Array<() => void> = []
  #uiContext: UiContext = null
  /** 主窗口这次是 ⌃⌥O 叫出来的，或者在前面时按过 ⌃⌥O：再按就收起。别的入口打开、收起之后清掉。 */
  #composed = false
  /** 主窗口现在的页面（界面上报的）；还没上报过是 null。 */
  #uiPage: UiPage | null = null
  /** 呼出小窗那一刻的页面上下文（主窗口当时在前台才有，R-02 第三级）。 */
  #captureContext: UiContext = null
  #updateAvailable = false
  #permissionsProblem = false
  #discoveryProblem = false
  #shutdownSeen = false
  #lastStatus = ''
  #lastAppearance: ResolvedAppearance | null = null
  #hostCount = 0
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null
  #updateTimer: ReturnType<typeof setInterval> | null = null
  #trayTimer: ReturnType<typeof setTimeout> | null = null
  #smokeStarted = false
  #smokeTimer: ReturnType<typeof setTimeout> | null = null
  #smokeIdleTimer: ReturnType<typeof setTimeout> | null = null
  #focusWaiters: Array<() => void> = []
  #captureDraftFlushed: (() => void) | null = null
  #mainEditsFlushed: (() => void) | null = null
  #crashed = false

  constructor(options: CompanionOptions) {
    this.#platform = options.platform
    this.#args = options.args
    this.#paths = options.paths
    this.#lock = options.lock
    this.#homeReport = options.home
    this.#logger = options.logger
    this.#app = options.app
    this.#runtimeDir = options.runtimeDir
    this.#defaultHome = options.defaultHome
    this.#now = options.now ?? (() => Date.now())
    this.#timeZone = options.timeZone ?? systemTimeZone
    this.#timings = { ...DEFAULT_TIMINGS, ...options.timings }
    this.#startedAt = this.#now()
    const health = (kind: WindowKind): RendererHealth => new RendererHealth({
      now: () => this.#platform.monotonic(),
      onUnresponsiveLimit: () => {
        this.#logger.warn('renderer.unresponsive-limit', { window: kind })
        this.#window(kind)?.crashRenderer()
      },
    })
    this.#windows = {
      main: { loaded: false, ready: false, queue: [], health: health('main') },
      capture: { loaded: false, ready: false, queue: [], health: health('capture') },
    }
    this.#prefs = new PrefsStore({ file: options.paths.prefsFile, logger: options.logger })
    this.#hub = new HostHub({
      app: { version: options.app.version, build: options.app.build },
      preferred: this.#prefs.preferredProfileStore(),
      modelPick: (profile, use) => this.#prefs.modelPick(profile, use),
      logger: options.logger,
    })
    this.#capture = new CaptureService({
      services: () => this.#services(),
      dataError: () => this.#dataError,
      draftFile: options.paths.captureDraftFile,
      draftsDir: options.paths.draftsDir,
      logger: options.logger,
      now: this.#now,
      pageContext: () => this.#captureContext,
      hideAfterSave: () => this.#prefs.get().hideCaptureAfterSave,
    })
    this.#rules = new RulesStore({
      defaultDir: options.paths.rulesDir,
      // 安装副本里带的初始版本（scripts/build-app.mjs 从 src/app/rules/ 拷进 lib/app/rules/）
      initialDir: join(options.app.dir, 'rules'),
      configuredDir: () => this.#prefs.get().agent.rulesDir,
      onChange: () => {
        this.#dataChanged(['rules'])
      },
      logger: options.logger,
    })
    this.#shell = createShellHandlers({
      capture: this.#capture,
      captureDraftFlushed: () => {
        this.#captureDraftFlushed?.()
      },
      mainEditsFlushed: () => {
        this.#mainEditsFlushed?.()
      },
      prefs: () => this.#prefs.get(),
      updatePrefs: patch => this.#updatePrefs(patch),
      status: () => this.status(),
      selectHost: (hostId) => {
        this.#hub.selectHost(hostId)
        this.#pushStatus()
      },
      listModels: () => {
        const { catalog, picks } = this.#hub.targetModels()
        return { ...catalog, picks }
      },
      pickModel: (use, pick) => {
        // 不核对选的在不在清单里：清单可能刚好过期，发送前 Host 会再核对
        if (!this.#prefs.setModelPick(this.#hub.targetModels().profile, use, pick)) this.#logger.warn('prefs.not-saved')
        this.#hub.modelPicksChanged()
      },
      openDsh: target => this.#openDsh(target),
      restart: () => {
        runTask(this.#logger, 'restart', () => this.requestQuit({ kind: 'restart' }))
      },
      quit: () => {
        runTask(this.#logger, 'quit', () => this.requestQuit({ kind: 'user' }))
      },
      setUiContext: (context, page) => {
        this.#uiContext = context
        this.#uiPage = parseUiPage(page)
        this.#prefs.setLastPage(page)
      },
      dataInfo: () => this.#dataInfo(),
      openFolder: which => this.#openFolder(which),
      rules: this.#rules,
      pickRulesFolder: () => this.#pickRulesFolder(),
      useDefaultRules: () => {
        this.#setRulesDir(null)
        return this.#rules.info()
      },
      openRules: () => this.#openRules(),
    })
    this.#dispatcher = new Dispatcher({
      handler: method => this.#handlerFor(method),
      logger: options.logger,
      now: () => this.#platform.monotonic(),
      refuse: (method, source) => {
        if (!this.#finalizing()) return null
        // 收尾时只收小窗的草稿请求。旧幂等键仍由 CaptureService 拒绝。
        if (source === 'capture' && this.#captureDraftFlushed !== null
          && (method === 'capture.state' || method === 'capture.saveDraft' || method === 'capture.draftFlushed')) return null
        // 主窗口补存期间只收它的补存（说明、标题走 tasks.update，笔记正文、标题走 notes.update）和回执；读请求照样拒绝。
        if (source === 'main' && this.#mainEditsFlushed !== null
          && (method === 'tasks.update' || method === 'notes.update' || method === 'ui.editsFlushed')) return null
        return { code: 'daybook/internal', detail: 'quitting' }
      },
    })
    this.#shortcuts = new ShortcutManager({
      platform: options.platform.platform,
      backend: options.platform.shortcuts,
      readSystemHotkeys: options.platform.readSystemHotkeys,
      locale: () => this.#locale(),
      onTrigger: (command) => {
        this.#shortcutTriggered(command)
      },
      onStatus: () => {
        this.#pushStatus()
      },
      logger: options.logger,
      now: () => this.#platform.monotonic(),
    })
    this.#quit = new QuitFlow({
      steps: this.#quitSteps(),
      logger: options.logger,
      closeTimeoutMs: this.#timings.serverCloseGraceMs + 1_000,
    })
  }

  // ───────────────────────────── 对外 ─────────────────────────────

  start(): void {
    this.#logger.info('companion.start', {
      pid: process.pid,
      version: this.#app.version,
      platform: this.#platform.platform,
      mode: this.#args.mode,
      launch: this.#args.launch,
      open: this.#args.open,
    })
    if (this.#args.ignored.length > 0) this.#logger.warn('companion.ignored-args', { names: this.#args.ignored.join('+') })
    this.#checkHomePermissions()
    this.#prefs.load()
    this.#prefsLoaded = true
    // 扩展拿到启动时的偏好（MCP 据此决定要不要开始监听）；监听不依赖数据库能不能打开，所以放在 #openDatabase 之前
    this.#notifyPrefs(this.#extensions)
    this.#openDatabase('startup')
    this.#capture.load()
    this.#hub.onStatusChange((status) => {
      if (status.hosts.length > this.#hostCount) this.#checkUpdate()
      this.#hostCount = status.hosts.length
      this.#pushStatus()
      this.#maybeSmoke()
      this.#smokeWatchdog()
    })
    this.#smokeWatchdog()
    this.#hub.onHostState((state) => {
      const next = nextLastDshAppearance(state?.appearance ?? null, this.#prefs.get().lastDshAppearance)
      if (next !== null) this.#prefs.setLastDshAppearance(next)
      this.#pushStatus()
    })
    this.#startServer()
    this.#platform.onBeforeQuit((prevent) => {
      this.#beforeQuit(prevent)
    })
    // 第二个实例的意图在 ready 之前就挂上监听（审查 #6）：拿到锁到 ready 之间、或者 ready 迟迟不来时，
    // 别的启动方交来的意图不会因为没人听而丢掉；窗口要等 #boot 建好，所以动作排到 #whenBooted 里。
    this.#platform.onSecondInstance((argv, additionalData) => {
      const intent = parseSecondInstanceIntent(argv, additionalData)
      this.#logger.info('instance.second', { open: intent.open, launch: intent.launch })
      this.#whenBooted(() => {
        if (intent.open === 'capture') this.#showCapture('second-instance')
        else if (intent.open === 'main') runTask(this.#logger, 'show-main', () => this.#showMain(null))
      })
    })
    runTask(this.#logger, 'boot', () => this.#platform.whenReady().then(() => {
      this.#boot()
    }))
  }

  /**
   * 接上一个扩展（design-spec 8.1 的服务表由后面的切片补齐）。start() 之前或之后都可以调用：
   * Host 请求的处理函数直接登记到已经在监听的 socket 服务上，数据库已经打开时立即调用 databaseOpened。
   */
  extend(factory: (host: CompanionExtensionHost) => CompanionExtension): void {
    const extension = factory({
      logger: this.#logger,
      hub: this.#hub,
      rules: this.#rules,
      data: () => {
        const domain = this.#domain
        const context = this.#domainContext
        return domain === null || context === null ? null : { context, services: domain.services }
      },
      status: () => this.status(),
      sendToMain: (event, payload) => {
        this.#sendTo('main', event, payload)
      },
      sendToAll: (event, payload) => {
        this.#broadcast(event, payload)
      },
      statusChanged: () => {
        this.#pushStatus()
      },
      openDshUrl: url => this.#openDshUrl(url),
      saveFile: request => this.#platform.showSaveDialog(request, this.#dialogParent()),
    })
    this.#extensions.push(extension)
    if (this.#prefsLoaded) this.#notifyPrefs([extension])
    const server = this.#server
    const handlers = extension.hostHandlers ?? {}
    if (server !== null) {
      for (const method of Object.keys(handlers) as HandledHostRequest[]) installHostHandler(server, method, handlers[method])
    }
    if (this.#domain !== null) this.#extensionOpened(extension)
  }

  /**
   * 导出、恢复与全量清除（dataio-wiring.ts 的 wireDataIoInto，design-spec 11）要用的主程序能力：数据库的关闭与重开、忙碌标记、
   * 偏好与小窗草稿的重置、退出流程、选文件的系统对话框。只给那一个接线模块（入口里一行），不放进所有扩展都拿得到的
   * CompanionExtensionHost：关库重开、重置偏好只该由恢复和全量清除来做。返回的函数都现查当时的状态，start 之前取也可以。
   */
  dataIoShell(): DataIoShell {
    return {
      paths: this.#paths,
      logger: this.#logger,
      appVersion: this.#app.version,
      appDir: this.#app.dir,
      now: this.#now,
      timeZone: this.#timeZone,
      locale: () => this.#locale(),
      database: () => this.#db,
      reopenDatabase: (between) => {
        this.#reopenDatabase(between)
      },
      setBusy: (busy) => {
        // app.state 的 busy 推给 Host；发现文件经 onAppStateChange 跟着变（长操作期间第二个实例和 Host 的卡死判定不接管，审查 SEC-18）
        this.#hub.updateAppState({ busy })
      },
      dataChanged: (kinds) => {
        // 原位恢复不重开数据库，#openDatabase 里的那一步没跑：恢复写进的默认项目键和「待挂」标记在这里处理，再通知界面。
        // 换了新库的恢复、清除已经跑过一次，再跑什么都不做
        if (kinds.includes('all')) this.#ensureRoutineProject()
        this.#dataChanged(kinds)
        // 恢复、清除整体换了数据：待确认的建议数（菜单栏、AppStatus）跟着变，换上新库时 dataError 也变了
        this.#pushStatus()
      },
      reconcileNeeded: (info) => {
        this.#reconcileNeeded(info)
      },
      resetPrefs: () => {
        this.#resetPrefs()
      },
      resetCaptureDraft: () => {
        this.#resetCaptureDraft()
      },
      clearWebStorage: () => this.#platform.clearWebStorage(),
      requestQuit: request => this.requestQuit(request),
      dialogs: {
        saveFile: request => this.#platform.showSaveDialog(request, this.#dialogParent()),
        openFile: request => this.#platform.showOpenDialog(request, this.#dialogParent()),
      },
    }
  }

  /** 退出（菜单栏、设置页、Host、关机都经这里，quit.ts）。 */
  requestQuit(request: QuitRequest): Promise<QuitOutcome> {
    return this.#quit.request(request)
  }

  /** 以某个窗口的身份调用渲染进程的方法表（测试、端到端命令用）。 */
  dispatch(method: unknown, params: unknown, source: WindowKind): ReturnType<Dispatcher['dispatch']> {
    return this.#dispatcher.dispatch(method, params, source)
  }

  /** 主进程出现未捕获的异常：状态已经不可信，不问也不发 bye（Host 据此按意外退出重启），尽量落盘后立即退出。 */
  crash(code = 1): void {
    if (this.#crashed) return
    this.#crashed = true
    this.#logger.error('companion.crash', { code })
    for (const [step, run] of [
      ['prefs', () => {
        this.#prefs.flushSync()
      }],
      ['discovery', () => {
        this.#publisher?.stop()
      }],
      ['database', () => {
        this.#db?.close()
      }],
    ] as const) {
      try {
        run()
      } catch (error) {
        this.#logger.warn('companion.crash-step-failed', { step, error: errorCode(error) })
      }
    }
    this.#platform.exit(code)
  }

  status(): AppStatus {
    const hub = this.#hub.status()
    const appearance = this.#appearance()
    return {
      appVersion: this.#app.version,
      connection: hub.connection,
      connectionError: hub.connectionError,
      hosts: hub.hosts,
      activeHostId: hub.activeHostId,
      preferredProfile: hub.preferredProfile,
      shortcuts: this.#shortcuts.statuses(),
      pendingProposals: this.#pendingProposals(),
      dataError: this.#dataError,
      updateAvailable: this.#updateAvailable,
      models: hub.models,
      materialBudget: this.#hub.activeHostState()?.materialBudget ?? MATERIAL_BUDGET.default,
      appearance: { locale: appearance.locale, theme: appearance.theme },
    }
  }

  // ───────────────────────────── 启动 ─────────────────────────────

  #checkHomePermissions(): void {
    if (this.#homeReport.error !== null) {
      this.#permissionsProblem = true
      this.#logger.warn('companion.home-permissions', { error: this.#homeReport.error })
    }
    if (this.#homeReport.tightened) this.#logger.info('companion.home-tightened')
    if (this.#platform.platform !== 'win32' || !this.#homeReport.created) return
    // Windows 第一次创建数据目录时去掉继承的权限、只授权当前用户（5.1，尽力而为）。
    runTask(this.#logger, 'windows-acl', async () => {
      const result = await restrictWindowsAcl(this.#paths.home, { run: runCommand, env: process.env, username: userInfo().username })
      if (result.ok) return
      this.#permissionsProblem = true
      this.#logger.warn('companion.acl-failed')
      this.#scheduleTray()
    })
  }

  /**
   * 打开数据库、建领域服务，再让每个扩展的 databaseOpened 跑一遍。启动时调用一次；恢复、清除重开时（#reopenDatabase）再调用，
   * 扩展按库缓存的服务（ai-wiring.ts、gen-wiring.ts）就此换到新库上。成功时清掉 dataError（换上的新库能打开了）。
   */
  #openDatabase(reason: 'startup' | 'reopen'): void {
    try {
      const db = openDatabase(this.#paths.dbFile, { appVersion: this.#app.version })
      this.#db = db
      const row = db.prepare('PRAGMA user_version').get()
      this.#dbVersion = Number(row?.['user_version'] ?? 0)
      // 领域环境留一份给扩展（同一个库、同一个 data.changed 出口，扩展的写入和界面新建走同一套通知）。
      const context: DomainContext = {
        db,
        now: this.#now,
        tz: this.#timeZone,
        emit: (kinds) => {
          this.#dataChanged(kinds)
        },
        log: domainLog(this.#logger),
        reconcileNeeded: (info) => {
          this.#reconcileNeeded(info)
        },
      }
      this.#domain = createDomain(context)
      this.#domainContext = context
      // 默认项目「生活」（V0.1.5）：启动和恢复、清除重开都走这里（清除换的是空库，会重新建）
      this.#ensureRoutineProject()
      // 启动时发现未结束的会话（崩溃、强制退出、选了「保持会话」）一律置为待核对（9.7），界面加载后打开核对对话框。
      // 重开时不做：恢复文件里未结束的会话已经在写入的事务里置为待核对（11.2 第 4 步），清除之后是空库。
      if (reason === 'startup') this.#startupReconcile = this.#domain.services.sessions.markOpenSessionsPendingOnStartup()
      this.#dataError = null
      this.#logger.info('db.opened', { version: this.#dbVersion, reason, reconcile: reason === 'startup' && this.#startupReconcile !== null })
    } catch (error) {
      // 打不开就照常运行：界面写明原因，快捷键、窗口、菜单栏照常；绝不新建空库覆盖原文件（7.1、红线 1）。
      this.#dataError = errorInfoOf(error)
      this.#logger.error('db.open-failed', { code: this.#dataError.code, reason })
      try {
        this.#db?.close()
      } catch {
        // 已经关了。
      }
      this.#db = null
      this.#domain = null
      this.#domainContext = null
      return
    }
    for (const extension of this.#extensions) this.#extensionOpened(extension)
  }

  /** 扩展的启动收尾出错不影响别的部分（路径 A 照常可用），只记错误码。 */
  #extensionOpened(extension: CompanionExtension): void {
    try {
      extension.databaseOpened?.()
    } catch (error) {
      this.#logger.warn('extension.database-opened-failed', { error: errorCode(error) })
    }
  }

  /** 关闭数据库、丢掉领域服务（退出收尾，恢复与清除重开之前）。之后的领域方法按「数据库不可用」回复，扩展的 data() 为 null。 */
  #closeDatabase(): void {
    const db = this.#db
    this.#db = null
    this.#domain = null
    this.#domainContext = null
    if (db?.isOpen === true) db.close()
  }

  /**
   * 默认项目「生活」（V0.1.5，domain/projects.ts 的 ensureRoutineProject）：键缺失或指向的项目不在时按当前语言建一个；
   * 有「待挂」标记时把旧忙碌块挂上去。失败不影响打开数据库（路径 A 照常），下次打开再试。
   */
  #ensureRoutineProject(): void {
    try {
      this.#domain?.services.projects.ensureRoutineProject(this.#locale())
    } catch (error) {
      this.#logger.warn('db.routine-project-failed', { error: errorCode(error) })
    }
  }

  /**
   * 恢复和全量清除换数据时用（design-spec 11.2、11.3，契约见 dataio-wiring.ts 的 DataIoShell）：
   * 丢掉生成任务 → 关闭数据库、丢掉领域服务 → between → 按迁移重开、重建领域服务（成功时清掉 dataError，扩展的 databaseOpened
   * 再跑一遍）→ 推送状态。between 抛错时照样重开，再把它的错误抛出。正在退出时直接报错、什么都不做：收尾马上要关库，不能再打开一个。
   * 整个过程是同步的，中途没有别的回调能用到关掉的或半开的库。
   */
  #reopenDatabase(between: () => void): void {
    if (this.#finalizing()) throw new DaybookError('daybook/internal', 'quitting')
    for (const extension of this.#extensions) {
      try {
        extension.databaseReplacing?.()
      } catch (error) {
        this.#logger.warn('extension.database-replacing-failed', { error: errorCode(error) })
      }
    }
    try {
      this.#closeDatabase()
    } catch (error) {
      // 关不掉（不该发生）：连接已经没人用了，照常往下走；Windows 上 between 删不掉占用中的文件，会如实报错。
      this.#logger.warn('db.close-failed', { error: errorCode(error) })
    }
    let failure: { error: unknown } | null = null
    try {
      between()
    } catch (error) {
      failure = { error }
    }
    if (failure !== null && keepsDatabaseClosed(failure.error)) {
      // 原来的数据文件没能放回原位：不重开（重开会在原位置新建空库，界面显示空数据），把原因留作 dataError，原文件在 backups/ 里
      this.#dataError = errorInfoOf(failure.error)
      this.#logger.error('db.reopen-skipped', { code: this.#dataError.code })
    } else {
      this.#openDatabase('reopen')
    }
    this.#pushStatus()
    if (failure !== null) throw failure.error
  }

  /** 扩展报告的待确认建议数（AppStatus.pendingProposals、菜单栏）。读不到时按 0，不让状态整个出错。 */
  #pendingProposals(): number {
    let total = 0
    for (const extension of this.#extensions) {
      try {
        total += extension.pendingProposals?.() ?? 0
      } catch (error) {
        this.#logger.warn('extension.pending-failed', { error: errorCode(error) })
      }
    }
    return total
  }

  /** 口令、端点、socket 服务、发现文件（5.4 第 5 步：拿到锁之后才做）。失败时只记日志，路径 A 照常可用。 */
  #startServer(): void {
    let server: IpcServer
    let endpointPath: string
    try {
      const token = issueToken(this.#lock, this.#paths.tokenFile)
      const endpoint = createEndpoint({ runDir: this.#paths.runDir })
      endpointPath = endpoint.path
      server = new IpcServer({
        lock: this.#lock,
        endpoint,
        token,
        app: { version: this.#app.version, build: this.#app.build, instanceId: this.#instanceId },
        mode: this.#args.mode,
        defaultHome: this.#defaultHome,
        hub: this.#hub,
        logger: this.#logger,
        handlers: this.#extensions.reduce<HostRequestHandlers>(
          (all, extension) => ({ ...all, ...extension.hostHandlers }),
          this.#hostHandlers(),
        ),
      })
    } catch (error) {
      this.#discoveryProblem = true
      this.#logger.error('ipc.setup-failed', { error: errorCode(error) })
      return
    }
    this.#server = server
    runTask(this.#logger, 'listen', async () => {
      try {
        await server.listen()
      } catch (error) {
        this.#discoveryProblem = true
        this.#logger.error('ipc.listen-failed', { error: errorCode(error) })
        this.#scheduleTray()
        return
      }
      if (this.#finalizing()) return
      const publisher = new DiscoveryPublisher({
        lock: this.#lock,
        file: this.#paths.discoveryFile,
        tokenFile: this.#paths.tokenFile,
        info: {
          pid: process.pid,
          appVersion: this.#app.version,
          appBuild: this.#app.build,
          endpoint: endpointPath,
          dataDir: this.#paths.home,
          appDir: this.#app.dir,
          runtimeDir: this.#runtimeDir,
          startedAt: this.#startedAt,
        },
        logger: this.#logger,
      })
      this.#publisher = publisher
      // 发现文件的 busy 跟着 app.state 的 busy（第二个实例和 Host 的卡死判定在长操作期间不接管，审查 SEC-18）。
      this.#hub.onAppStateChange((state) => {
        publisher.setBusy(state.busy)
      })
      if (!publisher.start()) {
        this.#discoveryProblem = true
        this.#scheduleTray()
      }
      this.#logger.info('ipc.ready')
    })
  }

  /** Host → 小程序的请求（第 6 节）。tool.*、scope.summary、conversation.bindSession 由后面的切片接上，现在回 daybook/host/unavailable。 */
  #hostHandlers(): HostRequestHandlers {
    return {
      'ui.show': (params) => {
        const bad = validate(UI_SHOW, params)
        if (bad !== null) throw new DaybookError('daybook/invalid-params', bad)
        let page: UiPage | null = null
        if (params.page !== undefined) {
          page = parseUiPage(params.page)
          if (page === null || page.name === 'focus' || page.name === 'project-tasks') throw new DaybookError('daybook/invalid-params', 'page')
        }
        const target = params.target
        this.#whenBooted(() => {
          if (target === 'capture') this.#showCapture('host')
          else runTask(this.#logger, 'show-main', () => this.#showMain(page))
        })
        return {}
      },
      'app.quit': (params) => {
        const bad = validate(APP_QUIT, params)
        if (bad !== null) throw new DaybookError('daybook/invalid-params', bad)
        const reason: QuitReason = params.reason
        // 先回复再退出（第 6 节「小程序回复后退出」）：回复在这个函数返回之后才写出去，排到下一轮再开始收尾，
        // 不然 bye 和关闭连接会抢在回复前面，Host 那边的请求就以「通道关闭」失败了。
        setTimeout(() => {
          runTask(this.#logger, 'host-quit', () => this.requestQuit({ kind: 'host', reason }))
        }, 0)
        return {}
      },
      'e2e.run': params => runE2eCommand(params, {
        call: (method, callParams) => this.#dispatcher.dispatch(method, callParams, 'main'),
        status: () => this.status(),
        windows: () => ({ main: this.#windowState(this.#main), capture: this.#windowState(this.#captureWindow) }),
      }),
    }
  }

  #windowState(window: WindowHandle | null): { exists: boolean; visible: boolean; focused: boolean } {
    if (window === null || window.isDestroyed()) return { exists: false, visible: false, focused: false }
    return { exists: true, visible: window.isVisible(), focused: window.isFocused() }
  }

  #whenBooted(run: () => void): void {
    if (this.#booted) run()
    else this.#pendingShow.push(run)
  }

  #boot(): void {
    if (this.#finalizing()) return
    const platform = this.#platform
    const prefs = this.#prefs.get()
    platform.onThemeUpdated(() => {
      this.#pushStatus()
    })
    this.#installMenu()
    if (platform.dock !== null) {
      const dock = platform.dock
      this.#dock = new DockController({
        dock,
        mainVisible: () => this.#main?.isVisible() ?? false,
        now: () => platform.monotonic(),
        logger: this.#logger,
      })
    }
    registerIpc(platform.ipc, {
      classify: sender => this.#classify(sender),
      dispatcher: this.#dispatcher,
      rendererCalled: (kind) => {
        this.#rendererReady(kind)
      },
      hideCapture: () => {
        this.#captureCtl?.hide('renderer')
      },
      resizeCapture: (height) => {
        this.#resizeCapture(height)
      },
      openMain: (page, source) => {
        runTask(this.#logger, 'open-main', async () => {
          await this.#showMain(page)
          // 从小窗打开主窗口（「打开主窗口」「查看」）：小窗让开，它是置顶的，会挡住主窗口。草稿已经在主进程里。
          if (source === 'capture') this.#captureCtl?.hide('open-main')
        })
      },
      captureFocused: () => {
        for (const resolve of this.#focusWaiters.splice(0)) resolve()
      },
      onRejected: (channel, why) => {
        this.#logger.warn('ipc.rejected', { channel, why })
      },
    })
    try {
      this.#createWindows(prefs)
    } catch (error) {
      // 没有窗口照样常驻：菜单栏、Host 的连接、数据都还在，记日志等用户反馈。
      this.#logger.error('boot.window-failed', { error: errorCode(error) })
    }
    try {
      this.#tray = platform.createTray((action) => {
        this.#trayAction(action)
      })
    } catch (error) {
      this.#logger.warn('tray.create-failed', { error: errorCode(error) })
      this.#tray = null
    }
    if (this.#tray === null) this.#logger.warn('tray.unavailable')
    this.#shortcuts.apply(prefs.shortcuts)
    platform.onPowerShutdown(() => {
      this.#systemShutdown('power-monitor')
    })
    // 坑：Electron 自己也处理 SIGINT、SIGTERM、SIGHUP（转成 app.quit()，进而 before-quit，走用户退出流程，有会话时会弹对话框）。
    // 在 ready 之前用 process.on 挂的监听会被它盖掉（实测收不到）；ready 之后再挂，信号才交给这里：按关机处理，不问，会话置为待核对。
    platform.onSignal((signal) => {
      this.#logger.info('companion.signal', { signal })
      this.#systemShutdown(`signal-${signal}`)
    })
    platform.onActivate(() => {
      this.#logger.info('app.activate')
      runTask(this.#logger, 'activate', () => this.#showMain(null))
    })
    if (prefs.autostart) {
      // 每次启动时按当前的 Electron 和引导目录重写登记（5.6）：运行时升级后路径会变。
      const result = platform.applyAutostart(true, this.#autostartTarget())
      if (!result.ok) this.#logger.warn('autostart.rewrite-failed', { code: result.error.code })
    }
    this.#heartbeatTimer = setInterval(() => {
      this.#tick()
    }, this.#timings.heartbeatMs)
    this.#heartbeatTimer.unref()
    this.#updateTimer = setInterval(() => {
      this.#checkUpdate()
    }, this.#timings.updateCheckMs)
    this.#updateTimer.unref()
    this.#booted = true
    this.#checkUpdate()
    this.#pushStatus()
    this.#startupWindows(prefs)
    for (const run of this.#pendingShow.splice(0)) run()
    this.#logger.info('boot.done', { tray: this.#tray !== null, dock: this.#dock !== null })
    this.#maybeSmoke()
  }

  /** 启动时要不要显示窗口：待核对的会话、第一次启动（询问开机自启）、启动参数 --daybook-open。 */
  #startupWindows(prefs: Prefs): void {
    let showMain = this.#args.open === 'main'
    if (this.#startupReconcile !== null) {
      this.#sendTo('main', 'reconcile.needed', this.#startupReconcile)
      showMain = true
    }
    // 第一次启动不论是谁启动的都主动显示主窗口并询问开机自启（5.6、D31）。冒烟模式不弹：它在临时数据目录里跑，每次都是「第一次」。
    if (!prefs.autostartAsked && this.#args.mode !== 'smoke') {
      this.#sendTo('main', 'autostart.ask', {})
      showMain = true
    }
    if (showMain) runTask(this.#logger, 'startup-main', () => this.#showMain(null))
    else this.#dock?.hideNow()
    if (this.#args.open === 'capture') this.#showCapture('launch')
  }

  #installMenu(): void {
    const platform = this.#platform
    try {
      if (platform.platform !== 'darwin') {
        platform.setAppMenu(null, { settings: () => undefined, quit: () => undefined })
        return
      }
      const locale = this.#locale()
      platform.setAboutPanel(this.#app.version)
      platform.setAppMenu({
        locale,
        appName: 'daybook',
        about: tMain(locale, 'menu.about'),
        settings: tMain(locale, 'menu.settings'),
        quit: tMain(locale, 'menu.quit'),
        edit: tMain(locale, 'menu.edit'),
        window: tMain(locale, 'menu.window'),
      }, {
        settings: () => {
          runTask(this.#logger, 'menu-settings', () => this.#showMain({ name: 'settings' }))
        },
        quit: () => {
          runTask(this.#logger, 'menu-quit', () => this.requestQuit({ kind: 'user' }))
        },
      })
    } catch (error) {
      this.#logger.warn('menu.install-failed', { error: errorCode(error) })
    }
  }

  // ───────────────────────────── 窗口 ─────────────────────────────

  #window(kind: WindowKind): WindowHandle | null {
    return kind === 'main' ? this.#main : this.#captureWindow
  }

  #classify(sender: unknown): WindowKind | null {
    if (this.#main?.isSender(sender) === true) return 'main'
    if (this.#captureWindow?.isSender(sender) === true) return 'capture'
    return null
  }

  #createWindows(prefs: Prefs): void {
    const platform = this.#platform
    const theme = this.#appearance().theme
    const workAreas = platform.workAreas()
    const main = platform.createWindow('main', {
      bounds: mainWindowBounds(prefs.mainWindow, workAreas, platform.primaryWorkArea()),
      backgroundColor: WINDOW_BACKGROUND[theme],
      titleBarSymbolColor: TITLE_BAR_SYMBOL[theme],
    })
    this.#main = main
    const appFocus = {
      show: () => { platform.appShow() },
      hide: () => { platform.appHide() },
      focusSteal: () => { platform.appFocusSteal() },
    }
    if (platform.platform === 'darwin') this.#mainWorkspace = new MacWorkspaceWindow(main, appFocus)
    this.#wireWindow(main)
    main.on('focus', () => {
      this.#captureCtl?.mainRaised()
    })
    main.on('blur', () => {
      this.#captureCtl?.mainBlurred()
    })
    main.on('hide', () => {
      this.#dock?.scheduleHide()
    })
    main.on('show', () => {
      // 小窗交还焦点时可能先隐藏整个应用，再用 showInactive 恢复普通主窗口。
      if (!this.#mainFloating && this.#captureCtl?.visible !== true) {
        void this.#dock?.ensureShown().catch(() => undefined)
      }
    })
    // 存全屏、最大化之前的位置和大小（getNormalBounds）：全屏时 getBounds 是整块屏幕，存下它，
    // 下次启动的主窗口不全屏却按整屏尺寸创建，比工作区还高，原来的大小也丢了。
    const saveMainBounds = (): void => {
      if (main.isVisible()) this.#prefs.setMainWindow(main.getNormalBounds())
    }
    main.on('moved', saveMainBounds)
    main.on('resized', saveMainBounds)

    // 用户上次拖出来的宽、高跨重启沿用（V0.1.3）：高度仍只是内容高度的下限，宽度不小于最小宽度。
    const savedCapture = prefs.captureWindow
    this.#captureUserHeight = savedCapture?.height ?? 0
    this.#captureFitHeight = Math.max(CAPTURE_HEIGHT.initial, this.#captureUserHeight)
    const captureWidth = Math.max(CAPTURE_MIN_WIDTH, savedCapture?.width ?? CAPTURE_WIDTH)
    const capture = platform.createWindow('capture', {
      bounds: captureBounds(savedCapture, this.#captureFitHeight, workAreas, platform.cursorWorkArea(), captureWidth),
      backgroundColor: CAPTURE_BACKGROUND[theme],
    })
    this.#captureWindow = capture
    this.#wireWindow(capture)
    capture.on('blur', () => {
      this.#captureCtl?.captureBlurred()
    })
    capture.on('resized', () => {
      // 记下用户拖出来的高度，连同宽度写进偏好（跨重启沿用）。Linux 的 resized 是 resize 的别名，
      // 程序自己改大小也会触发，记进去会让「选择器收起后回到原高度」失效，所以那里不记：Linux 上内容一变就回到内容高度。
      if (!capture.isVisible() || platform.platform === 'linux') return
      const { height } = capture.getBounds()
      // 高度和上次自己设的一样，说明只拖了宽度：不记。否则选择器打开、长文撑高时拖一下宽度，那时的高度就成了以后的下限，
      // 选择器收起后窗口缩不回去。
      if (height !== this.#captureFitHeight) this.#captureUserHeight = height
      this.#captureLift = null
      // 拖得比内容矮时弹回内容需要的高度。
      this.#fitCapture()
      this.#saveCaptureWindow()
    })
    capture.on('moved', () => {
      if (!capture.isVisible()) return
      this.#saveCaptureWindow()
    })
    this.#captureCtl = new CaptureController({
      platform: platform.platform,
      window: capture,
      main: () => this.#main,
      app: appFocus,
      beforeShow: () => {
        // 在 CaptureController 记下原来的焦点后再切换进程类型，macOS 可能在切换时取消主窗口的焦点。
        this.#dock?.setFloating(true)
        // macOS 先切到 accessory，再设置浮窗属性。创建时设置会让小窗留在普通桌面，进不了其他应用的全屏 Space。
        if (platform.platform === 'darwin') capture.setFloating(true)
        const current = capture.getBounds()
        // 小窗是隐藏而不是销毁，宽度沿用当前的（用户拖过的），不回到默认值。
        const saved = this.#prefs.get().captureWindow
        const next = captureBounds(saved, current.height, platform.workAreas(), platform.cursorWorkArea(), current.width)
        if (!sameRect(next, current)) capture.setBounds(next)
      },
      onShown: (reason) => {
        this.#sendTo('capture', 'capture.shown', {})
        this.#logger.info('capture.shown', { reason })
      },
      onHidden: (reason) => {
        this.#dock?.setFloating(this.#mainFloating)
        this.#logger.info('capture.hidden', { reason })
      },
      logger: this.#logger,
    })
  }

  #wireWindow(window: WindowHandle): void {
    const runtime = this.#windows[window.kind]
    window.on('loaded', () => {
      runtime.loaded = true
      this.#logger.info('renderer.loaded', { window: window.kind, ms: this.#now() - this.#startedAt })
    })
    window.on('load-failed', () => {
      this.#logger.warn('renderer.load-failed', { window: window.kind })
    })
    window.on('unresponsive', () => {
      this.#logger.warn('renderer.unresponsive', { window: window.kind })
      runtime.health.unresponsive()
    })
    window.on('responsive', () => {
      runtime.health.responsive()
    })
    window.onClose((prevent) => {
      // 关闭主窗口、按 Esc 收起小窗、系统发起的关闭（Alt+F4）都只是隐藏（A-03、5.7）；退出收尾时才真的关。
      if (this.#finalizing()) return
      prevent()
      if (window.kind === 'capture') this.#captureCtl?.hide('close')
      else this.#hideMain()
    })
    window.onRendererGone((reason) => {
      // 界面没了：之后的事件先排着，等重新加载的界面就绪。退出过程中 Electron 会自己结束渲染进程，这时不能当成崩溃去重新加载。
      runtime.loaded = false
      runtime.ready = false
      if (this.#finalizing()) return
      const decision = runtime.health.gone(reason)
      this.#logger.warn('renderer.gone', { window: window.kind, reason, decision })
      if (decision === 'reload') this.#reload(window)
      this.#scheduleTray()
    })
    window.onSessionEnd(() => {
      this.#systemShutdown('session-end')
    })
  }

  /** 发事件给某个窗口的界面；界面还没就绪时先排着（启动时的核对、自启询问可能早于界面订阅）。 */
  #sendTo<E extends AppEvent>(kind: WindowKind, event: E, payload: AppEvents[E]): void {
    // 正在退出：界面马上就没了，不再推事件（否则它会回头查已经关掉的数据库）。
    if (this.#finalizing()) return
    const window = this.#window(kind)
    const runtime = this.#windows[kind]
    if (window === null || !runtime.ready) {
      // 状态不必排着：界面就绪时总会先收到一次最新的 app.status。
      if (event === 'app.status') return
      runtime.queue.push([event, payload])
      if (runtime.queue.length > MAX_QUEUED_EVENTS) runtime.queue.shift()
      return
    }
    window.send(event, payload)
  }

  /**
   * 某个窗口的界面第一次经桥调用方法（ipc.ts）：界面脚本跑起来了，事件也订阅好了。把排着的事件送过去，再送一次当前状态；
   * 冒烟模式据此判断两个界面就绪（protocol.ts 的 smoke.report「两个窗口的界面都报告就绪」）。
   */
  #rendererReady(kind: WindowKind): void {
    const runtime = this.#windows[kind]
    const window = this.#window(kind)
    if (runtime.ready || window === null || this.#finalizing()) return
    runtime.ready = true
    this.#logger.info('renderer.ready', { window: kind, ms: this.#now() - this.#startedAt })
    try {
      for (const [event, payload] of runtime.queue.splice(0)) window.send(event, payload)
      window.send('app.status', this.status())
    } catch (error) {
      // 送不出去不影响这次调用本身：界面启动时会自己读状态。
      this.#logger.warn('renderer.flush-failed', { window: kind, error: errorCode(error) })
    }
    this.#scheduleTray()
    this.#maybeSmoke()
  }

  /** 重新加载界面（崩溃后、放弃自动重载之后用户再打开时）：新的界面就绪之前，事件先排着。 */
  #reload(window: WindowHandle): void {
    const runtime = this.#windows[window.kind]
    runtime.loaded = false
    runtime.ready = false
    window.reload()
  }

  #broadcast<E extends AppEvent>(event: E, payload: AppEvents[E]): void {
    this.#sendTo('main', event, payload)
    this.#sendTo('capture', event, payload)
  }

  /** 普通入口先等 Dock 就绪。macOS 全局快捷键从当前 Space 以浮窗模式打开。 */
  async #showMain(page: UiPage | null, floating = false): Promise<void> {
    const window = this.#main
    if (window === null || window.isDestroyed() || this.#finalizing()) return
    const generation = ++this.#mainShowGeneration
    this.#composed = false
    if (this.#windows.main.health.retry()) this.#reload(window)
    if (page !== null) this.#sendTo('main', 'ui.navigate', { page })
    if (!window.isVisible()) {
      // 记住的位置不在任何屏幕上（显示器拔掉了）时回到主屏幕居中。
      const bounds = mainWindowBounds(this.#prefs.get().mainWindow, this.#platform.workAreas(), this.#platform.primaryWorkArea())
      if (!sameRect(bounds, window.getBounds())) window.setBounds(bounds)
    }
    this.#setMainFloating(floating)
    if (floating) {
      this.#mainWorkspace?.show()
    } else {
      if (this.#dock !== null) await this.#dock.ensureShown()
      if (generation !== this.#mainShowGeneration || this.#finalizing() || window.isDestroyed()) return
      window.show()
      window.focus()
      this.#platform.appFocusSteal()
    }
    // 小窗这时若开着，之后隐藏它时焦点交给主窗口，不再按呼出前的快照交还（window-controller.ts 的 mainRaised）。
    this.#captureCtl?.mainRaised()
  }

  #setMainFloating(floating: boolean): void {
    if (this.#mainFloating === floating) return
    this.#mainFloating = floating
    if (!floating) this.#mainWorkspace?.reset(false)
    this.#main?.setFloating(floating)
    this.#dock?.setFloating(floating || this.#captureCtl?.visible === true)
  }

  #hideMain(): void {
    const window = this.#main
    if (window === null || window.isDestroyed()) return
    // 已经切到别的应用时，只移除主窗口。app.hide() 可能把焦点还给另一 Space 的应用。
    const returnFocus = this.#mainFloating && window.isFocused() && this.#captureCtl?.visible !== true
    ++this.#mainShowGeneration
    this.#composed = false
    window.hide()
    if (returnFocus) this.#platform.appHide()
    this.#setMainFloating(false)
  }

  /** macOS 按可见状态切换。Windows、Linux 沿用打开或前置的行为。 */
  #toggleMain(): void {
    const window = this.#main
    if (window === null || this.#finalizing()) return
    if (this.#mainWorkspace !== null) {
      if (window.isVisible()) this.#hideMain()
      else runTask(this.#logger, 'show-main', () => this.#showMain(null, true))
      return
    }
    if (window.isVisible() && window.isFocused()) return
    runTask(this.#logger, 'show-main', () => this.#showMain(null))
  }

  #showCapture(reason: string): void {
    const controller = this.#captureCtl
    const window = this.#captureWindow
    if (controller === null || window === null || this.#finalizing()) return
    if (this.#windows.capture.health.retry()) this.#reload(window)
    if (!controller.visible) {
      // 呼出那一刻主窗口在前台、正打开任务或项目页时，用这个页面当默认归属（R-02 第三级）。
      const main = this.#main
      this.#captureContext = main !== null && main.isVisible() && main.isFocused() ? this.#uiContext : null
    }
    controller.show(reason)
  }

  /** 不可见时显示并聚焦输入区。可见时按平台的快捷键规则收起或聚焦。 */
  #toggleCapture(): void {
    const controller = this.#captureCtl
    if (controller === null) return
    if (!controller.visible) this.#showCapture('shortcut')
    else controller.toggle('shortcut')
  }

  #shortcutTriggered(command: ShortcutCommand): void {
    if (command === 'capture') this.#toggleCapture()
    else if (command === 'main') this.#toggleMain()
    else runTask(this.#logger, 'compose', () => this.#compose())
  }

  /**
   * 到「今天」输入（V0.1.9，⌃⌥O）：和打开主窗口的快捷键走同一条路把主窗口叫出来，再让界面把光标放进输入框。
   * 再按一次就收起（维护者 2026-12-27 要求）：要在最前面、停在「今天」，而且已经用它到过输入框；从菜单栏、⌃⌥M 打开的，
   * 第一次按还是去输入框。收起只是藏起窗口，框里的字、开着的对话框都还在。Windows、Linux 不收起，和打开主窗口的快捷键一样。
   * 界面还没就绪（没建好、正在重新加载）时事件先排着（#sendTo）。
   */
  async #compose(): Promise<void> {
    const window = this.#main
    const front = window !== null && window.isVisible() && window.isFocused()
    if (front && this.#composed && this.#mainWorkspace !== null && this.#captureCtl?.visible !== true && this.#onToday()) {
      this.#hideMain()
      return
    }
    if (!front) await this.#showMain(null, this.#mainWorkspace !== null)
    // 小窗是置顶的，开着会挡住输入框：收起它，写到一半的话留在草稿里。
    this.#captureCtl?.hide('compose')
    this.#composed = true
    this.#sendTo('main', 'ui.compose', {})
  }

  /** 主窗口停在「今天」：不带日期，或者带的正是今天（看着「明天」过了零点）。 */
  #onToday(): boolean {
    const page = this.#uiPage
    return page?.name === 'home' && (page.date === undefined || page.date === localDateOf(this.#now(), this.#timeZone()))
  }

  #resizeCapture(height: number): void {
    this.#captureContentHeight = height
    this.#fitCapture()
  }

  /** 小窗的位置、宽度和用户拖出来的高度写进偏好（没拖过高度时不写高度：高度随内容）。 */
  #saveCaptureWindow(): void {
    const window = this.#captureWindow
    if (window === null || window.isDestroyed()) return
    const { x, y, width } = window.getBounds()
    this.#prefs.setCaptureWindow({ x, y, width, ...(this.#captureUserHeight > 0 ? { height: this.#captureUserHeight } : {}) })
  }

  /** 小窗高度取内容需要的高度和用户拖出来的高度中较大的。 */
  #fitCapture(): void {
    const window = this.#captureWindow
    if (window === null || window.isDestroyed()) return
    const bounds = window.getBounds()
    // 上次为了伸得下往上挪过、之后没人动过它：从原来的位置重新算，菜单关掉就回到原处。
    const lift = this.#captureLift
    const current = lift !== null && bounds.y === lift.to ? { ...bounds, y: lift.from } : bounds
    const next = resizeCaptureBounds(current, this.#captureContentHeight, this.#platform.workAreaFor(current), this.#captureUserHeight)
    this.#captureFitHeight = next.height
    this.#captureLift = next.y === current.y ? null : { from: current.y, to: next.y }
    if (!sameRect(next, bounds)) window.setBounds(next)
  }

  // ───────────────────────────── 数据与状态 ─────────────────────────────

  #services(): DomainServices | null {
    return this.#domain?.services ?? null
  }

  #handlerFor(method: AppMethod): MethodHandler | undefined {
    // 扩展的方法优先：外壳里有几个是占位实现（proposals.count 回 0），由扩展接上真实的。
    for (const extension of this.#extensions) {
      const handler = extension.handlers?.[method]
      if (handler !== undefined) return handler as unknown as MethodHandler
    }
    const shell = this.#shell[method]
    if (shell !== undefined) return shell as unknown as MethodHandler
    if (!isDomainMethod(method)) return undefined
    const domain = this.#domain
    if (domain === null) {
      const info = this.#dataError ?? { code: 'daybook/db/unavailable' }
      return () => {
        throw new DaybookError(info.code === 'daybook/db/too-new' ? 'daybook/db/too-new' : 'daybook/db/unavailable', info.detail)
      }
    }
    return domain.handlers[method as keyof Domain['handlers']] as unknown as MethodHandler
  }

  #dataChanged(kinds: DataKind[]): void {
    this.#broadcast('data.changed', { kinds })
    if (kinds.some(kind => kind === 'sessions' || kind === 'tasks' || kind === 'projects' || kind === 'all')) this.#scheduleTray()
  }

  /** 会话需要核对（9.7）：通知主窗口打开核对对话框并把主窗口叫出来。 */
  #reconcileNeeded(info: ReconcileInfo): void {
    this.#logger.info('session.reconcile-needed', { reason: info.reason })
    this.#sendTo('main', 'reconcile.needed', info)
    this.#whenBooted(() => {
      runTask(this.#logger, 'show-reconcile', () => this.#showMain(null))
    })
    this.#scheduleTray()
  }

  /** 每 30 秒：会话心跳（先比对间隔再刷新，9.7）、发现文件是否还在、菜单栏（计时显示）。 */
  #tick(): void {
    const services = this.#services()
    if (services !== null) {
      try {
        // 没有未结束的会话时不必开写事务（心跳只对运行或暂停中的会话有意义）。
        const info = services.sessions.current() === null ? null : services.sessions.heartbeat(this.#now())
        if (info !== null) this.#reconcileNeeded(info)
      } catch (error) {
        this.#logger.warn('session.heartbeat-failed', { error: errorCode(error) })
      }
    }
    // 发现文件写不出来时心跳会一直重试；写成了就不再算「需要注意」（反之被删掉了也要提示）。
    if (this.#publisher !== null) this.#discoveryProblem = !existsSync(this.#paths.discoveryFile)
    this.#scheduleTray()
  }

  #checkUpdate(): void {
    let available = false
    try {
      available = isUpdateAvailable(this.#paths.appRoot, { dir: this.#app.dir, version: this.#app.version, build: this.#app.build })
    } catch (error) {
      this.#logger.warn('update.check-failed', { error: errorCode(error) })
    }
    if (available === this.#updateAvailable) return
    this.#updateAvailable = available
    this.#logger.info('update.available', { available })
    this.#pushStatus()
  }

  /** 开机自启登记的命令：当前的 Electron 可执行文件 + 引导目录（5.6，任何时候都拿到最新的就绪副本）。 */
  #autostartTarget(): AutostartTarget {
    // 要不要 --no-sandbox 只有启动方（Host、启动入口）判断过：小程序自己没法重判，沿用自己 argv 里带的（只在 Linux 上有意义）。
    const noSandbox = this.#platform.platform === 'linux' && this.#platform.argv.includes('--no-sandbox')
    return { electron: this.#platform.execPath, bootDir: this.#paths.bootDir, home: this.#paths.home, noSandbox }
  }

  /** 是否已经开始退出收尾。写成方法：await 前后各查一次时，类型收窄会把第二次当成多余的判断。 */
  #finalizing(): boolean {
    return this.#quit.finalizing
  }

  #locale(): Locale {
    return this.#appearance().locale
  }

  #appearance(): ResolvedAppearance {
    return resolveAppearance(this.#prefs.get(), this.#hub.activeHostState()?.appearance ?? null, systemSource(this.#platform))
  }

  /** 状态变了就推给界面（app.status）和 Host（app.state），外观变了换窗口底色和菜单的语言。 */
  #pushStatus(): void {
    const status = this.status()
    this.#hub.updateAppState({ shortcuts: status.shortcuts, updateAvailable: status.updateAvailable })
    const appearance = status.appearance
    const previous = this.#lastAppearance
    if (previous === null || previous.theme !== appearance.theme || previous.locale !== appearance.locale) {
      this.#lastAppearance = { ...appearance }
      if (previous !== null && previous.theme !== appearance.theme) {
        this.#main?.setBackgroundColor(WINDOW_BACKGROUND[appearance.theme])
        this.#main?.setTitleBarOverlay(WINDOW_BACKGROUND[appearance.theme], TITLE_BAR_SYMBOL[appearance.theme])
        this.#captureWindow?.setBackgroundColor(CAPTURE_BACKGROUND[appearance.theme])
      }
      if (previous !== null && previous.locale !== appearance.locale) {
        this.#installMenu()
        this.#shortcuts.refreshLocale()
      }
    }
    const json = JSON.stringify(status)
    if (json !== this.#lastStatus) {
      this.#lastStatus = json
      if (this.#booted) this.#broadcast('app.status', status)
    }
    this.#scheduleTray()
  }

  #notifyPrefs(extensions: readonly CompanionExtension[]): void {
    const prefs = this.#prefs.get()
    for (const extension of extensions) {
      try {
        extension.prefsChanged?.(prefs)
      } catch (error) {
        this.#logger.warn('extension.prefs-changed-failed', { error: errorCode(error) })
      }
    }
  }

  /** 退出收尾：让扩展先关掉自己的监听，再关 socket 服务。扩展出错不拦退出。 */
  async #stopExtensions(): Promise<void> {
    for (const extension of this.#extensions) {
      try {
        await extension.stopping?.()
      } catch (error) {
        this.#logger.warn('extension.stopping-failed', { error: errorCode(error) })
      }
    }
  }

  #updatePrefs(patch: unknown): AppResult<'prefs.update'> {
    const before = this.#prefs.get()
    const result = this.#prefs.update(patch)
    if (!result.ok) {
      const code = result.error.code === 'daybook/shortcut/invalid' ? 'daybook/shortcut/invalid' : 'daybook/invalid-params'
      throw new DaybookError(code, result.error.detail)
    }
    const { changed } = result.update
    let { saved } = result.update
    if (!saved) this.#logger.warn('prefs.not-saved')
    // 放在开机自启之前：自启登记失败会抛错，同一次修改里的 mcp 已经存进偏好，监听要跟上
    if (changed.includes('mcp') || changed.includes('agent')) this.#notifyPrefs(this.#extensions)
    // 带了 shortcuts 字段就调 apply，即使值没变：启动时被占用、没登记上的组合没有别的重试入口，用户在设置里把同一个
    // 组合再提交一次就该再试（ShortcutManager.apply 对已生效、没变化的命令自己会跳过）。
    const patchHasShortcuts = typeof patch === 'object' && patch !== null && Object.hasOwn(patch, 'shortcuts')
    if (changed.includes('shortcuts') || patchHasShortcuts) {
      this.#shortcuts.apply(this.#prefs.get().shortcuts)
      saved = this.#keepWorkingShortcuts() ?? saved
    }
    if (changed.includes('autostart')) {
      const enabled = this.#prefs.get().autostart
      const applied = this.#platform.applyAutostart(enabled, this.#autostartTarget())
      if (!applied.ok) {
        // 登记失败：开关退回原值，设置页显示原因（autostart.failed）。同一次修改里的其他字段照常生效。
        this.#prefs.update({ autostart: before.autostart })
        this.#logger.warn('autostart.failed', { code: applied.error.code })
        this.#pushStatus()
        throw new DaybookError('daybook/autostart/failed', applied.error.detail)
      }
      this.#logger.info('autostart.changed', { enabled })
    }
    this.#pushStatus()
    return { prefs: this.#prefs.get(), shortcuts: this.#shortcuts.statuses(), saved }
  }

  /**
   * 新组合没登记上、退回了旧组合（9.2、S-02）：偏好里写回仍在生效的旧组合。不写回的话偏好里留着登记不上的新组合，
   * 重启后没有旧组合可退，原来能用的快捷键就丢了。状态里仍带着新组合失败的原因（error.detail 是新组合），设置页和菜单栏据此说明，
   * 直到下一次修改快捷键或重启。
   */
  #keepWorkingShortcuts(): boolean | undefined {
    const fallbacks = this.#shortcuts.fallbacks()
    if (fallbacks.length === 0) return undefined
    const shortcuts = { ...this.#prefs.get().shortcuts }
    for (const { command, accelerator } of fallbacks) shortcuts[command] = accelerator
    const result = this.#prefs.update({ shortcuts })
    if (!result.ok) {
      this.#logger.warn('shortcut.fallback-not-saved', { code: result.error.code })
      return false
    }
    if (!result.update.saved) this.#logger.warn('prefs.not-saved')
    this.#logger.info('shortcut.fallback-kept', { commands: fallbacks.map(item => item.command).join('+') })
    return result.update.saved
  }

  /**
   * 全量清除时勾了「同时重置小程序偏好」（11.3 第 3 步）：偏好换成默认值（连同选定的发送目标、选的模型）并立即写盘，注销开机自启，
   * 按默认组合重新登记全局快捷键，推送状态（外观、语言、快捷键跟着变）。注销失败只记日志，不让清除整个报错：
   * 偏好里已经是「关」，系统里的登记项要等用户在设置页再开、再关一次才会去掉。
   */
  #resetPrefs(): void {
    if (!this.#prefs.reset()) this.#logger.warn('prefs.not-saved')
    const applied = this.#platform.applyAutostart(false, this.#autostartTarget())
    if (!applied.ok) this.#logger.warn('autostart.disable-failed', { code: applied.error.code })
    this.#shortcuts.apply(this.#prefs.get().shortcuts)
    // 默认组合被别的应用占着、退回了原来的组合时，和设置页改快捷键一样把仍在生效的组合写回偏好（9.2）。
    this.#keepWorkingShortcuts()
    this.#notifyPrefs(this.#extensions)
    this.#logger.info('prefs.reset', { autostart: applied.ok })
    // 不告诉 hub 的话，它记着的还是重置之前的状态：用户再选回同一个模型时它以为没变，界面收不到
    this.#hub.modelPicksChanged()
    this.#pushStatus()
  }

  /** 「打开 dsh」（A-07）：选定的 Host 回地址或把页面切过去；离线时给出说明。 */
  async #openDsh(target: 'app' | 'plugin-page'): Promise<OpenDshResult> {
    const hosts = this.#hub.status().hosts
    if (hosts.length === 0) return { opened: false, navigated: false, message: 'daybook/host/offline' }
    let result: { open: string | null; navigated: boolean }
    try {
      result = await this.#hub.openDsh({ target })
    } catch (error) {
      // 选定的 Host 不在线、别的在线：打开 dsh 不发送任何材料（不涉及审查 SEC-09 的发送目标），交给在线的那个。
      const fallback = hosts[0]
      if (!(error instanceof DaybookError) || error.code !== 'daybook/host/target-offline' || fallback === undefined) throw error
      result = await this.#hub.openDsh({ target }, { profile: fallback.profile })
    }
    if (result.open === null && !result.navigated) throw new DaybookError('daybook/host/unavailable')
    if (result.open !== null) await this.#openDshUrl(result.open)
    this.#logger.info('dsh.opened', { navigated: result.navigated, external: result.open !== null })
    return { opened: true, navigated: result.navigated }
  }

  /** Host 给的地址只在白名单里才交给系统打开（13）；地址可能带口令，不进日志。 */
  async #openDshUrl(url: string): Promise<void> {
    if (!isAllowedDshUrl(url)) {
      this.#logger.warn('dsh.open-rejected')
      throw new DaybookError('daybook/host/unavailable', 'unexpected address')
    }
    await this.#platform.openExternal(url)
  }

  #dataInfo(): DataInfo {
    const paths = this.#paths
    return {
      dataDir: paths.home,
      dbPath: paths.dbFile,
      launcherPath: existsSync(paths.launcherPath) ? paths.launcherPath : null,
      backupsDir: paths.backupsDir,
      backupCount: this.#backupCount(),
      logsDir: paths.logsDir,
    }
  }

  /**
   * 全量清除（11.3 第 2 步）：主进程里的小窗草稿换成空的（不落盘，草稿文件由清除流程删掉），再重新加载小窗的界面。
   * 坑：小窗界面自己也留着输入区的文字，呼出时重新读状态也不会清掉它（以界面里的输入为准，见 renderer/capture/controller.ts
   * 的 refresh）。不重新加载的话，清除之后再呼出小窗，旧正文还在输入框里，下一次输入又会带着新键把它写回草稿文件。
   */
  #resetCaptureDraft(): void {
    this.#capture.reset()
    const window = this.#captureWindow
    if (window === null || window.isDestroyed() || this.#finalizing()) return
    this.#reload(window)
  }

  /**
   * 导出、恢复选文件的对话框挂在主窗口上（它可见时，用户正是在设置页点的按钮）。主窗口隐藏时不带父窗口，
   * 先把本应用带到前台，免得对话框落在别的应用后面（同退出时的询问）。
   */
  #dialogParent(): WindowHandle | null {
    const main = this.#main
    if (main !== null && !main.isDestroyed() && main.isVisible()) return main
    this.#platform.appFocusSteal()
    return null
  }

  /** backups/ 下的文件数（全量清除的确认框列出会一并删除多少份恢复前的自动备份，11.3）。目录还没有时为 0。 */
  #backupCount(): number {
    try {
      return readdirSync(this.#paths.backupsDir, { withFileTypes: true }).filter(entry => entry.isFile()).length
    } catch {
      return 0
    }
  }

  /** 设置页「数据」：只打开这几个已知的目录（shell.openPath 不接受界面传来的任意路径）。启动入口只在访达里显示，不运行它。 */
  async #openFolder(which: 'data' | 'launcher' | 'backups'): Promise<void> {
    const paths = this.#paths
    if (which === 'launcher' && existsSync(paths.launcherPath)) {
      this.#platform.showItemInFolder(paths.launcherPath)
      return
    }
    let dir = paths.home
    if (which === 'backups') {
      ensureSecureDir(paths.backupsDir)
      dir = paths.backupsDir
    }
    const problem = await this.#platform.openPath(dir)
    if (problem !== '') throw new DaybookError('daybook/not-found', 'folder')
  }

  // ───────────────────────────── 协作规则 ─────────────────────────────

  /** 换规则文件夹（rules.pick）。新文件夹里没有入口文件时问一次要不要放初始版本，不强放。 */
  async #pickRulesFolder(): Promise<RulesInfo> {
    const locale = this.#locale()
    const chosen = await this.#platform.showOpenDialog({ title: tMain(locale, 'rules.pick.title'), filters: [], directory: true }, this.#dialogParent())
    if (chosen === null) return this.#rules.info()
    if (this.#rules.isDefaultDir(chosen)) {
      this.#setRulesDir(null)
      return this.#rules.info()
    }
    if (!this.#rules.hasEntry(chosen)) {
      const answer = await this.#platform.showMessageBox({
        title: tMain(locale, 'rules.noEntry.message'),
        message: tMain(locale, 'rules.noEntry.message'),
        detail: tMain(locale, 'rules.noEntry.detail'),
        buttons: [tMain(locale, 'rules.noEntry.add'), tMain(locale, 'rules.noEntry.keep'), tMain(locale, 'rules.noEntry.cancel')],
        defaultId: 0,
        cancelId: 2,
      }, this.#dialogParent())
      if (answer === 2) return this.#rules.info()
      if (answer === 0) this.#rules.fill(chosen)
    }
    this.#setRulesDir(chosen)
    return this.#rules.info()
  }

  #setRulesDir(dir: string | null): void {
    if (!this.#prefs.setRulesDir(dir)) this.#logger.warn('prefs.not-saved')
    this.#notifyPrefs(this.#extensions)
    this.#dataChanged(['rules'])
  }

  async #openRules(): Promise<void> {
    const problem = await this.#platform.openPath(this.#rules.folder())
    if (problem !== '') throw new DaybookError('daybook/rules/unavailable')
  }

  // ───────────────────────────── 菜单栏图标 ─────────────────────────────

  #traySession(): TraySession | null {
    const services = this.#services()
    if (services === null) return null
    try {
      const current = services.sessions.current()
      if (current === null || current.session.status === 'ended') return null
      return {
        taskTitle: sessionName(this.#locale(), current.taskTitle, current.session.focusTitle),
        status: current.session.status,
        durationMs: sessionDurationMs(current.session.intervals, this.#now()),
        pending: current.session.reconcilePending,
      }
    } catch (error) {
      this.#logger.warn('tray.session-failed', { error: errorCode(error) })
      return null
    }
  }

  /** 菜单在状态变化时整份重建；合并到下一轮事件循环再做，一次操作连着触发好几次时只建一次。 */
  #scheduleTray(): void {
    if (this.#tray === null || this.#trayTimer !== null || this.#finalizing()) return
    this.#trayTimer = setTimeout(() => {
      this.#trayTimer = null
      this.#updateTray()
    }, 0)
  }

  #updateTray(): void {
    const tray = this.#tray
    if (tray === null || this.#finalizing()) return
    try {
      const hub = this.#hub.status()
      tray.update(buildTrayModel({
        locale: this.#locale(),
        platform: this.#platform.platform,
        shortcuts: this.#shortcuts.statuses(),
        accelerators: { capture: this.#shortcuts.activeAccelerator('capture'), main: this.#shortcuts.activeAccelerator('main') },
        session: this.#traySession(),
        connection: hub.connection,
        connectionError: hub.connectionError,
        updateAvailable: this.#updateAvailable,
        pendingProposals: this.#pendingProposals(),
        dataError: this.#dataError,
        permissionsProblem: this.#permissionsProblem,
        discoveryProblem: this.#discoveryProblem,
        rendererProblem: this.#windows.main.health.broken || this.#windows.capture.health.broken,
      }))
    } catch (error) {
      this.#logger.warn('tray.update-failed', { error: errorCode(error) })
    }
  }

  /** 菜单项的点击（Electron 的 click 回调里同步调用）。任何一项抛出的异常都在这里接住，不让它变成未捕获异常。 */
  #trayAction(action: TrayAction): void {
    this.#logger.info('tray.action', { action })
    try {
      this.#runTrayAction(action)
    } catch (error) {
      this.#logger.warn('tray.action-failed', { action, error: errorCode(error) })
    }
  }

  #runTrayAction(action: TrayAction): void {
    switch (action) {
      case 'capture':
        this.#showCapture('tray')
        return
      case 'open-main':
        runTask(this.#logger, 'tray-main', () => this.#showMain(null))
        return
      case 'session-pause':
      case 'session-resume':
      case 'session-end':
        this.#sessionAction(action)
        return
      case 'session-reconcile':
        this.#openReconcile()
        return
      case 'proposals':
        runTask(this.#logger, 'tray-proposals', () => this.#showMain({ name: 'proposals' }))
        return
      case 'open-dsh':
        runTask(this.#logger, 'tray-open-dsh', async () => {
          try {
            const result = await this.#openDsh('app')
            // dsh 没有运行（A-07）：叫出主窗口说明怎样启动。
            if (!result.opened) this.#notice({ kind: 'dsh-offline' })
          } catch (error) {
            const info = errorInfoOf(error)
            this.#logger.warn('tray.dsh-open-failed', { code: info.code })
            this.#notice({ kind: 'error', error: info })
          }
        })
        return
      case 'settings':
        runTask(this.#logger, 'tray-settings', () => this.#showMain({ name: 'settings' }))
        return
      case 'restart':
        runTask(this.#logger, 'tray-restart', () => this.requestQuit({ kind: 'restart' }))
        return
      case 'quit':
        runTask(this.#logger, 'tray-quit', () => this.requestQuit({ kind: 'user' }))
        return
    }
  }

  /**
   * 菜单栏的暂停 / 继续 / 结束：和界面同一套领域服务。会话待核对时领域服务报错并通知打开核对对话框；
   * 别的失败叫出主窗口说明原因（N-02「写入失败都在界面上说明」）。从菜单栏结束、设置里开着「结束后提示记一条」时，
   * 主窗口打开和在里面结束时一样的输入框（R-01、流程 4.3）。
   */
  #sessionAction(action: 'session-pause' | 'session-resume' | 'session-end'): void {
    const services = this.#services()
    if (services === null) return
    let ended: string | null = null
    try {
      const current = services.sessions.current()
      if (current === null) return
      const id = current.session.id
      if (action === 'session-pause') {
        services.sessions.pause({ id })
      } else if (action === 'session-resume') {
        services.sessions.resume({ id })
      } else {
        services.sessions.end({ id })
        ended = id
      }
    } catch (error) {
      const info = errorInfoOf(error)
      this.#logger.warn('tray.session-action-failed', { action, code: info.code })
      if (info.code !== 'daybook/session/reconcile-pending') this.#notice({ kind: 'error', error: info })
    }
    this.#scheduleTray()
    if (ended !== null && this.#prefs.get().promptEntryAfterSession) this.#notice({ kind: 'session-ended', sessionId: ended })
  }

  /** 菜单栏操作的结果在主窗口里说明：叫出主窗口再送过去（界面还没就绪时事件先排着，就绪后送到）。 */
  #notice(notice: AppEvents['ui.notice']): void {
    runTask(this.#logger, 'tray-notice', async () => {
      await this.#showMain(null)
      this.#sendTo('main', 'ui.notice', notice)
    })
  }

  /**
   * 菜单栏的「需要核对」：通知主窗口打开核对对话框并把它叫出来。这里在菜单点击的回调里同步执行，读库出错（I/O、文件损坏）
   * 不能往外抛：没人接的异常会走到 index.ts 的 uncaughtException，常驻的小程序就此退出。读不到时照样打开主窗口。
   */
  #openReconcile(): void {
    try {
      const info = this.#services()?.sessions.pendingReconcile() ?? null
      if (info !== null) this.#sendTo('main', 'reconcile.needed', info)
    } catch (error) {
      this.#logger.warn('tray.reconcile-failed', { error: errorCode(error) })
    }
    runTask(this.#logger, 'tray-reconcile', () => this.#showMain(null))
  }

  // ───────────────────────────── 退出 ─────────────────────────────

  #beforeQuit(prevent: () => void): void {
    if (this.#finalizing()) {
      // 收尾进行中（写草稿、补存、关 socket 服务、关库……）再来一次退出（Dock「退出」、注销又发来 quit）一律拦下，
      // 等原流程走完。放行的话 Electron 会接着关窗、退出，后面的收尾（停发现文件、关库、重启、删运行时）全被跳过，
      // 发现文件和口令留在磁盘上。收尾最后用 app.exit，不会触发 before-quit；每一步都有超时，不会一直挡住注销。
      // 只有收尾已经结束（done）才放行。
      if (this.#quit.state !== 'done') prevent()
      return
    }
    // 其余 before-quit 一律先拦下（5.7，审查 API I-3）：系统关机或注销走关机流程，别的（⌘Q、Dock 右键「退出」）走用户退出流程。
    prevent()
    runTask(this.#logger, 'before-quit', () => this.requestQuit({ kind: this.#shutdownSeen ? 'shutdown' : 'user' }))
  }

  /** 系统关机或注销（powerMonitor 的 shutdown、Windows 窗口的 session-end）：不弹询问，会话置为待核对。 */
  #systemShutdown(source: string): void {
    if (this.#shutdownSeen) return
    this.#shutdownSeen = true
    this.#logger.info('companion.system-shutdown', { source })
    runTask(this.#logger, 'shutdown-quit', () => this.requestQuit({ kind: 'shutdown' }))
  }

  #openSession(): OpenSessionInfo | null {
    const current = this.#services()?.sessions.current() ?? null
    if (current === null || current.session.status === 'ended') return null
    return {
      id: current.session.id,
      taskTitle: sessionName(this.#locale(), current.taskTitle, current.session.focusTitle),
      pending: current.session.reconcilePending,
    }
  }

  async #askAboutSession(session: OpenSessionInfo): Promise<SessionChoice> {
    const locale = this.#locale()
    const main = this.#main
    const parent = main !== null && main.isVisible() ? main : null
    // 没有 Dock 图标时（主窗口隐藏）对话框可能落在别的应用后面：先把本应用带到前台。
    this.#platform.appFocusSteal()
    const index = await this.#platform.showMessageBox({
      title: tMain(locale, 'quit.title'),
      message: tMain(locale, 'quit.message', { task: session.taskTitle }),
      detail: tMain(locale, 'quit.detail'),
      buttons: [tMain(locale, 'quit.endSession'), tMain(locale, 'quit.keepSession'), tMain(locale, 'quit.cancel')],
      defaultId: 1,
      cancelId: 2,
    }, parent)
    if (index === 0) return 'end'
    if (index === 1) return 'keep'
    return 'cancel'
  }

  async #flushCaptureDraft(): Promise<void> {
    const window = this.#captureWindow
    if (window === null || window.isDestroyed() || !this.#windows.capture.ready) return
    const { promise, resolve } = Promise.withResolvers<boolean>()
    this.#captureDraftFlushed = () => {
      resolve(true)
    }
    try {
      // 已进入收尾，普通事件已经停止。这里只向已就绪的小窗发一次请求。
      window.send('capture.flushDraft', {})
      if (!(await withTimeout(promise, this.#timings.captureFlushMs, false))) this.#logger.warn('capture.quit-flush-timeout')
    } finally {
      this.#captureDraftFlushed = null
    }
  }

  /**
   * 请主窗口补存还没写进去的编辑（审查 #8）。自动保存停止输入 800ms 才发、失焦时补存，退出不会让编辑框失焦，
   * 收尾开始后 #sendTo 不再推事件、普通请求一律拒绝：不单独问一次，最后一段字就静默丢了（红线 1）。做法和小窗的草稿冲刷一样。
   */
  async #flushMainEdits(): Promise<void> {
    const window = this.#main
    if (window === null || window.isDestroyed() || !this.#windows.main.ready) return
    const { promise, resolve } = Promise.withResolvers<boolean>()
    this.#mainEditsFlushed = () => {
      resolve(true)
    }
    try {
      window.send('ui.flushEdits', {})
      if (!(await withTimeout(promise, this.#timings.mainFlushMs, false))) this.#logger.warn('main.quit-flush-timeout')
    } finally {
      this.#mainEditsFlushed = null
    }
  }

  #quitSteps(): QuitSteps {
    return {
      openSession: () => this.#openSession(),
      askAboutSession: session => this.#askAboutSession(session),
      endSession: (id) => {
        this.#services()?.sessions.end({ id })
      },
      keepSession: () => {
        this.#services()?.sessions.markPendingOnQuit(this.#now())
      },
      teardown: () => {
        this.#teardown()
      },
      flushDraft: async () => {
        // 两个窗口同时冲刷，各自有超时；一边出错不影响另一边等完。
        const results = await Promise.allSettled([this.#flushCaptureDraft(), this.#flushMainEdits()])
        for (const result of results) {
          if (result.status === 'rejected') this.#logger.warn('quit.step-failed', { step: 'flush-draft', error: errorCode(result.reason) })
        }
      },
      saveState: () => {
        const main = this.#main
        if (main !== null && !main.isDestroyed() && main.isVisible()) this.#prefs.setMainWindow(main.getNormalBounds())
        this.#prefs.flushSync()
      },
      markRuntimeDelete: () => {
        markRuntimeDelete(this.#paths.runtimeDir, this.#paths.runtimeDeleteMarker)
      },
      hostCount: () => this.#hub.status().hosts.length,
      bye: (reason) => {
        this.#hub.broadcastBye(reason)
      },
      closeServer: async () => {
        await this.#stopExtensions()
        await (this.#server?.close(this.#timings.serverCloseGraceMs) ?? Promise.resolve())
      },
      stopDiscovery: () => {
        this.#publisher?.stop()
      },
      closeDatabase: () => {
        this.#closeDatabase()
      },
      deleteRuntimeNow: () => {
        // Windows 上删不了正在运行的 Electron 的文件，只留下标记，Host 下次启动时处理（5.2）。
        if (this.#platform.platform === 'win32') return
        const result = deleteRuntimeNow(this.#paths.runtimeDir, this.#paths.runtimeDeleteMarker)
        this.#logger.info('runtime.deleted', { removed: result.removed.length, failed: result.failed.length })
      },
      updateAvailable: () => this.#updateAvailable,
      relaunch: () => {
        // 冒烟模式不重启自己：测试在 app.quit 之后就删掉临时数据目录，重启出来的实例会在已删掉的目录上一直运行下去。
        if (this.#args.mode === 'smoke') {
          this.#logger.info('smoke.no-relaunch')
          return
        }
        this.#platform.relaunch(relaunchArgs(this.#platform.argv))
      },
      exit: (code) => {
        this.#platform.exit(code)
      },
    }
  }

  /** 收尾第一步：停掉计时器、全局快捷键、菜单栏图标，之后不再有新的写入（quit.ts）。 */
  #teardown(): void {
    for (const timer of [this.#heartbeatTimer, this.#updateTimer]) {
      if (timer !== null) clearInterval(timer)
    }
    for (const timer of [this.#trayTimer, this.#smokeTimer, this.#smokeIdleTimer]) {
      if (timer !== null) clearTimeout(timer)
    }
    this.#heartbeatTimer = null
    this.#updateTimer = null
    this.#trayTimer = null
    this.#smokeTimer = null
    this.#smokeIdleTimer = null
    for (const resolve of this.#focusWaiters.splice(0)) resolve()
    this.#shortcuts.dispose()
    try {
      this.#platform.shortcuts.unregisterAll()
    } catch (error) {
      this.#logger.warn('shortcut.unregister-all-failed', { error: errorCode(error) })
    }
    this.#captureCtl?.dispose()
    this.#mainWorkspace?.dispose()
    this.#dock?.dispose()
    this.#windows.main.health.dispose()
    this.#windows.capture.health.dispose()
    const tray = this.#tray
    this.#tray = null
    tray?.destroy()
  }

  // ───────────────────────────── 冒烟模式 ─────────────────────────────

  /**
   * 认证完成、两个界面都就绪（界面自己经桥调用过方法，不是 did-finish-load）之后发一次 smoke.report（第 6 节、testing-plan 第 4 节）；
   * 界面一直不就绪时到点照实报告，冒烟测试据 rendererReady 判失败。
   */
  #maybeSmoke(): void {
    if (this.#args.mode !== 'smoke' || this.#smokeStarted || !this.#booted) return
    if (this.#hub.status().hosts.length === 0) return
    if (this.#windows.main.ready && this.#windows.capture.ready) {
      this.#runSmoke()
      return
    }
    if (this.#smokeTimer !== null) return
    this.#smokeTimer = setTimeout(() => {
      this.#smokeTimer = null
      this.#runSmoke()
    }, this.#timings.smokeReportMs)
    this.#smokeTimer.unref()
  }

  /**
   * 冒烟模式的看门狗：没有已认证的 Host 时开始计时，超过 smokeIdleMs 还没有就退出。冒烟测试启动后几秒内就会连上；
   * 测试进程中途死掉（来不及结束小程序）时，小程序不会一直留在菜单栏里。
   */
  #smokeWatchdog(): void {
    if (this.#args.mode !== 'smoke') return
    const idle = this.#hub.status().hosts.length === 0
    if (!idle) {
      if (this.#smokeIdleTimer !== null) clearTimeout(this.#smokeIdleTimer)
      this.#smokeIdleTimer = null
      return
    }
    if (this.#smokeIdleTimer !== null) return
    this.#smokeIdleTimer = setTimeout(() => {
      this.#smokeIdleTimer = null
      if (this.#hub.status().hosts.length > 0) return
      this.#logger.warn('smoke.idle-exit')
      runTask(this.#logger, 'smoke-idle-quit', () => this.requestQuit({ kind: 'shutdown' }))
    }, this.#timings.smokeIdleMs)
    this.#smokeIdleTimer.unref()
  }

  #runSmoke(): void {
    if (this.#smokeStarted || this.#finalizing()) return
    this.#smokeStarted = true
    if (this.#smokeTimer !== null) clearTimeout(this.#smokeTimer)
    this.#smokeTimer = null
    runTask(this.#logger, 'smoke', async () => {
      const { ms: captureShowMs, issue: captureFocusIssue } = await this.#measureCaptureShow()
      if (this.#finalizing()) return
      const report: SmokeReport = {
        dbVersion: this.#dbVersion,
        sqliteSelfCheck: sqliteSelfCheck(),
        windows: { main: this.#main !== null, capture: this.#captureWindow !== null },
        rendererReady: { main: this.#windows.main.ready, capture: this.#windows.capture.ready },
        tray: this.#tray !== null,
        captureShowMs,
        captureFocusIssue,
      }
      this.#hub.broadcast('smoke.report', report)
      this.#logger.info('smoke.reported', {
        dbVersion: report.dbVersion,
        sqlite: report.sqliteSelfCheck,
        tray: report.tray,
        captureShowMs: report.captureShowMs,
        captureFocusIssue: report.captureFocusIssue,
      })
    })
  }

  /** 等小窗输入框拿到焦点（预加载脚本报告）；超时返回 false。 */
  #waitCaptureFocus(ms: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        resolve(true)
      }
      const timer = setTimeout(() => {
        this.#focusWaiters = this.#focusWaiters.filter(waiter => waiter !== done)
        resolve(false)
      }, ms)
      this.#focusWaiters.push(done)
    })
  }

  /**
   * 显示请求到输入框获得焦点的耗时，量几次取中位数（testing-plan 第 6 节）。量不到时 ms 为 null，issue 说明原因：
   * 窗口已经拿到系统焦点但界面没报告（界面的问题），还是系统没把焦点给窗口（macOS 的限制，只能手工验收）。
   */
  async #measureCaptureShow(): Promise<{ ms: number | null; issue: 'ui-no-report' | 'os-no-focus' | null }> {
    const controller = this.#captureCtl
    if (controller === null || !this.#windows.capture.ready) return { ms: null, issue: null }
    const samples: number[] = []
    let issue: 'ui-no-report' | 'os-no-focus' | null = null
    for (let round = 0; round < this.#timings.smokeRounds; round++) {
      if (controller.visible) controller.hide('smoke')
      // 等上一次的隐藏和晚到的焦点报告过去，免得算进这一次。
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 100)
      })
      this.#focusWaiters = []
      const focused = this.#waitCaptureFocus(this.#timings.smokeFocusMs)
      const started = this.#platform.monotonic()
      this.#showCapture('smoke')
      if (!(await focused)) {
        // 超时没等到报告：窗口在系统层面有焦点就是界面没报告，没有就是系统没给
        issue = controller.focused ? 'ui-no-report' : 'os-no-focus'
        break
      }
      samples.push(this.#platform.monotonic() - started)
    }
    if (controller.visible) controller.hide('smoke')
    const ms = median(samples)
    return { ms, issue: ms === null ? issue : null }
  }
}
