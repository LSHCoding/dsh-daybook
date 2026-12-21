// Host 一侧的发现文件校验、socket 属主核对与卡死接管（design-spec 5.4、D25）。
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  argumentMayBeEscaped, canStartAfter, checkSocketOwner, commandLineHasArg, isValidEndpoint, parseDiscovery, parseProcCmdline,
  parseWindowsCommandLine, PIPE_PREFIX, psEnv, readDiscovery, readToken, removeLeftovers, resolveStuck, systemProcessTable,
  type CommandLine, type ProcessTable, type StuckClock,
} from '../../src/companion/discovery.ts'
import { homeArgument } from '../../src/companion/launch.ts'
import { execTool, toolEnv } from '../../src/companion/system.ts'
import { daybookPaths, type DaybookPaths } from '../../src/paths.ts'
import type { DiscoveryFile } from '../../src/shared/protocol.ts'

const posix = process.platform !== 'win32'
const R = '0123456789abcdef0123456789abcdef'

let root: string
let paths: DaybookPaths

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'daybook-discovery-'))
  paths = daybookPaths(join(root, 'dsh'))
  await mkdir(paths.run, { recursive: true })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function discovery(patch: Partial<DiscoveryFile> = {}): DiscoveryFile {
  return {
    version: 1,
    pid: 4242,
    appVersion: '0.1.0',
    appBuild: 'a'.repeat(64),
    protocol: 1,
    endpoint: `/Users/x/.dsh/daybook/run/s-${R}.sock`,
    dataDir: '/Users/x/.dsh/daybook',
    appDir: '/Users/x/.dsh/daybook/app/0.1.0-aaaaaaaaaaaa',
    runtimeDir: '/Users/x/.dsh/daybook/runtime/44.10.2-darwin-arm64',
    startedAt: 1_000,
    heartbeatAt: 2_000,
    ...patch,
  }
}

describe('isValidEndpoint', () => {
  it.each([
    ['darwin', `/Users/x/.dsh/daybook/run/s-${R}.sock`, true],
    ['darwin', '/var/folders/ab/T/daybook-Ab12Cd/s.sock', true],
    ['darwin', `/run/user/501/daybook-${R}.sock`, false],
    ['darwin', `/Users/x/.dsh/daybook/other/s-${R}.sock`, false],
    ['darwin', `/Users/x/.dsh/daybook/run/s-${R.toUpperCase()}.sock`, false],
    ['darwin', `/Users/x/.dsh/daybook/run/../run/s-${R}.sock`, false],
    ['darwin', `relative/run/s-${R}.sock`, false],
    ['darwin', '/tmp/s.sock', false],
    ['darwin', '/var/folders/ab/T/daybook-Ab12C/s.sock', false],
    ['darwin', `/${'x'.repeat(80)}/run/s-${R}.sock`, false],
    ['linux', `/run/user/1000/daybook-${R}.sock`, true],
    ['linux', `/home/x/.dsh/daybook/run/s-${R}.sock`, true],
    ['linux', '/tmp/daybook-Ab12Cd/s.sock', true],
    ['win32', `${PIPE_PREFIX}daybook-${R}`, true],
    ['win32', `${PIPE_PREFIX}daybook-${R}x`, false],
    ['win32', `${PIPE_PREFIX}other-${R}`, false],
    ['win32', `C:\\Users\\x\\.dsh\\daybook\\run\\s-${R}.sock`, false],
  ])('%s %s → %s', (platform, endpoint, expected) => {
    expect(isValidEndpoint(endpoint, { platform })).toBe(expected)
  })

  it('rejects non-strings and NUL', () => {
    expect(isValidEndpoint(42, { platform: 'darwin' })).toBe(false)
    expect(isValidEndpoint(`/a/run/s-${R}.sock${String.fromCharCode(0)}`, { platform: 'darwin' })).toBe(false)
  })
})

