// Host 一侧的发现文件、口令、socket 属主核对与卡死接管（design-spec 5.4、D25；审查 SEC-01、SEC-18）。
//
// 小程序拿到单实例锁之后才写口令 run/token（32 字节随机数的十六进制，0600）和发现文件 run/companion.json（原子写入，0600，
// 每 10 秒刷新 heartbeatAt）。Host 按这里的规则读：
// - 发现文件：pid 是大于 1 的整数；endpoint 符合本平台的格式（macOS、Linux 的 `<home>/run/s-<r>.sock`，Linux 的
//   `$XDG_RUNTIME_DIR/daybook-<r>.sock`，Windows 的 `\\.\pipe\daybook-<r>`，以及路径超长时 `$TMPDIR` 下 mkdtemp 出的
//   `daybook-XXXXXX/s.sock`）；其余字段类型正确。多出的字段忽略，新版小程序写的文件旧版 Host 照样能读；
// - Unix 上连接之前用 lstat 核对 socket 的属主是自己（process.getuid()），不是就当作没有小程序（别的本机账户可能在小程序
//   退出后抢注同名路径）；
// - 卡死接管：连不上端点、握手 15 秒没有回复、或连续 3 次 ping 不回时，看发现文件——pid 不在：删掉残留文件后启动；
//   pid 在、heartbeatAt 早于 60 秒前、且最近一次 app.state（以及发现文件的 busy）没有报告忙：按单调时钟再等 45 秒，心跳仍没刷新
//   才判定卡死；结束之前核对该 pid 的完整参数里有一个**完全等于** `--daybook-home=<本数据目录>` 的参数（按参数比较，不按子串），
//   然后 SIGKILL / taskkill /F /PID；核对不通过（pid 被无关进程复用）只删残留文件，不结束进程。
// 小程序一侧（S4a）有自己的一份同样规则的实现，两边不互相 import（AGENTS.md「代码分层」）。
//
// 读对方参数的坑（design-spec 5.4，2026-11-09 按 Chromium set_process_title.cc 更正）：Linux 上 Electron 启动后用 setproctitle
// 改写自己的 argv 内存，/proc/<pid>/cmdline 不再是 NUL 分隔的参数，而是一整行「可执行文件 开关… 位置参数…」：空格连接，
// 开关被挪到位置参数（引导目录）之前。按 NUL 拆开只得到一个带空格的长字段，和 `--daybook-home=...` 永远不相等，真卡死的小程序
// 会被当成 pid 复用、永远接管不了。所以这种形式按「空格连接的一行」处理（parseProcCmdline），并允许参数后面紧跟引导目录。
//
// 第二个坑（2026-11-10 审查）：macOS 的 ps 按语言环境决定哪些字符「可打印」，其余按 vis 规则转义。C 语言环境下非 ASCII 字节
// 全被转义（「文」输出成 `M-fM^VM^G`），任何语言环境下制表符等控制字符也被转义（`\011`）。数据目录里有中文时参数永远核对不上，
// 卡死的小程序被当成 pid 复用：不结束它，反而删掉它的发现文件、口令和 socket，Host 再起一个注定拿不到单实例锁的第二实例。
// 所以 ps 用 UTF-8 的语言环境运行（psEnv）；仍可能被转义、核对不上时按「没法核对」处理，不当成复用（argumentMayBeEscaped）。

import { lstat, readFile, rm, rmdir, stat } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'

import { silentLogger, type HostLogger } from '../background.ts'
import type { DaybookPaths } from '../paths.ts'
import type { DiscoveryFile } from '../shared/protocol.ts'
import { errnoCode, pidAlive } from './process-utils.ts'
import { execTool, systemRoot, toolEnv, type ExecTool } from './system.ts'

const BACKSLASH = String.fromCharCode(92)
/** Windows 命名管道的前缀 `\\.\pipe\`。用 fromCharCode 拼出来，免得源码里的反斜杠转义在工具链里被改写。 */
export const PIPE_PREFIX = `${BACKSLASH}${BACKSLASH}.${BACKSLASH}pipe${BACKSLASH}`
/** Unix 域套接字路径的上限（字节），和小程序一侧相同（macOS 的 sockaddr_un 只有 104 字节，留出余量）。 */
export const MAX_SOCKET_PATH_BYTES = 100
/** pid 的合法范围上限（各平台都不超过 int32）。 */
const MAX_PID = 0x7fffffff

