// @vitest-environment jsdom
// 记录与快速记录的几处回归（2026-12-21 审查 #87–#94）：时间线元信息、删除后的焦点落点、小窗保存位置失效提示、
// 周视图双击后一下不开快速新建、「记一条」保存位置显示完整任务名、小窗快捷键与提示。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import {
  captureState, disposeControllers, entry, entryView, FakeBridge, installDomStubs, mainBridge, mountCapture, mountMain, ok, prefs, project,
  settle, status, task, taskDetail, taskItem, trapUnhandled,
} from './helpers.tsx'
import type { ProjectDetail, TargetLabel } from '../../../src/shared/types.ts'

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

const PROJECT = project({ id: 'prj_w', name: '工作' })

function projectBridge(entries: () => ReturnType<typeof entryView>[]): FakeBridge {
  return mainBridge()
    .handle('projects.get', () => ok({
      project: PROJECT,
      tasks: [],
      timeline: entries().map(view => ({ kind: 'entry' as const, at: view.entry.recordedAt, entry: view })),
      duplicateName: false,
      planned: { count: 0, durationMs: 0 },
    } satisfies ProjectDetail))
    .handle('projects.list', () => ok([PROJECT]))
}

describe('#87 项目时间线里直属项目的记录', () => {
  it('元信息没有空段：不属于任务时只写时刻', async () => {
    const own = entryView(entry({ id: 'ent_p', projectId: PROJECT.id, body: '项目直属' }), { projectName: PROJECT.name })
    await mountMain(projectBridge(() => [own]), { name: 'project', id: PROJECT.id })
    fireEvent.click(screen.getByRole('button', { name: '展开时间线' }))
    const meta = document.querySelector('.db-timeline [data-entry="ent_p"] .db-tl-meta')
    expect(meta?.textContent).not.toContain('·')
    expect(meta?.textContent).toMatch(/^想法今天 \d\d:\d\d$/)
  })
})

describe('#88 删除记录后的焦点', () => {
  it('项目时间线里删除一条：焦点交给「显示」过滤按钮', async () => {
    let list = [entryView(entry({ id: 'ent_p', projectId: PROJECT.id, body: '项目直属' }), { projectName: PROJECT.name })]
    const bridge = projectBridge(() => list)
      .handle('entries.references', () => ok({ conversations: 0, reviews: 0 }))
      .handle('entries.remove', () => {
        list = []
        return ok({ referencedBy: { conversations: 0, reviews: 0 } })
      })
    const { controller } = await mountMain(bridge, { name: 'project', id: PROJECT.id })
    fireEvent.click(screen.getByRole('button', { name: '展开时间线' }))
    const trash = within(document.querySelector<HTMLElement>('.db-timeline [data-entry="ent_p"]')!).getByRole('button', { name: '删除' })
    act(() => {
      trash.focus()
    })
    fireEvent.click(trash)
    await settle()
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '删除想法' }))
    await settle()
    act(() => {
      controller.bump(['entries'])
    })
    await settle()
    expect(document.querySelector('[data-entry="ent_p"]')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^显示：/ }))
  })

  it('任务详情里删除一条：焦点交给记录节的「记一条」', async () => {
    const meeting = task({ id: 'tsk_m', title: '组会' })
    let entries = [entryView(entry({ id: 'ent_t', taskId: meeting.id, body: '要删的' }))]
    const bridge = mainBridge()
      .handle('tasks.detail', () => ok(taskDetail(meeting, { entries })))
      .handle('entries.references', () => ok({ conversations: 0, reviews: 0 }))
      .handle('entries.remove', () => {
        entries = []
        return ok({ referencedBy: { conversations: 0, reviews: 0 } })
      })
    await mountMain(bridge, { name: 'task', id: meeting.id })
    const trash = within(document.querySelector<HTMLElement>('[data-entry="ent_t"]')!).getByRole('button', { name: '删除' })
    // 真实操作里点击会把焦点放在垃圾桶按钮上，确认框关闭后焦点回到它
    act(() => {
      trash.focus()
    })
    fireEvent.click(trash)
    await settle()
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '删除想法' }))
    await settle()
    expect(document.querySelector('[data-entry="ent_t"]')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '记一条' }))
  })
})

