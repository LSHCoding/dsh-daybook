// Host 的目录布局与权限（design-spec 5.1、D42；审查 SEC-10）和后台任务入口（4.2、13）。
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { background } from '../../src/background.ts'
import type { ExecTool } from '../../src/companion/system.ts'
import {
  daybookPaths, ensurePrivateDir, expandHome, launcherEntryPath, prepareDaybookHome, resolveDshHome, restrictToCurrentUser,
  writePrivateFile,
} from '../../src/paths.ts'
import { DaybookError } from '../../src/shared/errors.ts'

const posix = process.platform !== 'win32'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'daybook-paths-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('resolveDshHome', () => {
  it('prefers the dshHomePath service, then DSH_HOME, then ~/.dsh', () => {
    expect(resolveDshHome(() => '/srv/dsh-home', { DSH_HOME: '/ignored' })).toBe(resolve('/srv/dsh-home'))
    expect(resolveDshHome(undefined, { DSH_HOME: '/env/dsh' })).toBe(resolve('/env/dsh'))
    expect(resolveDshHome(undefined, { DSH_HOME: '   ' })).toBe(join(homedir(), '.dsh'))
    expect(resolveDshHome(undefined, {})).toBe(join(homedir(), '.dsh'))
    expect(resolveDshHome(undefined, { DSH_HOME: '~/custom' })).toBe(join(homedir(), 'custom'))
  })

  it('expands ~ forms only', () => {
    expect(expandHome('~', '/h')).toBe('/h')
    expect(expandHome('~/a', '/h')).toBe(join('/h', 'a'))
    expect(expandHome('~\\a', '/h')).toBe(join('/h', 'a'))
    expect(expandHome('~other/a', '/h')).toBe('~other/a')
  })
})

describe('daybookPaths', () => {
  it('lays out <dsh>/daybook as design-spec 5.1 says', () => {
    const paths = daybookPaths('/x/.dsh')
    expect(paths).toEqual({
      dshHome: '/x/.dsh',
      home: join('/x/.dsh', 'daybook'),
      data: join('/x/.dsh', 'daybook', 'data'),
      run: join('/x/.dsh', 'daybook', 'run'),
      discovery: join('/x/.dsh', 'daybook', 'run', 'companion.json'),
      token: join('/x/.dsh', 'daybook', 'run', 'token'),
      launchLock: join('/x/.dsh', 'daybook', 'run', 'launch.lock'),
      runtime: join('/x/.dsh', 'daybook', 'runtime'),
      deleteRequested: join('/x/.dsh', 'daybook', 'runtime', '.delete-requested'),
      app: join('/x/.dsh', 'daybook', 'app'),
      boot: join('/x/.dsh', 'daybook', 'app', 'boot'),
      electron: join('/x/.dsh', 'daybook', 'electron'),
      coach: join('/x/.dsh', 'daybook', 'coach'),
      logs: join('/x/.dsh', 'daybook', 'logs'),
      backups: join('/x/.dsh', 'daybook', 'backups'),
      permissionMarker: join('/x/.dsh', 'daybook', '.permission-warning'),
    })
    expect(launcherEntryPath(paths, 'darwin')).toBe(join(paths.home, 'Daybook.app'))
    expect(launcherEntryPath(paths, 'win32')).toBe(join(paths.home, 'daybook.cmd'))
    expect(launcherEntryPath(paths, 'linux')).toBe(join(paths.home, 'daybook.sh'))
  })
})

describe('private files and directories', () => {
  it('creates directories 0700 and reports whether they were new', async () => {
    const dir = join(root, 'a', 'b')
    expect(await ensurePrivateDir(dir)).toBe(true)
    expect(await ensurePrivateDir(dir)).toBe(false)
    if (posix) {
      expect((await stat(dir)).mode & 0o777).toBe(0o700)
      expect((await stat(join(root, 'a'))).mode & 0o777).toBe(0o700)
    }
  })

  it('writes files atomically with 0600 and leaves no temporary files', async () => {
    const file = join(root, 'deep', 'dir', 'file.json')
    await writePrivateFile(file, 'one')
    await writePrivateFile(file, 'two')
    expect(await readFile(file, 'utf8')).toBe('two')
    expect(await readdir(join(root, 'deep', 'dir'))).toEqual(['file.json'])
    if (posix) {
      expect((await stat(file)).mode & 0o777).toBe(0o600)
      expect((await stat(join(root, 'deep'))).mode & 0o777).toBe(0o700)
    }
  })
})

