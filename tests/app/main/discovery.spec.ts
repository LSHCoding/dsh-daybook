import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DiscoveryPublisher, generateToken, issueToken, parseDiscovery, readDiscovery, readToken, removeDiscoveryIf, TOKEN_BYTES,
  type DiscoveryInfo,
} from '../../../src/app/main/discovery.ts'
import { createEndpoint, PIPE_PREFIX, removeEndpoint, type Endpoint } from '../../../src/app/main/endpoint.ts'
import { HostHub } from '../../../src/app/main/host-hub.ts'
import type { InstanceLock } from '../../../src/app/main/instance.ts'
import { companionPaths } from '../../../src/app/main/paths.ts'
import { NO_PICK } from '../../../src/shared/model-pick.ts'
import { HEARTBEAT_INTERVAL_MS, PROTOCOL_VERSION, type DiscoveryFile } from '../../../src/shared/protocol.ts'
import { acquireTestLock, MemoryLogger, trapProcessErrors, useTempDir } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('discovery')
const posixOnly = it.skipIf(process.platform === 'win32')

const endpoints: Endpoint[] = []
const shortDirs: string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const endpoint of endpoints.splice(0)) removeEndpoint(endpoint)
  for (const dir of shortDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 短的私有目录（$XDG_RUNTIME_DIR、mkdtemp 回退的 tmpdir）：macOS 的 $TMPDIR 很长，放不下 socket 路径。 */
function shortDir(): string {
  const dir = mkdtempSync(join('/tmp', 'dbk-'))
  chmodSync(dir, 0o700)
  shortDirs.push(dir)
  return dir
}

const HEX = 'c'.repeat(32)
/** 本平台上合法的端点（发现文件按读取方的规则校验，测试里不需要真的存在）。 */
const ENDPOINT = process.platform === 'win32' ? `${PIPE_PREFIX}daybook-${HEX}` : `/tmp/daybook-test/s-${HEX}.sock`

function info(home: string): DiscoveryInfo {
  return {
    pid: 4321,
    appVersion: '0.1.0',
    appBuild: 'abc123',
    endpoint: ENDPOINT,
    dataDir: home,
    appDir: join(home, 'app', '0.1.0-abc123abc123'),
    runtimeDir: join(home, 'runtime', '44.10.2-darwin-arm64'),
    startedAt: 1_000,
  }
}

function sample(overrides: Partial<DiscoveryFile> = {}): Record<string, unknown> {
  return {
    version: 1,
    pid: 4321,
    appVersion: '0.1.0',
    appBuild: 'abc',
    protocol: PROTOCOL_VERSION,
    endpoint: `/Users/x/.dsh/daybook/run/s-${HEX}.sock`,
    dataDir: '/Users/x/.dsh/daybook',
    appDir: '/Users/x/.dsh/daybook/app/0.1.0-1a2b3c4d5e6f',
    runtimeDir: '/Users/x/.dsh/daybook/runtime/44.10.2-darwin-arm64',
    startedAt: 1,
    heartbeatAt: 2,
    busy: false,
    ...overrides,
  }
}

describe('口令', () => {
  it('32 字节随机数的十六进制', () => {
    expect(TOKEN_BYTES).toBe(32)
    expect(generateToken()).toMatch(/^[0-9a-f]{64}$/)
    expect(generateToken()).not.toBe(generateToken())
    expect(() => generateToken(() => 'short')).toThrow()
  })

  it('只有拿到锁才能生成并写入，文件 0600', () => {
    const file = join(tempDir(), 'run', 'token')
    const token = issueToken(acquireTestLock(tempDir()), file)
    expect(readFileSync(file, 'utf8')).toBe(token)
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readToken(file)).toBe(token)
  })

  it('run/ 不在时（全新的数据目录、端点没建它）先建成 0700 再写', () => {
    const lock = acquireTestLock(tempDir())
    const runDir = join(tempDir(), 'fresh', 'run')
    expect(existsSync(runDir)).toBe(false)
    const token = issueToken(lock, join(runDir, 'token'))
    expect(readToken(join(runDir, 'token'))).toBe(token)
    if (process.platform !== 'win32') expect(statSync(runDir).mode & 0o777).toBe(0o700)
  })

  it('绕过构造函数伪造的锁拿不到口令', () => {
    const forged = Object.create(Object.getPrototypeOf(acquireTestLock(tempDir())) as object) as InstanceLock
    expect(() => issueToken(forged, join(tempDir(), 'token'))).toThrow()
    expect(existsSync(join(tempDir(), 'token'))).toBe(false)
  })

  it('读口令：去掉首尾空白，格式不对或文件不存在时为 null', () => {
    const file = join(tempDir(), 'token')
    writeFileSync(file, `${'a'.repeat(64)}\n`)
    expect(readToken(file)).toBe('a'.repeat(64))
    writeFileSync(file, 'not-a-token')
    expect(readToken(file)).toBeNull()
    expect(readToken(join(tempDir(), 'missing'))).toBeNull()
  })
})

