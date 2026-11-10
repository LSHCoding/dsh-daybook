// 小程序主进程的文案（design-spec 9.3、5.6、5.7、9.7、12）：菜单栏图标的菜单与状态、应用菜单、退出与会话核对的提示、
// 开机自启的询问与结果、与 dsh 的连接状态。界面（渲染进程）的文案在 ui.ts。中英两份键和占位符必须一致（测试检查）。
// 任务名等用户内容只作为占位符的值传进来显示，不进日志。

import { errorMessage } from './errors.ts'
import { defineStrings, makeT, type Locale } from './index.ts'
import type { ErrorInfo } from '../errors.ts'
import type { ConnectionState } from '../types.ts'

export const MAIN_STRINGS = defineStrings({
  // 菜单栏图标：提示文字按状态区分（N-08：形状之外也有文字）。
  'tray.tooltip.idle': 'daybook',
  'tray.tooltip.running': 'daybook · 计时中',
  'tray.tooltip.paused': 'daybook · 暂停中',
  'tray.tooltip.attention': 'daybook · 需要注意',
  // 菜单栏菜单（9.3）。
  'tray.capture': '快速记录',
  'tray.openMain': '打开主窗口',
  'tray.session.running': '当前会话：{task} · {duration}',
  'tray.session.paused': '已暂停：{task} · {duration}',
  'tray.session.reconcile': '需要核对：{task}',
  'tray.session.none': '没有进行中的会话',
  'tray.session.pause': '暂停',
  'tray.session.resume': '继续',
  'tray.session.end': '结束',
  'tray.session.openReconcile': '核对会话…',
  'tray.proposals': '待确认的行动建议（{count}）',
  'tray.proposals.none': '待确认的行动建议',
  'tray.openDsh': '打开 dsh',
  'tray.settings': '设置…',
  'tray.restart': '重启小窗',
  'tray.quit': '退出',
  // 菜单顶部「需要注意」的原因。
  'tray.attention.shortcutFailed': '快捷键 {shortcut} 没有注册成功',
  'tray.attention.shortcutConflict': '快捷键 {shortcut} 可能与系统快捷键冲突',
  'tray.attention.connection': '与 dsh 的连接异常：{reason}',
  'tray.attention.update': '有新版本，重启小窗以更新',
  'tray.attention.proposals': '{count} 条行动建议待确认',
  'tray.attention.reconcile': '有会话需要核对',
  'tray.attention.permissions': '数据目录的权限没能收紧',
  'tray.attention.dataError': '数据文件无法打开：{reason}',
  'tray.attention.discovery': 'dsh 暂时找不到小程序：连接信息没能写出',
  'tray.attention.renderer': '窗口界面出错，下次打开时重新载入',
  // macOS 应用菜单（5.7）。
  'menu.about': '关于 daybook',
  'menu.settings': '设置…',
  'menu.quit': '退出 daybook',
  'menu.edit': '编辑',
  'menu.window': '窗口',
  // 退出时还有会话（5.7，R-01）。
  'quit.title': '退出 daybook',
  'quit.message': '还有一个未结束的会话：{task}',
  'quit.detail': '可以现在结束它，也可以保持会话，下次启动时再核对这段时间。',
  'quit.endSession': '结束会话',
  'quit.keepSession': '保持会话，下次启动时核对',
  'quit.cancel': '取消',
  // 会话核对（9.7）的提醒。
  'reconcile.notice.title': '有会话需要核对',
  'reconcile.notice.startup': '上次退出时「{task}」还没有结束，请确认怎样记录这段时间。',
  'reconcile.notice.gap': '「{task}」从 {time} 起没有活动，请确认怎样记录这段时间。',
  'reconcile.notice.open': '核对',
  // 开机自启（5.6，Q6）。
  'autostart.ask.title': '登录时自动启动 daybook？',
  'autostart.ask.detail': '开启后，登录电脑时 daybook 会在菜单栏里运行，不需要先打开 dsh。之后可以在设置里更改。',
  'autostart.ask.enable': '开启',
  'autostart.ask.skip': '不用',
  'autostart.enabled': '已设置登录时自动启动',
  'autostart.enabledMac': '已设置登录时自动启动。macOS 会提示「已添加后台项目」，这是正常的。',
  'autostart.disabled': '已关闭登录时自动启动',
  'autostart.failed': '没能更改登录时自动启动：{reason}',
  // 与 dsh 的连接（A-05、9.4）。
  'connection.connected': '已连接',
  'connection.connectedTo': '已连接：{profile}',
  'connection.offline': 'dsh 未运行',
  'connection.connecting': '正在连接',
  'connection.error': '连接异常：{reason}',
  'connection.sendTarget': '将发送到：{profile} · {model}',
  'connection.sendTargetNoModel': '将发送到：{profile}',
  'connection.targetOffline': '将发送到：{profile}（不在线）',
  'connection.hostNewer': '有新版本，重启小窗以更新',
  'connection.hostOlder': '{profile} 的插件版本比小程序旧，请升级插件',
  // 版本更新（5.8）。
  'update.ready': '有新版本，重启小窗以更新',
  'update.restart': '重启小窗',
  // macOS 系统快捷键（com.apple.symbolichotkeys 的编号）的名称，取「系统设置 › 键盘快捷键」里的叫法（9.2）。
  // 只收常用的几项；不认识的编号显示为 hotkey.system，118–133 是「切换到桌面 N」。
  'hotkey.system': '系统快捷键',
  'hotkey.desktop': '切换到桌面 {n}',
  'hotkey.7': '将焦点移到菜单栏',
  'hotkey.8': '将焦点移到程序坞',
  'hotkey.9': '将焦点移到活跃窗口或下一个窗口',
  'hotkey.10': '将焦点移到窗口工具栏',
  'hotkey.11': '将焦点移到浮动窗口',
  'hotkey.12': '打开或关闭键盘访问',
  'hotkey.13': '更改 Tab 键移动焦点的方式',
  'hotkey.27': '将焦点移到下一个窗口',
  'hotkey.28': '将屏幕快照存储为文件',
  'hotkey.29': '将屏幕快照拷贝到剪贴板',
  'hotkey.30': '将所选区域的快照存储为文件',
  'hotkey.31': '将所选区域的快照拷贝到剪贴板',
  'hotkey.32': '调度中心',
  'hotkey.33': '应用程序窗口',
  'hotkey.36': '显示桌面',
  'hotkey.52': '打开或关闭程序坞隐藏',
  'hotkey.57': '将焦点移到状态菜单',
  'hotkey.59': '打开或关闭旁白',
  'hotkey.60': '选择上一个输入法',
  'hotkey.61': '选择“输入法”菜单中的下一个输入法',
  'hotkey.64': '显示“聚焦”搜索',
  'hotkey.65': '显示“访达”搜索窗口',
  'hotkey.79': '向左移动一个空间',
  'hotkey.81': '向右移动一个空间',
  'hotkey.98': '显示帮助菜单',
  'hotkey.160': '显示启动台',
  'hotkey.162': '显示辅助功能控制',
  'hotkey.175': '打开或关闭勿扰模式',
  'hotkey.184': '截屏和录制选项',
}, {
  'tray.tooltip.idle': 'daybook',
  'tray.tooltip.running': 'daybook · Running',
  'tray.tooltip.paused': 'daybook · Paused',
  'tray.tooltip.attention': 'daybook · Needs attention',
  'tray.capture': 'Quick note',
  'tray.openMain': 'Open main window',
  'tray.session.running': 'Current session: {task} · {duration}',
  'tray.session.paused': 'Paused: {task} · {duration}',
  'tray.session.reconcile': 'Needs review: {task}',
  'tray.session.none': 'No session in progress',
  'tray.session.pause': 'Pause',
  'tray.session.resume': 'Resume',
  'tray.session.end': 'End',
  'tray.session.openReconcile': 'Review session…',
  'tray.proposals': 'Suggestions to confirm ({count})',
  'tray.proposals.none': 'Suggestions to confirm',
  'tray.openDsh': 'Open dsh',
  'tray.settings': 'Settings…',
  'tray.restart': 'Restart daybook',
  'tray.quit': 'Quit',
  'tray.attention.shortcutFailed': 'Shortcut {shortcut} could not be registered',
  'tray.attention.shortcutConflict': 'Shortcut {shortcut} may conflict with a system shortcut',
  'tray.attention.connection': 'Problem connecting to dsh: {reason}',
  'tray.attention.update': 'A new version is ready. Restart daybook to update',
  'tray.attention.proposals': '{count} suggestions to confirm',
  'tray.attention.reconcile': 'A session needs review',
  'tray.attention.permissions': 'The data folder permissions could not be tightened',
  'tray.attention.dataError': 'The data file cannot be opened: {reason}',
  'tray.attention.discovery': 'dsh cannot find daybook right now: the connection file could not be written',
  'tray.attention.renderer': 'A window stopped working; it reloads the next time you open it',
  'menu.about': 'About daybook',
  'menu.settings': 'Settings…',
  'menu.quit': 'Quit daybook',
  'menu.edit': 'Edit',
  'menu.window': 'Window',
  'quit.title': 'Quit daybook',
  'quit.message': 'A session is still open: {task}',
  'quit.detail': 'End it now, or keep it and review this time the next time daybook starts.',
  'quit.endSession': 'End session',
  'quit.keepSession': 'Keep session, review next time',
  'quit.cancel': 'Cancel',
  'reconcile.notice.title': 'A session needs review',
  'reconcile.notice.startup': '"{task}" was still open when daybook last quit. Choose how to record this time.',
  'reconcile.notice.gap': '"{task}" has had no activity since {time}. Choose how to record this time.',
  'reconcile.notice.open': 'Review',
  'autostart.ask.title': 'Start daybook when you log in?',
  'autostart.ask.detail': 'daybook will run in the menu bar after you log in, without opening dsh first. You can change this in Settings.',
  'autostart.ask.enable': 'Turn on',
  'autostart.ask.skip': 'Not now',
  'autostart.enabled': 'daybook will start when you log in',
  'autostart.enabledMac': 'daybook will start when you log in. macOS may show "Background Items Added"; that is expected.',
  'autostart.disabled': 'daybook will no longer start when you log in',
  'autostart.failed': 'Could not change start at login: {reason}',
  'connection.connected': 'Connected',
  'connection.connectedTo': 'Connected: {profile}',
  'connection.offline': 'dsh is not running',
  'connection.connecting': 'Connecting',
  'connection.error': 'Connection problem: {reason}',
  'connection.sendTarget': 'Will send to: {profile} · {model}',
  'connection.sendTargetNoModel': 'Will send to: {profile}',
  'connection.targetOffline': 'Will send to: {profile} (offline)',
  'connection.hostNewer': 'A new version is ready. Restart daybook to update',
  'connection.hostOlder': 'The plugin in {profile} is older than daybook. Update the plugin',
  'update.ready': 'A new version is ready. Restart daybook to update',
  'update.restart': 'Restart daybook',
  'hotkey.system': 'a system shortcut',
  'hotkey.desktop': 'Switch to Desktop {n}',
  'hotkey.7': 'Move focus to the menu bar',
  'hotkey.8': 'Move focus to the Dock',
  'hotkey.9': 'Move focus to active or next window',
  'hotkey.10': 'Move focus to window toolbar',
  'hotkey.11': 'Move focus to floating window',
  'hotkey.12': 'Turn keyboard access on or off',
  'hotkey.13': 'Change the way Tab moves focus',
  'hotkey.27': 'Move focus to next window',
  'hotkey.28': 'Save picture of screen as a file',
  'hotkey.29': 'Copy picture of screen to the clipboard',
  'hotkey.30': 'Save picture of selected area as a file',
  'hotkey.31': 'Copy picture of selected area to the clipboard',
  'hotkey.32': 'Mission Control',
  'hotkey.33': 'Application windows',
  'hotkey.36': 'Show Desktop',
  'hotkey.52': 'Turn Dock hiding on/off',
  'hotkey.57': 'Move focus to status menus',
  'hotkey.59': 'Turn VoiceOver on or off',
  'hotkey.60': 'Select the previous input source',
  'hotkey.61': 'Select next source in Input menu',
  'hotkey.64': 'Show Spotlight search',
  'hotkey.65': 'Show Finder search window',
  'hotkey.79': 'Move left a space',
  'hotkey.81': 'Move right a space',
  'hotkey.98': 'Show Help menu',
  'hotkey.160': 'Show Launchpad',
  'hotkey.162': 'Show Accessibility controls',
  'hotkey.175': 'Turn Do Not Disturb on/off',
  'hotkey.184': 'Screenshot and recording options',
})

