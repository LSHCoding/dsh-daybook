// 任务详情的「实际专注」与专注页共用的会话详情（需求 T-03、R-01；V0.1.2 spec 5.5「实际专注」「会话详情」）：
// - 任务详情里只列这个任务的工作会话：行是一个按钮（小图形、日期、起止、时长、备注、箭头），点一下在 Sheet 内就地展开会话详情，再点收起；
// - 会话详情三节：运行区间（暂停过就有几段，右侧「修正」）、修正记录、会话里的记录（只读，编辑、改归属、删除在任务的「记录」节或收件箱里）；
// - 专注页和侧栏会话卡点独立专注打开 SessionDetailDialog（宽 520，同一份详情）。
// 节标题右侧的「补记专注」在行内展开 AddFocusForm（任务固定），给真实做过但没开计时的时间补一段已结束的会话；已归档的任务里按钮不可用。
// 待核对的会话只算到最后活动时间（9.7）。修正表单的起止是 TimeField，日期固定为会话那天（跨天的会话每一端各带一个日期按钮）。

import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement } from 'react'
import { formatDuration, sessionName } from '../../../../shared/i18n/common.ts'
import { parseReconcileRecord } from '../../../../shared/reconcile-record.ts'
import { addDays, formatLocalTime, localDateMinutesToEpoch, localDateOf, parseHhMm } from '../../../../shared/time.ts'
import type { SessionDetail } from '../../../../shared/app-api.ts'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { Id, LocalDate, SessionCorrection, TaskDetail, WorkSession } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { colorClass, dateTimeLabel, dayLabel, relativeDay, timeRange } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { intervalElapsed, sessionElapsed } from '../../session-time.ts'
import { AiMark } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { DateField } from '../../ui/DatePopover.tsx'
import { Glyph } from '../../ui/Glyph.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { SelectButton, type SelectOption } from '../../ui/SelectButton.tsx'
import { TimeField } from '../../ui/TimeField.tsx'
import { EntryList } from '../EntryList.tsx'
import { ErrorText } from '../ErrorText.tsx'
import { useOrigin, useSaidIds } from '../../agent/client.ts'
import { OriginLine } from '../../agent/Things.tsx'
import { useController, useMain, useNow, useQuery, useToday, type Query } from '../hooks.ts'
import { AddFocusForm } from './AddFocusForm.tsx'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'

/**
 * 这段专注是不是外部 Agent 补记的（V0.1.4 design-spec 4.3）：work_sessions.proposal_id 指向确认过的 add_focus_session 建议。
 * 字段名约定为 WorkSession.proposalId（Id | null）；读成 unknown 是因为类型由主进程那一切片加，没有这个字段的旧数据按用户自己记的处理。
 */
export function aiAddedProposalId(session: WorkSession): Id | null {
  const value: unknown = Reflect.get(session, 'proposalId')
  return typeof value === 'string' ? value : null
}

