import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { issueToken } from '../../../src/app/main/discovery.ts'
import type { RunResult } from '../../../src/app/main/infra/process.ts'
import {
  armReadyWatchdog, beginStartup, checkStuckInstance, commandLineHasArg, holderLooksStale, InstanceLock, killProcess, lockDataDir,
  parseProcCmdline, parseSecondInstanceIntent, parseWindowsCommandLine, READY_RELAUNCH_ARG, readProcessCommandLine,
  resolveSecondInstance, TAKEOVER_TIMINGS, takeOverBeforeLock,
  type CommandLine, type DataDirLock, type DataDirLockResult, type TakeoverDeps,
} from '../../../src/app/main/instance.ts'
import type { DiscoveryFile } from '../../../src/shared/protocol.ts'
import { fakeDataDirLock, FakeInstanceApp, MemoryLogger, trapProcessErrors, useTempDir, waitUntil } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('instance')

/** 这个文件里用真实数据目录锁的测试拿到的句柄，测试结束时放掉（连接不关时 Windows 上删不掉临时目录）。 */
const heldDataLocks: DataDirLock[] = []
afterEach(() => {
  for (const lock of heldDataLocks.splice(0)) lock.release()
})

function track(result: DataDirLockResult): DataDirLockResult {
  if (result.kind === 'held') heldDataLocks.push(result.lock)
  return result
}

function realDataLock(paths: { instanceLockFile: string }): DataDirLockResult {
  return track(lockDataDir(paths.instanceLockFile))
}

const BS = String.fromCharCode(92)
const HOME = '/Users/x/.dsh/daybook'
const HOME_ARG = `--daybook-home=${HOME}`

