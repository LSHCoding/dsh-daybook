// 常驻小程序在 Host 一侧的服务（design-spec 4.2「生命周期」、5.1–5.8；D5–D10、D25）：
// 运行时、安装副本与引导目录、启动入口、启动锁、socket 客户端，以及 5.5 的连接状态机。Host 核心只通过这里的 createCompanion()
// 拿到 AppLink（工具、教练、模型生成、页面路由都经它和小程序说话）、配置页要显示的状态和几个操作。
//
// 状态：waiting-runtime → connecting → starting → connected；异常 reconnecting，超出预算 failed；用户从菜单栏退出后
// stopped-by-user；删除运行时后 paused。规则（5.5）：
// - 连接优先：加载后先读发现文件试连，完成双向认证即 connected。认证失败（-32011 或证明不对）重读一次口令再试，仍失败就停在
//   failed（「小程序身份校验失败」），不进入卡死接管；
// - 需要启动时：运行时、安装副本、引导目录就绪后取启动锁（持有者已不在或 30 秒没刷新才接管），再试连一次（别的 Host 可能刚启动），
//   仍连不上就按 5.4 看发现文件（卡死接管），然后分离启动引导目录，最多等 20 秒发现文件出现并握手；
// - 断线：bye user-quit / shutdown → stopped-by-user，不自动启动；restart / update → 每秒试连一次，15 秒内没回来才自己启动
//   （启动的仍是引导目录）；runtime-delete → 等小程序 pid 退出后删除运行时，进入 paused；没有 bye → 意外退出，退避 0.5、1、2 秒
//   重启，60 秒内第 3 次失败后 failed（配置页可以手动重启）；
// - 卡死判定说小程序还活着（报告忙，或 pid 在、心跳不到 60 秒）、而且确实试过它的端点时，不启动第二个，也不计入重启预算，
//   隔一会儿再试，直到连上或心跳旧到可以接管（StillAlive）。口令读不到、socket 不在或不是自己的，再试也连不上，计入预算；
// - stopped-by-user、failed 期间只看发现文件：用户从启动入口、开机自启重新打开了小程序，或小程序自己重启更新了，就连上它
//   （只连进入这个状态之后启动的实例），从不自己启动（#watchTick）；
// - 加载时不论试连的结果如何都装好本插件版本的副本和引导目录（5.3），协议升级后旧版小程序据此提示「有新版本」（5.8）；
// - 配置页删除运行时：小程序连着就请它退出；正在启动（进程起来了、还没连上）就在同样的 5 秒里等它连上再请它退出，或等它退出；
// - 握手后和变化时推送 host.state；插件卸载时发 host.bye 再断开，**从不结束小程序**（A-01）。
// 所有后台任务都经 background() 并带 AbortSignal，插件卸载时一起中止；口令、nonce、证明不写日志（第 14 节）。
//
// 重启预算（窗口内的失败时刻、按失败次数取退避）、每一轮可被后来者取代（这里用每轮一个 AbortController 代替代号）的做法改编自
// dsh-promptx 的 src/companion/supervisor.ts（同一维护者，MIT），它又参照 Azetus/dsh-quorfloat（MIT，Copyright (c) 2026 Azetus）。
// 与它不同：daybook 的小程序是分离启动的常驻进程，不是 Host 的子进程，Host 只经 socket 和发现文件看它的死活，从不结束它
// （卡死接管除外，见 discovery.ts）。

import { basename } from 'node:path'

import { background, silentLogger, type HostLogger } from '../background.ts'
import type { AppConnection, AppLink, AppRequestHandlers } from '../link.ts'
import { prepareDaybookHome, type DaybookPaths, type HomeSetupOptions } from '../paths.ts'
import { DaybookError, isErrorCode, toErrorInfo, type ErrorInfo } from '../shared/errors.ts'
import type { CompanionState, CompanionView, RuntimeSourceSetting, RuntimeStatus } from '../shared/panel.ts'
import {
  PROTOCOL_VERSION,
  type AppState,
  type AppToHostNotifications,
  type HelloParams,
  type HostByeReason,
  type HostState,
  type HostToAppRequests,
  type QuitReason,
} from '../shared/protocol.ts'
import { CLIENT_TIMINGS, ConnectError, connectApp, type ClientTimings, type CloseInfo, type CompanionConnection } from './client.ts'
import { DirLock, type HeldDirLock } from './dir-lock.ts'
import {
  canStartAfter, checkSocketOwner, readDiscovery, readToken, removeLeftovers, resolveStuck, SYSTEM_CLOCK, systemProcessTable,
  type ProcessTable, type StuckClock, type StuckTimings,
} from './discovery.ts'
import { AppInstaller, readAppBuild, resolveAppSource, type AppBuild } from './installer.ts'
import {
  buildLaunchPlan, createLaunchLock, homeArgument, needsNoSandbox, spawnDetached, type LaunchPlan, type OpenTarget, type RunMode,
  type SpawnedApp,
} from './launch.ts'
import { writeLauncherEntry } from './launcher-entries.ts'
import { errorDetail } from './process-utils.ts'
import { RuntimeManager, type RuntimeInstall } from './runtime.ts'

/** 用到的 RuntimeManager 方法（测试时换成假的）。 */
export type RuntimeLike = Pick<RuntimeManager, 'status' | 'onChange' | 'ensure' | 'resume' | 'remove' | 'dispose' | 'refresh'>

/** host.state 的来源：Host 核心提供取值和变化通知（材料预算、外观、模型、在线页面数）。 */
export interface HostStateSource {
  get: () => HostState
  /** 值可能变化时调用 listener（推送前会和上次推送的比较，没变不推）。返回取消订阅的函数。 */
  subscribe?: (listener: () => void) => () => void
}

export interface CompanionTimings extends ClientTimings {
  /** 启动后等发现文件出现并握手的上限。 */
  startWaitMs: number
  /** 等发现文件时的轮询间隔。 */
  discoveryPollMs: number
  /** 意外退出后的退避。 */
  backoffMs: readonly number[]
  /** 小程序还活着（忙，或心跳新鲜）但连不上时，隔多久再试（不计入重启预算）。 */
  stillAliveRetryMs: number
  restartWindowMs: number
  /** 窗口内第这么多次失败后停在 failed。 */
  restartLimit: number
  /** bye restart / update 之后试连的间隔与总时长。 */
  byeRetryIntervalMs: number
  byeRetryWindowMs: number
  /** 配置页删除运行时：请小程序退出后最多等它的 pid 这么久，还在就放弃。 */
  deleteWaitMs: number
  /** 小程序发来 bye runtime-delete 之后最多等它的 pid 退出这么久，再删除。 */
  byeExitWaitMs: number
  exitPollMs: number
  /** 等别的 Host 放开启动锁的上限。 */
  launchLockWaitMs: number
  /** stopped-by-user、failed 期间看一眼发现文件的间隔（用户从别处重新打开了小程序、小程序自己重启更新了时连上它）。 */
  stoppedWatchMs: number
  /** 打开主窗口、对话记录时，小程序没在运行：等它启动并连上的上限。 */
  openWaitMs: number
  /** 卡死接管的时序（discovery.ts）。 */
  stuck: Partial<StuckTimings>
}

/** hello 里 profile 名的上限（和小程序的校验一致）。 */
const MAX_PROFILE_LENGTH = 128

export const COMPANION_TIMINGS: Readonly<CompanionTimings> = {
  ...CLIENT_TIMINGS,
  startWaitMs: 20_000,
  discoveryPollMs: 250,
  backoffMs: [500, 1_000, 2_000],
  stillAliveRetryMs: 2_000,
  restartWindowMs: 60_000,
  restartLimit: 3,
  byeRetryIntervalMs: 1_000,
  byeRetryWindowMs: 15_000,
  deleteWaitMs: 5_000,
  byeExitWaitMs: 30_000,
  exitPollMs: 100,
  launchLockWaitMs: 60_000,
  stoppedWatchMs: 3_000,
  openWaitMs: 60_000,
  stuck: {},
}

export interface CompanionOptions {
  paths: DaybookPaths
  /** 当前 dsh profile 名（hello 的 profile）。 */
  profile: string
  /** 小程序发给 Host 的请求的处理函数（coach.start、gen.start、gen.cancel、dsh.open）。 */
  handlers: AppRequestHandlers
  hostState: HostStateSource
  /** Config 的 runtimeSource（可随时改，每次开始下载时读取）。 */
  getRuntimeSource?: () => RuntimeSourceSetting
  logger?: HostLogger
  /** 插件版本；lib/app/build.json 读不到时用它。 */
  hostVersion?: string
  /** Host 运行在 dsh 桌面版里。默认看 ELECTRON_RUN_AS_NODE。 */
  desktop?: boolean
  /** Host 进程设置了 DSH_DAYBOOK_E2E=1。 */
  e2e?: boolean
  /** 启动小程序时的 --daybook-mode；默认 e2e 时为 e2e。 */
  mode?: RunMode | null
  /** lib/app（安装副本的来源）。 */
  appSource?: string
  platform?: string
  env?: NodeJS.ProcessEnv
  /** Windows 上收紧数据目录权限时替换 icacls 的执行（测试用）。 */
  homeSetup?: Pick<HomeSetupOptions, 'exec'>
  // ── 以下只给测试替换 ──
  runtime?: RuntimeLike
  installer?: Pick<AppInstaller, 'ensure'>
  launch?: (plan: LaunchPlan) => SpawnedApp
  processes?: ProcessTable
  clock?: StuckClock
  timings?: Partial<CompanionTimings>
  /** 启动锁里写的 pid（模拟另一个 Host 进程）。 */
  lockPid?: number
  noSandbox?: (executable: string) => Promise<boolean>
}