describe('parseDiscovery', () => {
  const rules = { platform: 'darwin' }

  it('accepts a valid file, keeps busy and ignores unknown fields', () => {
    expect(parseDiscovery(discovery(), rules)).toEqual(discovery())
    expect(parseDiscovery({ ...discovery(), busy: true, future: 'x' }, rules)).toEqual({ ...discovery(), busy: true })
  })

  it.each([
    ['version', { version: 2 }],
    ['pid 1', { pid: 1 }],
    ['pid 0', { pid: 0 }],
    ['negative pid', { pid: -5 }],
    ['fractional pid', { pid: 12.5 }],
    ['string pid', { pid: '123' }],
    ['huge pid', { pid: 2 ** 31 }],
    ['protocol', { protocol: 0 }],
    ['endpoint', { endpoint: '/tmp/x.sock' }],
    ['dataDir', { dataDir: 'relative' }],
    ['appDir', { appDir: 5 }],
    ['runtimeDir', { runtimeDir: null }],
    ['heartbeat', { heartbeatAt: 'now' }],
    ['busy', { busy: 'yes' }],
    ['appVersion', { appVersion: 'x'.repeat(65) }],
  ])('rejects a bad %s', (_name, patch) => {
    expect(parseDiscovery({ ...discovery(), ...patch }, rules)).toBeNull()
  })

  it('rejects non-objects', () => {
    expect(parseDiscovery(null, rules)).toBeNull()
    expect(parseDiscovery([], rules)).toBeNull()
  })

  it('reads the file: missing, invalid and valid', async () => {
    expect(await readDiscovery(paths.discovery, rules)).toEqual({ ok: false, reason: 'missing' })
    await writeFile(paths.discovery, '{"version":1')
    expect(await readDiscovery(paths.discovery, rules)).toEqual({ ok: false, reason: 'invalid' })
    await writeFile(paths.discovery, JSON.stringify(discovery()))
    expect(await readDiscovery(paths.discovery, rules)).toEqual({ ok: true, discovery: discovery() })
  })
})

describe('readToken', () => {
  it('accepts 64 lowercase hex characters with surrounding whitespace only', async () => {
    expect(await readToken(paths.token)).toBeNull()
    await writeFile(paths.token, `${'ab'.repeat(32)}\n`)
    expect(await readToken(paths.token)).toBe('ab'.repeat(32))
    await writeFile(paths.token, 'AB'.repeat(32))
    expect(await readToken(paths.token)).toBeNull()
    await writeFile(paths.token, 'ab'.repeat(31))
    expect(await readToken(paths.token)).toBeNull()
  })
})