export function FocusSection({ detail, readOnly }: { detail: TaskDetail; readOnly: boolean }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const now = useNow(30_000)
  const [expanded, setExpanded] = useState<string | null>(null)
  const sessions = [...detail.sessions].sort((a, b) => a.startedAt - b.startedAt)
  const totalMs = sessions.reduce((sum, session) => sum + sessionElapsed(session, now), 0)
  const rowButtons = useRef(new Map<string, HTMLButtonElement>())
  // 补记专注的行内表单（和计划里的「添加时段」同一个做法）：关掉后焦点回到「补记专注」按钮。
  const [adding, setAdding] = useState(false)
  const returnFocus = useRef(false)
  const section = useRef<HTMLElement>(null)
  // 详情栏和 Sheet 可以同时开着，标题 id 不能写死。
  const titleId = useId()
  useEffect(() => {
    if (adding || !returnFocus.current) return
    returnFocus.current = false
    section.current?.querySelector<HTMLElement>('[data-focus-add]')?.focus()
  }, [adding])
  return (
    <section className="db-tsec" aria-labelledby={titleId} data-testid="actual" ref={section}>
      <div className="db-tsec-head">
        <h3 className="db-tsec-title" id={titleId}>{t('task.focus.title')}</h3>
        <span className="db-tsec-meta">
          {sessions.length === 0 ? '' : t(pluralUiKey(locale, 'task.focus.meta', sessions.length), { count: sessions.length, duration: formatDuration(locale, totalMs) })}
        </span>
        {/* 只读（任务或项目已归档）时不显示，和「添加时段」一致 */}
        {adding || readOnly
          ? null
          : (
            <Button
              variant="quiet"
              size="sm"
              icon="plus"
              label={t('focus.add.button')}
              data-focus-add=""
              onClick={() => {
                setAdding(true)
              }}
            />
          )}
      </div>
      {adding
        ? (
          <AddFocusForm
            target={{ taskId: detail.item.task.id }}
            autoFocus
            onClose={() => {
              returnFocus.current = true
              setAdding(false)
            }}
          />
        )
        : null}
      {sessions.length === 0
        ? <div className="db-related-empty">{t('sheet.focus.empty')}</div>
        : sessions.map(session => (
          <div
            key={session.id}
            onKeyDown={(event) => {
              // 展开后焦点多半还在行按钮上（面板外），Esc 要在包住行和面板的这一层收起，
              // 否则冒泡到 Modal 会把整个 Sheet 关掉；表单、浮层自己处理 Esc 时已经 preventDefault。
              if (expanded !== session.id || event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event.nativeEvent)) return
              event.preventDefault()
              event.stopPropagation()
              setExpanded(null)
              rowButtons.current.get(session.id)?.focus()
            }}
          >
            <SessionRow
              session={session}
              noteCount={detail.entries.filter(view => view.entry.sessionId === session.id).length}
              now={now}
              expanded={expanded === session.id}
              buttonRef={(element) => {
                if (element === null) rowButtons.current.delete(session.id)
                else rowButtons.current.set(session.id, element)
              }}
              onToggle={() => {
                setExpanded(value => (value === session.id ? null : session.id))
              }}
            />
            {expanded === session.id
              ? (
                <SessionDetailPanel
                  id={session.id}
                  now={now}
                  readOnly={readOnly}
                />
              )
              : null}
          </div>
        ))}
    </section>
  )
}

interface SessionRowProps {
  session: WorkSession
  noteCount: number
  now: number
  expanded: boolean
  onToggle: () => void
  buttonRef: (element: HTMLButtonElement | null) => void
}

