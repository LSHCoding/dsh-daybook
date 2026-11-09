// 单实例与启动顺序（design-spec 4.1 第 2 点、5.4「启动顺序」「卡死接管」，D6、D25）。
//
// 启动顺序（主进程，ready 之前，beginStartup）：
// 1. process.umask(0o077)；解析参数，没有 --daybook-home 就在 stderr 写原因并以退出码 2 退出；
// 2. app.setPath('userData', <home>/electron)：Electron 的单实例锁放在 userData 里，必须先设好它再取锁，
//    这样 Host、启动入口、开机自启不管用什么参数写法启动，都落到同一把锁上（审查 API I-1）；
// 3. app.requestSingleInstanceLock({ open })：拿到锁的实例在 second-instance 事件里读 additionalData.open
//    （parseSecondInstanceIntent；argv 可能被重排、被 Chromium 追加参数，只作兜底）；
// 4. 没拿到锁：按发现文件判断第一个实例是否卡死（checkStuckInstance）；卡死就结束它，等它退出后 app.relaunch() 再 app.exit(0)；
//    没卡死就直接 app.exit(0)（第一个实例已经收到意图）；
// 5. 拿到锁之后才生成口令、打开端点、写发现文件：这几步都要出示 InstanceLock，而它只能在这里拿到锁时构造。
//    拿到锁时顺带把 <home> 和 run/ 收紧或建成 0700（run/ 放口令和发现文件，端点不一定建它）。
//
// 卡死接管（D25 的规则）：发现文件的 pid 活着、heartbeatAt 早于 60 秒前、且没有报告 busy → 记下，按单调时钟再等 45 秒，
// 心跳仍没刷新、也没开始 busy 才判定卡死。结束之前核对该 pid 的完整参数里有一个**完全等于** `--daybook-home=<本数据目录>`
// 的参数，然后 SIGKILL / taskkill /F /PID。核对不通过（pid 被无关进程复用）只删残留的发现文件，不结束进程。
// 单调时钟在系统睡眠期间不走：电脑刚醒时第一个实例的心跳会先补上，不会被误判。
//
// 读对方参数的坑：Linux 上 Chromium（Electron）启动时用 setproctitle 改写自己的 argv 内存，/proc/<pid>/cmdline 不再是
// NUL 分隔的参数，而是一整行「可执行文件 开关… 位置参数…」：空格连接，所有开关被挪到位置参数（引导目录）之前
// （base/process/set_process_title.cc + base::CommandLine 的排序）。按 NUL 拆开会得到一个带空格的长参数，
// 和 `--daybook-home=...` 永远不相等，真卡死的实例会被当成 pid 复用、永远接管不了。所以这种形式按「空格连接的一行」处理，
// 并且允许参数后面紧跟引导目录。