describe.runIf(posix)('checkSocketOwner', () => {
  let server: Server | undefined

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      if (server === undefined) resolve()
      else server.close(() => {
        resolve()
      })
    })
    server = undefined
  })

  async function listen(path: string): Promise<void> {
    server = createServer()
    server.on('error', () => undefined)
    await new Promise<void>((resolve, reject) => {
      server?.once('error', reject)
      server?.listen(path, () => {
        resolve()
      })
    })
  }

  it('accepts our own socket and rejects everything else', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dbs-'))
    try {
      const socket = join(dir, 's.sock')
      await listen(socket)
      expect(await checkSocketOwner(socket)).toEqual({ ok: true })
      expect(await checkSocketOwner(socket, { uid: (process.getuid?.() ?? 0) + 1 })).toEqual({ ok: false, reason: 'wrong-owner' })
      expect(await checkSocketOwner(join(dir, 'missing.sock'))).toEqual({ ok: false, reason: 'missing' })
      await writeFile(join(dir, 'file'), '')
      expect(await checkSocketOwner(join(dir, 'file'))).toEqual({ ok: false, reason: 'not-socket' })
      await symlink(socket, join(dir, 'link.sock'))
      expect(await checkSocketOwner(join(dir, 'link.sock'))).toEqual({ ok: false, reason: 'not-socket' })
      expect(await checkSocketOwner(join(dir, 'missing.sock'), { platform: 'win32' })).toEqual({ ok: true })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('command lines', () => {
  const home = '/Users/x/.dsh/daybook'
  const expected = homeArgument(home)

  it('compares argument by argument when the arguments are known', () => {
    expect(commandLineHasArg({ kind: 'argv', args: ['electron', '/boot', expected, '--daybook-launch=host'] }, expected)).toBe(true)
    expect(commandLineHasArg({ kind: 'argv', args: ['electron', `${expected}/x`] }, expected)).toBe(false)
    expect(commandLineHasArg({ kind: 'argv', args: ['electron', `x${expected}`] }, expected)).toBe(false)
    expect(commandLineHasArg({ kind: 'argv', args: [] }, '')).toBe(false)
  })

  it.each([
    [`/Electron /boot ${expected} --daybook-launch=host`, true],
    [`/Electron /boot ${expected}`, true],
    [`/Electron /boot ${expected}/other --daybook-launch=host`, false],
    [`/Electron /boot ${expected} b --daybook-launch=host`, false],
    [`/Electron /boot x${expected} --daybook-launch=host`, false],
    [`/Electron /boot --foo=${expected} --daybook-launch=host`, false],
    [`${expected} --daybook-launch=host`, true],
  ])('ps output %s → %s', (text, result) => {
    expect(commandLineHasArg({ kind: 'joined', text }, expected)).toBe(result)
  })

  it('accepts the boot directory right after the home argument in a rewritten Linux title', () => {
    // Electron 在 Linux 上用 setproctitle 把参数改写成一行：开关挪到前面，引导目录放在最后（design-spec 5.4）。
    const boot = '/home/u/.dsh/daybook/app/boot'
    const home = homeArgument('/home/u/.dsh/daybook')
    const title = (text: string): CommandLine => ({ kind: 'joined', text })
    expect(commandLineHasArg(title(`/rt/electron --daybook-launch=host ${home} ${boot}`), home, [boot])).toBe(true)
    expect(commandLineHasArg(title(`/rt/electron --daybook-launch=host ${home} ${boot}`), home)).toBe(false)
    expect(commandLineHasArg(title(`/rt/electron ${home} ${boot}2`), home, [boot])).toBe(false)
    expect(commandLineHasArg(title(`/rt/electron ${home}/x ${boot}`), home, [boot])).toBe(false)
    const spaced = homeArgument('/home/u/my dsh/daybook')
    const spacedBoot = '/home/u/my dsh/daybook/app/boot'
    expect(commandLineHasArg(title(`/rt/electron ${spaced} ${spacedBoot}`), spaced, [spacedBoot])).toBe(true)
    expect(commandLineHasArg(title(`/rt/electron ${spaced} ${spacedBoot}`), homeArgument('/home/u/my'), [spacedBoot])).toBe(false)
  })

  it('parses /proc/<pid>/cmdline, including a title rewritten by setproctitle', () => {
    const nul = String.fromCharCode(0)
    expect(parseProcCmdline(Buffer.from(['electron', '/boot', '--daybook-home=/a b', ''].join(nul))))
      .toEqual({ kind: 'argv', args: ['electron', '/boot', '--daybook-home=/a b'] })
    const rewritten = `/rt/electron --daybook-home=/h/daybook --daybook-launch=host /h/daybook/app/boot${nul.repeat(40)}`
    expect(parseProcCmdline(Buffer.from(rewritten))).toEqual({
      kind: 'joined', text: '/rt/electron --daybook-home=/h/daybook --daybook-launch=host /h/daybook/app/boot',
    })
    expect(parseProcCmdline(Buffer.from(`electron${nul}`))).toEqual({ kind: 'argv', args: ['electron'] })
    expect(parseProcCmdline(Buffer.from(''))).toBeNull()
    expect(parseProcCmdline(Buffer.from(nul.repeat(3)))).toBeNull()
  })

  it('splits Windows command lines like CommandLineToArgvW', () => {
    expect(parseWindowsCommandLine('"C:\\Program Files\\x\\electron.exe" C:\\boot "--daybook-home=C:\\Users\\A B\\.dsh\\daybook" --daybook-launch=host'))
      .toEqual(['C:\\Program Files\\x\\electron.exe', 'C:\\boot', '--daybook-home=C:\\Users\\A B\\.dsh\\daybook', '--daybook-launch=host'])
    expect(parseWindowsCommandLine('a.exe "x\\\\" y')).toEqual(['a.exe', 'x\\', 'y'])
    expect(parseWindowsCommandLine('a.exe x\\\\\\"y "a""b"')).toEqual(['a.exe', 'x\\"y', 'a"b'])
    expect(parseWindowsCommandLine('a.exe c:\\dir\\file  "two  spaces"')).toEqual(['a.exe', 'c:\\dir\\file', 'two  spaces'])
    expect(parseWindowsCommandLine('   ')).toEqual([])
  })

  it.runIf(posix)('reads the real arguments of a running process and ends it', async () => {
    const homeWithSpace = join(root, 'with space', 'daybook')
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', homeArgument(homeWithSpace), '--daybook-launch=host'], {
      stdio: 'ignore',
    })
    child.on('error', () => undefined)
    const exited = new Promise<void>((resolve) => {
      child.on('exit', () => {
        resolve()
      })
    })
    try {
      const pid = child.pid ?? 0
      const table = systemProcessTable()
      expect(table.alive(pid)).toBe(true)
      let commandLine: CommandLine | null = null
      for (let i = 0; i < 50 && commandLine === null; i++) {
        commandLine = await table.commandLine(pid)
        if (commandLine === null) await delay(20)
      }
      expect(commandLine).not.toBeNull()
      expect(commandLineHasArg(commandLine ?? { kind: 'argv', args: [] }, homeArgument(homeWithSpace))).toBe(true)
      expect(commandLineHasArg(commandLine ?? { kind: 'argv', args: [] }, homeArgument(join(root, 'with space')))).toBe(false)
      expect(await table.kill(pid)).toBe(true)
      await exited
      expect(table.alive(pid)).toBe(false)
      expect(await table.commandLine(pid)).toBeNull()
    } finally {
      child.kill('SIGKILL')
    }
  })

  it.runIf(posix)('reads a data directory with CJK characters exactly (ps runs with a UTF-8 locale)', async () => {
    // 2026-11-10 审查：macOS 的 ps 在 C 语言环境下把非 ASCII 字节转义成 M-x，「文档」核对不上，卡死的小程序被当成 pid 复用。
    // Linux 读 /proc，不经 ps，同样要逐字核对得上。
    const home = join(root, '文档', 'dsh', 'daybook')
    const boot = join(home, 'app', 'boot')
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', boot, homeArgument(home), '--daybook-launch=host'], {
      stdio: 'ignore',
    })
    child.on('error', () => undefined)
    try {
      const pid = child.pid ?? 0
      const table = systemProcessTable()
      let commandLine: CommandLine | null = null
      for (let i = 0; i < 50 && commandLine === null; i++) {
        commandLine = await table.commandLine(pid)
        if (commandLine === null) await delay(20)
      }
      expect(commandLine).not.toBeNull()
      const line = commandLine ?? { kind: 'argv', args: [] }
      expect(commandLineHasArg(line, homeArgument(home), [boot])).toBe(true)
      expect(commandLineHasArg(line, homeArgument(join(root, '文档')), [boot])).toBe(false)
      if (process.platform === 'darwin') {
        // 坑本身：同一个进程，用 toolEnv 的 C 语言环境运行 ps，参数里的中文被转义，逐字比较必然失败。
        const c = await execTool('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], { timeoutMs: 10_000, env: toolEnv('darwin') })
        expect(c.code).toBe(0)
        expect(c.stdout.includes(homeArgument(home))).toBe(false)
        expect(c.stdout).toContain('M-')
      }
    } finally {
      child.kill('SIGKILL')
    }
  })

  it('runs ps with only PATH and a UTF-8 locale from the environment', async () => {
    const calls: Array<{ command: string; env: NodeJS.ProcessEnv | undefined }> = []
    const source = { PATH: '/usr/bin:/bin', HOME: '/Users/x', LANG: 'zh_CN.GB18030', LC_CTYPE: 'zh_CN.GB18030', DEEPSEEK_API_KEY: 'sk-x' }
    const table = systemProcessTable({
      platform: 'darwin',
      env: source,
      exec: async (command, _args, options) => {
        calls.push({ command, env: options.env })
        return { code: 0, stdout: '/Electron /boot --daybook-home=/Users/x/文档/dsh/daybook\n' }
      },
    })
    expect(await table.commandLine(4321)).toEqual({ kind: 'joined', text: '/Electron /boot --daybook-home=/Users/x/文档/dsh/daybook' })
    // LC_ALL 优先于 LC_CTYPE、LANG：用户自己的语言环境（可能不是 UTF-8）不会漏进来。
    expect(calls).toEqual([{ command: '/bin/ps', env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'en_US.UTF-8' } }])
    expect(psEnv('linux', { PATH: '/usr/bin' })).toEqual({ PATH: '/usr/bin', LANG: 'C', LC_ALL: 'C.UTF-8' })
  })

  it('tells when a joined line may hold the home in a form ps escaped', () => {
    const BACKSLASH = String.fromCharCode(92)
    const cjk = homeArgument('/Users/x/文档/dsh/daybook')
    // macOS 的 ps 在 C 语言环境下的输出：「文档」的 UTF-8 字节被转义成 M-x、M^x。
    const escaped: CommandLine = { kind: 'joined', text: '/E /b --daybook-home=/Users/x/M-fM^VM^GM-fM-!M-#/dsh/daybook --daybook-launch=host' }
    expect(argumentMayBeEscaped(escaped, cjk)).toBe(true)
    // 数据目录全是可打印 ASCII：ps 在任何语言环境下都原样输出，逐字比较的结论成立。
    expect(argumentMayBeEscaped(escaped, homeArgument('/Users/x/.dsh/daybook'))).toBe(false)
    // 逐个参数（/proc、Windows）没有转义；一行里没有这个开关、或开关不在参数开头时不是 daybook 小程序。
    expect(argumentMayBeEscaped({ kind: 'argv', args: ['/E', '--daybook-home=/x'] }, cjk)).toBe(false)
    expect(argumentMayBeEscaped({ kind: 'joined', text: '/usr/bin/vim /Users/x/notes.txt' }, cjk)).toBe(false)
    expect(argumentMayBeEscaped({ kind: 'joined', text: '/E x--daybook-home=/y' }, cjk)).toBe(false)
    // 制表符在任何语言环境下都被转义（\011）。
    const tab = homeArgument(`/a${String.fromCharCode(9)}b`)
    expect(argumentMayBeEscaped({ kind: 'joined', text: `/E --daybook-home=/a${BACKSLASH}011b` }, tab)).toBe(true)
  })

  it('refuses invalid pids without running anything', async () => {
    let ran = 0
    const table = systemProcessTable({
      exec: async () => {
        ran++
        return { code: 0, stdout: 'x' }
      },
    })
    for (const pid of [0, 1, -1, 1.5, 2 ** 31]) {
      expect(await table.commandLine(pid)).toBeNull()
      expect(await table.kill(pid)).toBe(false)
    }
    expect(ran).toBe(0)
  })

  it('uses PowerShell with UTF-8 output on Windows and taskkill to end the process', async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = []
    const table = systemProcessTable({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      exec: async (command, args) => {
        calls.push({ command, args })
        if (command.endsWith('powershell.exe')) return { code: 0, stdout: '"C:\\e\\electron.exe" C:\\boot "--daybook-home=C:\\A B\\daybook"\r\n' }
        return { code: 0, stdout: '' }
      },
    })
    expect(await table.commandLine(4321)).toEqual({ kind: 'argv', args: ['C:\\e\\electron.exe', 'C:\\boot', '--daybook-home=C:\\A B\\daybook'] })
    expect(calls[0]?.command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(calls[0]?.args.at(-1)).toContain('ProcessId=4321')
    expect(calls[0]?.args.at(-1)).toContain('UTF8')
    expect(await table.kill(4321)).toBe(true)
    expect(calls[1]).toEqual({ command: 'C:\\Windows\\System32\\taskkill.exe', args: ['/F', '/PID', '4321'] })
  })

  it('reads /proc on Linux and falls back to ps', async () => {
    const calls: string[] = []
    const table = systemProcessTable({
      platform: 'linux',
      readProcFile: async path => (path === '/proc/77/cmdline' ? Buffer.from('electron\0/boot\0--daybook-home=/a b\0') : null),
      exec: async (command) => {
        calls.push(command)
        return { code: 0, stdout: 'electron /boot --daybook-home=/c\n' }
      },
    })
    expect(await table.commandLine(77)).toEqual({ kind: 'argv', args: ['electron', '/boot', '--daybook-home=/a b'] })
    expect(await table.commandLine(78)).toEqual({ kind: 'joined', text: 'electron /boot --daybook-home=/c' })
    expect(calls).toEqual(['/bin/ps'])
  })

  it('treats a rewritten Electron title in /proc as one joined line', async () => {
    const nul = String.fromCharCode(0)
    const table = systemProcessTable({
      platform: 'linux',
      readProcFile: async () => Buffer.from(`/rt/electron --daybook-home=/h/daybook /h/daybook/app/boot${nul.repeat(64)}`),
      exec: async () => ({ code: 1, stdout: '' }),
    })
    const commandLine = await table.commandLine(79)
    expect(commandLine).toEqual({ kind: 'joined', text: '/rt/electron --daybook-home=/h/daybook /h/daybook/app/boot' })
    expect(commandLineHasArg(commandLine ?? { kind: 'argv', args: [] }, homeArgument('/h/daybook'), ['/h/daybook/app/boot'])).toBe(true)
  })
})

