// 启动命令、环境变量白名单、分离启动与启动锁（design-spec 5.4、5.5、15、D16）。
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { DirLock } from '../../src/companion/dir-lock.ts'
import {
  buildLaunchPlan, companionArgs, companionEnv, createLaunchLock, homeArgument, LAUNCH_LOCK_TIMINGS, needsNoSandbox, spawnDetached,
  type LaunchPlan,
} from '../../src/companion/launch.ts'
import { daybookPaths, type DaybookPaths } from '../../src/paths.ts'
import { DaybookError } from '../../src/shared/errors.ts'

const DEAD_PID = 2147483646

let root: string
let paths: DaybookPaths

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'daybook-launch-'))
  paths = daybookPaths(join(root, 'dsh'))
  await mkdir(paths.run, { recursive: true })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('launch command', () => {
  it('starts the boot directory with the home and the launch source', () => {
    expect(companionArgs({ bootDir: paths.boot, home: paths.home, launch: 'host' }))
      .toEqual([paths.boot, `--daybook-home=${paths.home}`, '--daybook-launch=host'])
    expect(companionArgs({ bootDir: paths.boot, home: paths.home, launch: 'host', open: 'main', mode: 'e2e', noSandbox: true }))
      .toEqual([paths.boot, `--daybook-home=${paths.home}`, '--daybook-launch=host', '--daybook-open=main', '--daybook-mode=e2e', '--no-sandbox'])
    expect(homeArgument('/a b/daybook')).toBe('--daybook-home=/a b/daybook')
  })

  it('builds the plan with the allowlisted environment and the home directory as cwd', async () => {
    const env = { PATH: '/bin', HOME: '/home/x', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--require /evil.js', SECRET_TOKEN: 's' }
    const plan = await buildLaunchPlan({ executable: '/rt/electron', paths, open: 'capture', env, platform: 'darwin' })
    expect(plan).toEqual({
      executable: '/rt/electron',
      args: [paths.boot, `--daybook-home=${paths.home}`, '--daybook-launch=host', '--daybook-open=capture'],
      env: { PATH: '/bin', HOME: '/home/x' },
      cwd: homedir(),
    })
    const linux = await buildLaunchPlan({ executable: '/rt/electron', paths, env, platform: 'linux', noSandbox: async () => true })
    expect(linux.args.at(-1)).toBe('--no-sandbox')
    const noSandboxed = await buildLaunchPlan({ executable: '/rt/electron', paths, env, platform: 'linux', noSandbox: async () => false })
    expect(noSandboxed.args).not.toContain('--no-sandbox')
  })
})

describe('companionEnv', () => {
  const source = {
    PATH: '/usr/bin', HOME: '/home/u', USER: 'u', LOGNAME: 'u', TMPDIR: '/tmp/u', LANG: 'zh_CN.UTF-8', LANGUAGE: 'zh_CN', LC_ALL: 'zh_CN.UTF-8',
    LC_CTYPE: 'UTF-8', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XAUTHORITY: '/x', XDG_RUNTIME_DIR: '/run/user/1000', XDG_SESSION_TYPE: 'x11',
    XDG_CURRENT_DESKTOP: 'GNOME', XDG_DATA_DIRS: '/usr/share', XDG_CONFIG_DIRS: '/etc/xdg', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/bus',
    GTK_IM_MODULE: 'fcitx', QT_IM_MODULE: 'fcitx', XMODIFIERS: '@im=fcitx', SDL_IM_MODULE: 'fcitx',
    ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--inspect', ELECTRON_ENABLE_LOGGING: '1', DSH_DAYBOOK_E2E: '1', HTTPS_PROXY: 'http://p',
    DEEPSEEK_API_KEY: 'sk-secret',
  }

  it('passes the Linux session, D-Bus and input method variables', () => {
    const env = companionEnv(source, 'linux')
    for (const key of ['GTK_IM_MODULE', 'QT_IM_MODULE', 'XMODIFIERS', 'SDL_IM_MODULE', 'XDG_DATA_DIRS', 'XDG_CONFIG_DIRS', 'DISPLAY', 'DBUS_SESSION_BUS_ADDRESS']) {
      expect(env[key], key).toBe(source[key as keyof typeof source])
    }
  })

  it.each(['linux', 'darwin', 'win32'])('never passes ELECTRON_RUN_AS_NODE, NODE_OPTIONS or anything outside the allowlist on %s', (platform) => {
    const env = companionEnv(source, platform)
    for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_ENABLE_LOGGING', 'DSH_DAYBOOK_E2E', 'HTTPS_PROXY', 'DEEPSEEK_API_KEY']) {
      expect(env[key], key).toBeUndefined()
    }
  })

  it('passes only the POSIX basics on macOS (the input method is the system\'s there)', () => {
    expect(companionEnv(source, 'darwin')).toEqual({
      PATH: '/usr/bin', HOME: '/home/u', USER: 'u', LOGNAME: 'u', TMPDIR: '/tmp/u', LANG: 'zh_CN.UTF-8', LANGUAGE: 'zh_CN', LC_ALL: 'zh_CN.UTF-8',
      LC_CTYPE: 'UTF-8',
    })
  })

  it('finds Windows variables regardless of case', () => {
    const env = companionEnv({ Path: 'C:\\Windows', SYSTEMROOT: 'C:\\Windows', USERPROFILE: 'C:\\Users\\u', ELECTRON_RUN_AS_NODE: '1' }, 'win32')
    expect(env).toEqual({ PATH: 'C:\\Windows', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\u' })
  })
})

describe('needsNoSandbox', () => {
  const missing = async (): Promise<never> => {
    throw Object.assign(new Error('missing'), { code: 'ENOENT' })
  }

  it('keeps the sandbox when chrome-sandbox is setuid root', async () => {
    expect(await needsNoSandbox('/rt/electron', { stat: async () => ({ uid: 0, mode: 0o104755 }), readFile: missing, probeUserns: async () => false }))
      .toBe(false)
  })

  it('turns the sandbox off when unprivileged user namespaces are disabled', async () => {
    const stat = async (): Promise<{ uid: number; mode: number }> => ({ uid: 1000, mode: 0o755 })
    expect(await needsNoSandbox('/rt/electron', { stat, readFile: async p => (p.endsWith('unprivileged_userns_clone') ? '0\n' : '') })).toBe(true)
    expect(await needsNoSandbox('/rt/electron', {
      stat, readFile: async p => (p.endsWith('apparmor_restrict_unprivileged_userns') ? '1\n' : ''), probeUserns: async () => true,
    })).toBe(true)
    expect(await needsNoSandbox('/rt/electron', { stat, readFile: missing, probeUserns: async () => false })).toBe(true)
    expect(await needsNoSandbox('/rt/electron', { stat, readFile: missing, probeUserns: async () => true })).toBe(false)
    expect(await needsNoSandbox('/rt/electron', { stat, readFile: missing, probeUserns: async () => undefined })).toBe(false)
  })
})

// ───────────────────────────── 分离启动 ─────────────────────────────

class FakeChild extends EventEmitter {
  pid: number | undefined = 4321
  unrefCalls = 0
  unref(): void {
    this.unrefCalls += 1
  }
}

describe('spawnDetached', () => {
  const plan: LaunchPlan = { executable: '/rt/electron', args: ['/boot', '--daybook-home=/h'], env: { PATH: '/bin' }, cwd: '/home/u' }

  it('spawns detached, without a shell, ignores stdio and unrefs the child', () => {
    const calls: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = []
    const child = new FakeChild()
    const app = spawnDetached(plan, (command, args, options) => {
      calls.push({ command, args, options })
      return child as unknown as ChildProcess
    })
    expect(calls).toEqual([{
      command: '/rt/electron',
      args: ['/boot', '--daybook-home=/h'],
      options: { cwd: '/home/u', env: { PATH: '/bin' }, detached: true, stdio: 'ignore', windowsHide: true, shell: false },
    }])
    expect(child.unrefCalls).toBe(1)
    expect(child.listenerCount('error')).toBeGreaterThan(0)
    expect(app.pid).toBe(4321)
    const exits: unknown[] = []
    app.onExit((exit) => {
      exits.push(exit)
    })
    child.emit('exit', 0, null)
    expect(exits).toEqual([{ code: 0, signal: null }])
    // 已经退出之后再订阅：立即拿到结果。
    app.onExit((exit) => {
      exits.push(exit)
    })
    expect(exits).toHaveLength(2)
  })

  it('reports a child that never started through onExit instead of throwing', () => {
    const child = new FakeChild()
    child.pid = undefined
    const app = spawnDetached(plan, () => child as unknown as ChildProcess)
    const exits: unknown[] = []
    app.onExit((exit) => {
      exits.push(exit)
    })
    child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))
    expect(exits).toEqual([{ code: null, signal: null, error: 'ENOENT' }])
  })

  it('turns a synchronous spawn failure into daybook/companion/spawn-failed', () => {
    const error = (() => {
      try {
        spawnDetached(plan, () => {
          throw Object.assign(new Error('bad'), { code: 'EINVAL' })
        })
        return null
      } catch (e) {
        return e
      }
    })()
    expect(error).toBeInstanceOf(DaybookError)
    expect((error as DaybookError).code).toBe('daybook/companion/spawn-failed')
  })

  it('really starts a detached process and sees it exit', async () => {
    const app = spawnDetached({ executable: process.execPath, args: ['-e', 'process.exit(3)'], env: {}, cwd: homedir() })
    const exit = await new Promise<unknown>((resolve) => {
      app.onExit(resolve)
    })
    expect(exit).toEqual({ code: 3, signal: null })
  })

  it('survives a missing executable', async () => {
    const app = spawnDetached({ executable: join(root, 'no-such-electron'), args: [], env: {}, cwd: homedir() })
    const exit = await new Promise<{ error?: string }>((resolve) => {
      app.onExit(resolve)
    })
    expect(exit.error).toBe('ENOENT')
  })
})

