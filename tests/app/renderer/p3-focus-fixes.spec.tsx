// @vitest-environment jsdom
// 专注相关的几处回归（2026-12-21 审查 #80–#86、#165）：已完成任务不开始专注、项目页详情栏开着时侧栏不重复计时控制、
// 独立专注的副标题、近 7 天次数按会话去重、Sheet 里 Esc 逐层关闭、分隔条方向键、补记表单的红字、修正会话的次日结束。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import {
  at, block, calendarBlock, currentSession, disposeControllers, fail, installDomStubs,
  mainBridge, mountMain, NOW, ok, project, session, settle, task, taskDetail, taskItem, trapUnhandled,
} from './helpers.tsx'
import type { SessionDetail } from '../../../src/shared/app-api.ts'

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

const SHIFT_CMD_S = { key: 'S', code: 'KeyS', metaKey: true, shiftKey: true }
const IDLE_STATS = { today: { count: 0, durationMs: 0 }, total: { count: 0, durationMs: 0 } }

describe('#80 已完成的任务不开始专注', () => {
  it('⇧⌘S 在已完成任务的 Sheet 里不开始会话，只提示先改回待办', async () => {
    const done = task({ id: 'tsk_done', title: '组会', status: 'done' })
    const bridge = mainBridge()
      .handle('tasks.detail', () => ok(taskDetail(done)))
      .handle('sessions.start', () => ok(session({ taskId: done.id })))
    const { controller } = await mountMain(bridge, { name: 'week' })
    act(() => {
      controller.openTaskDetails(done.id, done.title)
    })
    await settle()
    expect(screen.queryByRole('button', { name: '开始专注' })).toBeNull()
    fireEvent.keyDown(window, SHIFT_CMD_S)
    await settle()
    expect(bridge.callsTo('sessions.start')).toEqual([])
    expect(document.body.textContent).toContain('任务已完成，先改回待办再开始专注')
  })

  it('待办任务照常开始', async () => {
    const todo = task({ id: 'tsk_todo', title: '组会', status: 'todo' })
    const bridge = mainBridge()
      .handle('tasks.detail', () => ok(taskDetail(todo)))
      .handle('sessions.start', () => ok(session({ taskId: todo.id, status: 'running', endedAt: null })))
    const { controller } = await mountMain(bridge, { name: 'week' })
    act(() => {
      controller.openTaskDetails(todo.id, todo.title)
    })
    await settle()
    fireEvent.keyDown(window, SHIFT_CMD_S)
    await settle()
    expect(bridge.callsTo('sessions.start')).toEqual([{ taskId: todo.id }])
  })
})

describe('#80 日历块详情', () => {
  it('已完成任务的块详情没有「开始专注」，待办的有', async () => {
    const day = '2026-11-11'
    const doneBlock = calendarBlock(block({ id: 'blk_done', taskId: 'tsk_d', startAt: at(day, '09:00'), endAt: at(day, '10:00') }), { taskStatus: 'done', taskTitle: '写周报' })
    const todoBlock = calendarBlock(block({ id: 'blk_todo', taskId: 'tsk_t', startAt: at(day, '13:00'), endAt: at(day, '14:00') }), { taskStatus: 'todo', taskTitle: '读论文' })
    const bridge = mainBridge()
      .handle('blocks.range', () => ok({ blocks: [doneBlock, todoBlock], dueTasks: [] }))
      .handle('blocks.get', ({ id }) => ok({ block: id === 'blk_done' ? doneBlock : todoBlock, changes: [], sessions: [] }))
    await mountMain(bridge, { name: 'week', date: day })
    fireEvent.click(document.querySelector<HTMLElement>('[data-block="blk_done"]')!)
    await settle()
    expect(within(screen.getByRole('dialog', { name: '时间块' })).queryByRole('button', { name: '开始专注' })).toBeNull()
    fireEvent.keyDown(screen.getByRole('dialog', { name: '时间块' }), { key: 'Escape' })
    await settle()
    fireEvent.click(document.querySelector<HTMLElement>('[data-block="blk_todo"]')!)
    await settle()
    expect(within(screen.getByRole('dialog', { name: '时间块' })).getByRole('button', { name: '开始专注' })).toBeTruthy()
  })
})

