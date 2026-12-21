// 开机自启的登记（design-spec 5.6「开机自启」，D8，审查 SEC-15、API G-13）。设置里的开关，默认关闭。
//
// 登记的命令是 `<Electron 可执行文件> <home>/app/boot --daybook-home=<home> --daybook-launch=autostart`：
// 启动引导目录，任何时候都拿到最新的就绪副本（5.3）。登记名带数据目录 realpath 的 SHA-256 前 8 位 <h>，多个 DSH_HOME 不互相覆盖。
// - macOS：写 ~/Library/LaunchAgents/dsh-daybook.<h>.plist（Label 同名，RunAtLoad，全部值做 XML 转义），关闭时删除。
//   不用 app.setLoginItemSettings：它在 macOS 上登记的是正在运行的 App 包（官方 Electron.app），带不上引导目录这个参数。
// - Windows：app.setLoginItemSettings({ openAtLogin, name: 'dsh-daybook-<h>', args })，不传 path（默认就是 process.execPath）。
//   args 原样传，**不要自己加引号**。坑：Electron 的文档（electron.d.ts 里也是）还写着「Take care to wrap paths in quotes」，
//   design-spec 5.6 照着写了「每个参数自己加双引号」；但我们固定的 Electron 44.10.2 在 shell/browser/browser_win.cc 的
//   FormatCommandLineString 里已经对可执行文件和每个参数调用 AddQuoteForArg（shell/common/command_line_util_win.cc，
//   按 CommandLineToArgvW 的规则：含空格、反斜杠或引号时整段加引号，引号写成 \"，引号前和结尾的反斜杠加倍）。
//   再自己加一层，注册表里就成了带字面引号的参数，登录时 Electron 收到的 app 路径和 --daybook-home 都是错的，自启失效。
//   升级 Electron 时要重新核对这一点（单测按 AddQuoteForArg 的规则拼出注册表值再解析回来）。
// - Linux：写 $XDG_CONFIG_HOME（默认 ~/.config）/autostart/dsh-daybook-<h>.desktop，Exec 按 Desktop Entry 规范加引号、转义。
// 生成函数都是纯函数，单测用含空格、'、"、$、&、%、< 的路径核对解析结果。

import { createHash } from 'node:crypto'
import { mkdirSync, realpathSync, rmSync } from 'node:fs'
import { posix } from 'node:path'
import type { ErrorInfo } from '../../shared/errors.ts'
import { ARG_PREFIX, homeArgument } from './args.ts'
import { errnoCode, errorLine } from './infra/process.ts'
import { writeFileAtomic } from './perms.ts'

const BACKSLASH = String.fromCharCode(92)

/** <h>：数据目录 realpath 的 SHA-256 的前 8 位十六进制。 */
export function autostartHash(dataDirRealpath: string): string {
  return createHash('sha256').update(dataDirRealpath, 'utf8').digest('hex').slice(0, 8)
}

/** 取数据目录的 realpath；目录不存在等原因取不到时用原路径（只影响登记名，不影响能否启动）。 */
export function dataDirRealpath(home: string, realpath: (path: string) => string = p => realpathSync.native(p)): string {
  try {
    return realpath(home)
  } catch {
    return home
  }
}

export interface AutostartTarget {
  /** Electron 可执行文件（process.execPath）。 */
  electron: string
  /** 引导目录 <home>/app/boot。 */
  bootDir: string
  /** 数据目录 <home>。 */
  home: string
  /**
   * Linux 上这个实例是带 --no-sandbox 起来的（Host 的 companionArgs 或启动入口按 needsNoSandbox 判断后加的）。
   * 自启要沿用：下载来的 chrome-sandbox 不是 setuid root，Ubuntu 24.04 默认关了非特权用户命名空间时，
   * 不带这个开关 Electron 在沙箱检查时就中止，登录后小程序起不来，设置里的开关却显示已打开。
   */
  noSandbox?: boolean
}

/** 开机自启时 Electron 收到的参数（不含可执行文件本身）。 */
export function autostartArgs(target: AutostartTarget): string[] {
  const args = [target.bootDir, homeArgument(target.home), `${ARG_PREFIX.launch}autostart`]
  if (target.noSandbox === true) args.push('--no-sandbox')
  return args
}

// ───────────────────────────── macOS：LaunchAgent ─────────────────────────────

export function launchAgentLabel(hash: string): string {
  return `dsh-daybook.${hash}`
}

export function launchAgentPath(userHome: string, hash: string): string {
  return posix.join(userHome, 'Library', 'LaunchAgents', `${launchAgentLabel(hash)}.plist`)
}

/** plist（XML）里的文本转义。 */
export function xmlEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

/** XML 1.0 不允许的控制字符（制表、换行、回车之外的 C0）：路径里出现时没法写进 plist，直接拒绝。 */
function hasXmlInvalidChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return true
  }
  return false
}

export function renderLaunchAgentPlist(label: string, programArguments: readonly string[]): string {
  if ([label, ...programArguments].some(hasXmlInvalidChars)) throw new Error('EINVAL: control character in a LaunchAgent value')
  const args = programArguments.map(arg => `      <string>${xmlEscape(arg)}</string>`).join('\n')
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '  <dict>',
    '    <key>Label</key>',
    `    <string>${xmlEscape(label)}</string>`,
    '    <key>ProgramArguments</key>',
    '    <array>',
    args,
    '    </array>',
    '    <key>RunAtLoad</key>',
    '    <true/>',
    '    <key>ProcessType</key>',
    '    <string>Interactive</string>',
    '  </dict>',
    '</plist>',
    '',
  ].join('\n')
}