describe('beginStartup：启动顺序（design-spec 5.4）', () => {
  it('umask 077 → 解析参数 → 设 userData → 取锁；拿到锁才返回 InstanceLock', () => {
    const home = join(tempDir(), 'daybook')
    const app = new FakeInstanceApp(true)
    const umask: number[] = []
    const result = beginStartup({
      argv: ['electron', 'boot', `--daybook-home=${home}`, '--daybook-open=capture', '--daybook-launch=launcher'],
      app,
      umask: (mask) => {
        umask.push(mask)
        app.calls.push('umask')
        return 0o022
      },
      lockDataDir: realDataLock,
    })
    expect(umask).toEqual([0o077])
    expect(app.calls).toEqual(['umask', `setPath:userData:${join(home, 'electron')}`, 'requestSingleInstanceLock'])
    expect(app.lockData).toEqual({ version: 1, open: 'capture', launch: 'launcher' })
    expect(result.kind).toBe('primary')
    if (result.kind !== 'primary') return
    expect(result.lock).toBeInstanceOf(InstanceLock)
    expect(() => {
      result.lock.assertHeld()
    }).not.toThrow()
    expect(result.paths.userDataDir).toBe(join(home, 'electron'))
    expect(result.home).toEqual({ created: true, tightened: false, error: null })
    expect(result.lock.dataLocked).toBe(true)
    expect(result.dataLockError).toBeNull()
    expect(existsSync(result.paths.instanceLockFile)).toBe(true)
  })

  it('两个进程几乎同时启动、都从 Electron 拿到了锁：数据目录锁只给一个，另一个按第二个实例处理（审查 #40）', () => {
    const home = join(tempDir(), 'daybook')
    const argv = [`--daybook-home=${home}`]
    const first = beginStartup({ argv, app: new FakeInstanceApp(true), umask: () => 0o022, lockDataDir: realDataLock })
    expect(first.kind).toBe('primary')
    const second = beginStartup({ argv, app: new FakeInstanceApp(true), umask: () => 0o022, lockDataDir: realDataLock })
    expect(second).toMatchObject({ kind: 'secondary', reason: 'data-lock' })
    expect('lock' in second).toBe(false)
  })

  it('数据目录锁取不到又不是被别人拿着（例如出错）：照常拿到 InstanceLock，原因写在结果里', () => {
    const home = join(tempDir(), 'daybook')
    const result = beginStartup({
      argv: [`--daybook-home=${home}`], app: new FakeInstanceApp(true), umask: () => 0o022,
      lockDataDir: () => ({ kind: 'error', code: 'EACCES' }),
    })
    if (result.kind !== 'primary') throw new Error('expected primary')
    expect(result.dataLockError).toBe('EACCES')
    expect(result.lock.dataLocked).toBe(false)
    expect(() => {
      result.lock.assertHeld()
    }).not.toThrow()
  })

  it('拿到锁之后建好 0700 的 run/（端点不一定建它，口令和发现文件要写在里面）；没拿到锁时不建', () => {
    const home = join(tempDir(), 'daybook')
    const second = beginStartup({ argv: [`--daybook-home=${home}`], app: new FakeInstanceApp(false), umask: () => 0o022 })
    expect(second).toMatchObject({ kind: 'secondary', reason: 'electron-lock' })
    expect(existsSync(join(home, 'run'))).toBe(false)
    const result = beginStartup({ argv: [`--daybook-home=${home}`], app: new FakeInstanceApp(true), umask: () => 0o022, lockDataDir: fakeDataDirLock })
    if (result.kind !== 'primary') throw new Error('expected primary')
    expect(existsSync(result.paths.runDir)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(result.paths.runDir).mode & 0o777).toBe(0o700)
    expect(result.home.error).toBeNull()
  })

  it.skipIf(process.platform === 'win32')('已存在但过宽的 run/ 也收紧到 0700', () => {
    const home = join(tempDir(), 'daybook')
    mkdirSync(join(home, 'run'), { recursive: true })
    chmodSync(home, 0o700)
    chmodSync(join(home, 'run'), 0o755)
    const result = beginStartup({ argv: [`--daybook-home=${home}`], app: new FakeInstanceApp(true), umask: () => 0o022, lockDataDir: fakeDataDirLock })
    expect(result.kind === 'primary' && result.home).toEqual({ created: false, tightened: false, error: null })
    expect(statSync(join(home, 'run')).mode & 0o777).toBe(0o700)
  })

  it('拿到锁之后才能写口令（第二个实例没有锁，不会改写口令）', () => {
    const home = join(tempDir(), 'daybook')
    const app = new FakeInstanceApp(true)
    const result = beginStartup({ argv: [`--daybook-home=${home}`], app, umask: () => 0o022, lockDataDir: fakeDataDirLock })
    if (result.kind !== 'primary') throw new Error('expected primary')
    app.calls.push('issueToken')
    issueToken(result.lock, result.paths.tokenFile)
    expect(app.calls.indexOf('requestSingleInstanceLock')).toBeLessThan(app.calls.indexOf('issueToken'))

    const second = beginStartup({ argv: [`--daybook-home=${home}`], app: new FakeInstanceApp(false), umask: () => 0o022 })
    expect(second.kind).toBe('secondary')
    expect('lock' in second).toBe(false)
  })

  it('缺少 --daybook-home：stderr 写原因、退出码 2，不设 userData、不取锁', () => {
    const app = new FakeInstanceApp(true)
    const stderr: string[] = []
    const result = beginStartup({ argv: ['electron', 'boot'], app, umask: () => 0o022, writeStderr: text => stderr.push(text) })
    expect(result).toEqual({ kind: 'bad-args', problem: 'missing-home' })
    expect(app.calls).toEqual(['exit:2'])
    expect(stderr.join('')).toContain('--daybook-home')
  })

  it.skipIf(process.platform === 'win32')('拿到锁后把已存在但过宽的 <home> 收紧到 0700', () => {
    const home = join(tempDir(), 'wide')
    mkdirSync(home)
    chmodSync(home, 0o755)
    const result = beginStartup({ argv: [`--daybook-home=${home}`], app: new FakeInstanceApp(true), umask: () => 0o022, lockDataDir: fakeDataDirLock })
    expect(result.kind === 'primary' && result.home).toEqual({ created: false, tightened: true, error: null })
    expect(statSync(home).mode & 0o777).toBe(0o700)
  })

  it('<home> 收紧失败（例如同名的是文件）时照常拿到锁，原因写在结果里', () => {
    const home = join(tempDir(), 'not-a-dir')
    writeFileSync(home, '')
    const result = beginStartup({ argv: [`--daybook-home=${home}`], app: new FakeInstanceApp(true), umask: () => 0o022, lockDataDir: fakeDataDirLock })
    expect(result.kind).toBe('primary')
    expect(result.kind === 'primary' && result.home).toEqual({ created: false, tightened: false, error: 'ENOTDIR' })
  })
})

describe('parseSecondInstanceIntent', () => {
  it('优先用 additionalData', () => {
    expect(parseSecondInstanceIntent(['--daybook-open=main'], { version: 1, open: 'capture', launch: 'autostart' }))
      .toEqual({ open: 'capture', launch: 'autostart' })
  })

  it('additionalData 认不出时从 argv 兜底（argv 可能被重排）', () => {
    expect(parseSecondInstanceIntent(['--original-process-start-time=1', '--daybook-open=main', 'boot', '--daybook-launch=launcher'], null))
      .toEqual({ open: 'main', launch: 'launcher' })
    expect(parseSecondInstanceIntent(['--daybook-open=evil'], { version: 2 })).toEqual({ open: null, launch: null })
  })

  it('additionalData 里的坏值按 null 处理', () => {
    expect(parseSecondInstanceIntent([], { version: 1, open: 'x', launch: 3 })).toEqual({ open: null, launch: null })
  })
})

// ───────────────────────────── 卡死接管 ─────────────────────────────

function discovery(overrides: Partial<DiscoveryFile> = {}): DiscoveryFile {
  return {
    version: 1,
    pid: 777,
    appVersion: '0.1.0',
    appBuild: 'b',
    protocol: 1,
    endpoint: `/x/s-${'a'.repeat(32)}.sock`,
    dataDir: HOME,
    appDir: `${HOME}/app/0.1.0-b`,
    runtimeDir: `${HOME}/runtime/44.10.2-darwin-arm64`,
    startedAt: 100,
    heartbeatAt: 1_000_000,
    busy: false,
    ...overrides,
  }
}

