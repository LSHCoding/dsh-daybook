import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DiscoveryPublisher, generateToken, issueToken, parseDiscovery, readDiscovery, readToken, removeDiscoveryIf, TOKEN_BYTES,
  type CompanionDiscovery, type DiscoveryInfo,
} from '../../../src/app/main/discovery.ts'
import { PIPE_PREFIX } from '../../../src/app/main/endpoint.ts'
import type { InstanceLock } from '../../../src/app/main/instance.ts'
import { HEARTBEAT_INTERVAL_MS, PROTOCOL_VERSION } from '../../../src/shared/protocol.ts'
import { acquireTestLock, MemoryLogger, trapProcessErrors, useTempDir } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('discovery')

afterEach(() => {
  vi.useRealTimers()
})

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

function sample(overrides: Partial<CompanionDiscovery> = {}): Record<string, unknown> {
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
    mkdirSync(join(tempDir(), 'run'))
    const token = issueToken(acquireTestLock(tempDir()), file)
    expect(readFileSync(file, 'utf8')).toBe(token)
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readToken(file)).toBe(token)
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
    mkdirSync(join(home, 'run'))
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
    publisher.start()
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
    expect((JSON.parse(readFileSync(file, 'utf8')) as CompanionDiscovery).heartbeatAt).toBe(15_000)
    now = 25_000
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS)
    expect((JSON.parse(readFileSync(file, 'utf8')) as CompanionDiscovery).heartbeatAt).toBe(25_000)
    publisher.stop()
  })

  it('忙碌状态立即写出', () => {
    const { file, publisher } = setup()
    publisher.start()
    publisher.setBusy(true)
    expect((JSON.parse(readFileSync(file, 'utf8')) as CompanionDiscovery).busy).toBe(true)
    publisher.setBusy(false)
    expect(publisher.current().busy).toBe(false)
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

  it('写不进去时只记日志', () => {
    const home = tempDir()
    const lock = acquireTestLock(home)
    const logger = new MemoryLogger()
    const publisher = new DiscoveryPublisher({ lock, file: join(home, 'missing-dir', 'companion.json'), tokenFile: join(home, 'token'), info: info(home), logger })
    publisher.start()
    expect(logger.events('warn')).toContain('discovery.write-failed')
    publisher.stop()
  })
})
