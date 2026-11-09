// Host ↔ 小程序通道的端点（design-spec 5.4「端点」，审查 SEC-01）。每次启动生成 16 字节随机数 r，
// 端点名不可预测，只写在 0600 的发现文件里；不开 TCP 端口。
// - macOS：<home>/run/s-<r>.sock；路径超过 100 字节时（sockaddr_un 在 macOS 上限 104 字节，含结尾的 0）
//   在 os.tmpdir()（macOS 上是每个用户私有的 $TMPDIR）下 mkdtemp 一个 0700 目录放 s.sock；
// - Linux：有 $XDG_RUNTIME_DIR（属于自己、0700）时放 $XDG_RUNTIME_DIR/daybook-<r>.sock；否则同 macOS。
//   回退目录用 lstat 核对属主是自己、权限是 0700；不在 /tmp 根下直接放 socket；
// - Windows：命名管道 \\.\pipe\daybook-<r>。
// Unix 域套接字 listen 之后 chmod 0600（umask 077 已经让它创建时就是私有的，这一步是兜底）。
// 连接方（Host、测试）连接之前用 checkEndpointOwner 核对 socket 属主是自己，不是就当作没有小程序。

import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import type { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { posix } from 'node:path'
import { DIR_MODE, ensureSecureDir, FILE_MODE } from './perms.ts'
import { errnoCode } from './infra/process.ts'

export const ENDPOINT_RANDOM_BYTES = 16
/** 留出余量的 Unix 域套接字路径上限（字节）。 */
export const MAX_SOCKET_PATH_BYTES = 100

const BACKSLASH = String.fromCharCode(92)
/** Windows 命名管道的前缀 `\\.\pipe\`。用 fromCharCode 构造，避免源码里的转义在工具链里被改写。 */
export const PIPE_PREFIX = `${BACKSLASH}${BACKSLASH}.${BACKSLASH}pipe${BACKSLASH}`

const HEX_32 = /^[0-9a-f]{32}$/
const RUN_SOCKET = /^s-[0-9a-f]{32}\.sock$/
const XDG_SOCKET = /^daybook-[0-9a-f]{32}\.sock$/
/** mkdtemp 在前缀后补 6 个字母数字。 */
const TEMP_DIR = /^daybook-[A-Za-z0-9]{6}$/

export interface Endpoint {
  kind: 'unix' | 'pipe'
  path: string
  /** 回退时 mkdtemp 建的目录，退出时连同 socket 一起删除。 */
  tempDir: string | null
}

export interface EndpointOptions {
  /** <home>/run。 */
  runDir: string
  platform?: NodeJS.Platform
  tmpdir?: string
  xdgRuntimeDir?: string | undefined
  /** 当前用户的 uid；Windows 上没有。 */
  uid?: number | null
  randomHex?: (bytes: number) => string
}

function defaultRandomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex')
}

export function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null
}

function fits(path: string): boolean {
  return Buffer.byteLength(path) <= MAX_SOCKET_PATH_BYTES
}

/** $XDG_RUNTIME_DIR 能不能用：绝对路径、是目录、属于自己、组和其他用户没有任何权限（XDG 规范要求 0700）。 */
function usableRuntimeDir(dir: string | undefined, uid: number | null): dir is string {
  if (dir === undefined || dir === '' || !posix.isAbsolute(dir)) return false
  try {
    const info = statSync(dir)
    return info.isDirectory() && (uid === null || info.uid === uid) && (info.mode & 0o077) === 0
  } catch {
    return false
  }
}

/** 回退目录必须是自己的、0700 的真实目录（不是符号链接），否则拒绝在里面放 socket。 */
function verifyPrivateDir(dir: string, uid: number | null): void {
  const info = lstatSync(dir)
  const ok = info.isDirectory() && !info.isSymbolicLink() && (uid === null || info.uid === uid) && (info.mode & 0o777) === DIR_MODE
  if (!ok) throw Object.assign(new Error('EPERM: socket directory is not private'), { code: 'EPERM' })
}

/**
 * 生成这次启动的端点。用 <home>/run 时顺带把它建成 0700；超长回退时 mkdtemp 一个私有目录。
 * 只在拿到单实例锁之后调用（design-spec 5.4 第 5 步）。
 */
