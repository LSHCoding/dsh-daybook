// 不依赖 dsh 的启动入口（design-spec 5.6、审查 SEC-15）：生成结果解析回来要和原始参数一致。
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { parseWindowsCommandLine } from '../../src/companion/discovery.ts'
import {
  cmdQuote, homeId, launcherArgs, linuxLauncherScript, macInfoPlist, macLauncherScript, shellQuote, windowsLauncherScript,
  writeLauncherEntry, xmlEscape,
} from '../../src/companion/launcher-entries.ts'
import { daybookPaths } from '../../src/paths.ts'
import { DaybookError } from '../../src/shared/errors.ts'

const posix = process.platform !== 'win32'
/** 路径里的特殊字符：空格、'、"、$、&、%、<、>、反斜杠、反引号、中文。 */
const WEIRD = ['dir with space', "'", '"', '$HOME', '&', '%PATH%', '<x>', '\\n', '`id`', '中文'].join(' ')

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'daybook-launcher-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function run(file: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(file, args, { env: { PATH: process.env.PATH ?? '', ...env }, timeout: 15_000 }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : (typeof error.code === 'number' ? error.code : null), stdout, stderr })
    })
    child.on('error', () => {
      // 回调里已经处理。
    })
  })
}

describe('quoting helpers', () => {
  it.runIf(posix)('shellQuote round-trips through /bin/sh', async () => {
    for (const value of [WEIRD, "'", "''", 'a\'b"c$d`e\\f', '', '-n', '中文 空格']) {
      const result = await run('/bin/sh', ['-c', `printf '%s' ${shellQuote(value)}`])
      expect(result.stdout, value).toBe(value)
    }
  })

  it('xmlEscape covers the five XML entities', () => {
    expect(xmlEscape('a&b<c>d"e' + "'" + 'f')).toBe('a&amp;b&lt;c&gt;d&quot;e&apos;f')
  })

  it('cmdQuote doubles % and trailing backslashes and refuses double quotes', () => {
    expect(cmdQuote('C:\\a b\\%x%')).toBe('"C:\\a b\\%%x%%"')
    expect(cmdQuote('C:\\dir\\')).toBe('"C:\\dir\\\\"')
    expect(() => cmdQuote('C:\\a"b')).toThrow(DaybookError)
  })
})

