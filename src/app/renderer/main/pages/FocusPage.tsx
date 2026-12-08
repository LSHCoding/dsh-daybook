// 专注页（V0.1.1 方案 A「原生精修」）：
// 左栏上方置顶主计时卡（目标选择胶囊、48px 等宽时钟、单一控制中心），下方为去表单化的常用事项列表（点选切换、再次点击恢复独立专注、行内新增）；
// 右栏上方为精炼三栏指标与近 7 天专注节奏柱状图，下方为按天汇总并按所属项目着色的专注历史记录。

import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement } from 'react'
import { formatDuration, sessionName, sessionStatusName, weekdayName } from '../../../../shared/i18n/common.ts'
import { addDays, dayRange, formatLocalTime, localDateOf, weekdayOf } from '../../../../shared/time.ts'
import type { CalendarFocusInterval, FocusHistoryItem, FocusItem, Id, LocalDate } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { clockText, colorClass, dayLabel, relativeDay, timeRange } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { sessionElapsed } from '../../session-time.ts'
import { Icon } from '../../ui/icons.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { useController, useMain, useNow, useQuery, useToday } from '../hooks.ts'
import { SessionDetailDialog } from '../task/FocusSessions.tsx'

export function FocusPage(): ReactElement {
  const [selectedId, setSelectedId] = useState<Id | null>(null)
  const [detail, setDetail] = useState<{ id: Id; title: string } | null>(null)
  const items = useQuery('focus.listItems', {}, ['focusItems'])
  const selected = items.data?.find(item => item.id === selectedId) ?? null

  return (
    <div className="db-page db-focus-page">
      <div className="db-focus-controls">
        <FocusTimer items={items.data ?? []} selected={selected} onSelect={setSelectedId} />
        <FocusItems query={items} selected={selected?.id ?? null} onSelect={setSelectedId} />
      </div>
      <div className="db-focus-results">
        <FocusOverview />
        <FocusHistory onOpen={setDetail} />
      </div>
      {detail === null ? null : (
        <SessionDetailDialog id={detail.id} title={detail.title} onClose={() => {
          setDetail(null)
        }} />
      )}
    </div>
  )
}

