// 数据库的打开、迁移与事务（design-spec 7.1）。只用 Node 内置的 node:sqlite（D3），不 import Electron，单测在普通 Node 里跑。
//
// 打开失败的处理（红线 1）：任何一步出错都关闭连接、抛 daybook/db/unavailable（结构版本比代码新时抛 daybook/db/too-new），
// 绝不新建空库覆盖原文件。SQLite 遇到不是数据库的文件会报 SQLITE_NOTADB 而不是改写它；
// 我们自己的预创建只用 'wx'（文件已存在就失败），所以已有文件的内容不会被动到。

import { chmodSync, closeSync, existsSync, mkdirSync, openSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DaybookError } from '../../../shared/errors.ts'
import { MIGRATIONS, SCHEMA_VERSION } from './schema.ts'

export { SCHEMA_VERSION } from './schema.ts'

export interface OpenDatabaseOptions {
  /** 记进 meta.max_app_version 的小程序版本；不传就不记（单测、数据生成脚本）。 */
  appVersion?: string
  /** 只为单测覆盖 macOS 分支；默认 process.platform。 */
  platform?: NodeJS.Platform
}

/** 打开（必要时创建并迁移）数据库。失败时抛 DaybookError，连接已关闭。 */
export function openDatabase(file: string, options: OpenDatabaseOptions = {}): DatabaseSync {
  try {
    prepareFile(file)
  } catch (error) {
    throw unavailable(error)
  }
  let db: DatabaseSync
  try {
    db = new DatabaseSync(file)
  } catch (error) {
    throw unavailable(error)
  }
  try {
    initialize(db, options.platform ?? process.platform)
    if (options.appVersion !== undefined) recordAppVersion(db, options.appVersion)
  } catch (error) {
    try {
      db.close()
    } catch {
      // 关闭失败不掩盖原因
    }
    throw error instanceof DaybookError ? error : unavailable(error)
  }
  return db
}

/** 父目录 0700、文件 0600（审查 SEC-10）。文件不存在时先以 0600 创建空文件，再交给 SQLite 初始化。 */
function prepareFile(file: string): void {
  const dir = dirname(file)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // mkdir 的 mode 会被 umask 打折扣，显式再设一次
    chmodSync(dir, 0o700)
  }
  try {
    closeSync(openSync(file, 'wx', 0o600))
  } catch (error) {
    if (!isErrnoCode(error, 'EEXIST')) throw error
  }
  try {
    // 已有文件权限偏宽时收紧（SQLite 新建 -wal、-shm 时沿用主文件的权限）。只去掉组和其他用户的位，
    // 不给本来没有的权限；不是普通文件（比如路径指向目录）时不动它，交给 SQLite 报错
    const stat = statSync(file)
    if (stat.isFile() && (stat.mode & 0o077) !== 0) chmodSync(file, stat.mode & 0o700)
  } catch {
    // Windows 等平台上 chmod 只影响只读位，失败也不影响打开
  }
}

function initialize(db: DatabaseSync, platform: NodeJS.Platform): void {
  // 先设忙等待：文件被别的进程锁住时等 5 秒再报错，而不是立刻失败
  db.exec('PRAGMA busy_timeout = 5000')
  // 先读结构版本再做任何会写文件头的事：比代码新的库原样不动（5.3「数据库版本护栏」）；
  // 不是数据库的文件在这一步就报 SQLITE_NOTADB
  const version = userVersion(db)
  if (version > SCHEMA_VERSION) throw tooNew(db, version)
  if (version === 0 && hasForeignSchema(db)) {
    // user_version 为 0 却已经有表：不是 daybook 建的库，不往里面建表
    throw new DaybookError('daybook/db/unavailable', 'unrecognized schema')
  }
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA secure_delete = ON')
  if (platform === 'darwin') {
    // macOS 的 fsync 不刷磁盘缓存，要 F_FULLFSYNC 才算真正落盘（审查 API G-16）
    db.exec('PRAGMA fullfsync = ON')
    db.exec('PRAGMA checkpoint_fullfsync = ON')
  }
  migrate(db, version)
}

function migrate(db: DatabaseSync, version: number): void {
  if (version === SCHEMA_VERSION) return
  // SQLite 在事务里切换 foreign_keys 不生效。重建表时关闭外键动作，避免 DROP TABLE 删除或清空子表引用。
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    for (let next = version + 1; next <= SCHEMA_VERSION; next++) {
      const step = MIGRATIONS[next - 1]
      if (step === undefined) throw new DaybookError('daybook/internal', `missing migration ${next}`)
      tx(db, () => {
        step(db)
        if (db.prepare('PRAGMA foreign_key_check').get() !== undefined) {
          throw new DaybookError('daybook/db/unavailable', `foreign key violation in migration ${next}`)
        }
        // PRAGMA 不能绑定参数；next 是代码里的整数
        db.exec(`PRAGMA user_version = ${next}`)
      })
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }
}

function userVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get()
  const value = row?.['user_version']
  return typeof value === 'number' ? value : Number(value ?? 0)
}

function hasForeignSchema(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get()
  return Number(row?.['n'] ?? 0) > 0
}

/** sqlite_schema 的内容，不含根页号（同样的结构在不同的库里根页不同）。 */
function schemaText(db: DatabaseSync): string {
  return JSON.stringify(db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all())
}

/**
 * 这个库的结构和按迁移建出来的是否完全一样（恢复前的体检用，审查 S3-data-1）。
 * 坑：建表语句是存在 sqlite_schema 里的普通文本，错一个字符往往还能解析，integrity_check 照样报 ok，要到用上那一列才报 no such column；
 * 这种库每次整体替换都失败，或者报成功、坏语句留在库里。只有和正确的结构比才看得出来。
 * 比出不同（包括 SQLite 升级后 FTS5 影子表的建表语句变了这类误报）的代价只是这次恢复换一个新库、原文件进 backups/，数据本来就要整体替换。
 */
export function schemaMatchesMigrations(db: DatabaseSync): boolean {
  const fresh = new DatabaseSync(':memory:')
  try {
    migrate(fresh, 0)
    return schemaText(db) === schemaText(fresh)
  } finally {
    fresh.close()
  }
}

function tooNew(db: DatabaseSync, version: number): DaybookError {
  let maxApp: string | null = null
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'max_app_version'").get()
    const value = row?.['value']
    if (typeof value === 'string') maxApp = value
  } catch {
    // 更新版本的库可能没有 meta 表或结构不同，读不到就只报结构版本
  }
  return new DaybookError('daybook/db/too-new', maxApp === null ? `schema ${version}` : `schema ${version}, daybook ${maxApp}`)
}

