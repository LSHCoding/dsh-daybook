// 任务详情（需求 T-03、R-01、R-03、T-06、5.5；V0.1.2 spec 5.5）：两种形态，内容是同一份（TaskDetailContent）。
// Sheet 叠在当前页上，日历、搜索、今天 / 接下来 7 天 / 无项目、AI 来源、小窗「查看」和紧凑档的项目页都打开它，关掉回到原处；
// 宽窗口的项目页点任务行时改在页内右侧的详情栏里打开（V0.1.5，TaskPane，栏由 project/DetailPane.tsx 画）。
// Sheet 的头（项目按钮 + 计时 / 教练 / ⋯ / 关闭）和正文（标题行、属性、说明、计划、实际专注、记录、相关）由这里自己画，Modal 只给外框（hideHeader）。
// 已归档（任务或所在项目）时只读：不渲染编辑控件，属性是纯文字，勾选框是图形，计划、专注、记录的历史照常显示。

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { formatLocalTime, localDateOf } from '../../../../shared/time.ts'
import type { Task, TaskDetail, TaskRemoveInfo, TaskStatus } from '../../../../shared/types.ts'
import { errorInfoOf, isErrorCode, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { clockText, colorClass, dateTimeLabel, targetText } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { sessionElapsed } from '../../session-time.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../../shortcuts.ts'
import { Sparkle } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { ContextMenu, type MenuEntry } from '../../ui/ContextMenu.tsx'
import { Icon } from '../../ui/icons.tsx'
import { MarkdownEditor } from '../../ui/MarkdownEditor.tsx'
import { MarkdownView } from '../../ui/MarkdownView.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { TaskCheck } from '../../ui/TaskCheck.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { ConversationRow } from '../ai/ConversationRow.tsx'
import { CoachButton } from '../ai/SendTarget.tsx'
import { EntryList } from '../EntryList.tsx'
import { SaveStatus, useAutosave } from '../autosave.tsx'
import { useController, useMain, useNow, useQuery, useToday, type Query } from '../hooks.ts'
import { NoteSheet } from '../project/NoteDetail.tsx'
import { useCompact } from '../project/use-compact.ts'
import { entriesTargetText, taskDeleteContent } from '../task/delete-confirm.ts'
import { FocusSection } from '../task/FocusSessions.tsx'
import { PlanSection } from '../task/PlanSlots.tsx'
import { ProjectProp, TaskProps } from '../task/TaskProps.tsx'
import { useSetTaskStatus } from '../task/use-task-status.ts'

export function TaskDetailsHost(): ReactElement | null {
  const id = useMain(state => state.taskDialog?.id ?? null)
  // 紧凑档的项目页没有详情栏：笔记用和任务同样外框的 Sheet 打开（宽窗口时由项目页画在详情栏里）。
  // Sheet 要和任务 Sheet 一样叠在整个窗口上（Modal 把同层的侧栏、内容区设 inert），所以画在这里，不画在项目页里面。
  const note = useMain(state => (state.page.name === 'project' && state.projectPane?.kind === 'note' ? state.projectPane : null))
  const compact = useCompact()
  return (
    <>
      {note !== null && compact ? <NoteSheet key={note.id} pane={note} /> : null}
      {id === null ? null : <TaskDialog key={id} id={id} />}
    </>
  )
}

/** 读任务详情，并把任务名登记成当前上下文的显示名（⌘⇧N 的「保存到」）。 */
function useTaskDetail(id: string): Query<TaskDetail> {
  const controller = useController()
  const locale = useLocale()
  const detail = useQuery('tasks.detail', { id }, ['tasks', 'projects', 'blocks', 'sessions', 'entries', 'conversations', 'reviews'])
  const data = detail.data
  useEffect(() => {
    if (data === null) return
    const label = targetText(locale, { kind: 'task', id }, data.item.task.title, data.item.projectName)
    controller.setContextLabel({ kind: 'task', id }, label)
  }, [controller, data, id, locale])
  return detail
}

function TaskDialog({ id }: { id: string }): ReactElement {
  const controller = useController()
  const t = useT()
  const detail = useTaskDetail(id)
  const data = detail.data
  const close = (): void => {
    controller.closeTaskDetails(id)
  }
  return (
    <Modal
      title={t('task.details')}
      hideHeader
      className={`db-task-dialog${data === null ? '' : ` ${colorClass(data.item.projectColor)}`}`}
      onClose={close}
    >
      <TaskDetailContent detail={detail} pane={false} onClose={close} />
    </Modal>
  )
}

/**
 * 项目页详情栏里的任务（V0.1.5）：内容和 Sheet 一样，只是不盖在页面上。任务被删掉（别处删的）时读到「不存在」，栏自动关上；
 * 归档后照常显示，顶部是归档提示、内容只读。
 */
export function TaskPane({ id, onClose }: { id: string; onClose: () => void }): ReactElement {
  const detail = useTaskDetail(id)
  const data = detail.data
  const gone = detail.error?.code === 'daybook/not-found'
  const close = useRef(onClose)
  useLayoutEffect(() => {
    close.current = onClose
  })
  useEffect(() => {
    if (gone) close.current()
  }, [gone])
  return (
    <div className={`db-pane-content${data === null ? '' : ` ${colorClass(data.item.projectColor)}`}`}>
      <TaskDetailContent detail={detail} pane onClose={onClose} />
    </div>
  )
}

/** 详情的头和正文：Sheet 和详情栏共用。数据还没到或读失败时只有关闭按钮和一行说明。 */
function TaskDetailContent({ detail, pane, onClose }: { detail: Query<TaskDetail>; pane: boolean; onClose: () => void }): ReactElement {
  const t = useT()
  const locale = useLocale()
  if (detail.data !== null) return <TaskSheet detail={detail.data} pane={pane} onClose={onClose} />
  return (
    <>
      <header className="db-sheet-head db-drag">
        <div className="db-sheet-actions">
          <Button iconOnly icon="close" label={t('common.close')} tip={`${t('common.close')} Esc`} onClick={onClose} />
        </div>
      </header>
      <div className="db-sheet-body">
        {detail.error === null
          ? <p className="db-field-hint">{t('common.loading')}</p>
          : <p className="db-field-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, detail.error) })}</p>}
      </div>
    </>
  )
}

function TaskSheet({ detail, pane, onClose }: { detail: TaskDetail; pane: boolean; onClose: () => void }): ReactElement {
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
        <TaskDescription task={task} readOnly={readOnly} large={pane} />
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
      ...taskDeleteContent(t, locale, task.title, info),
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
      {/* 计时和「和教练聊」在前一组，窄栏里收成图标；「⋯」「×」在后一组，永远不收缩、不被挤出栏外（V0.1.5 审查） */}
      <div className="db-sheet-actions-start">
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
                    className="db-btn-collapse"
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
                    className="db-btn-collapse"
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
                    className="db-btn-collapse"
                    label={t('session.end')}
                    onClick={() => {
                      run(controller.endSession(mine.id))
                    }}
                  />
                </Tooltip>
              </>
            )}
        {readOnly ? null : <CoachButton scope={{ kind: 'task', taskId: task.id }} label={task.title} small collapse />}
      </div>
      <div className="db-sheet-actions-end">
        <Button
          ref={moreButton}
          iconOnly
          icon="more"
          label={t('task.more')}
          aria-haspopup="menu"
          aria-expanded={menu !== null}
          onClick={(event) => {
            // 矩形要在事件处理里先取：组件有待处理的更新时（useNow 挂载后、计时中每秒），React 会把更新函数推迟到渲染期再执行，
            // 那时 event.currentTarget 已经被置为 null，在更新函数里读它会抛错，整个详情栏或 Sheet 跟着卸载。
            const rect = event.currentTarget.getBoundingClientRect()
            setMenu(value => (value === null ? { rect } : null))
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
    </div>
  )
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
  const wasEditing = useRef(false)

  useEffect(() => {
    // 保存或放弃后焦点还给标题按钮（spec 4.17）；输入框卸下时焦点会掉到 Sheet 容器上。
    if (wasEditing.current && !editing) document.querySelector<HTMLElement>('[data-fk="sheetTitle"]')?.focus()
    wasEditing.current = editing
  }, [editing])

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
  // 改着标题就退出、重启：主进程收尾时 MainController 调登记的补存，没按回车的标题照样存上（审查 #8）。
  const latestSave = useRef(save)
  useLayoutEffect(() => {
    latestSave.current = save
  })
  useEffect(() => {
    if (!editing) return
    return controller.registerFlush(async () => {
      await latestSave.current()
    })
  }, [editing])

  // 改着标题就靠快捷键换页（⌘1、⌘2、Host 的 ui.navigate）把详情栏卸掉：React 在 commit 期间不分发被移除元素的 blur，
  // 没按回车的新标题会悄悄丢掉。卸载时补存一次（和 NoteTitle 一样）；settled 挡住回车、失焦已经存过的情况。
  const pending = useRef({ value, editing, task })
  useLayoutEffect(() => {
    pending.current = { value, editing, task }
  })
  useEffect(() => () => {
    const { value: current, editing: was, task: target } = pending.current
    const title = current.trim()
    if (!was || settled.current || title === '' || title === target.title) return
    controller.api.call('tasks.update', { id: target.id, title }).then(
      () => {
        controller.bump(['tasks'])
      },
      (failure: unknown) => {
        // 任务已被删掉（用户确认删除的）就不提示了。
        if (!isErrorCode(failure, 'daybook/not-found')) controller.toastError(failure)
      },
    )
    // 只在卸载时：读的都是 ref，controller 不会变。
  }, [])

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

/**
 * 说明（V0.1.5）：始终可编辑的 Markdown 编辑框，自动保存（停止输入 800ms、失焦、切换或关闭时补存，见 autosave.tsx）。
 * 只读（任务或项目已归档）时按格式显示原文，没有说明就不占地方。详情栏里说明占大部分高度（large），计划、专注等在下面滚动。
 */
function TaskDescription({ task, readOnly, large }: { task: Task; readOnly: boolean; large: boolean }): ReactElement | null {
  if (readOnly) return task.description === '' ? null : <MarkdownView className="db-task-desc" text={task.description} />
  return <TaskDescriptionEditor key={task.id} task={task} large={large} />
}

function TaskDescriptionEditor({ task, large }: { task: Task; large: boolean }): ReactElement {
  const controller = useController()
  const t = useT()
  const platform = useMain(state => state.platform)
  const { id } = task
  const autosave = useAutosave(`task:${id}:description`, task.description, async (description) => {
    await controller.api.call('tasks.update', { id, description })
    controller.bump(['tasks'])
  })
  return (
    <div className="db-task-desc" data-large={large ? '' : undefined} {...autosave.compositionProps}>
      <MarkdownEditor
        className="db-task-desc-editor"
        ariaLabel={t('task.description')}
        placeholder={t('task.descriptionPlaceholder')}
        value={autosave.text}
        platform={platform}
        {...(large ? {} : { minLines: 3 })}
        onChange={autosave.change}
        onBlur={autosave.flush}
      />
      <SaveStatus status={autosave.status} onRetry={autosave.flush} />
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