function FocusTimer({ items, selected, onSelect }: {
  items: readonly FocusItem[]
  selected: FocusItem | null
  onSelect: (id: Id | null) => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const current = useMain(state => state.current)
  const disabled = useMain(state => state.status?.dataError != null)
  const [targetMenu, setTargetMenu] = useState(false)
  const session = current?.session
  const running = session?.status === 'running' && !session.reconcilePending
  const now = useNow(running ? 1000 : null)
  const label = current === null
    ? sessionName(locale, null, selected?.title)
    : sessionName(locale, current.taskTitle, current.session.focusTitle)
  const pending = session?.reconcilePending === true

  return (
    <section className="db-focus-timer" data-running={running || undefined} aria-labelledby="db-focus-timer-title">
      <h2 id="db-focus-timer-title" className="db-sr-only">{t('focus.timer.title')}</h2>
      {session === undefined ? (
        <Popover
          open={targetMenu}
          onClose={() => {
            setTargetMenu(false)
          }}
          label={t('focus.timer.target')}
          role="menu"
          trigger={(
            <button
              type="button"
              className="db-focus-target-pill"
              disabled={disabled}
              aria-label={t('focus.timer.target')}
              aria-haspopup="menu"
              aria-expanded={targetMenu}
              onClick={() => {
                setTargetMenu(value => !value)
              }}
            >
              <span className="db-dot-ring" aria-hidden="true" />
              <span className="db-focus-target-text">{label}</span>
              <Icon name="chevron-down" />
            </button>
          )}
        >
          <button
            type="button"
            className="db-menu-item"
            role="menuitemradio"
            aria-checked={selected === null}
            onClick={() => {
              onSelect(null)
              setTargetMenu(false)
            }}
          >
            <span className="db-dot-ring" aria-hidden="true" />
            <span>{sessionName(locale, null)}</span>
            {selected === null ? <Icon name="check" className="db-menu-check" /> : null}
          </button>
          {items.length === 0 ? null : <div className="db-menu-sep" role="separator" />}
          {items.map(item => (
            <button
              key={item.id}
              type="button"
              className="db-menu-item"
              role="menuitemradio"
              aria-checked={selected?.id === item.id}
              onClick={() => {
                onSelect(item.id)
                setTargetMenu(false)
              }}
            >
              <Icon name="ring" />
              <span>{item.title}</span>
              {selected?.id === item.id ? <Icon name="check" className="db-menu-check" /> : null}
            </button>
          ))}
        </Popover>
      ) : (
        <div className="db-focus-active-pill">
          <span className="db-focus-timer-name">{label}</span>
          <span className="db-live" data-state={pending ? 'reconcile' : session.status}>
            {pending ? t('session.status.reconcile') : sessionStatusName(locale, session.status)}
          </span>
        </div>
      )}

      <div className="db-focus-clock">
        <span className="db-focus-time" role="timer">
          {clockText(session === undefined ? 0 : sessionElapsed(session, now))}
        </span>
        <span className="db-focus-sub">
          {session === undefined
            ? t('focus.timer.hint')
            : `${formatLocalTime(session.startedAt, tz)}${current?.projectName ? ` · ${current.projectName}` : ''}`}
        </span>
      </div>

      <div className="db-focus-actions">
        {session === undefined ? (
          <button
            type="button"
            className="db-button db-button-primary db-focus-start-btn"
            disabled={disabled}
            onClick={() => {
              run(controller.startSession(undefined, undefined, selected?.id))
            }}
          >
            <Icon name="play" />
            {t('focus.start')}
          </button>
        ) : pending ? (
          <button
            type="button"
            className="db-button db-button-warn"
            disabled={disabled}
            onClick={() => {
              run(controller.openReconcile())
            }}
          >
            {t('topbar.reconcile')}
          </button>
        ) : (
          <>
            <button
              type="button"
              className="db-button db-button-primary"
              disabled={disabled}
              onClick={() => {
                run(running ? controller.pauseSession(session.id) : controller.resumeSession(session.id))
              }}
            >
              <Icon name={running ? 'pause' : 'play'} />
              {t(running ? 'session.pause' : 'session.resume')}
            </button>
            <button
              type="button"
              className="db-button"
              disabled={disabled}
              onClick={() => {
                run(controller.endSession(session.id))
              }}
            >
              <Icon name="stop" />
              {t('session.end')}
            </button>
            <button
              type="button"
              className="db-button"
              disabled={disabled}
              onClick={() => {
                const entryLabel = current?.taskTitle === null
                  ? sessionName(locale, null, session.focusTitle)
                  : t('composer.sessionOf', { task: current?.taskTitle ?? label })
                controller.openComposer({ target: { kind: 'session', id: session.id }, label: entryLabel, allowChange: false })
              }}
            >
              <Icon name="plus" />
              {t('session.detail.addEntry')}
            </button>
          </>
        )}
      </div>
    </section>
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
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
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

  const cancelAdd = (): void => {
    if (saving) return
    setAdding(false)
    setDraft('')
    setAddError(null)
  }

  const saveAdd = async (): Promise<void> => {
    if (saving || draft.trim() === '') return
    setSaving(true)
    setAddError(null)
    try {
      const created = await controller.api.call('focus.createItem', { title: draft.trim() })
      controller.bump(['focusItems'])
      onSelect(created.id)
      setDraft('')
      setAdding(false)
    } catch (failure: unknown) {
      setAddError(describeError(locale, errorInfoOf(failure)))
    } finally {
      setSaving(false)
    }
  }

  const onAddSubmit = (event: FormEvent): void => {
    event.preventDefault()
    run(saveAdd())
  }

  const onAddKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      cancelAdd()
    }
  }

  const items = query.data ?? []
  return (
    <section className="db-focus-items" aria-labelledby="db-focus-items-title">
      <div className="db-focus-items-head">
        <h1 className="db-focus-items-title" id="db-focus-items-title">{t('focus.items.title')}</h1>
        {items.length === 0 ? null : <span className="db-focus-items-hint">{t('focus.items.hint')}</span>}
      </div>
      {query.error === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, query.error) })}</p>}
      {query.data === null && query.loading ? <p className="db-muted">{t('common.loading')}</p> : null}
      {query.data !== null && items.length === 0 && !adding ? <p className="db-focus-items-empty">{t('focus.items.empty')}</p> : null}
      {items.length === 0 ? null : (
        <ul className="db-focus-item-list">
          {items.map((item) => {
            const isSelected = selected === item.id
            return (
              <li className="db-focus-item" data-selected={isSelected || undefined} key={item.id}>
                <button
                  type="button"
                  className="db-focus-item-select"
                  aria-pressed={isSelected}
                  disabled={disabled}
                  onClick={() => {
                    onSelect(isSelected ? null : item.id)
                  }}
                >
                  <span className="db-focus-item-mark" aria-hidden="true">
                    <Icon name={isSelected ? 'check' : 'ring'} />
                  </span>
                  <span className="db-focus-item-name">{item.title}</span>
                </button>
                <span className="db-focus-item-ops">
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
                </span>
              </li>
            )
          })}
        </ul>
      )}
      {adding ? (
        <form className="db-focus-inline-add" onSubmit={onAddSubmit}>
          <div className="db-focus-inline-row">
            <input
              className="db-input"
              type="text"
              aria-label={t('focus.items.name')}
              placeholder={t('focus.items.name')}
              value={draft}
              disabled={saving}
              autoFocus
              onChange={(event) => {
                setDraft(event.target.value)
                setAddError(null)
              }}
              onKeyDown={onAddKeyDown}
            />
            <button type="submit" className="db-button db-button-small db-button-primary" disabled={saving || draft.trim() === ''}>
              {t('common.save')}
            </button>
            <button type="button" className="db-button db-button-small" disabled={saving} onClick={cancelAdd}>
              {t('common.cancel')}
            </button>
          </div>
          {addError === null ? null : <p className="db-form-error" role="alert">{addError}</p>}
        </form>
      ) : (
        <button
          type="button"
          className="db-focus-add-btn"
          disabled={disabled}
          onClick={() => {
            setAdding(true)
          }}
        >
          <Icon name="plus" />
          {t('focus.items.inlineAdd')}
        </button>
      )}
    </section>
  )
}

