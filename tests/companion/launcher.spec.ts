// 小程序在 Host 一侧的状态机（design-spec 5.4、5.5、5.8；testing-plan 3「launcher」）：用说真实协议的 MockApp、假的运行时、
// 假的进程表和假的启动跑一遍。
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createCompanion, type Companion, type CompanionOptions, type CompanionTimings } from '../../src/companion/companion.ts'
import { SYSTEM_CLOCK } from '../../src/companion/discovery.ts'
import { ELECTRON_VERSION } from '../../src/companion/electron-release.ts'
import { copyDirName } from '../../src/companion/installer.ts'
import { executableSegments } from '../../src/companion/runtime.ts'
import type { AppConnection, AppRequestHandlers } from '../../src/link.ts'
import { daybookPaths, type DaybookPaths } from '../../src/paths.ts'
import { DaybookError } from '../../src/shared/errors.ts'
import type { CompanionState } from '../../src/shared/panel.ts'
import { PROTOCOL_VERSION, type AppState, type DiscoveryFile, type HostState } from '../../src/shared/protocol.ts'
import { FakeLauncher, FakeProcesses, FakeRuntime, makeAppSource, recordingLogger, until, type LogLine } from '../fixtures/companion-fakes.ts'
import { deadEndpoint, fakePid, MockApp, type MockAppOptions } from '../fixtures/mock-app.ts'

const FAST: Partial<CompanionTimings> = {
  handshakeMs: 1_000,
  startWaitMs: 2_000,
  discoveryPollMs: 10,
  backoffMs: [50, 100, 200],
  stillAliveRetryMs: 50,
  restartWindowMs: 60_000,
  restartLimit: 3,
  byeRetryIntervalMs: 20,
  byeRetryWindowMs: 300,
  deleteWaitMs: 300,
  byeExitWaitMs: 1_000,
  exitPollMs: 10,
  launchLockWaitMs: 5_000,
  stoppedWatchMs: 30,
  openWaitMs: 3_000,
  stuck: { staleMs: 60_000, confirmMs: 200, pollMs: 50, exitWaitMs: 500, exitPollMs: 10 },
}

const APP_STATE: AppState = {
  shortcuts: [{ command: 'capture', accelerator: 'Alt+Space', registered: true }],
  hosts: [{ profile: 'daybook-dev', hostVersion: '0.1.0', active: true }],
  busy: false,
  updateAvailable: true,
}

let root: string
let paths: DaybookPaths
let source: string
let build: { version: string; hash: string }
let processes: FakeProcesses
let launcher: FakeLauncher
let runtime: FakeRuntime
let logs: LogLine[]
let hostState: HostState
let hostStateListeners: Set<() => void>
const companions: Companion[] = []
const apps: MockApp[] = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dbk-'))
  paths = daybookPaths(join(root, 'dsh'))
  source = join(root, 'lib', 'app')
  build = await makeAppSource(source)
  processes = new FakeProcesses(paths.home)
  launcher = new FakeLauncher(paths.home, processes)
  launcher.behavior = { delayMs: 20, exitCode: null, app: { appBuild: build.hash } }
  runtime = new FakeRuntime(paths.runtime)
  logs = []
  hostState = {
    materialBudget: 24_000,
    appearance: { locale: 'zh', theme: 'system' },
    model: { available: true, name: 'deepseek' },
    pagesOnline: 1,
    agent: { available: true },
  }
  hostStateListeners = new Set()
})