const HEX_32 = /^[0-9a-f]{32}$/
const TOKEN = /^[0-9a-f]{64}$/
const RUN_SOCKET = /^s-[0-9a-f]{32}\.sock$/
const XDG_SOCKET = /^daybook-[0-9a-f]{32}\.sock$/
/** mkdtemp 在 `daybook-` 后补 6 个字母数字。 */
const TEMP_DIR = /^daybook-[A-Za-z0-9]{6}$/

export interface EndpointRules {
  platform: string
}

/**
 * 发现文件里的端点是否符合本平台的格式之一（design-spec 5.4「读取方校验」）。
 * `<home>/run/s-<r>.sock` 只看最后两级（`run/s-<r>.sock`）：小程序写的 home 可能是解析过符号链接的另一种写法，
 * 卡得太死会把正在运行的小程序当成不存在，再起一个第二实例。真正挡冒充的是属主核对和双向认证。
 */
export function isValidEndpoint(endpoint: unknown, rules: EndpointRules): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.includes(String.fromCharCode(0))) return false
  if (rules.platform === 'win32') {
    const prefix = `${PIPE_PREFIX}daybook-`
    return endpoint.startsWith(prefix) && HEX_32.test(endpoint.slice(prefix.length))
  }
  if (!posix.isAbsolute(endpoint) || Buffer.byteLength(endpoint) > MAX_SOCKET_PATH_BYTES) return false
  if (posix.normalize(endpoint) !== endpoint) return false
  const name = posix.basename(endpoint)
  const parent = posix.basename(posix.dirname(endpoint))
  if (RUN_SOCKET.test(name)) return parent === 'run'
  if (XDG_SOCKET.test(name)) return rules.platform === 'linux'
  return name === 's.sock' && TEMP_DIR.test(parent)
}

export type DiscoveryRead =
  | { ok: true; discovery: DiscoveryFile }
  | { ok: false; reason: 'missing' | 'unreadable' | 'invalid' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max
}

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** 校验发现文件的内容；不合格时返回 null。 */
export function parseDiscovery(raw: unknown, rules: EndpointRules): DiscoveryFile | null {
  if (!isRecord(raw) || raw.version !== 1) return null
  const { pid, appVersion, appBuild, protocol, endpoint, dataDir, appDir, runtimeDir, startedAt, heartbeatAt, busy } = raw
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1 || pid > MAX_PID) return null
  if (typeof protocol !== 'number' || !Number.isInteger(protocol) || protocol < 1) return null
  if (!boundedString(appVersion, 64) || !boundedString(appBuild, 128)) return null
  if (!isValidEndpoint(endpoint, rules)) return null
  if (!boundedString(dataDir, 4096)) return null
  if (!(rules.platform === 'win32' ? win32.isAbsolute(dataDir) : posix.isAbsolute(dataDir))) return null
  if (!boundedString(appDir, 4096) || !boundedString(runtimeDir, 4096)) return null
  if (!timestamp(startedAt) || !timestamp(heartbeatAt)) return null
  if (busy !== undefined && typeof busy !== 'boolean') return null
  const discovery: DiscoveryFile = {
    version: 1, pid, appVersion, appBuild, protocol, endpoint, dataDir, appDir, runtimeDir, startedAt, heartbeatAt,
  }
  if (busy !== undefined) discovery.busy = busy
  return discovery
}

/** 读并校验发现文件。 */
export async function readDiscovery(file: string, rules: EndpointRules): Promise<DiscoveryRead> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    return { ok: false, reason: errnoCode(error) === 'ENOENT' ? 'missing' : 'unreadable' }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    // 小程序原子写入，不会读到半个文件；读到坏的就当作没有。
    return { ok: false, reason: 'invalid' }
  }
  const discovery = parseDiscovery(raw, rules)
  return discovery === null ? { ok: false, reason: 'invalid' } : { ok: true, discovery }
}

