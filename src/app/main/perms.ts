// 数据目录的权限（design-spec 5.1「权限」，审查 SEC-10，D42）：
// - 主进程启动后第一件事 process.umask(0o077)：之后建的目录、文件默认就是 0700 / 0600；
// - <dsh>/daybook 及子目录 0700，已存在但宽于 0700 时收紧（DSH_HOME 指向宽权限目录时，库、备份、口令会被其他本机用户读到）；
// - 文件原子写入：同目录临时文件（0600、wx 独占创建）→ 写完 → rename，读到的永远是完整的旧文件或新文件；
// - Windows 上第一次创建 <dsh>/daybook 时用系统自带的 icacls 去掉继承、只授权当前用户（参数数组，不经 shell，尽力而为）。

import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from 'node:fs'
import { win32 } from 'node:path'
import { errnoCode, type CommandRunner } from './infra/process.ts'

export const SECURE_UMASK = 0o077
export const DIR_MODE = 0o700
export const FILE_MODE = 0o600

/** 反斜杠。用 fromCharCode 构造，避免源码里的转义在工具链里被改写（Windows 路径、icacls 的账户名要用）。 */
const BACKSLASH = String.fromCharCode(92)

/** 设置 umask 077，返回原来的值。主进程入口在解析参数之前调用（design-spec 5.4 第 1 步）。 */
export function applySecureUmask(umask: (mask: number) => number = mask => process.umask(mask)): number {
  return umask(SECURE_UMASK)
}

export interface SecureDirResult {
  /** 这次新建了目录（Windows 上据此决定要不要跑 icacls）。 */
  created: boolean
  /** 目录原来宽于 0700，已收紧。 */
  tightened: boolean
}

/**
 * 确保目录存在且是 0700。已存在但组或其他用户有任何权限时收紧；不是目录时抛 ENOTDIR。
 * Windows 没有 POSIX 权限位，只建目录，权限由 restrictWindowsAcl 处理。
 */
export function ensureSecureDir(dir: string, platform: NodeJS.Platform = process.platform): SecureDirResult {
  const before = statOrNull(dir)
  if (before === null) {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE })
    return { created: true, tightened: false }
  }
  if (!before.isDirectory()) throw Object.assign(new Error('ENOTDIR: not a directory'), { code: 'ENOTDIR' })
  if (platform !== 'win32' && (before.mode & 0o077) !== 0) {
    chmodSync(dir, DIR_MODE)
    return { created: false, tightened: true }
  }
  return { created: false, tightened: false }
}

function statOrNull(path: string): Stats | null {
  try {
    return statSync(path)
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return null
    throw error
  }
}

export interface AtomicWriteOptions {
  /** 默认 0600。 */
  mode?: number
  /** 改名前 fsync。默认 true；发现文件的心跳这类可以随时重写的文件传 false。 */
  fsync?: boolean
}

/**
 * 原子写入：同目录的临时文件以 `wx`（独占创建）和 0600 打开，写完再改名到目标。
 * 改名失败或写到一半出错时删掉临时文件，目标文件保持原样。临时文件名带随机数，两个进程同时写同一个文件也不会互相踩。
 */
export function writeFileAtomic(file: string, data: string | Uint8Array, options: AtomicWriteOptions = {}): void {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  let fd: number | null = null
  try {
    fd = openSync(tmp, 'wx', options.mode ?? FILE_MODE)
    writeFileSync(fd, data)
    if (options.fsync !== false) fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameWithRetry(tmp, file)
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // 关不掉也要继续删临时文件。
      }
    }
    rmSync(tmp, { force: true })
    throw error
  }
}

/**
 * Windows 上目标文件正被别的进程打开（例如 Host 正在读发现文件）且没有共享删除权限时，rename 会报 EPERM / EACCES / EBUSY。
 * 读取方只占用几毫秒，短暂等一下再试；其他平台的 rename 不会因为对方打开而失败。
 */
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      const code = errnoCode(error)
      const retryable = process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')
      if (!retryable || attempt >= 4) throw error
      sleepSync(15)
    }
  }
}

/** 同步等待：主进程里只用在 Windows 改名重试这一处，最多 60 毫秒。 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export interface WindowsAclDeps {
  run: CommandRunner
  env: Readonly<Record<string, string | undefined>>
  /** 当前用户名（os.userInfo().username）。 */
  username: string
}

export type AclResult = { ok: true } | { ok: false; detail: string }

/** icacls 的完整路径和参数。用系统目录里的绝对路径，不受 PATH 影响。 */
export function icaclsCommand(
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
  username: string,
): { file: string; args: string[] } {
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? `C:${BACKSLASH}Windows`
  const domain = env.USERDOMAIN
  const principal = domain === undefined || domain === '' ? username : `${domain}${BACKSLASH}${username}`
  return {
    file: win32.join(systemRoot, 'System32', 'icacls.exe'),
    // /inheritance:r 去掉继承来的权限；/grant:r 替换掉当前用户已有的授权，只留完全控制；(OI)(CI) 让子目录和文件继承。
    args: [dir, '/inheritance:r', '/grant:r', `${principal}:(OI)(CI)F`],
  }
}

/**
 * Windows：去掉 <dsh>/daybook 继承来的权限，只授权当前用户（design-spec 5.1）。尽力而为：失败只返回原因，
 * 调用方记日志并在配置页提示「数据目录的权限没能收紧」，不影响启动。
 */
export async function restrictWindowsAcl(dir: string, deps: WindowsAclDeps): Promise<AclResult> {
  const { file, args } = icaclsCommand(dir, deps.env, deps.username)
  const result = await deps.run(file, args, { timeoutMs: 15_000 })
  if (result.code === 0) return { ok: true }
  return { ok: false, detail: result.error ?? `exit ${String(result.code)}` }
}