function SessionRow({ session, noteCount, now, expanded, onToggle, buttonRef }: SessionRowProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const open = session.status !== 'ended'
  const pending = open && session.reconcilePending
  // 商量出来的是用户自己说的，不标（V0.1.9）
  const said = useSaidIds()
  const aiAdded = aiAddedProposalId(session) !== null && !said.has(session.id)
  const date = localDateOf(session.startedAt, tz)
  const relative = relativeDay(locale, date, today)
  const start = formatLocalTime(session.startedAt, tz)
  // 待核对的会话只算到最后活动时间，起止写到那里（不早于开始）。
  const pendingEnd = formatLocalTime(Math.max(session.startedAt, session.lastActivityAt), tz)
  const liveText = session.status === 'paused' ? t('session.card.paused') : t('session.card.running')
  const elapsed = formatDuration(locale, sessionElapsed(session, now))
  // 读屏念的整行，按「日期 · 起止 · 状态 · 时长 · 暂停次数 · 已修正 · 记录数」念，几列文字不粘在一起。
  const label = [
    relative === null ? dayLabel(locale, date, today) : `${dayLabel(locale, date, today)} ${relative}`,
    pending ? `${start}–${pendingEnd}` : open ? `${start}–${liveText}` : timeRange(session.startedAt, session.endedAt ?? now, tz),
    pending ? t('session.status.reconcile') : null,
    elapsed,
    session.pauseCount > 0 ? t(pluralUiKey(locale, 'session.pauses', session.pauseCount), { count: session.pauseCount }) : null,
    session.corrections.length > 0 ? t('session.corrected') : null,
    noteCount > 0 ? t(pluralUiKey(locale, 'sheet.session.notes', noteCount), { count: noteCount }) : null,
    aiAdded ? t('session.aiAdded') : null,
  ].filter(part => part !== null).join(' · ')
  const noteParts: ReactElement[] = []
  if (aiAdded) noteParts.push(<span key="ai"><AiMark tag={false} label={t('session.aiAdded')} /></span>)
  if (!pending) {
    if (session.pauseCount > 0) noteParts.push(<span key="pauses">{t(pluralUiKey(locale, 'session.pauses', session.pauseCount), { count: session.pauseCount })}</span>)
    if (session.corrections.length > 0) noteParts.push(<span key="corrected" className="db-tag">{t('session.corrected')}</span>)
    if (noteCount > 0) noteParts.push(<span key="notes">{t(pluralUiKey(locale, 'sheet.session.notes', noteCount), { count: noteCount })}</span>)
  }
  return (
    <button
      ref={buttonRef}
      type="button"
      className="db-trow"
      aria-expanded={expanded}
      aria-label={label}
      data-fk={`session:${session.id}`}
      onClick={onToggle}
    >
      <Glyph kind="actual" running={open && !pending && session.status === 'running'} reconcile={pending} style={{ justifySelf: 'center' }} />
      <span className="db-trow-date">
        {dayLabel(locale, date, today)}
        {relative === null ? null : <span className="db-trow-rel">{relative}</span>}
      </span>
      <span>
        {pending
          ? `${start}–${pendingEnd}`
          : open
            ? (
              <>
                {`${start}–`}
                <span className="db-trow-live">{liveText}</span>
              </>
            )
            : timeRange(session.startedAt, session.endedAt ?? now, tz)}
      </span>
      <span className="db-trow-dur">{elapsed}</span>
      <span className="db-trow-note">
        {pending
          ? <span className="db-tag db-tag-orange"><Icon name="warning" />{t('session.status.reconcile')}</span>
          : noteParts.flatMap((part, index) => (index === 0 ? [part] : [' · ', part]))}
      </span>
      <Icon name="chevron-right" className="db-icon-12 db-chev" />
    </button>
  )
}

function correctionLine(t: Translate, correction: SessionCorrection, tz: string, today: string): string {
  const show = (value: string | null): string => {
    if (value === null || value === '') return '—'
    const ms = Number(value)
    return Number.isFinite(ms) && /^\d+$/.test(value) ? dateTimeLabel(ms, tz, today) : value
  }
  // 核对记录的新值是所选的选项（reconcile-record.ts），翻成可读的说明；认不出的值原样显示。
  const showReconcile = (value: string | null): string => {
    const record = value === null ? null : parseReconcileRecord(value)
    if (record === null) return show(value)
    switch (record.option) {
      case 'end-at-last-activity':
        return t('session.correction.reconcile.endAtLast')
      case 'continue':
        return t('session.correction.reconcile.continue')
      case 'discard-gap':
        return t('session.correction.reconcile.discardGap')
      case 'end-at':
        return record.endAt === null ? t('session.correction.reconcile.endAtUnknown') : t('session.correction.reconcile.endAt', { time: dateTimeLabel(record.endAt, tz, today) })
    }
  }
  const kind = correction.kind === 'start'
    ? t('session.correction.start')
    : correction.kind === 'end' ? t('session.correction.end') : t('session.correction.reconcile')
  return t('session.correction.line', { kind, from: show(correction.oldValue), to: correction.kind === 'reconcile' ? showReconcile(correction.newValue) : show(correction.newValue) })
}

/**
 * 删除会话的确认（spec 4.20）：名字行写「日期 起止 · 时长（· 独立专注）」，下面写一起删除的和保留的。
 * 任务的会话：记录改为直接关联任务；独立专注：记录留在它的项目或收件箱（领域层只把记录的 session_id 置空）。
 */
