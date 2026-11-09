// 小程序的启动命令、环境变量白名单、Linux 沙箱判断、分离启动和启动锁（design-spec 5.4「启动参数」、5.5、15、D16）。
// 改编自 dsh-promptx 的 src/companion/launch.ts（同一维护者，MIT）：环境变量白名单与 Linux 沙箱判断原样沿用，
// 参数换成 daybook 的写法（启动引导目录、`--daybook-home=` 等），不再传 PROMPTX_* 变量；启动改成分离的常驻进程
// （detached、stdio 忽略、unref），小程序不随 dsh 退出（A-01）。

import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { readFile as fsReadFile, stat as fsStat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { HostLogger } from '../background.ts'
import type { DaybookPaths } from '../paths.ts'
import { DaybookError } from '../shared/errors.ts'
import { DirLock } from './dir-lock.ts'
import { errnoCode, errorDetail } from './process-utils.ts'
import { envValue } from './system.ts'

/** macOS、Linux 都传的变量。 */
export const POSIX_ENV_KEYS: readonly string[] = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE']

/**
 * Linux 另传：图形会话、D-Bus 和输入法。输入法变量（GTK_IM_MODULE、QT_IM_MODULE、XMODIFIERS、SDL_IM_MODULE）
 * 和 XDG_DATA_DIRS、XDG_CONFIG_DIRS 缺了时，X11 下 Chromium 的 GTK 输入法上下文接不上 fcitx、ibus，中文输入不可用
 * （dsh-promptx 审查 S17）。XDG_RUNTIME_DIR 还决定小程序把 socket 放在哪里（5.4）。
 */
export const LINUX_ENV_KEYS: readonly string[] = [
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP',
  'XDG_DATA_DIRS', 'XDG_CONFIG_DIRS', 'DBUS_SESSION_BUS_ADDRESS',
  'GTK_IM_MODULE', 'QT_IM_MODULE', 'XMODIFIERS', 'SDL_IM_MODULE',
]

/**
 * Windows 传的变量。PATHEXT 只在按 PATH 查找程序时才有意义，PATH 一起传（它不含凭据）；SystemRoot 缺了时 Winsock 等
 * 系统组件初始化会失败。
 */
export const WINDOWS_ENV_KEYS: readonly string[] = [
  'PATH', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'USERNAME', 'SystemRoot', 'windir', 'PATHEXT', 'ComSpec',
]

/**
 * 小程序的环境变量：严格白名单，其余一律不传（design-spec 5.5「环境变量白名单同 dsh-promptx 5.2」）。
 * - 一定不传 ELECTRON_RUN_AS_NODE：dsh 桌面版的 Host 进程带着它，传下去 Electron 就按 Node 运行，不开窗口；
 * - 不传 NODE_OPTIONS 等：它们能往 Electron 的 Node 环境里注入代码；
 * - 不传 dsh 从启动目录 .env 合进 process.env 的变量：克隆下来的仓库不能借此改写小程序的行为。
 */
export function companionEnv(env: NodeJS.ProcessEnv, platform: string): Record<string, string> {
  const windows = platform === 'win32'
  let keys: readonly string[]
  if (windows) keys = WINDOWS_ENV_KEYS
  else if (platform === 'linux') keys = [...POSIX_ENV_KEYS, ...LINUX_ENV_KEYS]
  else keys = POSIX_ENV_KEYS
  const out: Record<string, string> = {}
  for (const key of keys) {
    const value = envValue(env, key, windows)
    if (value !== undefined) out[key] = value
  }
  return out
}

export type LaunchSource = 'host' | 'autostart' | 'launcher'
export type OpenTarget = 'main' | 'capture'
export type RunMode = 'smoke' | 'e2e'

export interface CompanionArgsInput {
  /** `<dsh>/daybook/app/boot` */
  bootDir: string
  /** `<dsh>/daybook` */
  home: string
  launch: LaunchSource
  open?: OpenTarget | null
  mode?: RunMode | null
  /** Linux 上需要关掉 Chromium 沙箱时为 true（D16）。 */
  noSandbox?: boolean
}

/** `--daybook-home=<home>`：启动参数和卡死接管时核对对方进程的参数都按这一种写法（5.4）。 */
export function homeArgument(home: string): string {
  return `--daybook-home=${home}`
}

/**
 * 启动参数（5.4）：`<引导目录> --daybook-home=<home> --daybook-launch=<来源> [--daybook-open=…] [--daybook-mode=…] [--no-sandbox]`。
 * Electron 的默认应用把第一个不以 `-` 开头的参数当小程序目录；Chromium 忽略不认识的开关。
 */
export function companionArgs(input: CompanionArgsInput): string[] {
  const args = [input.bootDir, homeArgument(input.home), `--daybook-launch=${input.launch}`]
  if (input.open !== undefined && input.open !== null) args.push(`--daybook-open=${input.open}`)
  if (input.mode !== undefined && input.mode !== null) args.push(`--daybook-mode=${input.mode}`)
  if (input.noSandbox === true) args.push('--no-sandbox')
  return args
}

export interface SandboxProbe {
  /** 测试时替换：读 /proc 下的内核开关。 */
  readFile?: (path: string) => Promise<string>
  /** 测试时替换：查看 chrome-sandbox 的所有者和权限位。 */
  stat?: (path: string) => Promise<{ uid: number; mode: number }>
  /** 测试时替换：试建用户命名空间（true 能建、false 被拒绝、undefined 没法试）。 */
  probeUserns?: () => Promise<boolean | undefined>
}

/**
 * Linux 上是否要加 `--no-sandbox`（D16，同 dsh-promptx）。运行时目录里的 chrome-sandbox 归 root 所有且带 setuid 位时，
 * Chromium 用它做沙箱，不用加；否则 Chromium 要靠非特权用户命名空间，系统禁止它时（`unprivileged_userns_clone` 为 0，
 * 或 `apparmor_restrict_unprivileged_userns` 为 1，Ubuntu 24.04 默认如此）Electron 起不来，只能关掉沙箱。
 * 小程序只加载包内的本地文件、不加载网页，关掉沙箱的风险可以接受（已知限制 4）。
 */
export async function needsNoSandbox(executable: string, probe: SandboxProbe = {}): Promise<boolean> {
  const statFile = probe.stat ?? fsStat
  const read = probe.readFile ?? ((path: string) => fsReadFile(path, 'utf8'))
  try {
    const info = await statFile(join(dirname(executable), 'chrome-sandbox'))
    if (info.uid === 0 && (info.mode & 0o4000) !== 0) return false
  } catch {
    // 没有 chrome-sandbox 或读不了：只能靠用户命名空间，接着看内核开关。
  }
  const userns = await readSwitch(read, '/proc/sys/kernel/unprivileged_userns_clone')
  const apparmor = await readSwitch(read, '/proc/sys/kernel/apparmor_restrict_unprivileged_userns')
  if (userns === '0' || apparmor === '1') return true
  // 内核开关允许，不代表真的能建用户命名空间：容器的 seccomp 等策略也会拦。拦住时 Chromium 退回 setuid 沙箱，
  // 而 chrome-sandbox 没配好就直接中止（"The SUID sandbox helper binary was found, but is not configured correctly"）。
  // 所以实际试一次：建不了就加 --no-sandbox；试不了（没有 unshare）时按内核开关的结论走。
  const tryUserns = probe.probeUserns ?? (process.platform === 'linux' ? probeUserNamespace : undefined)
  if (tryUserns === undefined) return false
  return (await tryUserns()) === false
}

/** 试着建一个非特权用户命名空间：能建返回 true，被拒绝返回 false，没有 unshare 命令时返回 undefined。 */
function probeUserNamespace(): Promise<boolean | undefined> {
  return new Promise((resolvePromise) => {
    let child: ChildProcess
    try {
      child = execFile('unshare', ['--user', '--map-root-user', 'true'], { timeout: 3_000, windowsHide: true }, (error) => {
        if (error === null) {
          resolvePromise(true)
          return
        }
        resolvePromise(errnoCode(error) === 'ENOENT' ? undefined : false)
      })
    } catch {
      resolvePromise(undefined)
      return
    }
    child.on('error', () => {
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

export interface LaunchPlan {
  /** Electron 可执行文件的绝对路径。 */
  executable: string
  args: string[]
  env: Record<string, string>
  cwd: string
}

export interface LaunchPlanInput {
  executable: string
  paths: Pick<DaybookPaths, 'home' | 'boot'>
  open?: OpenTarget | null
  mode?: RunMode | null
  /** Host 自己的环境变量；只从里面按白名单挑。 */
  env: NodeJS.ProcessEnv
  platform: string
  /** Linux 上要不要关沙箱；不传时按 needsNoSandbox 判断。 */
  noSandbox?: () => Promise<boolean>
}

/** Host 启动小程序的命令（5.5）：`--daybook-launch=host`。 */
export async function buildLaunchPlan(input: LaunchPlanInput): Promise<LaunchPlan> {
  const noSandbox = input.platform === 'linux' && (await (input.noSandbox ?? (() => needsNoSandbox(input.executable)))())
  return {
    executable: input.executable,
    args: companionArgs({
      bootDir: input.paths.boot,
      home: input.paths.home,
      launch: 'host',
      open: input.open ?? null,
      mode: input.mode ?? null,
      noSandbox,
    }),
    env: companionEnv(input.env, input.platform),
    cwd: homedir(),
  }
}

/** 启动出来的小程序进程。stdio 全部忽略，Host 只知道 pid 和它什么时候退出。 */
export interface SpawnedApp {
  /** spawn 失败（可执行文件不存在等）时为 undefined。 */
  readonly pid: number | undefined
  /** 进程退出（或根本没起来）时调用；已经退出时立即调用。返回取消订阅的函数。 */
  onExit(listener: (exit: { code: number | null; signal: string | null; error?: string }) => void): () => void
}

export type SpawnFunction = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

/**
 * 分离启动小程序（5.5）：`detached: true`、`stdio: 'ignore'`、`windowsHide: true`、`cwd: os.homedir()`、`shell: false`，
 * 随后 `unref()`，小程序不随 dsh 退出。ChildProcess 一创建就挂 error 监听：可执行文件不存在（ENOENT）、没有执行权限
 * （EACCES）时 Node 发 error 事件，没人接就是未捕获的异常，会让整个 dsh 退出。
 */
export function spawnDetached(plan: LaunchPlan, spawnImpl: SpawnFunction = spawn): SpawnedApp {
  let child: ChildProcess
  try {
    child = spawnImpl(plan.executable, plan.args, {
      cwd: plan.cwd,
      env: plan.env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
    })
  } catch (error) {
    throw new DaybookError('daybook/companion/spawn-failed', errnoCode(error) ?? errorDetail(error))
  }
  const listeners = new Set<(exit: { code: number | null; signal: string | null; error?: string }) => void>()
  let exit: { code: number | null; signal: string | null; error?: string } | null = null
  const settle = (value: { code: number | null; signal: string | null; error?: string }): void => {
    if (exit !== null) return
    exit = value
    for (const listener of [...listeners]) {
      try {
        listener(value)
      } catch {
        // 监听方自己负责兜底；这里只保证一个监听方出错不影响别的。
      }
    }
    listeners.clear()
  }
  child.on('error', (error) => {
    // 进程没起来（pid 为 undefined）时不会有 exit 事件，在这里按退出处理；运行中的 error（例如 kill 失败）只当没发生。
    if (child.pid === undefined) settle({ code: null, signal: null, error: errnoCode(error) ?? errorDetail(error) })
  })
  child.on('exit', (code, signal) => {
    settle({ code, signal })
  })
  child.unref()
  return {
    pid: child.pid,
    onExit: (listener) => {
      if (exit !== null) {
        listener(exit)
        return () => undefined
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/** 启动锁的时序（5.5）：持有者每 10 秒刷新，30 秒没刷新才接管。 */
export const LAUNCH_LOCK_TIMINGS = { staleMs: 30_000, refreshMs: 10_000, pollMs: 250 } as const

/** `run/launch.lock/`：多个 Host 同时发现小程序没在运行时只有一个去启动。 */
export function createLaunchLock(
  paths: Pick<DaybookPaths, 'launchLock'>,
  options: { logger?: HostLogger; pid?: number; staleMs?: number; refreshMs?: number; pollMs?: number; now?: () => number } = {},
): DirLock {
  return new DirLock({
    dir: paths.launchLock,
    staleMs: options.staleMs ?? LAUNCH_LOCK_TIMINGS.staleMs,
    refreshMs: options.refreshMs ?? LAUNCH_LOCK_TIMINGS.refreshMs,
    pollMs: options.pollMs ?? LAUNCH_LOCK_TIMINGS.pollMs,
    label: 'launch',
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.pid === undefined ? {} : { pid: options.pid }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
}

/**
 * 小程序代码目录 lib/app（安装副本的来源）。构建后本模块被打包进 lib/index.js，lib/app 就在同一目录下；
 * 从源码运行时（单测）本文件在 src/companion/，要回到包根目录再找 lib/app。override 给测试或特殊布局用。
 */
export function resolveAppSource(override?: string, moduleUrl: string = import.meta.url): string {
  if (override !== undefined && override.trim() !== '') return resolve(override)
  const here = dirname(fileURLToPath(moduleUrl))
  if (basename(here) === 'companion' && basename(dirname(here)) === 'src') return join(dirname(dirname(here)), 'lib', 'app')
  return join(here, 'app')
}
