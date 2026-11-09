// 冒烟测试的辅助函数：启动小程序进程并收集输出、等发现文件、以模拟 Host 的身份连 socket 并完成双向认证、Linux 沙箱判断。
// 只给 tests/smoke/ 用，Host 的启动器有自己的实现（design-spec 5.5）。

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { lstat, readFile, stat } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { FrameDecoder, encodeFrame } from '../../src/shared/ndjson.ts'
import {
  appProofMessage,
  DEFAULT_REQUEST_TIMEOUT_MS,
  hostProofMessage,
  MAX_FRAME_BYTES,
  type AppToHostNotifications,
  type AppToHostRequests,
  type AuthResult,
  type DiscoveryFile,
  type HelloParams,
  type HelloResult,
  type HostToAppNotifications,
  type HostToAppRequests,
} from '../../src/shared/protocol.ts'
import { RpcPeer } from '../../src/shared/rpc.ts'

/** 失败时附上的小程序输出行数。 */
const OUTPUT_LINES = 200

// ───────────────────────────── 进程 ─────────────────────────────

export interface ExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
  /** spawn 本身失败（找不到可执行文件等）时的系统错误码。 */
  error?: string
}

export interface CompanionProcess {
  readonly label: string
  readonly child: ChildProcess
  /** spawn 失败时为 undefined。 */
  readonly pid: number | undefined
  /** 进程退出（或 spawn 失败）时兑现，不会拒绝。 */
  readonly exited: Promise<ExitInfo>
  readonly running: boolean
  /** 最近的输出（stdout、stderr 合在一起，每行带来源），失败时附在错误信息里。 */
  output(): string
  /**
   * 等输出收齐：子进程的 exit 事件可能先于最后几块 stdout、stderr 到达，而退出前打印的往往正是出错原因。
   * 等到管道关闭（close 事件）或 ms 毫秒后返回。Chromium 的辅助进程可能继承管道、比主进程晚退出，所以不能无限等。
   */
  drain(ms?: number): Promise<void>
}

/**
 * 启动一个小程序进程。stdout、stderr 一定要读走：管道写满后 Electron 会卡在写日志上。
 * 输出只留最近 OUTPUT_LINES 行，失败时附在错误里，平时不打印（Chromium 在 CI 上的输出很多）。
 */
export function spawnCompanion(executable: string, args: readonly string[], env: NodeJS.ProcessEnv, label: string): CompanionProcess {
  const lines: string[] = []
  const push = (line: string): void => {
    lines.push(line)
    if (lines.length > OUTPUT_LINES) lines.shift()
  }
  const { promise: exited, resolve } = Promise.withResolvers<ExitInfo>()
  let streamsClosed: () => void = () => undefined
  const closed = new Promise<void>((resolveClosed) => {
    streamsClosed = resolveClosed
  })
  let running = true
  const child = spawn(executable, [...args], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false })
  child.once('error', (error: NodeJS.ErrnoException) => {
    // spawn 失败时 Node 发 error 而不一定发 exit；没人接的 error 是未捕获的异常。
    running = false
    push(`[${label}] spawn failed: ${error.code ?? error.message}`)
    resolve({ code: null, signal: null, error: error.code ?? error.message })
  })
  child.once('exit', (code, signal) => {
    running = false
    resolve({ code, signal })
  })
  child.once('close', () => {
    streamsClosed()
  })
  for (const [name, stream] of [['out', child.stdout], ['err', child.stderr]] as const) {
    let partial = ''
    stream?.on('data', (chunk: Buffer) => {
      const text = partial + chunk.toString('utf8')
      const parts = text.split(/\r?\n/)
      partial = parts.pop() ?? ''
      for (const line of parts) {
        if (line.trim() !== '') push(`[${label} ${name}] ${line}`)
      }
    })
    stream?.on('end', () => {
      if (partial.trim() !== '') push(`[${label} ${name}] ${partial}`)
      partial = ''
    })
    stream?.on('error', () => {
      // 只用来收集日志，读不到不影响测试。
    })
  }
  return {
    label,
    child,
    pid: child.pid,
    exited,
    get running() {
      return running
    },
    output: () => lines.join('\n'),
    drain: async (ms = 1_000) => {
      // 兜底的计时器不挂住事件循环：管道先关时它还在走。
      await Promise.race([closed, delay(ms, undefined, { ref: false })])
    },
  }
}

