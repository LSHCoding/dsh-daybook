// 启动顺序（design-spec 5.4，审查 API I-1、加固 4）：缺少 --daybook-home 以退出码 2 退出、不写任何文件；先设 userData 再取锁；
// 拿到锁之后才交给主程序（口令、端点、发现文件都在那之后）；没拿到锁的实例判断第一个实例没卡死后以 0 退出。
// 退出的判定（关机与用户退出、bye 的原因）和 Dock 状态机见 companion.spec.ts、quit.spec.ts、dock.spec.ts。
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { READY_RELAUNCH_ARG, type TakeoverDeps } from '../../../src/app/main/instance.ts'
import { runStartup, type PrimaryStartup } from '../../../src/app/main/startup.ts'
import type { DiscoveryFile } from '../../../src/shared/protocol.ts'
import { fakeDataDirLock, FakeInstanceApp, MemoryLogger, trapProcessErrors, useTempDir, waitUntil } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('lifecycle')

function takeover(logger: MemoryLogger): TakeoverDeps {
  return {
    readDiscovery: () => null,
    pidAlive: () => false,
    readCommandLine: () => Promise.resolve(null),
    kill: () => Promise.resolve(false),
    removeStaleDiscovery: () => {},
    now: () => 0,
    monotonic: () => 0,
    sleep: () => Promise.resolve(),
    logger,
  }
}

describe('runStartup', () => {
  it('缺少 --daybook-home：stderr 写原因、以退出码 2 退出，不建日志、不写任何文件', () => {
    const app = new FakeInstanceApp(true)
    const stderr: string[] = []
    let loggers = 0
    const kind = runStartup({
      argv: ['electron', 'lib/app', '--daybook-mode=smoke'],
      app,
      umask: () => 0o022,
      writeStderr: text => stderr.push(text),
      createLogger: () => {
        loggers++
        return new MemoryLogger()
      },
      takeoverDeps: (_paths, logger) => takeover(logger as MemoryLogger),
      startPrimary: () => {
        throw new Error('must not start')
      },
    })
    expect(kind).toBe('bad-args')
    expect(app.calls).toEqual(['exit:2'])
    expect(stderr.join('')).toContain('--daybook-home')
    expect(loggers).toBe(0)
    expect(readdirSync(tempDir())).toEqual([])
  })

  it('相对路径的 --daybook-home 同样以 2 退出', () => {
    const app = new FakeInstanceApp(true)
    expect(runStartup({
      argv: ['electron', 'lib/app', '--daybook-home=relative/dir'],
      app,
      umask: () => 0o022,
      writeStderr: () => {},
      createLogger: () => new MemoryLogger(),
      takeoverDeps: (_paths, logger) => takeover(logger as MemoryLogger),
      startPrimary: () => {},
    })).toBe('bad-args')
    expect(app.calls).toEqual(['exit:2'])
  })

  it('拿到锁：先设 userData 再取锁，意图经 additionalData 交出；之后才交给主程序（此时还没有口令文件）', () => {
    const home = join(tempDir(), 'daybook')
    const app = new FakeInstanceApp(true)
    let started: PrimaryStartup | null = null
    let callsAtStart: string[] = []
    const kind = runStartup({
      argv: ['electron', 'lib/app', `--daybook-home=${home}`, '--daybook-open=capture'],
      app,
      umask: () => 0o022,
      lockDataDir: fakeDataDirLock,
      createLogger: () => new MemoryLogger(),
      takeoverDeps: (_paths, logger) => takeover(logger as MemoryLogger),
      startPrimary: (startup) => {
        started = startup
        callsAtStart = [...app.calls]
      },
    })
    expect(kind).toBe('primary')
    expect(callsAtStart).toEqual([`setPath:userData:${join(home, 'electron')}`, 'requestSingleInstanceLock'])
    expect(app.lockData).toEqual({ version: 1, open: 'capture', launch: null })
    expect(started).not.toBeNull()
    expect(existsSync(join(home, 'run', 'token'))).toBe(false)
    expect(existsSync(join(home, 'run'))).toBe(true)
  })

  it('没拿到锁、第一个实例没卡死：不交给主程序，以 0 退出，不改写口令', async () => {
    const home = join(tempDir(), 'daybook')
    const app = new FakeInstanceApp(false)
    const logger = new MemoryLogger()
    const kind = runStartup({
      argv: ['electron', 'lib/app', `--daybook-home=${home}`, '--daybook-launch=autostart'],
      app,
      umask: () => 0o022,
      createLogger: () => logger,
      takeoverDeps: () => takeover(logger),
      startPrimary: () => {
        throw new Error('must not start')
      },
    })
    expect(kind).toBe('secondary')
    await waitUntil(() => app.calls.includes('exit:0'))
    expect(app.calls).not.toContain('relaunch')
    expect(existsSync(join(home, 'run', 'token'))).toBe(false)
    expect(logger.find('instance.secondary')?.fields).toEqual({ outcome: 'no-discovery' })
  })

  it('取锁之前发现持有者像是卡死了：先观察、核对、结束它，再 relaunch，不去取 Electron 的锁（审查 #6）', async () => {
    const home = join(tempDir(), 'daybook')
    const app = new FakeInstanceApp(true)
    const logger = new MemoryLogger()
    const killed: number[] = []
    const deps = staleHolder(logger, home, killed)
    const kind = runStartup({
      argv: ['electron', 'lib/app', `--daybook-home=${home}`, '--daybook-open=main'],
      app,
      umask: () => 0o022,
      lockDataDir: fakeDataDirLock,
      createLogger: () => logger,
      takeoverDeps: () => deps,
      startPrimary: () => {
        throw new Error('must not start')
      },
    })
    expect(kind).toBe('checking')
    await waitUntil(() => app.calls.includes('exit:0'))
    expect(killed).toEqual([4321])
    expect(app.calls).toEqual([`setPath:userData:${join(home, 'electron')}`, 'relaunch', 'exit:0'])
    expect(logger.find('instance.heartbeat-stale')).toBeDefined()
  })

  it('取锁之前观察到心跳恢复了：照常取锁，持有者收到意图', async () => {
    const home = join(tempDir(), 'daybook')
    const app = new FakeInstanceApp(false)
    const logger = new MemoryLogger()
    const killed: number[] = []
    const deps = staleHolder(logger, home, killed, { recovers: true })
    const kind = runStartup({
      argv: ['electron', 'lib/app', `--daybook-home=${home}`],
      app,
      umask: () => 0o022,
      lockDataDir: fakeDataDirLock,
      createLogger: () => logger,
      takeoverDeps: () => deps,
      startPrimary: () => {
        throw new Error('must not start')
      },
    })
    expect(kind).toBe('checking')
    await waitUntil(() => app.calls.includes('exit:0'))
    expect(killed).toEqual([])
    expect(app.calls).toEqual([`setPath:userData:${join(home, 'electron')}`, 'requestSingleInstanceLock', 'exit:0'])
  })

  it('拿到锁后 ready 迟迟不来：看门狗 relaunch 再退出（审查 #6）', async () => {
    const home = join(tempDir(), 'daybook')
    const app = new FakeInstanceApp(true, { ready: false })
    const logger = new MemoryLogger()
    let started = false
    expect(runStartup({
      argv: ['electron', 'lib/app', `--daybook-home=${home}`],
      app,
      umask: () => 0o022,
      lockDataDir: fakeDataDirLock,
      readyTimeoutMs: 20,
      createLogger: () => logger,
      takeoverDeps: (_paths, log) => takeover(log as MemoryLogger),
      startPrimary: () => {
        started = true
      },
    })).toBe('primary')
    expect(started).toBe(true)
    await waitUntil(() => app.calls.includes('exit:0'))
    expect(app.calls.slice(-2)).toEqual(['relaunch', 'exit:0'])
    expect(app.relaunchArgs).toEqual([['lib/app', `--daybook-home=${home}`, READY_RELAUNCH_ARG]])
    expect(logger.events('error')).toContain('instance.ready-timeout')
  })

  it('数据目录锁被别人拿着（几乎同时的两次启动）：不交给主程序，按第二个实例退出（审查 #40）', async () => {
    const home = join(tempDir(), 'daybook')
    const app = new FakeInstanceApp(true)
    const logger = new MemoryLogger()
    expect(runStartup({
      argv: ['electron', 'lib/app', `--daybook-home=${home}`],
      app,
      umask: () => 0o022,
      lockDataDir: () => ({ kind: 'busy' }),
      createLogger: () => logger,
      takeoverDeps: () => takeover(logger),
      startPrimary: () => {
        throw new Error('must not start')
      },
    })).toBe('secondary')
    await waitUntil(() => app.calls.includes('exit:0'))
    expect(logger.events('warn')).toContain('instance.data-lock-busy')
    expect(app.calls).not.toContain('relaunch')
  })
})

