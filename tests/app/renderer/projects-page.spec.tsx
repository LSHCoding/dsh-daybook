// @vitest-environment jsdom
// 所有项目页和新建任务完整表单（V0.1.2 spec 5.10）。

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { at, block, calendarBlock, disposeControllers, fail, installDomStubs, mainBridge, mountMain, ok, prefs, project, settle, status, task, taskItem } from './helpers.tsx'

beforeAll(installDomStubs)
afterEach(() => {
  cleanup()
  disposeControllers()
})

const FOLDER = { id: 'pfd_study', name: '学习' }
// 侧栏树里有同名的按钮，页面里的操作都限定在页面区域内。
const row = (id: string): HTMLElement => document.querySelector<HTMLElement>(`[data-ap-row="${id}"] .db-projects-row-btn`)!
const page = () => within(document.querySelector<HTMLElement>('.db-projects-page')!)

function listBridge() {
  const items = [
    project({ id: 'prj_a', name: '官网改版', intent: '重做首页和定价页', color: 0 }),
    project({ id: 'prj_b', name: '读书会', color: 1, folderId: FOLDER.id }),
    project({ id: 'prj_c', name: '旧项目', color: 2, folderId: FOLDER.id, archivedAt: 5 }),
  ]
  return mainBridge()
    .handle('projects.list', () => ok(items))
    .handle('projects.listFolders', () => ok([FOLDER]))
    .handle('tasks.list', ({ includeDone }) => ok(includeDone === true
      ? [taskItem(task({ projectId: 'prj_a' })), taskItem(task({ projectId: 'prj_b', status: 'done' }))]
      : [taskItem(task({ projectId: 'prj_a' }))]))
}