/** meta.max_app_version 只增不减：记下写过这个库的最高小程序版本。 */
function recordAppVersion(db: DatabaseSync, appVersion: string): void {
  const value = db.prepare("SELECT value FROM meta WHERE key = 'max_app_version'").get()?.['value']
  const current = typeof value === 'string' ? value : null
  if (current !== null && compareVersions(appVersion, current) <= 0) return
  tx(db, () => {
    db.prepare("INSERT INTO meta (key, value) VALUES ('max_app_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .run(appVersion)
  })
}

/**
 * 比较两个 SemVer 版本号（x.y.z[-pre]）：只比较数字部分和「有没有预发布标记」，足够判断「更新的小程序写过这个库」。
 * 认不出的部分按 0 处理。
 */
export function compareVersions(a: string, b: string): number {
  const va = splitVersion(a)
  const vb = splitVersion(b)
  for (let i = 0; i < Math.max(va.parts.length, vb.parts.length, 3); i++) {
    const diff = (va.parts[i] ?? 0) - (vb.parts[i] ?? 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  if (va.pre === vb.pre) return 0
  // 没有预发布标记的正式版比同号的预发布版新
  if (va.pre === null) return 1
  if (vb.pre === null) return -1
  return va.pre < vb.pre ? -1 : 1
}

function splitVersion(version: string): { parts: number[]; pre: string | null } {
  const dash = version.indexOf('-')
  const core = dash === -1 ? version : version.slice(0, dash)
  const parts = core.split('.').map((n) => {
    const value = Number.parseInt(n, 10)
    return Number.isNaN(value) ? 0 : value
  })
  return { parts, pre: dash === -1 ? null : version.slice(dash + 1) }
}

// ───────────────────────────── 事务 ─────────────────────────────

interface TxState {
  depth: number
  callbacks: Array<() => void>
  /**
   * SQLite 已经把整个事务回滚掉时的那个错误（磁盘满、I/O 错误这类错误回滚的是整个事务，不只是内层的保存点）。
   * 之后这一轮里的写入一律拒绝，最外层以这个错误失败。
   */
  aborted: { error: unknown } | null
}

const txStates = new WeakMap<DatabaseSync, TxState>()

function stateOf(db: DatabaseSync): TxState {
  let state = txStates.get(db)
  if (state === undefined) {
    state = { depth: 0, callbacks: [], aborted: null }
    txStates.set(db, state)
  }
  return state
}

/**
 * 在事务里执行 fn（必须是同步函数）：BEGIN IMMEDIATE → fn → COMMIT；任何异常都 ROLLBACK 并把原错误抛给调用方（7.1、N-02）。
 * 嵌套调用（例如行动建议确认在自己的事务里调用 tasks.create）改用 SAVEPOINT：内层失败只回滚内层，由外层决定整体成败。
 */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  const state = stateOf(db)
  if (state.depth > 0 || db.isTransaction) return nested(db, state, fn)
  db.exec('BEGIN IMMEDIATE')
  state.depth = 1
  let committed = false
  try {
    const result = fn()
    // 内层失败被调用方接住（例如确认一批建议时逐条记下失败），可那次失败已经让 SQLite 回滚了整个事务：整批作废
    if (state.aborted !== null) throw state.aborted.error
    db.exec('COMMIT')
    committed = true
    return result
  } catch (error) {
    rollback(db, 'ROLLBACK')
    throw state.aborted === null ? error : state.aborted.error
  } finally {
    state.depth = 0
    state.aborted = null
    const callbacks = state.callbacks.splice(0)
    if (committed) runCallbacks(callbacks)
  }
}

function nested<T>(db: DatabaseSync, state: TxState, fn: () => T): T {
  checkAlive(db, state)
  const name = `daybook_sp_${state.depth}`
  db.exec(`SAVEPOINT ${name}`)
  state.depth++
  const mark = state.callbacks.length
  let released = false
  try {
    const result = fn()
    db.exec(`RELEASE ${name}`)
    released = true
    return result
  } catch (error) {
    rollback(db, `ROLLBACK TO ${name}`)
    rollback(db, `RELEASE ${name}`)
    // 回滚掉的那部分登记的「提交后」回调一并作废
    state.callbacks.length = mark
    // 这次失败让 SQLite 回滚了整个事务（磁盘满、I/O 错误）：记下来，之后的写入拒绝，最外层以它失败
    if (!db.isTransaction) state.aborted ??= { error }
    throw error
  } finally {
    state.depth--
    // 外层事务不是经 tx() 开的（depth 回到 0）：没有人会在提交时触发回调，只能在这里尽力执行
    if (released && state.depth === 0) runCallbacks(state.callbacks.splice(0))
    if (state.depth === 0) state.aborted = null
  }
}

/**
 * 写入之前确认外层事务还在（domain/sql.ts 的 exec 和嵌套的 tx 都先调它）。
 * 坑：SQLite 遇到磁盘满、I/O 错误会回滚整个事务；调用方接住内层错误继续往下写时，没有事务的 SAVEPOINT 会自己开一个事务、
 * RELEASE 时直接提交，单独的语句也是自动提交，后半批就单独落了库，「一批要么全成要么全不成」不再成立。
 */
export function ensureTransactionAlive(db: DatabaseSync): void {
  checkAlive(db, stateOf(db))
}

function checkAlive(db: DatabaseSync, state: TxState): void {
  if (state.aborted !== null) throw state.aborted.error
  if (state.depth > 0 && !db.isTransaction) {
    const error = new DaybookError('daybook/db/write-failed', 'transaction rolled back')
    state.aborted = { error }
    throw error
  }
}

function rollback(db: DatabaseSync, sql: string): void {
  try {
    if (db.isTransaction) db.exec(sql)
  } catch {
    // 回滚失败（例如 SQLite 已自动回滚）不掩盖原错误
  }
}

function runCallbacks(callbacks: ReadonlyArray<() => void>): void {
  for (const callback of callbacks) {
    try {
      callback()
    } catch {
      // 回调出错不影响已经提交的数据，也不改变 tx() 的返回值；调用方在回调里自己记日志
    }
  }
}

/** 登记一个在最外层事务提交后执行的回调；回滚时丢弃。不在事务里时立即执行。 */
export function afterCommit(db: DatabaseSync, callback: () => void): void {
  const state = stateOf(db)
  if (state.depth > 0) {
    state.callbacks.push(callback)
    return
  }
  runCallbacks([callback])
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code
}

function unavailable(error: unknown): DaybookError {
  // 只取系统错误信息的第一行（14：日志与错误里不带用户内容）
  const message = error instanceof Error ? error.message : String(error)
  const firstLine = message.split('\n', 1)[0] ?? ''
  return new DaybookError('daybook/db/unavailable', firstLine === '' ? undefined : firstLine.slice(0, 300))
}
