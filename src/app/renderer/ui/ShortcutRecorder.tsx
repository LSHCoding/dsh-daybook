// 全局快捷键的录制框（V0.1.2 spec 5.15 P5–P15）：一个输入框外形的按钮，里面每一段一个键帽；点按、回车或空格开始录制，
// 按组合键就生效（没有「保存」）。右边「⋯」菜单：录制新组合 / 手动输入写法… / 清除，不注册。手动输入是一个同宽输入框，回车或改过后失焦生效。
// 校验用 shared/accelerator.ts 的同一套规则；录制时的按键在这里先吞掉，录 ⌘N 不会新建任务。
// 整个组件是设置页的一行：名称、说明（录制提示、出错原因、注册结果）和控件。

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { acceleratorFromKeyEvent, formatAccelerator, keyFromCode, parseAccelerator, physicalShortcutKey, type AcceleratorError } from '../../../shared/accelerator.ts'
import type { UiKey } from '../../../shared/i18n/ui.ts'
import { isComposingKey } from '../appearance.ts'
import { useLocale, useT } from '../i18n.ts'
import { isReservedShortcut } from '../shortcuts.ts'
import { Button } from './Button.tsx'
import { ContextMenu, type MenuAnchor } from './ContextMenu.tsx'
import { Icon } from './icons.tsx'
import { SettingsDesc, SettingsRow } from './SettingsRow.tsx'

const SHORTCUT_ERROR_KEYS: Record<Exclude<AcceleratorError, 'empty'>, UiKey> = {
  'syntax': 'settings.shortcut.error.syntax',
  'no-modifier': 'settings.shortcut.error.no-modifier',
  'shift-only': 'settings.shortcut.error.shift-only',
  'bad-key': 'settings.shortcut.error.bad-key',
}

/** 快捷键文本的校验：空串表示不注册（允许），其余按 shared/accelerator.ts 的规则（S-01 边界）。 */
export function validateShortcut(value: string): { ok: true; canonical: string } | { ok: false; error: Exclude<AcceleratorError, 'empty'> } {
  if (value.trim() === '') return { ok: true, canonical: '' }
  const parsed = parseAccelerator(value)
  if (parsed.ok) return { ok: true, canonical: parsed.canonical }
  return { ok: false, error: parsed.reason === 'empty' ? 'syntax' : parsed.reason }
}

const MODIFIER_ONLY: ReadonlySet<string> = new Set(['Control', 'Alt', 'AltGraph', 'Shift', 'Meta', 'OS', 'Super', 'Hyper', 'Fn', 'FnLock', 'CapsLock'])

const MAC_KEY: Record<string, string> = { Up: '↑', Down: '↓', Left: '←', Right: '→', Plus: '+' }

/** 键帽：照 formatAccelerator 的顺序和写法，每一段一个。 */
function keycaps(value: string, platform: string): string[] {
  const parsed = parseAccelerator(value)
  if (!parsed.ok) return value.trim() === '' ? [] : [value.trim()]
  const has = (modifier: (typeof parsed.modifiers)[number]): boolean => parsed.modifiers.includes(modifier)
  if (platform === 'darwin') {
    const caps: string[] = []
    if (has('Control')) caps.push('⌃')
    if (has('Alt')) caps.push('⌥')
    if (has('Shift')) caps.push('⇧')
    if (has('CommandOrControl') || has('Command') || has('Super')) caps.push('⌘')
    caps.push(MAC_KEY[parsed.key] ?? parsed.key)
    return caps
  }
  return formatAccelerator(value, platform).split('+').map(part => (part === '' ? '+' : part))
}

type Mode = 'idle' | 'recording' | 'manual'

export interface ShortcutRecorderProps {
  /** 行名，也是录制框和输入框的读屏名前缀。 */
  name: string
  /** 正在使用的规范写法；空串表示不注册。 */
  value: string
  /** 另外几个全局快捷键的写法，录成相同的不改。 */
  otherValues: readonly string[]
  platform: string
  /** 空闲时说明行写的注册结果（已生效 / 被占用 / 可能冲突）。 */
  status: { text: string; tone: 'ok' | 'warn' } | null
  /** 当前组合没登记上（被占用等）：再提交同一个组合时也要通知主进程重试，占用它的应用可能已经退出。 */
  retry?: boolean
  /** 校验通过、和另一个不同的新写法（空串 = 清除）。 */
  onCommit: (accelerator: string) => void
}

