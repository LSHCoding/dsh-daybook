// 导出、恢复与清除用到的文件操作（design-spec 5.1、11）。只用 Node 的 fs。
// 权限：目录 0700、文件 0600（审查 SEC-10）。主进程启动时已经 umask 077，这里仍显式给出模式，不依赖调用方的 umask。

import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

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

/** 写运行时的待删标记（空文件，0600）；runtime/ 不在时建成 0700（design-spec 5.2「删除（全量清除里勾选）」）。 */
export function writeRuntimeMarker(runtimeDir: string): string {
  ensurePrivateDir(runtimeDir)
  const marker = join(runtimeDir, RUNTIME_DELETE_MARKER)
  writeFileSync(marker, '', { mode: FILE_MODE })
  return marker
}
