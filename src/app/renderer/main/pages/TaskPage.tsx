// 任务详情（需求 T-03、R-01、R-03、T-06、5.5；V0.1.2 spec 5.5）：只有 Sheet 这一种形态（notes 第 12 节第 38 条），叠在当前页上，
// 所有入口（项目页、今天、周视图、搜索、AI 来源、小窗「查看」）都打开它，关掉回到原处。
// Sheet 的头（项目按钮 + 计时 / 教练 / ⋯ / 关闭）和正文（标题行、属性、说明、计划、实际专注、记录、相关）由这里自己画，Modal 只给外框（hideHeader）。
// 已归档（任务或所在项目）时只读：不渲染编辑控件，属性是纯文字，勾选框是图形，计划、专注、记录的历史照常显示。

import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import { formatLocalTime, localDateOf } from '../../../../shared/time.ts'
import type { RemovedEntriesTarget, Task, TaskDetail, TaskRemoveInfo, TaskStatus } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { clockText, dateTimeLabel, targetText } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { sessionElapsed } from '../../session-time.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../../shortcuts.ts'
import { Sparkle } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { ContextMenu, type MenuEntry } from '../../ui/ContextMenu.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { TaskCheck } from '../../ui/TaskCheck.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { ConversationRow } from '../ai/ConversationRow.tsx'
import { CoachButton } from '../ai/SendTarget.tsx'
import { EntryList } from '../EntryList.tsx'
import { useController, useMain, useNow, useQuery, useToday } from '../hooks.ts'
import { FocusSection } from '../task/FocusSessions.tsx'
import { PlanSection } from '../task/PlanSlots.tsx'
import { pcClass, ProjectProp, TaskProps } from '../task/TaskProps.tsx'
import { useSetTaskStatus } from '../task/use-task-status.ts'

export function TaskDetailsHost(): ReactElement | null {
  const id = useMain(state => state.taskDialog?.id ?? null)
  return id === null ? null : <TaskDialog key={id} id={id} />
}

