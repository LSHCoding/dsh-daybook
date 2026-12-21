// 全局搜索页（需求 R-05，design-spec 7.5；V0.1.2 spec/search.md）：记录正文、任务标题与说明、项目名称与意图的全文搜索。
// 边打边搜（去抖 200ms，回车跳过去抖，带关键词进页时立即查），五个过滤胶囊，结果一页放得下时按类型分组、超过一页按时间平铺，命中处高亮。
// 关键词、过滤、已加载的结果放在总控 store 里（state.search），从结果跳出去再「‹ 返回」时还在。
// 读屏只播报页头里一行状态（搜索中、找到几条、没有结果），结果列表本身不是 live 区域：否则每条结果（每页最多 50 条，
// 「加载更多」再来 50 条）都会被排队念一遍（N-08）。

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { sourceKindName, tCommon } from '../../../../shared/i18n/common.ts'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'
import { SEARCH_QUERY_MAX_LENGTH } from '../../../../shared/limits.ts'
import { normalizeText, searchTerms, tidySnippet } from '../../../../shared/search-text.ts'
import type { EntrySourceKind, Id, LocalDate, Project, SearchHit, TaskListItem } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { colorClass, dateTimeLabel, shortDate } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { AiSource } from '../../ui/AiSource.tsx'
import { Sparkle } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { Chooser, type ChooserOption } from '../../ui/Chooser.tsx'
import { DateRangePopover, dateRangeText, type DateRangeQuick } from '../../ui/DateRangePopover.tsx'
import { EmptyState } from '../../ui/EmptyState.tsx'
import { FilterChip } from '../../ui/FilterChip.tsx'
import { Glyph } from '../../ui/Glyph.tsx'
import { Highlight } from '../../ui/Highlight.tsx'
import { Icon } from '../../ui/icons.tsx'
import { PageHead } from '../../ui/PageHead.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { Skeleton } from '../../ui/Skeleton.tsx'
import { TaskCheck } from '../../ui/TaskCheck.tsx'
import { useBack, useController, useMain, useQuery, useToday } from '../hooks.ts'
import {
  buildQuery, DEFAULT_FILTERS, isDefaultFilters, openSearchHit, pageForHit, quickRanges, restrictsToEntries, SEARCH_PAGE_SIZE,
  searchDataVersion, searchKey, SOURCE_KINDS,
  type SearchFilters,
} from '../search-model.ts'
import { MAIN_SEARCH_DEBOUNCE_MS } from '../SearchField.tsx'

export { buildQuery, pageForHit }

type PopKind = 'project' | 'task' | 'date' | 'source' | 'scope'
type Source = { ref: Id | null; deleted: boolean }

const GROUPS = ['project', 'task', 'entry'] as const

/** 字数按码点算：「会」一个字，「😀」也是一个字。 */
function isSingleChar(terms: readonly string[]): boolean {
  return terms.length > 0 && terms.every(term => Array.from(term).length === 1)
}

