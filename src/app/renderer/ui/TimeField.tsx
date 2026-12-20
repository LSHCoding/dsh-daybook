// 时间输入（V0.1.2 spec 4.4，原型 DB.timeField / parseTime；替代原生 time / datetime-local 的时刻部分）。
// 外框 .db-timefield 里是可以直接键入的输入框（role=combobox）和一个只给指针用的 ⌄（tabindex=-1、aria-hidden）。
// - 键入：「930」「0930」「9:30」「9.30」「21」，全角数字和冒号也认；结束时刻另认「24:00」「2400」「24」（当天结束，存成 00:00，
//   照 block-form-model.ts 的约定）。回车或失焦生效，生效时规范成「09:30」；还没生效时文字照留。
// - 解析不了时不改值，外框标红（data-invalid），输入框 aria-invalid + aria-describedby 指向下方红字。按 Tab 离开时同样标红，
//   焦点照常去下一个控件（不做键盘陷阱）；提交时把焦点放回出错字段由父组件做（inputRef + onErrorChange）。
// - 列表：点进输入框顺手打开（焦点留在输入框并全选）；↓ / Alt+↓、点 ⌄ 打开并把焦点放进列表。15 分钟一档，
//   结束时刻写和开始的时长，末项固定是分隔线 +「24:00 当天结束」；次日的时刻不进列表，直接键入。
//   列表里 ↑↓ 移动、回车选定（焦点回输入框）、Esc 只关列表（焦点回输入框）、Tab 关列表并前进、⇧Tab 回到输入框。
// - 失焦只 setState（onBlur 里不卸载兄弟按钮）：点了「添加」这类按钮引起的失焦，由这次点击自己的重画画出来，点击不会落空。
// 坑：列表用 Popover 承载，Popover 打开时会把焦点放进第一个可聚焦元素；选项是 tabindex=-1 的 div，不在它的选择器里，
// 所以点进输入框打开时焦点留在输入框，要进列表时由这里自己聚焦。

import { Fragment, useEffect, useId, useImperativeHandle, useRef, useState, type KeyboardEvent, type ReactElement, type Ref } from 'react'
import { formatDuration } from '../../../shared/i18n/common.ts'
import type { UiKey } from '../../../shared/i18n/ui.ts'
import { parseHhMm } from '../../../shared/time.ts'
import { isComposingKey } from '../appearance.ts'
import { useLocale, useT, type Vars } from '../i18n.ts'
import { Icon } from './icons.tsx'
import { Popover } from './Popover.tsx'

const DAY = 24 * 60
const STEP = 15

export type TimeParse = { ok: true; minutes: number } | { ok: false; key: UiKey; vars?: Vars }

/**
 * 解析键入的时刻。end：结束时刻（允许 24:00，返回 1440）；min / max：「HH:MM」范围。
 * 「9.5」不猜成 9:30，报「分钟写两位」。
 */
export function parseTimeInput(raw: string, options: { end?: boolean; min?: string; max?: string } = {}): TimeParse {
  const text = raw.trim()
  const s = text
    .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[：．。.]/g, ':')
    .replace(/\s+/g, '')
  if (s === '') return { ok: false, key: 'ctl.time.error.empty' }
  let hours: number
  let minutes: number
  const hourOnly = /^(\d{1,2})$/.exec(s)
  const digits = /^(\d{1,2})(\d{2})$/.exec(s)
  const colon = /^(\d{1,2}):(\d{2})$/.exec(s)
  if (hourOnly !== null) {
    hours = Number(hourOnly[1])
    minutes = 0
  } else if (digits !== null || colon !== null) {
    const m = (digits ?? colon) as RegExpExecArray
    hours = Number(m[1])
    minutes = Number(m[2])
  } else if (/^\d{1,2}:\d$/.test(s)) {
    return { ok: false, key: 'ctl.time.error.minuteDigits' }
  } else {
    return { ok: false, key: 'ctl.time.error.unreadable', vars: { text } }
  }
  if (minutes > 59) return { ok: false, key: 'ctl.time.error.minuteRange' }
  if (hours === 24 && minutes === 0) {
    return options.end === true ? { ok: true, minutes: DAY } : { ok: false, key: 'ctl.time.error.startMidnight' }
  }
  if (hours > 23) return { ok: false, key: options.end === true ? 'ctl.time.error.hourRangeEnd' : 'ctl.time.error.hourRange' }
  const total = hours * 60 + minutes
  const min = options.min === undefined ? null : parseHhMm(options.min)
  const max = options.max === undefined ? null : parseHhMm(options.max)
  if ((min !== null && total < min) || (max !== null && total > max)) {
    return { ok: false, key: 'ctl.time.error.outOfRange', vars: { min: options.min ?? '', max: options.max ?? '' } }
  }
  return { ok: true, minutes: total }
}

