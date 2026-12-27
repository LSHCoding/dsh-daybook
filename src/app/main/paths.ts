// <dsh>/daybook（下称 <home>）下的文件布局（design-spec 5.1）。路径只在这里拼，别的模块按名字取。
// 系统要求放在别处的例外（回退的 socket 目录、LaunchAgent、autostart、注册表项）不在这里，见 endpoint.ts、autostart.ts。

import { realpathSync } from 'node:fs'
import { posix, win32 } from 'node:path'

export interface CompanionPaths {
  home: string
  /** data/：业务数据库目录。 */
  dbDir: string
  dbFile: string
  prefsFile: string
  /** MCP 接入口令（V0.1.4 第 7 节，0600）；不是用户数据，全量清除时不删。 */
  mcpTokenFile: string
  draftsDir: string
  captureDraftFile: string
  /** run/：发现文件、口令文件、Unix 域套接字（0700）。 */
  runDir: string
  discoveryFile: string
  tokenFile: string
  /** 小程序自己的数据目录锁（node:sqlite 的排他锁，进程退出时由系统释放），兜住 Electron 单实例锁的竞争（instance.ts）。 */
  instanceLockFile: string
  /** Host 的启动锁（mkdir 原子创建）。小程序不写，只在全量清除时一并清理。 */
  launchLockDir: string
  runtimeDir: string
  runtimeDeleteMarker: string
  /** app/：安装副本；app/boot：引导目录。 */
  appRoot: string
  bootDir: string
  /** electron/：Electron 的 userData（Chromium 缓存、单实例锁），必须在取锁之前设好（4.1 第 2 点）。 */
  userDataDir: string
  coachDir: string
  /** 内置 Agent 的默认协作规则文件夹（V0.1.9）；是用户的内容，全量清除时一起删。 */
  rulesDir: string
  logsDir: string
  companionLogFile: string
  backupsDir: string
  /** 不依赖 dsh 的启动入口（5.6），由 Host 写：Daybook.app、daybook.cmd 或 daybook.sh。 */
  launcherPath: string
}

function pathApi(platform: NodeJS.Platform): typeof posix {
  return platform === 'win32' ? win32 : posix
}

export function launcherName(platform: NodeJS.Platform): string {
  if (platform === 'darwin') return 'Daybook.app'
  if (platform === 'win32') return 'daybook.cmd'
  return 'daybook.sh'
}

export function companionPaths(home: string, platform: NodeJS.Platform = process.platform): CompanionPaths {
  const path = pathApi(platform)
  const join = (...parts: string[]): string => path.join(...parts)
  const runDir = join(home, 'run')
  const dbDir = join(home, 'data')
  const draftsDir = join(home, 'drafts')
  const runtimeDir = join(home, 'runtime')
  const appRoot = join(home, 'app')
  const logsDir = join(home, 'logs')
  return {
    home,
    dbDir,
    dbFile: join(dbDir, 'daybook.db'),
    prefsFile: join(home, 'prefs.json'),
    mcpTokenFile: join(home, 'mcp-token'),
    draftsDir,
    captureDraftFile: join(draftsDir, 'capture.json'),
    runDir,
    discoveryFile: join(runDir, 'companion.json'),
    tokenFile: join(runDir, 'token'),
    instanceLockFile: join(runDir, 'instance.lock'),
    launchLockDir: join(runDir, 'launch.lock'),
    runtimeDir,
    runtimeDeleteMarker: join(runtimeDir, '.delete-requested'),
    appRoot,
    bootDir: join(appRoot, 'boot'),
    userDataDir: join(home, 'electron'),
    coachDir: join(home, 'coach'),
    rulesDir: join(home, 'rules'),
    logsDir,
    companionLogFile: join(logsDir, 'companion.log'),
    backupsDir: join(home, 'backups'),
    launcherPath: join(home, launcherName(platform)),
  }
}

