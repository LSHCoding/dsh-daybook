// @vitest-environment jsdom
// 项目页与侧栏的一批小修（审查 #53 #54 #55 #56 #57 #58 #59 #60 #61 #62 #63 #70 #170 #171 #172 #173 #174 #177）。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { Project, ProjectDetail, Task, TaskRemoveInfo } from '../../../src/shared/types.ts'
import { describeError } from '../../../src/app/renderer/i18n.ts'
import { onlineStatus } from './ai-fixtures.ts'
import {
  at, block, calendarBlock, disposeControllers, fail, installDomStubs, mainBridge, mountMain, ok, project, session, settle, task,
  taskDetail, taskItem, type FakeBridge,
} from './helpers.tsx'

const originalWidth = window.innerWidth
const setWidth = (value: number): void => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value })
}

beforeAll(installDomStubs)
beforeEach(() => {
  setWidth(1280)
})
afterEach(() => {
  cleanup()
  disposeControllers()
  setWidth(originalWidth)
})

const P = project({ id: 'prj_a', name: '研究' })
const OTHER = project({ id: 'prj_b', name: '工作' })
const T = task({ id: 'tsk_a', title: '组会', projectId: P.id })

const NO_REFS: TaskRemoveInfo = {
  blocks: 0, sessions: 0, focusMs: 0, entries: 0, entriesTo: { kind: 'project', id: P.id, name: P.name },
  conversations: 0, ownConversations: 0, reviews: 0, plans: 0, openSession: null,
}

/** 项目页的假桥：任务列表可变，创建、移动、删除都落在 world 上。 */
function projectBridge(world: { project: Project; tasks: Task[] }): FakeBridge {
  const itemOf = (value: Task) => taskItem(value, { projectName: world.project.name, projectArchived: world.project.archivedAt !== null })
  return mainBridge()
    .handle('projects.get', () => ok({
      project: world.project, tasks: world.tasks.map(itemOf), timeline: [], duplicateName: false, planned: { count: 0, durationMs: 0 },
    } satisfies ProjectDetail))
    .handle('projects.list', ({ includeArchived }) => ok(includeArchived === true || world.project.archivedAt === null ? [world.project, OTHER] : [OTHER]))
    .handle('notes.list', () => ok([]))
    .handle('tasks.detail', ({ id }) => {
      const found = world.tasks.find(item => item.id === id)
      return found === undefined ? fail('daybook/not-found', 'task') : ok(taskDetail(found, { item: itemOf(found), project: world.project }))
    })
    .handle('tasks.removeInfo', () => ok(NO_REFS))
    .handle('tasks.remove', ({ id }) => {
      world.tasks = world.tasks.filter(item => item.id !== id)
      return ok({ movedEntries: 0, entriesTo: NO_REFS.entriesTo })
    })
    .handle('tasks.move', ({ id, projectId }) => {
      const index = world.tasks.findIndex(item => item.id === id)
      const moved = { ...world.tasks[index]!, projectId }
      world.tasks[index] = moved
      return ok(moved)
    })
    .handle('tasks.create', ({ title }) => {
      const created = task({ id: `tsk_new${world.tasks.length}`, title, projectId: world.project.id })
      world.tasks = [...world.tasks, created]
      return ok(created)
    })
}

