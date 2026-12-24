// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { BlockCheck, BlockDraft, ReconcileInfo, TaskDetail, TaskRemoveInfo, TimeBlockChange, WorkSession } from '../../../src/shared/types.ts'
import type { SessionDetail } from '../../../src/shared/app-api.ts'
import { checkBlock } from '../../../src/shared/time-rules.ts'
import {
  at, block, calendarBlock, currentSession, disposeControllers, entry, entryView, fail, installDomStubs, mainBridge, mountMain, NOW, ok,
  prefs, project, session, settle, task, taskDetail, taskItem, trapUnhandled, TZ, type FakeBridge,
} from './helpers.tsx'
import { editorText, replaceEditorText } from './editor-helpers.ts'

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

const TASK = task({ id: 'tsk_main', title: '实现最小对照', status: 'doing', dueDate: '2026-11-13', estimateMinutes: 240, projectId: 'prj_main' })
const PROJECT = project({ id: 'prj_main', name: '方案验证' })
const OTHER_PROJECT = project({ id: 'prj_other', name: '论文写作', color: 3 })
const SESSION = session({ id: 'wss_1', taskId: TASK.id, pauseCount: 1 })

function detail(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return taskDetail(TASK, {
    item: taskItem(TASK, { projectName: PROJECT.name, projectColor: PROJECT.color, plannedCount: 2, actualCount: 1, daysUntilDue: 2 }),
    project: PROJECT,
    blocks: [
      calendarBlock(block({ id: 'blk_1', taskId: TASK.id, startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '12:00') })),
      calendarBlock(block({ id: 'blk_2', taskId: TASK.id, source: 'ai', startAt: at('2026-11-12', '14:00'), endAt: at('2026-11-12', '16:00') })),
    ],
    sessions: [SESSION],
    actualMs: 108 * 60_000,
    canMove: false,
    ...overrides,
  })
}

/** blocks.check 用和主进程同一份规则（shared/time-rules.ts）：编辑器里的提示要和真实的校验结果一致，不能靠假的回答。 */
function realCheck(draft: BlockDraft, dueDate: string | null = TASK.dueDate): BlockCheck {
  const result = checkBlock({ ...draft, tz: TZ, task: { exists: true, archived: false, done: false, dueDate }, existing: [] })
  return { errors: result.errors, warnings: result.warnings, overlaps: [] }
}

function taskBridge(value: TaskDetail = detail()): FakeBridge {
  return mainBridge()
    .handle('tasks.detail', () => ok(value))
    .handle('projects.list', () => ok([PROJECT, OTHER_PROJECT]))
    .handle('blocks.check', ({ draft }) => ok(realCheck(draft)))
    .handle('blocks.create', ({ draft }) => ok(block({ ...draft, id: 'blk_new' })))
    .handle('blocks.update', ({ id, draft }) => ok(block({ ...draft, id })))
    .handle('blocks.get', ({ id }) => ok({ block: value.blocks.find(item => item.block.id === id) ?? value.blocks[0]!, changes: [], sessions: [] }))
    .handle('blocks.remove', () => ok({}))
    .handle('tasks.update', () => ok(TASK))
}

function planned(): HTMLElement {
  return screen.getByTestId('planned')
}

function actual(): HTMLElement {
  return screen.getByTestId('actual')
}

function editorOf(name = '添加时段'): HTMLElement {
  return within(planned()).getByRole('group', { name })
}

function openAdd(): HTMLElement {
  fireEvent.click(within(planned()).getByRole('button', { name: '添加时段' }))
  return editorOf()
}

/** 时刻字段（TimeField）：键入后回车生效，和用户的操作一样。 */
function setTime(scope: HTMLElement, label: string, value: string): void {
  const input = within(scope).getByRole('combobox', { name: new RegExp(`^${label} `) })
  fireEvent.change(input, { target: { value } })
  fireEvent.keyDown(input, { key: 'Enter' })
}

/** 日期按钮（DateField）：点开浮层、点那一天的按钮（「11 月 14 日」）。 */
function pickDay(scope: HTMLElement, label: string, month: number, day: number): void {
  fireEvent.click(within(scope).getByRole('combobox', { name: label }))
  fireEvent.click(screen.getByRole('button', { name: `${month} 月 ${day} 日` }))
}

/** 日期按钮上的文字（「11-11 周三」）、开始、结束。 */
function fieldValues(scope: HTMLElement): string[] {
  const date = within(scope).getByRole('combobox', { name: '日期' }).textContent ?? ''
  const time = (label: string): string => within(scope).getByRole<HTMLInputElement>('combobox', { name: new RegExp(`^${label} `) }).value
  return [date, time('开始'), time('结束')]
}

/** 计划里的一行（带整行读屏名的 group）。 */
function slotRow(range: RegExp): HTMLElement {
  return within(planned()).getByRole('group', { name: range })
}

describe('项目里的任务详情弹窗', () => {
  const page = { name: 'project', id: PROJECT.id } as const

  it('保留项目页，弹窗内的快捷键关联任务，关闭后焦点回到原任务', async () => {
    const value = detail()
    const bridge = taskBridge(value)
      .handle('projects.get', () => ok({
        project: PROJECT, tasks: [value.item], duplicateName: false, planned: { count: 0, durationMs: 0 },
        timeline: [{ kind: 'session', at: SESSION.startedAt, session: SESSION, taskTitle: TASK.title }],
      }))
      .handle('sessions.start', () => ok(SESSION))
    const { controller } = await mountMain(bridge, page)
    const trigger = screen.getByRole('button', { name: TASK.title })
    trigger.focus()
    fireEvent.click(trigger)
    await settle()
    const dialog = screen.getByRole('dialog', { name: '任务详情' })
    expect(within(dialog).getByRole('heading', { name: TASK.title })).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: /^开始专注/ })).toBeTruthy()
    expect(screen.getByRole('heading', { name: PROJECT.name })).toBeTruthy()
    expect(controller.state.page).toEqual(page)
    expect(bridge.callsTo('ui.context').at(-1)).toEqual({ context: { kind: 'task', id: TASK.id }, page })

    const focusKey = { key: 'S', code: 'KeyS', metaKey: true, shiftKey: true }
    fireEvent.keyDown(document.activeElement!, focusKey)
    await settle()
    expect(bridge.callsTo('sessions.start')).toEqual([{ taskId: TASK.id }])
    const recordKey = { key: 'N', code: 'KeyN', metaKey: true, shiftKey: true }
    fireEvent.keyDown(document.activeElement!, recordKey)
    await settle()
    expect(controller.state.composer).toMatchObject({ target: { kind: 'task', id: TASK.id }, label: `${PROJECT.name} / ${TASK.title}` })
    fireEvent.keyDown(document.activeElement!, focusKey)
    expect(bridge.callsTo('sessions.start')).toHaveLength(1)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('dialog', { name: '记一条' })).toBeNull()
    expect(dialog.isConnected).toBe(true)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await settle()
    expect(dialog.isConnected).toBe(false)
    expect(document.activeElement).toBe(trigger)
    expect(bridge.callsTo('ui.context').at(-1)).toEqual({ context: { kind: 'project', id: PROJECT.id }, page })

    fireEvent.click(screen.getByRole('button', { name: '展开时间线' }))
    const timeline = screen.getByRole('complementary', { name: '时间线' })
    fireEvent.click(within(timeline).getByRole('button', { name: new RegExp(TASK.title) }))
    await settle()
    const sheet = screen.getByRole('dialog', { name: '任务详情' })
    // Sheet 模式下项目胶囊整合在单层顶栏左上角，不再在属性条重复渲染第二份项目名。
    expect(within(sheet).getAllByRole('button', { name: new RegExp(`^项目：${PROJECT.name}`) })).toHaveLength(1)
    expect(controller.state.page).toEqual(page)
  })

  it('从弹窗删除任务后刷新原项目，保留项目导航和时间线抽屉状态', async () => {
    const value = detail({ blocks: [], sessions: [] })
    let tasks = [value.item]
    const entriesTo = { kind: 'project', id: OTHER_PROJECT.id, name: OTHER_PROJECT.name } as const
    const bridge = taskBridge(value)
      .handle('projects.get', () => ok({ project: PROJECT, tasks, timeline: [], duplicateName: false, planned: { count: 0, durationMs: 0 } }))
      .handle('tasks.removeInfo', () => ok({ blocks: 0, sessions: 0, focusMs: 0, entries: 0, entriesTo, conversations: 0, ownConversations: 0, reviews: 0, plans: 0, openSession: null }))
      .handle('tasks.remove', () => {
        tasks = []
        return ok({ movedEntries: 0, entriesTo })
      })
    const { controller } = await mountMain(bridge, page)
    expect(screen.getByRole('button', { name: '展开时间线' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: TASK.title }))
    await settle()
    fireEvent.click(within(screen.getByRole('dialog', { name: '任务详情' })).getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '删除任务…' }))
    await settle()
    fireEvent.click(within(screen.getByRole('alertdialog', { name: '删除这个任务？' })).getByRole('button', { name: '删除任务' }))
    await settle()
    expect(bridge.callsTo('tasks.remove')).toEqual([{ id: TASK.id }])
    expect(controller.state.page).toEqual(page)
    expect(screen.queryByRole('dialog', { name: '任务详情' })).toBeNull()
    expect(screen.queryByRole('button', { name: TASK.title })).toBeNull()
    expect(screen.getByRole('button', { name: '展开时间线' })).toBeTruthy()
  })
})

