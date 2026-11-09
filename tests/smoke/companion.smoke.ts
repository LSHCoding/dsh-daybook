// 冒烟测试（testing-plan 第 4 节，三平台 CI 必须通过）：用构建好的 lib/app 和真实的 Electron 运行时，测试代码扮演 Host。
// 1. 用 RuntimeManager 把运行时准备到 DAYBOOK_SMOKE_RUNTIME_DIR（默认 <仓库>/.smoke-runtime，CI 缓存），
//    下载源取 DAYBOOK_SMOKE_RUNTIME_SOURCE（auto、mirror、official，默认 auto）；
// 2. 在临时数据目录启动小程序：<electron> lib/app --daybook-home=<临时目录> --user-data-dir=<临时目录>/electron --daybook-mode=smoke；
// 3. 等发现文件 run/companion.json，读口令 run/token，经 socket 以模拟 Host 身份 hello，协议版本一致；
// 4. 收到 smoke.report：数据库在版本 1、两个窗口已创建、两个界面渲染完成、托盘已创建（Linux 只记录）；
// 5. 错误口令被拒绝并断开（另查：不发 hello 的连接超时后被断开，design-spec 6、13）；
// 6. 同样参数的第二个进程 10 秒内退出，第一个还在；
// 7. app.quit { reason: 'restart' }：收到 bye，5 秒内以 0 退出，发现文件被删除；
// 8. Linux 上按需加 --no-sandbox 并记录。
// 运行：pnpm smoke（先构建）。lib/app/main.cjs 不存在时整组跳过。
// 改编自 dsh-promptx 的 tests/smoke/companion.smoke.ts（同一维护者，MIT）：那边经 stdio 和小程序通信，
// 这里按 daybook 的发现文件 + 本机 socket 协议（design-spec 5.4、6）重写。

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { format } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pidAlive } from '../../src/companion/process-utils.ts'
import { RuntimeManager, type RuntimeInstall, type RuntimeLogger, type RuntimeSource } from '../../src/companion/runtime.ts'
import {
  HELLO_TIMEOUT_MS,
  PROTOCOL_VERSION,
  RPC_ERROR,
  type AppToHostNotifications,
  type DiscoveryFile,
  type HelloParams,
  type SmokeReport,
} from '../../src/shared/protocol.ts'
import { RpcError } from '../../src/shared/rpc.ts'
import {
  companionEnv,
  connectHost,
  describeExit,
  isPipe,
  killProcess,
  needsNoSandbox,
  nextNotification,
  readDiscovery,
  spawnCompanion,
  waitForDiscovery,
  withOutput,
  within,
  type CompanionProcess,
  type HostConnection,
} from './companion-helpers.ts'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const appDir = join(repoRoot, 'lib', 'app')
const built = existsSync(join(appDir, 'main.cjs'))

/** 第一次启动 Electron 可能很慢（CI 冷启动、macOS 首次校验签名）。 */
const START_TIMEOUT_MS = 120_000
const REPORT_TIMEOUT_MS = 120_000
const TOKEN_WAIT_MS = 5_000
const SECOND_INSTANCE_EXIT_MS = 10_000
const QUIT_EXIT_MS = 5_000

if (!built) {
  console.warn('[smoke] skipped: lib/app/main.cjs is missing. Run `pnpm build` first (`pnpm smoke` builds before testing).')
}

const smokeLogger: RuntimeLogger = {
  debug: () => undefined,
  info: (message, ...args) => {
    console.log(`[smoke] runtime: ${format(message, ...args)}`)
  },
  warn: (message, ...args) => {
    console.warn(`[smoke] runtime: ${format(message, ...args)}`)
  },
  error: (message, ...args) => {
    console.error(`[smoke] runtime: ${format(message, ...args)}`)
  },
}

function envSetting(name: string): string | undefined {
  const value = process.env[name]
  return value === undefined || value.trim() === '' ? undefined : value
}

function runtimeSource(): RuntimeSource {
  const value = envSetting('DAYBOOK_SMOKE_RUNTIME_SOURCE') ?? 'auto'
  if (value === 'auto' || value === 'mirror' || value === 'official') return value
  throw new Error(`DAYBOOK_SMOKE_RUNTIME_SOURCE must be auto, mirror or official, got ${JSON.stringify(value)}`)
}

