// 全局搜索（需求 R-05，design-spec 7.5）：记录正文、任务标题与说明、项目名称与意图的全文搜索；
// 过滤：项目、任务、日期范围、来源类型、是否含收件箱与已归档；结果显示片段、归属、时间，点开到原文所在的页面。
// 读屏只播报一行状态（搜索中、找到几条、没有结果），结果列表本身不是 live 区域：否则每条结果（每页最多 50 条，
// 「加载更多」再来 50 条）都会被排队念一遍（N-08）。

import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react'
import { sourceKindName } from '../../../../shared/i18n/common.ts'
import type { EntrySourceKind, SearchHit, SearchQuery, UiPage } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { dateTimeLabel } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'

const PAGE_SIZE = 50
const SOURCE_KINDS: EntrySourceKind[] = ['user', 'ai_conversation', 'review_insight']

interface Filters {
  projectId: string
  taskId: string
  from: string
  to: string
  sourceKinds: EntrySourceKind[]
  includeInbox: boolean
  includeArchived: boolean
}

const DEFAULT_FILTERS: Filters = { projectId: '', taskId: '', from: '', to: '', sourceKinds: [], includeInbox: true, includeArchived: false }

export function buildQuery(text: string, filters: Filters, offset: number): SearchQuery {
  const query: SearchQuery = {
    text: text.trim(),
    includeInbox: filters.includeInbox,
    includeArchived: filters.includeArchived,
    limit: PAGE_SIZE,
    offset,
  }
  if (filters.projectId !== '') query.projectId = filters.projectId
  if (filters.taskId !== '') query.taskId = filters.taskId
  if (filters.from !== '') query.from = filters.from
  if (filters.to !== '') query.to = filters.to
  if (filters.sourceKinds.length > 0) query.sourceKinds = filters.sourceKinds
  return query
}

/** 结果点开到原文所在的页面：记录到它的任务、项目或收件箱；任务和项目到自己的页面。 */
export function pageForHit(hit: SearchHit): UiPage {
  if (hit.kind === 'task') return { name: 'task', id: hit.id }
  if (hit.kind === 'project') return { name: 'project', id: hit.id }
  if (hit.taskId !== null) return { name: 'task', id: hit.taskId }
  if (hit.projectId !== null) return { name: 'project', id: hit.projectId }
  return { name: 'inbox' }
}

