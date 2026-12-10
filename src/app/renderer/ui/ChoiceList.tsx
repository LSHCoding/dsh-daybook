// 单选卡片列表（V0.1.2 spec 2、4.4 末条，原型 DB.ui.choices）：待核对、复盘删除、改归属用。
// role=radiogroup 里每张卡片是 role=radio 的按钮，一个 Tab 停点（选中的那一张，没有选中时第一张），
// ←→↑↓ 换一张并立即选中，Home / End 到头尾。选中项的附加控件（extra）画在整组下面一行，不嵌进按钮（按钮里不能放输入框）。

import { useRef, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'

export interface ChoiceItem<V extends string> {
  value: V
  title: string
  /** 第二行：选了以后会怎样。 */
  sub?: string
  /** 第二行用橙字（选项不可用的原因）。 */
  warn?: boolean
  danger?: boolean
  disabled?: boolean
  /** 选中时画在整组下面的附加控件。 */
  extra?: ReactNode
}

export interface ChoiceListProps<V extends string> {
  items: ReadonlyArray<ChoiceItem<V>>
  value: V | null
  onChange: (value: V) => void
  label: string
  /** 打开对话框时焦点落在这一组的停点上。 */
  autoFocus?: boolean
}

export function ChoiceList<V extends string>({ items, value, onChange, label, autoFocus = false }: ChoiceListProps<V>): ReactElement {
  const refs = useRef<Array<HTMLButtonElement | null>>([])
  const selected = items.findIndex(item => item.value === value)
  const stop = selected === -1 ? Math.max(0, items.findIndex(item => item.disabled !== true)) : selected
  const extra = selected === -1 ? undefined : items[selected]?.extra

  const onKeyDown = (index: number) => (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const enabled = items.map((item, i) => (item.disabled === true ? -1 : i)).filter(i => i !== -1)
    if (enabled.length === 0) return
    const at = enabled.indexOf(index)
    const next = event.key === 'Home'
      ? enabled[0]
      : event.key === 'End'
        ? enabled[enabled.length - 1]
        : enabled[(Math.max(0, at) + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1) + enabled.length) % enabled.length]
    if (next === undefined) return
    const item = items[next]
    if (item === undefined) return
    refs.current[next]?.focus()
    if (item.value !== value) onChange(item.value)
  }

  return (
    <>
      <div className="db-choices" role="radiogroup" aria-label={label}>
        {items.map((item, index) => (
          <button
            key={item.value}
            ref={(element) => {
              refs.current[index] = element
            }}
            type="button"
            className="db-choice"
            role="radio"
            aria-checked={item.value === value}
            tabIndex={index === stop ? 0 : -1}
            disabled={item.disabled}
            {...(item.danger === true ? { 'data-danger': '' } : {})}
            {...(autoFocus && index === stop ? { 'data-autofocus': '' } : {})}
            onClick={() => {
              if (item.value !== value) onChange(item.value)
            }}
            onKeyDown={onKeyDown(index)}
          >
            <span className="db-choice-radio" />
            <span className="db-choice-title">{item.title}</span>
            {item.sub === undefined ? null : <span className={`db-choice-sub${item.warn === true ? ' db-choice-warn' : ''}`}>{item.sub}</span>}
          </button>
        ))}
      </div>
      {extra === undefined ? null : <div className="db-choice-extra db-choice-extra-out">{extra}</div>}
    </>
  )
}