/** 读口令：去掉首尾空白后必须是 64 位小写十六进制，否则当作没有。口令只在内存里用来算 HMAC，从不写日志。 */
export async function readToken(file: string): Promise<string | null> {
  try {
    const text = (await readFile(file, 'utf8')).trim()
    return TOKEN.test(text) ? text : null
  } catch {
    return null
  }
}

export type OwnerCheck = { ok: true } | { ok: false; reason: 'missing' | 'not-socket' | 'wrong-owner' | 'unreadable' }

/**
 * 连接之前核对 Unix 域套接字是自己的（审查 SEC-01 第 4 点）。lstat 不跟随符号链接：放一个指向别处的链接也过不了。
 * Windows 命名管道没有可比较的属主，直接通过（由双向认证兜底）。
 */
export async function checkSocketOwner(
  endpoint: string,
  options: { platform?: string; uid?: number | null } = {},
): Promise<OwnerCheck> {
  if ((options.platform ?? process.platform) === 'win32') return { ok: true }
  let info
  try {
    info = await lstat(endpoint)
  } catch (error) {
    return { ok: false, reason: errnoCode(error) === 'ENOENT' ? 'missing' : 'unreadable' }
  }
  if (!info.isSocket()) return { ok: false, reason: 'not-socket' }
  const uid = options.uid === undefined ? currentUid() : options.uid
  if (uid !== null && info.uid !== uid) return { ok: false, reason: 'wrong-owner' }
  return { ok: true }
}

export function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null
}

// ───────────────────────────── 进程的完整参数 ─────────────────────────────

/**
 * 进程的完整参数：逐个参数（Linux 上没被改写过的 /proc/<pid>/cmdline、Windows 按 CommandLineToArgvW 规则拆开的命令行），
 * 或者空格连接的一行（macOS 的 ps；Linux 上被 setproctitle 改写过的进程，包括 Electron 自己，见文件头）。
 */
export type CommandLine = { kind: 'argv'; args: string[] } | { kind: 'joined'; text: string }

/**
 * 参数里有没有一个**完全等于** expected 的参数。逐个参数时直接比较。空格连接的一行没法无歧义地拆开（路径里可能有空格），
 * 就要求 expected 整段出现、前面是行首或空格，后面是：行尾、「空格 + -」（下一个开关），或者「空格 + positionals 之一」之后
 * 紧跟行尾或空格（Linux 上开关被挪到位置参数之前，`--daybook-home=...` 是最后一个开关时后面紧跟的就是引导目录）。
 * 这样 `--daybook-home=/a` 不会匹配 `--daybook-home=/a/b`、`--daybook-home=/a b`，也不会匹配 `x--daybook-home=/a`。
 */
export function commandLineHasArg(commandLine: CommandLine, expected: string, positionals: readonly string[] = []): boolean {
  if (expected === '') return false
  if (commandLine.kind === 'argv') return commandLine.args.includes(expected)
  const { text } = commandLine
  for (let at = text.indexOf(expected); at !== -1; at = text.indexOf(expected, at + 1)) {
    const end = at + expected.length
    const startOk = at === 0 || text.charAt(at - 1) === ' '
    if (startOk && followedByArgBoundary(text, end, positionals)) return true
  }
  return false
}

function followedByArgBoundary(text: string, end: number, positionals: readonly string[]): boolean {
  if (end === text.length || text.startsWith(' -', end)) return true
  return positionals.some((positional) => {
    if (positional === '' || !text.startsWith(` ${positional}`, end)) return false
    const after = end + 1 + positional.length
    return after === text.length || text.charAt(after) === ' '
  })
}

/** 全是可打印的 ASCII（空格到 ~）：ps 在任何语言环境下都原样输出这些字符（反斜杠、引号、$、&、%、< 也一样）。 */
function printableAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code > 0x7e) return false
  }
  return true
}

/**
 * 空格连接的一行（ps 的输出、被改写的进程标题）里找不到 expected 时，差别是不是可能只来自 ps 的转义（见文件头的第二个坑）：
 * expected 里有可打印 ASCII 以外的字符，而这一行里确实有一个以同一个开关（`--daybook-home=`）开头的参数——它看起来就是一个
 * daybook 小程序，只是参数没法逐字比较。这时既不能判定是本数据目录的小程序，也不能判定 pid 被复用：判成复用会删掉一个活着的
 * 小程序的发现文件、口令和 socket。一行里根本没有这个开关时照常判定为不是。
 */
