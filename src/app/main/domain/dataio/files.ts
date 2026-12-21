// 导出、恢复与清除用到的文件操作和恢复前的整库体检（design-spec 5.1、11）。只用 Node。
// 工作线程只用得到清目录的部分：打包时体检那部分（连同 node:sqlite）会被摇掉，dataio-worker.cjs 不加载 SQLite。
// 权限：目录 0700、文件 0600（审查 SEC-10）。主进程启动时已经 umask 077，这里仍显式给出模式，不依赖调用方的 umask。

import { randomBytes } from 'node:crypto'
import {
  chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmdirSync,
  rmSync, statSync, writeFileSync, type Stats,
} from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { schemaMatchesMigrations } from '../../store/db.ts'

export const DIR_MODE = 0o700
export const FILE_MODE = 0o600

/** 恢复前自动备份的文件名前缀（design-spec 11.2 第 2 步）。 */
export const BACKUP_PREFIX = 'daybook-before-restore-'

/**
 * 运行时待删标记的文件名。必须和 Host 的 RuntimeManager（src/companion/runtime.ts 的 DELETE_REQUEST_FILE）一致：
 * 小程序不能 import Host 的代码（AGENTS.md 代码分层），这里照写同一个字面量，测试核对两边相同（design-spec 5.2）。
 */
export const RUNTIME_DELETE_MARKER = '.delete-requested'

/** 系统错误只取错误码（EACCES、ENOSPC…）：message 里带着路径，路径里可能有用户名或用户起的目录名。 */
export function errnoOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'io'
}

/** node:sqlite 错误对象上的 SQLite 错误码（扩展码）；不是 SQLite 的错误时为 null。数字本身不含内容，可以进日志。 */
export function sqliteErrcode(error: unknown): number | null {
  const errcode = (error as { errcode?: unknown } | null)?.errcode
  return typeof errcode === 'number' ? errcode : null
}

/**
 * 这个错误是不是库文件本身出了问题、原地写不进去：SQLITE_CORRUPT（11）、SQLITE_NOTADB（26）或 SQLITE_READONLY（8）。
 * errcode 是扩展码（索引坏了是 779，即 SQLITE_CORRUPT_INDEX），低 8 位才是主错误码，不能直接比较。
 * 坑：文件头第 18 字节（写版本）翻一个比特后，SQLite 把这个库当成只读：读、integrity_check、结构比较都正常，第一次写才报 SQLITE_READONLY。
 * 不算进来的话恢复每次都失败，保存记录也一直不可用。库文件或目录真的不可写时也走换新库这条路：只有库文件不可写时换上新库、原文件进 backups/；
 * 目录也不可写时临时库建不出来，报 restore/failed (build)，原文件不动。
 */
export function isDatabaseDamaged(error: unknown): boolean {
  const errcode = sqliteErrcode(error)
  return errcode !== null && [8, 11, 26].includes(errcode & 0xff)
}

/**
 * 整库体检：PRAGMA integrity_check，再把结构和按迁移建出来的比一遍。库能打开、VACUUM 读得过都不代表没坏：
 * - 丢失写：某一页退回旧版本，页结构合法，VACUUM 照抄不报错，表和索引却对不上，整体替换时才报唯一约束冲突（SQLITE_CONSTRAINT，不是损坏）；
 * - 没用过的表的索引根页写坏：VACUUM 和整体替换都不读这一页，恢复报成功，坏页留在库里，第一次用到这张表才报错；
 * - 建表语句错了一个字符：integrity_check 也看不出来，见 schemaMatchesMigrations。
 * 检查本身报 SQLITE_CORRUPT、SQLITE_NOTADB 算没通过。报 SQLITE_ERROR（1）也算：这里的语句是写死的，只可能是库里的东西坏了，
 * 比如 search_index_config 的 version 错了一位时 integrity_check 自己就报 invalid fts5 file format，这种库保存记录和搜索都用不了。
 * 其他错误（读盘失败之类）抛给调用方。结果文字不往外传。
 */
export function isDatabaseIntact(db: DatabaseSync): boolean {
  try {
    if (db.prepare('PRAGMA integrity_check(1)').get()?.['integrity_check'] !== 'ok') return false
    return schemaMatchesMigrations(db)
  } catch (error) {
    const errcode = sqliteErrcode(error)
    if (errcode !== null && [1, 11, 26].includes(errcode & 0xff)) return false
    throw error
  }
}

