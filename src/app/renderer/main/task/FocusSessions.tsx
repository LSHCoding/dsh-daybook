// 任务详情的「实际专注」（需求 T-03、R-01；V0.1.1 设计 task-detail.md「实际专注」）：只列这个任务的工作会话，
// 标题行写次数和累计专注时长。点一行展开会话详情（需求覆盖审查 12）：运行区间、修正记录、会话里的记录，以及「记一条」「修正」「删除」。
// 待核对的会话只算到最后活动时间（9.7）：核对之前不把空白算进实际投入。

import { useId, useState, type ReactElement } from 'react'
import { formatDuration, sessionName, sessionStatusName } from '../../../../shared/i18n/common.ts'
import { formatLocalTime, localDateOf, parseLocalDateTime, toLocalDateTime } from '../../../../shared/time.ts'
import type { SessionDetail } from '../../../../shared/app-api.ts'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { Id, SessionCorrection, TaskDetail, WorkSession } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { dateTimeLabel, datedRange, dayLabel, relativeDay, timeRange } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { intervalElapsed, sessionElapsed } from '../../session-time.ts'
import { Icon } from '../../ui/icons.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { EntryList } from '../EntryList.tsx'
import { ErrorText } from '../ErrorText.tsx'
import { useController, useMain, useNow, useQuery, useToday, type Query } from '../hooks.ts'

export function FocusSection({ detail }: { detail: TaskDetail }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const now = useNow(30_000)
  const [expanded, setExpanded] = useState<string | null>(null)
  const sessions = [...detail.sessions].sort((a, b) => a.startedAt - b.startedAt)
  const totalMs = sessions.reduce((sum, session) => sum + sessionElapsed(session, now), 0)
  return (
    <section className="db-tsec" aria-labelledby="db-focus-title" data-testid="actual">
      <div className="db-tsec-head">
        <h2 className="db-tsec-title" id="db-focus-title">{t('task.focus.title')}</h2>
        <span className="db-tsec-meta">
          {sessions.length === 0 ? t('task.focus.none') : t('task.focus.meta', { count: sessions.length, duration: formatDuration(locale, totalMs) })}
        </span>
      </div>
      {sessions.length === 0
        ? <div className="db-tsec-empty"><span>{t('task.focus.empty')}</span></div>
        : (
          <ul className="db-frows">
            {sessions.map(session => (
              <SessionRow
                key={session.id}
                session={session}
                now={now}
                expanded={expanded === session.id}
                onToggle={() => {
                  setExpanded(value => (value === session.id ? null : session.id))
                }}
              />
            ))}
          </ul>
        )}
    </section>
  )
}

interface SessionRowProps {
  session: WorkSession
  now: number
  expanded: boolean
  onToggle: () => void
}

function SessionRow({ session, now, expanded, onToggle }: SessionRowProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const open = session.status !== 'ended'
  const date = localDateOf(session.startedAt, tz)
  const relative = relativeDay(locale, date, today)
  const state = session.reconcilePending ? t('session.status.reconcile') : sessionStatusName(locale, session.status)
  const elapsed = formatDuration(locale, sessionElapsed(session, now))
  // 读屏念的整行，按「日期 · 起止 · 时长 · 暂停次数 · 已修正」念，几列文字不粘在一起。
  const label = [
    relative === null ? dayLabel(locale, date, today) : `${dayLabel(locale, date, today)} ${relative}`,
    open ? `${formatLocalTime(session.startedAt, tz)}–${state}` : timeRange(session.startedAt, session.endedAt ?? now, tz),
    elapsed,
    session.pauseCount > 0 ? t('session.pauses', { count: session.pauseCount }) : null,
    session.corrections.length > 0 ? t('session.corrected') : null,
  ].filter(part => part !== null).join(' · ')
  return (
    <li className="db-frow">
      <button type="button" className="db-frow-main" aria-expanded={expanded} aria-label={label} onClick={onToggle}>
        <span className="db-slot-date">
          {dayLabel(locale, date, today)}
          {relative === null ? null : <span className="db-slot-rel">{relative}</span>}
        </span>
        <span className="db-slot-time">
          {open
            ? (
              <>
                {`${formatLocalTime(session.startedAt, tz)}–`}
                <span className="db-live" data-state={session.reconcilePending ? 'reconcile' : session.status}>{state}</span>
              </>
            )
            : timeRange(session.startedAt, session.endedAt ?? now, tz)}
        </span>
        <span className="db-slot-info">
          <span>{elapsed}</span>
          {session.pauseCount > 0 ? <span>{t('session.pauses', { count: session.pauseCount })}</span> : null}
          {session.corrections.length > 0 ? <span className="db-marker">{t('session.corrected')}</span> : null}
        </span>
        <Icon name={expanded ? 'chevron-down' : 'chevron-right'} className="db-frow-chevron" />
      </button>
      {expanded ? <SessionDetailPanel id={session.id} now={now} /> : null}
    </li>
  )
}

