// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { Root } from '../../../src/app/renderer/root.tsx'
import type { ProjectDetail, ReviewDetail, TimelineItem, WorkSession } from '../../../src/shared/types.ts'
import {
  at, block, calendarBlock, captureState, disposeControllers, entry, entryView, fail, FakeBridge, installDomStubs, mainBridge, mountMain,
  ok, prefs, project, session, settle, status, task, taskDetail, taskItem, targetOption, trapUnhandled,
} from './helpers.tsx'
import { REVIEW_ID, reviewDetail } from './review-fixtures.ts'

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
    expect(screen.getByRole('textbox', { name: '想法内容' })).toBeTruthy()
    expect(screen.queryByRole('navigation')).toBeNull()
    cleanup()
    render(<Root bridge={mainBridge()} options={{ locale: 'zh', tz: 'Asia/Shanghai', now: () => Date.UTC(2026, 10, 11, 2) }} />)
    await settle()
    expect(screen.getByRole('navigation', { name: '导航' })).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: '想法内容' })).toBeNull()
  })
})

describe('顶栏与导航（5.2、A-05）', () => {
  it('侧栏连接状态：短文字 + 图形，profile 和原因在悬停与读屏名里；另有 live 区播报（spec 4.10）', async () => {
    const { bridge } = await mountMain(mainBridge())
    const state = () => document.querySelector<HTMLElement>('.db-connection')!
    const live = () => document.querySelector<HTMLElement>('.db-live-region')!
    expect(state().textContent).toBe('dsh 未运行')
    expect(state().dataset.state).toBe('offline')
    expect(state().getAttribute('role')).toBeNull()
    expect(live().getAttribute('role')).toBe('status')
    const host = { id: 'h1', profile: 'daybook-dev', hostVersion: '0.1.0', connectedAt: 0, outdated: null, modelAvailable: true, modelName: null, pagesOnline: 1 }
    act(() => {
      bridge.emit('app.status', status({ connection: 'connected', hosts: [host], activeHostId: 'h1' }))
    })
    expect(state().textContent).toBe('dsh 已连接')
    expect(state().title).toBe('dsh 已连接 · profile：daybook-dev')
    expect(state().getAttribute('aria-label')).toBe('dsh 已连接：dsh 已连接 · profile：daybook-dev')
    expect(live().textContent).toBe('dsh 已连接')
    act(() => {
      bridge.emit('app.status', status({ connection: 'error', connectionError: { code: 'daybook/channel/protocol-mismatch' } }))
    })
    expect(state().textContent).toBe('连接异常')
    expect(state().dataset.state).toBe('error')
    expect(state().title).toBe('与 dsh 的连接异常：小程序与 dsh 插件的版本不兼容')
  })

  it('选定的 profile 不在线时第二行写「web 不在线」；连着 dsh 但一个都没选时写「未选发送目标」（spec 4.21）', async () => {
    const { bridge } = await mountMain(mainBridge())
    const state = () => document.querySelector<HTMLElement>('.db-connection')!
    act(() => {
      bridge.emit('app.status', status({ preferredProfile: 'web' }))
    })
    expect(state().querySelector('.db-connection-pref')?.textContent).toBe('web 不在线')
    expect(state().title).toBe('dsh 未运行：记录、计时、日历照常可用；选定的 web 不在线')
    const host = { id: 'h1', profile: 'desktop', hostVersion: '0.1.0', connectedAt: 0, outdated: null, modelAvailable: true, modelName: null, pagesOnline: 1 }
    act(() => {
      bridge.emit('app.status', status({ connection: 'connected', hosts: [host], activeHostId: null, preferredProfile: null }))
    })
    expect(state().textContent).toBe('未选发送目标')
    expect(state().dataset.state).toBe('warn')
    expect(state().querySelector('.db-connection-pref')).toBeNull()
  })

  it('导航的收件箱、待确认带数量；当前页用 aria-current 标出', async () => {
    const bridge = mainBridge()
      .handle('entries.inboxCount', () => ok(3))
      .handle('app.status', () => ok(status({ pendingProposals: 2 })))
      .handle('projects.list', () => ok([project({ name: '方案验证' }), project({ name: '旧项目', archivedAt: 1 })]))
    await mountMain(bridge)
    const nav = screen.getByRole('navigation', { name: '导航' })
    expect(within(nav).getByRole('button', { name: /收件箱/ }).textContent).toBe('收件箱3')
    expect(within(nav).getByRole('button', { name: /待确认/ }).textContent).toBe('待确认2')
    expect(within(nav).getByRole('button', { name: '日历' }).getAttribute('aria-current')).toBe('page')
    fireEvent.click(within(nav).getByRole('button', { name: '项目' }))
    await settle()
    // 项目树并入「导航」（role=tree「项目」）；「项目」小标题按钮进所有项目页并带 aria-current；归档项目不在树里。
    const projects = within(nav).getByRole('tree', { name: '项目' })
    expect(within(nav).getByRole('button', { name: '项目' }).getAttribute('aria-current')).toBe('page')
    expect(within(projects).getByRole('treeitem', { name: '方案验证' })).toBeTruthy()
    expect(within(projects).queryByRole('treeitem', { name: '旧项目' })).toBeNull()
    fireEvent.click(within(nav).getByRole('button', { name: /收件箱/ }))
    expect(within(nav).getByRole('button', { name: /收件箱/ }).getAttribute('aria-current')).toBe('page')
  })

  it('侧栏只有日历入口；在月视图选日历会保留日期并转回周视图', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'week', date: '2026-11-19' })
    const nav = screen.getByRole('navigation', { name: '导航' })
    const calendar = within(nav).getByRole('button', { name: '日历' })
    expect(calendar.getAttribute('aria-current')).toBe('page')
    expect(within(nav).queryByRole('button', { name: '周视图' })).toBeNull()
    expect(within(nav).queryByRole('button', { name: '月视图' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '月视图' }))
    expect(controller.state.page).toEqual({ name: 'month', date: '2026-11-19' })
    expect(calendar.getAttribute('aria-current')).toBe('page')
    fireEvent.click(calendar)
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-19' })
  })

  it('页面切换时上报当前上下文（R-02 第三级归属）；任务详情开着时上报任务', async () => {
    const value = task({ id: 'tsk_1', title: '整理结果', projectId: null })
    const bridge = mainBridge().handle('tasks.detail', () => ok(taskDetail(value)))
    const { controller } = await mountMain(bridge)
    act(() => {
      controller.navigate({ name: 'task', id: 'tsk_1' })
    })
    await settle()
    expect(bridge.callsTo('ui.context').at(-1)).toEqual({ context: { kind: 'task', id: 'tsk_1' }, page: { name: 'week' } })
    act(() => {
      controller.navigate({ name: 'inbox' })
    })
    expect(bridge.callsTo('ui.context').at(-1)).toEqual({ context: null, page: { name: 'inbox' } })
  })

  it('任务没有独立页（spec 4.11）：主窗口可见时留在当前页开详情；原来隐藏时落在所属项目页；查不到时只出气泡', async () => {
    const value = task({ id: 'tsk_1', title: '整理结果', projectId: 'prj_1' })
    let visible = true
    const bridge = mainBridge()
      .handle('tasks.detail', ({ id }) => (id === value.id ? ok(taskDetail(value)) : fail('daybook/not-found')))
      .handle('projects.list', () => ok([project({ id: 'prj_1', name: '方案验证' })]))
    const { controller } = await mountMain(bridge, { name: 'inbox' }, { visible: () => visible })
    act(() => {
      controller.navigate({ name: 'task', id: value.id })
    })
    await settle()
    expect(controller.state.page).toEqual({ name: 'inbox' })
    expect(controller.state.taskDialog?.id).toBe(value.id)
    expect(controller.state.back).toEqual([])
    act(() => {
      controller.closeTaskDetails(value.id)
    })
    visible = false
    act(() => {
      controller.navigate({ name: 'task', id: value.id })
    })
    await settle()
    expect(controller.state.page).toEqual({ name: 'project', id: 'prj_1' })
    expect(controller.state.taskDialog?.id).toBe(value.id)
    act(() => {
      controller.closeTaskDetails(value.id)
    })
    visible = true
    act(() => {
      controller.navigate({ name: 'task', id: 'tsk_gone' })
    })
    await settle()
    expect(controller.state.page).toEqual({ name: 'project', id: 'prj_1' })
    expect(controller.state.taskDialog).toBeNull()
    expect(within(document.querySelector<HTMLElement>('.db-toasts')!).getByText('这个任务不存在')).toBeTruthy()
  })

  it('侧栏「专注」只打开专注页，点「开始专注」才启动独立计时', async () => {
    const value = session({ taskId: null, blockId: null, status: 'running', endedAt: null })
    let started = false
    const bridge = mainBridge()
      .handle('focus.listItems', () => ok([]))
      .handle('focus.overview', () => ok({ today: { count: 0, durationMs: 0 }, total: { count: 0, durationMs: 0 } }))
      .handle('focus.history', () => ok({ items: [], next: null }))
      .handle('sessions.start', () => {
        started = true
        return ok(value)
      })
      .handle('sessions.current', () => ok(started ? { session: value, taskTitle: null, projectName: null } : null))
    const { controller } = await mountMain(bridge, { name: 'inbox' })
    fireEvent.click(within(screen.getByRole('navigation', { name: '导航' })).getByRole('button', { name: '专注' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'focus' })
    expect(bridge.callsTo('ui.context').at(-1)).toEqual({ context: null, page: { name: 'focus' } })
    expect(bridge.callsTo('sessions.start')).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: '开始专注' }))
    await settle()
    expect(bridge.callsTo('sessions.start')).toEqual([{}])
    // 计时控制只出现在一处：专注页上侧栏不渲染会话卡，切走后会话卡带着暂停、结束出现。
    expect(document.querySelector('.db-session')).toBeNull()
    expect(screen.getByRole('button', { name: '暂停' })).toBeTruthy()
    act(() => {
      controller.navigate({ name: 'inbox' })
    })
    await settle()
    const card = screen.getByRole('region', { name: '当前专注：独立专注' })
    expect(within(card).getByRole('button', { name: '暂停' })).toBeTruthy()
    expect(within(card).getByRole('button', { name: '结束' })).toBeTruthy()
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

  it('⌘F 聚焦侧栏搜索框并打开快速查找；去抖后查询，⌘↩ 进搜索页；组字中的回车不提交', async () => {
    const bridge = mainBridge().handle('search.query', () => ok({ hits: [], hasMore: false }))
    const { controller } = await mountMain(bridge)
    fireEvent.keyDown(window, { key: 'f', code: 'KeyF', metaKey: true })
    const box = screen.getByRole('combobox', { name: '搜索' })
    expect(document.activeElement).toBe(box)
    expect(box.getAttribute('aria-expanded')).toBe('true')
    fireEvent.change(box, { target: { value: '评价标准' } })
    expect(bridge.callsTo('search.query')).toEqual([])
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 250)
      })
    })
    await settle()
    expect(bridge.callsTo('search.query').at(-1)).toEqual({ text: '评价标准', includeInbox: true, includeArchived: false, limit: 50, offset: 0 })
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(box, { key: 'Enter', metaKey: true, isComposing: true })
    expect(controller.state.page.name).toBe('week')
    fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
    await settle()
    expect(controller.state.page).toEqual({ name: 'search', query: '评价标准' })
    expect(bridge.callsTo('search.query').at(-1)).toMatchObject({ text: '评价标准', includeInbox: true, includeArchived: false, offset: 0 })
  })

  it('快速查找：回车打开当前项，↓ 移到下一项；项目进项目页，任务开详情（spec/search.md 4.1）', async () => {
    const hits = [
      { kind: 'project' as const, id: 'prj_1', snippet: '访谈整理', at: 1, taskId: null, taskTitle: null, projectId: 'prj_1', projectName: '访谈整理', sourceKind: null },
      { kind: 'task' as const, id: 'tsk_1', snippet: '整理访谈纪要', at: 1, taskId: 'tsk_1', taskTitle: '整理访谈纪要', projectId: 'prj_1', projectName: '访谈整理', sourceKind: null },
    ]
    const value = task({ id: 'tsk_1', title: '整理访谈纪要', projectId: 'prj_1' })
    const bridge = mainBridge()
      .handle('search.query', () => ok({ hits, hasMore: false }))
      .handle('tasks.detail', () => ok(taskDetail(value)))
    const { controller } = await mountMain(bridge)
    const box = screen.getByRole('combobox', { name: '搜索' })
    fireEvent.focus(box)
    fireEvent.change(box, { target: { value: '访谈' } })
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 250)
      })
    })
    await settle()
    const list = screen.getByRole('listbox', { name: '查找结果' })
    expect(within(list).getAllByRole('option').map(option => option.getAttribute('aria-selected'))).toEqual(['true', 'false'])
    expect(box.getAttribute('aria-activedescendant')).toBe(within(list).getAllByRole('option')[0]!.id)
    expect(document.querySelector('.db-search-finder-count')?.textContent).toBe('找到 2 条')
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    fireEvent.keyDown(box, { key: 'Enter' })
    await settle()
    expect(controller.state.page).toEqual({ name: 'week' })
    expect(controller.state.taskDialog?.id).toBe('tsk_1')
    act(() => {
      controller.closeTaskDetails('tsk_1')
    })
    // 关掉详情后字还在，当前项还是刚才那一条；↑ 回到项目再回车。
    fireEvent.focus(box)
    fireEvent.keyDown(box, { key: 'ArrowUp' })
    fireEvent.keyDown(box, { key: 'Enter' })
    await settle()
    expect(controller.state.page).toEqual({ name: 'project', id: 'prj_1' })
    expect(screen.queryByRole('listbox', { name: '查找结果' })).toBeNull()
  })

  it('搜索页上侧栏搜索框得到焦点时交给页面的输入框，不开快速查找', async () => {
    const bridge = mainBridge().handle('search.query', () => ok({ hits: [], hasMore: false }))
    await mountMain(bridge, { name: 'search', query: '评价' })
    const box = screen.getByRole('combobox', { name: '搜索' })
    expect(box.closest('.db-search')?.getAttribute('aria-current')).toBe('page')
    act(() => {
      box.focus()
    })
    expect(document.activeElement).not.toBe(box)
    expect(document.activeElement?.closest('.db-main')).not.toBeNull()
    expect(box.getAttribute('aria-expanded')).toBe('false')
  })

  it('⌘Z 点最新那个带「撤销」的气泡；焦点在输入框里时不拦（spec 4.22）', async () => {
    const { controller } = await mountMain(mainBridge())
    const undo = vi.fn()
    act(() => {
      controller.toast('已完成「整理结果」', 'info', { label: '撤销', run: undo, undo: true })
    })
    const box = screen.getByRole('combobox', { name: '搜索' })
    fireEvent.keyDown(box, { key: 'z', code: 'KeyZ', metaKey: true })
    expect(undo).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', metaKey: true })
    expect(undo).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('已完成「整理结果」')).toBeNull()
  })

  it('返回栈（spec 4.11）：跳出去后页头有「‹ 返回」，⌘⌥← 回到原页面并重开详情；侧栏导航清空栈', async () => {
    const value = task({ id: 'tsk_1', title: '整理结果', projectId: null })
    const bridge = mainBridge().handle('tasks.detail', () => ok(taskDetail(value)))
    const { controller } = await mountMain(bridge, { name: 'inbox' })
    act(() => {
      controller.openTaskDetails(value.id, value.title)
    })
    act(() => {
      controller.jump({ name: 'week', date: '2026-11-19' }, '收件箱')
    })
    await settle()
    expect(controller.state.taskDialog).toBeNull()
    const back = screen.getByRole('button', { name: '返回' })
    expect(document.activeElement).toBe(back)
    fireEvent.keyDown(window, { key: 'ArrowLeft', code: 'ArrowLeft', metaKey: true, altKey: true })
    await settle()
    expect(controller.state.page).toEqual({ name: 'inbox' })
    expect(controller.state.taskDialog?.id).toBe(value.id)
    expect(controller.state.back).toEqual([])
    act(() => {
      controller.closeTaskDetails(value.id)
      controller.jump({ name: 'week' }, '收件箱')
    })
    fireEvent.click(within(screen.getByRole('navigation', { name: '导航' })).getByRole('button', { name: '设置' }))
    expect(controller.state.back).toEqual([])
  })

  it('⌘2 切到月视图后焦点落在网格当前那一格（spec 4.22）', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'week' })
    fireEvent.keyDown(window, { key: '2', code: 'Digit2', metaKey: true })
    await settle()
    expect(controller.state.page.name).toBe('month')
    const focused = document.activeElement as HTMLElement | null
    expect(focused?.closest('.db-month-grid')).not.toBeNull()
    expect(focused?.getAttribute('tabindex')).toBe('0')
  })

  it('第一次启动时显示自启询问卡片，选择后记下', async () => {
    const bridge = mainBridge()
      .handle('prefs.get', () => ok(prefs({ autostartAsked: false })))
      .handle('prefs.update', ({ patch }) => ok({ prefs: prefs({ ...patch }), shortcuts: [], saved: true }))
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
    // 测试里按收起挂载待办栏（helpers 的 mountMain；V0.1.3 起产品默认显示），先从页头打开。
    fireEvent.click(screen.getByRole('button', { name: /待办/ }))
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
    expect(screen.getByRole('dialog', { name: '专注已结束，要记一条吗？' })).toBeTruthy()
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
      .handle('tasks.detail', () => ok(taskDetail(created)))
    const { controller } = await mountMain(bridge)
    // 周视图里 ⌘N 开的是快速新建（spec 5.1），新建任务表单从这里直接打开。
    act(() => {
      controller.openTaskForm({ projectId: null, selectAfterCreate: true })
    })
    const dialog = screen.getByRole('dialog', { name: '新建任务' })
    fireEvent.click(within(dialog).getByRole('button', { name: '新建任务' }))
    await settle()
    expect(within(dialog).getByRole('alert').textContent).toBe('任务标题不能为空')
    fireEvent.change(within(dialog).getByRole('textbox', { name: '标题' }), { target: { value: '整理结果' } })
    // 预计用时和截止日期是选择型按钮 + 浮层，不再是原生输入框。
    fireEvent.click(within(dialog).getByRole('combobox', { name: '预计用时' }))
    const estimate = screen.getByRole('dialog', { name: '预计用时' })
    fireEvent.change(within(estimate).getByRole('textbox', { name: '分钟数' }), { target: { value: '90' } })
    fireEvent.click(within(estimate).getByRole('button', { name: '确定' }))
    fireEvent.click(within(dialog).getByRole('combobox', { name: '截止日期' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: '截止日期' })).getByRole('button', { name: '11 月 13 日' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '新建任务' }))
    await settle()
    expect(bridge.callsTo('tasks.create')).toEqual([{ title: '整理结果', projectId: null, description: '', dueDate: '2026-11-13', estimateMinutes: 90 }])
    // 从周视图新建：建好后直接选中，点时段就能安排。
    expect(controller.state.selectedTodo).toBe('tsk_new')
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-toasts')!).getByRole('button', { name: '打开' }))
    await settle()
    // 任务没有独立页（spec 4.11）：留在周视图，在上面打开任务详情。
    expect(controller.state.page).toEqual({ name: 'week' })
    expect(controller.state.taskDialog?.id).toBe('tsk_new')
  })

  it('带所选时段创建任务：到 24:00 按次日零点保存，重叠要明确确认', async () => {
    const bridge = mainBridge().handle('tasks.create', ({ schedule }) => schedule?.acceptOverlap === true
      ? ok(task({ title: '整理结果' }))
      : fail('daybook/block/overlap'))
    const { controller } = await mountMain(bridge)
    act(() => {
      controller.openTaskForm({ projectId: null, selectAfterCreate: false, schedule: { date: '2026-11-11', startMin: 1425, endMin: 1440 } })
    })
    const dialog = screen.getByRole('dialog', { name: '新建任务' })
    // 时间可以改：日期按钮 + 起止两个时间框，不再是只读文字。
    expect(within(dialog).getByRole<HTMLInputElement>('combobox', { name: /^开始/ }).value).toBe('23:45')
    expect(within(dialog).getByRole<HTMLInputElement>('combobox', { name: /^结束/ }).value).toBe('24:00')
    const title = within(dialog).getByRole<HTMLInputElement>('textbox', { name: '标题' })
    fireEvent.change(title, { target: { value: '整理结果' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '新建任务' }))
    await settle()
    // 预检没查到（blocks.range 没有块）、主进程返回重叠：提交后出提示，按钮换成「仍然新建」，回车不能跳过。
    expect(within(dialog).getByRole('alert').textContent).toContain('已有安排重叠')
    expect(title.value).toBe('整理结果')
    fireEvent.keyDown(title, { key: 'Enter' })
    expect(bridge.callsTo('tasks.create')).toHaveLength(1)
    fireEvent.click(within(dialog).getByRole('button', { name: '仍然新建' }))
    await settle()
    const range = { startAt: at('2026-11-11', '23:45'), endAt: at('2026-11-12', '00:00') }
    expect(bridge.callsTo('tasks.create')).toEqual([false, true].map(acceptOverlap => ({
      title: '整理结果', projectId: null, description: '', dueDate: null, estimateMinutes: null,
      schedule: { ...range, acceptOverlap },
    })))
    expect(bridge.callsTo('blocks.create')).toEqual([])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('收件箱：把一条记录指定到任务，可以再选该任务的会话', async () => {
    const note = entry({ id: 'ent_inbox', body: '会上的想法' })
    const option = targetOption('task', '实现最小对照', '方案验证')
    const bridge = mainBridge()
      .handle('entries.inbox', () => ok([entryView(note)]))
      .handle('capture.targets', () => ok([option]))
      .handle('tasks.detail', () => ok({
        item: taskItem(task()), project: null, blocks: [], blockChanges: [], sessions: [], actualMs: 0, entries: [], conversations: [],
        reviews: [], canMove: true,
      }))
      .handle('entries.reassign', () => ok(note))
    await mountMain(bridge, { name: 'inbox' })
    expect(screen.getByText('会上的想法')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '指定归属' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '指定归属' })
    fireEvent.keyDown(within(dialog).getByRole('combobox'), { key: 'Enter' })
    await settle()
    expect(within(dialog).getByRole('group', { name: '目标：方案验证 / 实现最小对照' })).toBeTruthy()
    // 这个任务还没有会话：写一句说明，没有会话可选。
    expect(within(dialog).getByText('这个任务还没有专注记录，想法会直接挂在任务上。')).toBeTruthy()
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
    duplicateName: false, planned: { count: 0, durationMs: 0 },
  }

  it('项目页：意图、按状态分组的任务、已归档的默认折叠、时间线可按类型筛选', async () => {
    const bridge = mainBridge().handle('projects.get', () => ok(DETAIL))
    await mountMain(bridge, { name: 'project', id: 'prj_1' })
    expect(screen.getByText('完成一个小规模方案验证')).toBeTruthy()
    expect(screen.getByRole('heading', { name: '待办' }).closest('section')?.textContent).toContain('整理结果')
    expect(screen.getByRole('heading', { name: '进行中' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: '已完成' })).toBeTruthy()
    expect(screen.queryByText('旧任务')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /已归档 1/ }))
    expect(screen.getByText('旧任务')).toBeTruthy()
    // 时间线栏默认收起，任务下面的「最近」放前几条；点页头「展开时间线」打开，「最近」让位，再用「显示」菜单筛选。
    expect(within(screen.getByRole('region', { name: '最近' })).getByText('时间线上的记录')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '展开时间线' }))
    expect(screen.queryByRole('region', { name: '最近' })).toBeNull()
    const drawer = within(screen.getByRole('complementary', { name: '时间线' }))
    expect(drawer.getByText('时间线上的记录')).toBeTruthy()
    fireEvent.click(drawer.getByRole('button', { name: '显示：全部' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /专注/ }))
    expect(drawer.queryByText('时间线上的记录')).toBeNull()
    expect(drawer.getByText('这一类还没有内容。')).toBeTruthy()
    expect(drawer.getByRole('button', { name: '显示：专注' })).toBeTruthy()
  })

  describe('时间线栏的默认与记忆（V0.1.5）', () => {
    const TIMELINE_KEY = 'daybook.timelineOpen'
    const originalWidth = window.innerWidth
    const setWidth = (value: number): void => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value })
    }
    const leaveAndReturn = async (controller: { navigate: (page: { name: 'inbox' } | { name: 'project'; id: string }) => void }): Promise<void> => {
      act(() => {
        controller.navigate({ name: 'inbox' })
      })
      act(() => {
        controller.navigate({ name: 'project', id: 'prj_1' })
      })
      await settle()
    }

    // 展开时页头按钮和栏头的关闭钮同名，页头的在前
    const headToggle = (name: '收起时间线' | '展开时间线'): HTMLElement => screen.getAllByRole('button', { name })[0]!

    afterEach(() => {
      setWidth(originalWidth)
    })

    it('紧凑档：进项目页抽屉是关着的，按钮带 aria-expanded，开合不写本地存储，换页再回来又是关的', async () => {
      setWidth(1024)
      const bridge = mainBridge().handle('projects.get', () => ok(DETAIL))
      const { controller } = await mountMain(bridge, { name: 'project', id: 'prj_1' })
      expect(screen.queryByRole('complementary', { name: '时间线' })).toBeNull()
      const toggle = screen.getByRole('button', { name: '展开时间线' })
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      fireEvent.click(toggle)
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      expect(toggle.getAttribute('aria-label')).toBe('收起时间线')
      expect(document.getElementById(toggle.getAttribute('aria-controls') ?? '')?.textContent).toContain('时间线上的记录')
      expect(globalThis.localStorage.getItem(TIMELINE_KEY)).toBeNull()
      await leaveAndReturn(controller)
      expect(screen.queryByRole('complementary', { name: '时间线' })).toBeNull()
      expect(screen.getByRole('button', { name: '展开时间线' }).getAttribute('aria-expanded')).toBe('false')
    })

    it('宽窗口：默认展开，正文不画「最近」；收起后换页再回来仍收起，重启后沿用，再展开又记住展开', async () => {
      setWidth(1280)
      const bridge = mainBridge().handle('projects.get', () => ok(DETAIL))
      const { controller } = await mountMain(bridge, { name: 'project', id: 'prj_1' })
      expect(screen.getByRole('complementary', { name: '时间线' })).toBeTruthy()
      expect(screen.queryByRole('region', { name: '最近' })).toBeNull()
      const toggle = headToggle('收起时间线')
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      fireEvent.click(toggle)
      expect(screen.queryByRole('complementary', { name: '时间线' })).toBeNull()
      expect(globalThis.localStorage.getItem(TIMELINE_KEY)).toBe('0')
      await leaveAndReturn(controller)
      expect(screen.queryByRole('complementary', { name: '时间线' })).toBeNull()
      expect(screen.getByRole('region', { name: '最近' })).toBeTruthy()
      cleanup()
      disposeControllers()
      // 'keep'：沿用上一次挂载留下的存储，等于重启
      await mountMain(mainBridge().handle('projects.get', () => ok(DETAIL)), { name: 'project', id: 'prj_1' }, { todoOpen: 'keep' })
      expect(screen.queryByRole('complementary', { name: '时间线' })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '展开时间线' }))
      expect(globalThis.localStorage.getItem(TIMELINE_KEY)).toBe('1')
    })

    it('宽窗口记住的收起不被紧凑档里的开合改掉', async () => {
      setWidth(1280)
      const bridge = mainBridge().handle('projects.get', () => ok(DETAIL))
      const { controller } = await mountMain(bridge, { name: 'project', id: 'prj_1' })
      fireEvent.click(headToggle('收起时间线'))
      expect(globalThis.localStorage.getItem(TIMELINE_KEY)).toBe('0')
      setWidth(1024)
      await leaveAndReturn(controller)
      fireEvent.click(screen.getByRole('button', { name: '展开时间线' }))
      expect(screen.getByRole('complementary', { name: '时间线' })).toBeTruthy()
      expect(globalThis.localStorage.getItem(TIMELINE_KEY)).toBe('0')
    })

    it('日常块：只在时间线里按「日常」筛选出现，点一下去那一周的周视图并打开块详情', async () => {
      setWidth(1280)
      const routine = block({
        id: 'blk_life', kind: 'routine', projectId: 'prj_1', title: '午饭', startAt: at('2026-11-12', '12:00'), endAt: at('2026-11-12', '13:00'),
      })
      const detail: ProjectDetail = { ...DETAIL, timeline: [{ kind: 'routine', at: routine.startAt, block: routine }, ...DETAIL.timeline] }
      const bridge = mainBridge()
        .handle('projects.get', () => ok(detail))
        .handle('blocks.get', () => ok({ block: calendarBlock(routine, { projectId: 'prj_1', projectName: '方案验证', projectColor: 1 }), changes: [], sessions: [] }))
      const { controller } = await mountMain(bridge, { name: 'project', id: 'prj_1' })
      const drawer = within(screen.getByRole('complementary', { name: '时间线' }))
      const row = drawer.getByRole('button', { name: '日常 · 午饭 · 1 小时' })
      expect(row.closest('[data-tl]')?.textContent).toContain('11-12 12:00–13:00')
      fireEvent.click(drawer.getByRole('button', { name: '显示：全部' }))
      fireEvent.click(screen.getByRole('menuitemradio', { name: /日常/ }))
      expect(drawer.queryByText('时间线上的记录')).toBeNull()
      expect(drawer.getByText('日常 · 午饭 · 1 小时')).toBeTruthy()
      fireEvent.click(drawer.getByRole('button', { name: '日常 · 午饭 · 1 小时' }))
      await settle()
      expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-12' })
      // 用 jump 去的：周视图页头有「‹ 返回」
      expect(controller.state.back).toHaveLength(1)
      expect(controller.state.blockDialog).toEqual({ mode: 'detail', id: 'blk_life' })
      expect(bridge.callsTo('blocks.get')).toEqual([{ id: 'blk_life' }])
    })

    it('日常块在「最近」里：正文是标题，来源列是「日常 · 时长」', async () => {
      setWidth(1280)
      // 测试里的「现在」是 11-11 10:00，日常块要在它之前才进「最近」
      const routine = block({
        id: 'blk_life', kind: 'routine', projectId: 'prj_1', title: '午饭', startAt: at('2026-11-10', '12:00'), endAt: at('2026-11-10', '13:00'),
      })
      const detail: ProjectDetail = { ...DETAIL, timeline: [{ kind: 'routine', at: routine.startAt, block: routine }] }
      const { controller } = await mountMain(mainBridge().handle('projects.get', () => ok(detail)), { name: 'project', id: 'prj_1' })
      fireEvent.click(headToggle('收起时间线'))
      const recent = within(screen.getByRole('region', { name: '最近' }))
      expect(recent.getByText('午饭')).toBeTruthy()
      expect(recent.getByText('日常 · 1 小时')).toBeTruthy()
      expect(controller.state.sideCollapsed).toBe(true)
    })

    it('「最近」不列还没到的日常块，时间线栏里仍然全列', async () => {
      setWidth(1280)
      const future = block({
        id: 'blk_future', kind: 'routine', projectId: 'prj_1', title: '下周健身', startAt: at('2026-11-18', '18:00'), endAt: at('2026-11-18', '19:00'),
      })
      const detail: ProjectDetail = { ...DETAIL, timeline: [{ kind: 'routine', at: future.startAt, block: future }, ...DETAIL.timeline] }
      await mountMain(mainBridge().handle('projects.get', () => ok(detail)), { name: 'project', id: 'prj_1' })
      expect(within(screen.getByRole('complementary', { name: '时间线' })).getByText('日常 · 下周健身 · 1 小时')).toBeTruthy()
      fireEvent.click(headToggle('收起时间线'))
      const recent = within(screen.getByRole('region', { name: '最近' }))
      expect(recent.getByText('时间线上的记录')).toBeTruthy()
      expect(recent.queryByText('下周健身')).toBeNull()
    })

    it('运行中跨过断点：宽窗口展开的时间线变窄后收起（正文不 inert），紧凑档进来再拉宽按记下的选择展开', async () => {
      setWidth(1280)
      const { controller } = await mountMain(mainBridge().handle('projects.get', () => ok(DETAIL)), { name: 'project', id: 'prj_1' })
      expect(screen.getByRole('complementary', { name: '时间线' })).toBeTruthy()
      setWidth(1000)
      act(() => {
        fireEvent(window, new Event('resize'))
      })
      await settle()
      expect(screen.queryByRole('complementary', { name: '时间线' })).toBeNull()
      expect(document.querySelector('[inert]')).toBeNull()
      // 变窄不写存储，选择还是展开
      expect(globalThis.localStorage.getItem(TIMELINE_KEY)).toBeNull()
      setWidth(1280)
      act(() => {
        fireEvent(window, new Event('resize'))
      })
      await settle()
      expect(screen.getByRole('complementary', { name: '时间线' })).toBeTruthy()
      // 宽窗口记下的是收起时，拉宽后仍然收起
      fireEvent.click(headToggle('收起时间线'))
      expect(globalThis.localStorage.getItem(TIMELINE_KEY)).toBe('0')
      setWidth(1000)
      act(() => {
        fireEvent(window, new Event('resize'))
      })
      await settle()
      setWidth(1280)
      act(() => {
        fireEvent(window, new Event('resize'))
      })
      await settle()
      expect(screen.queryByRole('complementary', { name: '时间线' })).toBeNull()
      expect(controller.state.sideCollapsed).toBe(true)
    })

    it('紧凑档进来（收起）再拉宽：时间线按偏好展开', async () => {
      setWidth(1024)
      await mountMain(mainBridge().handle('projects.get', () => ok(DETAIL)), { name: 'project', id: 'prj_1' })
      expect(screen.queryByRole('complementary', { name: '时间线' })).toBeNull()
      setWidth(1280)
      act(() => {
        fireEvent(window, new Event('resize'))
      })
      await settle()
      expect(screen.getByRole('complementary', { name: '时间线' })).toBeTruthy()
    })

    it('紧凑档开着抽屉，跳到别处再「‹ 返回」：抽屉仍然开着', async () => {
      setWidth(1024)
      const { controller } = await mountMain(mainBridge().handle('projects.get', () => ok(DETAIL)), { name: 'project', id: 'prj_1' })
      fireEvent.click(screen.getByRole('button', { name: '展开时间线' }))
      expect(screen.getByRole('complementary', { name: '时间线' })).toBeTruthy()
      act(() => {
        controller.jump({ name: 'inbox' }, '方案验证')
      })
      await settle()
      expect(controller.state.sideCollapsed).toBe(true)
      act(() => {
        controller.goBack()
      })
      await settle()
      expect(controller.state.page).toEqual({ name: 'project', id: 'prj_1' })
      expect(controller.state.sideCollapsed).toBe(false)
      expect(screen.getByRole('complementary', { name: '时间线' })).toBeTruthy()
    })

    it('本地存储读写抛错：宽窗口时间线照样默认展开，开合不报错', async () => {
      setWidth(1280)
      const bridge = mainBridge().handle('projects.get', () => ok(DETAIL))
      const { controller } = await mountMain(bridge)
      const boom = (): never => {
        throw new Error('storage denied')
      }
      const get = vi.spyOn(globalThis.localStorage, 'getItem').mockImplementation(boom)
      const set = vi.spyOn(globalThis.localStorage, 'setItem').mockImplementation(boom)
      try {
        act(() => {
          controller.navigate({ name: 'project', id: 'prj_1' })
        })
        await settle()
        expect(screen.getByRole('complementary', { name: '时间线' })).toBeTruthy()
        expect(() => {
          fireEvent.click(headToggle('收起时间线'))
        }).not.toThrow()
        expect(screen.queryByRole('complementary', { name: '时间线' })).toBeNull()
        expect(set).toHaveBeenCalled()
      } finally {
        get.mockRestore()
        set.mockRestore()
      }
    })

    it('块详情先开、块后画出来：浮层按 [data-block] 的位置重新摆', async () => {
      setWidth(1280)
      const routine = block({
        id: 'blk_life', kind: 'routine', projectId: 'prj_1', title: '午饭', startAt: at('2026-11-12', '12:00'), endAt: at('2026-11-12', '13:00'),
      })
      const bridge = mainBridge()
        .handle('blocks.get', () => ok({ block: calendarBlock(routine, { projectId: 'prj_1', projectName: '方案验证', projectColor: 1 }), changes: [], sessions: [] }))
      const { controller } = await mountMain(bridge, { name: 'inbox' })
      act(() => {
        controller.openBlockDetail('blk_life')
      })
      await settle()
      const popover = document.querySelector<HTMLElement>('.db-popover')!
      expect(popover).toBeTruthy()
      // 没有块时落在窗口上部中间的兜底位置（块详情向锚点右侧浮出：left = 锚点右边 + 6）
      expect(popover.style.left).toBe('646px')
      const anchor = document.createElement('div')
      anchor.dataset.block = 'blk_life'
      anchor.getBoundingClientRect = () => ({
        left: 300, right: 500, top: 100, bottom: 140, width: 200, height: 40, x: 300, y: 100, toJSON: () => ({}),
      })
      await act(async () => {
        document.body.appendChild(anchor)
        await settle()
      })
      try {
        expect(popover.style.left).toBe('506px')
        expect(popover.style.top).toBe('96px')
      } finally {
        anchor.remove()
      }
    })
  })

  it('归档含未完成任务的项目：经更多菜单触发，先提示数量，归档后说明隐藏了几个任务', async () => {
    const bridge = mainBridge()
      .handle('projects.get', () => ok(DETAIL))
      .handle('projects.archive', () => ok({ project: { ...PROJECT, archivedAt: 2 }, hiddenTaskCount: 2 }))
    await mountMain(bridge, { name: 'project', id: 'prj_1' })
    fireEvent.click(screen.getByRole('button', { name: '项目更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档项目' }))
    await settle()
    const dialog = screen.getByRole('alertdialog', { name: '归档「方案验证」？' })
    expect(dialog.textContent).toContain('2 个未完成的任务不再出现在今天、接下来 7 天和待办里')
    fireEvent.click(within(dialog).getByRole('button', { name: '归档项目' }))
    await settle()
    expect(bridge.callsTo('projects.archive')).toEqual([{ id: 'prj_1' }])
    expect(screen.getByText('已归档「方案验证」，2 个任务随之隐藏')).toBeTruthy()
  })

  it('新建项目：只要名称；同名时提示', async () => {
    const created = project({ id: 'prj_new', name: '方案验证' })
    const bridge = mainBridge()
      .handle('projects.create', () => ok({ project: created, duplicateName: true }))
      .handle('projects.get', () => ok({ ...DETAIL, project: created, duplicateName: true }))
    const { controller } = await mountMain(bridge, { name: 'projects' })
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-pagehead')!).getByRole('button', { name: '新建项目' }))
    const dialog = screen.getByRole('dialog', { name: '新建项目' })
    fireEvent.change(within(dialog).getByRole('textbox', { name: '名称' }), { target: { value: '方案验证' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '新建项目' }))
    await settle()
    expect(bridge.callsTo('projects.create')).toEqual([{ name: '方案验证', intent: '' }])
    expect(controller.state.page).toEqual({ name: 'project', id: 'prj_new' })
    expect(screen.getAllByText('已新建「方案验证」，和已有的项目同名').length).toBeGreaterThan(0)
  })

  it('项目页支持点击标题就地改名、点击意图条就地编辑，以及任务行直接勾选完成', async () => {
    const todo = task({ id: 'tsk_todo', title: '整理结果', status: 'todo' })
    let currentProject = PROJECT
    const bridge = mainBridge()
      .handle('projects.get', () => ok({ ...DETAIL, project: currentProject, tasks: [taskItem(todo)] }))
      .handle('projects.update', ({ name, intent }) => {
        currentProject = {
          ...currentProject,
          ...(name === undefined ? {} : { name }),
          ...(intent === undefined ? {} : { intent }),
        }
        return ok(currentProject)
      })
      .handle('tasks.setStatus', ({ status }) => ok({ ...todo, status }))
    await mountMain(bridge, { name: 'project', id: 'prj_1' })

    // 点击标题就地改名
    fireEvent.click(within(screen.getByRole('heading', { name: '方案验证' })).getByRole('button'))
    const nameInput = screen.getByRole('textbox', { name: '名称' })
    fireEvent.change(nameInput, { target: { value: '  核心方案验证  ' } })
    fireEvent.keyDown(nameInput, { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('projects.update')).toEqual([{ id: 'prj_1', name: '核心方案验证' }])

    // 点击单行引言意图条就地编辑
    fireEvent.click(screen.getByRole('button', { name: /意图：完成一个小规模方案验证/ }))
    fireEvent.change(screen.getByRole('textbox', { name: /目的/ }), { target: { value: '跑通端到端评估' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('projects.update').at(-1)).toEqual({ id: 'prj_1', intent: '跑通端到端评估' })

    // 任务行圆形勾选框直接勾选完成
    fireEvent.click(screen.getByRole('checkbox', { name: /完成任务「整理结果」/ }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus')).toEqual([{ id: 'tsk_todo', status: 'done' }])
  })
})

describe('项目页的时间线一直开着时（C28）', () => {
  const HOUR = 3_600_000
  const START = at('2026-11-11', '10:05')
  const ENDED = session({
    id: 'wss_ended', taskId: 'tsk_a', startedAt: at('2026-11-11', '08:00'), endedAt: at('2026-11-11', '09:00'),
    lastActivityAt: at('2026-11-11', '09:00'), intervals: [{ startAt: at('2026-11-11', '08:00'), endAt: at('2026-11-11', '09:00') }],
  })
  const RUNNING = session({
    id: 'wss_run', taskId: 'tsk_a', status: 'running', startedAt: START, endedAt: null, lastActivityAt: START, pauseCount: 0,
    intervals: [{ startAt: START, endAt: null }],
  })

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  })

  afterEach(() => {
    cleanup()
    disposeControllers()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  function timelineBridge(read: () => WorkSession[]): FakeBridge {
    const item = (value: WorkSession): TimelineItem => ({ kind: 'session', at: value.startedAt, session: value, taskTitle: '写方案' })
    const detail = (): ProjectDetail => ({
      project: project({ id: 'prj_1', name: '方案验证' }), tasks: [], timeline: read().map(item), duplicateName: false, planned: { count: 0, durationMs: 0 },
    })
    return mainBridge().handle('projects.get', () => ok(detail()))
  }

  async function tick(): Promise<void> {
    await act(async () => {
      vi.advanceTimersByTime(31_000)
    })
    await settle()
  }

  function rows(): Array<string | null> {
    return [...document.querySelectorAll('.db-tl-session-link')].map(element => element.textContent)
  }

  it('挂载后才开始的会话时长要走；暂停后不走，恢复后接着走；结束的那一行不变', async () => {
    const clock = { now: at('2026-11-11', '10:00') }
    let sessions: WorkSession[] = [ENDED]
    const bridge = timelineBridge(() => sessions)
    await mountMain(bridge, { name: 'project', id: 'prj_1' }, { now: () => clock.now })
    fireEvent.click(screen.getByRole('button', { name: '展开时间线' }))
    expect(rows()).toEqual(['专注 · 写方案 · 1 小时'])

    clock.now = START
    sessions = [RUNNING, ENDED]
    act(() => {
      bridge.emit('data.changed', { kinds: ['sessions'] })
    })
    await settle()
    expect(rows()).toEqual(['专注 · 写方案 · 0 分', '专注 · 写方案 · 1 小时'])

    clock.now = START + 3 * HOUR
    await tick()
    expect(rows()).toEqual(['专注 · 写方案 · 3 小时', '专注 · 写方案 · 1 小时'])

    const pausedAt = clock.now
    sessions = [{ ...RUNNING, status: 'paused', pauseCount: 1, intervals: [{ startAt: START, endAt: pausedAt }] }, ENDED]
    act(() => {
      bridge.emit('data.changed', { kinds: ['sessions'] })
    })
    await settle()
    clock.now = pausedAt + 2 * HOUR
    await tick()
    expect(rows()).toEqual(['专注 · 写方案 · 3 小时', '专注 · 写方案 · 1 小时'])

    const resumedAt = clock.now
    sessions = [{ ...RUNNING, pauseCount: 1, intervals: [{ startAt: START, endAt: pausedAt }, { startAt: resumedAt, endAt: null }] }, ENDED]
    act(() => {
      bridge.emit('data.changed', { kinds: ['sessions'] })
    })
    await settle()
    clock.now = resumedAt + HOUR / 2
    await tick()
    expect(rows()).toEqual(['专注 · 写方案 · 3 小时 30 分', '专注 · 写方案 · 1 小时'])
  })

  it('只有运行中的会话开 30 秒的计时器：结束、暂停、待核对的不开，整条时间线不跟着重渲染', async () => {
    const spy = vi.spyOn(globalThis, 'setInterval')
    const thirtySeconds = (): number => spy.mock.calls.filter(call => call[1] === 30_000).length
    const paused = { ...RUNNING, id: 'wss_paused', status: 'paused' as const, intervals: [{ startAt: START, endAt: START + HOUR }] }
    const pending = { ...RUNNING, id: 'wss_pending', reconcilePending: true }
    let sessions: WorkSession[] = [ENDED, paused, pending]
    const bridge = timelineBridge(() => sessions)
    await mountMain(bridge, { name: 'project', id: 'prj_1' }, { now: () => START })
    fireEvent.click(screen.getByRole('button', { name: '展开时间线' }))
    expect(rows()).toHaveLength(3)
    expect(thirtySeconds()).toBe(0)

    sessions = [ENDED, paused, pending, RUNNING]
    act(() => {
      bridge.emit('data.changed', { kinds: ['sessions'] })
    })
    await settle()
    expect(rows()).toHaveLength(4)
    expect(thirtySeconds()).toBe(1)
  })

  it('睡眠或后台节流后呼出窗口：获得焦点、重新显示时马上刷新，不等下一次计时器回调', async () => {
    const clock = { now: START }
    await mountMain(timelineBridge(() => [RUNNING]), { name: 'project', id: 'prj_1' }, { now: () => clock.now })
    fireEvent.click(screen.getByRole('button', { name: '展开时间线' }))
    expect(rows()).toEqual(['专注 · 写方案 · 0 分'])

    clock.now = START + 5 * HOUR
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(rows()).toEqual(['专注 · 写方案 · 5 小时'])

    clock.now = START + 6 * HOUR
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(rows()).toEqual(['专注 · 写方案 · 6 小时'])
  })
})

describe('页面渲染出错时（C26）', () => {
  /** 读到这份数据的复盘页在渲染时抛 TypeError。 */
  const brokenDetail = { ...reviewDetail(), version: null } as unknown as ReviewDetail

  /** React 18 的开发版会把渲染异常再以 window 的 error 事件抛一次：接住它，别当成没人处理的异常；控制台也不刷屏。 */
  function quietRenderErrors(): { logged: () => unknown[][]; restore: () => void } {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const swallow = (event: ErrorEvent): void => {
      event.preventDefault()
    }
    window.addEventListener('error', swallow)
    return {
      logged: () => spy.mock.calls.filter(call => call[0] === '[daybook] page render failed'),
      restore: () => {
        window.removeEventListener('error', swallow)
        spy.mockRestore()
      },
    }
  }

  it('保留导航并写明说明；切到别的页面正常显示，切回来恢复；只记异常类型，不记内容', async () => {
    const errors = quietRenderErrors()
    try {
      let detail = brokenDetail
      const bridge = mainBridge()
        .handle('reviews.get', () => ok(detail))
        .handle('reviews.list', () => ok([]))
        .handle('gen.jobs', () => ok([]))
      const { controller } = await mountMain(bridge, { name: 'review', id: REVIEW_ID })
      expect(screen.getByTestId('page-failed').textContent).toContain('这一页显示不了')
      const nav = screen.getByRole('navigation', { name: '导航' })

      // 导航还能用：换到别的页面，说明消失，那一页正常显示。
      fireEvent.click(within(nav).getByRole('button', { name: '复盘' }))
      await settle()
      expect(controller.state.page).toEqual({ name: 'reviews' })
      expect(screen.queryByTestId('page-failed')).toBeNull()
      expect(screen.getAllByRole('button', { name: '新建复盘' })[0]).toBeTruthy()

      // 切回坏的那一页还是说明，再切走也不会卡住。
      act(() => {
        controller.navigate({ name: 'review', id: REVIEW_ID })
      })
      await settle()
      expect(screen.getByTestId('page-failed')).toBeTruthy()

      // 数据好了，切回来就是这一页。
      detail = reviewDetail()
      fireEvent.click(within(nav).getByRole('button', { name: '复盘' }))
      await settle()
      act(() => {
        controller.navigate({ name: 'review', id: REVIEW_ID })
      })
      await settle()
      expect(screen.queryByTestId('page-failed')).toBeNull()
      expect(screen.getByRole('heading', { name: /方案验证/ })).toBeTruthy()

      expect(errors.logged().length).toBeGreaterThan(0)
      for (const call of errors.logged()) expect(call).toEqual(['[daybook] page render failed', 'TypeError'])
    } finally {
      errors.restore()
    }
  })

  it('「重试」重新渲染这一页：又失败时焦点留在新的「重试」上，成功后焦点交给页面标题', async () => {
    const errors = quietRenderErrors()
    try {
      let detail = brokenDetail
      const bridge = mainBridge()
        .handle('reviews.get', () => ok(detail))
        .handle('gen.jobs', () => ok([]))
      await mountMain(bridge, { name: 'review', id: REVIEW_ID })
      fireEvent.click(within(screen.getByTestId('page-failed')).getByRole('button', { name: '重试' }))
      await settle()
      expect(screen.getByTestId('page-failed')).toBeTruthy()
      expect(document.activeElement).toBe(within(screen.getByTestId('page-failed')).getByRole('button', { name: '重试' }))

      detail = reviewDetail()
      fireEvent.click(within(screen.getByTestId('page-failed')).getByRole('button', { name: '重试' }))
      await settle()
      expect(screen.queryByTestId('page-failed')).toBeNull()
      expect(document.activeElement?.tagName).toBe('H1')
    } finally {
      errors.restore()
    }
  })

  it('再点一次导航里的同一项会重试；数据变了也会重试，这一页就恢复，顶栏和导航一直在', async () => {
    const errors = quietRenderErrors()
    try {
      let detail = brokenDetail
      const bridge = mainBridge()
        .handle('reviews.get', () => ok(detail))
        .handle('gen.jobs', () => ok([]))
      const { controller } = await mountMain(bridge, { name: 'review', id: REVIEW_ID })
      expect(screen.getByTestId('page-failed')).toBeTruthy()

      // 数据变了、但还是坏的：再试一次，还是说明，不会循环。
      const before = bridge.callsTo('reviews.get').length
      act(() => {
        bridge.emit('data.changed', { kinds: ['entries'] })
      })
      await settle()
      expect(screen.getByTestId('page-failed')).toBeTruthy()
      expect(bridge.callsTo('reviews.get').length).toBe(before + 1)

      // 同一页再导航一次（菜单栏、快捷键也走这里）。
      act(() => {
        controller.navigate({ name: 'review', id: REVIEW_ID })
      })
      await settle()
      expect(screen.getByTestId('page-failed')).toBeTruthy()

      // 路径 A 的写入把数据改好了：这一页自己恢复，不用切页。
      detail = reviewDetail()
      act(() => {
        bridge.emit('data.changed', { kinds: ['reviews'] })
      })
      await settle()
      expect(screen.queryByTestId('page-failed')).toBeNull()
      expect(screen.getByRole('heading', { name: /方案验证/ })).toBeTruthy()
      expect(screen.getByRole('navigation', { name: '导航' })).toBeTruthy()
    } finally {
      errors.restore()
    }
  })
})

describe('复盘列表、规划页的列表', () => {
  it('复盘列表读不到时说明原因；「新建复盘」照样在（dsh 没有运行时标为不可用并说明）', async () => {
    await mountMain(mainBridge(), { name: 'reviews' })
    expect(screen.getByRole('alert').textContent).toBe('加载失败：要找的内容不存在，可能已被删除（no handler for reviews.list）重试')
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy()
    const button = screen.getByRole('button', { name: '新建复盘' })
    expect(button.getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByText('dsh 没有运行')).toBeTruthy()
  })

  it('规划页列出已有的规划，点开进入那份规划', async () => {
    const bridge = mainBridge().handle('plans.list', () => ok([{ id: 'pln_1', horizon: 'day' as const, startDate: '2026-11-12', versionCount: 1, updatedAt: 1 }]))
    const { controller } = await mountMain(bridge, { name: 'plan' })
    // 「已有的规划」在页头的分段里（V0.1.2）。
    fireEvent.click(screen.getByRole('tab', { name: /^已有的规划/ }))
    fireEvent.click(screen.getByRole('button', { name: /一天 · 11-12/ }))
    expect(controller.state.page).toEqual({ name: 'plan', id: 'pln_1' })
  })

  it('读得到时列出来', async () => {
    const bridge = mainBridge().handle('reviews.list', () => ok([{
      id: 'rev_1', scopeLabel: '方案验证 · 11-03 至 11-09', projectId: null, projectIds: [], status: 'draft', versionCount: 2, generatedAt: 1, updatedAt: 1,
    }]))
    await mountMain(bridge, { name: 'reviews' })
    expect(screen.getByText('方案验证 · 11-03 至 11-09')).toBeTruthy()
    expect(screen.getByText('草稿')).toBeTruthy()
  })
})