interface Scenario {
  /** 每次读发现文件依次返回的值（最后一个重复）。 */
  reads: Array<DiscoveryFile | null>
  alive?: (call: number) => boolean
  commandLine?: CommandLine | null
  killOk?: boolean
  /** 结束之后进程还要「活」几次检查。 */
  aliveAfterKill?: number
  now?: number
}

function harness(scenario: Scenario) {
  let wall = scenario.now ?? 1_000_000 + 61_000
  let mono = 0
  let reads = 0
  let aliveCalls = 0
  let killed = false
  let aliveAfterKill = scenario.aliveAfterKill ?? 0
  const log = new MemoryLogger()
  const record = { kills: [] as number[], removed: [] as DiscoveryFile[], sleeps: [] as number[], commandLineReads: 0 }
  const deps: TakeoverDeps = {
    readDiscovery: () => {
      const value = scenario.reads[Math.min(reads, scenario.reads.length - 1)] ?? null
      reads++
      return value
    },
    pidAlive: () => {
      aliveCalls++
      if (killed) {
        if (aliveAfterKill <= 0) return false
        aliveAfterKill--
        return true
      }
      return scenario.alive?.(aliveCalls) ?? true
    },
    readCommandLine: () => {
      record.commandLineReads++
      return Promise.resolve(scenario.commandLine === undefined ? { kind: 'argv', args: ['electron', 'boot', HOME_ARG] } : scenario.commandLine)
    },
    kill: (pid) => {
      record.kills.push(pid)
      killed = scenario.killOk ?? true
      return Promise.resolve(scenario.killOk ?? true)
    },
    removeStaleDiscovery: (d) => {
      record.removed.push(d)
    },
    now: () => wall,
    monotonic: () => mono,
    sleep: (ms) => {
      record.sleeps.push(ms)
      mono += ms
      // 墙上时钟故意跳得很快（模拟用户改系统时间），等待时长只看单调时钟。
      wall += ms * 1_000
      return Promise.resolve()
    },
    logger: log,
  }
  return { deps, record, log, monotonic: () => mono }
}

