// 全量清除时清理残留的旧 socket 文件（design-spec 11.3 第 2 步、第 19 节冲突 9）。只用 Node 的 fs 和 net。
// 端点的三种位置和命名规则在 src/app/main/endpoint.ts（领域代码不依赖主进程的模块，这里照写一份，测试核对两边一致）：
// - <home>/run/s-<32 位十六进制>.sock；
// - Linux 上的 $XDG_RUNTIME_DIR/daybook-<32 位十六进制>.sock；
// - 路径超长时的回退目录 <tmpdir>/daybook-XXXXXX/s.sock。
// 后两处是同一个用户的所有数据目录共用的（每个 DSH_HOME 各有一个小程序，第 16 节限制 10），别的小程序可能正在用。
// 所以除了当前端点，每个候选都先核对属主是自己、确实是 socket，再试连一次：只有连不上（ECONNREFUSED、ENOENT）的才删。
// Windows 的命名管道不留文件，不用清。

import { lstatSync, readdirSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir as osTmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { errnoOf } from './files.ts'

/** 三处端点的文件名规则（和 endpoint.ts 生成的一致，测试核对）。 */
export const SOCKET_NAMES = {
  run: /^s-[0-9a-f]{32}\.sock$/,
  xdg: /^daybook-[0-9a-f]{32}\.sock$/,
  /** mkdtemp 在前缀 daybook- 后补 6 个字母数字，socket 叫 s.sock。 */
  tempDir: /^daybook-[A-Za-z0-9]{6}$/,
  tempSocket: 's.sock',
} as const

export const SOCKET_PROBE_TIMEOUT_MS = 500

export interface SocketCleanupOptions {
  /** <home>/run。 */
  runDir: string
  /** 当前在用的端点（发现文件里的）：不探测、不删除。读不到时为 null，这时它也会被探测为「连得上」而留下。 */
  current: string | null
  platform?: NodeJS.Platform
  /** 回退目录所在的临时目录；默认 os.tmpdir()。 */
  tmpdir?: string
  /** 默认取环境变量 XDG_RUNTIME_DIR；空串表示不查。 */
  xdgRuntimeDir?: string | undefined
  /** 当前用户的 uid；没有时（Windows）不核对属主。 */
  uid?: number | null
  probeTimeoutMs?: number
}

export interface SocketCleanupResult {
  removed: number
  kept: number
}

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function ownedSocket(path: string, uid: number | null): boolean {
  try {
    const stat = lstatSync(path)
    return stat.isSocket() && (uid === null || stat.uid === uid)
  } catch {
    return false
  }
}

function ownedDir(path: string, uid: number | null): boolean {
  try {
    const stat = lstatSync(path)
    return stat.isDirectory() && !stat.isSymbolicLink() && (uid === null || stat.uid === uid)
  } catch {
    return false
  }
}

/** 试连一次：连得上或者说不清（超时、权限）都算还在用，只有明确连不上才算残留。 */
export function probeSocket(path: string, timeoutMs = SOCKET_PROBE_TIMEOUT_MS): Promise<'live' | 'stale'> {
  return new Promise((resolvePromise) => {
    let settled = false
    const socket = createConnection(path)
    const finish = (state: 'live' | 'stale'): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolvePromise(state)
    }
    socket.on('error', (error) => {
      const code = errnoOf(error)
      finish(code === 'ECONNREFUSED' || code === 'ENOENT' ? 'stale' : 'live')
    })
    socket.on('connect', () => {
      finish('live')
    })
    const timer = setTimeout(() => {
      finish('live')
    }, timeoutMs)
  })
}

interface Candidate {
  socket: string
  /** 删除时连同删掉的回退目录。 */
  dir: string | null
}

function candidates(options: SocketCleanupOptions, platform: NodeJS.Platform, uid: number | null): Candidate[] {
  const found: Candidate[] = []
  for (const name of list(options.runDir)) {
    if (SOCKET_NAMES.run.test(name)) found.push({ socket: join(options.runDir, name), dir: null })
  }
  // 不指定时用环境变量（endpoint.ts 在 Linux 上拿到它就把 socket 放在那里）；传空串表示不查这一处
  const xdg = options.xdgRuntimeDir ?? process.env['XDG_RUNTIME_DIR']
  if (platform === 'linux' && xdg !== undefined && xdg !== '') {
    for (const name of list(xdg)) {
      if (SOCKET_NAMES.xdg.test(name)) found.push({ socket: join(xdg, name), dir: null })
    }
  }
  const tmp = options.tmpdir ?? osTmpdir()
  for (const name of list(tmp)) {
    const dir = join(tmp, name)
    if (SOCKET_NAMES.tempDir.test(name) && ownedDir(dir, uid)) found.push({ socket: join(dir, SOCKET_NAMES.tempSocket), dir })
  }
  return found
}

/** 删掉残留的旧 socket（以及它所在的回退目录）。逐个处理，单个失败只算「留下」。 */
export async function removeStaleSockets(options: SocketCleanupOptions): Promise<SocketCleanupResult> {
  const platform = options.platform ?? process.platform
  const result: SocketCleanupResult = { removed: 0, kept: 0 }
  if (platform === 'win32') return result
  const uid = options.uid === undefined ? currentUid() : options.uid
  const current = options.current === null ? null : resolve(options.current)
  for (const candidate of candidates(options, platform, uid)) {
    if (current !== null && resolve(candidate.socket) === current) {
      result.kept++
      continue
    }
    if (!ownedSocket(candidate.socket, uid) || (await probeSocket(candidate.socket, options.probeTimeoutMs)) === 'live') {
      result.kept++
      continue
    }
    try {
      rmSync(candidate.dir ?? candidate.socket, { recursive: true, force: true })
      result.removed++
    } catch {
      result.kept++
    }
  }
  return result
}