afterEach(async () => {
  for (const companion of companions.splice(0)) companion.dispose('plugin-unloaded')
  for (const app of [...apps.splice(0), ...launcher.started]) await app.close()
  // 卸载后仍在收尾的后台任务（安装副本、写启动入口）可能还在写文件：删除时遇到 ENOTEMPTY 重试几次。
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function handlers(): AppRequestHandlers {
  return {
    'coach.start': async () => ({ sessionId: 'ses_1', model: null }),
    'gen.start': async () => ({ accepted: true, model: null }),
    'gen.cancel': async () => ({}),
    'agent.send': async () => ({ sessionId: 'ses_1' }),
    'agent.cancel': async () => ({}),
    'dsh.open': async () => ({ open: null, navigated: false }),
  }
}

/** realRuntime：不用假的运行时，用真实的 RuntimeManager（根目录 <dsh>/daybook/runtime）。 */
function create(overrides: Partial<CompanionOptions> = {}, extra: { realRuntime?: boolean } = {}): Companion {
  const options: CompanionOptions = {
    paths,
    profile: 'daybook-dev',
    handlers: handlers(),
    hostState: {
      get: () => hostState,
      subscribe: (listener) => {
        hostStateListeners.add(listener)
        return () => {
          hostStateListeners.delete(listener)
        }
      },
    },
    appSource: source,
    runtime,
    processes,
    launch: launcher.launch,
    logger: recordingLogger(logs),
    timings: FAST,
    env: { PATH: '/usr/bin', HOME: '/home/x', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--inspect', DEEPSEEK_API_KEY: 'sk-x' },
    desktop: false,
    e2e: false,
    noSandbox: async () => false,
    ...overrides,
  }
  if (extra.realRuntime === true) delete options.runtime
  const companion = createCompanion(options)
  companions.push(companion)
  return companion
}

async function startApp(options: Partial<MockAppOptions> = {}): Promise<MockApp> {
  await mkdir(join(paths.home, 'run'), { recursive: true })
  // 写发现文件之前就登记（同 FakeLauncher）：写完再登记的话，companion 可能正好在中间读到它，当成进程已经不在而另起一个。
  const app = await MockApp.start({ home: paths.home, appBuild: build.hash, ...options }, (created) => {
    processes.add(created)
  })
  apps.push(app)
  return app
}

function states(companion: Companion): CompanionState[] {
  const seen: CompanionState[] = [companion.status().state]
  companion.onChange((status) => {
    if (seen.at(-1) !== status.state) seen.push(status.state)
  })
  return seen
}

async function reach(companion: Companion, state: CompanionState, timeoutMs = 5_000): Promise<void> {
  await until(() => companion.status().state === state, timeoutMs, `state ${state} (now ${companion.status().state})`)
}

describe('connecting and starting', () => {
  it('connects to an app that is already running and does not start another', async () => {
    const app = await startApp({ knobs: { appState: APP_STATE } })
    const companion = create()
    await reach(companion, 'connected')
    expect(launcher.plans).toEqual([])
    const status = companion.status()
    expect(status).toMatchObject({ state: 'connected', appVersion: '0.1.0', appBuild: build.hash, pid: app.pid, outdated: null })
    await until(() => companion.status().appState !== null, 2_000, 'app.state')
    expect(companion.status().appState).toEqual(APP_STATE)
    await app.waitFor(() => app.calls('host.state').length > 0, 2_000, 'host.state')
    expect(app.calls('host.state')).toEqual([hostState])
    const hello = app.connections[0]?.frames[0] as { params: Record<string, unknown> }
    expect(hello.params).toMatchObject({ protocol: PROTOCOL_VERSION, hostVersion: '0.1.0', hostBuild: build.hash, profile: 'daybook-dev', desktop: false, e2e: false })
    // 小程序已在运行时也装好本插件版本的副本和引导目录（不为此下载运行时）。
    await until(() => existsSync(join(paths.app, copyDirName(build), '.ready')) && existsSync(join(paths.boot, 'main.cjs')), 3_000, 'install copy')
  })

  it('shortens an overly long profile name in hello to what the app accepts', async () => {
    const app = await startApp()
    const companion = create({ profile: '工'.repeat(200) })
    await reach(companion, 'connected')
    const hello = app.connections[0]?.frames[0] as { params: { profile: string } }
    expect(hello.params.profile).toBe('工'.repeat(128))
  })

  it('starts the boot directory with the allowlisted environment when nothing runs', async () => {
    const companion = create()
    const seen = states(companion)
    await reach(companion, 'connected')
    expect(seen).toEqual(['connecting', 'starting', 'connected'])
    expect(launcher.plans).toHaveLength(1)
    const plan = launcher.plans[0]
    expect(plan).toEqual({
      executable: runtime.install.executable,
      args: [paths.boot, `--daybook-home=${paths.home}`, '--daybook-launch=host'],
      // Windows 的白名单里没有 HOME
      env: process.platform === 'win32' ? { PATH: '/usr/bin' } : { PATH: '/usr/bin', HOME: '/home/x' },
      cwd: homedir(),
    })
    expect(existsSync(join(paths.app, copyDirName(build), '.ready'))).toBe(true)
    expect(existsSync(join(paths.boot, 'main.cjs'))).toBe(true)
    expect(companion.launcherPath).not.toBeNull()
    expect(existsSync(companion.launcherPath ?? '')).toBe(true)
    // 连上之后才放开启动锁（finally 里），稍等一下。
    await until(() => !existsSync(paths.launchLock), 2_000, 'launch lock released')
    expect(companion.status().pid).toBe(launcher.started[0]?.pid)
    expect(companion.status().outdated).toBeNull()
  })

  it('waits for the runtime before starting', async () => {
    runtime.state = 'missing'
    runtime.ensureDelayMs = 100
    const companion = create()
    const seen = states(companion)
    await reach(companion, 'connected')
    expect(seen).toEqual(['connecting', 'waiting-runtime', 'starting', 'connected'])
  })

  it('stops in failed when the runtime cannot be downloaded, and downloadRuntime retries', async () => {
    runtime.state = 'missing'
    runtime.failure = new DaybookError('daybook/runtime/download-failed', 'ECONNRESET')
    const companion = create()
    await reach(companion, 'failed')
    expect(companion.status().error).toEqual({ code: 'daybook/runtime/download-failed', detail: 'ECONNRESET' })
    expect(companion.status().restartsExhausted).toBeUndefined()
    expect(launcher.plans).toEqual([])
    companion.downloadRuntime()
    await reach(companion, 'connected')
    expect(runtime.calls).toContain('resume')
  })

  it('stays paused when the runtime was deleted', async () => {
    runtime.state = 'missing'
    runtime.paused = true
    const companion = create()
    await reach(companion, 'paused')
    expect(companion.status().error).toBeUndefined()
    expect(launcher.plans).toEqual([])
  })

  it('waits for a second instance to hand over (exit code 0) and connects to the running one', async () => {
    launcher.behavior = { delayMs: 10, exitCode: 0, app: {} }
    const companion = create()
    await until(() => launcher.plans.length === 1, 3_000, 'spawn')
    const app = await startApp()
    await reach(companion, 'connected')
    expect(companion.status().pid).toBe(app.pid)
  })

  it('lets two Hosts start one app and both connect to it', async () => {
    // 启动锁里写两个活着的 pid（本进程和父进程）：假的 pid 不在运行，锁会被当成持有者已不在而接管。
    const first = create({ lockPid: process.pid, logger: recordingLogger([]) })
    const second = create({ lockPid: process.ppid, logger: recordingLogger([]) })
    await reach(first, 'connected')
    await reach(second, 'connected')
    expect(launcher.plans).toHaveLength(1)
    const app = launcher.started[0]
    expect(app?.authenticated()).toHaveLength(2)
    expect(first.status().pid).toBe(app?.pid)
    expect(second.status().pid).toBe(app?.pid)
  })
})

describe('bye', () => {
  it.each(['user-quit', 'shutdown'] as const)('%s: stopped-by-user and no automatic start', async (reason) => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    await app.exit({ bye: reason })
    await reach(companion, 'stopped-by-user')
    await delay(300)
    expect(companion.status().state).toBe('stopped-by-user')
    expect(launcher.plans).toEqual([])
    // 配置页「启动小程序」。
    await companion.start()
    await reach(companion, 'connected')
    expect(launcher.plans).toHaveLength(1)
  })

  it('after user-quit, connects (never starts) when the user opens the app again from elsewhere', async () => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    await app.exit({ bye: 'user-quit' })
    await reach(companion, 'stopped-by-user')
    // 正在退出的实例：pid 还在、发现文件还没删（它是再见之前启动的），不去连。
    processes.others.add(app.pid)
    await writeFile(paths.discovery, JSON.stringify(app.discovery()))
    await delay(150)
    expect(logs.some(line => line.text.includes('running again'))).toBe(false)
    expect(companion.status().state).toBe('stopped-by-user')
    processes.others.delete(app.pid)
    await rm(paths.discovery, { force: true })
    // 用户从 Daybook.app 或开机自启重新打开了小程序。
    const reopened = await startApp()
    await reach(companion, 'connected')
    expect(companion.status().pid).toBe(reopened.pid)
    expect(launcher.plans).toEqual([])
  })

  it.each(['restart', 'update', 'crash'] as const)('%s: refreshes the runtime state from disk as soon as the connection drops (review #148)', async (reason) => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    const before = runtime.refreshCount
    // 自动重试的路径上不会进 stopped-by-user：断开时就要刷新，否则别处删掉运行时后配置页还写着「已就绪」
    if (reason === 'crash') await app.exit({})
    else await app.exit({ bye: reason })
    await until(() => runtime.refreshCount > before, 2_000, 'refresh')
    expect(runtime.refreshCount).toBeGreaterThan(before)
  })

  it('runtime-delete: does not refresh on disconnect, remove() follows right after', async () => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    const before = runtime.refreshCount
    await app.exit({ bye: 'runtime-delete' })
    await reach(companion, 'paused')
    expect(runtime.refreshCount).toBe(before)
  })

  it('restart: reconnects to the relaunched app without starting another', async () => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    await app.exit({ bye: 'restart' })
    await reach(companion, 'reconnecting')
    await delay(100)
    const relaunched = await startApp()
    await reach(companion, 'connected')
    expect(companion.status().pid).toBe(relaunched.pid)
    expect(launcher.plans).toEqual([])
  })

  it('update: starts the boot directory itself when the app does not come back in time', async () => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    const left = performance.now()
    await app.exit({ bye: 'update' })
    await until(() => launcher.plans.length === 1, 3_000, 'spawn')
    expect((launcher.at[0] ?? 0) - left).toBeGreaterThanOrEqual(250)
    expect(launcher.plans[0]?.args[0]).toBe(paths.boot)
    await reach(companion, 'connected')
  })

  it('runtime-delete: waits for the pid to exit, removes the runtime and pauses', async () => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    // 进程比连接晚一点退出。
    processes.others.add(app.pid)
    await app.exit({ bye: 'runtime-delete' })
    await reach(companion, 'paused')
    await delay(100)
    expect(runtime.calls).not.toContain('remove')
    processes.others.delete(app.pid)
    await until(() => runtime.calls.includes('remove'), 2_000, 'remove')
    await delay(200)
    expect(companion.status().state).toBe('paused')
    expect(launcher.plans).toEqual([])
  })

  it('restart() asks the app to restart itself', async () => {
    const app = await startApp({
      knobs: {
        onQuit: async (_reason, self) => {
          await self.exit({ bye: 'restart' })
          await delay(50)
          await startApp()
        },
      },
    })
    const companion = create()
    await reach(companion, 'connected')
    await companion.restart()
    expect(app.calls('app.quit')).toEqual([{ reason: 'restart' }])
    await until(() => companion.status().state === 'connected' && companion.status().pid !== app.pid, 3_000, 'reconnected')
    expect(launcher.plans).toEqual([])
  })
})