describe('checkStuckInstance：卡死接管（D25）', () => {
  it('没有发现文件时不判断', async () => {
    const { deps, record } = harness({ reads: [null] })
    await expect(checkStuckInstance(HOME_ARG, deps)).resolves.toBe('no-discovery')
    expect(record.kills).toEqual([])
  })

  it('发现文件里的 pid 已不在：锁在一个刚启动的实例手里，直接退出', async () => {
    const { deps } = harness({ reads: [discovery()], alive: () => false })
    await expect(checkStuckInstance(HOME_ARG, deps)).resolves.toBe('holder-gone')
  })

  it('心跳在 60 秒内：没卡死', async () => {
    const { deps, record } = harness({ reads: [discovery({ heartbeatAt: 1_000_000 })], now: 1_000_000 + 60_000 })
    await expect(checkStuckInstance(HOME_ARG, deps)).resolves.toBe('alive')
    expect(record.sleeps).toEqual([])
  })

  it('报告 busy 时不判定卡死，心跳旧了多久都一样（审查 SEC-18）', async () => {
    const { deps, record } = harness({ reads: [discovery({ busy: true, heartbeatAt: 0 })], now: 10 * 3_600_000 })
    await expect(checkStuckInstance(HOME_ARG, deps)).resolves.toBe('busy')
    expect(record.kills).toEqual([])
    expect(record.sleeps).toEqual([])
    expect(record.commandLineReads).toBe(0)
  })

  it('Linux 上 Electron 改写过的进程标题（开关在前、引导目录在后）：参数核对通过，结束它', async () => {
    const home = '/home/u/.dsh/daybook'
    const homeArg = `--daybook-home=${home}`
    const title = `/home/u/.dsh/daybook/runtime/44.10.2-linux-x64/electron ${homeArg} --daybook-launch=host ${home}/app/boot`
    const nul = String.fromCharCode(0)
    const commandLine = parseProcCmdline(Buffer.from(`${title}${nul.repeat(40)}`))
    const { deps, record } = harness({ reads: [discovery({ dataDir: home })], commandLine })
    await expect(checkStuckInstance(homeArg, deps)).resolves.toBe('killed')
    expect(record.kills).toEqual([777])
    // --daybook-home 是最后一个开关时，后面紧跟的就是引导目录。
    const lastSwitch = parseProcCmdline(Buffer.from(`/rt/electron --daybook-launch=autostart ${homeArg} ${home}/app/boot${nul}`))
    const second = harness({ reads: [discovery({ dataDir: home })], commandLine: lastSwitch })
    await expect(checkStuckInstance(homeArg, second.deps)).resolves.toBe('killed')
  })

  it('心跳过期、按单调时钟再等 45 秒仍没刷新、参数核对通过：结束并等它退出', async () => {
    const stale = discovery()
    const { deps, record, monotonic } = harness({ reads: [stale], aliveAfterKill: 2 })
    await expect(checkStuckInstance(HOME_ARG, deps)).resolves.toBe('killed')
    expect(record.kills).toEqual([777])
    const waited = record.sleeps.slice(0, Math.ceil(TAKEOVER_TIMINGS.confirmMs / TAKEOVER_TIMINGS.pollMs)).reduce((a, b) => a + b, 0)
    expect(waited).toBe(TAKEOVER_TIMINGS.confirmMs)
    expect(monotonic()).toBeGreaterThanOrEqual(TAKEOVER_TIMINGS.confirmMs)
  })

  it('观察期间心跳刷新了：没卡死', async () => {
    const stale = discovery()
    const { deps, record } = harness({ reads: [stale, stale, discovery({ heartbeatAt: stale.heartbeatAt + 10_000 })] })
    await expect(checkStuckInstance(HOME_ARG, deps)).resolves.toBe('alive')
    expect(record.kills).toEqual([])
    expect(record.commandLineReads).toBe(0)
  })

  it('观察期间换成了新实例的发现文件：没卡死', async () => {
    const { deps, record } = harness({ reads: [discovery(), discovery({ pid: 888, startedAt: 200 })] })
    await expect(checkStuckInstance(HOME_ARG, deps)).resolves.toBe('alive')
    expect(record.kills).toEqual([])
  })

  it('观察期间开始忙碌：不接管', async () => {
    const { deps, record } = harness({ reads: [discovery(), discovery({ busy: true })] })
    await expect(checkStuckInstance(HOME_ARG, deps)).resolves.toBe('busy')
    expect(record.kills).toEqual([])
  })

  it('观察期间它自己退出了：交给调用方 relaunch', async () => {
    const { deps, record } = harness({ reads: [discovery()], alive: call => call === 1 })
    await expect(checkStuckInstance(HOME_ARG, deps)).resolves.toBe('exited')
    expect(record.kills).toEqual([])
  })

  it('pid 被无关进程复用（参数里没有完全相等的 --daybook-home）：不结束，只删残留的发现文件', async () => {
    const stale = discovery()
    const { deps, record } = harness({
      reads: [stale],
      commandLine: { kind: 'argv', args: ['/usr/bin/vim', `${HOME_ARG}/other`, `x${HOME_ARG}`] },
    })
    await expect(checkStuckInstance(HOME_ARG, deps)).resolves.toBe('pid-reused')
    expect(record.kills).toEqual([])
    expect(record.removed).toEqual([stale])
  })

  it('读不到对方的参数时不结束任何进程', async () => {
    const { deps, record } = harness({ reads: [discovery()], commandLine: null })
    await expect(checkStuckInstance(HOME_ARG, deps)).resolves.toBe('unverified')
    expect(record.kills).toEqual([])
    expect(record.removed).toEqual([])
  })

  it('结束命令失败或进程迟迟不退出：kill-failed', async () => {
    const failed = harness({ reads: [discovery()], killOk: false })
    await expect(checkStuckInstance(HOME_ARG, failed.deps)).resolves.toBe('kill-failed')
    const stubborn = harness({ reads: [discovery()], aliveAfterKill: 10_000 })
    await expect(checkStuckInstance(HOME_ARG, { ...stubborn.deps, timings: { exitWaitMs: 1_000, exitPollMs: 100 } })).resolves.toBe('kill-failed')
  })
})

describe('resolveSecondInstance', () => {
  it('结束了卡死的实例后 relaunch 再 exit(0)', async () => {
    const app = new FakeInstanceApp(false)
    const { deps } = harness({ reads: [discovery()] })
    await expect(resolveSecondInstance(app, HOME_ARG, deps)).resolves.toBe('killed')
    expect(app.calls).toEqual(['relaunch', 'exit:0'])
  })

  it('第一个实例正常：只 exit(0)（它已经收到意图）', async () => {
    const app = new FakeInstanceApp(false)
    const { deps } = harness({ reads: [discovery()], now: 1_000_000 })
    await expect(resolveSecondInstance(app, HOME_ARG, deps)).resolves.toBe('alive')
    expect(app.calls).toEqual(['exit:0'])
  })

  it('判断过程出错时按没法核对处理，不 relaunch', async () => {
    const app = new FakeInstanceApp(false)
    const { deps, log } = harness({ reads: [discovery()] })
    const broken: TakeoverDeps = {
      ...deps,
      readCommandLine: () => Promise.reject(new Error('ps exploded')),
    }
    await expect(resolveSecondInstance(app, HOME_ARG, broken)).resolves.toBe('unverified')
    expect(app.calls).toEqual(['exit:0'])
    expect(log.events('warn')).toContain('instance.takeover-failed')
  })
})

