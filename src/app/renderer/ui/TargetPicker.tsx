// 归属选择器（需求 R-02「⌘K」、T-04 指定归属、R-03 改归属）：搜索框 + 任务 / 项目列表（不含已归档）+ 钉在底部的「收件箱 · 稍后再归类」。
// 服务端返回的收件箱项先滤掉，再自己钉一个，避免出现两个（spec 4.20）。样式是 .db-pick-*（V0.1.2 spec 5.2）。
// 键盘上下选择、回车确定、Esc 关闭选择器（组字中都不处理）；快速记录小窗和主窗口的对话框共用。

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import type { TargetOption } from '../../../shared/app-api.ts'
import type { ErrorInfo } from '../../../shared/errors.ts'
import type { EntryTarget } from '../../../shared/types.ts'
import { errorInfoOf } from '../api.ts'
import { isComposingKey } from '../appearance.ts'
import { colorClass } from '../format.ts'
import { describeError, useLocale, useT } from '../i18n.ts'
import { Button } from './Button.tsx'
import { Icon } from './icons.tsx'

export interface PickerChoice {
  target: EntryTarget
  title: string
  projectName: string | null
  /** 选择器里这一项的项目色；收件箱和没有项目的任务为 null。 */
  projectColor?: number | null | undefined
  /** 这一项是进行中的会话（liveSession 那一行）。 */
  live?: boolean | undefined
}

/** 进行中的会话：「记一条」里第一行（和快速记录小窗一样）。 */
export interface LiveSessionOption {
  /** 会话的 ID。 */
  id: string
  /** 任务名或会话名。 */
  title: string
  projectName: string | null
  projectColor: number | null
  paused: boolean
  /** 会话关联的任务：这个任务本身不再重复列一行。 */
  taskId: string | null
}

export interface TargetPickerProps {
  search: (query: string) => Promise<TargetOption[]>
  onChoose: (choice: PickerChoice) => void
  onCancel: () => void
  /** 从收件箱指定归属时不列「收件箱」（选了等于没改）；默认列出，钉在列表底部。 */
  includeInbox?: boolean
  /** 有进行中的会话时列在最前（记一条里，能改归属时）。 */
  liveSession?: LiveSessionOption | undefined
}

const INBOX: PickerChoice = { target: { kind: 'inbox' }, title: '', projectName: null }

/** jsdom 没有 scrollIntoView；真实界面里有，用它让键盘选中的那一项留在可见范围。 */
function reveal(element: Element | null): void {
  if (element === null) return
  const method: unknown = Reflect.get(element, 'scrollIntoView')
  if (typeof method === 'function') element.scrollIntoView({ block: 'nearest' })
}

export function TargetPicker({ search, onChoose, onCancel, includeInbox = true, liveSession }: TargetPickerProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const listId = useId()
  const optionPrefix = useId()
  const [query, setQuery] = useState('')
  const [options, setOptions] = useState<TargetOption[]>([])
  const [error, setError] = useState<ErrorInfo | null>(null)
  const [active, setActive] = useState(0)
  const [reload, setReload] = useState(0)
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
  }, [query, search, reload])

  const needle = query.trim().toLowerCase()
  const showLive = liveSession !== undefined && error === null
    && (needle === '' || liveSession.title.toLowerCase().includes(needle) || (liveSession.projectName ?? '').toLowerCase().includes(needle))
  const liveTaskId = liveSession?.taskId ?? null
  const choices: PickerChoice[] = options
    .filter(option => option.target.kind !== 'inbox')
    // 会话那一行已经代表这个任务的进行中会话，任务本身不再重复列一行。
    .filter(option => !(option.target.kind === 'task' && option.target.id === liveTaskId))
    .map(option => ({ target: option.target, title: option.title, projectName: option.projectName, projectColor: option.projectColor }))
  if (showLive) {
    choices.unshift({
      target: { kind: 'session', id: liveSession.id },
      title: liveSession.title,
      projectName: liveSession.projectName,
      projectColor: liveSession.projectColor,
      live: true,
    })
  }
  const optionCount = choices.length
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

  return (
    <div className="db-pick" role="group" aria-label={t('picker.label')}>
      <input
        className="db-input"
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
      <ul className="db-pick-list" role="listbox" id={listId} ref={listRef} aria-label={t('picker.label')}>
        {error === null
          ? null
          : (
            <li className="db-inbox-pick-error" role="presentation">
              <p className="db-inline-error" role="alert">
                <Icon name="warning" className="db-icon-12" />
                <span>{describeError(locale, error)}</span>
                <Button
                  size="sm"
                  variant="quiet"
                  label={t('picker.retry')}
                  onMouseDown={(event) => {
                    event.preventDefault()
                  }}
                  onClick={() => {
                    setReload(value => value + 1)
                  }}
                />
              </p>
            </li>
          )}
        {choices.map((choice, index) => {
          const inbox = choice.target.kind === 'inbox'
          const isProject = choice.target.kind === 'project'
          const live = choice.live === true
          const sub = isProject ? t('picker.kind.project') : choice.projectName
          const label = inbox
            ? `${t('common.inbox')} · ${t('picker.inboxSub')}`
            : `${choice.title}${live ? t('picker.liveAria') : ''}${sub === null ? '' : ` · ${sub}`}`
          return (
            <li
              key={inbox ? 'inbox' : `${choice.target.kind}:${(choice.target as { id: string }).id}`}
              role="presentation"
              className={inbox ? 'db-inbox-pick-pinned' : undefined}
            >
              <button
                type="button"
                id={`${optionPrefix}-${index}`}
                role="option"
                tabIndex={-1}
                aria-selected={index === activeIndex}
                data-active={index === activeIndex ? '' : undefined}
                className={`db-pick-item${choice.projectColor === undefined || choice.projectColor === null ? '' : ` ${colorClass(choice.projectColor)}`}`}
                aria-label={label}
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
                <Icon name={inbox ? 'inbox' : live ? 'timer' : isProject ? 'grid' : 'task'} />
                <span className="db-pick-title-wrap">
                  <span className="db-pick-title">{inbox ? t('common.inbox') : choice.title}</span>
                  {live
                    ? (liveSession?.paused === true
                      ? <span className="db-tag">{t('picker.paused')}</span>
                      : <span className="db-tag db-tag-green">{t('picker.running')}</span>)
                    : null}
                </span>
                {inbox
                  ? <span className="db-pick-sub">{t('picker.inboxSub')}</span>
                  : (
                    <span className="db-pick-sub">
                      {isProject || sub === null ? null : <span className="db-dot" />}
                      {sub === null ? null : <span>{sub}</span>}
                    </span>
                  )}
              </button>
            </li>
          )
        })}
      </ul>
      {optionCount === 0 && error === null && query.trim() !== ''
        ? <p className="db-pick-hint">{t('picker.empty')}</p>
        : null}
      <div className="db-pick-hint">
        <span>{t('picker.hint.move')}</span>
        <span>{t('picker.hint.choose')}</span>
        <span>{t('picker.hint.close')}</span>
      </div>
    </div>
  )
}