describe('launcher scripts', () => {
  const input = {
    executable: `/Applications/${WEIRD}/Electron.app/Contents/MacOS/Electron`,
    bootDir: `/Users/x/${WEIRD}/.dsh/daybook/app/boot`,
    home: `/Users/x/${WEIRD}/.dsh/daybook`,
  }

  it('passes the boot directory, the home and the launcher intent', () => {
    expect(launcherArgs(input)).toEqual([input.bootDir, `--daybook-home=${input.home}`, '--daybook-launch=launcher', '--daybook-open=main'])
    expect(launcherArgs({ ...input, noSandbox: true }).at(-1)).toBe('--no-sandbox')
  })

  it('refuses control characters in paths', () => {
    for (const make of [macLauncherScript, linuxLauncherScript, windowsLauncherScript]) {
      expect(() => make({ ...input, home: '/a\nrm -rf ~' })).toThrow(DaybookError)
    }
    expect(() => macInfoPlist({ home: '/a\u0001', id: '12345678', version: '0.1.0' })).toThrow(DaybookError)
  })

  it.runIf(posix)('macOS and Linux scripts pass /bin/sh -n', async () => {
    for (const script of [macLauncherScript(input), linuxLauncherScript(input)]) {
      const file = join(root, 'script.sh')
      await writeFile(file, script)
      expect((await run('/bin/sh', ['-n', file])).code).toBe(0)
    }
  })

  /** 一个只把参数写出来的假 Electron，放在带特殊字符的目录里。参数用 NUL 分隔，写完再改名，读的一方不会读到半个文件。 */
  async function fakeElectron(): Promise<string> {
    const dir = join(root, WEIRD)
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'print-args')
    await writeFile(file, '#!/bin/sh\nfor a in "$@"; do printf \'%s\\000\' "$a"; done > "$DAYBOOK_TEST_OUT.tmp" && mv "$DAYBOOK_TEST_OUT.tmp" "$DAYBOOK_TEST_OUT"\n')
    await chmod(file, 0o755)
    return file
  }

  async function readArgs(out: string): Promise<string[]> {
    for (let i = 0; i < 200 && !existsSync(out); i++) await delay(25)
    const text = await readFile(out, 'utf8')
    return text.split('\0').slice(0, -1)
  }

  it.runIf(posix)('the macOS script execs Electron with exactly the launcher arguments', async () => {
    const executable = await fakeElectron()
    const script = join(root, 'daybook')
    await writeFile(script, macLauncherScript({ ...input, executable }))
    const out = join(root, 'args-mac')
    const result = await run('/bin/sh', [script], { DAYBOOK_TEST_OUT: out })
    expect(result.code).toBe(0)
    expect(await readArgs(out)).toEqual(launcherArgs(input))
  })

  it.runIf(posix)('the Linux script starts Electron in the background with exactly the launcher arguments', async () => {
    const executable = await fakeElectron()
    const script = join(root, 'daybook.sh')
    await writeFile(script, linuxLauncherScript({ ...input, executable, noSandbox: true }))
    const out = join(root, 'args-linux')
    const result = await run('/bin/sh', [script], { DAYBOOK_TEST_OUT: out })
    expect(result.code).toBe(0)
    expect(await readArgs(out)).toEqual(launcherArgs({ ...input, noSandbox: true }))
  })

  it('the Windows script parses back to the same arguments (batch %% handling, then CommandLineToArgvW)', () => {
    const win = {
      executable: 'C:\\Users\\A B\\it\'s $&%PATH%<>^!\\.dsh\\daybook\\runtime\\44.10.2-win32-x64\\electron.exe',
      bootDir: 'C:\\Users\\A B\\it\'s $&%PATH%<>^!\\.dsh\\daybook\\app\\boot\\',
      home: 'C:\\Users\\A B\\it\'s $&%PATH%<>^!\\.dsh\\daybook',
    }
    const script = windowsLauncherScript(win)
    const lines = script.split('\r\n')
    expect(lines[0]).toBe('@echo off')
    expect(lines[1]).toBe('chcp 65001 >nul')
    expect(lines).toContain('setlocal DisableDelayedExpansion')
    expect(script.endsWith('\r\n')).toBe(true)
    const start = lines.find(line => line.startsWith('start "" '))
    expect(start).toBeDefined()
    // 批处理先把 %% 变成 %，start 再把剩下的整段交给 CreateProcess，Electron 按 CommandLineToArgvW 拆参数。
    const commandLine = (start ?? '').slice('start "" '.length).replaceAll('%%', '%')
    expect(parseWindowsCommandLine(commandLine)).toEqual([win.executable, ...launcherArgs(win)])
    expect(() => windowsLauncherScript({ ...win, home: 'C:\\a"b' })).toThrow(DaybookError)
  })

  it('switches cmd to UTF-8 before any line that holds a non-ASCII path (C:\\Users\\张三)', async () => {
    // cmd 按控制台代码页解码批处理的每一行，双击时是 OEM 代码页（936、437）：不先 chcp 65001，中文路径会被解成乱码。
    const win = {
      executable: 'C:\\Users\\张三\\.dsh\\daybook\\runtime\\44.10.2-win32-x64\\electron.exe',
      bootDir: 'C:\\Users\\张三\\.dsh\\daybook\\app\\boot',
      home: 'C:\\Users\\张三\\.dsh\\daybook',
    }
    const script = windowsLauncherScript(win)
    const lines = script.split('\r\n')
    const chcp = lines.indexOf('chcp 65001 >nul')
    expect(chcp).toBe(1)
    // chcp 生效之前（包括它自己）的行只能是可打印 ASCII，任何代码页下都读得一样。
    const ascii = (line: string): boolean => {
      for (let i = 0; i < line.length; i++) {
        const code = line.charCodeAt(i)
        if (code < 0x20 || code > 0x7e) return false
      }
      return true
    }
    for (const line of lines.slice(0, chcp + 1)) expect(ascii(line), line).toBe(true)
    expect(lines.slice(chcp + 1).some(line => !ascii(line))).toBe(true)
    const start = lines.find(line => line.startsWith('start "" ')) ?? ''
    expect(parseWindowsCommandLine(start.slice('start "" '.length).replaceAll('%%', '%'))).toEqual([win.executable, ...launcherArgs(win)])
    // 写出的文件是不带 BOM 的 UTF-8（cmd 会把 BOM 当成第一条命令的一部分）。
    const paths = daybookPaths(join(root, '张三', 'dsh'))
    await mkdir(paths.home, { recursive: true })
    const entry = await writeLauncherEntry({ paths, executable: win.executable, platform: 'win32', version: '0.1.0' })
    const bytes = await readFile(entry.path)
    expect([...bytes.subarray(0, 3)]).not.toEqual([0xef, 0xbb, 0xbf])
    expect(bytes.subarray(0, '@echo off\r\nchcp 65001 >nul\r\n'.length).toString('ascii')).toBe('@echo off\r\nchcp 65001 >nul\r\n')
    expect(bytes.toString('utf8')).toContain('张三')
  })

  it('Info.plist escapes values and marks the launcher as an agent app', async () => {
    const plist = macInfoPlist({ home: input.home, id: 'abcdef12', version: '0.1.0' })
    expect(plist).toContain('<key>LSUIElement</key>\n  <true/>')
    const info = /<key>CFBundleGetInfoString<\/key>\n {2}<string>(.*)<\/string>/.exec(plist)?.[1]
    const unescape = (value: string): string =>
      value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&')
    expect(unescape(info ?? '')).toBe(`daybook launcher for ${input.home}`)
    expect(plist).not.toContain(input.home)
    if (process.platform === 'darwin') {
      const file = join(root, 'Info.plist')
      await writeFile(file, plist)
      const result = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file])
      expect(result.code).toBe(0)
      const json = JSON.parse(result.stdout) as Record<string, unknown>
      expect(json.CFBundleGetInfoString).toBe(`daybook launcher for ${input.home}`)
      expect(json.LSUIElement).toBe(true)
      expect(json.CFBundleExecutable).toBe('daybook')
      expect(json.CFBundleIdentifier).toBe('dsh-daybook.launcher.abcdef12')
    }
  })
})

