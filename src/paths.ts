// dsh 数据目录和 daybook 自己的目录（design-spec 5.1）。插件自己的文件都在 `<dsh>/daybook/` 下（N-06.2）。
// 改编自 dsh-promptx 的 src/paths.ts（同一维护者，MIT）：resolveDshHome、expandHome 原样沿用，目录布局换成 5.1 的表。
//
// 权限（审查 SEC-10、D42）：Host 创建 `<dsh>/daybook/` 及其子目录都用 0o700，文件用 0o600；`<dsh>/daybook/` 已存在但权限
// 宽于 0700 时收紧。Windows 上没有 POSIX 权限位，第一次创建 `<dsh>/daybook/` 时用系统自带的 icacls 去掉继承、只授权当前用户；
// 失败不抛错，只报告 permissionWarning（配置页提示「数据目录的权限没能收紧」），并留一个标记文件，下次加载时再试一次。

import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { chmod, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'

import { errnoCode } from './companion/process-utils.ts'
import { execTool, system32, type ExecTool } from './companion/system.ts'

/** 目录和文件的权限位（D42）。 */
export const PRIVATE_DIR_MODE = 0o700
export const PRIVATE_FILE_MODE = 0o600

export interface DaybookPaths {
  /** dsh 数据目录，默认 ~/.dsh，设置了 DSH_HOME 时以它为准。 */
  dshHome: string
  /** `<dsh>/daybook`：小程序的 `--daybook-home`。 */
  home: string
  /** `data/`：业务数据库（小程序写）。 */
  data: string
  /** `run/`：发现文件、口令、socket、启动锁。 */
  run: string
  /** `run/companion.json` */
  discovery: string
  /** `run/token` */
  token: string
  /** `run/launch.lock/`：启动锁（Host 写）。 */
  launchLock: string
  /** `runtime/`：Electron 运行时（RuntimeManager 的根目录）。 */
  runtime: string
  /** `runtime/.delete-requested`：全量清除里勾选了删除运行时、当时没有 Host 连着时小程序留下的待删标记（5.2）。 */
  deleteRequested: string
  /** `app/`：安装副本。 */
  app: string
  /** `app/boot/`：引导目录，所有启动方都启动它（5.3）。 */
  boot: string
  /** `electron/`：Electron 用户数据目录（小程序写）。 */
  electron: string
  /** `coach/`：从小程序开出的 dsh 会话的工作目录。 */
  coach: string
  /** `logs/` */
  logs: string
  /** `backups/`（小程序写）。 */
  backups: string
  /** 上一次 icacls 失败留下的标记（只在 Windows 上出现）。 */
  permissionMarker: string
}

/**
 * 解析 dsh 数据目录。优先用 dsh 根上下文提供的 dshHomePath（和 dsh 自己的判断一致），
 * 拿不到时按 dsh-home-paths 的规则：DSH_HOME（空白视为没设置），否则 ~/.dsh。
 * dshHomePath 的签名照 @deepseek-ai/dsh-home-paths 的 lib/types/index.d.ts：`dshHomePath(...segments: string[]): string`。
 */
export function resolveDshHome(dshHomePath: ((...segments: string[]) => string) | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (dshHomePath !== undefined) return resolve(dshHomePath())
  const fromEnv = env.DSH_HOME?.trim()
  if (fromEnv !== undefined && fromEnv !== '') return resolve(expandHome(fromEnv))
  return join(homedir(), '.dsh')
}

/** `~` 和 `~/…`（Windows 上也认 `~\…`）展开成用户主目录。 */
export function expandHome(value: string, home: string = homedir()): string {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2))
  return value
}

export function daybookPaths(dshHome: string): DaybookPaths {
  const home = join(dshHome, 'daybook')
  const run = join(home, 'run')
  const runtime = join(home, 'runtime')
  const app = join(home, 'app')
  return {
    dshHome,
    home,
    data: join(home, 'data'),
    run,
    discovery: join(run, 'companion.json'),
    token: join(run, 'token'),
    launchLock: join(run, 'launch.lock'),
    runtime,
    deleteRequested: join(runtime, '.delete-requested'),
    app,
    boot: join(app, 'boot'),
    electron: join(home, 'electron'),
    coach: join(home, 'coach'),
    logs: join(home, 'logs'),
    backups: join(home, 'backups'),
    permissionMarker: join(home, '.permission-warning'),
  }
}

