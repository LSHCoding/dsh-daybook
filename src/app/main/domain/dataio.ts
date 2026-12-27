// 导出、恢复与全量清除（design-spec 11、5.2，需求 S-04、S-05、T-05，验收 AT-25、AT-26、AT-30）。
// 只用 Node，不 import Electron：选文件的对话框、忙碌标记、数据库的关闭与重开、偏好重置、退出都由主进程注入
// （src/app/main/dataio-wiring.ts 接线），单测用真实的临时库和假的注入跑完整流程。
//
// 导出（11.1）：一个读事务里读出全部业务表 → makeExportFile → 写到用户选的路径（同目录临时文件 0600，写完再改名）。
// 恢复（11.2）：
//   1. 工作线程里读文件（上限 512 MB）、JSON.parse、checkExportFile；任何一步不过就拒绝，说明里不带文件内容，当前数据不动；
//   2. 整库体检（integrity_check，再和按迁移建出来的结构比一遍），通过了才 VACUUM INTO ? 把当前库备份到 backups/daybook-before-restore-<时间>-<随机>.db
//      （事务之外、绑定参数）；
//   3. 一个事务里清空业务表、写入文件里的行（对话一律停止共享）、重建全文索引；失败回滚，当前数据不变；
//   4. 文件里未结束的会话一律置为待核对（在同一个事务里写），提交后通知界面打开核对对话框。
//   库打不开（损坏、版本比代码新）时也能从导出文件恢复（7.1）：先在临时文件里建好恢复后的库，再把打不开的原文件挪进
//   backups/（不覆盖、不删除，红线 1），换上新库。库能打开、但体检没通过或第 2、3 步报损坏（有坏页）、报只读（文件头的写版本错了）时同样走这条路。
// 全量清除（11.3）：关闭数据库，删掉库文件（含 -wal、-shm），按迁移重建空库；删除 backups/ 下的全部文件、小窗草稿、
//   默认的协作规则文件夹（rules/，V0.1.9；用户自己指定的文件夹不碰）、
//   教练工作目录（coach/）里 Agent 写下的内容（先原子地挪到旁边的隔离目录再删，原地建回空目录，在工作线程里做；删不掉的留在隔离目录，
//   不打断后面的步骤，最后报 clear/incomplete）、残留的旧 socket；勾了偏好就恢复默认（含注销开机自启）；
//   勾了运行时且教练目录清干净了，就写待删标记，由主进程发 bye { reason: 'runtime-delete' } 后退出（5.2）。
// 导出、恢复和清除期间 app.state.busy 为 true（审查 SEC-18）；恢复和清除同一时间只做一件。
// 日志只记事件、错误码、数量和耗时；路径、文件内容、解析错误的 message 一律不记（第 14 节）。

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { basename } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { threadId, Worker } from 'node:worker_threads'
import { DaybookError, isErrorCode, type ErrorCode } from '../../../shared/errors.ts'
import { EXPORT_TABLES, makeExportFile, MAX_RESTORE_BYTES, ROUTINE_SINCE, type ExportData, type ExportFile } from '../../../shared/export-format.ts'
import { localDateOf } from '../../../shared/time.ts'
import type { DataKind, ReconcileInfo } from '../../../shared/types.ts'
import { openDatabase, tx } from '../store/db.ts'
import { ROUTINE_ASSIGN_PENDING_KEY, ROUTINE_PROJECT_KEY, TALK_CHAT_KEY, TALK_WRAPS_KEY } from '../store/schema.ts'
import type { DomainLog } from './context.ts'
import {
  CLEAR_DIR_REQUEST_KIND, clearDirectory, clearWorkingDirectory, ensurePrivateDir, errnoOf, isDatabaseDamaged, isDatabaseIntact,
  moveDatabaseFiles, newBackupPath, randomHex, removeDatabaseFiles, removeLeftoverRestores, RESTORING_INFIX, sqliteErrcode, vacuumInto,
  writeExportFile, writeRuntimeMarker, type ClearDirRequest, type DirectoryCleanup,
} from './dataio/files.ts'
import { PARSE_REQUEST_KIND, type ParseRequest } from './dataio/parse.ts'
import { removeStaleSockets, type SocketCleanupOptions } from './dataio/sockets.ts'
import { deleteBusinessRows, insertExportData, readExportData } from './dataio/tables.ts'
import type { ClearDirReply, WorkerReply } from './dataio/worker.ts'
import { sessionService } from './sessions.ts'
import { exec, one } from './sql.ts'