/** 目录不在时建成 0700；已有的宽于 0700 时收紧（Windows 没有权限位，只建目录）。 */
export function ensurePrivateDir(dir: string): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE })
    return
  }
  if (process.platform === 'win32') return
  const stat = statSync(dir)
  if ((stat.mode & 0o077) !== 0) chmodSync(dir, DIR_MODE)
}

export function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex')
}

/**
 * 写导出文件：同目录的临时文件以 wx（独占创建）和 0600 打开，写完、落盘、关闭后改名到目标（design-spec 11.1）。
 * 出错时删掉临时文件，目标保持原样（用户在对话框里选了覆盖已有文件时，旧文件要么整个保留、要么整个被替换）。
 */
export async function writeExportFile(target: string, text: string): Promise<void> {
  const temp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomHex(6)}.tmp`)
  try {
    const handle = await open(temp, 'wx', FILE_MODE)
    try {
      await handle.writeFile(text, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, target)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

/** 备份文件名里的时间：UTC，紧凑的 ISO 8601，不含冒号（Windows 的文件名不允许）。 */
export function backupStamp(now: number): string {
  return new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

/**
 * 一个还不存在的备份路径 backups/daybook-before-restore-<时间>-<随机>.db。VACUUM INTO 的目标不能已存在（审查 API G-15），
 * 随机部分撞上已有文件时换一个。
 */
export function newBackupPath(backupsDir: string, now: number, random: (bytes: number) => string = randomHex): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const path = join(backupsDir, `${BACKUP_PREFIX}${backupStamp(now)}-${random(4)}.db`)
    if (!existsSync(path) && !existsSync(`${path}-wal`)) return path
  }
  throw Object.assign(new Error('EEXIST: no free backup name'), { code: 'EEXIST' })
}

/**
 * 用 VACUUM INTO 把当前库整份备份到 target（design-spec 11.2 第 2 步）：路径以绑定参数传入，路径里有引号也不出错；
 * 必须在事务之外执行。得到的是一个独立、完整的库文件（WAL 里的改动也在内），权限收紧到 0600。
 */
export function vacuumInto(db: DatabaseSync, target: string): void {
  if (db.isTransaction) throw new Error('VACUUM INTO inside a transaction')
  db.prepare('VACUUM INTO ?').run(target)
  try {
    chmodSync(target, FILE_MODE)
  } catch {
    // Windows 上 chmod 只管只读位；权限靠数据目录本身（icacls）
  }
}

/**
 * 一个库的全部文件。顺序就是删除的顺序：先 WAL、共享内存索引和（非 WAL 模式时才有的）回滚日志，最后才是主文件。
 * 坑：主文件删掉而旧的 -wal 还在时，在同一路径上新建的库切到 WAL 模式会把旧 -wal 里校验和对得上的帧当成已提交的改动读回来，
 * 清掉的正文就又出现了。反过来先删 -wal：连接已经关闭，正常关闭时 WAL 已经检查点进主文件，删到一半失败时主文件仍是完整的旧库。
 */
export function databaseFiles(dbFile: string): string[] {
  return [`${dbFile}-wal`, `${dbFile}-shm`, `${dbFile}-journal`, dbFile]
}

/** 删除库的全部文件（全量清除：比 DELETE 加 VACUUM 彻底，空闲页、WAL、FTS5 旧段里都不留正文，审查 SEC-04、D29）。 */
export function removeDatabaseFiles(dbFile: string): void {
  for (const file of databaseFiles(dbFile)) rmSync(file, { force: true })
}

/** 恢复到打不开的库时在 data/ 下建的临时库（<库文件名>.restoring-<随机>），进程中途退出会留下。 */
export const RESTORING_INFIX = '.restoring-'

/** 删掉残留的临时库（清除时一并删，里面是某次恢复写进去的数据）。 */
export function removeLeftoverRestores(dbFile: string): number {
  const prefix = `${basename(dbFile)}${RESTORING_INFIX}`
  let names: string[]
  try {
    names = readdirSync(dirname(dbFile))
  } catch {
    return 0
  }
  const leftovers = names.filter(name => name.startsWith(prefix))
  for (const name of leftovers) rmSync(join(dirname(dbFile), name), { force: true })
  return leftovers.length
}

/**
 * 把打不开的库原样挪进备份目录（恢复到打不开的库时：不覆盖、不删除原文件，红线 1）。WAL 和共享内存文件跟着改成同一个前缀，
 * 备份目录里的那份仍能用 SQLite 打开、看到挪走之前的全部改动。返回挪过去的主文件路径；原来就没有主文件时返回 null。
 * 挪到一半出错时把挪过去的挪回来，再抛出原错误。
 */
export function moveDatabaseFiles(dbFile: string, target: string): string | null {
  const moved: Array<[from: string, to: string]> = []
  const suffixes = ['', '-wal', '-shm', '-journal']
  try {
    for (const suffix of suffixes) {
      const from = `${dbFile}${suffix}`
      if (!existsSync(from)) continue
      const to = `${target}${suffix}`
      renameSync(from, to)
      moved.push([from, to])
    }
  } catch (error) {
    for (const [from, to] of moved.reverse()) {
      try {
        renameSync(to, from)
      } catch {
        // 挪不回来就留在备份目录里，不删除
      }
    }
    throw error
  }
  return moved.some(([from]) => from === dbFile) ? target : null
}

/** 删除目录里的全部内容（目录本身留着）。目录不在时什么都不做。 */
export function clearDirectory(dir: string): number {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return 0
    throw error
  }
  for (const name of names) rmSync(join(dir, name), { recursive: true, force: true })
  return names.length
}

/** 工作线程里清空工作目录的请求（workerData，见 worker.ts）。 */
export const CLEAR_DIR_REQUEST_KIND = 'daybook/clear-working-dir'

export interface ClearDirRequest {
  kind: typeof CLEAR_DIR_REQUEST_KIND
  dir: string
}

export function isClearDirRequest(value: unknown): value is ClearDirRequest {
  if (typeof value !== 'object' || value === null) return false
  const request = value as Partial<Record<keyof ClearDirRequest, unknown>>
  return request.kind === CLEAR_DIR_REQUEST_KIND && typeof request.dir === 'string'
}

/** 清空工作目录的结果：按顶层条目计数。error 是第一个失败的错误码（不带路径）。 */
export interface DirectoryCleanup {
  removed: number
  failed: number
  error: string | null
}

/** 清空时工作目录先挪到这个名字：<工作目录>.clearing-<随机>，和它同一层。删不掉的留在这里，下次清除一并扫掉。 */
export const CLEARING_INFIX = '.clearing-'

/** 挪走、建回最多试几次：别的进程一直抢着占这个名字时放弃，如实报告。 */
const ISOLATE_ATTEMPTS = 8

/** 挪走、删除最多做几轮：删的时候工作目录又被写入或被换掉，再来一轮；一直有人在写时不能没完没了。 */
const CLEAR_PASSES = 3

/**
 * 目录下一个条目的路径，用 Buffer 拼。坑：Linux 的文件名可以不是合法 UTF-8（比如解压 GBK 打包的归档），readdir 转成字符串后
 * 对不上真实的文件，带 force 的 rm 找不到也不报错，文件就悄悄留下了。
 */
function childPath(dir: Buffer, name: Buffer): Buffer {
  return Buffer.concat([dir, Buffer.from(sep), name])
}

// Windows 的 fs.constants 里没有这两个标志（@types/node 写成一定有）
const { O_DIRECTORY, O_NOFOLLOW } = constants as Partial<typeof constants>

/** 打开目录本身、不跟随链接的标志；没有 O_DIRECTORY、O_NOFOLLOW 的平台为 null。 */
const OPEN_REAL_DIRECTORY = O_DIRECTORY === undefined || O_NOFOLLOW === undefined ? null : constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW

/**
 * 给真目录和它下面的真目录补上属主的 rwx，好让后面的删除进得去、删得掉（比如 tar 解出来的 0555 目录）。
 * 目录马上要删，直接设成 0700，不带上原来的 group、other 位。走不下去的（已被删掉、路径超过 PATH_MAX）跳过，由接下来的删除如实报告。
 *
 * 坑：Linux 和 Windows 上还在运行的沙箱进程能改隔离目录内部（见 clearWorkingDirectory），可能趁这里走到一半把某个子目录换成指向外面的链接，
 * chmod 跟随链接，改到的就是外面的目录。所以有 O_NOFOLLOW、O_DIRECTORY 的平台先打开目录本身，只对这个 fd 做 fchmod；打不开的（是链接、没有读权限）
 * 不补权限，按删不掉报告。O_NOFOLLOW 只管路径的最后一段，中间的段被换成链接时子目录会解析到外面，所以打开子目录之后先确认父目录这个名字
 * 还是刚才打开的那个目录，不是就放弃这棵子树。Windows 没有这两个常量，沿用 lstat 加 chmod。
 */
function grantOwnerAccess(path: Buffer, parent?: { path: Buffer; dev: number; ino: number }): void {
  try {
    let stat: Stats
    if (OPEN_REAL_DIRECTORY === null) {
      stat = lstatSync(path)
      if (!stat.isDirectory()) return
      if ((stat.mode & DIR_MODE) !== DIR_MODE) chmodSync(path, DIR_MODE)
    } else {
      const fd = openSync(path, OPEN_REAL_DIRECTORY)
      try {
        if (parent !== undefined) {
          const now = lstatSync(parent.path)
          if (!now.isDirectory() || now.dev !== parent.dev || now.ino !== parent.ino) return
        }
        stat = fstatSync(fd)
        if ((stat.mode & DIR_MODE) !== DIR_MODE) fchmodSync(fd, DIR_MODE)
      } finally {
        closeSync(fd)
      }
    }
    const here = { path, dev: stat.dev, ino: stat.ino }
    for (const name of readdirSync(path, { encoding: 'buffer' })) grantOwnerAccess(childPath(path, name), here)
  } catch {
    // 见上
  }
}

/**
 * 把一个目录挪到新名字。坑：macOS 15 及更早的系统上，改名一个自己没有写权限的目录会报 EACCES（Linux 和更新的 macOS 不要求），
 * 这时补上属主的 rwx 再试一次。只对打开的真目录做 fchmod，不跟随链接；补了还不行（比如父目录不可写）就抛给调用方。
 */
function renameDirectory(from: string, to: string): void {
  try {
    renameSync(from, to)
  } catch (error) {
    if (errnoOf(error) !== 'EACCES' || OPEN_REAL_DIRECTORY === null) throw error
    const fd = openSync(from, OPEN_REAL_DIRECTORY)
    try {
      fchmodSync(fd, DIR_MODE)
    } finally {
      closeSync(fd)
    }
    renameSync(from, to)
  }
}

/** 删一个条目。第一次删不掉多半是里面有只读目录：补上权限再删一次，还删不掉就抛给调用方。rmSync 只删符号链接本身，不跟进去。 */
function removeTree(path: Buffer): void {
  try {
    rmSync(path, { recursive: true, force: true })
  } catch {
    grantOwnerAccess(path)
    rmSync(path, { recursive: true, force: true })
  }
}

/** 是不是一个空的真目录（符号链接、不存在都不算）。 */
function isEmptyDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory() && readdirSync(path).length === 0
  } catch {
    return false
  }
}

/**
 * 把 dir 这个名字上的东西（目录、符号链接、文件都一样）原子地挪到隔离路径，再建回 0700 的空目录。这个名字上本来没东西时不建，返回 false。
 * rename 只动目录项本身，是链接就挪走链接，不跟进去。挪走之后这个名字可能又被占了（Agent 的后台进程、Host 开新对话时建目录），再挪一次。
 */
function moveAside(dir: string): boolean {
  for (let attempt = 0; attempt < ISOLATE_ATTEMPTS; attempt++) {
    try {
      renameDirectory(dir, `${dir}${CLEARING_INFIX}${randomHex(4)}`)
    } catch (error) {
      if (errnoOf(error) !== 'ENOENT') throw error
      if (attempt === 0) return false
    }
    try {
      mkdirSync(dir, { mode: DIR_MODE })
      return true
    } catch (error) {
      if (errnoOf(error) !== 'EEXIST') throw error
    }
  }
  throw Object.assign(new Error('EEXIST: working directory keeps being replaced'), { code: 'EEXIST' })
}

/** dir 旁边的隔离路径：这次挪走的，加上之前删不掉、中途退出留下的。 */
function isolatedPaths(dir: string): string[] {
  const parent = dirname(dir)
  const prefix = `${basename(dir)}${CLEARING_INFIX}`
  try {
    return readdirSync(parent).filter(name => name.startsWith(prefix)).map(name => join(parent, name))
  } catch {
    return []
  }
}

/** 删掉一个隔离路径。挪过来的可能是链接或文件，那就只删它本身；目录里删不掉的条目不影响别的条目，目录也留着，等下次清除。 */
function removeIsolated(path: string, result: DirectoryCleanup, noteError: (error: unknown) => void): void {
  try {
    const stat = lstatSync(path)
    if (!stat.isDirectory()) {
      rmSync(path, { force: true })
      result.removed++
      return
    }
    // 目录自己没有写权限时，里面的条目一个都删不掉
    if ((stat.mode & DIR_MODE) !== DIR_MODE) chmodSync(path, DIR_MODE)
    const base = Buffer.from(path)
    for (const name of readdirSync(path, { encoding: 'buffer' })) {
      try {
        removeTree(childPath(base, name))
        result.removed++
      } catch (error) {
        noteError(error)
      }
    }
    rmdirSync(path)
  } catch (error) {
    noteError(error)
  }
}

/** 这个路径上还剩多少条目：目录按里面的条目数，其他东西算一条，不存在算 0，读不出来也算一条（不能报成清干净了）。 */
function entriesLeft(path: string): number {
  try {
    return lstatSync(path).isDirectory() ? readdirSync(path).length : 1
  } catch (error) {
    return errnoOf(error) === 'ENOENT' ? 0 : 1
  }
}

/**
 * 清空教练工作目录（coach/）的内容，目录本身留着：dsh 的 workingDirectory.ensure 要求会话的 cwd 存在。目录不在时不建它。
 * 这个目录 Agent 写得到，里面什么都可能有：符号链接、只读目录、带不可变标记的文件、正在被写入的子目录。
 * 所以一个条目删不掉不影响别的条目，也不抛错（全量清除后面的步骤还要做）；failed 是做完之后实际还剩的条目数，error 是第一个错误码。
 *
 * 坑：不能在 coach/ 里按名字逐个删。教练会话里一条获批的后台命令（沙箱只放开 coach/ 这棵子树的写权限，但删掉 coach、在原路径放链接都算在内）
 * 可以趁删到一半把 coach 换成指向外面的符号链接，排在后面的名字就解析到数据目录外面，外面的同名目录被整个删掉（审查 S3-data-4 实测）。
 * 所以先把它原子地改名到 <coach>.clearing-<随机>，chmod 和删除都只在这里做。隔离路径这个名字本身换不掉（它的父目录 Agent 写不到）。
 * 里面的内容分平台：macOS 的 Seatbelt 按路径放行，这个路径不在 Agent 的可写子树里，碰不到；Linux 的 bwrap、Landlock 和 Windows 的 ACL
 * 授权跟着目录对象走，还在运行的沙箱进程仍能改里面的条目，所以补权限时不跟随链接（见 grantOwnerAccess）。
 * 挪不走时（目录带不可变标记、Windows 上正被占用）不退回按名字删，如实报告，留给用户处理。
 */
export function clearWorkingDirectory(dir: string): DirectoryCleanup {
  const result: DirectoryCleanup = { removed: 0, failed: 0, error: null }
  const noteError = (error: unknown): void => {
    result.error ??= errnoOf(error)
  }
  for (let pass = 0; pass < CLEAR_PASSES; pass++) {
    let moved = false
    // 已经是空目录时不用挪：正在这个目录里跑的进程不受影响
    if (!isEmptyDirectory(dir)) {
      try {
        moved = moveAside(dir)
      } catch (error) {
        noteError(error)
      }
    }
    for (const path of isolatedPaths(dir)) removeIsolated(path, result, noteError)
    if (!moved) break
  }
  // 还剩多少以实际的为准：隔离目录里删不掉的，加上删的时候又写进工作目录的
  result.failed = isolatedPaths(dir).reduce((sum, path) => sum + entriesLeft(path), entriesLeft(dir))
  // 中途报过错、后来一轮又删掉了的，不算失败
  result.error = result.failed > 0 ? (result.error ?? 'ENOTEMPTY') : null
  return result
}

/** 写运行时的待删标记（空文件，0600）；runtime/ 不在时建成 0700（design-spec 5.2「删除（全量清除里勾选）」）。 */
export function writeRuntimeMarker(runtimeDir: string): string {
  ensurePrivateDir(runtimeDir)
  const marker = join(runtimeDir, RUNTIME_DELETE_MARKER)
  writeFileSync(marker, '', { mode: FILE_MODE })
  return marker
}