export function SearchPage({ query }: { query?: string | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const state = useMain(s => s.search)
  const dataVersion = useMain(s => searchDataVersion(s.versions))
  const { text, filters } = state
  const back = useBack()
  const input = useRef<HTMLInputElement>(null)
  const filterBar = useRef<HTMLDivElement>(null)
  const results = useRef<HTMLDivElement>(null)
  const composing = useRef(false)
  const immediate = useRef(false)
  const lastText = useRef(text)
  const mounted = useRef(false)
  const requestToken = useRef(0)
  const refocus = useRef<number | null>(null)
  const [pop, setPop] = useState<PopKind | null>(null)
  const [nudge, setNudge] = useState(0)
  const [rov, setRov] = useState(0)
  const [sources, setSources] = useState<Record<Id, Source>>({})
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const tasks = useQuery('tasks.list', { includeDone: true, includeArchived: true }, ['tasks', 'projects'])
  const projectById = useMemo(() => new Map((projects.data ?? []).map(project => [project.id, project])), [projects.data])
  const taskById = useMemo(() => new Map((tasks.data ?? []).map(item => [item.task.id, item])), [tasks.data])

  // 进页：带着新关键词进来（快速查找、⌘↩、Host 的 ui.show）时换成这个词，过滤复位，立即查；页面已经开着时只换关键词、过滤保留；
  // 「‹ 返回」回来时页面重新挂载，query 和上次一样，不动。
  useLayoutEffect(() => {
    if (query === undefined || query === controller.state.search.applied) {
      mounted.current = true
      return
    }
    immediate.current = true
    if (mounted.current) controller.patchSearch({ text: query, applied: query })
    else controller.resetSearch(query)
    mounted.current = true
  }, [controller, query])

  const key = searchKey(text, filters)
  useEffect(() => {
    const current = controller.state.search
    if (text.trim() === '') {
      if (current.status !== 'idle' || current.hits.length > 0) controller.patchSearch({ key: null, status: 'idle', hits: [], hasMore: false, flat: false, loadingMore: false, error: null })
      lastText.current = text
      return undefined
    }
    // 已有这组关键词和过滤的结果：数据没变、也不是回车时直接用（跳出去再返回）。数据变了（别处删了记录、改了任务）或按了回车，
    // 用同一个 key 静默重查：保留已显示的行、不闪骨架，加载过更多页时按已显示的条数查。重新挂载时 dataVersion 也和记下的比。
    const cached = current.key === key && current.status === 'done'
    if (cached && current.version === dataVersion && !immediate.current) {
      lastText.current = text
      return undefined
    }
    if (composing.current) return undefined
    const fire = (): void => {
      immediate.current = false
      lastText.current = text
      controller.recordSearchQuery(text)
      const queryVersion = searchDataVersion(controller.state.versions)
      const token = ++requestToken.current
      const shown = controller.state.search.hits.length
      if (!cached) controller.patchSearch({ key, status: 'loading', loadingMore: false, error: null })
      const request = buildQuery(text, filters, 0)
      if (cached) request.limit = Math.min(200, Math.max(SEARCH_PAGE_SIZE, shown))
      controller.api.call('search.query', request).then(
        (result) => {
          if (controller.state.search.key !== key || token !== requestToken.current) return
          controller.patchSearch({
            status: 'done',
            hits: result.hits,
            hasMore: result.hasMore,
            flat: cached ? controller.state.search.flat || result.hasMore : result.hasMore,
            version: queryVersion,
          })
          if (!cached) setRov(0)
        },
        (failure: unknown) => {
          if (controller.state.search.key !== key || token !== requestToken.current) return
          controller.patchSearch({ status: 'error', error: errorInfoOf(failure) })
        },
      )
    }
    // 只有关键词变了才去抖：改过滤、重试、回车、带词进页都马上查。
    if (immediate.current || text === lastText.current) {
      fire()
      return undefined
    }
    const timer = setTimeout(fire, MAIN_SEARCH_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [controller, key, nudge, dataVersion])

  // AI 来源的记录：SearchHit 只带 sourceKind，来源是哪段对话、哪份复盘要读一次 entries.get（一页里通常只有几条）。
  useEffect(() => {
    let cancelled = false
    const missing = state.hits.filter(hit => hit.kind === 'entry' && hit.sourceKind !== null && hit.sourceKind !== 'user' && sources[hit.id] === undefined)
    for (const hit of missing) {
      controller.api.call('entries.get', { id: hit.id }).then(
        (view) => {
          if (!cancelled) setSources(prev => ({ ...prev, [hit.id]: { ref: view.entry.sourceRef, deleted: view.sourceDeleted } }))
        },
        () => {
          if (!cancelled) setSources(prev => ({ ...prev, [hit.id]: { ref: null, deleted: true } }))
        },
      )
    }
    return () => {
      cancelled = true
    }
  }, [controller, state.hits])

  // 「加载更多」之后焦点交给新来的第一条。
  useEffect(() => {
    if (refocus.current === null) return
    const rows = rowButtons()
    const row = rows[refocus.current]
    if (row === undefined) return
    refocus.current = null
    setRov(rows.indexOf(row))
    row.focus()
  }, [state.hits])

  const rowButtons = (): HTMLElement[] => [...(results.current?.querySelectorAll<HTMLElement>('[data-roving="search-hits"]') ?? [])]

  const terms = searchTerms(text)
  const trimmed = text.trim()
  const loading = state.status === 'loading'
  const showHits = trimmed !== '' && state.status !== 'error'
  const hits = state.hits
  const noHits = state.status === 'done' && hits.length === 0
  const hideStatus = noHits

  let statusText = ''
  if (trimmed !== '' && state.status !== 'error') {
    if (loading || state.loadingMore) statusText = t('search.searching')
    else if (noHits) statusText = t('search.empty')
    else if (state.status === 'done') statusText = state.hasMore ? t(pluralUiKey(locale, 'search.countMore', hits.length), { count: hits.length }) : t(pluralUiKey(locale, 'search.count', hits.length), { count: hits.length })
  }

  const patchFilters = (next: Partial<SearchFilters>): void => {
    controller.patchSearch({ filters: { ...filters, ...next } })
  }
  const setText = (value: string): void => {
    controller.patchSearch({ text: value })
  }

  const loadMore = async (): Promise<void> => {
    if (state.loadingMore) return
    const at = hits.length
    const requestKey = key
    controller.patchSearch({ loadingMore: true })
    try {
      const result = await controller.api.call('search.query', buildQuery(text, filters, at))
      if (controller.state.search.key !== requestKey) return
      refocus.current = at
      controller.patchSearch({ hits: [...controller.state.search.hits, ...result.hits], hasMore: result.hasMore, loadingMore: false })
    } catch (failure: unknown) {
      if (controller.state.search.key !== requestKey) return
      controller.patchSearch({ loadingMore: false })
      controller.toastError(failure)
    }
  }

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'Enter') {
      event.preventDefault()
      immediate.current = true
      setNudge(value => value + 1)
      return
    }
    if (event.key === 'Escape') {
      if (text === '') return
      event.preventDefault()
      event.stopPropagation()
      setText('')
      return
    }
    if (event.key === 'ArrowDown') {
      const rows = rowButtons()
      const row = rows[Math.min(rov, rows.length - 1)]
      if (row === undefined) return
      event.preventDefault()
      row.focus()
    }
  }

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
    const rows = rowButtons()
    const at = rows.findIndex(row => row === document.activeElement)
    if (at === -1) return
    event.preventDefault()
    if (event.key === 'ArrowUp' && at === 0) {
      input.current?.focus()
      return
    }
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))
    setRov(next)
    rows[next]?.focus()
  }

  const clearFilters = (): void => {
    controller.patchSearch({ filters: DEFAULT_FILTERS })
    input.current?.focus()
  }

  const open = (hit: SearchHit): void => {
    openSearchHit(controller, hit, 'page', t('search.backLabel'))
  }

  const bar = (
    <div className="db-search-bar" role="search">
      <label className="db-search-field">
        <Icon name="search" />
        <input
          ref={input}
          className="db-search-input"
          type="search"
          data-search-input=""
          aria-label={t('search.query')}
          placeholder={t('search.placeholder')}
          maxLength={SEARCH_QUERY_MAX_LENGTH}
          autoComplete="off"
          spellCheck={false}
          autoFocus
          value={text}
          onChange={(event) => {
            setText(event.target.value)
          }}
          onCompositionStart={() => {
            composing.current = true
          }}
          onCompositionEnd={() => {
            composing.current = false
            setNudge(value => value + 1)
          }}
          onKeyDown={onInputKeyDown}
        />
        {text === ''
          ? null
          : (
            <Button
              iconOnly
              size="sm"
              variant="quiet"
              icon="close"
              className="db-search-qclear"
              label={t('nav.searchClear')}
              tip={`${t('nav.searchClear')} Esc`}
              tabIndex={-1}
              onMouseDown={(event) => {
                event.preventDefault()
              }}
              onClick={() => {
                setText('')
                input.current?.focus()
              }}
            />
          )}
      </label>
    </div>
  )

  const notes: string[] = []
  if (trimmed !== '' && restrictsToEntries(filters.sourceKinds)) notes.push(t('search.sourceNote'))
  if (trimmed !== '' && isSingleChar(terms) && state.status === 'done') notes.push(t('search.short'))
  if (trimmed !== '' && state.flat && state.status === 'done') notes.push(t('search.flatNote'))

  let content: ReactNode = null
  if (trimmed === '') {
    content = <EmptyState icon={<Icon name="search" className="db-icon-20" />} title={t('search.empty.title')} text={t('search.empty.text')} />
  } else if (state.status === 'error') {
    content = null
  } else if (hits.length === 0 && (loading || state.status === 'idle')) {
    content = <div className="db-search-results" aria-busy="true"><SearchSkeleton /></div>
  } else if (noHits) {
    const filtered = !isDefaultFilters({ ...filters, includeArchived: false })
    const body = filtered ? t('search.none.filtered') : !filters.includeArchived ? t('search.none.archived') : t('search.none.plain')
    let action: ReactElement | undefined
    if (filtered) action = <Button size="sm" label={t('search.f.clear')} onClick={clearFilters} />
    else if (!filters.includeArchived) {
      action = (
        <Button
          size="sm"
          label={t('search.none.withArchived')}
          onClick={() => {
            patchFilters({ includeArchived: true })
            // 把焦点放到「范围」胶囊，让人看得到改了什么。
            setTimeout(() => {
              filterBar.current?.querySelectorAll<HTMLElement>('.db-search-chip')[4]?.focus()
            }, 0)
          }}
        />
      )
    }
    content = <EmptyState icon={<Icon name="search" className="db-icon-20" />} title={t('search.none.title', { q: trimmed })} text={body} action={action} />
  } else if (showHits) {
    const row = (hit: SearchHit, index: number): ReactElement => (
      <li key={`${hit.kind}:${hit.id}`}>
        <HitRow
          hit={hit}
          terms={terms}
          flat={state.flat}
          index={index}
          roving={index === Math.min(rov, hits.length - 1)}
          project={hit.kind === 'project' ? projectById.get(hit.id) : undefined}
          task={hit.kind === 'task' ? taskById.get(hit.id) : undefined}
          projectOf={hit.projectId === null ? undefined : projectById.get(hit.projectId)}
          source={sources[hit.id]}
          tz={tz}
          today={today}
          locale={locale}
          onOpen={() => {
            open(hit)
          }}
          onFocus={() => {
            setRov(index)
          }}
        />
      </li>
    )
    let list: ReactNode
    if (state.flat) {
      list = <ul className="db-search-list db-search-flat" aria-label={t('search.results')}>{hits.map((hit, index) => row(hit, index))}</ul>
    } else {
      const order = new Map(hits.map((hit, index) => [hit, index]))
      list = GROUPS.map((kind) => {
        const group = hits.filter(hit => hit.kind === kind)
        if (group.length === 0) return null
        const name = t(`search.group.${kind}`)
        return (
          <section className="db-task-group db-search-group" aria-label={name} key={kind}>
            <div className="db-task-group-head">
              <h2 className="db-task-group-title">{name}</h2>
              <span className="db-count">{group.length}</span>
            </div>
            <ul className="db-search-list" aria-label={name}>{group.map(hit => row(hit, order.get(hit) ?? 0))}</ul>
          </section>
        )
      })
    }
    content = (
      <>
        <div className="db-search-results" ref={results} aria-busy={loading || state.loadingMore ? true : undefined} onKeyDown={onListKeyDown}>{list}</div>
        {state.hasMore
          ? (
            <div className="db-search-more">
              <Button
                label={t(state.loadingMore ? 'search.loadingMore' : 'common.loadMore')}
                disabled={state.loadingMore}
                onClick={() => {
                  run(loadMore())
                }}
              />
            </div>
          )
          : null}
      </>
    )
  }

  const disabled = trimmed === ''
  const togglePop = (kind: PopKind) => (): void => {
    setPop(current => (current === kind ? null : kind))
  }
  const closePop = (): void => {
    setPop(null)
  }
  const project = filters.projectId === '' ? undefined : projectById.get(filters.projectId)
  const task = filters.taskId === '' ? undefined : taskById.get(filters.taskId)

  return (
    <>
      <PageHead
        column
        title={t('search.title')}
        back={back}
        after={<span className={`db-pagehead-sub db-search-status${hideStatus ? ' db-sr-only' : ''}`} role="status">{statusText}</span>}
      />
      <div className="db-page-scroll" data-keep-scroll="search">
        <div className="db-col db-search-page">
          {state.status === 'error' && trimmed !== ''
            ? (
              <div className="db-inline-error" role="alert">
                <Icon name="warning" />
                <span>{t('common.loadFailed', { reason: state.error === null ? '' : describeError(locale, state.error) })}</span>
                <Button
                  size="sm"
                  label={t('finder.retry')}
                  onClick={() => {
                    immediate.current = true
                    controller.patchSearch({ key: null, status: 'idle' })
                    setNudge(value => value + 1)
                    input.current?.focus()
                  }}
                />
              </div>
            )
            : null}
          {bar}
          <div className="db-search-filters" role="group" aria-label={t('search.filters')} ref={filterBar}>
            <ProjectFilter
              open={pop === 'project'}
              projects={projects.data ?? []}
              project={project}
              disabled={disabled}
              onToggle={togglePop('project')}
              onClose={closePop}
              onChoose={(id) => {
                patchFilters(id === filters.projectId ? {} : { projectId: id, taskId: '' })
                closePop()
              }}
              current={filters.projectId}
            />
            <TaskFilter
              open={pop === 'task'}
              tasks={tasks.data ?? []}
              projectId={filters.projectId}
              task={task}
              current={filters.taskId}
              disabled={disabled}
              onToggle={togglePop('task')}
              onClose={closePop}
              onChoose={(id) => {
                patchFilters({ taskId: id })
                closePop()
              }}
            />
            <DateFilter
              open={pop === 'date'}
              from={filters.from === '' ? null : filters.from}
              to={filters.to === '' ? null : filters.to}
              today={today}
              disabled={disabled}
              onToggle={togglePop('date')}
              onClose={closePop}
              onChange={(range) => {
                patchFilters({ from: range.from ?? '', to: range.to ?? '' })
              }}
            />
            <SourceFilter
              open={pop === 'source'}
              sourceKinds={filters.sourceKinds}
              disabled={disabled}
              onToggle={togglePop('source')}
              onClose={closePop}
              onChange={(sourceKinds) => {
                patchFilters({ sourceKinds })
              }}
            />
            <ScopeFilter open={pop === 'scope'} filters={filters} disabled={disabled} onToggle={togglePop('scope')} onClose={closePop} onChange={patchFilters} />
            {isDefaultFilters(filters) ? null : <Button size="sm" variant="quiet" label={t('search.f.clear')} onClick={clearFilters} />}
          </div>
          {notes.map(note => (
            <p className="db-search-note" key={note}>
              <Icon name="info" className="db-icon-12" />
              <span>{note}</span>
            </p>
          ))}
          {content}
        </div>
      </div>
    </>
  )
}

