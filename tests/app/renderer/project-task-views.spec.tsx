// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { ProjectTaskListItem } from '../../../src/shared/types.ts'
import { taskDetail } from './fixtures.ts'
import { at, disposeControllers, installDomStubs, mainBridge, mountMain, ok, settle, task, taskItem } from './helpers.tsx'

beforeAll(() => {
  installDomStubs()
})

afterEach(() => {
  cleanup()
  disposeControllers()
})

describe('项目任务视图', () => {
  it('任务收件箱能打开无项目任务、查看已完成任务和新建任务', async () => {
    const calendarTask = task({ id: 'tsk_calendar', title: '日历新建的无项目任务', projectId: null })
    const finished = task({ id: 'tsk_finished', title: '以前完成的无项目任务', status: 'done', projectId: null })
    const bridge = mainBridge()
      .handle('projects.listFolders', () => ok([]))
      .handle('tasks.detail', () => ok(taskDetail(calendarTask)))
      .handle('tasks.forProjectView', () => ok([
        { item: taskItem(calendarTask, { plannedCount: 1 }), date: null },
        { item: taskItem(finished), date: null },
      ]))
    const { controller } = await mountMain(bridge, { name: 'project-tasks', view: 'inbox' })
    const content = within(screen.getByRole('region', { name: '无项目' }))
    expect(bridge.callsTo('tasks.forProjectView')).toContainEqual({ view: 'inbox' })
    expect(content.queryByRole('button', { name: finished.title })).toBeNull()
    fireEvent.click(content.getByRole('button', { name: /已完成/ }))
    expect(content.getByRole('button', { name: finished.title })).toBeTruthy()

    // 「新建任务」在页头（不在正文区域里）
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }))
    expect(controller.state.taskForm).toMatchObject({ projectId: null, selectAfterCreate: false })
    act(() => {
      controller.closeTaskForm()
    })
    fireEvent.click(content.getByRole('button', { name: calendarTask.title }))
    await settle()
    expect(controller.state.taskDialog?.id).toBe(calendarTask.id)
  })

  it('任务行的截止说明带截止时间；已过期的只写天数', async () => {
    const tomorrow = task({ id: 'tsk_tomorrow', title: '明天交', projectId: null, dueDate: '2026-11-12', dueTime: '14:30' })
    const late = task({ id: 'tsk_late', title: '过期了', projectId: null, dueDate: '2026-11-09', dueTime: '09:00' })
    const bridge = mainBridge()
      .handle('projects.listFolders', () => ok([]))
      .handle('tasks.forProjectView', () => ok([
        { item: taskItem(tomorrow, { daysUntilDue: 1 }), date: null },
        { item: taskItem(late, { overdue: true, daysUntilDue: -2 }), date: null },
      ]))
    await mountMain(bridge, { name: 'project-tasks', view: 'inbox' })
    const content = within(screen.getByRole('region', { name: '无项目' }))
    expect(content.getByText('明天 14:30')).toBeTruthy()
    expect(content.getByText('已过期 2 天')).toBeTruthy()
    expect(content.queryByText(/09:00/)).toBeNull()
  })

  it('任务行的截止日期不在今年时带上年份，和今年同一天区分开', async () => {
    const thisYear = task({ id: 'tsk_this', title: '今年交', projectId: null, dueDate: '2026-12-31' })
    const nextYear = task({ id: 'tsk_next', title: '明年交', projectId: null, dueDate: '2027-12-31' })
    const bridge = mainBridge()
      .handle('projects.listFolders', () => ok([]))
      .handle('tasks.forProjectView', () => ok([
        { item: taskItem(thisYear, { daysUntilDue: 50 }), date: null },
        { item: taskItem(nextYear, { daysUntilDue: 415 }), date: null },
      ]))
    await mountMain(bridge, { name: 'project-tasks', view: 'inbox' })
    const content = within(screen.getByRole('region', { name: '无项目' }))
    expect(content.getByText('12-31')).toBeTruthy()
    expect(content.getByText('2027-12-31')).toBeTruthy()
  })

  it('接下来七天按日显示项目及其任务，改排程或跨过午夜后刷新', async () => {
    let clock = at('2026-11-11', '23:59')
    const first = task({ id: 'tsk_first', title: '准备验证数据' })
    const next = task({ id: 'tsk_next', title: '跑初版对照' })
    let rows: ProjectTaskListItem[] = [
      { item: taskItem(first, { projectName: '实验方案', projectColor: 3 }), date: '2026-11-12' },
      { item: taskItem(next, { projectName: '实验方案', projectColor: 3 }), date: '2026-11-13' },
    ]
    const bridge = mainBridge()
      .handle('projects.listFolders', () => ok([]))
      .handle('tasks.forProjectView', () => ok(rows))
    const { controller } = await mountMain(bridge, { name: 'project-tasks', view: 'next7' }, { now: () => clock })
    const content = within(screen.getByRole('region', { name: '接下来 7 天' }))
    expect(content.getAllByRole('heading', { level: 2 }).map(node => node.textContent)).toEqual(['11-12 周四', '11-13 周五'])
    expect(content.getAllByText('实验方案')).toHaveLength(2)

    rows = [{ item: taskItem(next, { projectName: '实验方案', projectColor: 3 }), date: '2026-11-14' }]
    act(() => {
      bridge.emit('data.changed', { kinds: ['blocks'] })
    })
    await settle()
    expect(content.queryByRole('button', { name: first.title })).toBeNull()
    expect(content.getByRole('heading', { name: '11-14 周六' })).toBeTruthy()

    const reads = bridge.callsTo('tasks.forProjectView').length
    clock = at('2026-11-12', '00:01')
    rows = []
    act(() => {
      controller.setTimeZone(controller.state.tz)
    })
    await settle()
    expect(bridge.callsTo('tasks.forProjectView')).toHaveLength(reads + 1)
    expect(content.queryByRole('button', { name: next.title })).toBeNull()
  })
})