function TaskDialog({ id }: { id: string }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const detail = useQuery('tasks.detail', { id }, ['tasks', 'projects', 'blocks', 'sessions', 'entries', 'conversations', 'reviews'])
  const data = detail.data
  const close = (): void => {
    controller.closeTaskDetails(id)
  }

  useEffect(() => {
    if (data === null) return
    const label = targetText(locale, { kind: 'task', id }, data.item.task.title, data.item.projectName)
    controller.setContextLabel({ kind: 'task', id }, label)
  }, [controller, data, id, locale])

  return (
    <Modal
      title={t('task.details')}
      hideHeader
      className={`db-task-dialog${data === null ? '' : ` ${pcClass(data.item.projectColor)}`}`}
      onClose={close}
    >
      {data === null
        ? (
          <>
            <header className="db-sheet-head db-drag">
              <div className="db-sheet-actions">
                <Button iconOnly icon="close" label={t('common.close')} tip={`${t('common.close')} Esc`} onClick={close} />
              </div>
            </header>
            <div className="db-sheet-body">
              {detail.error === null
                ? <p className="db-field-hint">{t('common.loading')}</p>
                : <p className="db-field-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, detail.error) })}</p>}
            </div>
          </>
        )
        : <TaskSheet detail={data} onClose={close} />}
    </Modal>
  )
}

function TaskSheet({ detail, onClose }: { detail: TaskDetail; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const tz = useMain(state => state.tz)
  const today = useToday()
  const [scrolled, setScrolled] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const { task } = detail.item
  const readOnly = task.archivedAt !== null || detail.item.projectArchived
  const setTaskStatus = useSetTaskStatus()
  const setStatus = (status: TaskStatus): void => {
    setTaskStatus(task.id, status, task.status)
  }
  const entriesLabel = targetText(locale, { kind: 'task', id: task.id }, task.title, detail.item.projectName)
  const newEntryKeys = formatShortcut(MAIN_SHORTCUTS.newEntry, platform)

  useEffect(() => {
    // 数据是异步读的：Modal 打开时只能把焦点放在「关闭」上，数据到了以后焦点还在那里时挪进标题（Sheet 打开时焦点本来就进标题）。
    const dialog = root.current?.closest('.db-sheet')
    const active = document.activeElement
    if (dialog === null || dialog === undefined) return
    if (active === null || active === document.body || active === dialog || (dialog.contains(active) && active instanceof HTMLElement && active.closest('.db-sheet-head') !== null)) {
      dialog.querySelector<HTMLElement>('[data-sheet-focus]')?.focus()
    }
    // 只在 Sheet 挂上时决定一次。
  }, [])

  return (
    <div ref={root} style={{ display: 'contents' }}>
      <header className="db-sheet-head db-drag" data-scrolled={scrolled ? '' : undefined}>
        <ProjectProp detail={detail} readOnly={readOnly} />
        <TaskActions detail={detail} readOnly={readOnly} onClose={onClose} />
      </header>
      <div
        className="db-sheet-body"
        data-sheet-scroll=""
        onScroll={(event) => {
          setScrolled(event.currentTarget.scrollTop > 0)
        }}
      >
        <ArchivedBar detail={detail} />
        <TaskTitle detail={detail} readOnly={readOnly} onSetStatus={setStatus} />
        {task.source === 'ai'
          ? (
            <div className="db-sheet-src">
              <span className="db-ai-src">
                <Sparkle />
                <span>{t('task.aiSource')}</span>
              </span>
              <span className="db-ai-src" style={{ color: 'var(--db-text-3)' }}>{` · ${t('sheet.confirmedAt', { at: dateTimeLabel(task.createdAt, tz, today) })}`}</span>
            </div>
          )
          : null}
        <TaskProps detail={detail} readOnly={readOnly} onSetStatus={setStatus} />
        <TaskDescription task={task} readOnly={readOnly} />
        <PlanSection detail={detail} readOnly={readOnly} />
        <FocusSection detail={detail} readOnly={readOnly} />
        <section className="db-tsec" aria-labelledby="db-task-entries">
          <div className="db-tsec-head">
            <h3 className="db-tsec-title" id="db-task-entries">{t('task.entries')}</h3>
            <span className="db-tsec-meta">{detail.entries.length === 0 ? '' : t('sheet.entries.meta', { count: detail.entries.length })}</span>
            {readOnly
              ? null
              : (
                <Tooltip text={t('task.addEntry')} keys={newEntryKeys}>
                  <Button
                    variant="quiet"
                    size="sm"
                    icon="plus"
                    label={t('task.addEntry')}
                    keys={platform === 'darwin' ? 'Shift+Meta+N' : 'Shift+Control+N'}
                    onClick={() => {
                      controller.openComposer({ target: { kind: 'task', id: task.id }, label: entriesLabel, allowChange: false })
                    }}
                  />
                </Tooltip>
              )}
          </div>
          <EntryList
            entries={detail.entries}
            showTarget={false}
            readOnly={readOnly}
            backLabel={task.title}
            emptyText={t('task.entriesHint', { shortcut: newEntryKeys })}
          />
        </section>
        <Related detail={detail} />
      </div>
    </div>
  )
}

type MenuState = { rect: { left: number; top: number; right: number; bottom: number } }

/** 头部右侧：计时状态和按钮、和教练聊、⋯ 菜单、关闭。 */
function TaskActions({ detail, readOnly, onClose }: { detail: TaskDetail; readOnly: boolean; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const platform = useMain(state => state.platform)
  const current = useMain(state => state.current)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const { task } = detail.item
  const mine = current !== null && current.session.taskId === task.id ? current.session : null
  const runningMine = mine !== null && mine.status === 'running' && !mine.reconcilePending
  const now = useNow(runningMine ? 1000 : null)
  const timerKeys = formatShortcut(MAIN_SHORTCUTS.toggleTimer, platform)
  const timerAria = platform === 'darwin' ? 'Shift+Meta+S' : 'Shift+Control+S'
  const firstBlock = [...detail.blocks].sort((a, b) => a.block.startAt - b.block.startAt)[0]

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
      // 先关掉 Sheet 再刷新：留在这里的话任务详情会重读，读到「不存在」。留在原来的页面（notes 第 12 节第 38 条）。
      onClose()
      controller.bump(['tasks', 'blocks', 'sessions', 'entries', 'projects', 'conversations', 'reviews', 'plans', 'proposals'])
      controller.toast(result.movedEntries === 0
        ? t('task.deleted')
        : t('task.deletedMoved', { count: result.movedEntries, target: entriesTargetText(t, result.entriesTo) }))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  const items: MenuEntry[] = [
    {
      key: 'calendar',
      label: t('task.plan.viewInCalendar'),
      icon: <Icon name="calendar" />,
      disabled: firstBlock === undefined,
      onSelect: () => {
        if (firstBlock !== undefined) controller.jump({ name: 'week', date: localDateOf(firstBlock.block.startAt, tz) }, task.title)
      },
    },
    {
      key: 'archive',
      label: task.archivedAt === null ? t('task.archive') : t('task.unarchive'),
      icon: <Icon name="archive" />,
      onSelect: () => {
        run(toggleArchive())
      },
    },
    { separator: true },
    {
      key: 'delete',
      label: t('task.delete'),
      icon: <Icon name="trash" />,
      danger: true,
      onSelect: () => {
        run(remove())
      },
    },
  ]

  return (
    <div className="db-sheet-actions">
      {mine === null
        ? (
          readOnly || task.status === 'done'
            ? null
            : (
              <Tooltip text={t('sheet.startFocus')} keys={timerKeys}>
                <Button
                  size="sm"
                  variant="primary"
                  icon="play"
                  label={t('sheet.startFocus')}
                  keys={timerAria}
                  onClick={() => {
                    run(controller.startSession(task.id))
                  }}
                />
              </Tooltip>
            )
        )
        : mine.reconcilePending
          ? (
            <>
              <span className="db-sheet-live" data-state="reconcile">
                {t('session.status.reconcile')}
                {' '}
                <small>{t('session.card.idleSince', { time: formatLocalTime(mine.lastActivityAt, tz) })}</small>
              </span>
              <Button
                size="sm"
                variant="primary"
                label={t('session.card.goReconcile')}
                onClick={() => {
                  run(controller.openReconcile())
                }}
              />
            </>
          )
          : (
            <>
              <span className="db-sheet-live" data-state={mine.status}>
                <span>{mine.status === 'paused' ? t('session.card.paused') : t('session.card.running')}</span>
                <span data-clock="">{clockText(sessionElapsed(mine, now))}</span>
              </span>
              <Tooltip text={mine.status === 'running' ? t('session.pause') : t('session.resume')} keys={timerKeys}>
                <Button
                  size="sm"
                  icon={mine.status === 'running' ? 'pause' : 'play'}
                  label={mine.status === 'running' ? t('session.pause') : t('session.resume')}
                  keys={timerAria}
                  onClick={() => {
                    run(controller.toggleTimer(task.id))
                  }}
                />
              </Tooltip>
              <Tooltip text={t('sheet.endTip')}>
                <Button
                  size="sm"
                  icon="stop"
                  label={t('session.end')}
                  onClick={() => {
                    run(controller.endSession(mine.id))
                  }}
                />
              </Tooltip>
            </>
          )}
      {readOnly ? null : <CoachButton scope={{ kind: 'task', taskId: task.id }} label={task.title} />}
      <Button
        ref={moreButton}
        iconOnly
        icon="more"
        label={t('task.more')}
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        onClick={(event) => {
          setMenu(value => (value === null ? { rect: event.currentTarget.getBoundingClientRect() } : null))
        }}
      />
      {menu === null
        ? null
        : (
          <ContextMenu
            anchor={{ rect: menu.rect }}
            label={t('task.more')}
            items={items}
            triggerRef={moreButton}
            onClose={() => {
              setMenu(null)
            }}
          />
        )}
      <Button iconOnly icon="close" label={t('common.close')} tip={`${t('common.close')} Esc`} keys="Escape" onClick={onClose} />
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

/** 已归档：正文顶部一条提示（任务自己归档的带「取消归档」，所在项目归档的只提示）。 */
function ArchivedBar({ detail }: { detail: TaskDetail }): ReactElement | null {
  const controller = useController()
  const t = useT()
  const { task } = detail.item
  if (task.archivedAt === null && !detail.item.projectArchived) return null
  return (
    <div className="db-archived-bar" role="note" style={{ margin: '4px 0 16px' }}>
      <Icon name="archive" />
      <span>{task.archivedAt !== null ? t('task.archivedNotice') : t('task.projectArchivedNotice')}</span>
      {task.archivedAt === null
        ? null
        : (
          <Button
            size="sm"
            label={t('task.unarchive')}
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
          />
        )}
    </div>
  )
}

/** 完成勾选框和标题。标题点一下就改：回车或失焦保存，Esc 放弃；标题为空时不保存，原地说明。 */
interface TaskTitleProps {
  detail: TaskDetail
  readOnly: boolean
  onSetStatus: (status: TaskStatus) => void
}

function TaskTitle({ detail, readOnly, onSetStatus }: TaskTitleProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const { task } = detail.item
  const done = task.status === 'done'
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
    <div className="db-sheet-title-row">
      <TaskCheck
        large
        status={task.status}
        readOnly={readOnly}
        onToggle={() => {
          onSetStatus(done ? 'todo' : 'done')
        }}
      />
      <div style={{ minWidth: 0, flex: 1 }}>
        <h2 id="db-task-title">
          {editing
            ? (
              <input
                className="db-input-bare db-sheet-title-input"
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
            )
            : readOnly
              ? <span className="db-sheet-title" tabIndex={-1} data-sheet-focus="">{task.title}</span>
              : (
                <button type="button" className="db-sheet-title" data-sheet-focus="" data-fk="sheetTitle" title={t('task.titleHint')} onClick={start}>
                  {task.title}
                </button>
              )}
        </h2>
        {error === null ? null : <p className="db-field-error" role="alert">{error}</p>}
      </div>
    </div>
  )
}

/** 说明：平时是一段文字，点一下才变成输入框。⌘↩ 或「保存」保存，Esc 或「取消」放弃这次修改。 */
function TaskDescription({ task, readOnly }: { task: Task; readOnly: boolean }): ReactElement | null {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(task.description)
  const [error, setError] = useState<string | null>(null)
  const display = useRef<HTMLDivElement>(null)
  const wasEditing = useRef(false)

  useEffect(() => {
    // 编辑框收起后焦点回到这段文字（键盘用户不用从头找起）。
    if (wasEditing.current && !editing) display.current?.focus()
    wasEditing.current = editing
  }, [editing])

  const start = (): void => {
    if (readOnly) return
    setValue(task.description)
    setError(null)
    setEditing(true)
  }

  const cancel = (): void => {
    setEditing(false)
    setError(null)
  }

  const save = async (): Promise<void> => {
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
              cancel()
            }
          }}
        />
        {error === null ? null : <p className="db-field-error" role="alert">{error}</p>}
        <div className="db-desc-edit-foot">
          <span className="db-field-hint">{t('sheet.saveHint', { save: formatShortcut('CommandOrControl+Enter', platform) })}</span>
          <Button size="sm" label={t('common.cancel')} onClick={cancel} />
          <Button
            size="sm"
            variant="primary"
            label={t('common.save')}
            onClick={() => {
              run(save())
            }}
          />
        </div>
      </div>
    )
  }
  if (readOnly) return task.description === '' ? null : <div className="db-desc">{task.description}</div>
  return (
    <div
      ref={display}
      className="db-desc"
      role="button"
      tabIndex={0}
      aria-label={task.description === '' ? t('task.descriptionPlaceholder') : t('task.propLabel', { name: t('task.description'), value: task.description })}
      {...(task.description === '' ? { 'data-empty': '' } : {})}
      onClick={start}
      onKeyDown={(event) => {
        if (isComposingKey(event.nativeEvent) || (event.key !== 'Enter' && event.key !== ' ')) return
        event.preventDefault()
        start()
      }}
    >
      {task.description === '' ? t('task.descriptionPlaceholder') : task.description}
    </div>
  )
}

