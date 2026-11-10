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
import type { CompanionLogger } from './logger.ts'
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
}

/** 系统的保存、打开对话框（异步）。取消时返回 null。 */
export interface DataIoDialogs {
  saveFile(request: SaveFileRequest): Promise<string | null>
  openFile(request: OpenFileRequest): Promise<string | null>
}

/**
 * 主程序（companion.ts）提供给这三个方法的东西。数据库、偏好、草稿、Host 的连接都是主程序私有的，由它包成这几个函数：
 * - database / reopenDatabase：当前的连接；关闭 → 执行 between → 按迁移重开、重建领域服务、更新 dataError（between 抛错时照样重开，
 *   再把错误抛出；正在退出时直接抛错）；
 * - setBusy：app.state.busy（发现文件的 busy 跟着它变）；
 * - dataChanged、reconcileNeeded：推给界面的 data.changed、reconcile.needed；
 * - resetPrefs：偏好换成默认值、注销开机自启、按默认值重新登记快捷键并推送状态；
 * - resetCaptureDraft：快速记录小窗的草稿换成空的（不落盘；companion.ts 另外重新加载小窗界面，界面里留着的输入一并清掉）；
 * - requestQuit：退出流程（quit.ts）。
 * 主程序经 Companion.dataIoShell 给出这些（不含 workerFile、testing，那两个由 wireDataIoInto 的选项补上）。
 */
export interface DataIoShell {
  paths: Pick<CompanionPaths, 'home' | 'dbFile' | 'backupsDir' | 'draftsDir' | 'runDir' | 'discoveryFile' | 'runtimeDir'>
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
    requestRuntimeDeletion: () => {
      // 先回复界面再退出（同 companion.ts 的 app.quit）：回复在处理函数返回之后才写出去，排到下一轮再开始收尾，
      // 不然窗口先关，界面那边的调用就以失败结束了。退出的方式和 Host 的 app.quit { reason: 'runtime-delete' } 相同（5.2）。
      setTimeout(() => {
        runTask(logger, 'dataio-runtime-delete', () => shell.requestQuit({ kind: 'host', reason: 'runtime-delete' }))
      }, 0)
    },
    workerFile: shell.workerFile ?? join(shell.appDir, DATAIO_WORKER_FILE),
    ...shell.testing,
  }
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
 */
export function wireDataIoInto(companion: Companion, options: DataIoWiringOptions = {}): void {
  const handlers = wireDataIo({ ...companion.dataIoShell(), ...options })
  companion.extend(() => ({ handlers }))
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
        defaultPath: deps.defaultDir(),
        filters: request.filters,
        properties: ['openFile'],
      })
      return result.canceled ? null : (result.filePaths[0] ?? null)
    },
  }
}
