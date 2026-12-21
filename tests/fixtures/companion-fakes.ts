// 状态机测试用的替身：假的运行时、假的进程表、假的「启动 Electron」（启动的是 MockApp）、记录一切的日志，以及最小的 lib/app。
// 只给 tests/ 用。

import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import type { HostLogger } from '../../src/background.ts'
import type { RuntimeLike } from '../../src/companion/companion.ts'
import type { CommandLine, ProcessTable } from '../../src/companion/discovery.ts'
import { homeArgument, type LaunchPlan, type SpawnedApp } from '../../src/companion/launch.ts'
import type { RuntimeInstall } from '../../src/companion/runtime.ts'
import { DaybookError } from '../../src/shared/errors.ts'
import type { RuntimeState, RuntimeStatus } from '../../src/shared/panel.ts'
import { fakePid, MockApp, type MockAppOptions } from './mock-app.ts'

// ───────────────────────────── 运行时 ─────────────────────────────

export class FakeRuntime implements RuntimeLike {
  state: RuntimeState
  paused = false
  /** ensure() 之前等这么久（模拟下载）。 */
  ensureDelayMs = 0
  /** remove() 要花这么久（模拟删除大目录）。 */
  removeDelayMs = 0
  /** 下一次 ensure() 失败的原因。 */
  failure: DaybookError | null = null
  readonly calls: string[] = []
  readonly #listeners = new Set<(status: RuntimeStatus) => void>()
  readonly #root: string

  constructor(root: string, state: RuntimeState = 'ready') {
    this.#root = root
    this.state = state
  }

