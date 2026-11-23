// 小程序的安装副本与引导目录（design-spec 5.3、D10）。
//
// 小程序不直接从插件包目录运行：插件包在 profile 的 node_modules 里（或开发时的仓库目录），卸载、升级插件时会被删除或替换，
// 而小程序要在插件停用、卸载后继续运行（A-01），开机自启也要一个稳定的路径。所以 Host 每次加载时：
// - 读 lib/app/build.json，安装目录名 `<版本>-<哈希前 12 位>`；目录不存在或没有 .ready 时，复制 lib/app/ 到
//   app/staging-<pid>/，按 scripts/build-app.mjs 同样的算法重新计算哈希核对，rename 到位，写 .ready（版本、哈希、就绪时间）；
// - 写引导目录 app/boot/（package.json + main.cjs，版本无关，内容变化时才重写）。所有启动方都启动引导目录，
//   由 main.cjs 选出最新的就绪副本，旧版插件的 Host 冷启动时也不会把小程序降级；
// - 清理既不是最新就绪副本、也不是正在运行的副本（发现文件的 appDir）的其他副本，删除失败只记日志。
// 多个 profile 的 Host 可能同时做这几步：安装、写引导目录和清理都在 app/.install.lock/ 目录锁里进行（dir-lock.ts）。