/** 配置页显示的小程序状态，带上运行时状态。 */
export interface CompanionStatus extends CompanionView {
  runtime: RuntimeStatus
}

export interface Companion {
  /** 和小程序的连接（tools/、coach/、llm/、web/ 只经它和小程序说话）。 */
  readonly link: AppLink
  status: () => CompanionStatus
  onChange: (listener: (status: CompanionStatus) => void) => () => void
  /** 当前的认证连接，带版本比较等字段。 */
  connection: () => CompanionConnection | null
  /** 配置页「启动小程序」：重置失败计数，先试连再启动。 */
  start: () => Promise<void>
  /** 配置页「重启小窗」：连着时请小程序自己重启（app.quit restart），否则启动。 */
  restart: () => Promise<void>
  /** 「打开主窗口」：小程序没在运行时先启动它。 */
  openMain: () => Promise<void>
  /** 会话芯片「查看范围」：打开这条对话记录。 */
  openConversation: (conversationId: string) => Promise<void>
  /**
   * 配置页删除运行时：请小程序退出，5 秒内没退出就放弃（daybook/runtime/app-running，配置页据此说明「已放弃删除」）；
   * 删除后进入 paused；运行时没有真的删掉（在用而留下、被下载锁挡住）时进 stopped-by-user。RuntimeManager.remove() 有目录删不掉时照样抛 daybook/runtime/in-use，那时小程序已经退出。
   */
  deleteRuntime: () => Promise<{ removed: string[]; kept: string[] }>
  /** 配置页「下载」「重试」：解除暂停；没连着时接着启动小程序。 */
  downloadRuntime: () => void
  /** 不依赖 dsh 的启动入口（还没生成时为 null）。 */
  readonly launcherPath: string | null
  /** Windows 上数据目录的权限没能收紧。 */
  readonly permissionWarning: boolean
  /** 插件卸载、dsh 退出：发 host.bye 再断开，不结束小程序。 */
  dispose: (reason?: HostByeReason) => void
}

/** 停在某个状态、不计入重启预算的失败（认证、协议、运行时、安装）。 */
class Settled extends Error {
  readonly state: CompanionState
  readonly info: ErrorInfo | undefined
  readonly outdated: CompanionView['outdated']

  constructor(state: CompanionState, info: ErrorInfo | undefined, outdated: CompanionView['outdated'] = null) {
    super(info?.code ?? state)
    this.name = 'Settled'
    this.state = state
    this.info = info
    this.outdated = outdated
  }
}

/**
 * 小程序还活着、这会儿只是连不上：不判定卡死、不计入重启预算，隔一会儿再试。
 * - busy：它报告正在做长操作（恢复、全量清除、整库备份；审查 SEC-18）。否则主线程被一次长操作占住两分钟，Host 就会在三次失败后
 *   停在 failed，长操作做完了也不再连；
 * - alive：pid 在、心跳还新鲜（不到 60 秒）。卡死接管要等心跳旧于 60 秒、再按单调时钟观察 45 秒（D25），而计入预算的三次失败
 *   （退避 0.5、1 秒，加上每次最多 15 秒的握手）用不了一分钟：那样刚卡住的小程序永远等不到接管，Host 先停在 failed 了。
 *   接着试下去，心跳旧了就走卡死接管（结束它再启动），它自己恢复了就连上。
 */
class StillAlive extends Error {
  readonly reason: 'busy' | 'alive'
  /** 这一轮确认过的运行时：隔一会儿再试的那一轮直接用它，不再重跑安装准备（运行时、安装副本、引导目录、启动入口）。 */
  readonly install: RuntimeInstall

  constructor(reason: 'busy' | 'alive', install: RuntimeInstall) {
    super(reason)
    this.name = 'StillAlive'
    this.reason = reason
    this.install = install
  }
}

/** 一次启动失败（计入重启预算）。 */
class StartFailure extends Error {
  readonly info: ErrorInfo

  constructor(info: ErrorInfo) {
    super(info.code)
    this.name = 'StartFailure'
    this.info = info
  }
}

/**
 * 一轮做什么：boot 加载后、manual 用户操作、recover 意外退出后的重试、bye-restart 小程序说要重启之后——都是先试连，连不上就启动；
 * watch 只试连、从不启动（stopped-by-user、failed 期间发现小程序被重新打开或自己重启了，见 #watchTick）。
 */
type CycleKind = 'boot' | 'manual' | 'recover' | 'bye-restart' | 'watch'

interface Cycle {
  readonly kind: CycleKind
  readonly controller: AbortController
  done: boolean
  /**
   * 这一轮启动小程序时带的 --daybook-open。只有用户要打开主窗口时由 #show 交给发起的（或正在进行的）这一轮，自动的轮次
   * （崩溃恢复、卡死接管、重启更新后的兜底）没有：这一轮连上的是已在运行的小程序、或者没启动成功时，意图随这一轮结束。
   */
  open: OpenTarget | null
  /** StillAlive 之后的那一轮：上一轮刚确认过的运行时（null 表示照常准备）。 */
  readonly install: RuntimeInstall | null
}

/** #startApp 的几轮之间要带过去的结果。 */
interface LaunchProgress {
  /** 已经结束了卡死的旧实例：之后真正启动时配置页说明原因。 */
  endedStuck: boolean
}

/** 这个 Host 启动出来、还没连上的小程序进程（#startApp 记下，连上或它退出后清掉）。 */
interface PendingSpawn {
  readonly child: SpawnedApp
  /** 它用的运行时版本目录：删除运行时、清理旧版本时不能在它底下删。 */
  readonly runtimeDir: string
  exited: boolean
}

/**
 * 试连没连上的原因（#attemptConnect）：
 * - absent：没有在运行的小程序（没有可用的发现文件，或 pid 不在）；
 * - unreachable：试过端点，但连不上、握手超时或握手途中断开；
 * - token：口令文件缺失或格式不对，没法握手；
 * - endpoint：socket 不在、不是 socket 或属主不对，不去连（审查 SEC-01）。detail 是属主核对的结果。
 * token、endpoint 都只在小程序启动时生成，小程序还活着时再试也连不上（见 #startApp）。
 */
interface ConnectMiss {
  kind: 'absent' | 'unreachable' | 'token' | 'endpoint'
  detail?: string
}

type NotificationListener = (params: unknown, connection: AppConnection) => void

/** 创建并开始运行（先试连已在运行的小程序）。 */
export function createCompanion(options: CompanionOptions): Companion {
  const companion = new CompanionService(options)
  companion.begin()
  return companion
}

class CompanionService implements Companion {
  readonly link: AppLink
  readonly #paths: DaybookPaths
  readonly #options: CompanionOptions
  readonly #logger: HostLogger
  readonly #platform: string
  readonly #env: NodeJS.ProcessEnv
  readonly #timings: CompanionTimings
  readonly #clock: StuckClock
  readonly #processes: ProcessTable
  readonly #runtime: RuntimeLike
  readonly #installer: Pick<AppInstaller, 'ensure'>
  readonly #launchLock: DirLock
  readonly #launch: (plan: LaunchPlan) => SpawnedApp
  readonly #mode: RunMode | null
  readonly #desktop: boolean
  readonly #e2e: boolean
  readonly #appSource: string
  readonly #listeners = new Set<(status: CompanionStatus) => void>()
  readonly #connectionListeners = new Set<(connection: AppConnection | null) => void>()
  readonly #notificationListeners = new Map<keyof AppToHostNotifications, Set<NotificationListener>>()
  readonly #unsubscribers: Array<() => void> = []
  readonly #disposal = new AbortController()
  readonly #lastPushed = new WeakMap<CompanionConnection, string>()
  /**
   * 认证回复后面紧跟着的通知（小程序认证完立即推 app.state）在 connectApp 返回之前就分发了，那时连接还没被采用：
   * 先存着，采用时按顺序补发。
   */
  readonly #early = new WeakMap<CompanionConnection, Array<{ method: keyof AppToHostNotifications; params: unknown }>>()
  readonly #adopted = new WeakSet<CompanionConnection>()
  readonly #noSandbox = new Map<string, Promise<boolean>>()