// ───────────────────────────── 卡死接管 ─────────────────────────────

interface FakeWorld {
  clock: StuckClock & { sleeps: number[] }
  processes: ProcessTable & { killed: number[] }
  /** 当前的发现文件（null 表示没有）。 */
  file: DiscoveryFile | null
  removed: DiscoveryFile[]
  alive: Set<number>
  commandLines: Map<number, CommandLine | null>
}

/** 假的时钟和进程表：sleep 只推进单调时钟，墙上时钟另走（模拟睡眠唤醒时两者不同步）。 */
function world(options: { now?: number; onSleep?: (w: FakeWorld) => void } = {}): FakeWorld {
  let monotonic = 0
  const w: FakeWorld = {
    file: null,
    removed: [],
    alive: new Set(),
    commandLines: new Map(),
    clock: {
      sleeps: [],
      now: () => options.now ?? 1_000_000,
      monotonic: () => monotonic,
      sleep: async (ms) => {
        w.clock.sleeps.push(ms)
        monotonic += ms
        options.onSleep?.(w)
      },
    },
    processes: {
      killed: [],
      alive: pid => w.alive.has(pid),
      commandLine: async pid => w.commandLines.get(pid) ?? null,
      kill: async (pid) => {
        w.processes.killed.push(pid)
        w.alive.delete(pid)
        return true
      },
    },
  }
  return w
}