function SearchSkeleton(): ReactElement {
  const row = (first: string, second: string): ReactElement => (
    <div className="db-search-skel" key={first}>
      <Skeleton width={16} height={16} style={{ borderRadius: '50%' }} />
      <div>
        <Skeleton width={first} height={14} />
        <Skeleton width={second} height={10} style={{ marginTop: 8 }} />
      </div>
    </div>
  )
  return (
    <>
      <div className="db-search-skel-group">
        <Skeleton width={64} height={12} style={{ margin: '6px 8px 10px' }} />
        {row('62%', '34%')}
        {row('48%', '28%')}
      </div>
      <div className="db-search-skel-group">
        <Skeleton width={64} height={12} style={{ margin: '6px 8px 10px' }} />
        {row('86%', '40%')}
        {row('74%', '36%')}
        {row('80%', '30%')}
      </div>
    </>
  )
}

// ───────────── 结果行 ─────────────

interface HitRowProps {
  hit: SearchHit
  terms: readonly string[]
  flat: boolean
  index: number
  roving: boolean
  project: Project | undefined
  task: TaskListItem | undefined
  projectOf: Project | undefined
  source: Source | undefined
  tz: string
  today: LocalDate
  locale: ReturnType<typeof useLocale>
  onOpen: () => void
  onFocus: () => void
}

