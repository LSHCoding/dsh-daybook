// 侧栏顶行的搜索框和快速查找浮层（V0.1.2 spec 4.8、5.14，spec/search.md 2.2、4.1）。
// 搜索框是 combobox，焦点一直留在框里，浮层是它的 listbox（aria-activedescendant 指向当前项）；边打边查（去抖 200ms），
// 每类只列前几条（项目 2、任务 3、记录 3）；↑↓ 移当前项（首尾循环），回车打开当前项，没有可打开的项时进搜索页，⌘↩ 进搜索页。
// Esc 第一下关浮层，第二下清空。搜索页上得到焦点时交给页面自己的输入框，不开快速查找。

import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactElement } from 'react'
import { sourceKindName } from '../../../shared/i18n/common.ts'
import { pluralUiKey } from '../../../shared/i18n/ui.ts'
import { SEARCH_QUERY_MAX_LENGTH } from '../../../shared/limits.ts'
import { buildSnippet, normalizeText, searchTerms, tidySnippet } from '../../../shared/search-text.ts'
import type { Project, SearchHit } from '../../../shared/types.ts'
import { errorInfoOf } from '../api.ts'
import { isComposingKey } from '../appearance.ts'
import { colorClass, dateTimeLabel } from '../format.ts'
import { describeError, useLocale, useT } from '../i18n.ts'
import { formatShortcut, MAIN_SHORTCUTS, matchMainCommand } from '../shortcuts.ts'
import { Button } from '../ui/Button.tsx'
import { Glyph } from '../ui/Glyph.tsx'
import { AiSource } from '../ui/AiSource.tsx'
import { Highlight } from '../ui/Highlight.tsx'
import { Icon } from '../ui/icons.tsx'
import { Skeleton } from '../ui/Skeleton.tsx'
import { TaskCheck } from '../ui/TaskCheck.tsx'
import { Tooltip } from '../ui/Tooltip.tsx'
import type { ErrorInfo } from '../../../shared/errors.ts'
import { useController, useMain, useQuery, useToday } from './hooks.ts'
import { openSearchHit, pageForHit, searchDataVersion } from './search-model.ts'

/** 快速查找和搜索页共用的去抖（spec/search.md 第 5 节）：1～2 个字的词在主进程要扫整个索引，连续键入时只查最后一次。 */
export const MAIN_SEARCH_DEBOUNCE_MS = 200
const PAGE_SIZE = 50
const TAKE = { project: 2, task: 3, entry: 3 } as const
const GROUPS = ['project', 'task', 'entry'] as const
const LIST_ID = 'db-finder-list'

/**
 * 记录行是单行省略：主进程给的片段是命中前后各约 40 字，命中在第 40 字以后时会被省略号截在行外，看不到为什么命中。
 * 照 spec/search.md 第 23 条再截一次，前 10 后 50（在主进程片段的基础上截，不改协议）。
 */
function entryLine(snippet: string, terms: readonly string[]): string {
  return tidySnippet(buildSnippet(snippet, terms, 10, 50))
}

type FinderState =
  | { kind: 'idle' }
  | { kind: 'loading'; text: string }
  | { kind: 'done'; text: string; hits: SearchHit[]; hasMore: boolean }
  | { kind: 'error'; text: string; error: ErrorInfo }