export { BACKUP_PREFIX, RUNTIME_DELETE_MARKER } from './dataio/files.ts'
export { exportFields, readExportData } from './dataio/tables.ts'
export type { WorkerReply } from './dataio/worker.ts'

/** 工作线程最长跑这么久（512 MB 的文件在慢机器上也够用），超时就结束它、按失败处理，不让 busy 一直挂着。 */
export const RESTORE_PARSE_TIMEOUT_MS = 10 * 60_000

export interface DataIoPaths {
  /** <dsh>/daybook。 */
  home: string
  /** data/daybook.db。 */
  dbFile: string
  backupsDir: string
  /** drafts/：快速记录小窗的草稿（清除时整个目录清空，连同原子写入可能留下的临时文件）。 */
  draftsDir: string
  /** coach/：教练会话的工作目录。Agent 经用户批准写下的文件可能带着记录原文，清除时清空内容、留着目录（11.3）。 */
  coachDir: string
  /** rules/：默认的协作规则文件夹（V0.1.9）。整个删掉，下次用到时重新放初始版本。 */
  rulesDir: string
  runDir: string
  /** run/companion.json：清除残留 socket 时据它认出当前在用的端点。 */
  discoveryFile: string
  runtimeDir: string
}

export interface DataIoEnv {
  paths: DataIoPaths
  /** 写进导出文件的小程序版本，也是新建库时记进 meta.max_app_version 的版本。 */
  appVersion: string
  now(): number
  /** 当前系统时区（导出文件的 timeZone、默认文件名里的日期）。 */
  timeZone(): string
  log: DomainLog
  /** 当前打开的数据库；打不开（AppStatus.dataError）时为 null。 */
  database(): DatabaseSync | null
  /**
   * 关闭数据库（领域服务随之不可用），执行 between，再按迁移重新打开 paths.dbFile、重建领域服务、更新 dataError。
   * between 抛错时照样重新打开，再把错误抛出（keepsDatabaseClosed 认得的错误除外：不打开，错误记为 dataError）。正在退出时直接抛错、什么都不做。
   */
  reopenDatabase(between: () => void): void
  /** app.state.busy 与发现文件的 busy（审查 SEC-18）。 */
  setBusy(busy: boolean): void
  /** 写入完成后通知界面（data.changed）。 */
  dataChanged(kinds: DataKind[]): void
  /** 有会话需要核对时通知界面打开核对对话框（9.7）。 */
  reconcileNeeded(info: ReconcileInfo): void
  /** 偏好换成默认值、注销开机自启、按默认值重新登记快捷键（11.3 第 3 步）。 */
  resetPrefs(): void
  /** 快速记录小窗的草稿换成空的、不落盘（草稿文件由清除流程删除，内存里的旧正文不能在下次呼出时回来）。 */
  resetCaptureDraft(): void
  /** 界面的本地存储抹掉（V0.1.9）：和 Agent 说话的输入框里没发出去的半句存在那里。 */
  clearWebStorage(): Promise<void>
  /** 请求删除运行时：发 bye { reason: 'runtime-delete' } 后退出（5.2）。clear 回复之前调用，调用方负责推迟到回复之后再退出。 */
  requestRuntimeDeletion(): void
  /** 工作线程的入口文件（构建后是 lib/app/dataio-worker.cjs，单测里是 dataio/worker.ts）。 */
  workerFile: string | URL
  /** 清除残留 socket 的选项（测试用来换掉临时目录和 $XDG_RUNTIME_DIR）。 */
  sockets?: Partial<Pick<SocketCleanupOptions, 'platform' | 'tmpdir' | 'xdgRuntimeDir' | 'uid' | 'probeTimeoutMs'>>
  maxRestoreBytes?: number
  restoreTimeoutMs?: number
  random?: (bytes: number) => string
}

export interface RestoreResult {
  restored: boolean
  backupPath: string | null
}