function Sep(): ReactElement {
  return <span className="db-search-sep" aria-hidden="true">·</span>
}

function Dot({ color }: { color: number | null }): ReactElement {
  return <span className={`${colorClass(color)} db-search-dot`} aria-hidden="true"><span className="db-dot" /></span>
}

function HitRow({
  hit, terms, flat, roving, project, task, projectOf, source, tz, today, locale, onOpen, onFocus,
}: HitRowProps): ReactElement {
  const t = useT()
  const controller = useController()
  const kindWord = flat
    ? (
      <>
        <span className="db-search-kind">{t(`search.kind.${hit.kind}`)}</span>
        <Sep />
      </>
    )
    : null
  const base = {
    type: 'button' as const,
    className: 'db-search-hit db-focus-inset',
    'data-roving': 'search-hits',
    'data-fk': `hit:${hit.kind}:${hit.id}`,
    tabIndex: roving ? 0 : -1,
    onClick: onOpen,
    onFocus,
  }
  const edited = t('search.edited', { t: dateTimeLabel(hit.at, tz, today) })

  if (hit.kind === 'entry') {
    const ai = hit.sourceKind !== null && hit.sourceKind !== 'user'
    const sourceKind: EntrySourceKind = hit.sourceKind ?? 'user'
    let owner: ReactElement
    if (hit.taskId !== null) {
      owner = (
        <>
          <Dot color={projectOf?.color ?? null} />
          <span className="db-search-owner">{hit.taskTitle ?? ''}</span>
          {hit.projectName === null ? null : <><Sep /><span className="db-search-owner-p">{hit.projectName}</span></>}
        </>
      )
    } else if (hit.projectId !== null) {
      owner = (
        <>
          <Dot color={projectOf?.color ?? null} />
          <span className="db-search-owner">{hit.projectName ?? ''}</span>
        </>
      )
    } else {
      owner = (
        <>
          <Icon name="inbox" className="db-icon-12" />
          <span className="db-search-owner">{t('common.inbox')}</span>
        </>
      )
    }
    let src: ReactNode = null
    if (ai) {
      const ref = source?.ref ?? null
      let link: ReactNode = null
      if (source !== undefined) {
        if (source.deleted || ref === null) link = <AiSource label={t('task.aiSource')} deleted deletedLabel={tCommon(locale, 'sourceStatus.deleted')} />
        else {
          const review = sourceKind === 'review_insight'
          link = (
            <span
              onClick={(event) => {
                event.stopPropagation()
              }}
            >
              <AiSource
                as="span"
                tabbable={false}
                label={t(review ? 'entry.fromReview' : 'entry.fromConversation')}
                onOpen={() => {
                  controller.jump(review ? { name: 'review', id: ref } : { name: 'conversation', id: ref }, t('search.backLabel'))
                }}
              />
            </span>
          )
        }
      }
      src = (
        <>
          <Sep />
          <span className="db-search-srckind">{sourceKindName(locale, sourceKind)}</span>
          {link}
        </>
      )
    }
    return (
      <button {...base} data-ai={ai ? '' : undefined}>
        <span className="db-search-hit-mark"><Glyph kind="note" ai={ai} /></span>
        <span className="db-search-hit-main">
          <span className="db-search-hit-body"><Highlight text={tidySnippet(hit.snippet)} terms={terms} /></span>
          <span className="db-search-hit-meta">
            {kindWord}
            <span className="db-search-time">{dateTimeLabel(hit.at, tz, today)}</span>
            <Sep />
            {owner}
            {src}
          </span>
        </span>
      </button>
    )
  }

  if (hit.kind === 'task') {
    const title = task?.task.title ?? hit.taskTitle ?? hit.snippet
    const inTitle = terms.every(term => normalizeText(title).includes(term))
    let rest = tidySnippet(hit.snippet)
    if (rest.startsWith(title)) rest = rest.slice(title.length).trim()
    const archived = task !== undefined && (task.task.archivedAt !== null || task.projectArchived)
    const ai = task?.task.source === 'ai'
    return (
      <button {...base}>
        <span className={`db-search-hit-mark ${colorClass(task?.projectColor ?? null)}`}>
          <TaskCheck status={task?.task.status ?? 'todo'} readOnly />
        </span>
        <span className="db-search-hit-main">
          <span className="db-search-hit-title"><Highlight text={title} terms={terms} /></span>
          {inTitle || rest === '' ? null : <span className="db-search-hit-snip"><Highlight text={rest} terms={terms} /></span>}
          <span className="db-search-hit-meta">
            {kindWord}
            {ai ? <span className="db-search-aitask"><AiSource compact label={t('task.aiSource')} /></span> : null}
            <Dot color={task?.projectColor ?? null} />
            <span className="db-search-owner">{task?.projectName ?? hit.projectName ?? t('common.noProject')}</span>
            <Sep />
            <span className="db-search-time">{edited}</span>
            {archived ? <span className="db-tag db-tag-outline">{t('search.archived')}</span> : null}
          </span>
        </span>
      </button>
    )
  }

  const name = project?.name ?? hit.projectName ?? hit.snippet
  const inName = terms.every(term => normalizeText(name).includes(term))
  let intent = tidySnippet(hit.snippet)
  if (intent.startsWith(name)) intent = intent.slice(name.length).trim()
  return (
    <button {...base}>
      <span className="db-search-hit-mark"><Dot color={project?.color ?? null} /></span>
      <span className="db-search-hit-main">
        <span className="db-search-hit-title"><Highlight text={name} terms={terms} /></span>
        {inName || intent === '' ? null : <span className="db-search-hit-snip"><Highlight text={intent} terms={terms} /></span>}
        <span className="db-search-hit-meta">
          {kindWord}
          <span className="db-search-time">{edited}</span>
          {project !== undefined && project.archivedAt !== null ? <span className="db-tag db-tag-outline">{t('search.archived')}</span> : null}
        </span>
      </span>
    </button>
  )
}

