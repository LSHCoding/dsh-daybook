// 常用事项选中后留在页面上，开始键才写入会话。计时、暂停和结束沿用全局会话。

import { useEffect, useId, useRef, useState, type ReactElement } from 'react'
import { formatDuration, sessionName, sessionStatusName } from '../../../../shared/i18n/common.ts'
import { formatLocalTime, localDateOf } from '../../../../shared/time.ts'
import type { FocusHistoryItem, FocusItem, Id, LocalDate } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { clockText, dayLabel, timeRange } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { sessionElapsed } from '../../session-time.ts'
import { Icon } from '../../ui/icons.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { useController, useMain, useNow, useQuery, useToday } from '../hooks.ts'
import { SessionDetailPanel } from '../task/FocusSessions.tsx'

export function FocusPage(): ReactElement {
  const [selectedId, setSelectedId] = useState<Id | null>(null)
  const [detail, setDetail] = useState<{ id: Id; title: string } | null>(null)
  const items = useQuery('focus.listItems', {}, ['focusItems'])
  const selected = items.data?.find(item => item.id === selectedId) ?? null

  return (
    <div className="db-page db-focus-page">
      <div className="db-focus-controls">
        <FocusItems query={items} selected={selected?.id ?? null} onSelect={setSelectedId} />
        <FocusTimer selected={selected} />
      </div>
      <div className="db-focus-results">
        <FocusOverview />
        <FocusHistory onOpen={setDetail} />
      </div>
      {detail === null ? null : (
        <FocusDetail id={detail.id} title={detail.title} onClose={() => {
          setDetail(null)
        }} />
      )}
    </div>
  )
}

