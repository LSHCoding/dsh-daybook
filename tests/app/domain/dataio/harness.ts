// dataio 单测的环境：临时数据目录（按 companionPaths 的布局）里的真实库、真实的工作线程（直接跑 TypeScript 源文件），
// 加上一个照主程序（companion.ts）约定实现的 DataIoShell：重开数据库时关闭连接、执行 between、按迁移重开并重建领域服务。
// 日志同时写进数据目录里的 companion.log（全量清除后检查「数据目录下任何文件都没有哨兵」时把日志也算进去）和内存。

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import {
  dataIoEnv, wireDataIo, type DataIoDialogs, type DataIoHandlers, type DataIoShell, type OpenFileRequest, type SaveFileRequest,
} from '../../../../src/app/main/dataio-wiring.ts'
import { createDataIo, keepsDatabaseClosed, type DataIo } from '../../../../src/app/main/domain/dataio.ts'
import { createDomain, type Domain } from '../../../../src/app/main/domain/index.ts'
import { FileLogger, type CompanionLogger, type LogFields } from '../../../../src/app/main/logger.ts'
import { companionPaths, type CompanionPaths } from '../../../../src/app/main/paths.ts'
import type { QuitRequest } from '../../../../src/app/main/quit.ts'
import { openDatabase } from '../../../../src/app/main/store/db.ts'
import { toErrorInfo, type ErrorInfo } from '../../../../src/shared/errors.ts'
import type { Locale } from '../../../../src/shared/i18n/index.ts'
import type { DataKind, ReconcileInfo } from '../../../../src/shared/types.ts'
import { MemoryLogger } from '../../main/infra/helpers.ts'

export const WORKER_SOURCE = fileURLToPath(new URL('../../../../src/app/main/domain/dataio/worker.ts', import.meta.url))
export const APP_VERSION = '0.1.0'
/** 上海时间 2026-11-11 09:00。 */
export const START = Date.UTC(2026, 10, 11, 1, 0)

class TeeLogger implements CompanionLogger {
  constructor(private readonly targets: readonly CompanionLogger[]) {}

  info(event: string, fields?: LogFields): void {
    for (const target of this.targets) target.info(event, fields)
  }

  warn(event: string, fields?: LogFields): void {
    for (const target of this.targets) target.warn(event, fields)
  }

  error(event: string, fields?: LogFields): void {
    for (const target of this.targets) target.error(event, fields)
  }
}

export interface FakeDialogs extends DataIoDialogs {
  /** 下一次保存、打开对话框返回的路径（null 表示用户取消）。 */
  savePath: string | null
  openPath: string | null
  saveRequests: SaveFileRequest[]
  openRequests: OpenFileRequest[]
  /** 打开对话框之前等它（测试用来把恢复卡在「选文件」这一步）。 */
  openGate: Promise<void> | null
}

export interface HarnessOptions {
  /** 起始时就有的库。传 false 表示数据目录里不建库（或者自己先放一个坏文件，见 brokenDb）。 */
  openDb?: boolean
  locale?: Locale
  /** 数据目录的父目录（测试路径里带单引号时用）。 */
  parent?: string
  /** 数据目录名。 */
  name?: string
  testing?: DataIoShell['testing']
  workerFile?: string | URL
}

export class DataIoHarness implements DataIoShell {
  readonly root: string
  readonly home: string
  readonly paths: CompanionPaths
  readonly appVersion = APP_VERSION
  readonly appDir: string
  readonly memory = new MemoryLogger()
  readonly logger: CompanionLogger
  readonly clock = { now: START, tz: 'Asia/Shanghai' }
  readonly busy: boolean[] = []
  readonly changed: DataKind[][] = []
  readonly reconciles: ReconcileInfo[] = []
  readonly quits: QuitRequest[] = []
  readonly dialogs: FakeDialogs
  readonly workerFile: string | URL
  readonly testing: DataIoShell['testing']
  prefsResets = 0
  draftResets = 0
  webStorageClears = 0
  reopens = 0
  closing = false
  localeValue: Locale
  dataError: ErrorInfo | null = null
  /** 忙碌标记变化时调用（测试用来在恢复进行到一半时插一脚）。 */
  onBusy: ((busy: boolean) => void) | null = null
  db: DatabaseSync | null = null
  domain: Domain | null = null
  readonly dataIo: DataIo
  readonly handlers: DataIoHandlers

