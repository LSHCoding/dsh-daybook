// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, createEvent, fireEvent, screen, within } from '@testing-library/react'
import type { BlockCheck, CalendarData } from '../../../src/shared/types.ts'
import { checkBlock } from '../../../src/shared/time-rules.ts'
import { colorClass } from '../../../src/app/renderer/format.ts'
import {
  at, block, calendarBlock, disposeControllers, installDomStubs, mainBridge, mountMain, ok, prefs,
  fail, session, settle, task, taskItem, TODO_OPEN_KEY, trapUnhandled, type FakeBridge,
} from './helpers.tsx'
import { taskDetail } from './fixtures.ts'
import { timeValue } from './week-helpers.ts'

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

const CLEAN: BlockCheck = { errors: [], warnings: [], overlaps: [] }

function column(day: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`.db-week-col[data-day="${day}"]`)
  if (element === null) throw new Error(`no column for ${day}`)
  return element
}

function blockButton(id: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-block="${id}"]`)
  if (element === null) throw new Error(`no block ${id}`)
  return element
}

function quick(): HTMLElement {
  return screen.getByRole('dialog', { name: '新建' })
}

/** 浮层的标题输入框（读屏名是占位文字）。 */
function quickTitle(): HTMLInputElement {
  return within(quick()).getByRole<HTMLInputElement>('textbox')
}

/** 在时间格上单击：y 是列内的像素（07:00 起，每小时 48）。 */
function clickSlot(day: string, y: number): void {
  fireEvent.click(column(day), { clientY: y })
}

function slotY(hour: number): number {
  return (hour - 7) * 48 + 7
}

function pageHead(): HTMLElement {
  return document.querySelector<HTMLElement>('.db-pagehead')!
}

describe('周视图页头（V0.1.2 spec 5.1）', () => {
  it('标题是本周的起止，补充写年份和 ISO 周数；右侧有待办、翻周、今天、周月分段和主按钮', async () => {
    await mountMain(mainBridge(), { name: 'week', date: '2026-11-11' })
    const head = pageHead()
    expect(within(head).getByRole('heading', { name: '11 月 9 日 – 15 日' })).toBeTruthy()
    expect(head.textContent).toContain('2026 · 第 46 周')
    expect(within(head).getByRole('button', { name: /待办/ }).getAttribute('aria-pressed')).toBe('false')
    expect(within(head).getByRole('button', { name: '上一周' }).getAttribute('aria-keyshortcuts')).toBe('Meta+[')
    expect(within(head).getByRole('button', { name: '今天' })).toBeTruthy()
    expect(within(head).getByRole('button', { name: '下一周' })).toBeTruthy()
    expect(within(head).getByRole('button', { name: '周视图' }).getAttribute('aria-pressed')).toBe('true')
    expect(within(head).getByRole('button', { name: '月视图' }).getAttribute('aria-keyshortcuts')).toBe('Meta+2')
    expect(within(head).getByRole('button', { name: '安排时间' }).getAttribute('aria-keyshortcuts')).toBe('Meta+N')
  })

  it('跨月的一周写两个月；翻周、回今天、切月视图', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'week', date: '2026-11-30' })
    expect(within(pageHead()).getByRole('heading', { name: '11 月 30 日 – 12 月 6 日' })).toBeTruthy()
    fireEvent.click(within(pageHead()).getByRole('button', { name: '下一周' }))
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-12-07' })
    fireEvent.click(within(pageHead()).getByRole('button', { name: '今天' }))
    expect(controller.state.page).toEqual({ name: 'week' })
    fireEvent.click(within(pageHead()).getByRole('button', { name: '月视图' }))
    expect(controller.state.page.name).toBe('month')
  })
})

describe('周视图（C-01、C-04、5.3）', () => {
  it('七列从周一开始，今天高亮；按当周查询块', async () => {
    const bridge = mainBridge()
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    const heads = [...document.querySelectorAll('.db-week-head:first-child .db-week-day')].map(el => el.textContent)
    expect(heads).toEqual(['周一9', '周二10', '周三11', '周四12', '周五13', '周六14', '周日15'])
    expect(document.querySelector('.db-week-day.db-today')?.textContent).toBe('周三11')
    expect(document.querySelector('.db-week-day.db-today')?.getAttribute('aria-current')).toBe('date')
    expect(column('2026-11-11').querySelector('.db-now')).not.toBeNull()
    expect(bridge.callsTo('blocks.range').at(-1)).toEqual({ from: at('2026-11-09', '00:00'), to: at('2026-11-16', '00:00') })
    expect(bridge.callsTo('sessions.range').at(-1)).toEqual(bridge.callsTo('blocks.range').at(-1))
  })

  it('默认折叠凌晨；点击展开、收起时同步显示时刻和块', async () => {
    const data: CalendarData = {
      blocks: [
        calendarBlock(block({ id: 'blk_night', startAt: at('2026-11-11', '03:00'), endAt: at('2026-11-11', '04:00') })),
        calendarBlock(block({ id: 'blk_cross', startAt: at('2026-11-11', '06:30'), endAt: at('2026-11-11', '07:15') })),
      ],
      dueTasks: [],
    }
    await mountMain(mainBridge().handle('blocks.range', () => ok(data)), { name: 'week', date: '2026-11-11' })
    // 网格顶上的那个整点标签贴着顶边，不画（和原型一致）：折叠时第一个是 08:00，展开时是 01:00。
    const firstHour = () => document.querySelector('.db-hour-label:first-child')?.textContent
    const expand = screen.getByRole('button', { name: /展开 00:00–07:00/ })
    expect(expand.getAttribute('aria-expanded')).toBe('false')
    expect(expand.textContent).toContain('2 项安排或专注')
    expect(firstHour()).toBe('08:00')
    expect(document.querySelector('[data-block="blk_night"]')).toBeNull()
    expect(blockButton('blk_cross').style.top).toBe('1px')
    fireEvent.click(expand)
    const collapse = screen.getByRole('button', { name: /收起 00:00–07:00/ })
    expect(collapse.getAttribute('aria-expanded')).toBe('true')
    expect(firstHour()).toBe('01:00')
    expect(blockButton('blk_night').style.top).toBe(`${3 * 48 + 1}px`)
    expect(blockButton('blk_cross').style.top).toBe(`${6.5 * 48 + 1}px`)
    fireEvent.click(collapse)
    expect(firstHour()).toBe('08:00')
    expect(document.querySelector('[data-block="blk_night"]')).toBeNull()
  })

  it('专注在右侧窄轨道里，不再切计划块：计划占满，专注只有一条；点轨道出浮层，浮层里打开所属任务', async () => {
    const day = '2026-11-11'
    const item = calendarBlock(block({ id: 'blk_test', startAt: at(day, '13:00'), endAt: at(day, '14:00') }), { taskTitle: '计划事项' })
    const bridge = mainBridge()
      .handle('tasks.detail', () => ok(taskDetail(task({ id: 'tsk_focus' }))))
      .handle('blocks.range', () => ok({ blocks: [item], dueTasks: [] }))
      .handle('sessions.range', () => ok([{
        intervalId: 1, sessionId: 'ses_1', taskId: 'tsk_focus', taskTitle: '实际事项', projectColor: null,
        startAt: at(day, '13:30'), endAt: at(day, '14:30'),
      }]))
    const { controller } = await mountMain(bridge, { name: 'week', date: day })
    const plan = [...column(day).querySelectorAll<HTMLElement>('[data-block="blk_test"]')]
    const traces = [...column(day).querySelectorAll<HTMLElement>('[data-focus="1"]')]
    expect(plan).toHaveLength(1)
    expect(plan[0]?.hasAttribute('data-cols')).toBe(false)
    expect(plan[0]?.querySelector('.db-block-title')?.textContent).toBe('计划事项 13:00')
    expect(traces).toHaveLength(1)
    expect(traces[0]?.classList.contains('db-trace')).toBe(true)
    expect(traces[0]?.getAttribute('tabindex')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '13:30–14:30 · 专注 · 实际事项' }))
    const pop = screen.getByRole('dialog', { name: '专注区间' })
    expect(within(pop).getByText('实际事项')).toBeTruthy()
    fireEvent.click(within(pop).getByRole('button', { name: '打开任务' }))
    await settle()
    expect(controller.state.taskDialog?.id).toBe('tsk_focus')
  })

  it('点独立专注的轨道：浮层里「打开专注记录」查看区间并编辑标题，保存后轨道的读屏名跟着变', async () => {
    const day = '2026-11-11'
    const interval = { startAt: at(day, '10:00'), endAt: at(day, '10:45') }
    let value = session({ taskId: null, blockId: null, startedAt: interval.startAt, endedAt: interval.endAt, intervals: [interval] })
    const bridge = mainBridge()
      .handle('sessions.range', () => ok([{
        intervalId: 1, sessionId: value.id, taskId: null, taskTitle: null, projectColor: null,
        focusTitle: value.focusTitle ?? null, ...interval,
      }]))
      .handle('sessions.detail', () => ok({ session: value, taskTitle: null, projectName: null, entries: [] }))
      .handle('sessions.rename', ({ title }) => {
        value = { ...value, focusTitle: title === '' ? null : title }
        return ok(value)
      })
    await mountMain(bridge, { name: 'week', date: day })
    const trace = screen.getByRole('button', { name: '10:00–10:45 · 专注 · 独立专注' })
    expect(trace.hasAttribute('data-standalone')).toBe(true)
    fireEvent.click(trace)
    fireEvent.click(within(screen.getByRole('dialog', { name: '专注区间' })).getByRole('button', { name: '打开专注记录' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '独立专注' })
    expect(within(dialog).getByText('运行区间')).toBeTruthy()
    expect(bridge.callsTo('sessions.detail')).toEqual([{ id: value.id }])

    fireEvent.click(within(dialog).getByRole('button', { name: '编辑标题' }))
    const input = within(dialog).getByRole<HTMLInputElement>('textbox', { name: '专注标题' })
    expect(input.value).toBe('')
    fireEvent.change(input, { target: { value: '读论文' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('sessions.rename')).toEqual([{ id: value.id, title: '读论文' }])
    expect(screen.getByRole('button', { name: '10:00–10:45 · 专注 · 读论文 · 独立专注' })).toBeTruthy()

    const renamed = screen.getByRole('dialog', { name: '读论文' })
    fireEvent.click(within(renamed).getByRole('button', { name: '编辑标题' }))
    fireEvent.change(within(renamed).getByRole('textbox', { name: '专注标题' }), { target: { value: '临时草稿' } })
    fireEvent.click(within(renamed).getByRole('button', { name: '取消' }))
    expect(bridge.callsTo('sessions.rename')).toHaveLength(1)

    fireEvent.click(within(renamed).getByRole('button', { name: '编辑标题' }))
    fireEvent.change(within(renamed).getByRole('textbox', { name: '专注标题' }), { target: { value: '' } })
    fireEvent.click(within(renamed).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('sessions.rename').at(-1)).toEqual({ id: value.id, title: '' })
    expect(screen.getByRole('button', { name: '10:00–10:45 · 专注 · 独立专注' })).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('dialog', { name: '独立专注' }), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('归了项目的独立专注：轨道用项目颜色，读屏名和浮层写项目名', async () => {
    const day = '2026-11-11'
    const bridge = mainBridge().handle('sessions.range', () => ok([{
      intervalId: 1, sessionId: 'wss_solo', taskId: null, taskTitle: null, projectName: '阅读', projectColor: 5,
      startAt: at(day, '10:00'), endAt: at(day, '10:45'),
    }]))
    await mountMain(bridge, { name: 'week', date: day })
    const trace = screen.getByRole('button', { name: '10:00–10:45 · 专注 · 阅读' })
    expect(trace.hasAttribute('data-standalone')).toBe(false)
    expect(trace.classList.contains('db-pc-5')).toBe(true)
    fireEvent.click(trace)
    const pop = screen.getByRole('dialog', { name: '专注区间' })
    expect(pop.querySelector('.db-block-pop-project')?.textContent).toContain('· 阅读')
    expect(within(pop).getByRole('button', { name: '打开专注记录' })).toBeTruthy()
  })

  it('正在计时的轨道是绿色并带「计时中」小牌；待核对的轨道画到最后活动，之后一段空心，小牌写「待核对」，浮层里有「去核对」', async () => {
    const day = '2026-11-11'
    const running = session({ taskId: null, blockId: null, status: 'running', startedAt: at(day, '09:00'), endedAt: null, intervals: [{ startAt: at(day, '09:00'), endAt: null }] })
    const range = [{
      intervalId: 7, sessionId: running.id, taskId: null, taskTitle: null, projectColor: null, startAt: at(day, '09:00'), endAt: null,
    }]
    const bridge = mainBridge()
      .handle('sessions.range', () => ok(range))
      .handle('sessions.current', () => ok({ session: running, taskTitle: null, projectName: null }))
    await mountMain(bridge, { name: 'week', date: day })
    const trace = document.querySelector<HTMLElement>('[data-focus="7"]')!
    expect(trace.hasAttribute('data-running')).toBe(true)
    expect(trace.getAttribute('aria-label')).toBe('09:00–计时中 · 专注 · 独立专注')
    expect(within(column(day)).getByText('计时中')).toBeTruthy()
    expect(column(day).querySelector('.db-trace-gap')).toBeNull()
    cleanup()
    disposeControllers()

    const waiting = session({ ...running, reconcilePending: true, lastActivityAt: at(day, '09:40') })
    // sessions.range 对待核对的未结束区间直接把 endAt 换成最后活动时间（见 domain/sessions.ts 的 range），不再是 null
    const reconcileBridge = mainBridge()
      .handle('sessions.range', () => ok(range.map(interval => ({ ...interval, endAt: at(day, '09:40') }))))
      .handle('sessions.current', () => ok({ session: waiting, taskTitle: null, projectName: null }))
      .handle('sessions.pendingReconcile', () => ok({ session: waiting, taskTitle: null, lastActivityAt: at(day, '09:40'), gapMs: 20 * 60_000, reason: 'long-gap' }))
    const { controller } = await mountMain(reconcileBridge, { name: 'week', date: day })
    const stale = document.querySelector<HTMLElement>('[data-focus="7"]')!
    expect(stale.hasAttribute('data-reconcile')).toBe(true)
    expect(stale.style.height).toBe(`${(40 / 60) * 48}px`)
    expect(column(day).querySelector('.db-trace-gap')).not.toBeNull()
    expect(within(column(day)).getByText('待核对')).toBeTruthy()
    fireEvent.click(stale)
    const pop = screen.getByRole('dialog', { name: '专注区间' })
    expect(within(pop).getByText('09:40 后没有活动，时长先算到这里')).toBeTruthy()
    fireEvent.click(within(pop).getByRole('button', { name: '去核对' }))
    await settle()
    expect(controller.state.reconcile).not.toBeNull()
  })

  it('拖选同一天的空白时段，以 15 分钟为单位出虚线选区和快速新建浮层；取消不新建，随后的 click 不再开一个', async () => {
    const day = '2026-11-12'
    const { controller } = await mountMain(mainBridge(), { name: 'week', date: day })
    const grid = column(day)
    Object.defineProperty(grid, 'setPointerCapture', { value: () => {} })
    const mouse = { pointerId: 1, pointerType: 'mouse', button: 0 }
    fireEvent.pointerDown(grid, { ...mouse, clientY: 301 })
    fireEvent.pointerMove(grid, { ...mouse, clientY: 370 })
    expect(grid.querySelector('.db-week-selection')?.textContent).toBe('13:15 – 14:45')
    fireEvent.pointerCancel(grid, mouse)
    expect(grid.querySelector('.db-week-selection')).toBeNull()
    expect(screen.queryByRole('dialog', { name: '新建' })).toBeNull()
    fireEvent.pointerDown(grid, { ...mouse, clientY: 370 })
    fireEvent.pointerMove(grid, { ...mouse, clientY: 301 })
    fireEvent.pointerUp(grid, { ...mouse, clientY: 301 })
    fireEvent.click(grid, { clientY: 301 })
    expect(controller.state.taskForm).toBeNull()
    expect(controller.state.blockDialog).toBeNull()
    expect(grid.querySelector('.db-week-selection')?.textContent).toBe('13:15 – 14:45')
    expect(within(quick()).getByText('11-12 周四 · 13:15–14:45 · 1 小时 30 分')).toBeTruthy()
    expect(document.activeElement).toBe(quickTitle())
  })

  it('有浮层或选区时，第一次点空白只关闭，不新建；再点才新建', async () => {
    await mountMain(mainBridge(), { name: 'week', date: '2026-11-11' })
    const mouse = { pointerId: 1, pointerType: 'mouse', button: 0 }
    clickSlot('2026-11-12', slotY(9.5))
    expect(quick()).toBeTruthy()
    const other = column('2026-11-13')
    Object.defineProperty(other, 'setPointerCapture', { value: () => {} })
    fireEvent.pointerDown(other, { ...mouse, clientY: 100 })
    fireEvent.mouseDown(other)
    fireEvent.pointerUp(other, { ...mouse, clientY: 100 })
    fireEvent.click(other, { clientY: 100 })
    expect(screen.queryByRole('dialog', { name: '新建' })).toBeNull()
    expect(document.querySelector('.db-week-selection')).toBeNull()
    clickSlot('2026-11-13', 100)
    expect(quick()).toBeTruthy()
  })

  it('块：任务块带项目色、日常块斜纹、AI 来源有 ✦、过期和归档写在读屏名里', async () => {
    const data: CalendarData = {
      blocks: [
        calendarBlock(block({ id: 'blk_task', taskId: 'tsk_1', startAt: at('2026-11-10', '09:00'), endAt: at('2026-11-10', '11:00') }), {
          taskTitle: '评价标准', projectColor: 2, projectName: '评测项目', overdue: true,
        }),
        calendarBlock(block({ id: 'blk_busy', kind: 'routine', title: '周会', startAt: at('2026-11-09', '10:00'), endAt: at('2026-11-09', '11:30') })),
        calendarBlock(block({ id: 'blk_ai', taskId: 'tsk_2', source: 'ai', startAt: at('2026-11-12', '14:00'), endAt: at('2026-11-12', '15:00') }), {
          taskTitle: '实现对照', archived: true,
        }),
      ],
      dueTasks: [],
    }
    const bridge = mainBridge().handle('blocks.range', () => ok(data))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    const taskBlock = blockButton('blk_task')
    expect(taskBlock.classList.contains(colorClass(2))).toBe(true)
    expect(taskBlock.getAttribute('aria-label')).toBe('09:00–11:00 · 评价标准 · 评测项目 · 已过期')
    expect(taskBlock.getAttribute('title')).toBe(taskBlock.getAttribute('aria-label'))
    expect(taskBlock.style.top).toBe(`${(9 - 7) * 48 + 1}px`)
    expect(taskBlock.style.height).toBe(`${2 * 48 - 2}px`)
    expect(taskBlock.querySelector('.db-block-time')?.textContent).toBe('09:00')
    const busy = blockButton('blk_busy')
    expect(busy.classList.contains('db-block-routine')).toBe(true)
    expect(within(busy).getByText('周会')).toBeTruthy()
    expect(within(busy).queryByText('日常')).toBeNull()
    expect(busy.getAttribute('aria-label')).toBe('10:00–11:30 · 周会 · 日常')
    const ai = blockButton('blk_ai')
    expect(ai.hasAttribute('data-ai')).toBe(true)
    expect(ai.querySelector('.db-block-ai')).not.toBeNull()
    expect(ai.classList.contains('db-block-archived')).toBe(true)
    expect(ai.getAttribute('aria-label')).toBe('14:00–15:00 · 实现对照 · AI · 已归档')
  })

  it('已完成任务的块带 data-done，读屏名补「已完成」', async () => {
    const data: CalendarData = {
      blocks: [calendarBlock(block({ id: 'blk_d', taskId: 'tsk_d', startAt: at('2026-11-10', '09:00'), endAt: at('2026-11-10', '10:00') }), { taskTitle: '写完', taskStatus: 'done' })],
      dueTasks: [],
    }
    await mountMain(mainBridge().handle('blocks.range', () => ok(data)), { name: 'week', date: '2026-11-11' })
    const done = blockButton('blk_d')
    expect(done.hasAttribute('data-done')).toBe(true)
    expect(done.getAttribute('aria-label')).toBe('09:00–10:00 · 写完 · 已完成')
  })

  it('块高不到 16px 只写一行标题、不带时间（data-tiny），完整时段在读屏名里', async () => {
    const data: CalendarData = {
      blocks: [calendarBlock(block({ id: 'blk_tiny', startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '09:15') }), { taskTitle: '很短的事' })],
      dueTasks: [],
    }
    await mountMain(mainBridge().handle('blocks.range', () => ok(data)), { name: 'week', date: '2026-11-11' })
    expect(blockButton('blk_tiny').hasAttribute('data-tiny')).toBe(true)
    expect(blockButton('blk_tiny').textContent).toBe('很短的事')
    expect(blockButton('blk_tiny').getAttribute('aria-label')).toBe('09:00–09:15 · 很短的事')
  })

  it('重叠的块并排（--col / --cols），都能点到，点开的是贴着块的详情浮层', async () => {
    const data: CalendarData = {
      blocks: [
        calendarBlock(block({ id: 'blk_a', startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '10:00') })),
        calendarBlock(block({ id: 'blk_b', startAt: at('2026-11-11', '09:30'), endAt: at('2026-11-11', '10:30') })),
      ],
      dueTasks: [],
    }
    const bridge = mainBridge().handle('blocks.range', () => ok(data))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    expect(blockButton('blk_a').hasAttribute('data-cols')).toBe(true)
    expect(blockButton('blk_a').style.getPropertyValue('--col')).toBe('0')
    expect(blockButton('blk_a').style.getPropertyValue('--cols')).toBe('2')
    expect(blockButton('blk_b').style.getPropertyValue('--col')).toBe('1')
    bridge.handle('blocks.get', ({ id }) => ok({ block: data.blocks.find(item => item.block.id === id)!, changes: [], sessions: [] }))
    fireEvent.click(blockButton('blk_b'))
    await settle()
    expect(screen.getByRole('dialog', { name: '时间块' })).toBeTruthy()
    expect(bridge.callsTo('blocks.get')).toEqual([{ id: 'blk_b' }])
    expect(blockButton('blk_b').getAttribute('aria-expanded')).toBe('true')
  })

  it('并排放不下的收成最右一列的「+N」：点开列出，点一项换成块详情，Esc 先回列表（焦点在那一项）再关（焦点回「+N」）', async () => {
    const day = '2026-11-12'
    const blocks = ['a', 'b', 'c', 'd'].map((key, index) => calendarBlock(
      block({ id: `blk_${key}`, startAt: at(day, '14:00'), endAt: at(day, `15:${index === 3 ? '30' : '00'}`) }),
      { taskTitle: `任务${key}` },
    ))
    const bridge = mainBridge()
      .handle('blocks.range', () => ok({ blocks, dueTasks: [] }))
      .handle('blocks.get', ({ id }) => ok({ block: blocks.find(item => item.block.id === id)!, changes: [], sessions: [] }))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    // 日列宽读不到（jsdom）时按紧凑档的 94 算：未来的日子最多 2 列，其余收进「+N」。
    expect(column(day).querySelectorAll('.db-block:not(.db-block-more)')).toHaveLength(1)
    const more = within(column(day)).getByRole('button', { name: /还有 3 个并排放不下的安排/ })
    expect(more.textContent).toBe('+3')
    expect(more.getAttribute('aria-haspopup')).toBe('dialog')
    fireEvent.click(more)
    const list = screen.getByRole('dialog', { name: /并排放不下的 3 个安排/ })
    expect(more.getAttribute('aria-expanded')).toBe('true')
    expect(within(list).getByText('11-12 周四 · 并排放不下的 3 个安排')).toBeTruthy()
    const items = within(list).getAllByRole('button')
    expect(items).toHaveLength(3)
    expect(document.activeElement).toBe(items[0])
    fireEvent.click(items[1]!)
    await settle()
    const detail = screen.getByRole('dialog', { name: '时间块' })
    expect(within(detail).getByRole('button', { name: '回到 11-12 周四 的安排' })).toBeTruthy()
    fireEvent.keyDown(detail, { key: 'Escape' })
    await settle()
    const back = screen.getByRole('dialog', { name: /并排放不下的 3 个安排/ })
    expect(document.activeElement).toBe(within(back).getAllByRole('button')[1])
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('dialog')).toBeNull()
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10)
    })
    expect(document.activeElement).toBe(more)
  })

  it('顶部一行显示当天截止的任务：旗标、过期红、已完成对勾；点一项打开任务', async () => {
    const data: CalendarData = {
      blocks: [],
      dueTasks: [
        { taskId: 'tsk_due', title: '整理结果', dueDate: '2026-11-13', status: 'todo', projectColor: 1, overdue: false },
        { taskId: 'tsk_late', title: '提交草稿', dueDate: '2026-11-10', status: 'doing', projectColor: null, overdue: true },
        { taskId: 'tsk_done', title: '写完报告', dueDate: '2026-11-12', status: 'done', projectColor: null, overdue: false },
        { taskId: 'tsk_today', title: '今天交', dueDate: '2026-11-11', status: 'todo', projectColor: null, overdue: false },
      ],
    }
    const bridge = mainBridge().handle('tasks.detail', () => ok(taskDetail(task({ id: 'tsk_due' })))).handle('blocks.range', () => ok(data))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    const cells = [...document.querySelectorAll('.db-week-dues .db-week-due-cell')]
    expect(cells).toHaveLength(7)
    expect(cells[4]?.textContent).toBe('整理结果')
    expect(cells[1]?.textContent).toBe('提交草稿')
    const late = within(cells[1] as HTMLElement).getByRole('button', { name: '提交草稿（已过期）' })
    expect(late.getAttribute('data-tone')).toBe('overdue')
    expect(within(cells[2] as HTMLElement).getByRole('button', { name: '今天交（今天截止）' }).getAttribute('data-tone')).toBe('today')
    expect(within(cells[3] as HTMLElement).getByRole('button', { name: '写完报告（已完成）' }).hasAttribute('data-done')).toBe(true)
    fireEvent.click(within(cells[4] as HTMLElement).getByRole('button'))
    await settle()
    expect(controller.state.taskDialog?.id).toBe('tsk_due')
  })

  it('一天超过 2 项截止：第一项加「+N 项」，点开浮层列出当天全部', async () => {
    const dueTasks = ['甲', '乙', '丙'].map((title, index) => ({
      taskId: `tsk_${index}`, title, dueDate: '2026-11-13', status: 'todo' as const, projectColor: null, overdue: false,
    }))
    const bridge = mainBridge().handle('blocks.range', () => ok({ blocks: [], dueTasks }))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    const cell = document.querySelectorAll<HTMLElement>('.db-week-dues .db-week-due-cell')[4]!
    expect(within(cell).getAllByRole('button').map(button => button.textContent)).toEqual(['甲', '+2 项'])
    fireEvent.click(within(cell).getByRole('button', { name: '+2 项' }))
    const list = screen.getByRole('dialog', { name: '11-13 周五 的截止' })
    expect(within(list).getAllByRole('button').map(button => button.textContent)).toEqual(['甲', '乙', '丙'])
  })

  it('跨过午夜（或换了时区）：重新读任务和日历，「已过期」按新的今天由主进程重算', async () => {
    let clock = at('2026-11-11', '23:59')
    let reads = 0
    const bridge = mainBridge().handle('blocks.range', () => {
      reads += 1
      return ok({ blocks: [], dueTasks: [] })
    })
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' }, { now: () => clock })
    const before = reads
    expect(controller.state.today).toBe('2026-11-11')
    // 同一天里再核对一次：什么都不重读
    act(() => {
      controller.setTimeZone(controller.state.tz)
    })
    await settle()
    expect(reads).toBe(before)
    clock = at('2026-11-12', '00:01')
    act(() => {
      controller.setTimeZone(controller.state.tz)
    })
    await settle()
    expect(controller.state.today).toBe('2026-11-12')
    // 侧栏为了算今天、7 天的计数也会读一次 blocks.range
    expect(reads).toBe(before + 2)
  })

  it('换时区后跨日的块按天分成两段并标「跨日」', async () => {
    // 上海 12:30–13:30 在纽约是前一天 23:30 到当天 00:30（7.4）。
    const data: CalendarData = {
      blocks: [calendarBlock(block({ id: 'blk_x', startAt: at('2026-11-11', '12:30'), endAt: at('2026-11-11', '13:30') }), { taskTitle: '跨日的块' })],
      dueTasks: [],
    }
    const bridge = mainBridge().handle('blocks.range', () => ok(data))
    const { controller } = await mountMain(bridge)
    act(() => {
      controller.setTimeZone('America/New_York')
      controller.navigate({ name: 'week', date: '2026-11-11' })
    })
    await settle()
    // 现在是上海 11-11 10:00，纽约还是 11-10：今天跟着时区换。
    expect(controller.state.today).toBe('2026-11-10')
    expect(document.querySelector('.db-week-day.db-today')?.textContent).toBe('周二10')
    fireEvent.click(screen.getByRole('button', { name: /展开 00:00–07:00/ }))
    const parts = [...document.querySelectorAll<HTMLElement>('[data-block="blk_x"]')]
    expect(parts).toHaveLength(2)
    expect(parts.map(part => part.closest<HTMLElement>('.db-week-col')?.dataset.day)).toEqual(['2026-11-10', '2026-11-11'])
    for (const part of parts) expect(part.getAttribute('aria-label')).toContain('跨日')
  })
})

describe('快速新建（V0.1.2 spec 5.1）', () => {
  function create(bridge: FakeBridge): FakeBridge {
    return bridge
      .handle('blocks.create', ({ draft }) => ok(block({ ...draft, id: 'blk_new' })))
      .handle('tasks.create', ({ title }) => ok(task({ id: 'tsk_new', title })))
      .handle('blocks.remove', () => ok({}))
      .handle('tasks.remove', () => ok({ movedEntries: 0, entriesTo: { kind: 'inbox' } }))
  }
  const TODO = task({ id: 'tsk_todo', title: '明确评价标准', dueDate: '2026-11-13' })

  it('点空白按 30 分钟取整、长 1 小时：输入新标题回车，tasks.create 带这一段计划；气泡带「撤销」，撤销移除这个任务', async () => {
    const bridge = create(mainBridge())
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    clickSlot('2026-11-12', slotY(9.5))
    expect(within(quick()).getByText('11-12 周四 · 09:30–10:30 · 1 小时')).toBeTruthy()
    expect(within(quick()).getByRole('button', { name: '新建' }).hasAttribute('disabled')).toBe(true)
    fireEvent.change(quickTitle(), { target: { value: '整理会议纪要' } })
    fireEvent.keyDown(quickTitle(), { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('tasks.create')).toEqual([{
      title: '整理会议纪要', projectId: null, schedule: { startAt: at('2026-11-12', '09:30'), endAt: at('2026-11-12', '10:30'), acceptOverlap: false },
    }])
    expect(screen.queryByRole('dialog', { name: '新建' })).toBeNull()
    expect(screen.getByText('已新建任务「整理会议纪要」，安排在 11-12 周四 09:30–10:30')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await settle()
    expect(bridge.callsTo('tasks.remove')).toEqual([{ id: 'tsk_new' }])
  })

  it('点一个已有任务再点「安排」：blocks.create 带这个任务；⌘Z 触发撤销，撤销移除这一块', async () => {
    const bridge = create(mainBridge().handle('tasks.list', () => ok([taskItem(TODO, { projectColor: 1 }), taskItem(task({ id: 'tsk_other', title: '别的事' }))])))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    clickSlot('2026-11-12', slotY(14))
    fireEvent.click(within(quick()).getByRole('option', { name: /明确评价标准/ }))
    expect(quickTitle().value).toBe('明确评价标准')
    fireEvent.click(within(quick()).getByRole('button', { name: '安排' }))
    await settle()
    expect(bridge.callsTo('blocks.create')).toEqual([{
      acceptOverlap: false,
      draft: { kind: 'task', taskId: 'tsk_todo', title: '', startAt: at('2026-11-12', '14:00'), endAt: at('2026-11-12', '15:00'), note: '' },
    }])
    expect(screen.getByText('已安排「明确评价标准」：11-12 周四 14:00–15:00')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', metaKey: true })
    await settle()
    expect(bridge.callsTo('blocks.remove')).toEqual([{ id: 'blk_new' }])
  })

  it('输入即在「安排已有任务」里过滤，最多 3 条', async () => {
    const items = ['甲方案', '乙方案', '丙方案', '丁方案', '戊计划'].map(title => taskItem(task({ title })))
    await mountMain(create(mainBridge().handle('tasks.list', () => ok(items))), { name: 'week', date: '2026-11-11' })
    clickSlot('2026-11-12', slotY(9))
    expect(within(quick()).getAllByRole('option')).toHaveLength(3)
    fireEvent.change(quickTitle(), { target: { value: '计划' } })
    expect(within(quick()).getAllByRole('option').map(option => option.textContent)).toEqual(['戊计划'])
  })

  it('切到「日常」：占位变了、候选列表隐藏，回车建 busy 块', async () => {
    const bridge = create(mainBridge())
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    clickSlot('2026-11-12', slotY(15))
    fireEvent.click(within(quick()).getByRole('button', { name: '日常' }))
    expect(within(quick()).queryByRole('listbox')).toBeNull()
    expect(quickTitle().placeholder).toBe('日常，例如：午饭')
    fireEvent.change(quickTitle(), { target: { value: '周会' } })
    fireEvent.keyDown(quickTitle(), { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('blocks.create')[0]?.draft).toMatchObject({ kind: 'routine', taskId: null, title: '周会', startAt: at('2026-11-12', '15:00') })
  })

  it('选区和已有安排重叠：橙色提示列出冲突，主按钮换成「仍然新建」，回车只把焦点交给它，再按一次才创建', async () => {
    const data: CalendarData = {
      blocks: [calendarBlock(block({ id: 'blk_old', kind: 'routine', title: '团队周会', startAt: at('2026-11-12', '09:30'), endAt: at('2026-11-12', '10:30') }))],
      dueTasks: [],
    }
    const bridge = create(mainBridge().handle('blocks.range', () => ok(data)))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    clickSlot('2026-11-12', slotY(9.5))
    expect(within(quick()).getByText('和已有安排重叠：')).toBeTruthy()
    expect(quick().textContent).toContain('「团队周会 09:30–10:30」')
    fireEvent.change(quickTitle(), { target: { value: '写周报' } })
    const anyway = within(quick()).getByRole('button', { name: '仍然新建' })
    fireEvent.keyDown(quickTitle(), { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('tasks.create')).toEqual([])
    expect(document.activeElement).toBe(anyway)
    expect(within(quick()).getByText(/再按一次回车/)).toBeTruthy()
    fireEvent.keyDown(quickTitle(), { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('tasks.create')[0]?.schedule?.acceptOverlap).toBe(true)
  })

  it('「更多选项…」：已选任务或日常带着选区的日期和起止打开完整表单；新标题交给新建任务表单', async () => {
    const bridge = create(mainBridge().handle('tasks.list', () => ok([taskItem(TODO)]))).handle('blocks.check', () => ok(CLEAN))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    clickSlot('2026-11-12', slotY(9.5))
    fireEvent.click(within(quick()).getByRole('option', { name: /明确评价标准/ }))
    fireEvent.click(within(quick()).getByRole('button', { name: '更多选项…' }))
    await settle()
    const form = screen.getByRole('dialog', { name: '安排时间' })
    expect(within(form).getByRole('combobox', { name: '任务' }).textContent).toContain('明确评价标准')
    expect(timeValue(form, '开始')).toBe('09:30')
    expect(timeValue(form, '结束')).toBe('10:30')
    expect(within(form).getByRole('combobox', { name: '日期' }).textContent).toContain('11-12')
    expect(screen.queryByRole('dialog', { name: '新建' })).toBeNull()
    fireEvent.keyDown(form, { key: 'Escape' })
    await settle()

    clickSlot('2026-11-12', slotY(16))
    fireEvent.change(quickTitle(), { target: { value: '新想法' } })
    fireEvent.click(within(quick()).getByRole('button', { name: '更多选项…' }))
    expect(controller.state.taskForm).toMatchObject({ title: '新想法', schedule: { date: '2026-11-12', startMin: 16 * 60, endMin: 17 * 60 } })
  })

  it('「安排时间」按钮预填下一个整点；23 点之后是第二天 00:00（凌晨自动展开，不预填已经开始的时段）', async () => {
    const clock = { now: at('2026-11-11', '15:30') }
    await mountMain(mainBridge(), { name: 'week', date: '2026-11-11' }, { now: () => clock.now })
    fireEvent.click(within(pageHead()).getByRole('button', { name: '安排时间' }))
    expect(within(quick()).getByText('11-11 周三 · 16:00–17:00 · 1 小时')).toBeTruthy()
    fireEvent.click(within(quick()).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog', { name: '新建' })).toBeNull()

    clock.now = at('2026-11-11', '23:30')
    fireEvent.click(within(pageHead()).getByRole('button', { name: '安排时间' }))
    expect(within(quick()).getByText('11-12 周四 · 00:00–01:00 · 1 小时')).toBeTruthy()
    expect(screen.getByRole('button', { name: /收起 00:00–07:00/ })).toBeTruthy()
    expect(column('2026-11-12').querySelector('.db-week-selection')?.textContent).toBe('00:00 – 01:00')
  })

  it('⌘N 打开快速新建（周视图里不开新建任务表单）', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'week', date: '2026-11-11' })
    fireEvent.keyDown(window, { key: 'n', code: 'KeyN', metaKey: true })
    expect(quick()).toBeTruthy()
    expect(controller.state.taskForm).toBeNull()
  })

  it('翻到不含今天的一周、第一天午夜切夏令时：预填切换后的时刻，选中的任务可以直接安排（C28）', async () => {
    const tz = 'America/Havana'
    const todo = task({ id: 'tsk_todo', title: '明确评价标准' })
    const bridge = create(mainBridge()
      .handle('prefs.get', () => ok(prefs({ weekStart: 0 })))
      .handle('tasks.list', () => ok([taskItem(todo)])))
      // 和主进程同一份规则：起止被推到同一刻时报「结束时间必须晚于开始时间」，保存不了。
      .handle('blocks.create', ({ draft }) => {
        const { errors } = checkBlock({
          kind: draft.kind, taskId: draft.taskId, title: draft.title, startAt: draft.startAt, endAt: draft.endAt, tz,
          task: { exists: true, archived: false, done: false, dueDate: null }, existing: [],
        })
        return errors.length === 0 ? ok(block({ ...draft, id: 'blk_new' })) : { ok: false, error: { code: 'daybook/block/invalid-range' } }
      })
    const { controller } = await mountMain(bridge, undefined, { now: () => at('2026-03-04', '23:30', tz) })
    act(() => {
      controller.setTimeZone(tz)
      controller.navigate({ name: 'week', date: '2026-03-08' })
    })
    await settle()
    expect(document.querySelector('.db-week-col')?.getAttribute('data-day')).toBe('2026-03-08')
    act(() => {
      controller.selectTodo('tsk_todo')
    })
    fireEvent.click(within(pageHead()).getByRole('button', { name: '安排时间' }))
    expect(within(quick()).getByText('03-08 周日 · 01:00–02:00 · 1 小时')).toBeTruthy()
    expect(quickTitle().value).toBe('明确评价标准')
    fireEvent.click(within(quick()).getByRole('button', { name: '安排' }))
    await settle()
    expect(bridge.callsTo('blocks.create')).toHaveLength(1)
    expect(bridge.callsTo('blocks.create')[0]?.draft).toMatchObject({ startAt: at('2026-03-08', '01:00', tz), endAt: at('2026-03-08', '02:00', tz) })
    expect(screen.queryByRole('dialog', { name: '新建' })).toBeNull()
    expect(controller.state.selectedTodo).toBeNull()
  })

  it('翻到不含今天的普通一周：「安排时间」放在这一周的第一天，时刻是下一个整点', async () => {
    await mountMain(mainBridge(), { name: 'week', date: '2026-11-25' }, { now: () => at('2026-11-11', '15:30') })
    fireEvent.click(within(pageHead()).getByRole('button', { name: '安排时间' }))
    expect(within(quick()).getByText('11-23 周一 · 16:00–17:00 · 1 小时')).toBeTruthy()
  })
})

describe('待办栏（V0.1.2 spec 5.1）', () => {
  const todo = task({ id: 'tsk_todo', title: '明确评价标准', dueDate: '2026-11-13' })
  const other = task({ id: 'tsk_other', title: '整理访谈', dueDate: '2026-11-11' })

  function todoBridge(items = [taskItem(todo, { daysUntilDue: 2 }), taskItem(other, { projectName: '访谈项目' })]): FakeBridge {
    return mainBridge()
      .handle('tasks.list', () => ok(items))
      .handle('blocks.create', ({ draft }) => ok(block({ ...draft, id: 'blk_new' })))
      .handle('blocks.remove', () => ok({}))
  }

  it('宽窗口默认显示；页头「待办 N」和 ⇧⌘T 开关，开着时 aria-pressed；开合记在本机，下次启动沿用', async () => {
    const { controller } = await mountMain(todoBridge(), { name: 'week', date: '2026-11-11' }, { todoOpen: null })
    expect(document.querySelector('.db-todo')).not.toBeNull()
    const toggle = within(pageHead()).getByRole('button', { name: /待办/ })
    expect(toggle.textContent).toBe('待办2')
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(toggle)
    expect(document.querySelector('.db-todo')).toBeNull()
    expect(globalThis.localStorage.getItem(TODO_OPEN_KEY)).toBe('0')
    fireEvent.keyDown(window, { key: 'T', code: 'KeyT', metaKey: true, shiftKey: true })
    expect(controller.state.todoOpen).toBe(true)
    expect(document.querySelector('.db-todo')).not.toBeNull()
    expect(globalThis.localStorage.getItem(TODO_OPEN_KEY)).toBe('1')
    fireEvent.keyDown(window, { key: 'T', code: 'KeyT', metaKey: true, shiftKey: true })
    expect(document.querySelector('.db-todo')).toBeNull()
    cleanup()
    disposeControllers()
    // 重启：沿用本机记下的「收起」。
    await mountMain(todoBridge(), { name: 'week', date: '2026-11-11' }, { todoOpen: 'keep' })
    expect(document.querySelector('.db-todo')).toBeNull()
  })

  it('运行中跨过 1080 断点：变窄时收起（不改记下的选择），变宽时回到记下的选择', async () => {
    const original = window.matchMedia
    let narrow = false
    const listeners = new Set<() => void>()
    window.matchMedia = ((query: string) => ({
      get matches() {
        return query === '(max-width: 1079px)' && narrow
      },
      media: query,
      addEventListener: (_: string, listener: () => void) => {
        listeners.add(listener)
      },
      removeEventListener: (_: string, listener: () => void) => {
        listeners.delete(listener)
      },
    })) as unknown as typeof window.matchMedia
    const resize = (next: boolean): void => {
      narrow = next
      act(() => {
        for (const listener of listeners) listener()
      })
    }
    try {
      const { controller } = await mountMain(todoBridge(), { name: 'week', date: '2026-11-11' }, { todoOpen: '1' })
      expect(controller.state.todoOpen).toBe(true)
      resize(true)
      expect(controller.state.todoOpen).toBe(false)
      expect(globalThis.localStorage.getItem(TODO_OPEN_KEY)).toBe('1')
      resize(false)
      expect(controller.state.todoOpen).toBe(true)
    } finally {
      window.matchMedia = original
    }
  })

  it('紧凑档（宽 < 1080）启动时待办栏收着，在那里开合不改记下的选择', async () => {
    const original = window.matchMedia
    window.matchMedia = ((query: string) => ({ matches: query === '(max-width: 1079px)', media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
    try {
      const { controller } = await mountMain(todoBridge(), { name: 'week', date: '2026-11-11' }, { todoOpen: '1' })
      expect(controller.state.todoOpen).toBe(false)
      fireEvent.click(within(pageHead()).getByRole('button', { name: /待办/ }))
      expect(controller.state.todoOpen).toBe(true)
      expect(globalThis.localStorage.getItem(TODO_OPEN_KEY)).toBe('1')
      fireEvent.keyDown(window, { key: 'T', code: 'KeyT', metaKey: true, shiftKey: true })
      expect(globalThis.localStorage.getItem(TODO_OPEN_KEY)).toBe('1')
    } finally {
      window.matchMedia = original
    }
  })

  it('一行一个选项：读屏名是任务名加截止；点一下或空格选中、再按取消，回车打开任务；整组一个 Tab 停点', async () => {
    const bridge = todoBridge().handle('tasks.detail', () => ok(taskDetail(todo)))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    fireEvent.click(within(pageHead()).getByRole('button', { name: /待办/ }))
    const list = screen.getByRole('listbox', { name: '待办' })
    const options = within(list).getAllByRole('option')
    expect(options.map(option => option.getAttribute('aria-label'))).toEqual(['明确评价标准 · 截止 周五', '整理访谈 · 截止 今天'])
    expect(options.map(option => option.getAttribute('tabindex'))).toEqual(['0', '-1'])
    expect(options.every(option => option.getAttribute('aria-selected') === 'false')).toBe(true)
    expect(screen.getByText('选中任务后点时段即可安排；回车打开任务。')).toBeTruthy()
    fireEvent.click(options[0]!)
    expect(controller.state.selectedTodo).toBe('tsk_todo')
    expect(options[0]?.getAttribute('aria-selected')).toBe('true')
    expect(options[0]?.textContent).toContain('已选中')
    expect(screen.getByText(/已选中「明确评价标准」：点时间格上的空白处，或按/)).toBeTruthy()
    fireEvent.keyDown(options[0]!, { key: ' ' })
    expect(controller.state.selectedTodo).toBeNull()
    options[0]!.focus()
    fireEvent.keyDown(options[0]!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(options[1])
    fireEvent.keyDown(options[1]!, { key: 'Home' })
    expect(document.activeElement).toBe(options[0])
    fireEvent.keyDown(options[0]!, { key: 'Enter' })
    await settle()
    expect(controller.state.taskDialog?.id).toBe('tsk_todo')
  })

  it('行尾「打开」给鼠标用；选中后点时间格的空白处，快速新建里预先选好这个任务', async () => {
    const bridge = todoBridge().handle('tasks.detail', () => ok(taskDetail(other)))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    fireEvent.click(within(pageHead()).getByRole('button', { name: /待办/ }))
    const first = screen.getByRole('option', { name: /整理访谈/ })
    fireEvent.click(within(first).getByRole('button', { name: '打开' }))
    await settle()
    expect(controller.state.taskDialog?.id).toBe('tsk_other')
    expect(controller.state.selectedTodo).toBeNull()
    act(() => {
      controller.closeTaskDetails('tsk_other')
    })
    fireEvent.click(screen.getByRole('option', { name: /明确评价标准/ }))
    clickSlot('2026-11-12', slotY(9.5))
    expect(quickTitle().value).toBe('明确评价标准')
    expect(within(quick()).getByRole('button', { name: '安排' })).toBeTruthy()
    fireEvent.click(within(quick()).getByRole('button', { name: '安排' }))
    await settle()
    expect(bridge.callsTo('blocks.create')[0]?.draft).toMatchObject({
      taskId: 'tsk_todo', startAt: at('2026-11-12', '09:30'), endAt: at('2026-11-12', '10:30'),
    })
    expect(controller.state.selectedTodo).toBeNull()
  })

  it('把任务行拖进时间格：松手处按 15 分钟吸附当开始，长 1 小时，打开预选好任务的快速新建，不直接写入', async () => {
    const bridge = todoBridge()
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    fireEvent.click(within(pageHead()).getByRole('button', { name: /待办/ }))
    const dataTransfer = {
      data: new Map<string, string>(),
      types: ['text/x-db-task'],
      effectAllowed: '',
      dropEffect: '',
      setData(type: string, value: string) {
        this.data.set(type, value)
      },
      getData(type: string) {
        return this.data.get(type) ?? ''
      },
    }
    fireEvent.dragStart(screen.getByRole('option', { name: /明确评价标准/ }), { dataTransfer })
    expect(dataTransfer.getData('text/x-db-task')).toBe('tsk_todo')
    // 47 + 24 = 71px → 07:00 + 71 / 48 h = 08:28.5 → 吸附到 08:30
    // jsdom 没有 DragEvent，clientY 要自己补在事件上。
    const drop = createEvent.drop(column('2026-11-13'), { dataTransfer })
    Object.defineProperty(drop, 'clientY', { value: 71 })
    fireEvent(column('2026-11-13'), drop)
    expect(controller.state.selectedTodo).toBe('tsk_todo')
    expect(within(quick()).getByText('11-13 周五 · 08:30–09:30 · 1 小时')).toBeTruthy()
    expect(quickTitle().value).toBe('明确评价标准')
    expect(bridge.callsTo('blocks.create')).toEqual([])
  })

  it('第一次打开出一枚说明气泡，关掉后记在本机，再开不出现', async () => {
    await mountMain(todoBridge(), { name: 'week', date: '2026-11-11' })
    const toggle = within(pageHead()).getByRole('button', { name: /待办/ })
    fireEvent.click(toggle)
    const note = screen.getByRole('note')
    expect(note.textContent).toContain('把任务拖到时间格上就能安排')
    // 键帽和后面紧跟的句号在同一个不换行的包裹里，句号不会单独掉到下一行。
    const nobr = note.querySelector('.db-nobr')
    expect(nobr?.querySelector('.db-kbd')).not.toBeNull()
    expect(nobr?.textContent?.endsWith('。')).toBe(true)
    fireEvent.click(within(note).getByRole('button', { name: '知道了' }))
    expect(screen.queryByRole('note')).toBeNull()
    fireEvent.click(toggle)
    fireEvent.click(toggle)
    expect(screen.queryByRole('note')).toBeNull()
  })

  it('栏头的「＋」新建任务（建好后选中）', async () => {
    const { controller } = await mountMain(todoBridge(), { name: 'week', date: '2026-11-11' })
    fireEvent.click(within(pageHead()).getByRole('button', { name: /待办/ }))
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }))
    expect(controller.state.taskForm).toMatchObject({ projectId: null, selectAfterCreate: true })
  })

  it('选中的任务离开待办列表（在别处完成或归档）后取消选中，点时段不再用它预填', async () => {
    let items = [taskItem(todo)]
    const bridge = todoBridge().handle('tasks.list', () => ok(items))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    act(() => {
      controller.selectTodo('tsk_todo')
    })
    expect(controller.state.selectedTodo).toBe('tsk_todo')
    items = []
    act(() => {
      bridge.emit('data.changed', { kinds: ['tasks'] })
    })
    await settle()
    expect(controller.state.selectedTodo).toBeNull()
    clickSlot('2026-11-12', slotY(9.5))
    expect(quickTitle().value).toBe('')
  })
})

describe('块的拖动和改时长（V0.1.2 spec 5.1）', () => {
  const day = '2026-11-12'
  const item = calendarBlock(block({ id: 'blk_move', taskId: 'tsk_1', startAt: at(day, '09:30'), endAt: at(day, '11:30') }), { taskTitle: '整理访谈' })
  const other = calendarBlock(block({ id: 'blk_other', kind: 'routine', title: '团队周会', startAt: at(day, '14:00'), endAt: at(day, '15:00') }))

  function moveBridge(check: () => BlockCheck = () => CLEAN): FakeBridge {
    return mainBridge()
      .handle('blocks.range', () => ok({ blocks: [item, other], dueTasks: [] }))
      .handle('blocks.check', () => ok(check()))
      .handle('blocks.update', ({ id, draft }) => ok(block({ ...draft, id })))
  }

  /** 按下块、拖到 dy 像素之外、松手。 */
  function dragBlock(target: HTMLElement, dy: number): void {
    fireEvent.pointerDown(target, { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 100 + dy })
    fireEvent.pointerUp(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 100 + dy })
  }

  it('拖动：原块留在原位变淡，目标是虚线幽灵块加时段小牌，15 分钟吸附；松手不重叠就移动，气泡带「撤销」', async () => {
    const bridge = moveBridge()
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    const target = blockButton('blk_move')
    fireEvent.pointerDown(target, { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 })
    // 往下 60px = 75 分钟，吸附 15 分钟 → 09:30 + 1:15 = 10:45
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 160 })
    expect(target.hasAttribute('data-dragging')).toBe(true)
    expect(document.querySelector('.db-block-ghost')).not.toBeNull()
    // V0.1.5：被拖的块占满整列（data-full）时，幽灵块同宽
    expect(target.hasAttribute('data-full')).toBe(true)
    expect(document.querySelector('.db-block-ghost')?.hasAttribute('data-full')).toBe(true)
    expect(document.querySelector('.db-drag-chip')?.textContent).toBe('10:45–12:45')
    fireEvent.pointerUp(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 160 })
    await settle()
    // 移动只写起止
    expect(bridge.callsTo('blocks.update')).toEqual([{
      id: 'blk_move',
      acceptOverlap: false,
      draft: { startAt: at(day, '10:45'), endAt: at(day, '12:45') },
    }])
    expect(document.querySelector('.db-block-ghost')).toBeNull()
    expect(screen.getByText('已移到 11-12 周四 10:45–12:45')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await settle()
    // 撤销只改回起止，并要求块现在的起止还是这次移动写入的值
    expect(bridge.callsTo('blocks.update').at(-1)).toEqual({
      id: 'blk_move',
      acceptOverlap: true,
      draft: { startAt: at(day, '09:30'), endAt: at(day, '11:30') },
      expectedTimes: { startAt: at(day, '10:45'), endAt: at(day, '12:45') },
    })
  })

  /**
   * 照主进程的 blocks.update 存一个块：只改带了的字段；expectedTimes 和现在的起止对不上时报 daybook/block/changed。
   * 用它看撤销之后块上最终留下的是什么。
   */
  function storedBridge(): { bridge: FakeBridge; stored: { block: typeof item.block } } {
    const stored = { block: { ...item.block } }
    const bridge = mainBridge()
      .handle('blocks.range', () => ok({ blocks: [{ ...item, block: stored.block }], dueTasks: [] }))
      .handle('blocks.check', () => ok(CLEAN))
      .handle('blocks.update', ({ draft, expectedTimes }) => {
        if (expectedTimes !== undefined && (expectedTimes.startAt !== stored.block.startAt || expectedTimes.endAt !== stored.block.endAt)) {
          return fail('daybook/block/changed')
        }
        stored.block = { ...stored.block, ...draft }
        return ok(stored.block)
      })
    return { bridge, stored }
  }

  it('移动后改了备注再撤销：只把时间改回去，新改的备注留着', async () => {
    const { bridge, stored } = storedBridge()
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    dragBlock(blockButton('blk_move'), 48)
    await settle()
    expect(stored.block).toMatchObject({ startAt: at(day, '10:30'), endAt: at(day, '12:30') })
    // 气泡还在时，用户在表单里改了备注（主进程里的块已经是新备注）
    stored.block = { ...stored.block, note: '带上毛巾' }
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await settle()
    expect(stored.block).toMatchObject({ startAt: at(day, '09:30'), endAt: at(day, '11:30'), note: '带上毛巾' })
  })

  it('移动后块又被挪过：撤销不改时间，气泡说明已被修改', async () => {
    const { bridge, stored } = storedBridge()
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    dragBlock(blockButton('blk_move'), 48)
    await settle()
    // 气泡还在时，外部 Agent 直接生效把块挪到了下午
    stored.block = { ...stored.block, startAt: at(day, '15:00'), endAt: at(day, '16:00') }
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await settle()
    expect(stored.block).toMatchObject({ startAt: at(day, '15:00'), endAt: at(day, '16:00') })
    expect(screen.getByText('这个时间块已被修改，无法撤销')).toBeTruthy()
  })

  it('V0.1.5：幽灵块按拖到的目标时段定宽窄，目标和专注重叠时让出专注轨道', async () => {
    const past = '2026-11-10'
    const early = calendarBlock(block({ id: 'blk_early', taskId: 'tsk_1', startAt: at(past, '09:00'), endAt: at(past, '10:00') }), { taskTitle: '整理访谈' })
    const bridge = mainBridge()
      .handle('blocks.range', () => ok({ blocks: [early], dueTasks: [] }))
      .handle('sessions.range', () => ok([{
        intervalId: 7, sessionId: 'ses_7', taskId: 'tsk_1', taskTitle: '整理访谈', projectColor: null,
        startAt: at(past, '13:00'), endAt: at(past, '13:30'),
      }]))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    const target = blockButton('blk_early')
    expect(target.hasAttribute('data-full')).toBe(true)
    fireEvent.pointerDown(target, { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 })
    // 往下 48px = 1 小时 → 10:00–11:00，不碰 13:00 的专注
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 148 })
    expect(document.querySelector('.db-block-ghost')?.hasAttribute('data-full')).toBe(true)
    // 往下 192px = 4 小时 → 13:00–14:00，和专注重叠
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 292 })
    expect(document.querySelector('.db-drag-chip')?.textContent).toBe('13:00–14:00')
    expect(document.querySelector('.db-block-ghost')?.hasAttribute('data-full')).toBe(false)
    fireEvent.keyDown(window, { key: 'Escape' })
  })

  it('移动不足 5px 算点击，不改时间；拖完后紧跟着的 click 不打开详情', async () => {
    const bridge = moveBridge().handle('blocks.get', () => ok({ block: item, changes: [], sessions: [] }))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    dragBlock(blockButton('blk_move'), 3)
    fireEvent.click(blockButton('blk_move'))
    await settle()
    expect(bridge.callsTo('blocks.update')).toEqual([])
    expect(controller.state.blockDialog).toEqual({ mode: 'detail', id: 'blk_move' })
    cleanup()
    disposeControllers()

    const again = moveBridge()
    await mountMain(again, { name: 'week', date: '2026-11-11' })
    dragBlock(blockButton('blk_move'), 48)
    fireEvent.click(blockButton('blk_move'))
    await settle()
    expect(again.callsTo('blocks.update')).toHaveLength(1)
    expect(again.callsTo('blocks.get')).toEqual([])
  })

  it('拖下边改时长：只改结束，最短 15 分钟', async () => {
    const bridge = moveBridge()
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    const handle = blockButton('blk_move').querySelector<HTMLElement>('.db-block-resize')!
    fireEvent.pointerDown(handle, { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 148 })
    fireEvent.pointerUp(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 148 })
    await settle()
    expect(bridge.callsTo('blocks.update')[0]?.draft).toMatchObject({ startAt: at(day, '09:30'), endAt: at(day, '12:30') })
    expect(screen.getByText('已改为 11-12 周四 09:30–12:30')).toBeTruthy()
  })

  it('目标位置和已有安排重叠：贴着幽灵块弹冲突浮层，「撤回」回到原处，「仍然移动」带 acceptOverlap 写入', async () => {
    const bridge = moveBridge(() => ({ errors: [], warnings: [{ code: 'overlap' }], overlaps: [other] }))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    // 往下 192px = 4 小时：13:30–15:30，压住 14:00 的周会
    dragBlock(blockButton('blk_move'), 192)
    await settle()
    const alert = screen.getByRole('alertdialog', { name: '和已有安排重叠' })
    expect(within(alert).getByText('移到 13:30–15:30 会和这些安排重叠')).toBeTruthy()
    expect(within(alert).getByText('团队周会')).toBeTruthy()
    expect(within(alert).getByText('11-12 周四 · 14:00–15:00')).toBeTruthy()
    expect(within(alert).getByText(/已有的安排不会被移动。/)).toBeTruthy()
    expect(document.activeElement).toBe(within(alert).getByRole('button', { name: '撤回' }))
    expect(bridge.callsTo('blocks.update')).toEqual([])
    fireEvent.click(within(alert).getByRole('button', { name: '撤回' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.querySelector('.db-block-ghost')).toBeNull()
    expect(bridge.callsTo('blocks.update')).toEqual([])

    dragBlock(blockButton('blk_move'), 192)
    await settle()
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '仍然移动' }))
    await settle()
    expect(bridge.callsTo('blocks.update')[0]).toMatchObject({ id: 'blk_move', acceptOverlap: true, draft: { startAt: at(day, '13:30') } })
  })

  it('键盘：⌥↓ 移 15 分钟，⌥⇧↓ 改时长', async () => {
    const bridge = moveBridge()
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    fireEvent.keyDown(blockButton('blk_move'), { key: 'ArrowDown', altKey: true })
    await settle()
    expect(bridge.callsTo('blocks.update')[0]?.draft).toMatchObject({ startAt: at(day, '09:45'), endAt: at(day, '11:45') })
    fireEvent.keyDown(blockButton('blk_move'), { key: 'ArrowDown', altKey: true, shiftKey: true })
    await settle()
    expect(bridge.callsTo('blocks.update')[1]?.draft).toMatchObject({ startAt: at(day, '09:30'), endAt: at(day, '11:45') })
  })

  it('校验有错（任务已完成等）：不移动，气泡写原因', async () => {
    const bridge = moveBridge(() => ({ errors: [{ code: 'task-done' }], warnings: [], overlaps: [] }))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    dragBlock(blockButton('blk_move'), 48)
    await settle()
    expect(bridge.callsTo('blocks.update')).toEqual([])
    expect(screen.getByText('这个任务已完成')).toBeTruthy()
  })
})

describe('快捷键与滚动位置', () => {
  it('打开当前周时「现在」落在可见区上三分之一处，夹在 0 和最大滚动量之间', async () => {
    const heights = { client: 600, scroll: 17 * 48 }
    const client = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => heights.client })
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => heights.scroll })
    try {
      await mountMain(mainBridge(), { name: 'week', date: '2026-11-11' })
      // 现在 10:00：y = 3 × 48 = 144，减去 600 / 3 = 200 → 夹到 0。
      expect(document.querySelector<HTMLElement>('.db-week-scroll')?.scrollTop).toBe(0)
      cleanup()
      disposeControllers()
      await mountMain(mainBridge(), { name: 'week', date: '2026-11-11' }, { now: () => at('2026-11-11', '15:00') })
      // 15:00：y = 8 × 48 = 384，减 200 → 184。
      expect(document.querySelector<HTMLElement>('.db-week-scroll')?.scrollTop).toBe(184)
    } finally {
      if (client === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
      else Object.defineProperty(HTMLElement.prototype, 'clientHeight', client)
      if (scroll === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
      else Object.defineProperty(HTMLElement.prototype, 'scrollHeight', scroll)
    }
  })

  it('不是当前周：滚到这一周最早的块往上 10px；读回来之前不动', async () => {
    const data: CalendarData = {
      blocks: [calendarBlock(block({ id: 'blk_e', startAt: at('2026-11-18', '14:00'), endAt: at('2026-11-18', '15:00') }))],
      dueTasks: [],
    }
    const client = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 400 })
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 17 * 48 })
    try {
      await mountMain(mainBridge().handle('blocks.range', () => ok(data)), { name: 'week', date: '2026-11-18' })
      // 14:00 的 y = 7 × 48 = 336，上留 10px → 326。
      expect(document.querySelector<HTMLElement>('.db-week-scroll')?.scrollTop).toBe(326)
    } finally {
      if (client === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
      else Object.defineProperty(HTMLElement.prototype, 'clientHeight', client)
      if (scroll === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
      else Object.defineProperty(HTMLElement.prototype, 'scrollHeight', scroll)
    }
  })

  it('⌘[ / ⌘] 切换上一周、下一周，⌘T 回到今天，⌘2 切到月视图保持日期', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'week', date: '2026-11-11' })
    fireEvent.keyDown(window, { key: '[', code: 'BracketLeft', metaKey: true })
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-04' })
    fireEvent.keyDown(window, { key: ']', code: 'BracketRight', metaKey: true })
    fireEvent.keyDown(window, { key: ']', code: 'BracketRight', metaKey: true })
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-18' })
    fireEvent.keyDown(window, { key: '2', code: 'Digit2', metaKey: true })
    expect(controller.state.page).toEqual({ name: 'month', date: '2026-11-18' })
    fireEvent.keyDown(window, { key: 't', code: 'KeyT', metaKey: true })
    expect(controller.state.page).toEqual({ name: 'month' })
    // 组字中的快捷键不处理。
    fireEvent.keyDown(window, { key: '1', code: 'Digit1', metaKey: true, isComposing: true })
    expect(controller.state.page).toEqual({ name: 'month' })
    fireEvent.keyDown(window, { key: '1', code: 'Digit1', metaKey: true })
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-11' })
  })
})

describe('加载状态', () => {
  it('加载失败：网格上方一条行内错误加「重试」，点重试重新读', async () => {
    let fails = true
    const bridge = mainBridge().handle('blocks.range', () => (fails
      ? { ok: false, error: { code: 'daybook/db/unavailable' } }
      : ok({ blocks: [], dueTasks: [] })))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    const alert = document.querySelector<HTMLElement>('.db-week-error')!
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.textContent).toContain('加载失败')
    fails = false
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }))
    await settle()
    expect(document.querySelector('.db-week-error')).toBeNull()
  })
})

describe('夏令时开始那天的空白新建和拖动（纽约 2027-03-14，02:00–02:59 不存在）', () => {
  const NEW_YORK = 'America/New_York'
  const day = '2027-03-14'

  it('点 02:30 的空白：快速新建显示调整后的时段，建出的任务计划是 03:30–04:30 而不是起止相同的空区间', async () => {
    const bridge = mainBridge().handle('tasks.create', ({ title }) => ok(task({ id: 'tsk_new', title })))
    await mountMain(bridge, { name: 'week', date: day }, { tz: NEW_YORK })
    fireEvent.click(document.querySelector<HTMLElement>('.db-week-fold')!)
    // 展开凌晨后从 00:00 起，每小时 48px：02:30 在 122px 处（按 30 分钟取整）
    fireEvent.click(column(day), { clientY: 122 })
    expect(within(quick()).getByText('2027-03-14 周日 · 02:30–03:30 · 1 小时')).toBeTruthy()
    expect(within(quick()).getByText('当地时间调整，换算后的时段为 03:30–04:30。')).toBeTruthy()
    fireEvent.change(quickTitle(), { target: { value: '跳时任务' } })
    fireEvent.keyDown(quickTitle(), { key: 'Enter' })
    await settle()
    expect(within(document.body).queryByText('结束时间必须晚于开始时间')).toBeNull()
    expect(bridge.callsTo('tasks.create')).toEqual([{
      title: '跳时任务',
      projectId: null,
      schedule: { startAt: Date.parse('2027-03-14T07:30:00Z'), endAt: Date.parse('2027-03-14T08:30:00Z'), acceptOverlap: false },
    }])
  })

  it('把一小时的块拖进 02:00：按实际时刻移到 03:00–04:00，不再报「结束时间必须晚于开始时间」', async () => {
    const item = calendarBlock(
      block({ id: 'blk_move', taskId: 'tsk_1', startAt: Date.parse('2027-03-14T13:00:00Z'), endAt: Date.parse('2027-03-14T14:00:00Z') }),
      { taskTitle: '整理访谈' },
    )
    const bridge = mainBridge()
      .handle('blocks.range', () => ok({ blocks: [item], dueTasks: [] }))
      .handle('blocks.check', () => ok(CLEAN))
      .handle('blocks.update', ({ id, draft }) => ok(block({ ...draft, id })))
    await mountMain(bridge, { name: 'week', date: day }, { tz: NEW_YORK })
    // 凌晨折叠时拖不进 07:00 之前，先展开
    fireEvent.click(document.querySelector<HTMLElement>('.db-week-fold')!)
    const target = blockButton('blk_move')
    fireEvent.pointerDown(target, { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 500 })
    // 09:00 往上 7 小时（336px）到 02:00
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 164 })
    fireEvent.pointerUp(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 164 })
    await settle()
    expect(bridge.callsTo('blocks.update')).toEqual([{
      id: 'blk_move',
      acceptOverlap: false,
      draft: { startAt: Date.parse('2027-03-14T07:00:00Z'), endAt: Date.parse('2027-03-14T08:00:00Z') },
    }])
  })
})

describe('周视图里一天有两簇放不下的重叠', () => {
  it('每簇各有一个「+N」，点第二个只列出第二簇收起的块', async () => {
    const day = '2026-11-12'
    const item = (id: string, from: string, to: string) => calendarBlock(
      block({ id: `blk_${id}`, startAt: at(day, from), endAt: at(day, to) }),
      { taskTitle: `任务${id}` },
    )
    const blocks = [
      item('a1', '09:00', '10:00'), item('a2', '09:00', '10:00'), item('a3', '09:00', '10:00'),
      item('m', '12:00', '13:00'),
      item('b1', '15:00', '16:00'), item('b2', '15:00', '16:00'), item('b3', '15:00', '16:00'),
    ]
    const bridge = mainBridge().handle('blocks.range', () => ok({ blocks, dueTasks: [] }))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    // 日列宽读不到（jsdom）时按紧凑档算：未来的日子最多 2 列，每簇各收起 2 个
    const more = [...column(day).querySelectorAll<HTMLElement>('.db-block-more')]
    expect(more).toHaveLength(2)
    expect(more.map(node => node.style.height)).toEqual(['46px', '46px'])
    expect(more.map(node => node.textContent)).toEqual(['+2', '+2'])
    // 中间那一块完整可点，不被「+N」盖住：它的上下都没有「+N」的范围
    expect(blockButton('blk_m')).toBeTruthy()
    fireEvent.click(more[1]!)
    const list = screen.getByRole('dialog', { name: /并排放不下的 2 个安排/ })
    expect(more[1]!.getAttribute('aria-expanded')).toBe('true')
    expect(more[0]!.getAttribute('aria-expanded')).toBe('false')
    expect(within(list).getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual([
      '15:00–16:00 · 任务b2', '15:00–16:00 · 任务b3',
    ])
  })
})

describe('块拖到别的日子，以及拖完后的 click', () => {
  const day = '2026-11-12'
  const item = calendarBlock(block({ id: 'blk_move', taskId: 'tsk_1', startAt: at(day, '09:30'), endAt: at(day, '11:30') }), { taskTitle: '整理访谈' })
  let restore: (() => void) | null = null

  afterEach(() => {
    restore?.()
    restore = null
  })

  /** jsdom 没有排版：给日列一个横向位置（第 i 列占 [100 + 120i, 220 + 120i)），幽灵块给一个固定矩形，冲突浮层才有锚点。 */
  function mockLayout(): void {
    // oxlint-disable-next-line typescript/unbound-method
    const fallback = Element.prototype.getBoundingClientRect
    const original = vi.spyOn(Element.prototype, 'getBoundingClientRect')
    const rectOf = (left: number, top: number, width: number, height: number): DOMRect => (
      { x: left, y: top, left, right: left + width, top, bottom: top + height, width, height, toJSON: () => ({}) }
    )
    original.mockImplementation(function rect(this: Element): DOMRect {
      if (this instanceof HTMLElement && this.classList.contains('db-week-col')) {
        return rectOf(100 + 120 * [...document.querySelectorAll('.db-week-col')].indexOf(this), 0, 120, 816)
      }
      if (this instanceof HTMLElement && this.classList.contains('db-block-ghost')) return rectOf(620, 300, 80, 100)
      return fallback.call(this)
    })
    restore = () => {
      original.mockRestore()
    }
  }

  it('拖到周五的列：周五列出现幽灵块和时段小牌，松手后移到周五', async () => {
    mockLayout()
    const bridge = mainBridge()
      .handle('blocks.range', () => ok({ blocks: [item], dueTasks: [] }))
      .handle('blocks.check', () => ok(CLEAN))
      .handle('blocks.update', ({ id, draft }) => ok(block({ ...draft, id })))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    fireEvent.pointerDown(blockButton('blk_move'), { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 500, clientY: 100 })
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', clientX: 620, clientY: 148 })
    // 周四列（原来的日子）里没有幽灵块，周五列里有
    expect(column(day).querySelector('.db-block-ghost')).toBeNull()
    expect(column('2026-11-13').querySelector('.db-block-ghost')).not.toBeNull()
    expect(column('2026-11-13').querySelector('.db-drag-chip')?.textContent).toBe('10:30–12:30')
    fireEvent.pointerUp(window, { pointerId: 1, pointerType: 'mouse', clientX: 620, clientY: 148 })
    await settle()
    expect(bridge.callsTo('blocks.update')[0]?.draft.startAt).toBe(at('2026-11-13', '10:30'))
  })

  it('拖到周五且和已有安排重叠：冲突浮层贴着周五的幽灵块，不停在窗口左上角', async () => {
    mockLayout()
    const other = calendarBlock(block({ id: 'blk_other', kind: 'routine', title: '周会', startAt: at('2026-11-13', '10:00'), endAt: at('2026-11-13', '11:00') }))
    const bridge = mainBridge()
      .handle('blocks.range', () => ok({ blocks: [item, other], dueTasks: [] }))
      .handle('blocks.check', () => ok({ errors: [], warnings: [{ code: 'overlap' }], overlaps: [other] }))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    fireEvent.pointerDown(blockButton('blk_move'), { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 500, clientY: 100 })
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', clientX: 620, clientY: 148 })
    fireEvent.pointerUp(window, { pointerId: 1, pointerType: 'mouse', clientX: 620, clientY: 148 })
    await settle()
    const alert = screen.getByRole('alertdialog')
    expect(column('2026-11-13').querySelector('.db-block-ghost')).not.toBeNull()
    expect(`${alert.style.left} ${alert.style.top}`).not.toBe('0px 0px')
  })

  it('拖下边改时长后在同一列的空白处松手：click 落到日列也不打开快速新建', async () => {
    const bridge = mainBridge()
      .handle('blocks.range', () => ok({ blocks: [item], dueTasks: [] }))
      .handle('blocks.check', () => ok(CLEAN))
      .handle('blocks.update', ({ id, draft }) => ok(block({ ...draft, id })))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    const handle = blockButton('blk_move').querySelector<HTMLElement>('.db-block-resize')!
    fireEvent.pointerDown(handle, { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 196 })
    fireEvent.pointerUp(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 196 })
    // Chromium：mousedown 在块、mouseup 在日列空白时，click 派发给共同祖先，也就是这一列
    fireEvent.click(column(day), { clientY: 300 })
    // 要在 blocks.update 写完之前看：写完后 cancelMove 会把误开的浮层关掉，只剩一闪
    expect(screen.queryByRole('dialog', { name: '新建' })).toBeNull()
    await settle()
    expect(bridge.callsTo('blocks.update')).toHaveLength(1)
    expect(screen.queryByRole('dialog', { name: '新建' })).toBeNull()
  })

  it('按住块横向晃出阈值再落回原处松手：什么都不改，日列收到的 click 也不打开快速新建', async () => {
    const bridge = mainBridge()
      .handle('blocks.range', () => ok({ blocks: [item], dueTasks: [] }))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    fireEvent.pointerDown(blockButton('blk_move'), { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', clientX: 110, clientY: 100 })
    fireEvent.pointerUp(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 100 })
    fireEvent.click(column(day), { clientY: 300 })
    await settle()
    expect(bridge.callsTo('blocks.update')).toEqual([])
    expect(screen.queryByRole('dialog', { name: '新建' })).toBeNull()
  })
})
