// 选择型按钮（V0.1.2 spec 4.5，原型 DB.ui.pickerBtn；替代原生 select）：输入框外形的按钮，role=combobox，
// 读屏名就是字段名（「项目」「任务」「版本」…），可见文字是当前值。点开、↓ 或 Alt+↓ 打开浮层：
// - 普通列表：role=listbox 里的 role=option，焦点落在当前值那一项（没有就第一项），↑↓ Home End 移动，回车 / 空格选定，
//   当前值带勾（aria-selected）；Esc 关闭、Tab 走出去都由 Popover 处理，选定后焦点回到按钮。
// - searchable：浮层里是 Chooser（搜索框 + 列表），键盘模型照 4.21。
// 每次改值都要一次明确的点击或回车，方向键只移动焦点（原生下拉框在 Windows、Linux 上方向键浏览就改值）。

import { useId, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { useT } from '../i18n.ts'
import { Chooser } from './Chooser.tsx'
import { Icon, type IconName } from './icons.tsx'
import { Popover } from './Popover.tsx'

export interface SelectOption<V> {
  value: V
  label: string
  /** 色点的类名（项目色）。 */
  dotClass?: string
  icon?: IconName
  hint?: string
  disabled?: boolean
}

export interface SelectButtonProps<V> {
  /** 字段名：按钮和浮层的读屏名。 */
  label: string
  value: V
  options: ReadonlyArray<SelectOption<V>>
  onChange: (value: V) => void
  /** 当前值不在选项里时按钮上的文字。 */
  placeholder?: string
  searchable?: boolean
  /** searchable 时搜索框的占位和没有匹配时的说明。 */
  searchPlaceholder?: string
  emptyText?: string
  disabled?: boolean
  invalid?: boolean
  /** 打开浮层的那一刻（例如懒加载选项）。 */
  onOpen?: () => void
  alignEnd?: boolean
  className?: string
  autoFocus?: boolean
}

/** 超过这个数量的选项自动带搜索框。 */
const MANY_OPTIONS = 10

export function SelectButton<V>({
  label, value, options, onChange, placeholder, searchable: searchableProp = false, searchPlaceholder, emptyText,
  disabled = false, invalid = false, onOpen, alignEnd = false, className, autoFocus = false,
}: SelectButtonProps<V>): ReactElement {
  const t = useT()
  const listId = useId()
  const [open, setOpen] = useState(false)
  const items = useRef<Array<HTMLDivElement | null>>([])
  // 选项多时（几十个项目）整张列表放不进窗口：自动换成带搜索框的选择器，和规划页的任务选择一样（超过 10 项）。
  const searchable = searchableProp || options.length > MANY_OPTIONS
  const current = options.find(option => option.value === value)
  const text = current?.label ?? placeholder ?? ''

  const show = (): void => {
    if (disabled) return
    onOpen?.()
    setOpen(true)
  }
  const choose = (next: V): void => {
    setOpen(false)
    if (next !== value) onChange(next)
  }

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (open || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
    event.preventDefault()
    show()
  }

  const enabled = options.map((option, i) => (option.disabled === true ? -1 : i)).filter(i => i !== -1)
  const focusAt = (index: number | undefined): void => {
    if (index !== undefined) items.current[index]?.focus()
  }
  const onOptionKeyDown = (index: number) => (event: KeyboardEvent<HTMLDivElement>): void => {
    const at = enabled.indexOf(index)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      focusAt(enabled[(at + (event.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length])
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      focusAt(event.key === 'Home' ? enabled[0] : enabled[enabled.length - 1])
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const option = options[index]
      if (option !== undefined && option.disabled !== true) choose(option.value)
    }
  }
  const selectedIndex = options.findIndex(option => option.value === value && option.disabled !== true)
  const autofocusIndex = selectedIndex === -1 ? enabled[0] : selectedIndex

  return (
    <Popover
      open={open}
      onClose={() => {
        setOpen(false)
      }}
      label={label}
      alignEnd={alignEnd}
      trigger={(
        <button
          type="button"
          className={`db-picker-btn${className === undefined ? '' : ` ${className}`}`}
          role="combobox"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open && !searchable ? listId : undefined}
          aria-label={label}
          aria-invalid={invalid ? true : undefined}
          disabled={disabled}
          {...(current === undefined && placeholder !== undefined ? { 'data-placeholder': '' } : {})}
          {...(autoFocus ? { 'data-autofocus': '' } : {})}
          onClick={() => {
            if (open) setOpen(false)
            else show()
          }}
          onKeyDown={onTriggerKeyDown}
        >
          {current?.dotClass === undefined
            ? current?.icon === undefined ? null : <Icon name={current.icon} className="db-icon-12" />
            : <span className={`db-dot ${current.dotClass}`} aria-hidden="true" />}
          <span className="db-truncate">{text}</span>
          <Icon name="chevron-down" className="db-icon-12 db-chev" />
        </button>
      )}
    >
      {searchable
        ? (
          <Chooser
            label={label}
            placeholder={searchPlaceholder ?? t('ctl.select.search')}
            options={options.filter(option => option.disabled !== true)}
            current={value}
            onChoose={(option) => {
              choose(option.value)
            }}
            empty={emptyText ?? t('ctl.select.empty')}
          />
        )
        : options.length === 0
          // 没有任何选项时写明原因，不弹一块空白浮层；焦点放在这行字上，Esc 照常关闭。
          ? <p className="db-popover-text" data-autofocus tabIndex={-1}>{emptyText ?? t('ctl.select.empty')}</p>
          : (
            <div role="listbox" id={listId} aria-label={label}>
              {options.map((option, i) => (
                <div
                  key={String(option.value)}
                  ref={(element) => {
                    items.current[i] = element
                  }}
                  role="option"
                  tabIndex={-1}
                  aria-selected={option.value === value}
                  aria-disabled={option.disabled === true ? true : undefined}
                  className="db-menu-item"
                  {...(i === autofocusIndex ? { 'data-autofocus': '' } : {})}
                  onClick={() => {
                    if (option.disabled !== true) choose(option.value)
                  }}
                  onKeyDown={onOptionKeyDown(i)}
                >
                  <Icon name="check" className="db-menu-check" />
                  {option.dotClass === undefined
                    ? option.icon === undefined ? null : <Icon name={option.icon} />
                    : <span className={`db-dot ${option.dotClass}`} aria-hidden="true" />}
                  <span className="db-truncate">{option.label}</span>
                  {option.hint === undefined ? null : <span className="db-menu-hint">{option.hint}</span>}
                </div>
              ))}
            </div>
          )}
    </Popover>
  )
}
