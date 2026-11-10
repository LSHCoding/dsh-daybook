// 启动顺序（design-spec 5.4，审查 API I-1、加固 4）：缺少 --daybook-home 以退出码 2 退出、不写任何文件；先设 userData 再取锁；
// 拿到锁之后才交给主程序（口令、端点、发现文件都在那之后）；没拿到锁的实例判断第一个实例没卡死后以 0 退出。
// 退出的判定（关机与用户退出、bye 的原因）和 Dock 状态机见 companion.spec.ts、quit.spec.ts、dock.spec.ts。
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { TakeoverDeps } from '../../../src/app/main/instance.ts'
import { runStartup, type PrimaryStartup } from '../../../src/app/main/startup.ts'
import { FakeInstanceApp, MemoryLogger, trapProcessErrors, useTempDir, waitUntil } from './infra/helpers.ts'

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
})
