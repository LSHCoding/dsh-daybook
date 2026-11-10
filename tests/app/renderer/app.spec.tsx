// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { Root } from '../../../src/app/renderer/root.tsx'
import type { ProjectDetail } from '../../../src/shared/types.ts'
import {
  captureState, disposeControllers, entry, entryView, FakeBridge, installDomStubs, mainBridge, mountMain, ok, prefs, project, settle,
  status, task, taskItem, targetOption, trapUnhandled,
} from './helpers.tsx'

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

describe('根组件按窗口类型选择界面', () => {
  it('view 为 capture 时是快速记录小窗，为 main 时是主窗口', async () => {
    const capture = new FakeBridge('capture')
      .handle('app.status', () => ok(status()))
      .handle('prefs.get', () => ok(prefs()))
      .handle('capture.state', () => ok(captureState()))
    render(<Root bridge={capture} options={{ locale: 'zh' }} />)
    await settle()
    expect(screen.getByRole('textbox', { name: '记录内容' })).toBeTruthy()
    expect(screen.queryByRole('navigation')).toBeNull()
    cleanup()
    render(<Root bridge={mainBridge()} options={{ locale: 'zh', tz: 'Asia/Shanghai', now: () => Date.UTC(2026, 10, 11, 2) }} />)
    await settle()
    expect(screen.getByRole('navigation', { name: '导航' })).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: '记录内容' })).toBeNull()
  })
})

describe('顶栏与导航（5.2、A-05）', () => {
  it('连接状态用文字加图标：dsh 未运行 / 已连接（带 profile）/ 连接异常（带原因）', async () => {
    const { bridge } = await mountMain(mainBridge())
    const state = () => document.querySelector<HTMLElement>('.db-connection')!
    expect(state().textContent).toBe('dsh 未运行')
    expect(state().dataset.state).toBe('offline')
    act(() => {
      bridge.emit('app.status', status({
        connection: 'connected',
        hosts: [{ id: 'h1', profile: 'daybook-dev', hostVersion: '0.1.0', connectedAt: 0, outdated: null, modelAvailable: true, modelName: null, pagesOnline: 1 }],
        activeHostId: 'h1',
      }))
    })
    expect(state().textContent).toBe('已连接 dshprofile：daybook-dev')
    act(() => {
      bridge.emit('app.status', status({ connection: 'error', connectionError: { code: 'daybook/channel/protocol-mismatch' } }))
    })
    expect(state().textContent).toBe('连接异常：小程序与 dsh 插件的版本不兼容')
    expect(state().querySelector('.db-connection-icon')?.innerHTML).toContain('path')
  })

  it('导航的收件箱、待确认带数量；当前页用 aria-current 标出', async () => {
    const bridge = mainBridge()
      .handle('entries.inbox', () => ok([entryView(entry()), entryView(entry()), entryView(entry())]))
      .handle('app.status', () => ok(status({ pendingProposals: 2 })))
      .handle('projects.list', () => ok([project({ name: '方案验证' }), project({ name: '旧项目', archivedAt: 1 })]))
    await mountMain(bridge)
    const nav = screen.getByRole('navigation', { name: '导航' })
    expect(within(nav).getByRole('button', { name: /收件箱/ }).textContent).toBe('收件箱3')
    expect(within(nav).getByRole('button', { name: /待确认/ }).textContent).toBe('待确认2')
    expect(within(nav).getByRole('button', { name: '方案验证' })).toBeTruthy()
    expect(within(nav).queryByRole('button', { name: '旧项目' })).toBeNull()
    expect(within(nav).getByRole('button', { name: '周视图' }).getAttribute('aria-current')).toBe('page')
    fireEvent.click(within(nav).getByRole('button', { name: /收件箱/ }))
    expect(within(nav).getByRole('button', { name: /收件箱/ }).getAttribute('aria-current')).toBe('page')
  })

  it('页面切换时上报当前上下文（R-02 第三级归属）', async () => {
    const { bridge, controller } = await mountMain(mainBridge())
    act(() => {
      controller.navigate({ name: 'task', id: 'tsk_1' })
    })
    expect(bridge.callsTo('ui.context').at(-1)).toEqual({ context: { kind: 'task', id: 'tsk_1' }, page: { name: 'task', id: 'tsk_1' } })
    act(() => {
      controller.navigate({ name: 'inbox' })
    })
    expect(bridge.callsTo('ui.context').at(-1)).toEqual({ context: null, page: { name: 'inbox' } })
  })

  it('搜索结果列表不是 live 区域；只用一行状态说明找到几条（N-08）', async () => {
    const hit = { kind: 'entry' as const, id: 'ent_1', snippet: '评价标准改成误差 < 5%', at: 1, taskId: null, taskTitle: null, projectId: null, projectName: null, sourceKind: 'user' as const }
    let hasMore = true
    const bridge = mainBridge().handle('search.query', () => ok({ hits: [hit], hasMore }))
    await mountMain(bridge, { name: 'search', query: '评价' })
    expect(document.querySelector('.db-search-results')?.hasAttribute('aria-live')).toBe(false)
    const line = (): Element | null => document.querySelector('.db-search-status')
    expect(line()?.getAttribute('role')).toBe('status')
    expect(line()?.textContent).toBe('已显示 1 条结果，还有更多')
    hasMore = false
    bridge.handle('search.query', () => ok({ hits: [], hasMore: false }))
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
    await settle()
    expect(line()?.textContent).toBe('找到 1 条结果')
  })

  it('⌘F 聚焦搜索框，回车进入搜索页；组字中的回车不提交', async () => {
    const bridge = mainBridge().handle('search.query', () => ok({ hits: [], hasMore: false }))
    const { controller } = await mountMain(bridge)
    fireEvent.keyDown(window, { key: 'f', code: 'KeyF', metaKey: true })
    const box = screen.getByRole('searchbox', { name: '搜索' })
    expect(document.activeElement).toBe(box)
    fireEvent.change(box, { target: { value: '评价标准' } })
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true })
    expect(controller.state.page.name).toBe('week')
    fireEvent.keyDown(box, { key: 'Enter' })
    await settle()
    expect(controller.state.page).toEqual({ name: 'search', query: '评价标准' })
    expect(bridge.callsTo('search.query').at(-1)).toMatchObject({ text: '评价标准', includeInbox: true, includeArchived: false, offset: 0 })
  })

  it('第一次启动时显示自启询问卡片，选择后记下', async () => {
    const bridge = mainBridge()
      .handle('prefs.get', () => ok(prefs({ autostartAsked: false })))
      .handle('prefs.update', ({ patch }) => ok({ prefs: prefs({ ...patch }), shortcuts: [] }))
    await mountMain(bridge)
    expect(screen.getByRole('heading', { name: '登录时自动启动 daybook？' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '开启' }))
    await settle()
    expect(bridge.callsTo('prefs.update')).toEqual([{ patch: { autostart: true, autostartAsked: true } }])
    expect(screen.queryByRole('heading', { name: '登录时自动启动 daybook？' })).toBeNull()
  })

  it('数据变化时正在显示的页面重新读取', async () => {
    let items = [taskItem(task({ title: '第一项' }))]
    const bridge = mainBridge().handle('tasks.list', () => ok(items))
    await mountMain(bridge)
    expect(screen.getByText('第一项')).toBeTruthy()
    items = [...items, taskItem(task({ title: '第二项' }))]
    act(() => {
      bridge.emit('data.changed', { kinds: ['tasks'] })
    })
    await settle()
    expect(screen.getByText('第二项')).toBeTruthy()
  })
})

