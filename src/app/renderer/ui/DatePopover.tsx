// 日期浮层（V0.1.2 spec 2、4.20，原型 DB.ui.datePop；替代原生 date）：快捷项 + 小月历 + 清除。
// - min：之前的日子 aria-disabled、置灰、点了不选，快捷项也按它过滤（照原来 DateInput 的 min）。
// - 月历是一组 roving 的日子按钮（一个 Tab 停点）：←→ 一天、↑↓ 一周、PageUp / PageDown 一个月，跳过不可选的日子；回车 / 空格选定。
// - 选定以后关浮层，焦点回到触发按钮（Popover 处理）。
// CalendarMonth 也给日期范围浮层（DateRangePopover）用。

import { createContext, useContext, useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { weekdayName } from '../../../shared/i18n/common.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { addDays, addMonths, monthGrid, parseLocalDate, startOfMonth, weekdayOf } from '../../../shared/time.ts'
import type { LocalDate } from '../../../shared/types.ts'
import { dayLabel, monthTitle, shortDate } from '../format.ts'
import { useLocale, useT } from '../i18n.ts'
import { Button } from './Button.tsx'
import { Icon, type IconName } from './icons.tsx'
import { Popover } from './Popover.tsx'

/**
 * 设置里的「周起始」。主窗口在最外层提供，所有小月历（日期浮层、日期范围浮层）默认跟着它；
 * 单个浮层仍可以用 weekStart 参数覆盖。ui/ 不依赖主窗口的 store，所以走 context。
 */
export const WeekStartContext = createContext<0 | 1>(1)

export interface DayState {
  selected?: boolean
  /** 范围的另一端（实心）。 */
  rangeEnd?: boolean
  /** 范围里的日子（浅底）。 */
  inRange?: boolean
  disabled?: boolean
}

/** 日子的读屏名：「12 月 8 日」「Dec 8」。 */
export function dayAriaLabel(locale: Locale, date: LocalDate, t: ReturnType<typeof useT>): string {
  const parts = parseLocalDate(date)
  if (parts === null) return date
  const month = locale === 'zh'
    ? String(parts.month)
    : new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(parts.year, parts.month - 1, 1)))
  return t('ctl.date.day', { month, day: parts.day })
}

export interface CalendarMonthProps {
  /** 显示哪个月（这个月里的任意一天）。 */
  month: LocalDate
  onMonthChange: (month: LocalDate) => void
  today: LocalDate
  /** 一开始拿着 Tab 停点的日子（选中的那一天，没有时今天）。 */
  focusDate: LocalDate
  dayState: (date: LocalDate) => DayState
  onPick: (date: LocalDate) => void
  weekStart?: 0 | 1
  /** 挂上时把焦点放在 focusDate 上（日期范围浮层点了「从 / 到」展开月历时）。 */
  autoFocus?: boolean
}

