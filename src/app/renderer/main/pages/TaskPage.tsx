// 任务详情（需求 T-03、R-01、R-03、T-06、5.5，design-spec 9.4）：字段可编辑；计划与实际并排但分开
// （「计划 N 次 / 实际 M 次」，不把排程当作已完成）；时间块列表；会话列表（展开会话详情：区间、修正记录、
// 会话里的记录、记一条、修正起止、删除）；记录时间线（记一条 ⌘⇧N、编辑、改归属、删除）；相关对话与复盘。
// 「和教练聊」打开范围与材料预览（X-01）；相关对话按「对话 · 日期 · 范围」列出，带状态和「在 dsh 里打开」（X-06、5.5）。
// 完成有未结束会话的任务时让用户选「结束会话后完成」或「保持会话并完成」（T-02，D40）；会话待核对时不能直接结束，
// 改为提供「去核对」（9.7）。状态和项目只在明确的点击后写入：Windows、Linux 上收起的下拉框按方向键就会改值并触发
// change，在下拉框的 change 里直接写会让浏览选项变成一步一步地改数据。

import { useEffect, useState, type FormEvent, type ReactElement } from 'react'
import { formatDuration, sessionStatusName, taskStatusName } from '../../../../shared/i18n/common.ts'
import { parseLocalDateTime, toLocalDateTime } from '../../../../shared/time.ts'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { SessionCorrection, TaskDetail, TaskStatus, WorkSession } from '../../../../shared/types.ts'
import { errorInfoOf, isErrorCode, run } from '../../api.ts'
import { datedRange, dateTimeLabel, dueText, targetText } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { intervalElapsed, sessionElapsed } from '../../session-time.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../../shortcuts.ts'
import { Icon } from '../../ui/icons.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { ConversationRow } from '../ai/ConversationRow.tsx'
import { CoachButton } from '../ai/SendTarget.tsx'
import { endWithinDay, nextWholeHour } from '../block-form-model.ts'
import { parseEstimate } from '../dialogs/TaskFormDialog.tsx'
import { EntryList } from '../EntryList.tsx'
import { ErrorText } from '../ErrorText.tsx'
import { useController, useMain, useNow, useQuery, useToday } from '../hooks.ts'

const STATUSES: TaskStatus[] = ['todo', 'doing', 'done']

export function TaskPage({ id }: { id: string }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const controller = useController()
  const detail = useQuery('tasks.detail', { id }, ['tasks', 'projects', 'blocks', 'sessions', 'entries', 'conversations', 'reviews'])
  const data = detail.data

  useEffect(() => {
    if (data === null) return
    const label = targetText(locale, { kind: 'task', id }, data.item.task.title, data.item.projectName)
    controller.setContextLabel({ kind: 'task', id }, label)
  }, [controller, data, id, locale])

  if (data === null) {
    return (
      <div className="db-page db-page-padded">
        {detail.error === null
          ? <p className="db-muted">{t('common.loading')}</p>
          : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, detail.error) })}</p>}
      </div>
    )
  }
  return <TaskView detail={data} />
}

function TaskView({ detail }: { detail: TaskDetail }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const { task } = detail.item
  const entriesLabel = targetText(locale, { kind: 'task', id: task.id }, task.title, detail.item.projectName)
  return (
    <div className="db-page db-page-split">
      <section className="db-page-main db-page-padded" aria-labelledby="db-task-title">
        <TaskHeader detail={detail} />
        <TaskFields detail={detail} />
        <PlanActual detail={detail} />
        <Related detail={detail} />
      </section>
      <aside className="db-side db-side-wide" aria-labelledby="db-task-entries">
        <div className="db-side-head">
          <h2 className="db-side-title" id="db-task-entries">{t('task.entries')}</h2>
          <button
            type="button"
            className="db-button"
            title={formatShortcut(MAIN_SHORTCUTS.newEntry, platform)}
            onClick={() => {
              controller.openComposer({ target: { kind: 'task', id: task.id }, label: entriesLabel, allowChange: false })
            }}
          >
            <Icon name="plus" />
            {`${t('task.addEntry')} ${formatShortcut(MAIN_SHORTCUTS.newEntry, platform)}`}
          </button>
        </div>
        <EntryList entries={detail.entries} showTarget={false} />
      </aside>
    </div>
  )
}