  #state: CompanionState = 'connecting'
  #error: ErrorInfo | undefined
  #protocolMismatch: CompanionView['outdated'] = null
  #connection: CompanionConnection | null = null
  #appState: AppState | null = null
  #lastBusy = false
  #failures: number[] = []
  #exhausted = false
  #disposed = false
  #cycle: Cycle | null = null
  #retryTimer: NodeJS.Timeout | undefined
  #expectedQuit: QuitReason | null = null
  /**
   * 配置页删除运行时等了 5 秒放弃了、连接还在的那条连接：它之后要是为这次删除退出（bye runtime-delete），不删除、
   * 不自动启动（已经告诉用户放弃了）；它的其他断开照 5.5 处理。这条连接断开时清掉。
   */
  #abandonedDelete: CompanionConnection | null = null
  #deleting = false
  #spawned: PendingSpawn | null = null
  #launcherPath: string | null = null
  #permissionWarning = false
  #build: AppBuild | null = null
  #homeReady: Promise<void> | null = null
  #connectionSeq = 0
  #heldLaunchLock: HeldDirLock | null = null
  /** 已经按 info 记过「还活着，稍后再试」的原因：同一原因连着重试时只记一次 info，其余记 debug。 */
  #stillAliveNoted: 'busy' | 'alive' | null = null
  /** 上一次因属主不对而拒绝的端点（pid、启动时刻、原因）：同一个只记一次 warn。 */
  #rejectedEndpoint: string | null = null
  /** stopped-by-user、failed 期间看发现文件的计时器（#updateWatch）。 */
  #watchTimer: NodeJS.Timeout | undefined
  /**
   * 最近一次进入 stopped-by-user、failed 的时刻（墙上时钟，和发现文件的 startedAt 比）：在这之前启动的实例 watch 不去连——
   * 说了再见、正在退出的那个，或者刚刚连不上、认证失败、协议不兼容的那个。用时刻而不用 pid：pid 会被复用，重新打开、
   * 自己重启更新过的小程序一定是这之后启动的。
   */
  #watchSince: number | null = null