describe('commandLineHasArg', () => {
  it('逐个参数时要求完全相等，不按子串', () => {
    expect(commandLineHasArg({ kind: 'argv', args: ['e', 'boot', HOME_ARG] }, HOME_ARG)).toBe(true)
    expect(commandLineHasArg({ kind: 'argv', args: ['e', `${HOME_ARG}2`] }, HOME_ARG)).toBe(false)
    expect(commandLineHasArg({ kind: 'argv', args: ['e', `--x ${HOME_ARG}`] }, HOME_ARG)).toBe(false)
    expect(commandLineHasArg({ kind: 'argv', args: [] }, '')).toBe(false)
  })

  it('Linux 上改写过的标题：开关之后紧跟引导目录也算参数边界；别的数据目录（多出空格后缀）不算', () => {
    const home = '/home/a b/.dsh/daybook'
    const expected = `--daybook-home=${home}`
    const boot = [`${home}/app/boot`]
    const ok = (text: string): boolean => commandLineHasArg({ kind: 'joined', text }, expected, boot)
    expect(ok(`/rt/electron ${expected} ${home}/app/boot`)).toBe(true)
    expect(ok(`/rt/electron ${expected} ${home}/app/boot --enable-logging`)).toBe(true)
    expect(ok(`/rt/electron ${expected} ${home}/app/boot2`)).toBe(false)
    expect(ok(`/rt/electron ${expected} /elsewhere/app/boot`)).toBe(false)
    // 数据目录 "/home/a b/.dsh/daybook x" 的实例不能被当成 "/home/a b/.dsh/daybook" 的。
    expect(ok(`/rt/electron ${expected} x --daybook-launch=host ${home} x/app/boot`)).toBe(false)
    expect(commandLineHasArg({ kind: 'joined', text: `/rt/electron ${expected} ${home}/app/boot` }, expected)).toBe(false)
  })

  it('macOS 的 ps 输出（空格连接）：整段出现、前面是行首或空格、后面是行尾或下一个 - 开头的参数', () => {
    const home = '/Users/a b/.dsh/daybook'
    const expected = `--daybook-home=${home}`
    const ok = (text: string): boolean => commandLineHasArg({ kind: 'joined', text }, expected)
    expect(ok(`/Applications/Electron.app/Contents/MacOS/Electron ${home}/app/boot ${expected} --daybook-launch=host`)).toBe(true)
    expect(ok(`/E ${home}/app/boot ${expected}`)).toBe(true)
    expect(ok(`/E boot ${expected}/other --daybook-launch=host`)).toBe(false)
    expect(ok(`/E boot ${expected} x --daybook-launch=host`)).toBe(false)
    expect(ok(`/E boot x${expected}`)).toBe(false)
    expect(ok('/usr/bin/vim notes.txt')).toBe(false)
  })
})

describe('parseWindowsCommandLine（CommandLineToArgvW 规则）', () => {
  it('程序名只认引号；之后按反斜杠与引号的规则拆分', () => {
    const line = `"C:${BS}Program Files${BS}Electron${BS}electron.exe" "C:${BS}Users${BS}x y${BS}.dsh${BS}daybook${BS}app${BS}boot" `
      + `"--daybook-home=C:${BS}Users${BS}x y${BS}.dsh${BS}daybook" --daybook-launch=autostart`
    expect(parseWindowsCommandLine(line)).toEqual([
      `C:${BS}Program Files${BS}Electron${BS}electron.exe`,
      `C:${BS}Users${BS}x y${BS}.dsh${BS}daybook${BS}app${BS}boot`,
      `--daybook-home=C:${BS}Users${BS}x y${BS}.dsh${BS}daybook`,
      '--daybook-launch=autostart',
    ])
  })

  it('反斜杠后跟引号、引号里的连续引号、结尾的反斜杠', () => {
    expect(parseWindowsCommandLine(`p a${BS}${BS}"b c" d${BS}"e "f""g"`)).toEqual(['p', `a${BS}b c`, 'd"e', 'f"g'])
    expect(parseWindowsCommandLine(`p "dir${BS}${BS}" next`)).toEqual(['p', `dir${BS}`, 'next'])
    expect(parseWindowsCommandLine(`p a${BS}b${BS}${BS}c`)).toEqual(['p', `a${BS}b${BS}${BS}c`])
    expect(parseWindowsCommandLine('   ')).toEqual([])
    expect(parseWindowsCommandLine('prog')).toEqual(['prog'])
  })
})