/** 相关：引用这个任务的复盘、和教练聊过的对话；点了跳过去，压进返回历史。都没有时一行说明。 */
function Related({ detail }: { detail: TaskDetail }): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const label = detail.item.task.title
  const { conversations, reviews } = detail
  const columns = { gridTemplateColumns: '14px minmax(0, 1fr) auto' }
  return (
    <section className="db-tsec" aria-labelledby="db-task-related">
      <div className="db-tsec-head"><h3 className="db-tsec-title" id="db-task-related">{t('sheet.related')}</h3></div>
      {reviews.map(review => (
        <button
          key={review.id}
          type="button"
          className="db-trow"
          style={columns}
          onClick={() => {
            controller.jump({ name: 'review', id: review.id }, label)
          }}
        >
          <Icon name="external" className="db-icon-12" />
          <span>{`${t('sheet.related.review')} · ${review.scopeLabel} · ${dateTimeLabel(review.generatedAt, tz, today)}`}</span>
          <Icon name="chevron-right" className="db-icon-12 db-chev" />
        </button>
      ))}
      {conversations.map(conversation => (
        // 对话行：开始时间、「对话 · 范围」（点开对话记录页，压进返回历史）、状态标记、「在 dsh 里打开」（ai/ConversationRow）。
        <div key={conversation.id} className="db-trow" style={{ display: 'flex', alignItems: 'center', gap: 8, height: 'auto', minHeight: 32 }}>
          <Icon name="external" className="db-icon-12" />
          <ConversationRow conversation={conversation} backLabel={label} />
        </div>
      ))}
      {conversations.length === 0 && reviews.length === 0 ? <div className="db-related-empty">{t('sheet.related.empty')}</div> : null}
    </section>
  )
}
