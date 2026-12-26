// @vitest-environment jsdom
// 日历（周视图、月视图、日期浮层、专注标记）的修复回归：每条都写成修之前会失败的用例。
// 手势类的用例走真实的 pointer / keyboard 事件序列；时区用例给总控指定时区。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { BlockCheck, DueMarker, ReconcileInfo } from '../../../src/shared/types.ts'
import {
  at, block, calendarBlock, disposeControllers, installDomStubs, mainBridge, mountMain, ok, prefs, session, settle, task, taskItem,
  trapUnhandled, type FakeBridge,
} from './helpers.tsx'
import { timeValue, typeTime } from './week-helpers.ts'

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
  vi.restoreAllMocks()
  checkUnhandled()
})

const CLEAN: BlockCheck = { errors: [], warnings: [], overlaps: [] }
const day = '2026-11-12'

function blockButton(id: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-block="${id}"]`)
  if (element === null) throw new Error(`no block ${id}`)
  return element
}

function weekBridge(items: ReturnType<typeof calendarBlock>[]): FakeBridge {
  return mainBridge()
    .handle('blocks.range', () => ok({ blocks: items, dueTasks: [] }))
    .handle('blocks.check', () => ok(CLEAN))
    .handle('blocks.update', ({ id, draft }) => ok(block({ ...draft, id })))
}

function mouse(clientY: number, clientX = 100): Record<string, unknown> {
  return { pointerId: 1, pointerType: 'mouse', button: 0, clientX, clientY }
}

/** 完整的一次鼠标点按：pointerdown → mousedown → mouseup → click（浮层的「点外面」挂在 mousedown 上）。 */
function press(element: () => HTMLElement): void {
  fireEvent.pointerDown(element(), mouse(0))
  fireEvent.mouseDown(element())
  fireEvent.mouseUp(element())
  fireEvent.click(element())
}

describe('样式（jsdom 不加载 CSS，直接核对源文件）', () => {
  const css = readFileSync(join(process.cwd(), 'src/app/renderer/styles/screens.css'), 'utf8')

  it('15 分钟的小块写一行小字标题，改时长的把手压在点击热区之上', () => {
    expect(css).not.toMatch(/\.db-block\[data-tiny\] > (\*|:not\(\.db-block-resize\)) \{ display: none/)
    expect(css).toMatch(/\[data-tiny\] > \.db-block-title[^{]*\{[^}]*font-size: 10px/)
    expect(css).toMatch(/\.db-block\[data-tiny\] > \.db-block-resize \{[^}]*z-index: 1/)
  })

  it('计划块标题用中等粗细；另起一行的时间是单独一行', () => {
    expect(css).toMatch(/\.db-block-title \{ font-weight: var\(--db-fw-medium\); \}/)
    expect(css).toMatch(/\[data-stack\] \.db-block-time \{ display: block;/)
  })

  it('AI 补记的 ✦ 跟在标题后面，不独占一行', () => {
    expect(css).toMatch(/\.db-trace-ai \{ display: inline-block;/)
  })

  it('骨架块的定位样式挂在真实存在的选择器上（代码里没有元素带 db-week-loading）', () => {
    expect(css).not.toContain('.db-week-loading')
    expect(css).toMatch(/\.db-week-col > \.db-skel-block \{ position: absolute/)
  })
})

describe('拖动块（WeekPage 的手势）', () => {
  it('夏令时结束那天：跨过重复小时的块（实际 3 小时）移动后仍是 3 小时', async () => {
    const tz = 'America/New_York'
    // 11-01 00:30 EDT 到 02:30 EST，1 点重复了一次
    const item = calendarBlock(
      block({ id: 'blk_dst', taskId: 'tsk_1', startAt: Date.parse('2026-11-01T04:30:00Z'), endAt: Date.parse('2026-11-01T07:30:00Z'), tz }),
      { taskTitle: '整理访谈' },
    )
    const bridge = weekBridge([item])
    await mountMain(bridge, { name: 'week', date: '2026-10-28' }, { tz })
    fireEvent.click(document.querySelector<HTMLElement>('.db-week-fold')!)
    fireEvent.pointerDown(blockButton('blk_dst'), mouse(500))
    // 往下 168px = 3.5 小时：00:30 到 04:00
    fireEvent.pointerMove(window, mouse(668))
    fireEvent.pointerUp(window, mouse(668))
    await settle()
    expect(bridge.callsTo('blocks.update')).toEqual([{
      id: 'blk_dst',
      acceptOverlap: false,
      draft: { startAt: Date.parse('2026-11-01T09:00:00Z'), endAt: Date.parse('2026-11-01T12:00:00Z') },
    }])
  })

  it('拖动中按 Esc：虚影消失，松手不写入，也不打开块详情', async () => {
    const item = calendarBlock(block({ id: 'blk_move', taskId: 'tsk_1', startAt: at(day, '09:30'), endAt: at(day, '11:30') }), { taskTitle: '整理访谈' })
    const bridge = weekBridge([item])
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    fireEvent.pointerDown(blockButton('blk_move'), mouse(100))
    fireEvent.pointerMove(window, mouse(196))
    await settle()
    expect(document.querySelector('.db-block-ghost')).not.toBeNull()
    fireEvent.keyDown(window, { key: 'Escape' })
    await settle()
    expect(document.querySelector('.db-block-ghost')).toBeNull()
    // 取消以后继续移动也不再出虚影
    fireEvent.pointerMove(window, mouse(244))
    await settle()
    expect(document.querySelector('.db-block-ghost')).toBeNull()
    fireEvent.pointerUp(window, mouse(244))
    // 松手后浏览器派发的 click 不该打开详情
    fireEvent.click(blockButton('blk_move'))
    await settle()
    expect(bridge.callsTo('blocks.check')).toEqual([])
    expect(bridge.callsTo('blocks.update')).toEqual([])
    expect(controller.state.blockDialog).toBeNull()
  })

  it('拖动中按 ⌘] 翻周：这次手势结束，松手不会把块写到新一周', async () => {
    const item = calendarBlock(block({ id: 'blk_move', taskId: 'tsk_1', startAt: at(day, '09:30'), endAt: at(day, '11:30') }), { taskTitle: '整理访谈' })
    const bridge = weekBridge([item])
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    fireEvent.pointerDown(blockButton('blk_move'), mouse(100))
    fireEvent.pointerMove(window, mouse(148))
    fireEvent.keyDown(window, { key: ']', code: 'BracketRight', metaKey: true })
    await settle()
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-18' })
    fireEvent.pointerMove(window, mouse(196))
    fireEvent.pointerUp(window, mouse(196))
    await settle()
    expect(bridge.callsTo('blocks.update')).toEqual([])
  })

  it('凌晨折叠时往上拖出时间格：开始夹在 07:00，不移进看不见的 00:00–07:00', async () => {
    const item = calendarBlock(block({ id: 'blk_move', taskId: 'tsk_1', startAt: at(day, '09:00'), endAt: at(day, '10:30') }), { taskTitle: '写周报' })
    const bridge = weekBridge([item])
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    fireEvent.pointerDown(blockButton('blk_move'), mouse(400))
    fireEvent.pointerMove(window, mouse(100))
    fireEvent.pointerUp(window, mouse(100))
    await settle()
    expect(bridge.callsTo('blocks.update')).toEqual([{
      id: 'blk_move',
      acceptOverlap: false,
      draft: { startAt: at(day, '07:00'), endAt: at(day, '08:30') },
    }])
  })

  it('凌晨折叠时 ⌥↑ 挪 07:00 开始的块：已经在可见区顶端，不再往上', async () => {
    const item = calendarBlock(block({ id: 'blk_top', taskId: 'tsk_1', startAt: at(day, '07:00'), endAt: at(day, '08:00') }), { taskTitle: '早起' })
    const bridge = weekBridge([item])
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    fireEvent.keyDown(blockButton('blk_top'), { key: 'ArrowUp', altKey: true })
    await settle()
    expect(bridge.callsTo('blocks.update')).toEqual([])
  })

  it('连按两次 ⌥↓：后一次接着前一次的目标算，块挪 30 分钟', async () => {
    let current = calendarBlock(block({ id: 'blk_move', taskId: 'tsk_1', startAt: at(day, '09:30'), endAt: at(day, '11:30') }), { taskTitle: '整理访谈' })
    const bridge = mainBridge()
      .handle('blocks.range', () => ok({ blocks: [current], dueTasks: [] }))
      .handle('blocks.check', () => ok(CLEAN))
      .handle('blocks.update', ({ id, draft }) => {
        current = calendarBlock(block({ ...draft, id }), { taskTitle: '整理访谈' })
        return ok(current.block)
      })
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    fireEvent.keyDown(blockButton('blk_move'), { key: 'ArrowDown', altKey: true })
    fireEvent.keyDown(blockButton('blk_move'), { key: 'ArrowDown', altKey: true })
    await settle()
    expect(bridge.callsTo('blocks.update').map(call => call.draft.startAt)).toEqual([at(day, '09:45'), at(day, '10:00')])
    // 读回以后以读回的位置为准：再按一次是 10:15
    fireEvent.keyDown(blockButton('blk_move'), { key: 'ArrowDown', altKey: true })
    await settle()
    expect(bridge.callsTo('blocks.update').at(-1)?.draft.startAt).toBe(at(day, '10:15'))
  })
})

describe('「+N」「+N 项」开着时再点一下', () => {
  it('「+N」：按下时浮层被「点外面」关掉，随后的 click 不再打开', async () => {
    const items = ['a', 'b', 'c', 'd'].map(name => calendarBlock(block({ id: `blk_${name}`, kind: 'routine', title: name, startAt: at('2026-11-13', '09:00'), endAt: at('2026-11-13', '10:00') })))
    await mountMain(mainBridge().handle('blocks.range', () => ok({ blocks: items, dueTasks: [] })), { name: 'week', date: '2026-11-11' })
    const more = (): HTMLElement => document.querySelector<HTMLElement>('[data-more="2026-11-13"]')!
    press(more)
    await settle()
    expect(more().getAttribute('aria-expanded')).toBe('true')
    press(more)
    await settle()
    expect(more().getAttribute('aria-expanded')).toBe('false')
    // 关掉以后再点还能打开
    press(more)
    await settle()
    expect(more().getAttribute('aria-expanded')).toBe('true')
  })

  it('截止行的「+N 项」同样：第二下只关闭', async () => {
    const dues: DueMarker[] = ['a', 'b', 'c'].map(name => ({ taskId: `tsk_${name}`, title: name, dueDate: '2026-11-13', status: 'todo', projectColor: null, overdue: false }))
    await mountMain(mainBridge().handle('blocks.range', () => ok({ blocks: [], dueTasks: dues })), { name: 'week', date: '2026-11-11' })
    const more = (): HTMLElement => document.querySelector<HTMLElement>('[data-due-more="2026-11-13"]')!
    press(more)
    await settle()
    expect(more().getAttribute('aria-expanded')).toBe('true')
    press(more)
    await settle()
    expect(more().getAttribute('aria-expanded')).toBe('false')
  })

  it('键盘激活不受上一次按下的影响', async () => {
    const dues: DueMarker[] = ['a', 'b', 'c'].map(name => ({ taskId: `tsk_${name}`, title: name, dueDate: '2026-11-13', status: 'todo', projectColor: null, overdue: false }))
    await mountMain(mainBridge().handle('blocks.range', () => ok({ blocks: [], dueTasks: dues })), { name: 'week', date: '2026-11-11' })
    const more = (): HTMLElement => document.querySelector<HTMLElement>('[data-due-more="2026-11-13"]')!
    // 按下后没有 click（拖走了）
    fireEvent.pointerDown(more(), mouse(0))
    fireEvent.keyDown(more(), { key: 'Enter' })
    fireEvent.click(more())
    await settle()
    expect(more().getAttribute('aria-expanded')).toBe('true')
  })
})

describe('「安排时间」和新建的默认时段（周日深夜、月视图 23 点以后）', () => {
  it('周视图周日 23:30：翻到下一周，预填下周一 00:00–01:00，不是这一周已经过去的周一', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'week' }, { now: () => at('2026-11-15', '23:30') })
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-pagehead')!).getByRole('button', { name: '安排时间' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-16' })
    const quick = screen.getByRole('dialog', { name: '新建' })
    expect(quick.textContent).toContain('11-16 周一')
    expect(quick.textContent).toContain('00:00–01:00')
  })

  it('对照：周日 22:30 落在今天 23:00，不翻周', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'week' }, { now: () => at('2026-11-15', '22:30') })
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-pagehead')!).getByRole('button', { name: '安排时间' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'week' })
    expect(screen.getByRole('dialog', { name: '新建' }).textContent).toContain('23:00–24:00')
  })

  it('月视图今天 23:30 点今天的空白：选中次日 00:00–01:00，不预填今天 09:00', async () => {
    await mountMain(mainBridge(), { name: 'month', date: '2026-11-11' }, { now: () => at('2026-11-11', '23:30') })
    const cell = (value: string): HTMLElement => document.querySelector<HTMLElement>(`.db-month-cell[data-day="${value}"]`)!
    fireEvent.pointerDown(cell('2026-11-11'))
    fireEvent.click(cell('2026-11-11'), { detail: 1 })
    await settle()
    expect(screen.getByRole('dialog', { name: '新建' })).toBeTruthy()
    expect(cell('2026-11-12').querySelector('.db-month-sel')?.textContent).toBe('00:00–01:00')
    expect(cell('2026-11-11').querySelector('.db-month-sel')).toBeNull()
  })
})

describe('日历里翻页保留「‹ 返回」', () => {
  it('从别处 jump 到周视图后翻周、回今天、切月视图：返回栈还在', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'focus' })
    act(() => {
      controller.jump({ name: 'week', date: '2026-11-11' }, '专注')
    })
    await settle()
    expect(controller.state.back).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '下一周' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-18' })
    expect(controller.state.back).toHaveLength(1)
    expect(screen.getByRole('button', { name: '返回' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '月视图' }))
    await settle()
    expect(controller.state.page.name).toBe('month')
    expect(controller.state.back).toHaveLength(1)
    fireEvent.keyDown(window, { key: ']', code: 'BracketRight', metaKey: true })
    await settle()
    expect(controller.state.back).toHaveLength(1)
  })

  it('侧栏导航到别处仍然清空返回栈', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'focus' })
    act(() => {
      controller.jump({ name: 'week', date: '2026-11-11' }, '专注')
    })
    await settle()
    act(() => {
      controller.navigate({ name: 'focus' })
    })
    expect(controller.state.back).toHaveLength(0)
    // 日历到日历之外的 keepBack 也不生效
    act(() => {
      controller.jump({ name: 'week', date: '2026-11-11' }, '专注')
      controller.navigate({ name: 'inbox' }, { keepBack: true })
    })
    expect(controller.state.back).toHaveLength(0)
  })
})

describe('日期浮层', () => {
  async function openDateField(now: number, weekStart?: 0 | 1): Promise<HTMLElement> {
    const bridge = mainBridge()
    if (weekStart !== undefined) bridge.handle('prefs.get', () => ok(prefs({ weekStart })))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' }, { now: () => now })
    act(() => {
      controller.openBlockForm({ kind: 'routine', taskId: null, title: 'x', date: '2026-11-11', startMin: 9 * 60, endMin: 10 * 60, note: '' }, null, null)
    })
    await settle()
    const dialog = screen.getByRole('dialog', { name: '安排时间' })
    fireEvent.click(within(dialog).getByRole('combobox', { name: '日期' }))
    await settle()
    return screen.getByRole('dialog', { name: '日期' })
  }

  it('周起始设为周日：时间块表单的小月历表头从「日」开始', async () => {
    await openDateField(at('2026-11-11', '10:00'), 0)
    const heads = [...document.querySelectorAll('.db-cal-wd')].map(node => node.textContent)
    expect(heads[0]).toBe('日')
  })

  it('周起始是默认的周一：表头从「一」开始', async () => {
    await openDateField(at('2026-11-11', '10:00'))
    expect([...document.querySelectorAll('.db-cal-wd')][0]?.textContent).toBe('一')
  })

  it('周日打开：「明天」和「下周一」是同一天，只留「明天」，没有重复 key 的警告', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const popover = await openDateField(at('2026-12-20', '10:00'))
    expect(within(popover).getByText('明天')).toBeTruthy()
    expect(within(popover).queryByText('下周一')).toBeNull()
    expect(error.mock.calls.some(call => String(call[0]).includes('same key'))).toBe(false)
  })

  it('周一打开：仍有「下周一」', async () => {
    const popover = await openDateField(at('2026-12-21', '10:00'))
    expect(within(popover).getByText('下周一')).toBeTruthy()
  })
})

describe('完整表单的长度快捷键', () => {
  it('结束字段键入了看不懂的文字后点「30 分」：字段显示 09:30，红字消失，可以保存', async () => {
    const todo = task({ id: 'tsk_a', title: '明确评价标准' })
    const bridge = mainBridge()
      .handle('tasks.list', () => ok([taskItem(todo)]))
      .handle('blocks.check', () => ok(CLEAN))
      .handle('blocks.create', ({ draft }) => ok(block({ ...draft, id: 'blk_new' })))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    act(() => {
      controller.openBlockForm({ kind: 'task', taskId: todo.id, title: '', date: '2026-11-11', startMin: 9 * 60, endMin: 10 * 60, note: '' }, null, todo.title)
    })
    await settle()
    const dialog = screen.getByRole('dialog', { name: '安排时间' })
    typeTime(dialog, '结束', 'abc')
    await settle()
    expect(timeValue(dialog, '结束')).toBe('abc')
    fireEvent.click(within(dialog).getByRole('button', { name: '30 分' }))
    await settle()
    expect(timeValue(dialog, '结束')).toBe('09:30')
    expect(within(dialog).queryAllByRole('alert').some(node => /看不懂/.test(node.textContent ?? ''))).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: '新建' }))
    await settle()
    expect(bridge.callsTo('blocks.create')).toHaveLength(1)
    expect(bridge.callsTo('blocks.create')[0]?.draft.endAt).toBe(at('2026-11-11', '09:30'))
  })
})

describe('核对未结束的会话：手动填结束时间', () => {
  it('最后一段从 16:43:30 开始：照提示填 16:43 可以确定，取下限本身', async () => {
    const start = at('2026-11-11', '16:43') + 30_000
    const value = session({
      id: 'wss_sec',
      status: 'running',
      startedAt: at('2026-11-11', '15:00'),
      endedAt: null,
      lastActivityAt: start + 60_000,
      reconcilePending: true,
      pauseCount: 1,
      intervals: [{ startAt: at('2026-11-11', '15:00'), endAt: at('2026-11-11', '15:30') }, { startAt: start, endAt: null }],
    })
    const info: ReconcileInfo = { session: value, taskTitle: '实现最小对照', lastActivityAt: value.lastActivityAt, gapMs: 3_600_000, reason: 'long-gap' }
    const bridge = mainBridge().handle('sessions.reconcile', () => ok(value))
    const { controller } = await mountMain(bridge, undefined, { now: () => start + 3_600_000 })
    act(() => {
      bridge.emit('reconcile.needed', info)
    })
    await settle()
    const dialog = screen.getByRole('dialog', { name: '核对未结束的专注' })
    fireEvent.click(within(dialog).getByRole('radio', { name: name => name.startsWith('手动填写结束时间') }))
    typeTime(dialog, '结束时间', '16:43')
    expect(within(dialog).queryByRole('alert')).toBeNull()
    const apply = within(dialog).getByRole<HTMLButtonElement>('button', { name: '确定' })
    expect(apply.disabled).toBe(false)
    fireEvent.click(apply)
    await settle()
    expect(bridge.callsTo('sessions.reconcile')).toEqual([{ id: 'wss_sec', option: 'end-at', endAt: start }])
    expect(controller.state.reconcile).toBeNull()
  })
})

describe('AI 补记的专注在列表和日历上标出来', () => {
  const interval = { startAt: at('2026-11-11', '10:00'), endAt: at('2026-11-11', '10:45') }

  it('周视图的专注轨道：读屏名、data-ai，浮层里有「AI 补记」', async () => {
    const bridge = mainBridge().handle('sessions.range', () => ok([
      { intervalId: 1, sessionId: 'wss_ai', taskId: null, taskTitle: null, projectColor: null, focusTitle: '读论文', ...interval, proposalId: 'prp_1' },
      { intervalId: 2, sessionId: 'wss_own', taskId: null, taskTitle: null, projectColor: null, focusTitle: '写代码', startAt: at('2026-11-11', '13:00'), endAt: at('2026-11-11', '13:30') },
    ]))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    const ai = document.querySelector<HTMLElement>('[data-focus="1"]')!
    expect(ai.hasAttribute('data-ai')).toBe(true)
    expect(ai.getAttribute('aria-label')).toContain('AI 补记')
    expect(document.querySelector<HTMLElement>('[data-focus="2"]')!.hasAttribute('data-ai')).toBe(false)
    expect(document.querySelector<HTMLElement>('[data-focus="2"]')!.getAttribute('aria-label')).not.toContain('AI 补记')
    fireEvent.click(ai)
    await settle()
    expect(within(screen.getByRole('dialog', { name: '专注区间' })).getByText('AI 补记')).toBeTruthy()
  })

  it('专注页的历史行：AI 补记的带标记', async () => {
    const base = { endedAt: interval.endAt, durationMs: 45 * 60_000, status: 'ended' as const, taskId: null, taskTitle: null, blockId: null, reconcilePending: false }
    const bridge = mainBridge()
      .handle('focus.listItems', () => ok([]))
      .handle('focus.overview', () => ok({ today: { count: 0, durationMs: 0 }, total: { count: 0, durationMs: 0 } }))
      .handle('focus.history', () => ok({
        items: [
          { ...base, id: 'wss_ai', startedAt: interval.startAt, focusTitle: '读论文', proposalId: 'prp_1' },
          { ...base, id: 'wss_own', startedAt: at('2026-11-11', '08:00'), focusTitle: '写代码' },
        ],
        next: null,
      }))
    await mountMain(bridge, { name: 'focus' })
    const rows = [...document.querySelectorAll<HTMLElement>('.db-log-row')]
    expect(rows).toHaveLength(2)
    expect(rows[0]?.getAttribute('aria-label')).toContain('AI 补记')
    expect(rows[0]?.textContent).toContain('AI 补记')
    expect(rows[1]?.textContent).not.toContain('AI 补记')
  })
})
