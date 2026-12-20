// 在临时数据目录里起一个 Companion：真实的单实例锁凭证、口令、端点、socket 服务、数据库和领域服务，Electron 换成 FakePlatform。
// 测试经 FakeIpc 以窗口的身份调用渲染进程的方法，经 FakeHost 以 Host 的身份连 socket。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { IpcResult } from '../../../../src/shared/app-api.ts'
import type { Prefs } from '../../../../src/shared/types.ts'
import { IPC, type WindowKind } from '../../../../src/app/main/channels.ts'
import { Companion, type CompanionTimings } from '../../../../src/app/main/companion.ts'
import { readDiscovery } from '../../../../src/app/main/discovery.ts'
import { beginStartup } from '../../../../src/app/main/instance.ts'
import type { CompanionPaths } from '../../../../src/app/main/paths.ts'
import { FakeHost, type FakeHostOptions } from './fake-host.ts'
import { fakeDataDirLock, FakeInstanceApp, MemoryLogger, waitUntil } from './helpers.ts'
import { FakePlatform, type FakePlatformOptions } from './fake-platform.ts'

/** 上海时间 2026-11-11 09:00。 */
export const START_TIME = Date.UTC(2026, 10, 11, 1, 0)

export interface HarnessOptions {
  /** 额外的启动参数（--daybook-mode=smoke 等）。 */
  args?: string[]
  /** 写进 prefs.json 的偏好；默认已经问过开机自启，启动时不弹主窗口。 */
  prefs?: Partial<Prefs>
  platform?: FakePlatformOptions
  timings?: Partial<CompanionTimings>
  /** 启动前对数据目录做点什么（例如先建一个未结束的会话）。 */
  before?: (paths: CompanionPaths) => void
  /** 数据目录是默认目录（端到端命令不开放）。 */
  defaultHome?: boolean
  /** 两个窗口的界面加载完并就绪（默认 true，见 Harness.ready）。 */
  load?: boolean
  /** start 之前接上扩展（和入口 index.ts 的顺序一样：先 wireAi、wireDataIoInto 这些，再 start）。 */
  wire?: (companion: Companion) => void
  /** start 之后、app ready 之前做点什么（例如 ready 之前就来了第二个实例的意图）。 */
  beforeReady?: (platform: FakePlatform) => void
}

export interface Harness {
  home: string
  paths: CompanionPaths
  platform: FakePlatform
  companion: Companion
  logger: MemoryLogger
  clock: { now: number }
  hosts: FakeHost[]
  connect: (options?: Partial<FakeHostOptions>) => Promise<FakeHost>
  /**
   * 扮演一个正常的界面：页面加载完（did-finish-load），界面挂载后订阅事件、再经桥调用一次 app.status。
   * 主进程以界面的第一次调用为就绪信号（ipc.ts 的 rendererCalled），之后才直接送事件。
   */
  ready: (kind: WindowKind) => Promise<void>
  /** 以某个窗口的身份经 IPC 调用（先核对来源窗口）。 */
  call: (method: string, params?: unknown, source?: WindowKind) => Promise<IpcResult<unknown>>
  /** 调用并要求成功，返回结果。 */
  ok: <T = unknown>(method: string, params?: unknown, source?: WindowKind) => Promise<T>
  close: () => Promise<void>
}

export async function startCompanion(home: string, options: HarnessOptions = {}): Promise<Harness> {
  const argv = ['electron', 'lib/app', `--daybook-home=${home}`, ...(options.args ?? [])]
  const startup = beginStartup({ argv, app: new FakeInstanceApp(true), umask: () => 0o022, lockDataDir: fakeDataDirLock })
  if (startup.kind !== 'primary') throw new Error(`expected primary, got ${startup.kind}`)
  const { paths } = startup
  writeFileSync(paths.prefsFile, JSON.stringify({ version: 1, autostartAsked: true, ...options.prefs }))
  options.before?.(paths)
  const appDir = join(home, 'app', '0.1.0-aaaaaaaaaaaa')
  mkdirSync(appDir, { recursive: true })
  const logger = new MemoryLogger()
  const clock = { now: START_TIME }
  const platform = new FakePlatform({ argv, ...options.platform })
  const companion = new Companion({
    platform,
    args: startup.args,
    paths,
    lock: startup.lock,
    home: startup.home,
    logger,
    app: { dir: appDir, version: '0.1.0', build: 'a'.repeat(64) },
    runtimeDir: join(home, 'runtime', '44.10.2-darwin-arm64'),
    defaultHome: options.defaultHome ?? false,
    now: () => clock.now,
    timeZone: () => 'Asia/Shanghai',
    timings: { captureFlushMs: 20, mainFlushMs: 20, ...options.timings },
  })
  options.wire?.(companion)
  companion.start()
  options.beforeReady?.(platform)
  platform.ready()
  // 也接受「已经退出」：冒烟模式的空闲看门狗只给几十毫秒，负载高时轮询还没看到发现文件，小程序就已经收尾并删掉了它。
  await waitUntil(() => platform.exits.length > 0 || (existsSync(paths.discoveryFile) && platform.windows.length === 2))
  const ready = async (kind: WindowKind): Promise<void> => {
    const window = platform.window(kind)
    window.load()
    await platform.ipc.invoke(IPC.call, window.sender, 'app.status', {})
  }
  if (options.load !== false && platform.exits.length === 0) {
    for (const window of platform.windows) await ready(window.kind)
  }
  const hosts: FakeHost[] = []
  const harness: Harness = {
    home,
    paths,
    platform,
    companion,
    logger,
    clock,
    hosts,
    ready,
    connect: async (hostOptions = {}) => {
      const read = readDiscovery(paths.discoveryFile)
      if (!read.ok) throw new Error(`discovery: ${read.reason}`)
      const token = readFileSync(paths.tokenFile, 'utf8').trim()
      const host = await FakeHost.connect({ endpoint: read.discovery.endpoint, token, ...hostOptions })
      hosts.push(host)
      return host
    },
    call: async (method, params = {}, source = 'main') => {
      const sender = platform.window(source).sender
      return await platform.ipc.invoke(IPC.call, sender, method, params) as IpcResult<unknown>
    },
    ok: async <T = unknown>(method: string, params: unknown = {}, source: WindowKind = 'main'): Promise<T> => {
      const result = await harness.call(method, params, source)
      if (!result.ok) throw new Error(`${method} failed: ${result.error.code}${result.error.detail === undefined ? '' : ` (${result.error.detail})`}`)
      return result.value as T
    },
    close: async () => {
      if (platform.exits.length === 0) await companion.requestQuit({ kind: 'shutdown' })
      for (const host of hosts) {
        if (!host.closed) await host.close().catch(() => undefined)
      }
    },
  }
  return harness
}