describe('writeLauncherEntry', () => {
  it.each(['darwin', 'linux', 'win32'])('writes the %s entry once and rewrites it when the runtime moves', async (platform) => {
    const paths = daybookPaths(join(root, 'dsh'))
    await mkdir(paths.home, { recursive: true })
    const first = await writeLauncherEntry({ paths, executable: '/runtime/a/electron', platform, version: '0.1.0' })
    const expected = { darwin: join(paths.home, 'Daybook.app'), linux: join(paths.home, 'daybook.sh'), win32: join(paths.home, 'daybook.cmd') }[platform]
    expect(first).toEqual({ path: expected, written: true })
    expect((await writeLauncherEntry({ paths, executable: '/runtime/a/electron', platform, version: '0.1.0' })).written).toBe(false)
    const moved = await writeLauncherEntry({ paths, executable: '/runtime/b/electron', platform, version: '0.1.0' })
    expect(moved.written).toBe(true)
    const script = platform === 'darwin' ? join(first.path, 'Contents', 'MacOS', 'daybook') : first.path
    expect(await readFile(script, 'utf8')).toContain('/runtime/b/electron')
    if (posix && platform !== 'win32') {
      expect((await stat(script)).mode & 0o777).toBe(0o700)
      await chmod(script, 0o600)
      expect((await writeLauncherEntry({ paths, executable: '/runtime/b/electron', platform, version: '0.1.0' })).written).toBe(false)
      expect((await stat(script)).mode & 0o100).not.toBe(0)
    }
    if (platform === 'darwin') {
      const plist = await readFile(join(first.path, 'Contents', 'Info.plist'), 'utf8')
      expect(plist).toContain(`dsh-daybook.launcher.${await homeId(paths.home)}`)
    }
  })

  it('derives the bundle id from the real path of the home', async () => {
    const home = join(root, 'home')
    await mkdir(home)
    const id = await homeId(home)
    expect(id).toMatch(/^[0-9a-f]{8}$/)
    expect(await homeId(join(root, '.', 'home'))).toBe(id)
  })
})