// ───────────── 过滤胶囊和浮层 ─────────────

interface FilterBase {
  open: boolean
  disabled: boolean
  onToggle: () => void
  onClose: () => void
}

function ProjectFilter({ open, disabled, onToggle, onClose, projects, project, current, onChoose }: FilterBase & {
  projects: readonly Project[]
  project: Project | undefined
  current: string
  onChoose: (id: string) => void
}): ReactElement {
  const t = useT()
  const options: Array<ChooserOption<string>> = [
    { value: '', label: t('search.anyProject') },
    ...projects.map(item => ({ value: item.id, label: item.name, dotClass: colorClass(item.color), ...(item.archivedAt === null ? {} : { hint: t('search.archived') }) })),
  ]
  return (
    <Popover
      open={open}
      onClose={onClose}
      label={t('search.f.project')}
      className="db-search-pop"
      trigger={(
        <FilterChip
          label={t('search.f.project')}
          anyText={t('search.f.any')}
          haspopup="dialog"
          expanded={open}
          disabled={disabled}
          disabledTip={t('search.needQuery')}
          onClick={onToggle}
          {...(project === undefined ? {} : { value: project.name, valueText: project.name, pc: colorClass(project.color) })}
        />
      )}
    >
      <Chooser
        label={t('search.f.project')}
        placeholder={t('search.pick.projectSearch')}
        options={options}
        current={current}
        empty={t('search.pick.noProject')}
        onChoose={(option) => {
          onChoose(option.value)
        }}
      />
    </Popover>
  )
}

