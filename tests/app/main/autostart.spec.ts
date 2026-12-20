import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseArgs } from '../../../src/app/main/args.ts'
import {
  applyAutostart, autostartArgs, autostartHash, desktopEntryPath, desktopExecArg, launchAgentLabel, launchAgentPath,
  renderDesktopEntry, renderLaunchAgentPlist, windowsLoginItemName, windowsLoginItemSettings, xmlEscape,
  type AutostartTarget, type WindowsLoginItemSettings,
} from '../../../src/app/main/autostart.ts'
import { parseWindowsCommandLine } from '../../../src/app/main/instance.ts'
import { trapProcessErrors, useTempDir } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('autostart')

const BS = String.fromCharCode(92)
/** 审查 SEC-15：路径里有空格、'、"、$、&、%、< 时，各平台解析出来的参数必须和原值一致。 */
const NASTY = ` it's "q" $HOME & 100% <tag> \`x\` ${BS}n`

function target(base: string): AutostartTarget {
  const home = `${base}/da ta${NASTY}`
  return { electron: `${base}/Electron${NASTY}.app/Contents/MacOS/Electron`, bootDir: `${home}/app/boot`, home }
}

// ───────────── 测试用的解析器：按各自的规范把生成的内容解回参数，和原值比较 ─────────────

function xmlUnescape(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, '\'').replace(/&amp;/g, '&')
}

function plistStrings(xml: string): string[] {
  return [...xml.matchAll(/<string>([^<]*)<\/string>/g)].map(m => xmlUnescape(m[1] ?? ''))
}

/**
 * Electron 44.10.2 的 AddQuoteForArg（shell/common/command_line_util_win.cc）原样移植：含空格、反斜杠或引号时整段加引号，
 * 引号写成反斜杠加引号，紧挨引号和结尾的那串反斜杠加倍；都不含时原样返回。
 */
function addQuoteForArg(arg: string): string {
  if (!arg.includes(' ') && !arg.includes(BS) && !arg.includes('"')) return arg
  let out = '"'
  for (let i = 0; i < arg.length; i++) {
    const ch = arg.charAt(i)
    if (ch === BS) {
      let end = i + 1
      while (end < arg.length && arg.charAt(end) === BS) end++
      const run = end - i
      out += BS.repeat(end === arg.length || arg.charAt(end) === '"' ? run * 2 : run)
      i = end - 1
    } else if (ch === '"') {
      out += `${BS}"`
    } else {
      out += ch
    }
  }
  return `${out}"`
}

/** Electron 44.10.2 的 FormatCommandLineString（shell/browser/browser_win.cc）：可执行文件和每个参数各自 AddQuoteForArg，空格连接。 */
function registryValue(exe: string, args: readonly string[]): string {
  return [exe, ...args].map(addQuoteForArg).join(' ')
}

/** Desktop Entry 的 Exec：先按 string 值的规则反转义，再按引号规则拆参数，最后 %% → %。 */
function parseDesktopExec(value: string): string[] {
  let unescaped = ''
  for (let i = 0; i < value.length; i++) {
    const ch = value.charAt(i)
    if (ch === BS) {
      const next = value.charAt(i + 1)
      const map: Record<string, string> = { s: ' ', n: '\n', t: '\t', r: '\r', [BS]: BS }
      if (next in map) {
        unescaped += map[next] ?? ''
        i++
        continue
      }
    }
    unescaped += ch
  }
  const args: string[] = []
  let i = 0
  while (i < unescaped.length) {
    while (unescaped.charAt(i) === ' ') i++
    if (i >= unescaped.length) break
    let arg = ''
    if (unescaped.charAt(i) === '"') {
      i++
      while (i < unescaped.length && unescaped.charAt(i) !== '"') {
        if (unescaped.charAt(i) === BS && '"`$\\'.includes(unescaped.charAt(i + 1))) i++
        arg += unescaped.charAt(i)
        i++
      }
      i++
    } else {
      while (i < unescaped.length && unescaped.charAt(i) !== ' ') arg += unescaped.charAt(i++)
    }
    args.push(arg.replace(/%%/g, '%'))
  }
  return args
}

describe('登记名', () => {
  it('<h> 是数据目录 realpath 的 SHA-256 前 8 位；不同数据目录不同', () => {
    expect(autostartHash('/Users/x/.dsh/daybook')).toMatch(/^[0-9a-f]{8}$/)
    expect(autostartHash('/Users/x/.dsh/daybook')).toBe(autostartHash('/Users/x/.dsh/daybook'))
    expect(autostartHash('/Users/x/.dsh/daybook')).not.toBe(autostartHash('/Users/x/.dsh-work/daybook'))
    expect(launchAgentLabel('1a2b3c4d')).toBe('dsh-daybook.1a2b3c4d')
    expect(windowsLoginItemName('1a2b3c4d')).toBe('dsh-daybook-1a2b3c4d')
    expect(launchAgentPath('/Users/x', '1a2b3c4d')).toBe('/Users/x/Library/LaunchAgents/dsh-daybook.1a2b3c4d.plist')
  })

  it('参数：引导目录、--daybook-home=<home>、--daybook-launch=autostart', () => {
    expect(autostartArgs({ electron: '/E', bootDir: '/h/app/boot', home: '/h' })).toEqual(['/h/app/boot', '--daybook-home=/h', '--daybook-launch=autostart'])
  })
})