export function SearchField({ projects }: { projects: readonly Project[] }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const platform = useMain(state => state.platform)
  const focusSeq = useMain(state => state.searchFocus)
  const dataVersion = useMain(state => searchDataVersion(state.versions))
  const onSearchPage = useMain(state => state.page.name === 'search')
  const [text, setText] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const [result, setResult] = useState<FinderState>({ kind: 'idle' })
  const [reloadSeq, setReloadSeq] = useState(0)
  // 输入法组字中（compositionstart 到 compositionend）不查：拼音字母不是关键词。
  const [composing, setComposing] = useState(false)
  const [place, setPlace] = useState<CSSProperties>({ position: 'fixed', left: 0, top: 0 })
  const input = useRef<HTMLInputElement>(null)
  const label = useRef<HTMLLabelElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const optPrefix = useId()
  const query = text.trim()

  /** 搜索页上：把焦点交给页面自己的输入框并全选，不开快速查找。 */
  const handToPage = (): boolean => {
    const target = document.querySelector<HTMLInputElement>('.db-main [data-search-input]')
      ?? document.querySelector<HTMLInputElement>('.db-main input[type="search"]')
    if (target === null) return false
    target.focus()
    target.select()
    return true
  }

  useEffect(() => {
    if (focusSeq === 0) return
    if (onSearchPage && handToPage()) return
    input.current?.focus()
    input.current?.select()
    setOpen(true)
    // 只跟着 ⌘F 的次数走：在搜索页上与否在按下那一刻读。
  }, [focusSeq])

  // 边打边查：去抖 200ms，组字中不查（compositionend 后 composing 变回 false，effect 重跑）。
  // 记录、任务、项目有变化（dataVersion）时也重查：框里的词还在，去收件箱删掉一条再点回来，不能还列着已删的内容。
  // 同一个词的重查保留已显示的结果，不换成骨架。
  useEffect(() => {
    if (query === '') {
      setResult({ kind: 'idle' })
      return undefined
    }
    // 弹层关着时不查：任务说明、笔记每次自动保存都会让 dataVersion 变，框里留着词时会白白多扫整库。重新打开时 open 变化，按当前数据重查一次。
    if (composing || !open) return undefined
    let cancelled = false
    setResult(prev => (prev.kind === 'done' && prev.text === query ? prev : { kind: 'loading', text: query }))
    const timer = setTimeout(() => {
      controller.api.call('search.query', { text: query, includeInbox: true, includeArchived: false, limit: PAGE_SIZE, offset: 0 }).then(
        (value) => {
          if (!cancelled) setResult({ kind: 'done', text: query, hits: value.hits, hasMore: value.hasMore })
        },
        (error: unknown) => {
          if (!cancelled) setResult({ kind: 'error', text: query, error: errorInfoOf(error) })
        },
      )
    }, MAIN_SEARCH_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [controller, query, reloadSeq, composing, dataVersion, open])

  const hits = result.kind === 'done' ? result.hits : []
  const options: SearchHit[] = []
  for (const kind of GROUPS) options.push(...hits.filter(hit => hit.kind === kind).slice(0, TAKE[kind]))
  const current = options.length === 0 ? -1 : Math.min(active, options.length - 1)
  // SearchHit 不带任务的来源：浮层里有任务结果时读一次任务列表，AI 建议创建的任务行带 ✦。
  const needTasks = open && options.some(hit => hit.kind === 'task')
  const taskList = useQuery('tasks.list', needTasks ? { includeDone: true, includeArchived: true } : null, ['tasks', 'projects'])
  const taskStatus = new Map((taskList.data ?? []).map(item => [item.task.id, item.task.status]))
  const aiTasks = new Set((taskList.data ?? []).filter(item => item.task.source === 'ai').map(item => item.task.id))

  // 浮层贴着搜索框下方 6px、左对齐（spec/search.md 2.2）。
  useLayoutEffect(() => {
    if (!open || label.current === null) return
    const rect = label.current.getBoundingClientRect()
    setPlace({ position: 'fixed', left: rect.left, top: rect.bottom + 6 })
  }, [open])

  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Node && (label.current?.contains(target) === true || panel.current?.contains(target) === true)) return
      setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [open])

  const openSearchPage = (): void => {
    setOpen(false)
    // 关键词搬到页面输入框，侧栏搜索框清空：同一时刻只有一处写着这次的关键词。过滤复位，页面立即查。
    setText('')
    controller.resetSearch(query)
    controller.navigate({ name: 'search', query })
  }

  const openHit = (hit: SearchHit): void => {
    setOpen(false)
    // 任务、记录是叠在当前页上的 Sheet，关掉后焦点回到这个搜索框（Modal 记下打开前的焦点）；记录打开后在目的地高亮那一条。
    openSearchHit(controller, hit, 'finder', t('search.backLabel'))
    // 项目、收件箱是换页：焦点从搜索框交给侧栏对应的那一行（spec/search.md 4.1）。navigate 不动焦点，不交的话
    // 页面换了、焦点还在搜索框里，再按 ↓ 会重新打开快速查找。下一拍再找行，等目的地落定；找不到（项目在折叠的文件夹里）就让搜索框失焦。
    const { page } = pageForHit(hit)
    if (page.name === 'project' || page.name === 'inbox') {
      const key = page.name === 'project' ? `tree:${page.id}` : 'nav:inbox'
      setTimeout(() => {
        const row = document.querySelector<HTMLElement>(`[data-fk="${key}"]`)
        if (row !== null) row.focus()
        else if (document.activeElement instanceof HTMLElement && label.current?.contains(document.activeElement) === true) {
          document.activeElement.blur()
        }
      }, 0)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    // ⌘1 / ⌘2 / ⌘3 / ⌘N / ⇧⌘N：快速查找不拦人，先关掉它再让全局快捷键照常执行（spec 4.22）。
    const command = matchMainCommand(event.nativeEvent, platform)
    if (command === 'threeDayView' || command === 'weekView' || command === 'monthView' || command === 'newTask' || command === 'newEntry') {
      setOpen(false)
      return
    }
    const mod = platform === 'darwin' ? event.metaKey : event.ctrlKey
    if (event.key === 'Enter') {
      event.preventDefault()
      if (mod) {
        openSearchPage()
        return
      }
      if (query === '' || (result.kind === 'done' && options.length === 0)) {
        openSearchPage()
        return
      }
      // 正在等这次关键词的结果、或者出错时回车不做事。
      const hit = result.kind === 'done' && result.text === query ? options[current] : undefined
      if (hit !== undefined) openHit(hit)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) {
        setOpen(true)
        return
      }
      if (options.length === 0) return
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((current + step + options.length) % options.length)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (open) setOpen(false)
      else if (text !== '') setText('')
      return
    }
    if (event.key === 'Tab') setOpen(false)
  }

  const searchKeys = formatShortcut(MAIN_SHORTCUTS.search, platform)
  const pageKeys = formatShortcut('CommandOrControl+Enter', platform)
  const terms = searchTerms(query)
  const projectColor = (id: string | null): number | null => projects.find(project => project.id === id)?.color ?? null
  const showList = open && !onSearchPage
  const activeId = showList && current >= 0 && result.kind === 'done' ? `${optPrefix}-${current}` : undefined

  const foot = (left: string): ReactElement => (
    <div className="db-search-finder-foot">
      <span className="db-search-finder-count" role="status">{left}</span>
      <Tooltip text={t('finder.openInPage')} keys={pageKeys}>
        <button
          type="button"
          className="db-btn db-btn-quiet db-btn-sm"
          aria-keyshortcuts={platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter'}
          onMouseDown={(event) => {
            event.preventDefault()
          }}
          onClick={openSearchPage}
        >
          <span>{t('finder.all')}</span>
          <Icon name="right" className="db-icon-12" />
        </button>
      </Tooltip>
    </div>
  )

  let body: ReactElement
  if (query === '') {
    body = (
      <button
        type="button"
        className="db-menu-item"
        tabIndex={-1}
        onMouseDown={(event) => {
          event.preventDefault()
        }}
        onClick={openSearchPage}
      >
        <Icon name="search" />
        <span>{t('finder.openHint')}</span>
        <span className="db-menu-hint"><kbd className="db-kbd">↩</kbd></span>
      </button>
    )
  } else if (result.kind === 'error') {
    body = (
      <>
        <div className="db-search-finder-err">
          <p className="db-inline-error" role="alert">
            <Icon name="warning" />
            <span>{t('common.loadFailed', { reason: describeError(locale, result.error) })}</span>
            <Button
              size="sm"
              label={t('finder.retry')}
              onMouseDown={(event) => {
                event.preventDefault()
              }}
              onClick={() => {
                setReloadSeq(value => value + 1)
              }}
            />
          </p>
        </div>
        {foot('')}
      </>
    )
  } else if (result.kind !== 'done' || result.text !== query) {
    body = (
      <>
        <div className="db-search-finder-list" aria-busy="true">
          {['70%', '56%', '64%'].map(width => (
            <div className="db-search-skel db-search-skel-sm" key={width}>
              <Skeleton width={14} height={14} style={{ borderRadius: '50%' }} />
              <div>
                <Skeleton width={width} height={12} />
                <Skeleton width="30%" height={9} style={{ marginTop: 6 }} />
              </div>
            </div>
          ))}
        </div>
        {foot(t('finder.searching'))}
      </>
    )
  } else if (options.length === 0) {
    body = (
      <>
        <div className="db-search-finder-help">
          <div className="db-search-finder-help-title">{t('finder.none', { q: query })}</div>
          <p>{t('finder.archivedHint')}</p>
        </div>
        {foot('')}
      </>
    )
  } else {
    let index = 0
    const left = result.hasMore
      ? t('finder.countMore', { n: PAGE_SIZE, k: options.length })
      : options.length < hits.length
        ? t('finder.countPartial', { n: hits.length, k: options.length })
        : t(pluralUiKey(locale, 'finder.count', hits.length), { n: hits.length })
    body = (
      <>
        <div className="db-search-finder-list" role="listbox" id={LIST_ID} aria-label={t('finder.results')}>
          {GROUPS.map((kind) => {
            const group = options.filter(hit => hit.kind === kind)
            if (group.length === 0) return null
            const headId = `${optPrefix}-g-${kind}`
            return (
              <div role="group" aria-labelledby={headId} key={kind}>
                <div className="db-search-finder-group" id={headId}>{t(`finder.group.${kind === 'project' ? 'projects' : kind === 'task' ? 'tasks' : 'entries'}`)}</div>
                {group.map((hit) => {
                  const at = index++
                  const selected = at === current
                  const ai = hit.kind === 'entry' && hit.sourceKind !== null && hit.sourceKind !== 'user'
                  let mark: ReactElement
                  let sub: ReactElement | null
                  // 项目、任务的片段是「标题 + 说明」连起来截的：命中不全在标题里时，去掉开头重复的标题，剩下的当第二行。
                  const own = hit.kind === 'project' ? hit.projectName : hit.kind === 'task' ? hit.taskTitle : null
                  const title = own ?? hit.snippet
                  let rest = own === null ? '' : tidySnippet(hit.snippet)
                  if (own !== null && rest.startsWith(own)) rest = rest.slice(own.length).trim()
                  if (terms.every(term => normalizeText(title).includes(term))) rest = ''
                  const snip = rest === '' ? null : <span className="db-search-opt-snip"><Highlight text={rest} terms={terms} /></span>
                  if (hit.kind === 'project') {
                    mark = <span className={`db-dot ${colorClass(projectColor(hit.id))}`} aria-hidden="true" />
                    sub = snip
                  } else if (hit.kind === 'task') {
                    mark = <span className={colorClass(projectColor(hit.projectId))}><TaskCheck status={taskStatus.get(hit.id) ?? 'todo'} readOnly /></span>
                    sub = (
                      <>
                        {aiTasks.has(hit.id) ? <AiSource compact label={t('task.aiSource')} /> : null}
                        <span className={`db-dot ${colorClass(projectColor(hit.projectId))}`} aria-hidden="true" />
                        <span className="db-search-owner">{hit.projectName ?? t('nav.noproject')}</span>
                        {snip === null ? null : <><span aria-hidden="true">·</span>{snip}</>}
                      </>
                    )
                  } else {
                    mark = <Glyph kind="note" ai={ai} />
                    const owner = hit.taskTitle ?? hit.projectName ?? t('finder.inbox')
                    sub = (
                      <>
                        <span className="db-search-time">{dateTimeLabel(hit.at, tz, today)}</span>
                        <span aria-hidden="true">·</span>
                        <span className="db-search-owner">{owner}</span>
                        {ai && hit.sourceKind !== null
                          ? (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{`✦ ${sourceKindName(locale, hit.sourceKind)}`}</span>
                            </>
                          )
                          : null}
                      </>
                    )
                  }
                  return (
                    <div
                      key={`${hit.kind}:${hit.id}`}
                      className="db-search-opt"
                      role="option"
                      id={`${optPrefix}-${at}`}
                      aria-selected={selected}
                      data-active={selected ? '' : undefined}
                      data-ai={ai ? '' : undefined}
                      onMouseDown={(event) => {
                        event.preventDefault()
                      }}
                      onClick={() => {
                        openHit(hit)
                      }}
                    >
                      <span className="db-search-opt-mark">{mark}</span>
                      <span className="db-search-opt-main">
                        <span className="db-search-opt-title"><Highlight text={hit.kind === 'entry' ? entryLine(hit.snippet, terms) : title} terms={terms} /></span>
                        {sub === null ? null : <span className="db-search-opt-sub">{sub}</span>}
                      </span>
                    </div>
                  )
                })}
              </div>
            )
          })}
        </div>
        {foot(left)}
      </>
    )
  }

  return (
    <>
      <Tooltip text={t('nav.search')} keys={searchKeys}>
        <label
          ref={label}
          className="db-search db-no-drag"
          data-current={onSearchPage ? '' : undefined}
          aria-current={onSearchPage ? 'page' : undefined}
        >
          <Icon name="search" />
          <input
            ref={input}
            type="search"
            role="combobox"
            aria-expanded={showList}
            aria-controls={LIST_ID}
            aria-autocomplete="list"
            aria-activedescendant={activeId}
            aria-keyshortcuts={platform === 'darwin' ? 'Meta+F' : 'Control+F'}
            maxLength={SEARCH_QUERY_MAX_LENGTH}
            aria-label={t('nav.search')}
            placeholder={t('nav.search')}
            value={onSearchPage ? '' : text}
            onFocus={() => {
              if (onSearchPage) {
                handToPage()
                return
              }
              setOpen(true)
            }}
            onMouseDown={() => {
              if (!onSearchPage) setOpen(true)
            }}
            onChange={(event) => {
              setText(event.target.value)
              setActive(0)
              setOpen(true)
            }}
            onCompositionStart={() => {
              setComposing(true)
            }}
            onCompositionEnd={() => {
              setComposing(false)
            }}
            onKeyDown={onKeyDown}
          />
          {text === '' || onSearchPage
            ? <span className="db-kbd">{searchKeys}</span>
            : (
              <button
                type="button"
                className="db-search-clear"
                tabIndex={-1}
                aria-label={t('nav.searchClear')}
                title={`${t('nav.searchClear')} Esc`}
                onMouseDown={(event) => {
                  event.preventDefault()
                }}
                onClick={() => {
                  setText('')
                  input.current?.focus()
                }}
              >
                <Icon name="close" className="db-icon-12" />
              </button>
            )}
        </label>
      </Tooltip>
      {showList
        ? (
          <div
            ref={panel}
            className={`db-popover db-finder db-search-finder${query === '' ? ' db-search-finder-go' : ''}`}
            aria-label={t('finder.label')}
            style={place}
          >
            {body}
          </div>
        )
        : null}
    </>
  )
}