  constructor(options: HarnessOptions = {}) {
    this.root = mkdtempSync(join(options.parent ?? tmpdir(), 'daybook-dataio-'))
    this.home = join(this.root, options.name ?? 'daybook')
    this.paths = companionPaths(this.home)
    this.appDir = join(this.home, 'app', `${APP_VERSION}-aaaaaaaaaaaa`)
    this.logger = new TeeLogger([new FileLogger({ dir: this.paths.logsDir }), this.memory])
    this.localeValue = options.locale ?? 'zh'
    this.workerFile = options.workerFile ?? WORKER_SOURCE
    // 清除残留 socket 时只查测试自己的临时目录，不碰这台机器上真的 $TMPDIR、$XDG_RUNTIME_DIR
    mkdirSync(join(this.root, 'tmp'), { mode: 0o700 })
    this.testing = { ...options.testing, sockets: { tmpdir: join(this.root, 'tmp'), xdgRuntimeDir: '', ...options.testing?.sockets } }
    const dialogs: FakeDialogs = {
      savePath: null,
      openPath: null,
      saveRequests: [],
      openRequests: [],
      openGate: null,
      saveFile: (request) => {
        dialogs.saveRequests.push(request)
        return Promise.resolve(dialogs.savePath)
      },
      openFile: async (request) => {
        dialogs.openRequests.push(request)
        if (dialogs.openGate !== null) await dialogs.openGate
        return dialogs.openPath
      },
    }
    this.dialogs = dialogs
    if (options.openDb !== false) this.#open()
    this.dataIo = createDataIo(dataIoEnv(this))
    this.handlers = wireDataIo(this, this.dataIo)
  }

  /** 领域服务（库打不开时抛错）。 */
  get s(): Domain['services'] {
    if (this.domain === null) throw new Error('database is not open')
    return this.domain.services
  }

  now(): number {
    return this.clock.now
  }

  timeZone(): string {
    return this.clock.tz
  }

  locale(): Locale {
    return this.localeValue
  }

  database(): DatabaseSync | null {
    return this.db
  }

  /** 和主程序的约定一样：关闭 → between → 按迁移重开（between 抛错时照样重开，再抛出）；正在退出时直接抛错。 */
  reopenDatabase(between: () => void): void {
    if (this.closing) throw new Error('quitting')
    this.reopens++
    this.#close()
    let failure: unknown = null
    try {
      between()
    } catch (error) {
      failure = error
    }
    // 和主程序一样：原文件没能放回原位时不重开（重开会在原位置新建空库），错误记为 dataError
    if (failure !== null && keepsDatabaseClosed(failure)) this.dataError = toErrorInfo(failure)
    else this.#open()
    if (failure !== null) throw failure
  }

  setBusy(busy: boolean): void {
    this.busy.push(busy)
    this.onBusy?.(busy)
  }

  dataChanged(kinds: DataKind[]): void {
    this.changed.push(kinds)
  }

  reconcileNeeded(info: ReconcileInfo): void {
    this.reconciles.push(info)
  }

  resetPrefs(): void {
    this.prefsResets++
  }

  resetCaptureDraft(): void {
    this.draftResets++
  }

  clearWebStorage(): Promise<void> {
    this.webStorageClears++
    return Promise.resolve()
  }

  requestQuit(request: QuitRequest): Promise<'quit'> {
    this.quits.push(request)
    return Promise.resolve('quit')
  }

  /** 主程序退出时关闭数据库（测试「解析期间库被关掉」）。 */
  closeForQuit(): void {
    this.closing = true
    this.#close()
  }

  close(): void {
    this.#close()
    rmSync(this.root, { recursive: true, force: true })
  }

  #open(): void {
    try {
      const db = openDatabase(this.paths.dbFile, { appVersion: APP_VERSION })
      this.db = db
      this.domain = createDomain({
        db,
        now: () => this.clock.now,
        tz: () => this.clock.tz,
        emit: () => {},
        log: { info: () => {}, warn: () => {}, error: () => {} },
      })
      this.dataError = null
    } catch (error) {
      this.db = null
      this.domain = null
      this.dataError = toErrorInfo(error)
    }
  }

  #close(): void {
    const db = this.db
    this.db = null
    this.domain = null
    if (db?.isOpen === true) db.close()
  }
}
