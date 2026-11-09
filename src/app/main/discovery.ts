// 口令文件和发现文件（design-spec 5.4「口令」「发现文件」）。
// - 口令 run/token：每次启动生成 32 字节随机数的十六进制，0600。只用来算 HMAC，不在通道上传输（第 6 节）。
//   只有拿到单实例锁的实例才生成（审查加固 4：第二个实例不会改写口令）：issueToken 要求出示 InstanceLock。
// - 发现文件 run/companion.json（契约 shared/protocol.ts 的 DiscoveryFile）：每次启动重写，原子写入，0600；
//   每 10 秒刷新 heartbeatAt（重写整个文件）；busy 跟着 app.state 的 busy 变，变化时立即重写；
//   退出时删除发现文件和口令文件（只删自己写的那份）。
// - run/ 写之前先确保存在且是 0700：端点不一定建它（Linux 的 $XDG_RUNTIME_DIR、路径超长时的 mkdtemp 回退都不在 run/ 里），
//   全新的数据目录上直接写会 ENOENT，发现文件写不出来就没有 Host 能找到小程序。
// - 读取方校验：pid 是大于 1 的整数；endpoint 符合三种格式之一（endpoint.ts）。卡死接管（instance.ts）和 Host 都按它读。

import { randomBytes } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { PROTOCOL_VERSION, HEARTBEAT_INTERVAL_MS, type DiscoveryFile } from '../../shared/protocol.ts'
import { isValidEndpoint } from './endpoint.ts'
import type { InstanceLock } from './instance.ts'
import { errorCode, type CompanionLogger } from './logger.ts'
import { MAX_PID, errnoCode } from './infra/process.ts'
import { ensureSecureDir, writeFileAtomic } from './perms.ts'

export const TOKEN_BYTES = 32
const TOKEN_PATTERN = /^[0-9a-f]{64}$/

export function generateToken(randomHex: (bytes: number) => string = bytes => randomBytes(bytes).toString('hex')): string {
  const token = randomHex(TOKEN_BYTES)
  if (!TOKEN_PATTERN.test(token)) throw new Error('token generator returned an invalid value')
  return token
}

/** 生成这次启动的口令并以 0600 原子写入（所在的 run/ 不在时建成 0700）。必须先拿到单实例锁。 */
export function issueToken(lock: InstanceLock, file: string, randomHex?: (bytes: number) => string): string {
  lock.assertHeld()
  const token = generateToken(randomHex)
  ensureSecureDir(dirname(file))
  writeFileAtomic(file, token)
  return token
}

/** 读口令：去掉首尾空白后必须是 64 位小写十六进制，否则当作没有。 */
export function readToken(file: string): string | null {
  try {
    const text = readFileSync(file, 'utf8').trim()
    return TOKEN_PATTERN.test(text) ? text : null
  } catch {
    return null
  }
}

export type DiscoveryRead =
  | { ok: true; discovery: DiscoveryFile }
  | { ok: false; reason: 'missing' | 'unreadable' | 'invalid-json' | 'invalid' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function shortString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max
}

/**
 * 校验发现文件的内容。字段不全、类型不对、pid 不是大于 1 的整数、端点格式不对时返回 null。
 * 多出来的字段忽略（新版小程序写的文件，旧版读取方照样能用）；没有 busy 字段时按不忙处理，返回值里 busy 总是写明。
 */
export function parseDiscovery(raw: unknown, platform: NodeJS.Platform = process.platform): DiscoveryFile | null {
  if (!isRecord(raw) || raw.version !== 1) return null
  const { pid, appVersion, appBuild, protocol, endpoint, dataDir, appDir, runtimeDir, startedAt, heartbeatAt, busy } = raw
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1 || pid > MAX_PID) return null
  if (typeof protocol !== 'number' || !Number.isInteger(protocol) || protocol < 1) return null
  if (!shortString(appVersion, 64) || !shortString(appBuild, 128)) return null
  if (!isValidEndpoint(endpoint, platform)) return null
  if (typeof dataDir !== 'string' || !isAbsolute(dataDir)) return null
  if (!shortString(appDir, 4096) || !shortString(runtimeDir, 4096)) return null
  if (!isTimestamp(startedAt) || !isTimestamp(heartbeatAt)) return null
  if (busy !== undefined && typeof busy !== 'boolean') return null
  return {
    version: 1,
    pid,
    appVersion,
    appBuild,
    protocol,
    endpoint,
    dataDir,
    appDir,
    runtimeDir,
    startedAt,
    heartbeatAt,
    busy: busy ?? false,
  }
}

export function readDiscovery(file: string, platform: NodeJS.Platform = process.platform): DiscoveryRead {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    return { ok: false, reason: errnoCode(error) === 'ENOENT' ? 'missing' : 'unreadable' }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'invalid-json' }
  }
  const discovery = parseDiscovery(raw, platform)
  return discovery === null ? { ok: false, reason: 'invalid' } : { ok: true, discovery }
}

/**
 * 只在发现文件仍是 expected 那一份（同一 pid、同一启动时刻）时删除它。卡死接管、退出清理用：
 * 别的实例刚写好的新文件不能被当成残留删掉。读和删之间仍有极短的窗口，心跳每 10 秒重写整个文件，误删也会自愈。
 */