describe('#81 项目页详情栏开着正在计时的任务', () => {
  it('侧栏不再画会话卡，计时控制只有详情栏里这一套', async () => {
    const width = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1600 })
    try {
      const prj = project({ id: 'prj_r', name: '研究' })
      const meeting = task({ id: 'tsk_m', title: '组会', projectId: prj.id, status: 'doing' })
      const running = session({ id: 'wss_run', taskId: meeting.id, status: 'running', endedAt: null, startedAt: NOW - 60_000, lastActivityAt: NOW, intervals: [{ startAt: NOW - 60_000, endAt: null }] })
      const item = taskItem(meeting, { projectName: prj.name, hasOpenSession: true })
      const bridge = mainBridge()
        .handle('sessions.current', () => ok(currentSession(running, '组会')))
        .handle('projects.get', () => ok({ project: prj, tasks: [item], timeline: [], duplicateName: false, planned: { count: 0, durationMs: 0 } }))
        .handle('projects.list', () => ok([prj]))
        .handle('tasks.detail', () => ok(taskDetail(meeting, { item })))
      const { controller } = await mountMain(bridge, { name: 'project', id: prj.id })
      expect(document.querySelectorAll('.db-session').length).toBe(1)
      act(() => {
        controller.openProjectPane({ kind: 'task', id: meeting.id, label: '组会' })
      })
      await settle()
      expect(document.querySelectorAll('.db-session').length).toBe(0)
      expect(screen.getAllByRole('button', { name: '暂停' }).length).toBe(1)
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width })
    }
  })
})

describe('#82 独立专注的副标题', () => {
  it('focus_title 为空（字段缺省）时写「独立专注，不关联任务」，不写「常用事项 ·」', async () => {
    const standalone = session({ id: 'wss_s', taskId: null, status: 'running', endedAt: null, startedAt: NOW - 60_000, lastActivityAt: NOW, intervals: [{ startAt: NOW - 60_000, endAt: null }] })
    // 主进程的 toWorkSession 在 focus_title 为 NULL 时不写这个字段
    delete (standalone as { focusTitle?: string | null }).focusTitle
    const bridge = mainBridge()
      .handle('sessions.current', () => ok({ session: standalone, taskTitle: null, projectName: null }))
      .handle('focus.listItems', () => ok([]))
      .handle('focus.overview', () => ok(IDLE_STATS))
      .handle('focus.history', () => ok({ items: [], next: null }))
    await mountMain(bridge, { name: 'focus' })
    const sub = document.querySelector('.db-stage-project')
    expect(sub?.textContent).toBe('独立专注，不关联任务')
  })
})

describe('#83 近 7 天次数按会话去重', () => {
  it('跨午夜的一段只算一次', async () => {
    const intervals = [
      { intervalId: 1, sessionId: 'wss_a', taskId: null, taskTitle: null, projectColor: null, startAt: at('2026-11-08', '23:00'), endAt: at('2026-11-09', '01:00') },
      { intervalId: 2, sessionId: 'wss_b', taskId: null, taskTitle: null, projectColor: null, startAt: at('2026-11-10', '09:00'), endAt: at('2026-11-10', '10:00') },
    ]
    const bridge = mainBridge()
      .handle('focus.listItems', () => ok([]))
      .handle('focus.overview', () => ok({ today: { count: 0, durationMs: 0 }, total: { count: 2, durationMs: 3 * 3_600_000 } }))
      .handle('focus.history', () => ok({ items: [], next: null }))
      .handle('sessions.range', () => ok(intervals))
    await mountMain(bridge, { name: 'focus' })
    const meta = document.querySelector('.db-chart .db-section-meta')
    expect(meta?.textContent).toContain('2 次')
    expect(meta?.textContent).not.toContain('3 次')
  })
})

function sessionDetailFor(value: ReturnType<typeof session>): SessionDetail {
  return { session: value, taskTitle: '组会', projectName: null, entries: [] }
}

