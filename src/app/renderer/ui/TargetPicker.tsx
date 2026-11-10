// 归属选择器（需求 R-02「⌘K」、T-04 指定归属、R-03 改归属）：搜索框 + 任务 / 项目列表（不含已归档）+「收件箱」。
// 键盘上下选择、回车确定、Esc 关闭选择器（组字中都不处理）；快速记录小窗和主窗口的对话框共用。

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import type { TargetOption } from '../../../shared/app-api.ts'
import type { ErrorInfo } from '../../../shared/errors.ts'
import type { EntryTarget } from '../../../shared/types.ts'
import { errorInfoOf } from '../api.ts'
import { isComposingKey } from '../appearance.ts'
import { describeError, useLocale, useT } from '../i18n.ts'

export interface PickerChoice {
  target: EntryTarget
  title: string
  projectName: string | null
}

export interface TargetPickerProps {
  search: (query: string) => Promise<TargetOption[]>
  onChoose: (choice: PickerChoice) => void
  onCancel: () => void
  /** 改归属的对话框里不需要「收件箱」以外的特殊项；默认列出收件箱。 */
  includeInbox?: boolean
}

const INBOX: PickerChoice = { target: { kind: 'inbox' }, title: '', projectName: null }

/** jsdom 没有 scrollIntoView；真实界面里有，用它让键盘选中的那一项留在可见范围。 */
function reveal(element: Element | null): void {
  if (element === null) return
  const method: unknown = Reflect.get(element, 'scrollIntoView')
  if (typeof method === 'function') element.scrollIntoView({ block: 'nearest' })
}

export function TargetPicker({ search, onChoose, onCancel, includeInbox = true }: TargetPickerProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const listId = useId()
  const optionPrefix = useId()
  const [query, setQuery] = useState('')
  const [options, setOptions] = useState<TargetOption[]>([])
  const [error, setError] = useState<ErrorInfo | null>(null)
  const [active, setActive] = useState(0)
  const seq = useRef(0)
  const listRef = useRef<HTMLUListElement>(null)

  useEffect(() => {
    // 只认最后一次请求的结果：先发出的搜索后返回时不覆盖新结果。
    const id = ++seq.current
    search(query).then(
      (result) => {
        if (id !== seq.current) return
        setOptions(result)
        setError(null)
        setActive(0)
      },
      (failure: unknown) => {
        if (id !== seq.current) return
        setOptions([])
        setError(errorInfoOf(failure))
      },
    )
  }, [query, search])

  const choices: PickerChoice[] = options.map(option => ({ target: option.target, title: option.title, projectName: option.projectName }))
  if (includeInbox) choices.push(INBOX)
  const activeIndex = Math.min(active, Math.max(0, choices.length - 1))

  useEffect(() => {
    reveal(listRef.current?.querySelector('[aria-selected="true"]') ?? null)
  }, [activeIndex])

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (choices.length === 0) return
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((activeIndex + step + choices.length) % choices.length)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      const choice = choices[activeIndex]
      if (choice !== undefined) onChoose(choice)
      return
    }
    if (event.key === 'Escape') {
      // 先关选择器：不让 Esc 继续冒泡去隐藏小窗或关闭外层对话框（R-02）。
      event.preventDefault()
      event.stopPropagation()
      onCancel()
    }
  }

  const kindLabel = (target: EntryTarget): string => {
    if (target.kind === 'task') return t('picker.kind.task')
    if (target.kind === 'project') return t('picker.kind.project')
    if (target.kind === 'session') return t('picker.kind.session')
    return ''
  }

  return (
    <div className="db-picker" role="group" aria-label={t('picker.label')}>
      <input
        className="db-input db-picker-input"
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={choices.length === 0 ? undefined : `${optionPrefix}-${activeIndex}`}
        aria-label={t('picker.search')}
        placeholder={t('picker.search')}
        value={query}
        data-autofocus=""
        autoFocus
        spellCheck={false}
        onChange={(event) => {
          setQuery(event.target.value)
        }}
        onKeyDown={onKeyDown}
      />
      <ul className="db-picker-list" role="listbox" id={listId} ref={listRef} aria-label={t('picker.label')}>
        {choices.map((choice, index) => {
          const inbox = choice.target.kind === 'inbox'
          return (
            <li
              key={inbox ? 'inbox' : `${choice.target.kind}:${(choice.target as { id: string }).id}`}
              id={`${optionPrefix}-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              className={`db-picker-option${index === activeIndex ? ' db-picker-option-active' : ''}${inbox ? ' db-picker-inbox' : ''}`}
              onMouseDown={(event) => {
                // 点选项不让焦点离开搜索框。
                event.preventDefault()
              }}
              onMouseEnter={() => {
                setActive(index)
              }}
              onClick={() => {
                onChoose(choice)
              }}
            >
              {inbox
                ? <span className="db-picker-title">{t('common.inbox')}</span>
                : (
                  <>
                    <span className="db-picker-kind">{kindLabel(choice.target)}</span>
                    <span className="db-picker-title">{choice.title}</span>
                    {choice.projectName === null || choice.target.kind === 'project'
                      ? null
                      : <span className="db-picker-project">{choice.projectName}</span>}
                  </>
                )}
            </li>
          )
        })}
      </ul>
      {error === null ? null : <p className="db-picker-error" role="alert">{describeError(locale, error)}</p>}
      {options.length === 0 && error === null && query.trim() !== ''
        ? <p className="db-picker-empty">{t('picker.empty')}</p>
        : null}
      <p className="db-picker-hint">{t('picker.hint')}</p>
    </div>
  )
}
