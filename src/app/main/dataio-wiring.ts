// 数据的导出、恢复与全量清除接到主进程（design-spec 11、8.2，需求 S-04、S-05）：data.export / data.restore / data.clear
// 三个渲染进程方法的处理函数，经这一个模块接线。领域部分在 domain/dataio.ts（只用 Node）；这里只做主进程这一侧的事：
// - 参数校验（方法白名单、来源窗口和「参数是普通对象」已由 dispatcher.ts 查过；这三个方法只有主窗口能调）；
// - 系统的保存、打开对话框（异步：主进程不用同步对话框，事件循环停住会被 Host 判为卡死，审查 SEC-18）；
//   保存对话框上再写一遍「文件可能含敏感工作内容」（S-04；界面在调用之前已经提示过，macOS 的保存面板顶部还能看到）；
// - 全量清除的确认词在主进程里核对（中文界面「清除」，英文界面「DELETE」，和界面用同一个文案键，两边不会不一致）；
// - 勾了删除运行时：先回复界面，再走退出流程（quit.ts 对 runtime-delete 的处理：写待删标记、发 bye、关闭；没有 Host 连着时
//   macOS、Linux 上自己先删 .ready 再删运行时，design-spec 5.2）。
// 这里不 import Electron（单测在普通 Node 里跑）：对话框由主程序经 DataIoShell.dialogs 提供，electronDialogs 只用 Electron 的类型。
// 接进主进程：入口 index.ts 里一行 wireDataIoInto(companion)，主程序的能力经 Companion.dataIoShell 取得（只给这一个模块）。

import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { OpenDialogOptions, OpenDialogReturnValue, SaveDialogOptions, SaveDialogReturnValue } from 'electron'
import type { AppHandler } from '../../shared/app-api.ts'
import { DaybookError } from '../../shared/errors.ts'
import type { Locale } from '../../shared/i18n/index.ts'
import { tUi } from '../../shared/i18n/ui.ts'
import type { DataKind, ReconcileInfo } from '../../shared/types.ts'
import { v } from '../../shared/validate.ts'
import type { Companion } from './companion.ts'
import { createDataIo, type DataIo, type DataIoEnv } from './domain/dataio.ts'
import { ensure, ensureEmpty } from './domain/params.ts'
import { errorCode, type CompanionLogger } from './logger.ts'
import type { CompanionPaths } from './paths.ts'
import type { QuitOutcome, QuitRequest } from './quit.ts'
import { runTask } from './tasks.ts'

/** 恢复用的工作线程入口，和主进程的 main.cjs 放在同一个目录（构建为单独的产物：工作线程里加载不了 electron）。 */
export const DATAIO_WORKER_FILE = 'dataio-worker.cjs'

export interface FileFilter {
  name: string
  extensions: string[]
}

/** 导出文件只有一种格式，对话框里只列 JSON。 */
const JSON_FILTERS: FileFilter[] = [{ name: 'JSON', extensions: ['json'] }]

export interface SaveFileRequest {
  title: string
  /** 写在保存面板顶部的提示（只有 macOS 显示）。 */
  message: string
  /** 建议的文件名，放在默认目录下。 */
  defaultName: string
  filters: FileFilter[]
}

export interface OpenFileRequest {
  title: string
  filters: FileFilter[]
  /** 选文件夹（换协作规则文件夹，V0.1.9）。 */
  directory?: boolean
}

/** 系统的保存、打开对话框（异步）。取消时返回 null。 */
export interface DataIoDialogs {
  saveFile(request: SaveFileRequest): Promise<string | null>
  openFile(request: OpenFileRequest): Promise<string | null>
}

