// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { CalendarData } from '../../../src/shared/types.ts'
import {
  at, block, calendarBlock, disposeControllers, installDomStubs, mainBridge, mountMain, ok, settle, task, trapUnhandled,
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

const DATA: CalendarData = {
  blocks: [
    calendarBlock(block({ id: 'blk_1', taskId: 'tsk_a', startAt: at('2026-11-12', '08:00'), endAt: at('2026-11-12', '09:00') }), { taskTitle: '评价标准' }),
    calendarBlock(block({ id: 'blk_2', kind: 'routine', title: '周会', startAt: at('2026-11-12', '10:00'), endAt: at('2026-11-12', '11:00') })),
    calendarBlock(block({ id: 'blk_3', taskId: 'tsk_b', startAt: at('2026-11-12', '13:00'), endAt: at('2026-11-12', '14:00') }), { taskTitle: '实现对照' }),
    calendarBlock(block({ id: 'blk_4', taskId: 'tsk_c', startAt: at('2026-11-12', '15:00'), endAt: at('2026-11-12', '16:00') }), { taskTitle: '整理结果' }),
  ],
  dueTasks: [{ taskId: 'tsk_c', title: '整理结果', dueDate: '2026-11-13', status: 'todo', projectColor: null, overdue: false }],
}

function cell(day: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`.db-month-cell[data-day="${day}"]`)
  if (element === null) throw new Error(`no cell ${day}`)
  return element
}