// ───────────────────────────── Windows：Run 注册表项 ─────────────────────────────

export function windowsLoginItemName(hash: string): string {
  return `dsh-daybook-${hash}`
}

export interface WindowsLoginItemSettings {
  openAtLogin: boolean
  name: string
  args: string[]
}

/**
 * app.setLoginItemSettings 的参数。不传 path：默认就是 process.execPath。args 原样给出：
 * Electron 44 自己给可执行文件和每个参数按 CommandLineToArgvW 的规则加引号（见文件头的坑），这里再加就成了两层。
 */
export function windowsLoginItemSettings(target: AutostartTarget, hash: string, openAtLogin: boolean): WindowsLoginItemSettings {
  return { openAtLogin, name: windowsLoginItemName(hash), args: autostartArgs(target) }
}

// ───────────────────────────── Linux：autostart .desktop ─────────────────────────────

export function desktopEntryPath(userHome: string, hash: string, xdgConfigHome?: string): string {
  const base = xdgConfigHome !== undefined && posix.isAbsolute(xdgConfigHome) ? xdgConfigHome : posix.join(userHome, '.config')
  return posix.join(base, 'autostart', `dsh-daybook-${hash}.desktop`)
}

/** Desktop Entry 规范里需要整段加引号的保留字符。 */
const DESKTOP_RESERVED = new Set([' ', '\t', '"', '\'', BACKSLASH, '>', '<', '~', '|', '&', ';', '$', '*', '?', '#', '(', ')', '`'])
/** 加引号后还要用反斜杠转义的字符。 */
const DESKTOP_QUOTED_ESCAPE = new Set(['"', '`', '$', BACKSLASH])

/**
 * Exec 键的一个参数（Desktop Entry 规范「The Exec key」）：
 * 1. 字面的 % 写成 %%（字段码转义）；
 * 2. 含保留字符时整段用双引号包住，引号内的 "、`、$、\ 前加反斜杠；
 * 3. Exec 是 string 类型的值，还要再套一层 string 转义：每个反斜杠写成两个（所以字面的反斜杠在文件里是四个）。
 * 换行等控制字符没法可靠表示，直接拒绝。
 */
export function desktopExecArg(arg: string): string {
  for (let i = 0; i < arg.length; i++) {
    if (arg.charCodeAt(i) < 0x20) throw new Error('EINVAL: control character in a desktop entry argument')
  }
  const percent = arg.replace(/%/g, '%%')
  let needsQuotes = percent === ''
  let inner = ''
  for (const ch of percent) {
    if (DESKTOP_RESERVED.has(ch)) needsQuotes = true
    inner += DESKTOP_QUOTED_ESCAPE.has(ch) ? BACKSLASH + ch : ch
  }
  const quoted = needsQuotes ? `"${inner}"` : percent
  return quoted.split(BACKSLASH).join(BACKSLASH + BACKSLASH)
}

export function renderDesktopEntry(command: readonly string[]): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=daybook',
    `Exec=${command.map(desktopExecArg).join(' ')}`,
    'Terminal=false',
    'NoDisplay=true',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n')
}

// ───────────────────────────── 登记与撤销 ─────────────────────────────

export interface AutostartDeps {
  platform: NodeJS.Platform
  /** 用户主目录（os.homedir()）。 */
  userHome: string
  env: Readonly<Record<string, string | undefined>>
  /** Windows：app.setLoginItemSettings。 */
  setLoginItemSettings?: (settings: WindowsLoginItemSettings) => void
  realpath?: (path: string) => string
}

export type AutostartResult = { ok: true; location: string } | { ok: false; error: ErrorInfo }

/**
 * 按开关登记或撤销开机自启。每次小程序启动时若开关是开的，按当前的 process.execPath 和引导目录重写一次（5.6）。
 * 失败返回 daybook/autostart/failed，detail 只有系统错误信息的第一行。
 */
export function applyAutostart(enabled: boolean, target: AutostartTarget, deps: AutostartDeps): AutostartResult {
  const hash = autostartHash(dataDirRealpath(target.home, deps.realpath))
  try {
    if (deps.platform === 'darwin') {
      const file = launchAgentPath(deps.userHome, hash)
      if (enabled) {
        mkdirSync(posix.dirname(file), { recursive: true })
        writeFileAtomic(file, renderLaunchAgentPlist(launchAgentLabel(hash), [target.electron, ...autostartArgs(target)]))
      } else {
        rmSync(file, { force: true })
      }
      return { ok: true, location: file }
    }
    if (deps.platform === 'win32') {
      if (deps.setLoginItemSettings === undefined) throw new Error('setLoginItemSettings is unavailable')
      const settings = windowsLoginItemSettings(target, hash, enabled)
      deps.setLoginItemSettings(settings)
      return { ok: true, location: settings.name }
    }
    const file = desktopEntryPath(deps.userHome, hash, deps.env.XDG_CONFIG_HOME)
    if (enabled) {
      mkdirSync(posix.dirname(file), { recursive: true })
      writeFileAtomic(file, renderDesktopEntry([target.electron, ...autostartArgs(target)]))
    } else {
      rmSync(file, { force: true })
    }
    return { ok: true, location: file }
  } catch (error) {
    const code = errnoCode(error)
    return { ok: false, error: { code: 'daybook/autostart/failed', detail: code ?? errorLine(error) } }
  }
}