describe('页面一直开着时的时间（C28：关闭主窗口只是隐藏，页面不重新挂载）', () => {
  const HOUR = 3_600_000

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  })

  afterEach(() => {
    cleanup()
    disposeControllers()
    vi.useRealTimers()
  })

  async function tick(): Promise<void> {
    await act(async () => {
      vi.advanceTimersByTime(31_000)
    })
    await settle()
  }

  function runningSession(startedAt: number): WorkSession {
    return session({
      id: 'wss_run', taskId: TASK.id, status: 'running', startedAt, endedAt: null, lastActivityAt: startedAt, pauseCount: 0,
      intervals: [{ startAt: startedAt, endAt: null }],
    })
  }

  /** 会话列表和详情读同一个会话，测试里改它再推 data.changed。 */
  function sessionBridge(read: () => WorkSession): FakeBridge {
    return mainBridge()
      .handle('tasks.detail', () => ok(detail({ sessions: [read()] })))
      .handle('projects.list', () => ok([PROJECT]))
      .handle('sessions.detail', () => ok({ session: read(), taskTitle: TASK.title, projectName: PROJECT.name, entries: [] }))
  }

  function rowTotal(): string {
    return actual().querySelector('.db-trow-dur')?.textContent ?? ''
  }

  function panelIntervals(): string[] {
    return [...document.querySelectorAll('.db-session-detail section:first-of-type .db-sd-rows li')].map(element => element.textContent)
  }

  function expandSession(): void {
    fireEvent.click(actual().querySelector('button.db-trow')!)
  }

  it('「添加时段」按点击那一刻预填：10:00 打开、15:30 才点，是 16:00 起，不是已经过去的 11:00', async () => {
    const clock = { now: at('2026-11-11', '10:00') }
    await mountMain(taskBridge(), { name: 'task', id: TASK.id }, { now: () => clock.now })
    clock.now = at('2026-11-11', '15:30')
    await tick()
    const editor = openAdd()
    await settle()
    // 今天 09:00–12:00 那段已经过去：从下一个整点开始，长度是预计的 4 小时。
    expect(fieldValues(editor)).toEqual(['11-11 周三', '16:00', '20:00'])
  })

  it('接在今天最后一段之后：昨晚 23:30 打开、今早 9:00 才点，今天已有 14:00–16:00，预填 16:00 起', async () => {
    const clock = { now: at('2026-11-11', '23:30') }
    await mountMain(taskBridge(), { name: 'task', id: TASK.id }, { now: () => clock.now })
    clock.now = at('2026-11-12', '09:00')
    await tick()
    const editor = openAdd()
    await settle()
    expect(fieldValues(editor)).toEqual(['11-12 周四', '16:00', '20:00'])
  })

  it('23:30 点「添加时段」：预填明天 9:00 起，不预填已经开始或半夜的时段', async () => {
    await mountMain(taskBridge(), { name: 'task', id: TASK.id }, { now: () => at('2026-11-11', '23:30') })
    const editor = openAdd()
    await settle()
    expect(fieldValues(editor)).toEqual(['11-12 周四', '09:00', '13:00'])
  })

  it.each([1440, 3000])('预计投入 %i 分钟：预填明天 9:00 到当天结束，直接保存结束于次日 00:00', async (estimateMinutes) => {
    const long = { ...TASK, estimateMinutes }
    const bridge = taskBridge(taskDetail(long, { item: taskItem(long, { projectName: PROJECT.name }), project: PROJECT }))
      .handle('blocks.check', ({ draft }) => ok(realCheck(draft, null)))
    await mountMain(bridge, { name: 'task', id: TASK.id }, { now: () => at('2026-11-11', '23:30') })
    const editor = openAdd()
    await settle()
    expect(fieldValues(editor)).toEqual(['11-12 周四', '09:00', '24:00'])
    fireEvent.click(within(editor).getByRole('button', { name: '添加' }))
    await settle()
    expect(bridge.callsTo('blocks.create')).toHaveLength(1)
    expect(bridge.callsTo('blocks.create')[0]?.draft).toMatchObject({ startAt: at('2026-11-12', '09:00'), endAt: at('2026-11-13', '00:00') })
  })

  it('展开的会话详情：进行中的区间跟着走；刚恢复的区间比上一次刷新晚开始时显示 0 分，不是负数', async () => {
    const start = at('2026-11-11', '10:00')
    const clock = { now: start }
    let current = runningSession(start)
    const bridge = sessionBridge(() => current)
    await mountMain(bridge, { name: 'task', id: TASK.id }, { now: () => clock.now })
    expandSession()
    await settle()
    expect(panelIntervals()).toEqual(['10:00–进行中 · 0 分'])

    clock.now = start + HOUR
    await tick()
    expect(rowTotal()).toBe('1 小时')
    expect(panelIntervals()).toEqual(['10:00–进行中 · 1 小时'])

    // 11:00 暂停、11:05 恢复：页面上的 now 还停在上一次刷新（11:00），新区间比它晚开始。
    const resumed = at('2026-11-11', '11:05')
    clock.now = resumed
    current = { ...current, pauseCount: 1, intervals: [{ startAt: start, endAt: start + HOUR }, { startAt: resumed, endAt: null }] }
    act(() => {
      bridge.emit('data.changed', { kinds: ['sessions'] })
    })
    await settle()
    expect(panelIntervals()).toEqual(['10:00–11:00 · 1 小时', '11:05–进行中 · 0 分'])

    clock.now = resumed + HOUR / 2
    await tick()
    expect(rowTotal()).toBe('1 小时 30 分')
    expect(panelIntervals()).toEqual(['10:00–11:00 · 1 小时', '11:05–进行中 · 30 分'])
  })

  it('待核对的会话：详情里的区间也只算到最后活动时间，时间再走也不变（9.7）', async () => {
    const start = at('2026-11-11', '08:00')
    const clock = { now: at('2026-11-11', '10:00') }
    const pending = { ...runningSession(start), lastActivityAt: at('2026-11-11', '08:30'), reconcilePending: true }
    await mountMain(sessionBridge(() => pending), { name: 'task', id: TASK.id }, { now: () => clock.now })
    expandSession()
    await settle()
    expect(panelIntervals()[0]).toContain(' · 30 分')
    clock.now += HOUR
    await tick()
    expect(rowTotal()).toBe('30 分')
    expect(panelIntervals()[0]).toContain(' · 30 分')
  })

  it('待核对且时钟回拨过：回拨之后才开始的区间算到回拨后的最后活动时间，详情里各区间加起来等于这一行的累计', async () => {
    const start = at('2026-11-11', '08:00')
    const clock = { now: at('2026-11-11', '08:20') }
    const pending = {
      ...runningSession(start),
      // 工作 30 分钟、暂停、回拨到 8:10、核对选保留、继续 5 分钟：最后活动时间退回到回拨之后的 8:15（C35）
      lastActivityAt: at('2026-11-11', '08:15'),
      reconcilePending: true,
      pauseCount: 1,
      intervals: [{ startAt: start, endAt: at('2026-11-11', '08:30') }, { startAt: at('2026-11-11', '08:10'), endAt: null }],
    }
    await mountMain(sessionBridge(() => pending), { name: 'task', id: TASK.id }, { now: () => clock.now })
    expandSession()
    await settle()
    expect(rowTotal()).toBe('35 分')
    expect(panelIntervals()[0]).toContain(' · 30 分')
    expect(panelIntervals()[1]).toContain(' · 5 分')
  })

  it('时钟回拨后两段的起点相同：两段都显示，React 不报重复的 key', async () => {
    const start = at('2026-11-11', '08:00')
    const clock = { now: at('2026-11-11', '08:20') }
    const rolledBack = {
      ...runningSession(start),
      pauseCount: 1,
      intervals: [{ startAt: start, endAt: at('2026-11-11', '08:10') }, { startAt: start, endAt: null }],
    }
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await mountMain(sessionBridge(() => rolledBack), { name: 'task', id: TASK.id }, { now: () => clock.now })
      expandSession()
      await settle()
      expect(panelIntervals()).toHaveLength(2)
      expect(errors.mock.calls.filter(args => String(args[0]).includes('same key'))).toEqual([])
    } finally {
      errors.mockRestore()
    }
  })
})

describe('任务 Sheet 头部的「⋯」（审查 1：一点就崩、整窗空白）', () => {
  /** 时钟要会走（生产就是 Date.now），固定时钟下 useNow 的 setNow 被判等跳过，问题被盖住。 */
  it('会走的时钟下第一次点就弹出菜单；关掉再开一次也行，窗口不空白', async () => {
    let tick = 0
    const { controller } = await mountMain(taskBridge(), { name: 'week', date: '2026-11-11' }, { now: () => NOW + (tick += 7) })
    act(() => {
      controller.openTaskDetails(TASK.id, TASK.title)
    })
    await settle()
    for (let round = 0; round < 2; round += 1) {
      const sheet = screen.getByRole('dialog', { name: '任务详情' })
      fireEvent.click(within(sheet).getByRole('button', { name: '更多操作' }))
      await settle()
      const menu = screen.getByRole('menu', { name: '更多操作' })
      expect(within(menu).getByRole('menuitem', { name: '归档' })).toBeTruthy()
      fireEvent.keyDown(menu, { key: 'Escape' })
      await settle()
      expect(screen.queryByRole('menu', { name: '更多操作' })).toBeNull()
    }
    expect(document.querySelector('.db-app')).not.toBeNull()
    expect(screen.getByRole('dialog', { name: '任务详情' })).toBeTruthy()
  })
})