describe('parseDiscovery', () => {
  it('接受合法内容；没有 busy 的旧文件按不忙处理；多出的字段忽略', () => {
    expect(parseDiscovery(sample(), 'darwin')).toEqual(sample())
    const { busy: _busy, ...withoutBusy } = sample()
    expect(parseDiscovery({ ...withoutBusy, extra: 1 }, 'darwin')).toEqual(sample({ busy: false }))
  })

  it('pid 必须是大于 1 的整数', () => {
    for (const pid of [0, 1, -5, 1.5, '42', 2 ** 31]) expect(parseDiscovery(sample({ pid } as never), 'darwin')).toBeNull()
    expect(parseDiscovery(sample({ pid: 2 }), 'darwin')).not.toBeNull()
  })

  it('端点必须是三种格式之一', () => {
    expect(parseDiscovery(sample({ endpoint: '/tmp/anything.sock' }), 'darwin')).toBeNull()
    expect(parseDiscovery(sample({ endpoint: 'relative.sock' }), 'linux')).toBeNull()
    expect(parseDiscovery(sample(), 'win32')).toBeNull()
  })

  it('其他字段不全或类型不对时拒绝', () => {
    expect(parseDiscovery(sample({ version: 2 } as never), 'darwin')).toBeNull()
    expect(parseDiscovery(sample({ heartbeatAt: Number.NaN }), 'darwin')).toBeNull()
    expect(parseDiscovery(sample({ dataDir: 'relative' }), 'darwin')).toBeNull()
    expect(parseDiscovery(sample({ appDir: 1 } as never), 'darwin')).toBeNull()
    expect(parseDiscovery(sample({ busy: 'yes' } as never), 'darwin')).toBeNull()
    expect(parseDiscovery(null, 'darwin')).toBeNull()
  })
})

describe('readDiscovery / removeDiscoveryIf', () => {
  it('区分不存在、不是 JSON、内容不合格', () => {
    const file = join(tempDir(), 'companion.json')
    expect(readDiscovery(file)).toEqual({ ok: false, reason: 'missing' })
    writeFileSync(file, '{')
    expect(readDiscovery(file)).toEqual({ ok: false, reason: 'invalid-json' })
    writeFileSync(file, JSON.stringify(sample({ pid: 1 })))
    expect(readDiscovery(file)).toEqual({ ok: false, reason: 'invalid' })
  })

  it('只删仍是那一份的发现文件', () => {
    const file = join(tempDir(), 'companion.json')
    writeFileSync(file, JSON.stringify(sample({ endpoint: ENDPOINT })))
    expect(removeDiscoveryIf(file, { pid: 4321, startedAt: 99 })).toBe(false)
    expect(existsSync(file)).toBe(true)
    expect(removeDiscoveryIf(file, { pid: 4321, startedAt: 1 })).toBe(true)
    expect(existsSync(file)).toBe(false)
  })
})