/**
 * 主程序（companion.ts）提供给这三个方法的东西。数据库、偏好、草稿、Host 的连接都是主程序私有的，由它包成这几个函数：
 * - database / reopenDatabase：当前的连接；丢掉生成任务（按旧数据生成的结果和原文不留下来）→ 关闭 → 执行 between → 按迁移重开、
 *   重建领域服务、扩展的 databaseOpened 再跑一遍、更新 dataError（between 抛错时照样重开，再把错误抛出；正在退出时直接抛错；
 *   between 抛 keepsDatabaseClosed 认得的错误时不重开，错误记为 dataError）；
 * - setBusy：app.state.busy（发现文件的 busy 跟着它变）；
 * - dataChanged、reconcileNeeded：推给界面的 data.changed、reconcile.needed；
 * - resetPrefs：偏好换成默认值、注销开机自启、按默认值重新登记快捷键并推送状态；
 * - resetCaptureDraft：快速记录小窗的草稿换成空的（不落盘；companion.ts 另外重新加载小窗界面，界面里留着的输入一并清掉）；
 * - clearWebStorage：两个窗口共用的本地存储抹掉；
 * - requestQuit：退出流程（quit.ts）。
 * 主程序经 Companion.dataIoShell 给出这些（不含 workerFile、testing，那两个由 wireDataIoInto 的选项补上）。
 */
export interface DataIoShell {
  paths: Pick<CompanionPaths, 'home' | 'dbFile' | 'backupsDir' | 'draftsDir' | 'coachDir' | 'rulesDir' | 'runDir' | 'discoveryFile' | 'runtimeDir'>
  logger: CompanionLogger
  appVersion: string
  /** 主进程包所在的目录（__dirname，安装副本或 lib/app）。 */
  appDir: string
  now(): number
  timeZone(): string
  /** 界面当前的语言：确认词和对话框的文案按它取。 */
  locale(): Locale
  database(): DatabaseSync | null
  reopenDatabase(between: () => void): void
  setBusy(busy: boolean): void
  dataChanged(kinds: DataKind[]): void
  reconcileNeeded(info: ReconcileInfo): void
  resetPrefs(): void
  resetCaptureDraft(): void
  clearWebStorage(): Promise<void>
  requestQuit(request: QuitRequest): Promise<QuitOutcome>
  dialogs: DataIoDialogs
  /** 工作线程入口；默认是 appDir 下的 DATAIO_WORKER_FILE。单测指向 TypeScript 源文件。 */
  workerFile?: string | URL
  /** 只为单测：换掉临时目录、上限和超时。 */
  testing?: Partial<Pick<DataIoEnv, 'sockets' | 'maxRestoreBytes' | 'restoreTimeoutMs' | 'random'>> | undefined
}

export interface DataIoHandlers {
  'data.export': AppHandler<'data.export'>
  'data.restore': AppHandler<'data.restore'>
  'data.clear': AppHandler<'data.clear'>
}

const CLEAR_PARAMS = v.object({ confirmWord: v.string({ max: 200 }), resetPrefs: v.boolean(), deleteRuntime: v.boolean() })

/** 全量清除的确认词：和界面的「输入「{word}」确认」用同一个文案键（design-spec 11.3）。 */
export function confirmWordFor(locale: Locale): string {
  return tUi(locale, 'settings.data.clear.word')
}

