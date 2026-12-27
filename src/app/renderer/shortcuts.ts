// 小程序内的快捷键（需求 S-02，design-spec 9.9）：只在窗口有焦点时有效，V0.1.0 用固定键位。
// 写法沿用 Electron 加速键（与全局快捷键一致），显示时交给 shared/accelerator.ts 的 formatAccelerator。
// 匹配与显示改编自 dsh-promptx 的 src/app/renderer/shortcuts.ts（同一维护者，MIT），加上了数字键与方括号。

import { formatAccelerator, physicalShortcutKey } from '../../shared/accelerator.ts'

export type MainCommand = 'search' | 'newTask' | 'threeDayView' | 'weekView' | 'monthView' | 'prev' | 'next' | 'today' | 'toggleTimer' | 'newEntry' | 'back' | 'undo' | 'toggleTodo' | 'say' | 'dayView'

/** 主窗口的固定键位（S-02 的表）。Windows、Linux 上 CommandOrControl 是 Ctrl。 */
export const MAIN_SHORTCUTS: Readonly<Record<MainCommand, string>> = {
  search: 'CommandOrControl+F',
  newTask: 'CommandOrControl+N',
  weekView: 'CommandOrControl+1',
  monthView: 'CommandOrControl+2',
  threeDayView: 'CommandOrControl+3',
  prev: 'CommandOrControl+[',
  next: 'CommandOrControl+]',
  today: 'CommandOrControl+T',
  toggleTimer: 'CommandOrControl+Shift+S',
  newEntry: 'CommandOrControl+Shift+N',
  // V0.1.2：「‹ 返回」（spec 4.11）。避开日历占用的 ⌘[ ⌘]。
  back: 'CommandOrControl+Alt+Left',
  // V0.1.2：点最新一个带「撤销」的提示气泡（spec 4.22）。焦点在输入框里时不拦，文字编辑的撤销照常。
  undo: 'CommandOrControl+Z',
  // V0.1.2：开关周视图的待办栏（spec 5.1）。
  toggleTodo: 'CommandOrControl+Shift+T',
  // V0.1.9：说一句（聚焦「今天」的输入框，别的页面在底部浮出来）；到「今天」。
  say: 'CommandOrControl+J',
  dayView: 'CommandOrControl+0',
}

/** 对话输入框里的键（V0.1.9 box-spec 2），主窗口、浮窗、小窗一样：↩ 是换行。send 在框里有字时发送，空着、有预览时写入。 */
export const TALK_SHORTCUTS = {
  send: 'CommandOrControl+Enter',
  note: 'CommandOrControl+Alt+Enter',
} as const

export type CaptureCommand = 'save' | 'picker' | 'hide'

/** 快速记录小窗的固定键位（R-02）。 */
export const CAPTURE_SHORTCUTS: Readonly<Record<CaptureCommand, string>> = {
  save: 'CommandOrControl+Enter',
  picker: 'CommandOrControl+K',
  hide: 'Escape',
}

/** 各应用通用的编辑、窗口类快捷键（⌘C ⌘V 之类）。全局登记会把它们在所有应用里吞掉。 */
const COMMON_SHORTCUTS: readonly string[] = ['C', 'V', 'X', 'Z', 'A', 'Q', 'W', 'N', 'S', 'T', 'P', 'F', 'O', 'H', 'M'].map(key => `CommandOrControl+${key}`)

/**
 * 这个组合会不会撞上窗口内快捷键（MAIN_SHORTCUTS、CAPTURE_SHORTCUTS）或各应用通用的 ⌘C、⌘N 之类。
 * 全局热键比前台应用先收到按键：录成这些组合，daybook 自己的同名快捷键和别的应用里的同一组键都会失效，所以设置里不让录。
 * 按物理按键比（CommandOrControl+N 和 Command+N 是同一组键）；Enter、Esc 之类全局快捷键本来录不了的主键不参与。
 */
export function isReservedShortcut(accelerator: string, platform: string): boolean {
  const key = physicalShortcutKey(accelerator, platform)
  if (key === null) return false
  return [...Object.values(MAIN_SHORTCUTS), ...Object.values(CAPTURE_SHORTCUTS), ...COMMON_SHORTCUTS]
    .some(reserved => physicalShortcutKey(reserved, platform) === key)
}

/** 匹配用到的键盘事件字段（DOM KeyboardEvent 的子集，测试里可以直接传对象）。 */
export interface ShortcutKeyEvent {
  key: string
  code: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
}

interface ParsedShortcut {
  /** CommandOrControl：macOS 上是 ⌘，其他平台是 Ctrl。 */
  mod: boolean
  ctrl: boolean
  alt: boolean
  shift: boolean
  meta: boolean
  key: string
}