describe('--no-sandbox 沿用', () => {
  it('noSandbox 为 true 时追加在最后；其余情况不带', () => {
    const base = { electron: '/E', bootDir: '/h/app/boot', home: '/h' }
    expect(autostartArgs({ ...base, noSandbox: true })).toEqual(['/h/app/boot', '--daybook-home=/h', '--daybook-launch=autostart', '--no-sandbox'])
    expect(autostartArgs({ ...base, noSandbox: false })).not.toContain('--no-sandbox')
  })

  it('Linux 的 .desktop Exec 行带 --no-sandbox，解析回来与原值一致', () => {
    const t = { ...target('/home/x'), noSandbox: true }
    const entry = renderDesktopEntry([t.electron, ...autostartArgs(t)])
    const exec = /^Exec=(.*)$/m.exec(entry)?.[1] ?? ''
    expect(parseDesktopExec(exec).at(-1)).toBe('--no-sandbox')
  })
})

describe('macOS LaunchAgent', () => {
  it('全部值做 XML 转义，解析回来与原值一致', () => {
    const t = target('/Users/x')
    const xml = renderLaunchAgentPlist(launchAgentLabel('1a2b3c4d'), [t.electron, ...autostartArgs(t)])
    expect(plistStrings(xml)).toEqual(['dsh-daybook.1a2b3c4d', t.electron, ...autostartArgs(t), 'Interactive'])
    expect(xml).toContain('<key>RunAtLoad</key>\n    <true/>')
    expect(xml).not.toContain('<tag>')
    expect(xmlEscape('<a href="x">\'&\'</a>')).toBe('&lt;a href=&quot;x&quot;&gt;&apos;&amp;&apos;&lt;/a&gt;')
  })

  it('控制字符写不进 plist，直接拒绝', () => {
    expect(() => renderLaunchAgentPlist('l', [`/a${String.fromCharCode(1)}b`])).toThrow()
  })
})

describe('Windows 登记（setLoginItemSettings）', () => {
  const base = `C:${BS}Users${BS}x`
  const home = `${base}${BS}da ta 'q' $H & 100% <t> ${BS}`
  const t: AutostartTarget = { electron: `${base}${BS}rt dir${BS}electron.exe`, bootDir: `${home}${BS}app${BS}boot`, home }

  it('args 原样交给 Electron；按 Electron 44 自己加引号的拼法写出的注册表值，解析回来与原值一致、能启动', () => {
    const settings = windowsLoginItemSettings(t, '1a2b3c4d', true)
    expect(settings.name).toBe('dsh-daybook-1a2b3c4d')
    expect(settings.openAtLogin).toBe(true)
    expect('path' in settings).toBe(false)
    expect(settings.args).toEqual(autostartArgs(t))
    const argv = parseWindowsCommandLine(registryValue(t.electron, settings.args))
    expect(argv).toEqual([t.electron, ...autostartArgs(t)])
    expect(parseArgs(argv, 'win32')).toMatchObject({ ok: true, args: { launch: 'autostart', homeArg: `--daybook-home=${home}` } })
  })

  it('自己先加一层引号时 Electron 会再引一次：登录时拿到带字面引号的参数，--daybook-home 丢失（修掉的坑）', () => {
    const preQuoted = autostartArgs(t).map(arg => `"${arg}"`)
    const argv = parseWindowsCommandLine(registryValue(t.electron, preQuoted))
    expect(argv[1]).toBe(`"${t.bootDir}"`)
    expect(parseArgs(argv, 'win32')).toMatchObject({ ok: false, problem: 'missing-home' })
  })

  it('测试里的 AddQuoteForArg 移植和 CommandLineToArgvW 的解析互为逆运算（结尾反斜杠、引号、UNC 路径）', () => {
    for (const value of [`C:${BS}dir${BS}`, 'a"b', `a${BS}"b`, `${BS}${BS}server${BS}share${BS}`, 'plain', 'a b', `x${BS}${BS}y`]) {
      expect(parseWindowsCommandLine(`p ${addQuoteForArg(value)}`)).toEqual(['p', value])
    }
    expect(addQuoteForArg('plain')).toBe('plain')
    expect(addQuoteForArg(`C:${BS}a b${BS}`)).toBe(`"C:${BS}a b${BS}${BS}"`)
  })
})