function correctionLine(t: Translate, correction: SessionCorrection, tz: string, today: string): string {
  const show = (value: string | null): string => {
    if (value === null || value === '') return '—'
    const ms = Number(value)
    return Number.isFinite(ms) && /^\d+$/.test(value) ? dateTimeLabel(ms, tz, today) : value
  }
  const kind = correction.kind === 'start'
    ? t('session.correction.start')
    : correction.kind === 'end' ? t('session.correction.end') : t('session.correction.reconcile')
  return t('session.correction.line', { kind, from: show(correction.oldValue), to: show(correction.newValue) })
}

export function SessionDetailDialog({ id, title, onClose }: { id: Id; title: string; onClose: () => void }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const running = useMain(state => state.current?.session.id === id && state.current.session.status === 'running')
  const now = useNow(running ? 1000 : null)
  const detail = useQuery('sessions.detail', { id }, ['sessions', 'entries', 'tasks'])
  const [renaming, setRenaming] = useState(false)
  const data = detail.data
  const session = data?.session
  const standalone = session?.taskId === null && session.blockId === null
  const name = data === null ? title : sessionName(locale, data.taskTitle, data.session.focusTitle)

  return (
    <>
      <Modal
        title={name}
        titleAction={standalone ? (
          <button type="button" className="db-icon-button" aria-label={t('session.rename.title')} title={t('session.rename.title')} onClick={() => {
            setRenaming(true)
          }}>
            <Icon name="pencil" />
          </button>
        ) : undefined}
        onClose={onClose}
        closeOnBackdrop
        footer={<button type="button" className="db-button" onClick={onClose}>{t('common.close')}</button>}
      >
        <SessionDetails detail={detail} now={now} onRemove={onClose} />
      </Modal>
      {renaming && standalone ? <RenameSessionDialog session={session} onClose={() => {
        setRenaming(false)
      }} /> : null}
    </>
  )
}

function SessionDetailPanel({ id, now }: { id: Id; now: number }): ReactElement {
  const detail = useQuery('sessions.detail', { id }, ['sessions', 'entries'])
  return <SessionDetails detail={detail} now={now} />
}