export function ShortcutRecorder(
  { name, value, otherValues, platform, status, retry = false, onCommit }: ShortcutRecorderProps,
): ReactElement {
  const t = useT()
  const locale = useLocale()
  const descId = useId()
  const [mode, setMode] = useState<Mode>('idle')
  const [warn, setWarn] = useState<'need-modifier' | 'bad-key' | null>(null)
  const [attempt, setAttempt] = useState<string | null>(null)
  // 被拒的原因：和另一个全局快捷键相同，或撞上窗口内 / 通用快捷键。
  const [attemptReason, setAttemptReason] = useState<'duplicate' | 'reserved'>('duplicate')
  const [manualText, setManualText] = useState('')
  const [manualError, setManualError] = useState<Exclude<AcceleratorError, 'empty'> | null>(null)
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  const field = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  const settled = useRef(false)
  const separator = locale === 'en' ? ': ' : '：'
  const shownValue = attempt ?? value

  const back = (): void => {
    setMode('idle')
    setWarn(null)
    setManualError(null)
    setManualText('')
    // 焦点回到录制框：等这一轮渲染完（手动输入框卸载之后）。
    setTimeout(() => {
      field.current?.focus()
    }, 0)
  }

  // 进入录制 / 手动输入以后把焦点交给对应的控件。
  useEffect(() => {
    if (mode === 'recording') field.current?.focus()
    if (mode === 'manual') {
      settled.current = false
      input.current?.focus()
      input.current?.select()
    }
  }, [mode])

  const apply = (accelerator: string): void => {
    setWarn(null)
    setManualError(null)
    // 按物理按键比：Command+Alt+K 和 CommandOrControl+Alt+K 在 macOS 上是同一组键。
    const key = accelerator === '' ? null : physicalShortcutKey(accelerator, platform)
    if (key !== null && otherValues.some(other => accelerator === other || key === physicalShortcutKey(other, platform))) {
      setAttemptReason('duplicate')
      setAttempt(accelerator)
      return
    }
    // 窗口内快捷键和 ⌘C ⌘N 这类通用组合：全局登记后会在所有应用里被吞掉。已经在用的组合（value）不拦，要改也能改回别的。
    if (key !== null && accelerator !== value && isReservedShortcut(accelerator, platform)) {
      setAttemptReason('reserved')
      setAttempt(accelerator)
      return
    }
    setAttempt(null)
    if (accelerator !== value || (retry && accelerator !== '')) onCommit(accelerator)
  }

  const onRecordKey = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (mode !== 'recording') {
      if (event.key === 'Escape' && attempt !== null) {
        event.preventDefault()
        event.stopPropagation()
        setAttempt(null)
      }
      return
    }
    if (isComposingKey(event.nativeEvent)) return
    // 录制时按键不往外冒泡：不然录 ⌘N 会顺手触发主窗口的「新建任务」。
    event.stopPropagation()
    if (event.key === 'Tab') {
      setMode('idle')
      setWarn(null)
      return
    }
    event.preventDefault()
    if (event.key === 'Escape') {
      setMode('idle')
      setWarn(null)
      return
    }
    if (MODIFIER_ONLY.has(event.key)) return
    if ((event.key === 'Backspace' || event.key === 'Delete') && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      setMode('idle')
      apply('')
      return
    }
    const accelerator = acceleratorFromKeyEvent(event, platform)
    if (accelerator === null) {
      // 返回 null：主键不认识（回车、Home、小键盘……）还是没有修饰键 / 只有 Shift，原因不同。照样继续等。
      setWarn(keyFromCode(event.code) === null ? 'bad-key' : 'need-modifier')
      return
    }
    setMode('idle')
    apply(accelerator)
  }

  const commitManual = (fromEnter: boolean): void => {
    if (settled.current) return
    const text = input.current?.value ?? manualText
    const checked = validateShortcut(text)
    if (!checked.ok) {
      setManualText(text)
      setManualError(checked.error)
      if (fromEnter) input.current?.focus()
      return
    }
    settled.current = true
    setMode('idle')
    setManualError(null)
    apply(checked.canonical)
    if (fromEnter) setTimeout(() => {
      field.current?.focus()
    }, 0)
  }

  const onManualBlur = (): void => {
    if (settled.current) return
    const text = input.current?.value ?? manualText
    const checked = validateShortcut(text)
    // 没改（或者改成同一个组合）就放弃，回到录制框的样子；改了当作按了回车。
    if (text.trim() === value || (checked.ok && checked.canonical === value)) {
      settled.current = true
      setMode('idle')
      setManualError(null)
      return
    }
    commitManual(false)
  }

  const notChanged = (reason: string): string => t('settings.shortcut.notChanged', { reason, keys: value === '' ? t('settings.shortcut.unsetField') : formatAccelerator(value, platform) })
  let desc: ReactNode
  if (mode === 'manual') {
    desc = manualError === null
      ? <SettingsDesc id={descId}>{t('settings.shortcut.manualHint')}</SettingsDesc>
      : <SettingsDesc id={descId} tone="error" role="alert">{notChanged(t(SHORTCUT_ERROR_KEYS[manualError]))}</SettingsDesc>
  } else if (mode === 'recording') {
    desc = warn === null
      ? <SettingsDesc id={descId}>{t(platform === 'darwin' ? 'settings.shortcut.recordingHint' : 'settings.shortcut.recordingHintWin')}</SettingsDesc>
      : <SettingsDesc id={descId} tone="warn">{warn === 'bad-key' ? t('settings.shortcut.badKey') : t(platform === 'darwin' ? 'settings.shortcut.needModifier' : 'settings.shortcut.needModifierWin')}</SettingsDesc>
  } else if (attempt !== null) {
    desc = <SettingsDesc id={descId} tone="error" role="alert">{notChanged(t(attemptReason === 'reserved' ? 'settings.shortcut.reserved' : 'settings.shortcut.duplicate'))}</SettingsDesc>
  } else if (status !== null) {
    desc = <SettingsDesc id={descId} tone={status.tone}>{status.text}</SettingsDesc>
  } else if (value === '') {
    desc = <SettingsDesc id={descId}>{t('settings.shortcut.unset')}</SettingsDesc>
  } else {
    desc = null
  }

  const caps = keycaps(shownValue, platform)
  const recording = mode === 'recording'
  const label = recording
    ? `${name}${separator}${t('settings.shortcut.recording')}`
    : t('settings.shortcut.fieldLabel', { name, keys: shownValue === '' ? t('settings.shortcut.unsetField') : formatAccelerator(shownValue, platform) })

  const items = [
    {
      key: 'record',
      icon: <Icon name="pencil" />,
      label: t('settings.shortcut.menu.record'),
      onSelect: () => {
        setAttempt(null)
        setWarn(null)
        setMode('recording')
      },
    },
    {
      key: 'manual',
      icon: <Icon name="note" />,
      label: t('settings.shortcut.menu.manual'),
      onSelect: () => {
        setAttempt(null)
        setManualError(null)
        setManualText(value)
        setMode('manual')
      },
    },
    { separator: true as const },
    {
      key: 'clear',
      icon: <Icon name="close" />,
      label: t('settings.shortcut.menu.clear'),
      hint: t('settings.shortcut.menu.clearHint'),
      disabled: value === '',
      onSelect: () => {
        setAttempt(null)
        apply('')
      },
    },
  ]

  return (
    <SettingsRow title={name} desc={desc} rowId={`keys-${name}`}>
      {mode === 'manual'
        ? (
          <input
            ref={input}
            className="db-input db-settings-manual"
            defaultValue={manualText}
            aria-label={name}
            aria-describedby={descId}
            aria-invalid={manualError === null ? undefined : true}
            placeholder={t('settings.shortcut.manualPh')}
            spellCheck={false}
            onKeyDown={(event) => {
              if (isComposingKey(event.nativeEvent)) return
              if (event.key === 'Enter') {
                event.preventDefault()
                commitManual(true)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                settled.current = true
                back()
              }
            }}
            onBlur={onManualBlur}
          />
        )
        : (
          <button
            ref={field}
            type="button"
            className="db-settings-keys"
            aria-pressed={recording}
            aria-label={label}
            aria-describedby={descId}
            {...(recording ? { 'data-recording': '' } : {})}
            {...(attempt !== null ? { 'data-invalid': '' } : {})}
            {...(!recording && caps.length === 0 ? { 'data-empty': '' } : {})}
            onClick={() => {
              setAttempt(null)
              setWarn(null)
              setMode(current => (current === 'recording' ? 'idle' : 'recording'))
            }}
            onKeyDown={onRecordKey}
            onBlur={() => {
              if (mode === 'recording') {
                setMode('idle')
                setWarn(null)
              }
            }}
          >
            {recording
              ? <span className="db-settings-keys-wait">{t('settings.shortcut.recording')}</span>
              : caps.length === 0
                ? <span>{t('settings.shortcut.unsetField')}</span>
                : caps.map((cap, index) => <span key={index} className="db-settings-key">{cap}</span>)}
          </button>
        )}
      <Button
        ref={more}
        iconOnly
        icon="more"
        size="sm"
        variant="quiet"
        label={t('settings.shortcut.more', { name })}
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        onClick={() => {
          setMenu(current => (current === null ? { rect: (more.current ?? document.body).getBoundingClientRect() } : null))
        }}
      />
      {menu === null
        ? null
        : (
          <ContextMenu
            anchor={menu}
            items={items}
            label={t('settings.shortcut.more', { name })}
            triggerRef={more}
            onClose={() => {
              setMenu(null)
            }}
          />
        )}
    </SettingsRow>
  )
}