function FocusItems({ query, selected, onSelect }: {
  query: ReturnType<typeof useQuery<'focus.listItems'>>
  selected: Id | null
  onSelect: (id: Id | null) => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const group = useId()
  const [adding, setAdding] = useState(false)
  const disabled = useMain(state => state.status?.dataError != null)

  const remove = async (item: FocusItem): Promise<void> => {
    const choice = await controller.confirm({
      title: t('focus.items.removeTitle'),
      message: t('focus.items.removeMessage', { title: item.title }),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'delete', label: t('common.delete'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'delete') return
    try {
      await controller.api.call('focus.removeItem', { id: item.id })
      if (selected === item.id) onSelect(null)
      controller.bump(['focusItems'])
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  const items = query.data ?? []
  return (
    <section className="db-focus-items" aria-labelledby="db-focus-items-title">
      <div className="db-section-head">
        <h1 className="db-toolbar-title" id="db-focus-items-title">{t('focus.items.title')}</h1>
        <button type="button" className="db-button" disabled={disabled} onClick={() => {
          setAdding(true)
        }}>
          <Icon name="plus" />
          {t('focus.items.add')}
        </button>
      </div>
      {query.error === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, query.error) })}</p>}
      {query.data === null && query.loading ? <p className="db-muted">{t('common.loading')}</p> : null}
      {query.data !== null && items.length === 0 ? <p className="db-empty">{t('focus.items.empty')}</p> : null}
      {items.length === 0 ? null : (
        <ul className="db-focus-item-list">
          <li className="db-focus-item">
            <label className="db-focus-item-choice">
              <input type="radio" name={group} checked={selected === null} onChange={() => {
                onSelect(null)
              }} />
              <span>{t('focus.items.none')}</span>
            </label>
          </li>
          {items.map(item => (
            <li className="db-focus-item" key={item.id}>
              <label className="db-focus-item-choice">
                <input type="radio" name={group} checked={selected === item.id} onChange={() => {
                  onSelect(item.id)
                }} />
                <span>{item.title}</span>
              </label>
              <button
                type="button"
                className="db-icon-button"
                aria-label={t('focus.items.remove', { title: item.title })}
                title={t('focus.items.remove', { title: item.title })}
                disabled={disabled}
                onClick={() => {
                  run(remove(item))
                }}
              >
                <Icon name="trash" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {adding ? <NewFocusItem onClose={() => {
        setAdding(false)
      }} /> : null}
    </section>
  )
}

function NewFocusItem({ onClose }: { onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const formId = useId()
  const [title, setTitle] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const save = async (): Promise<void> => {
    if (saving || title.trim() === '') return
    setSaving(true)
    setError(null)
    try {
      await controller.api.call('focus.createItem', { title: title.trim() })
      controller.bump(['focusItems'])
      onClose()
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
      setSaving(false)
    }
  }

  return (
    <Modal title={t('focus.items.add')} onClose={onClose} footer={(
      <>
        <button type="button" className="db-button" onClick={onClose}>{t('common.cancel')}</button>
        <button type="submit" form={formId} className="db-button db-button-primary" disabled={saving || title.trim() === ''}>{t('common.save')}</button>
      </>
    )}>
      <form className="db-form" id={formId} onSubmit={(event) => {
        event.preventDefault()
        run(save())
      }}>
        <label className="db-field">
          <span className="db-field-label">{t('focus.items.name')}</span>
          <input className="db-input" type="text" value={title} disabled={saving} onChange={(event) => {
            setTitle(event.target.value)
          }} onKeyDown={(event) => {
            if (event.key === 'Enter' && isComposingKey(event.nativeEvent)) event.preventDefault()
          }} />
        </label>
        {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
      </form>
    </Modal>
  )
}

function FocusTimer({ selected }: { selected: FocusItem | null }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const current = useMain(state => state.current)
  const disabled = useMain(state => state.status?.dataError != null)
  const session = current?.session
  const running = session?.status === 'running' && !session.reconcilePending
  const now = useNow(running ? 1000 : null)
  const label = current === null
    ? sessionName(locale, null, selected?.title)
    : sessionName(locale, current.taskTitle, current.session.focusTitle)
  const pending = session?.reconcilePending === true

  return (
    <section className="db-focus-timer" aria-labelledby="db-focus-timer-title">
      <h2 id="db-focus-timer-title" className="db-section-title">{t('focus.timer.title')}</h2>
      <div className="db-focus-clock">
        <span className="db-focus-time" role="timer">{clockText(session === undefined ? 0 : sessionElapsed(session, now))}</span>
        <span className="db-focus-timer-name">
          {label}
          {session === undefined ? null : (
            <span className="db-live" data-state={pending ? 'reconcile' : session.status}>
              {pending ? t('session.status.reconcile') : sessionStatusName(locale, session.status)}
            </span>
          )}
        </span>
      </div>
      <div className="db-focus-actions">
        {session === undefined ? (
          <button type="button" className="db-button db-button-primary" disabled={disabled} onClick={() => {
            run(controller.startSession(undefined, undefined, selected?.id))
          }}>
            <Icon name="play" />
            {t('focus.start')}
          </button>
        ) : pending ? (
          <button type="button" className="db-button db-button-warn" disabled={disabled} onClick={() => {
            run(controller.openReconcile())
          }}>{t('topbar.reconcile')}</button>
        ) : (
          <>
            <button type="button" className="db-button" disabled={disabled} onClick={() => {
              run(running ? controller.pauseSession(session.id) : controller.resumeSession(session.id))
            }}>
              <Icon name={running ? 'pause' : 'play'} />
              {t(running ? 'session.pause' : 'session.resume')}
            </button>
            <button type="button" className="db-button" disabled={disabled} onClick={() => {
              run(controller.endSession(session.id))
            }}>
              <Icon name="stop" />
              {t('session.end')}
            </button>
          </>
        )}
      </div>
    </section>
  )
}

function FocusOverview(): ReactElement {
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  const tz = useMain(state => state.tz)
  const running = useMain(state => state.current?.session.status === 'running' && !state.current.session.reconcilePending)
  const query = useQuery('focus.overview', {}, ['sessions'])
  const { reload } = query
  const scope = `${today}@${tz}`
  const previousScope = useRef(scope)

  useEffect(() => {
    if (previousScope.current === scope) return
    previousScope.current = scope
    reload()
  }, [scope, reload])

  useEffect(() => {
    if (!running) return undefined
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') reload()
    }, 30_000)
    window.addEventListener('focus', reload)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', reload)
    }
  }, [running, reload])

  const data = query.data
  return (
    <section className="db-focus-overview" aria-labelledby="db-focus-overview-title">
      <h2 id="db-focus-overview-title" className="db-section-title">{t('focus.overview.title')}</h2>
      {query.error === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, query.error) })}</p>}
      {data === null ? (query.loading ? <p className="db-muted">{t('common.loading')}</p> : null) : (
        <dl className="db-focus-metrics">
          <div className="db-focus-metric"><dt>{t('focus.overview.todayCount')}</dt><dd>{data.today.count.toLocaleString(locale)}</dd></div>
          <div className="db-focus-metric"><dt>{t('focus.overview.todayDuration')}</dt><dd>{formatDuration(locale, data.today.durationMs)}</dd></div>
          <div className="db-focus-metric"><dt>{t('focus.overview.totalCount')}</dt><dd>{data.total.count.toLocaleString(locale)}</dd></div>
          <div className="db-focus-metric"><dt>{t('focus.overview.totalDuration')}</dt><dd>{formatDuration(locale, data.total.durationMs)}</dd></div>
        </dl>
      )}
    </section>
  )
}

function FocusHistory({ onOpen }: { onOpen: (detail: { id: Id; title: string }) => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  const tz = useMain(state => state.tz)
  const current = useMain(state => state.current?.session ?? null)
  const now = useNow(current?.status === 'running' && !current.reconcilePending ? 30_000 : null)
  const historyVersion = useMain(state => state.versions.sessions + state.versions.tasks)
  const first = useQuery('focus.history', {}, ['sessions', 'tasks'])
  const [older, setOlder] = useState<{ version: number; page: NonNullable<typeof first.data> } | null>(null)
  const [loading, setLoading] = useState(false)
  // 修正或删除会话可能改变排序，旧分页的边界在数据变化后需要重新读取。
  const additional = older?.version === historyVersion ? older.page : null
  const next = additional === null ? first.data?.next : additional.next
  const groups = new Map<LocalDate, FocusHistoryItem[]>()
  for (const item of [...(first.data?.items ?? []), ...(additional?.items ?? [])]) {
    const day = localDateOf(item.startedAt, tz)
    const list = groups.get(day) ?? []
    list.push(item)
    groups.set(day, list)
  }

  const loadEarlier = async (): Promise<void> => {
    if (loading || first.loading || next == null) return
    setLoading(true)
    try {
      const page = await controller.api.call('focus.history', { before: next })
      setOlder({ version: historyVersion, page: { items: [...(additional?.items ?? []), ...page.items], next: page.next } })
    } catch (failure: unknown) {
      controller.toastError(failure)
    } finally {
      setLoading(false)
    }
  }

  return (
    <section className="db-focus-history" aria-labelledby="db-focus-history-title">
      <h2 id="db-focus-history-title" className="db-section-title">{t('focus.history.title')}</h2>
      {first.error === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, first.error) })}</p>}
      {first.data === null && first.loading ? <p className="db-muted">{t('common.loading')}</p> : null}
      {first.data !== null && groups.size === 0 ? <p className="db-empty">{t('focus.history.empty')}</p> : null}
      {[...groups].map(([day, items]) => (
        <div className="db-focus-day" key={day}>
          <h3 className="db-subtitle">{dayLabel(locale, day, today)}</h3>
          <ul className="db-focus-history-list">
            {items.map((item) => {
              const title = sessionName(locale, item.taskTitle, item.focusTitle)
              const active = current?.id === item.id ? current : null
              const pending = item.reconcilePending || active?.reconcilePending === true
              const status = pending ? t('session.status.reconcile') : sessionStatusName(locale, active?.status ?? item.status)
              const times = item.endedAt === null
                ? `${formatLocalTime(item.startedAt, tz)}–${status}`
                : timeRange(item.startedAt, item.endedAt, tz)
              const durationMs = active === null || item.reconcilePending ? item.durationMs : sessionElapsed(active, now)
              return (
                <li key={item.id}>
                  <button type="button" className="db-focus-history-row" onClick={() => {
                    onOpen({ id: item.id, title })
                  }}>
                    <span className="db-focus-history-dot" aria-hidden="true" />
                    <span className="db-focus-history-main">
                      <span className="db-focus-history-title">{title}</span>
                      <span className="db-focus-history-times">{times}</span>
                    </span>
                    <span className="db-focus-history-duration">{formatDuration(locale, durationMs)}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      ))}
      {next == null ? null : (
        <button type="button" className="db-button db-focus-load-more" disabled={loading || first.loading} onClick={() => {
          run(loadEarlier())
        }}>{loading ? t('common.loading') : t('focus.history.more')}</button>
      )}
    </section>
  )
}

function FocusDetail({ id, title, onClose }: { id: Id; title: string; onClose: () => void }): ReactElement {
  const t = useT()
  const running = useMain(state => state.current?.session.id === id && state.current.session.status === 'running')
  const now = useNow(running ? 1000 : null)
  return (
    <Modal title={title} onClose={onClose} closeOnBackdrop footer={<button type="button" className="db-button" onClick={onClose}>{t('common.close')}</button>}>
      <SessionDetailPanel id={id} now={now} onRemove={onClose} />
    </Modal>
  )
}