describe('#91 小窗隐藏期间明确选的归属失效', () => {
  it('再次呼出时就标「原来的保存位置已失效」，保存不可用', async () => {
    const picked = { kind: 'task', id: 'tsk_gone' } as const
    const explicit: TargetLabel = { target: picked, title: '组会', projectName: '研究', rule: 'explicit' }
    let label: TargetLabel = explicit
    const bridge = new FakeBridge('capture')
      .handle('app.status', () => ok(status()))
      .handle('prefs.get', () => ok(prefs()))
      .handle('capture.state', () => ok(captureState({ draft: { text: '内容', target: picked, clientRequestId: 'k' }, target: label })))
      .handle('capture.saveDraft', () => ok({}))
    const { controller } = await mountCapture(bridge)
    expect(screen.getByRole('button', { name: /^将保存到：/ }).hasAttribute('data-invalid')).toBe(false)
    // 隐藏期间任务被归档：主进程重算的结果不再是明确选择
    label = { target: { kind: 'inbox' }, title: '', projectName: null, rule: 'inbox' }
    await act(async () => {
      await controller.refresh()
    })
    await settle()
    expect(screen.getByRole('button', { name: '原来的保存位置已失效，请重选' }).hasAttribute('data-invalid')).toBe(true)
    expect(screen.getByRole('button', { name: '保存' }).hasAttribute('disabled')).toBe(true)
  })
})

describe('#94 小窗的快捷键和提示', () => {
  it('Linux：保存位置按钮读屏快捷键是 Control+K，保存的悬停提示不写全角括号', async () => {
    const bridge = new FakeBridge('capture', 'linux')
      .handle('app.status', () => ok(status()))
      .handle('prefs.get', () => ok(prefs()))
      .handle('capture.state', () => ok(captureState()))
      .handle('capture.saveDraft', () => ok({}))
    await mountCapture(bridge)
    expect(screen.getByRole('button', { name: /^将保存到：/ }).getAttribute('aria-keyshortcuts')).toBe('Control+K')
    const save = screen.getByRole('button', { name: '保存' })
    expect(save.getAttribute('data-tip') ?? save.parentElement?.getAttribute('data-tip') ?? '').not.toContain('（')
  })
})

describe('#92 周视图网格', () => {
  it('双击的第二下（detail ≥ 2）不打开快速新建', async () => {
    await mountMain(mainBridge(), { name: 'week', date: '2026-11-11' })
    const column = document.querySelector<HTMLElement>('.db-week-col[data-day="2026-11-12"]')!
    fireEvent.click(column, { clientY: 100, detail: 2 })
    expect(screen.queryByRole('dialog', { name: '新建' })).toBeNull()
    fireEvent.click(column, { clientY: 100, detail: 1 })
    expect(screen.getByRole('dialog', { name: '新建' })).toBeTruthy()
  })
})

describe('#93 「记一条」的保存位置', () => {
  it('任务标题里有「 / 」：按钮显示完整任务名，不是切出来的后半截', async () => {
    const odd = task({ id: 'tsk_odd', title: '前端 / 后端联调', projectId: null })
    const bridge = mainBridge().handle('tasks.detail', () => ok(taskDetail(odd, { item: taskItem(odd) })))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    act(() => {
      controller.openComposer({ target: { kind: 'task', id: odd.id }, label: odd.title, allowChange: true })
    })
    await settle()
    const dialog = screen.getByRole('dialog', { name: '记一条' })
    expect(within(dialog).getByRole('combobox', { name: /^将保存到/ }).textContent).toContain('前端 / 后端联调')
  })
})
