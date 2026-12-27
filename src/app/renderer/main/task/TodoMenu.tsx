// 一条待办的右键菜单：周视图的待办栏、「今天」页的「没定时间」共用。动作和任务列表行（TaskRows）是同一套。
// 截止日期、移到项目两项点了再弹各自的浮层。菜单和浮层由调用方画在列表外面（node），里面的按键和点击不会冒泡到行上。

import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { Id, TaskListItem } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import { useT } from '../../i18n.ts'
import { ContextMenu, type MenuAnchor, type MenuEntry } from '../../ui/ContextMenu.tsx'
import { DatePopover } from '../../ui/DatePopover.tsx'
import { Icon } from '../../ui/icons.tsx'
import { AnchoredPopover } from '../../ui/Popover.tsx'
import { useController, useMain, useToday } from '../hooks.ts'
import { MoveChooser } from '../project/TaskRows.tsx'
import { deleteTaskFlow, scheduleTask, setTaskArchived, setTaskDue } from './task-actions.ts'
import { useSetTaskStatus } from './use-task-status.ts'

export interface TodoMenu {
  open: (id: Id, row: HTMLElement, anchor: MenuAnchor) => void
  /** 菜单或它的浮层开在哪一条上。 */
  openId: Id | null
  node: ReactElement
}

/** next：从菜单里完成、归档、删除后那一行没了，焦点交给谁。 */
export function useTodoMenu(items: readonly TaskListItem[], next: () => HTMLElement | null): TodoMenu {
  const controller = useController()
  const t = useT()
  const today = useToday()
  const current = useMain(state => state.current)
  const setStatus = useSetTaskStatus()
  const leaving = useRef<Id | null>(null)
  const [menu, setMenu] = useState<{ id: Id; anchor: MenuAnchor; row: HTMLElement } | null>(null)
  const [pop, setPop] = useState<{ kind: 'due' | 'move'; id: Id; rect: DOMRect } | null>(null)
  // 任务可能在菜单、浮层开着时从列表里消失（别处完成或删除）：找不到就不画。
  const menuItem = items.find(item => item.task.id === menu?.id)
  const popItem = items.find(item => item.task.id === pop?.id)

  // 那一行没了，焦点会掉到 body，键盘就接不上。
  // 只认从这个菜单做的操作：别处或 Agent 改了任务让行消失时不抢焦点。
  useEffect(() => {
    const gone = leaving.current
    if (gone === null || items.some(item => item.task.id === gone)) return
    leaving.current = null
    if (document.activeElement === document.body) next()?.focus({ preventScroll: true })
  }, [items])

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

  return {
    open: (id, row, anchor) => {
      // 先让行拿到焦点：菜单关闭后把焦点还给打开前拥有它的元素。
      row.focus({ preventScroll: true })
      leaving.current = null
      setMenu({ id, row, anchor })
    },
    openId: menu?.id ?? pop?.id ?? null,
    node: (
      <>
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
      </>
    ),
  }
}