describe('菜单栏操作的结果（ui.notice：A-07、N-02、R-01）', () => {
  it('「打开 dsh」时 dsh 没有运行：写明怎样启动；菜单栏的会话操作失败：写明原因', async () => {
    const { bridge } = await mountMain(mainBridge())
    act(() => {
      bridge.emit('ui.notice', { kind: 'dsh-offline' })
    })
    await settle()
    expect(screen.getByText('dsh 没有运行。请打开 dsh 桌面版，或在终端运行 dsh web。')).toBeTruthy()
    act(() => {
      bridge.emit('ui.notice', { kind: 'error', error: { code: 'daybook/db/write-failed' } })
    })
    await settle()
    expect(screen.getByText('保存失败')).toBeTruthy()
  })

  it('从菜单栏结束了会话（设置里开着提示）：打开和主窗口里结束时一样的「记一条」输入框', async () => {
    const { bridge } = await mountMain(mainBridge().handle('entries.create', () => ok(entry())))
    act(() => {
      bridge.emit('ui.notice', { kind: 'session-ended', sessionId: 'wss_1' })
    })
    await settle()
    expect(screen.getByRole('dialog', { name: '会话已结束，要记一条吗？' })).toBeTruthy()
  })
})

describe('新建任务与收件箱（T-02、T-04）', () => {
  it('⌘N 新建任务：标题必填；建好后可以打开', async () => {
    const created = task({ id: 'tsk_new', title: '整理结果' })
    let exists = false
    const bridge = mainBridge()
      .handle('tasks.create', () => {
        exists = true
        return ok(created)
      })
      // 建好后重新读到的待办列表里有它：选中状态要保持（选中的任务离开列表时才取消选中）。
      .handle('tasks.list', () => ok(exists ? [taskItem(created)] : []))
    const { controller } = await mountMain(bridge)
    fireEvent.keyDown(window, { key: 'n', code: 'KeyN', metaKey: true })
    const dialog = screen.getByRole('dialog', { name: '新建任务' })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(within(dialog).getByRole('alert').textContent).toBe('任务标题不能为空')
    fireEvent.change(within(dialog).getByRole('textbox', { name: '标题' }), { target: { value: '整理结果' } })
    fireEvent.change(within(dialog).getByRole('textbox', { name: '预计投入（分钟）' }), { target: { value: '90' } })
    fireEvent.change(within(dialog).getByLabelText('截止日期'), { target: { value: '2026-11-13' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('tasks.create')).toEqual([{ title: '整理结果', projectId: null, description: '', dueDate: '2026-11-13', estimateMinutes: 90 }])
    // 从周视图新建：建好后直接选中，点时段就能安排。
    expect(controller.state.selectedTodo).toBe('tsk_new')
    expect(screen.getByText('已选中「整理结果」，点时段即可安排。')).toBeTruthy()
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-toasts')!).getByRole('button', { name: '打开' }))
    expect(controller.state.page).toEqual({ name: 'task', id: 'tsk_new' })
  })

  it('收件箱：把一条记录指定到任务，可以再选该任务的会话', async () => {
    const note = entry({ id: 'ent_inbox', body: '会上的想法' })
    const option = targetOption('task', '实现最小对照', '方案验证')
    const bridge = mainBridge()
      .handle('entries.inbox', () => ok([entryView(note)]))
      .handle('capture.targets', () => ok([option]))
      .handle('tasks.detail', () => ok({
        item: taskItem(task()), project: null, blocks: [], sessions: [], actualMs: 0, entries: [], conversations: [], reviews: [],
        canMove: true,
      }))
      .handle('entries.reassign', () => ok(note))
    await mountMain(bridge, { name: 'inbox' })
    expect(screen.getByText('会上的想法')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '指定归属' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '指定归属' })
    fireEvent.keyDown(within(dialog).getByRole('combobox'), { key: 'Enter' })
    await settle()
    expect(within(dialog).getByText('目标：方案验证 / 实现最小对照')).toBeTruthy()
    expect(within(dialog).getByRole<HTMLInputElement>('radio', { name: '不关联会话' }).checked).toBe(true)
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('entries.reassign')).toEqual([{ id: 'ent_inbox', target: option.target }])
  })
})