describe('readProcessCommandLine / killProcess', () => {
  function runner(result: RunResult) {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const run = (file: string, args: readonly string[]): Promise<RunResult> => {
      calls.push({ file, args })
      return Promise.resolve(result)
    }
    return { calls, run }
  }

  it('macOS 用 /bin/ps -o command=，不经 shell', async () => {
    const { calls, run } = runner({ code: 0, stdout: `/E boot ${HOME_ARG}\n`, error: null })
    const result = await readProcessCommandLine(4242, { platform: 'darwin', run, env: {}, readFile: () => null })
    expect(result).toEqual({ kind: 'joined', text: `/E boot ${HOME_ARG}` })
    expect(calls).toEqual([{ file: '/bin/ps', args: ['-ww', '-o', 'command=', '-p', '4242'] }])
  })

  it('Linux 读 /proc/<pid>/cmdline（NUL 分隔，逐个参数精确）', async () => {
    const { calls, run } = runner({ code: 1, stdout: '', error: 'x' })
    const nul = String.fromCharCode(0)
    const result = await readProcessCommandLine(4242, {
      platform: 'linux',
      run,
      env: {},
      readFile: path => (path === '/proc/4242/cmdline' ? Buffer.from(`electron${nul}boot${nul}${HOME_ARG}${nul}`) : null),
    })
    expect(result).toEqual({ kind: 'argv', args: ['electron', 'boot', HOME_ARG] })
    expect(calls).toEqual([])
  })

  it('Linux：被 setproctitle 改写过的 /proc（Chromium 的形式：一个带空格的字段、后面补满 NUL）按空格连接的一行处理', async () => {
    const nul = String.fromCharCode(0)
    const title = `/rt/electron ${HOME_ARG} --daybook-launch=host ${HOME}/app/boot`
    const { calls, run } = runner({ code: 1, stdout: '', error: 'x' })
    const result = await readProcessCommandLine(4242, {
      platform: 'linux',
      run,
      env: {},
      readFile: () => Buffer.from(`${title}${nul.repeat(64)}`),
    })
    expect(result).toEqual({ kind: 'joined', text: title })
    expect(result !== null && commandLineHasArg(result, HOME_ARG)).toBe(true)
    expect(calls).toEqual([])
    // 改写后比原来长、内核读到第一个 NUL 为止时没有结尾的 NUL，也一样。
    expect(parseProcCmdline(Buffer.from(title))).toEqual({ kind: 'joined', text: title })
    // 只有一个不带空格的字段、或者参数本身带空格但不止一个字段时，仍按逐个参数处理。
    expect(parseProcCmdline(Buffer.from(`/usr/bin/sleep${nul}`))).toEqual({ kind: 'argv', args: ['/usr/bin/sleep'] })
    expect(parseProcCmdline(Buffer.from(`sh${nul}-c${nul}echo a b${nul}`))).toEqual({ kind: 'argv', args: ['sh', '-c', 'echo a b'] })
    expect(parseProcCmdline(Buffer.from(nul.repeat(8)))).toBeNull()
  })

  it('Linux：/proc 读不到或是空的（僵尸进程）时退回 ps', async () => {
    const { calls, run } = runner({ code: 0, stdout: `/E ${HOME_ARG}\n`, error: null })
    const result = await readProcessCommandLine(4242, { platform: 'linux', run, env: {}, readFile: () => Buffer.alloc(0) })
    expect(result).toEqual({ kind: 'joined', text: `/E ${HOME_ARG}` })
    expect(calls).toEqual([{ file: '/bin/ps', args: ['-ww', '-o', 'command=', '-p', '4242'] }])
  })

  it('Windows 用 PowerShell 的 Get-CimInstance，再按 CommandLineToArgvW 拆开', async () => {
    const { calls, run } = runner({ code: 0, stdout: `"C:${BS}E${BS}electron.exe" "--daybook-home=C:${BS}a b"\r\n`, error: null })
    const result = await readProcessCommandLine(4242, { platform: 'win32', run, env: { SystemRoot: `C:${BS}Windows` }, readFile: () => null })
    expect(result).toEqual({ kind: 'argv', args: [`C:${BS}E${BS}electron.exe`, `--daybook-home=C:${BS}a b`] })
    expect(calls[0]?.file).toBe(`C:${BS}Windows${BS}System32${BS}WindowsPowerShell${BS}v1.0${BS}powershell.exe`)
    expect(calls[0]?.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command'])
    expect(calls[0]?.args[3]).toContain("Get-CimInstance Win32_Process -Filter 'ProcessId=4242'")
  })

  it('命令失败、输出为空、pid 不合法时为 null', async () => {
    expect(await readProcessCommandLine(4242, { platform: 'darwin', ...runner({ code: 1, stdout: '', error: 'no such process' }), env: {}, readFile: () => null }))
      .toBeNull()
    expect(await readProcessCommandLine(4242, { platform: 'darwin', ...runner({ code: 0, stdout: '\n', error: null }), env: {}, readFile: () => null }))
      .toBeNull()
    const { calls, run } = runner({ code: 0, stdout: 'x', error: null })
    expect(await readProcessCommandLine(1, { platform: 'darwin', run, env: {}, readFile: () => null })).toBeNull()
    expect(await readProcessCommandLine(Number.NaN, { platform: 'darwin', run, env: {}, readFile: () => null })).toBeNull()
    expect(calls).toEqual([])
  })

  it('Windows 结束进程用 taskkill /F /PID；pid 不合法时什么都不做', async () => {
    const { calls, run } = runner({ code: 0, stdout: '', error: null })
    await expect(killProcess(4242, { platform: 'win32', run, env: { SystemRoot: `C:${BS}Windows` } })).resolves.toBe(true)
    expect(calls).toEqual([{ file: `C:${BS}Windows${BS}System32${BS}taskkill.exe`, args: ['/F', '/PID', '4242'] }])
    await expect(killProcess(0, { platform: 'darwin', run, env: {} })).resolves.toBe(false)
    await expect(killProcess(1, { platform: 'win32', run, env: {} })).resolves.toBe(false)
    expect(calls).toHaveLength(1)
  })
})

// ───────────────────────────── 数据目录锁 ─────────────────────────────

/**
 * 在另一个 Node 进程里取同一把数据目录锁（用真实的 lockDataDir），拿到后在 stdout 写 held 并一直挂着。
 * 定时器里引用着结果：没人引用时句柄会被回收、连接随之关闭，锁就放了。
 */
function holdInChild(file: string) {
  const url = pathToFileURL(join(import.meta.dirname, '../../../src/app/main/instance.ts')).href
  const script = `const { lockDataDir } = await import(${JSON.stringify(url)}); `
    + `const r = lockDataDir(${JSON.stringify(file)}); process.stdout.write(r.kind + '\\n'); setInterval(() => { void r }, 1000)`
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'ignore'] })
  child.on('error', () => undefined)
  let out = ''
  child.stdout.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8')
  })
  const exited = new Promise<void>((resolve) => {
    child.on('exit', () => {
      resolve()
    })
  })
  return { child, exited, output: () => out }
}