describe('月视图（C-02、5.4；V0.1.2 spec 5.8）', () => {
  it('6 × 7 网格；一格放不下时最后一行是「还有 N 项」；截止收成日期行的小牌', async () => {
    const bridge = mainBridge().handle('blocks.range', () => ok(DATA))
    await mountMain(bridge, { name: 'month', date: '2026-11-11' })
    expect(screen.getByRole('heading', { name: '2026 年 11 月' })).toBeTruthy()
    expect(document.querySelectorAll('.db-month-cell')).toHaveLength(42)
    // 没有布局时一格放 3 行：4 条里露 2 条，第 3 行是「还有 2 项」。
    const items = [...cell('2026-11-12').querySelectorAll('.db-month-item')]
    expect(items.map(el => el.querySelector('.db-month-item-title')?.textContent)).toEqual(['评价标准', '周会'])
    // 标题在前、时刻在行尾；日常等标记写在读屏名里（N-08）。
    expect(items[1]?.textContent).toBe('周会10:00')
    expect(items[1]?.getAttribute('aria-label')).toBe('10:00–11:00 · 周会 · 日常')
    expect(within(cell('2026-11-12')).getByRole('button', { name: '2026-11-12 还有 2 项没显示，打开当日列表' }).textContent).toBe('还有 2 项')
    expect(within(cell('2026-11-13')).getByRole('button', { name: '1 项截止：整理结果' })).toBeTruthy()
    // 周一开始：第一格是 10 月 26 日。
    expect(document.querySelector('.db-month-cell')?.getAttribute('data-day')).toBe('2026-10-26')
    expect(bridge.callsTo('blocks.range').at(-1)).toEqual({ from: at('2026-10-26', '00:00'), to: at('2026-12-07', '00:00') })
  })

  it('点日期打开当日列表（含全部条目），可以进入块或周视图；双击空白处跳到该周，不留下快速新建', async () => {
    const bridge = mainBridge().handle('blocks.range', () => ok(DATA))
    const { controller } = await mountMain(bridge, { name: 'month', date: '2026-11-11' })
    fireEvent.click(within(cell('2026-11-12')).getByRole('button', { name: '2026-11-12 的安排' }))
    const dialog = screen.getByRole('dialog', { name: '2026-11-12 的安排' })
    expect(dialog.querySelectorAll('.db-menu-item')).toHaveLength(4)
    expect(within(dialog).getByRole('button', { name: '15:00–16:00 · 整理结果' })).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '在周视图中查看' }))
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-12' })
    act(() => {
      controller.navigate({ name: 'month', date: '2026-11-11' })
    })
    await settle()
    // 浏览器的双击是 click(detail 1)、click(detail 2)、dblclick；第二下不再新建。
    fireEvent.click(cell('2026-11-20'), { detail: 1 })
    fireEvent.click(cell('2026-11-20'), { detail: 2 })
    fireEvent.doubleClick(cell('2026-11-20'))
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-20' })
    expect(screen.queryByRole('dialog', { name: '新建' })).toBeNull()
    expect(document.querySelector('.db-month-sel')).toBeNull()
  })

  it('周视图和月视图显示的同一天内容一致', async () => {
    const bridge = mainBridge().handle('blocks.range', () => ok(DATA))
    const { controller } = await mountMain(bridge, { name: 'month', date: '2026-11-12' })
    fireEvent.click(within(cell('2026-11-12')).getByRole('button', { name: '2026-11-12 的安排' }))
    const monthTitles = [...screen.getByRole('dialog').querySelectorAll('.db-more-item')]
      .map(el => (el.getAttribute('aria-label') ?? '').replace(' · ', ' ').replace(/ · 日常$/, ''))
    act(() => {
      controller.navigate({ name: 'week', date: '2026-11-12' })
    })
    await settle()
    const weekTitles = [...document.querySelectorAll<HTMLElement>('.db-week-col[data-day="2026-11-12"] .db-block')]
      .map(el => `${el.querySelector('.db-block-time')?.textContent ?? ''} ${el.querySelector('.db-block-title')?.firstChild?.textContent ?? ''}`)
    expect(weekTitles.map(text => text.replace('–', '–'))).toHaveLength(monthTitles.length)
    expect(monthTitles.map(text => text.split(' ').at(-1))).toEqual(weekTitles.map(text => text.split(' ').at(-1)))
  })

  it('换时区后跨日的块在两天里各占一条，第二天那条从 00:00 起，都标「跨日」', async () => {
    // 在别的时区建的块，换到上海后是 11-12 23:30 到 11-13 00:30（design-spec 7.4）。
    const crossing = calendarBlock(block({ id: 'blk_x', taskId: 'tsk_x', startAt: at('2026-11-12', '23:30'), endAt: at('2026-11-13', '00:30') }), { taskTitle: '对齐' })
    const bridge = mainBridge().handle('blocks.range', () => ok({ blocks: [crossing], dueTasks: [] }))
    await mountMain(bridge, { name: 'month', date: '2026-11-11' })
    const first = cell('2026-11-12').querySelector<HTMLElement>('.db-month-item')
    const second = cell('2026-11-13').querySelector<HTMLElement>('.db-month-item')
    expect(first?.textContent).toBe('对齐23:30')
    expect(second?.textContent).toBe('对齐00:00')
    expect(first?.getAttribute('aria-label')).toBe('23:30–24:00 · 对齐 · 跨日')
    expect(second?.title).toBe('00:00–00:30 · 对齐 · 跨日')
  })

  it('已完成任务的月视图条目带 data-done 和「已完成」；块浮层里的勾选框改任务状态，改完浮层和日历重读', async () => {
    let status: 'todo' | 'done' = 'todo'
    const make = () => calendarBlock(block({ id: 'blk_c', taskId: 'tsk_c', startAt: at('2026-11-12', '15:00'), endAt: at('2026-11-12', '16:00') }), { taskTitle: '整理结果', taskStatus: status })
    const bridge = mainBridge()
      .handle('blocks.range', () => ok({ blocks: [make()], dueTasks: [] }))
      .handle('blocks.get', () => ok({ block: make(), changes: [], sessions: [] }))
      .handle('tasks.setStatus', (params) => {
        status = params.status === 'done' ? 'done' : 'todo'
        return ok(task({ id: 'tsk_c', status }))
      })
    const { controller } = await mountMain(bridge, { name: 'month', date: '2026-11-11' })
    expect(cell('2026-11-12').querySelector('.db-month-item')?.hasAttribute('data-done')).toBe(false)
    act(() => {
      controller.openBlockDetail('blk_c')
    })
    await settle()
    const dialog = screen.getByRole('dialog', { name: '时间块' })
    fireEvent.click(within(dialog).getByRole('checkbox'))
    await settle()
    expect(bridge.callsTo('tasks.setStatus')).toEqual([{ id: 'tsk_c', status: 'done' }])
    const item = cell('2026-11-12').querySelector<HTMLElement>('.db-month-item')
    expect(item?.hasAttribute('data-done')).toBe(true)
    expect(item?.getAttribute('aria-label')).toBe('15:00–16:00 · 整理结果 · 已完成')
    expect(within(screen.getByRole('dialog', { name: '时间块' })).getByRole('checkbox').getAttribute('aria-checked')).toBe('true')
  })

  it('⌘[ / ⌘] 在月视图里切换上一月、下一月', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'month', date: '2026-11-11' })
    fireEvent.keyDown(window, { key: ']', code: 'BracketRight', metaKey: true })
    expect(controller.state.page).toEqual({ name: 'month', date: '2026-12-11' })
    fireEvent.keyDown(window, { key: '[', code: 'BracketLeft', metaKey: true })
    fireEvent.keyDown(window, { key: '[', code: 'BracketLeft', metaKey: true })
    expect(controller.state.page).toEqual({ name: 'month', date: '2026-10-11' })
  })

  it('网格是一个 Tab 停点：方向键走日期，Home / End 按周起始，翻到别的月份时网格跟着翻', async () => {
    await mountMain(mainBridge(), { name: 'month', date: '2026-11-11' })
    const dates = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.db-month-date')]
    expect(dates().filter(el => el.tabIndex === 0).map(el => el.dataset.day)).toEqual(['2026-11-11'])
    const start = document.querySelector<HTMLElement>('.db-month-date[data-day="2026-11-11"]')!
    start.focus()
    fireEvent.keyDown(start, { key: 'Home' })
    expect(document.activeElement?.getAttribute('data-day')).toBe('2026-11-09')
    fireEvent.keyDown(document.activeElement!, { key: 'End' })
    expect(document.activeElement?.getAttribute('data-day')).toBe('2026-11-15')
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement?.getAttribute('data-day')).toBe('2026-11-22')
    fireEvent.keyDown(document.activeElement!, { key: 'PageDown' })
    await settle()
    expect(screen.getByRole('heading', { name: '2026 年 12 月' })).toBeTruthy()
    expect(document.activeElement?.getAttribute('data-day')).toBe('2026-12-22')
  })

  it('点空白处开快速新建，时段是两个可改的字段；有浮层时第一下点空白只关闭', async () => {
    const bridge = mainBridge().handle('blocks.range', () => ok(DATA))
    await mountMain(bridge, { name: 'month', date: '2026-11-11' })
    fireEvent.pointerDown(cell('2026-11-18'))
    fireEvent.click(cell('2026-11-18'), { detail: 1 })
    await settle()
    expect(screen.getByRole('dialog', { name: '新建' })).toBeTruthy()
    // 虚线占位画在那一天：默认从 09:00 起（别的日子）。
    expect(cell('2026-11-18').querySelector('.db-month-sel')?.textContent).toBe('09:00–10:00')
    fireEvent.pointerDown(cell('2026-11-20'))
    fireEvent.mouseDown(cell('2026-11-20'))
    fireEvent.click(cell('2026-11-20'), { detail: 1 })
    await settle()
    expect(screen.queryByRole('dialog', { name: '新建' })).toBeNull()
    expect(document.querySelector('.db-month-sel')).toBeNull()
  })

  it('当日列表进块详情：返回按钮和 Esc 先回到列表，再按 Esc 才关', async () => {
    const item = DATA.blocks[3]!
    const bridge = mainBridge()
      .handle('blocks.range', () => ok(DATA))
      .handle('blocks.get', () => ok({ block: item, changes: [], sessions: [] }))
    await mountMain(bridge, { name: 'month', date: '2026-11-11' })
    fireEvent.click(within(cell('2026-11-12')).getByRole('button', { name: '2026-11-12 的安排' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: '2026-11-12 的安排' })).getByRole('button', { name: '15:00–16:00 · 整理结果' }))
    await settle()
    const detail = screen.getByRole('dialog', { name: '时间块' })
    expect(within(detail).getByRole('button', { name: '回到 11-12 周四 的安排' })).toBeTruthy()
    fireEvent.keyDown(detail, { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('dialog', { name: '时间块' })).toBeNull()
    expect(screen.getByRole('dialog', { name: '2026-11-12 的安排' })).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('dialog', { name: '2026-11-12 的安排' }), { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '2026-11-12 的安排' })).toBeNull()
  })

  it('移除确认写明变更记录、保留的专注和 AI 来源；默认焦点在「取消」', async () => {
    const item = calendarBlock(
      block({ id: 'blk_ai', taskId: 'tsk_a', source: 'ai', proposalId: 'prp_1', startAt: at('2026-11-12', '08:00'), endAt: at('2026-11-12', '09:00') }),
      { taskTitle: '评价标准' },
    )
    const change = { id: 1, blockId: 'blk_ai', oldStart: at('2026-11-12', '07:00'), oldEnd: at('2026-11-12', '08:00'), newStart: item.block.startAt, newEnd: item.block.endAt, source: 'user' as const, proposalId: null, changedAt: 1 }
    const bridge = mainBridge()
      .handle('blocks.range', () => ok({ blocks: [item], dueTasks: [] }))
      .handle('blocks.get', () => ok({ block: item, changes: [change], sessions: [] }))
      .handle('blocks.remove', () => ok({}))
    const { controller } = await mountMain(bridge, { name: 'month', date: '2026-11-11' })
    act(() => {
      controller.openBlockDetail('blk_ai')
    })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '移除时间块…' }))
    await settle()
    const confirm = screen.getByRole('alertdialog', { name: '移除这个时间块？' })
    expect(document.activeElement).toBe(within(confirm).getByRole('button', { name: '取消' }))
    const impact = confirm.querySelector('.db-impact')?.textContent ?? ''
    expect(impact).toContain('日历上的这段计划和它的 1 次修改记录')
    expect(impact).toContain('「已处理」里创建它的那条建议')
    expect(within(confirm).getByText('评价标准')).toBeTruthy()
  })
})
