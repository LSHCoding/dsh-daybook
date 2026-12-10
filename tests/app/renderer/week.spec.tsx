// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { CalendarData } from '../../../src/shared/types.ts'
import { checkBlock } from '../../../src/shared/time-rules.ts'
import {
  at, block, calendarBlock, disposeControllers, installDomStubs, mainBridge, mountMain, ok, prefs,
  session, settle, task, taskItem, trapUnhandled,
} from './helpers.tsx'
import { taskDetail } from './fixtures.ts'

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

describe('周视图（C-01、C-04、5.3）', () => {
  it('七列从周一开始，今天高亮；按当周查询块', async () => {
    const bridge = mainBridge()
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    const heads = [...document.querySelectorAll('.db-week-head:first-child .db-week-day')].map(el => el.textContent)
    expect(heads).toEqual(['周一9', '周二10', '周三11', '周四12', '周五13', '周六14', '周日15'])
    expect(document.querySelector('.db-week-day.db-today')?.textContent).toBe('周三11')
    expect(column('2026-11-11').querySelector('.db-now-line')).not.toBeNull()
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
    const firstHour = () => document.querySelector('.db-hour-label:first-child')?.textContent
    const expand = screen.getByRole('button', { name: /展开 00:00–07:00/ })
    expect(expand.getAttribute('aria-expanded')).toBe('false')
    expect(expand.textContent).toContain('2 项安排或专注')
    expect(firstHour()).toBe('07:00')
    expect(document.querySelector('[data-block="blk_night"]')).toBeNull()
    expect(blockButton('blk_cross').style.top).toBe('0px')
    fireEvent.click(expand)
    const collapse = screen.getByRole('button', { name: /收起 00:00–07:00/ })
    expect(collapse.getAttribute('aria-expanded')).toBe('true')
    expect(firstHour()).toBe('00:00')
    expect(blockButton('blk_night').style.top).toBe(`${3 * 48}px`)
    expect(blockButton('blk_cross').style.top).toBe(`${6.5 * 48}px`)
    fireEvent.click(collapse)
    expect(firstHour()).toBe('07:00')
    expect(document.querySelector('[data-block="blk_night"]')).toBeNull()
  })

  it('有重叠的计划全段半宽，点击有任务的专注仍打开所属任务', async () => {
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
    const focus = [...column(day).querySelectorAll<HTMLElement>('[data-focus="1"]')]
    expect(plan.map(part => part.style.width)).toEqual(['calc(50% - 4px)'])
    expect(plan[0]?.querySelector('.db-block-time')?.textContent).toBe('13:00–14:00')
    expect(focus.map(part => part.style.width)).toEqual(['calc(50% - 4px)', 'calc(100% - 4px)'])
    expect(focus.every(part => part.querySelector('.db-block-time') === null)).toBe(true)
    expect(focus[0]?.style.left).toBe('calc(50% + 2px)')
    expect(focus[0]?.getAttribute('tabindex')).toBe('-1')
    fireEvent.click(screen.getByRole('button', { name: '13:30–14:30 · 专注 · 实际事项' }))
    await settle()
    expect(controller.state.taskDialog?.id).toBe('tsk_focus')
  })

  it('点击独立专注可查看区间并编辑标题，保存后同步到周视图', async () => {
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
    fireEvent.click(screen.getByRole('button', { name: '10:00–10:45 · 独立专注' }))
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
    expect(screen.getByRole('button', { name: '10:00–10:45 · 专注 · 读论文' })).toBeTruthy()

    const renamed = screen.getByRole('dialog', { name: '读论文' })
    fireEvent.click(within(renamed).getByRole('button', { name: '编辑标题' }))
    const renameInput = within(renamed).getByRole<HTMLInputElement>('textbox', { name: '专注标题' })
    expect(renameInput.value).toBe('读论文')
    fireEvent.change(renameInput, { target: { value: '临时草稿' } })
    fireEvent.click(within(renamed).getByRole('button', { name: '取消' }))
    expect(bridge.callsTo('sessions.rename')).toHaveLength(1)

    fireEvent.click(within(renamed).getByRole('button', { name: '编辑标题' }))
    fireEvent.change(within(renamed).getByRole('textbox', { name: '专注标题' }), { target: { value: '' } })
    fireEvent.click(within(renamed).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('sessions.rename').at(-1)).toEqual({ id: value.id, title: '' })
    expect(screen.getByRole('button', { name: '10:00–10:45 · 独立专注' })).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('dialog', { name: '独立专注' }), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('拖选同一天的空白时段，以 15 分钟为单位打开任务表单，处理取消及后续点击', async () => {
    const day = '2026-11-12'
    const { controller } = await mountMain(mainBridge(), { name: 'week', date: day })
    const grid = column(day)
    Object.defineProperty(grid, 'setPointerCapture', { value: () => {} })
    const mouse = { pointerId: 1, pointerType: 'mouse', button: 0 }
    fireEvent.pointerDown(grid, { ...mouse, clientY: 301 })
    fireEvent.pointerMove(grid, { ...mouse, clientY: 370 })
    expect(grid.querySelector('.db-week-selection')?.textContent).toBe('13:15–14:45')
    fireEvent.pointerCancel(grid, mouse)
    expect(grid.querySelector('.db-week-selection')).toBeNull()
    expect(controller.state.taskForm).toBeNull()
    fireEvent.pointerDown(grid, { ...mouse, clientY: 370 })
    fireEvent.pointerMove(grid, { ...mouse, clientY: 301 })
    fireEvent.pointerUp(grid, { ...mouse, clientY: 301 })
    fireEvent.click(grid, { clientY: 301 })
    expect(controller.state.blockDialog).toBeNull()
    expect(controller.state.taskForm?.schedule).toEqual({ date: day, startMin: 795, endMin: 885 })
    expect(grid.querySelector('.db-week-selection')).toBeNull()
  })

  it('任务块、忙碌块（斜线底纹 +「忙碌」文字）、AI 标记、过期与归档标记都有文字', async () => {
    const data: CalendarData = {
      blocks: [
        calendarBlock(block({ id: 'blk_task', taskId: 'tsk_1', startAt: at('2026-11-10', '09:00'), endAt: at('2026-11-10', '11:00') }), {
          taskTitle: '评价标准', projectColor: 2, overdue: true,
        }),
        calendarBlock(block({ id: 'blk_busy', kind: 'busy', title: '周会', startAt: at('2026-11-09', '10:00'), endAt: at('2026-11-09', '11:00') })),
        calendarBlock(block({ id: 'blk_ai', taskId: 'tsk_2', source: 'ai', startAt: at('2026-11-12', '14:00'), endAt: at('2026-11-12', '15:00') }), {
          taskTitle: '实现对照', archived: true,
        }),
      ],
      dueTasks: [],
    }
    const bridge = mainBridge().handle('blocks.range', () => ok(data))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    const taskBlock = blockButton('blk_task')
    expect(taskBlock.className).toContain('db-block-task')
    expect(taskBlock.className).toContain('db-color-2')
    expect(within(taskBlock).getByText('已过期')).toBeTruthy()
    expect(taskBlock.style.top).toBe(`${(9 - 7) * 48}px`)
    const busy = blockButton('blk_busy')
    expect(busy.className).toContain('db-block-busy')
    expect(within(busy).getByText('周会')).toBeTruthy()
    expect(within(busy).getByText('忙碌')).toBeTruthy()
    const ai = blockButton('blk_ai')
    expect(within(ai).getByText('AI')).toBeTruthy()
    expect(within(ai).getByText('已归档')).toBeTruthy()
    expect(ai.getAttribute('aria-label')).toBe('14:00–15:00 · 实现对照 · AI · 已归档')
  })

  it('重叠的块并排显示，都能点到', async () => {
    const data: CalendarData = {
      blocks: [
        calendarBlock(block({ id: 'blk_a', startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '10:00') })),
        calendarBlock(block({ id: 'blk_b', startAt: at('2026-11-11', '09:30'), endAt: at('2026-11-11', '10:30') })),
      ],
      dueTasks: [],
    }
    const bridge = mainBridge().handle('blocks.range', () => ok(data))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    expect(blockButton('blk_a').style.width).toBe('calc(50% - 4px)')
    expect(blockButton('blk_b').style.left).toBe('calc(50% + 2px)')
    bridge.handle('blocks.get', ({ id }) => ok({ block: data.blocks.find(item => item.block.id === id)!, changes: [] }))
    fireEvent.click(blockButton('blk_b'))
    await settle()
    expect(screen.getByRole('dialog', { name: '时间块' })).toBeTruthy()
    expect(bridge.callsTo('blocks.get')).toEqual([{ id: 'blk_b' }])
  })

  it('顶部一行显示当天截止的任务（⚑），过期的另有「已过期」文字', async () => {
    const data: CalendarData = {
      blocks: [],
      dueTasks: [
        { taskId: 'tsk_due', title: '整理结果', dueDate: '2026-11-13', status: 'todo', projectColor: 1, overdue: false },
        { taskId: 'tsk_late', title: '提交草稿', dueDate: '2026-11-10', status: 'doing', projectColor: null, overdue: true },
      ],
    }
    const bridge = mainBridge().handle('tasks.detail', () => ok(taskDetail(task({ id: 'tsk_due' })))).handle('blocks.range', () => ok(data))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    const cells = [...document.querySelectorAll('.db-week-dues .db-week-due-cell')]
    expect(cells).toHaveLength(7)
    expect(cells[4]?.textContent).toBe('⚑整理结果')
    expect(cells[1]?.textContent).toBe('⚑提交草稿已过期')
    fireEvent.click(within(cells[4] as HTMLElement).getByRole('button'))
    await settle()
    expect(controller.state.taskDialog?.id).toBe('tsk_due')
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
    for (const part of parts) expect(within(part).getByText('跨日')).toBeTruthy()
  })

  it('右侧待办列表选中任务后，点空白时段用该任务预填表单（按 30 分钟取整）', async () => {
    const todo = task({ id: 'tsk_todo', title: '明确评价标准', dueDate: '2026-11-13' })
    const bridge = mainBridge()
      .handle('tasks.list', () => ok([taskItem(todo, { daysUntilDue: 2 })]))
      .handle('blocks.check', () => ok({ errors: [], warnings: [], overlaps: [] }))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    const todoButton = screen.getByRole('button', { name: '选中「明确评价标准」用于安排' })
    expect(todoButton.textContent).toContain('截止 11-13 · 还剩 2 天')
    fireEvent.click(todoButton)
    expect(controller.state.selectedTodo).toBe('tsk_todo')
    expect(screen.getByText('已选中「明确评价标准」。单击空白时段可安排这项任务，拖选可新建任务。')).toBeTruthy()
    fireEvent.click(column('2026-11-12'), { clientY: (9.5 - 7) * 48 + 7 })
    await settle()
    const dialog = screen.getByRole('dialog', { name: '新建时间块' })
    expect(within(dialog).getByRole<HTMLSelectElement>('combobox', { name: '任务' }).value).toBe('tsk_todo')
    expect(within(dialog).getByLabelText<HTMLInputElement>('日期').value).toBe('2026-11-12')
    expect(within(dialog).getByLabelText<HTMLInputElement>('开始').value).toBe('09:30')
    expect(within(dialog).getByLabelText<HTMLInputElement>('结束').value).toBe('10:30')
  })

  it('工具栏的「安排时间」预填下一个整点；23 点之后是第二天 00:00，不预填已经开始的时段', async () => {
    const clock = { now: at('2026-11-11', '15:30') }
    await mountMain(mainBridge().handle('blocks.check', () => ok({ errors: [], warnings: [], overlaps: [] })), { name: 'week', date: '2026-11-11' }, { now: () => clock.now })
    const open = async (): Promise<HTMLElement> => {
      fireEvent.click(within(document.querySelector<HTMLElement>('.db-week .db-toolbar')!).getByRole('button', { name: '安排时间' }))
      await settle()
      return screen.getByRole('dialog', { name: '新建时间块' })
    }
    let dialog = await open()
    expect(within(dialog).getByLabelText<HTMLInputElement>('日期').value).toBe('2026-11-11')
    expect(within(dialog).getByLabelText<HTMLInputElement>('开始').value).toBe('16:00')
    expect(within(dialog).getByLabelText<HTMLInputElement>('结束').value).toBe('17:00')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await settle()

    clock.now = at('2026-11-11', '23:30')
    dialog = await open()
    expect(within(dialog).getByLabelText<HTMLInputElement>('日期').value).toBe('2026-11-12')
    expect(within(dialog).getByLabelText<HTMLInputElement>('开始').value).toBe('00:00')
    expect(within(dialog).getByLabelText<HTMLInputElement>('结束').value).toBe('01:00')
  })

  it('翻到不含今天的一周、第一天午夜切夏令时：「安排时间」预填切换后的时刻，可以直接保存（C28）', async () => {
    const tz = 'America/Havana'
    const todo = task({ id: 'tsk_todo', title: '明确评价标准' })
    const bridge = mainBridge()
      .handle('prefs.get', () => ok(prefs({ weekStart: 0 })))
      .handle('tasks.list', () => ok([taskItem(todo)]))
      // 和主进程同一份规则：起止被推到同一刻时这里报「结束时间必须晚于开始时间」，保存不了。
      .handle('blocks.check', ({ draft }) => {
        const { errors, warnings } = checkBlock({
          kind: draft.kind, taskId: draft.taskId, title: draft.title, startAt: draft.startAt, endAt: draft.endAt, tz,
          task: { exists: true, archived: false, done: false, dueDate: null }, existing: [],
        })
        return ok({ errors, warnings, overlaps: [] })
      })
      .handle('blocks.create', ({ draft }) => ok(block({ ...draft, id: 'blk_new' })))
    const { controller } = await mountMain(bridge, undefined, { now: () => at('2026-03-04', '23:30', tz) })
    act(() => {
      controller.setTimeZone(tz)
      controller.navigate({ name: 'week', date: '2026-03-08' })
    })
    await settle()
    expect(document.querySelector('.db-week-col')?.getAttribute('data-day')).toBe('2026-03-08')
    fireEvent.click(screen.getByRole('button', { name: '选中「明确评价标准」用于安排' }))
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-week .db-toolbar')!).getByRole('button', { name: '安排时间' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '新建时间块' })
    expect(within(dialog).getByLabelText<HTMLInputElement>('日期').value).toBe('2026-03-08')
    expect(within(dialog).getByLabelText<HTMLInputElement>('开始').value).toBe('01:00')
    expect(within(dialog).getByLabelText<HTMLInputElement>('结束').value).toBe('02:00')
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(within(document.body).queryByText('结束时间必须晚于开始时间')).toBeNull()
    expect(bridge.callsTo('blocks.create')).toHaveLength(1)
    expect(bridge.callsTo('blocks.create')[0]?.draft).toMatchObject({ startAt: at('2026-03-08', '01:00', tz), endAt: at('2026-03-08', '02:00', tz) })
    expect(screen.queryByRole('dialog', { name: '新建时间块' })).toBeNull()
  })

  it('翻到不含今天的普通一周：「安排时间」放在这一周的第一天，时刻是下一个整点', async () => {
    const bridge = mainBridge().handle('blocks.check', () => ok({ errors: [], warnings: [], overlaps: [] }))
    await mountMain(bridge, { name: 'week', date: '2026-11-25' }, { now: () => at('2026-11-11', '15:30') })
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-week .db-toolbar')!).getByRole('button', { name: '安排时间' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '新建时间块' })
    expect(within(dialog).getByLabelText<HTMLInputElement>('日期').value).toBe('2026-11-23')
    expect(within(dialog).getByLabelText<HTMLInputElement>('开始').value).toBe('16:00')
    expect(within(dialog).getByLabelText<HTMLInputElement>('结束').value).toBe('17:00')
  })

  it('选中的任务离开待办列表（在别处完成或归档）后取消选中，点时段不再用它预填', async () => {
    const todo = task({ id: 'tsk_todo', title: '明确评价标准' })
    let items = [taskItem(todo)]
    const bridge = mainBridge()
      .handle('tasks.list', () => ok(items))
      .handle('blocks.check', () => ok({ errors: [], warnings: [], overlaps: [] }))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    fireEvent.click(screen.getByRole('button', { name: '选中「明确评价标准」用于安排' }))
    expect(controller.state.selectedTodo).toBe('tsk_todo')
    items = []
    act(() => {
      bridge.emit('data.changed', { kinds: ['tasks'] })
    })
    await settle()
    expect(controller.state.selectedTodo).toBeNull()
    expect(screen.getByText('拖选空白时段可新建任务并安排时间。单击空白时段可安排已有任务或标记忙碌。')).toBeTruthy()
    fireEvent.click(column('2026-11-12'), { clientY: (9.5 - 7) * 48 + 7 })
    await settle()
    const select = within(screen.getByRole('dialog', { name: '新建时间块' })).getByRole<HTMLSelectElement>('combobox', { name: '任务' })
    expect(select.value).toBe('')
    expect(within(select).queryByText('tsk_todo')).toBeNull()
  })

  it('打开时滚到当前时间前一小时，并留出整点标签的半行', async () => {
    await mountMain(mainBridge(), { name: 'week', date: '2026-11-11' })
    // 现在是 10:00：滚到 9:00 再往上留 8 像素，「09:00」标签整个看得见。
    expect(document.querySelector<HTMLElement>('.db-week-scroll')?.scrollTop).toBe((9 - 7) * 48 - 8)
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
