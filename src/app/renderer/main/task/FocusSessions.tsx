// 任务详情的「实际专注」与专注页/周视图共用的「会话详情 Sheet」（需求 T-03、R-01；V0.1.1 方案 A）：
// 任务详情里只列这个任务的工作会话，标题行写次数和累计专注时长，采用净底卡片 + 左侧绿色虚线细条。
// 点一行展开或弹出紧凑会话详情 Sheet：独立专注支持就地改标题（不再叠第二层 Modal），运行区间收进摘要条并支持就地展开起止修正，
// 底部操作栏左侧放危险动作「删除会话」、右侧放「关闭」，层次清晰。待核对的会话只算到最后活动时间（9.7）。

import { useState, type FormEvent, type KeyboardEvent, type ReactElement } from 'react'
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
          <ul className="db-frows db-clean-card">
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

async function confirmAndRemoveSession(
  controller: ReturnType<typeof useController>,
  t: Translate,
  sessionId: Id,
  onRemoved?: () => void,
): Promise<void> {
  const choice = await controller.confirm({
    title: t('session.delete.title'),
    message: t('session.delete.message'),
    buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'delete', label: t('common.delete'), tone: 'danger' }],
    defaultButton: 'cancel',
    cancelButton: 'cancel',
  })
  if (choice !== 'delete') return
  try {
    await controller.api.call('sessions.remove', { id: sessionId })
    controller.bump(['sessions', 'entries'])
    onRemoved?.()
    await controller.refreshCurrent()
  } catch (failure: unknown) {
    controller.toastError(failure)
  }
}

export function SessionDetailDialog({ id, title, onClose }: { id: Id; title: string; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const running = useMain(state => state.current?.session.id === id && state.current.session.status === 'running')
  const now = useNow(running ? 1000 : null)
  const detail = useQuery('sessions.detail', { id }, ['sessions', 'entries', 'tasks'])
  const [renaming, setRenaming] = useState(false)
  const data = detail.data
  const session = data?.session
  const standalone = session !== undefined && session.taskId === null && session.blockId === null
  const name = data === null ? title : sessionName(locale, data.taskTitle, data.session.focusTitle)

  return (
    <Modal
      title={name}
      className="db-session-dialog"
      titleAction={standalone && !renaming ? (
        <button
          type="button"
          className="db-icon-button"
          aria-label={t('session.rename.title')}
          title={t('session.rename.title')}
          onClick={() => {
            setRenaming(true)
          }}
        >
          <Icon name="pencil" />
        </button>
      ) : undefined}
      onClose={onClose}
      closeOnBackdrop
      footer={(
        <div className="db-session-footer">
          {session === undefined ? null : (
            <button
              type="button"
              className="db-button db-button-danger"
              onClick={() => {
                run(confirmAndRemoveSession(controller, t, session.id, onClose))
              }}
            >
              <Icon name="trash" />
              {t('session.detail.delete')}
            </button>
          )}
          <span className="db-spacer" />
          <button type="button" className="db-button db-button-primary" onClick={onClose}>{t('common.close')}</button>
        </div>
      )}
    >
      {renaming && standalone ? (
        <InlineRenameSession
          session={session}
          onClose={() => {
            setRenaming(false)
          }}
        />
      ) : null}
      <SessionDetails detail={detail} now={now} inDialog />
    </Modal>
  )
}

function SessionDetailPanel({ id, now }: { id: Id; now: number }): ReactElement {
  const detail = useQuery('sessions.detail', { id }, ['sessions', 'entries'])
  return <SessionDetails detail={detail} now={now} inDialog={false} />
}

/** 会话详情：摘要区间条（带就地修正开关）、修正历史、会话里的记录与「记一条」。 */
function SessionDetails({ detail, now, inDialog }: { detail: Query<SessionDetail>; now: number; inDialog: boolean }): ReactElement {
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

  return (
    <div className="db-frow-detail">
      <div className="db-session-summary-card">
        <div className="db-session-sec-head">
          <h3 className="db-subtitle">{t('session.detail.intervals')}</h3>
          <button
            type="button"
            className="db-button db-button-small"
            aria-expanded={correcting}
            onClick={() => {
              setCorrecting(value => !value)
            }}
          >
            {t('session.detail.correct')}
          </button>
        </div>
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
        {correcting
          ? (
            <InlineCorrectSession
              session={session}
              onClose={() => {
                setCorrecting(false)
              }}
            />
          )
          : null}
      </div>

      {session.corrections.length === 0
        ? null
        : (
          <div className="db-session-sec">
            <h3 className="db-subtitle">{t('session.detail.corrections')}</h3>
            <ul className="db-rows db-session-corrections">
              {session.corrections.map(correction => (
                <li key={`${correction.kind}:${correction.correctedAt}`}>
                  {correctionLine(t, correction, tz, today)}
                  <span className="db-muted">{` · ${dateTimeLabel(correction.correctedAt, tz, today)}`}</span>
                  {correction.note === '' ? null : <span className="db-muted">{` · ${correction.note}`}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}

      <div className="db-session-sec">
        <div className="db-session-sec-head">
          <h3 className="db-subtitle">{t('session.detail.entries')}</h3>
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
        </div>
        <EntryList entries={data.entries} showTarget={false} />
      </div>

      {inDialog ? null : (
        <div className="db-row">
          <button
            type="button"
            className="db-button db-button-small db-button-danger"
            onClick={() => {
              run(confirmAndRemoveSession(controller, t, session.id))
            }}
          >
            {t('session.detail.delete')}
          </button>
        </div>
      )}
    </div>
  )
}

function InlineRenameSession({ session, onClose }: { session: WorkSession; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const [title, setTitle] = useState(session.focusTitle ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<ErrorInfo | null>(null)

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

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault()
    run(save())
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (!saving) onClose()
    }
  }

  return (
    <form className="db-session-inline-form" onSubmit={onSubmit}>
      <div className="db-session-inline-row">
        <input
          className="db-input"
          type="text"
          aria-label={t('session.rename.field')}
          value={title}
          placeholder={sessionName(locale, null)}
          disabled={saving}
          autoFocus
          onChange={(event) => {
            setTitle(event.target.value)
          }}
          onKeyDown={onKeyDown}
        />
        <button type="submit" className="db-button db-button-small db-button-primary" disabled={saving}>{t('common.save')}</button>
        <button type="button" className="db-button db-button-small" disabled={saving} onClick={onClose}>{t('common.cancel')}</button>
      </div>
      {error === null ? null : <p className="db-form-error" role="alert">{describeError(locale, error)}</p>}
    </form>
  )
}

/** 就地修正会话的起止（R-01）：不叠第二层 Modal，修正保留标记和原值，只提交改动过的那一端。 */
function InlineCorrectSession({ session, onClose }: { session: WorkSession; onClose: () => void }): ReactElement {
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
    <div
      className="db-session-correct-inline"
      role="group"
      aria-label={t('session.correct.title')}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || isComposingKey(event.nativeEvent)) return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}
    >
      <div className="db-session-correct-grid">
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
      </div>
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
      <div className="db-session-correct-foot">
        <span className="db-field-hint">{t('session.correct.hint')}</span>
        <button type="button" className="db-button db-button-small" onClick={onClose}>{t('common.cancel')}</button>
        <button
          type="button"
          className="db-button db-button-small db-button-primary"
          onClick={() => {
            run(save())
          }}
        >
          {t('common.save')}
        </button>
      </div>
      {error === null ? null : <ErrorText error={error} onBeforeAction={onClose} />}
    </div>
  )
}
