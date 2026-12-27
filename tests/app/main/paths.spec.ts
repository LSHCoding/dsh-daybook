import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  companionPaths, defaultHome, electronExecutableSegments, isDefaultHome, launcherName, runtimeVersionDir,
} from '../../../src/app/main/paths.ts'
import { executableSegments } from '../../../src/companion/runtime.ts'
import { useTempDir } from './infra/helpers.ts'

const tempDir = useTempDir('paths')
const BS = String.fromCharCode(92)

describe('companionPaths', () => {
  it('按 design-spec 5.1 的布局拼出各个路径', () => {
    const p = companionPaths('/Users/x/.dsh/daybook', 'darwin')
    expect(p).toEqual({
      home: '/Users/x/.dsh/daybook',
      dbDir: '/Users/x/.dsh/daybook/data',
      dbFile: '/Users/x/.dsh/daybook/data/daybook.db',
      prefsFile: '/Users/x/.dsh/daybook/prefs.json',
      mcpTokenFile: '/Users/x/.dsh/daybook/mcp-token',
      draftsDir: '/Users/x/.dsh/daybook/drafts',
      captureDraftFile: '/Users/x/.dsh/daybook/drafts/capture.json',
      runDir: '/Users/x/.dsh/daybook/run',
      discoveryFile: '/Users/x/.dsh/daybook/run/companion.json',
      tokenFile: '/Users/x/.dsh/daybook/run/token',
      instanceLockFile: '/Users/x/.dsh/daybook/run/instance.lock',
      launchLockDir: '/Users/x/.dsh/daybook/run/launch.lock',
      runtimeDir: '/Users/x/.dsh/daybook/runtime',
      runtimeDeleteMarker: '/Users/x/.dsh/daybook/runtime/.delete-requested',
      appRoot: '/Users/x/.dsh/daybook/app',
      bootDir: '/Users/x/.dsh/daybook/app/boot',
      userDataDir: '/Users/x/.dsh/daybook/electron',
      coachDir: '/Users/x/.dsh/daybook/coach',
      rulesDir: '/Users/x/.dsh/daybook/rules',
      logsDir: '/Users/x/.dsh/daybook/logs',
      companionLogFile: '/Users/x/.dsh/daybook/logs/companion.log',
      backupsDir: '/Users/x/.dsh/daybook/backups',
      launcherPath: '/Users/x/.dsh/daybook/Daybook.app',
    })
  })

  it('Windows 用反斜杠，启动入口是 daybook.cmd；Linux 是 daybook.sh', () => {
    const win = companionPaths('C:\\Users\\x\\.dsh\\daybook', 'win32')
    expect(win.userDataDir).toBe('C:\\Users\\x\\.dsh\\daybook\\electron')
    expect(win.launcherPath).toBe('C:\\Users\\x\\.dsh\\daybook\\daybook.cmd')
    expect(launcherName('linux')).toBe('daybook.sh')
  })
})

describe('isDefaultHome', () => {
  it('~/.dsh/daybook 是默认目录，别的不是', () => {
    expect(defaultHome('/Users/x', 'darwin')).toBe('/Users/x/.dsh/daybook')
    const check = { homedir: '/Users/x', platform: 'linux' as const, realpath: (p: string) => p }
    expect(isDefaultHome('/Users/x/.dsh/daybook', check)).toBe(true)
    expect(isDefaultHome('/Users/x/.dsh/daybook/', check)).toBe(true)
    expect(isDefaultHome('/tmp/e2e/daybook', check)).toBe(false)
  })

  it('macOS、Windows 上忽略大小写比较（文件系统默认不区分大小写）', () => {
    const check = { homedir: '/Users/x', platform: 'darwin' as const, realpath: (p: string) => p }
    expect(isDefaultHome('/Users/X/.DSH/Daybook', check)).toBe(true)
    expect(isDefaultHome('/Users/X/.DSH/Daybook', { ...check, platform: 'linux' })).toBe(false)
  })

  // Windows 上建符号链接要管理员权限或开发者模式。
  it.skipIf(process.platform === 'win32')('解析符号链接：指向默认目录的链接也算默认目录', () => {
    const user = join(tempDir(), 'user')
    const real = join(user, '.dsh', 'daybook')
    mkdirSync(real, { recursive: true })
    const link = join(tempDir(), 'alias')
    symlinkSync(real, link)
    expect(isDefaultHome(link, { homedir: user })).toBe(true)
    expect(isDefaultHome(join(tempDir(), 'other'), { homedir: user })).toBe(false)
  })
})

