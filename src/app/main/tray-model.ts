// 菜单栏图标和菜单的内容（design-spec 9.3，需求 A-04、N-08）。这里只算「显示什么」（纯函数），
// 由主进程的 Electron 适配层转成 Tray 和 Menu；状态变化时整份重建（各平台刷新托盘菜单的方式不同，重建最稳，N-09）。
// 结构参照 dsh-promptx 的 src/app/main/tray-model.ts（同一维护者，MIT）。
//
// 图标四种状态用形状区分：空闲（空心圆环）、计时中（实心圆）、暂停中（圆环内两竖）、需要注意（右上角加一个点，可与前三种叠加）。
// 待核对的会话按暂停处理（9.7），同时算「需要注意」。
// 「需要注意」的来源：快捷键没登记上或可能冲突；与 dsh 的连接异常（认证失败、协议不兼容）；有新版本等待重启；
// 有待确认的行动建议；有待核对的会话；数据文件打不开、数据目录权限没收紧、发现文件写不出、窗口界面反复崩溃。
// dsh 正常退出只显示「dsh 未运行」，不算需要注意（需求覆盖审查 7）。

import { formatAccelerator } from '../../shared/accelerator.ts'
import type { ErrorInfo } from '../../shared/errors.ts'
import { errorMessage } from '../../shared/i18n/errors.ts'
import type { Locale } from '../../shared/i18n/index.ts'
import { tMain } from '../../shared/i18n/main.ts'
import type { ConnectionState, ShortcutStatus } from '../../shared/types.ts'

export type TrayIconState = 'idle' | 'running' | 'paused'

export type TrayAction =
  | 'capture'
  | 'open-main'
  | 'session-pause'
  | 'session-resume'
  | 'session-end'
  | 'session-reconcile'
  | 'proposals'
  | 'open-dsh'
  | 'settings'
  | 'restart'
  | 'quit'

export type TrayItem =
  | { kind: 'status'; label: string }
  | { kind: 'separator' }
  | {
    kind: 'action'
    action: TrayAction
    label: string
    /** 菜单项右侧显示的快捷键（Electron 加速键写法，只显示不登记）；没有时为 null。 */
    accelerator: string | null
  }
  | { kind: 'submenu'; label: string; items: TrayItem[] }

export interface TrayModel {
  icon: TrayIconState
  attention: boolean
  tooltip: string
  items: TrayItem[]
}

export interface TraySession {
  taskTitle: string
  status: 'running' | 'paused'
  /** 累计时长（各运行区间之和）。 */
  durationMs: number
  pending: boolean
}

export interface TrayInput {
  locale: Locale
  platform: string
  shortcuts: readonly ShortcutStatus[]
  /** 正在生效的全局快捷键（显示在菜单项旁）；没有登记上时为 null。 */
  accelerators: { capture: string | null; main: string | null }
  session: TraySession | null
  connection: ConnectionState
  connectionError: ErrorInfo | null
  updateAvailable: boolean
  pendingProposals: number
  dataError: ErrorInfo | null
  permissionsProblem: boolean
  discoveryProblem: boolean
  rendererProblem: boolean
}

/** 菜单里的时长：「00:42」（时:分）。超过 99 小时照实写小时数。 */
export function formatClock(ms: number): string {
  const totalMinutes = Math.max(0, Math.floor(ms / 60_000))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
}

/** 快捷键的问题：没登记上、退回了旧组合（新组合没登记上）、可能和系统快捷键冲突。 */
function shortcutReasons(input: TrayInput): string[] {
  const reasons: string[] = []
  for (const status of input.shortcuts) {
    if (status.accelerator === '' && status.error === undefined) continue
    if (!status.registered || status.error !== undefined) {
      // 退回旧组合时 error.detail 是没登记上的新组合（shortcuts.ts 的约定）。
      const failed = status.registered ? (status.error?.detail ?? status.accelerator) : status.accelerator
      reasons.push(tMain(input.locale, 'tray.attention.shortcutFailed', { shortcut: formatAccelerator(failed, input.platform) }))
    } else if (status.warning !== undefined) {
      reasons.push(tMain(input.locale, 'tray.attention.shortcutConflict', { shortcut: formatAccelerator(status.accelerator, input.platform) }))
    }
  }
  return reasons
}