function parse(accelerator: string): ParsedShortcut | null {
  if (accelerator.trim() === '') return null
  const parsed: ParsedShortcut = { mod: false, ctrl: false, alt: false, shift: false, meta: false, key: '' }
  for (const part of accelerator.split('+').map(token => token.trim().toLowerCase())) {
    if (part === 'commandorcontrol' || part === 'cmdorctrl') parsed.mod = true
    else if (part === 'control' || part === 'ctrl') parsed.ctrl = true
    else if (part === 'alt' || part === 'option') parsed.alt = true
    else if (part === 'shift') parsed.shift = true
    else if (part === 'command' || part === 'cmd' || part === 'super' || part === 'meta') parsed.meta = true
    else parsed.key = part
  }
  return parsed.key === '' ? null : parsed
}

const CODE_FOR_PUNCTUATION: Readonly<Record<string, string>> = { '[': 'BracketLeft', ']': 'BracketRight' }

function keyMatches(event: ShortcutKeyEvent, key: string): boolean {
  if (key === 'enter') return event.key === 'Enter'
  if (key === 'escape' || key === 'esc') return event.key === 'Escape'
  if (key === 'left') return event.key === 'ArrowLeft'
  if (event.key.toLowerCase() === key) return true
  // ⌥、⇧ 和输入法会改变 e.key（⌥K 是「˚」，⇧S 是「S」，⇧1 是「!」），再按物理键位比一次。
  if (/^[a-z]$/.test(key)) return event.code === `Key${key.toUpperCase()}`
  if (/^[0-9]$/.test(key)) return event.code === `Digit${key}`
  const code = CODE_FOR_PUNCTUATION[key]
  return code !== undefined && event.code === code
}

export function matchesShortcut(event: ShortcutKeyEvent, accelerator: string, platform: string): boolean {
  const shortcut = parse(accelerator)
  if (shortcut === null) return false
  const mac = platform === 'darwin'
  const wantMeta = shortcut.meta || (shortcut.mod && mac)
  const wantCtrl = shortcut.ctrl || (shortcut.mod && !mac)
  return event.metaKey === wantMeta
    && event.ctrlKey === wantCtrl
    && event.altKey === shortcut.alt
    && event.shiftKey === shortcut.shift
    && keyMatches(event, shortcut.key)
}

/** 这次按键对应主窗口的哪个命令；都不是时返回 null。 */
export function matchMainCommand(event: ShortcutKeyEvent, platform: string): MainCommand | null {
  for (const command of Object.keys(MAIN_SHORTCUTS) as MainCommand[]) {
    if (matchesShortcut(event, MAIN_SHORTCUTS[command], platform)) return command
  }
  return null
}

/** 这次按键对应小窗的哪个命令；都不是时返回 null。 */
export function matchCaptureCommand(event: ShortcutKeyEvent, platform: string): CaptureCommand | null {
  for (const command of Object.keys(CAPTURE_SHORTCUTS) as CaptureCommand[]) {
    if (matchesShortcut(event, CAPTURE_SHORTCUTS[command], platform)) return command
  }
  return null
}

/**
 * 显示用的快捷键写法：macOS 用 ⌘⇧ 符号，其他平台用 Ctrl+Shift+N。
 * formatAccelerator 只认全局快捷键可用的主键，不认 Enter 和 Esc：这两个键先用一个它认识的字母代替，
 * 让它排好修饰键，再把字母换回来。
 */
export function formatShortcut(accelerator: string, platform: string): string {
  const shortcut = parse(accelerator)
  if (shortcut === null) return ''
  const mac = platform === 'darwin'
  const special = shortcut.key === 'enter' || shortcut.key === 'escape' || shortcut.key === 'esc'
  if (!special) return formatAccelerator(accelerator, platform)
  const hasModifier = shortcut.mod || shortcut.ctrl || shortcut.alt || shortcut.shift || shortcut.meta
  const keyLabel = shortcut.key === 'enter' ? (mac ? '↩' : 'Enter') : 'Esc'
  if (!hasModifier) return keyLabel
  const stand = accelerator.split('+').map((part) => {
    const lower = part.trim().toLowerCase()
    return lower === 'enter' || lower === 'escape' || lower === 'esc' ? 'A' : part
  }).join('+')
  const formatted = formatAccelerator(stand, platform)
  // macOS 写法是「⌘A」，其他平台是「Ctrl+A」：去掉末尾代替用的字母即可。
  return formatted.slice(0, -1) + keyLabel
}

/** 焦点在可编辑的文本里：日历翻页这类单键组合不抢文本框的按键。 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}
