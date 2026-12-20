// 主进程测试的公共工具：未处理异常的陷阱、内存日志、临时目录、拿到单实例锁的替身 app、等待条件。
// trapProcessErrors、MemoryLogger、useTempDir 改编自 dsh-promptx 的 tests/app/main/helpers.ts（同一维护者，MIT）。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach } from 'vitest'
import { beginStartup, type DataDirLockResult, type InstanceApp, type InstanceLock } from '../../../../src/app/main/instance.ts'
import type { CompanionLogger, LogFields } from '../../../../src/app/main/logger.ts'

/**
 * 测试期间出现未处理的 Promise 拒绝或异常就让当前测试失败。主进程里这类错误不会让进程退出，
 * 只会让某一步悄悄消失，所以测试里必须抓出来。
 */
export function trapProcessErrors(): void {
  const problems: unknown[] = []
  const onRejection = (reason: unknown): void => {
    problems.push(reason)
  }
  const onException = (error: unknown): void => {
    problems.push(error)
  }
  beforeEach(() => {
    problems.length = 0
    process.on('unhandledRejection', onRejection)
    process.on('uncaughtException', onException)
  })
  afterEach(() => {
    process.off('unhandledRejection', onRejection)
    process.off('uncaughtException', onException)
    if (problems.length > 0) {
      const list = problems.map(problem => (problem instanceof Error ? `${problem.name}: ${problem.message}` : String(problem)))
      throw new Error(`unhandled errors during test: ${list.join('; ')}`)
    }
  })
}

export interface LogEntry {
  level: 'info' | 'warn' | 'error'
  event: string
  fields: LogFields | undefined
}

export class MemoryLogger implements CompanionLogger {
  readonly entries: LogEntry[] = []

  info(event: string, fields?: LogFields): void {
    this.entries.push({ level: 'info', event, fields })
  }

  warn(event: string, fields?: LogFields): void {
    this.entries.push({ level: 'warn', event, fields })
  }

  error(event: string, fields?: LogFields): void {
    this.entries.push({ level: 'error', event, fields })
  }

  events(level?: LogEntry['level']): string[] {
    return this.entries.filter(entry => level === undefined || entry.level === level).map(entry => entry.event)
  }

  find(event: string): LogEntry | undefined {
    return this.entries.find(entry => entry.event === event)
  }

  /** 所有日志序列化成一段文本，用来检查有没有混进内容。 */
  dump(): string {
    return JSON.stringify(this.entries)
  }
}

/** 每个测试一个临时目录，测试结束后删掉。返回取当前目录的函数。 */
export function useTempDir(prefix: string): () => string {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), `daybook-${prefix}-`))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return () => dir
}

/** 记录调用顺序的替身 app；lockResult 决定 requestSingleInstanceLock 的结果。ready 由 markReady() 触发（默认一开始就 ready）。 */
export class FakeInstanceApp implements InstanceApp {
  readonly calls: string[] = []
  lockData: Record<string, unknown> | undefined
  readonly #ready: Promise<void>
  #markReady: () => void = () => {}
  constructor(private readonly lockResult: boolean, options: { ready?: boolean } = {}) {
    this.#ready = new Promise<void>((resolve) => {
      this.#markReady = resolve
    })
    if (options.ready !== false) this.#markReady()
  }

  markReady(): void {
    this.#markReady()
  }

  whenReady(): Promise<void> {
    return this.#ready
  }

  setPath(name: 'userData', path: string): void {
    this.calls.push(`setPath:${name}:${path}`)
  }

  requestSingleInstanceLock(additionalData?: Record<string, unknown>): boolean {
    this.calls.push('requestSingleInstanceLock')
    this.lockData = additionalData
    return this.lockResult
  }

  /** 每次 relaunch 收到的 args（没传时为 undefined，即 Electron 默认的 process.argv.slice(1)）。 */
  readonly relaunchArgs: (string[] | undefined)[] = []

  relaunch(options?: { args?: string[] }): void {
    this.calls.push('relaunch')
    this.relaunchArgs.push(options?.args)
  }

  exit(exitCode?: number): void {
    this.calls.push(`exit:${exitCode ?? 0}`)
  }
}

/**
 * 不取真实数据目录锁的替身：同一个测试进程里常要对同一个数据目录反复拿 InstanceLock（重启 Companion、另起一个 publisher），
 * 真实的 SQLite 排他锁在同一进程里也互斥；连接不关时 Windows 上还删不掉临时目录。数据目录锁本身见 instance.spec.ts。
 */
export function fakeDataDirLock(): DataDirLockResult {
  return { kind: 'held', lock: { release: () => {} } }
}

/** 走一遍真实的 beginStartup 拿到 InstanceLock（只有它能构造锁）。不改测试进程的 umask。 */
export function acquireTestLock(home: string): InstanceLock {
  const result = beginStartup({
    argv: ['electron', 'boot', `--daybook-home=${home}`], app: new FakeInstanceApp(true), umask: () => 0o022, lockDataDir: fakeDataDirLock,
  })
  if (result.kind !== 'primary') throw new Error(`expected primary, got ${result.kind}`)
  return result.lock
}

/** 轮询等待条件成立。 */
export async function waitUntil(condition: () => boolean, timeoutMs = 3_000, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise<void>((resolve) => {
      setTimeout(resolve, stepMs)
    })
  }
}
