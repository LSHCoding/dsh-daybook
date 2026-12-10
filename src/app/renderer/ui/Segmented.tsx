// 分段控件（V0.1.2 spec 4.2、4.21「分段单选组」，原型 DB.ui.seg）：.db-seg 外框里一排 .db-seg-item。三种语义：
// - buttons：按钮组（role=group），每一段 aria-pressed，各自是 Tab 停点；
// - tabs：role=tablist，每一段 role=tab + aria-selected，一个 Tab 停点，←→ 切换；
// - radio：role=radiogroup，每一段 role=radio + aria-checked，一个 Tab 停点，←→↑↓ 换一段并立即生效，Home / End 到头尾。

import { useRef, type KeyboardEvent, type ReactElement } from 'react'
import { Icon, type IconName } from './icons.tsx'

export interface SegmentedItem<V extends string> {
  value: V
  label: string
  count?: number | string
  icon?: IconName
  /** 读屏名（和可见文字不同时）。 */
  ariaLabel?: string
}

export interface SegmentedProps<V extends string> {
  items: ReadonlyArray<SegmentedItem<V>>
  value: V | null
  onChange: (value: V) => void
  /** 整组的读屏名。 */
  label: string
  mode?: 'buttons' | 'tabs' | 'radio'
  size?: 'sm'
  className?: string
}

export function Segmented<V extends string>({
  items, value, onChange, label, mode = 'buttons', size, className,
}: SegmentedProps<V>): ReactElement {
  const refs = useRef<Array<HTMLButtonElement | null>>([])
  const roving = mode !== 'buttons'
  const selectedIndex = items.findIndex(item => item.value === value)
  const stop = selectedIndex === -1 ? 0 : selectedIndex

  const onKeyDown = (index: number) => (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!roving) return
    const keys = mode === 'radio' ? ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'] : ['ArrowLeft', 'ArrowRight', 'Home', 'End']
    if (!keys.includes(event.key)) return
    event.preventDefault()
    const last = items.length - 1
    const next = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? last
        : (index + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
    const item = items[next]
    if (item === undefined) return
    refs.current[next]?.focus()
    if (item.value !== value) onChange(item.value)
  }

  const role = mode === 'tabs' ? 'tablist' : mode === 'radio' ? 'radiogroup' : 'group'
  return (
    <div className={`db-seg${size === 'sm' ? ' db-seg-sm' : ''}${className === undefined ? '' : ` ${className}`}`} role={role} aria-label={label}>
      {items.map((item, index) => {
        const on = item.value === value
        const state = mode === 'tabs'
          ? { role: 'tab', 'aria-selected': on }
          : mode === 'radio'
            ? { role: 'radio', 'aria-checked': on }
            : { 'aria-pressed': on }
        return (
          <button
            key={item.value}
            ref={(element) => {
              refs.current[index] = element
            }}
            type="button"
            className="db-seg-item"
            {...state}
            {...(roving ? { tabIndex: index === stop ? 0 : -1 } : {})}
            {...(item.ariaLabel === undefined ? {} : { 'aria-label': item.ariaLabel })}
            onClick={() => {
              if (!on) onChange(item.value)
            }}
            onKeyDown={onKeyDown(index)}
          >
            {item.icon === undefined ? null : <Icon name={item.icon} className="db-icon-12" />}
            {item.label}
            {item.count === undefined ? null : <span className="db-btn-count">{item.count}</span>}
          </button>
        )
      })}
    </div>
  )
}
