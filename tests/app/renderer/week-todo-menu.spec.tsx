// @vitest-environment jsdom
// 周视图待办栏的右键菜单。

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { taskDetail } from './fixtures.ts'
import {
  currentSession, disposeControllers, installDomStubs, mainBridge, mountMain, ok, session, settle, task, taskItem,
  trapUnhandled, type FakeBridge,
} from './helpers.tsx'

let checkUnhandled: () => void

beforeAll(() => {
  installDomStubs()
})

beforeEach(() => {
  checkUnhandled = trapUnhandled()
})

afterEach(() => {
  cleanup()
  disposeControllers()
  checkUnhandled()
})

const todo = task({ id: 'tsk_todo', title: '明确评价标准', dueDate: '2026-11-13' })

function bridge(): FakeBridge {
  return mainBridge()
    .handle('tasks.list', () => ok([taskItem(todo)]))
    .handle('tasks.detail', () => ok(taskDetail(todo)))
    .handle('tasks.update', () => ok(todo))
    .handle('tasks.archive', () => ok(todo))
    .handle('tasks.setStatus', () => ok(todo))
    .handle('sessions.start', () => ok(session({ taskId: todo.id })))
}

async function mount(fake = bridge(), todoOpen: '0' | '1' = '1') {
  return mountMain(fake, { name: 'week', date: '2026-11-11' }, { todoOpen })
}

const row = (): HTMLElement => screen.getByRole('option', { name: /明确评价标准/ })

function rightClick(): HTMLElement {
  fireEvent.contextMenu(row(), { clientX: 900, clientY: 100 })
  return screen.getByRole('menu', { name: '任务操作' })
}

async function choose(name: string): Promise<void> {
  const item = within(rightClick()).getByRole('menuitem', { name })
  fireEvent.mouseDown(item)
  fireEvent.click(item)
  await settle()
}

