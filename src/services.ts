// Host 核心自己的几个小服务，host.ts 组装时用：
// - LinkRelay：稳定的 AppLink。工具、路由在 apply 里就要拿到连接，小程序服务却在主 effect 里才创建，中间隔一层转接；
// - HostLogFile、createHostLogger：Host 日志同时写 ctx.logger 和 <dsh>/daybook/logs/host.log（design-spec 5.1、14、D34）；
// - ModelInfoTracker：dsh 默认模型是否可用及显示名（host.state 的 model、配置页的「将发送到」）。

import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { format } from 'node:util'

import { background, type HostLogger } from './background.ts'
import { errnoCode } from './companion/process-utils.ts'
import type { AppConnection, AppLink } from './link.ts'
import { lookupModelName, type ModelNameLookup } from './llm/model-name.ts'
import type { GenDefaultModel, GenLlm, GenTimers } from './llm/types.ts'
import { APP_TO_HOST_NOTIFICATIONS, type AppToHostNotifications } from './shared/protocol.ts'
import { localDateOf, systemTimeZone } from './shared/time.ts'

// ───────────────────────────── 连接转接 ─────────────────────────────

type NotificationListener = (params: unknown, connection: AppConnection) => void

/**
 * 转接到当前的 AppLink（主 effect 里创建的小程序服务的 link）。没有接上时 current() 为 null，工具据此回答「小程序没有连接」；
 * 接上之前登记的监听者在接上之后照样收到连接变化和通知。监听者抛出的异常在这里接住：它们跑在 socket 的事件回调里，
 * 漏出去会让整个 dsh 退出。
 */
export class LinkRelay implements AppLink {
  #target: AppLink | null = null
  #unsubscribers: Array<() => void> = []
  readonly #connectionListeners = new Set<(connection: AppConnection | null) => void>()
  readonly #notificationListeners = new Map<keyof AppToHostNotifications, Set<NotificationListener>>()

  /** 接到 target 上（替换之前接的）。 */
  attach(target: AppLink): void {
    this.detach()
    this.#target = target
    this.#unsubscribers.push(target.onConnection((connection) => {
      for (const listener of [...this.#connectionListeners]) guard(() => {
        listener(connection)
      })
    }))
    for (const method of APP_TO_HOST_NOTIFICATIONS) {
      this.#unsubscribers.push(target.on(method, (params, connection) => {
        for (const listener of [...this.#notificationListeners.get(method) ?? []]) guard(() => {
          listener(params, connection)
        })
      }))
    }
  }

  /** 断开转接；之后 current() 为 null。 */
  detach(): void {
    for (const unsubscribe of this.#unsubscribers.splice(0)) guard(unsubscribe)
    this.#target = null
  }

  current(): AppConnection | null {
    try {
      return this.#target?.current() ?? null
    } catch {
      return null
    }
  }

  onConnection(listener: (connection: AppConnection | null) => void): () => void {
    this.#connectionListeners.add(listener)
    return () => {
      this.#connectionListeners.delete(listener)
    }
  }

  on<M extends keyof AppToHostNotifications>(
    method: M,
    listener: (params: AppToHostNotifications[M], connection: AppConnection) => void,
  ): () => void {
    let set = this.#notificationListeners.get(method)
    if (set === undefined) {
      set = new Set()
      this.#notificationListeners.set(method, set)
    }
    const entry = listener as NotificationListener
    set.add(entry)
    return () => {
      set.delete(entry)
    }
  }
}

function guard(body: () => void): void {
  try {
    body()
  } catch {
    // 见 LinkRelay 的说明：监听者的异常不能漏出去。
  }
}

// ───────────────────────────── host.log ─────────────────────────────

export const HOST_LOG_FILE_NAME = 'host.log'
export const HOST_LOG_MAX_BYTES = 1024 * 1024
/** 当前文件加上轮换出来的 .1、.2，一共 3 份（和小程序的 companion.log 一致）。 */
export const HOST_LOG_KEEP_FILES = 3
/** 单行上限：日志只记状态和错误码，超长的行截断。 */
const MAX_LINE_CHARS = 2_000
/** logs/ 还不存在时先攒着的行数上限（见 HostLogFile 的说明）。 */
const MAX_PENDING_LINES = 200

export type HostLogLevel = 'INFO' | 'WARN' | 'ERROR'

export interface HostLogFileOptions {
  /** `<dsh>/daybook/logs`。 */
  dir: string
  maxBytes?: number
  keepFiles?: number
  now?: () => Date
  pid?: number
  platform?: string
}