export function createEndpoint(options: EndpointOptions): Endpoint {
  const platform = options.platform ?? process.platform
  const r = (options.randomHex ?? defaultRandomHex)(ENDPOINT_RANDOM_BYTES)
  if (platform === 'win32') return { kind: 'pipe', path: `${PIPE_PREFIX}daybook-${r}`, tempDir: null }

  const uid = options.uid === undefined ? currentUid() : options.uid
  if (platform === 'linux' && usableRuntimeDir(options.xdgRuntimeDir, uid)) {
    const candidate = posix.join(options.xdgRuntimeDir, `daybook-${r}.sock`)
    if (fits(candidate)) return { kind: 'unix', path: candidate, tempDir: null }
  }

  const inRun = posix.join(options.runDir, `s-${r}.sock`)
  if (fits(inRun)) {
    ensureSecureDir(options.runDir, platform)
    return { kind: 'unix', path: inRun, tempDir: null }
  }

  const dir = mkdtempSync(posix.join(options.tmpdir ?? tmpdir(), 'daybook-'))
  try {
    chmodSync(dir, DIR_MODE)
    verifyPrivateDir(dir, uid)
    const path = posix.join(dir, 's.sock')
    if (!fits(path)) throw Object.assign(new Error('ENAMETOOLONG: temporary directory path is too long for a socket'), { code: 'ENAMETOOLONG' })
    return { kind: 'unix', path, tempDir: dir }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error('listen failed')
}

/** 在端点上 listen，Unix 域套接字随后 chmod 0600。chmod 失败时关掉服务再报错。 */
export function listenEndpoint(server: Server, endpoint: Endpoint): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error)
    }
    server.once('error', onError)
    server.listen(endpoint.path, () => {
      server.off('error', onError)
      try {
        if (endpoint.kind === 'unix') chmodSync(endpoint.path, FILE_MODE)
        resolve()
      } catch (error) {
        server.close()
        reject(asError(error))
      }
    })
  })
}

/** 退出时删除 socket 文件和回退目录。命名管道随服务关闭由系统回收。 */
export function removeEndpoint(endpoint: Endpoint): void {
  if (endpoint.kind !== 'unix') return
  rmSync(endpoint.path, { force: true })
  if (endpoint.tempDir !== null) rmSync(endpoint.tempDir, { recursive: true, force: true })
}

/**
 * 发现文件里的端点是否符合三种格式之一（design-spec 5.4「读取方校验」）：
 * Windows 命名管道 `\\.\pipe\daybook-<r>`；Unix 上 `<dir>/s-<r>.sock`、`<dir>/daybook-<r>.sock`，或回退目录 `daybook-XXXXXX/s.sock`。
 */
export function isValidEndpoint(path: unknown, platform: NodeJS.Platform = process.platform): path is string {
  if (typeof path !== 'string' || path.includes(String.fromCharCode(0))) return false
  if (platform === 'win32') {
    const prefix = `${PIPE_PREFIX}daybook-`
    return path.startsWith(prefix) && HEX_32.test(path.slice(prefix.length))
  }
  if (!posix.isAbsolute(path) || Buffer.byteLength(path) > MAX_SOCKET_PATH_BYTES) return false
  const name = posix.basename(path)
  if (RUN_SOCKET.test(name) || XDG_SOCKET.test(name)) return true
  return name === 's.sock' && TEMP_DIR.test(posix.basename(posix.dirname(path)))
}

export type OwnerCheck = { ok: true } | { ok: false; reason: 'missing' | 'not-socket' | 'wrong-owner' | 'unreadable' }

/**
 * 连接方在连接之前核对 Unix 域套接字的属主是自己（审查 SEC-01 第 4 点）：别的本机账户在小程序退出后抢注同名路径时，
 * 属主对不上，当作没有小程序。Windows 命名管道没有可比较的属主，直接通过（由双向认证兜底）。
 */
export function checkEndpointOwner(path: string, options: { platform?: NodeJS.Platform; uid?: number | null } = {}): OwnerCheck {
  if ((options.platform ?? process.platform) === 'win32') return { ok: true }
  let info
  try {
    info = lstatSync(path)
  } catch (error) {
    return { ok: false, reason: errnoCode(error) === 'ENOENT' ? 'missing' : 'unreadable' }
  }
  if (!info.isSocket()) return { ok: false, reason: 'not-socket' }
  const uid = options.uid === undefined ? currentUid() : options.uid
  if (uid !== null && info.uid !== uid) return { ok: false, reason: 'wrong-owner' }
  return { ok: true }
}