describe('所有项目', () => {
  it('按文件夹分组，组头不放计数；右侧写未完成数，0 时分「全部完成」和「还没有任务」', async () => {
    await mountMain(listBridge(), { name: 'projects' })
    const none = within(screen.getByRole('region', { name: '不分组，1 个项目' }))
    expect(none.getByText('重做首页和定价页')).toBeTruthy()
    expect(none.getByText('1 个未完成')).toBeTruthy()
    const study = within(screen.getByRole('region', { name: '学习，1 个项目' }))
    expect(study.getByText('还没有写意图')).toBeTruthy()
    expect(study.getByText('全部完成')).toBeTruthy()
    expect(screen.getByRole('heading', { name: '学习' }).textContent).toBe('学习')
    expect(screen.getByText('2 个项目 · 1 个文件夹')).toBeTruthy()
  })

  it('英文界面恰好 1 个已归档项目：页面正常，折叠按钮用单数文案（缺 .one 键时页面会换成出错提示）', async () => {
    const bridge = listBridge()
      .handle('prefs.get', () => ok(prefs({ locale: 'en' })))
      .handle('app.status', () => ok(status({ appearance: { locale: 'en', theme: 'light' } })))
    await mountMain(bridge, { name: 'projects' })
    const toggle = document.querySelector<HTMLElement>('.db-projects-arch-toggle')
    expect(toggle?.getAttribute('aria-label')).toBe('Show archived projects (1)')
    fireEvent.click(toggle!)
    expect(document.querySelector('.db-projects-arch-toggle')?.getAttribute('aria-label')).toBe('Hide archived projects (1)')
    expect(screen.queryByText('This page can’t be shown')).toBeNull()
  })

  it('已归档的收在「已归档 N」里，行上写「已归档」，菜单里可以取消归档', async () => {
    const bridge = listBridge().handle('projects.unarchive', () => ok(project({ id: 'prj_c' })))
    await mountMain(bridge, { name: 'projects' })
    expect(page().queryByText('旧项目')).toBeNull()
    fireEvent.click(page().getByRole('button', { name: '显示已归档的项目（1 个）' }))
    const archivedRow = row('prj_c')
    expect(within(archivedRow).getByText('已归档')).toBeTruthy()
    fireEvent.contextMenu(archivedRow)
    const menu = within(screen.getByRole('menu', { name: '管理项目「旧项目」' }))
    expect(menu.queryByRole('menuitem', { name: '改名' })).toBeNull()
    fireEvent.click(menu.getByRole('menuitem', { name: '取消归档' }))
    await settle()
    expect(bridge.callsTo('projects.unarchive')).toEqual([{ id: 'prj_c' }])
  })

  it('行菜单：改名就地进行，回车保存；颜色是一行色块', async () => {
    const bridge = listBridge().handle('projects.update', () => ok(project({ id: 'prj_a' })))
    await mountMain(bridge, { name: 'projects' })
    fireEvent.click(page().getByRole('button', { name: '管理项目「官网改版」' }))
    const menu = within(screen.getByRole('menu', { name: '管理项目「官网改版」' }))
    fireEvent.click(menu.getByRole('radio', { name: '绿色' }))
    await settle()
    expect(bridge.callsTo('projects.update')).toEqual([{ id: 'prj_a', color: 1 }])

    fireEvent.contextMenu(row('prj_a'))
    fireEvent.click(within(screen.getByRole('menu', { name: '管理项目「官网改版」' })).getByRole('menuitem', { name: '改名' }))
    const field = screen.getByRole('textbox', { name: '项目名称' })
    fireEvent.change(field, { target: { value: '  官网重做  ' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('projects.update').at(-1)).toEqual({ id: 'prj_a', name: '官网重做' })
  })

  it('删除文件夹：问句标题、名字行、保留里面的项目名，确认后调用删除', async () => {
    const bridge = listBridge().handle('projects.deleteFolder', () => ok({}))
    await mountMain(bridge, { name: 'projects' })
    fireEvent.click(page().getByRole('button', { name: '管理文件夹「学习」' }))
    fireEvent.click(within(screen.getByRole('menu', { name: '管理文件夹「学习」' })).getByRole('menuitem', { name: '删除文件夹…' }))
    await settle()
    const dialog = within(screen.getByRole('alertdialog', { name: '删除这个文件夹？' }))
    expect(dialog.getByText('学习')).toBeTruthy()
    expect(dialog.getByText('里面的 2 个项目：「读书会」、「旧项目」（已归档），移到项目列表顶层（不分组）')).toBeTruthy()
    expect(document.activeElement).toBe(dialog.getByRole('button', { name: '取消' }))
    fireEvent.click(dialog.getByRole('button', { name: '删除文件夹' }))
    await settle()
    expect(bridge.callsTo('projects.deleteFolder')).toEqual([{ id: FOLDER.id }])
  })

  it('文件夹菜单「在这里新建项目…」：新建项目对话框预选这个文件夹', async () => {
    const bridge = listBridge().handle('projects.create', () => ok({ project: project({ id: 'prj_n', name: '新的' }), duplicateName: false }))
      .handle('projects.get', () => ok({ project: project({ id: 'prj_n', name: '新的' }), tasks: [], timeline: [], duplicateName: false, planned: { count: 0, durationMs: 0 } }))
    await mountMain(bridge, { name: 'projects' })
    fireEvent.click(page().getByRole('button', { name: '管理文件夹「学习」' }))
    fireEvent.click(within(screen.getByRole('menu', { name: '管理文件夹「学习」' })).getByRole('menuitem', { name: '在这里新建项目…' }))
    const dialog = within(screen.getByRole('dialog', { name: '新建项目' }))
    await settle()
    expect(dialog.getByRole('combobox', { name: '文件夹' }).textContent).toContain('学习')
    fireEvent.change(dialog.getByRole('textbox', { name: '名称' }), { target: { value: '新的' } })
    fireEvent.click(dialog.getByRole('button', { name: '新建项目' }))
    await settle()
    expect(bridge.callsTo('projects.create')).toEqual([{ name: '新的', intent: '', folderId: FOLDER.id }])
  })
})

describe('新建任务', () => {
  const NIGHT = { date: '2026-11-11', startMin: 23 * 60, endMin: 60 }

  it('从「今天」新建默认截止今天', async () => {
    const bridge = mainBridge().handle('tasks.forProjectView', () => ok([]))
    const { controller } = await mountMain(bridge, { name: 'project-tasks', view: 'today' })
    fireEvent.click(screen.getByRole('button', { name: '新建任务' }))
    expect(controller.state.taskForm?.dueDate).toBe(controller.today())
  })

  it('进行中的任务在列表里勾完成，气泡的「撤销」写回「进行中」而不是「待办」', async () => {
    const doing = task({ id: 'tsk_doing', title: '写方案', status: 'doing' })
    const bridge = mainBridge()
      .handle('tasks.forProjectView', () => ok([{ item: taskItem(doing), date: null }]))
      .handle('tasks.setStatus', ({ status }) => ok({ ...doing, status }))
    await mountMain(bridge, { name: 'project-tasks', view: 'today' })
    fireEvent.click(screen.getByRole('checkbox', { name: /进行中/ }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus')).toEqual([
      { id: 'tsk_doing', status: 'done' },
      { id: 'tsk_doing', status: 'doing' },
    ])
  })

  it('跨夜是错误，主按钮不可用；拆成两段后 tasks.create 一次、blocks.create 一次', async () => {
    const bridge = mainBridge()
      .handle('tasks.create', () => ok(task({ id: 'tsk_night', title: '夜里的任务' })))
      .handle('blocks.create', () => ok(block()))
      .handle('blocks.range', () => ok({ blocks: [], dueTasks: [] }))
    const { controller } = await mountMain(bridge)
    act(() => {
      controller.openTaskForm({ projectId: null, selectAfterCreate: false, schedule: NIGHT })
    })
    const dialog = within(screen.getByRole('dialog', { name: '新建任务' }))
    expect(dialog.getByRole('alert').textContent).toBe('时间块不能跨过午夜')
    expect(dialog.getByRole('button', { name: '新建任务' }).getAttribute('aria-disabled')).toBe('true')
    fireEvent.change(dialog.getByRole('textbox', { name: '标题' }), { target: { value: '夜里的任务' } })
    fireEvent.click(dialog.getByRole('button', { name: '新建任务' }))
    await settle()
    expect(bridge.callsTo('tasks.create')).toEqual([])
    fireEvent.click(dialog.getByRole('button', { name: '拆成两段' }))
    fireEvent.click(dialog.getByRole('button', { name: '新建任务' }))
    await settle()
    expect(bridge.callsTo('tasks.create')).toEqual([{
      title: '夜里的任务', projectId: null, description: '', dueDate: null, estimateMinutes: null,
      schedule: { startAt: at('2026-11-11', '23:00'), endAt: at('2026-11-12', '00:00'), acceptOverlap: false },
    }])
    const second = bridge.callsTo('blocks.create')
    expect(second).toHaveLength(1)
    expect(second[0]).toMatchObject({
      acceptOverlap: false,
      draft: { kind: 'task', taskId: 'tsk_night', startAt: at('2026-11-12', '00:00'), endAt: at('2026-11-12', '01:00') },
    })
    expect(screen.queryByRole('dialog', { name: '新建任务' })).toBeNull()
  })

  it('第二段没存上：任务和第一段已存，表单关掉，出错气泡带「打开」', async () => {
    const bridge = mainBridge()
      .handle('tasks.create', () => ok(task({ id: 'tsk_night' })))
      .handle('blocks.create', () => fail('daybook/block/overlap'))
      .handle('blocks.range', () => ok({ blocks: [], dueTasks: [] }))
    const { controller } = await mountMain(bridge)
    act(() => {
      controller.openTaskForm({ projectId: null, selectAfterCreate: false, schedule: NIGHT })
    })
    const dialog = within(screen.getByRole('dialog', { name: '新建任务' }))
    fireEvent.change(dialog.getByRole('textbox', { name: '标题' }), { target: { value: '夜里的任务' } })
    fireEvent.click(dialog.getByRole('button', { name: '拆成两段' }))
    fireEvent.click(dialog.getByRole('button', { name: '新建任务' }))
    await settle()
    expect(screen.queryByRole('dialog', { name: '新建任务' })).toBeNull()
    const toasts = within(document.querySelector<HTMLElement>('.db-toasts')!)
    expect(toasts.getByText(/任务已新建，第二段没存上/)).toBeTruthy()
    expect(toasts.getByRole('button', { name: '打开' })).toBeTruthy()
  })

  it('重叠先提示：主按钮是「仍然新建」，标题框回车只交出焦点，点按钮才带 acceptOverlap 提交一次', async () => {
    const existing = block({ startAt: at('2026-11-11', '09:30'), endAt: at('2026-11-11', '10:30') })
    const bridge = mainBridge()
      .handle('tasks.create', () => ok(task({ id: 'tsk_new' })))
      .handle('blocks.range', () => ok({ blocks: [calendarBlock(existing, { taskTitle: '周会' })], dueTasks: [] }))
    const { controller } = await mountMain(bridge)
    act(() => {
      controller.openTaskForm({ projectId: null, selectAfterCreate: false, schedule: { date: '2026-11-11', startMin: 9 * 60, endMin: 10 * 60 } })
    })
    await settle()
    const dialog = within(screen.getByRole('dialog', { name: '新建任务' }))
    const title = dialog.getByRole<HTMLInputElement>('textbox', { name: '标题' })
    fireEvent.change(title, { target: { value: '整理结果' } })
    const anyway = dialog.getByRole('button', { name: '仍然新建' })
    expect(dialog.getByRole('alert').textContent).toContain('周会')
    fireEvent.keyDown(title, { key: 'Enter' })
    expect(bridge.callsTo('tasks.create')).toEqual([])
    expect(document.activeElement).toBe(anyway)
    expect(dialog.getByRole('alert').textContent).toContain('再按一次回车')
    fireEvent.click(anyway)
    await settle()
    expect(bridge.callsTo('tasks.create')).toHaveLength(1)
    expect(bridge.callsTo('tasks.create')[0]?.schedule?.acceptOverlap).toBe(true)
  })

  it('项目选择器可搜索，预计用时有常用值', async () => {
    const bridge = mainBridge()
      .handle('projects.list', () => ok([project({ id: 'prj_a', name: '官网改版' }), project({ id: 'prj_b', name: '读书会' })]))
      .handle('tasks.create', () => ok(task({ id: 'tsk_new' })))
    const { controller } = await mountMain(bridge)
    act(() => {
      controller.openTaskForm({ projectId: null, selectAfterCreate: false })
    })
    const dialog = within(screen.getByRole('dialog', { name: '新建任务' }))
    fireEvent.change(dialog.getByRole('textbox', { name: '标题' }), { target: { value: '写方案' } })
    fireEvent.click(dialog.getByRole('combobox', { name: '项目' }))
    await settle()
    fireEvent.click(within(screen.getByRole('dialog', { name: '项目' })).getByRole('option', { name: '读书会' }))
    fireEvent.click(dialog.getByRole('combobox', { name: '预计用时' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: '预计用时' })).getByRole('button', { name: '2 小时' }))
    fireEvent.click(dialog.getByRole('button', { name: '新建任务' }))
    await settle()
    expect(bridge.callsTo('tasks.create')).toEqual([{ title: '写方案', projectId: 'prj_b', description: '', dueDate: null, estimateMinutes: 120 }])
  })

  it('截止时间：选了截止日期才能添加，默认 09:00，可以改、可以清除；清掉截止日期时时间一起清掉', async () => {
    const bridge = mainBridge().handle('tasks.create', () => ok(task({ id: 'tsk_new' })))
    const { controller } = await mountMain(bridge)
    act(() => {
      controller.openTaskForm({ projectId: null, selectAfterCreate: false })
    })
    const dialog = within(screen.getByRole('dialog', { name: '新建任务' }))
    fireEvent.change(dialog.getByRole('textbox', { name: '标题' }), { target: { value: '交周报' } })
    expect(dialog.getByRole<HTMLButtonElement>('button', { name: '添加时间' }).disabled).toBe(true)

    const pickDue = (day: number): void => {
      fireEvent.click(dialog.getByRole('combobox', { name: '截止日期' }))
      fireEvent.click(within(screen.getByRole('dialog', { name: '截止日期' })).getByRole('button', { name: `11 月 ${day} 日` }))
    }
    pickDue(20)
    fireEvent.click(dialog.getByRole('button', { name: '添加时间' }))
    const time = dialog.getByRole<HTMLInputElement>('combobox', { name: /^截止时间 / })
    expect(time.value).toBe('09:00')
    fireEvent.change(time, { target: { value: '1430' } })
    fireEvent.keyDown(time, { key: 'Enter' })
    expect(dialog.getByRole<HTMLInputElement>('combobox', { name: /^截止时间 / }).value).toBe('14:30')

    // 清除时间：日期还在，再添加回来
    fireEvent.click(dialog.getByRole('button', { name: '清除截止时间' }))
    expect(dialog.queryByRole('combobox', { name: /^截止时间 / })).toBeNull()
    fireEvent.click(dialog.getByRole('button', { name: '添加时间' }))
    // 清掉截止日期：时间一起清掉，按钮回到不可用
    fireEvent.click(dialog.getByRole('combobox', { name: '截止日期' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: '截止日期' })).getByRole('button', { name: '清除截止日期' }))
    expect(dialog.getByRole<HTMLButtonElement>('button', { name: '添加时间' }).disabled).toBe(true)
    fireEvent.click(dialog.getByRole('button', { name: '新建任务' }))
    await settle()
    expect(bridge.callsTo('tasks.create')).toEqual([{ title: '交周报', projectId: null, description: '', dueDate: null, estimateMinutes: null }])

    // 带日期和时间提交
    act(() => {
      controller.openTaskForm({ projectId: null, selectAfterCreate: false, dueDate: '2026-11-12' })
    })
    const second = within(screen.getByRole('dialog', { name: '新建任务' }))
    fireEvent.change(second.getByRole('textbox', { name: '标题' }), { target: { value: '订会议室' } })
    fireEvent.click(second.getByRole('button', { name: '添加时间' }))
    fireEvent.click(second.getByRole('button', { name: '新建任务' }))
    await settle()
    expect(bridge.callsTo('tasks.create').at(-1)).toEqual({
      title: '订会议室', projectId: null, description: '', dueDate: '2026-11-12', dueTime: '09:00', estimateMinutes: null,
    })
  })

  it('截止时间键入了不合法的值：不提交、焦点回到输入框；改对后才能新建', async () => {
    const bridge = mainBridge().handle('tasks.create', () => ok(task({ id: 'tsk_new' })))
    const { controller } = await mountMain(bridge)
    act(() => {
      controller.openTaskForm({ projectId: null, selectAfterCreate: false, dueDate: '2026-11-12' })
    })
    const dialog = within(screen.getByRole('dialog', { name: '新建任务' }))
    fireEvent.change(dialog.getByRole('textbox', { name: '标题' }), { target: { value: '交周报' } })
    fireEvent.click(dialog.getByRole('button', { name: '添加时间' }))
    const time = dialog.getByRole<HTMLInputElement>('combobox', { name: /^截止时间 / })
    fireEvent.change(time, { target: { value: '25:00' } })
    fireEvent.keyDown(time, { key: 'Enter' })
    fireEvent.click(dialog.getByRole('button', { name: '新建任务' }))
    await settle()
    expect(bridge.callsTo('tasks.create')).toEqual([])
    expect(screen.getByRole('dialog', { name: '新建任务' })).toBeTruthy()
    expect(document.activeElement).toBe(dialog.getByRole('combobox', { name: /^截止时间 / }))

    fireEvent.change(time, { target: { value: '1430' } })
    fireEvent.keyDown(time, { key: 'Enter' })
    fireEvent.click(dialog.getByRole('button', { name: '新建任务' }))
    await settle()
    expect(bridge.callsTo('tasks.create')).toEqual([{
      title: '交周报', projectId: null, description: '', dueDate: '2026-11-12', dueTime: '14:30', estimateMinutes: null,
    }])
  })
})