export function argumentMayBeEscaped(commandLine: CommandLine, expected: string): boolean {
  if (commandLine.kind !== 'joined' || printableAscii(expected)) return false
  const equals = expected.indexOf('=')
  const option = equals === -1 ? expected : expected.slice(0, equals + 1)
  if (option === '') return false
  const { text } = commandLine
  for (let at = text.indexOf(option); at !== -1; at = text.indexOf(option, at + 1)) {
    if (at === 0 || text.charAt(at - 1) === ' ') return true
  }
  return false
}

/**
 * 解析 /proc/<pid>/cmdline 的内容。正常进程是 NUL 分隔的参数（逐个参数精确）；被 setproctitle 改写过的进程（Chromium、Electron，
 * 见文件头）只剩一个带空格的字段、后面补满 NUL，按空格连接的一行处理。内容为空时返回 null。
 */
export function parseProcCmdline(raw: Uint8Array): CommandLine | null {
  const parts = Buffer.from(raw).toString('utf8').split(String.fromCharCode(0))
  // 结尾的 NUL（setproctitle 会把剩下的 argv 区域整段清零）拆出来都是空串，去掉。
  while (parts.length > 0 && parts.at(-1) === '') parts.pop()
  const [only] = parts
  if (only === undefined) return null
  if (parts.length === 1 && only.includes(' ')) return { kind: 'joined', text: only }
  return { kind: 'argv', args: parts }
}

function isBlank(ch: string): boolean {
  return ch === ' ' || ch === '\t'
}

/**
 * 按 CommandLineToArgvW（以及 2008 年以后的 MSVC 运行时）的规则把 Windows 命令行拆成参数：第一个参数（程序名）只认引号，
 * 不处理反斜杠；之后 2n 个反斜杠 + 引号 → n 个反斜杠 + 引号开合，2n+1 个反斜杠 + 引号 → n 个反斜杠 + 字面引号，
 * 不在引号前的反斜杠原样保留；引号内的 `""` 是一个字面引号。Node 在 Windows 上 spawn 时就是按这套规则给参数加引号的。
 */
export function parseWindowsCommandLine(line: string): string[] {
  const args: string[] = []
  const n = line.length
  let i = 0
  while (i < n && isBlank(line.charAt(i))) i++
  if (i >= n) return args
  let program = ''
  if (line.charAt(i) === '"') {
    i++
    while (i < n && line.charAt(i) !== '"') program += line.charAt(i++)
    if (i < n) i++
  } else {
    while (i < n && !isBlank(line.charAt(i))) program += line.charAt(i++)
  }
  args.push(program)
  for (;;) {
    while (i < n && isBlank(line.charAt(i))) i++
    if (i >= n) break
    let arg = ''
    let quoted = false
    while (i < n) {
      const ch = line.charAt(i)
      if (ch === BACKSLASH) {
        let count = 0
        while (i < n && line.charAt(i) === BACKSLASH) {
          count++
          i++
        }
        if (line.charAt(i) === '"') {
          arg += BACKSLASH.repeat(Math.floor(count / 2))
          if (count % 2 === 1) {
            arg += '"'
            i++
          }
        } else {
          arg += BACKSLASH.repeat(count)
        }
        continue
      }
      if (ch === '"') {
        if (quoted && line.charAt(i + 1) === '"') {
          arg += '"'
          i += 2
          continue
        }
        quoted = !quoted
        i++
        continue
      }
      if (!quoted && isBlank(ch)) break
      arg += ch
      i++
    }
    args.push(arg)
  }
  return args
}

/** 进程表：卡死接管用到的三个操作，测试时替换。 */
export interface ProcessTable {
  alive: (pid: number) => boolean
  /** 读进程的完整参数；读不到时返回 null（不结束任何进程）。 */
  commandLine: (pid: number) => Promise<CommandLine | null>
  /** 结束进程（SIGKILL / taskkill /F），返回命令是否成功发出。 */
  kill: (pid: number) => Promise<boolean>
}

