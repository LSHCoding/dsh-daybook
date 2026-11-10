// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { ReconcileInfo, TaskDetail } from '../../../src/shared/types.ts'
import type { SessionDetail } from '../../../src/shared/app-api.ts'
import {
  at, block, calendarBlock, currentSession, disposeControllers, entry, entryView, fail, installDomStubs, mainBridge, mountMain, NOW, ok,
  project, session, settle, task, taskDetail, taskItem, trapUnhandled, type FakeBridge,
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

const TASK = task({ id: 'tsk_main', title: '实现最小对照', status: 'doing', dueDate: '2026-11-13', estimateMinutes: 240, projectId: 'prj_main' })
const PROJECT = project({ id: 'prj_main', name: '方案验证' })
const SESSION = session({ id: 'wss_1', taskId: TASK.id, pauseCount: 1 })

function detail(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return taskDetail(TASK, {
    item: taskItem(TASK, { projectName: PROJECT.name, plannedCount: 2, actualCount: 1, daysUntilDue: 2 }),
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

function taskBridge(value: TaskDetail = detail()): FakeBridge {
  return mainBridge()
    .handle('tasks.detail', () => ok(value))
    .handle('projects.list', () => ok([PROJECT]))
}

describe('任务详情（T-03、5.5）', () => {
  it('计划与实际并排但分开：块只在计划一侧，会话只在实际一侧，带「计划 N 次 / 实际 M 次」', async () => {
    await mountMain(taskBridge(), { name: 'task', id: TASK.id })
    expect(screen.getByRole('heading', { name: '实现最小对照' })).toBeTruthy()
    expect(screen.getAllByText('计划 2 次 / 实际 1 次').length).toBeGreaterThan(0)
    const planned = screen.getByTestId('planned')
    const actual = screen.getByTestId('actual')
    expect(within(planned).getByRole('heading').textContent).toBe('计划（2 次）')
    expect(within(actual).getByRole('heading').textContent).toBe('实际（1 次，累计 1 小时 48 分）')
    expect(within(planned).getByText('11-11 09:00–12:00')).toBeTruthy()
    expect(within(planned).getByText(/来源：已确认的 AI 建议/)).toBeTruthy()
    expect(within(planned).queryByText(/10:53/)).toBeNull()
    expect(within(actual).getByText('11-11 09:05–10:53')).toBeTruthy()
    expect(within(actual).getByText(/暂停 1 次/)).toBeTruthy()
    expect(within(actual).queryByText(/12:00/)).toBeNull()
    expect(screen.getByText('截止 11-13 · 还剩 2 天')).toBeTruthy()
    expect(screen.getByText('240 分钟')).toBeTruthy()
  })

  it('有未结束会话时完成任务：让用户选「结束会话后完成」或「保持会话并完成」（T-02、D40）', async () => {
    const bridge = taskBridge().handle('tasks.setStatus', (params) => {
      return params.openSession === undefined ? fail('daybook/task/session-open') : ok({ ...TASK, status: 'done' })
    })
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '这个任务还有未结束的会话' })
    expect(within(dialog).getAllByRole('button').map(button => button.textContent)).toEqual(['取消', '保持会话并完成', '结束会话后完成'])
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '结束会话后完成' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '结束会话后完成' }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus')).toEqual([
      { id: TASK.id, status: 'done' },
      { id: TASK.id, status: 'done', openSession: 'end' },
    ])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('选「保持会话并完成」时会话照常计时；取消则什么都不改', async () => {
    const bridge = taskBridge().handle('tasks.setStatus', params => (params.openSession === undefined ? fail('daybook/task/session-open') : ok(TASK)))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(within(screen.getByRole('group', { name: '状态' })).getByRole('button', { name: '已完成' }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '保持会话并完成' }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus').at(-1)).toEqual({ id: TASK.id, status: 'done', openSession: 'keep' })
  })

  it('有会话或记录的任务不能改项目，说明原因（T-06）；没有历史的可以改', async () => {
    await mountMain(taskBridge(), { name: 'task', id: TASK.id })
    const select = screen.getByRole('combobox', { name: '项目' }) as HTMLSelectElement
    expect(select.disabled).toBe(true)
    expect(screen.getByText(/不能改项目/)).toBeTruthy()
    cleanup()
    disposeControllers()
    const free = taskBridge(detail({ canMove: true, sessions: [] })).handle('tasks.move', () => ok({ ...TASK, projectId: null }))
    await mountMain(free, { name: 'task', id: TASK.id })
    const movable = screen.getByRole('combobox', { name: '项目' }) as HTMLSelectElement
    expect(movable.disabled).toBe(false)
    const moveButton = screen.getByRole<HTMLButtonElement>('button', { name: '移动' })
    expect(moveButton.disabled).toBe(true)
    // 选项改了还不写：Windows、Linux 上用方向键浏览选项就会触发 change，要按「移动」才移（审查意见）。
    fireEvent.change(movable, { target: { value: '' } })
    await settle()
    expect(free.callsTo('tasks.move')).toEqual([])
    expect(moveButton.disabled).toBe(false)
    fireEvent.click(moveButton)
    await settle()
    expect(free.callsTo('tasks.move')).toEqual([{ id: TASK.id, projectId: null }])
  })

  it('状态是一组按钮：当前状态用 aria-pressed 标出，只有点击才写入；归档的任务不能改', async () => {
    const bridge = taskBridge().handle('tasks.setStatus', () => ok({ ...TASK, status: 'todo' }))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    const group = screen.getByRole('group', { name: '状态' })
    expect(within(group).getAllByRole('button').map(button => `${button.textContent}:${button.getAttribute('aria-pressed')}`)).toEqual([
      '待办:false', '进行中:true', '已完成:false',
    ])
    // 点当前状态不写；方向键在按钮上不改任何东西。
    fireEvent.click(within(group).getByRole('button', { name: '进行中' }))
    fireEvent.keyDown(within(group).getByRole('button', { name: '进行中' }), { key: 'ArrowDown' })
    await settle()
    expect(bridge.callsTo('tasks.setStatus')).toEqual([])
    fireEvent.click(within(group).getByRole('button', { name: '待办' }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus')).toEqual([{ id: TASK.id, status: 'todo' }])
    cleanup()
    disposeControllers()
    const archived = { ...TASK, archivedAt: NOW }
    await mountMain(taskBridge(detail({ item: taskItem(archived) })), { name: 'task', id: TASK.id })
    for (const button of within(screen.getByRole('group', { name: '状态' })).getAllByRole<HTMLButtonElement>('button')) expect(button.disabled).toBe(true)
  })

  it('会话待核对时完成任务：不提供「结束会话后完成」，改为「去核对」或「保持会话并完成」（9.7）', async () => {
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
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    await settle()
    let dialog = screen.getByRole('dialog', { name: '这个任务还有未结束的会话' })
    expect(dialog.textContent).toContain('还没有核对')
    expect(within(dialog).getAllByRole('button').map(button => button.textContent)).toEqual(['取消', '保持会话并完成', '去核对'])
    fireEvent.click(within(dialog).getByRole('button', { name: '去核对' }))
    await settle()
    expect(screen.getByRole('dialog', { name: '核对未结束的会话' })).toBeTruthy()
    expect(bridge.callsTo('tasks.setStatus')).toEqual([{ id: TASK.id, status: 'done' }])
    fireEvent.click(screen.getByRole('button', { name: '稍后核对' }))
    await settle()
    // 保持会话并完成：不碰会话，照常完成。
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    await settle()
    dialog = screen.getByRole('dialog', { name: '这个任务还有未结束的会话' })
    fireEvent.click(within(dialog).getByRole('button', { name: '保持会话并完成' }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus').at(-1)).toEqual({ id: TASK.id, status: 'done', openSession: 'keep' })
  })

  it('带着选择再请求还是失败：只说明原因（待核对时带「去核对」），不再弹同一个选择框', async () => {
    const bridge = taskBridge().handle('tasks.setStatus', params => (params.openSession === undefined
      ? fail('daybook/task/session-open')
      : fail('daybook/session/reconcile-pending')))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    await settle()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '结束会话后完成' }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus')).toHaveLength(2)
    expect(screen.queryByRole('dialog')).toBeNull()
    const toast = screen.getByRole('alert')
    expect(toast.textContent).toContain('这个会话需要先核对')
    expect(within(toast).getByRole('button', { name: '去核对' })).toBeTruthy()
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
    const items = [...document.querySelectorAll<HTMLElement>('.db-entry')]
    expect(items.map(item => item.dataset.source)).toEqual(['user', 'ai_conversation', 'review_insight'])
    expect(items[0]?.className).toBe('db-entry')
    expect(items[1]?.className).toContain('db-entry-ai')
    expect(within(items[1]!).getByText('用户确认的 AI 内容')).toBeTruthy()
    expect(within(items[2]!).getByText('来源已删除')).toBeTruthy()
    expect(within(items[2]!).queryByRole('button', { name: '来自复盘' })).toBeNull()
    fireEvent.click(within(items[1]!).getByRole('button', { name: '来自对话' }))
    expect(controller.state.page).toEqual({ name: 'conversation', id: 'cnv_1' })
  })

  it('删除记录前先查引用：写明有几段对话记录、几份复盘引用它，它们不会被改写（T-05）', async () => {
    const value = detail({ entries: [entryView(entry({ id: 'ent_1', taskId: TASK.id, body: '要删的记录' }))] })
    const bridge = taskBridge(value)
      .handle('entries.references', () => ok({ conversations: 2, reviews: 1 }))
      .handle('entries.remove', () => ok({ referencedBy: { conversations: 2, reviews: 1 } }))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-entry')!).getByRole('button', { name: '删除' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '删除这条记录？' })
    expect(dialog.textContent).toContain('有 2 段对话记录、1 份复盘引用了这条记录')
    expect(dialog.textContent).toContain('不会被改写')
    expect(dialog.textContent).toContain('来源已删除')
    expect(bridge.callsTo('entries.references')).toEqual([{ id: 'ent_1' }])
    // 确认之前什么都不删；焦点默认在「取消」上。
    expect(bridge.callsTo('entries.remove')).toEqual([])
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
    await settle()
    expect(bridge.callsTo('entries.remove')).toEqual([{ id: 'ent_1' }])
    expect(screen.getByText(/2 段对话、1 份复盘里的引用/)).toBeTruthy()
  })

  it('没有引用时说明没有；查不到引用数时退回不带数量的说明，删除照样可以进行', async () => {
    const value = detail({ entries: [entryView(entry({ id: 'ent_1', taskId: TASK.id, body: '要删的记录' }))] })
    const bridge = taskBridge(value).handle('entries.references', () => ok({ conversations: 0, reviews: 0 }))
    await mountMain(bridge, { name: 'task', id: TASK.id })
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-entry')!).getByRole('button', { name: '删除' }))
    await settle()
    expect(screen.getByRole('dialog', { name: '删除这条记录？' }).textContent).toContain('目前没有对话记录或复盘引用这条记录')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await settle()
    cleanup()
    disposeControllers()

    const broken = taskBridge(value)
      .handle('entries.references', () => fail('daybook/db/unavailable'))
      .handle('entries.remove', () => ok({ referencedBy: { conversations: 0, reviews: 0 } }))
    await mountMain(broken, { name: 'task', id: TASK.id })
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-entry')!).getByRole('button', { name: '删除' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '删除这条记录？' })
    expect(dialog.textContent).toContain('引用它的对话或复盘不会自动改写')
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
    await settle()
    expect(broken.callsTo('entries.remove')).toEqual([{ id: 'ent_1' }])
    expect(screen.getByText('已删除记录')).toBeTruthy()
  })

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
    const actual = screen.getByTestId('actual')
    // 8:00 开始、8:30 最后活动、现在 10:00：显示 30 分，不是 2 小时。
    expect(within(actual).getByRole('heading').textContent).toBe('实际（1 次，累计 30 分）')
    expect(within(actual).getByText('待核对')).toBeTruthy()
  })

  it('展开会话详情：区间、会话里的记录、记一条、删除会话', async () => {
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
    fireEvent.click(screen.getByRole('button', { name: /11-11 09:05–10:53/ }))
    await settle()
    expect(screen.getByText('运行区间')).toBeTruthy()
    expect(screen.getByText('会话里的一条')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '记一条' }))
    expect(controller.state.composer?.target).toEqual({ kind: 'session', id: SESSION.id })
    controller.closeComposer()
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '删除会话' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '删除这个会话？' })
    expect(dialog.textContent).toContain('改为直接关联任务')
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
    await settle()
    expect(bridge.callsTo('sessions.remove')).toEqual([{ id: SESSION.id }])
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
    // 09:59 开始、现在 10:00：顶栏的累计时长是 1 分钟。
    expect(document.querySelector('.db-session-clock')?.textContent).toBe('01:00')
    fireEvent.keyDown(window, { key: 'S', code: 'KeyS', metaKey: true, shiftKey: true })
    await settle()
    expect(bridge.callsTo('sessions.pause')).toEqual([{ id: 'wss_new' }])
    fireEvent.keyDown(window, { key: 'N', code: 'KeyN', metaKey: true, shiftKey: true })
    await settle()
    const dialog = screen.getByRole('dialog', { name: '记一条' })
    expect(dialog.textContent).toContain('保存到：方案验证 / 实现最小对照')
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
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-topbar')!).getByRole('button', { name: '结束' }))
    await settle()
    expect(bridge.callsTo('tasks.setStatus')).toEqual([])
    const dialog = screen.getByRole('dialog', { name: '会话已结束，要记一条吗？' })
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '收尾的一句' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('entries.create')[0]).toMatchObject({ body: '收尾的一句', target: { kind: 'session', id: 'wss_run' } })
  })
})
