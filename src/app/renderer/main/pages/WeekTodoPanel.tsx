// 周视图的待办栏（V0.1.2 spec 5.1「待办栏」「待办栏的行」）：宽 --db-sidebar-width，宽窗口默认显示（开合跨重启记住，见 controller 的 TODO_OPEN_KEY），页头「待办 N」或 ⇧⌘T 开关；
// 紧凑档是盖在网格上的抽屉（Esc、点外面关闭，打开时焦点进去）。一行一个 role=option，整组一个 Tab 停点（roving）：
// ↑↓ Home End 移动，点一下或空格切换「选中用于安排」（再按取消），回车打开任务；行尾「打开」给鼠标用（tabindex=-1，键盘走回车）。
// 右键、⇧F10、菜单键开任务菜单，动作和任务列表行（TaskRows）是同一套；菜单和浮层画在 listbox 外面，里面的按键和点击不会冒泡到行上。
// 选中后点时间格的空白处、拖选一段或按 ⌘N，快速新建里预先选好这个任务；行也可以拖进时间格。
// 栏底一行说明按状态变；第一次打开时一枚一次性气泡（Coachmark），关掉后记在本机，不再出现。

import { Fragment, useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import type { Id, LocalDate, TaskListItem } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import { colorClass } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../../shortcuts.ts'
import { Button } from '../../ui/Button.tsx'
import { Coachmark } from '../../ui/Coachmark.tsx'
import { ContextMenu, type MenuAnchor, type MenuEntry } from '../../ui/ContextMenu.tsx'
import { DatePopover } from '../../ui/DatePopover.tsx'
import { EmptyState } from '../../ui/EmptyState.tsx'
import { Icon } from '../../ui/icons.tsx'
import { AnchoredPopover } from '../../ui/Popover.tsx'
import { useController, useMain } from '../hooks.ts'
import { MoveChooser } from '../project/TaskRows.tsx'
import { deleteTaskFlow, scheduleTask, setTaskArchived, setTaskDue } from '../task/task-actions.ts'
import { useSetTaskStatus } from '../task/use-task-status.ts'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import { dueShort } from './due-short.ts'

const KEY_TOKEN = '\u0001'

/** 把模板里的 {key} 换成 <kbd>：模板先用占位符渲染成字符串，再按占位符拆开。 */
function withKeycap(text: string, keycap: string): ReactElement {
  const parts = text.split(KEY_TOKEN)
  return (
    <>
      {parts.map((part, index) => {
        if (index === 0) return <Fragment key={index}>{part}</Fragment>
        // 键帽后面紧跟的标点和键帽放进同一个不换行的 span：否则中文句末的「。」会单独掉到下一行。
        const punct = /^[\p{P}]+/u.exec(part)?.[0] ?? ''
        return (
          <Fragment key={index}>
            <span className="db-nobr"><kbd className="db-kbd">{keycap}</kbd>{punct}</span>
            {part.slice(punct.length)}
          </Fragment>
        )
      })}
    </>
  )
}

export interface WeekTodoPanelProps {
  items: readonly TaskListItem[]
  loaded: boolean
  error: ErrorInfo | null
  selected: Id | null
  today: LocalDate
  /** 紧凑档：盖在网格上的抽屉。 */
  narrow: boolean
  onClose: () => void
}

export function WeekTodoPanel({ items, loaded, error, selected, today, narrow, onClose }: WeekTodoPanelProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const list = useRef<HTMLDivElement>(null)
  const lastFocused = useRef<Id | null>(null)
  const leaving = useRef<Id | null>(null)
  const seen = useMain(state => state.todoCoachSeen)
  const current = useMain(state => state.current)
  const setStatus = useSetTaskStatus()
  const [menu, setMenu] = useState<{ id: Id; anchor: MenuAnchor; row: HTMLElement } | null>(null)
  const [pop, setPop] = useState<{ kind: 'due' | 'move'; id: Id; rect: DOMRect } | null>(null)
  // 任务可能在菜单、浮层开着时从列表里消失（别处完成或删除）：找不到就不画。
  const menuItem = items.find(item => item.task.id === menu?.id)
  const popItem = items.find(item => item.task.id === pop?.id)
  const selectedItem = items.find(item => item.task.id === selected) ?? null
  const remembered = items.some(item => item.task.id === lastFocused.current) ? lastFocused.current : null
  const stop = selectedItem?.task.id ?? remembered ?? items[0]?.task.id ?? null
  const keycap = formatShortcut(MAIN_SHORTCUTS.newTask, platform)

  // 待办栏打开时（宽窄都一样）焦点进去，落在 Tab 停点上。
  useEffect(() => {
    list.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus()
  }, [])
  // 从菜单里完成、归档、删除后那一行没了，焦点会掉到 body，键盘（包括 Esc 关抽屉）就接不上：挪到 Tab 停点上。
  // 只认从这个菜单做的操作：别处或 Agent 改了任务让行消失时不抢焦点。
  useEffect(() => {
    const gone = leaving.current
    if (gone === null || items.some(item => item.task.id === gone)) return
    leaving.current = null
    if (document.activeElement !== document.body) return
    const next = list.current?.querySelector<HTMLElement>('[tabindex="0"]') ?? list.current?.closest('.db-todo')?.querySelector('button')
    next?.focus({ preventScroll: true })
  }, [items])

  const rows = (): HTMLElement[] => [...(list.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])]
  const openMenu = (id: Id, row: HTMLElement, anchor: MenuAnchor): void => {
    // 先让行拿到焦点：菜单关闭后把焦点还给打开前拥有它的元素。
    row.focus({ preventScroll: true })
    leaving.current = null
    setMenu({ id, row, anchor })
  }
  const closePop = (): void => {
    setPop(null)
  }
  const menuEntries = ({ task }: TaskListItem, row: HTMLElement): MenuEntry[] => [
    ...(current?.session.taskId === task.id
      ? []
      : [{ key: 'start', label: t('list.startFocus'), icon: <Icon name="play" />, accent: true, onSelect: () => { run(controller.startSession(task.id)) } }]),
    { key: 'edit', label: t('todo.menu.edit'), icon: <Icon name="pencil" />, onSelect: () => { controller.navigate({ name: 'task', id: task.id }) } },
    { key: 'done', label: t('todo.menu.done'), icon: <Icon name="check" />, onSelect: () => { leaving.current = task.id; setStatus(task.id, 'done', task.status) } },
    { separator: true },
    { key: 'schedule', label: t('list.menu.schedule'), icon: <Icon name="calendar" />, onSelect: () => { scheduleTask(controller, task) } },
    { key: 'due', label: t('list.menu.due'), icon: <Icon name="flag" />, onSelect: () => { setPop({ kind: 'due', id: task.id, rect: row.getBoundingClientRect() }) } },
    { key: 'move', label: t('list.menu.move'), icon: <Icon name="folder" />, onSelect: () => { setPop({ kind: 'move', id: task.id, rect: row.getBoundingClientRect() }) } },
    { separator: true },
    { key: 'archive', label: t('list.menu.archive'), icon: <Icon name="archive" />, onSelect: () => { leaving.current = task.id; run(setTaskArchived(controller, task.id, true)) } },
    { key: 'delete', label: t('task.delete'), icon: <Icon name="trash" />, danger: true, onSelect: () => { leaving.current = task.id; run(deleteTaskFlow(controller, task, { canArchive: true })) } },
  ]
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>, id: Id): void => {
    if (event.nativeEvent.isComposing) return
    if ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') {
      // preventDefault 同时挡掉系统随后补发的 contextmenu 事件。
      event.preventDefault()
      openMenu(id, event.currentTarget, { rect: event.currentTarget.getBoundingClientRect() })
      return
    }
    const all = rows()
    const index = all.findIndex(element => element.dataset.id === id)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1 : Math.max(0, Math.min(all.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))
      all[next]?.focus()
    } else if (event.key === ' ' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault()
      controller.selectTodo(selected === id ? null : id)
    } else if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault()
      controller.navigate({ name: 'task', id })
    } else if (event.key === 'Escape' && narrow) {
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
  }

  const hint = selectedItem === null
    ? t('todo.hint')
    : withKeycap(t(narrow ? 'todo.hintSelectedNarrow' : 'todo.hintSelected', { task: selectedItem.task.title, key: KEY_TOKEN }), keycap)

  return (
    <>
      <aside
        className="db-todo db-drawer"
        aria-label={t('todo.title')}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && narrow && !event.defaultPrevented) {
            event.preventDefault()
            onClose()
          }
        }}
      >
        <div className="db-todo-head">
          <span className="db-section-title">{t('todo.title')}</span>
          <span className="db-count">{items.length}</span>
          <span className="db-spacer" />
          <Button
            iconOnly
            size="sm"
            icon="plus"
            label={t('week.todoNew')}
            tip={t('week.todoNewTip')}
            onClick={() => {
              controller.openTaskForm({ projectId: null, selectAfterCreate: true })
            }}
          />
          <Button iconOnly size="sm" icon="close" label={t('common.close')} onClick={onClose} />
        </div>
        {error === null ? null : <p className="db-field-error" role="alert">{describeError(locale, error)}</p>}
        {items.length === 0 && loaded ? <EmptyState title={t('todo.empty')} /> : null}
        <div className="db-todo-list" role="listbox" aria-label={t('todo.title')} aria-describedby="db-todo-hint" ref={list}>
          {items.map((item) => {
            const { task } = item
            const on = selected === task.id
            const due = task.dueDate === null ? null : dueShort(locale, task.dueDate, today, task.dueTime)
            const label = due === null ? task.title : `${task.title} · ${due.text}`
            return (
              <div
                key={task.id}
                className={`db-todo-item ${colorClass(item.projectColor)}`}
                role="option"
                aria-selected={on}
                aria-label={label}
                aria-keyshortcuts="Space Enter Shift+F10"
                data-id={task.id}
                data-fk={`todo:${task.id}`}
                data-menu-open={menu?.id === task.id || pop?.id === task.id ? '' : undefined}
                draggable
                title={task.title}
                tabIndex={task.id === stop ? 0 : -1}
                onFocus={() => {
                  lastFocused.current = task.id
                }}
                onClick={() => {
                  controller.selectTodo(on ? null : task.id)
                }}
                onKeyDown={(event) => {
                  onKeyDown(event, task.id)
                }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  openMenu(task.id, event.currentTarget, { x: event.clientX, y: event.clientY })
                }}
                onDragStart={(event) => {
                  event.dataTransfer.setData('text/x-db-task', task.id)
                  event.dataTransfer.effectAllowed = 'copy'
                }}
              >
                <span className="db-dot" aria-hidden="true" />
                <span className="db-todo-title">{task.title}</span>
                <span className="db-todo-due" {...(due?.today === true ? { 'data-today': '' } : {})}>
                  {due === null ? item.projectName ?? t('common.noProject') : due.text}
                  {on ? <span className="db-todo-mark">{t('todo.selected')}</span> : null}
                </span>
                <button
                  type="button"
                  className="db-todo-open"
                  tabIndex={-1}
                  onClick={(event) => {
                    event.stopPropagation()
                    controller.navigate({ name: 'task', id: task.id })
                  }}
                >
                  {t('todo.open')}
                </button>
              </div>
            )
          })}
        </div>
        <p className="db-todo-hint" id="db-todo-hint">{hint}</p>
      </aside>
      {menu === null || menuItem === undefined
        ? null
        : (
          <ContextMenu
            key={menu.id}
            anchor={menu.anchor}
            items={menuEntries(menuItem, menu.row)}
            label={t('list.menu.label')}
            onClose={() => {
              setMenu(null)
            }}
          />
        )}
      {pop?.kind === 'due' && popItem !== undefined
        ? (
          // DatePopover 只能贴着自己的触发元素：放一个零宽的占位盒在行的右端当锚点（grid 让里面的锚点 span 撑满行高）。
          // fixed 自成一层，层级要写在它上面（同 .db-popover），否则紧凑档的抽屉会盖住日期面板。
          // 触发元素给空的，关闭后焦点才会回到打开前的那一行。
          <div style={{ position: 'fixed', zIndex: 160, display: 'grid', left: pop.rect.right, top: pop.rect.top, width: 0, height: pop.rect.height }}>
            <DatePopover
              open
              onClose={closePop}
              label={t('list.due.label')}
              value={popItem.task.dueDate}
              today={today}
              alignEnd
              clearLabel={t('list.due.clear')}
              onChange={(date) => {
                run(setTaskDue(controller, popItem.task.id, date))
              }}
              trigger={<></>}
            />
          </div>
        )
        : null}
      {pop?.kind === 'move' && popItem !== undefined
        ? (
          <AnchoredPopover open anchorRect={pop.rect} alignEnd label={t('list.move.title')} onClose={closePop}>
            <MoveChooser task={popItem.task} onDone={closePop} />
          </AnchoredPopover>
        )
        : null}
      {seen
        ? null
        : (
          <Coachmark
            style={{ right: 'calc(var(--db-sidebar-width) + 14px)', top: 96 }}
            onDismiss={() => {
              controller.dismissTodoCoach()
            }}
          >
            {withKeycap(t('todo.coach', { key: KEY_TOKEN }), keycap)}
          </Coachmark>
        )}
    </>
  )
}