export interface SystemProcessOptions {
  platform?: string
  env?: NodeJS.ProcessEnv
  exec?: ExecTool
  /** 读 /proc/<pid>/cmdline；读不到时返回 null。 */
  readProcFile?: (path: string) => Promise<Uint8Array | null>
}

/**
 * ps 的环境变量：toolEnv 的最小环境（只有 PATH），字符类型换成 UTF-8（见文件头的第二个坑：toolEnv 固定的 LC_ALL=C 会让 ps
 * 转义所有非 ASCII 字节）。只能改 LC_ALL：它优先于 LC_CTYPE。macOS 自带 en_US.UTF-8（不能写成 UTF-8，那只是 LC_CTYPE 的名字，
 * 放在 LC_ALL 里不生效）；Linux 只有读不到 /proc 时才用 ps，用 glibc、musl 都认的 C.UTF-8。语言环境不存在时 ps 退回 C，
 * 不比原来更糟，核对不上的情况由 argumentMayBeEscaped 兜住。
 */
export function psEnv(platform: string, source?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...toolEnv(platform, source), LC_ALL: platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' }
}

/**
 * 真实的进程表。Linux 读 /proc/<pid>/cmdline（parseProcCmdline：没被改写过时逐个参数精确，被 setproctitle 改写过时按空格连接的
 * 一行处理；ps 在 Linux 上也是读它、把 NUL 换成空格）；Windows 用 PowerShell 的 `Get-CimInstance Win32_Process` 取命令行再按
 * CommandLineToArgvW 规则拆开；macOS（以及读不到 /proc 的 Linux）用 `ps -ww -o command= -p <pid>`。
 * 外部命令都用绝对路径、参数数组、不经 shell；pid 先校验是整数才拼进 PowerShell 的过滤条件。命令输出不进日志。
 */