import { createHash } from 'node:crypto'
import { chmod, cp, lstat, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { silentLogger, type HostLogger } from '../background.ts'
import { ensurePrivateDir, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, writePrivateFile, type DaybookPaths } from '../paths.ts'
import { DaybookError } from '../shared/errors.ts'
import { DirLock } from './dir-lock.ts'
import { errnoCode, errorDetail, pidAlive } from './process-utils.ts'
import { compareParsed, parseSemver } from '../shared/version.ts'

/** lib/app/build.json：scripts/build-app.mjs 写的版本和构建哈希（design-spec 3.2）。 */
export interface AppBuild {
  version: string
  /** lib/app/ 全部文件（build.json 除外）的 SHA-256，小写十六进制。 */
  hash: string
}

/** 安装副本里的 .ready（JSON）。 */
export interface ReadyMarker {
  version: string
  hash: string
  readyAt: number
}

/** app/ 下一个就绪的安装副本。 */
export interface ReadyCopy {
  /** 目录名 `<版本>-<哈希前 12 位>`。 */
  name: string
  dir: string
  version: string
  readyAt: number
}

const HASH = /^[0-9a-f]{64}$/
/** 安装副本的目录名：`<版本>-<哈希前 12 位>`。版本里可能有 `-`（预发布），所以从末尾取哈希。 */
const COPY_DIR = /^(.+)-([0-9a-f]{12})$/
const STAGING_DIR = /^staging-(\d+)$/
const TRASH_DIR = /^trash-/
const MAX_VERSION_LENGTH = 64

/** 引导目录的 package.json（design-spec 5.3）：菜单栏的应用名来自这里的 productName。 */
export const BOOT_PACKAGE_JSON = `${JSON.stringify({ name: 'daybook-boot', productName: 'daybook', main: 'main.cjs' }, null, 2)}\n`

/**
 * 引导入口里选副本的部分：纯 JavaScript（CommonJS），只用到外面定义的 fs、path。单独导出是为了让单测把它装进函数里直接调用，
 * 和 version.ts 的实现用同一组用例核对（引导入口是给 Electron 直接加载的生成文件，不能 import TypeScript 模块）。
 * 用 String.raw 写：正则里的反斜杠原样进生成的文件，不经过字符串转义。这段源码里不能出现反引号和美元符号加花括号。
 */
export const BOOT_SELECT_SOURCE = String.raw`const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const NUMERIC = /^\d+$/
const COPY_DIR = /^(.+)-([0-9a-f]{12})$/

function parseSemver(text) {
  if (typeof text !== 'string') return null
  const match = SEMVER.exec(text)
  if (match === null) return null
  const core = [Number(match[1]), Number(match[2]), Number(match[3])]
  if (!core.every(part => Number.isSafeInteger(part))) return null
  const prerelease = match[4] === undefined ? [] : match[4].split('.')
  for (const id of prerelease) {
    if (NUMERIC.test(id) && id.length > 1 && id.charAt(0) === '0') return null
  }
  return { core, prerelease }
}

function compareIdentifiers(a, b) {
  const aNumeric = NUMERIC.test(a)
  const bNumeric = NUMERIC.test(b)
  if (aNumeric && bNumeric) {
    if (a.length !== b.length) return a.length < b.length ? -1 : 1
    if (a === b) return 0
    return a < b ? -1 : 1
  }
  if (aNumeric) return -1
  if (bNumeric) return 1
  if (a === b) return 0
  return a < b ? -1 : 1
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    if (a.prerelease.length === b.prerelease.length) return 0
    return a.prerelease.length === 0 ? 1 : -1
  }
  const length = Math.min(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < length; i++) {
    const order = compareIdentifiers(a.prerelease[i], b.prerelease[i])
    if (order !== 0) return order
  }
  if (a.prerelease.length === b.prerelease.length) return 0
  return a.prerelease.length < b.prerelease.length ? -1 : 1
}

// 版本号更大的优先；版本号相同时就绪时间更晚的优先；都相同时按目录名排序后靠前的那份。
function pickNewest(copies) {
  let best = null
  for (const copy of copies) {
    if (best === null) {
      best = copy
      continue
    }
    const order = compareVersions(copy.semver, best.semver)
    if (order > 0 || (order === 0 && copy.readyAt > best.readyAt)) best = copy
  }
  return best
}

// app/ 下带 .ready 的副本：目录名是「版本-哈希前 12 位」，.ready 里的版本、哈希和目录名一致，main.cjs 存在。
function readyCopies(appDir) {
  let names
  try {
    names = fs.readdirSync(appDir)
  } catch (error) {
    return []
  }
  const copies = []
  for (const name of names.sort()) {
    const match = COPY_DIR.exec(name)
    if (match === null) continue
    const dir = path.join(appDir, name)
    let marker
    try {
      marker = JSON.parse(fs.readFileSync(path.join(dir, '.ready'), 'utf8'))
    } catch (error) {
      continue
    }
    if (marker === null || typeof marker !== 'object') continue
    if (marker.version !== match[1] || typeof marker.hash !== 'string' || marker.hash.slice(0, 12) !== match[2]) continue
    if (typeof marker.readyAt !== 'number' || !Number.isFinite(marker.readyAt)) continue
    const semver = parseSemver(marker.version)
    if (semver === null || !fs.existsSync(path.join(dir, 'main.cjs'))) continue
    copies.push({ name, dir, version: marker.version, readyAt: marker.readyAt, semver })
  }
  return copies
}
`

/**
 * 引导目录的 main.cjs（design-spec 5.3）：列出 app/ 下带 .ready 的副本，按 SemVer、再按就绪时间取最新的一份，require 它的
 * main.cjs（副本里的代码按自己的 __dirname 找资源）；一份都没有时在 stderr 写原因并以退出码 2 退出。
 * app/ 就是引导目录的上一级，不需要解析启动参数。
 */
export const BOOT_MAIN_SOURCE = `'use strict'
// daybook 引导入口：由 dsh-daybook 的 Host 写入 <dsh>/daybook/app/boot/，内容变化时才重写（design-spec 5.3、D10）。
// 所有启动方（Host、启动入口、开机自启）都启动这个目录。请不要手改：Host 下次加载时会改回来。
const fs = require('node:fs')
const path = require('node:path')

${BOOT_SELECT_SOURCE}
function boot() {
  const appDir = path.dirname(__dirname)
  const best = pickNewest(readyCopies(appDir))
  if (best === null) {
    process.stderr.write('[daybook] no ready install copy in ' + appDir + '; start daybook from dsh once to install it\\n')
    process.exit(2)
    return
  }
  require(path.join(best.dir, 'main.cjs'))
}

boot()
`

/** 读 lib/app/build.json 并校验。不存在或不合格时报 daybook/install/failed（插件包不完整，重启解决不了）。 */
export async function readAppBuild(source: string): Promise<AppBuild> {
  let text: string
  try {
    text = await readFile(join(source, 'build.json'), 'utf8')
  } catch (error) {
    throw new DaybookError('daybook/install/failed', `cannot read lib/app/build.json: ${errnoCode(error) ?? errorDetail(error)}`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new DaybookError('daybook/install/failed', 'lib/app/build.json is not valid JSON')
  }
  if (typeof raw !== 'object' || raw === null) throw new DaybookError('daybook/install/failed', 'lib/app/build.json is not an object')
  const { version, hash } = raw as Record<string, unknown>
  if (typeof version !== 'string' || version.length > MAX_VERSION_LENGTH || parseSemver(version) === null) {
    throw new DaybookError('daybook/install/failed', 'lib/app/build.json has an invalid version')
  }
  if (typeof hash !== 'string' || !HASH.test(hash)) throw new DaybookError('daybook/install/failed', 'lib/app/build.json has an invalid hash')
  return { version, hash }
}

/** 安装副本的目录名 `<版本>-<哈希前 12 位>`。 */
export function copyDirName(build: AppBuild): string {
  return `${build.version}-${build.hash.slice(0, 12)}`
}

/**
 * 按 scripts/build-app.mjs 的算法计算目录的构建哈希：递归列出全部文件（跟随符号链接，和 statSync 一样），相对路径用 `/` 连接、
 * 排序；根目录下的 build.json 不算；依次喂入「相对路径、\0、文件内容、\0」。两边必须完全一致，改一边就要改另一边。
 * tighten 为 true 时顺带把目录改成 0700、文件改成 0600（design-spec 5.1：Host 创建的子目录 0700、文件 0600）。
 */
export async function hashAppDir(dir: string, options: { tighten?: boolean } = {}): Promise<string> {
  const tighten = options.tighten === true
  if (tighten) await chmod(dir, PRIVATE_DIR_MODE)
  const files: string[] = []
  await listFiles(dir, dir, files, tighten)
  files.sort()
  const hash = createHash('sha256')
  for (const rel of files) {
    if (rel === 'build.json') continue
    hash.update(rel)
    hash.update('\0')
    hash.update(await readFile(join(dir, ...rel.split('/'))))
    hash.update('\0')
  }
  return hash.digest('hex')
}

async function listFiles(root: string, dir: string, out: string[], tighten: boolean): Promise<void> {
  for (const name of await readdir(dir)) {
    const full = join(dir, name)
    if ((await stat(full)).isDirectory()) {
      if (tighten) await chmod(full, PRIVATE_DIR_MODE)
      await listFiles(root, full, out, tighten)
    } else {
      if (tighten) await chmod(full, PRIVATE_FILE_MODE)
      out.push(relative(root, full).split(sep).join('/'))
    }
  }
}

/** 解析 .ready；字段不全时返回 null。 */
export function parseReadyMarker(text: string): ReadyMarker | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const { version, hash, readyAt } = raw as Record<string, unknown>
  if (typeof version !== 'string' || typeof hash !== 'string' || typeof readyAt !== 'number' || !Number.isFinite(readyAt)) return null
  return { version, hash, readyAt }
}

/**
 * 列出 app/ 下就绪的副本，规则和引导入口的 readyCopies 一致（目录名排序后依次检查）。清理时据此找出「最新的就绪副本」。
 */
export async function listReadyCopies(appDir: string): Promise<ReadyCopy[]> {
  let names: string[]
  try {
    names = await readdir(appDir)
  } catch {
    return []
  }
  const copies: ReadyCopy[] = []
  for (const name of names.sort()) {
    const match = COPY_DIR.exec(name)
    if (match === null) continue
    const dir = join(appDir, name)
    let marker: ReadyMarker | null
    try {
      marker = parseReadyMarker(await readFile(join(dir, '.ready'), 'utf8'))
    } catch {
      continue
    }
    if (marker === null || marker.version !== match[1] || marker.hash.slice(0, 12) !== match[2]) continue
    if (parseSemver(marker.version) === null || !(await exists(join(dir, 'main.cjs')))) continue
    copies.push({ name, dir, version: marker.version, readyAt: marker.readyAt })
  }
  return copies
}

/** 引导入口 pickNewest 的 TypeScript 版：版本号更大的优先，相同时就绪时间更晚的优先，再相同时保留先出现的。 */
export function pickNewestCopy<T extends { version: string; readyAt: number }>(copies: readonly T[]): T | null {
  let best: { copy: T; semver: NonNullable<ReturnType<typeof parseSemver>> } | null = null
  for (const copy of copies) {
    const semver = parseSemver(copy.version)
    if (semver === null) continue
    if (best === null) {
      best = { copy, semver }
      continue
    }
    const order = compareParsed(semver, best.semver)
    if (order > 0 || (order === 0 && copy.readyAt > best.copy.readyAt)) best = { copy, semver }
  }
  return best?.copy ?? null
}

/** 写引导目录（0700）的两个文件，内容不变时不重写。返回这次是否写了文件。 */
export async function writeBootDir(bootDir: string): Promise<boolean> {
  await ensurePrivateDir(bootDir)
  let written = false
  for (const [file, content] of [['package.json', BOOT_PACKAGE_JSON], ['main.cjs', BOOT_MAIN_SOURCE]] as const) {
    const path = join(bootDir, file)
    let current: string | null
    try {
      current = await readFile(path, 'utf8')
    } catch {
      current = null
    }
    if (current === content) continue
    await writePrivateFile(path, content)
    written = true
  }
  return written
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

export interface InstallResult {
  /** 安装副本的目录名 `<版本>-<哈希前 12 位>`。 */
  name: string
  dir: string
  build: AppBuild
  /** 这次新装的（之前不存在或没有 .ready）。 */
  installed: boolean
  /** 引导目录这次有文件被重写。 */
  bootWritten: boolean
  /** 这次清理掉的旧副本目录名。 */
  removed: string[]
}

export interface AppInstallerOptions {
  paths: Pick<DaybookPaths, 'app' | 'boot' | 'discovery'>
  /** lib/app：要安装的小程序代码。 */
  source: string
  /**
   * 正在运行的副本目录（发现文件的 appDir），清理时不删它。不传时直接读发现文件的 appDir 字段。
   * 只比较目录名：小程序报告的路径可能是解析过符号链接的写法。
   */
  runningAppDir?: () => Promise<string | null>
  logger?: HostLogger
  /** 测试时模拟另一个进程。 */
  pid?: number
  now?: () => number
  /** 安装锁的时序：持有者每 refreshMs 刷新，staleMs 没刷新才接管；最多等 waitMs。 */
  lockTimings?: { staleMs?: number; refreshMs?: number; pollMs?: number; waitMs?: number }
}

const DEFAULT_LOCK = { staleMs: 30_000, refreshMs: 10_000, pollMs: 100, waitMs: 60_000 } as const

/** 安装副本、引导目录和清理（design-spec 5.3）。ensure() 可以重复调用：副本已就绪时只核对、写引导目录、清理。 */
export class AppInstaller {
  readonly #paths: Pick<DaybookPaths, 'app' | 'boot' | 'discovery'>
  readonly #source: string
  readonly #runningAppDir: () => Promise<string | null>
  readonly #logger: HostLogger
  readonly #pid: number
  readonly #now: () => number
  readonly #lock: DirLock
  readonly #waitMs: number

  constructor(options: AppInstallerOptions) {
    this.#paths = options.paths
    this.#source = options.source
    this.#logger = options.logger ?? silentLogger
    this.#pid = options.pid ?? process.pid
    this.#now = options.now ?? (() => Date.now())
    this.#runningAppDir = options.runningAppDir ?? (() => readRunningAppDir(this.#paths.discovery))
    const timings = { ...DEFAULT_LOCK, ...options.lockTimings }
    this.#waitMs = timings.waitMs
    this.#lock = new DirLock({
      dir: join(this.#paths.app, '.install.lock'),
      staleMs: timings.staleMs,
      refreshMs: timings.refreshMs,
      pollMs: timings.pollMs,
      label: 'install',
      logger: this.#logger,
      pid: this.#pid,
    })
  }

  get source(): string {
    return this.#source
  }

  /** 确保本插件版本的副本已就绪、引导目录是最新的，并清理旧副本。失败时报 daybook/install/failed。 */
  async ensure(signal?: AbortSignal): Promise<InstallResult> {
    const build = await readAppBuild(this.#source)
    const name = copyDirName(build)
    const dir = join(this.#paths.app, name)
    await ensurePrivateDir(this.#paths.app)
    signal?.throwIfAborted()
    const deadline = Date.now() + this.#waitMs
    const lock = await this.#lock.acquire(signal ?? new AbortController().signal, async () => {
      if (Date.now() > deadline) throw new DaybookError('daybook/install/failed', 'another dsh process is still installing the companion')
      return await Promise.resolve(false)
    })
    if (lock === null) throw new DaybookError('daybook/install/failed', 'the install lock was not acquired')
    try {
      let installed = false
      if (!(await isReadyCopy(dir, build))) {
        await this.#install(build, dir, signal)
        installed = true
      }
      const bootWritten = await writeBootDir(this.#paths.boot)
      const removed = await this.#cleanup()
      return { name, dir, build, installed, bootWritten, removed }
    } finally {
      await lock.release()
    }
  }

  async #install(build: AppBuild, dir: string, signal: AbortSignal | undefined): Promise<void> {
    const staging = join(this.#paths.app, `staging-${this.#pid}`)
    await rm(staging, { recursive: true, force: true })
    try {
      // dereference：build.json 的哈希是跟随符号链接算的（build-app.mjs 用 statSync、readFileSync），副本里也放真实内容。
      await cp(this.#source, staging, { recursive: true, dereference: true, errorOnExist: true, force: false })
      signal?.throwIfAborted()
      const actual = await hashAppDir(staging, { tighten: true })
      if (actual !== build.hash) {
        throw new DaybookError('daybook/install/failed', 'the copied companion does not match lib/app/build.json')
      }
      signal?.throwIfAborted()
      // 目标目录在、却没有 .ready：上次安装或清理中途退出留下的，整个删掉再换上新的（持着安装锁，不会和别人撞上）。
      await rm(dir, { recursive: true, force: true })
      await renameWithRetry(staging, dir)
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
      if (error instanceof DaybookError || signal?.aborted === true) throw error
      throw new DaybookError('daybook/install/failed', errnoCode(error) ?? errorDetail(error))
    }
    const marker: ReadyMarker = { version: build.version, hash: build.hash, readyAt: this.#now() }
    try {
      await writePrivateFile(join(dir, '.ready'), `${JSON.stringify(marker)}\n`)
    } catch (error) {
      throw new DaybookError('daybook/install/failed', errnoCode(error) ?? errorDetail(error))
    }
    this.#logger.info('companion install copy ready: %s', copyDirName(build))
  }

  /**
   * 清理（持安装锁）：删掉既不是最新就绪副本、也不是正在运行的副本的其他副本（先删 .ready，引导入口就不会再选它），
   * 以及残留的 trash-*、已退出进程的 staging-*。删除失败只记日志。
   */
  async #cleanup(): Promise<string[]> {
    const removed: string[] = []
    try {
      const newest = pickNewestCopy(await listReadyCopies(this.#paths.app))
      const keep = new Set<string>()
      if (newest !== null) keep.add(newest.name)
      let running: string | null = null
      try {
        running = await this.#runningAppDir()
      } catch (error) {
        this.#logger.warn('companion install cleanup: cannot read the running copy: %s', errorDetail(error))
      }
      if (running !== null) keep.add(basename(running))
      for (const entry of await readdir(this.#paths.app, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'boot') continue
        const name = entry.name
        const path = join(this.#paths.app, name)
        if (TRASH_DIR.test(name)) {
          await this.#removeQuietly(path)
          continue
        }
        const staging = STAGING_DIR.exec(name)?.[1]
        if (staging !== undefined) {
          const pid = Number(staging)
          if (pid === this.#pid || !pidAlive(pid)) await this.#removeQuietly(path)
          continue
        }
        if (!COPY_DIR.test(name) || keep.has(name)) continue
        try {
          await rm(join(path, '.ready'), { force: true })
          await rm(path, { recursive: true, force: true })
          removed.push(name)
        } catch (error) {
          this.#logger.warn('companion install cleanup: cannot remove %s: %s', name, errorDetail(error))
        }
      }
    } catch (error) {
      this.#logger.warn('companion install cleanup failed: %s', errorDetail(error))
    }
    if (removed.length > 0) this.#logger.info('companion install cleanup removed %d old copy(ies)', removed.length)
    return removed
  }

  async #removeQuietly(path: string): Promise<void> {
    try {
      await rm(path, { recursive: true, force: true })
    } catch (error) {
      this.#logger.warn('companion install cleanup: cannot remove %s: %s', basename(path), errorDetail(error))
    }
  }
}

/** 副本已就绪：.ready 里的版本和完整哈希都和 build.json 一致，main.cjs 也在（清理删到一半的目录会先没有 .ready）。 */
async function isReadyCopy(dir: string, build: AppBuild): Promise<boolean> {
  try {
    const marker = parseReadyMarker(await readFile(join(dir, '.ready'), 'utf8'))
    if (marker === null || marker.version !== build.version || marker.hash !== build.hash) return false
    return await exists(join(dir, 'main.cjs'))
  } catch {
    return false
  }
}

/** 发现文件里的 appDir 字段（只取这一个字段，不做完整校验：清理时宁可多留一份）。 */
async function readRunningAppDir(discoveryFile: string): Promise<string | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(discoveryFile, 'utf8'))
    if (typeof raw !== 'object' || raw === null) return null
    const appDir = (raw as Record<string, unknown>).appDir
    return typeof appDir === 'string' && appDir !== '' ? appDir : null
  } catch {
    return null
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

/**
 * 改名。Windows 上刚复制出来的文件常被安全软件扫描，改名会短暂地报 EPERM、EBUSY、EACCES，有限次重试
 * （和 runtime.ts、dsh-atomic-write 的做法一样）。
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = errnoCode(error)
      const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
      if (process.platform !== 'win32' || !transient || attempt >= 10) throw error
      await delay(50 * (attempt + 1))
    }
  }
}