function rowOf(id: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-task-row="${id}"]`)
  if (element === null) throw new Error(`no row ${id}`)
  return element
}

function openRowMenu(id: string) {
  fireEvent.click(within(rowOf(id)).getByRole('button', { name: '更多操作' }))
  return within(screen.getByRole('menu'))
}

describe('侧栏行内改名（#53）', () => {
  function treeUnderTest() {
    const value = project({ id: 'prj_work', name: '工作' })
    const bridge = mainBridge()
      .handle('projects.list', () => ok([value]))
      .handle('projects.update', () => fail('daybook/invalid-params', 'name'))
    return { bridge, value }
  }

  async function startRename() {
    const { bridge } = treeUnderTest()
    const mounted = await mountMain(bridge)
    const tree = within(screen.getByRole('tree', { name: '项目' }))
    fireEvent.click(tree.getByRole('button', { name: '管理项目「工作」' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '改名' }))
    const field = tree.getByRole('textbox', { name: '项目名称' })
    return { ...mounted, tree, field }
  }

  it('清空后回车：错误是可见的字段错误，输入框留着等用户改', async () => {
    const { tree, field } = await startRename()
    fireEvent.change(field, { target: { value: '' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await settle()
    const alert = tree.getByRole('alert')
    expect(alert.textContent).toBe('项目名称不能为空')
    expect(alert.classList.contains('db-field-error')).toBe(true)
    expect(alert.classList.contains('db-sr-only')).toBe(false)
    expect(tree.queryByRole('textbox', { name: '项目名称' })).not.toBeNull()
  })

  it('清空后失焦：放弃改名、恢复原名，空输入框不再留在树里', async () => {
    const { bridge, tree, field } = await startRename()
    fireEvent.change(field, { target: { value: '  ' } })
    fireEvent.blur(field)
    await settle()
    expect(tree.queryByRole('textbox', { name: '项目名称' })).toBeNull()
    expect(tree.getByRole('treeitem', { name: '工作' })).toBeTruthy()
    expect(bridge.callsTo('projects.update')).toEqual([])
  })

  it('主进程拒绝（名称太长）：同样写成可见的字段错误，说明字数上限', async () => {
    const { tree, field } = await startRename()
    fireEvent.change(field, { target: { value: 'x'.repeat(201) } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await settle()
    expect(tree.getByRole('alert').textContent).toBe('标题或名称太长，最多 200 字')
  })
})

describe('名称和标题超长（#56）', () => {
  it('invalid-params 落在 title / name 字段上时说明 200 字上限，其余字段仍是通用文案', () => {
    expect(describeError('zh', { code: 'daybook/invalid-params', detail: 'name' })).toBe('标题或名称太长，最多 200 字')
    expect(describeError('zh', { code: 'daybook/invalid-params', detail: 'draft.title' })).toBe('标题或名称太长，最多 200 字')
    expect(describeError('en', { code: 'daybook/invalid-params', detail: 'title' })).toBe('The title or name is too long (at most 200 characters)')
    expect(describeError('zh', { code: 'daybook/invalid-params', detail: 'description' })).toBe('请求参数不正确（description）')
  })
})

describe('任务行菜单', () => {
  it('删除确认框有「改为归档」，点了归档而不删（#54）', async () => {
    const world = { project: P, tasks: [{ ...T }] }
    const bridge = projectBridge(world).handle('tasks.archive', ({ id }) => ok({ ...T, id, archivedAt: 1 }))
    await mountMain(bridge, { name: 'project', id: P.id })
    fireEvent.click(openRowMenu(T.id).getByRole('menuitem', { name: '删除任务…' }))
    await settle()
    const dialog = within(screen.getByRole('alertdialog'))
    expect(dialog.getAllByRole('button').map(button => button.textContent)).toEqual(['取消', '改为归档', '删除任务'])
    expect(screen.getByRole('alertdialog').textContent).toContain('可以改为归档')
    fireEvent.click(dialog.getByRole('button', { name: '改为归档' }))
    await settle()
    expect(bridge.callsTo('tasks.archive')).toEqual([{ id: T.id }])
    expect(bridge.callsTo('tasks.remove')).toEqual([])
  })

  it('有未结束的会话时给「结束专注」，不再只有「关闭」（#54）', async () => {
    const world = { project: P, tasks: [{ ...T }] }
    const bridge = projectBridge(world).handle('tasks.removeInfo', () => ok({ ...NO_REFS, openSession: 'running' as const }))
    await mountMain(bridge, { name: 'project', id: P.id })
    fireEvent.click(openRowMenu(T.id).getByRole('menuitem', { name: '删除任务…' }))
    await settle()
    expect(within(screen.getByRole('alertdialog')).getAllByRole('button').map(button => button.textContent)).toEqual(['取消', '结束专注'])
  })

  it('已归档项目里没有「删除任务…」，只读（#57）', async () => {
    const archived = project({ id: 'prj_a', name: '研究', archivedAt: 1 })
    const world = { project: archived, tasks: [{ ...T }] }
    const bridge = projectBridge(world)
    await mountMain(bridge, { name: 'project', id: P.id })
    const menu = openRowMenu(T.id)
    expect(menu.getAllByRole('menuitem').map(item => item.textContent)).not.toContain('删除任务…')
    expect(bridge.callsTo('tasks.remove')).toEqual([])
  })

  it('「移到项目…」选定后气泡带「撤销」，撤销移回原项目（#55）', async () => {
    const world = { project: P, tasks: [{ ...T }] }
    const bridge = projectBridge(world)
    await mountMain(bridge, { name: 'project', id: P.id })
    fireEvent.click(openRowMenu(T.id).getByRole('menuitem', { name: '移到项目…' }))
    await settle()
    fireEvent.click(screen.getByRole('option', { name: '工作' }))
    await settle()
    expect(bridge.callsTo('tasks.move')).toEqual([{ id: T.id, projectId: OTHER.id }])
    expect(screen.getByText('已移到「工作」')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await settle()
    expect(bridge.callsTo('tasks.move').at(-1)).toEqual({ id: T.id, projectId: P.id })
  })

  it('「截止日期…」选定后焦点回到这一行的「⋯」，不掉到 body（#172）', async () => {
    const world = { project: P, tasks: [{ ...T }] }
    const bridge = projectBridge(world).handle('tasks.update', ({ id }) => ok({ ...T, id }))
    await mountMain(bridge, { name: 'project', id: P.id })
    fireEvent.click(openRowMenu(T.id).getByRole('menuitem', { name: '截止日期…' }))
    await settle()
    fireEvent.click(within(screen.getByRole('dialog', { name: '截止日期' })).getByRole('button', { name: /^今天/ }))
    await settle()
    expect(bridge.callsTo('tasks.update')).toHaveLength(1)
    expect(document.activeElement).toBe(within(rowOf(T.id)).getByRole('button', { name: '更多操作' }))
  })
})

describe('行内添加', () => {
  it('添加任务失败：气泡写原因，不是「[object Object]」（#58）', async () => {
    const world = { project: P, tasks: [{ ...T }] }
    const bridge = projectBridge(world).handle('tasks.create', () => fail('daybook/invalid-params', 'title'))
    await mountMain(bridge, { name: 'project', id: P.id })
    fireEvent.click(screen.getByRole('button', { name: '添加任务' }))
    const input = screen.getByRole('textbox', { name: '新任务标题' })
    fireEvent.change(input, { target: { value: 'x'.repeat(201) } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await settle()
    expect(screen.getByText('标题或名称太长，最多 200 字')).toBeTruthy()
    expect(document.body.textContent).not.toContain('[object Object]')
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: '新任务标题' }).value).toHaveLength(201)
  })

  it('空项目里建好第一条后输入框还在，焦点在里面，能接着写下一条（#59）', async () => {
    const world = { project: P, tasks: [] as Task[] }
    const bridge = projectBridge(world)
    await mountMain(bridge, { name: 'project', id: P.id })
    fireEvent.click(screen.getByRole('button', { name: '添加任务' }))
    const first = screen.getByRole('textbox', { name: '新任务标题' })
    fireEvent.change(first, { target: { value: '第一件' } })
    fireEvent.keyDown(first, { key: 'Enter' })
    await settle()
    expect(world.tasks.map(item => item.title)).toEqual(['第一件'])
    const next = screen.getByRole('textbox', { name: '新任务标题' }) as HTMLInputElement
    expect(next.value).toBe('')
    expect(document.activeElement).toBe(next)
    fireEvent.change(next, { target: { value: '第二件' } })
    fireEvent.keyDown(next, { key: 'Enter' })
    await settle()
    expect(world.tasks.map(item => item.title)).toEqual(['第一件', '第二件'])
  })

  it('回车两次只建一条：第一次的请求还没回来时第二次被挡住（#170）', async () => {
    const world = { project: P, tasks: [{ ...T }] }
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const bridge = projectBridge(world).handle('tasks.create', async ({ title }) => {
      await gate
      const created = task({ id: 'tsk_slow', title, projectId: P.id })
      world.tasks = [...world.tasks, created]
      return ok(created)
    })
    await mountMain(bridge, { name: 'project', id: P.id })
    fireEvent.click(screen.getByRole('button', { name: '添加任务' }))
    const input = screen.getByRole('textbox', { name: '新任务标题' })
    fireEvent.change(input, { target: { value: '写周报' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
    release()
    await settle()
    expect(bridge.callsTo('tasks.create')).toHaveLength(1)
  })

  it('添加笔记回车两次只建一条（#170）', async () => {
    const world = { project: P, tasks: [{ ...T }] }
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const bridge = projectBridge(world)
      .handle('notes.create', async ({ projectId, title }) => {
        await gate
        return ok({ id: 'note_1', projectId, title, body: '', createdAt: 1, updatedAt: 1 })
      })
      .handle('notes.get', ({ id }) => ok({ id, projectId: P.id, title: '想法', body: '', createdAt: 1, updatedAt: 1 }))
    await mountMain(bridge, { name: 'project', id: P.id })
    fireEvent.click(screen.getByRole('button', { name: '添加笔记' }))
    const input = screen.getByRole('textbox', { name: '新笔记标题' })
    fireEvent.change(input, { target: { value: '想法' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
    release()
    await settle()
    expect(bridge.callsTo('notes.create')).toHaveLength(1)
  })
})

describe('项目页头', () => {
  it('「⋯ → 归档项目」用共用的确认框：没有未完成任务时不写「隐藏」，气泡带项目名，焦点给「取消归档」（#61）', async () => {
    const world = { project: P, tasks: [] as Task[] }
    const bridge = projectBridge(world).handle('projects.archive', () => {
      world.project = { ...world.project, archivedAt: 1 }
      return ok({ project: world.project, hiddenTaskCount: 0 })
    })
    await mountMain(bridge, { name: 'project', id: P.id })
    fireEvent.click(screen.getByRole('button', { name: '项目更多操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '归档项目' }))
    await settle()
    const dialog = screen.getByRole('alertdialog')
    expect(dialog.textContent).not.toContain('隐藏')
    expect(dialog.textContent).not.toContain('有 0 个')
    fireEvent.click(within(dialog).getByRole('button', { name: '归档项目' }))
    await settle()
    expect(screen.getByText('已归档「研究」')).toBeTruthy()
    // 提示条要等项目重读才出现，焦点在它出现后的下几帧里交过去
    await waitFor(() => {
      expect(document.activeElement).toBe(within(document.querySelector<HTMLElement>('.db-archived-bar')!).getByRole('button', { name: '取消归档' }))
    }, { timeout: 2000 })
  })

  it('颜色浮层用 projects.css 里有样式的类名，小标题是菜单小标题（#63）', async () => {
    const bridge = projectBridge({ project: P, tasks: [{ ...T }] })
    await mountMain(bridge, { name: 'project', id: P.id })
    fireEvent.click(screen.getByRole('button', { name: '项目颜色' }))
    const pop = screen.getByRole('dialog', { name: '项目颜色' })
    expect(pop.classList.contains('db-projects-colorpop')).toBe(true)
    expect(pop.querySelector('.db-menu-label')?.textContent).toBe('项目颜色')
  })

  it('只有图标或带提示的按钮悬停 500ms 后出现 tooltip（#173）', async () => {
    const bridge = projectBridge({ project: P, tasks: [{ ...T }] })
    await mountMain(bridge, { name: 'project', id: P.id })
    const button = screen.getByRole('button', { name: '项目更多操作' })
    expect(screen.queryByRole('tooltip')).toBeNull()
    vi.useFakeTimers()
    try {
      fireEvent.mouseEnter(button)
      act(() => {
        vi.advanceTimersByTime(600)
      })
      expect(screen.getByRole('tooltip').textContent).toBe('项目更多操作')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('侧栏的归档项目（#62）', () => {
  it('正打开的已归档项目留在树里，带归档图标', async () => {
    const archived = project({ id: 'prj_old', name: '旧项目', archivedAt: 1 })
    const live = project({ id: 'prj_live', name: '进行中' })
    const bridge = mainBridge()
      .handle('projects.list', ({ includeArchived }) => ok(includeArchived === true ? [live, archived] : [live]))
      .handle('projects.get', () => ok({ project: archived, tasks: [], timeline: [], duplicateName: false, planned: { count: 0, durationMs: 0 } }))
    await mountMain(bridge, { name: 'project', id: archived.id })
    const tree = within(screen.getByRole('tree', { name: '项目' }))
    expect(tree.getAllByRole('treeitem').map(item => item.getAttribute('aria-label') ?? item.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('旧项目'), expect.stringContaining('进行中')]),
    )
    expect(tree.getByRole('img', { name: '已归档' })).toBeTruthy()
  })
})

describe('选择型按钮没有选项（#171）', () => {
  it('一个项目都没有时点「项目」，浮层里写「还没有项目」', async () => {
    const { controller } = await mountMain(mainBridge().handle('app.status', () => ok(onlineStatus())).handle('reviews.list', () => ok([])), { name: 'reviews' })
    act(() => {
      controller.openReviewComposer({})
    })
    await settle()
    fireEvent.click(document.querySelector<HTMLElement>('.db-rv-projectbtn')!)
    const popover = document.querySelector('.db-popover')!
    expect(popover.textContent, document.body.innerHTML.slice(-1500)).toBe('还没有项目')
  })
})

describe('任务详情', () => {
  it('详情栏里点计划时段的「在日历中查看」：返回按钮提示是任务名，并打开这个块的详情（#60 #70）', async () => {
    const planned = block({ id: 'blk_a', taskId: T.id, startAt: at('2026-11-12', '09:00'), endAt: at('2026-11-12', '10:00') })
    const world = { project: P, tasks: [{ ...T, title: '读论文' }] }
    const bridge = projectBridge(world).handle('tasks.detail', () => ok(taskDetail(world.tasks[0]!, {
      item: taskItem(world.tasks[0]!, { projectName: P.name }), project: P, blocks: [calendarBlock(planned, { taskTitle: '读论文' })],
    })))
    const { controller } = await mountMain(bridge, { name: 'project', id: P.id })
    fireEvent.click(document.querySelector<HTMLElement>(`[data-fk="row:${T.id}"]`)!)
    await settle()
    expect(controller.state.projectPane).toMatchObject({ kind: 'task', id: T.id })
    expect(controller.state.taskDialog).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '在日历中查看' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-12' })
    expect(controller.state.back.at(-1)?.label).toBe('读论文')
    expect(controller.state.blockDialog).toEqual({ mode: 'detail', id: 'blk_a' })
  })

  it('详情栏和 Sheet 同时开着：改完标题焦点回到 Sheet 自己的标题按钮，分区 id 各不相同（#174）', async () => {
    const other = task({ id: 'tsk_b', title: '写周报', projectId: P.id })
    const world = { project: P, tasks: [{ ...T }, other] }
    const bridge = projectBridge(world).handle('tasks.update', ({ id, title }) => ok({ ...world.tasks.find(item => item.id === id)!, title: title ?? '' }))
    const { controller } = await mountMain(bridge, { name: 'project', id: P.id })
    fireEvent.click(document.querySelector<HTMLElement>(`[data-fk="row:${T.id}"]`)!)
    await settle()
    act(() => {
      controller.openTaskDetails(other.id, other.title)
    })
    await settle()
    const sheet = document.querySelector<HTMLElement>('.db-sheet')!
    const ids = [...document.querySelectorAll('[aria-labelledby]')].map(element => element.getAttribute('aria-labelledby'))
    expect(ids, JSON.stringify(ids)).toEqual([...new Set(ids)])
    const titleButton = sheet.querySelector<HTMLElement>('[data-fk="sheetTitle"]')!
    fireEvent.click(titleButton)
    const field = within(sheet).getByRole('textbox', { name: '标题' })
    fireEvent.keyDown(field, { key: 'Escape' })
    await settle()
    expect(document.activeElement).toBe(sheet.querySelector('[data-fk="sheetTitle"]'))
  })
})

describe('今天的日程（#177）', () => {
  it('每行的专注时长来自一次 sessions.forBlocks，不再为每个块读 tasks.detail', async () => {
    const first = block({ id: 'blk_1', taskId: 'tsk_1', startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '10:00') })
    const second = block({ id: 'blk_2', taskId: 'tsk_2', startAt: at('2026-11-11', '14:00'), endAt: at('2026-11-11', '15:00') })
    const linked = session({ id: 'wss_1', taskId: 'tsk_1', blockId: 'blk_1', startedAt: at('2026-11-11', '09:05'), endedAt: at('2026-11-11', '09:35'),
      intervals: [{ startAt: at('2026-11-11', '09:05'), endAt: at('2026-11-11', '09:35') }] })
    const bridge = mainBridge()
      .handle('blocks.range', () => ok({
        blocks: [calendarBlock(first, { taskTitle: '甲' }), calendarBlock(second, { taskTitle: '乙' })], dueTasks: [],
      }))
      .handle('sessions.forBlocks', () => ok([linked]))
      .handle('tasks.forProjectView', () => ok([]))
    await mountMain(bridge, { name: 'project-tasks', view: 'today' })
    const agenda = within(screen.getByRole('region', { name: '今天的日程' }))
    const rows = agenda.getAllByRole('button').filter(button => button.classList.contains('db-agenda-row'))
    expect(rows).toHaveLength(2)
    expect(rows[0]!.textContent).toContain('专注了 30 分')
    expect(rows[1]!.textContent).toContain('没有关联的专注')
    expect(bridge.callsTo('sessions.forBlocks')).toEqual([{ blockIds: ['blk_1', 'blk_2'] }])
    expect(bridge.callsTo('tasks.detail')).toEqual([])
  })
})

describe('周视图滚到打开的块（#70）', () => {
  /** jsdom 没有版面：给滚动容器一个可视高度和内容高度，滚动位置才算得出来。 */
  async function mountAt(blockStart: string, expectedTop: number) {
    const planned = block({ id: 'blk_target', taskId: 'tsk_1', startAt: at('2026-11-18', blockStart), endAt: at('2026-11-18', '23:00') })
    const client = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 400 })
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 40 * 48 })
    try {
      const early = calendarBlock(block({ id: 'blk_first', taskId: 'tsk_1', startAt: at('2026-11-18', '08:00'), endAt: at('2026-11-18', '09:00') }))
      const bridge = mainBridge().handle('blocks.range', () => ok({ blocks: [early, calendarBlock(planned)], dueTasks: [] }))
      const { controller } = await mountMain(bridge, { name: 'projects' })
      act(() => {
        controller.jump({ name: 'week', date: '2026-11-18' }, '读论文')
        controller.openBlockDetail('blk_target')
      })
      await settle()
      expect(document.querySelector<HTMLElement>('.db-week-scroll')?.scrollTop).toBe(expectedTop)
    } finally {
      if (client === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
      else Object.defineProperty(HTMLElement.prototype, 'clientHeight', client)
      if (scroll === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
      else Object.defineProperty(HTMLElement.prototype, 'scrollHeight', scroll)
    }
  }

  it('块在下午：不滚到这一周最早的块（08:00），而是滚到这个块往上 10px', async () => {
    // 21:00 在折叠后的网格（从 07:00 起）里 y = 14 × 48 = 672，上留 10px。
    await mountAt('21:00', 662)
  })

  it('块在凌晨折叠区里：先展开凌晨再滚到它', async () => {
    // 展开后从 00:00 起：03:00 的 y = 3 × 48 = 144，上留 10px。
    await mountAt('03:00', 134)
    expect(screen.getByRole('button', { name: /收起 00:00–07:00/ })).toBeTruthy()
  })
})
