// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { CalendarData } from '../../../src/shared/types.ts'
import {
  at, block, calendarBlock, disposeControllers, installDomStubs, mainBridge, mountMain, ok, settle, trapUnhandled,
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
    calendarBlock(block({ id: 'blk_2', kind: 'busy', title: '周会', startAt: at('2026-11-12', '10:00'), endAt: at('2026-11-12', '11:00') })),
    calendarBlock(block({ id: 'blk_3', taskId: 'tsk_b', startAt: at('2026-11-12', '13:00'), endAt: at('2026-11-12', '14:00') }), { taskTitle: '实现对照' }),
    calendarBlock(block({ id: 'blk_4', taskId: 'tsk_c', startAt: at('2026-11-12', '15:00'), endAt: at('2026-11-12', '16:00') }), { taskTitle: '整理结果' }),
  ],
  dueTasks: [{ taskId: 'tsk_c', title: '整理结果', dueDate: '2026-11-13', status: 'todo', projectColor: null, overdue: false }],
}

function cell(day: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`.db-month-day[data-day="${day}"]`)
  if (element === null) throw new Error(`no cell ${day}`)
  return element
}

describe('月视图（C-02、5.4）', () => {
  it('6 × 7 网格；每天最多 3 条（按开始时间），超出折叠为「还有 N 项」；截止日期用 ⚑ 标记', async () => {
    const bridge = mainBridge().handle('blocks.range', () => ok(DATA))
    await mountMain(bridge, { name: 'month', date: '2026-11-11' })
    expect(screen.getByRole('heading', { name: '2026 年 11 月' })).toBeTruthy()
    expect(document.querySelectorAll('.db-month-day')).toHaveLength(42)
    const items = [...cell('2026-11-12').querySelectorAll('.db-month-item')].map(el => el.textContent)
    // 忙碌块在格子里靠斜线底纹，另有给读屏的「忙碌」文字（N-08）。
    expect(items).toEqual(['08:00 评价标准', '10:00 周会 · 忙碌', '13:00 实现对照'])
    expect(within(cell('2026-11-12')).getByText('还有 1 项')).toBeTruthy()
    expect(cell('2026-11-13').querySelector('.db-month-due')?.textContent).toBe('⚑ 整理结果')
    // 周一开始：第一格是 10 月 26 日。
    expect(document.querySelector('.db-month-day')?.getAttribute('data-day')).toBe('2026-10-26')
    expect(bridge.callsTo('blocks.range').at(-1)).toEqual({ from: at('2026-10-26', '00:00'), to: at('2026-12-07', '00:00') })
  })

  it('点日期打开当日安排列表（含全部条目），可以进入块或任务；双击跳到该周', async () => {
    const bridge = mainBridge().handle('blocks.range', () => ok(DATA))
    const { controller } = await mountMain(bridge, { name: 'month', date: '2026-11-11' })
    fireEvent.click(within(cell('2026-11-12')).getByRole('button', { name: '2026-11-12 的安排' }))
    const dialog = screen.getByRole('dialog', { name: '2026-11-12 的安排' })
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(4)
    expect(within(dialog).getByText('15:00–16:00 整理结果')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '在周视图中查看' }))
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-12' })
    act(() => {
      controller.navigate({ name: 'month', date: '2026-11-11' })
    })
    await settle()
    fireEvent.doubleClick(cell('2026-11-20'))
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-20' })
  })

  it('周视图和月视图显示的同一天内容一致', async () => {
    const bridge = mainBridge().handle('blocks.range', () => ok(DATA))
    const { controller } = await mountMain(bridge, { name: 'month', date: '2026-11-12' })
    fireEvent.click(within(cell('2026-11-12')).getByRole('button', { name: '2026-11-12 的安排' }))
    const monthTitles = within(screen.getByRole('dialog')).getAllByRole('listitem').map(li => li.querySelector('.db-link')?.textContent ?? '')
    act(() => {
      controller.navigate({ name: 'week', date: '2026-11-12' })
    })
    await settle()
    const weekTitles = [...document.querySelectorAll<HTMLElement>('.db-week-col[data-day="2026-11-12"] .db-block')]
      .map(el => `${el.querySelector('.db-block-time')?.textContent ?? ''} ${el.querySelector('.db-block-title')?.textContent ?? ''}`)
    expect(weekTitles).toEqual(monthTitles)
  })

  it('换时区后跨日的块在两天里各占一条，第二天那条从 00:00 起，都标「跨日」', async () => {
    // 在别的时区建的块，换到上海后是 11-12 23:30 到 11-13 00:30（design-spec 7.4）。
    const crossing = calendarBlock(block({ id: 'blk_x', taskId: 'tsk_x', startAt: at('2026-11-12', '23:30'), endAt: at('2026-11-13', '00:30') }), { taskTitle: '对齐' })
    const bridge = mainBridge().handle('blocks.range', () => ok({ blocks: [crossing], dueTasks: [] }))
    await mountMain(bridge, { name: 'month', date: '2026-11-11' })
    const first = cell('2026-11-12').querySelector<HTMLElement>('.db-month-item')
    const second = cell('2026-11-13').querySelector<HTMLElement>('.db-month-item')
    expect(first?.textContent).toBe('23:30 对齐 · 跨日')
    expect(second?.textContent).toBe('00:00 对齐 · 跨日')
    expect(second?.title).toBe('11-12 23:30–11-13 00:30 · 对齐 · 跨日')
  })

  it('⌘[ / ⌘] 在月视图里切换上一月、下一月', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'month', date: '2026-11-11' })
    fireEvent.keyDown(window, { key: ']', code: 'BracketRight', metaKey: true })
    expect(controller.state.page).toEqual({ name: 'month', date: '2026-12-11' })
    fireEvent.keyDown(window, { key: '[', code: 'BracketLeft', metaKey: true })
    fireEvent.keyDown(window, { key: '[', code: 'BracketLeft', metaKey: true })
    expect(controller.state.page).toEqual({ name: 'month', date: '2026-10-11' })
  })
})
