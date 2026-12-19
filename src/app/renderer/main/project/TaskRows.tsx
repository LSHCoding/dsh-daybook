// 任务列表的行与组（V0.1.2 spec 5.4）：项目页、今天、接下来 7 天、无项目共用。
// 行是容器，勾选框、标题按钮、行尾工具是兄弟元素；整个列表是一个 roving 停点（↑↓ Home End 移动，空格勾选，回车打开，⇧F10 开菜单）。
// 行尾工具（▶ ⋯）浮在行尾，悬停、聚焦或菜单开着时出现，盖住元信息，页面只有一条右边线。

import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactElement, type ReactNode } from 'react'
import type { Task, TaskListItem, TaskRemoveInfo } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { weekdayName } from '../../../../shared/i18n/common.ts'
import type { Locale } from '../../../../shared/i18n/index.ts'
import { weekdayOf } from '../../../../shared/time.ts'
import { colorClass, shortDate } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Chooser, type ChooserOption } from '../../ui/Chooser.tsx'
import { ContextMenu, type MenuAnchor, type MenuEntry } from '../../ui/ContextMenu.tsx'
import { DatePopover } from '../../ui/DatePopover.tsx'
import { Glyph } from '../../ui/Glyph.tsx'
import { Icon } from '../../ui/icons.tsx'
import { AiSource } from '../../ui/AiSource.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { TaskCheck } from '../../ui/TaskCheck.tsx'
import { endWithinDay, nextWholeHour } from '../block-form-model.ts'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'
import { taskDeleteContent, entriesTargetText } from '../task/delete-confirm.ts'
import { useSetTaskStatus } from '../task/use-task-status.ts'

const ROVING = '[data-roving="tasks"]'

/**
 * 列表正文（居中的栏）：整页的任务行只有一个 Tab 停点。停点是上次聚焦过的行，没有就是第一行；
 * 重画后没有停点时（行被删了）退回第一行。停点用 DOM 属性记：行的 tabIndex 在 React 里恒为 -1，不会被重渲染覆盖回去。
 */
export function TaskListBody({ children }: { children: ReactNode }): ReactElement {
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    ensureRovingStop(root.current)
  })
  return (
    <div
      className="db-list-page db-col"
      ref={root}
      onFocus={(event) => {
        const target = event.target
        if (!(target instanceof HTMLElement) || !target.matches(ROVING)) return
        root.current?.querySelectorAll<HTMLElement>(ROVING).forEach((row) => {
          row.tabIndex = -1
        })
        target.tabIndex = 0
      }}
    >
      {children}
    </div>
  )
}

/** 列表里没有停点时让第一行当停点。笔记组（NoteRows.tsx）的数据晚到、只重画它自己时也要调一次，不然只有笔记的项目 Tab 进不去。 */
export function ensureRovingStop(root: Element | null): void {
  const rows = [...(root?.querySelectorAll<HTMLElement>(ROVING) ?? [])]
  const [first] = rows
  if (first !== undefined && !rows.some(row => row.tabIndex === 0)) first.tabIndex = 0
}

/** ↑↓ Home End 在整页的行之间移动（任务行和笔记行是同一组）；处理了返回 true。 */
export function moveRoving(event: KeyboardEvent<HTMLElement>): boolean {
  const target = event.currentTarget
  const rows = [...(target.closest('.db-list-page')?.querySelectorAll<HTMLElement>(ROVING) ?? [])]
  const index = rows.indexOf(target)
  const to = event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowUp' ? index - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : null
  if (to === null) return false
  event.preventDefault()
  rows[Math.max(0, Math.min(rows.length - 1, to))]?.focus()
  return true
}