function TaskFilter({ open, disabled, onToggle, onClose, tasks, projectId, task, current, onChoose }: FilterBase & {
  tasks: readonly TaskListItem[]
  projectId: string
  task: TaskListItem | undefined
  current: string
  onChoose: (id: string) => void
}): ReactElement {
  const t = useT()
  const hint = (item: TaskListItem): string | undefined => {
    if (item.task.archivedAt !== null || item.projectArchived) return t('search.archived')
    if (item.task.status === 'done') return t('search.done')
    if (projectId === '') return item.projectName ?? t('common.noProject')
    return undefined
  }
  const options: Array<ChooserOption<string>> = [
    { value: '', label: t('search.anyTask') },
    ...tasks.filter(item => projectId === '' || item.task.projectId === projectId).map((item) => {
      const text = hint(item)
      const option: ChooserOption<string> = { value: item.task.id, label: item.task.title, dotClass: colorClass(item.projectColor) }
      if (text !== undefined) option.hint = text
      return option
    }),
  ]
  return (
    <Popover
      open={open}
      onClose={onClose}
      label={t('search.f.task')}
      className="db-search-pop db-search-pop-wide"
      trigger={(
        <FilterChip
          label={t('search.f.task')}
          anyText={t('search.f.any')}
          haspopup="dialog"
          expanded={open}
          disabled={disabled}
          disabledTip={t('search.needQuery')}
          onClick={onToggle}
          {...(task === undefined ? {} : { value: task.task.title, valueText: task.task.title })}
        />
      )}
    >
      <Chooser
        label={t('search.f.task')}
        placeholder={t('search.pick.taskSearch')}
        options={options}
        current={current}
        empty={t('search.pick.noTask')}
        onChoose={(option) => {
          onChoose(option.value)
        }}
      />
    </Popover>
  )
}