  constructor(options: CompanionOptions) {
    this.#options = options
    this.#paths = options.paths
    this.#logger = options.logger ?? silentLogger
    this.#platform = options.platform ?? process.platform
    this.#env = options.env ?? process.env
    this.#timings = { ...COMPANION_TIMINGS, ...options.timings }
    this.#clock = options.clock ?? SYSTEM_CLOCK
    this.#processes = options.processes ?? systemProcessTable({ platform: this.#platform, env: this.#env })
    this.#desktop = options.desktop ?? this.#env.ELECTRON_RUN_AS_NODE === '1'
    this.#e2e = options.e2e ?? this.#env.DSH_DAYBOOK_E2E === '1'
    this.#mode = options.mode === undefined ? (this.#e2e ? 'e2e' : null) : options.mode
    this.#appSource = resolveAppSource(options.appSource)
    this.#runtime = options.runtime ?? new RuntimeManager({
      root: this.#paths.runtime,
      getSource: options.getRuntimeSource ?? (() => 'auto'),
      isInUse: dirName => this.#runtimeInUse(dirName),
      logger: this.#logger,
      platform: this.#platform,
    })
    this.#installer = options.installer ?? new AppInstaller({
      paths: this.#paths,
      source: this.#appSource,
      logger: this.#logger,
      runningAppDir: () => this.#runningAppDir(),
    })
    this.#launchLock = createLaunchLock(this.#paths, {
      logger: this.#logger,
      ...(options.lockPid === undefined ? {} : { pid: options.lockPid }),
      pollMs: Math.min(250, this.#timings.discoveryPollMs),
    })
    this.#launch = options.launch ?? (plan => spawnDetached(plan))
    this.link = {
      current: () => this.#connection,
      onConnection: (listener) => {
        this.#connectionListeners.add(listener)
        return () => {
          this.#connectionListeners.delete(listener)
        }
      },
      on: (method, listener) => {
        let set = this.#notificationListeners.get(method)
        if (set === undefined) {
          set = new Set()
          this.#notificationListeners.set(method, set)
        }
        const entry = listener as NotificationListener
        set.add(entry)
        return () => {
          set.delete(entry)
        }
      },
    }
    this.#unsubscribers.push(this.#runtime.onChange(() => {
      this.#emit()
    }))
    const unsubscribe = options.hostState.subscribe?.(() => {
      this.#pushHostState(this.#connection)
    })
    if (unsubscribe !== undefined) this.#unsubscribers.push(unsubscribe)
  }

  /** 加载后的第一轮：先试连，没有在运行的小程序再准备并启动。 */
  begin(): void {
    this.#run('boot')
  }

  get launcherPath(): string | null {
    return this.#launcherPath
  }

  get permissionWarning(): boolean {
    return this.#permissionWarning
  }

  connection(): CompanionConnection | null {
    return this.#connection
  }

  status(): CompanionStatus {
    const connection = this.#connection
    const relation = connection?.relation ?? this.#protocolMismatch
    const status: CompanionStatus = {
      state: this.#state,
      outdated: relation === 'same' ? null : relation,
      appState: connection === null ? null : this.#appState,
      runtime: this.#runtime.status(),
    }
    if (this.#error !== undefined) status.error = { ...this.#error }
    if (connection !== null) {
      status.appVersion = connection.app.appVersion
      status.appBuild = connection.app.appBuild
      if (connection.app.pid !== null) status.pid = connection.app.pid
    }
    if (this.#exhausted) status.restartsExhausted = true
    return status
  }

  onChange(listener: (status: CompanionStatus) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  start(): Promise<void> {
    if (this.#disposed) return Promise.resolve()
    this.#resetBudget()
    // 已连上，或正在试连、启动：让它接着跑（重新开始会把正在等的启动丢掉）。
    if (this.#connection === null && !this.#cycleActive()) this.#run('manual')
    return Promise.resolve()
  }

  async restart(): Promise<void> {
    if (this.#disposed) return
    this.#resetBudget()
    const connection = this.#connection
    if (connection === null) {
      await this.start()
      return
    }
    // 由小程序自己重启（5.8、D11）：它回复后 relaunch 再退出，引导目录选出最新的就绪副本。
    this.#expectedQuit = 'restart'
    try {
      await connection.request('app.quit', { reason: 'restart' })
    } catch (error) {
      // 小程序可能回复之前就断开了：按已经在重启处理。连接还在、请求却失败才算失败。
      if (connection.closed) return
      this.#expectedQuit = null
      throw asDaybookError(error)
    }
  }

  async openMain(): Promise<void> {
    await this.#show({ target: 'main' })
  }

  async openConversation(conversationId: string): Promise<void> {
    await this.#show({ target: 'main', page: { name: 'conversation', id: conversationId } })
  }

  async deleteRuntime(): Promise<{ removed: string[]; kept: string[] }> {
    if (this.#disposed) throw new DaybookError('daybook/runtime/download-failed', 'disposed')
    if (this.#deleting) throw new DaybookError('daybook/runtime/locked', 'the runtime is already being removed')
    this.#deleting = true
    // 删除期间和之后都不自动启动：停掉正在进行的试连、启动和等着的重试。
    this.#stopCycle()
    try {
      const deadline = this.#clock.monotonic() + this.#timings.deleteWaitMs
      // 正在启动（这个 Host 启动的进程起来了、还没连上）：在同样的 5 秒里等它连上再请它退出，或等它自己退出。
      const connection = this.#connection ?? (await this.#connectStarting(deadline))
      if (connection !== null) {
        const pid = connection.app.pid
        this.#expectedQuit = 'runtime-delete'
        try {
          await connection.request('app.quit', { reason: 'runtime-delete' }, { timeoutMs: Math.max(1, deadline - this.#clock.monotonic()) })
        } catch {
          // 小程序回复之前就断开了也算答应了；没答应的话下面等 pid 时会超时。
        }
        const remaining = Math.max(0, deadline - this.#clock.monotonic())
        const exited = pid === null ? await this.#waitClosed(connection, remaining) : await this.#waitPidExit(pid, remaining)
        if (!exited) {
          // 专门的错误码：配置页据此说明「小程序还在运行，已放弃删除」。不能用 runtime/in-use——RuntimeManager.remove() 有目录
          // 删不掉时也抛它，那时小程序已经退出（design-spec 5.2）。
          this.#logger.warn('companion did not exit within %d ms; the runtime was not removed', this.#timings.deleteWaitMs)
          if (this.#connection === null) {
            // 连接已经断了（它答应退出、正在退出，只是 5 秒内没退完）：等待期间状态被置成了 paused，可运行时并没有删。
            // 按 stopped-by-user 处理：不删、不自动启动，配置页有「启动小程序」；它真的退完之后用户从别处打开也能连上。
            this.#setState('stopped-by-user', undefined)
          } else if (this.#connection === connection) {
            // 还连着（它答应了退出，却还在问运行中的会话等）：只有它之后为这次删除退出时才按「已放弃」处理（不删、不自动启动），
            // 崩溃、心跳丢失、其他 bye 照 5.5 处理。expectedQuit 不能留着：留着的话之后任何断开都会被当成这次删除。
            this.#expectedQuit = null
            this.#abandonedDelete = connection
          }
          throw new DaybookError('daybook/runtime/app-running', 'the companion is still running')
        }
        if (this.#connection === connection) {
          // 进程已经退出，断开事件还没到（轮询 pid 可能比 socket 的关闭事件先看到）：自己关掉、按本地关闭收尾。否则断开事件
          // 晚到时删除已经结束，它会被当成全量清除的 bye runtime-delete 或意外退出再处理一遍（再删一次、或去重启）。
          connection.close()
          this.#onConnectionClosed(connection, { reason: 'local', error: { code: 'daybook/channel/closed' } })
        }
      }
      // 没连着时如果小程序其实还在运行（别的方式启动、或认证失败），isInUse 会留下它正在用的版本目录（kept）。
      try {
        const result = await this.#runtime.remove()
        this.#logger.info('companion runtime removed (%d removed, %d kept)', result.removed.length, result.kept.length)
        return result
      } finally {
        this.#appState = null
        this.#settleAfterDelete()
      }
    } finally {
      this.#deleting = false
    }
  }

  downloadRuntime(): void {
    if (this.#disposed) return
    this.#runtime.resume()
    if (this.#connection !== null) {
      // 小程序在运行：只把运行时补齐（下载结果在运行时状态里显示）。
      background(this.#runtime.ensure(this.#disposal.signal), this.#logger, 'companion runtime download')
      return
    }
    this.#resetBudget()
    // 正在试连、等运行时或启动的那一轮接着跑：重新开始会中止它手上的下载（.part 虽然留着续传，也白白断一次）。
    if (!this.#cycleActive()) this.#run('manual')
  }

  dispose(reason: HostByeReason = 'plugin-unloaded'): void {
    if (this.#disposed) return
    this.#disposed = true
    const stop = new DaybookError('daybook/channel/closed', 'disposed')
    this.#disposal.abort(stop)
    clearTimeout(this.#retryTimer)
    clearInterval(this.#watchTimer)
    this.#watchTimer = undefined
    this.#cycle?.controller.abort(stop)
    for (const unsubscribe of this.#unsubscribers.splice(0)) {
      try {
        unsubscribe()
      } catch {
        // 取消订阅失败不影响卸载。
      }
    }
    const connection = this.#connection
    this.#connection = null
    if (connection !== null) {
      // 先说再见再断开，小程序据此显示「dsh 未运行」而不是「连接异常」；从不结束小程序（A-01）。
      connection.notify('host.bye', { reason })
      connection.close()
    }
    // 同步放开启动锁：卸载、dsh 退出时清理函数后面可能没有机会再跑异步代码。
    this.#heldLaunchLock?.releaseSync()
    this.#heldLaunchLock = null
    this.#runtime.dispose()
    this.#listeners.clear()
    this.#connectionListeners.clear()
    this.#notificationListeners.clear()
    this.#logger.info('companion: host left (%s)', reason)
  }

  // ───────────────────────────── 生命周期 ─────────────────────────────

  /** 开始新的一轮（取代正在进行的那一轮）。 */
  #run(kind: CycleKind, options: { open?: OpenTarget; install?: RuntimeInstall } = {}): void {
    if (this.#disposed) return
    clearTimeout(this.#retryTimer)
    this.#retryTimer = undefined
    this.#cycle?.controller.abort(new DaybookError('daybook/channel/closed', 'superseded'))
    const controller = new AbortController()
    const cycle: Cycle = { kind, controller, done: false, open: options.open ?? null, install: options.install ?? null }
    this.#cycle = cycle
    // 状态立即改：调用方（例如「打开主窗口」等着连上）马上就能看到这一轮已经开始。watch 只是看一眼，连上之前状态不变。
    if (kind === 'boot' || kind === 'manual') this.#setState('connecting', undefined)
    else if (kind !== 'watch') this.#setState('reconnecting', kind === 'recover' ? this.#error : undefined)
    const signal = AbortSignal.any([controller.signal, this.#disposal.signal])
    const task = async (): Promise<void> => {
      try {
        await this.#cycleBody(cycle, signal)
      } catch (error) {
        this.#onCycleError(error, signal, kind)
      } finally {
        cycle.done = true
      }
    }
    background(task(), this.#logger, 'companion lifecycle')
  }

  #stopCycle(): void {
    clearTimeout(this.#retryTimer)
    this.#retryTimer = undefined
    this.#cycle?.controller.abort(new DaybookError('daybook/channel/closed', 'stopped'))
  }

  /**
   * 有一轮正在试连、等运行时或启动。已中止的那一轮不算：它要等手上的 await 结束才标记 done，这期间（例如删除运行时刚停掉它）
   * 用户点「启动」「下载」「打开主窗口」时要开新的一轮，否则什么也不会发生。watch 那一轮也不算：它只试连、从不启动，
   * 用户要启动时得开一轮真正的。
   */
  #cycleActive(): boolean {
    const cycle = this.#cycle
    return cycle !== null && cycle.kind !== 'watch' && !cycle.done && !cycle.controller.signal.aborted
  }

  /** stopped-by-user、failed 期间看发现文件（#watchTick）。 */
  #watching(): boolean {
    return !this.#disposed && (this.#state === 'stopped-by-user' || this.#state === 'failed')
  }

  /**
   * 这一刻能不能由 watch 去连：在看发现文件的状态里、没连着、没有正在进行的一轮，也不在删除运行时——删除期间连上一个新实例，
   * 删除结束时状态会被置成 paused，配置页显示「已暂停」，连接却还在，那个实例用的运行时也可能正被删掉。只在每次看的时候判断，
   * 不拿它开关计时器：放弃删除时 stopped-by-user 是在删除结束之前设的，拿它开关的话计时器会停掉、之后再也不看。
   */
  #watchMayConnect(): boolean {
    if (!this.#watching() || this.#deleting || this.#connection !== null) return false
    return this.#cycle === null || this.#cycle.done || this.#cycle.controller.signal.aborted
  }

  /**
   * stopped-by-user、failed 期间每隔一会儿看一眼发现文件（design-spec 5.5「连接优先」、A-01「发现已在运行的小程序就连接它」）：
   * 用户从菜单栏退出后又从启动入口、开机自启重新打开了小程序，或者小程序自己重启更新了（例如协议升级后旧版小程序换成了
   * 新副本，5.8）时，Host 自己连上它，小程序里的 AI 入口不会一直显示「dsh 未运行」，配置页也不会一直停在失败。
   * 只试连，从不启动；进入这个状态之前启动的实例（正在退出的、刚刚连不上或认证失败的那个）不去连。
   */
  #watchTick(): void {
    // 先按磁盘刷新运行时状态：别的 Host 或小程序自己删掉运行时后，配置页不再显示「已就绪」。
    if (this.#watching()) this.#runtime.refresh()
    if (!this.#watchMayConnect()) return
    background(async () => {
      const read = await readDiscovery(this.#paths.discovery, { platform: this.#platform })
      if (!read.ok || !this.#processes.alive(read.discovery.pid)) return
      if (this.#watchSince !== null && read.discovery.startedAt <= this.#watchSince) return
      // 读文件期间状态可能已经变了（用户点了「启动」、开始删除运行时等）。
      if (!this.#watchMayConnect()) return
      this.#logger.debug('companion: a companion is running again; connecting')
      this.#run('watch')
    }, this.#logger, 'companion watch')
  }

  /** 进入或离开 stopped-by-user、failed 时开关看发现文件的计时器。 */
  #updateWatch(): void {
    const watching = this.#watching()
    if (watching && this.#watchTimer === undefined) {
      this.#watchTimer = setInterval(() => {
        this.#watchTick()
      }, this.#timings.stoppedWatchMs)
      this.#watchTimer.unref()
    } else if (!watching && this.#watchTimer !== undefined) {
      clearInterval(this.#watchTimer)
      this.#watchTimer = undefined
    }
  }

  async #cycleBody(cycle: Cycle, signal: AbortSignal): Promise<void> {
    const kind = cycle.kind
    await this.#prepareHome()
    signal.throwIfAborted()
    if (kind === 'watch') {
      // 只试连：连不上就接着停在原来的状态，下次再看。
      await this.#tryConnect(signal)
      return
    }
    if (kind === 'bye-restart') {
      if (await this.#pollConnect(signal)) return
    } else {
      let connected: boolean
      try {
        connected = await this.#tryConnect(signal)
      } catch (error) {
        // 找到了小程序，却认证失败或协议不兼容（停在 failed）：照样装好本插件版本的副本和引导目录（5.3「Host 启动时」）。
        // 协议升级后旧版小程序靠它发现新副本、提示「有新版本，重启小窗以更新」（5.8）；不装的话只能从菜单栏退出它再点「启动」。
        if (kind === 'boot' && error instanceof Settled) this.#installInBackground()
        throw error
      }
      if (connected) {
        // 小程序已在运行：照样装好本插件版本的副本（它据此提示「有新版本」），不为此下载运行时。
        if (kind === 'boot') this.#installInBackground()
        return
      }
    }
    await this.#startApp(cycle, signal)
  }

  /**
   * 不启动小程序时也装好本插件版本的副本和引导目录；不为此下载运行时，失败只记日志。只随插件卸载中止，不随这一轮：
   * 这一轮结束后紧跟着的一轮（watch 连上更新过的小程序、用户点「启动」）会中止这一轮的信号，装到一半停下的副本要等下次
   * 加载才补上。和启动时的安装同时进行也没关系，安装在 app/.install.lock/ 里排队。
   */
  #installInBackground(): void {
    background(this.#prepareInstall(this.#disposal.signal, false), this.#logger, 'companion install')
  }

  #onCycleError(error: unknown, signal: AbortSignal, kind: CycleKind): void {
    if (signal.aborted || this.#disposed) return
    if (kind === 'watch' && !(error instanceof Settled)) {
      // watch 从不启动：试连出了别的问题就接着停在原来的状态（stopped-by-user 或 failed），不进入重试（重试会启动小程序）。
      this.#logger.debug('companion watch: %s', describe(toErrorInfo(error)))
      return
    }
    if (error instanceof Settled) {
      this.#exhausted = false
      if (error.info !== undefined) this.#logger.warn('companion: %s (%s)', error.state, describe(error.info))
      this.#setState(error.state, error.info, error.outdated)
      return
    }
    if (error instanceof StillAlive) {
      const text = error.reason === 'busy' ? 'companion is busy; trying again later' : 'companion is alive but not reachable; trying again later'
      // 同一原因连着重试时只记一次 info：心跳要旧上 60 秒才会接管，这期间每 2 秒一行没有用。
      if (this.#stillAliveNoted === error.reason) {
        this.#logger.debug(text)
      } else {
        this.#stillAliveNoted = error.reason
        this.#logger.info(text)
      }
      this.#retryLater({ code: 'daybook/companion/heartbeat-lost', detail: error.reason }, this.#timings.stillAliveRetryMs, error.install)
      return
    }
    const info = error instanceof StartFailure ? error.info : toErrorInfo(error)
    this.#logger.warn('companion start failed: %s', describe(info))
    this.#countFailure(info)
  }

  /** 计入重启预算：60 秒内第 3 次失败后停在 failed；否则按退避时间再来一轮（先试连再启动）。 */
  #countFailure(info: ErrorInfo): void {
    const now = this.#clock.monotonic()
    this.#failures = this.#failures.filter(at => now - at < this.#timings.restartWindowMs)
    this.#failures.push(now)
    if (this.#failures.length >= this.#timings.restartLimit) {
      this.#exhausted = true
      this.#logger.error('companion failed %d times within %d ms; automatic restart stopped', this.#failures.length, this.#timings.restartWindowMs)
      this.#setState('failed', info)
      return
    }
    const backoff = this.#timings.backoffMs
    this.#retryLater(info, backoff[Math.min(this.#failures.length - 1, backoff.length - 1)] ?? 0)
  }

  /** 过 wait 毫秒再来一轮（先试连再启动），期间是 reconnecting。install：上一轮刚确认过的运行时（StillAlive），下一轮直接用。 */
  #retryLater(info: ErrorInfo, wait: number, install: RuntimeInstall | null = null): void {
    this.#setState('reconnecting', info)
    clearTimeout(this.#retryTimer)
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined
      this.#run('recover', install === null ? {} : { install })
    }, wait)
    this.#retryTimer.unref()
  }

  #resetBudget(): void {
    this.#failures = []
    this.#exhausted = false
  }

  /** 第一次用到时准备 <dsh>/daybook/（目录 0700、Windows 上 icacls），读 build.json 里的版本和构建哈希。 */
  async #prepareHome(): Promise<void> {
    this.#homeReady ??= (async () => {
      try {
        const setup = await prepareDaybookHome(this.#paths, { platform: this.#platform, env: this.#env, ...this.#options.homeSetup })
        if (setup.tightened) this.#logger.warn('companion: tightened the permissions of the daybook directory')
        if (setup.permissionWarning) this.#logger.warn('companion: could not restrict the daybook directory to the current user')
        if (this.#permissionWarning !== setup.permissionWarning) {
          // 配置页的 permissionWarning 来自这里：变了要通知，否则要等别的状态变化才显示出来。
          this.#permissionWarning = setup.permissionWarning
          this.#emit()
        }
      } catch (error) {
        this.#homeReady = null
        throw new Settled('failed', toErrorInfo(error))
      }
      try {
        this.#build = await readAppBuild(this.#appSource)
      } catch (error) {
        // 没有构建产物（开发时还没 pnpm build）：照样能连已在运行的小程序，启动时安装会报错。
        this.#logger.warn('companion: %s', describe(toErrorInfo(error)))
      }
    })()
    await this.#homeReady
  }

  /**
   * 运行时、安装副本、引导目录和启动入口。download 为 false 时（小程序已在运行）不下载运行时，失败只记日志；
   * 为 true 时（要启动）失败就停在相应状态：删除后暂停 → paused，下载、平台、安装失败 → failed。
   */
  async #prepareInstall(signal: AbortSignal, download: boolean): Promise<RuntimeInstall | null> {
    let install: RuntimeInstall | null = null
    if (download || this.#runtime.status().state === 'ready') {
      if (download && this.#runtime.status().state !== 'ready') this.#setState('waiting-runtime', undefined)
      try {
        install = await this.#runtime.ensure(signal)
      } catch (error) {
        if (signal.aborted) throw error
        const info = toErrorInfo(error)
        if (!download) {
          this.#logger.warn('companion runtime: %s', describe(info))
        } else if (info.detail === 'paused') {
          throw new Settled('paused', undefined)
        } else {
          throw new Settled('failed', info)
        }
      }
    }
    try {
      await this.#installer.ensure(signal)
    } catch (error) {
      if (signal.aborted) throw error
      const info = toErrorInfo(error, 'daybook/install/failed')
      if (download) throw new Settled('failed', info)
      this.#logger.warn('companion install: %s', describe(info))
    }
    if (install !== null) await this.#writeLauncher(install)
    return install
  }

  async #writeLauncher(install: RuntimeInstall): Promise<void> {
    try {
      const noSandbox = this.#platform === 'linux' && (await this.#needsNoSandbox(install.executable))
      const version = this.#build?.version ?? this.#options.hostVersion ?? '0.0.0'
      const entry = await writeLauncherEntry({
        paths: this.#paths,
        executable: install.executable,
        platform: this.#platform,
        noSandbox,
        version,
      })
      if (entry.written) this.#logger.info('companion launcher entry written')
      if (this.#launcherPath !== entry.path) {
        this.#launcherPath = entry.path
        this.#emit()
      }
    } catch (error) {
      this.#logger.warn('companion launcher entry: %s', describe(toErrorInfo(error)))
    }
  }

  #needsNoSandbox(executable: string): Promise<boolean> {
    let cached = this.#noSandbox.get(executable)
    if (cached === undefined) {
      const probe = this.#options.noSandbox ?? (path => needsNoSandbox(path))
      cached = probe(executable).catch(() => false)
      this.#noSandbox.set(executable, cached)
    }
    return cached
  }

  /** 启动（5.5「需要启动时」）。调用前已经试连过一次。 */
  async #startApp(cycle: Cycle, signal: AbortSignal): Promise<void> {
    // 上一轮启动的进程还没发布发现文件，接着等它。已经发布时走统一的卡死判定，心跳仍新鲜也不会再启动一个。
    const pending = this.#pendingSpawn()
    if (pending !== null) {
      const read = await readDiscovery(this.#paths.discovery, { platform: this.#platform })
      if (!read.ok || read.discovery.pid !== pending.child.pid) {
        this.#setState('starting', undefined)
        await this.#waitForApp(pending.child, signal)
        return
      }
    }
    // StillAlive 之后的那一轮（小程序还活着、只是连不上，每隔一会儿来一轮）：取锁、再试连、卡死判定用上一轮刚确认过的运行时，
    // 不再每轮重跑安装准备。判定可以启动了，就放开锁、照常准备一遍再来（reuse 置空后循环一次）：上一轮的结果只够用来判断
    // 「还活着」，这期间小程序可能做完了全量清除、留下待删标记（design-spec 5.2，RuntimeManager.ensure 据此删除运行时并暂停），
    // 拿着它直接启动会把用户要删的运行时又跑起来。
    let reuse = cycle.install !== null && this.#runtime.status().state === 'ready' ? cycle.install : null
    const progress: LaunchProgress = { endedStuck: false }
    while (!(await this.#launchRound(cycle, reuse, progress, signal))) reuse = null
  }

  /**
   * 启动的一轮：准备（reuse 为 null 时）→ 取启动锁 → 再试连 → 卡死判定 → 启动并等它连上。连上了（试连连上、或启动后连上）返回
   * true；reuse 不为 null 且判定可以启动时不启动，返回 false，由调用方照常准备一遍再来。还活着、启动失败时抛错（见 #onCycleError）。
   */
  async #launchRound(cycle: Cycle, reuse: RuntimeInstall | null, progress: LaunchProgress, signal: AbortSignal): Promise<boolean> {
    const install = reuse ?? (await this.#prepareInstall(signal, true))
    if (install === null) throw new Settled('failed', { code: 'daybook/runtime/download-failed' })
    signal.throwIfAborted()
    // 运行时刚下载好：接下来就是启动。否则先保持「正在连接 / 正在重新连接」（取锁、再试连、卡死判定），真要启动进程时才改成
    // starting：小程序还活着、只是连不上时每隔一会儿就来一轮，状态不该在 reconnecting 和 starting 之间来回跳。
    if (this.#state === 'waiting-runtime') this.#setState('starting', undefined)
    const held = await this.#acquireLaunchLock(signal)
    if (held === null) return true // 等锁期间别的 Host 把小程序启动好了，已经连上
    this.#heldLaunchLock = held
    try {
      // 再试连一次：别的 Host 可能刚启动好（它放开锁之前我们在等）。
      const miss = await this.#attemptConnect(signal)
      if (miss === null) return true
      const outcome = await resolveStuck({
        readDiscovery: async () => {
          const read = await readDiscovery(this.#paths.discovery, { platform: this.#platform })
          return read.ok ? read.discovery : null
        },
        removeLeftovers: discovery => removeLeftovers(discovery, { paths: this.#paths, platform: this.#platform, logger: this.#logger }),
        homeArg: homeArgument(this.#paths.home),
        positionals: [this.#paths.boot],
        lastBusy: this.#lastBusy,
        processes: this.#processes,
        clock: this.#clock,
        timings: this.#timings.stuck,
        logger: this.#logger,
        signal,
      })
      if (!canStartAfter(outcome)) {
        // 正忙：不启动第二个，也不计入预算，稍后再试（见 StillAlive）。
        if (outcome === 'busy') throw new StillAlive('busy', install)
        if (outcome === 'alive') {
          // 口令读不到、socket 不在或不是自己的：它们只在小程序启动时生成，小程序还活着时再试也连不上。计入预算，三次后停在
          // failed（配置页说明原因，可以手动重启；它重启之后 watch 会连上）。不计入的话 Host 会永远停在「正在重新连接」，
          // 每 2 秒重跑一遍启动准备。
          if (miss.kind === 'token') throw new StartFailure({ code: 'daybook/channel/unauthenticated', detail: 'token unreadable' })
          if (miss.kind === 'endpoint') {
            throw new StartFailure({ code: 'daybook/companion/heartbeat-lost', detail: `endpoint ${miss.detail ?? 'unusable'}` })
          }
          // 真的试过端点、连不上（也许刚卡住，心跳还新鲜）：不启动第二个，也不计入预算，稍后再试；心跳旧了之后会走卡死接管。
          throw new StillAlive('alive', install)
        }
        // 结束不了（kill-failed）或读不到它的参数没法核对（unverified）：计入预算，三次后停在 failed，由用户处理。
        // 错误码用 heartbeat-lost（「小程序没有响应」）：companion/stuck 的文案说的是「卡住了，已重新启动」，这里并没有重新启动。
        throw new StartFailure({ code: 'daybook/companion/heartbeat-lost', detail: outcome })
      }
      if (outcome === 'killed') {
        this.#logger.warn('companion: ended a stuck companion; starting a new one')
        progress.endedStuck = true
      }
      if (reuse !== null) return false
      // 结束了卡死的旧实例（这一轮，或者准备之前的那一轮）：配置页在启动期间说明原因（「小程序卡住了，已重新启动」），连上后清掉。
      const reason: ErrorInfo | undefined = progress.endedStuck ? { code: 'daybook/companion/stuck' } : undefined
      const plan = await buildLaunchPlan({
        executable: install.executable,
        paths: this.#paths,
        open: cycle.open,
        mode: this.#mode,
        env: this.#env,
        platform: this.#platform,
        noSandbox: () => this.#needsNoSandbox(install.executable),
      })
      signal.throwIfAborted()
      this.#setState('starting', reason)
      const child = this.#launch(plan)
      this.#trackSpawn(child, install)
      this.#logger.info('companion started (pid %s)', child.pid === undefined ? 'unknown' : String(child.pid))
      await this.#waitForApp(child, signal)
      return true
    } finally {
      this.#heldLaunchLock = null
      await held.release().catch((error: unknown) => {
        this.#logger.warn('companion: cannot release the launch lock: %s', errorDetail(error))
      })
    }
  }

  /** 取启动锁；等锁期间每一轮都试连（别的 Host 可能正在启动），连上了就不用再等，返回 null。 */
  async #acquireLaunchLock(signal: AbortSignal): Promise<HeldDirLock | null> {
    const deadline = this.#clock.monotonic() + this.#timings.launchLockWaitMs
    return await this.#launchLock.acquire(signal, async () => {
      if (await this.#tryConnect(signal)) return true
      if (this.#clock.monotonic() > deadline) {
        throw new StartFailure({ code: 'daybook/companion/spawn-failed', detail: 'another dsh process holds the launch lock' })
      }
      return false
    })
  }

  /** 启动后最多等 startWaitMs：发现文件出现并握手成功。进程先以非 0 退出就不再等。 */
  async #waitForApp(child: SpawnedApp, signal: AbortSignal): Promise<void> {
    const deadline = this.#clock.monotonic() + this.#timings.startWaitMs
    const seen: { exit: { code: number | null; signal: string | null; error?: string } | null } = { exit: null }
    const off = child.onExit((exit) => {
      seen.exit = exit
    })
    try {
      for (;;) {
        signal.throwIfAborted()
        const exit = seen.exit
        // 退出码 0：它是第二个实例，已经把意图交给正在运行的那个，接着等那个的发现文件。
        if (exit !== null && (exit.error !== undefined || exit.code !== 0)) {
          if (exit.error !== undefined) throw new StartFailure({ code: 'daybook/companion/spawn-failed', detail: exit.error })
          throw new StartFailure({ code: 'daybook/companion/exited', detail: exit.signal === null ? `code ${String(exit.code)}` : `signal ${exit.signal}` })
        }
        const remaining = deadline - this.#clock.monotonic()
        if (remaining <= 0) throw new StartFailure({ code: 'daybook/companion/handshake-timeout' })
        if (await this.#tryConnect(signal, Math.min(this.#timings.handshakeMs, remaining))) return
        await this.#clock.sleep(Math.min(this.#timings.discoveryPollMs, Math.max(1, remaining)), signal)
      }
    } finally {
      off()
    }
  }

  /** 记下刚启动的进程，直到连上（#adopt）或它退出。 */
  #trackSpawn(child: SpawnedApp, install: RuntimeInstall): void {
    const pending: PendingSpawn = { child, runtimeDir: install.dir, exited: false }
    this.#spawned = pending
    child.onExit(() => {
      pending.exited = true
      if (this.#spawned === pending) this.#spawned = null
    })
  }

  /** 这个 Host 启动、还没连上也还没退出的进程（pid 不在了也算退出：测试的假进程、错过的退出事件）。 */
  #pendingSpawn(): PendingSpawn | null {
    const pending = this.#spawned
    if (pending === null) return null
    const pid = pending.child.pid
    if (pending.exited || pid === undefined || !this.#processes.alive(pid)) {
      this.#spawned = null
      return null
    }
    return pending
  }

  /**
   * 配置页删除运行时，小程序正在启动（这个 Host 启动的进程起来了、还没连上）：在同样的 5 秒里等它连上（返回连接，之后请它
   * 退出），或者等它自己退出（返回 null）；本来就没有这样的进程也返回 null。不等的话版本目录会在刚起来的 Electron 底下被删掉
   * （design-spec 5.2「最多 5 秒；还在运行就放弃删除」）。5 秒内两样都没等到：放弃删除，让被打断的启动接着完成
   * （#startApp 会接着等这个进程，不再启动第二个），抛 runtime/app-running。
   */
  async #connectStarting(deadline: number): Promise<CompanionConnection | null> {
    const pending = this.#pendingSpawn()
    if (pending === null) return null
    const signal = this.#disposal.signal
    let canConnect = true
    for (;;) {
      if (this.#connection !== null) return this.#connection
      if (this.#pendingSpawn() !== pending) return null
      const remaining = deadline - this.#clock.monotonic()
      if (remaining <= 0) break
      if (canConnect) {
        try {
          if (await this.#tryConnect(signal, Math.min(this.#timings.handshakeMs, remaining))) return this.#connection
        } catch (error) {
          if (signal.aborted || !(error instanceof Settled)) throw error
          // 认证失败、协议不兼容：没法请它退出，只能等它自己退出（不再反复试连）。
          canConnect = false
        }
      }
      await this.#clock.sleep(Math.min(this.#timings.discoveryPollMs, Math.max(1, deadline - this.#clock.monotonic())), signal)
    }
    this.#logger.warn('companion is still starting after %d ms; the runtime was not removed', this.#timings.deleteWaitMs)
    this.#deleting = false
    this.#run('manual')
    throw new DaybookError('daybook/runtime/app-running', 'the companion is still starting')
  }

  /** bye restart / update 之后：每秒试连一次，最多 15 秒。 */
  async #pollConnect(signal: AbortSignal): Promise<boolean> {
    const deadline = this.#clock.monotonic() + this.#timings.byeRetryWindowMs
    for (;;) {
      await this.#clock.sleep(this.#timings.byeRetryIntervalMs, signal)
      if (await this.#tryConnect(signal)) return true
      if (this.#clock.monotonic() >= deadline) return false
    }
  }

  // ───────────────────────────── 连接 ─────────────────────────────

  /** 按发现文件试连一次，连上了返回 true（见 #attemptConnect）。 */
  async #tryConnect(signal: AbortSignal, timeoutMs?: number): Promise<boolean> {
    return (await this.#attemptConnect(signal, timeoutMs)) === null
  }

  /**
   * 按发现文件试连一次：连上了返回 null；没有可用的发现文件、pid 不在、socket 不是自己的、口令读不到、连不上、握手超时都返回
   * 原因（交给调用方启动或重试，见 ConnectMiss）；认证失败重读一次口令再试，仍失败就停在 failed；协议不兼容也停在 failed。
   */
  async #attemptConnect(signal: AbortSignal, timeoutMs?: number): Promise<ConnectMiss | null> {
    if (this.#connection !== null) return null
    signal.throwIfAborted()
    try {
      return await this.#connectFromDiscovery(signal, timeoutMs)
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof ConnectError)) throw error
      if (error.kind === 'protocol') throw new Settled('failed', error.info)
      if (error.kind !== 'auth') {
        this.#logger.debug('companion connect failed: %s', describe(error.info))
        return { kind: 'unreachable' }
      }
    }
    // 认证失败：小程序可能刚重启换了口令，重读一次口令和发现文件再试（design-spec 5.5）。
    this.#logger.warn('companion: authentication failed; reading the token again')
    try {
      return await this.#connectFromDiscovery(signal, timeoutMs)
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof ConnectError)) throw error
      // 仍然不对：显示「小程序身份校验失败」，不进入卡死接管（不结束任何进程、不启动第二个）。
      if (error.kind === 'auth' || error.kind === 'protocol') throw new Settled('failed', error.info)
      this.#logger.debug('companion connect failed: %s', describe(error.info))
      return { kind: 'unreachable' }
    }
  }

  async #connectFromDiscovery(signal: AbortSignal, timeoutMs: number | undefined): Promise<ConnectMiss | null> {
    const read = await readDiscovery(this.#paths.discovery, { platform: this.#platform })
    if (!read.ok) {
      if (read.reason !== 'missing') this.#logger.debug('companion discovery file: %s', read.reason)
      return { kind: 'absent' }
    }
    const discovery = read.discovery
    if (!this.#processes.alive(discovery.pid)) return { kind: 'absent' }
    const owner = await checkSocketOwner(discovery.endpoint, { platform: this.#platform })
    if (!owner.ok) {
      // 不是自己的 socket：当作没有小程序（审查 SEC-01 第 4 点）。小程序还活着时每隔一会儿就会再试一次，
      // 同一个端点同一个原因只记一次 warn，其余记 debug。
      if (owner.reason !== 'missing') {
        const key = `${discovery.pid}:${discovery.startedAt}:${owner.reason}`
        if (this.#rejectedEndpoint === key) {
          this.#logger.debug('companion endpoint rejected: %s', owner.reason)
        } else {
          this.#rejectedEndpoint = key
          this.#logger.warn('companion endpoint rejected: %s', owner.reason)
        }
      }
      return { kind: 'endpoint', detail: owner.reason }
    }
    const token = await readToken(this.#paths.token)
    if (token === null) return { kind: 'token' }
    this.#connectionSeq += 1
    const connection = await connectApp({
      id: this.#connectionSeq,
      endpoint: discovery.endpoint,
      token,
      hello: this.#hello(),
      appPid: discovery.pid,
      handlers: this.#options.handlers,
      onNotification: (method, params, from) => {
        this.#onNotification(method, params, from)
      },
      isBusy: () => this.#lastBusy,
      logger: this.#logger,
      timings: timeoutMs === undefined ? this.#timings : { ...this.#timings, handshakeMs: timeoutMs },
      signal,
    }).catch((error: unknown) => {
      // 握手拒绝的消息未经认证；只用已检查的本地发现文件判断哪边要更新。
      if (error instanceof ConnectError && error.kind === 'protocol' && discovery.protocol !== PROTOCOL_VERSION) {
        throw new Settled('failed', error.info, discovery.protocol < PROTOCOL_VERSION ? 'host-newer' : 'host-older')
      }
      throw error
    })
    if (signal.aborted || this.#disposed) {
      connection.close()
      signal.throwIfAborted()
      return { kind: 'unreachable' }
    }
    this.#adopt(connection)
    return null
  }

  #hello(): Omit<HelloParams, 'hostNonce'> {
    return {
      protocol: PROTOCOL_VERSION,
      hostVersion: this.#build?.version ?? this.#options.hostVersion ?? '0.0.0',
      hostBuild: this.#build?.hash ?? '',
      // 小程序按「最多 128 个字符」校验 hello（src/app/main/ipc-server.ts 的 HELLO_PARAMS），超长会被当成参数不对、连接失败。
      // profile 名只用于显示和选择发送目标，截短不影响认证。
      profile: this.#options.profile.slice(0, MAX_PROFILE_LENGTH),
      pid: process.pid,
      desktop: this.#desktop,
      e2e: this.#e2e,
    }
  }

  #adopt(connection: CompanionConnection): void {
    this.#connection = connection
    this.#appState = null
    this.#lastBusy = false
    this.#expectedQuit = null
    this.#stillAliveNoted = null
    // 启动已经完成（连上的不一定是自己启动的那个进程：它也可能是把意图交给已在运行的实例、马上就退出的第二实例）。
    this.#spawned = null
    // 从 failed 连上了（watch 发现小程序重新打开、重启更新了）：「自动重启已停止」不再成立。
    this.#exhausted = false
    connection.onClose((info) => {
      this.#onConnectionClosed(connection, info)
    })
    this.#logger.info(
      'companion connected (connection %d, app %s, pid %s, %s%s)',
      connection.id, connection.app.appVersion, connection.app.pid === null ? 'unknown' : String(connection.app.pid), connection.relation,
      connection.compatible ? '' : ', protocol differs',
    )
    this.#adopted.add(connection)
    this.#setState('connected', undefined)
    this.#pushHostState(connection)
    for (const listener of [...this.#connectionListeners]) {
      this.#guard('connection listener', () => {
        listener(connection)
      })
    }
    const early = this.#early.get(connection) ?? []
    this.#early.delete(connection)
    for (const item of early) this.#onNotification(item.method, item.params as never, connection)
  }

  #onConnectionClosed(connection: CompanionConnection, info: CloseInfo): void {
    if (this.#connection !== connection) return
    this.#connection = null
    this.#appState = null
    this.#lastBusy = false
    // 连接断开的每条路径（退出、崩溃、重启更新）都先按磁盘刷新运行时状态：运行时可能刚被删掉，
    // 不能等到进入 stopped-by-user 才看，否则自动重试的路径上配置页一直写着「已就绪」。
    // 为删除运行时而断开的（配置页的删除、bye runtime-delete）后面马上由 remove() 处理，这里不插手。
    if (!this.#deleting && info.bye !== 'runtime-delete') this.#runtime.refresh()
    const abandoned = this.#abandonedDelete === connection
    if (abandoned) this.#abandonedDelete = null
    for (const listener of [...this.#connectionListeners]) {
      this.#guard('connection listener', () => {
        listener(null)
      })
    }
    if (this.#disposed || info.reason === 'local') {
      this.#emit()
      return
    }
    const expected = this.#expectedQuit
    this.#expectedQuit = null
    const bye = info.bye ?? null
    this.#logger.info('companion disconnected (connection %d, %s%s)', connection.id, info.reason, bye === null ? '' : ` ${bye}`)
    if (this.#deleting) {
      // 配置页的删除正在等它退出（deleteRuntime 自己收尾）。
      this.#setState('paused', undefined)
      return
    }
    if (bye === 'user-quit' || bye === 'shutdown' || (abandoned && bye === 'runtime-delete')) {
      // user-quit、shutdown：不自动启动（5.5）。abandoned：配置页的删除等了 5 秒放弃了，小程序后来才为这次删除退出——
      // 不删除（已经告诉用户没删），也不自动启动。这条连接别的断开（崩溃、心跳丢失、其他 bye）照下面的表处理。
      // 之后用户从别处重新打开小程序时再连上它（#watchTick）。
      this.#setState('stopped-by-user', undefined)
      return
    }
    if (bye === 'runtime-delete') {
      background(this.#afterRuntimeDeleteBye(connection.app.pid), this.#logger, 'companion runtime delete')
      return
    }
    if (bye === 'restart' || bye === 'update' || expected === 'restart' || expected === 'update') {
      this.#run('bye-restart')
      return
    }
    // 没有 bye：意外退出或心跳丢失。
    this.#countFailure(info.error)
  }

  /** 全量清除里勾选了删除运行时（5.2）：等小程序 pid 退出，再按配置页删除的规则删，进入 paused。 */
  async #afterRuntimeDeleteBye(pid: number | null): Promise<void> {
    this.#deleting = true
    this.#setState('paused', undefined)
    try {
      if (pid !== null && !(await this.#waitPidExit(pid, this.#timings.byeExitWaitMs))) {
        this.#logger.warn('companion pid %d is still running; the runtime it uses is kept', pid)
      }
      const result = await this.#runtime.remove()
      this.#logger.info('companion runtime removed after the companion asked (%d removed, %d kept)', result.removed.length, result.kept.length)
    } finally {
      this.#deleting = false
      this.#settleAfterDelete()
    }
  }

  /**
   * 删除运行时结束后（成功、留下了在用的版本、或抛错）按实际情况定状态。remove() 返回 kept、或被另一个进程的下载锁挡住
   * （runtime/locked）时运行时其实还在：这时进 paused 的话，watch 不跑（#watching 只认 stopped-by-user、failed），
   * 配置页的「启动小程序」只认 stopped-by-user、failed，「下载」只在运行时缺失时出现，旧版小程序重启成新版也没人去连，
   * 只能重启 dsh 恢复。运行时还是 ready 时进 stopped-by-user：不自动启动，watch 打开（#watchSince 挡住旧实例），用户可以点「启动」；
   * 真的删掉了（missing）才进 paused，等用户点「下载」。
   */
  #settleAfterDelete(): void {
    this.#setState(this.#runtime.status().state === 'ready' ? 'stopped-by-user' : 'paused', undefined)
  }

  #onNotification<M extends keyof AppToHostNotifications>(
    method: M,
    params: AppToHostNotifications[M],
    connection: CompanionConnection,
  ): void {
    if (connection !== this.#connection) {
      if (!this.#adopted.has(connection) && !connection.closed) {
        const early = this.#early.get(connection) ?? []
        if (early.length < 32) early.push({ method, params })
        this.#early.set(connection, early)
      }
      return
    }
    if (method === 'app.state') {
      const state = params as AppState
      this.#appState = state
      this.#lastBusy = state.busy
      this.#emit()
    }
    const listeners = this.#notificationListeners.get(method)
    if (listeners === undefined) return
    for (const listener of [...listeners]) {
      this.#guard(`${method} listener`, () => {
        listener(params, connection)
      })
    }
  }

  /** 推 host.state：和这条连接上次推的不一样才推（握手后推一次，之后变化时推）。 */
  #pushHostState(connection: CompanionConnection | null): void {
    if (connection === null || connection.closed || this.#disposed) return
    let state: HostState
    try {
      state = this.#options.hostState.get()
    } catch (error) {
      this.#logger.warn('companion host.state source failed: %s', errorDetail(error))
      return
    }
    const text = JSON.stringify(state)
    if (this.#lastPushed.get(connection) === text) return
    this.#lastPushed.set(connection, text)
    connection.notify('host.state', state)
  }

  // ───────────────────────────── 打开窗口 ─────────────────────────────

  async #show(params: HostToAppRequests['ui.show']['params']): Promise<void> {
    if (this.#disposed) throw new DaybookError('daybook/channel/closed', 'disposed')
    let connection = this.#connection
    if (connection === null) {
      // 小程序没在运行：带着 --daybook-open=main 启动它，连上后再请它打开具体页面。打开的意图只交给这一轮（正在进行的那一轮
      // 还没启动进程时就交给它）：这一轮连上的是已在运行的小程序、或者没启动成功时，意图随这一轮结束，之后的自动启动（崩溃恢复、
      // 卡死接管、重启更新后的兜底）不带它，主窗口不会在没人要求的时候弹出来。
      const cycle = this.#cycle
      if (cycle !== null && this.#cycleActive()) {
        cycle.open = 'main'
      } else {
        this.#resetBudget()
        this.#run('manual', { open: 'main' })
      }
      connection = await this.#waitConnected(this.#timings.openWaitMs)
    }
    try {
      await connection.request('ui.show', params)
    } catch (error) {
      throw asDaybookError(error)
    }
  }

  /** 等到连上；停在 failed、paused、stopped-by-user 或超时时以相应的错误拒绝。 */
  #waitConnected(timeoutMs: number): Promise<CompanionConnection> {
    return new Promise<CompanionConnection>((resolve, reject) => {
      let off: () => void = () => undefined
      const finish = (): void => {
        clearTimeout(timer)
        off()
        this.#disposal.signal.removeEventListener('abort', check)
      }
      const timer = setTimeout(() => {
        finish()
        reject(new DaybookError('daybook/companion/handshake-timeout'))
      }, timeoutMs)
      timer.unref()
      const settle = (): boolean => {
        const connection = this.#connection
        if (connection !== null && !this.#disposed) {
          finish()
          resolve(connection)
          return true
        }
        if (this.#disposed || this.#state === 'failed' || this.#state === 'paused' || this.#state === 'stopped-by-user') {
          finish()
          reject(this.#disposed ? new DaybookError('daybook/channel/closed', 'disposed') : this.#stateError())
          return true
        }
        return false
      }
      const check = (): void => {
        settle()
      }
      if (settle()) return
      off = this.onChange(check)
      // 插件卸载时状态监听器都被清掉了，等待方要另外收到通知。
      this.#disposal.signal.addEventListener('abort', check, { once: true })
    })
  }

  #stateError(): DaybookError {
    const info = this.#error
    if (info !== undefined && isErrorCode(info.code)) return new DaybookError(info.code, info.detail)
    if (this.#state === 'paused') return new DaybookError('daybook/runtime/download-failed', 'paused')
    return new DaybookError('daybook/companion/exited', this.#state)
  }

  // ───────────────────────────── 小工具 ─────────────────────────────

  /** 等 pid 退出，最多 ms 毫秒（单调时钟）。返回是否已经退出。 */
  async #waitPidExit(pid: number, ms: number): Promise<boolean> {
    const deadline = this.#clock.monotonic() + ms
    for (;;) {
      if (!this.#processes.alive(pid)) return true
      const remaining = deadline - this.#clock.monotonic()
      if (remaining <= 0) return false
      await this.#clock.sleep(Math.min(this.#timings.exitPollMs, remaining), this.#disposal.signal)
    }
  }

  /** 没有 pid 时退而求其次：等连接断开。 */
  #waitClosed(connection: CompanionConnection, ms: number): Promise<boolean> {
    if (connection.closed) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        off()
        resolve(false)
      }, ms)
      timer.unref()
      const off = connection.onClose(() => {
        clearTimeout(timer)
        resolve(true)
      })
    })
  }

  /** RuntimeManager 的 isInUse：正在运行的小程序（发现文件里 pid 还活着）用的运行时版本目录不清理、不删除（5.2）。 */
  async #runtimeInUse(dirName: string): Promise<boolean> {
    // 这个 Host 刚启动、还没写发现文件的小程序用的版本也算在用：不能在刚起来的 Electron 底下删目录。
    const pending = this.#pendingSpawn()
    if (pending !== null && basename(pending.runtimeDir) === dirName) return true
    const read = await readDiscovery(this.#paths.discovery, { platform: this.#platform })
    if (!read.ok) return false
    return this.#processes.alive(read.discovery.pid) && basename(read.discovery.runtimeDir) === dirName
  }

  /** 清理安装副本时要留下的正在运行的副本（发现文件的 appDir）。 */
  async #runningAppDir(): Promise<string | null> {
    const read = await readDiscovery(this.#paths.discovery, { platform: this.#platform })
    return read.ok ? read.discovery.appDir : null
  }

  #setState(state: CompanionState, error: ErrorInfo | undefined, protocolMismatch: CompanionView['outdated'] = null): void {
    if (this.#disposed) return
    const changed = this.#state !== state || this.#error?.code !== error?.code || this.#error?.detail !== error?.detail
      || this.#protocolMismatch !== protocolMismatch
    // 每次进入（包括再次进入）stopped-by-user、failed 都记下时刻：watch 只连这之后启动的实例。再次进入也要记，否则 watch 连上
    // 一个新实例却又认证失败、协议不兼容时，会每隔几秒对同一个实例再试一次。
    if (state === 'stopped-by-user' || state === 'failed') {
      this.#watchSince = this.#clock.now()
      // 小程序刚退出（可能是别的 Host 请它删运行时），按磁盘重算一次
      this.#runtime.refresh()
    }
    this.#state = state
    this.#error = error === undefined ? undefined : { ...error }
    this.#protocolMismatch = protocolMismatch
    this.#updateWatch()
    if (changed) {
      this.#logger.debug('companion state: %s', state)
      this.#emit()
    }
  }

  #emit(): void {
    if (this.#disposed) return
    const status = this.status()
    for (const listener of [...this.#listeners]) {
      this.#guard('status listener', () => {
        listener(status)
      })
    }
  }

  /** 调用别人的代码时兜底：Host 里任何未捕获的异常都会让整个 dsh 退出。 */
  #guard(label: string, body: () => void): void {
    try {
      body()
    } catch (error) {
      this.#logger.warn('companion %s failed: %s', label, errorDetail(error))
    }
  }
}

function describe(info: ErrorInfo): string {
  return info.detail === undefined ? info.code : `${info.code} (${info.detail})`
}

/** 把请求失败转成 DaybookError（路由按错误码显示文案）。 */
function asDaybookError(error: unknown): DaybookError {
  if (error instanceof DaybookError) return error
  const info = toErrorInfo(error)
  const code = typeof (error as { info?: { code?: unknown } } | null)?.info?.code === 'string' ? (error as { info: ErrorInfo }).info.code : info.code
  const detail = (error as { info?: { detail?: unknown } } | null)?.info?.detail
  return isErrorCode(code) ? new DaybookError(code, typeof detail === 'string' ? detail : undefined) : new DaybookError('daybook/internal', info.detail)
}
