// 可搜索的选择器（V0.1.2 spec 4.21，原型 DB.ui.chooser；从任务详情的 ProjectChooser 抽出来）：放在浮层里用。
// 搜索框 role=combobox，焦点一直留在框里；列表 role=listbox、项 role=option。↑↓ 只移高亮（aria-activedescendant，首尾循环），
// 回车或点一下才选：Windows、Linux 上收起的下拉框按方向键浏览就会改值，在 change 里写入会让浏览变成一步一步地改数据。
// 打开时高亮当前值，键入后回到第一项；对勾只标当前值（data-current），高亮是浅底（aria-selected）。没有匹配时一句说明，回车不做事。

import { useId, useState, type KeyboardEvent, type ReactElement } from 'react'
import { isComposingKey } from '../appearance.ts'
import { Icon, type IconName } from './icons.tsx'

export interface ChooserOption<V> {
  value: V
  label: string
  /** 色点的类名（项目色），例如 colorClass(project.color)。 */
  dotClass?: string
  /** 不画色点时的图标（例如「无项目」的文件夹）。 */
  icon?: IconName
  /** 行尾的小字。 */
  hint?: string
}

export interface ChooserProps<V> {
  /** 列表的读屏名。 */
  label: string
  /** 搜索框的占位和读屏名。 */
  placeholder: string
  options: ReadonlyArray<ChooserOption<V>>
  current: V
  onChoose: (option: ChooserOption<V>) => void
  /** 没有匹配时的说明。 */
  empty: string
  /** 读取失败的原因。 */
  error?: string | null
  className?: string
}

export function Chooser<V>({
  label, placeholder, options, current, onChoose, empty, error = null, className,
}: ChooserProps<V>): ReactElement {
  const listId = useId()
  const optionPrefix = useId()
  const [query, setQuery] = useState('')
  // null：还没动过方向键，也没搜索，高亮跟着当前值（选项可能是后读到的，打开时还不知道它排第几）。
  const [active, setActive] = useState<number | null>(null)
  const needle = query.trim().toLowerCase()
  const shown = options.filter(option => option.label.toLowerCase().includes(needle))
  const index = Math.min(active ?? Math.max(0, shown.findIndex(option => option.value === current)), Math.max(0, shown.length - 1))

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (shown.length === 0) return
      setActive((index + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const option = shown[index]
      if (option !== undefined) onChoose(option)
    }
  }

  return (
    <div className={`db-chooser${className === undefined ? '' : ` ${className}`}`}>
      <div className="db-chooser-search">
        <input
          className="db-input"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={shown.length === 0 ? undefined : `${optionPrefix}-${index}`}
          aria-label={placeholder}
          placeholder={placeholder}
          value={query}
          data-autofocus=""
          spellCheck={false}
          onChange={(event) => {
            setQuery(event.target.value)
            setActive(0)
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      <div className="db-chooser-list" role="listbox" id={listId} aria-label={label}>
        {shown.map((option, i) => (
          <div
            key={String(option.value)}
            id={`${optionPrefix}-${i}`}
            role="option"
            aria-selected={i === index}
            className="db-menu-item db-chooser-opt"
            {...(i === index ? { 'data-active': '' } : {})}
            {...(option.value === current ? { 'data-current': '' } : {})}
            onMouseDown={(event) => {
              // 点选项不让焦点离开搜索框，浮层不会因为失焦先关掉。
              event.preventDefault()
            }}
            onMouseEnter={() => {
              setActive(i)
            }}
            onClick={() => {
              onChoose(option)
            }}
          >
            <Icon name="check" className="db-menu-check" />
            {option.dotClass !== undefined
              ? <span className={`db-dot ${option.dotClass}`} aria-hidden="true" />
              : option.icon === undefined ? null : <Icon name={option.icon} className="db-icon-12" />}
            <span className="db-chooser-label">{option.label}</span>
            {option.hint === undefined ? null : <span className="db-menu-hint db-truncate">{option.hint}</span>}
          </div>
        ))}
      </div>
      {shown.length === 0 ? <p className="db-chooser-note">{empty}</p> : null}
      {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
    </div>
  )
}