describe('lockDataDir：小程序自己的数据目录锁（审查 #40）', () => {
  it('同一时间只有一个持有者；放掉之后别人才能拿到', () => {
    const file = join(tempDir(), 'instance.lock')
    const first = track(lockDataDir(file))
    expect(first.kind).toBe('held')
    expect(lockDataDir(file)).toEqual({ kind: 'busy' })
    if (first.kind === 'held') first.lock.release()
    heldDataLocks.length = 0
    expect(track(lockDataDir(file)).kind).toBe('held')
  })

  it('别的进程拿着时是 busy；那个进程被 SIGKILL 之后锁由系统放掉，不用清理就能拿到', async () => {
    const file = join(tempDir(), 'instance.lock')
    const holder = holdInChild(file)
    try {
      await waitUntil(() => holder.output().includes('\n'), 15_000)
      expect(holder.output().trim()).toBe('held')
      expect(lockDataDir(file)).toEqual({ kind: 'busy' })
    } finally {
      holder.child.kill('SIGKILL')
      await holder.exited
    }
    expect(track(lockDataDir(file)).kind).toBe('held')
  }, 20_000)

  it('两个进程在同一毫秒取锁：每一轮恰好一个拿到，不会两边都 busy（审查 #40 返工）', async () => {
    // 坑：两个连接几乎同时取锁时，各自读库头拿到 SHARED，再 BEGIN EXCLUSIVE 都因对方的 SHARED 报 SQLITE_BUSY。
    // 不重试的话两边都按第二个实例退出，一个实例都起不来。两个子进程忙等到同一毫秒再取锁，把起点对齐到 1 ms 以内。
    const url = pathToFileURL(join(import.meta.dirname, '../../../src/app/main/instance.ts')).href
    const runRound = (file: string, at: number) => new Promise<string>((resolve) => {
      const script = `const { lockDataDir } = await import(${JSON.stringify(url)}); while (Date.now() < ${at}) {} `
        + `const r = lockDataDir(${JSON.stringify(file)}); process.stdout.write(r.kind); setTimeout(() => { void r }, 1500)`
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'ignore'] })
      let out = ''
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8')
      })
      child.on('error', () => {
        resolve('spawn-error')
      })
      child.on('exit', () => {
        resolve(out.trim())
      })
    })
    const results: string[][] = []
    for (let batch = 0; batch < 4; batch++) {
      const at = Date.now() + 1500
      const rounds = Array.from({ length: 5 }, (_, i) => {
        const file = join(tempDir(), `race-${batch}-${i}.lock`)
        return Promise.all([runRound(file, at), runRound(file, at)])
      })
      results.push(...(await Promise.all(rounds)).map(pair => [...pair].sort()))
    }
    expect(results).toEqual(Array.from({ length: results.length }, () => ['busy', 'held']))
  }, 60_000)

  it('锁文件写坏了（不是 SQLite 文件）：删掉重来，照样拿到', () => {
    const file = join(tempDir(), 'instance.lock')
    writeFileSync(file, 'not a database, just some junk bytes that are long enough to look like a header')
    expect(track(lockDataDir(file)).kind).toBe('held')
  })

  it('目录不在：报告错误，不当成被别人拿着', () => {
    const result = lockDataDir(join(tempDir(), 'missing', 'instance.lock'))
    expect(result.kind).toBe('error')
  })
})

// ───────────────────────────── 取锁之前的卡死接管 ─────────────────────────────

describe('holderLooksStale：取锁之前要不要先观察（审查 #6）', () => {
  const base = { pidAlive: () => true, now: () => 1_000_000 + 61_000, logger: new MemoryLogger() }

  it('持有者活着、没 busy、心跳旧于 60 秒：要先观察', () => {
    expect(holderLooksStale({ ...base, readDiscovery: () => discovery() })).toBe(true)
  })

  it('没有发现文件、心跳新鲜、busy、pid 不在、pid 是自己：直接取锁', () => {
    expect(holderLooksStale({ ...base, readDiscovery: () => null })).toBe(false)
    expect(holderLooksStale({ ...base, readDiscovery: () => discovery({ heartbeatAt: 1_000_000 + 30_000 }) })).toBe(false)
    expect(holderLooksStale({ ...base, readDiscovery: () => discovery({ busy: true }) })).toBe(false)
    expect(holderLooksStale({ ...base, pidAlive: () => false, readDiscovery: () => discovery() })).toBe(false)
    expect(holderLooksStale({ ...base, selfPid: 777, readDiscovery: () => discovery() })).toBe(false)
  })
})