function quickHint(t: Translate, from: LocalDate, to: LocalDate): string {
  return from === to ? shortDate(from) : dateRangeText(t, { from, to })
}

function quickItems(t: Translate, today: LocalDate): DateRangeQuick[] {
  return quickRanges(today).map(range => ({
    key: range.key,
    from: range.from,
    to: range.to,
    label: t(range.key === 'any' ? 'search.date.any' : range.key === 'today' ? 'search.date.qtoday' : range.key === '7' ? 'search.date.q7' : 'search.date.q30'),
    ...(range.from === null || range.to === null ? {} : { hint: quickHint(t, range.from, range.to) }),
  }))
}

function DateFilter({ open, disabled, onToggle, onClose, from, to, today, onChange }: FilterBase & {
  from: LocalDate | null
  to: LocalDate | null
  today: LocalDate
  onChange: (range: { from: LocalDate | null; to: LocalDate | null }) => void
}): ReactElement {
  const t = useT()
  const quick = quickItems(t, today)
  const set = from !== null || to !== null
  const text = set ? (quick.find(item => item.from === from && item.to === to)?.label ?? dateRangeText(t, { from, to })) : ''
  return (
    <DateRangePopover
      open={open}
      onClose={onClose}
      from={from}
      to={to}
      today={today}
      quick={quick}
      note={t('search.date.note')}
      label={t('search.f.date')}
      onChange={onChange}
      trigger={(
        <FilterChip
          label={t('search.f.date')}
          anyText={t('search.f.any')}
          haspopup="dialog"
          expanded={open}
          disabled={disabled}
          disabledTip={t('search.needQuery')}
          onClick={onToggle}
          {...(set ? { value: text, valueText: text } : {})}
        />
      )}
    />
  )
}