describe('runtimeVersionDir（发现文件的 runtimeDir）', () => {
  const HOME = '/Users/x/.dsh/daybook'

  it('可执行文件在 <home>/runtime/ 下：取 runtime/ 下面那一级版本目录', () => {
    expect(runtimeVersionDir(`${HOME}/runtime/44.10.2-darwin-arm64/Electron.app/Contents/MacOS/Electron`, HOME, 'darwin'))
      .toBe(`${HOME}/runtime/44.10.2-darwin-arm64`)
    expect(runtimeVersionDir('/home/u/.dsh/daybook/runtime/44.10.2-linux-x64/electron', '/home/u/.dsh/daybook', 'linux'))
      .toBe('/home/u/.dsh/daybook/runtime/44.10.2-linux-x64')
    const winHome = `C:${BS}Users${BS}x${BS}.dsh${BS}daybook`
    expect(runtimeVersionDir(`${winHome}${BS}runtime${BS}44.10.2-win32-x64${BS}electron.exe`, winHome, 'win32'))
      .toBe(`${winHome}${BS}runtime${BS}44.10.2-win32-x64`)
  })

  it('macOS、Windows 上忽略大小写比较；Linux 区分', () => {
    expect(runtimeVersionDir('/USERS/X/.dsh/daybook/runtime/44.10.2-darwin-arm64/Electron.app/Contents/MacOS/Electron', HOME, 'darwin'))
      .toBe(`${HOME}/runtime/44.10.2-darwin-arm64`)
    // Linux 上大小写不同就是别的目录：按可执行文件的布局取祖先。
    expect(runtimeVersionDir('/HOME/u/.dsh/daybook/runtime/v/electron', '/home/u/.dsh/daybook', 'linux')).toBe('/HOME/u/.dsh/daybook/runtime/v')
  })

  it('不在 <home>/runtime/ 下（冒烟测试的缓存、符号链接解析后的真实路径）：去掉可执行文件的布局取祖先目录', () => {
    expect(runtimeVersionDir('/repo/.smoke-runtime/44.10.2-darwin-arm64/Electron.app/Contents/MacOS/Electron', HOME, 'darwin'))
      .toBe('/repo/.smoke-runtime/44.10.2-darwin-arm64')
    expect(runtimeVersionDir(`/private${HOME}/runtime/44.10.2-darwin-arm64/Electron.app/Contents/MacOS/Electron`, HOME, 'darwin'))
      .toBe(`/private${HOME}/runtime/44.10.2-darwin-arm64`)
    expect(runtimeVersionDir(`D:${BS}rt${BS}electron.exe`, `C:${BS}h`, 'win32')).toBe(`D:${BS}rt`)
  })

  it('布局也对不上时退回可执行文件所在的目录', () => {
    expect(runtimeVersionDir('/Applications/Custom.app/Contents/MacOS/Custom', HOME, 'darwin')).toBe('/Applications/Custom.app/Contents/MacOS')
    expect(runtimeVersionDir('/opt/rt/chrome', '/home/u/.dsh/daybook', 'linux')).toBe('/opt/rt')
    // 和 runtime/ 只是前缀相同的目录不算在 runtime/ 下面。
    expect(runtimeVersionDir('/home/u/.dsh/daybook/runtimes/v/x', '/home/u/.dsh/daybook', 'linux')).toBe('/home/u/.dsh/daybook/runtimes/v')
  })

  it('可执行文件的布局和 Host 的 RuntimeManager 一致（小程序不能 import Host 的实现，两份由这里对齐）', () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      expect(electronExecutableSegments(platform)).toEqual(executableSegments(platform))
    }
    expect(electronExecutableSegments('darwin')).toEqual(['Electron.app', 'Contents', 'MacOS', 'Electron'])
  })
})
