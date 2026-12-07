// 任务详情（需求 T-03、R-01、R-03、T-06、5.5；V0.1.1 设计 task-detail.md）。从上到下：项目与操作、完成勾选框与标题、
// 属性条（task/TaskProps.tsx）、说明、计划（task/PlanSlots.tsx）、实际专注（task/FocusSessions.tsx）、相关对话与复盘；
// 右栏是记录时间线（记一条 ⌘⇧N、编辑、改归属、删除）。计划和实际分开显示，两节的标题行各写段数、次数和总时长对照，
// 排了计划不等于做了（红线 2）。
// 完成有未结束会话的任务时让用户选「结束会话后完成」或「保持会话并完成」（T-02，D40）；会话待核对时不能直接结束，
// 改为提供「去核对」（9.7）。标题、说明点了才编辑：回车（说明是 ⌘↩）或失焦保存，Esc 放弃；输入法组字中的回车和 Esc 不处理。
// 「和教练聊」打开范围与材料预览（X-01）；相关对话按「对话 · 日期 · 范围」列出，带状态和「在 dsh 里打开」（X-06、5.5）。
// 「⋯」里归档或删除。删除前先读影响（tasks.removeInfo）写进确认框，给出「改为归档」；有未结束的会话时先要求结束或核对。

import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { formatDuration, sessionStatusName, taskStatusName } from '../../../../shared/i18n/common.ts'
import type { RemovedEntriesTarget, Task, TaskDetail, TaskRemoveInfo, TaskStatus } from '../../../../shared/types.ts'
import { errorInfoOf, isErrorCode, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { colorClass, dateTimeLabel, targetText } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../../shortcuts.ts'
import { Icon } from '../../ui/icons.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { ConversationRow } from '../ai/ConversationRow.tsx'
import { CoachButton } from '../ai/SendTarget.tsx'
import { EntryList } from '../EntryList.tsx'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'
import { FocusSection } from '../task/FocusSessions.tsx'
import { PlanSection } from '../task/PlanSlots.tsx'
import { TaskProps } from '../task/TaskProps.tsx'

export function TaskDetailsHost(): ReactElement | null {
  const controller = useController()
  const t = useT()
  const id = useMain(state => state.taskDialog?.id ?? null)
  if (id === null) return null
  const close = (): void => {
    controller.closeTaskDetails(id)
  }
  return (
    <Modal
      key={id}
      title={t('task.details')}
      className="db-task-dialog"
      onClose={close}
      titleAction={(
        <button type="button" className="db-icon-button" aria-label={t('common.close')} title={t('common.close')} data-autofocus onClick={close}>
          <Icon name="close" />
        </button>
      )}
    >
      <TaskPage id={id} onClose={close} />
    </Modal>
  )
}

export function TaskPage({ id, onClose }: { id: string; onClose?: () => void }): ReactElement {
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
  return <TaskView detail={data} onClose={onClose} />
}

function TaskView({ detail, onClose }: { detail: TaskDetail; onClose: (() => void) | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const { task } = detail.item
  const setStatus = useTaskStatus(task)
  const entriesLabel = targetText(locale, { kind: 'task', id: task.id }, task.title, detail.item.projectName)
  const newEntry = formatShortcut(MAIN_SHORTCUTS.newEntry, platform)
  return (
    <div className={`db-page db-page-split ${colorClass(detail.item.projectColor)}`}>
      <section className="db-page-main db-page-padded db-task-main" aria-labelledby="db-task-title">
        <div className="db-task-inner">
          <TaskTop detail={detail} onClose={onClose} />
          <TaskNotices detail={detail} />
          <div className="db-task-header">
            <TaskTitle detail={detail} onSetStatus={setStatus} />
            <TaskProps detail={detail} onSetStatus={setStatus} />
          </div>
          <TaskDescription task={task} />
          <PlanSection detail={detail} />
          <FocusSection detail={detail} />
          <Related detail={detail} />
        </div>
      </section>
      <aside className="db-side db-side-wide" aria-labelledby="db-task-entries">
        <div className="db-side-head">
          <h2 className="db-side-title" id="db-task-entries">
            {t('task.entries')}
            {/* 空格让读屏念成「记录 3」，数字不和标题粘在一起。 */}
            {detail.entries.length === 0 ? null : <>{' '}<span className="db-side-count">{detail.entries.length}</span></>}
          </h2>
          <button
            type="button"
            className="db-button"
            title={newEntry}
            onClick={() => {
              controller.openComposer({ target: { kind: 'task', id: task.id }, label: entriesLabel, allowChange: false })
            }}
          >
            <Icon name="plus" />
            {`${t('task.addEntry')} ${newEntry}`}
          </button>
        </div>
        <EntryList entries={detail.entries} showTarget={false} emptyText={t('task.entriesHint', { shortcut: newEntry })} />
      </aside>
    </div>
  )
}

/**
 * 改任务状态（勾选框、状态菜单共用）。有未结束的会话时完成任务不自动结束会话：主进程报 daybook/task/session-open，
 * 这时让用户选，只问这一次；带着选择再请求失败时只说明原因（待核对时带「去核对」），不再弹同一个选择框，
 * 免得主进程一直回 session-open 时选择框反复出现。
 */
function useTaskStatus(task: Task): (status: TaskStatus) => void {
  const controller = useController()
  const t = useT()
  const locale = useLocale()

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

  return (status) => {
    run(setStatus(status))
  }
}

/** 顶部一行：项目（点了回项目页）和操作。主操作是计时，其余收进「⋯」（V0.1.1 设计）。 */
function TaskTop({ detail, onClose }: { detail: TaskDetail; onClose: (() => void) | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const current = useMain(state => state.current)
  const [menu, setMenu] = useState(false)
  const { task } = detail.item
  const archived = task.archivedAt !== null || detail.item.projectArchived
  const mine = current !== null && current.session.taskId === task.id ? current.session : null
  const timerKey = formatShortcut(MAIN_SHORTCUTS.toggleTimer, platform)

  const toggleArchive = async (): Promise<void> => {
    setMenu(false)
    try {
      if (task.archivedAt === null) await controller.api.call('tasks.archive', { id: task.id })
      else await controller.api.call('tasks.unarchive', { id: task.id })
      controller.bump(['tasks'])
      controller.toast(task.archivedAt === null ? t('task.archived') : t('common.unarchived'))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  /** 有未结束的会话时不能删（主进程也会拒绝）：说明原因，给出「结束会话」或「去核对」。 */
  const askToEndSession = async (state: NonNullable<TaskRemoveInfo['openSession']>): Promise<void> => {
    const pending = state === 'reconcile'
    const message = pending ? 'task.delete.blockedPending' : state === 'paused' ? 'task.delete.blockedPaused' : 'task.delete.blockedRunning'
    const choice = await controller.confirm({
      title: t('task.delete.blockedTitle'),
      message: t(message, { task: task.title }),
      buttons: [
        { id: 'cancel', label: t('common.cancel') },
        pending ? { id: 'reconcile', label: t('reconcile.open'), tone: 'primary' } : { id: 'end', label: t('task.delete.endSession'), tone: 'primary' },
      ],
      defaultButton: pending ? 'reconcile' : 'end',
      cancelButton: 'cancel',
    })
    if (choice === 'reconcile') await controller.openReconcile()
    if (choice !== 'end') return
    await controller.refreshCurrent()
    const open = controller.state.current
    if (open !== null && open.session.taskId === task.id) await controller.endSession(open.session.id)
  }

  const remove = async (): Promise<void> => {
    setMenu(false)
    let info: TaskRemoveInfo
    try {
      info = await controller.api.call('tasks.removeInfo', { id: task.id })
    } catch (error: unknown) {
      controller.toastError(error)
      return
    }
    if (info.openSession !== null) {
      await askToEndSession(info.openSession)
      return
    }
    const choice = await controller.confirm({
      title: t('task.delete.title'),
      message: removeMessage(t, locale, task.title, info),
      buttons: [
        { id: 'cancel', label: t('common.cancel') },
        { id: 'archive', label: t('task.delete.archiveInstead') },
        { id: 'delete', label: t('task.delete.confirm'), tone: 'danger' },
      ],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice === 'archive') {
      await toggleArchive()
      return
    }
    if (choice !== 'delete') return
    try {
      const result = await controller.api.call('tasks.remove', { id: task.id })
      // 先离开这一页再刷新：留在这里的话任务详情会重读，读到「不存在」。
      if (onClose !== undefined) onClose()
      else controller.navigate(result.entriesTo.kind === 'project' ? { name: 'project', id: result.entriesTo.id } : { name: 'inbox' })
      controller.bump(['tasks', 'blocks', 'sessions', 'entries', 'projects', 'conversations', 'reviews', 'plans', 'proposals'])
      controller.toast(result.movedEntries === 0
        ? t('task.deleted')
        : t('task.deletedMoved', { count: result.movedEntries, target: entriesTargetText(t, result.entriesTo) }))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  return (
    <div className="db-task-top">
      <nav className="db-task-crumb" aria-label={t('task.breadcrumb')}>
        {detail.project === null
          ? <span>{t('common.noProject')}</span>
          : (
            <>
              <span className="db-dot" />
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
            </>
          )}
      </nav>
      <div className="db-task-actions">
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
              {t('session.start')}
              <span className="db-button-shortcut">{timerKey}</span>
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
                      {mine.status === 'running' ? t('session.pause') : t('session.resume')}
                      <span className="db-button-shortcut">{timerKey}</span>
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
        <Popover
          open={menu}
          onClose={() => {
            setMenu(false)
          }}
          label={t('task.more')}
          role="menu"
          alignEnd
          trigger={(
            <button
              type="button"
              className="db-icon-button"
              aria-label={t('task.more')}
              title={t('task.more')}
              aria-haspopup="menu"
              aria-expanded={menu}
              onClick={() => {
                setMenu(value => !value)
              }}
            >
              <Icon name="more" />
            </button>
          )}
        >
          <button
            type="button"
            className="db-menu-item"
            role="menuitem"
            onClick={() => {
              run(toggleArchive())
            }}
          >
            <Icon name="archive" />
            {task.archivedAt === null ? t('task.archive') : t('task.unarchive')}
          </button>
          <div className="db-menu-sep" role="separator" />
          <button
            type="button"
            className="db-menu-item db-menu-item-danger"
            role="menuitem"
            onClick={() => {
              run(remove())
            }}
          >
            <Icon name="trash" />
            {t('task.delete')}
          </button>
        </Popover>
      </div>
    </div>
  )
}

function entriesTargetText(t: Translate, target: RemovedEntriesTarget): string {
  return target.kind === 'project' ? t('task.delete.toProject', { project: target.name }) : t('task.delete.toInbox')
}

/** 删除确认框的说明：一起删除的、保留的、会标「来源已删除」的，最后一句说明不能恢复、可以改为归档。 */
function removeMessage(t: Translate, locale: ReturnType<typeof useLocale>, title: string, info: TaskRemoveInfo): string {
  const lines = [
    title,
    t('task.delete.removed', {
      blocks: t('task.delete.blocks', { count: info.blocks }),
      focus: info.sessions === 0
        ? t('task.delete.noFocus')
        : t('task.delete.focus', { count: info.sessions, duration: formatDuration(locale, info.focusMs) }),
    }),
  ]
  if (info.entries > 0) lines.push(t('task.delete.kept', { count: info.entries, target: entriesTargetText(t, info.entriesTo) }))
  const marked = [
    info.conversations > 0 ? t('task.delete.conversations', { count: info.conversations }) : null,
    info.reviews > 0 ? t('task.delete.reviews', { count: info.reviews }) : null,
    info.plans > 0 ? t('task.delete.plans', { count: info.plans }) : null,
  ].filter(item => item !== null)
  if (marked.length > 0) lines.push(t('task.delete.marked', { items: marked.join(t('common.listSeparator')) }))
  lines.push(t('task.delete.warning'))
  return lines.join('\n')
}

function TaskNotices({ detail }: { detail: TaskDetail }): ReactElement | null {
  const controller = useController()
  const t = useT()
  const { task } = detail.item
  if (task.archivedAt !== null) {
    return (
      <div className="db-notice db-notice-row" role="note">
        <Icon name="archive" />
        <span>{t('task.archivedNotice')}</span>
        <button
          type="button"
          className="db-button db-button-small"
          onClick={() => {
            run((async () => {
              try {
                await controller.api.call('tasks.unarchive', { id: task.id })
                controller.bump(['tasks'])
                controller.toast(t('common.unarchived'))
              } catch (error: unknown) {
                controller.toastError(error)
              }
            })())
          }}
        >
          {t('task.unarchive')}
        </button>
      </div>
    )
  }
  if (detail.item.projectArchived) return <p className="db-notice" role="note">{t('task.projectArchivedNotice')}</p>
  return null
}

/** 完成勾选框和标题。标题点一下就改：回车或失焦保存，Esc 放弃；标题为空时不保存，原地说明。 */
function TaskTitle({ detail, onSetStatus }: { detail: TaskDetail; onSetStatus: (status: TaskStatus) => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const { task } = detail.item
  const done = task.status === 'done'
  const readOnly = task.archivedAt !== null
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(task.title)
  const [error, setError] = useState<string | null>(null)
  // 回车保存后输入框卸下时也会失焦：用它挡住第二次保存；Esc 放弃时同样挡住失焦保存。
  const settled = useRef(false)

  const start = (): void => {
    if (readOnly) return
    settled.current = false
    setValue(task.title)
    setError(null)
    setEditing(true)
  }

  const save = async (): Promise<void> => {
    if (settled.current) return
    const title = value.trim()
    if (title === '') {
      setError(describeError(locale, { code: 'daybook/task/title-required' }))
      return
    }
    settled.current = true
    if (title === task.title) {
      setEditing(false)
      return
    }
    try {
      await controller.api.call('tasks.update', { id: task.id, title })
      controller.bump(['tasks'])
      controller.toast(t('task.updated'))
      setEditing(false)
    } catch (failure: unknown) {
      settled.current = false
      setError(describeError(locale, errorInfoOf(failure)))
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'Enter') {
      event.preventDefault()
      run(save())
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      settled.current = true
      setEditing(false)
    }
  }

  return (
    <div className="db-task-title-row">
      <button
        type="button"
        className="db-task-check"
        role="checkbox"
        aria-checked={done}
        aria-label={t('task.doneCheck')}
        disabled={readOnly || detail.item.projectArchived}
        onClick={() => {
          onSetStatus(done ? 'todo' : 'done')
        }}
      >
        <Icon name="check" />
      </button>
      {editing
        ? (
          <div className="db-task-title-edit">
            <input
              className="db-task-title-input"
              id="db-task-title"
              aria-label={t('task.form.name')}
              aria-invalid={error !== null}
              value={value}
              autoFocus
              onChange={(event) => {
                setValue(event.target.value)
                setError(null)
              }}
              onKeyDown={onKeyDown}
              onBlur={() => {
                run(save())
              }}
            />
            {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
          </div>
        )
        : (
          <h1 className="db-task-title" id="db-task-title" data-done={done}>
            <button type="button" className="db-task-title-text" title={readOnly ? undefined : t('task.titleHint')} disabled={readOnly} onClick={start}>
              {task.title}
            </button>
          </h1>
        )}
      {task.source === 'ai' ? <span className="db-marker db-marker-ai" title={t('task.aiSource')}>{t('calendar.aiMarker')}</span> : null}
    </div>
  )
}

/** 说明：平时是一段文字，点一下才变成输入框。失焦或 ⌘↩ 保存，Esc 放弃这次修改。 */
function TaskDescription({ task }: { task: Task }): ReactElement | null {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const readOnly = task.archivedAt !== null
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(task.description)
  const [error, setError] = useState<string | null>(null)
  const settled = useRef(false)

  const start = (): void => {
    if (readOnly) return
    settled.current = false
    setValue(task.description)
    setError(null)
    setEditing(true)
  }

  const save = async (): Promise<void> => {
    if (settled.current) return
    settled.current = true
    if (value === task.description) {
      setEditing(false)
      return
    }
    try {
      await controller.api.call('tasks.update', { id: task.id, description: value })
      controller.bump(['tasks'])
      controller.toast(t('task.updated'))
      setEditing(false)
    } catch (failure: unknown) {
      settled.current = false
      setError(describeError(locale, errorInfoOf(failure)))
    }
  }

  if (editing) {
    return (
      <div className="db-desc-edit">
        <textarea
          className="db-textarea"
          rows={4}
          aria-label={t('task.description')}
          placeholder={t('task.descriptionPlaceholder')}
          value={value}
          autoFocus
          onChange={(event) => {
            setValue(event.target.value)
            setError(null)
          }}
          onKeyDown={(event) => {
            if (isComposingKey(event.nativeEvent)) return
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              run(save())
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              settled.current = true
              setEditing(false)
            }
          }}
          onBlur={() => {
            run(save())
          }}
        />
        {error === null
          ? <span className="db-hint">{t('task.descriptionHint', { save: formatShortcut('CommandOrControl+Enter', platform) })}</span>
          : <p className="db-form-error" role="alert">{error}</p>}
      </div>
    )
  }
  if (task.description === '' && readOnly) return null
  return (
    <button
      type="button"
      className={`db-desc${task.description === '' ? ' db-desc-empty' : ''}`}
      aria-label={task.description === '' ? t('task.descriptionPlaceholder') : t('task.propLabel', { name: t('task.description'), value: task.description })}
      disabled={readOnly}
      onClick={start}
    >
      {task.description === '' ? t('task.descriptionPlaceholder') : task.description}
    </button>
  )
}

function Related({ detail }: { detail: TaskDetail }): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const { conversations, reviews } = detail
  return (
    <div className="db-task-related">
      <section className="db-tsec" aria-labelledby="db-task-conversations">
        <div className="db-tsec-head">
          <h2 className="db-tsec-title" id="db-task-conversations">{t('task.related.conversations')}</h2>
          <span className="db-tsec-meta">
            {conversations.length === 0 ? t('task.related.noConversations') : t('task.related.conversationsCount', { count: conversations.length })}
          </span>
        </div>
        {conversations.length === 0
          ? null
          : (
            <ul className="db-rows">
              {conversations.map(conversation => (
                <li key={conversation.id} className="db-timeline-meta">
                  <ConversationRow conversation={conversation} />
                </li>
              ))}
            </ul>
          )}
      </section>
      <section className="db-tsec" aria-labelledby="db-task-reviews">
        <div className="db-tsec-head">
          <h2 className="db-tsec-title" id="db-task-reviews">{t('task.related.reviews')}</h2>
          <span className="db-tsec-meta">
            {reviews.length === 0 ? t('task.related.noReviews') : t('task.related.reviewsCount', { count: reviews.length })}
          </span>
        </div>
        {reviews.length === 0
          ? null
          : (
            <ul className="db-rows">
              {reviews.map(review => (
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
          )}
      </section>
    </div>
  )
}