describe('DiscoveryPublisher', () => {
  function setup(now: () => number = () => 5_000) {
    const home = tempDir()
    const file = join(home, 'run', 'companion.json')
    const tokenFile = join(home, 'run', 'token')
    const lock = acquireTestLock(home)
    issueToken(lock, tokenFile)
    const logger = new MemoryLogger()
    const publisher = new DiscoveryPublisher({ lock, file, tokenFile, info: info(home), logger, now })
    return { home, file, tokenFile, publisher, logger }
  }

  it('写出 design-spec 5.4 的全部字段，0600', () => {
    const { home, file, publisher } = setup()
    expect(publisher.start()).toBe(true)
    expect(publisher.start()).toBe(false)
    const written = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    expect(written).toEqual({
      version: 1,
      pid: 4321,
      appVersion: '0.1.0',
      appBuild: 'abc123',
      protocol: PROTOCOL_VERSION,
      endpoint: ENDPOINT,
      dataDir: home,
      appDir: join(home, 'app', '0.1.0-abc123abc123'),
      runtimeDir: join(home, 'runtime', '44.10.2-darwin-arm64'),
      startedAt: 1_000,
      heartbeatAt: 5_000,
      busy: false,
    })
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readDiscovery(file)).toMatchObject({ ok: true })
    publisher.stop()
  })

  it('每 10 秒刷新心跳', () => {
    vi.useFakeTimers()
    let now = 5_000
    const { file, publisher } = setup(() => now)
    publisher.start()
    now = 15_000
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS)
    expect((JSON.parse(readFileSync(file, 'utf8')) as DiscoveryFile).heartbeatAt).toBe(15_000)
    now = 25_000
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS)
    expect((JSON.parse(readFileSync(file, 'utf8')) as DiscoveryFile).heartbeatAt).toBe(25_000)
    publisher.stop()
  })

  it('忙碌状态立即写出', () => {
    const { file, publisher } = setup()
    publisher.start()
    publisher.setBusy(true)
    expect((JSON.parse(readFileSync(file, 'utf8')) as DiscoveryFile).busy).toBe(true)
    publisher.setBusy(false)
    expect(publisher.current().busy).toBe(false)
    publisher.stop()
  })

  it('busy 跟着 app.state：接在 HostHub.onAppStateChange 上，长操作开始、结束时立即重写', () => {
    const { file, publisher } = setup()
    publisher.start()
    const hub = new HostHub({ app: { version: '0.1.0', build: 'b' }, preferred: { get: () => null, set: () => {} }, modelPick: () => NO_PICK, logger: new MemoryLogger() })
    hub.onAppStateChange((state) => {
      publisher.setBusy(state.busy)
    })
    hub.updateAppState({ busy: true })
    expect(readDiscovery(file)).toMatchObject({ ok: true, discovery: { busy: true } })
    hub.updateAppState({ busy: false })
    expect(readDiscovery(file)).toMatchObject({ ok: true, discovery: { busy: false } })
    publisher.stop()
  })

  it('run/ 在运行中被删掉：心跳时重新建成 0700 再写', () => {
    vi.useFakeTimers()
    const { home, file, publisher } = setup()
    publisher.start()
    rmSync(join(home, 'run'), { recursive: true, force: true })
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS)
    expect(readDiscovery(file)).toMatchObject({ ok: true })
    if (process.platform !== 'win32') expect(statSync(join(home, 'run')).mode & 0o777).toBe(0o700)
    publisher.stop()
  })

  it('退出时删除发现文件和口令文件', () => {
    const { file, tokenFile, publisher } = setup()
    publisher.start()
    publisher.stop()
    expect(existsSync(file)).toBe(false)
    expect(existsSync(tokenFile)).toBe(false)
    publisher.heartbeat()
    expect(existsSync(file)).toBe(false)
  })

  it('发现文件已经不是自己的那份时两样都不删', () => {
    const { file, tokenFile, publisher } = setup()
    publisher.start()
    writeFileSync(file, JSON.stringify(sample({ pid: 9999, endpoint: publisher.current().endpoint })))
    publisher.stop()
    expect(existsSync(file)).toBe(true)
    expect(existsSync(tokenFile)).toBe(true)
  })

  it('写不进去时 start() 报告失败并记日志（入口据此提示），不抛出', () => {
    const home = tempDir()
    const lock = acquireTestLock(home)
    const logger = new MemoryLogger()
    // run 的位置被一个普通文件占着：建不了目录，也写不进去。
    writeFileSync(join(home, 'blocked'), '')
    const publisher = new DiscoveryPublisher({ lock, file: join(home, 'blocked', 'companion.json'), tokenFile: join(home, 'token'), info: info(home), logger })
    expect(publisher.start()).toBe(false)
    expect(logger.events('warn')).toContain('discovery.write-failed')
    publisher.stop()
  })
})

describe('全新的数据目录：端点不在 run/ 里时口令和发现文件照样写得出来', () => {
  /** 拿到锁（beginStartup 会建 run/），再删掉 run/：模拟端点不建它、启动步骤也没建它的情况，确认口令和发现文件自己会建。 */
  function freshHome(home: string) {
    mkdirSync(home, { recursive: true })
    const lock = acquireTestLock(home)
    const paths = companionPaths(home)
    rmSync(paths.runDir, { recursive: true, force: true })
    return { home, lock, paths }
  }

  function publishAll(home: string, lock: InstanceLock, endpoint: Endpoint) {
    const paths = companionPaths(home)
    const token = issueToken(lock, paths.tokenFile)
    const publisher = new DiscoveryPublisher({
      lock,
      file: paths.discoveryFile,
      tokenFile: paths.tokenFile,
      info: { ...info(home), endpoint: endpoint.path },
      logger: new MemoryLogger(),
    })
    const started = publisher.start()
    return { token, publisher, started }
  }

  posixOnly('Linux：端点放在 $XDG_RUNTIME_DIR', () => {
    const { home, lock, paths } = freshHome(join(tempDir(), 'daybook'))
    const endpoint = createEndpoint({ platform: 'linux', runDir: paths.runDir, xdgRuntimeDir: shortDir() })
    endpoints.push(endpoint)
    expect(existsSync(paths.runDir)).toBe(false)
    const { token, publisher, started } = publishAll(home, lock, endpoint)
    expect(started).toBe(true)
    expect(statSync(paths.runDir).mode & 0o777).toBe(0o700)
    expect(readToken(paths.tokenFile)).toBe(token)
    expect(readDiscovery(paths.discoveryFile, 'linux')).toMatchObject({ ok: true, discovery: { endpoint: endpoint.path } })
    publisher.stop()
  })

  posixOnly('路径超长：端点放在 mkdtemp 的回退目录', () => {
    const { home, lock, paths } = freshHome(join(tempDir(), 'd'.repeat(80), 'daybook'))
    const endpoint = createEndpoint({ runDir: paths.runDir, tmpdir: shortDir() })
    endpoints.push(endpoint)
    expect(endpoint.tempDir).not.toBeNull()
    expect(existsSync(paths.runDir)).toBe(false)
    const { token, publisher, started } = publishAll(home, lock, endpoint)
    expect(started).toBe(true)
    expect(statSync(paths.runDir).mode & 0o777).toBe(0o700)
    expect(readToken(paths.tokenFile)).toBe(token)
    expect(readDiscovery(paths.discoveryFile)).toMatchObject({ ok: true, discovery: { endpoint: endpoint.path } })
    publisher.stop()
  })
})