export interface ClearOptions {
  resetPrefs: boolean
  deleteRuntime: boolean
}

export interface DataIo {
  /** choosePath 收到建议的文件名，返回用户选定的路径；取消时返回 null。 */
  export(choosePath: (suggestedName: string) => Promise<string | null>): Promise<{ path: string | null }>
  /** chooseFile 返回用户选定的导出文件；取消时返回 null（不恢复，也不备份）。 */
  restore(chooseFile: () => Promise<string | null>): Promise<RestoreResult>
  clear(options: ClearOptions): Promise<void>
}

/** 读事务：一次导出看到的是同一个时刻的全部表。已经在事务里时直接读。 */
function readSnapshot<T>(db: DatabaseSync, read: () => T): T {
  if (db.isTransaction) return read()
  db.exec('BEGIN')
  let committed = false
  try {
    const result = read()
    db.exec('COMMIT')
    committed = true
    return result
  } finally {
    if (!committed) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // 事务已经没了（SQLite 自己回滚过）：不掩盖原来的错误
      }
    }
  }
}

function totalRows(data: ExportData): number {
  return EXPORT_TABLES.reduce((sum, table) => sum + data[table].length, 0)
}

/**
 * between 抛的这个错误表示原来的数据文件没能放回原位（restoreFresh 的回滚失败）：重开数据库的一方这次不能打开 paths.dbFile，
 * 否则 openDatabase 会在原位置新建一个空库。主进程（companion.ts）据此保持关闭、把错误记为 dataError。
 */
export function keepsDatabaseClosed(error: unknown): boolean {
  return error instanceof DaybookError && error.code === 'daybook/restore/original-moved'
}

/** 系统错误、SQLite 的错误：只取错误码，换成指定的业务错误；业务错误原样抛出。 */
function asDaybookError(error: unknown, code: ErrorCode): DaybookError {
  if (error instanceof DaybookError) return error
  return new DaybookError(code, errnoOf(error))
}

/** 恢复时跟着业务行一起写进 meta 的东西（V0.1.5 的默认项目「生活」）。 */
export interface RestoreMeta {
  /** 文件里的默认项目；不在恢复进来的项目里时按 null 处理。 */
  routineProjectId: string | null
  /** 文件早于结构版本 8 且有忙碌块：打「待挂」标记，打开数据库后把这些块挂到「生活」。 */
  routineAssignPending: boolean
}

/**
 * 从校验过的文件里取出 RestoreMeta。版本 8 之前的文件只有 task、busy 两种块，校验时 busy 已改名 routine，
 * 所以这时的日常块就是原来的忙碌块；版本 8 起没挂项目的日常块是用户自己的选择，不打标记（红线 1）。
 */
export function restoreMetaOf(file: Pick<ExportFile, 'schemaVersion' | 'routineProjectId' | 'data'>): RestoreMeta {
  return {
    routineProjectId: file.routineProjectId ?? null,
    routineAssignPending: file.schemaVersion < ROUTINE_SINCE && file.data.timeBlocks.some(block => block.kind === 'routine'),
  }
}

/**
 * 一次恢复的全部写库步骤（11.2 第 3、4 步），在一个事务里：清空业务表、按文件写入（对话停止共享、未结束的会话置为待核对）、
 * 重建全文索引、写 meta 里的默认项目和「待挂」标记。任何一步出错都回滚，库保持原样。外键检查推迟到提交时：文件里的行不一定「先被引用、后引用」
 * （例如互相依赖的行动建议），提交时仍有断裂的引用就整个回滚。
 * meta 一律按文件改写：原位恢复时库里的旧键指向的项目已经换掉了，留着会让默认项目悄悄变成「不挂项目」；
 * 文件里没有可用的默认项目时删掉键，打开数据库时 ensureRoutineProject 再建一个「生活」。
 */
