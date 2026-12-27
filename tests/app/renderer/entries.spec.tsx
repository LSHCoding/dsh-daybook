// @vitest-environment jsdom
// 记录列表、改归属与「记一条」对话框（R-03、T-04、N-01、N-08）：归属选项和保存结果一致、键盘焦点不丢、
// 记录多时不为每一行开计时器。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { createApi } from '../../../src/app/renderer/api.ts'
import { MainController } from '../../../src/app/renderer/main/controller.ts'
import {
  at, disposeControllers, entry, entryView, installDomStubs, mainBridge, mountMain, ok, session, settle, targetOption, task, taskDetail,
  trapUnhandled, TZ, type FakeBridge,
} from './helpers.tsx'
import { replaceEditorText } from './editor-helpers.ts'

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
  vi.useRealTimers()
  checkUnhandled()
})

/** 单选项选没选中：原生单选框看 checked，单选卡片（role=radio 的按钮）看 aria-checked。 */
function isChecked(radio: HTMLElement): boolean {
  return radio.getAttribute('aria-checked') === 'true' || (radio instanceof HTMLInputElement && radio.checked)
}

const TASK = task({ id: 'tsk_t', title: '实现最小对照' })
const OTHER = task({ id: 'tsk_o', title: '整理结果' })
const S1 = session({ id: 'wss_1', taskId: TASK.id })
const S2 = session({ id: 'wss_2', taskId: TASK.id, startedAt: at('2026-11-11', '13:00'), endedAt: at('2026-11-11', '14:00') })

/** 收件箱页上的一条记录，改归属时候选目标是 TASK 和 OTHER。 */
function inboxBridge(view = entryView(entry({ id: 'ent_1', body: '会上的想法', taskId: TASK.id, sessionId: S1.id }), { taskTitle: TASK.title })): FakeBridge {
  const options = [
    { ...targetOption('task', TASK.title), target: { kind: 'task' as const, id: TASK.id } },
    { ...targetOption('task', OTHER.title), target: { kind: 'task' as const, id: OTHER.id } },
  ]
  return mainBridge()
    .handle('entries.inbox', () => ok([view]))
    .handle('capture.targets', ({ query }) => ok(options.filter(option => option.title.includes(query))))
    .handle('tasks.detail', ({ id }) => ok(taskDetail(id === TASK.id ? TASK : OTHER, { sessions: id === TASK.id ? [S1, S2] : [] })))
    .handle('entries.reassign', () => ok(view.entry))
    .handle('entries.update', ({ body }) => ok({ ...view.entry, body }))
}

async function openReassign(bridge: FakeBridge, query: string, extra: Parameters<typeof mountMain>[2] = {}): Promise<HTMLElement> {
  await mountMain(bridge, { name: 'inbox' }, extra)
  fireEvent.click(screen.getByRole('button', { name: '指定归属' }))
  await settle()
  const dialog = screen.getByRole('dialog', { name: '指定归属' })
  fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: query } })
  await settle()
  fireEvent.keyDown(within(dialog).getByRole('combobox'), { key: 'Enter' })
  await settle()
  return dialog
}