describe('prepareDaybookHome', () => {
  it.runIf(posix)('creates the Host directories 0700', async () => {
    const paths = daybookPaths(join(root, 'dsh'))
    const result = await prepareDaybookHome(paths)
    expect(result).toEqual({ created: true, tightened: false, permissionWarning: false })
    for (const dir of [paths.home, paths.run, paths.runtime, paths.app, paths.coach, paths.logs]) {
      expect((await stat(dir)).mode & 0o777, dir).toBe(0o700)
    }
  })

  it.runIf(posix)('tightens an existing daybook directory that is wider than 0700', async () => {
    const paths = daybookPaths(join(root, 'dsh'))
    await mkdir(paths.home, { recursive: true })
    await chmod(paths.home, 0o755)
    const result = await prepareDaybookHome(paths)
    expect(result).toEqual({ created: false, tightened: true, permissionWarning: false })
    expect((await stat(paths.home)).mode & 0o777).toBe(0o700)
    expect((await prepareDaybookHome(paths)).tightened).toBe(false)
  })

  it('runs icacls once on Windows, reports a failure as a warning and retries it next time', async () => {
    const paths = daybookPaths(join(root, 'dsh'))
    const calls: Array<{ command: string; args: readonly string[] }> = []
    let code = 5
    const exec: ExecTool = async (command, args) => {
      calls.push({ command, args })
      return { code, stdout: '' }
    }
    const env = { SystemRoot: 'C:\\Windows', USERDOMAIN: 'PC' }
    const first = await prepareDaybookHome(paths, { platform: 'win32', env, exec })
    expect(first).toEqual({ created: true, tightened: false, permissionWarning: true })
    expect(calls).toEqual([{
      command: 'C:\\Windows\\System32\\icacls.exe',
      args: [paths.home, '/inheritance:r', '/grant:r', `PC\\${userInfo().username}:(OI)(CI)F`],
    }])
    expect(existsSync(paths.permissionMarker)).toBe(true)
    code = 0
    const second = await prepareDaybookHome(paths, { platform: 'win32', env, exec })
    expect(second).toEqual({ created: false, tightened: false, permissionWarning: false })
    expect(calls).toHaveLength(2)
    expect(existsSync(paths.permissionMarker)).toBe(false)
    expect((await prepareDaybookHome(paths, { platform: 'win32', env, exec })).permissionWarning).toBe(false)
    expect(calls).toHaveLength(2)
  })

  it('never throws when icacls cannot run', async () => {
    const exec: ExecTool = async () => ({ code: null, stdout: '', error: 'ENOENT' })
    expect(await restrictToCurrentUser(root, { exec, env: {} })).toBe(false)
  })
})

describe('background', () => {
  function logger(lines: string[]): { warn: (format: string, ...args: unknown[]) => void } {
    return {
      warn: (format, ...args) => {
        lines.push([format, ...args.map(String)].join(' '))
      },
    }
  }

  it('catches rejections and logs only the error code and system detail', async () => {
    const lines: string[] = []
    background(Promise.reject(new DaybookError('daybook/install/failed', 'EACCES')), logger(lines), 'install')
    background(async () => {
      throw new Error('first line\nsecond line with user content')
    }, logger(lines), 'task')
    background(() => {
      throw new Error('sync')
    }, logger(lines))
    await delay(10)
    // 同步抛出的那个当场记下，另外两个等 Promise 拒绝后才记。
    expect(lines.sort()).toEqual([
      '%s failed: %s%s background task daybook/internal  (sync)',
      '%s failed: %s%s install daybook/install/failed  (EACCES)',
      '%s failed: %s%s task daybook/internal  (first line)',
    ])
  })

  it('survives a logger that throws', async () => {
    background(Promise.reject(new Error('x')), {
      warn: () => {
        throw new Error('logger broke')
      },
    })
    await delay(10)
  })
})