/**
 * `<dsh>/daybook/logs/host.log`：超过 1 MiB 或换了一天（文件最后一次写在前几天）时轮换，连同当前文件保留 3 份，文件 0600（design-spec 14、需求 6.1）。
 * 同步追加写，和小程序的 companion.log 一样：日志量很小（状态变化、错误码），同步写最简单，插件卸载前最后一行也已落盘。
 * 任何文件错误都吞掉：日志写不进去不能影响 Host，更不能让 dsh 退出。
 *
 * 坑：这里只建 logs/ 这一层，不建 <dsh>/daybook。第一次创建数据目录要由 prepareDaybookHome 来做（Windows 上它按「这次新建」
 * 决定要不要跑 icacls 去掉继承的权限）；日志抢先 mkdir -p 的话，prepareDaybookHome 会以为目录早就在、跳过 icacls。
 * 数据目录还不存在时先把行攒在内存里（有上限），下一次写的时候再试。
 */
export class HostLogFile {
  readonly #dir: string
  readonly #file: string
  readonly #maxBytes: number
  readonly #keepFiles: number
  readonly #now: () => Date
  readonly #pid: number
  readonly #platform: string
  /** 当前文件的字节数；null 表示还没确认目录和文件（第一次写时、写失败后重新确认）。 */
  #size: number | null = null
  /** 上次写日志时的本地日期（按真实时钟）：换了一天之后第一次写时看一眼文件，前几天写的就先轮换（需求 6.1 按大小和时间轮换）。 */
  #day: string | null = null
  #pending: string[] = []
  #closed = false

  constructor(options: HostLogFileOptions) {
    this.#dir = options.dir
    this.#file = join(options.dir, HOST_LOG_FILE_NAME)
    this.#maxBytes = options.maxBytes ?? HOST_LOG_MAX_BYTES
    this.#keepFiles = Math.max(1, options.keepFiles ?? HOST_LOG_KEEP_FILES)
    this.#now = options.now ?? (() => new Date())
    this.#pid = options.pid ?? process.pid
    this.#platform = options.platform ?? process.platform
  }

  get file(): string {
    return this.#file
  }