describe('Linux autostart .desktop', () => {
  it('Exec 按 Desktop Entry 规范加引号、转义，% 写成 %%；解析回来与原值一致', () => {
    const t = target('/home/x')
    const entry = renderDesktopEntry([t.electron, ...autostartArgs(t)])
    const exec = /^Exec=(.*)$/m.exec(entry)?.[1] ?? ''
    expect(parseDesktopExec(exec)).toEqual([t.electron, ...autostartArgs(t)])
    expect(entry).toContain('Type=Application')
    expect(entry).toContain('X-GNOME-Autostart-enabled=true')
  })

  it('规范里的例子：字面的 $ 是 \\\\$，字面的反斜杠是四个', () => {
    expect(desktopExecArg('a$b')).toBe(`"a${BS}${BS}$b"`)
    expect(desktopExecArg(`a${BS}b`)).toBe(`"a${BS}${BS}${BS}${BS}b"`)
    expect(desktopExecArg('100%')).toBe('100%%')
    expect(desktopExecArg('plain')).toBe('plain')
    expect(desktopExecArg('')).toBe('""')
    expect(() => desktopExecArg('a\nb')).toThrow()
  })

  it('位置：$XDG_CONFIG_HOME/autostart，没有时 ~/.config/autostart', () => {
    expect(desktopEntryPath('/home/x', '1a2b3c4d')).toBe('/home/x/.config/autostart/dsh-daybook-1a2b3c4d.desktop')
    expect(desktopEntryPath('/home/x', '1a2b3c4d', '/cfg')).toBe('/cfg/autostart/dsh-daybook-1a2b3c4d.desktop')
    expect(desktopEntryPath('/home/x', '1a2b3c4d', 'relative')).toBe('/home/x/.config/autostart/dsh-daybook-1a2b3c4d.desktop')
  })
})

describe('applyAutostart', () => {
  it.skipIf(process.platform === 'win32')('macOS：开启时写 plist（0600），关闭时删除', () => {
    const user = join(tempDir(), 'user')
    const home = join(tempDir(), 'home')
    const t = { electron: '/E', bootDir: `${home}/app/boot`, home }
    const on = applyAutostart(true, t, { platform: 'darwin', userHome: user, env: {}, realpath: p => p })
    const file = launchAgentPath(user, autostartHash(home))
    expect(on).toEqual({ ok: true, location: file })
    expect(plistStrings(readFileSync(file, 'utf8'))).toContain(`--daybook-home=${home}`)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(applyAutostart(false, t, { platform: 'darwin', userHome: user, env: {}, realpath: p => p })).toEqual({ ok: true, location: file })
    expect(existsSync(file)).toBe(false)
  })

  it('Linux：写到 autostart 目录，关闭时删除', () => {
    const user = join(tempDir(), 'user')
    const t = { electron: '/E', bootDir: '/h/app/boot', home: '/h' }
    const result = applyAutostart(true, t, { platform: 'linux', userHome: user, env: {}, realpath: p => p })
    const file = desktopEntryPath(user, autostartHash('/h'))
    expect(result).toEqual({ ok: true, location: file })
    expect(readFileSync(file, 'utf8')).toContain('Exec=/E /h/app/boot --daybook-home=/h --daybook-launch=autostart')
    applyAutostart(false, t, { platform: 'linux', userHome: user, env: {}, realpath: p => p })
    expect(existsSync(file)).toBe(false)
  })

  it('Windows：交给 setLoginItemSettings，开关都带同一个名字', () => {
    const calls: WindowsLoginItemSettings[] = []
    const deps = { platform: 'win32' as const, userHome: 'C:', env: {}, realpath: (p: string) => p, setLoginItemSettings: (s: WindowsLoginItemSettings) => calls.push(s) }
    const t = { electron: 'C:\\E\\electron.exe', bootDir: 'C:\\h\\app\\boot', home: 'C:\\h' }
    expect(applyAutostart(true, t, deps)).toEqual({ ok: true, location: `dsh-daybook-${autostartHash('C:\\h')}` })
    applyAutostart(false, t, deps)
    expect(calls.map(c => [c.openAtLogin, c.name])).toEqual([[true, `dsh-daybook-${autostartHash('C:\\h')}`], [false, `dsh-daybook-${autostartHash('C:\\h')}`]])
  })

  it.skipIf(process.platform === 'win32')('写不进去时返回 daybook/autostart/failed，detail 只带系统错误码', () => {
    const blocker = join(tempDir(), 'blocker')
    writeFileSync(blocker, '')
    const t = { electron: '/E', bootDir: '/h/app/boot', home: '/h' }
    const result = applyAutostart(true, t, { platform: 'linux', userHome: '/h', env: { XDG_CONFIG_HOME: join(blocker, 'cfg') }, realpath: p => p })
    expect(result).toEqual({ ok: false, error: { code: 'daybook/autostart/failed', detail: 'ENOTDIR' } })
  })

  it('Windows 上拿不到 setLoginItemSettings 时报错', () => {
    const t = { electron: 'C:\\E\\electron.exe', bootDir: 'C:\\h\\app\\boot', home: 'C:\\h' }
    expect(applyAutostart(true, t, { platform: 'win32', userHome: 'C:', env: {}, realpath: p => p }))
      .toEqual({ ok: false, error: { code: 'daybook/autostart/failed', detail: 'setLoginItemSettings is unavailable' } })
  })
})