describe('unexpected exits', () => {
  it('restarts with backoff and connects again', async () => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    await app.crash()
    await reach(companion, 'reconnecting')
    expect(companion.status().error?.code).toBe('daybook/companion/exited')
    await reach(companion, 'connected')
    expect(launcher.plans).toHaveLength(1)
    // 崩溃留下的发现文件被当成残留删掉，新实例写了自己的。
    const discovery = JSON.parse(await readFile(paths.discovery, 'utf8')) as DiscoveryFile
    expect(discovery.pid).toBe(launcher.started[0]?.pid)
  })

  it('backs off 0.5 s, then 1 s, and fails after the third failure within 60 s', async () => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    launcher.behavior = { delayMs: 10, exitCode: 1, app: {} }
    const crashed = performance.now()
    await app.crash()
    await reach(companion, 'failed', 5_000)
    expect(launcher.plans).toHaveLength(2)
    expect((launcher.at[0] ?? 0) - crashed).toBeGreaterThanOrEqual(45)
    expect((launcher.at[1] ?? 0) - (launcher.at[0] ?? 0)).toBeGreaterThanOrEqual(95)
    expect(companion.status()).toMatchObject({ state: 'failed', restartsExhausted: true, error: { code: 'daybook/companion/exited', detail: 'code 1' } })
    await delay(300)
    expect(launcher.plans).toHaveLength(2)
    // 手动重启重置失败计数。
    launcher.behavior = { delayMs: 10, exitCode: null, app: {} }
    await companion.restart()
    await reach(companion, 'connected')
    expect(companion.status().restartsExhausted).toBeUndefined()
  })

  it('takes over its own unfinished spawn after it publishes discovery and stops answering', async () => {
    let now = Date.now()
    launcher.behavior = { delayMs: 20, exitCode: null, app: { appBuild: build.hash, heartbeatAt: now, knobs: { ignoreHello: true } } }
    const companion = create({
      clock: { ...SYSTEM_CLOCK, now: () => now },
      timings: { ...FAST, handshakeMs: 50, startWaitMs: 200, stuck: { staleMs: 60_000, confirmMs: 30, pollMs: 10 } },
    })
    const first = await until(() => launcher.started[0], 2_000, 'initial spawn')
    launcher.behavior = { delayMs: 20, exitCode: null, app: { appBuild: build.hash } }
    await until(() => logs.some(line => line.text.includes('alive but not reachable')), 2_000, 'fresh spawned process assessed')
    expect(launcher.plans).toHaveLength(1)
    expect(processes.killed).toEqual([])
    expect(companion.status().state).toBe('reconnecting')

    now += 61_000
    await until(() => processes.killed.length > 0, 2_000, 'stale spawned process taken over')
    expect(processes.killed).toEqual([first.pid])
    await reach(companion, 'connected')
    expect(launcher.plans).toHaveLength(2)
    expect(companion.status().pid).toBe(launcher.started[1]?.pid)
  })

  it('takes over a frozen app after the heartbeat is lost', async () => {
    const app = await startApp({ heartbeatAt: Date.now() - 600_000 })
    const companion = create({
      timings: {
        ...FAST,
        handshakeMs: 200,
        pingIntervalMs: 20,
        pingTimeoutMs: 15,
        stuck: { staleMs: 60_000, confirmMs: 150, pollMs: 50, exitWaitMs: 500, exitPollMs: 10 },
      },
    })
    await reach(companion, 'connected')
    const errors: Array<string | undefined> = []
    companion.onChange((status) => {
      errors.push(status.state === 'starting' ? status.error?.code : undefined)
    })
    app.freeze()
    await until(() => processes.killed.length > 0, 8_000, 'takeover')
    expect(processes.killed).toEqual([app.pid])
    await reach(companion, 'connected', 5_000)
    expect(launcher.plans).toHaveLength(1)
    expect(companion.status().pid).toBe(launcher.started[0]?.pid)
    expect(logs.some(line => line.text.includes('heartbeat'))).toBe(true)
    // 接管后启动期间配置页说明原因（「小程序卡住了，已重新启动」），连上后清掉。
    expect(errors).toContain('daybook/companion/stuck')
    expect(companion.status().error).toBeUndefined()
  })

  it('keeps trying a freshly frozen app without spending the restart budget, then takes it over once its heartbeat is stale', async () => {
    // 卡住那一刻心跳还是新鲜的：要等它旧于 staleMs 才轮到卡死接管。这期间的「还活着、连不上」不计入预算，
    // 否则三次失败就停在 failed，永远等不到接管（design-spec 5.4、D25）。
    const app = await startApp({ heartbeatMs: 25 })
    const companion = create({
      timings: {
        ...FAST,
        handshakeMs: 150,
        pingIntervalMs: 20,
        pingTimeoutMs: 15,
        stillAliveRetryMs: 30,
        stuck: { staleMs: 1_200, confirmMs: 150, pollMs: 50, exitWaitMs: 500, exitPollMs: 10 },
      },
    })
    const seen = states(companion)
    await reach(companion, 'connected')
    app.freeze()
    await until(() => processes.killed.length > 0, 8_000, 'takeover')
    expect(processes.killed).toEqual([app.pid])
    await reach(companion, 'connected', 5_000)
    // 一直是 reconnecting（不在 starting 之间来回跳，也没有停在 failed），真正启动新进程时才是 starting。
    expect(seen).toEqual(['connecting', 'connected', 'reconnecting', 'starting', 'connected'])
    expect(logs.some(line => line.text.includes('alive but not reachable'))).toBe(true)
    expect(launcher.plans).toHaveLength(1)
    expect(companion.status().pid).toBe(launcher.started[0]?.pid)
    expect(companion.status().error).toBeUndefined()
  })

  it('forgets the disconnected connection’s busy report if the discovery itself is not busy', async () => {
    const app = await startApp({ heartbeatAt: Date.now() - 600_000, knobs: { appState: { ...APP_STATE, busy: true } } })
    const companion = create()
    await reach(companion, 'connected')
    await until(() => companion.status().appState?.busy === true, 2_000, 'busy report')
    // 连接先断，旧进程的 pid 仍在。以后只看发现文件里的忙碌标志。
    processes.others.add(app.pid)
    await app.crash()
    await until(() => processes.killed.length > 0, 2_000, 'takeover after disconnect')
    expect(processes.killed).toEqual([app.pid])
    await reach(companion, 'connected')
    expect(launcher.plans).toHaveLength(1)
  })

  it('does not kill an unrelated process that reused the pid', async () => {
    await mkdir(paths.run, { recursive: true })
    const pid = fakePid()
    processes.others.add(pid)
    processes.commandLines.set(pid, { kind: 'argv', args: ['/usr/bin/vim', '--daybook-home=/somewhere/else'] })
    const stale: DiscoveryFile = {
      version: 1, pid, appVersion: '0.1.0', appBuild: 'b'.repeat(64), protocol: 1,
      endpoint: deadEndpoint(), dataDir: paths.home, appDir: join(paths.app, 'x'), runtimeDir: join(paths.runtime, 'x'),
      startedAt: Date.now() - 900_000, heartbeatAt: Date.now() - 600_000,
    }
    await writeFile(paths.discovery, JSON.stringify(stale))
    const companion = create()
    await reach(companion, 'connected')
    expect(processes.killed).toEqual([])
    expect(launcher.plans).toHaveLength(1)
    expect(logs.some(line => line.text.includes('another program'))).toBe(true)
  })

  it('does not take over while the app reports busy', async () => {
    await mkdir(paths.run, { recursive: true })
    const pid = fakePid()
    processes.others.add(pid)
    const busy: DiscoveryFile = {
      version: 1, pid, appVersion: '0.1.0', appBuild: 'b'.repeat(64), protocol: 1,
      endpoint: deadEndpoint(), dataDir: paths.home, appDir: join(paths.app, 'x'), runtimeDir: join(paths.runtime, 'x'),
      startedAt: Date.now() - 900_000, heartbeatAt: Date.now() - 600_000, busy: true,
    }
    await writeFile(paths.discovery, JSON.stringify(busy))
    const companion = create()
    await until(() => logs.filter(line => line.text.includes('busy; trying again later')).length >= 3, 5_000, 'busy retries')
    // 正忙：不结束它、不启动第二个，也不计入重启预算（不会停在 failed），一直隔一会儿再试。
    expect(companion.status()).toMatchObject({ state: 'reconnecting', error: { code: 'daybook/companion/heartbeat-lost', detail: 'busy' } })
    expect(companion.status().restartsExhausted).toBeUndefined()
    expect(processes.killed).toEqual([])
    expect(launcher.plans).toEqual([])
    // 隔一会儿再试的那几轮不重跑安装准备：运行时只在第一轮确认过一次。
    expect(runtime.calls.filter(call => call === 'ensure')).toHaveLength(1)
    // 长操作做完、小程序又能连了：接着连上。先启动再移除旧进程：反过来的话，下一轮重试可能正好落在中间，
    // 看到「没有小程序」就自己启动一个（机器忙时会遇到）。
    const app = await startApp()
    processes.others.delete(pid)
    await reach(companion, 'connected')
    expect(companion.status().pid).toBe(app.pid)
  })

  it('prepares again before starting once a busy app has gone, so a runtime deletion it requested is honoured', async () => {
    await mkdir(paths.run, { recursive: true })
    const pid = fakePid()
    processes.others.add(pid)
    const busy: DiscoveryFile = {
      version: 1, pid, appVersion: '0.1.0', appBuild: 'b'.repeat(64), protocol: 1,
      endpoint: deadEndpoint(), dataDir: paths.home, appDir: join(paths.app, 'x'), runtimeDir: join(paths.runtime, 'x'),
      startedAt: Date.now() - 900_000, heartbeatAt: Date.now() - 600_000, busy: true,
    }
    await writeFile(paths.discovery, JSON.stringify(busy))
    const companion = create()
    await until(() => logs.filter(line => line.text.includes('busy; trying again later')).length >= 2, 5_000, 'busy retries')
    // 长操作是全量清除，勾选了删除运行时：小程序留下待删标记后退出（没有 Host 连着，design-spec 5.2）。
    // 下一次 ensure 据此删除运行时并暂停（FakeRuntime 用 paused 模拟）。
    runtime.paused = true
    processes.others.delete(pid)
    await rm(paths.discovery, { force: true })
    await reach(companion, 'paused')
    await delay(200)
    // 不拿着上一轮确认过的运行时直接启动：用户要删的运行时不会又被跑起来。
    expect(launcher.plans).toEqual([])
    expect(companion.status().state).toBe('paused')
  })
})