async function confirmAndRemoveSession(
  controller: ReturnType<typeof useController>,
  t: Translate,
  locale: ReturnType<typeof useLocale>,
  tz: string,
  today: string,
  data: SessionDetail,
  onRemoved?: () => void,
): Promise<void> {
  const { session } = data
  const standalone = session.taskId === null && session.blockId === null
  const date = localDateOf(session.startedAt, tz)
  const name = [
    `${dayLabel(locale, date, today)} ${timeRange(session.startedAt, session.endedAt ?? session.lastActivityAt, tz)} · ${formatDuration(locale, sessionElapsed(session, session.lastActivityAt))}`,
    standalone ? t('sheet.session.standalone') : null,
  ].filter(part => part !== null).join(' · ')
  const removed = t('confirm.session.delete', {
    intervals: t(pluralUiKey(locale, 'sheet.session.delete.intervals', session.intervals.length), { count: session.intervals.length }),
    corrections: t(pluralUiKey(locale, 'sheet.session.delete.corrections', session.corrections.length), { count: session.corrections.length }),
  })
  const choice = await controller.confirm({
    title: t('session.delete.title'),
    quote: name,
    impact: [
      { kind: 'delete', value: removed },
      { kind: 'keep', value: t(!standalone ? 'confirm.session.keepTask' : session.projectId === undefined ? 'confirm.session.keepInbox' : 'confirm.session.keepProject') },
    ],
    footnote: t('confirm.footnote.delete'),
    buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'delete', label: t('sheet.session.deleteConfirm'), tone: 'danger' }],
    defaultButton: 'cancel',
    cancelButton: 'cancel',
  })
  if (choice !== 'delete') return
  try {
    await controller.api.call('sessions.remove', { id: session.id })
    controller.bump(['sessions', 'entries'])
    onRemoved?.()
    await controller.refreshCurrent()
  } catch (failure: unknown) {
    controller.toastError(failure)
  }
}

/**
 * 专注页和侧栏会话卡打开的专注记录详情：状态在 controller 里，由 MainApp 把它排在 ComposerHost、ConfirmHost 之前。
 * 原来各处自己 portal 到 .db-app 末尾，DOM 顺序在确认框和「记一条」之后，同样的 z-index 下详情盖在它们上面，Esc 也先关了详情。
 */
export function SessionRecordHost(): ReactElement | null {
  const controller = useController()
  const record = useMain(state => state.sessionRecord)
  if (record === null) return null
  return <SessionDetailDialog key={record.id} id={record.id} title={record.title} onClose={() => { controller.closeSessionRecord() }} />
}