describe('checkStuckInstance：发现文件里的 pid 是自己', () => {
  it('当作持有者已经不在，绝不结束自己', async () => {
    const { deps, record } = harness({ reads: [discovery({ pid: 4242 })] })
    await expect(checkStuckInstance(HOME_ARG, { ...deps, selfPid: 4242 })).resolves.toBe('holder-gone')
    expect(record.kills).toEqual([])
    expect(record.commandLineReads).toBe(0)
  })
})

describe('takeOverBeforeLock', () => {
  it('确认卡死、核对通过、结束了它：relaunch 再 exit(0)，不去取锁', async () => {
    const app = new FakeInstanceApp(true)
    const { deps, record, log } = harness({ reads: [discovery()] })
    await expect(takeOverBeforeLock(app, HOME_ARG, deps)).resolves.toBe(false)
    expect(record.kills).toEqual([777])
    expect(app.calls).toEqual(['relaunch', 'exit:0'])
    expect(log.find('instance.before-lock')?.fields).toEqual({ outcome: 'killed' })
  })

  it('读不到对方参数：不结束任何进程，也不取锁（取锁会让 Chromium 不经核对地结束它），直接 exit(0)', async () => {
    const app = new FakeInstanceApp(true)
    const { deps, record } = harness({ reads: [discovery()], commandLine: null })
    await expect(takeOverBeforeLock(app, HOME_ARG, deps)).resolves.toBe(false)
    expect(record.kills).toEqual([])
    expect(app.calls).toEqual(['exit:0'])
  })

  it('观察期间心跳恢复了：照常取锁', async () => {
    const app = new FakeInstanceApp(true)
    const { deps, record } = harness({ reads: [discovery(), discovery({ heartbeatAt: 2_000_000 })] })
    await expect(takeOverBeforeLock(app, HOME_ARG, deps)).resolves.toBe(true)
    expect(record.kills).toEqual([])
    expect(app.calls).toEqual([])
  })

  it('参数核对不通过（pid 被复用）：观察之前就核对，只删残留的发现文件，不空等 45 秒，照常取锁', async () => {
    const app = new FakeInstanceApp(true)
    const { deps, record, log } = harness({ reads: [discovery()], commandLine: { kind: 'argv', args: ['/usr/bin/vim'] } })
    await expect(takeOverBeforeLock(app, HOME_ARG, deps)).resolves.toBe(true)
    expect(record.kills).toEqual([])
    expect(record.removed).toHaveLength(1)
    expect(record.sleeps).toEqual([])
    expect(app.calls).toEqual([])
    expect(log.find('instance.before-lock')?.fields).toEqual({ outcome: 'pid-reused' })
  })
})

// ───────────────────────────── ready 看门狗 ─────────────────────────────

describe('armReadyWatchdog（审查 #6）', () => {
  it('ready 迟迟不来：记日志，带上原来的参数和标记 relaunch，再 exit(0)', async () => {
    const app = new FakeInstanceApp(true, { ready: false })
    const log = new MemoryLogger()
    armReadyWatchdog(app, log, { timeoutMs: 20, argv: ['/x/Electron', '/app/boot', HOME_ARG, '--daybook-open=main'] })
    await waitUntil(() => app.calls.includes('exit:0'))
    expect(app.calls).toEqual(['relaunch', 'exit:0'])
    expect(app.relaunchArgs).toEqual([['/app/boot', HOME_ARG, '--daybook-open=main', READY_RELAUNCH_ARG]])
    expect(log.find('instance.ready-timeout')?.fields).toEqual({ relaunch: true })
  })

  it('已经是看门狗 relaunch 出来的进程：只记日志，不再重启', async () => {
    const app = new FakeInstanceApp(true, { ready: false })
    const log = new MemoryLogger()
    armReadyWatchdog(app, log, { timeoutMs: 20, argv: ['/x/Electron', '/app/boot', HOME_ARG, READY_RELAUNCH_ARG] })
    await waitUntil(() => log.find('instance.ready-timeout') !== undefined)
    expect(log.find('instance.ready-timeout')?.fields).toEqual({ relaunch: false })
    expect(app.calls).toEqual([])
  })

  it('ready 按时来了：什么都不做', async () => {
    const app = new FakeInstanceApp(true, { ready: false })
    const log = new MemoryLogger()
    armReadyWatchdog(app, log, { timeoutMs: 60, argv: ['/x/Electron', '/app/boot', HOME_ARG] })
    app.markReady()
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 120)
    })
    expect(app.calls).toEqual([])
    expect(log.events()).toEqual([])
  })
})