describe('任务详情：结构（T-03、5.5，V0.1.1 重做）', () => {
  it('计划和实际专注分开：时段只在「计划」里，会话只在「实际专注」里，标题行各写段数、次数和总时长', async () => {
    await mountMain(taskBridge(), { name: 'task', id: TASK.id })
    expect(screen.getByRole('heading', { name: '实现最小对照' })).toBeTruthy()

    const plan = planned()
    expect(within(plan).getByRole('heading').textContent).toBe('计划')
    expect(plan.querySelector('.db-tsec-meta')?.textContent).toBe('2 段 · 共 5 小时 · 预计 4 小时')
    expect(within(plan).getAllByRole('group', { name: /^11-1/ }).map(row => row.getAttribute('aria-label'))).toEqual([
      // 现在是 11-11 10:00，正在第一段里。
      '11-11 周三 今天 · 09:00–12:00 · 3 小时 · 现在',
      '11-12 周四 明天 · 14:00–16:00 · 2 小时 · 来源：已确认的 AI 建议',
    ])
    expect(within(plan).queryByText(/10:53/)).toBeNull()

    const done = actual()
    expect(within(done).getByRole('heading').textContent).toBe('实际专注')
    expect(done.querySelector('.db-tsec-meta')?.textContent).toBe('1 次 · 共 1 小时 48 分')
    expect(within(done).getByRole('button', { name: '11-11 周三 今天 · 09:05–10:53 · 1 小时 48 分 · 暂停 1 次' })).toBeTruthy()
    expect(within(done).queryByText(/12:00/)).toBeNull()

    expect(screen.getByRole('button', { name: '周五 11-13 截止 · 还剩 2 天' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '预计 4 小时' })).toBeTruthy()
    // 「安排时间」和「编辑任务」都去掉了：加计划在「计划」里，字段点了就改。
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: '安排时间' })).toBeNull()
    expect(screen.queryByRole('button', { name: '编辑任务' })).toBeNull()
  })

  it('当天截止写「今天截止」，用提醒色；过期的用红色并写过期几天；已完成的只写日期，不算过期', async () => {
    const dueToday = { ...TASK, dueDate: '2026-11-11' }
    await mountMain(taskBridge(detail({ item: taskItem(dueToday, { projectName: PROJECT.name, daysUntilDue: 0 }) })), { name: 'task', id: TASK.id })
    expect(screen.getByRole('button', { name: '今天截止' }).getAttribute('data-tone')).toBe('today')
    cleanup()
    disposeControllers()
    const late = { ...TASK, dueDate: '2026-11-09' }
    await mountMain(taskBridge(detail({ item: taskItem(late, { projectName: PROJECT.name, overdue: true, daysUntilDue: -2 }) })), { name: 'task', id: TASK.id })
    expect(screen.getByRole('button', { name: '周一 11-09 截止 · 已过期 2 天' }).getAttribute('data-tone')).toBe('overdue')
    cleanup()
    disposeControllers()
    const finished = { ...TASK, dueDate: '2026-11-09', status: 'done' as const }
    await mountMain(taskBridge(detail({ item: taskItem(finished, { projectName: PROJECT.name }) })), { name: 'task', id: TASK.id })
    expect(screen.getByRole('button', { name: '周一 11-09 截止' }).getAttribute('data-tone')).toBeNull()
  })

  it('截止时间写在日期后面；今天截止的过了时间仍是「今天」，按日期算', async () => {
    const timed = { ...TASK, dueTime: '14:30' }
    await mountMain(taskBridge(detail({ item: taskItem(timed, { projectName: PROJECT.name, daysUntilDue: 2 }) })), { name: 'task', id: TASK.id })
    expect(screen.getByRole('button', { name: '周五 11-13 14:30 截止 · 还剩 2 天' })).toBeTruthy()
    cleanup()
    disposeControllers()
    const dueToday = { ...TASK, dueDate: '2026-11-11', dueTime: '00:30' }
    await mountMain(taskBridge(detail({ item: taskItem(dueToday, { projectName: PROJECT.name, daysUntilDue: 0 }) })), { name: 'task', id: TASK.id })
    expect(screen.getByRole('button', { name: '今天 00:30 截止' }).getAttribute('data-tone')).toBe('today')
    cleanup()
    disposeControllers()
    const late = { ...TASK, dueDate: '2026-11-09', dueTime: '18:00' }
    await mountMain(taskBridge(detail({ item: taskItem(late, { projectName: PROJECT.name, overdue: true, daysUntilDue: -2 }) })), { name: 'task', id: TASK.id })
    expect(screen.getByRole('button', { name: '周一 11-09 18:00 截止 · 已过期 2 天' }).getAttribute('data-tone')).toBe('overdue')
  })

  it('截止时间：有截止日期时才有「添加时间」；点一下写 09:00，改时刻、清除各写一次，只带 dueTime', async () => {
    const bridge = taskBridge()
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(screen.getByRole('button', { name: '添加时间' }))
    await settle()
    expect(bridge.callsTo('tasks.update')).toEqual([{ id: TASK.id, dueTime: '09:00' }])
    cleanup()
    disposeControllers()

    const timed = { ...TASK, dueTime: '09:00' }
    const withTime = taskBridge(detail({ item: taskItem(timed, { projectName: PROJECT.name, daysUntilDue: 2 }) }))
    await mountMain(withTime, { name: 'task', id: TASK.id })
    const input = screen.getByRole('combobox', { name: /^截止时间 09:00/ })
    fireEvent.change(input, { target: { value: '1830' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await settle()
    expect(withTime.callsTo('tasks.update')).toEqual([{ id: TASK.id, dueTime: '18:30' }])
    fireEvent.click(screen.getByRole('button', { name: '清除截止时间' }))
    await settle()
    expect(withTime.callsTo('tasks.update').at(-1)).toEqual({ id: TASK.id, dueTime: null })
  })

  it('没有截止日期时不显示「添加时间」', async () => {
    const noDue = { ...TASK, dueDate: null }
    await mountMain(taskBridge(detail({ item: taskItem(noDue, { projectName: PROJECT.name }) })), { name: 'task', id: TASK.id })
    expect(screen.queryByRole('button', { name: '添加时间' })).toBeNull()
  })

  it('没有计划、没有会话时：空状态里直接放「添加时段」，实际专注提示怎样开始', async () => {
    await mountMain(taskBridge(detail({ blocks: [], sessions: [], actualMs: 0 })), { name: 'task', id: TASK.id })
    expect(planned().querySelector('.db-tsec-meta')?.textContent).toBe('')
    expect(within(planned()).getByText('还没有安排时间。')).toBeTruthy()
    expect(within(planned()).getAllByRole('button', { name: '添加时段' })).toHaveLength(1)
    expect(actual().querySelector('.db-tsec-meta')?.textContent).toBe('')
    expect(within(actual()).getByText('还没有专注过。')).toBeTruthy()
    expect(screen.getByText('还没有和教练聊过这个任务，也没有复盘引用它。')).toBeTruthy()
  })
})

describe('任务详情：完成与状态（T-02、D40）', () => {
  it('有未结束会话时点完成勾选框：让用户选「结束专注后完成」或「不结束专注，只完成任务」', async () => {
    const bridge = taskBridge().handle('tasks.setStatus', (params) => {
      return params.openSession === undefined ? fail('daybook/task/session-open') : ok({ ...TASK, status: 'done' })
    })
    await mountMain(bridge, { name: 'task', id: TASK.id })
    const check = screen.getByRole('checkbox', { name: /^完成任务/ })
    expect(check.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(check)
    await settle()
    const dialog = screen.getByRole('alertdialog', { name: '这个任务还有未结束的专注' })
    expect(within(dialog).getAllByRole('button').map(button => button.textContent)).toEqual(['取消', '不结束专注，只完成任务', '结束专注后完成'])
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '结束专注后完成' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '结束专注后完成' }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus')).toEqual([
      { id: TASK.id, status: 'done' },
      { id: TASK.id, status: 'done', openSession: 'end' },
    ])
    expect(screen.queryByRole('dialog', { name: '这个任务还有未结束的专注' })).toBeNull()
  })

  it('已完成的任务：勾选框打勾，再点一下恢复为待办', async () => {
    const finished = { ...TASK, status: 'done' as const }
    const bridge = taskBridge(detail({ item: taskItem(finished, { projectName: PROJECT.name }) })).handle('tasks.setStatus', () => ok(TASK))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    const check = screen.getByRole('checkbox', { name: /^完成任务/ })
    expect(check.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(check)
    await settle()
    expect(bridge.callsTo('tasks.setStatus')).toEqual([{ id: TASK.id, status: 'todo' }])
    expect(screen.getByText('状态已改为「待办」')).toBeTruthy()
  })

  it('选「不结束专注，只完成任务」时会话照常计时；取消则什么都不改', async () => {
    const bridge = taskBridge().handle('tasks.setStatus', params => (params.openSession === undefined ? fail('daybook/task/session-open') : ok(TASK)))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(screen.getByRole('button', { name: '状态：进行中' }))
    fireEvent.click(within(screen.getByRole('menu', { name: '状态' })).getByRole('menuitemradio', { name: '已完成' }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus')).toHaveLength(1)
    fireEvent.click(screen.getByRole('checkbox', { name: /^完成任务/ }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '不结束专注，只完成任务' }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus').at(-1)).toEqual({ id: TASK.id, status: 'done', openSession: 'keep' })
  })

  it('状态菜单：当前状态打勾，点当前状态不写，只有点了别的状态才写；归档的任务属性只读', async () => {
    const bridge = taskBridge().handle('tasks.setStatus', () => ok({ ...TASK, status: 'todo' }))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    const chip = screen.getByRole('button', { name: '状态：进行中' })
    fireEvent.click(chip)
    let menu = screen.getByRole('menu', { name: '状态' })
    expect(within(menu).getAllByRole('menuitemradio').map(item => `${item.textContent}:${item.getAttribute('aria-checked')}`)).toEqual([
      '待办:false', '进行中:true', '已完成:false',
    ])
    // 菜单打开时焦点在第一项；方向键不改任何东西，点当前状态只关菜单。
    expect(document.activeElement).toBe(within(menu).getByRole('menuitemradio', { name: '待办' }))
    fireEvent.keyDown(within(menu).getByRole('menuitemradio', { name: '待办' }), { key: 'ArrowDown' })
    fireEvent.click(within(menu).getByRole('menuitemradio', { name: '进行中' }))
    await settle()
    expect(screen.queryByRole('menu', { name: '状态' })).toBeNull()
    expect(bridge.callsTo('tasks.setStatus')).toEqual([])
    fireEvent.click(chip)
    menu = screen.getByRole('menu', { name: '状态' })
    fireEvent.click(within(menu).getByRole('menuitemradio', { name: '待办' }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus')).toEqual([{ id: TASK.id, status: 'todo' }])

    cleanup()
    disposeControllers()
    const archived = { ...TASK, archivedAt: NOW }
    await mountMain(taskBridge(detail({ item: taskItem(archived, { projectName: PROJECT.name }) })), { name: 'task', id: TASK.id })
    // 已归档：属性是纯文字、勾选框是图形，不渲染任何编辑控件。
    for (const name of [/^状态：/, /^项目：/, /截止 · 还剩/, /^预计/, /^开始专注/, /^添加时段/, /^记一条/, /^和教练聊/]) {
      expect(screen.queryByRole('button', { name })).toBeNull()
    }
    expect(screen.queryByRole('checkbox', { name: /^完成任务/ })).toBeNull()
    expect(screen.getByRole('img', { name: '进行中' })).toBeTruthy()
    expect(screen.getByText('预计 4 小时')).toBeTruthy()
  })

  it('会话待核对时完成任务：不提供「结束专注后完成」，改为「去核对」或「不结束专注，只完成任务」（9.7）', async () => {
    const pending = session({
      id: 'wss_pending', taskId: TASK.id, status: 'running', endedAt: null, reconcilePending: true, pauseCount: 0,
      startedAt: at('2026-11-11', '08:00'), lastActivityAt: at('2026-11-11', '08:30'), intervals: [{ startAt: at('2026-11-11', '08:00'), endAt: null }],
    })
    const info: ReconcileInfo = { session: pending, taskTitle: TASK.title, lastActivityAt: pending.lastActivityAt, gapMs: NOW - pending.lastActivityAt, reason: 'long-gap' }
    const bridge = taskBridge()
      .handle('sessions.current', () => ok(currentSession(pending)))
      .handle('tasks.setStatus', params => (params.openSession === undefined ? fail('daybook/task/session-open') : ok({ ...TASK, status: 'done' })))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    bridge.handle('sessions.pendingReconcile', () => ok(info))
    fireEvent.click(screen.getByRole('checkbox', { name: /^完成任务/ }))
    await settle()
    let dialog = screen.getByRole('alertdialog', { name: '这个任务还有未结束的专注' })
    expect(dialog.textContent).toContain('还没有核对')
    expect(within(dialog).getAllByRole('button').map(button => button.textContent)).toEqual(['取消', '不结束专注，只完成任务', '去核对'])
    fireEvent.click(within(dialog).getByRole('button', { name: '去核对' }))
    await settle()
    expect(screen.getByRole('dialog', { name: '核对未结束的专注' })).toBeTruthy()
    expect(bridge.callsTo('tasks.setStatus')).toEqual([{ id: TASK.id, status: 'done' }])
    fireEvent.click(screen.getByRole('button', { name: '稍后核对' }))
    await settle()
    // 保持会话并完成：不碰会话，照常完成。
    fireEvent.click(screen.getByRole('checkbox', { name: /^完成任务/ }))
    await settle()
    dialog = screen.getByRole('alertdialog', { name: '这个任务还有未结束的专注' })
    fireEvent.click(within(dialog).getByRole('button', { name: '不结束专注，只完成任务' }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus').at(-1)).toEqual({ id: TASK.id, status: 'done', openSession: 'keep' })
  })

  it('带着选择再请求还是失败：只说明原因（待核对时带「去核对」），不再弹同一个选择框', async () => {
    const bridge = taskBridge().handle('tasks.setStatus', params => (params.openSession === undefined
      ? fail('daybook/task/session-open')
      : fail('daybook/session/reconcile-pending')))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(screen.getByRole('checkbox', { name: /^完成任务/ }))
    await settle()
    fireEvent.click(within(screen.getByRole('alertdialog', { name: '这个任务还有未结束的专注' })).getByRole('button', { name: '结束专注后完成' }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus')).toHaveLength(2)
    expect(screen.queryByRole('dialog', { name: '这个任务还有未结束的专注' })).toBeNull()
    const toast = document.querySelector<HTMLElement>('.db-toast-error')!
    expect(toast.textContent).toContain('这段专注需要先核对')
    expect(within(toast).getByRole('button', { name: '去核对' })).toBeTruthy()
  })
})

describe('任务详情：就地编辑标题、说明和属性', () => {
  it('标题点一下就改：回车保存；Esc 放弃；组字中的回车不保存；空标题不保存并原地说明', async () => {
    const bridge = taskBridge()
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(within(screen.getByRole('heading', { name: '实现最小对照' })).getByRole('button'))
    let input = screen.getByRole('textbox', { name: '标题' })
    expect(document.activeElement).toBe(input)
    fireEvent.change(input, { target: { value: '  实现最小对照（第二版）  ' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    await settle()
    expect(bridge.callsTo('tasks.update')).toEqual([])
    fireEvent.keyDown(input, { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('tasks.update')).toEqual([{ id: TASK.id, title: '实现最小对照（第二版）' }])
    expect(screen.queryByRole('textbox', { name: '标题' })).toBeNull()

    fireEvent.click(within(screen.getByRole('heading', { name: '实现最小对照' })).getByRole('button'))
    input = screen.getByRole('textbox', { name: '标题' })
    fireEvent.change(input, { target: { value: '不要了' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('textbox', { name: '标题' })).toBeNull()
    expect(bridge.callsTo('tasks.update')).toHaveLength(1)

    fireEvent.click(within(screen.getByRole('heading', { name: '实现最小对照' })).getByRole('button'))
    input = screen.getByRole('textbox', { name: '标题' })
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await settle()
    expect(within(screen.getByRole('dialog', { name: '任务详情' })).getByRole('alert').textContent).toBe('任务标题不能为空')
    expect(bridge.callsTo('tasks.update')).toHaveLength(1)
  })

  it('说明一直可以编辑：停止输入 800ms 自动保存，失焦立即保存；失败时保留内容、写明原因，可以重试', async () => {
    let description = ''
    let failNext = false
    const bridge = taskBridge()
      .handle('tasks.detail', () => ok(detail({ blocks: [], sessions: [], item: taskItem({ ...TASK, description }, { projectName: PROJECT.name, daysUntilDue: 2 }) })))
      .handle('tasks.update', (params) => {
        if (failNext) {
          failNext = false
          return fail('daybook/db/write-failed')
        }
        description = params.description ?? description
        return ok({ ...TASK, description })
      })
    await mountMain(bridge, { name: 'task', id: TASK.id })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const box = screen.getByRole('textbox', { name: '说明' })
      expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
      replaceEditorText(box, '先定评价标准')
      act(() => {
        vi.advanceTimersByTime(799)
      })
      await settle()
      expect(bridge.callsTo('tasks.update')).toEqual([])
      act(() => {
        vi.advanceTimersByTime(1)
      })
      await settle()
      expect(bridge.callsTo('tasks.update')).toEqual([{ id: TASK.id, description: '先定评价标准' }])
      expect(screen.getByText('已保存')).toBeTruthy()

      // 失焦立即保存，不等计时
      replaceEditorText(box, '先定评价标准，再跑对照')
      fireEvent.focusOut(box)
      await settle()
      expect(bridge.callsTo('tasks.update').at(-1)).toEqual({ id: TASK.id, description: '先定评价标准，再跑对照' })
      expect(bridge.callsTo('tasks.update')).toHaveLength(2)

      // 失败：内容留着，写明原因；点「重试」再存
      failNext = true
      replaceEditorText(box, '这次存不上')
      fireEvent.focusOut(box)
      await settle()
      expect(screen.getByRole('alert').textContent).toContain('没有保存上')
      expect(editorText(box)).toBe('这次存不上')
      fireEvent.click(screen.getByRole('button', { name: '重试' }))
      await settle()
      expect(bridge.callsTo('tasks.update').at(-1)).toEqual({ id: TASK.id, description: '这次存不上' })
      expect(description).toBe('这次存不上')
      expect(screen.getByText('已保存')).toBeTruthy()
      expect(screen.queryByRole('alert')).toBeNull()

      // 没到 800ms 就关掉 Sheet：卸载时补存，不丢字
      replaceEditorText(box, '关之前写的')
      fireEvent.keyDown(box, { key: 'Escape' })
      await settle()
      expect(screen.queryByRole('dialog', { name: '任务详情' })).toBeNull()
      expect(bridge.callsTo('tasks.update').at(-1)).toEqual({ id: TASK.id, description: '关之前写的' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('已归档的任务：说明按格式只读显示，不是编辑框', async () => {
    const archived = { ...TASK, archivedAt: NOW, description: '**先定**评价标准' }
    const bridge = taskBridge(detail({ blocks: [], sessions: [], item: taskItem(archived, { projectName: PROJECT.name }) }))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    const dialog = screen.getByRole('dialog', { name: '任务详情' })
    expect(within(dialog).queryByRole('textbox', { name: '说明' })).toBeNull()
    expect(dialog.querySelector('.db-task-desc strong')?.textContent).toBe('先定')
  })

  it('截止日期：快捷项和月历里点一天就写；可以清除', async () => {
    const bridge = taskBridge()
    await mountMain(bridge, { name: 'task', id: TASK.id })
    const dueButton = (): HTMLElement => screen.getByRole('button', { name: /截止 · 还剩 2 天/ })
    fireEvent.click(dueButton())
    let panel = screen.getByRole('dialog', { name: '截止日期' })
    // 11-11 是周三：下周一是 11-16。
    fireEvent.click(within(panel).getByRole('button', { name: /^明天/ }))
    await settle()
    expect(bridge.callsTo('tasks.update')).toEqual([{ id: TASK.id, dueDate: '2026-11-12' }])
    expect(screen.queryByRole('dialog', { name: '截止日期' })).toBeNull()

    fireEvent.click(dueButton())
    panel = screen.getByRole('dialog', { name: '截止日期' })
    fireEvent.click(within(panel).getByRole('button', { name: '11 月 20 日' }))
    await settle()
    expect(bridge.callsTo('tasks.update').at(-1)).toEqual({ id: TASK.id, dueDate: '2026-11-20' })

    fireEvent.click(dueButton())
    panel = screen.getByRole('dialog', { name: '截止日期' })
    fireEvent.click(within(panel).getByRole('button', { name: /^下周一/ }))
    await settle()
    expect(bridge.callsTo('tasks.update').at(-1)).toEqual({ id: TASK.id, dueDate: '2026-11-16' })

    fireEvent.click(dueButton())
    fireEvent.click(within(screen.getByRole('dialog', { name: '截止日期' })).getByRole('button', { name: '清除截止日期' }))
    await settle()
    expect(bridge.callsTo('tasks.update').at(-1)).toEqual({ id: TASK.id, dueDate: null })
  })

  it('预计用时：快捷项点了就写；自己填分钟数按「确定」才写，不是正整数时不能确定', async () => {
    const bridge = taskBridge()
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(screen.getByRole('button', { name: '预计 4 小时' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: '预计用时' })).getByRole('button', { name: '1 小时' }))
    await settle()
    expect(bridge.callsTo('tasks.update')).toEqual([{ id: TASK.id, estimateMinutes: 60 }])

    fireEvent.click(screen.getByRole('button', { name: '预计 4 小时' }))
    const panel = screen.getByRole('dialog', { name: '预计用时' })
    const minutes = within(panel).getByLabelText('分钟数')
    fireEvent.change(minutes, { target: { value: '一小时' } })
    expect(within(panel).getByRole<HTMLButtonElement>('button', { name: '确定' }).disabled).toBe(true)
    expect(within(panel).getByRole('alert').textContent).toBe('预计用时必须是正整数分钟')
    fireEvent.change(minutes, { target: { value: '90' } })
    fireEvent.keyDown(minutes, { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('tasks.update').at(-1)).toEqual({ id: TASK.id, estimateMinutes: 90 })
  })

  it('有会话或记录的任务不能改项目：标签带锁，点开说明原因（T-06）', async () => {
    const bridge = taskBridge().handle('tasks.move', () => ok(TASK))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(screen.getByRole('button', { name: '项目：方案验证（已锁定）' }))
    const panel = screen.getByRole('dialog', { name: '项目' })
    expect(panel.textContent).toContain('不能移到别的项目')
    expect(within(panel).queryByRole('option')).toBeNull()
    expect(bridge.callsTo('tasks.move')).toEqual([])
  })

  it('没有历史的任务改项目：可以搜索，方向键只移动高亮，回车或点一下才移动', async () => {
    const bridge = taskBridge(detail({ canMove: true, sessions: [] })).handle('tasks.move', () => ok({ ...TASK, projectId: OTHER_PROJECT.id }))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(screen.getByRole('button', { name: '项目：方案验证' }))
    await settle()
    const panel = screen.getByRole('dialog', { name: '项目' })
    const search = within(panel).getByRole('combobox', { name: '搜索项目' })
    expect(document.activeElement).toBe(search)
    // 打开时高亮任务现在的项目。
    expect(within(panel).getAllByRole('option').map(option => `${option.textContent}:${option.getAttribute('aria-selected')}`)).toEqual([
      '无项目:false', '方案验证:true', '论文写作:false',
    ])
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    await settle()
    expect(within(panel).getByRole('option', { name: '论文写作' }).getAttribute('aria-selected')).toBe('true')
    expect(bridge.callsTo('tasks.move')).toEqual([])
    fireEvent.change(search, { target: { value: '论文' } })
    expect(within(panel).getAllByRole('option').map(option => option.textContent)).toEqual(['论文写作'])
    fireEvent.keyDown(search, { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('tasks.move')).toEqual([{ id: TASK.id, projectId: OTHER_PROJECT.id }])
    expect(screen.getByText('已移到「论文写作」')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '项目：方案验证' }))
    await settle()
    fireEvent.click(within(screen.getByRole('dialog', { name: '项目' })).getByRole('option', { name: '无项目' }))
    await settle()
    expect(bridge.callsTo('tasks.move').at(-1)).toEqual({ id: TASK.id, projectId: null })
  })

  it('浮层按 Esc 关闭，焦点回到触发它的标签；点外面也会关闭', async () => {
    await mountMain(taskBridge(), { name: 'task', id: TASK.id })
    const chip = screen.getByRole('button', { name: '预计 4 小时' })
    fireEvent.click(chip)
    const panel = screen.getByRole('dialog', { name: '预计用时' })
    fireEvent.keyDown(within(panel).getByLabelText('分钟数'), { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('dialog', { name: '预计用时' })).toBeNull()
    expect(document.activeElement).toBe(chip)
    fireEvent.click(chip)
    expect(screen.getByRole('dialog', { name: '预计用时' })).toBeTruthy()
    fireEvent.mouseDown(document.body)
    await settle()
    expect(screen.queryByRole('dialog', { name: '预计用时' })).toBeNull()
  })

  it('「⋯」里归档；归档后顶部说明可以取消归档', async () => {
    const bridge = taskBridge().handle('tasks.archive', () => ok({ ...TASK, archivedAt: NOW }))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(within(screen.getByRole('menu', { name: '更多操作' })).getByRole('menuitem', { name: '归档' }))
    await settle()
    expect(bridge.callsTo('tasks.archive')).toEqual([{ id: TASK.id }])
    cleanup()
    disposeControllers()

    const archived = { ...TASK, archivedAt: NOW }
    const again = taskBridge(detail({ item: taskItem(archived, { projectName: PROJECT.name }) })).handle('tasks.unarchive', () => ok(TASK))
    await mountMain(again, { name: 'task', id: TASK.id })
    const note = screen.getByRole('note')
    expect(note.textContent).toContain('这个任务已归档。')
    fireEvent.click(within(note).getByRole('button', { name: '取消归档' }))
    await settle()
    expect(again.callsTo('tasks.unarchive')).toEqual([{ id: TASK.id }])
  })
})

describe('任务详情：计划时段（C-03，V0.1.2 就地添加、核心表单修改、确认后移除）', () => {
  it('在「计划」里连续添加两段：预填接在今天最后一段之后，打开时焦点在日期按钮，保存后表单收起', async () => {
    const bridge = taskBridge()
    await mountMain(bridge, { name: 'task', id: TASK.id })
    let editor = openAdd()
    await settle()
    // 现在 10:00，今天 09:00–12:00 已有一段：从 12:00 起，长度是预计的 4 小时。
    expect(fieldValues(editor)).toEqual(['11-11 周三', '12:00', '16:00'])
    expect(document.activeElement).toBe(within(editor).getByRole('combobox', { name: '日期' }))
    setTime(editor, '结束', '13:00')
    expect(fieldValues(editor)).toEqual(['11-11 周三', '12:00', '13:00'])
    expect(within(editor).getByText('1 小时')).toBeTruthy()
    fireEvent.click(within(editor).getByRole('button', { name: '添加' }))
    await settle()
    expect(bridge.callsTo('blocks.create')).toEqual([{
      draft: { kind: 'task', taskId: TASK.id, title: '', startAt: at('2026-11-11', '12:00'), endAt: at('2026-11-11', '13:00'), note: '' },
      acceptOverlap: false,
    }])
    expect(within(planned()).queryByRole('group', { name: '添加时段' })).toBeNull()
    expect(screen.getByText('已添加 11-11 12:00–13:00')).toBeTruthy()
    expect(document.activeElement).toBe(within(planned()).getByRole('button', { name: '添加时段' }))

    editor = openAdd()
    await settle()
    pickDay(editor, '日期', 11, 12)
    setTime(editor, '开始', '09:00')
    setTime(editor, '结束', '10:30')
    fireEvent.click(within(editor).getByRole('button', { name: '添加' }))
    await settle()
    expect(bridge.callsTo('blocks.create')[1]?.draft).toMatchObject({ startAt: at('2026-11-12', '09:00'), endAt: at('2026-11-12', '10:30') })
  })

  it('时刻键入不合法时红字说明原因，点「添加」不提交、焦点回到出错的字段；Esc 取消表单', async () => {
    const bridge = taskBridge()
    await mountMain(bridge, { name: 'task', id: TASK.id })
    const editor = openAdd()
    await settle()
    const start = within(editor).getByRole<HTMLInputElement>('combobox', { name: /^开始 / })
    fireEvent.change(start, { target: { value: '24:00' } })
    // 点「添加」时指针按下先让输入框失焦：键入的值先生效（出错就标红），这次点击看到的是生效后的结果。
    fireEvent.blur(start)
    fireEvent.click(within(editor).getByRole('button', { name: '添加' }))
    await settle()
    expect(within(editor).getByRole('alert').textContent).toBe('开始时刻不能是 24:00')
    expect(bridge.callsTo('blocks.create')).toEqual([])
    expect(document.activeElement).toBe(start)
    fireEvent.keyDown(start, { key: 'Escape' })
    await settle()
    expect(within(planned()).queryByRole('group', { name: '添加时段' })).toBeNull()
    expect(document.activeElement).toBe(within(planned()).getByRole('button', { name: '添加时段' }))
  })

  it('和已有安排重叠：写在这一行上方，列出重叠的块，按钮变成「仍然添加」，点了才写入', async () => {
    const meeting = calendarBlock(block({ id: 'blk_busy', kind: 'routine', taskId: null, title: '组会', startAt: at('2026-11-11', '12:30'), endAt: at('2026-11-11', '13:30') }))
    const bridge = taskBridge().handle('blocks.check', () => ok({ errors: [], warnings: [{ code: 'overlap', detail: 'blk_busy' }], overlaps: [meeting] }))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    const editor = openAdd()
    await waitFor(() => {
      expect(within(editor).getByRole('button', { name: '仍然添加' })).toBeTruthy()
    })
    expect(within(editor).getByText('12:30–13:30 组会 · 日常')).toBeTruthy()
    expect(within(editor).queryByRole('button', { name: '添加' })).toBeNull()
    fireEvent.click(within(editor).getByRole('button', { name: '仍然添加' }))
    await settle()
    expect(bridge.callsTo('blocks.create')).toHaveLength(1)
    expect(bridge.callsTo('blocks.create')[0]?.acceptOverlap).toBe(true)
  })

  it('结束早于开始是错误：不能添加，旁边给「拆成两段」；排在截止日期之后只提醒', async () => {
    const bridge = taskBridge()
    await mountMain(bridge, { name: 'task', id: TASK.id })
    const editor = openAdd()
    setTime(editor, '开始', '23:00')
    setTime(editor, '结束', '01:00')
    await waitFor(() => {
      expect(within(editor).getByText('时间块不能跨过午夜，请拆成两段')).toBeTruthy()
    })
    expect(within(editor).getByRole('button', { name: '添加' }).getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(within(editor).getByRole('button', { name: '添加' }))
    await settle()
    expect(bridge.callsTo('blocks.create')).toEqual([])

    pickDay(editor, '日期', 11, 14)
    setTime(editor, '开始', '09:00')
    setTime(editor, '结束', '10:00')
    await waitFor(() => {
      expect(within(editor).getByText(/晚于任务的截止日期/)).toBeTruthy()
    })
    expect(within(editor).getByRole('button', { name: '添加' }).getAttribute('aria-disabled')).toBeNull()
    fireEvent.click(within(editor).getByRole('button', { name: '添加' }))
    await settle()
    expect(bridge.callsTo('blocks.create')).toHaveLength(1)
  })

  it('拆成两段：第一段到 24:00、第二段在次日，保存时按两次普通的创建分别保存；删掉第二段回到一行', async () => {
    const bridge = taskBridge()
    await mountMain(bridge, { name: 'task', id: TASK.id })
    const editor = openAdd()
    setTime(editor, '开始', '23:00')
    setTime(editor, '结束', '01:00')
    await waitFor(() => {
      expect(within(editor).getByRole('button', { name: '拆成两段' })).toBeTruthy()
    })
    fireEvent.click(within(editor).getByRole('button', { name: '拆成两段' }))
    await settle()
    expect(fieldValues(editor)).toEqual(['11-11 周三', '23:00', '24:00'])
    const second = within(editor).getByRole('group', { name: '拆成两段' })
    expect(within(second).getByRole('combobox', { name: '第二段日期' }).textContent).toBe('11-12 周四')
    expect(within(second).getByRole<HTMLInputElement>('combobox', { name: /^第二段开始 / }).value).toBe('00:00')
    expect(within(second).getByRole<HTMLInputElement>('combobox', { name: /^第二段结束 / }).value).toBe('01:00')
    expect(within(editor).getByText('保存时按两个时间块分别保存')).toBeTruthy()
    fireEvent.click(within(second).getByRole('button', { name: '删掉第二段' }))
    await settle()
    expect(within(editor).queryByRole('group', { name: '拆成两段' })).toBeNull()
    expect(fieldValues(editor)).toEqual(['11-11 周三', '23:00', '24:00'])

    setTime(editor, '结束', '01:00')
    await waitFor(() => {
      expect(within(editor).getByRole('button', { name: '拆成两段' })).toBeTruthy()
    })
    fireEvent.click(within(editor).getByRole('button', { name: '拆成两段' }))
    await settle()
    fireEvent.click(within(editor).getByRole('button', { name: '添加' }))
    await settle()
    expect(bridge.callsTo('blocks.create').map(call => call.draft)).toMatchObject([
      { startAt: at('2026-11-11', '23:00'), endAt: at('2026-11-12', '00:00') },
      { startAt: at('2026-11-12', '00:00'), endAt: at('2026-11-12', '01:00') },
    ])
    expect(screen.getByText('已添加 11-11 23:00–24:00 和 11-12 00:00–01:00')).toBeTruthy()
  })

  it('每一行：悬停出三个图标；「修改」打开核心的时间块表单（带原来的日期和时刻），行上标出改过几次', async () => {
    const change: TimeBlockChange = {
      id: 1, blockId: 'blk_1', oldStart: at('2026-11-10', '09:00'), oldEnd: at('2026-11-10', '12:00'),
      newStart: at('2026-11-11', '09:00'), newEnd: at('2026-11-11', '12:00'), changedAt: at('2026-11-10', '21:00'), source: 'user', proposalId: null,
    }
    const bridge = taskBridge(detail({ blockChanges: [change] }))
    const { controller } = await mountMain(bridge, { name: 'task', id: TASK.id })
    const row = slotRow(/09:00–12:00/)
    expect(row.getAttribute('aria-label')).toBe('11-11 周三 今天 · 09:00–12:00 · 3 小时 · 现在 · 改过 1 次')
    expect(within(row).getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(['在日历中查看', '修改这个时段', '移除这个时段'])
    fireEvent.click(within(row).getByRole('button', { name: '修改这个时段' }))
    expect(controller.state.blockDialog).toMatchObject({
      mode: 'form', blockId: 'blk_1', taskTitle: TASK.title, initial: { kind: 'task', taskId: TASK.id, date: '2026-11-11', startMin: 540, endMin: 720 },
    })
  })

  it('移除先确认：默认焦点在「取消」，Esc 取消；点「移除时间块」才删这段计划', async () => {
    const bridge = taskBridge()
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(within(slotRow(/14:00–16:00/)).getByRole('button', { name: '移除这个时段' }))
    await settle()
    let dialog = screen.getByRole('alertdialog', { name: '移除这个时间块？' })
    expect(dialog.textContent).toContain('14:00–16:00')
    expect(dialog.textContent).toContain('日历上的这段计划')
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('dialog', { name: '移除这个时间块？' })).toBeNull()
    expect(bridge.callsTo('blocks.remove')).toEqual([])

    fireEvent.click(within(slotRow(/14:00–16:00/)).getByRole('button', { name: '移除这个时段' }))
    await settle()
    dialog = screen.getByRole('alertdialog', { name: '移除这个时间块？' })
    fireEvent.click(within(dialog).getByRole('button', { name: '移除时间块' }))
    await settle()
    expect(bridge.callsTo('blocks.remove')).toEqual([{ id: 'blk_2' }])
    expect(screen.getByText('已移除 11-12 14:00–16:00')).toBeTruthy()
  })

  it('「在日历中查看」跳到周视图的那一天，页头多一个「返回」栈', async () => {
    const { controller } = await mountMain(taskBridge(), { name: 'task', id: TASK.id })
    fireEvent.click(within(slotRow(/14:00–16:00/)).getByRole('button', { name: '在日历中查看' }))
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-12' })
    expect(controller.state.back.at(-1)).toMatchObject({ taskDialog: { id: TASK.id } })
    expect(controller.state.taskDialog).toBeNull()
  })

  it('已归档的任务：没有「添加时段」和「修改」，已有的时段可以移除（C-03）', async () => {
    const archived = { ...TASK, archivedAt: NOW }
    const value = detail({
      item: taskItem(archived, { projectName: PROJECT.name }),
      blocks: [calendarBlock(block({ id: 'blk_1', taskId: TASK.id, startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '12:00') }), { archived: true })],
    })
    await mountMain(taskBridge(value), { name: 'task', id: TASK.id })
    expect(within(planned()).queryByRole('button', { name: '添加时段' })).toBeNull()
    const row = slotRow(/09:00–12:00/)
    expect(row.getAttribute('aria-label')).toContain('已归档')
    expect(within(row).queryByRole('button', { name: '修改这个时段' })).toBeNull()
    expect(within(row).getByRole('button', { name: '移除这个时段' })).toBeTruthy()
  })
})

describe('任务详情：实际专注、记录与快捷键', () => {
  it('待核对的会话：累计时长截止到最后活动时间，不把空白算进实际投入（9.7）', async () => {
    const pending = session({
      id: 'wss_pending',
      taskId: TASK.id,
      status: 'running',
      startedAt: at('2026-11-11', '08:00'),
      endedAt: null,
      lastActivityAt: at('2026-11-11', '08:30'),
      reconcilePending: true,
      pauseCount: 0,
      intervals: [{ startAt: at('2026-11-11', '08:00'), endAt: null }],
    })
    await mountMain(taskBridge(detail({ sessions: [pending] })), { name: 'task', id: TASK.id })
    // 8:00 开始、8:30 最后活动、现在 10:00：显示 30 分，不是 2 小时。
    expect(actual().querySelector('.db-tsec-meta')?.textContent).toBe('1 次 · 共 30 分')
    expect(within(actual()).getByRole('button', { name: '11-11 周三 今天 · 08:00–08:30 · 待核对 · 30 分' })).toBeTruthy()
  })

  it('AI 来源的记录样式不同，带来源链接；来源被删除时显示「来源已删除」', async () => {
    const value = detail({
      entries: [
        entryView(entry({ id: 'ent_user', taskId: TASK.id, body: '手写的记录' })),
        entryView(entry({ id: 'ent_ai', taskId: TASK.id, body: '对话里保存的认识', sourceKind: 'ai_conversation', sourceRef: 'cnv_1' })),
        entryView(entry({ id: 'ent_gone', taskId: TASK.id, body: '复盘里保留的认识', sourceKind: 'review_insight', sourceRef: 'rev_1' }), { sourceDeleted: true }),
      ],
    })
    const { controller } = await mountMain(taskBridge(value), { name: 'task', id: TASK.id })
    const entriesHead = screen.getByRole('heading', { name: '想法' })
    expect(entriesHead.parentElement?.querySelector('.db-tsec-meta')?.textContent).toBe('3 条')
    const items = [...document.querySelectorAll<HTMLElement>('[data-entry]')]
    expect(items.map(item => item.dataset.source)).toEqual(['user', 'ai_conversation', 'review_insight'])
    expect(items.map(item => item.hasAttribute('data-ai'))).toEqual([false, true, true])
    expect(within(items[1]!).getByText('用户确认的 AI 内容')).toBeTruthy()
    expect(within(items[2]!).getByText('来源已删除')).toBeTruthy()
    expect(within(items[2]!).queryByRole('button', { name: '来自复盘' })).toBeNull()
    fireEvent.click(within(items[1]!).getByRole('button', { name: '来自对话' }))
    expect(controller.state.page).toEqual({ name: 'conversation', id: 'cnv_1' })
    // 跳出去压进返回栈，回来时 Sheet 还开着。
    expect(controller.state.back.at(-1)).toMatchObject({ taskDialog: { id: TASK.id } })
  })

  it('没有记录时，右栏说明计时的时候可以按 ⌘⇧N 记一条', async () => {
    await mountMain(taskBridge(), { name: 'task', id: TASK.id })
    expect(screen.getByText('还没有想法。计时的时候按 ⇧⌘N，写下的内容会记到这个任务下。')).toBeTruthy()
  })

  it('删除记录前先查引用：写明有几段对话记录、几份复盘引用它，它们不会被改写（T-05）', async () => {
    const value = detail({ entries: [entryView(entry({ id: 'ent_1', taskId: TASK.id, body: '要删的记录' }))] })
    const bridge = taskBridge(value)
      .handle('entries.references', () => ok({ conversations: 2, reviews: 1 }))
      .handle('entries.remove', () => ok({ referencedBy: { conversations: 2, reviews: 1 } }))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(within(document.querySelector<HTMLElement>('[data-entry]')!).getByRole('button', { name: '删除' }))
    await settle()
    const dialog = screen.getByRole('alertdialog', { name: '删除这条想法？' })
    expect(dialog.textContent).toContain('引用它的 2 段对话记录、1 份复盘')
    expect(dialog.textContent).toContain('不会被改写')
    expect(dialog.textContent).toContain('来源已删除')
    expect(bridge.callsTo('entries.references')).toEqual([{ id: 'ent_1' }])
    // 确认之前什么都不删；焦点默认在「取消」上。
    expect(bridge.callsTo('entries.remove')).toEqual([])
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '删除想法' }))
    await settle()
    expect(bridge.callsTo('entries.remove')).toEqual([{ id: 'ent_1' }])
    expect(screen.getByText(/2 段对话、1 份复盘里的引用/)).toBeTruthy()
  })

  it('没有引用时说明没有；查不到引用数时退回不带数量的说明，删除照样可以进行', async () => {
    const value = detail({ entries: [entryView(entry({ id: 'ent_1', taskId: TASK.id, body: '要删的记录' }))] })
    const bridge = taskBridge(value).handle('entries.references', () => ok({ conversations: 0, reviews: 0 }))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(within(document.querySelector<HTMLElement>('[data-entry]')!).getByRole('button', { name: '删除' }))
    await settle()
    expect(screen.getByRole('alertdialog', { name: '删除这条想法？' }).textContent).not.toContain('来源已删除')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await settle()
    cleanup()
    disposeControllers()

    const broken = taskBridge(value)
      .handle('entries.references', () => fail('daybook/db/unavailable'))
      .handle('entries.remove', () => ok({ referencedBy: { conversations: 0, reviews: 0 } }))
    await mountMain(broken, { name: 'task', id: TASK.id })
    fireEvent.click(within(document.querySelector<HTMLElement>('[data-entry]')!).getByRole('button', { name: '删除' }))
    await settle()
    const dialog = screen.getByRole('alertdialog', { name: '删除这条想法？' })
    expect(dialog.textContent).toContain('删除后不能撤销。')
    expect(dialog.querySelector('.db-impact')).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: '删除想法' }))
    await settle()
    expect(broken.callsTo('entries.remove')).toEqual([{ id: 'ent_1' }])
    expect(screen.getByText('已删除想法')).toBeTruthy()
  })

  it('展开会话详情：区间、会话里的记录（只读）、记一条、删除会话；再点一下收起', async () => {
    const sessionDetail: SessionDetail = {
      session: SESSION,
      taskTitle: TASK.title,
      projectName: PROJECT.name,
      entries: [entryView(entry({ id: 'ent_s', sessionId: SESSION.id, taskId: TASK.id, body: '会话里的一条' }))],
    }
    const bridge = taskBridge()
      .handle('sessions.detail', () => ok(sessionDetail))
      .handle('sessions.remove', () => ok({}))
    const { controller } = await mountMain(bridge, { name: 'task', id: TASK.id })
    const row = within(actual()).getByRole('button', { name: /09:05–10:53/ })
    expect(row.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(row)
    await settle()
    expect(row.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('运行区间')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: '专注详情' })).getByText('暂停 1 次')).toBeTruthy()
    const body = screen.getByText('会话里的一条')
    // 会话详情里的记录只读：没有编辑、改归属、删除（在任务的「记录」节里）。
    expect(within(body.closest<HTMLElement>('[data-entry]')!).queryByRole('button')).toBeNull()
    expect(screen.getByText('要编辑、改归属、删除，在下面的「想法」里。')).toBeTruthy()
    fireEvent.click(within(actual()).getByRole('button', { name: '记一条' }))
    expect(controller.state.composer?.target).toEqual({ kind: 'session', id: SESSION.id })
    controller.closeComposer()
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '删除专注…' }))
    await settle()
    const dialog = screen.getByRole('alertdialog', { name: '删除这段专注？' })
    expect(dialog.textContent).toContain('改为直接关联任务')
    expect(dialog.textContent).toContain('一起删除1 段运行区间、0 条修正记录')
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '删除专注' }))
    await settle()
    expect(bridge.callsTo('sessions.remove')).toEqual([{ id: SESSION.id }])
  })

  it('修正会话：起止是时刻字段（日期固定为会话那天），只提交改过的一端；结束和开始相同时红字说明、不保存；Esc 只收起表单', async () => {
    const sessionDetail: SessionDetail = { session: SESSION, taskTitle: TASK.title, projectName: PROJECT.name, entries: [] }
    const bridge = taskBridge()
      .handle('sessions.detail', () => ok(sessionDetail))
      .handle('sessions.correct', () => ok(SESSION))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(within(actual()).getByRole('button', { name: /09:05–10:53/ }))
    await settle()
    const toggle = screen.getByRole('button', { name: '修正' })
    fireEvent.click(toggle)
    const form = screen.getByRole('group', { name: '修正专注时间' })
    // 早于开始的结束按次日算（见 p3-focus-fixes.spec）；和开始相同时字段自己报错
    setTime(form, '结束时间', '09:05')
    fireEvent.click(within(form).getByRole('button', { name: '保存' }))
    await settle()
    expect(within(form).getByText('结束和开始是同一个时刻')).toBeTruthy()
    expect(bridge.callsTo('sessions.correct')).toEqual([])
    setTime(form, '结束时间', '11:00')
    fireEvent.change(within(form).getByRole('textbox', { name: '说明（可选）' }), { target: { value: '忘了停表' } })
    fireEvent.click(within(form).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('sessions.correct')).toEqual([{ id: SESSION.id, endAt: at('2026-11-11', '11:00'), note: '忘了停表' }])
    expect(screen.getByText('已修正。原来的时间留在修正记录里。')).toBeTruthy()

    fireEvent.click(toggle)
    fireEvent.keyDown(within(screen.getByRole('group', { name: '修正专注时间' })).getAllByRole('combobox')[0]!, { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('group', { name: '修正专注时间' })).toBeNull()
    expect(actual().querySelector('.db-session-detail')).not.toBeNull()
    expect(document.activeElement).toBe(toggle)

    fireEvent.click(within(actual()).getByRole('button', { name: /09:05–10:53/ }))
    await settle()
    expect(actual().querySelector('.db-session-detail')).toBeNull()
  })

  it('⌘⇧S 开始 / 暂停这个任务的计时；⌘⇧N 在任务上记一条', async () => {
    let current = null as ReturnType<typeof currentSession> | null
    const bridge = taskBridge(detail({ sessions: [] }))
      .handle('sessions.current', () => ok(current))
      .handle('sessions.start', () => {
        current = currentSession(session({ id: 'wss_new', taskId: TASK.id, status: 'running', endedAt: null, intervals: [{ startAt: at('2026-11-11', '09:59'), endAt: null }] }))
        return ok(current.session)
      })
      .handle('sessions.pause', () => {
        current = current === null ? null : { ...current, session: { ...current.session, status: 'paused' } }
        return ok(current!.session)
      })
    const { controller } = await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.keyDown(window, { key: 'S', code: 'KeyS', metaKey: true, shiftKey: true })
    await settle()
    expect(bridge.callsTo('sessions.start')).toEqual([{ taskId: TASK.id }])
    expect(controller.state.current?.session.id).toBe('wss_new')
    // 任务详情开着且就是这个会话的任务时，侧栏会话卡不渲染，计时在 Sheet 里。
    expect(document.querySelector('.db-session-clock')).toBeNull()
    fireEvent.keyDown(window, { key: 'S', code: 'KeyS', metaKey: true, shiftKey: true })
    await settle()
    expect(bridge.callsTo('sessions.pause')).toEqual([{ id: 'wss_new' }])
    fireEvent.keyDown(window, { key: 'N', code: 'KeyN', metaKey: true, shiftKey: true })
    await settle()
    const dialog = screen.getByRole('dialog', { name: '记一条' })
    expect(within(dialog).getByRole('combobox', { name: '将保存到：方案验证 / 实现最小对照' })).toBeTruthy()
  })

  it('结束会话不完成任务；设置打开时提示「记一条」并保存到这个会话', async () => {
    let current: ReturnType<typeof currentSession> | null = currentSession(session({ id: 'wss_run', taskId: TASK.id, status: 'running', endedAt: null }))
    const bridge = taskBridge()
      .handle('sessions.current', () => ok(current))
      .handle('sessions.end', () => {
        current = null
        return ok(session({ id: 'wss_run', taskId: TASK.id }))
      })
      .handle('entries.create', () => ok(entry()))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '结束' }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus')).toEqual([])
    const dialog = screen.getByRole('dialog', { name: '专注已结束，要记一条吗？' })
    replaceEditorText(within(dialog).getByRole('textbox'), '收尾的一句')
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('entries.create')[0]).toMatchObject({ body: '收尾的一句', target: { kind: 'session', id: 'wss_run' } })
  })
})

describe('任务详情：补记专注（实际专注节标题的「补记专注」）', () => {
  const ADDED = session({ id: 'wss_added', taskId: TASK.id, pauseCount: 0, startedAt: at('2026-11-11', '09:30'), endedAt: at('2026-11-11', '10:00') })

  function addBridge(): FakeBridge {
    return taskBridge().handle('sessions.add', () => ok(ADDED))
  }

  function openFocusAdd(): HTMLElement {
    fireEvent.click(within(actual()).getByRole('button', { name: '补记专注' }))
    return within(actual()).getByRole('group', { name: '补记专注' })
  }

  it('打开行内表单：任务固定，默认今天、现在向下取整到 5 分钟往前 30 分钟；补记后带任务和起止时间戳调用 sessions.add，表单收起并提示', async () => {
    const bridge = addBridge()
    await mountMain(bridge, { name: 'task', id: TASK.id })
    const form = openFocusAdd()
    // 现在是 10:00：默认 09:30–10:00，显示时长。
    expect(fieldValues(form)).toEqual(['11-11 周三', '09:30', '10:00'])
    expect(form.textContent).toContain('30 分')
    fireEvent.click(within(form).getByRole('button', { name: '补记' }))
    await settle()
    expect(bridge.callsTo('sessions.add')).toEqual([{ taskId: TASK.id, startAt: at('2026-11-11', '09:30'), endAt: at('2026-11-11', '10:00') }])
    expect(within(actual()).queryByRole('group', { name: '补记专注' })).toBeNull()
    expect(document.body.textContent).toContain('已补记 11-11 09:30–10:00')
    // 关掉后焦点回到按钮。
    expect(document.activeElement).toBe(within(actual()).getByRole('button', { name: '补记专注' }))
  })

  it('改过起止再补记：按键入的时刻换成时间戳；补记的专注不改任务状态，也不调用计划相关的方法', async () => {
    const bridge = addBridge()
    await mountMain(bridge, { name: 'task', id: TASK.id })
    const form = openFocusAdd()
    setTime(form, '开始', '8:15')
    setTime(form, '结束', '9:45')
    fireEvent.click(within(form).getByRole('button', { name: '补记' }))
    await settle()
    expect(bridge.callsTo('sessions.add')).toEqual([{ taskId: TASK.id, startAt: at('2026-11-11', '08:15'), endAt: at('2026-11-11', '09:45') }])
    expect(bridge.callsTo('tasks.update')).toEqual([])
    expect(bridge.callsTo('blocks.create')).toEqual([])
    expect(bridge.callsTo('blocks.update')).toEqual([])
  })

  it('结束不晚于开始、结束晚于现在：行内写原因，不调用接口；取消和 Esc 都收起表单', async () => {
    const bridge = addBridge()
    await mountMain(bridge, { name: 'task', id: TASK.id })
    const form = openFocusAdd()
    setTime(form, '结束', '09:00')
    fireEvent.click(within(form).getByRole('button', { name: '补记' }))
    await settle()
    expect(within(form).getByRole('alert').textContent).toBe('结束要晚于开始')
    setTime(form, '开始', '09:00')
    setTime(form, '结束', '10:30')
    fireEvent.click(within(form).getByRole('button', { name: '补记' }))
    await settle()
    expect(within(form).getByRole('alert').textContent).toBe('结束不能晚于现在')
    expect(bridge.callsTo('sessions.add')).toEqual([])
    fireEvent.click(within(form).getByRole('button', { name: '取消' }))
    expect(within(actual()).queryByRole('group', { name: '补记专注' })).toBeNull()
    const again = openFocusAdd()
    fireEvent.keyDown(within(again).getByRole('button', { name: '补记' }), { key: 'Escape' })
    expect(within(actual()).queryByRole('group', { name: '补记专注' })).toBeNull()
  })

  it('另一天默认 9:00–10:00；接口报错时原因写在表单里，表单不收起', async () => {
    const bridge = taskBridge().handle('sessions.add', () => fail('daybook/session/invalid-range'))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    const form = openFocusAdd()
    pickDay(form, '日期', 11, 9)
    expect(fieldValues(form).slice(1)).toEqual(['09:00', '10:00'])
    fireEvent.click(within(form).getByRole('button', { name: '补记' }))
    await settle()
    expect(bridge.callsTo('sessions.add')).toEqual([{ taskId: TASK.id, startAt: at('2026-11-09', '09:00'), endAt: at('2026-11-09', '10:00') }])
    expect(within(form).getByRole('alert').textContent).toContain('专注的起止时间不合理')
    expect(within(actual()).getByRole('group', { name: '补记专注' })).toBeTruthy()
  })

  it('已归档的任务：不显示「补记专注」按钮（同「添加时段」）', async () => {
    const archived = { ...TASK, archivedAt: NOW }
    await mountMain(addBridgeFor(detail({ item: taskItem(archived, { projectName: PROJECT.name }) })), { name: 'task', id: TASK.id })
    expect(within(actual()).queryByRole('button', { name: '补记专注' })).toBeNull()
  })

  function addBridgeFor(value: TaskDetail): FakeBridge {
    return taskBridge(value).handle('sessions.add', () => ok(ADDED))
  }
})

describe('任务详情：删除任务（V0.1.1）', () => {
  function removeInfo(overrides: Partial<TaskRemoveInfo> = {}): TaskRemoveInfo {
    return {
      blocks: 2,
      sessions: 1,
      focusMs: 108 * 60_000,
      entries: 3,
      entriesTo: { kind: 'project', id: PROJECT.id, name: PROJECT.name },
      conversations: 1,
      ownConversations: 1,
      reviews: 2,
      plans: 0,
      openSession: null,
      ...overrides,
    }
  }

  function openDelete(): void {
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    const menu = screen.getByRole('menu', { name: '更多操作' })
    expect(within(menu).getAllByRole('menuitem').map(item => item.textContent)).toEqual(['在日历中查看', '归档', '删除任务…'])
    fireEvent.click(within(menu).getByRole('menuitem', { name: '删除任务…' }))
  }

  it('确认框写明一起删除的、保留的、标「来源已删除」的；焦点默认在「取消」，取消什么都不删', async () => {
    const bridge = taskBridge()
      .handle('tasks.removeInfo', () => ok(removeInfo()))
      .handle('tasks.remove', () => ok({ movedEntries: 3, entriesTo: removeInfo().entriesTo }))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    openDelete()
    await settle()
    expect(bridge.callsTo('tasks.removeInfo')).toEqual([{ id: TASK.id }])
    const dialog = screen.getByRole('alertdialog', { name: '删除这个任务？' })
    expect(dialog.querySelector('.db-modal-object')?.textContent).toBe('实现最小对照')
    expect([...dialog.querySelectorAll('.db-impact-row')].map(row => row.textContent)).toEqual([
      '一起删除2 个计划时段，1 次专注（共 1 小时 48 分）',
      '保留3 条想法，移到项目「方案验证」',
      '保留1 段对话记录，在项目「方案验证」里仍能找到',
      '标记1 段对话记录、2 份复盘里指向它的引用显示「来源已删除」，不会被改写',
    ])
    expect(dialog.querySelector('.db-modal-note')?.textContent).toBe('删除后不能撤销。只是不想再看到它，可以改为归档。')
    expect(within(dialog).getAllByRole('button').map(button => button.textContent)).toEqual(['取消', '改为归档', '删除任务'])
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await settle()
    expect(bridge.callsTo('tasks.remove')).toEqual([])
  })

  it('确认删除：调 tasks.remove，回到项目页，提示记录移到了哪里', async () => {
    const bridge = taskBridge()
      .handle('tasks.removeInfo', () => ok(removeInfo()))
      .handle('tasks.remove', () => ok({ movedEntries: 3, entriesTo: { kind: 'project', id: PROJECT.id, name: PROJECT.name } }))
    const { controller } = await mountMain(bridge, { name: 'task', id: TASK.id })
    openDelete()
    await settle()
    fireEvent.click(within(screen.getByRole('alertdialog', { name: '删除这个任务？' })).getByRole('button', { name: '删除任务' }))
    await settle()
    expect(bridge.callsTo('tasks.remove')).toEqual([{ id: TASK.id }])
    // Sheet 关闭，留在原页（notes 第 38 条）
    expect(controller.state.taskDialog).toBeNull()
    expect(screen.getByText('已删除任务，3 条想法移到项目「方案验证」')).toBeTruthy()
  })

  it('没有记录、专注和引用时只写一起删除的计划；没有项目的任务删除后回收件箱', async () => {
    const empty = removeInfo({ blocks: 0, sessions: 0, focusMs: 0, entries: 0, entriesTo: { kind: 'inbox' }, conversations: 0, ownConversations: 0, reviews: 0 })
    const bridge = taskBridge()
      .handle('tasks.removeInfo', () => ok(empty))
      .handle('tasks.remove', () => ok({ movedEntries: 0, entriesTo: { kind: 'inbox' } }))
    const { controller } = await mountMain(bridge, { name: 'task', id: TASK.id })
    openDelete()
    await settle()
    const dialog = screen.getByRole('alertdialog', { name: '删除这个任务？' })
    expect([...dialog.querySelectorAll('.db-impact-row')].map(row => row.textContent)).toEqual(['一起删除0 个计划时段，没有专注记录'])
    fireEvent.click(within(dialog).getByRole('button', { name: '删除任务' }))
    await settle()
    expect(controller.state.taskDialog).toBeNull()
    expect(screen.getByText('已删除任务')).toBeTruthy()
  })

  it('只在快照里带到这个任务的对话不算保留在项目里，只标「来源已删除」', async () => {
    const bridge = taskBridge().handle('tasks.removeInfo', () => ok(removeInfo({ conversations: 2, ownConversations: 0 })))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    openDelete()
    await settle()
    const dialog = screen.getByRole('alertdialog', { name: '删除这个任务？' })
    const rows = [...dialog.querySelectorAll('.db-impact-row')].map(row => row.textContent)
    expect(rows.some(row => row?.includes('仍能找到'))).toBe(false)
    expect(rows.some(row => row?.includes('2 段对话记录'))).toBe(true)
  })

  it('选「改为归档」：归档，不删除', async () => {
    const bridge = taskBridge()
      .handle('tasks.removeInfo', () => ok(removeInfo()))
      .handle('tasks.archive', () => ok({ ...TASK, archivedAt: NOW }))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    openDelete()
    await settle()
    fireEvent.click(within(screen.getByRole('alertdialog', { name: '删除这个任务？' })).getByRole('button', { name: '改为归档' }))
    await settle()
    expect(bridge.callsTo('tasks.archive')).toEqual([{ id: TASK.id }])
    expect(bridge.callsTo('tasks.remove')).toEqual([])
  })

  it('任务在计时：不弹删除确认，先要求结束会话；选「结束专注」只结束会话，不删除', async () => {
    let current: ReturnType<typeof currentSession> | null = currentSession(session({ id: 'wss_run', taskId: TASK.id, status: 'running', endedAt: null }))
    const bridge = taskBridge()
      // 结束会话后不提示「记一条」，这里只看删除流程
      .handle('prefs.get', () => ok(prefs({ promptEntryAfterSession: false })))
      .handle('sessions.current', () => ok(current))
      .handle('tasks.removeInfo', () => ok(removeInfo({ openSession: 'running' })))
      .handle('sessions.end', () => {
        current = null
        return ok(session({ id: 'wss_run', taskId: TASK.id }))
      })
    await mountMain(bridge, { name: 'task', id: TASK.id })
    openDelete()
    await settle()
    expect(screen.queryByRole('dialog', { name: '删除这个任务？' })).toBeNull()
    const dialog = screen.getByRole('alertdialog', { name: '先结束计时' })
    expect(dialog.textContent).toContain('「实现最小对照」正在计时。结束专注以后才能删除这个任务。')
    expect(within(dialog).getAllByRole('button').map(button => button.textContent)).toEqual(['取消', '结束专注'])
    fireEvent.click(within(dialog).getByRole('button', { name: '结束专注' }))
    await settle()
    expect(bridge.callsTo('sessions.end')).toEqual([{ id: 'wss_run' }])
    expect(bridge.callsTo('tasks.remove')).toEqual([])
  })

  it('会话待核对：提供「去核对」，不能直接结束', async () => {
    const bridge = taskBridge().handle('tasks.removeInfo', () => ok(removeInfo({ openSession: 'reconcile' })))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    openDelete()
    await settle()
    const dialog = screen.getByRole('alertdialog', { name: '先结束计时' })
    expect(dialog.textContent).toContain('的专注还没有核对')
    expect(within(dialog).getAllByRole('button').map(button => button.textContent)).toEqual(['取消', '去核对'])
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await settle()
    expect(bridge.callsTo('tasks.remove')).toEqual([])
  })
})