/** 领域部分（domain/dataio.ts）用到的环境，由主程序提供的东西拼成。 */
export function dataIoEnv(shell: DataIoShell): DataIoEnv {
  const { paths, logger } = shell
  return {
    paths: {
      home: paths.home,
      dbFile: paths.dbFile,
      backupsDir: paths.backupsDir,
      draftsDir: paths.draftsDir,
      coachDir: paths.coachDir,
      rulesDir: paths.rulesDir,
      runDir: paths.runDir,
      discoveryFile: paths.discoveryFile,
      runtimeDir: paths.runtimeDir,
    },
    appVersion: shell.appVersion,
    now: () => shell.now(),
    timeZone: () => shell.timeZone(),
    log: logger,
    database: () => shell.database(),
    reopenDatabase: (between) => {
      shell.reopenDatabase(between)
    },
    setBusy: (busy) => {
      shell.setBusy(busy)
    },
    dataChanged: (kinds) => {
      shell.dataChanged(kinds)
    },
    reconcileNeeded: (info) => {
      shell.reconcileNeeded(info)
    },
    resetPrefs: () => {
      shell.resetPrefs()
    },
    resetCaptureDraft: () => {
      shell.resetCaptureDraft()
    },
    clearWebStorage: () => shell.clearWebStorage(),
    requestRuntimeDeletion: () => {
      // 先回复界面再退出（同 companion.ts 的 app.quit）：回复在处理函数返回之后才写出去，排到下一轮再开始收尾，
      // 不然窗口先关，界面那边的调用就以失败结束了。全量清除授权退出后删除运行时（5.2）。
      setTimeout(() => {
        runTask(logger, 'dataio-runtime-delete', () => shell.requestQuit({ kind: 'clear-runtime' }))
      }, 0)
    },
    workerFile: shell.workerFile ?? join(shell.appDir, DATAIO_WORKER_FILE),
    ...shell.testing,
  }
}

/**
 * 库正常打开时的恢复（domain/dataio.ts 的 restoreInPlace）在原来的连接上整体替换数据，连接本身没换。坑：扩展按连接缓存的服务
 * （ai-wiring.ts、gen-wiring.ts）还挂在这个连接上，reviews.ts、plans.ts 只在连接已关闭时拒绝写入生成结果（!db.isOpen）。
 * 恢复时在途的复盘、规划生成随后结束，就把按恢复前材料生成的结果写进恢复出来的数据（重新生成的还会给恢复出来的复盘添一个版本），
 * 恢复不再是全量替换（S-04）；恢复出来的 starting 对话也没经过 databaseOpened 的收尾。
 * 所以恢复成功后关库重开一次（between 什么都不做）：旧连接关闭，旧服务的写入被已有的 isOpen 判断挡住；生成任务丢掉、
 * 扩展的 databaseOpened 在新连接上再跑一遍（companion.ts 的 #reopenDatabase）。恢复写完到这里只隔着 restore 里同步的通知和几个微任务，
 * 中间没有宏任务，Host 的事件进不来，旧服务没有机会先写。restore 已经发过的 data.changed（全部）排在生成任务的「已取消」之前，
 * 换完连接再发一次，让界面最后看到的是「数据整体换了」（清除、库打不开时的恢复也是先换库、后通知）。
 * 临时做法：这一步该在 domain/dataio.ts 的 restore() 里、restoreInPlace 之后紧接着做（已提契约修改请求）；那边做了之后连接已经换过，
 * 这里什么都不做。走 restoreFresh 的恢复（库打不开，或者能打开但有坏页）本来就换了连接，也不用再做。
 */
function reopenAfterInPlaceRestore(shell: DataIoShell, before: DatabaseSync | null): void {
  if (before === null || shell.database() !== before) return
  try {
    shell.reopenDatabase(() => {})
  } catch (error) {
    // 只会是正在退出（between 什么都不做）：收尾马上关库，旧连接一样会关；数据已经恢复，结果照常回给界面
    shell.logger.warn('dataio.reopen-after-restore-failed', { error: errorCode(error) })
    return
  }
  // 刚提交的库重开不了几乎不可能；真打不开时状态里有原因（dataError），和 restoreFresh 一样如实报失败
  if (shell.database() === null) throw new DaybookError('daybook/restore/reopen-failed')
  shell.dataChanged(['all'])
}