  get install(): RuntimeInstall {
    const dir = join(this.#root, `44.10.2-${process.platform}-${process.arch}`)
    return { dir, executable: join(dir, 'electron') }
  }

  status(): RuntimeStatus {
    const status: RuntimeStatus = { state: this.state, version: '44.10.2', dir: this.#root }
    if (this.paused) status.paused = true
    return status
  }

  onChange(listener: (status: RuntimeStatus) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  async ensure(signal?: AbortSignal): Promise<RuntimeInstall> {
    this.calls.push('ensure')
    if (this.paused) throw new DaybookError('daybook/runtime/download-failed', 'paused')
    if (this.ensureDelayMs > 0) {
      this.#set('downloading')
      await delay(this.ensureDelayMs, undefined, signal === undefined ? {} : { signal })
    }
    if (this.failure !== null) {
      const failure = this.failure
      this.failure = null
      this.#set('failed')
      throw failure
    }
    this.#set('ready')
    return this.install
  }

  resume(): void {
    this.calls.push('resume')
    this.paused = false
    this.#emit()
  }

  async remove(): Promise<{ removed: string[]; kept: string[] }> {
    this.calls.push('remove')
    if (this.removeDelayMs > 0) await delay(this.removeDelayMs)
    this.paused = true
    this.#set('missing')
    return { removed: [`44.10.2-${process.platform}-${process.arch}`], kept: [] }
  }

  dispose(): void {
    this.calls.push('dispose')
  }

  /** refresh() 被调用的次数（companion 在断开、停止时按磁盘刷新运行时状态）。 */
  refreshCount = 0

  refresh(): void {
    this.refreshCount += 1
  }

  #set(state: RuntimeState): void {
    this.state = state
    this.#emit()
  }

  #emit(): void {
    for (const listener of [...this.#listeners]) listener(this.status())
  }
}

// ───────────────────────────── 进程表 ─────────────────────────────

/** 假的进程表：MockApp 在运行时它的 pid 活着；也可以手动登记别的 pid 和它的命令行。 */
export class FakeProcesses implements ProcessTable {
  readonly apps = new Map<number, MockApp>()
  /** 手动登记的、活着的 pid（不是 MockApp 的，例如被复用的 pid）。 */
  readonly others = new Set<number>()
  readonly commandLines = new Map<number, CommandLine>()
  /** 启动了、MockApp 还没起来的 pid。 */
  readonly starting = new Set<number>()
  readonly killed: number[] = []
  readonly #home: string

  constructor(home: string) {
    this.#home = home
  }

  add(app: MockApp): void {
    this.apps.set(app.pid, app)
    this.starting.delete(app.pid)
  }

  alive = (pid: number): boolean => {
    if (this.others.has(pid) || this.starting.has(pid)) return true
    return this.apps.get(pid)?.running ?? false
  }

  commandLine = async (pid: number): Promise<CommandLine | null> => {
    const explicit = this.commandLines.get(pid)
    if (explicit !== undefined) return explicit
    if (!this.alive(pid)) return null
    return { kind: 'argv', args: ['electron', join(this.#home, 'app', 'boot'), homeArgument(this.#home), '--daybook-launch=host'] }
  }

  kill = async (pid: number): Promise<boolean> => {
    this.killed.push(pid)
    this.others.delete(pid)
    this.starting.delete(pid)
    await this.apps.get(pid)?.crash()
    return true
  }
}

// ───────────────────────────── 启动 ─────────────────────────────

export interface LaunchBehavior {
  /** 启动后多久 MockApp 起来。 */
  delayMs: number
  /** 进程起来就以这个退出码退出（模拟启动失败）；null 表示正常运行。 */
  exitCode: number | null
  /** 交给 MockApp 的其他选项。 */
  app: Partial<MockAppOptions>
}

/** 假的「分离启动 Electron」：记录启动计划，按 behavior 启动一个 MockApp（同一个数据目录）。 */
export class FakeLauncher {
  readonly plans: LaunchPlan[] = []
  readonly started: MockApp[] = []
  readonly at: number[] = []
  behavior: LaunchBehavior = { delayMs: 20, exitCode: null, app: {} }
  readonly #home: string
  readonly #processes: FakeProcesses

  constructor(home: string, processes: FakeProcesses) {
    this.#home = home
    this.#processes = processes
  }

  launch = (plan: LaunchPlan): SpawnedApp => {
    this.plans.push(plan)
    this.at.push(performance.now())
    const pid = fakePid()
    const behavior = { ...this.behavior }
    const listeners = new Set<(exit: { code: number | null; signal: string | null }) => void>()
    let exit: { code: number | null; signal: string | null } | null = null
    const settle = (value: { code: number | null; signal: string | null }): void => {
      exit = value
      for (const listener of [...listeners]) listener(value)
      listeners.clear()
    }
    this.#processes.starting.add(pid)
    setTimeout(() => {
      if (behavior.exitCode !== null) {
        this.#processes.starting.delete(pid)
        settle({ code: behavior.exitCode, signal: null })
        return
      }
      // 在 MockApp 写发现文件之前就登记进 started：负载高时 writeFile 的回调排在线程池后面，Host 可能先读到发现文件、
      // 连上并握手完成，测试随后核对 started[0] 时它必须已经在。进程表仍在监听成功后才登记（之前 pid 按 starting 算活着）。
      MockApp.start({ home: this.#home, pid, ...behavior.app }, (app) => {
        this.started.push(app)
      }).then((app) => {
        this.#processes.add(app)
      }, () => {
        this.#processes.starting.delete(pid)
        settle({ code: 1, signal: null })
      })
    }, behavior.delayMs).unref()
    return {
      pid,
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
}

// ───────────────────────────── 日志 ─────────────────────────────

export interface LogLine {
  level: 'debug' | 'info' | 'warn' | 'error'
  text: string
}

/** 把每一次日志调用（格式串和全部参数）都记下来。 */
export function recordingLogger(lines: LogLine[]): HostLogger {
  const record = (level: LogLine['level']) => (format: string, ...args: unknown[]): void => {
    lines.push({ level, text: [format, ...args.map(arg => (typeof arg === 'string' ? arg : JSON.stringify(arg)))].join(' ') })
  }
  return { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') }
}

// ───────────────────────────── lib/app ─────────────────────────────

/** 一个最小的 lib/app：几个文件，build.json 按 scripts/build-app.mjs 的算法算出哈希。 */
export async function makeAppSource(dir: string, version = '0.1.0'): Promise<{ version: string; hash: string }> {
  const files: Record<string, string> = {
    'main.cjs': 'module.exports = 1\n',
    'package.json': `{"name":"daybook-companion","version":"${version}","main":"main.cjs"}\n`,
    'renderer/index.html': '<!doctype html>\n',
  }
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(join(dir, ...rel.split('/').slice(0, -1)), { recursive: true })
    await writeFile(join(dir, ...rel.split('/')), content)
  }
  const list: string[] = []
  const walk = async (current: string): Promise<void> => {
    for (const name of await readdir(current)) {
      const full = join(current, name)
      if ((await stat(full)).isDirectory()) await walk(full)
      else list.push(relative(dir, full).split(sep).join('/'))
    }
  }
  await walk(dir)
  list.sort()
  const hash = createHash('sha256')
  for (const rel of list) {
    if (rel === 'build.json') continue
    hash.update(rel)
    hash.update('\0')
    hash.update(await readFile(join(dir, ...rel.split('/'))))
    hash.update('\0')
  }
  const build = { version, hash: hash.digest('hex') }
  await writeFile(join(dir, 'build.json'), `${JSON.stringify(build)}\n`)
  return build
}

/** 等到 predicate 返回真值。 */
export async function until<T>(predicate: () => T | undefined | null | false, timeoutMs = 5_000, what = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value !== undefined && value !== null && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await delay(5)
  }
}