describe('#84 Sheet 里展开会话详情后按 Esc', () => {
  it('先收起详情，Sheet 留着；再按 Esc 才关 Sheet', async () => {
    const meeting = task({ id: 'tsk_m', title: '组会', status: 'doing' })
    const past = session({ id: 'wss_p', taskId: meeting.id })
    const bridge = mainBridge()
      .handle('tasks.detail', () => ok(taskDetail(meeting, { sessions: [past], actualMs: 1000 })))
      .handle('sessions.detail', () => ok(sessionDetailFor(past)))
    const { controller } = await mountMain(bridge, { name: 'week' })
    act(() => {
      controller.openTaskDetails(meeting.id, meeting.title)
    })
    await settle()
    const rowButton = document.querySelector<HTMLElement>('[aria-expanded="false"].db-trow')
    expect(rowButton).not.toBeNull()
    fireEvent.click(rowButton!)
    await settle()
    expect(rowButton!.getAttribute('aria-expanded')).toBe('true')
    act(() => {
      rowButton!.focus()
    })
    fireEvent.keyDown(rowButton!, { key: 'Escape' })
    await settle()
    expect(controller.state.taskDialog).not.toBeNull()
    expect(rowButton!.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(rowButton)
  })
})

describe('#86 补记专注的红字', () => {
  it('结束早于开始报错后，改对起止红字消失', async () => {
    const bridge = mainBridge()
      .handle('focus.listItems', () => ok([]))
      .handle('focus.overview', () => ok(IDLE_STATS))
      .handle('focus.history', () => ok({ items: [], next: null }))
      .handle('sessions.add', () => fail('daybook/internal'))
    await mountMain(bridge, { name: 'focus' })
    fireEvent.click(screen.getByRole('button', { name: '补记专注' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '补记专注' })
    const start = within(dialog).getByRole('combobox', { name: /^开始 / })
    const end = within(dialog).getByRole('combobox', { name: /^结束 / })
    const type = (input: HTMLElement, value: string): void => {
      fireEvent.change(input, { target: { value } })
      fireEvent.keyDown(input, { key: 'Enter' })
    }
    type(start, '10:00')
    type(end, '09:00')
    fireEvent.click(within(dialog).getByRole('button', { name: '补记' }))
    await settle()
    expect(within(dialog).getByText('结束要晚于开始')).not.toBeNull()
    type(end, '11:00')
    await settle()
    expect(within(dialog).queryByText('结束要晚于开始')).toBeNull()
  })
})

describe('#165 修正同一天的会话，结束键入次日的时刻', () => {
  it('22:00–23:30 的会话把结束改成 00:30，按次日 00:30 提交', async () => {
    const meeting = task({ id: 'tsk_m', title: '组会', status: 'doing' })
    const past = session({
      id: 'wss_late', taskId: meeting.id, startedAt: at('2026-11-10', '22:00'), endedAt: at('2026-11-10', '23:30'), lastActivityAt: at('2026-11-10', '23:30'),
      intervals: [{ startAt: at('2026-11-10', '22:00'), endAt: at('2026-11-10', '23:30') }],
    })
    const bridge = mainBridge()
      .handle('tasks.detail', () => ok(taskDetail(meeting, { sessions: [past], actualMs: 5_400_000 })))
      .handle('sessions.detail', () => ok(sessionDetailFor(past)))
      .handle('sessions.correct', () => ok(past))
    const { controller } = await mountMain(bridge, { name: 'week' })
    act(() => {
      controller.openTaskDetails(meeting.id, meeting.title)
    })
    await settle()
    fireEvent.click(document.querySelector<HTMLElement>('.db-trow')!)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '修正' }))
    await settle()
    const end = screen.getByRole('combobox', { name: /^结束时间 / })
    fireEvent.change(end, { target: { value: '0030' } })
    fireEvent.keyDown(end, { key: 'Enter' })
    await settle()
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-sd-correct')!).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('sessions.correct')).toEqual([{ id: 'wss_late', endAt: at('2026-11-11', '00:30') }])
  })
})