/** 会话详情：起止、区间、修正记录、会话里的记录、「记一条」「修正」「删除」。 */
function SessionDetails({ detail, now, onRemove }: { detail: Query<SessionDetail>; now: number; onRemove?: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const [correcting, setCorrecting] = useState(false)
  const data = detail.data
  if (data === null) {
    return (
      <div className="db-frow-detail">
        {detail.error === null ? <p className="db-muted">{t('common.loading')}</p> : <p className="db-form-error">{describeError(locale, detail.error)}</p>}
      </div>
    )
  }
  const { session } = data

  const remove = async (): Promise<void> => {
    const choice = await controller.confirm({
      title: t('session.delete.title'),
      message: t('session.delete.message'),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'delete', label: t('common.delete'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'delete') return
    try {
      await controller.api.call('sessions.remove', { id: session.id })
      controller.bump(['sessions', 'entries'])
      onRemove?.()
      await controller.refreshCurrent()
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  return (
    <div className="db-frow-detail">
      <h3 className="db-subtitle">{t('session.detail.intervals')}</h3>
      <ul className="db-rows">
        {session.intervals.map((interval, index) => (
          // 时钟回拨过的会话可能有起点相同的两段，key 不能只看开始时间
          <li key={`${interval.startAt}:${index}`}>
            {interval.endAt === null
              ? `${dateTimeLabel(interval.startAt, tz, today)}–${sessionStatusName(locale, 'running')}`
              : datedRange(interval.startAt, interval.endAt, tz, today)}
            {/*
              和这一行的累计时长同一口径（intervalElapsed）：now 每 30 秒才更新，刚恢复的区间可能比它晚开始，直接相减是负数；
              待核对的会话也只算到最后活动时间，还没确认的空白不显示成区间的一部分（9.7）。
              要传整个会话，因为未结束区间的终点取决于它的待核对状态和最后活动时间。
            */}
            <span className="db-muted">{` · ${formatDuration(locale, intervalElapsed(session, interval, now))}`}</span>
          </li>
        ))}
      </ul>
      {session.corrections.length === 0
        ? null
        : (
          <>
            <h3 className="db-subtitle">{t('session.detail.corrections')}</h3>
            <ul className="db-rows">
              {session.corrections.map(correction => (
                <li key={`${correction.kind}:${correction.correctedAt}`}>
                  {correctionLine(t, correction, tz, today)}
                  <span className="db-muted">{` · ${dateTimeLabel(correction.correctedAt, tz, today)}`}</span>
                  {correction.note === '' ? null : <span className="db-muted">{` · ${correction.note}`}</span>}
                </li>
              ))}
            </ul>
          </>
        )}
      <h3 className="db-subtitle">{t('session.detail.entries')}</h3>
      <EntryList entries={data.entries} showTarget={false} />
      <div className="db-row">
        <button
          type="button"
          className="db-button db-button-small"
          onClick={() => {
            const label = data.taskTitle === null
              ? sessionName(locale, null, session.focusTitle)
              : t('composer.sessionOf', { task: data.taskTitle })
            controller.openComposer({ target: { kind: 'session', id: session.id }, label, allowChange: false })
          }}
        >
          <Icon name="plus" />
          {t('session.detail.addEntry')}
        </button>
        <button
          type="button"
          className="db-button db-button-small"
          onClick={() => {
            setCorrecting(true)
          }}
        >
          {t('session.detail.correct')}
        </button>
        <button
          type="button"
          className="db-button db-button-small db-button-danger"
          onClick={() => {
            run(remove())
          }}
        >
          {t('session.detail.delete')}
        </button>
      </div>
      {correcting
        ? (
          <CorrectSessionDialog
            session={session}
            onClose={() => {
              setCorrecting(false)
            }}
          />
        )
        : null}
    </div>
  )
}

function RenameSessionDialog({ session, onClose }: { session: WorkSession; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const formId = useId()
  const [title, setTitle] = useState(session.focusTitle ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<ErrorInfo | null>(null)

  const close = (): void => {
    if (!saving) onClose()
  }
  const save = async (): Promise<void> => {
    if (saving) return
    setSaving(true)
    setError(null)
    try {
      await controller.api.call('sessions.rename', { id: session.id, title: title.trim() })
      controller.bump(['sessions'])
      onClose()
    } catch (failure: unknown) {
      setError(errorInfoOf(failure))
      setSaving(false)
    }
  }

  return (
    <Modal
      title={t('session.rename.title')}
      onClose={close}
      footer={(
        <>
          <button type="button" className="db-button" onClick={close} disabled={saving}>{t('common.cancel')}</button>
          <button type="submit" form={formId} className="db-button db-button-primary" disabled={saving}>{t('common.save')}</button>
        </>
      )}
    >
      <form className="db-form" id={formId} onSubmit={(event) => {
        event.preventDefault()
        run(save())
      }}>
        <label className="db-field">
          <span className="db-field-label">{t('session.rename.field')}</span>
          <input className="db-input" type="text" value={title} placeholder={sessionName(locale, null)} disabled={saving} onChange={(event) => {
            setTitle(event.target.value)
          }} onKeyDown={(event) => {
            if (event.key === 'Enter' && isComposingKey(event.nativeEvent)) event.preventDefault()
          }} />
        </label>
        {error === null ? null : <p className="db-form-error" role="alert">{describeError(locale, error)}</p>}
      </form>
    </Modal>
  )
}

/** 修正会话的起止（R-01）：修正保留标记和原值；只提交改动过的那一端。 */
function CorrectSessionDialog({ session, onClose }: { session: WorkSession; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const initialStart = toLocalDateTime(session.startedAt, tz)
  const initialEnd = session.endedAt === null ? '' : toLocalDateTime(session.endedAt, tz)
  const [start, setStart] = useState(initialStart)
  const [end, setEnd] = useState(initialEnd)
  const [note, setNote] = useState('')
  const [error, setError] = useState<ErrorInfo | null>(null)

  const save = async (): Promise<void> => {
    const params: { id: string; startAt?: number; endAt?: number; note?: string } = { id: session.id }
    if (start !== initialStart) {
      const startAt = parseLocalDateTime(start, tz)
      if (startAt === null) {
        setError({ code: 'daybook/session/invalid-correction' })
        return
      }
      params.startAt = startAt
    }
    if (session.endedAt !== null && end !== initialEnd) {
      const endAt = parseLocalDateTime(end, tz)
      if (endAt === null) {
        setError({ code: 'daybook/session/invalid-correction' })
        return
      }
      params.endAt = endAt
    }
    if (params.startAt === undefined && params.endAt === undefined) {
      onClose()
      return
    }
    if (note.trim() !== '') params.note = note.trim()
    try {
      await controller.api.call('sessions.correct', params)
      controller.bump(['sessions'])
      await controller.refreshCurrent()
      onClose()
    } catch (failure: unknown) {
      setError(errorInfoOf(failure))
    }
  }

  return (
    <Modal
      title={t('session.correct.title')}
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="db-button" onClick={onClose}>{t('common.cancel')}</button>
          <button
            type="button"
            className="db-button db-button-primary"
            onClick={() => {
              run(save())
            }}
          >
            {t('common.save')}
          </button>
        </>
      )}
    >
      <div className="db-form">
        <label className="db-field">
          <span className="db-field-label">{t('session.correct.start')}</span>
          <input
            className="db-input"
            type="datetime-local"
            value={start}
            onChange={(event) => {
              setStart(event.target.value)
            }}
          />
        </label>
        {session.endedAt === null
          ? null
          : (
            <label className="db-field">
              <span className="db-field-label">{t('session.correct.end')}</span>
              <input
                className="db-input"
                type="datetime-local"
                value={end}
                onChange={(event) => {
                  setEnd(event.target.value)
                }}
              />
            </label>
          )}
        <label className="db-field">
          <span className="db-field-label">{t('session.correct.note')}</span>
          <input
            className="db-input"
            value={note}
            onChange={(event) => {
              setNote(event.target.value)
            }}
          />
        </label>
        <p className="db-field-hint">{t('session.correct.hint')}</p>
        {error === null ? null : <ErrorText error={error} onBeforeAction={onClose} />}
      </div>
    </Modal>
  )
}