export function systemProcessTable(options: SystemProcessOptions = {}): ProcessTable {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const exec = options.exec ?? execTool
  const readProcFile = options.readProcFile ?? readFileOrNull
  return {
    alive: pid => pidAlive(pid),
    commandLine: async (pid) => {
      if (!Number.isSafeInteger(pid) || pid <= 1 || pid > MAX_PID) return null
      if (platform === 'win32') {
        const powershell = win32.join(systemRoot(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        // 坑：PowerShell 输出到管道时用控制台代码页（中文系统是 GBK），非 ASCII 的路径会乱码，先切成 UTF-8。
        const script = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`
        const result = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 15_000 })
        const text = result.stdout.trim()
        return result.code === 0 && text !== '' ? { kind: 'argv', args: parseWindowsCommandLine(text) } : null
      }
      if (platform === 'linux') {
        const raw = await readProcFile(`/proc/${pid}/cmdline`)
        const parsed = raw === null ? null : parseProcCmdline(raw)
        if (parsed !== null) return parsed
      }
      // -ww：不按终端宽度截断（输出不是终端时 BSD ps 本来就不截断，加上更稳）。语言环境用 UTF-8（psEnv），否则非 ASCII 被转义。
      const result = await exec('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], { timeoutMs: 10_000, env: psEnv(platform, env) })
      const text = result.stdout.trimEnd()
      return result.code === 0 && text !== '' ? { kind: 'joined', text } : null
    },
    kill: async (pid) => {
      if (!Number.isSafeInteger(pid) || pid <= 1 || pid > MAX_PID) return false
      if (platform === 'win32') {
        const taskkill = win32.join(systemRoot(env), 'System32', 'taskkill.exe')
        const result = await exec(taskkill, ['/F', '/PID', String(pid)], { timeoutMs: 10_000 })
        return result.code === 0
      }
      try {
        process.kill(pid, 'SIGKILL')
        return true
      } catch (error) {
        // 已经不在了也算达到目的：后面按 pid 是否还在判定。
        return errnoCode(error) === 'ESRCH'
      }
    },
  }
}

async function readFileOrNull(path: string): Promise<Uint8Array | null> {
  try {
    return await readFile(path)
  } catch {
    return null
  }
}

// ───────────────────────────── 残留文件 ─────────────────────────────

export interface LeftoverOptions {
  paths: Pick<DaybookPaths, 'discovery' | 'token'>
  platform?: string
  uid?: number | null
  logger?: HostLogger
}

/**
 * 删掉已退出（或被结束、pid 被复用）的小程序留下的文件：
 * - 发现文件：只在它仍是这一份（同一 pid、同一启动时刻）时删，别的实例刚写好的新文件不能当成残留删掉；
 * - 口令：只在它的修改时间不晚于这一份的最后一次心跳时删。小程序先写口令再写发现文件，新实例刚写好、还没来得及写发现文件的
 *   口令不能删，否则新实例就一直没有口令可用；
 * - socket：路径符合端点格式、确实是自己的 socket 时删；mkdtemp 出来的回退目录空了也删。
 * 失败只记日志。
 */
export async function removeLeftovers(discovery: DiscoveryFile, options: LeftoverOptions): Promise<void> {
  const platform = options.platform ?? process.platform
  const logger = options.logger ?? silentLogger
  try {
    const current = await readDiscovery(options.paths.discovery, { platform })
    if (current.ok && current.discovery.pid === discovery.pid && current.discovery.startedAt === discovery.startedAt) {
      await rm(options.paths.discovery, { force: true })
    }
    try {
      if ((await stat(options.paths.token)).mtimeMs <= discovery.heartbeatAt) await rm(options.paths.token, { force: true })
    } catch {
      // 口令文件已经不在了。
    }
    if (platform !== 'win32' && isValidEndpoint(discovery.endpoint, { platform })) {
      const owner = await checkSocketOwner(discovery.endpoint, { platform, uid: options.uid === undefined ? currentUid() : options.uid })
      if (owner.ok) await rm(discovery.endpoint, { force: true })
      const parent = posix.dirname(discovery.endpoint)
      if (TEMP_DIR.test(posix.basename(parent))) await rmdir(parent).catch(() => undefined)
    }
  } catch (error) {
    logger.warn('companion leftovers: cannot remove: %s', errnoCode(error) ?? 'error')
  }
}

// ───────────────────────────── 卡死接管 ─────────────────────────────

export interface StuckTimings {
  /** 心跳旧于这么久才开始怀疑（墙上时钟，和 heartbeatAt 比）。 */
  staleMs: number
  /** 开始怀疑之后再观察这么久（单调时钟）。 */
  confirmMs: number
  /** 观察期间隔多久重读一次发现文件（心跳恢复时提前结束）。 */
  pollMs: number
  /** 结束进程后最多等它退出多久。 */
  exitWaitMs: number
  exitPollMs: number
}

export const STUCK_TIMINGS: Readonly<StuckTimings> = {
  staleMs: 60_000,
  confirmMs: 45_000,
  pollMs: 5_000,
  exitWaitMs: 10_000,
  exitPollMs: 200,
}

/** 时钟：墙上时钟和发现文件的 heartbeatAt 比；单调时钟在系统睡眠期间不走，电脑刚醒时小程序的心跳会先补上，不会被误判。 */
export interface StuckClock {
  now: () => number
  monotonic: () => number
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
}

export const SYSTEM_CLOCK: StuckClock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  sleep: async (ms, signal) => {
    await delay(ms, undefined, signal === undefined ? {} : { signal })
  },
}

/**
 * - absent：没有可用的发现文件（小程序没在运行，或文件写坏了）→ 可以启动；
 * - gone：pid 已经不在 → 删掉残留文件，可以启动；
 * - alive：心跳新鲜、观察期间刷新了、或被新实例替换了 → 不启动，接着试连；
 * - busy：小程序报告正在做长操作 → 只记录，不判定卡死；
 * - exited：观察期间它自己退出了 → 删掉残留文件，可以启动；
 * - killed：确认卡死、参数核对通过、已结束并退出 → 删掉残留文件，可以启动；
 * - kill-failed：结束命令失败或进程没退出 → 不启动；
 * - reused：参数核对不通过（pid 被无关进程复用）→ 只删残留文件，不结束进程，可以启动；
 * - unverified：读不到对方的参数，或者参数可能被 ps 转义了、没法逐字核对（argumentMayBeEscaped）→ 不结束任何进程、
 *   不删残留文件，不启动。
 */
export type StuckOutcome = 'absent' | 'gone' | 'alive' | 'busy' | 'exited' | 'killed' | 'kill-failed' | 'reused' | 'unverified'

/** 这些结果之后可以启动新的小程序。 */
export function canStartAfter(outcome: StuckOutcome): boolean {
  return outcome === 'absent' || outcome === 'gone' || outcome === 'exited' || outcome === 'killed' || outcome === 'reused'
}

export interface StuckInput {
  /** 读发现文件；没有或不合格时返回 null。 */
  readDiscovery: () => Promise<DiscoveryFile | null>
  /** 删除残留文件（removeLeftovers）。 */
  removeLeftovers: (discovery: DiscoveryFile) => Promise<void>
  /** `--daybook-home=<本数据目录>`，和启动参数的写法完全一致（launch.ts 的 homeArgument）。 */
  homeArg: string
  /**
   * 小程序的位置参数：所有启动方都只给一个，引导目录 `<home>/app/boot`（design-spec 5.3）。Linux 上被改写过的进程标题里
   * 开关排在它前面，核对 homeArg 时允许后面紧跟它（见文件头）。
   */
  positionals?: readonly string[]
  /** 最近一次 app.state 报告了 busy。 */
  lastBusy: boolean
  processes: ProcessTable
  clock?: StuckClock
  timings?: Partial<StuckTimings>
  logger?: HostLogger
  signal?: AbortSignal
}

/** 按 D25 的规则判断发现文件里的小程序是否卡死，必要时结束它（design-spec 5.4「卡死接管」）。 */
export async function resolveStuck(input: StuckInput): Promise<StuckOutcome> {
  const t: StuckTimings = { ...STUCK_TIMINGS, ...input.timings }
  const clock = input.clock ?? SYSTEM_CLOCK
  const logger = input.logger ?? silentLogger
  const first = await input.readDiscovery()
  if (first === null) return 'absent'
  if (!input.processes.alive(first.pid)) {
    await input.removeLeftovers(first)
    return 'gone'
  }
  const busy = first.busy === true || input.lastBusy
  if (clock.now() - first.heartbeatAt <= t.staleMs) return busy ? 'busy' : 'alive'

  // 心跳过期时，即使发现文件标为忙碌，也要辨认 pid 是否已经被另一个进程复用。
  if (!busy) {
    logger.warn('companion heartbeat is stale (pid %d); confirming before taking over', first.pid)
    const since = clock.monotonic()
    for (;;) {
      const elapsed = clock.monotonic() - since
      if (elapsed >= t.confirmMs) break
      await clock.sleep(Math.min(t.pollMs, t.confirmMs - elapsed), input.signal)
      if (!input.processes.alive(first.pid)) {
        await input.removeLeftovers(first)
        return 'exited'
      }
      const again = await input.readDiscovery()
      if (again === null || again.pid !== first.pid || again.startedAt !== first.startedAt || again.heartbeatAt !== first.heartbeatAt) return 'alive'
      if (again.busy === true) return 'busy'
    }
  }

  const commandLine = await input.processes.commandLine(first.pid)
  if (commandLine === null) {
    if (busy) return 'busy'
    logger.warn('companion pid %d: cannot read its arguments; not taking over', first.pid)
    return 'unverified'
  }
  if (!commandLineHasArg(commandLine, input.homeArg, input.positionals ?? [])) {
    if (argumentMayBeEscaped(commandLine, input.homeArg)) {
      if (busy) return 'busy'
      // 看起来是一个 daybook 小程序，只是参数没法逐字比较（数据目录里有 ps 会转义的字符）：不结束它，也不删它的文件。
      logger.warn('companion pid %d: its arguments cannot be compared exactly; not taking over', first.pid)
      return 'unverified'
    }
    logger.warn('companion pid %d now belongs to another program; removing the stale discovery file only', first.pid)
    await input.removeLeftovers(first)
    return 'reused'
  }
  if (busy) return 'busy'
  logger.warn('companion pid %d is stuck; ending it', first.pid)
  if (!(await input.processes.kill(first.pid))) return 'kill-failed'
  const killedAt = clock.monotonic()
  while (input.processes.alive(first.pid)) {
    if (clock.monotonic() - killedAt >= t.exitWaitMs) return 'kill-failed'
    await clock.sleep(t.exitPollMs, input.signal)
  }
  await input.removeLeftovers(first)
  return 'killed'
}