function TaskHeader({ detail }: { detail: TaskDetail }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const current = useMain(state => state.current)
  const tz = useMain(state => state.tz)
  const { task } = detail.item
  const archived = task.archivedAt !== null || detail.item.projectArchived
  const mine = current !== null && current.session.taskId === task.id ? current.session : null

  const changed = (status: TaskStatus): void => {
    controller.bump(['tasks', 'sessions'])
    controller.toast(t('task.statusChanged', { status: taskStatusName(locale, status) }))
  }

  /**
   * 有未结束的会话时怎么处理（T-02、D40）：返回 end / keep，取消或改去核对时返回 null。
   * 先重读当前会话：待核对的会话不能直接结束（9.7，主进程会报 reconcile-pending），这时提供「去核对」和「保持会话并完成」。
   */
  const askOpenSession = async (): Promise<'end' | 'keep' | null> => {
    await controller.refreshCurrent()
    const open = controller.state.current
    if (open !== null && open.session.taskId === task.id && open.session.reconcilePending) {
      const choice = await controller.confirm({
        title: t('task.sessionOpen.title'),
        message: t('task.sessionOpen.pendingMessage'),
        buttons: [
          { id: 'cancel', label: t('common.cancel') },
          { id: 'keep', label: t('task.sessionOpen.keep') },
          { id: 'reconcile', label: t('reconcile.open'), tone: 'primary' },
        ],
        defaultButton: 'reconcile',
        cancelButton: 'cancel',
      })
      if (choice === 'reconcile') await controller.openReconcile()
      return choice === 'keep' ? 'keep' : null
    }
    const choice = await controller.confirm({
      title: t('task.sessionOpen.title'),
      message: t('task.sessionOpen.message'),
      buttons: [
        { id: 'cancel', label: t('common.cancel') },
        { id: 'keep', label: t('task.sessionOpen.keep') },
        { id: 'end', label: t('task.sessionOpen.end'), tone: 'primary' },
      ],
      defaultButton: 'end',
      cancelButton: 'cancel',
    })
    return choice === 'end' || choice === 'keep' ? choice : null
  }

  const setStatus = async (status: TaskStatus): Promise<void> => {
    try {
      await controller.api.call('tasks.setStatus', { id: task.id, status })
      changed(status)
      return
    } catch (error: unknown) {
      if (!isErrorCode(error, 'daybook/task/session-open')) {
        controller.toastError(error)
        return
      }
    }
    // 完成任务不自动结束会话：让用户选，只问这一次。带着选择再请求失败时只说明原因（待核对时带「去核对」），
    // 不再弹同一个选择框，免得主进程一直回 session-open 时选择框反复出现。
    const openSession = await askOpenSession()
    if (openSession === null) return
    try {
      await controller.api.call('tasks.setStatus', { id: task.id, status, openSession })
      changed(status)
    } catch (error: unknown) {
      controller.toastError(error)
      controller.bump(['tasks', 'sessions'])
    }
  }

  const toggleArchive = async (): Promise<void> => {
    try {
      if (task.archivedAt === null) await controller.api.call('tasks.archive', { id: task.id })
      else await controller.api.call('tasks.unarchive', { id: task.id })
      controller.bump(['tasks'])
      controller.toast(task.archivedAt === null ? t('task.archived') : t('common.unarchived'))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  const schedule = (): void => {
    // 点击时才取当前时间：主窗口关闭只是隐藏，这一页可以开很久，用打开时的时间会预填一个已经过去的时段，直接保存就建错了块。
    const { date, startMin } = nextWholeHour(controller.now(), tz)
    controller.openBlockForm({
      kind: 'task',
      taskId: task.id,
      title: '',
      date,
      startMin,
      endMin: endWithinDay(date, startMin, task.estimateMinutes ?? 60, tz),
      note: '',
    }, null, task.title)
  }

  return (
    <div className="db-task-head">
      <nav className="db-breadcrumb" aria-label={t('task.breadcrumb')}>
        {detail.project === null
          ? <span className="db-muted">{t('common.noProject')}</span>
          : (
            <button
              type="button"
              className="db-link"
              onClick={() => {
                const project = detail.project
                if (project !== null) controller.navigate({ name: 'project', id: project.id })
              }}
            >
              {detail.project.name}
            </button>
          )}
        <span aria-hidden="true"> / </span>
      </nav>
      <div className="db-toolbar">
        <h1 className="db-toolbar-title" id="db-task-title">{task.title}</h1>
        <span className="db-marker" data-status={task.status}>{taskStatusName(locale, task.status)}</span>
        {detail.item.overdue ? <span className="db-marker db-marker-warn">{t('calendar.overdue')}</span> : null}
        {task.source === 'ai' ? <span className="db-marker" title={t('task.aiSource')}>{t('calendar.aiMarker')}</span> : null}
        <span className="db-spacer" />
        {mine === null
          ? (
            <button
              type="button"
              className="db-button db-button-primary"
              disabled={archived || task.status === 'done'}
              onClick={() => {
                run(controller.startSession(task.id))
              }}
            >
              <Icon name="play" />
              {`${t('session.start')} ${formatShortcut(MAIN_SHORTCUTS.toggleTimer, platform)}`}
            </button>
          )
          : (
            <>
              <span className="db-session-state">
                {mine.reconcilePending ? t('session.status.reconcile') : sessionStatusName(locale, mine.status)}
              </span>
              {mine.reconcilePending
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
                : (
                  <>
                    <button
                      type="button"
                      className="db-button"
                      onClick={() => {
                        run(controller.toggleTimer(task.id))
                      }}
                    >
                      <Icon name={mine.status === 'running' ? 'pause' : 'play'} />
                      {`${mine.status === 'running' ? t('session.pause') : t('session.resume')} ${formatShortcut(MAIN_SHORTCUTS.toggleTimer, platform)}`}
                    </button>
                    <button
                      type="button"
                      className="db-button"
                      onClick={() => {
                        run(controller.endSession(mine.id))
                      }}
                    >
                      <Icon name="stop" />
                      {t('session.end')}
                    </button>
                  </>
                )}
            </>
          )}
        <CoachButton scope={{ kind: 'task', taskId: task.id }} label={task.title} />
        <button type="button" className="db-button" disabled={archived} onClick={schedule}>{t('task.schedule')}</button>
        <button
          type="button"
          className="db-button"
          disabled={archived}
          onClick={() => {
            run(setStatus(task.status === 'done' ? 'todo' : 'done'))
          }}
        >
          {task.status === 'done' ? t('task.reopen') : t('task.complete')}
        </button>
        <button
          type="button"
          className="db-button"
          onClick={() => {
            run(toggleArchive())
          }}
        >
          {task.archivedAt === null ? t('task.archive') : t('task.unarchive')}
        </button>
      </div>
      {task.archivedAt === null ? null : <p className="db-notice" role="note">{t('task.archivedNotice')}</p>}
      {task.archivedAt === null && detail.item.projectArchived ? <p className="db-notice" role="note">{t('task.projectArchivedNotice')}</p> : null}
      {/* 状态用一组按钮：每次改动都要明确地点一下（见文件头，方向键不会改数据）；当前状态用 aria-pressed 和粗体标出。 */}
      <div className="db-field db-field-inline">
        <span className="db-field-label" id="db-task-status-label">{t('task.status')}</span>
        <div className="db-view-switch" role="group" aria-labelledby="db-task-status-label">
          {STATUSES.map(status => (
            <button
              key={status}
              type="button"
              className="db-button"
              aria-pressed={task.status === status}
              disabled={task.archivedAt !== null}
              onClick={() => {
                if (status !== task.status) run(setStatus(status))
              }}
            >
              {taskStatusName(locale, status)}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

function TaskFields({ detail }: { detail: TaskDetail }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  const projects = useQuery('projects.list', {}, ['projects'])
  const { task } = detail.item
  const [editing, setEditing] = useState(false)
  // 要移到的项目：下拉框只改这里，按「移动」才写入（见文件头）。
  const [moveTo, setMoveTo] = useState(task.projectId ?? '')
  const [title, setTitle] = useState(task.title)
  const [description, setDescription] = useState(task.description)
  const [dueDate, setDueDate] = useState(task.dueDate ?? '')
  const [estimate, setEstimate] = useState(task.estimateMinutes === null ? '' : String(task.estimateMinutes))
  const [error, setError] = useState<string | null>(null)

  const startEdit = (): void => {
    setTitle(task.title)
    setDescription(task.description)
    setDueDate(task.dueDate ?? '')
    setEstimate(task.estimateMinutes === null ? '' : String(task.estimateMinutes))
    setError(null)
    setEditing(true)
  }

  const save = async (): Promise<void> => {
    if (title.trim() === '') {
      setError(describeError(locale, { code: 'daybook/task/title-required' }))
      return
    }
    const minutes = parseEstimate(estimate)
    if (minutes === 'invalid') {
      setError(describeError(locale, { code: 'daybook/task/invalid-estimate' }))
      return
    }
    try {
      await controller.api.call('tasks.update', {
        id: task.id,
        title: title.trim(),
        description,
        dueDate: dueDate === '' ? null : dueDate,
        estimateMinutes: minutes,
      })
      controller.bump(['tasks'])
      setEditing(false)
      controller.toast(t('task.updated'))
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
    }
  }

  useEffect(() => {
    // 任务换了项目（这里移动了，或在别处改了）：选择框回到它现在的项目。
    setMoveTo(task.projectId ?? '')
  }, [task.projectId])

  const move = async (projectId: string): Promise<void> => {
    try {
      await controller.api.call('tasks.move', { id: task.id, projectId: projectId === '' ? null : projectId })
      controller.bump(['tasks', 'projects'])
      const name = (projects.data ?? []).find(project => project.id === projectId)?.name ?? t('common.noProject')
      controller.toast(t('task.moved', { project: name }))
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault()
    run(save())
  }

  const projectOptions = (projects.data ?? []).filter(project => project.archivedAt === null || project.id === task.projectId)

  return (
    <section className="db-section" aria-label={t('task.edit')}>
      {editing
        ? (
          <form className="db-form" onSubmit={onSubmit}>
            <label className="db-field">
              <span className="db-field-label">{t('task.form.name')}</span>
              <input
                className="db-input"
                value={title}
                autoFocus
                onChange={(event) => {
                  setTitle(event.target.value)
                }}
              />
            </label>
            <label className="db-field">
              <span className="db-field-label">{t('task.description')}</span>
              <textarea
                className="db-textarea"
                rows={3}
                value={description}
                onChange={(event) => {
                  setDescription(event.target.value)
                }}
              />
            </label>
            <div className="db-field-row">
              <label className="db-field">
                <span className="db-field-label">{t('task.form.dueDate')}</span>
                <input
                  className="db-input"
                  type="date"
                  value={dueDate}
                  onChange={(event) => {
                    setDueDate(event.target.value)
                  }}
                />
              </label>
              <label className="db-field">
                <span className="db-field-label">{t('task.form.estimate')}</span>
                <input
                  className="db-input"
                  inputMode="numeric"
                  value={estimate}
                  onChange={(event) => {
                    setEstimate(event.target.value)
                  }}
                />
              </label>
            </div>
            {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
            <div className="db-row">
              <button
                type="button"
                className="db-button"
                onClick={() => {
                  setEditing(false)
                }}
              >
                {t('common.cancel')}
              </button>
              <button type="submit" className="db-button db-button-primary">{t('common.save')}</button>
            </div>
          </form>
        )
        : (
          <dl className="db-facts">
            <div>
              <dt>{t('task.dueDate')}</dt>
              <dd>{task.dueDate === null ? t('task.noDue') : dueText(locale, task.dueDate, today, task.status === 'done')}</dd>
            </div>
            <div>
              <dt>{t('task.estimate')}</dt>
              <dd>{task.estimateMinutes === null ? t('task.noEstimate') : t('common.minutes', { minutes: task.estimateMinutes })}</dd>
            </div>
            <div className="db-facts-wide">
              <dt>{t('task.description')}</dt>
              <dd className={task.description === '' ? 'db-muted' : 'db-prewrap'}>{task.description === '' ? t('task.noDescription') : task.description}</dd>
            </div>
          </dl>
        )}
      {editing
        ? null
        : (
          <div className="db-row">
            <button type="button" className="db-button" disabled={task.archivedAt !== null} onClick={startEdit}>{t('task.edit')}</button>
          </div>
        )}
      <div className="db-field db-field-inline">
        <label className="db-field-label" htmlFor="db-task-project">{t('task.project')}</label>
        <select
          id="db-task-project"
          className="db-select"
          value={moveTo}
          disabled={!detail.canMove || task.archivedAt !== null}
          aria-describedby={detail.canMove ? undefined : 'db-task-move-locked'}
          onChange={(event) => {
            setMoveTo(event.target.value)
          }}
        >
          <option value="">{t('common.noProject')}</option>
          {projectOptions.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
        <button
          type="button"
          className="db-button"
          disabled={!detail.canMove || task.archivedAt !== null || moveTo === (task.projectId ?? '')}
          onClick={() => {
            run(move(moveTo))
          }}
        >
          {t('task.move')}
        </button>
      </div>
      {detail.canMove ? null : <p className="db-field-hint" id="db-task-move-locked">{t('task.moveLocked')}</p>}
    </section>
  )
}

function PlanActual({ detail }: { detail: TaskDetail }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const now = useNow(30_000)
  const [expanded, setExpanded] = useState<string | null>(null)
  const blocks = [...detail.blocks].sort((a, b) => a.block.startAt - b.block.startAt)
  const sessions = [...detail.sessions].sort((a, b) => a.startedAt - b.startedAt)
  // 待核对的会话截止到最后活动时间（9.7）：核对之前不把空白算进实际投入。
  const actualMs = sessions.reduce((sum, session) => sum + sessionElapsed(session, now), 0)

  return (
    <section className="db-section" aria-label={t('task.compare', { planned: blocks.length, actual: sessions.length })}>
      <p className="db-muted">{t('task.compare', { planned: blocks.length, actual: sessions.length })}</p>
      <div className="db-plan-actual">
        <div className="db-plan" data-testid="planned">
          <h2 className="db-section-title">{t('task.planned', { count: blocks.length })}</h2>
          {blocks.length === 0 ? <p className="db-empty db-empty-small">{t('task.plannedEmpty')}</p> : null}
          <ul className="db-rows">
            {blocks.map(item => (
              <li key={item.block.id}>
                <button
                  type="button"
                  className="db-link"
                  onClick={() => {
                    controller.openBlockDetail(item.block.id)
                  }}
                >
                  {datedRange(item.block.startAt, item.block.endAt, tz, today)}
                </button>
                <span className="db-muted">{` · ${t(item.block.source === 'ai' ? 'blockDetail.source.ai' : 'blockDetail.source.user')}`}</span>
                {item.archived ? <span className="db-marker">{t('calendar.archived')}</span> : null}
              </li>
            ))}
          </ul>
        </div>
        <div className="db-actual" data-testid="actual">
          <h2 className="db-section-title">{t('task.actual', { count: sessions.length, duration: formatDuration(locale, actualMs) })}</h2>
          {sessions.length === 0 ? <p className="db-empty db-empty-small">{t('task.actualEmpty')}</p> : null}
          <ul className="db-rows">
            {sessions.map(session => (
              <li key={session.id}>
                <SessionRow
                  session={session}
                  now={now}
                  expanded={expanded === session.id}
                  onToggle={() => {
                    setExpanded(value => (value === session.id ? null : session.id))
                  }}
                />
              </li>
            ))}
          </ul>
        </div>
      </div>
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
  const range = open
    ? `${dateTimeLabel(session.startedAt, tz, today)}–${t('session.running')}`
    : datedRange(session.startedAt, session.endedAt ?? now, tz, today)
  return (
    <div className="db-session-row">
      <button type="button" className="db-link" aria-expanded={expanded} onClick={onToggle}>
        <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
        {range}
      </button>
      <span className="db-muted">{` · ${formatDuration(locale, sessionElapsed(session, now))}`}</span>
      {session.pauseCount > 0 ? <span className="db-muted">{` · ${t('session.pauses', { count: session.pauseCount })}`}</span> : null}
      {open ? <span className="db-marker">{session.reconcilePending ? t('session.status.reconcile') : sessionStatusName(locale, session.status)}</span> : null}
      {session.corrections.length > 0 ? <span className="db-marker">{t('session.corrected')}</span> : null}
      {expanded ? <SessionDetailPanel id={session.id} now={now} /> : null}
    </div>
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

/** 会话详情（需求覆盖审查 12）：起止、区间、修正记录、会话里的记录、「记一条」「修正」「删除」。 */
function SessionDetailPanel({ id, now }: { id: string; now: number }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const detail = useQuery('sessions.detail', { id }, ['sessions', 'entries'])
  const [correcting, setCorrecting] = useState(false)
  const data = detail.data
  if (data === null) {
    return (
      <div className="db-session-detail">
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
      await controller.refreshCurrent()
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  return (
    <div className="db-session-detail">
      <h3 className="db-subtitle">{t('session.detail.intervals')}</h3>
      <ul className="db-rows">
        {session.intervals.map((interval, index) => (
          // 时钟回拨过的会话可能有起点相同的两段，key 不能只看开始时间
          <li key={`${interval.startAt}:${index}`}>
            {interval.endAt === null
              ? `${dateTimeLabel(interval.startAt, tz, today)}–${t('session.running')}`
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
          className="db-button"
          onClick={() => {
            controller.openComposer({ target: { kind: 'session', id: session.id }, label: t('composer.sessionOf', { task: data.taskTitle }), allowChange: false })
          }}
        >
          {t('session.detail.addEntry')}
        </button>
        <button
          type="button"
          className="db-button"
          onClick={() => {
            setCorrecting(true)
          }}
        >
          {t('session.detail.correct')}
        </button>
        <button
          type="button"
          className="db-button db-button-danger"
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

function Related({ detail }: { detail: TaskDetail }): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  return (
    <section className="db-section db-related">
      <div>
        <h2 className="db-section-title">{t('task.relatedConversations', { count: detail.conversations.length })}</h2>
        <ul className="db-rows">
          {detail.conversations.map(conversation => (
            <li key={conversation.id} className="db-timeline-meta">
              <ConversationRow conversation={conversation} />
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h2 className="db-section-title">{t('task.relatedReviews', { count: detail.reviews.length })}</h2>
        <ul className="db-rows">
          {detail.reviews.map(review => (
            <li key={review.id}>
              <button
                type="button"
                className="db-link"
                onClick={() => {
                  controller.navigate({ name: 'review', id: review.id })
                }}
              >
                {`${dateTimeLabel(review.generatedAt, tz, today)} · ${review.scopeLabel}`}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}