/** 发现文件里的持有者活着、心跳旧了 61 秒；recovers 为真时观察期间心跳刷新。参数核对按 home 原文通过。 */
function staleHolder(logger: MemoryLogger, home: string, killed: number[], options: { recovers?: boolean } = {}): TakeoverDeps {
  const wallStart = 2_000_000
  let mono = 0
  let reads = 0
  let gone = false
  const file = (heartbeatAt: number): DiscoveryFile => ({
    version: 1, pid: 4321, appVersion: '0.1.0', appBuild: 'b', protocol: 1, endpoint: `/x/s-${'a'.repeat(32)}.sock`,
    dataDir: home, appDir: `${home}/app/0.1.0-b`, runtimeDir: `${home}/runtime/44.10.2-darwin-arm64`,
    startedAt: 100, heartbeatAt, busy: false,
  })
  return {
    readDiscovery: () => {
      reads++
      return options.recovers === true && reads > 2 ? file(wallStart + mono) : file(wallStart - 61_000)
    },
    pidAlive: () => !gone,
    readCommandLine: () => Promise.resolve({ kind: 'argv', args: ['electron', 'boot', `--daybook-home=${home}`] }),
    kill: (pid) => {
      killed.push(pid)
      gone = true
      return Promise.resolve(true)
    },
    removeStaleDiscovery: () => {},
    now: () => wallStart + mono,
    monotonic: () => mono,
    sleep: (ms) => {
      mono += ms
      return Promise.resolve()
    },
    logger,
    selfPid: 1,
  }
}