describe('discovery checks', () => {
  // Windows 的命名管道没有可核对的文件类型和属主，由双向认证兜底
  it.skipIf(process.platform === 'win32')('does not connect to an endpoint that is not our socket, and stops after three attempts', async () => {
    await mkdir(paths.run, { recursive: true })
    const dir = await mkdtemp(join(tmpdir(), 'daybook-'))
    try {
      const endpoint = join(dir, 's.sock')
      await writeFile(endpoint, 'not a socket')
      const pid = fakePid()
      processes.others.add(pid)
      const discovery: DiscoveryFile = {
        version: 1, pid, appVersion: '0.1.0', appBuild: build.hash, protocol: 1, endpoint, dataDir: paths.home,
        appDir: join(paths.app, 'x'), runtimeDir: join(paths.runtime, 'x'), startedAt: Date.now(), heartbeatAt: Date.now(),
      }
      await writeFile(paths.discovery, JSON.stringify(discovery))
      const companion = create()
      await reach(companion, 'failed')
      expect(logs.some(line => line.text.startsWith('companion endpoint rejected') && line.text.endsWith('not-socket'))).toBe(true)
      // 心跳新鲜、pid 活着：不结束它，也不启动第二个。socket 不是自己的，再试也连不上：计入重启预算，三次后停在 failed，
      // 配置页说明原因，不会永远停在「正在重新连接」、每隔一会儿重跑一遍启动准备。
      expect(companion.status()).toMatchObject({
        state: 'failed', restartsExhausted: true, error: { code: 'daybook/companion/heartbeat-lost', detail: 'endpoint not-socket' },
      })
      expect(processes.killed).toEqual([])
      expect(launcher.plans).toEqual([])
      expect(runtime.calls.filter(call => call === 'ensure')).toHaveLength(3)
      expect(logs.some(line => line.text.includes('alive but not reachable'))).toBe(false)
      // 同一个被拒的端点只记一次 warn。
      expect(logs.filter(line => line.level === 'warn' && line.text.startsWith('companion endpoint rejected'))).toHaveLength(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('stops after three attempts when the token cannot be read, and connects once the app restarts', async () => {
    const app = await startApp({ heartbeatMs: 25 })
    await rm(paths.token)
    const companion = create()
    await reach(companion, 'failed')
    expect(companion.status()).toMatchObject({
      state: 'failed', restartsExhausted: true, error: { code: 'daybook/channel/unauthenticated', detail: 'token unreadable' },
    })
    expect(runtime.calls.filter(call => call === 'ensure')).toHaveLength(3)
    expect(app.connections).toEqual([])
    expect(launcher.plans).toEqual([])
    expect(processes.killed).toEqual([])
    // 小程序重启（新的口令和端点）：failed 期间的 watch 连上它，不启动第二个。
    await app.exit()
    await delay(10)
    const restarted = await startApp()
    await reach(companion, 'connected')
    expect(companion.status().pid).toBe(restarted.pid)
    expect(companion.status().restartsExhausted).toBeUndefined()
    expect(launcher.plans).toEqual([])
  })
})

describe('runtime in use', () => {
  it.runIf(process.platform !== 'win32')('keeps the runtime version a running companion uses when deleting', async () => {
    // 一个「装好了」的运行时版本目录：.ready 加上可执行文件，真实的 RuntimeManager 就不会去下载。
    const versionDir = join(paths.runtime, `${ELECTRON_VERSION}-${process.platform}-${process.arch}`)
    const executable = join(versionDir, ...executableSegments(process.platform))
    await mkdir(join(executable, '..'), { recursive: true })
    await writeFile(executable, '#!/bin/sh\n')
    await chmod(executable, 0o755)
    await writeFile(join(versionDir, '.ready'), '')
    const app = await startApp({ runtimeDir: versionDir })
    const companion = create({}, { realRuntime: true })
    await reach(companion, 'connected')
    await app.exit({ bye: 'user-quit' })
    await reach(companion, 'stopped-by-user')
    // 小程序其实还在运行（别的方式启动，没连上）：发现文件里的 pid 活着、用的是这个版本目录。
    const pid = fakePid()
    processes.others.add(pid)
    await writeFile(paths.discovery, JSON.stringify({ ...app.discovery(), pid }))
    const kept = await companion.deleteRuntime()
    expect(kept).toEqual({ removed: [], kept: [`${ELECTRON_VERSION}-${process.platform}-${process.arch}`] })
    expect(existsSync(join(versionDir, '.ready'))).toBe(true)
    expect(companion.status().runtime.inUse).toEqual(kept.kept)
    // 运行时没删掉：不进 paused（那里 watch 不跑、配置页的按钮也都用不了），回到 stopped-by-user。
    expect(companion.status()).toMatchObject({ state: 'stopped-by-user', runtime: { state: 'ready' } })
    // 它退出之后再删：这回删掉了。
    processes.others.delete(pid)
    const removed = await companion.deleteRuntime()
    expect(removed.removed).toEqual(kept.kept)
    expect(existsSync(versionDir)).toBe(false)
    expect(companion.status()).toMatchObject({ state: 'paused', runtime: { paused: true } })
  })

  it.runIf(process.platform !== 'win32')('shows the runtime as missing after another process deleted it, instead of staying ready', async () => {
    const versionDir = join(paths.runtime, `${ELECTRON_VERSION}-${process.platform}-${process.arch}`)
    const executable = join(versionDir, ...executableSegments(process.platform))
    await mkdir(join(executable, '..'), { recursive: true })
    await writeFile(executable, '#!/bin/sh\n')
    await chmod(executable, 0o755)
    await writeFile(join(versionDir, '.ready'), '')
    const app = await startApp({ runtimeDir: versionDir })
    const companion = create({}, { realRuntime: true })
    await reach(companion, 'connected')
    expect(companion.status().runtime.state).toBe('ready')
    // 另一个 profile 的 Host 请小程序删掉运行时：小程序用 bye shutdown 告别所有 Host，目录随后不在了
    await rm(versionDir, { recursive: true, force: true })
    await app.exit({ bye: 'shutdown' })
    await reach(companion, 'stopped-by-user')
    expect(companion.status().runtime.state).toBe('missing')
  })

  it.runIf(process.platform !== 'win32')('after a delete that kept the runtime, a restarted app is picked up again instead of staying paused', async () => {
    const versionDir = join(paths.runtime, `${ELECTRON_VERSION}-${process.platform}-${process.arch}`)
    const executable = join(versionDir, ...executableSegments(process.platform))
    await mkdir(join(executable, '..'), { recursive: true })
    await writeFile(executable, '#!/bin/sh\n')
    await chmod(executable, 0o755)
    await writeFile(join(versionDir, '.ready'), '')
    // 旧版小程序还在运行，协议不兼容：Host 停在 failed、没连上。
    const old = await startApp({ runtimeDir: versionDir, knobs: { rejectProtocol: true } })
    const companion = create({}, { realRuntime: true })
    await reach(companion, 'failed')
    const result = await companion.deleteRuntime()
    expect(result.removed).toEqual([])
    expect(result.kept).toHaveLength(1)
    expect(companion.status()).toMatchObject({ state: 'stopped-by-user', runtime: { state: 'ready' } })
    // 从托盘「重启小窗」更新小程序：旧实例退出，兼容的新实例起来（Host 没连着，收不到 bye）。watch 要把它连上。
    await old.exit()
    await delay(10)
    await startApp({ runtimeDir: versionDir })
    await reach(companion, 'connected')
    expect(launcher.plans).toEqual([])
  })

  it('keeps watching when the runtime is still there after remove() failed (another process holds the download lock)', async () => {
    await startApp({
      knobs: {
        onQuit: async (_reason, self) => {
          await delay(10)
          await self.exit({ bye: 'shutdown' })
        },
      },
    })
    const companion = create()
    await reach(companion, 'connected')
    runtime.remove = async () => {
      throw new DaybookError('daybook/runtime/locked', 'another process is downloading the runtime')
    }
    const error = await companion.deleteRuntime().catch((e: unknown) => e)
    expect((error as DaybookError).code).toBe('daybook/runtime/locked')
    expect(companion.status()).toMatchObject({ state: 'stopped-by-user', runtime: { state: 'ready' } })
    // 旧实例退出时先算进程结束、再删发现文件和口令：等它删完，否则删掉的是下面新实例刚写的那份（Windows 的 CI 上出现过）。
    await until(() => !existsSync(paths.discovery) && !existsSync(paths.token), 2_000, 'old app cleanup')
    // 之后用户重新打开小程序：watch 连上它。
    // 新实例的 startedAt 要晚于 #watchSince，否则同一毫秒内会被当成旧实例挡掉。
    await delay(10)
    await startApp()
    await reach(companion, 'connected')
  })

  it.runIf(process.platform !== 'win32')('never removes the runtime under an app that is still starting', async () => {
    const versionDir = join(paths.runtime, `${ELECTRON_VERSION}-${process.platform}-${process.arch}`)
    const executable = join(versionDir, ...executableSegments(process.platform))
    await mkdir(join(executable, '..'), { recursive: true })
    await writeFile(executable, '#!/bin/sh\n')
    await chmod(executable, 0o755)
    await writeFile(join(versionDir, '.ready'), '')
    // 进程起来了，还没写发现文件（审查：删除曾在 4 ms 内完成，版本目录在刚起来的 Electron 底下被删掉，Host 停在 paused）。
    launcher.behavior = { delayMs: 700, exitCode: null, app: { appBuild: build.hash, runtimeDir: versionDir } }
    const companion = create({}, { realRuntime: true })
    await until(() => launcher.plans.length === 1, 3_000, 'spawn')
    const error = await companion.deleteRuntime().catch((e: unknown) => e)
    expect((error as DaybookError).code).toBe('daybook/runtime/app-running')
    expect(existsSync(join(versionDir, '.ready'))).toBe(true)
    await reach(companion, 'connected')
    expect(launcher.plans).toHaveLength(1)
    expect(companion.status().runtime.state).toBe('ready')
  })
})

describe('authentication', () => {
  it('re-reads the token once on a proof failure, then stops without taking over', async () => {
    const app = await startApp({ tokenFile: 'cd'.repeat(32) })
    const companion = create()
    await reach(companion, 'failed')
    expect(companion.status().error).toEqual({ code: 'daybook/channel/proof-mismatch' })
    expect(app.connections).toHaveLength(2)
    for (const conn of app.connections) expect(conn.frames.map(frame => (frame as { method?: string }).method)).toEqual(['hello'])
    await delay(200)
    expect(launcher.plans).toEqual([])
    expect(processes.killed).toEqual([])
  })

  it('connects when the second attempt with the re-read token succeeds', async () => {
    const app = await startApp({ knobs: { rejectAuthCount: 1 } })
    const companion = create()
    await reach(companion, 'connected')
    expect(app.connections).toHaveLength(2)
    expect(launcher.plans).toEqual([])
  })

  it('stops in failed on a protocol mismatch', async () => {
    const app = await startApp({ knobs: { rejectProtocol: true } })
    const companion = create()
    await reach(companion, 'failed')
    expect(companion.status().error?.code).toBe('daybook/companion/protocol-mismatch')
    expect(app.connections).toHaveLength(1)
    expect(launcher.plans).toEqual([])
  })

  it('detects that the plugin needs an upgrade when the discovered app uses a newer protocol', async () => {
    const app = await startApp({ knobs: { rejectProtocol: true } })
    await writeFile(paths.discovery, JSON.stringify({ ...app.discovery(), protocol: PROTOCOL_VERSION + 1 }))
    const companion = create()
    await reach(companion, 'failed')
    expect(companion.status()).toMatchObject({
      outdated: 'host-older', state: 'failed', error: { code: 'daybook/companion/protocol-mismatch' },
    })
    expect(app.connections[0]?.frames.map(frame => (frame as { method?: string }).method)).toEqual(['hello'])
    expect(launcher.plans).toEqual([])
  })

  it('installs its copy and boot directory even when the running app is too old to talk to, then connects once it updates itself', async () => {
    const old = await startApp({ knobs: { rejectProtocol: true } })
    const companion = create()
    await reach(companion, 'failed')
    expect(companion.status().error?.code).toBe('daybook/companion/protocol-mismatch')
    // 旧版小程序靠这份副本发现新版本、提示「有新版本，重启小窗以更新」（design-spec 5.3、5.8）。
    await until(() => existsSync(join(paths.app, copyDirName(build), '.ready')) && existsSync(join(paths.boot, 'main.cjs')), 3_000, 'install copy')
    // 同一个旧实例不会被反复试连。
    await delay(150)
    expect(old.connections).toHaveLength(1)
    // 用户在菜单栏点「重启小窗」：它换成新副本重新启动（Host 没连着，收不到 bye）。failed 期间的 watch 连上新实例。
    await old.exit()
    await delay(10)
    const updated = await startApp()
    await reach(companion, 'connected')
    expect(companion.status().pid).toBe(updated.pid)
    expect(companion.status().error).toBeUndefined()
    expect(launcher.plans).toEqual([])
  })
})

describe('runtime deletion from the config page', () => {
  it('gives up after 5 s when the app keeps running', async () => {
    const app = await startApp({ knobs: { onQuit: () => undefined } })
    const companion = create()
    await reach(companion, 'connected')
    const started = performance.now()
    const error = await companion.deleteRuntime().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DaybookError)
    // 专门的错误码（配置页据此说明「已放弃删除」），不是 RuntimeManager 删不掉目录时的 runtime/in-use。
    expect((error as DaybookError).code).toBe('daybook/runtime/app-running')
    expect(performance.now() - started).toBeGreaterThanOrEqual(250)
    expect(app.calls('app.quit')).toEqual([{ reason: 'runtime-delete' }])
    expect(runtime.calls).not.toContain('remove')
    expect(companion.status().state).toBe('connected')
  })

  it('gives up and stops (without pausing) when the app disconnects but its process outlives the 5 s', async () => {
    const app = await startApp({
      knobs: {
        onQuit: async (_reason, self) => {
          // 答应退出、断开了连接，进程却还没退完。
          processes.others.add(self.pid)
          await self.exit({ bye: 'runtime-delete' })
        },
      },
    })
    const companion = create()
    await reach(companion, 'connected')
    const error = await companion.deleteRuntime().catch((e: unknown) => e)
    expect((error as DaybookError).code).toBe('daybook/runtime/app-running')
    expect(runtime.calls).not.toContain('remove')
    // 运行时没删，不能停在 paused（那样配置页没有「启动小程序」可点）。
    expect(companion.status().state).toBe('stopped-by-user')
    processes.others.delete(app.pid)
    await delay(150)
    expect(companion.status().state).toBe('stopped-by-user')
    expect(runtime.calls).not.toContain('remove')
    expect(launcher.plans).toEqual([])
    // 之后用户从别处重新打开了小程序：watch 照样连上它（放弃删除时设的 stopped-by-user 不会把 watch 关掉）。
    const reopened = await startApp()
    await reach(companion, 'connected')
    expect(companion.status().pid).toBe(reopened.pid)
    expect(launcher.plans).toEqual([])
  })

  it('does not let the watch connect to a new instance while the runtime is being removed', async () => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    await app.exit({ bye: 'user-quit' })
    await reach(companion, 'stopped-by-user')
    runtime.removeDelayMs = 300
    const removing = companion.deleteRuntime()
    await until(() => runtime.calls.includes('remove'), 2_000, 'remove started')
    // 删除期间有一个新实例起来了（例如开机自启）：不去连，删除结束时停在 paused，配置页的状态和连接不会对不上。
    const late = await startApp()
    await removing
    await delay(100)
    expect(companion.status().state).toBe('paused')
    expect(companion.link.current()).toBeNull()
    expect(late.connections).toEqual([])
  })

  it('removes the runtime after the app exits and stays paused', async () => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    const result = await companion.deleteRuntime()
    expect(result.removed).toHaveLength(1)
    expect(app.calls('app.quit')).toEqual([{ reason: 'runtime-delete' }])
    expect(runtime.calls.filter(call => call === 'remove')).toHaveLength(1)
    expect(companion.status().state).toBe('paused')
    await delay(300)
    expect(companion.status().state).toBe('paused')
    expect(launcher.plans).toEqual([])
    // 配置页「下载」：解除暂停，接着启动小程序。
    companion.downloadRuntime()
    await reach(companion, 'connected')
    expect(launcher.plans).toHaveLength(1)
  })

  it('removes the runtime directly when no app is connected', async () => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    await app.exit({ bye: 'user-quit' })
    await reach(companion, 'stopped-by-user')
    await companion.deleteRuntime()
    expect(runtime.calls).toContain('remove')
    expect(companion.status().state).toBe('paused')
  })

  it('still restarts the app when it crashes after an abandoned deletion', async () => {
    const app = await startApp({ knobs: { onQuit: () => undefined } })
    const companion = create()
    await reach(companion, 'connected')
    const error = await companion.deleteRuntime().catch((e: unknown) => e)
    expect((error as DaybookError).code).toBe('daybook/runtime/app-running')
    const seen = states(companion)
    // 放弃删除之后它没有为这次删除退出，而是崩溃了（没有 bye）：照 5.5 自动重启，不停在 stopped-by-user。
    await app.crash()
    await until(() => launcher.plans.length === 1, 3_000, 'restart')
    await reach(companion, 'connected')
    expect(seen).not.toContain('stopped-by-user')
    expect(seen).toContain('reconnecting')
    expect(companion.status().pid).toBe(launcher.started[0]?.pid)
    expect(runtime.calls).not.toContain('remove')
  })

  it('stops without removing anything when the app leaves for the abandoned deletion later', async () => {
    const app = await startApp({ knobs: { onQuit: () => undefined } })
    const companion = create()
    await reach(companion, 'connected')
    const error = await companion.deleteRuntime().catch((e: unknown) => e)
    expect((error as DaybookError).code).toBe('daybook/runtime/app-running')
    // 问完运行中的会话，它才为这次删除退出：已经告诉用户放弃了，不删，也不自动启动。
    await app.exit({ bye: 'runtime-delete' })
    await reach(companion, 'stopped-by-user')
    await delay(200)
    expect(companion.status().state).toBe('stopped-by-user')
    expect(runtime.calls).not.toContain('remove')
    expect(launcher.plans).toEqual([])
  })

  it('waits for an app that is still starting, asks it to quit, then removes the runtime', async () => {
    launcher.behavior = { delayMs: 120, exitCode: null, app: { appBuild: build.hash } }
    // 起来、握手、回复 app.quit、退出都要在删除的等待时间里完成：放宽一些，慢的 CI 机器上不至于误判成放弃。
    const companion = create({ timings: { ...FAST, deleteWaitMs: 3_000 } })
    await until(() => launcher.plans.length === 1, 3_000, 'spawn')
    expect(companion.status().state).toBe('starting')
    const result = await companion.deleteRuntime()
    expect(result.removed).toHaveLength(1)
    const app = launcher.started[0]
    expect(app?.calls('app.quit')).toEqual([{ reason: 'runtime-delete' }])
    expect(app?.running).toBe(false)
    expect(companion.status().state).toBe('paused')
    await delay(200)
    expect(companion.status().state).toBe('paused')
    expect(launcher.plans).toHaveLength(1)
  })

  it('gives up when the app is still starting after 5 s and lets that start finish', async () => {
    // 模拟的启动要明显长于放弃删除的等待（FAST 里是 300 ms）：负载高时上面的轮询会晚一些才看到 spawn，
    // 启动只有 700 ms 时小程序可能在等待期内连上，测试就走到了「已连接 → app.quit」那条路。
    launcher.behavior = { delayMs: 2_000, exitCode: null, app: { appBuild: build.hash } }
    const companion = create()
    await until(() => launcher.plans.length === 1, 3_000, 'spawn')
    const started = performance.now()
    const error = await companion.deleteRuntime().catch((e: unknown) => e)
    expect((error as DaybookError).code).toBe('daybook/runtime/app-running')
    expect(performance.now() - started).toBeGreaterThanOrEqual(250)
    expect(runtime.calls).not.toContain('remove')
    // 接着等刚才启动的那个进程连上，不再启动第二个，也不停在 paused。
    await reach(companion, 'connected')
    expect(launcher.plans).toHaveLength(1)
    expect(companion.status().pid).toBe(launcher.started[0]?.pid)
  })
})