function stuckInput(w: FakeWorld, lastBusy = false): Parameters<typeof resolveStuck>[0] {
  return {
    readDiscovery: async () => (w.file === null ? null : { ...w.file }),
    removeLeftovers: async (d) => {
      w.removed.push(d)
    },
    homeArg: homeArgument('/Users/x/.dsh/daybook'),
    lastBusy,
    processes: w.processes,
    clock: w.clock,
  }
}

const NOW = 1_000_000

describe('resolveStuck', () => {
  it('absent: nothing to take over', async () => {
    const w = world()
    expect(await resolveStuck(stuckInput(w))).toBe('absent')
  })

  it('gone: the pid is not running, leftovers are removed', async () => {
    const w = world()
    w.file = discovery({ heartbeatAt: NOW })
    expect(await resolveStuck(stuckInput(w))).toBe('gone')
    expect(w.removed).toHaveLength(1)
  })

  it('alive: a fresh heartbeat is never judged', async () => {
    const w = world({ now: NOW })
    w.file = discovery({ heartbeatAt: NOW - 59_000 })
    w.alive.add(4242)
    expect(await resolveStuck(stuckInput(w))).toBe('alive')
    expect(w.clock.sleeps).toEqual([])
  })

  it('busy: neither app.state busy nor discovery busy is judged, even with an old heartbeat', async () => {
    const w = world({ now: NOW })
    w.file = discovery({ heartbeatAt: NOW - 600_000 })
    w.alive.add(4242)
    expect(await resolveStuck(stuckInput(w, true))).toBe('busy')
    w.file = discovery({ heartbeatAt: NOW - 600_000, busy: true })
    expect(await resolveStuck(stuckInput(w))).toBe('busy')
    expect(w.processes.killed).toEqual([])
  })

  it.each([true, false])('removes stale busy leftovers for a reused pid, without ending the process (busy in discovery: %s)', async (inFile) => {
    const w = world({ now: NOW })
    w.file = discovery({ heartbeatAt: NOW - 61_000, busy: inFile })
    w.alive.add(4242)
    w.commandLines.set(4242, { kind: 'argv', args: ['/usr/bin/vim', `${homeArgument('/Users/x/.dsh/daybook')}-old`] })
    expect(await resolveStuck(stuckInput(w, !inFile))).toBe('reused')
    expect(w.removed).toEqual([w.file])
    expect(w.processes.killed).toEqual([])
    expect(w.clock.sleeps).toEqual([])
  })

  it('keeps a fresh busy discovery and a stale busy pid whose arguments are ambiguous or match', async () => {
    const w = world({ now: NOW })
    w.alive.add(4242)
    w.file = discovery({ heartbeatAt: NOW - 1_000, busy: true })
    w.commandLines.set(4242, { kind: 'argv', args: ['/usr/bin/vim'] })
    expect(await resolveStuck(stuckInput(w))).toBe('busy')
    w.file = discovery({ heartbeatAt: NOW - 61_000, busy: true })
    const homeArg = homeArgument('/Users/x/文档/dsh/daybook')
    w.commandLines.set(4242, { kind: 'joined', text: '/Electron /boot --daybook-home=/Users/x/M-fM^VM^GM-fM-!M-#/dsh/daybook' })
    expect(await resolveStuck({ ...stuckInput(w), homeArg })).toBe('busy')
    w.commandLines.set(4242, { kind: 'argv', args: ['/Electron', '/boot', homeArg] })
    expect(await resolveStuck({ ...stuckInput(w), homeArg })).toBe('busy')
    expect(w.removed).toEqual([])
    expect(w.processes.killed).toEqual([])
    expect(w.clock.sleeps).toEqual([])
  })

  it('waits 45 s on the monotonic clock, verifies the exact home argument, then kills', async () => {
    const w = world({ now: NOW })
    w.file = discovery({ heartbeatAt: NOW - 61_000 })
    w.alive.add(4242)
    w.commandLines.set(4242, { kind: 'joined', text: `/Electron /boot ${homeArgument('/Users/x/.dsh/daybook')} --daybook-launch=host` })
    expect(await resolveStuck(stuckInput(w))).toBe('killed')
    expect(w.clock.sleeps.reduce((a, b) => a + b, 0)).toBe(45_000)
    expect(w.processes.killed).toEqual([4242])
    expect(w.removed).toHaveLength(1)
  })

  it('takes over a stuck Electron whose Linux title was rewritten (home is the last switch, the boot directory follows)', async () => {
    const w = world({ now: NOW })
    w.file = discovery({ heartbeatAt: NOW - 61_000 })
    w.alive.add(4242)
    const boot = '/Users/x/.dsh/daybook/app/boot'
    w.commandLines.set(4242, { kind: 'joined', text: `/rt/electron --daybook-launch=host ${homeArgument('/Users/x/.dsh/daybook')} ${boot}` })
    // 不给位置参数时核对不通过，只删残留文件（真卡死的小程序会被当成 pid 复用）。
    expect(await resolveStuck(stuckInput(w))).toBe('reused')
    expect(w.processes.killed).toEqual([])
    w.removed.length = 0
    expect(await resolveStuck({ ...stuckInput(w), positionals: [boot] })).toBe('killed')
    expect(w.processes.killed).toEqual([4242])
  })

  it('does not kill when the pid now belongs to an unrelated process (only the leftovers go)', async () => {
    const w = world({ now: NOW })
    w.file = discovery({ heartbeatAt: NOW - 61_000 })
    w.alive.add(4242)
    w.commandLines.set(4242, { kind: 'argv', args: ['/usr/bin/vim', `${homeArgument('/Users/x/.dsh/daybook')}-old`] })
    expect(await resolveStuck(stuckInput(w))).toBe('reused')
    expect(w.processes.killed).toEqual([])
    expect(w.removed).toHaveLength(1)
    expect(canStartAfter('reused')).toBe(true)
  })

  it('neither kills nor removes anything when ps may have escaped a non-ASCII home', async () => {
    const w = world({ now: NOW })
    w.file = discovery({ heartbeatAt: NOW - 61_000 })
    w.alive.add(4242)
    const input = { ...stuckInput(w), homeArg: homeArgument('/Users/x/文档/dsh/daybook') }
    w.commandLines.set(4242, {
      kind: 'joined', text: '/Electron /Users/x/M-fM^VM^GM-fM-!M-#/dsh/daybook/app/boot --daybook-home=/Users/x/M-fM^VM^GM-fM-!M-#/dsh/daybook',
    })
    // 判成复用会删掉一个活着的小程序的发现文件、口令和 socket：只能按「没法核对」处理。
    expect(await resolveStuck(input)).toBe('unverified')
    expect(w.processes.killed).toEqual([])
    expect(w.removed).toEqual([])
    // 同样的数据目录，参数里根本没有 --daybook-home：照常判定为 pid 被复用。
    w.commandLines.set(4242, { kind: 'joined', text: '/usr/bin/vim /Users/x/notes.txt' })
    expect(await resolveStuck(input)).toBe('reused')
    expect(w.removed).toHaveLength(1)
    // 读到了原文（UTF-8 语言环境）就照常接管。
    w.removed.length = 0
    w.commandLines.set(4242, { kind: 'joined', text: `/Electron /boot ${homeArgument('/Users/x/文档/dsh/daybook')} --daybook-launch=host` })
    expect(await resolveStuck(input)).toBe('killed')
    expect(w.processes.killed).toEqual([4242])
  })

  it('does not kill when the arguments cannot be read', async () => {
    const w = world({ now: NOW })
    w.file = discovery({ heartbeatAt: NOW - 61_000 })
    w.alive.add(4242)
    expect(await resolveStuck(stuckInput(w))).toBe('unverified')
    expect(w.processes.killed).toEqual([])
    expect(canStartAfter('unverified')).toBe(false)
  })

  it('stops suspecting when the heartbeat is refreshed during the wait', async () => {
    const w = world({
      now: NOW,
      onSleep: (current) => {
        if (current.file !== null) current.file = { ...current.file, heartbeatAt: NOW }
      },
    })
    w.file = discovery({ heartbeatAt: NOW - 61_000 })
    w.alive.add(4242)
    expect(await resolveStuck(stuckInput(w))).toBe('alive')
    expect(w.processes.killed).toEqual([])
  })

  it('busy reported during the wait extends it', async () => {
    const w = world({
      now: NOW,
      onSleep: (current) => {
        if (current.file !== null) current.file = { ...current.file, busy: true }
      },
    })
    w.file = discovery({ heartbeatAt: NOW - 61_000 })
    w.alive.add(4242)
    expect(await resolveStuck(stuckInput(w))).toBe('busy')
  })

  it('exited: the process went away during the wait', async () => {
    const w = world({ now: NOW, onSleep: (current) => {
      current.alive.clear()
    } })
    w.file = discovery({ heartbeatAt: NOW - 61_000 })
    w.alive.add(4242)
    expect(await resolveStuck(stuckInput(w))).toBe('exited')
    expect(w.removed).toHaveLength(1)
  })

  it('kill-failed: the process survives the kill', async () => {
    const w = world({ now: NOW })
    w.file = discovery({ heartbeatAt: NOW - 61_000 })
    w.alive.add(4242)
    w.commandLines.set(4242, { kind: 'argv', args: ['electron', homeArgument('/Users/x/.dsh/daybook')] })
    w.processes.kill = async () => true // 命令发出去了，进程却一直在
    expect(await resolveStuck(stuckInput(w))).toBe('kill-failed')
    expect(w.removed).toEqual([])
  })

  it('can be aborted while waiting', async () => {
    const w = world({ now: NOW })
    w.file = discovery({ heartbeatAt: NOW - 61_000 })
    w.alive.add(4242)
    const controller = new AbortController()
    w.clock.sleep = async (_ms, signal) => {
      controller.abort(new Error('disposed'))
      signal?.throwIfAborted()
    }
    await expect(resolveStuck({ ...stuckInput(w), signal: controller.signal })).rejects.toThrow('disposed')
  })
})