/** 进程还在时强制结束并等它退出（测试收尾用）。 */
export async function killProcess(proc: CompanionProcess | undefined): Promise<void> {
  if (proc === undefined || !proc.running) return
  proc.child.kill('SIGKILL')
  await Promise.race([proc.exited, delay(10_000, undefined, { ref: false })])
}

export function describeExit(exit: ExitInfo): string {
  if (exit.error !== undefined) return `spawn error ${exit.error}`
  return exit.signal === null ? `code ${String(exit.code)}` : `signal ${exit.signal}`
}

/** 带上小程序最近的输出，方便在 CI 日志里直接看到它为什么没起来。 */
export function withOutput(message: string, ...procs: Array<CompanionProcess | undefined>): Error {
  const sections = procs
    .filter((proc): proc is CompanionProcess => proc !== undefined)
    .map(proc => `--- ${proc.label} output (last ${OUTPUT_LINES} lines) ---\n${proc.output() || '(none)'}`)
  return new Error([message, ...sections].join('\n'))
}

/** promise 在 ms 内没有结果就失败，错误信息说明在等什么，并附上小程序的输出。 */
export async function within<T>(promise: Promise<T>, ms: number, what: string, ...procs: Array<CompanionProcess | undefined>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(withOutput(`${what}: nothing happened within ${ms} ms`, ...procs))
    }, ms)
    timer.unref()
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

// ───────────────────────────── 发现文件 ─────────────────────────────

/** 发现文件的形状核对（design-spec 5.4、protocol.ts 的 DiscoveryFile）。不对时返回原因。 */
export function checkDiscovery(value: unknown): { ok: true; discovery: DiscoveryFile } | { ok: false; reason: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, reason: 'not a JSON object' }
  const record = value as Record<string, unknown>
  const numbers = ['pid', 'protocol', 'startedAt', 'heartbeatAt'] as const
  const strings = ['appVersion', 'appBuild', 'endpoint', 'dataDir'] as const
  if (record.version !== 1) return { ok: false, reason: `version is ${JSON.stringify(record.version)}` }
  for (const key of numbers) {
    if (typeof record[key] !== 'number') return { ok: false, reason: `${key} is not a number` }
  }
  for (const key of strings) {
    if (typeof record[key] !== 'string') return { ok: false, reason: `${key} is not a string` }
  }
  return { ok: true, discovery: value as DiscoveryFile }
}

/** 读一次发现文件：不存在返回 null，存在但不合格返回原因。 */
export async function readDiscovery(path: string): Promise<{ discovery: DiscoveryFile } | { reason: string } | null> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return null
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    // 原子写入时不会读到半个文件；读到了说明小程序不是先写临时文件再改名。
    return { reason: 'not valid JSON (written without an atomic rename?)' }
  }
  const checked = checkDiscovery(value)
  return checked.ok ? { discovery: checked.discovery } : { reason: checked.reason }
}

/** 等小程序写出属于它自己（pid 相同）的发现文件。进程先退出了就立即失败，不干等到超时。 */
export async function waitForDiscovery(path: string, proc: CompanionProcess, timeoutMs: number): Promise<DiscoveryFile> {
  const deadline = Date.now() + timeoutMs
  let last = 'run/companion.json was never written'
  for (;;) {
    const read = await readDiscovery(path)
    if (read !== null) {
      if ('reason' in read) last = `run/companion.json does not match DiscoveryFile: ${read.reason}`
      else if (read.discovery.pid !== proc.pid) last = `run/companion.json names pid ${read.discovery.pid}, expected ${String(proc.pid)}`
      else return read.discovery
    }
    if (!proc.running) {
      await proc.drain()
      throw withOutput(`the companion exited with ${describeExit(await proc.exited)} before it was ready (${last})`, proc)
    }
    if (Date.now() > deadline) throw withOutput(`waiting for the discovery file timed out after ${timeoutMs} ms (${last})`, proc)
    await delay(100)
  }
}

/** Windows 命名管道的地址（`\\.\pipe\…`），不是文件系统里的路径。 */
export function isPipe(endpoint: string): boolean {
  return /^\\\\[.?]\\pipe\\/i.test(endpoint)
}

// ───────────────────────────── 模拟 Host 的连接 ─────────────────────────────

/** 冒烟测试扮演 Host：发 Host 的请求和通知，处理小程序的请求和通知。 */
export type FakeHostPeer = RpcPeer<HostToAppRequests, HostToAppNotifications, AppToHostRequests, AppToHostNotifications>