describe('改归属对话框里选中的就是保存的结果（R-03）', () => {
  it('还是原来的任务：预选原来的会话，不提供做不到的「不关联专注」；保存时带上这个会话', async () => {
    const bridge = inboxBridge()
    const dialog = await openReassign(bridge, '实现')
    expect(within(dialog).queryByRole('radio', { name: /不关联专注/ })).toBeNull()
    expect(within(dialog).getByText(/还是原来的任务/)).toBeTruthy()
    const radios = within(dialog).getAllByRole('radio')
    expect(radios.map(isChecked)).toEqual([true, false])
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('entries.reassign')).toEqual([{ id: 'ent_1', target: { kind: 'session', id: S1.id } }])
  })

  it('换到别的任务：默认「不关联专注」（原会话的关联一定解除）', async () => {
    const other = session({ id: 'wss_o', taskId: OTHER.id, startedAt: at('2026-11-10', '09:00'), endedAt: at('2026-11-10', '10:00') })
    const bridge = inboxBridge().handle('tasks.detail', ({ id }) => ok(taskDetail(id === TASK.id ? TASK : OTHER, { sessions: id === TASK.id ? [S1, S2] : [other] })))
    const dialog = await openReassign(bridge, '整理')
    expect(isChecked(within(dialog).getByRole('radio', { name: /不关联专注/ }))).toBe(true)
    // 引文下面说明：这条记录挂在原任务的会话上，改到别处后关联解除。
    expect(within(dialog).getByText(/改到别处后这个关联会解除/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('entries.reassign')).toEqual([{ id: 'ent_1', target: { kind: 'task', id: OTHER.id } }])
  })

  it('选的任务还没有会话：写一句说明，记录直接挂在任务上', async () => {
    const bridge = inboxBridge()
    const dialog = await openReassign(bridge, '整理')
    expect(within(dialog).getByText('这个任务还没有专注记录，想法会直接挂在任务上。')).toBeTruthy()
    expect(within(dialog).queryByRole('radio')).toBeNull()
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '保存' }))
  })

  it('待核对的会话：选项里的时间段写到最后活动时间，和累计时长同一口径，不把还没确认的空白算进去（R-01、9.7）', async () => {
    const start = at('2026-11-11', '13:00')
    const pending = session({
      id: 'wss_p', taskId: TASK.id, status: 'running', startedAt: start, endedAt: null, lastActivityAt: at('2026-11-11', '13:20'),
      reconcilePending: true, pauseCount: 0, intervals: [{ startAt: start, endAt: null }],
    })
    const bridge = inboxBridge().handle('tasks.detail', () => ok(taskDetail(TASK, { sessions: [pending] })))
    const dialog = await openReassign(bridge, '实现')
    expect(within(dialog).getByRole('radio', { name: /13:00–13:20 · 20 分/ })).toBeTruthy()
  })

  it.each([
    ['回拨到开始之前', '09:00', '09:05', '10:00–10:30 · 35 分'],
    ['回拨到区间中间', '10:10', '10:10', '10:00–10:30 · 30 分'],
  ])('待核对且系统时钟%s：时间段写到已记录的区间终点，不早于它，也不写成结束早于开始（C35）', async (_label, reopenedAt, lastActivity, shown) => {
    const start = at('2026-11-11', '10:00')
    const pending = session({
      id: 'wss_p', taskId: TASK.id, status: 'running', startedAt: start, endedAt: null, lastActivityAt: at('2026-11-11', lastActivity),
      reconcilePending: true, pauseCount: 0,
      intervals: [{ startAt: start, endAt: at('2026-11-11', '10:30') }, { startAt: at('2026-11-11', reopenedAt), endAt: null }],
    })
    const bridge = inboxBridge().handle('tasks.detail', () => ok(taskDetail(TASK, { sessions: [pending] })))
    const dialog = await openReassign(bridge, '实现')
    expect(within(dialog).getByRole('radio', { name: new RegExp(shown) })).toBeTruthy()
  })

  it('选定目标后焦点留在对话框里（会话选项上），Esc 仍能关闭对话框', async () => {
    const other = session({ id: 'wss_o', taskId: OTHER.id, startedAt: at('2026-11-10', '09:00'), endedAt: at('2026-11-10', '10:00') })
    const bridge = inboxBridge().handle('tasks.detail', ({ id }) => ok(taskDetail(id === TASK.id ? TASK : OTHER, { sessions: id === TASK.id ? [S1, S2] : [other] })))
    const dialog = await openReassign(bridge, '整理')
    expect(document.activeElement).toBe(within(dialog).getByRole('radio', { name: /不关联专注/ }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('对话框一直开着（C28，关闭主窗口只是隐藏）：运行中会话的区间和时长跟着走，暂停再继续后时长是各区间之和', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const start = at('2026-11-11', '10:00')
    const clock = { now: at('2026-11-11', '10:05') }
    let current = session({
      id: 'wss_run', taskId: TASK.id, status: 'running', startedAt: start, endedAt: null, lastActivityAt: start, pauseCount: 0,
      intervals: [{ startAt: start, endAt: null }],
    })
    const bridge = inboxBridge().handle('tasks.detail', () => ok(taskDetail(TASK, { sessions: [current] })))
    const dialog = await openReassign(bridge, '实现', { now: () => clock.now })
    const label = (): string | null => within(dialog).getAllByRole('radio').at(-1)?.textContent ?? null
    const tick = async (): Promise<void> => {
      await act(async () => {
        vi.advanceTimersByTime(31_000)
      })
      await settle()
    }
    expect(label()).toContain('10:00–10:05 · 5 分')

    clock.now = at('2026-11-11', '13:05')
    await tick()
    expect(label()).toContain('10:00–13:05 · 3 小时 5 分')

    // 窗口隐藏着，从菜单栏 13:20 暂停、13:30 继续（走同样的领域服务，这里直接改会话再推 data.changed）。
    const pausedAt = at('2026-11-11', '13:20')
    const resumedAt = at('2026-11-11', '13:30')
    current = { ...current, pauseCount: 1, intervals: [{ startAt: start, endAt: pausedAt }, { startAt: resumedAt, endAt: null }] }
    clock.now = at('2026-11-11', '14:00')
    act(() => {
      bridge.emit('data.changed', { kinds: ['sessions'] })
    })
    await settle()
    await tick()
    expect(label()).toContain('10:00–14:00 · 3 小时 50 分')
  })
})

describe('键盘焦点不落到 body 上（N-08）', () => {
  it('「记一条」里改归属：选定或 Esc 关掉选择器后焦点回到输入区，⌘↩ 照样保存', async () => {
    const bridge = mainBridge()
      .handle('capture.targets', () => ok([targetOption('project', '周会纪要')]))
      .handle('entries.create', () => ok(entry()))
    await mountMain(bridge)
    fireEvent.keyDown(window, { key: 'N', code: 'KeyN', metaKey: true, shiftKey: true })
    const dialog = screen.getByRole('dialog', { name: '记一条' })
    const text = within(dialog).getByRole('textbox', { name: '记一条' })
    // 保存位置按钮（读屏名「将保存到：…」）打开锚定在它下面的选择器。
    fireEvent.click(within(dialog).getByRole('combobox', { name: '将保存到：收件箱' }))
    await settle()
    fireEvent.keyDown(screen.getByRole('combobox', { name: '搜索任务或项目' }), { key: 'Escape' })
    expect(document.activeElement).toBe(text)
    fireEvent.click(within(dialog).getByRole('combobox', { name: '将保存到：收件箱' }))
    await settle()
    fireEvent.keyDown(screen.getByRole('combobox', { name: '搜索任务或项目' }), { key: 'Enter' })
    await settle()
    expect(document.activeElement).toBe(text)
    expect(within(dialog).getByRole('combobox', { name: '将保存到：周会纪要' })).toBeTruthy()
    replaceEditorText(text, '会上的结论')
    fireEvent.keyDown(document.activeElement!, { key: 'Enter', code: 'Enter', metaKey: true })
    await settle()
    expect(bridge.callsTo('entries.create')).toHaveLength(1)
    expect(bridge.callsTo('entries.create')[0]).toMatchObject({ body: '会上的结论', target: { kind: 'project' } })
  })

  it('收件箱里记录的编辑框保存或取消后，焦点回到那一行（行是焦点停点，「编辑」图标不进 Tab 顺序）', async () => {
    await mountMain(inboxBridge(), { name: 'inbox' })
    const item = document.querySelector<HTMLElement>('[data-entry]')!
    fireEvent.click(within(item).getByRole('button', { name: '编辑' }))
    fireEvent.keyDown(within(item).getByRole('textbox'), { key: 'Escape' })
    await settle()
    expect(document.activeElement).toBe(item)
    fireEvent.click(within(item).getByRole('button', { name: '编辑' }))
    replaceEditorText(within(item).getByRole('textbox'), '改过的想法')
    fireEvent.click(within(item).getByRole('button', { name: '保存' }))
    await settle()
    expect(document.activeElement).toBe(item)
  })
})

describe('记录行的编辑', () => {
  it('编辑块带「保存」「取消」和提示：⌘↩ 或「保存」写入，空内容原地说明，Esc 放弃', async () => {
    const bridge = inboxBridge()
    await mountMain(bridge, { name: 'inbox' })
    const item = document.querySelector<HTMLElement>('[data-entry]')!
    fireEvent.click(within(item).getByRole('button', { name: '编辑' }))
    const box = within(item).getByRole('textbox', { name: '编辑' })
    expect(within(item).getByText('⌘↩ 保存 · Esc 放弃')).toBeTruthy()
    replaceEditorText(box, '   ')
    fireEvent.click(within(item).getByRole('button', { name: '保存' }))
    await settle()
    expect(within(item).getByRole('alert').textContent).toBe('内容为空')
    expect(bridge.callsTo('entries.update')).toEqual([])
    replaceEditorText(box, '改过的想法')
    fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
    await settle()
    expect(bridge.callsTo('entries.update')).toEqual([{ id: 'ent_1', body: '改过的想法' }])
  })
})

describe('记录列表的显示与空闲开销', () => {
  it('不显示「已编辑」：改归属也会更新 updated_at，正文没改过的记录不能被标成编辑过', async () => {
    const moved = entryView(entry({ id: 'ent_moved', body: 'AI 保存的认识', sourceKind: 'ai_conversation', sourceRef: 'cnv_1', updatedAt: at('2026-11-11', '11:00') }))
    await mountMain(mainBridge().handle('entries.inbox', () => ok([moved])), { name: 'inbox' })
    expect(screen.getByText('AI 保存的认识')).toBeTruthy()
    expect(screen.queryByText('已编辑')).toBeNull()
  })

  it('记录很多时不为每一行开计时器：「今天」由总控统一核对（N-01）', async () => {
    const spy = vi.spyOn(globalThis, 'setInterval')
    const count = async (length: number): Promise<number> => {
      const many = Array.from({ length }, (_, index) => entryView(entry({ id: `ent_${index}`, body: `第 ${index} 条` })))
      spy.mockClear()
      await mountMain(mainBridge().handle('entries.inbox', () => ok(many)), { name: 'inbox' })
      expect(document.querySelectorAll('[data-entry]')).toHaveLength(length)
      const made = spy.mock.calls.length
      cleanup()
      return made
    }
    const one = await count(1)
    expect(await count(40)).toBe(one)
    // 总控一个、对话一个（V0.1.9）；当前时间整个窗口共用一个，走的是 setTimeout
    expect(one).toBeLessThanOrEqual(2)
  })

  it('跨过午夜后一分钟内换成新的一天', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let now = at('2026-11-11', '23:59')
    const controller = new MainController(createApi(mainBridge()), { locale: 'zh', tz: TZ, now: () => now, systemDark: () => false, systemLocale: () => 'zh' })
    await act(async () => {
      await controller.start()
    })
    expect(controller.state.today).toBe('2026-11-11')
    now = at('2026-11-12', '00:00')
    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(controller.state.today).toBe('2026-11-12')
    controller.setTimeZone('America/New_York')
    expect(controller.state.today).toBe('2026-11-11')
    controller.dispose()
  })
})