/** 来源、范围的菜单：menuitemcheckbox，勾选不关浮层，焦点留在那一项；↑↓ 在项之间移。 */
function CheckMenu({ label, children, note }: { label: string; children: ReactNode; note: string }): ReactElement {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')]
    const at = items.findIndex(item => item === document.activeElement)
    event.preventDefault()
    items[(at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
  }
  return (
    <div role="presentation" onKeyDown={onKeyDown} aria-label={label}>
      {children}
      <div className="db-menu-sep" />
      <p className="db-search-pop-note">{note}</p>
    </div>
  )
}

interface CheckItemProps {
  checked: boolean
  label: string
  hint?: ReactNode
  first?: boolean
  onToggle: () => void
}

function CheckItem({ checked, label, hint, first = false, onToggle }: CheckItemProps): ReactElement {
  return (
    <button
      type="button"
      className="db-menu-item"
      role="menuitemcheckbox"
      aria-checked={checked}
      tabIndex={-1}
      {...(first ? { 'data-autofocus': '' } : {})}
      onClick={onToggle}
    >
      <Icon name="check" className="db-menu-check" />
      <span>{label}</span>
      {hint === undefined ? null : <span className="db-menu-hint">{hint}</span>}
    </button>
  )
}

function SourceFilter({ open, disabled, onToggle, onClose, sourceKinds, onChange }: FilterBase & {
  sourceKinds: readonly EntrySourceKind[]
  onChange: (next: EntrySourceKind[]) => void
}): ReactElement {
  const t = useT()
  const locale = useLocale()
  const all = sourceKinds.length === 0 || sourceKinds.length === SOURCE_KINDS.length
  const aiOnly = sourceKinds.length === 2 && !sourceKinds.includes('user')
  const text = all
    ? ''
    : aiOnly ? t('search.src.ai') : SOURCE_KINDS.filter(kind => sourceKinds.includes(kind)).map(kind => sourceKindName(locale, kind)).join(t('search.scope.join'))
  const toggle = (kind: EntrySourceKind): void => {
    onChange(sourceKinds.includes(kind) ? sourceKinds.filter(item => item !== kind) : [...sourceKinds, kind])
  }
  return (
    <Popover
      open={open}
      onClose={onClose}
      role="menu"
      label={t('search.sourceKinds')}
      className="db-menu db-search-pop"
      trigger={(
        <FilterChip
          label={t('search.sourceKinds')}
          anyText={t('search.f.any')}
          haspopup="menu"
          expanded={open}
          disabled={disabled}
          disabledTip={t('search.needQuery')}
          onClick={onToggle}
          {...(all ? {} : { value: aiOnly ? <><span className="db-search-chip-ai"><Sparkle /></span>{text}</> : text, valueText: text })}
        />
      )}
    >
      <CheckMenu label={t('search.sourceKinds')} note={t('search.source.help')}>
        {SOURCE_KINDS.map((kind, index) => (
          <CheckItem
            key={kind}
            first={index === 0}
            checked={sourceKinds.includes(kind)}
            label={sourceKindName(locale, kind)}
            hint={kind === 'user' ? undefined : <span className="db-search-ai-hint"><Sparkle />AI</span>}
            onToggle={() => {
              toggle(kind)
            }}
          />
        ))}
      </CheckMenu>
    </Popover>
  )
}

function ScopeFilter({ open, disabled, onToggle, onClose, filters, onChange }: FilterBase & {
  filters: SearchFilters
  onChange: (next: Partial<SearchFilters>) => void
}): ReactElement {
  const t = useT()
  const parts: string[] = []
  if (!filters.includeInbox) parts.push(t('search.scope.noInbox'))
  if (filters.includeArchived) parts.push(t('search.includeArchived'))
  const text = parts.join(t('search.scope.join'))
  return (
    <Popover
      open={open}
      onClose={onClose}
      role="menu"
      label={t('search.f.scope')}
      className="db-menu db-search-pop db-search-pop-wide"
      trigger={(
        <FilterChip
          label={t('search.f.scope')}
          anyText={t('search.f.any')}
          haspopup="menu"
          expanded={open}
          disabled={disabled}
          disabledTip={t('search.needQuery')}
          onClick={onToggle}
          {...(parts.length === 0 ? {} : { value: text, valueText: text })}
        />
      )}
    >
      <CheckMenu label={t('search.f.scope')} note={t('search.scope.help')}>
        <CheckItem
          first
          checked={filters.includeInbox}
          label={t('search.includeInbox')}
          hint={t('search.scope.inboxHint')}
          onToggle={() => {
            onChange({ includeInbox: !filters.includeInbox })
          }}
        />
        <CheckItem
          checked={filters.includeArchived}
          label={t('search.includeArchived')}
          hint={t('search.scope.archivedHint')}
          onToggle={() => {
            onChange({ includeArchived: !filters.includeArchived })
          }}
        />
      </CheckMenu>
    </Popover>
  )
}