export function CalendarMonth({
  month, onMonthChange, today, focusDate, dayState, onPick, weekStart: weekStartProp, autoFocus = false,
}: CalendarMonthProps): ReactElement {
  const preferred = useContext(WeekStartContext)
  const weekStart = weekStartProp ?? preferred
  const t = useT()
  const locale = useLocale()
  const grid = useRef<HTMLDivElement>(null)
  const first = startOfMonth(month)
  const days = monthGrid(first, weekStart)
  const inMonth = (date: LocalDate): boolean => date.slice(0, 7) === first.slice(0, 7)
  const [active, setActive] = useState<LocalDate>(focusDate)
  // 方向键换了一天（可能翻到别的月）以后，重画完再把焦点放过去。
  const pendingFocus = useRef(autoFocus)
  const rovingDate = days.includes(active) ? active : days.find(date => inMonth(date) && dayState(date).disabled !== true) ?? first

  useEffect(() => {
    if (!pendingFocus.current) return
    pendingFocus.current = false
    grid.current?.querySelector<HTMLElement>(`[data-date="${rovingDate}"]`)?.focus()
  })

  const move = (date: LocalDate): void => {
    setActive(date)
    pendingFocus.current = true
    if (!inMonth(date)) onMonthChange(startOfMonth(date))
  }

  const onKeyDown = (date: LocalDate) => (event: KeyboardEvent<HTMLButtonElement>): void => {
    const steps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }
    if (event.key === 'PageUp' || event.key === 'PageDown') {
      event.preventDefault()
      move(addMonths(date, event.key === 'PageUp' ? -1 : 1))
      return
    }
    const step = steps[event.key]
    if (step === undefined) return
    event.preventDefault()
    // 跳过不可选的日子；往这个方向一直没有可选的就不动。
    let next = addDays(date, step)
    for (let i = 0; i < 62 && dayState(next).disabled === true; i++) next = addDays(next, Math.sign(step))
    if (dayState(next).disabled === true) return
    move(next)
  }

  const weekdays = t('ctl.date.weekdays').split(',')
  const heads = Array.from({ length: 7 }, (_, i) => weekdays[(i + weekStart) % 7] ?? '')
  const title = monthTitle(locale, first)
  return (
    <>
      <div className="db-cal-head">
        <b>{title}</b>
        <span>
          <Button
            label={t('ctl.date.prevMonth')}
            iconOnly
            size="sm"
            icon="left"
            onClick={() => {
              onMonthChange(addMonths(first, -1))
            }}
          />
          <Button
            label={t('ctl.date.nextMonth')}
            iconOnly
            size="sm"
            icon="right"
            onClick={() => {
              onMonthChange(addMonths(first, 1))
            }}
          />
        </span>
      </div>
      <div className="db-cal-grid" role="grid" aria-label={title} ref={grid}>
        {heads.map((head, i) => <span key={i} className="db-cal-wd">{head}</span>)}
        {days.map((date) => {
          const state = dayState(date)
          return (
            <button
              key={date}
              type="button"
              className="db-cal-day"
              data-date={date}
              tabIndex={date === rovingDate ? 0 : -1}
              aria-label={dayAriaLabel(locale, date, t)}
              {...(state.selected === true ? { 'aria-selected': true } : {})}
              {...(state.disabled === true ? { 'aria-disabled': true } : {})}
              {...(inMonth(date) ? {} : { 'data-outside': '' })}
              {...(date === today ? { 'data-today': '' } : {})}
              {...(state.rangeEnd === true ? { 'data-range-end': '' } : {})}
              {...(state.inRange === true ? { 'data-inrange': '' } : {})}
              onClick={() => {
                if (state.disabled === true) return
                setActive(date)
                onPick(date)
              }}
              onKeyDown={onKeyDown(date)}
            >
              {Number(date.slice(8))}
            </button>
          )
        })}
      </div>
    </>
  )
}

/** 下一个周一：今天是周一时取下周的周一。今天是周日时就是明天，快捷项里和「明天」重复的会被去掉。 */
function nextMonday(today: LocalDate): LocalDate {
  const days = (1 - weekdayOf(today) + 7) % 7
  return addDays(today, days === 0 ? 7 : days)
}

export interface DateQuick {
  label: string
  hint?: string
  date: LocalDate
}

export interface DatePopoverProps {
  open: boolean
  onClose: () => void
  trigger: ReactElement
  /** 浮层的读屏名。 */
  label: string
  value: LocalDate | null
  /** 选了一天或清除（null）；浮层随后关掉。 */
  onChange: (date: LocalDate | null) => void
  today: LocalDate
  min?: LocalDate
  /** 快捷项；不给时是今天、明天、下周一。 */
  quick?: DateQuick[]
  quickIcon?: IconName
  /** 清除那一行的文字；null 时不给清除。 */
  clearLabel?: string | null
  weekStart?: 0 | 1
  alignEnd?: boolean
}