/**
 * 各平台 Electron 可执行文件在运行时版本目录里的位置。和 Host 的 RuntimeManager（src/companion/runtime.ts 的
 * executableSegments）是同一个布局；小程序不能 import Host 的实现（AGENTS.md 代码分层），在这里各写一份，改布局时两处一起改。
 */
export function electronExecutableSegments(platform: NodeJS.Platform): readonly string[] {
  if (platform === 'darwin') return ['Electron.app', 'Contents', 'MacOS', 'Electron']
  if (platform === 'win32') return ['electron.exe']
  return ['electron']
}

/**
 * 正在使用的 Electron 运行时版本目录（发现文件的 runtimeDir，Host 删除、清理运行时时不动它，design-spec 5.2）：
 * - 可执行文件在 <home>/runtime/ 下时，取 runtime/ 下面那一级目录（`<版本>-<平台>-<架构>`）；
 * - 否则（冒烟测试、开发时用别处的运行时，或者 <home> 经过符号链接、execPath 是解析后的真实路径）取去掉上面那段布局后的祖先目录；
 * - 布局也对不上时退回可执行文件所在的目录。
 * macOS、Windows 的文件系统默认不区分大小写，比较时忽略大小写。
 */
export function runtimeVersionDir(execPath: string, home: string, platform: NodeJS.Platform = process.platform): string {
  const path = pathApi(platform)
  const fold = (text: string): string => (platform === 'darwin' || platform === 'win32' ? text.toLowerCase() : text)
  const exe = path.resolve(execPath)
  const root = path.join(path.resolve(home), 'runtime')
  const inside = path.relative(fold(root), fold(exe)).split(path.sep)
  if (!path.isAbsolute(inside.join(path.sep)) && inside[0] !== '..' && inside[0] !== '' && inside.length >= 2) {
    // 版本目录下面至少还有可执行文件这一级。目录名按 execPath 里的原样取（大小写不折叠）。
    const [versionDir] = exe.slice(root.length + path.sep.length).split(path.sep)
    if (versionDir !== undefined && versionDir !== '') return path.join(root, versionDir)
  }
  const segments = electronExecutableSegments(platform)
  const parts = exe.split(path.sep)
  const tail = parts.slice(-segments.length)
  if (parts.length > segments.length && tail.every((part, i) => fold(part) === fold(segments[i] ?? ''))) {
    return parts.slice(0, -segments.length).join(path.sep) || path.sep
  }
  return path.dirname(exe)
}

/** 默认的数据目录 ~/.dsh/daybook（没有设置 DSH_HOME 时 dsh 的数据目录是 ~/.dsh）。 */
export function defaultHome(homedir: string, platform: NodeJS.Platform = process.platform): string {
  return pathApi(platform).join(homedir, '.dsh', 'daybook')
}

export interface DefaultHomeCheck {
  homedir: string
  platform?: NodeJS.Platform
  /** 解析符号链接；失败（目录还不存在）时用规范化后的路径比较。 */
  realpath?: (path: string) => string
}

/**
 * 是不是默认的数据目录。端到端方法只在「不是默认目录」时开放（design-spec 13：测试钩子不能碰日常数据），
 * 所以按最保守的方式比较：先解析符号链接，macOS、Windows 的文件系统默认不区分大小写，比较时忽略大小写。
 */
export function isDefaultHome(home: string, check: DefaultHomeCheck): boolean {
  const platform = check.platform ?? process.platform
  const path = pathApi(platform)
  const realpath = check.realpath ?? ((p: string) => realpathSync.native(p))
  const canonical = (p: string): string => {
    const resolved = path.resolve(p)
    let real = resolved
    try {
      real = realpath(resolved)
    } catch {
      // 目录还不存在：用规范化后的路径。
    }
    return platform === 'darwin' || platform === 'win32' ? real.toLowerCase() : real
  }
  return canonical(home) === canonical(defaultHome(check.homedir, platform))
}