import { existsSync, readFileSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import type { DiscoveryFile } from '../../shared/protocol.ts'
import {
  ARG_PREFIX, EXIT_CODE_BAD_ARGS, parseArgs,
  type ArgsProblem, type CompanionArgs, type LaunchSource, type OpenTarget,
} from './args.ts'
import { readDiscovery, removeDiscoveryIf } from './discovery.ts'
import { errorCode, type CompanionLogger } from './logger.ts'
import { companionPaths, type CompanionPaths } from './paths.ts'
import { applySecureUmask, ensureSecureDir } from './perms.ts'
import { errnoCode, errorLine, pidAlive, runCommand, type CommandRunner } from './infra/process.ts'

const BACKSLASH = String.fromCharCode(92)

/** 只有 beginStartup 能拿到的钥匙：InstanceLock 的构造函数要求出示它，模块外拿不到，也就伪造不了锁。 */
const MINT: unique symbol = Symbol('daybook.instance-lock')

/** 「已经拿到 Electron 单实例锁」的凭证。生成口令、写发现文件、打开 socket 服务都要出示它（5.4 第 5 步）。 */
export class InstanceLock {
  readonly home: string
  readonly #held: boolean

  constructor(key: typeof MINT, home: string) {
    this.#held = key === MINT
    this.home = home
  }

  assertHeld(): void {
    if (!this.#held) throw new Error('the single-instance lock is not held')
  }
}

/** beginStartup 用到的 Electron app 的子集；Electron 的 app 对象本身就满足这个接口。 */
export interface InstanceApp {
  setPath(name: 'userData', path: string): void
  requestSingleInstanceLock(additionalData?: Record<string, unknown>): boolean
  relaunch(options?: { args?: string[]; execPath?: string }): void
  exit(exitCode?: number): void
}

/** 交给第一个实例的意图（requestSingleInstanceLock 的 additionalData）。 */
export interface SecondInstanceData {
  version: 1
  open: OpenTarget | null
  launch: LaunchSource | null
}

export interface StartupDeps {
  argv: readonly string[]
  app: InstanceApp
  platform?: NodeJS.Platform
  umask?: (mask: number) => number
  writeStderr?: (text: string) => void
}

/** 拿到锁之后整理 <home> 和 run/ 权限的结果。 */
export interface HomeReport {
  /** 这次启动之前 <home> 还不存在（Windows 上据此决定要不要跑 restrictWindowsAcl）。 */
  created: boolean
  /** <home> 原来宽于 0700，已收紧。 */
  tightened: boolean
  /** 建立或收紧 <home>、run/ 失败的原因（系统错误码）；调用方记日志并让菜单栏进入「需要注意」，不阻止启动（路径 A 必须可用）。 */
  error: string | null
}

export type StartupResult =
  | { kind: 'bad-args'; problem: ArgsProblem }
  | { kind: 'secondary'; args: CompanionArgs; paths: CompanionPaths }
  | { kind: 'primary'; args: CompanionArgs; paths: CompanionPaths; lock: InstanceLock; home: HomeReport }

/**
 * 按 5.4 的顺序完成第 1 至第 3 步。返回 primary 时调用方继续第 5 步（issueToken、createEndpoint、IpcServer、DiscoveryPublisher）；
 * 返回 secondary 时调用方交给 resolveSecondInstance；bad-args 时已经调用了 app.exit(2)。
 * 拿到锁之后把 <home> 收紧到 0700（已存在但权限更宽时），并建好 0700 的 run/；home.created 为 true 时，
 * Windows 上由调用方再跑 restrictWindowsAcl。
 */
export function beginStartup(deps: StartupDeps): StartupResult {
  const platform = deps.platform ?? process.platform
  applySecureUmask(deps.umask)
  const parsed = parseArgs(deps.argv, platform)
  if (!parsed.ok) {
    const write = deps.writeStderr ?? ((text: string) => {
      process.stderr.write(text)
    })
    write(`[daybook] ${parsed.message}\n`)
    deps.app.exit(EXIT_CODE_BAD_ARGS)
    return { kind: 'bad-args', problem: parsed.problem }
  }
  const { args } = parsed
  const paths = companionPaths(args.home, platform)
  // <home> 是否原本就在：Chromium 取锁时会顺手建出 userData（连同 <home>），之后就看不出是不是第一次创建了。
  const existed = existsSync(paths.home)
  deps.app.setPath('userData', paths.userDataDir)
  const data: SecondInstanceData = { version: 1, open: args.open, launch: args.launch }
  if (!deps.app.requestSingleInstanceLock({ ...data })) return { kind: 'secondary', args, paths }
  let home: HomeReport = { created: !existed, tightened: false, error: null }
  try {
    home = { ...home, tightened: ensureSecureDir(paths.home, platform).tightened }
    // 口令和发现文件写在 run/ 里，端点却不一定建它（Linux 的 $XDG_RUNTIME_DIR、超长路径的 mkdtemp 回退）：
    // 全新的数据目录上第 5 步会 ENOENT。拿到锁就建好，也顺带收紧已存在但过宽的 run/。
    ensureSecureDir(paths.runDir, platform)
  } catch (error) {
    home = { ...home, error: errnoCode(error) ?? errorLine(error) }
  }
  return { kind: 'primary', args, paths, lock: new InstanceLock(MINT, args.home), home }
}

export interface SecondInstanceIntent {
  open: OpenTarget | null
  launch: LaunchSource | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asOpen(value: unknown): OpenTarget | null {
  return value === 'main' || value === 'capture' ? value : null
}

function asLaunch(value: unknown): LaunchSource | null {
  return value === 'host' || value === 'autostart' || value === 'launcher' ? value : null
}

/**
 * 第一个实例收到 second-instance 时解析意图：优先 additionalData（原样转交，不会被重排），
 * 认不出时才从 argv 里找 --daybook-open= / --daybook-launch=（Electron 文档：argv 的顺序可能变、可能多出 Chromium 的参数）。
 */
export function parseSecondInstanceIntent(argv: readonly string[], additionalData: unknown): SecondInstanceIntent {
  if (isRecord(additionalData) && additionalData.version === 1) {
    return { open: asOpen(additionalData.open), launch: asLaunch(additionalData.launch) }
  }
  let open: OpenTarget | null = null
  let launch: LaunchSource | null = null
  for (const arg of argv) {
    if (arg.startsWith(ARG_PREFIX.open)) open = asOpen(arg.slice(ARG_PREFIX.open.length)) ?? open
    else if (arg.startsWith(ARG_PREFIX.launch)) launch = asLaunch(arg.slice(ARG_PREFIX.launch.length)) ?? launch
  }
  return { open, launch }
}

// ───────────────────────────── 卡死接管 ─────────────────────────────

export interface TakeoverTimings {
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

export const TAKEOVER_TIMINGS: Readonly<TakeoverTimings> = {
  staleMs: 60_000,
  confirmMs: 45_000,
  pollMs: 5_000,
  exitWaitMs: 10_000,
  exitPollMs: 200,
}

/**
 * 进程的完整参数：逐个参数（Linux 上没改写过的 /proc/<pid>/cmdline、Windows 按 CommandLineToArgvW 规则拆开的命令行），
 * 或者空格连接的一行（macOS 的 ps；Linux 上被 setproctitle 改写过的进程，包括 Electron 自己，见文件头）。
 */
export type CommandLine = { kind: 'argv'; args: string[] } | { kind: 'joined'; text: string }

export interface TakeoverDeps {
  readDiscovery: () => DiscoveryFile | null
  pidAlive: (pid: number) => boolean
  readCommandLine: (pid: number) => Promise<CommandLine | null>
  /** 结束进程（SIGKILL / taskkill /F），返回命令是否成功发出。 */
  kill: (pid: number) => Promise<boolean>
  /** 删除仍是这一份的残留发现文件（pid 被复用时）。 */
  removeStaleDiscovery: (discovery: DiscoveryFile) => void
  now: () => number
  monotonic: () => number
  sleep: (ms: number) => Promise<void>
  logger: CompanionLogger
  timings?: Partial<TakeoverTimings>
}

/**
 * - no-discovery：没有可判断的发现文件（第一个实例还没写，或者写坏了）→ 直接退出；
 * - holder-gone：发现文件里的 pid 已经不在：锁的持有者是一个刚启动、还没写发现文件的实例 → 直接退出；
 * - alive / busy：心跳新鲜、观察期间刷新了、被新实例替换了，或者正在做长操作 → 直接退出；
 * - exited：观察期间它自己退出了 → relaunch；
 * - killed：确认卡死、参数核对通过、已结束并退出 → relaunch；
 * - kill-failed：结束命令失败或进程没退出 → 直接退出；
 * - pid-reused：参数核对不通过（pid 被无关进程复用）→ 只删残留的发现文件，直接退出；
 * - unverified：读不到对方的参数，没法核对 → 不结束任何进程，直接退出。
 */
export type TakeoverOutcome = 'no-discovery' | 'holder-gone' | 'alive' | 'busy' | 'exited' | 'killed' | 'kill-failed' | 'pid-reused' | 'unverified'

/**
 * 判断第一个实例是否卡死，必要时结束它。homeArg 是本进程收到的 `--daybook-home=...` 原文。
 * busy 为真（正在恢复、全量清除、整库备份）时一律不接管，观察期间开始 busy 也一样（审查 SEC-18）。
 */
export async function checkStuckInstance(homeArg: string, deps: TakeoverDeps): Promise<TakeoverOutcome> {
  const t: TakeoverTimings = { ...TAKEOVER_TIMINGS, ...deps.timings }
  const first = deps.readDiscovery()
  if (first === null) return 'no-discovery'
  if (!deps.pidAlive(first.pid)) return 'holder-gone'
  if (first.busy) return 'busy'
  if (deps.now() - first.heartbeatAt <= t.staleMs) return 'alive'

  deps.logger.warn('instance.heartbeat-stale', { pid: first.pid })
  const since = deps.monotonic()
  for (;;) {
    const elapsed = deps.monotonic() - since
    if (elapsed >= t.confirmMs) break
    await deps.sleep(Math.min(t.pollMs, t.confirmMs - elapsed))
    if (!deps.pidAlive(first.pid)) return 'exited'
    const again = deps.readDiscovery()
    if (again === null || again.pid !== first.pid || again.startedAt !== first.startedAt || again.heartbeatAt !== first.heartbeatAt) return 'alive'
    if (again.busy) return 'busy'
  }

  const commandLine = await deps.readCommandLine(first.pid)
  if (commandLine === null) return 'unverified'
  if (!commandLineHasArg(commandLine, homeArg, launchPositionals(homeArg))) {
    deps.removeStaleDiscovery(first)
    return 'pid-reused'
  }
  if (!(await deps.kill(first.pid))) return 'kill-failed'
  const killedAt = deps.monotonic()
  while (deps.pidAlive(first.pid)) {
    if (deps.monotonic() - killedAt >= t.exitWaitMs) return 'kill-failed'
    await deps.sleep(t.exitPollMs)
  }
  return 'killed'
}

/**
 * 没拿到锁的实例（5.4 第 4 步）：判断、必要时接管，然后退出。第一个实例已经卡死并被结束、或者在观察期间自己退出时，
 * 先 app.relaunch()（同样的参数）再 app.exit(0)，新进程会拿到锁。判断过程本身出错时按「没法核对」处理，不结束任何进程。
 */
export async function resolveSecondInstance(app: InstanceApp, homeArg: string, deps: TakeoverDeps): Promise<TakeoverOutcome> {
  let outcome: TakeoverOutcome
  try {
    outcome = await checkStuckInstance(homeArg, deps)
  } catch (error) {
    deps.logger.warn('instance.takeover-failed', { error: errorCode(error) })
    outcome = 'unverified'
  }
  deps.logger.info('instance.secondary', { outcome })
  if (outcome === 'exited' || outcome === 'killed') app.relaunch()
  app.exit(0)
  return outcome
}

/**
 * 所有启动方都把引导目录 `<home>/app/boot` 作为唯一的位置参数（design-spec 5.3）。Linux 上 Chromium 改写过的那一行里，
 * 开关排在位置参数前面，`--daybook-home=...` 是最后一个开关时后面紧跟的就是它。引导目录由同一份 home 原文拼出，
 * 不会把 `--daybook-home=/a` 和 `--daybook-home=/a b` 混为一谈。
 */
function launchPositionals(homeArg: string): string[] {
  if (!homeArg.startsWith(ARG_PREFIX.home)) return []
  const home = homeArg.slice(ARG_PREFIX.home.length)
  return home === '' ? [] : [posix.join(home, 'app', 'boot')]
}

/**
 * 参数里有没有一个完全等于 expected 的参数。逐个参数时直接比较。空格连接的一行（macOS 的 ps、Linux 上 setproctitle 改写过的
 * /proc）没法无歧义地拆开，就要求 expected 整段出现、前面是行首或空格、后面是：行尾、「空格 + -」（下一个开关），
 * 或者「空格 + positionals 之一」之后紧跟行尾或空格（Linux 上开关被挪到位置参数之前，见文件头）。
 * 这样 `--daybook-home=/a` 不会匹配 `--daybook-home=/a/b` 或 `--daybook-home=/a b`。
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

function isBlank(ch: string): boolean {
  return ch === ' ' || ch === '\t'
}

/**
 * 按 CommandLineToArgvW（以及 2008 年以后的 MSVC 运行时）的规则把 Windows 命令行拆成参数：
 * 第一个参数（程序名）只认引号，不处理反斜杠；之后 2n 个反斜杠 + 引号 → n 个反斜杠 + 引号开合，
 * 2n+1 个反斜杠 + 引号 → n 个反斜杠 + 字面引号，不在引号前的反斜杠原样保留；引号内的 "" 是一个字面引号。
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

export interface ProcessToolsDeps {
  platform: NodeJS.Platform
  run: CommandRunner
  env: Readonly<Record<string, string | undefined>>
  /** 读 /proc/<pid>/cmdline；读不到时返回 null。 */
  readFile: (path: string) => Uint8Array | null
}

function systemRoot(env: Readonly<Record<string, string | undefined>>): string {
  return env.SystemRoot ?? env.SYSTEMROOT ?? `C:${BACKSLASH}Windows`
}

/**
 * 解析 /proc/<pid>/cmdline 的内容。正常进程是 NUL 分隔的参数（逐个参数精确）；被 setproctitle 改写过的进程
 * （Chromium、Electron，见文件头）只剩一个带空格的字段、后面补满 NUL，按空格连接的一行处理。读到的是空内容时为 null。
 */
export function parseProcCmdline(raw: Uint8Array): CommandLine | null {
  const parts = Buffer.from(raw).toString('utf8').split(String.fromCharCode(0))
  // 结尾的 NUL（setproctitle 会把剩下的 argv 区域整段清零）拆出来都是空串，去掉。
  while (parts.length > 0 && parts.at(-1) === '') parts.pop()
  if (parts.length === 0) return null
  const [only] = parts
  if (parts.length === 1 && only !== undefined && only.includes(' ')) return { kind: 'joined', text: only }
  return { kind: 'argv', args: parts }
}

/**
 * 读进程的完整参数。Linux 读 /proc/<pid>/cmdline（parseProcCmdline；和 design-spec 5.4 写的 ps 结果相同，ps 在 Linux 上也是读它、
 * 把 NUL 换成空格，但没被改写的进程这里能拿到精确的参数边界）；Windows 用 PowerShell 的 Get-CimInstance Win32_Process
 * 取命令行再按 CommandLineToArgvW 规则拆开；macOS（以及读不到 /proc 的 Linux）用 ps -o command=。
 * 外部命令都用绝对路径、参数数组、不经 shell；pid 先校验是整数再拼进 PowerShell 的过滤条件。输出不进日志。
 */
export async function readProcessCommandLine(pid: number, deps: ProcessToolsDeps): Promise<CommandLine | null> {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null
  if (deps.platform === 'win32') {
    const powershell = win32.join(systemRoot(deps.env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`
    const result = await deps.run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 15_000 })
    const text = result.stdout.trim()
    return result.code === 0 && text !== '' ? { kind: 'argv', args: parseWindowsCommandLine(text) } : null
  }
  if (deps.platform === 'linux') {
    const raw = deps.readFile(`/proc/${pid}/cmdline`)
    const parsed = raw === null ? null : parseProcCmdline(raw)
    if (parsed !== null) return parsed
  }
  const result = await deps.run('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], { timeoutMs: 10_000 })
  const text = result.stdout.trimEnd()
  return result.code === 0 && text !== '' ? { kind: 'joined', text } : null
}

/** 结束进程：Windows 用 taskkill /F /PID，其他平台 SIGKILL。 */
export async function killProcess(pid: number, deps: Pick<ProcessToolsDeps, 'platform' | 'run' | 'env'>): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  if (deps.platform === 'win32') {
    const taskkill = win32.join(systemRoot(deps.env), 'System32', 'taskkill.exe')
    const result = await deps.run(taskkill, ['/F', '/PID', String(pid)], { timeoutMs: 10_000 })
    return result.code === 0
  }
  try {
    process.kill(pid, 'SIGKILL')
    return true
  } catch {
    return false
  }
}

function readFileOrNull(path: string): Uint8Array | null {
  try {
    return readFileSync(path)
  } catch {
    return null
  }
}

/** 真实环境下的卡死接管依赖。 */
export function nodeTakeoverDeps(options: {
  paths: CompanionPaths
  logger: CompanionLogger
  platform?: NodeJS.Platform
  run?: CommandRunner
}): TakeoverDeps {
  const platform = options.platform ?? process.platform
  const tools: ProcessToolsDeps = { platform, run: options.run ?? runCommand, env: process.env, readFile: readFileOrNull }
  return {
    readDiscovery: () => {
      const read = readDiscovery(options.paths.discoveryFile, platform)
      return read.ok ? read.discovery : null
    },
    pidAlive,
    readCommandLine: pid => readProcessCommandLine(pid, tools),
    kill: pid => killProcess(pid, tools),
    removeStaleDiscovery: (discovery) => {
      removeDiscoveryIf(options.paths.discoveryFile, discovery)
    },
    now: () => Date.now(),
    monotonic: () => performance.now(),
    sleep: ms => delay(ms),
    logger: options.logger,
  }
}