describe('host state, windows and leaving', () => {
  it('pushes host.state after the handshake and whenever it changes', async () => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    await app.waitFor(() => app.calls('host.state').length === 1, 2_000, 'first host.state')
    for (const listener of hostStateListeners) listener()
    hostState = { ...hostState, materialBudget: 50_000, model: { available: false, name: null } }
    for (const listener of hostStateListeners) listener()
    await app.waitFor(() => app.calls('host.state').length === 2, 2_000, 'second host.state')
    await delay(50)
    const same = { appearance: { locale: 'zh', theme: 'system' }, pagesOnline: 1, agent: { available: true } }
    expect(app.calls('host.state')).toEqual([
      { ...same, materialBudget: 24_000, model: { available: true, name: 'deepseek' } },
      { ...same, materialBudget: 50_000, model: { available: false, name: null } },
    ])
  })

  it('sends host.bye on dispose and leaves the app running', async () => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    companion.dispose('shutdown')
    await app.waitFor(() => app.calls('host.bye').length > 0, 2_000, 'host.bye')
    expect(app.calls('host.bye')).toEqual([{ reason: 'shutdown' }])
    await app.waitFor(() => app.connections[0]?.closed, 2_000, 'disconnect')
    expect(app.running).toBe(true)
    expect(app.calls('app.quit')).toEqual([])
    expect(companion.link.current()).toBeNull()
    expect(runtime.calls).toContain('dispose')
    await delay(200)
    expect(launcher.plans).toEqual([])
  })

  it('opens the main window and a conversation', async () => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    await companion.openMain()
    await companion.openConversation('cnv_0123456789abcdef0123456789abcdef')
    expect(app.calls('ui.show')).toEqual([
      { target: 'main' },
      { target: 'main', page: { name: 'conversation', id: 'cnv_0123456789abcdef0123456789abcdef' } },
    ])
  })

  it('starts the app with --daybook-open=main when asked to open the main window while it is not running', async () => {
    const app = await startApp()
    const companion = create()
    await reach(companion, 'connected')
    await app.exit({ bye: 'user-quit' })
    await reach(companion, 'stopped-by-user')
    await companion.openMain()
    expect(launcher.plans[0]?.args).toContain('--daybook-open=main')
    expect(launcher.started[0]?.calls('ui.show')).toEqual([{ target: 'main' }])
  })

  it('does not carry a request to open the main window into a later automatic restart', async () => {
    const app = await startApp()
    // watch 不插手：让「打开主窗口」自己连上用户重新打开的小程序。
    const companion = create({ timings: { ...FAST, stoppedWatchMs: 60_000 } })
    await reach(companion, 'connected')
    await app.exit({ bye: 'user-quit' })
    await reach(companion, 'stopped-by-user')
    const reopened = await startApp()
    await companion.openMain()
    expect(reopened.calls('ui.show')).toEqual([{ target: 'main' }])
    expect(launcher.plans).toEqual([])
    // 之后意外退出：自动重启不带 --daybook-open=main，主窗口不会在没人要求的时候弹出来。
    await reopened.crash()
    await until(() => launcher.plans.length === 1, 3_000, 'restart')
    expect(launcher.plans[0]?.args).not.toContain('--daybook-open=main')
    await reach(companion, 'connected')
    expect(launcher.started[0]?.calls('ui.show')).toEqual([])
  })

  it('tells link listeners about connections and notifications', async () => {
    const app = await startApp()
    const companion = create()
    const connections: Array<AppConnection | null> = []
    const states: Array<{ params: unknown; connection: AppConnection }> = []
    const byes: unknown[] = []
    companion.link.onConnection((connection) => {
      connections.push(connection)
    })
    companion.link.on('app.state', (params, connection) => {
      states.push({ params, connection })
    })
    companion.link.on('bye', (params) => {
      byes.push(params)
    })
    await reach(companion, 'connected')
    const current = companion.link.current()
    expect(current).not.toBeNull()
    expect(connections).toEqual([current])
    app.pushAppState({ ...APP_STATE, busy: true })
    await until(() => states.length === 1, 2_000, 'app.state')
    expect(states[0]?.connection).toBe(current)
    expect(companion.status().appState?.busy).toBe(true)
    await app.exit({ bye: 'user-quit' })
    await until(() => connections.length === 2, 2_000, 'disconnect')
    expect(connections[1]).toBeNull()
    expect(byes).toEqual([{ reason: 'user-quit' }])
    expect(current?.signal.aborted).toBe(true)
  })

  it.each([
    ['0.2.0', null, 'host-older'],
    ['0.0.9', null, 'host-newer'],
    ['0.1.0', 'c'.repeat(64), 'host-newer'],
  ] as const)('compares the Host with an app %s (build %s): %s', async (appVersion, appBuild, outdated) => {
    await startApp({ appVersion, ...(appBuild === null ? {} : { appBuild }) })
    const companion = create()
    await reach(companion, 'connected')
    expect(companion.status().outdated).toBe(outdated)
  })
})