// ───────────────────────────── 启动锁 ─────────────────────────────

describe('launch lock', () => {
  it('uses run/launch.lock/ with the holder pid inside, 30 s staleness and 10 s refresh', async () => {
    expect(LAUNCH_LOCK_TIMINGS).toMatchObject({ staleMs: 30_000, refreshMs: 10_000 })
    const lock = createLaunchLock(paths, { pid: 1234 })
    expect(lock.path).toBe(join(paths.run, 'launch.lock'))
    const held = await lock.tryAcquire()
    expect(held).not.toBeNull()
    expect(await readFile(join(paths.launchLock, 'pid'), 'utf8')).toBe('1234\n')
    if (process.platform !== 'win32') expect((await stat(paths.launchLock)).mode & 0o777).toBe(0o700)
    await held?.release()
    expect(existsSync(paths.launchLock)).toBe(false)
  })

  it('blocks a second Host while the holder is alive and refreshing', async () => {
    const first = await createLaunchLock(paths, { pid: process.pid }).tryAcquire()
    expect(first).not.toBeNull()
    expect(await createLaunchLock(paths, { pid: 999_999 }).tryAcquire()).toBeNull()
    await first?.release()
    expect(await createLaunchLock(paths, { pid: 999_999 }).tryAcquire()).not.toBeNull()
  })

  it('takes over a lock whose holder pid is gone', async () => {
    await mkdir(paths.launchLock)
    await writeFile(join(paths.launchLock, 'pid'), `${DEAD_PID}\n`)
    const held = await createLaunchLock(paths, { pid: 777 }).tryAcquire()
    expect(held).not.toBeNull()
    expect(await readFile(join(paths.launchLock, 'pid'), 'utf8')).toBe('777\n')
    await held?.release()
  })

  it('takes over a lock that was not refreshed for 30 s even though the pid is alive (pid reuse)', async () => {
    await mkdir(paths.launchLock)
    await writeFile(join(paths.launchLock, 'pid'), `${process.pid}\n`)
    const old = new Date(Date.now() - 31_000)
    await utimes(paths.launchLock, old, old)
    expect(await createLaunchLock(paths, { pid: 778 }).tryAcquire()).not.toBeNull()
  })

  it('does not take over a fresh lock of a live holder', async () => {
    await mkdir(paths.launchLock)
    await writeFile(join(paths.launchLock, 'pid'), `${process.pid}\n`)
    expect(await createLaunchLock(paths, { pid: 779 }).tryAcquire()).toBeNull()
  })

  it('lets exactly one of two concurrent takers win a stale lock', async () => {
    for (let round = 0; round < 25; round++) {
      await rm(paths.launchLock, { recursive: true, force: true })
      await mkdir(paths.launchLock)
      await writeFile(join(paths.launchLock, 'pid'), `${DEAD_PID}\n`)
      const takers = [1001, 1002, 1003].map(pid => createLaunchLock(paths, { pid }))
      const results = await Promise.all(takers.map(lock => lock.tryAcquire()))
      const winners = results.filter(result => result !== null)
      expect(winners.length, `round ${round}`).toBe(1)
      const pid = (await readFile(join(paths.launchLock, 'pid'), 'utf8')).trim()
      expect(['1001', '1002', '1003']).toContain(pid)
      for (const winner of winners) await winner?.release()
    }
  })

  it('waits until the lock is free, or stops waiting when onWait says so', async () => {
    const first = await createLaunchLock(paths, { pid: process.pid, pollMs: 10 }).tryAcquire()
    // 等待方和持有方都用本进程的 pid：假的 pid 不在运行，锁会被当成持有者已不在而接管。
    const waiting = createLaunchLock(paths, { pid: process.pid, pollMs: 10 }).acquire(new AbortController().signal)
    setTimeout(() => {
      first?.release().catch(() => undefined)
    }, 50)
    expect(await waiting).not.toBeNull()
    let polls = 0
    const gaveUp = await createLaunchLock(paths, { pid: 2003, pollMs: 10 }).acquire(new AbortController().signal, async () => {
      polls += 1
      return polls >= 2
    })
    expect(gaveUp).toBeNull()
    const controller = new AbortController()
    const aborted = createLaunchLock(paths, { pid: 2004, pollMs: 10 }).acquire(controller.signal)
    controller.abort(new Error('stop waiting'))
    await expect(aborted).rejects.toThrow()
  })

  it('notices when another process took the lock over', async () => {
    const lock = new DirLock({ dir: paths.launchLock, staleMs: 30_000, refreshMs: 20, pollMs: 10, label: 'launch', pid: 3001 })
    const held = await lock.tryAcquire()
    expect(held).not.toBeNull()
    await rm(paths.launchLock, { recursive: true, force: true })
    await mkdir(paths.launchLock)
    await writeFile(join(paths.launchLock, 'pid'), '3002\n')
    // 持有者每 20 ms 刷新一次：负载高时刷新可能在上面删目录、重建的间隙里先发现被接管，signal 已经 abort，
    // 这时再挂 abort 监听永远等不到（之前偶发 20 秒超时的原因），所以先看 aborted。
    if (held?.lost.aborted !== true) {
      await new Promise<void>((resolve) => {
        held?.lost.addEventListener('abort', () => {
          resolve()
        }, { once: true })
      })
    }
    expect(held?.lost.aborted).toBe(true)
    // 被接管之后释放不能删掉别人的锁。
    await held?.release()
    expect(await readFile(join(paths.launchLock, 'pid'), 'utf8')).toBe('3002\n')
  })

  it('refreshes the lock directory while held and releases it synchronously', async () => {
    const lock = new DirLock({ dir: paths.launchLock, staleMs: 30_000, refreshMs: 20, pollMs: 10, label: 'launch', pid: 3003 })
    const held = await lock.tryAcquire()
    const old = new Date(Date.now() - 20_000)
    await utimes(paths.launchLock, old, old)
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(Date.now() - (await stat(paths.launchLock)).mtimeMs).toBeLessThan(10_000)
    held?.releaseSync()
    expect(existsSync(paths.launchLock)).toBe(false)
  })
})
