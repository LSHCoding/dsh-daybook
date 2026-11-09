// 顶栏（需求 5.2、A-05，design-spec 9.4）：连接状态（图标 + 文字，显示选定的 profile）、全局搜索框（⌘F）、
// 当前会话（任务名、累计时长、暂停 / 继续、结束；待核对时显示「需要核对」）。状态不只靠颜色区分（N-08）。

import { useEffect, useRef, useState, type ReactElement } from 'react'
import { sessionStatusName } from '../../../shared/i18n/common.ts'
import { sessionDurationMs } from '../../../shared/time-rules.ts'
import type { AppStatus, SessionInterval } from '../../../shared/types.ts'
import { run } from '../api.ts'
import { isComposingKey } from '../appearance.ts'
import { clockText } from '../format.ts'
import { describeError, useLocale, useT } from '../i18n.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../shortcuts.ts'
import { Icon, type IconName } from '../ui/icons.tsx'
import { useController, useMain, useNow } from './hooks.ts'

/** 待核对的会话：累计时长按「截止到最后活动时间」显示（9.7），不把空白算进去。 */
export function elapsedUntil(intervals: readonly SessionInterval[], limit: number): number {
  let total = 0
  for (const interval of intervals) {
    const end = Math.min(interval.endAt ?? limit, limit)
    if (end > interval.startAt) total += end - interval.startAt
  }
  return total
}

function connectionIcon(status: AppStatus | null): IconName {
  switch (status?.connection) {
    case 'connected': return 'dot'
    case 'connecting': return 'half'
    case 'error': return 'warning'
    default: return 'ring'
  }
}

export function ConnectionStatus(): ReactElement {
  const t = useT()
  const locale = useLocale()
  const status = useMain(state => state.status)
  const connection = status?.connection ?? 'offline'
  let text: string
  if (connection === 'connected') text = t('topbar.connection.connected')
  else if (connection === 'connecting') text = t('topbar.connection.connecting')
  else if (connection === 'error') {
    text = t('topbar.connection.error', { reason: describeError(locale, status?.connectionError ?? { code: 'daybook/internal' }) })
  } else text = t('topbar.connection.offline')
  const active = status?.hosts.find(host => host.id === status.activeHostId) ?? null
  const preferred = status?.preferredProfile ?? null
  const preferredOffline = preferred !== null && !(status?.hosts.some(host => host.profile === preferred) ?? false)
  return (
    <div className="db-connection" data-state={connection} role="status">
      <Icon name={connectionIcon(status)} className="db-connection-icon" />
      <span className="db-connection-text">{text}</span>
      {active === null ? null : <span className="db-connection-profile">{t('topbar.profile', { profile: active.profile })}</span>}
      {preferredOffline ? <span className="db-connection-profile db-warn-text">{t('topbar.profileOffline', { profile: preferred })}</span> : null}
    </div>
  )
}

function SearchBox(): ReactElement {
  const controller = useController()
  const t = useT()
  const platform = useMain(state => state.platform)
  const focusSeq = useMain(state => state.searchFocus)
  const ref = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')

  useEffect(() => {
    if (focusSeq === 0) return
    ref.current?.focus()
    ref.current?.select()
  }, [focusSeq])

  return (
    <div className="db-search" role="search">
      <Icon name="search" className="db-search-icon" />
      <input
        ref={ref}
        className="db-search-input"
        type="search"
        aria-label={t('topbar.search')}
        placeholder={t('topbar.searchPlaceholder')}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value)
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || isComposingKey(event.nativeEvent)) return
          event.preventDefault()
          controller.navigate({ name: 'search', query: query.trim() })
        }}
      />
      <kbd className="db-kbd">{formatShortcut(MAIN_SHORTCUTS.search, platform)}</kbd>
    </div>
  )
}

function SessionControls(): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const current = useMain(state => state.current)
  const now = useNow(current === null ? null : 1000)
  if (current === null) {
    return (
      <div className="db-session db-session-idle">
        <Icon name="ring" />
        <span>{t('topbar.noSession')}</span>
      </div>
    )
  }
  const { session } = current
  const pending = session.reconcilePending
  const elapsed = pending ? elapsedUntil(session.intervals, session.lastActivityAt) : sessionDurationMs(session.intervals, now)
  const stateText = pending ? t('session.status.reconcile') : sessionStatusName(locale, session.status)
  const icon: IconName = pending ? 'warning' : session.status === 'running' ? 'dot' : 'pause'
  return (
    <div className="db-session" data-status={pending ? 'reconcile' : session.status} aria-label={t('topbar.session', { task: current.taskTitle })}>
      <Icon name={icon} className="db-session-icon" />
      <button
        type="button"
        className="db-link db-session-task"
        onClick={() => {
          controller.navigate({ name: 'task', id: session.taskId })
        }}
      >
        {current.taskTitle}
      </button>
      <span className="db-session-state">{stateText}</span>
      <span className="db-session-clock" title={pending ? t('topbar.elapsedUntilLastActivity') : undefined}>{clockText(elapsed)}</span>
      {pending
        ? (
          <button
            type="button"
            className="db-button db-button-warn"
            onClick={() => {
              run(controller.openReconcile())
            }}
          >
            {t('topbar.reconcile')}
          </button>
        )
        : session.status === 'running'
          ? (
            <button
              type="button"
              className="db-button"
              onClick={() => {
                run(controller.pauseSession(session.id))
              }}
            >
              <Icon name="pause" />
              {t('session.pause')}
            </button>
          )
          : (
            <button
              type="button"
              className="db-button"
              onClick={() => {
                run(controller.resumeSession(session.id))
              }}
            >
              <Icon name="play" />
              {t('session.resume')}
            </button>
          )}
      {pending
        ? null
        : (
          <button
            type="button"
            className="db-button"
            onClick={() => {
              run(controller.endSession(session.id))
            }}
          >
            <Icon name="stop" />
            {t('session.end')}
          </button>
        )}
    </div>
  )
}

export function TopBar(): ReactElement {
  return (
    <header className="db-topbar">
      <ConnectionStatus />
      <SearchBox />
      <SessionControls />
    </header>
  )
}