export function removeDiscoveryIf(file: string, expected: { pid: number; startedAt: number }): boolean {
  const read = readDiscovery(file)
  if (!read.ok || read.discovery.pid !== expected.pid || read.discovery.startedAt !== expected.startedAt) return false
  rmSync(file, { force: true })
  return true
}

export interface DiscoveryInfo {
  pid: number
  appVersion: string
  appBuild: string
  endpoint: string
  /** `--daybook-home` 的目录 <dsh>/daybook。 */
  dataDir: string
  /**
   * 正在运行的安装副本目录：主进程包 main.cjs 自己的 __dirname（副本根目录）。不能用 app.getAppPath()：
   * 它指向引导目录 app/boot（design-spec 5.3），Host 清理旧副本时会把真正在用的那份删掉。
   */
  appDir: string
  /** 正在使用的 Electron 运行时版本目录：paths.ts 的 runtimeVersionDir(process.execPath, <home>)。 */
  runtimeDir: string
  startedAt: number
}

export interface DiscoveryPublisherOptions {
  lock: InstanceLock
  file: string
  tokenFile: string
  info: DiscoveryInfo
  logger: CompanionLogger
  now?: () => number
  intervalMs?: number
}

/** 写发现文件并按心跳刷新。只有拿到单实例锁的实例能创建它。 */
export class DiscoveryPublisher {
  readonly #file: string
  readonly #tokenFile: string
  readonly #logger: CompanionLogger
  readonly #now: () => number
  readonly #intervalMs: number
  #discovery: DiscoveryFile
  #timer: ReturnType<typeof setInterval> | null = null
  #stopped = false

  constructor(options: DiscoveryPublisherOptions) {
    options.lock.assertHeld()
    this.#file = options.file
    this.#tokenFile = options.tokenFile
    this.#logger = options.logger
    this.#now = options.now ?? (() => Date.now())
    this.#intervalMs = options.intervalMs ?? HEARTBEAT_INTERVAL_MS
    const at = this.#now()
    this.#discovery = {
      version: 1,
      pid: options.info.pid,
      appVersion: options.info.appVersion,
      appBuild: options.info.appBuild,
      protocol: PROTOCOL_VERSION,
      endpoint: options.info.endpoint,
      dataDir: options.info.dataDir,
      appDir: options.info.appDir,
      runtimeDir: options.info.runtimeDir,
      startedAt: options.info.startedAt,
      heartbeatAt: at,
      busy: false,
    }
  }

  /** 当前内容的副本。 */
  current(): DiscoveryFile {
    return { ...this.#discovery }
  }

  /**
   * 立即写一次，然后每 10 秒刷新心跳。返回第一次是否写成：写不成时没有 Host 能找到小程序，
   * 入口据此记日志并让菜单栏进入「需要注意」；心跳照常重试，之后写成了就恢复。已经启动或已停止时返回 false。
   */
  start(): boolean {
    if (this.#stopped || this.#timer !== null) return false
    const written = this.#write()
    this.#timer = setInterval(() => {
      this.heartbeat()
    }, this.#intervalMs)
    // 心跳不应阻止进程退出（单测里也不留悬空的计时器）。
    this.#timer.unref()
    return written
  }

  heartbeat(): void {
    if (this.#stopped) return
    this.#discovery = { ...this.#discovery, heartbeatAt: this.#now() }
    this.#write()
  }

  /** 长操作开始、结束时立即写一次，卡死判定方马上能看到（接在 HostHub.onAppStateChange 上，跟着 app.state 的 busy）。 */
  setBusy(busy: boolean): void {
    if (this.#stopped || this.#discovery.busy === busy) return
    this.#discovery = { ...this.#discovery, busy, heartbeatAt: this.#now() }
    this.#write()
  }

  /** 停止心跳，删除发现文件和口令文件。发现文件已经不是自己写的那份时两样都不动。 */
  stop(): void {
    if (this.#stopped) return
    this.#stopped = true
    if (this.#timer !== null) clearInterval(this.#timer)
    this.#timer = null
    try {
      const read = readDiscovery(this.#file)
      const ours = !read.ok || (read.discovery.pid === this.#discovery.pid && read.discovery.startedAt === this.#discovery.startedAt)
      if (!ours) return
      rmSync(this.#file, { force: true })
      rmSync(this.#tokenFile, { force: true })
    } catch (error) {
      this.#logger.warn('discovery.remove-failed', { error: errorCode(error) })
    }
  }

  #write(): boolean {
    try {
      // run/ 可能还不在（见文件头），也可能运行中被删掉：每次写之前确保它在，代价只是一次 stat。
      ensureSecureDir(dirname(this.#file))
      // 心跳文件随时会被重写，不需要 fsync；改名保证读取方看到的总是完整的一份。
      writeFileAtomic(this.#file, `${JSON.stringify(this.#discovery)}\n`, { fsync: false })
      return true
    } catch (error) {
      this.#logger.warn('discovery.write-failed', { error: errorCode(error) })
      return false
    }
  }
}