export function DatePopover({
  open, onClose, trigger, label, value, onChange, today, min, quick, quickIcon = 'flag', clearLabel, weekStart, alignEnd = false,
}: DatePopoverProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const [month, setMonth] = useState<LocalDate>(startOfMonth(value ?? today))
  useEffect(() => {
    if (open) setMonth(startOfMonth(value ?? today))
  }, [open, value, today])
  const before = (date: LocalDate): boolean => min !== undefined && date < min
  const monday = nextMonday(today)
  const items = (quick ?? [
    { label: t('ctl.date.today'), hint: weekdayName(locale, weekdayOf(today)), date: today },
    { label: t('ctl.date.tomorrow'), hint: weekdayName(locale, weekdayOf(addDays(today, 1))), date: addDays(today, 1) },
    { label: t('ctl.date.nextMonday'), hint: shortDate(monday), date: monday },
  ]).filter((item, index, all) => !before(item.date) && all.findIndex(other => other.date === item.date) === index)
  const choose = (date: LocalDate | null): void => {
    onChange(date)
    onClose()
  }
  const clear = clearLabel === undefined ? t('ctl.date.clear') : clearLabel

  return (
    <Popover open={open} onClose={onClose} trigger={trigger} label={label} className="db-datepop" alignEnd={alignEnd}>
      {items.map(item => (
        <button
          key={`${item.label}:${item.date}`}
          type="button"
          className="db-menu-item"
          onClick={() => {
            choose(item.date)
          }}
        >
          <Icon name={quickIcon} />
          <span>{item.label}</span>
          {item.hint === undefined ? null : <span className="db-menu-hint">{item.hint}</span>}
        </button>
      ))}
      {items.length > 0 ? <div className="db-menu-sep" /> : null}
      <CalendarMonth
        month={month}
        onMonthChange={setMonth}
        today={today}
        focusDate={value ?? today}
        {...(weekStart === undefined ? {} : { weekStart })}
        dayState={date => ({ selected: date === value, disabled: before(date) })}
        onPick={choose}
      />
      {clear === null
        ? null
        : (
          <>
            <div className="db-menu-sep" />
            <button
              type="button"
              className="db-menu-item"
              onClick={() => {
                choose(null)
              }}
            >
              <Icon name="close" />
              <span>{clear}</span>
            </button>
          </>
        )}
    </Popover>
  )
}

export interface DateFieldProps {
  /** 字段名：按钮和浮层的读屏名。 */
  label: string
  value: LocalDate | null
  onChange: (date: LocalDate | null) => void
  today: LocalDate
  min?: LocalDate
  /** 没有值时按钮上的文字。 */
  placeholder?: string
  /** 清除那一行；表单里日期必填时传 null。 */
  clearLabel?: string | null
  quick?: DateQuick[]
  disabled?: boolean
  invalid?: boolean
  className?: string
}

/** 表单里的日期按钮（输入框外形，role=combobox）+ 日期浮层。 */
export function DateField({
  label, value, onChange, today, min, placeholder, clearLabel, quick, disabled = false, invalid = false, className,
}: DateFieldProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const [open, setOpen] = useState(false)
  const text = value === null ? placeholder ?? t('ctl.date.unset') : dayLabel(locale, value, today)
  return (
    <DatePopover
      open={open}
      onClose={() => {
        setOpen(false)
      }}
      label={label}
      value={value}
      onChange={onChange}
      today={today}
      quickIcon="calendar"
      {...(min === undefined ? {} : { min })}
      {...(quick === undefined ? {} : { quick })}
      {...(clearLabel === undefined ? {} : { clearLabel })}
      trigger={(
        <button
          type="button"
          className={`db-picker-btn${className === undefined ? '' : ` ${className}`}`}
          role="combobox"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={label}
          aria-invalid={invalid ? true : undefined}
          disabled={disabled}
          {...(value === null ? { 'data-placeholder': '' } : {})}
          onClick={() => {
            setOpen(was => !was)
          }}
          onKeyDown={(event) => {
            if (open || event.key !== 'ArrowDown') return
            event.preventDefault()
            setOpen(true)
          }}
        >
          <Icon name="calendar" className="db-icon-12" />
          <span className="db-truncate">{text}</span>
          <Icon name="chevron-down" className="db-icon-12 db-chev" />
        </button>
      )}
    />
  )
}