/** 用 Host 同一套 RuntimeManager 准备运行时：已经装好时直接返回，否则下载、校验、解压、核对清单、写 .ready。 */
async function obtainRuntime(): Promise<RuntimeInstall> {
  const source = runtimeSource()
  const root = envSetting('DAYBOOK_SMOKE_RUNTIME_DIR') ?? join(repoRoot, '.smoke-runtime')
  const manager = new RuntimeManager({ root, getSource: () => source, logger: smokeLogger })
  let lastPercent = -1
  const off = manager.onChange((status) => {
    if (status.state !== 'downloading' || status.received === undefined || status.total === undefined) return
    const percent = Math.floor((status.received / status.total) * 10) * 10
    if (percent === lastPercent) return
    lastPercent = percent
    console.log(`[smoke] downloading the Electron runtime from ${status.source ?? 'unknown'}: ${percent}%`)
  })
  try {
    const install = await manager.ensure()
    console.log(`[smoke] Electron ${manager.status().version} ready in ${install.dir}`)
    return install
  } finally {
    off()
    manager.dispose()
  }
}

function readJson(path: string, what: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  } catch (error) {
    throw new Error(`cannot read ${what} at ${path} (run pnpm build): ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function readToken(path: string, proc: CompanionProcess): Promise<string> {
  const deadline = Date.now() + TOKEN_WAIT_MS
  for (;;) {
    try {
      return (await readFile(path, 'utf8')).trim()
    } catch (error) {
      if (Date.now() > deadline) throw withOutput(`cannot read run/token: ${error instanceof Error ? error.message : String(error)}`, proc)
      await delay(100)
    }
  }
}

/** 同样长度、每一位都不同的口令：走到 timingSafeEqual 的比较，而不是在长度上就被拦下。 */
function flipToken(token: string): string {
  return token.replace(/[0-9a-f]/g, c => (c === '0' ? '1' : '0'))
}

interface Started {
  install: RuntimeInstall
  first: CompanionProcess
  discovery: DiscoveryFile
  token: string
}

interface Connected extends Started {
  host: HostConnection
  report: Promise<SmokeReport>
  bye: Promise<AppToHostNotifications['bye']>
}

describe.skipIf(!built)(built ? 'companion smoke' : 'companion smoke (skipped: lib/app/main.cjs is missing, run pnpm build)', () => {
  let install: RuntimeInstall | undefined
  let home = ''
  let args: string[] = []
  let env: NodeJS.ProcessEnv = {}
  let appVersion = ''
  let appBuild = ''
  let started: Started | undefined
  let connected: Connected | undefined
  const others: CompanionProcess[] = []
  const connections: HostConnection[] = []

  const discoveryPath = (): string => join(home, 'run', 'companion.json')

  function requireStarted(): Started {
    if (started === undefined) throw new Error('the companion did not start in an earlier step; see the first failure')
    return started
  }

  function requireConnected(): Connected {
    if (connected === undefined) throw new Error('the handshake failed in an earlier step; see the first failure')
    return connected
  }

  function helloParams(token: string): HelloParams {
    return { token, protocol: PROTOCOL_VERSION, hostVersion: appVersion, hostBuild: appBuild, profile: 'smoke', pid: process.pid, desktop: false }
  }

  beforeAll(async () => {
    const appPackage = readJson(join(appDir, 'package.json'), 'lib/app/package.json')
    appVersion = typeof appPackage.version === 'string' ? appPackage.version : ''
    // 用小程序自己的构建哈希当 hostBuild：Host 和小程序是同一个构建，小程序不会报「版本落后」（design-spec 5.8）。
    const build = readJson(join(appDir, 'build.json'), 'lib/app/build.json')
    appBuild = typeof build.hash === 'string' ? build.hash : ''
    install = await obtainRuntime()
    home = mkdtempSync(join(tmpdir(), 'daybook-smoke-'))
    args = [appDir, `--daybook-home=${home}`, `--user-data-dir=${join(home, 'electron')}`, '--daybook-mode=smoke']
    if (process.platform === 'linux') {
      const noSandbox = await needsNoSandbox(install.executable)
      console.log(`[smoke] linux: --no-sandbox ${noSandbox ? 'added (unprivileged user namespaces are not available)' : 'not needed'}`)
      if (noSandbox) args.push('--no-sandbox')
    }
    env = companionEnv(process.env, process.platform)
  }, 20 * 60_000)

  afterAll(async () => {
    for (const connection of connections) connection.close()
    await killProcess(started?.first)
    for (const proc of others) await killProcess(proc)
    // 小程序被强制结束时来不及删 socket。路径太长时 socket 放在 os.tmpdir()（design-spec 5.4），不在临时数据目录下，单独删。
    const endpoint = started?.discovery.endpoint
    if (endpoint !== undefined && !isPipe(endpoint) && /^daybook-.*\.sock$/.test(basename(endpoint))) rmSync(endpoint, { force: true })
    if (home !== '') {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch (error) {
        console.warn(`[smoke] cannot remove ${home}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }, 60_000)

  it('starts and publishes the discovery file and a private token', async () => {
    if (install === undefined) throw new Error('the Electron runtime is not available')
    const first = spawnCompanion(install.executable, args, env, 'first')
    if (first.pid === undefined) throw withOutput(`cannot start ${install.executable}: ${describeExit(await first.exited)}`, first)
    const discovery = await waitForDiscovery(discoveryPath(), first, START_TIMEOUT_MS)
    console.log(`[smoke] discovery: protocol ${discovery.protocol}, app ${discovery.appVersion}, ${isPipe(discovery.endpoint) ? 'named pipe' : 'unix socket'}`)
    expect(discovery.protocol).toBe(PROTOCOL_VERSION)
    expect(discovery.appVersion).toBe(appVersion)
    expect(discovery.endpoint).not.toBe('')
    expect(discovery.heartbeatAt).toBeGreaterThanOrEqual(discovery.startedAt)
    const tokenFile = join(home, 'run', 'token')
    const token = await readToken(tokenFile, first)
    expect(token, 'design-spec 5.4: the token is 32 random bytes in hex').toMatch(/^[0-9a-f]{64}$/)
    if (process.platform !== 'win32') {
      expect((await stat(tokenFile)).mode & 0o777, 'design-spec 5.4: run/token is written with mode 0600').toBe(0o600)
      expect((await stat(discovery.endpoint)).mode & 0o777, 'design-spec 5.4: the socket file is chmod 0600 after listen').toBe(0o600)
    }
    started = { install, first, discovery, token }
  }, START_TIMEOUT_MS + 30_000)

  it('accepts hello from a Host with the right token', async () => {
    const state = requireStarted()
    const host = await connectHost(state.discovery.endpoint)
    connections.push(host)
    // 先订阅再握手：smoke.report 可能紧跟在 hello 的回复后面发出。
    const report = nextNotification(host.peer, 'smoke.report')
    const bye = nextNotification(host.peer, 'bye')
    const hello = await host.peer.request('hello', helloParams(state.token))
    console.log(`[smoke] hello: protocol ${hello.protocol}, app ${hello.appVersion}`)
    expect(hello.protocol).toBe(PROTOCOL_VERSION)
    expect(hello.appVersion).toBe(appVersion)
    expect(hello.instanceId).toEqual(expect.any(String))
    expect(hello.instanceId).not.toBe('')
    expect(hello.hostId).toEqual(expect.any(String))
    expect(hello.hostId).not.toBe('')
    connected = { ...state, host, report, bye }
  }, 60_000)

  it('reports that the database, both windows and both renderers are ready', async () => {
    const state = requireConnected()
    const report = await within(state.report, REPORT_TIMEOUT_MS, 'waiting for smoke.report', state.first)
    console.log(`[smoke] report on ${process.platform}-${process.arch}: ${JSON.stringify(report)}`)
    expect(report.dbVersion, 'the database is open and migrated to version 1').toBe(1)
    expect(report.windows.main, 'the main window was created').toBe(true)
    expect(report.windows.capture, 'the capture window was created').toBe(true)
    expect(report.rendererReady.main, 'the main window renderer finished loading').toBe(true)
    expect(report.rendererReady.capture, 'the capture window renderer finished loading').toBe(true)
    // Linux CI 上可能没有托盘宿主（testing-plan 第 4 节：记录即可）。
    if (process.platform === 'linux') console.log(`[smoke] linux: tray ${report.tray ? 'created' : 'not created'}`)
    else expect(report.tray, 'the tray icon was created').toBe(true)
    console.log(`[smoke] capture window show to input focus: ${report.captureShowMs === null ? 'not measured' : `${report.captureShowMs} ms`}`)
  }, REPORT_TIMEOUT_MS + 30_000)

  it('rejects a wrong token and closes that connection, and drops a connection that never says hello', async () => {
    const state = requireConnected()
    const silent = await connectHost(state.discovery.endpoint)
    connections.push(silent)
    for (const wrong of [flipToken(state.token), 'wrong']) {
      const intruder = await connectHost(state.discovery.endpoint)
      connections.push(intruder)
      const error = await intruder.peer.request('hello', helloParams(wrong)).then(() => undefined, (e: unknown) => e)
      const kind = wrong.length === state.token.length ? 'same-length' : 'short'
      expect(error, `hello with a ${kind} wrong token must be rejected`).toBeInstanceOf(RpcError)
      expect((error as RpcError).rpcCode, `design-spec 6: a ${kind} wrong token gets an unauthenticated error before the close`)
        .toBe(RPC_ERROR.unauthenticated)
      await within(intruder.closed, 5_000, `closing the connection after a ${kind} wrong token`, state.first)
    }
    await within(silent.closed, HELLO_TIMEOUT_MS + 5_000, 'dropping a connection that never sends hello', state.first)
    // 已认证的连接不受影响。
    await state.host.peer.request('ping', {})
  }, 60_000)

  it('lets a second instance exit within 10 s while the first keeps running', async () => {
    const state = requireConnected()
    const second = spawnCompanion(state.install.executable, args, env, 'second')
    others.push(second)
    const exit = await within(second.exited, SECOND_INSTANCE_EXIT_MS, 'the second instance exiting (single instance lock)', second, state.first)
    console.log(`[smoke] second instance exited with ${describeExit(exit)}`)
    expect(exit.error).toBeUndefined()
    expect(state.first.running, 'the first instance is still running').toBe(true)
    expect(state.first.pid !== undefined && pidAlive(state.first.pid)).toBe(true)
    const read = await readDiscovery(discoveryPath())
    const pid = read !== null && 'discovery' in read ? read.discovery.pid : undefined
    expect(pid, 'the discovery file still names the first instance').toBe(state.first.pid)
    await state.host.peer.request('ping', {})
  }, 60_000)

  it('quits on app.quit with a bye, exits with code 0 within 5 s and removes the discovery file', async () => {
    const state = requireConnected()
    const quitAt = Date.now()
    try {
      await state.host.peer.request('app.quit', { reason: 'restart' })
    } catch (error) {
      throw withOutput(`app.quit was not answered (design-spec 6: reply first, then quit): ${String(error)}`, state.first)
    }
    const bye = await within(state.bye, QUIT_EXIT_MS, 'the bye notification after app.quit', state.first)
    expect(bye.reason).toBe('restart')
    const exit = await within(state.first.exited, Math.max(1, quitAt + QUIT_EXIT_MS - Date.now()), 'the companion exiting after app.quit', state.first)
    console.log(`[smoke] quit: ${describeExit(exit)} after ${Date.now() - quitAt} ms`)
    expect(exit.code).toBe(0)
    expect(existsSync(discoveryPath()), 'design-spec 5.4: the discovery file is removed on exit').toBe(false)
    if (!isPipe(state.discovery.endpoint)) {
      expect(existsSync(state.discovery.endpoint), 'design-spec 5.4: the socket file is removed on exit').toBe(false)
    }
    await within(state.host.closed, 1_000, 'the Host connection closing', state.first)
  }, 60_000)
})