export function SearchPage({ query }: { query?: string | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const [text, setText] = useState(query ?? '')
  const [submitted, setSubmitted] = useState(query ?? '')
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS)
  const [hits, setHits] = useState<SearchHit[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const seq = useRef(0)
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const tasks = useQuery('tasks.list', filters.projectId === '' ? { includeDone: true, includeArchived: true } : { projectId: filters.projectId, includeDone: true, includeArchived: true }, ['tasks'])

  useEffect(() => {
    // 顶栏搜索框再次提交时，页面换成新的关键词。
    setText(query ?? '')
    setSubmitted(query ?? '')
  }, [query])

  const search = async (offset: number): Promise<void> => {
    const id = ++seq.current
    if (submitted.trim() === '') {
      setHits([])
      setHasMore(false)
      setError(null)
      return
    }
    setLoading(true)
    try {
      const result = await controller.api.call('search.query', buildQuery(submitted, filters, offset))
      if (id !== seq.current) return
      setHits(prev => (offset === 0 ? result.hits : [...prev, ...result.hits]))
      setHasMore(result.hasMore)
      setError(null)
    } catch (failure: unknown) {
      if (id !== seq.current) return
      setError(describeError(locale, errorInfoOf(failure)))
    } finally {
      if (id === seq.current) setLoading(false)
    }
  }

  useEffect(() => {
    run(search(0))
  }, [submitted, filters])

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault()
    setSubmitted(text)
  }
  const patch = (next: Partial<Filters>): void => {
    setFilters(prev => ({ ...prev, ...next }))
  }

  let statusText = ''
  if (submitted.trim() !== '' && error === null) {
    if (loading) statusText = t('search.searching')
    else if (hits.length === 0) statusText = t('search.empty')
    else statusText = hasMore ? t('search.countMore', { count: hits.length }) : t('search.count', { count: hits.length })
  }

  return (
    <div className="db-page">
      <section className="db-page-main db-page-padded" aria-labelledby="db-search-title">
        <div className="db-toolbar">
          <h1 className="db-toolbar-title" id="db-search-title">{t('search.title')}</h1>
        </div>
        <form className="db-search-form" role="search" onSubmit={onSubmit}>
          <input
            className="db-input"
            type="search"
            aria-label={t('search.query')}
            placeholder={t('topbar.searchPlaceholder')}
            value={text}
            autoFocus
            onChange={(event) => {
              setText(event.target.value)
            }}
          />
          <button type="submit" className="db-button db-button-primary">{t('search.submit')}</button>
        </form>
        <fieldset className="db-search-filters">
          <legend className="db-field-label">{t('search.filters')}</legend>
          <label className="db-field">
            <span className="db-field-label">{t('search.project')}</span>
            <select
              className="db-select"
              value={filters.projectId}
              onChange={(event) => {
                patch({ projectId: event.target.value, taskId: '' })
              }}
            >
              <option value="">{t('search.anyProject')}</option>
              {(projects.data ?? []).map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
          </label>
          <label className="db-field">
            <span className="db-field-label">{t('search.task')}</span>
            <select
              className="db-select"
              value={filters.taskId}
              onChange={(event) => {
                patch({ taskId: event.target.value })
              }}
            >
              <option value="">{t('search.anyTask')}</option>
              {(tasks.data ?? []).map(item => <option key={item.task.id} value={item.task.id}>{item.task.title}</option>)}
            </select>
          </label>
          <label className="db-field">
            <span className="db-field-label">{t('search.from')}</span>
            <input
              className="db-input"
              type="date"
              value={filters.from}
              onChange={(event) => {
                patch({ from: event.target.value })
              }}
            />
          </label>
          <label className="db-field">
            <span className="db-field-label">{t('search.to')}</span>
            <input
              className="db-input"
              type="date"
              value={filters.to}
              onChange={(event) => {
                patch({ to: event.target.value })
              }}
            />
          </label>
          <div className="db-field">
            <span className="db-field-label">{t('search.sourceKinds')}</span>
            <div className="db-row">
              {SOURCE_KINDS.map(kind => (
                <label key={kind} className="db-check-label">
                  <input
                    type="checkbox"
                    checked={filters.sourceKinds.includes(kind)}
                    onChange={(event) => {
                      const checked = event.target.checked
                      setFilters(prev => ({
                        ...prev,
                        sourceKinds: checked ? [...prev.sourceKinds, kind] : prev.sourceKinds.filter(item => item !== kind),
                      }))
                    }}
                  />
                  {sourceKindName(locale, kind)}
                </label>
              ))}
            </div>
          </div>
          <label className="db-check-label">
            <input
              type="checkbox"
              checked={filters.includeInbox}
              onChange={(event) => {
                patch({ includeInbox: event.target.checked })
              }}
            />
            {t('search.includeInbox')}
          </label>
          <label className="db-check-label">
            <input
              type="checkbox"
              checked={filters.includeArchived}
              onChange={(event) => {
                patch({ includeArchived: event.target.checked })
              }}
            />
            {t('search.includeArchived')}
          </label>
        </fieldset>
        {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
        {submitted.trim() === '' ? <p className="db-empty">{t('search.prompt')}</p> : null}
        {/* 状态行一直在：live 区域要先存在，内容变化才会被播报。 */}
        <p className={`db-search-status ${!loading && hits.length === 0 && statusText !== '' ? 'db-empty' : 'db-muted'}`} role="status">{statusText}</p>
        <ul className="db-search-results">
          {hits.map(hit => (
            <li key={`${hit.kind}:${hit.id}`}>
              <button
                type="button"
                className="db-result"
                onClick={() => {
                  controller.navigate(pageForHit(hit))
                }}
              >
                <span className="db-result-meta">
                  <span className="db-marker">{t(hit.kind === 'entry' ? 'search.kind.entry' : hit.kind === 'task' ? 'search.kind.task' : 'search.kind.project')}</span>
                  <time>{dateTimeLabel(hit.at, tz, today)}</time>
                  {hit.projectName === null ? null : <span>{hit.projectName}</span>}
                  {hit.taskTitle === null || hit.kind === 'task' ? null : <span>{hit.taskTitle}</span>}
                  {hit.kind === 'entry' && hit.projectName === null && hit.taskTitle === null ? <span>{t('common.inbox')}</span> : null}
                  {hit.sourceKind === null || hit.sourceKind === 'user' ? null : <span className="db-entry-kind-ai">{sourceKindName(locale, hit.sourceKind)}</span>}
                </span>
                <span className="db-result-snippet">{hit.snippet}</span>
              </button>
            </li>
          ))}
        </ul>
        {hasMore
          ? (
            <button
              type="button"
              className="db-button"
              disabled={loading}
              onClick={() => {
                run(search(hits.length))
              }}
            >
              {t('common.loadMore')}
            </button>
          )
          : null}
      </section>
    </div>
  )
}