export interface HostConnection {
  readonly peer: FakeHostPeer
  /** 连接关闭时兑现，不会拒绝。 */
  readonly closed: Promise<void>
  readonly isClosed: boolean
  /** 对方发来的坏帧数量。 */
  readonly rejectedFrames: number
  close(): void
}

/**
 * 连到小程序的 socket（Unix 域套接字路径或 Windows 命名管道），用 shared 的 NDJSON 帧和 JSON-RPC 收发。
 * 发现文件可能比 listen 早一步写好（取决于小程序的实现顺序），短时间内的 ENOENT、ECONNREFUSED 重试。
 */
export async function connectHost(endpoint: string, timeoutMs = 10_000): Promise<HostConnection> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      await assertOwnSocket(endpoint)
      return wrapSocket(await openSocket(endpoint))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if ((code !== 'ENOENT' && code !== 'ECONNREFUSED') || Date.now() > deadline) throw error
      await delay(100)
    }
  }
}

/**
 * 连接前核对 socket 属主是自己（design-spec 5.4 读取方校验、审查 SEC-01 第 4 点），和 Host 的做法一致：
 * 别的本机账户在小程序退出后抢注同名路径时，属主对不上就不连。Windows 命名管道没有可比较的属主，由双向认证兜底。
 * 路径还不存在时抛 ENOENT，由 connectHost 按「还没 listen」重试。
 */
async function assertOwnSocket(endpoint: string): Promise<void> {
  if (process.platform === 'win32' || isPipe(endpoint)) return
  const info = await lstat(endpoint)
  if (!info.isSocket()) throw new Error(`the endpoint is not a socket (design-spec 5.4): ${endpoint}`)
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  if (uid !== null && info.uid !== uid) throw new Error(`the socket belongs to uid ${info.uid}, not to us (design-spec 5.4, SEC-01)`)
}

function openSocket(endpoint: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: endpoint })
    const onError = (error: Error): void => {
      socket.destroy()
      reject(error)
    }
    socket.once('error', onError)
    socket.once('connect', () => {
      socket.off('error', onError)
      resolve(socket)
    })
  })
}

function wrapSocket(socket: Socket): HostConnection {
  let closed = false
  let resolveClosed: () => void = () => undefined
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })
  const peer: FakeHostPeer = new RpcPeer({
    send: (message) => {
      // socket.write 在连接断开后不抛异常，只是异步报错；RpcPeer 要求传输已关闭时 send 抛出，请求才会立即失败。
      if (closed || socket.destroyed || !socket.writable) throw new Error('socket closed')
      socket.write(encodeFrame(message))
    },
    defaultTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    onProblem: (problem) => {
      console.warn(`[smoke] rpc problem: ${problem}`)
    },
  })
  const decoder = new FrameDecoder({
    maxFrameBytes: MAX_FRAME_BYTES,
    onFrame: (message) => {
      peer.receive(message)
    },
  })
  socket.on('data', (chunk: Buffer) => {
    decoder.push(chunk)
  })
  socket.on('end', () => {
    decoder.end()
  })
  socket.on('error', () => {
    // 由 close 事件统一处理；没人接的 error 是未捕获的异常。
  })
  socket.on('close', () => {
    closed = true
    peer.close()
    resolveClosed()
  })
  return {
    peer,
    closed: closedPromise,
    get isClosed() {
      return closed
    },
    get rejectedFrames() {
      return decoder.rejected
    },
    close: () => {
      socket.destroy()
    },
  }
}

/** 下一条指定的通知。先订阅再发会触发它的请求，免得错过。 */
export function nextNotification<M extends keyof AppToHostNotifications>(
  peer: FakeHostPeer, method: M,
): Promise<AppToHostNotifications[M]> {
  return new Promise((resolve) => {
    const off = peer.on(method, (params) => {
      off()
      resolve(params)
    })
  })
}

// ───────────────────────────── 双向认证 ─────────────────────────────

/** 口令、nonce 和证明的格式：32 字节的小写十六进制（design-spec 5.4、6；证明是 SHA-256 的结果，也是 32 字节）。 */
export const HEX_32_BYTES = /^[0-9a-f]{64}$/

/** 新的 nonce：32 字节随机数的十六进制（design-spec 6）。 */
export function newNonce(): string {
  return randomBytes(32).toString('hex')
}