function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

export interface TimeFieldProps {
  /** 字段名（「开始」「结束」）；读屏名是「开始 09:30」。 */
  label: string
  /** 「HH:MM」。结束字段的 00:00 表示当天结束，显示成 24:00。 */
  value: string
  /** 生效时给规范后的值；结束字段选了 24:00 给 00:00。 */
  onChange: (value: string) => void
  /** 结束时刻：允许 24:00，列表末项是「24:00 当天结束」。 */
  end?: boolean
  /** 结束字段配对的开始值：查「结束和开始是同一个时刻」、列表写时长。由父组件传，不靠 DOM 结构去找。 */
  startValue?: string | null
  /** 「HH:MM」范围（待核对的手动结束时间）：超出报错，列表只列范围里的格。 */
  min?: string
  max?: string
  disabled?: boolean
  autoFocus?: boolean
  /** 出错状态变化时通知父组件（提交按钮据此不提交）。 */
  onErrorChange?: (error: string | null) => void
  /** 父组件把几个字段的红字排在一起画时传 false，自己用 errorId 画（aria-describedby 指向它）。 */
  showError?: boolean
  errorId?: string
  inputRef?: Ref<HTMLInputElement>
}

export function TimeField({
  label, value, onChange, end = false, startValue = null, min, max, disabled = false, autoFocus = false,
  onErrorChange, showError = true, errorId, inputRef,
}: TimeFieldProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const ownErrorId = useId()
  const listId = useId()
  const input = useRef<HTMLInputElement>(null)
  const options = useRef<Array<HTMLDivElement | null>>([])
  useImperativeHandle(inputRef, () => input.current as HTMLInputElement)
  // 正在键入、还没生效的文字；null 是没有键入。
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<{ text: string; message: string } | null>(null)
  const [open, setOpen] = useState(false)
  // 打开以后要不要把焦点放进列表（↓、点 ⌄）；点进输入框打开时焦点留在输入框。
  const [focusList, setFocusList] = useState(false)

  const valueMin = parseHhMm(value)
  const current = valueMin === null ? null : end && valueMin === 0 ? DAY : valueMin
  const shown = current === null ? value : current === DAY ? '24:00' : hhmm(current)
  const text = draft ?? error?.text ?? shown
  const startMin = end && startValue !== null ? parseHhMm(startValue) : null
  const describedBy = errorId ?? ownErrorId

  // 父组件改了值（长度快捷键、改开始时带动结束）而没有在键入时：之前的出错文字和红字作废，字段显示新值、保存不再被拦。
  // 自己键入或选列表生效时 error 已经先清掉了，这里不会重复通知。
  const lastValue = useRef(value)
  useEffect(() => {
    if (lastValue.current === value) return
    lastValue.current = value
    if (error === null || draft !== null) return
    setError(null)
    onErrorChange?.(null)
  }, [value])

  const fail = (raw: string, message: string): void => {
    setError({ text: raw, message })
    if (error?.message !== message) onErrorChange?.(message)
  }
  const succeed = (minutes: number): void => {
    if (error !== null) onErrorChange?.(null)
    setError(null)
    const next = minutes === DAY ? '00:00' : hhmm(minutes)
    if (next !== value) onChange(next)
  }
  /** 让键入的文字生效；没有键入时不做事。 */
  const commit = (): void => {
    if (draft === null) return
    setDraft(null)
    const parsed = parseTimeInput(draft, { end, ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) })
    if (!parsed.ok) {
      fail(draft, t(parsed.key, parsed.vars))
      return
    }
    if (startMin !== null && parsed.minutes === startMin) {
      fail(draft, t('ctl.time.error.sameAsStart'))
      return
    }
    succeed(parsed.minutes)
  }

  // 列表里的格：开始字段是整天；结束字段有开始时从开始之后起（次日的时刻不进列表），末项「24:00 当天结束」。
  const minBound = min === undefined ? null : parseHhMm(min)
  const maxBound = max === undefined ? null : parseHhMm(max)
  const slots: number[] = []
  for (let m = 0; m < DAY; m += STEP) {
    if (startMin !== null && m <= startMin) continue
    if ((minBound !== null && m < minBound) || (maxBound !== null && m > maxBound)) continue
    slots.push(m)
  }
  if (end && maxBound === null) slots.push(DAY)
  // 当前值是次日的时刻（结束早于开始）：列表滚到末尾，底部写怎么键入次日的时刻。
  const nextDay = end && current !== null && startMin !== null && current !== DAY && current < startMin
  const exact = error === null && current !== null ? slots.indexOf(current) : -1
  const target = (() => {
    if (slots.length === 0) return -1
    if (exact !== -1) return exact
    if (nextDay || current === null) return nextDay ? slots.length - 1 : 0
    // 不在 15 分钟格上：取最近的格。
    let best = 0
    slots.forEach((m, i) => {
      if (Math.abs(m - current) < Math.abs((slots[best] ?? 0) - current)) best = i
    })
    return best
  })()

  useEffect(() => {
    if (!open || target === -1) return
    const element = options.current[target]
    element?.scrollIntoView({ block: 'center' })
    if (focusList) element?.focus()
  }, [open, focusList, target])

  const openList = (withFocus: boolean): void => {
    if (disabled) return
    setFocusList(withFocus)
    setOpen(true)
    if (withFocus && open && target !== -1) options.current[target]?.focus()
  }
  const closeList = (): void => {
    setOpen(false)
    input.current?.focus()
  }
  const pick = (minutes: number): void => {
    setDraft(null)
    setError(null)
    if (error !== null) onErrorChange?.(null)
    const next = minutes === DAY ? '00:00' : hhmm(minutes)
    if (next !== value) onChange(next)
    closeList()
  }

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'Enter') {
      // 回车生效，焦点留在字段里；不让回车提交外面的表单。
      event.preventDefault()
      commit()
      setOpen(false)
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      commit()
      openList(true)
    }
  }

  const onOptionKeyDown = (index: number) => (event: KeyboardEvent<HTMLDivElement>): void => {
    const minutes = slots[index]
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      options.current[Math.max(0, Math.min(slots.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus()
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      options.current[event.key === 'Home' ? 0 : slots.length - 1]?.focus()
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (minutes !== undefined) pick(minutes)
    } else if (event.key === 'Escape') {
      // 只关列表，焦点回到输入框（Popover 自己关时焦点会随选项一起丢掉）。
      event.preventDefault()
      event.stopPropagation()
      closeList()
    } else if (event.key === 'Tab' && event.shiftKey) {
      event.preventDefault()
      closeList()
    }
  }

  return (
    <>
      <Popover
        open={open}
        onClose={() => {
          setOpen(false)
        }}
        label={label}
        className="db-time-list"
        trigger={(
          <span
            className="db-timefield"
            {...(open ? { 'data-open': '' } : {})}
            {...(error === null ? {} : { 'data-invalid': '' })}
            {...(disabled ? { 'data-disabled': '' } : {})}
          >
            <input
              ref={input}
              className="db-timefield-input"
              role="combobox"
              aria-haspopup="listbox"
              aria-expanded={open}
              aria-controls={open ? listId : undefined}
              aria-label={`${label} ${error?.text ?? shown}`}
              aria-invalid={error === null ? undefined : true}
              aria-describedby={error === null ? undefined : describedBy}
              aria-keyshortcuts="ArrowDown Alt+ArrowDown"
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              disabled={disabled}
              value={text}
              {...(autoFocus ? { 'data-autofocus': '' } : {})}
              onChange={(event) => {
                setDraft(event.target.value)
              }}
              onClick={(event) => {
                if (open) return
                openList(false)
                event.currentTarget.select()
              }}
              onKeyDown={onInputKeyDown}
              onBlur={commit}
            />
            <button
              type="button"
              className="db-timefield-chev"
              tabIndex={-1}
              aria-hidden="true"
              disabled={disabled}
              onMouseDown={(event) => {
                // 焦点留在输入框，⌄ 不在 Tab 顺序里。
                event.preventDefault()
              }}
              onClick={() => {
                if (open) {
                  closeList()
                  return
                }
                commit()
                openList(true)
              }}
            >
              <Icon name="chevron-down" className="db-icon-12 db-chev" />
            </button>
          </span>
        )}
      >
        <div role="listbox" id={listId} aria-label={label}>
          {slots.map((minutes, i) => (
            <Fragment key={minutes}>
              {minutes === DAY ? <div className="db-menu-sep" role="separator" /> : null}
              <div
                ref={(element) => {
                  options.current[i] = element
                }}
                role="option"
                tabIndex={-1}
                aria-selected={i === exact}
                className="db-menu-item"
                onMouseDown={(event) => {
                  event.preventDefault()
                }}
                onClick={() => {
                  pick(minutes)
                }}
                onKeyDown={onOptionKeyDown(i)}
              >
                {minutes === DAY ? '24:00' : hhmm(minutes)}
                {minutes === DAY
                  ? <span className="db-menu-hint">{t('ctl.time.endOfDay')}</span>
                  : startMin !== null && minutes > startMin
                    ? <span className="db-menu-hint">{formatDuration(locale, (minutes - startMin) * 60_000)}</span>
                    : null}
              </div>
            </Fragment>
          ))}
        </div>
        {nextDay ? <div className="db-time-list-foot">{t('ctl.time.nextDayHint')}</div> : null}
      </Popover>
      {showError && error !== null
        ? <span className="db-field-error db-time-error" id={describedBy} role="alert">{error.message}</span>
        : null}
    </>
  )
}
