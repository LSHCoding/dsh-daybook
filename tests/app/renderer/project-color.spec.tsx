// @vitest-environment jsdom

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { colorClass } from '../../../src/app/renderer/format.ts'
import { PROJECT_COLOR_COUNT } from '../../../src/shared/types.ts'
import { at, block, calendarBlock, disposeControllers, installDomStubs, mainBridge, mountMain, ok, project, settle } from './helpers.tsx'

beforeAll(installDomStubs)
afterEach(() => {
  cleanup()
  disposeControllers()
})

describe('项目颜色', () => {
  it('为十二种项目颜色提供各自的样式类', () => {
    const classes = Array.from({ length: PROJECT_COLOR_COUNT }, (_, index) => colorClass(index))
    expect(new Set(classes).size).toBe(PROJECT_COLOR_COUNT)
    expect(colorClass(null)).toBe('db-pc-none')
  })

  it('项目页标题色点浮层与侧栏菜单支持十二色圆点即选即生效，并同步到周月日历', async () => {
    const day = '2026-11-12'
    let item = project({ name: '读论文', color: 1 })
    const slot = block({ startAt: at(day, '10:00'), endAt: at(day, '11:00') })
    const bridge = mainBridge()
      .handle('projects.list', () => ok([item]))
      .handle('projects.get', () => ok({ project: item, tasks: [], timeline: [], duplicateName: false, planned: { count: 0, durationMs: 0 } }))
      .handle('projects.update', ({ color }) => {
        item = { ...item, color: color ?? item.color }
        return ok(item)
      })
      .handle('blocks.range', () => ok({
        blocks: [calendarBlock(slot, { projectId: item.id, projectColor: item.color })],
        dueTasks: [{ taskId: 'tsk_due', dueDate: day, title: '交笔记', status: 'todo', projectColor: item.color, overdue: true }],
      }))
      .handle('sessions.range', () => ok([{
        intervalId: 1, sessionId: 'wss_test', taskId: 'tsk_test', taskTitle: '整理笔记', projectColor: item.color,
        startAt: at(day, '12:00'), endAt: at(day, '13:00'),
      }]))
    const { controller } = await mountMain(bridge, { name: 'project', id: item.id })

    fireEvent.click(screen.getByRole('button', { name: '项目颜色' }))
    const popover = within(screen.getByRole('dialog', { name: '项目颜色' }))
    expect(popover.getByRole('radio', { name: '绿色' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.keyDown(popover.getByRole('radio', { name: '绿色' }), { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '项目颜色' })).toBeNull()
    expect(bridge.callsTo('projects.update')).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: '项目颜色' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: '项目颜色' })).getByRole('radio', { name: '玫红色' }))
    await settle()
    expect(bridge.callsTo('projects.update')).toEqual([{ id: item.id, color: 9 }])
    expect(document.querySelector('.db-project-main .db-pc-9')).toBeTruthy()

    // 侧栏项目菜单的「颜色」子菜单显示当前颜色
    const tree = within(screen.getByRole('tree', { name: '项目' }))
    fireEvent.contextMenu(tree.getByRole('treeitem', { name: '读论文' }))
    // 菜单里的颜色是一行色块（单选组），当前颜色带勾。
    const colors = within(within(screen.getByRole('menu', { name: '管理项目「读论文」' })).getByRole('radiogroup', { name: '项目颜色' }))
    expect(colors.getByRole('radio', { name: '玫红色' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.keyDown(screen.getByRole('menu', { name: '管理项目「读论文」' }), { key: 'Escape' })

    act(() => {
      controller.navigate({ name: 'week', date: day })
    })
    await settle()
    expect(document.querySelector('.db-block.db-pc-9')).toBeTruthy()
    expect(document.querySelector('.db-trace.db-pc-9')).toBeTruthy()
    expect(document.querySelector('.db-due[data-tone=overdue].db-pc-9')).toBeTruthy()

    act(() => {
      controller.navigate({ name: 'month', date: day })
    })
    await settle()
    expect(document.querySelector('.db-month-item.db-pc-9')).toBeTruthy()
    expect(document.querySelector('.db-month-due[data-tone=overdue].db-pc-9')).toBeTruthy()
  })

  it('新建项目可沿用自动分配，也可先选颜色', async () => {
    const item = project({ name: '写作', color: 11 })
    const bridge = mainBridge()
      .handle('projects.create', () => ok({ project: item, duplicateName: false }))
      .handle('projects.get', () => ok({ project: item, tasks: [], timeline: [], duplicateName: false, planned: { count: 0, durationMs: 0 } }))
    await mountMain(bridge, { name: 'projects' })
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-pagehead')!).getByRole('button', { name: '新建项目' }))
    const dialog = within(screen.getByRole('dialog', { name: '新建项目' }))
    expect(dialog.getByRole('radio', { name: '自动分配' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.change(dialog.getByRole('textbox', { name: '名称' }), { target: { value: item.name } })
    fireEvent.click(dialog.getByRole('radio', { name: '灰色' }))
    fireEvent.click(dialog.getByRole('button', { name: '新建项目' }))
    await settle()
    expect(bridge.callsTo('projects.create')).toEqual([{ name: item.name, intent: '', color: 11 }])
  })
})