/**
 * HMAC-SHA256(token, message) 的小写十六进制（design-spec 6）。密钥是 run/token 里的十六进制文本本身（按 UTF-8 取字节），
 * 不先解码成 32 字节，两端必须一致；消息用 shared 的 appProofMessage、hostProofMessage 拼，不在这里另写格式。
 */
export function proofHex(token: string, message: string): string {
  return createHmac('sha256', token).update(message, 'utf8').digest('hex')
}

/**
 * 常数时间核对证明（design-spec 6 第 3 步要求 timingSafeEqual）。actual 不是 64 位小写十六进制时直接判为不等：
 * timingSafeEqual 遇到长度不同的输入会抛异常，而 actual 来自对方，什么都可能是。
 */
/** hello 回复的形状（design-spec 6 第 2 步）：nonce 和证明都是 32 字节的小写十六进制。有问题时返回出错的字段名。 */
export function helloResultProblem(result: unknown): string | null {
  if (typeof result !== 'object' || result === null) return '(root)'
  const r = result as Record<string, unknown>
  if (typeof r.protocol !== 'number' || !Number.isInteger(r.protocol)) return 'protocol'
  for (const key of ['appVersion', 'appBuild', 'instanceId'] as const) {
    const value = r[key]
    if (typeof value !== 'string' || value.length === 0) return key
  }
  for (const key of ['appNonce', 'appProof'] as const) {
    const value = r[key]
    if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) return key
  }
  return null
}

export function proofMatches(expected: string, actual: unknown): boolean {
  if (typeof actual !== 'string' || !HEX_32_BYTES.test(actual) || !HEX_32_BYTES.test(expected)) return false
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'))
}

export interface Authenticated {
  hello: HelloResult
  auth: AuthResult
}

/**
 * 以 Host 的身份完成双向认证（design-spec 6，审查 SEC-01）：发 hello（带新的 hostNonce）→ 用口令核对小程序回来的
 * appProof → 发 auth（带 hostProof）。口令本身从不上通道。appProof 对不上时立即断开、不再发任何消息（第 3 步：
 * 挡住小程序退出后抢注端点、冒充小程序的进程），并以错误结束。
 */
export async function authenticate(host: HostConnection, token: string, hello: Omit<HelloParams, 'hostNonce'>): Promise<Authenticated> {
  const hostNonce = newNonce()
  const result = await host.peer.request('hello', { ...hello, hostNonce })
  // 先核对回复的形状，再核对证明：形状不对同样立即断开、不发 auth（design-spec 6 第 2、3 步）。
  const shapeProblem = helloResultProblem(result)
  if (shapeProblem !== null) {
    host.close()
    throw new Error(`the hello reply is malformed (${shapeProblem}); disconnected without sending auth`)
  }
  if (!proofMatches(proofHex(token, appProofMessage(hostNonce, result.appNonce)), result.appProof)) {
    host.close()
    throw new Error('appProof from the companion does not match run/token (design-spec 6 step 3); disconnected without sending auth')
  }
  const auth = await host.peer.request('auth', { hostProof: proofHex(token, hostProofMessage(hostNonce, result.appNonce)) })
  return { hello: result, auth }
}

// ───────────────────────────── 环境变量与沙箱 ─────────────────────────────

/** macOS、Linux 都传的变量。 */
const POSIX_ENV_KEYS: readonly string[] = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE']
/** Linux 另传：图形会话（xvfb-run 设的 DISPLAY、XAUTHORITY）、D-Bus 和输入法。 */
const LINUX_ENV_KEYS: readonly string[] = [
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP',
  'XDG_DATA_DIRS', 'XDG_CONFIG_DIRS', 'DBUS_SESSION_BUS_ADDRESS',
  'GTK_IM_MODULE', 'QT_IM_MODULE', 'XMODIFIERS', 'SDL_IM_MODULE',
]
/** Windows 传的变量。SystemRoot 缺了时 Winsock 等系统组件初始化会失败。 */
const WINDOWS_ENV_KEYS: readonly string[] = [
  'PATH', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'USERNAME', 'SystemRoot', 'windir', 'PATHEXT', 'ComSpec',
]

/**
 * 小程序的环境变量：照 Host 启动小程序的白名单挑（design-spec 5.5「环境变量白名单同 dsh-promptx 5.2」），
 * 测试进程的其余变量一律不传。坑：ELECTRON_RUN_AS_NODE 一传下去 Electron 就按 Node 运行、不开窗口（dsh 桌面版里的
 * 终端带着它）；NODE_OPTIONS 能往 Electron 的 Node 环境里注入代码；vitest 自己设的变量也不该让小程序看到。
 */
