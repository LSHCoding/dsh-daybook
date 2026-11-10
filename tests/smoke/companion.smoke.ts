// 冒烟测试（testing-plan 第 4 节，三平台 CI 必须通过）：用构建好的 lib/app 和真实的 Electron 运行时，测试代码扮演 Host。
// 1. 用 RuntimeManager 把运行时准备到 DAYBOOK_SMOKE_RUNTIME_DIR（默认 <仓库>/.smoke-runtime，CI 缓存），
//    下载源取 DAYBOOK_SMOKE_RUNTIME_SOURCE（auto、mirror、official，默认 auto）；
// 2. 在临时数据目录启动小程序：<electron> lib/app --daybook-home=<临时目录> --daybook-mode=smoke。不传 --user-data-dir：
//    userData（单实例锁就在里面）由小程序按 --daybook-home 自己设成 <临时目录>/electron（design-spec 5.4、D6），启动后核对；
// 3. 等发现文件 run/companion.json，读口令 run/token，经 socket 以模拟 Host 身份完成双向认证：hello → 核对 appProof → auth，
//    口令本身不上通道（design-spec 6、审查 SEC-01）；协议版本一致；
// 4. 收到 smoke.report：数据库在版本 1、主进程 node:sqlite 自检通过（trigram 表 + MATCH）、两个窗口已创建、
//    两个界面渲染完成、托盘已创建（Linux 只记录）；
// 5. 用错误口令算的 hostProof 被拒绝并断开；第一条消息不是 hello、或 hello 之后不发 auth 就发 app.quit 的连接也被拒绝并断开，
//    小程序照常运行（另查：一直不完成认证的连接超时后被断开，design-spec 6、13）；
// 6. 第二个进程（参数里多 --daybook-launch=autostart、少 --daybook-mode）10 秒内以 0 退出，第一个还在（单实例按 --daybook-home 判定）；
// 7. app.quit { reason: 'restart' }：收到 bye，5 秒内以 0 退出，发现文件被删除；
// 8. Linux 上按需加 --no-sandbox 并记录。
// 运行：pnpm smoke（先构建）。lib/app/main.cjs 不存在时整组跳过。
// 改编自 dsh-promptx 的 tests/smoke/companion.smoke.ts（同一维护者，MIT）：那边经 stdio 和小程序通信，
// 这里按 daybook 的发现文件 + 本机 socket 协议（design-spec 5.4、6）重写。

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { format } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pidAlive } from '../../src/companion/process-utils.ts'
import { RuntimeManager, type RuntimeInstall, type RuntimeLogger } from '../../src/companion/runtime.ts'
import type { RuntimeSourceSetting } from '../../src/shared/panel.ts'
import {
  AUTH_TIMEOUT_MS,
  hostProofMessage,
  PROTOCOL_VERSION,
  RPC_ERROR,
  type AppToHostNotifications,
  type DiscoveryFile,
  type HelloParams,
  type SmokeReport,
} from '../../src/shared/protocol.ts'
import { RpcError } from '../../src/shared/rpc.ts'
import {
  authenticate,
  companionEnv,
  connectHost,
  describeExit,
  HEX_32_BYTES,
  isPipe,
  killProcess,
  needsNoSandbox,
  newNonce,
  nextNotification,
  proofHex,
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
/** 未认证的连接被拒绝后多久之内必须断开。 */
const REJECT_CLOSE_MS = 5_000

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

function runtimeSource(): RuntimeSourceSetting {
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

/** 同样格式、每一位都不同的口令：用它算出的 hostProof 格式完全合法，走到小程序的 timingSafeEqual 比较。 */
function flipToken(token: string): string {
  return token.replace(/[0-9a-f]/g, c => (c === '0' ? '1' : '0'))
}

/** 两个路径是否指向同一个目录（macOS 的临时目录经过 /var → /private/var 的符号链接，小程序写的可能是解析后的路径）。 */
function sameDir(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return a === b
  }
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
  /** Linux 上按需加的 --no-sandbox：两个进程都要带。 */
  let sandboxArgs: string[] = []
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

  /** Host 的 hello 参数（hostNonce 每次新生成）。hostBuild 用小程序自己的构建哈希：同一个构建，小程序不会报「版本落后」（design-spec 5.8）。 */
  function hostHello(): Omit<HelloParams, 'hostNonce'> {
    return {
      protocol: PROTOCOL_VERSION, hostVersion: appVersion, hostBuild: appBuild, profile: 'smoke', pid: process.pid, desktop: false, e2e: false,
    }
  }

  /**
   * app.quit { reason: 'restart' } 之后小程序可能按 design-spec 5.5 自己重启。重启出来的实例不是测试启动的，收尾时它还在
   * 就结束它，不然临时目录删掉以后它还留在菜单栏里。只认临时数据目录里的发现文件写着的、还活着的其他进程。
   */
  async function stopRelaunched(): Promise<void> {
    if (home === '') return
    const read = await readDiscovery(discoveryPath())
    if (read === null || !('discovery' in read)) return
    const { pid, dataDir } = read.discovery
    const ours = new Set([started?.first.pid, ...others.map(proc => proc.pid)])
    if (ours.has(pid) || !pidAlive(pid) || !sameDir(dataDir, home)) return
    console.warn(`[smoke] stopping companion pid ${pid}, which relaunched itself after app.quit`)
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      return
    }
    const deadline = Date.now() + 10_000
    while (pidAlive(pid) && Date.now() < deadline) await delay(100)
  }

  beforeAll(async () => {
    const appPackage = readJson(join(appDir, 'package.json'), 'lib/app/package.json')
    appVersion = typeof appPackage.version === 'string' ? appPackage.version : ''
    const build = readJson(join(appDir, 'build.json'), 'lib/app/build.json')
    appBuild = typeof build.hash === 'string' ? build.hash : ''
    install = await obtainRuntime()
    home = mkdtempSync(join(tmpdir(), 'daybook-smoke-'))
    if (process.platform === 'linux') {
      const noSandbox = await needsNoSandbox(install.executable)
      console.log(`[smoke] linux: --no-sandbox ${noSandbox ? 'added (unprivileged user namespaces are not available)' : 'not needed'}`)
      if (noSandbox) sandboxArgs = ['--no-sandbox']
    }
    env = companionEnv(process.env, process.platform)
  }, 20 * 60_000)

  afterAll(async () => {
    for (const connection of connections) connection.close()
    await killProcess(started?.first)
    for (const proc of others) await killProcess(proc)
    await stopRelaunched()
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

  it('starts with userData set from --daybook-home and publishes the discovery file and a private token', async () => {
    if (install === undefined) throw new Error('the Electron runtime is not available')
    const args = [appDir, `--daybook-home=${home}`, '--daybook-mode=smoke', ...sandboxArgs]
    const first = spawnCompanion(install.executable, args, env, 'first')
    if (first.pid === undefined) throw withOutput(`cannot start ${install.executable}: ${describeExit(await first.exited)}`, first)
    const discovery = await waitForDiscovery(discoveryPath(), first, START_TIMEOUT_MS)
    console.log(`[smoke] discovery: protocol ${discovery.protocol}, app ${discovery.appVersion}, ${isPipe(discovery.endpoint) ? 'named pipe' : 'unix socket'}`)
    expect(discovery.protocol).toBe(PROTOCOL_VERSION)
    expect(discovery.appVersion).toBe(appVersion)
    expect(discovery.endpoint).not.toBe('')
    expect(discovery.heartbeatAt).toBeGreaterThanOrEqual(discovery.startedAt)
    // 命令行里没有 --user-data-dir：单实例锁所在的 userData 只能是小程序按 --daybook-home 设的（design-spec 5.4 第 2 步、D6）。
    const userData = join(home, 'electron')
    expect(existsSync(userData), 'design-spec 5.4: the companion sets userData to <home>/electron before taking the single instance lock')
      .toBe(true)
    const tokenFile = join(home, 'run', 'token')
    const token = await readToken(tokenFile, first)
    expect(token, 'design-spec 5.4: the token is 32 random bytes in hex').toMatch(HEX_32_BYTES)
    if (process.platform !== 'win32') {
      expect((await stat(userData)).mode & 0o777, 'design-spec 5.1: directories under <dsh>/daybook are created with mode 0700').toBe(0o700)
      expect((await stat(tokenFile)).mode & 0o777, 'design-spec 5.4: run/token is written with mode 0600').toBe(0o600)
      expect((await stat(discovery.endpoint)).mode & 0o777, 'design-spec 5.4: the socket file is chmod 0600 after listen').toBe(0o600)
    }
    started = { install, first, discovery, token }
  }, START_TIMEOUT_MS + 30_000)

  it('completes the mutual HMAC handshake (hello, appProof check, auth) without sending the token', async () => {
    const state = requireStarted()
    const host = await connectHost(state.discovery.endpoint)
    connections.push(host)
    // 先订阅再握手：smoke.report 可能紧跟在 auth 的回复后面发出。
    const report = nextNotification(host.peer, 'smoke.report')
    const bye = nextNotification(host.peer, 'bye')
    // authenticate 核对 appProof：对不上就断开、不发 auth，并以错误结束（design-spec 6 第 3 步）。
    const { hello, auth } = await authenticate(host, state.token, hostHello())
    console.log(`[smoke] handshake: protocol ${hello.protocol}, app ${hello.appVersion}`)
    expect(hello.protocol).toBe(PROTOCOL_VERSION)
    expect(hello.appVersion).toBe(appVersion)
    expect(hello.instanceId).toEqual(expect.any(String))
    expect(hello.instanceId).not.toBe('')
    expect(hello.appNonce, 'design-spec 6: the nonce is 32 random bytes in hex').toMatch(HEX_32_BYTES)
    expect(auth.hostId).toEqual(expect.any(String))
    expect(auth.hostId).not.toBe('')
    connected = { ...state, host, report, bye }
  }, 60_000)

  it('reports that the database, node:sqlite, both windows and both renderers are ready', async () => {
    const state = requireConnected()
    const report = await within(state.report, REPORT_TIMEOUT_MS, 'waiting for smoke.report', state.first)
    console.log(`[smoke] report on ${process.platform}-${process.arch}: ${JSON.stringify(report)}`)
    expect(report.dbVersion, 'the database is open and migrated to version 1').toBe(1)
    expect(report.sqliteSelfCheck, 'node:sqlite in the main process created a trigram table and ran MATCH (review API G-18)').toBe(true)
    expect(report.windows.main, 'the main window was created').toBe(true)
    expect(report.windows.capture, 'the capture window was created').toBe(true)
    expect(report.rendererReady.main, 'the main window renderer called the bridge (it is running)').toBe(true)
    expect(report.rendererReady.capture, 'the capture window renderer called the bridge (it is running)').toBe(true)
    // Linux CI 上可能没有托盘宿主（testing-plan 第 4 节：记录即可）。
    if (process.platform === 'linux') console.log(`[smoke] linux: tray ${report.tray ? 'created' : 'not created'}`)
    else expect(report.tray, 'the tray icon was created').toBe(true)
    console.log(`[smoke] capture window show to input focus: ${report.captureShowMs === null ? 'not measured' : `${report.captureShowMs} ms`}`)
    // macOS、Windows 上小窗必须真的拿到输入焦点（N-01「按全局快捷键到可以输入」）；Linux 的 xvfb 没有窗口管理器，焦点不可靠，只记录。
    if (process.platform !== 'linux') {
      expect(report.captureShowMs, 'the capture window focused its input after being shown (testing-plan 6)').not.toBeNull()
    }
  }, REPORT_TIMEOUT_MS + 30_000)

  it('rejects a hostProof computed with a wrong token and closes that connection', async () => {
    const state = requireConnected()
    const attempts: Array<{ kind: string; hostProof: (hostNonce: string, appNonce: string) => string; codes: number[] }> = [
      // 格式完全合法、只是口令不对：走到小程序的 timingSafeEqual 比较。Host 据 -32011 判断「认证失败」（design-spec 5.5）。
      {
        kind: 'a wrong token',
        hostProof: (hostNonce, appNonce) => proofHex(flipToken(state.token), hostProofMessage(hostNonce, appNonce)),
        codes: [RPC_ERROR.unauthenticated],
      },
      // 长度、字符都不对：timingSafeEqual 遇到长度不同的输入会抛异常，小程序不能因此出错退出。
      { kind: 'a malformed proof', hostProof: () => 'wrong', codes: [RPC_ERROR.unauthenticated, RPC_ERROR.invalidParams] },
    ]
    for (const { kind, hostProof, codes } of attempts) {
      const intruder = await connectHost(state.discovery.endpoint)
      connections.push(intruder)
      const hostNonce = newNonce()
      const hello = await intruder.peer.request('hello', { ...hostHello(), hostNonce })
      const error = await intruder.peer.request('auth', { hostProof: hostProof(hostNonce, hello.appNonce) })
        .then(() => undefined, (e: unknown) => e)
      expect(error, `auth with ${kind} must be rejected`).toBeInstanceOf(RpcError)
      expect(codes, `design-spec 6: auth with ${kind} gets an error before the close`).toContain((error as RpcError).rpcCode)
      await within(intruder.closed, REJECT_CLOSE_MS, `closing the connection after auth with ${kind}`, state.first)
    }
    expect(state.first.running, 'the companion keeps running').toBe(true)
    // 已认证的连接不受影响。
    await state.host.peer.request('ping', {})
  }, 60_000)

  it('drops a connection that sends app.quit before authenticating, and does not quit', async () => {
    const state = requireConnected()
    // 两种都只能收到拒绝：第一条消息就不是 hello；hello 拿到 appNonce 之后不发 auth 直接发别的方法（design-spec 6 第 5 点：
    // 认证完成前只接受 hello、auth）。hello 本身不需要任何秘密，所以后一种同样要挡住。
    for (const afterHello of [false, true]) {
      const kind = afterHello ? 'app.quit after hello without auth' : 'app.quit as the first message'
      const rogue = await connectHost(state.discovery.endpoint)
      connections.push(rogue)
      if (afterHello) await rogue.peer.request('hello', { ...hostHello(), hostNonce: newNonce() })
      const error = await rogue.peer.request('app.quit', { reason: 'restart' }).then(() => undefined, (e: unknown) => e)
      expect(error, `${kind} must be rejected`).toBeInstanceOf(RpcError)
      // 有 id 的请求可能先收到 -32011 再断开，也可能直接断开（在途请求以通道关闭失败）。
      expect([RPC_ERROR.unauthenticated, RPC_ERROR.channelClosed], `${kind} is refused`).toContain((error as RpcError).rpcCode)
      await within(rogue.closed, REJECT_CLOSE_MS, `closing the connection after ${kind}`, state.first)
    }
    // 小程序没有照办：没有向已认证的 Host 发 bye，进程还在，那条连接照常可用。
    const quitting = await Promise.race([state.bye.then(() => true), delay(500, false)])
    expect(quitting, 'the companion must not start quitting on an unauthenticated app.quit').toBe(false)
    expect(state.first.running, 'the companion keeps running').toBe(true)
    await state.host.peer.request('ping', {})
  }, 60_000)

  it('drops a connection that never completes authentication', async () => {
    const state = requireConnected()
    const silent = await connectHost(state.discovery.endpoint)
    connections.push(silent)
    const openedAt = Date.now()
    await within(silent.closed, AUTH_TIMEOUT_MS + 5_000, 'dropping a connection that never authenticates', state.first)
    console.log(`[smoke] an idle unauthenticated connection was dropped after ${Date.now() - openedAt} ms`)
    await state.host.peer.request('ping', {})
  }, 60_000)

  it('lets a second instance started at login exit with code 0 within 10 s while the first keeps running', async () => {
    const state = requireConnected()
    // testing-plan 第 4 节第 6 步：比第一个进程多 --daybook-launch=autostart、少 --daybook-mode，和开机自启的命令行一样。
    // 两个进程都没有 --user-data-dir，同一把锁只能来自小程序按 --daybook-home 设的 userData（design-spec 5.4、D6）。
    const args = [appDir, `--daybook-home=${home}`, '--daybook-launch=autostart', ...sandboxArgs]
    const second = spawnCompanion(state.install.executable, args, env, 'second')
    others.push(second)
    const exit = await within(second.exited, SECOND_INSTANCE_EXIT_MS, 'the second instance exiting (single instance lock)', second, state.first)
    console.log(`[smoke] second instance exited with ${describeExit(exit)}`)
    if (exit.code !== 0) await second.drain()
    // 一启动就崩溃（非 0 退出）不算通过：design-spec 5.4 第 4 步，没拿到锁、第一个实例也没卡死时以 0 退出。
    expect(exit, withOutput(`the second instance must exit with code 0, got ${describeExit(exit)}`, second).message)
      .toEqual({ code: 0, signal: null })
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
    // restart 之后小程序可能自己重启（design-spec 5.5），新实例会写它自己的发现文件：这里只要求退出的那个删掉了自己的。
    const leftover = await readDiscovery(discoveryPath())
    const removed = leftover === null || ('discovery' in leftover && leftover.discovery.pid !== state.first.pid)
    expect(removed, 'design-spec 5.4: the discovery file of the exited instance is removed on exit').toBe(true)
    if (!isPipe(state.discovery.endpoint)) {
      expect(existsSync(state.discovery.endpoint), 'design-spec 5.4: the socket file is removed on exit').toBe(false)
    }
    await within(state.host.closed, 1_000, 'the Host connection closing', state.first)
  }, 60_000)
})