describe('logs', () => {
  it('never contain the token, nonces or proofs', async () => {
    const sentinelToken = 'f0'.repeat(32)
    const wrong = await startApp({ token: sentinelToken, tokenFile: 'e1'.repeat(32) })
    const first = create()
    await reach(first, 'failed')
    first.dispose('plugin-unloaded')
    await wrong.exit()
    const app = await startApp({ token: sentinelToken, knobs: { appState: APP_STATE } })
    const second = create()
    await reach(second, 'connected')
    await app.crash()
    await reach(second, 'connected')
    const secrets = [sentinelToken, 'e1'.repeat(32), ...wrong.secrets, ...app.secrets, ...launcher.started.flatMap(started => started.secrets)]
    for (const mock of [wrong, app, ...launcher.started]) {
      for (const conn of mock.connections) {
        for (const frame of conn.frames) {
          const params = (frame as { params?: { hostNonce?: string; hostProof?: string } }).params
          if (params?.hostNonce !== undefined) secrets.push(params.hostNonce)
          if (params?.hostProof !== undefined) secrets.push(params.hostProof)
        }
      }
    }
    expect(secrets.length).toBeGreaterThan(6)
    expect(logs.length).toBeGreaterThan(0)
    for (const line of logs) {
      for (const secret of secrets) expect(line.text.includes(secret), line.text).toBe(false)
    }
  })

  it('never contain user content that passes through the connection', async () => {
    const sentinel = 'SENTINEL-用户正文-7f3a'
    const app = await startApp()
    const companion = create({
      handlers: {
        ...handlers(),
        'coach.start': async (params) => {
          // 处理函数出错时错误信息里带着用户的开场问题：连接层只记方法名。
          throw new Error(`cannot start ${params.firstMessage}`)
        },
      },
    })
    await reach(companion, 'connected')
    const peer = app.authenticated()[0]?.peer
    const error = await peer?.request('coach.start', {
      conversationId: 'cnv_0123456789abcdef0123456789abcdef', firstMessage: sentinel, requestId: 'r1', clientTimeZone: 'Asia/Shanghai',
    }).catch((e: unknown) => e)
    expect(error).toBeDefined()
    // 认证后的坏 app.state、未知方法名里带着哨兵，也不进日志。
    app.pushAppState({ ...APP_STATE, hosts: [{ profile: sentinel, hostVersion: '0.1.0', active: true }] })
    const conn = app.authenticated()[0]
    conn?.socket.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'app.state', params: { busy: sentinel } })}\n`)
    conn?.socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: `x.${sentinel}`, params: {} })}\n`)
    await until(() => companion.status().appState?.hosts[0]?.profile === sentinel, 2_000, 'app.state')
    // Host 对未知方法回 -32601（mock 记下的帧里能看到这条回复）。
    await app.waitFor(() => conn?.frames.some(frame => (frame as { id?: unknown }).id === 99), 2_000, 'method-not-found reply')
    await app.exit({ bye: 'user-quit' })
    await reach(companion, 'stopped-by-user')
    expect(logs.length).toBeGreaterThan(0)
    for (const line of logs) expect(line.text.includes(sentinel), line.text).toBe(false)
  })
})