describe('removeLeftovers', () => {
  it('removes the discovery file, an old token and our own socket', async () => {
    const shortDir = await mkdtemp(join(tmpdir(), 'daybook-'))
    const fallback = join(shortDir, 'daybook-Ab12Cd')
    await mkdir(fallback)
    const endpoint = posix ? join(fallback, 's.sock') : `${PIPE_PREFIX}daybook-${R}`
    const d = discovery({ endpoint, heartbeatAt: Date.now() + 60_000 })
    await writeFile(paths.discovery, JSON.stringify(d))
    await writeFile(paths.token, 'ab'.repeat(32))
    const server = createServer()
    server.on('error', () => undefined)
    try {
      if (posix) {
        await new Promise<void>((resolve) => {
          server.listen(endpoint, () => {
            resolve()
          })
        })
      }
      await removeLeftovers(d, { paths })
      expect(existsSync(paths.discovery)).toBe(false)
      expect(existsSync(paths.token)).toBe(false)
      if (posix) {
        expect(existsSync(endpoint)).toBe(false)
        expect(existsSync(fallback)).toBe(false)
      }
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      })
      await rm(shortDir, { recursive: true, force: true })
    }
  })

  it('keeps files that belong to a newer instance', async () => {
    const d = discovery({ endpoint: join(paths.run, `s-${R}.sock`), heartbeatAt: 5_000 })
    await writeFile(paths.discovery, JSON.stringify({ ...d, startedAt: 9_999 }))
    await writeFile(paths.token, 'ab'.repeat(32))
    // 口令的修改时间晚于旧实例最后一次心跳：是新实例刚写的。
    await utimes(paths.token, new Date(), new Date())
    await removeLeftovers(d, { paths })
    expect(existsSync(paths.discovery)).toBe(true)
    expect(existsSync(paths.token)).toBe(true)
  })
})