/** 菜单顶部「需要注意」的原因（也给设置页、配置页之外的入口一个说明）。没有时为空。 */
export function attentionReasons(input: TrayInput): string[] {
  const { locale } = input
  const reasons = shortcutReasons(input)
  if (input.connection === 'error') {
    reasons.push(tMain(locale, 'tray.attention.connection', { reason: errorMessage(locale, input.connectionError ?? { code: 'daybook/internal' }) }))
  }
  if (input.session?.pending === true) reasons.push(tMain(locale, 'tray.attention.reconcile'))
  if (input.updateAvailable) reasons.push(tMain(locale, 'tray.attention.update'))
  if (input.pendingProposals > 0) reasons.push(tMain(locale, input.pendingProposals === 1 && locale === 'en' ? 'tray.attention.proposals.one' : 'tray.attention.proposals', { count: input.pendingProposals }))
  if (input.dataError !== null) reasons.push(tMain(locale, 'tray.attention.dataError', { reason: errorMessage(locale, input.dataError) }))
  if (input.permissionsProblem) reasons.push(tMain(locale, 'tray.attention.permissions'))
  if (input.discoveryProblem) reasons.push(tMain(locale, 'tray.attention.discovery'))
  if (input.rendererProblem) reasons.push(tMain(locale, 'tray.attention.renderer'))
  return reasons
}

function iconOf(session: TraySession | null): TrayIconState {
  if (session === null) return 'idle'
  return session.status === 'running' && !session.pending ? 'running' : 'paused'
}

function sessionItem(input: TrayInput): TrayItem {
  const { locale, session } = input
  if (session === null) return { kind: 'status', label: tMain(locale, 'tray.session.none') }
  if (session.pending) {
    return { kind: 'action', action: 'session-reconcile', label: tMain(locale, 'tray.session.reconcile', { task: session.taskTitle }), accelerator: null }
  }
  const duration = formatClock(session.durationMs)
  const end: TrayItem = { kind: 'action', action: 'session-end', label: tMain(locale, 'tray.session.end'), accelerator: null }
  if (session.status === 'running') {
    return {
      kind: 'submenu',
      label: tMain(locale, 'tray.session.running', { task: session.taskTitle, duration }),
      items: [{ kind: 'action', action: 'session-pause', label: tMain(locale, 'tray.session.pause'), accelerator: null }, end],
    }
  }
  return {
    kind: 'submenu',
    label: tMain(locale, 'tray.session.paused', { task: session.taskTitle, duration }),
    items: [{ kind: 'action', action: 'session-resume', label: tMain(locale, 'tray.session.resume'), accelerator: null }, end],
  }
}

export function buildTrayModel(input: TrayInput): TrayModel {
  const { locale } = input
  const reasons = attentionReasons(input)
  const attention = reasons.length > 0
  const icon = iconOf(input.session)
  let tooltip = tMain(locale, 'tray.tooltip.idle')
  if (attention) tooltip = tMain(locale, 'tray.tooltip.attention')
  else if (icon === 'running') tooltip = tMain(locale, 'tray.tooltip.running')
  else if (icon === 'paused') tooltip = tMain(locale, 'tray.tooltip.paused')

  const items: TrayItem[] = []
  if (attention) {
    for (const label of reasons) items.push({ kind: 'status', label })
    items.push({ kind: 'separator' })
  }
  items.push(
    { kind: 'action', action: 'capture', label: tMain(locale, 'tray.capture'), accelerator: input.accelerators.capture },
    { kind: 'action', action: 'open-main', label: tMain(locale, 'tray.openMain'), accelerator: input.accelerators.main },
    { kind: 'separator' },
    sessionItem(input),
    // 「待确认的行动建议」是固定的菜单项（9.3、A-04）：有建议时才带数量，没有时也在，点开进入主窗口的待确认页。
    {
      kind: 'action',
      action: 'proposals',
      label: input.pendingProposals > 0 ? tMain(locale, 'tray.proposals', { count: input.pendingProposals }) : tMain(locale, 'tray.proposals.none'),
      accelerator: null,
    },
    { kind: 'separator' },
    { kind: 'action', action: 'open-dsh', label: tMain(locale, 'tray.openDsh'), accelerator: null },
    { kind: 'action', action: 'settings', label: tMain(locale, 'tray.settings'), accelerator: null },
    { kind: 'action', action: 'restart', label: tMain(locale, 'tray.restart'), accelerator: null },
    { kind: 'action', action: 'quit', label: tMain(locale, 'tray.quit'), accelerator: null },
  )
  return { icon, attention, tooltip, items }
}

/** 图标文件名（assets/tray/，由 scripts/generate-tray-icons.py 生成）：macOS 用模板图（系统按菜单栏明暗着色）。 */
export function trayIconFile(icon: TrayIconState, attention: boolean, platform: string): string {
  return `tray-${icon}${attention ? '-attention' : ''}${platform === 'darwin' ? 'Template' : ''}.png`
}