export function companionEnv(source: NodeJS.ProcessEnv, platform: string): NodeJS.ProcessEnv {
  const windows = platform === 'win32'
  let keys: readonly string[]
  if (windows) keys = WINDOWS_ENV_KEYS
  else if (platform === 'linux') keys = [...POSIX_ENV_KEYS, ...LINUX_ENV_KEYS]
  else keys = POSIX_ENV_KEYS
  const env: NodeJS.ProcessEnv = {}
  for (const key of keys) {
    const value = lookupEnv(source, key, windows)
    if (value !== undefined) env[key] = value
  }
  return env
}

/** Windows 的变量名不区分大小写（`Path` 和 `PATH` 是同一个）；传进来的可能是普通对象，自己再按不区分大小写找一遍。 */
function lookupEnv(source: NodeJS.ProcessEnv, key: string, caseInsensitive: boolean): string | undefined {
  const direct = source[key]
  if (direct !== undefined || !caseInsensitive) return direct
  const wanted = key.toLowerCase()
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && name.toLowerCase() === wanted) return value
  }
  return undefined
}

export interface SandboxProbe {
  /** 读 /proc 下的内核开关。 */
  readFile?: (path: string) => Promise<string>
  /** 查看 chrome-sandbox 的所有者和权限位。 */
  stat?: (path: string) => Promise<{ uid: number; mode: number }>
  /** 试建用户命名空间：true 能建、false 被拒绝、undefined 没法试。 */
  probeUserns?: () => Promise<boolean | undefined>
}

/**
 * Linux 上是否要加 `--no-sandbox`（design-spec 15「沙箱：视情况」，同 dsh-promptx D16；判断方法取自 dsh-promptx 的
 * src/companion/launch.ts）。运行时目录里的 chrome-sandbox 归 root 所有且带 setuid 位时，Chromium 用它做沙箱，不用加；
 * 否则 Chromium 要靠非特权用户命名空间，系统禁止它时（`unprivileged_userns_clone` 为 0，或
 * `apparmor_restrict_unprivileged_userns` 为 1，Ubuntu 24.04 默认如此，CI 的 ubuntu-24.04 就是这样）Electron 起不来。
 * 内核开关允许也不代表真能建：容器的 seccomp 等策略也会拦，拦住时 Chromium 退回 setuid 沙箱，而 chrome-sandbox
 * 没配好就直接中止（"The SUID sandbox helper binary was found, but is not configured correctly"），所以实际试一次。
 */
export async function needsNoSandbox(executable: string, probe: SandboxProbe = {}): Promise<boolean> {
  const statFile = probe.stat ?? stat
  const read = probe.readFile ?? ((path: string) => readFile(path, 'utf8'))
  try {
    const info = await statFile(join(dirname(executable), 'chrome-sandbox'))
    if (info.uid === 0 && (info.mode & 0o4000) !== 0) return false
  } catch {
    // 没有 chrome-sandbox 或读不了：只能靠用户命名空间，接着看内核开关。
  }
  const userns = await readSwitch(read, '/proc/sys/kernel/unprivileged_userns_clone')
  const apparmor = await readSwitch(read, '/proc/sys/kernel/apparmor_restrict_unprivileged_userns')
  if (userns === '0' || apparmor === '1') return true
  const tryUserns = probe.probeUserns ?? (process.platform === 'linux' ? probeUserNamespace : undefined)
  if (tryUserns === undefined) return false
  return (await tryUserns()) === false
}

/** 试着建一个非特权用户命名空间：能建返回 true，被拒绝返回 false，没有 unshare 命令时返回 undefined。 */
function probeUserNamespace(): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    const child = execFile('unshare', ['--user', '--map-root-user', 'true'], { timeout: 3_000, windowsHide: true }, (error) => {
      if (error === null) {
        resolve(true)
        return
      }
      resolve(error.code === 'ENOENT' ? undefined : false)
    })
    child.once('error', () => {
      // 回调里已经处理；这里只防止未捕获的 error 事件。
    })
  })
}

/** 读一个内核开关；文件不存在（这个内核没有这个开关）时返回 undefined。 */
async function readSwitch(read: (path: string) => Promise<string>, path: string): Promise<string | undefined> {
  try {
    return (await read(path)).trim()
  } catch {
    return undefined
  }
}