/** 截止日期的短写法：今天截止、已过期 N 天、截止 12-10；已完成的只写日期。有截止时间时写在后面（「明天 14:30」），已过期的不带。 */
function dueShort(t: Translate, locale: Locale, item: TaskListItem, done: boolean): { text: string; tone?: 'today' | 'overdue' } | null {
  const { dueDate, dueTime } = item.task
  if (dueDate === null) return null
  const at = (text: string): string => (dueTime === null ? text : `${text} ${dueTime}`)
  if (done) return { text: at(shortDate(dueDate)) }
  const days = item.daysUntilDue
  if (days !== null && days < 0) return { text: t('due.overdueDays', { days: -days }), tone: 'overdue' }
  if (days === 0) return { text: at(t('day.today')), tone: 'today' }
  if (days === 1) return { text: at(t('day.tomorrow')) }
  // 原型：5 天内写星期，更远的写日期。
  if (days !== null && days <= 5) return { text: at(weekdayName(locale, weekdayOf(dueDate))) }
  return { text: at(shortDate(dueDate)) }
}

/** 行菜单的「删除任务…」：和任务详情同一套说明（有未结束的会话时不能删，先说明原因）。 */
function useRemoveTask(): (task: Task) => Promise<void> {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  return async (task) => {
    let info: TaskRemoveInfo
    try {
      info = await controller.api.call('tasks.removeInfo', { id: task.id })
    } catch (error: unknown) {
      controller.toastError(error)
      return
    }
    if (info.openSession !== null) {
      const message = info.openSession === 'reconcile' ? 'task.delete.blockedPending' : info.openSession === 'paused' ? 'task.delete.blockedPaused' : 'task.delete.blockedRunning'
      await controller.confirm({
        title: t('task.delete.blockedTitle'),
        message: t(message, { task: task.title }),
        buttons: [{ id: 'ok', label: t('common.close'), tone: 'primary' }],
        defaultButton: 'ok',
        cancelButton: 'ok',
      })
      return
    }
    const choice = await controller.confirm({
      title: t('task.delete.title'),
      ...taskDeleteContent(t, locale, task.title, info),
      buttons: [
        { id: 'cancel', label: t('common.cancel') },
        { id: 'delete', label: t('task.delete.confirm'), tone: 'danger' },
      ],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'delete') return
    try {
      const result = await controller.api.call('tasks.remove', { id: task.id })
      controller.bump(['tasks', 'blocks', 'sessions', 'entries', 'projects', 'conversations', 'reviews', 'plans', 'proposals'])
      controller.toast(result.movedEntries === 0
        ? t('task.deleted')
        : t('task.deletedMoved', { count: result.movedEntries, target: entriesTargetText(t, result.entriesTo) }))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }
}

/** 「移到项目…」浮层：已有会话或记录的任务锁定，只写原因。 */
function MoveChooser({ task, onDone }: { task: Task; onDone: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const detail = useQuery('tasks.detail', { id: task.id }, ['tasks', 'sessions', 'entries'])
  const projects = useQuery('projects.list', {}, ['projects'])
  if (detail.data !== null && !detail.data.canMove) return <p className="db-popover-text" data-autofocus tabIndex={-1}>{t('task.moveLocked')}</p>
  const options: Array<ChooserOption<string | null>> = [
    { value: null, label: t('common.noProject'), icon: 'folder' },
    ...(projects.data ?? []).filter(project => project.archivedAt === null || project.id === task.projectId)
      .map(project => ({ value: project.id, label: project.name, dotClass: colorClass(project.color) })),
  ]
  return (
    <Chooser
      label={t('list.move.title')}
      placeholder={t('task.project.search')}
      options={options}
      current={task.projectId}
      empty={t('task.project.empty')}
      error={projects.error === null ? null : describeError(locale, projects.error)}
      onChoose={(option) => {
        onDone()
        if (option.value === task.projectId) return
        run((async () => {
          try {
            await controller.api.call('tasks.move', { id: task.id, projectId: option.value })
            controller.bump(['tasks', 'projects'])
            controller.toast(t('task.moved', { project: option.label }))
          } catch (failure: unknown) {
            controller.toastError(failure)
          }
        })())
      }}
    />
  )
}

interface TaskRowProps {
  item: TaskListItem
  showProject: boolean
  /** 打开详情：不给时打开 Sheet；宽窗口的项目页给它，改在详情栏里打开（V0.1.5）。 */
  onOpen?: (item: TaskListItem) => void
  /** 详情栏里开着的就是这一行：高亮。 */
  selected?: boolean
}

export function TaskRow({ item, showProject, onOpen, selected = false }: TaskRowProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  const tz = useMain(state => state.tz)
  const current = useMain(state => state.current)
  const setStatus = useSetTaskStatus()
  const removeTask = useRemoveTask()
  const more = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  const [pop, setPop] = useState<'due' | 'move' | null>(null)
  const { task } = item
  const done = task.status === 'done'
  const archivedTask = task.archivedAt !== null
  const readOnly = archivedTask || item.projectArchived
  const mine = current !== null && current.session.taskId === task.id ? current.session : null
  const due = dueShort(t, locale, item, done)
  const plans = item.plannedCount
  const acts = item.actualCount
  const open = menu !== null || pop !== null
  const liveText = mine === null
    ? null
    : mine.reconcilePending ? t('nav.live.reconcile') : mine.status === 'paused' ? t('nav.live.paused') : t('nav.live.running')

  const rectMenu = (): MenuAnchor => ({ rect: (more.current ?? document.body).getBoundingClientRect() })
  const openDetails = (): void => {
    if (onOpen === undefined) controller.openTaskDetails(task.id, task.title)
    else onOpen(item)
  }
  const changeDue = async (date: string | null): Promise<void> => {
    try {
      await controller.api.call('tasks.update', { id: task.id, dueDate: date })
      controller.bump(['tasks'])
      controller.toast(t('list.due.set'))
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }
  const toggleArchive = async (): Promise<void> => {
    try {
      await controller.api.call(archivedTask ? 'tasks.unarchive' : 'tasks.archive', { id: task.id })
      controller.bump(['tasks'])
      controller.toast(archivedTask ? t('common.unarchived') : t('task.archived'))
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }
  const schedule = (): void => {
    const start = nextWholeHour(controller.now(), tz)
    controller.openBlockForm({
      kind: 'task', taskId: task.id, title: '', date: start.date, startMin: start.startMin,
      endMin: endWithinDay(start.date, start.startMin, 60, tz), note: '',
    }, null, task.title)
  }

  const items: MenuEntry[] = [
    { key: 'open', label: t('list.menu.open'), icon: <Icon name="external" />, hint: '↩', onSelect: openDetails },
    ...(readOnly || done || mine !== null
      ? []
      : [{ key: 'start', label: t('list.startFocus'), icon: <Icon name="play" />, onSelect: () => { run(controller.startSession(task.id)) } }]),
    ...(readOnly ? [] : [
      { key: 'schedule', label: t('list.menu.schedule'), icon: <Icon name="calendar" />, onSelect: schedule },
      { key: 'due', label: t('list.menu.due'), icon: <Icon name="flag" />, onSelect: () => { setPop('due') } },
      { key: 'move', label: t('list.menu.move'), icon: <Icon name="folder" />, onSelect: () => { setPop('move') } },
    ]),
    { separator: true },
    ...(item.projectArchived
      ? []
      : [{
        key: 'archive',
        label: archivedTask ? t('list.menu.unarchive') : t('list.menu.archive'),
        icon: <Icon name="archive" />,
        onSelect: () => { run(toggleArchive()) },
      }]),
    { key: 'delete', label: t('task.delete'), icon: <Icon name="trash" />, danger: true, onSelect: () => { run(removeTask(task)) } },
  ]

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    const target = event.currentTarget
    if (moveRoving(event)) return
    if (event.key === ' ') {
      // 空格勾选；按钮的空格激活在 keyup，keydown、keyup 都拦下，不然会同时打开详情。
      event.preventDefault()
      if (!readOnly) setStatus(task.id, done ? 'todo' : 'done', task.status)
    } else if ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') {
      event.preventDefault()
      setMenu({ rect: (target.closest('.db-task-row') ?? target).getBoundingClientRect() })
    }
  }

  const moreButton = (
    <Button
      ref={more}
      iconOnly
      icon="more"
      label={t('task.more')}
      tabIndex={-1}
      aria-haspopup="menu"
      aria-expanded={menu !== null}
      onClick={() => {
        setMenu(value => (value === null ? rectMenu() : null))
      }}
    />
  )

  return (
    <div
      role="listitem"
      className={`db-task-row ${colorClass(item.projectColor)}`}
      data-task-row={task.id}
      data-status={task.status}
      data-menu-open={open ? '' : undefined}
      data-selected={selected ? '' : undefined}
      onContextMenu={(event: MouseEvent) => {
        event.preventDefault()
        setMenu({ x: event.clientX, y: event.clientY })
      }}
    >
      <TaskCheck
        status={task.status}
        title={task.title}
        readOnly={readOnly}
        tabIndex={-1}
        onToggle={() => {
          setStatus(task.id, done ? 'todo' : 'done', task.status)
        }}
      />
      <button
        type="button"
        className="db-task-row-title db-focus-inset"
        data-roving="tasks"
        data-fk={`row:${task.id}`}
        tabIndex={-1}
        title={task.title}
        aria-haspopup={onOpen === undefined ? 'dialog' : undefined}
        aria-current={selected ? 'true' : undefined}
        aria-keyshortcuts="Space Enter Shift+F10"
        onClick={openDetails}
        onKeyDown={onKeyDown}
        onKeyUp={(event) => {
          if (event.key === ' ') event.preventDefault()
        }}
      >
        {task.title}
      </button>
      <span className="db-task-row-meta">
        {task.source === 'ai' ? <AiSource compact label={t('task.aiSource')} /> : null}
        {liveText === null
          ? null
          : <span className="db-task-row-live" style={mine?.reconcilePending === true ? { color: 'var(--db-orange)' } : undefined}>{liveText}</span>}
        {showProject
          ? (
            <span className={`db-task-row-project ${colorClass(item.projectColor)}`}>
              <span className="db-dot" aria-hidden="true" />
              <span>{item.projectName ?? t('common.noProject')}</span>
            </span>
          )
          : null}
        {plans > 0 || acts > 0
          ? (
            <span
              className="db-counts"
              title={[t('task.comparePlanned', { count: plans }), t('task.compareActual', { count: acts })].join(' · ')}
              aria-label={[plans > 0 ? t('task.comparePlanned', { count: plans }) : null, acts > 0 ? t('task.compareActual', { count: acts }) : null].filter(Boolean).join(t('common.listSeparator'))}
            >
              {plans > 0 ? <span><Glyph kind="plan" />{plans}</span> : null}
              {acts > 0 ? <span><Glyph kind="actual" />{acts}</span> : null}
            </span>
          )
          : null}
        {due === null ? null : <span className="db-due-text" data-today={due.tone === 'today' ? '' : undefined} data-overdue={due.tone === 'overdue' ? '' : undefined}>{due.text}</span>}
      </span>
      <span className="db-task-row-tools">
        {done || readOnly || mine !== null
          ? null
          : (
            <Button
              iconOnly
              icon="play"
              label={t('list.startFocus')}
              tabIndex={-1}
              onClick={() => {
                run(controller.startSession(task.id))
              }}
            />
          )}
        <DatePopover
          open={pop === 'due'}
          onClose={() => {
            setPop(null)
          }}
          label={t('list.due.label')}
          value={task.dueDate}
          today={today}
          alignEnd
          clearLabel={t('list.due.clear')}
          onChange={(date) => {
            run(changeDue(date))
          }}
          trigger={(
            <Popover
              open={pop === 'move'}
              onClose={() => {
                setPop(null)
              }}
              label={t('list.move.title')}
              alignEnd
              trigger={moreButton}
            >
              <MoveChooser
                task={task}
                onDone={() => {
                  setPop(null)
                }}
              />
            </Popover>
          )}
        />
      </span>
      {menu === null
        ? null
        : (
          <ContextMenu
            anchor={menu}
            items={items}
            label={t('list.menu.label')}
            triggerRef={more}
            onClose={() => {
              setMenu(null)
            }}
          />
        )}
    </div>
  )
}

/** 一组任务（标题 h2 + 计数是兄弟元素），末尾可以带「添加任务」行。onOpen、selectedId 见 TaskRow。 */
export function TaskGroup({ title, items, showProject = false, footer, onOpen, selectedId = null }: {
  title: string
  items: readonly TaskListItem[]
  showProject?: boolean
  footer?: ReactNode
  onOpen?: (item: TaskListItem) => void
  selectedId?: string | null
}): ReactElement {
  return (
    <section className="db-task-group" aria-label={title}>
      <div className="db-task-group-head">
        <h2 className="db-task-group-title">{title}</h2>
        <span className="db-count">{items.length}</span>
      </div>
      <div role="list" aria-label={title}>
        {items.map(item => (
          <TaskRow
            key={item.task.id}
            item={item}
            showProject={showProject}
            selected={item.task.id === selectedId}
            {...(onOpen === undefined ? {} : { onOpen })}
          />
        ))}
      </div>
      {footer}
    </section>
  )
}

/** 「＋ 添加任务」：点开是空心勾选框加无框输入框，回车新建并留在输入框，Esc 退出。 */
export function AddTaskRow({ label, projectId, dueDate, initiallyOpen = false }: {
  label: string
  projectId: string | null
  dueDate?: string
  /** 空项目里点了「添加任务」：直接是输入状态。 */
  initiallyOpen?: boolean
}): ReactElement {
  const controller = useController()
  const t = useT()
  const [adding, setAdding] = useState(initiallyOpen)
  const [title, setTitle] = useState('')
  const button = useRef<HTMLButtonElement>(null)
  const wasAdding = useRef(initiallyOpen)

  useEffect(() => {
    // 退出输入后焦点还给「添加任务」按钮（spec 4.17 行内编辑）。
    if (wasAdding.current && !adding) button.current?.focus()
    wasAdding.current = adding
  }, [adding])

  const create = async (): Promise<void> => {
    const trimmed = title.trim()
    if (trimmed === '') return
    try {
      await controller.api.call('tasks.create', { title: trimmed, projectId, ...(dueDate === undefined ? {} : { dueDate }) })
      controller.bump(['tasks', 'projects'])
      setTitle('')
    } catch (failure: unknown) {
      controller.toastError(errorInfoOf(failure))
    }
  }

  if (!adding) {
    return (
      <button
        ref={button}
        type="button"
        className="db-task-add"
        data-fk="addTask"
        onClick={() => {
          setAdding(true)
        }}
      >
        <Icon name="plus" />
        <span>{label}</span>
      </button>
    )
  }
  return (
    <div className="db-task-add-input">
      <span className="db-check" style={{ pointerEvents: 'none' }} />
      <input
        className="db-input-bare"
        placeholder={label}
        aria-label={t('list.newTitle')}
        value={title}
        autoFocus
        onChange={(event) => {
          setTitle(event.target.value)
        }}
        onKeyDown={(event) => {
          if (isComposingKey(event.nativeEvent)) return
          if (event.key === 'Enter') {
            event.preventDefault()
            run(create())
          } else if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            setTitle('')
            setAdding(false)
          }
        }}
        onBlur={() => {
          if (title.trim() === '') setAdding(false)
        }}
      />
    </div>
  )
}

/** 折叠行「› 已完成 N」「› 已归档 N」：点开在原地展开同样的行。 */
export function CollapsedRows({ label, items, showProject = false, onOpen, selectedId = null }: {
  label: string
  items: readonly TaskListItem[]
  showProject?: boolean
  onOpen?: (item: TaskListItem) => void
  selectedId?: string | null
}): ReactElement | null {
  const [open, setOpen] = useState(false)
  if (items.length === 0) return null
  return (
    <>
      <button
        type="button"
        className="db-collapsed-toggle"
        aria-expanded={open}
        onClick={() => {
          setOpen(value => !value)
        }}
      >
        <Icon name="chevron-right" className="db-icon-12" />
        {label}
      </button>
      {open
        ? (
          <div className="db-collapsed-group" role="list" aria-label={label}>
            {items.map(item => (
              <TaskRow
                key={item.task.id}
                item={item}
                showProject={showProject}
                selected={item.task.id === selectedId}
                {...(onOpen === undefined ? {} : { onOpen })}
              />
            ))}
          </div>
        )
        : null}
    </>
  )
}