/** 三个渲染进程方法的处理函数。主程序把它们并进方法表（优先于还没实现时的默认回复）。 */
export function wireDataIo(shell: DataIoShell, dataIo: DataIo = createDataIo(dataIoEnv(shell))): DataIoHandlers {
  return {
    'data.export': async (params) => {
      ensureEmpty(params)
      const locale = shell.locale()
      return await dataIo.export(defaultName => shell.dialogs.saveFile({
        title: tUi(locale, 'settings.data.export'),
        message: tUi(locale, 'settings.data.exportNotice'),
        defaultName,
        filters: JSON_FILTERS,
      }))
    },
    'data.restore': async (params) => {
      ensureEmpty(params)
      const locale = shell.locale()
      return await dataIo.restore(() => shell.dialogs.openFile({ title: tUi(locale, 'settings.data.restore.title'), filters: JSON_FILTERS }))
    },
    'data.clear': async (params) => {
      ensure(CLEAR_PARAMS, params)
      // 确认词在主进程里核对（11.3）：界面上的按钮在输对之前是灰的，这里再挡一次，不信任渲染进程
      if (params.confirmWord.trim() !== confirmWordFor(shell.locale())) {
        shell.logger.warn('dataio.clear-refused', { reason: 'confirm-word' })
        throw new DaybookError('daybook/clear/confirm-mismatch')
      }
      await dataIo.clear({ resetPrefs: params.resetPrefs, deleteRuntime: params.deleteRuntime })
      return {}
    },
  }
}

/** 接进主进程时补上的部分：工作线程入口（不给时是主进程包目录下的 DATAIO_WORKER_FILE）和只为单测的开关。 */
export type DataIoWiringOptions = Pick<DataIoShell, 'workerFile' | 'testing'>

/**
 * 入口 index.ts 里调用一次（和 wireAi、wireGen 并列，start 之前或之后都可以）：用主程序给的 DataIoShell 建好三个方法，
 * 经 Companion.extend 并进方法表，取代「还没实现」的默认回复。
 * 恢复之后另外关库重开一次（reopenAfterInPlaceRestore）：按连接缓存服务的是主程序里的扩展，所以这一步只加在接进主程序的这里，
 * wireDataIo 本身照 domain/dataio.ts 的约定不变（dataio 单测的环境也直接用它）。
 */
export function wireDataIoInto(companion: Companion, options: DataIoWiringOptions = {}): void {
  const shell: DataIoShell = { ...companion.dataIoShell(), ...options }
  const handlers = wireDataIo(shell)
  const restore = handlers['data.restore']
  companion.extend(() => ({
    handlers: {
      ...handlers,
      'data.restore': async (params) => {
        const before = shell.database()
        const result = await restore(params)
        if (result.restored) reopenAfterInPlaceRestore(shell, before)
        return result
      },
    },
  }))
}

export interface ElectronDialogDeps {
  /** dialog.showSaveDialog，已经绑好父窗口（主窗口；拿不到时不带父窗口）。 */
  showSaveDialog: (options: SaveDialogOptions) => Promise<SaveDialogReturnValue>
  showOpenDialog: (options: OpenDialogOptions) => Promise<OpenDialogReturnValue>
  /** 保存、打开对话框的默认目录（app.getPath('documents')）。 */
  defaultDir: () => string
}

/** 用 Electron 的 dialog 实现 DataIoDialogs（electron-platform.ts 把 dialog 和父窗口传进来；这里只用 Electron 的类型）。 */
export function electronDialogs(deps: ElectronDialogDeps): DataIoDialogs {
  return {
    saveFile: async (request) => {
      const result = await deps.showSaveDialog({
        title: request.title,
        message: request.message,
        defaultPath: join(deps.defaultDir(), request.defaultName),
        filters: request.filters,
        properties: ['createDirectory', 'showOverwriteConfirmation'],
      })
      return result.canceled || result.filePath === '' ? null : result.filePath
    },
    openFile: async (request) => {
      const result = await deps.showOpenDialog({
        title: request.title,
        // macOS 的打开面板不显示 title，选文件夹时把要做什么写在 message 里。
        ...(request.directory === true ? { message: request.title } : {}),
        defaultPath: deps.defaultDir(),
        filters: request.filters,
        properties: request.directory === true ? ['openDirectory', 'createDirectory'] : ['openFile'],
      })
      return result.canceled ? null : (result.filePaths[0] ?? null)
    },
  }
}