export type MainStringKey = keyof typeof MAIN_STRINGS.zh

export const tMain = makeT(MAIN_STRINGS)

export function isMainStringKey(key: string): key is MainStringKey {
  return Object.hasOwn(MAIN_STRINGS.zh, key)
}

/** 118–133 是「切换到桌面 1」到「切换到桌面 16」。 */
const DESKTOP_FIRST_ID = 118
const DESKTOP_LAST_ID = 133

/** macOS 系统快捷键的显示名（快捷键冲突提示的 detail，配置页和设置页按 {name} 显示）。 */
export function systemHotkeyName(locale: Locale, id: number): string {
  const key = `hotkey.${id}`
  if (isMainStringKey(key)) return tMain(locale, key)
  if (id >= DESKTOP_FIRST_ID && id <= DESKTOP_LAST_ID) return tMain(locale, 'hotkey.desktop', { n: id - DESKTOP_FIRST_ID + 1 })
  return tMain(locale, 'hotkey.system')
}

/** 连接状态的显示文字：连接异常时附上原因（错误码的可读文案）。 */
export function connectionLabel(locale: Locale, state: ConnectionState, error: ErrorInfo | null): string {
  switch (state) {
    case 'connected':
      return tMain(locale, 'connection.connected')
    case 'connecting':
      return tMain(locale, 'connection.connecting')
    case 'offline':
      return tMain(locale, 'connection.offline')
    case 'error':
      return tMain(locale, 'connection.error', { reason: errorMessage(locale, error ?? { code: 'daybook/internal' }) })
  }
}