describe('待办栏的右键菜单', () => {
  it('顺序和分组照原型；菜单画在 listbox 外面，右键不改「选中用于安排」', async () => {
    const { controller } = await mount()
    const menu = rightClick()
    expect([...menu.children].map(child => (child.getAttribute('role') === 'separator' ? '|' : child.textContent))).toEqual([
      '开始专注', '修改', '标记完成', '|', '安排时间…', '截止日期…', '移到项目…', '|', '归档任务', '删除任务…',
    ])
    expect(screen.getByRole('listbox', { name: '待办' }).contains(menu)).toBe(false)
    expect(row().getAttribute('data-menu-open')).toBe('')
    expect(controller.state.selectedTodo).toBeNull()
    // 菜单里的按键不能冒泡到行上（空格会改选中、回车会开任务）。
    fireEvent.keyDown(document.activeElement!, { key: ' ' })
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
    expect(controller.state.selectedTodo).toBeNull()
    expect(controller.state.taskDialog).toBeNull()
  })

  it('开始专注、标记完成、归档走和任务列表一样的调用', async () => {
    const fake = bridge()
    await mount(fake)
    await choose('开始专注')
    expect(fake.callsTo('sessions.start')).toEqual([{ taskId: todo.id }])
    await choose('标记完成')
    expect(fake.callsTo('tasks.setStatus')).toEqual([{ id: todo.id, status: 'done' }])
    await choose('归档任务')
    expect(fake.callsTo('tasks.archive')).toEqual([{ id: todo.id }])
  })

  it('归档后那一行消失，焦点挪到剩下的行上，不掉到 body', async () => {
    const other = task({ id: 'tsk_other', title: '另一个任务' })
    let items = [taskItem(todo), taskItem(other)]
    await mount(bridge().handle('tasks.list', () => ok(items)).handle('tasks.archive', () => {
      items = [taskItem(other)]
      return ok(todo)
    }))
    await choose('归档任务')
    expect(document.activeElement).toBe(screen.getByRole('option', { name: /另一个任务/ }))
  })

  it('不是从菜单处理掉的行消失时，不把焦点抢过来', async () => {
    const other = task({ id: 'tsk_other', title: '另一个任务' })
    let items = [taskItem(todo), taskItem(other)]
    const { controller } = await mount(bridge().handle('tasks.list', () => ok(items)))
    row().focus()
    row().blur()
    items = [taskItem(other)]
    act(() => {
      controller.bump(['tasks'])
    })
    await settle()
    expect(screen.queryByRole('option', { name: /明确评价标准/ })).toBeNull()
    expect(document.activeElement).toBe(document.body)
  })

  it('这个任务正在专注时没有「开始专注」', async () => {
    await mount(bridge().handle('sessions.current', () => ok(currentSession(session({ taskId: todo.id })))))
    expect(within(rightClick()).queryByRole('menuitem', { name: '开始专注' })).toBeNull()
  })

  it('截止日期、移到项目的浮层打开后 Esc 关掉，焦点回到那一行；选日期就改截止', async () => {
    const fake = bridge()
    await mount(fake)
    for (const [item, label] of [['截止日期…', '截止日期'], ['移到项目…', '移到项目']] as const) {
      await choose(item)
      const dialog = screen.getByRole('dialog', { name: label })
      expect(dialog.contains(document.activeElement)).toBe(true)
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      expect(screen.queryByRole('dialog', { name: label })).toBeNull()
      expect(document.activeElement).toBe(row())
    }
    await choose('截止日期…')
    fireEvent.click(within(screen.getByRole('dialog', { name: '截止日期' })).getByRole('button', { name: /今天/ }))
    await settle()
    expect(fake.callsTo('tasks.update')).toEqual([{ id: todo.id, dueDate: '2026-11-11' }])
    expect(document.activeElement).toBe(row())
  })

  it('⇧F10、菜单键在行上打开菜单，Esc 关掉后焦点回到行', async () => {
    await mount()
    for (const key of [{ key: 'F10', shiftKey: true }, { key: 'ContextMenu' }]) {
      row().focus()
      fireEvent.keyDown(row(), key)
      expect(screen.getByRole('menu', { name: '任务操作' })).toBeTruthy()
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      expect(screen.queryByRole('menu')).toBeNull()
      expect(document.activeElement).toBe(row())
    }
  })

  it('紧凑档：按下菜单项、浮层里的项时抽屉不关，动作能执行；Esc 先关菜单再关抽屉', async () => {
    const original = window.matchMedia
    window.matchMedia = ((query: string) => ({ matches: query === '(max-width: 1079px)', media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
    try {
      const fake = bridge().handle('tasks.removeInfo', () => ok({
        blocks: 0, sessions: 0, focusMs: 0, entries: 0, entriesTo: { kind: 'inbox' }, conversations: 0, ownConversations: 0, reviews: 0, plans: 0, openSession: null,
      }))
      const { controller } = await mount(fake, '0')
      fireEvent.click(within(document.querySelector<HTMLElement>('.db-pagehead')!).getByRole('button', { name: /待办/ }))
      await choose('截止日期…')
      const today = within(screen.getByRole('dialog', { name: '截止日期' })).getByRole('button', { name: /今天/ })
      fireEvent.mouseDown(today)
      fireEvent.click(today)
      await settle()
      expect(fake.callsTo('tasks.update')).toHaveLength(1)
      await choose('归档任务')
      expect(fake.callsTo('tasks.archive')).toHaveLength(1)
      await choose('删除任务…')
      const cancel = screen.getByRole('button', { name: '取消' })
      fireEvent.mouseDown(cancel)
      fireEvent.click(cancel)
      await settle()
      expect(controller.state.todoOpen).toBe(true)
      act(() => {
        controller.jump({ name: 'week', date: '2026-11-18' }, '')
      })
      expect(controller.state.todoOpen).toBe(false)
      act(() => {
        controller.toggleTodo(true)
      })
      await settle()
      rightClick()
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      expect(controller.state.todoOpen).toBe(true)
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      expect(controller.state.todoOpen).toBe(false)
    } finally {
      window.matchMedia = original
    }
  })
})