describe('项目（T-01）', () => {
  const PROJECT = project({ id: 'prj_1', name: '方案验证', intent: '完成一个小规模方案验证' })
  const DETAIL: ProjectDetail = {
    project: PROJECT,
    tasks: [
      taskItem(task({ title: '明确评价标准', status: 'done' })),
      taskItem(task({ title: '实现最小对照', status: 'doing' })),
      taskItem(task({ title: '整理结果', status: 'todo' })),
      taskItem(task({ title: '旧任务', status: 'todo', archivedAt: 1 })),
    ],
    timeline: [{ kind: 'entry', at: 1, entry: entryView(entry({ body: '时间线上的记录', projectId: 'prj_1' }), { projectName: '方案验证' }) }],
    duplicateName: false,
  }

  it('项目页：意图、按状态分组的任务、已归档的默认折叠、时间线可按类型筛选', async () => {
    const bridge = mainBridge().handle('projects.get', () => ok(DETAIL))
    await mountMain(bridge, { name: 'project', id: 'prj_1' })
    expect(screen.getByText('完成一个小规模方案验证')).toBeTruthy()
    expect(screen.getByRole('heading', { name: '待办（1）' }).nextElementSibling?.textContent).toContain('整理结果')
    expect(screen.getByRole('heading', { name: '进行中（1）' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: '已完成（1）' })).toBeTruthy()
    expect(screen.queryByText('旧任务')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /已归档的任务（1）/ }))
    expect(screen.getByText('旧任务')).toBeTruthy()
    expect(screen.getByText('时间线上的记录')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '会话' }))
    expect(screen.queryByText('时间线上的记录')).toBeNull()
    expect(screen.getByText('时间线上还没有内容')).toBeTruthy()
  })

  it('项目页的时间线可以收起（9.4「其他页面可收起」）：按钮带 aria-expanded，换页再回来保持', async () => {
    const bridge = mainBridge().handle('projects.get', () => ok(DETAIL))
    const { controller } = await mountMain(bridge, { name: 'project', id: 'prj_1' })
    const toggle = screen.getByRole('button', { name: '收起时间线' })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(document.getElementById(toggle.getAttribute('aria-controls') ?? '')?.textContent).toContain('时间线上的记录')
    fireEvent.click(toggle)
    expect(screen.queryByText('时间线上的记录')).toBeNull()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.getAttribute('aria-label')).toBe('展开时间线')
    // 同一个按钮：切换后焦点不丢。侧栏仍以「时间线」命名。
    expect(screen.getByRole('complementary', { name: '时间线' })).toBeTruthy()
    act(() => {
      controller.navigate({ name: 'inbox' })
    })
    act(() => {
      controller.navigate({ name: 'project', id: 'prj_1' })
    })
    await settle()
    expect(screen.getByRole('button', { name: '展开时间线' }).getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: '展开时间线' }))
    expect(screen.getByText('时间线上的记录')).toBeTruthy()
  })

  it('归档含未完成任务的项目：先提示数量，归档后说明隐藏了几个任务', async () => {
    const bridge = mainBridge()
      .handle('projects.get', () => ok(DETAIL))
      .handle('projects.archive', () => ok({ project: { ...PROJECT, archivedAt: 2 }, hiddenTaskCount: 2 }))
    await mountMain(bridge, { name: 'project', id: 'prj_1' })
    fireEvent.click(screen.getByRole('button', { name: '归档项目' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '归档「方案验证」？' })
    expect(dialog.textContent).toContain('有 2 个未完成的任务会一起从日常列表隐藏')
    fireEvent.click(within(dialog).getByRole('button', { name: '归档项目' }))
    await settle()
    expect(bridge.callsTo('projects.archive')).toEqual([{ id: 'prj_1' }])
    expect(screen.getByText('已归档项目，2 个任务随之隐藏')).toBeTruthy()
  })

  it('新建项目：只要名称；同名时提示', async () => {
    const created = project({ id: 'prj_new', name: '方案验证' })
    const bridge = mainBridge()
      .handle('projects.create', () => ok({ project: created, duplicateName: true }))
      .handle('projects.get', () => ok({ ...DETAIL, project: created, duplicateName: true }))
    const { controller } = await mountMain(bridge, { name: 'projects' })
    fireEvent.click(screen.getByRole('button', { name: '新建项目' }))
    const dialog = screen.getByRole('dialog', { name: '新建项目' })
    fireEvent.change(within(dialog).getByRole('textbox', { name: '名称' }), { target: { value: '方案验证' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('projects.create')).toEqual([{ name: '方案验证', intent: '' }])
    expect(controller.state.page).toEqual({ name: 'project', id: 'prj_new' })
    expect(screen.getAllByText('已有同名项目').length).toBeGreaterThan(0)
  })
})

describe('复盘列表、规划页的列表', () => {
  it('复盘列表读不到时说明原因；「新建复盘」照样在（dsh 没有运行时标为不可用并说明）', async () => {
    await mountMain(mainBridge(), { name: 'reviews' })
    expect(screen.getByRole('alert').textContent).toBe('加载失败：要找的内容不存在，可能已被删除（no handler for reviews.list）')
    const button = screen.getByRole('button', { name: '新建复盘' })
    expect(button.getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByText('dsh 没有运行')).toBeTruthy()
  })

  it('规划页列出已有的规划，点开进入那份规划', async () => {
    const bridge = mainBridge().handle('plans.list', () => ok([{ id: 'pln_1', horizon: 'day' as const, startDate: '2026-11-12', versionCount: 1, updatedAt: 1 }]))
    const { controller } = await mountMain(bridge, { name: 'plan' })
    fireEvent.click(screen.getByRole('button', { name: /一天 · 11-12/ }))
    expect(controller.state.page).toEqual({ name: 'plan', id: 'pln_1' })
  })

  it('读得到时列出来', async () => {
    const bridge = mainBridge().handle('reviews.list', () => ok([{
      id: 'rev_1', scopeLabel: '方案验证 · 11-03 至 11-09', projectId: null, status: 'draft', versionCount: 2, generatedAt: 1, updatedAt: 1,
    }]))
    await mountMain(bridge, { name: 'reviews' })
    expect(screen.getByText('方案验证 · 11-03 至 11-09')).toBeTruthy()
    expect(screen.getByText('草稿')).toBeTruthy()
  })
})
