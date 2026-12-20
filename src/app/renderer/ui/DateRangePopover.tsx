// 日期范围浮层（V0.1.2 spec 4.19、4.21，原型 DB.ui.dateRange；搜索和复盘共用）：宽 300。
// 左上快捷项是 role=listbox 里的 role=option（按场合给：搜索「不限 / 今天 / 最近 7 天 / 最近 30 天」，复盘「今天 / 昨天 / 本周 / 上周」），
// ↑↓ 在快捷项之间移，回车选；选了写好起止、关浮层、焦点回触发控件。
// 「自定义」两个日期按钮（从 / 到），点了其中一个才展开月历：按范围浅底高亮、两端都实心，开始不能晚于结束
// （另一端之外的日子 aria-disabled，方向键跳过它们）。选一天写进那一端、收起月历、焦点回那个日期按钮。月历收着时底部一句说明。

import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import type { LocalDate } from '../../../shared/types.ts'
import { shortDate } from '../format.ts'
import { useT, type Translate } from '../i18n.ts'
import { CalendarMonth } from './DatePopover.tsx'
import { Icon } from './icons.tsx'
import { Popover } from './Popover.tsx'

export interface DateRange {
  from: LocalDate | null
  to: LocalDate | null
}

export interface DateRangeQuick extends DateRange {
  key: string
  label: string
  hint?: string
}

/** 按钮上的范围文字：「12-01 – 12-08」「12-01 以后」「12-08 以前」，都没有时 any（默认「不限」）。 */
export function dateRangeText(t: Translate, range: DateRange, any?: string): string {
  const { from, to } = range
  if (from !== null && to !== null) return t('ctl.range.both', { from: shortDate(from), to: shortDate(to) })
  if (from !== null) return t('ctl.range.since', { from: shortDate(from) })
  if (to !== null) return t('ctl.range.until', { to: shortDate(to) })
  return any ?? t('ctl.range.any')
}

export interface DateRangePopoverProps extends DateRange {
  open: boolean
  onClose: () => void
  trigger: ReactElement
  onChange: (range: DateRange) => void
  quick: DateRangeQuick[]
  today: LocalDate
  /** 浮层的读屏名，默认「日期范围」。 */
  label?: string
  /** 月历收着时底部的一句说明。 */
  note?: string
  weekStart?: 0 | 1
  alignEnd?: boolean
}

type End = 'from' | 'to'

export function DateRangePopover({
  open, onClose, trigger, from, to, onChange, quick, today, label, note, weekStart, alignEnd = false,
}: DateRangePopoverProps): ReactElement {
  const t = useT()
  const [edit, setEdit] = useState<End | null>(null)
  const [month, setMonth] = useState<LocalDate>(today)
  const fields = useRef<Record<End, HTMLButtonElement | null>>({ from: null, to: null })
  const quickItems = useRef<Array<HTMLButtonElement | null>>([])
  // 选了一天以后月历收起，焦点回到那一端的按钮（按钮重画后再放）。
  const [refocus, setRefocus] = useState<End | null>(null)
  useEffect(() => {
    if (!open) setEdit(null)
  }, [open])
  useEffect(() => {
    if (refocus === null) return
    fields.current[refocus]?.focus()
    setRefocus(null)
  }, [refocus])

  const hit = quick.findIndex(item => item.from === from && item.to === to)

  const onQuickKeyDown = (index: number) => (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    quickItems.current[(index + (event.key === 'ArrowDown' ? 1 : -1) + quick.length) % quick.length]?.focus()
  }

  const toggleField = (end: End): void => {
    if (edit === end) {
      setEdit(null)
      return
    }
    setEdit(end)
    setMonth((end === 'from' ? from ?? to : to ?? from) ?? today)
  }

  const field = (end: End): ReactElement => {
    const value = end === 'from' ? from : to
    const text = value === null ? t('ctl.range.unset') : shortDate(value)
    const name = t(end === 'from' ? 'ctl.range.from' : 'ctl.range.to')
    return (
      <>
        <span className="db-dr-k">{name}</span>
        <button
          ref={(element) => {
            fields.current[end] = element
          }}
          type="button"
          className="db-picker-btn"
          role="combobox"
          aria-haspopup="grid"
          aria-expanded={edit === end}
          aria-label={t('common.labelValue', { label: name, value: text })}
          {...(value === null ? { 'data-placeholder': '' } : {})}
          onClick={() => {
            toggleField(end)
          }}
        >
          <span className="db-truncate">{text}</span>
          <Icon name="chevron-down" className="db-icon-12 db-chev" />
        </button>
      </>
    )
  }

  const current = edit === 'from' ? from : to
  const other = edit === 'from' ? to : from

  return (
    <Popover
      open={open}
      onClose={onClose}
      trigger={trigger}
      label={label ?? t('ctl.range.label')}
      className="db-menu db-dr"
      alignEnd={alignEnd}
    >
      {quick.length > 0
        ? (
          <>
            <div role="listbox" aria-label={t('ctl.range.quick')}>
              {quick.map((item, i) => (
                <button
                  key={item.key}
                  ref={(element) => {
                    quickItems.current[i] = element
                  }}
                  type="button"
                  className="db-menu-item"
                  role="option"
                  tabIndex={-1}
                  aria-selected={i === hit}
                  {...(i === hit || (hit === -1 && i === 0) ? { 'data-autofocus': '' } : {})}
                  onClick={() => {
                    onChange({ from: item.from, to: item.to })
                    onClose()
                  }}
                  onKeyDown={onQuickKeyDown(i)}
                >
                  <Icon name="check" className="db-menu-check" />
                  <span>{item.label}</span>
                  {item.hint === undefined ? null : <span className="db-menu-hint">{item.hint}</span>}
                </button>
              ))}
            </div>
            <div className="db-menu-sep" />
          </>
        )
        : null}
      <div className="db-menu-label">{t('ctl.range.custom')}</div>
      <div className="db-dr-row">
        {field('from')}
        {field('to')}
      </div>
      {edit === null
        ? null
        : (
          <div className="db-dr-cal">
            <CalendarMonth
              key={edit}
              month={month}
              onMonthChange={setMonth}
              today={today}
              focusDate={current ?? other ?? today}
              {...(weekStart === undefined ? {} : { weekStart })}
              autoFocus
              dayState={(date) => {
                const off = (edit === 'to' && from !== null && date < from) || (edit === 'from' && to !== null && date > to)
                const inRange = from !== null && to !== null && date >= from && date <= to
                return {
                  selected: date === current,
                  rangeEnd: other !== null && date === other && date !== current,
                  inRange: inRange && date !== current && date !== other,
                  disabled: off,
                }
              }}
              onPick={(date) => {
                onChange(edit === 'from' ? { from: date, to } : { from, to: date })
                setEdit(null)
                setRefocus(edit)
              }}
            />
          </div>
        )}
      {edit === null && note !== undefined
        ? (
          <>
            <div className="db-menu-sep" />
            <p className="db-dr-note">{note}</p>
          </>
        )
        : null}
    </Popover>
  )
}