/** 柱状图顶部的紧凑时长（如 1h20m、45m）；0 时返回空串保持干净。 */
function barDurationText(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes <= 0) return ''
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  if (h === 0) return `${m}m`
  return m === 0 ? `${h}h` : `${h}h${m}m`
}

function computeDailyBars(
  days: readonly LocalDate[],
  tz: string,
  intervals: readonly CalendarFocusInterval[],
  nowMs: number,
  pendingSession: { id: Id; lastActivityAt: number } | null,
): Array<{ date: LocalDate; durationMs: number }> {
  const ranges = days.map(date => ({ date, ...dayRange(date, date, tz) }))
  return ranges.map(({ date, start, end }) => {
    let durationMs = 0
    for (const interval of intervals) {
      const effectiveEnd = interval.endAt !== null
        ? interval.endAt
        : pendingSession?.id === interval.sessionId
          ? pendingSession.lastActivityAt
          : nowMs
      const overlap = Math.min(effectiveEnd, end) - Math.max(interval.startAt, start)
      if (overlap > 0) durationMs += overlap
    }
    return { date, durationMs }
  })
}

function FocusOverview(): ReactElement {
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  const tz = useMain(state => state.tz)
  const current = useMain(state => state.current?.session ?? null)
  const running = current?.status === 'running' && !current.reconcilePending
  const now = useNow(running ? 30_000 : null)
  const query = useQuery('focus.overview', {}, ['sessions'])
  const days = useMemo(() => Array.from({ length: 7 }, (_, index) => addDays(today, index - 6)), [today])
  const weekWindow = useMemo(() => dayRange(days[0] ?? today, today, tz), [days, today, tz])
  const rangeQuery = useQuery('sessions.range', { from: weekWindow.start, to: weekWindow.end }, ['sessions'])
  const { reload } = query
  const { reload: reloadRange } = rangeQuery
  const scope = `${today}@${tz}`
  const previousScope = useRef(scope)

  useEffect(() => {
    if (previousScope.current === scope) return
    previousScope.current = scope
    reload()
    reloadRange()
  }, [scope, reload, reloadRange])

  useEffect(() => {
    if (!running) return undefined
    const refresh = (): void => {
      if (document.visibilityState === 'hidden') return
      reload()
      reloadRange()
    }
    const timer = setInterval(refresh, 30_000)
    window.addEventListener('focus', refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [running, reload, reloadRange])

  const pendingSession = current !== null && current.reconcilePending ? { id: current.id, lastActivityAt: current.lastActivityAt } : null
  const bars = useMemo(
    () => computeDailyBars(days, tz, rangeQuery.data ?? [], now, pendingSession),
    [days, tz, rangeQuery.data, now, pendingSession],
  )
  const weekTotalMs = bars.reduce((sum, bar) => sum + bar.durationMs, 0)
  const maxBarMs = Math.max(30 * 60_000, ...bars.map(bar => bar.durationMs))
  const data = query.data

  return (
    <section className="db-focus-overview" aria-labelledby="db-focus-overview-title">
      <h2 id="db-focus-overview-title" className="db-sr-only">{t('focus.overview.title')}</h2>
      {query.error === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, query.error) })}</p>}
      {data === null ? (query.loading ? <p className="db-muted">{t('common.loading')}</p> : null) : (
        <div className="db-focus-overview-card">
          <dl className="db-focus-metrics">
            <div className="db-focus-metric">
              <dt>{t('focus.overview.today')}</dt>
              <dd>{formatDuration(locale, data.today.durationMs)}</dd>
              <span className="db-focus-metric-sub">{t('focus.overview.sessions', { count: data.today.count })}</span>
            </div>
            <div className="db-focus-metric">
              <dt>{t('focus.overview.last7')}</dt>
              <dd>{formatDuration(locale, weekTotalMs)}</dd>
              <span className="db-focus-metric-sub">{t('focus.overview.dailyAvg', { duration: formatDuration(locale, Math.round(weekTotalMs / 7)) })}</span>
            </div>
            <div className="db-focus-metric">
              <dt>{t('focus.overview.total')}</dt>
              <dd>{formatDuration(locale, data.total.durationMs)}</dd>
              <span className="db-focus-metric-sub">{t('focus.overview.sessions', { count: data.total.count })}</span>
            </div>
          </dl>
          <div className="db-focus-chart">
            <div className="db-focus-chart-head">
              <span>{t('focus.overview.chartTitle')}</span>
              <span className="db-focus-chart-legend">{t('focus.overview.chartLegend')}</span>
            </div>
            <div className="db-focus-bars" role="list" aria-label={t('focus.overview.chartTitle')}>
              {bars.map(({ date, durationMs }) => {
                const isToday = date === today
                const ratio = durationMs <= 0 ? 0 : Math.max(8, Math.round((durationMs / maxBarMs) * 100))
                const dayText = isToday ? t('day.today') : weekdayName(locale, weekdayOf(date))
                return (
                  <div
                    key={date}
                    role="listitem"
                    className="db-focus-bar-col"
                    data-today={isToday || undefined}
                    aria-label={`${dayLabel(locale, date, today)} · ${formatDuration(locale, durationMs)}`}
                  >
                    <span className="db-focus-bar-val">{barDurationText(durationMs)}</span>
                    <span className="db-focus-bar-track" data-empty={durationMs <= 0 || undefined} aria-hidden="true">
                      {ratio > 0 ? <span className="db-focus-bar-fill" style={{ height: `${ratio}%` }} /> : null}
                    </span>
                    <span className="db-focus-bar-day">{dayText}</span>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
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
  const historyVersion = useMain(state => state.versions.sessions + state.versions.tasks + state.versions.projects)
  const first = useQuery('focus.history', {}, ['sessions', 'tasks', 'projects'])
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
      <div className="db-focus-history-head">
        <h2 id="db-focus-history-title" className="db-section-title">{t('focus.history.title')}</h2>
        {groups.size === 0 ? null : <span className="db-focus-history-legend">{t('focus.history.legend')}</span>}
      </div>
      {first.error === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, first.error) })}</p>}
      {first.data === null && first.loading ? <p className="db-muted">{t('common.loading')}</p> : null}
      {first.data !== null && groups.size === 0 ? <p className="db-empty">{t('focus.history.empty')}</p> : null}
      {[...groups].map(([day, items]) => {
        const rel = relativeDay(locale, day, today)
        const headingText = rel === null ? dayLabel(locale, day, today) : `${rel} · ${dayLabel(locale, day, today)}`
        const dayTotalMs = items.reduce((sum, item) => {
          const active = current?.id === item.id ? current : null
          const ms = active === null || item.reconcilePending ? item.durationMs : sessionElapsed(active, now)
          return sum + ms
        }, 0)
        return (
          <div className="db-focus-day" key={day}>
            <div className="db-focus-day-head">
              <h3 className="db-subtitle">{headingText}</h3>
              <span className="db-focus-day-total">{t('focus.history.dayTotal', { duration: formatDuration(locale, dayTotalMs) })}</span>
            </div>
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
                const isTask = item.taskId !== null
                const originLabel = isTask ? (item.projectName ?? t('common.noProject')) : sessionName(locale, null)
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="db-focus-history-row"
                      onClick={() => {
                        onOpen({ id: item.id, title })
                      }}
                    >
                      {isTask
                        ? <span className={`db-dot ${colorClass(item.projectColor ?? null)}`} aria-hidden="true" />
                        : <span className="db-dot-ring" aria-hidden="true" />}
                      <span className="db-focus-history-main">
                        <span className="db-focus-history-line1">
                          <span className="db-focus-history-title">{title}</span>
                          {item.endedAt === null ? (
                            <span className="db-live" data-state={pending ? 'reconcile' : (active?.status ?? item.status)}>{status}</span>
                          ) : null}
                        </span>
                        <span className="db-focus-history-times">{`${times} · ${originLabel}`}</span>
                      </span>
                      <span className="db-focus-history-duration">{formatDuration(locale, durationMs)}</span>
                      <Icon name="chevron-right" className="db-focus-history-chev" />
                    </button>
                  </li>
                )
              })}
            </ul>
          </div>
        )
      })}
      {next == null ? null : (
        <button
          type="button"
          className="db-button db-focus-load-more"
          disabled={loading || first.loading}
          onClick={() => {
            run(loadEarlier())
          }}
        >
          {loading ? t('common.loading') : t('focus.history.more')}
        </button>
      )}
    </section>
  )
}