/** 不依赖 dsh 的启动入口（5.6）：macOS `Daybook.app`、Windows `daybook.cmd`、Linux `daybook.sh`。 */
export function launcherEntryPath(paths: Pick<DaybookPaths, 'home'>, platform: string = process.platform): string {
  if (platform === 'darwin') return join(paths.home, 'Daybook.app')
  if (platform === 'win32') return join(paths.home, 'daybook.cmd')
  return join(paths.home, 'daybook.sh')
}

/** 建目录（含中间目录），新建的都是 0700。返回这个目录是不是这次新建的。 */
export async function ensurePrivateDir(path: string): Promise<boolean> {
  const created = await mkdir(path, { recursive: true, mode: PRIVATE_DIR_MODE })
  return created !== undefined
}

/** 原子写入一个私有文件（随机后缀的临时文件 + 改名，权限随新文件一起生效）。父目录不存在时以 0700 建出。 */
export async function writePrivateFile(path: string, content: string | Uint8Array, mode: number = PRIVATE_FILE_MODE): Promise<void> {
  await writeFileAtomic(path, content, { mode, dirMode: PRIVATE_DIR_MODE })
}

export interface HomeSetup {
  /** `<dsh>/daybook` 是这次新建的。 */
  created: boolean
  /** 原来的权限宽于 0700，已经收紧。 */
  tightened: boolean
  /** Windows 上数据目录的权限没能收紧（5.1）。 */
  permissionWarning: boolean
}

export interface HomeSetupOptions {
  platform?: string
  env?: NodeJS.ProcessEnv
  /** 测试时替换 icacls 的执行。 */
  exec?: ExecTool
}

/**
 * Host 加载时准备 `<dsh>/daybook/` 和 Host 自己要写的子目录（run、runtime、app、coach、logs）。
 * 已存在的 `<dsh>/daybook/` 权限宽于 0700 时收紧（POSIX）；Windows 上第一次创建时（或上一次没收紧时）跑一次 icacls。
 */
export async function prepareDaybookHome(paths: DaybookPaths, options: HomeSetupOptions = {}): Promise<HomeSetup> {
  const platform = options.platform ?? process.platform
  const created = await ensurePrivateDir(paths.home)
  let tightened = false
  if (platform !== 'win32' && !created) {
    const mode = (await stat(paths.home)).mode & 0o777
    if ((mode & 0o077) !== 0) {
      await chmod(paths.home, PRIVATE_DIR_MODE)
      tightened = true
    }
  }
  for (const dir of [paths.run, paths.runtime, paths.app, paths.coach, paths.logs]) await ensurePrivateDir(dir)
  let permissionWarning = false
  if (platform === 'win32') {
    const retry = await exists(paths.permissionMarker)
    if (created || retry) {
      const ok = await restrictToCurrentUser(paths.home, options)
      permissionWarning = !ok
      if (ok) await rm(paths.permissionMarker, { force: true })
      else await writeFile(paths.permissionMarker, 'icacls failed\n', { mode: PRIVATE_FILE_MODE }).catch(() => undefined)
    }
  }
  return { created, tightened, permissionWarning }
}

/**
 * Windows：`%SystemRoot%\System32\icacls.exe <目录> /inheritance:r /grant:r <用户>:(OI)(CI)F`，去掉继承来的权限、
 * 只授权当前用户完全控制（5.1）。参数数组、不经 shell；用户名取不到或命令失败时返回 false，不抛错。
 * 域账户写成 `域\用户名`，免得 icacls 先在本机账户里按同名解析。
 */
export async function restrictToCurrentUser(dir: string, options: HomeSetupOptions = {}): Promise<boolean> {
  const env = options.env ?? process.env
  let user: string
  try {
    user = userInfo().username
  } catch {
    return false
  }
  if (user === '') return false
  const domain = env.USERDOMAIN?.trim()
  const account = domain === undefined || domain === '' ? user : `${domain}\\${user}`
  const exec = options.exec ?? execTool
  const result = await exec(system32('icacls.exe', env), [dir, '/inheritance:r', '/grant:r', `${account}:(OI)(CI)F`], { timeoutMs: 30_000 })
  return result.code === 0
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    return errnoCode(error) !== 'ENOENT'
  }
}