export function replaceAllData(
  db: DatabaseSync,
  data: ExportData,
  meta: RestoreMeta = { routineProjectId: null, routineAssignPending: false },
): void {
  tx(db, () => {
    db.exec('PRAGMA defer_foreign_keys = ON')
    deleteBusinessRows(db)
    insertExportData(db, data)
    const routineProjectId = meta.routineProjectId !== null && data.projects.some(project => project.id === meta.routineProjectId)
      ? meta.routineProjectId
      : null
    if (routineProjectId === null) exec(db, 'DELETE FROM meta WHERE key = ?', ROUTINE_PROJECT_KEY)
    else exec(db, 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', ROUTINE_PROJECT_KEY, routineProjectId)
    if (meta.routineAssignPending) {
      exec(db, "INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value", ROUTINE_ASSIGN_PENDING_KEY)
    } else {
      exec(db, 'DELETE FROM meta WHERE key = ?', ROUTINE_ASSIGN_PENDING_KEY)
    }
    // 「收个尾」点过什么是对着原来那批数据说的
    exec(db, 'DELETE FROM meta WHERE key IN (?, ?)', TALK_WRAPS_KEY, TALK_CHAT_KEY)
  })
}

/** 导出时带上的默认项目：meta 里记的 ID（makeExportFile 再核对它在不在导出的项目里）。 */
function readRoutineProjectId(db: DatabaseSync): string | null {
  const value = one(db, 'SELECT value FROM meta WHERE key = ?', ROUTINE_PROJECT_KEY)?.['value']
  return typeof value === 'string' ? value : null
}

/** 当前在用的端点（发现文件里的）。读不到时为 null：清除残留 socket 时它会被探测为「连得上」而留下。 */
function readCurrentEndpoint(discoveryFile: string): string | null {
  try {
    const value: unknown = JSON.parse(readFileSync(discoveryFile, 'utf8'))
    const endpoint = typeof value === 'object' && value !== null ? (value as { endpoint?: unknown }).endpoint : undefined
    return typeof endpoint === 'string' ? endpoint : null
  } catch {
    return null
  }
}

/** 要写进库的内容：业务行加上 meta 里跟着恢复的键。 */
interface Restored {
  data: ExportData
  meta: RestoreMeta
}

interface Parsed extends Restored {
  threadId: number
}

export function createDataIo(env: DataIoEnv): DataIo {
  const { paths } = env
  const random = env.random ?? randomHex
  /** 恢复和清除互斥（选文件的对话框开着时也算）：清除会关掉并重建库，恢复写到一半的库不能被换掉。 */
  let exclusive: 'restore' | 'clear' | null = null
  /**
   * 正在进行的长操作数。导出可以和恢复同时进行（导出只读、读完才异步写文件），app.state.busy 只有一个开关：
   * 按计数开关，先结束的那个不能把还在进行的另一个的忙碌标记关掉。
   */
  let busyDepth = 0

  function requireDatabase(): DatabaseSync {
    const db = env.database()
    if (db === null || !db.isOpen) throw new DaybookError('daybook/db/unavailable')
    return db
  }

  function setBusy(busy: boolean): void {
    busyDepth += busy ? 1 : -1
    if (busy ? busyDepth !== 1 : busyDepth !== 0) return
    try {
      env.setBusy(busy)
    } catch (error) {
      env.log.warn('dataio.busy-failed', { error: errnoOf(error) })
    }
  }

  // ───────────────────────────── 导出 ─────────────────────────────

  async function exportAll(choosePath: (suggestedName: string) => Promise<string | null>): Promise<{ path: string | null }> {
    // 库打不开时不必让用户先选位置再告诉他导不出来
    requireDatabase()
    const path = await choosePath(`daybook-export-${localDateOf(env.now(), env.timeZone())}.json`)
    if (path === null) return { path: null }
    const db = requireDatabase()
    const started = performance.now()
    setBusy(true)
    try {
      const { data, routineProjectId } = readSnapshot(db, () => ({ data: readExportData(db), routineProjectId: readRoutineProjectId(db) }))
      const exportedAt = new Date(env.now()).toISOString()
      const text = `${JSON.stringify(makeExportFile({ data, exportedAt, timeZone: env.timeZone(), appVersion: env.appVersion, routineProjectId }))}\n`
      try {
        await writeExportFile(path, text)
      } catch (error) {
        env.log.warn('dataio.export-write-failed', { error: errnoOf(error) })
        throw new DaybookError('daybook/export/write-failed', errnoOf(error))
      }
      env.log.info('dataio.exported', { rows: totalRows(data), chars: text.length, ms: Math.round(performance.now() - started) })
      return { path }
    } finally {
      setBusy(false)
    }
  }

  // ───────────────────────────── 恢复 ─────────────────────────────

  /**
   * 起一个工作线程做一件事，取它发回的第一条消息（read 把消息变成结果，认不出时返回错误）。
   * 起不来、没发结果就退出、超时都以错误结束，不让 busy 一直挂着。
   */
  function runInWorker<T>(request: ParseRequest | ClearDirRequest, read: (message: unknown) => T | DaybookError): Promise<T> {
    return new Promise((resolve, reject) => {
      let worker: Worker
      try {
        worker = new Worker(env.workerFile, { workerData: request })
      } catch (error) {
        env.log.warn('dataio.worker-failed', { error: errnoOf(error) })
        reject(new DaybookError('daybook/restore/failed', 'worker'))
        return
      }
      let settled = false
      const settle = (outcome: T | DaybookError): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (outcome instanceof DaybookError) reject(outcome)
        else resolve(outcome)
      }
      const timer = setTimeout(() => {
        settle(new DaybookError('daybook/restore/failed', 'timeout'))
        worker.terminate().catch(() => undefined)
      }, env.restoreTimeoutMs ?? RESTORE_PARSE_TIMEOUT_MS)
      worker.on('error', (error) => {
        // 工作线程起不来（入口文件不在）、内存不够：只记错误码，message 可能引用文件内容
        env.log.warn('dataio.worker-failed', { error: errnoOf(error) })
        settle(new DaybookError(errnoOf(error) === 'ERR_WORKER_OUT_OF_MEMORY' ? 'daybook/restore/too-large' : 'daybook/restore/failed', 'worker'))
      })
      // Node 发出 exit 之前会先送完工作线程发来的消息（lib/internal/worker.js 退出时先清空消息端口）：exit 先于结果到达，线程就是没发结果就退出的
      worker.on('exit', () => {
        settle(new DaybookError('daybook/restore/failed', 'worker'))
      })
      worker.on('message', (message: unknown) => {
        settle(read(message))
      })
    })
  }

  /** 在工作线程里读文件、解析、校验（11.2 第 1 步）。不合格时以对应的 restore 错误拒绝，说明里只有位置，没有内容。 */
  function parseInWorker(file: string): Promise<Parsed> {
    const request: ParseRequest = { kind: PARSE_REQUEST_KIND, file, maxBytes: env.maxRestoreBytes ?? MAX_RESTORE_BYTES }
    return runInWorker<Parsed>(request, (message) => {
      const reply = message as Partial<WorkerReply> | null
      if (reply?.ok === true && reply.file !== undefined && typeof reply.threadId === 'number') {
        return { data: reply.file.data, meta: restoreMetaOf(reply.file), threadId: reply.threadId }
      }
      if (reply?.ok === false && isErrorCode(reply.code) && typeof reply.detail === 'string') return new DaybookError(reply.code, reply.detail)
      return new DaybookError('daybook/restore/failed', 'worker')
    })
  }

  /**
   * 清空教练工作目录（11.3 第 2 步）：放在工作线程里。Agent 在这里装过依赖时动辄上万个文件，同步删会占住主进程的事件循环。
   * 坑：不能换成主线程上的 fs.promises.rm，它按路径逐级往下走，超过 PATH_MAX 的目录树报 ENAMETOOLONG（Electron 44 内置 Node 实测），
   * rmSync 删得掉，放进工作线程同样不碍主进程。
   * 工作线程起不来时退回主线程同步删，清除不能因此少删；超时说明它还在删，不再开第二份，按删不掉报告。
   */
  async function clearCoachDirectory(): Promise<DirectoryCleanup & { thread: number }> {
    const request: ClearDirRequest = { kind: CLEAR_DIR_REQUEST_KIND, dir: paths.coachDir }
    try {
      return await runInWorker(request, (message) => {
        const reply = message as Partial<ClearDirReply> | null
        if (typeof reply?.removed !== 'number' || typeof reply.failed !== 'number' || typeof reply.threadId !== 'number') {
          return new DaybookError('daybook/restore/failed', 'worker')
        }
        return { removed: reply.removed, failed: reply.failed, error: reply.error ?? null, thread: reply.threadId }
      })
    } catch (error) {
      if (error instanceof DaybookError && error.detail === 'timeout') return { removed: 0, failed: 1, error: 'timeout', thread: threadId }
      return { ...clearWorkingDirectory(paths.coachDir), thread: threadId }
    }
  }

  /** 会话核对的信息（文件里有未结束的会话时，它已在写入的事务里置为待核对）。按恢复后的库现查。 */
  function notifyReconcile(): void {
    const db = env.database()
    if (db === null) return
    try {
      const sessions = sessionService({ db, now: () => env.now(), tz: () => env.timeZone(), emit: () => {}, log: env.log })
      const info = sessions.pendingReconcile()
      if (info !== null) env.reconcileNeeded(info)
    } catch (error) {
      env.log.warn('dataio.reconcile-check-failed', { error: errnoOf(error) })
    }
  }

  /** 删掉用不上的库文件（半份备份、临时库）。删不掉也不影响当前数据，留着的全量清除时一并删掉；不能让这里的错误盖掉真正的失败原因。 */
  function discardDatabase(file: string): void {
    try {
      removeDatabaseFiles(file)
    } catch {
      // 见上
    }
  }

  /**
   * 库正常打开时：先整库体检，再备份（VACUUM INTO），再在同一个连接上整体替换。
   * 坑：库能打开不代表没坏（只有读到那一页才报错，启动时 dataError 为空）。在坏库上恢复要么永远走不通（应用内只剩全量清除），
   * 要么报成功、坏页还留着，所以体检没通过就改走 restoreFresh：原文件连同 -wal、-shm 挪进 backups/（不删、不覆盖，红线 1），换上新库。
   * 体检放在 VACUUM 之前：坏库上做出来的副本用不上，restoreFresh 失败后再试还会一份份堆在 backups/ 里。
   * 体检通过之后 VACUUM、替换仍可能报损坏（这期间才坏的页）或只读（文件头的写版本错了，见 isDatabaseDamaged），同样走这条路；
   * 其他错误照旧报失败，当前数据不动。
   * 走了 restoreFresh 之后传进来的 db 已经关闭，不能再用。
   * 坑：运行中库文件被外部删掉时，连接还握着已删除的 inode，体检和 VACUUM 都正常，往这个连接里写的恢复结果重开就没了。
   * 所以 VACUUM 之后看一眼文件还在不在，不在就换新库；这时只有刚做的 VACUUM 副本存着原来的数据，restoreFresh 没东西可挪，备份路径用这份。
   */
  function restoreInPlace(db: DatabaseSync, restored: Restored): string | null {
    ensurePrivateDir(paths.backupsDir)
    let intact: boolean
    try {
      intact = isDatabaseIntact(db)
    } catch (error) {
      env.log.warn('dataio.integrity-check-failed', { error: errnoOf(error), sqlite: sqliteErrcode(error) })
      throw asDaybookError(error, 'daybook/restore/failed')
    }
    if (!intact) {
      env.log.warn('dataio.database-damaged')
      return restoreFresh(restored)
    }
    const backupPath = newBackupPath(paths.backupsDir, env.now(), random)
    try {
      vacuumInto(db, backupPath)
    } catch (error) {
      discardDatabase(backupPath)
      env.log.warn('dataio.backup-failed', { error: errnoOf(error), sqlite: sqliteErrcode(error) })
      if (isDatabaseDamaged(error)) return restoreFresh(restored)
      throw asDaybookError(error, 'daybook/restore/failed')
    }
    if (!existsSync(paths.dbFile)) {
      env.log.warn('dataio.database-file-missing')
      return restoreFresh(restored) ?? backupPath
    }
    try {
      replaceAllData(db, restored.data, restored.meta)
    } catch (error) {
      env.log.warn('dataio.restore-rolled-back', { error: errnoOf(error), sqlite: sqliteErrcode(error) })
      if (!isDatabaseDamaged(error)) throw asDaybookError(error, 'daybook/restore/failed')
      // 坑：这份 VACUUM 副本不能删。它是页坏掉之前读出来的，原文件这时可能已经读不全，导出之后写的内容只有副本里是完整的，
      // 所以备份路径给副本；原文件也由 restoreFresh 挪进 backups/ 留着（红线 1）。restoreFresh 失败时原库还在原位，副本照旧留着（同普通的替换失败）
      restoreFresh(restored)
    }
    return backupPath
  }

  /**
   * 库打不开时（7.1「从导出文件恢复」）：先在 data/ 下的临时库里按迁移建表、写入，确认没问题再换上。
   * 原来打不开的文件挪进 backups/（不覆盖、不删除），这就是这次恢复前的备份；原来就没有库文件时返回 null。
   */
  function restoreFresh(restored: Restored): string | null {
    const temp = `${paths.dbFile}${RESTORING_INFIX}${random(4)}`
    try {
      const fresh = openDatabase(temp, { appVersion: env.appVersion })
      try {
        replaceAllData(fresh, restored.data, restored.meta)
      } finally {
        fresh.close()
      }
    } catch (error) {
      discardDatabase(temp)
      env.log.warn('dataio.restore-build-failed', { error: error instanceof DaybookError ? error.code : errnoOf(error) })
      // 坑：openDatabase 报的 daybook/db/unavailable 说的是临时库，detail 里还带它的绝对路径；原样抛出去，界面会说「数据文件无法打开」，
      // 而当前的库一直开着、数据没动
      if (error instanceof DaybookError) throw new DaybookError('daybook/restore/failed', 'build')
      throw asDaybookError(error, 'daybook/restore/failed')
    }
    let backupPath: string | null = null
    try {
      env.reopenDatabase(() => {
        ensurePrivateDir(paths.backupsDir)
        const moved = moveDatabaseFiles(paths.dbFile, newBackupPath(paths.backupsDir, env.now(), random))
        try {
          moveDatabaseFiles(temp, paths.dbFile)
        } catch (error) {
          // 新库换不上：把挪走的原文件放回去
          if (moved !== null) {
            try {
              moveDatabaseFiles(moved, paths.dbFile)
            } catch (rollbackError) {
              // 坑：放回去也失败（Windows 上杀毒、索引程序短暂占用文件）时原位置是空的。照常重开会在原位置新建空库，
              // 界面显示空数据，错误提示还说「当前数据没有改变」。这里抛专用错误：重开方据此不新建库（见 keepsDatabaseClosed），
              // 原文件完好地留在 backups/ 里，用户把它找回来（红线 1：不静默丢失）
              env.log.warn('dataio.restore-rollback-failed', { error: errnoOf(rollbackError) })
              throw new DaybookError('daybook/restore/original-moved', basename(moved))
            }
          }
          throw error
        }
        backupPath = moved
      })
    } catch (error) {
      discardDatabase(temp)
      env.log.warn('dataio.restore-swap-failed', { error: errnoOf(error) })
      throw asDaybookError(error, 'daybook/restore/failed')
    }
    // 换上的库是刚建好、刚关闭的，打不开几乎不可能；真打不开时状态里有原因，这里如实报失败
    if (env.database() === null) throw new DaybookError('daybook/restore/reopen-failed')
    return backupPath
  }

  async function restore(chooseFile: () => Promise<string | null>): Promise<RestoreResult> {
    if (exclusive !== null) throw new DaybookError('daybook/restore/failed', 'busy')
    exclusive = 'restore'
    try {
      const file = await chooseFile()
      if (file === null) return { restored: false, backupPath: null }
      const started = performance.now()
      setBusy(true)
      try {
        const before = env.database()
        let parsed: Parsed
        try {
          parsed = await parseInWorker(file)
        } catch (error) {
          const failure = asDaybookError(error, 'daybook/restore/failed')
          env.log.warn('dataio.restore-rejected', { code: failure.code })
          throw failure
        }
        let backupPath: string | null
        if (before === null) {
          // 解析之前库就打不开：换一个新建的库
          backupPath = restoreFresh(parsed)
        } else {
          // 解析期间库被关掉或换掉了（正在退出、刚做了清除）：放弃，不往别的库里写
          if (env.database() !== before || !before.isOpen) throw new DaybookError('daybook/restore/failed', 'closed')
          backupPath = restoreInPlace(before, parsed)
        }
        env.log.info('dataio.restored', {
          rows: totalRows(parsed.data),
          // 按结果判断：库有坏页时 restoreInPlace 也会换新库（before 不为 null）
          fresh: env.database() !== before,
          thread: parsed.threadId,
          ms: Math.round(performance.now() - started),
        })
        env.dataChanged(['all'])
        notifyReconcile()
        return { restored: true, backupPath }
      } finally {
        setBusy(false)
      }
    } finally {
      exclusive = null
    }
  }

  // ───────────────────────────── 全量清除 ─────────────────────────────

  async function clear(options: ClearOptions): Promise<void> {
    if (exclusive !== null) throw new DaybookError('daybook/internal', 'busy')
    exclusive = 'clear'
    setBusy(true)
    let coach: DirectoryCleanup & { thread: number } = { removed: 0, failed: 0, error: null, thread: threadId }
    try {
      // 1. 关闭数据库，删掉库文件（含 -wal、-shm，以及恢复时可能留下的临时库），按迁移重建空库（11.3 第 1 步）
      try {
        env.reopenDatabase(() => {
          removeDatabaseFiles(paths.dbFile)
          removeLeftoverRestores(paths.dbFile)
        })
      } catch (error) {
        env.log.warn('dataio.clear-db-failed', { error: errnoOf(error) })
        throw asDaybookError(error, 'daybook/db/write-failed')
      }
      let backups: number
      let sockets: { removed: number }
      try {
        // 2. 恢复前的自动备份、小窗草稿（先换掉内存里的，再删文件）、默认的规则文件夹、教练工作目录里的文件、残留的旧 socket。
        // 教练目录 Agent 写得到，可能有删不掉的条目（不可变标记、别的进程还在写）：这一步不抛错，后面的步骤照做，全部做完再如实报告
        backups = clearDirectory(paths.backupsDir)
        env.resetCaptureDraft()
        clearDirectory(paths.draftsDir)
        await env.clearWebStorage()
        // 默认文件夹本身是链接时 rmSync 只删链接，指过去的内容不动。
        rmSync(paths.rulesDir, { recursive: true, force: true })
        coach = await clearCoachDirectory()
        sockets = await removeStaleSockets({ runDir: paths.runDir, current: readCurrentEndpoint(paths.discoveryFile), ...env.sockets })
        // 3. 偏好（连同开机自启）
        if (options.resetPrefs) env.resetPrefs()
        // 4. 运行时：先写待删标记（Host 下次启动时也认得它），退出由调用方在回复界面之后发起（5.2）。
        // 坑：教练目录没清干净时不写。这时小程序不退出，标记留着的话，Host 重启后的 ensure() 看到运行时在用，保留运行时却删掉标记，
        // 用户以为待删的运行时就再也不删了。让用户处理完再清除一次，运行时一起删
        if (options.deleteRuntime && coach.failed === 0) writeRuntimeMarker(paths.runtimeDir)
      } catch (error) {
        // 库已经清空了，后面某一步没做完：如实报错（系统错误只取错误码，message 里有路径），界面照常刷新
        env.log.warn('dataio.clear-step-failed', { error: errnoOf(error) })
        env.dataChanged(['all'])
        throw asDaybookError(error, 'daybook/internal')
      }
      if (coach.failed > 0) env.log.warn('dataio.clear-coach-incomplete', { removed: coach.removed, failed: coach.failed, error: coach.error })
      env.log.info('dataio.cleared', {
        backups,
        coach: coach.removed,
        coachFailed: coach.failed,
        coachThread: coach.thread,
        sockets: sockets.removed,
        prefs: options.resetPrefs,
        runtime: options.deleteRuntime && coach.failed === 0,
        db: env.database() !== null,
      })
      env.dataChanged(['all'])
    } finally {
      setBusy(false)
      exclusive = null
    }
    // 删不掉的文件要让用户看到：这时不自动退出（退出会把这条提示一起关掉），也没写待删标记，运行时等用户处理完再清除一次时删除
    if (coach.failed > 0) throw new DaybookError('daybook/clear/incomplete', coach.error ?? undefined)
    if (options.deleteRuntime) env.requestRuntimeDeletion()
  }

  return { export: exportAll, restore, clear }
}