  write(level: HostLogLevel, message: string): void {
    if (this.#closed) return
    this.#pending.push(`${this.#now().toISOString()} ${this.#pid} ${level} ${oneLine(message)}\n`)
    if (this.#pending.length > MAX_PENDING_LINES) this.#pending.splice(0, this.#pending.length - MAX_PENDING_LINES)
    this.#flush()
  }

  /** 插件卸载：之后不再写；还没写出去的行（数据目录一直没建出来）丢掉。 */
  close(): void {
    this.#closed = true
    this.#pending = []
  }

  #flush(): void {
    try {
      const size = this.#size ?? this.#open()
      if (size === null) return
      const data = this.#pending.join('')
      const bytes = Buffer.byteLength(data)
      let current = size
      const today = localDateOf(Date.now(), systemTimeZone())
      if (this.#day !== today) {
        // 换了一天之后第一次写：文件最后一次写还是前几天（别的 Host 进程今天还没写过、轮换过）就先轮换
        const info = this.#stat()
        current = info?.size ?? 0
        if (info !== null && info.size > 0 && localDateOf(info.mtimeMs, systemTimeZone()) !== today) {
          this.#rotate()
          current = 0
        }
        this.#day = today
      }
      // 多个 profile 的 Host 可能同时往同一个 host.log 追加（行首有进程号区分），各自记的大小会漂：要轮换之前先看一眼真实大小，
      // 别的进程刚轮换过的话就不再轮换一次。
      if (current + bytes > this.#maxBytes) current = this.#actualSize()
      if (current > 0 && current + bytes > this.#maxBytes) {
        this.#rotate()
        current = 0
      }
      appendFileSync(this.#file, data, { mode: 0o600 })
      this.#size = current + bytes
      this.#pending = []
    } catch {
      // 下一次写的时候重新确认目录和文件。
      this.#size = null
    }
  }

  /** 确认 logs/ 和当前文件：返回文件大小；<dsh>/daybook 还不存在时返回 null（见类的说明）。 */
  #open(): number | null {
    try {
      mkdirSync(this.#dir, { mode: 0o700 })
    } catch (error) {
      const code = errnoCode(error)
      if (code === 'ENOENT') return null
      if (code !== 'EEXIST') throw error
    }
    try {
      const size = statSync(this.#file).size
      // 已有的文件权限更宽（别的进程建的、或者 umask 没管住）时收紧；Windows 上 chmod 只改只读位，跳过。
      if (this.#platform !== 'win32') chmodSync(this.#file, 0o600)
      this.#size = size
      return size
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') throw error
      this.#size = 0
      return 0
    }
  }

  #actualSize(): number {
    return this.#stat()?.size ?? 0
  }

  #stat(): { size: number; mtimeMs: number } | null {
    try {
      const info = statSync(this.#file)
      return { size: info.size, mtimeMs: info.mtimeMs }
    } catch {
      return null
    }
  }

  #rotate(): void {
    for (let i = this.#keepFiles - 1; i >= 1; i--) {
      const from = i === 1 ? this.#file : `${this.#file}.${i - 1}`
      try {
        renameSync(from, `${this.#file}.${i}`)
      } catch {
        // 还没有这一份。
      }
    }
  }
}

/** 换行和其他控制字符换成空格（一条日志一行，别人的文本插不进伪造的行），再截断。 */
function oneLine(message: string): string {
  let text = ''
  for (const char of message) {
    const code = char.codePointAt(0) ?? 0
    text += code < 0x20 || code === 0x7f ? ' ' : char
    if (text.length >= MAX_LINE_CHARS) break
  }
  return text
}

/**
 * Host 的日志：同一份调用同时交给 ctx.logger('daybook') 和 host.log。文件只收 info 及以上（debug 只进 dsh 的日志，
 * 和小程序的 companion.log 一样只有 INFO、WARN、ERROR）。格式串是 printf 风格（%s、%d），按 Node 的 util.format 展开。
 * 调用方只传状态、错误码、方法名、耗时和数量（design-spec 14）；这里不改写参数，只保证一条一行。
 */
export function createHostLogger(base: HostLogger, file: Pick<HostLogFile, 'write'> | null): HostLogger {
  const tee = (level: 'debug' | 'info' | 'warn' | 'error', fileLevel: HostLogLevel | null) => (template: string, ...args: unknown[]): void => {
    try {
      base[level](template, ...args)
    } catch {
      // dsh 的日志出错也不能影响调用方。
    }
    if (file === null || fileLevel === null) return
    try {
      file.write(fileLevel, format(template, ...args))
    } catch {
      // 同上。
    }
  }
  return { debug: tee('debug', null), info: tee('info', 'INFO'), warn: tee('warn', 'WARN'), error: tee('error', 'ERROR') }
}

// ───────────────────────────── 默认模型 ─────────────────────────────

/** host.state 的 model、配置页的 model：dsh 的默认模型是否可用，以及显示名。 */
export interface ModelState {
  available: boolean
  name: string | null
}

export interface ModelInfoOptions {
  /** dsh 的 llm 服务（`ctx.get('llm')`）；不存在时返回 undefined。 */
  getLlm: () => GenLlm | undefined
  /** dsh 的 agentDefaultModel 服务；不存在时返回 undefined。 */
  getDefaultModel: () => GenDefaultModel | undefined
  logger: Pick<HostLogger, 'warn'>
  timers?: GenTimers
}

const defaultTimers: GenTimers = {
  setTimeout(callback, ms) {
    const timer = setTimeout(callback, ms)
    // 计时器不应阻止进程退出。
    timer.unref()
    return timer
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

/**
 * 默认模型的可用性和显示名。refresh() 现读一次（服务出现或消失、dsh 设置变化、小程序连上时由 Host 调用）：
 * 服务不在、读不到选择、provider 或 model 为空时立即变为不可用；否则取显示名（llm.resolveModelInfo，最多等 5 秒，
 * 取不到时用模型 ID，见 llm/model-name.ts）之后变为可用。结果变了才通知监听者。
 */
export class ModelInfoTracker {
  readonly #options: ModelInfoOptions
  readonly #timers: GenTimers
  readonly #listeners = new Set<() => void>()
  #state: ModelState = { available: false, name: null }
  #generation = 0
  #lookup: ModelNameLookup | null = null
  #disposed = false

  constructor(options: ModelInfoOptions) {
    this.#options = options
    this.#timers = options.timers ?? defaultTimers
  }

  get(): ModelState {
    return { ...this.#state }
  }

  refresh(): void {
    if (this.#disposed) return
    this.#generation += 1
    const generation = this.#generation
    this.#lookup?.abort()
    this.#lookup = null
    const llm = safely(() => this.#options.getLlm())
    const selection = safely(() => this.#options.getDefaultModel()?.currentSelection())
    if (llm === undefined || !isSelection(selection)) {
      this.#set({ available: false, name: null })
      return
    }
    const lookup = lookupModelName(llm, selection.provider, selection.model, this.#timers)
    this.#lookup = lookup
    background(lookup.promise.then((name) => {
      if (generation !== this.#generation || this.#disposed) return
      this.#lookup = null
      this.#set({ available: true, name })
    }), this.#options.logger, 'daybook model info')
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  dispose(): void {
    this.#disposed = true
    this.#lookup?.abort()
    this.#lookup = null
    this.#listeners.clear()
  }

  #set(next: ModelState): void {
    if (next.available === this.#state.available && next.name === this.#state.name) return
    this.#state = next
    for (const listener of [...this.#listeners]) guard(listener)
  }
}

function isSelection(value: unknown): value is { provider: string; model: string } {
  if (typeof value !== 'object' || value === null) return false
  const { provider, model } = value as { provider?: unknown; model?: unknown }
  return typeof provider === 'string' && provider.trim() !== '' && typeof model === 'string' && model.trim() !== ''
}

function safely<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}