export function SessionDetailDialog({ id, title, onClose }: { id: Id; title: string; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const running = useMain(state => state.current?.session.id === id && state.current.session.status === 'running')
  const now = useNow(running ? 1000 : null)
  const detail = useQuery('sessions.detail', { id }, ['sessions', 'entries', 'tasks', 'projects'])
  const [renaming, setRenaming] = useState(false)
  const data = detail.data
  const session = data?.session
  const standalone = session !== undefined && session.taskId === null && session.blockId === null
  const name = data === null ? title : sessionName(locale, data.taskTitle, data.session.focusTitle)
  const live = session !== undefined && session.status !== 'ended'

  return (
    <Modal
      title={name}
      width={520}
      closeButton
      className="db-session-dialog"
      titleAction={standalone && !renaming
        ? (
          <Button
            iconOnly
            size="sm"
            icon="pencil"
            label={t('session.rename.title')}
            onClick={() => {
              setRenaming(true)
            }}
          />
        )
        : undefined}
      onClose={onClose}
      closeOnBackdrop
      footer={(
        <>
          {data === null || live
            ? null
            : (
              <Button
                variant="danger"
                label={t('sheet.session.delete')}
                onClick={() => {
                  run(confirmAndRemoveSession(controller, t, locale, tz, today, data, onClose))
                }}
              />
            )}
          <span className="db-spacer" />
          <Button variant="primary" label={t('sheet.done')} onClick={onClose} />
        </>
      )}
    >
      {renaming && standalone
        ? (
          <InlineRenameSession
            session={session}
            onClose={() => {
              setRenaming(false)
            }}
          />
        )
        : null}
      {data === null
        ? null
        : (
          <dl className="db-facts">
            <dt>{t('sheet.record.type')}</dt>
            <dd>{standalone ? t('sheet.record.typeStandalone') : t('sheet.record.typeTask', { task: data.taskTitle ?? '' })}</dd>
            {standalone ? <SessionProjectField session={session} projectName={data.projectName} /> : null}
            <dt>{t('sheet.record.date')}</dt>
            <dd>{dayLabel(locale, localDateOf(data.session.startedAt, tz), today)}</dd>
            <dt>{t('sheet.record.total')}</dt>
            <dd>
              {formatDuration(locale, sessionElapsed(data.session, now))}
              {data.session.pauseCount > 0 ? ` · ${t(pluralUiKey(locale, 'session.pauses', data.session.pauseCount), { count: data.session.pauseCount })}` : ''}
            </dd>
          </dl>
        )}
      <SessionDetails detail={detail} now={now} inDialog readOnly={false} />
    </Modal>
  )
}

/** 独立专注的项目：选中就保存，会话里的记录跟着走。挂了任务的专注跟着任务的项目，没有这一行。 */
function SessionProjectField({ session, projectName }: { session: WorkSession; projectName: string | null }): ReactElement {
  const controller = useController()
  const t = useT()
  // 含已归档的：归到的项目之后归档了，还能显示它的名字
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const value = session.projectId ?? ''
  const options: Array<SelectOption<string>> = [
    { value: '', label: t('common.noProject'), icon: 'ring' },
    ...(projects.data ?? []).filter(project => project.archivedAt === null || project.id === value).map(project => ({
      value: project.id, label: project.name, dotClass: colorClass(project.color),
    })),
  ]
  const save = async (projectId: string): Promise<void> => {
    try {
      await controller.api.call('sessions.setProject', { id: session.id, projectId: projectId === '' ? null : projectId })
      controller.bump(['sessions', 'entries'])
      await controller.refreshCurrent()
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }
  return (
    <>
      <dt>{t('task.form.project')}</dt>
      <dd>
        <SelectButton
          label={t('task.form.project')}
          value={value}
          options={options}
          placeholder={projectName ?? ''}
          searchable
          searchPlaceholder={t('task.project.search')}
          emptyText={t('projects.task.searchEmpty')}
          onChange={(projectId) => {
            run(save(projectId))
          }}
        />
      </dd>
    </>
  )
}

interface SessionDetailPanelProps {
  id: Id
  now: number
  readOnly: boolean
}

function SessionDetailPanel({ id, now, readOnly }: SessionDetailPanelProps): ReactElement {
  const detail = useQuery('sessions.detail', { id }, ['sessions', 'entries', 'tasks', 'projects'])
  return (
    // Esc 收起由外层包住行和面板的 div 处理（行列表的 onKeyDown）
    <div>
      <SessionDetails detail={detail} now={now} inDialog={false} readOnly={readOnly} />
    </div>
  )
}

interface SessionDetailsProps {
  detail: Query<SessionDetail>
  now: number
  inDialog: boolean
  /** 已归档：没有「修正」「记一条」「删除会话」。 */
  readOnly: boolean
}

/** 会话详情：运行区间（带就地修正）、修正记录、会话里的记录与「记一条」，Sheet 里底行是「删除会话…」。 */
function SessionDetails({ detail, now, inDialog, readOnly }: SessionDetailsProps): ReactElement {
  const controller = useController()
  const origin = useOrigin(detail.data?.session.id ?? null)
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const [correcting, setCorrecting] = useState(false)
  const correctButton = useRef<HTMLButtonElement>(null)
  const data = detail.data
  if (data === null) {
    return (
      <div className="db-session-detail">
        {detail.error === null ? <p className="db-sd-muted">{t('common.loading')}</p> : <p className="db-field-error">{describeError(locale, detail.error)}</p>}
      </div>
    )
  }
  const { session } = data
  const open = session.status !== 'ended'
  const standalone = session.taskId === null && session.blockId === null

  return (
    <div className="db-session-detail" role="group" aria-label={t('sheet.session.details')}>
      {aiAddedProposalId(session) === null || origin !== null
        ? null
        : <p className="db-sd-ai"><AiMark label={t('session.aiAdded')} /></p>}
      <section className="db-sd-sec">
        <div className="db-sd-head">
          <h4 className="db-sd-title">{t('session.detail.intervals')}</h4>
          <span className="db-sd-muted">{session.pauseCount > 0 ? t(pluralUiKey(locale, 'session.pauses', session.pauseCount), { count: session.pauseCount }) : ''}</span>
          {open || readOnly
            ? null
            : (
              <Button
                ref={correctButton}
                size="sm"
                label={t('session.detail.correct')}
                aria-expanded={correcting}
                onClick={() => {
                  setCorrecting(value => !value)
                }}
              />
            )}
        </div>
        <ul className="db-sd-rows">
          {session.intervals.map((interval, index) => {
            const pendingEnd = interval.endAt === null && session.reconcilePending
            return (
              // 时钟回拨过的会话可能有起点相同的两段，key 不能只看开始时间
              <li key={`${interval.startAt}:${index}`}>
                {interval.endAt === null
                  ? pendingEnd
                    ? (
                      <>
                        {`${formatLocalTime(interval.startAt, tz)}–${formatLocalTime(Math.max(interval.startAt, session.lastActivityAt), tz)}`}
                        <span className="db-sd-muted">{t('sheet.session.pendingSuffix')}</span>
                      </>
                    )
                    : (
                      <>
                        {`${formatLocalTime(interval.startAt, tz)}–`}
                        <span className="db-trow-live">{t('session.running')}</span>
                      </>
                    )
                  : timeRange(interval.startAt, interval.endAt, tz)}
                {/*
                  和这一行的累计时长同一口径（intervalElapsed）：now 每 30 秒才更新，刚恢复的区间可能比它晚开始，直接相减是负数；
                  待核对的会话也只算到最后活动时间，还没确认的空白不显示成区间的一部分（9.7）。
                  要传整个会话，因为未结束区间的终点取决于它的待核对状态和最后活动时间。
                */}
                <span className="db-sd-muted">{` · ${formatDuration(locale, intervalElapsed(session, interval, now))}`}</span>
              </li>
            )
          })}
        </ul>
        {correcting
          ? (
            <InlineCorrectSession
              session={session}
              onClose={() => {
                setCorrecting(false)
                // 先让表单卸掉再还焦点：Esc 收起时焦点回到「修正」。
                setTimeout(() => {
                  correctButton.current?.focus()
                }, 0)
              }}
            />
          )
          : null}
      </section>

      {session.corrections.length === 0
        ? null
        : (
          <section className="db-sd-sec">
            <div className="db-sd-head"><h4 className="db-sd-title">{t('session.detail.corrections')}</h4></div>
            <ul className="db-sd-rows">
              {session.corrections.map(correction => (
                <li key={`${correction.kind}:${correction.correctedAt}`}>
                  {correctionLine(t, correction, tz, today)}
                  <span className="db-sd-muted">{` · ${t('sheet.correction.at', { at: dateTimeLabel(correction.correctedAt, tz, today) })}`}</span>
                  {correction.note === '' ? null : <span className="db-sd-muted">{` · ${correction.note}`}</span>}
                </li>
              ))}
            </ul>
          </section>
        )}

      <section className="db-sd-sec">
        <div className="db-sd-head">
          <h4 className="db-sd-title">{t('session.detail.entries')}</h4>
          {data.entries.length === 0 ? null : <span className="db-count">{data.entries.length}</span>}
          {readOnly
            ? null
            : (
              <Button
                size="sm"
                icon="plus"
                label={t('session.detail.addEntry')}
                onClick={() => {
                  const label = data.taskTitle === null
                    ? sessionName(locale, null, session.focusTitle)
                    : t('composer.sessionOf', { task: data.taskTitle })
                  controller.openComposer({ target: { kind: 'session', id: session.id }, label, allowChange: false })
                }}
              />
            )}
        </div>
        {data.entries.length === 0
          ? <p className="db-sd-muted">{t('sheet.session.noEntries')}</p>
          : (
            <>
              <div className="db-sd-notes">
                <EntryList entries={data.entries} showTarget={false} readOnly />
              </div>
              <p className="db-sd-muted db-sd-foot">{t(!standalone ? 'sheet.session.entriesFootTask' : session.projectId === undefined ? 'sheet.session.entriesFootStandalone' : 'sheet.session.entriesFootProject')}</p>
            </>
          )}
      </section>

      {origin === null
        ? null
        : (
          <OriginLine
            origin={origin}
            onOpen={() => {
              // 专注详情叠在任务详情上时两层都关，翻到那天才看得见
              controller.closeSessionRecord()
              const sheet = controller.state.taskDialog
              if (sheet !== null) controller.closeTaskDetails(sheet.id)
            }}
          />
        )}

      {inDialog || open || readOnly
        ? null
        : (
          <div className="db-sd-actions">
            <Button
              size="sm"
              variant="danger"
              className="db-btn-quiet"
              label={t('sheet.session.delete')}
              onClick={() => {
                run(confirmAndRemoveSession(controller, t, locale, tz, today, data))
              }}
            />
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
    <form onSubmit={onSubmit} style={{ display: 'grid', gap: 8, marginBottom: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <input
          className="db-input"
          type="text"
          style={{ flex: 1 }}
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
        <Button type="submit" size="sm" variant="primary" label={t('common.save')} disabled={saving} />
        <Button size="sm" label={t('common.cancel')} disabled={saving} onClick={onClose} />
      </div>
      {error === null ? null : <p className="db-field-error" role="alert">{describeError(locale, error)}</p>}
    </form>
  )
}

/** 结束时刻在表单里的写法：恰好是某天 00:00 时算前一天的 24:00（和时间块表单一样，00:00 表示当天结束）。 */
function endFields(endedAt: number, tz: string): { date: LocalDate; time: string } {
  const time = formatLocalTime(endedAt, tz)
  if (time === '00:00' && localDateOf(endedAt - 1, tz) !== localDateOf(endedAt, tz)) return { date: localDateOf(endedAt - 1, tz), time }
  return { date: localDateOf(endedAt, tz), time }
}

/** 就地修正会话的起止（R-01）：不叠第二层 Modal，修正保留标记和原值，只提交改动过的那一端。 */
function InlineCorrectSession({ session, onClose }: { session: WorkSession; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const initialStart = { date: localDateOf(session.startedAt, tz), time: formatLocalTime(session.startedAt, tz) }
  const initialEnd = session.endedAt === null ? null : endFields(session.endedAt, tz)
  const [startDate, setStartDate] = useState<LocalDate>(initialStart.date)
  const [start, setStart] = useState(initialStart.time)
  const [endDate, setEndDate] = useState<LocalDate>(initialEnd?.date ?? initialStart.date)
  const [end, setEnd] = useState(initialEnd?.time ?? '')
  const [note, setNote] = useState('')
  const [fieldErrors, setFieldErrors] = useState<{ start: string | null; end: string | null }>({ start: null, end: null })
  const [problem, setProblem] = useState<string | null>(null)
  const [error, setError] = useState<ErrorInfo | null>(null)
  const startInput = useRef<HTMLInputElement>(null)
  const endInput = useRef<HTMLInputElement>(null)
  // 跨了天的会话每一端各带一个日期按钮；同一天的只在右侧写日期。
  const crossesDays = initialEnd !== null && initialEnd.date !== initialStart.date

  const save = async (): Promise<void> => {
    if (fieldErrors.start !== null) {
      startInput.current?.focus()
      return
    }
    if (fieldErrors.end !== null) {
      endInput.current?.focus()
      return
    }
    const startMin = parseHhMm(start)
    const endMin = initialEnd === null ? null : end === '00:00' ? 24 * 60 : parseHhMm(end)
    if (startMin === null || (initialEnd !== null && endMin === null)) {
      setError({ code: 'daybook/session/invalid-correction' })
      return
    }
    const params: { id: string; startAt?: number; endAt?: number; note?: string } = { id: session.id }
    const startAt = localDateMinutesToEpoch(startDate, startMin, tz)
    // 同一天的会话没有结束日期按钮，结束时刻早于开始（TimeField 提示「次日的时刻直接键入」）就按次日算，
    // 和时间块表单一致；00:00 已经是当天的 24:00，不会走到这里。
    const nextDay = !crossesDays && endMin !== null && endMin < startMin
    const endDateValue = nextDay ? addDays(endDate, 1) : endDate
    const endAt = endMin === null ? null : localDateMinutesToEpoch(endDateValue, endMin, tz)
    if (endAt !== null && endAt <= startAt) {
      setProblem(t('sheet.correct.endBeforeStart'))
      endInput.current?.focus()
      return
    }
    setProblem(null)
    if (start !== initialStart.time || startDate !== initialStart.date) params.startAt = startAt
    if (initialEnd !== null && endAt !== null && (end !== initialEnd.time || endDateValue !== initialEnd.date)) params.endAt = endAt
    if (params.startAt === undefined && params.endAt === undefined) {
      onClose()
      return
    }
    if (note.trim() !== '') params.note = note.trim()
    try {
      await controller.api.call('sessions.correct', params)
      controller.bump(['sessions'])
      await controller.refreshCurrent()
      controller.toast(t('sheet.correct.saved'))
      onClose()
    } catch (failure: unknown) {
      setError(errorInfoOf(failure))
    }
  }

  const startId = `db-sc-start-${session.id}`
  const endId = `db-sc-end-${session.id}`
  return (
    <div
      className="db-sd-correct"
      role="group"
      aria-label={t('session.correct.title')}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event.nativeEvent)) return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}
    >
      <div className="db-sd-correct-row">
        <span className="db-timefield-range">
          {crossesDays
            ? <DateField label={t('session.correct.start')} value={startDate} today={today} clearLabel={null} onChange={(date) => { if (date !== null) setStartDate(date) }} />
            : null}
          <TimeField
            label={t('session.correct.start')}
            value={start}
            autoFocus
            inputRef={startInput}
            showError={false}
            errorId={startId}
            onChange={setStart}
            onErrorChange={(message) => {
              setFieldErrors(value => ({ ...value, start: message }))
            }}
          />
          {initialEnd === null
            ? null
            : (
              <>
                <span>–</span>
                {crossesDays
                  ? <DateField label={t('session.correct.end')} value={endDate} today={today} clearLabel={null} onChange={(date) => { if (date !== null) setEndDate(date) }} />
                  : null}
                <TimeField
                  label={t('session.correct.end')}
                  value={end}
                  end
                  startValue={crossesDays ? null : start}
                  inputRef={endInput}
                  showError={false}
                  errorId={endId}
                  onChange={setEnd}
                  onErrorChange={(message) => {
                    setFieldErrors(value => ({ ...value, end: message }))
                  }}
                />
              </>
            )}
        </span>
        {crossesDays ? null : <span className="db-field-hint">{dayLabel(locale, startDate, today)}</span>}
      </div>
      <div className="db-time-errors">
        {fieldErrors.start === null ? null : <span className="db-field-error db-time-error" id={startId} role="alert">{fieldErrors.start}</span>}
        {fieldErrors.end === null ? null : <span className="db-field-error db-time-error" id={endId} role="alert">{fieldErrors.end}</span>}
        {problem === null ? null : <span className="db-field-error db-time-error" role="alert">{problem}</span>}
      </div>
      <label className="db-field">
        <span className="db-field-label">{t('session.correct.note')}</span>
        <input
          className="db-input"
          value={note}
          placeholder={t('sheet.correct.notePlaceholder')}
          onChange={(event) => {
            setNote(event.target.value)
          }}
        />
      </label>
      <div className="db-sd-correct-foot">
        <span className="db-field-hint">{t('session.correct.hint')}</span>
        <Button size="sm" label={t('common.cancel')} onClick={onClose} />
        <Button
          size="sm"
          variant="primary"
          label={t('common.save')}
          onClick={() => {
            run(save())
          }}
        />
      </div>
      {error === null ? null : <ErrorText error={error} onBeforeAction={onClose} />}
    </div>
  )
}
