// 「没定时间」：标题固定，列表全部列出，自己滚。原来「今天」任务列表里的过期、今天到期，和待办栏里还没有时间的，合成一段。
// 行能拖进右边的格子，能勾完成，点名字开详情，行尾 ▶ 直接开始专注，右键（⇧F10）是和待办栏同一份菜单。
// 标题旁的「＋」加一条不带时间的任务：不用 AI、dsh 没开也要能记，所以一条都没有时也在。

import { useMemo, useRef, useState, type ReactElement } from 'react'
import type { TaskListItem } from '../../../../shared/types.ts'
import { useAgent } from '../../agent/client.ts'
import { useTodoItems } from '../../agent/grid/todos.ts'
import { run } from '../../api.ts'
import { colorClass } from '../../format.ts'
import { useLocale, useT, useTalkT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { TaskCheck } from '../../ui/TaskCheck.tsx'
import { useController, useMain, useMinute, useQuery, useToday } from '../hooks.ts'
import { useTodoMenu, type TodoMenu } from '../task/TodoMenu.tsx'
import { useSetTaskStatus } from '../task/use-task-status.ts'
import { showGrid } from '../home-state.ts'
import { useNarrowWindow } from './CalendarHeadActions.tsx'
import { dueShort } from './due-short.ts'

const HOUR = 3_600_000

export function Loose(): ReactElement | null {
  const controller = useController()
  const t = useTalkT()
  const add = useRef<HTMLButtonElement>(null)
  const today = useToday()
  const now = Math.floor(useMinute() / HOUR) * HOUR
  const { items } = useTodoItems()
  const range = useMemo(() => ({ from: now, to: now + 60 * 24 * HOUR }), [now])
  const blocks = useQuery('blocks.range', range, ['blocks', 'tasks'])
  const [under, setUnder] = useState(false)
  const list = useMemo(() => {
    const placed = new Set((blocks.data?.blocks ?? []).map(item => item.block.taskId))
    // 过期的、今天到期的在前，其余照待办栏的顺序
    const rank = ({ task }: TaskListItem): number => (task.dueDate !== null && task.dueDate < today ? 0 : task.dueDate === today ? 1 : 2)
    return items.filter(item => !placed.has(item.task.id)).toSorted((a, b) => rank(a) - rank(b))
  }, [items, blocks.data, today])
  const menu = useTodoMenu(list, () => add.current)
  if (blocks.data === null) return null
  return (
    <section className="db-home-loose" data-under={under ? '' : undefined} aria-label={t('talk.loose')}>
      <div className="db-home-loose-head">
        <h3>{t('talk.loose')}{list.length === 0 ? null : <span className="db-count">{list.length}</span>}</h3>
        <Button
          ref={add}
          iconOnly
          size="sm"
          variant="quiet"
          icon="plus"
          label={t('talk.loose.add')}
          onClick={() => {
            controller.openTaskForm({ projectId: null, selectAfterCreate: false })
          }}
        />
      </div>
      <ul
        onScroll={(event) => {
          setUnder(event.currentTarget.scrollTop > 0)
        }}
      >
        {list.map(item => <Row key={item.task.id} item={item} today={today} menu={menu} />)}
      </ul>
      {menu.node}
    </section>
  )
}

function Row({ item, today, menu }: { item: TaskListItem; today: string; menu: TodoMenu }): ReactElement {
  const controller = useController()
  const t = useTalkT(), ui = useT(), locale = useLocale()
  const setStatus = useSetTaskStatus()
  const narrow = useNarrowWindow()
  const { task } = item
  const name = useRef<HTMLButtonElement>(null)
  const running = useMain(s => s.current?.session.taskId === task.id)
  const fresh = useAgent(s => s.flash[task.id] !== undefined)
  const due = task.dueDate === null ? null : dueShort(locale, task.dueDate, today, task.dueTime)
  return (
    <li
      className={`db-home-loose-item ${colorClass(item.projectColor)}`}
      data-id={task.id}
      data-flash={fresh ? '' : undefined}
      data-menu-open={menu.openId === task.id ? '' : undefined}
      title={t('talk.loose.drag')}
      onContextMenu={(event) => {
        event.preventDefault()
        if (name.current !== null) menu.open(task.id, name.current, { x: event.clientX, y: event.clientY })
      }}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.setData('text/x-db-task', task.id)
        event.dataTransfer.effectAllowed = 'copy'
        // 窄窗口里日程收着：开始拖就打开，等这一次拖动先成立
        if (narrow) setTimeout(() => { showGrid(true) }, 0)
      }}
    >
      <TaskCheck status={task.status} title={task.title} onToggle={() => { setStatus(task.id, 'done', task.status) }} />
      <button
        ref={name}
        type="button"
        className="db-home-loose-name"
        aria-keyshortcuts="Shift+F10"
        onClick={() => {
          controller.openTaskDetails(task.id, task.title)
        }}
        onKeyDown={(event) => {
          if (!(event.key === 'F10' && event.shiftKey) && event.key !== 'ContextMenu') return
          // 同时挡掉系统随后补发的 contextmenu 事件
          event.preventDefault()
          menu.open(task.id, event.currentTarget, { rect: event.currentTarget.getBoundingClientRect() })
        }}
      >
        {task.title}
      </button>
      <span className="db-home-loose-note" data-tone={due?.overdue === true ? 'overdue' : due?.today === true ? 'today' : undefined}>{due === null ? item.projectName ?? '' : due.text}</span>
      {running
        ? null
        : (
          <Button
            iconOnly
            size="sm"
            variant="quiet"
            icon="play"
            className="db-home-loose-start"
            label={ui('list.startFocus')}
            tabIndex={-1}
            onClick={() => {
              run(controller.startSession(task.id))
            }}
          />
        )}
    </li>
  )
}
